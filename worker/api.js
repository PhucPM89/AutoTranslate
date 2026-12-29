// The whole server side of Trạm Chữ: the admin API.
//
// Readers never reach this code. The catalogue and every chapter are plain objects
// on R2 served by the CDN, so a reader costs no invocation here; this exists for
// the admin panel, which needs a password check, presigned uploads, a workflow
// dispatch and server-side Supabase access.
//
// Deliberately platform-neutral. Two thin entry points wrap it - worker/index.js
// for a Workers deployment with an ASSETS binding, and functions/ for Pages, which
// serves static files itself - so the same router runs either way and there is one
// implementation to reason about.
//
// Handlers reuse the modules under server/
// rather than reimplementing them - nodejs_compat makes that possible, and it is
// what keeps one behaviour instead of two. Notably scrypt in workerd produces
// byte-identical output to Node, so the existing password hash stays valid.

import { verifyPassword, issueSessionToken, readSessionToken, verifySessionToken } from "../server/admin-auth.js";
import { presignR2Url } from "../server/storage/r2-presign.js";
import { createCrawlerState } from "../server/crawler-state.js";
import { createSupabase } from "../server/supabase.js";
import { publishCatalogSnapshot } from "../server/ingest/catalog-snapshot.js";
import { repairTranslationTextArtifacts } from "../server/translation-artifacts.js";
import {
  readTranslationConfig,
  writeTranslationConfig
} from "../server/translation-config.js";
import {
  CATEGORY_DEFINITIONS,
  WORD_COUNT_BUCKETS,
  CREATION_STATUSES,
  categorySlugForLabel
} from "../server/crawler-store.js";
import { createR2BindingStorage } from "./r2-storage.js";
import { createDriveStorage } from "../server/storage/drive-storage-driver.js";
import { readDriveFile, fetchDriveMediaByFileId } from "../functions/_drive.js";
import { handleAdminAudio } from "../server/audio/admin-router.js";
import { synthesizeEdgeSpeech, synthesizeFullChapterSpeech } from "../server/edge-tts.js";

const COOKIE_NAME = "tangthu_admin";
const SESSION_TTL_SECONDS = 30 * 60;
const OAUTH_SESSION_TTL_SECONDS = 8 * 60 * 60;
const DEFAULT_ADMIN_EMAILS = ["minhphuc2308031@gmail.com"];
const DEFAULT_SUPABASE_URL = "https://bckwrfucultwxirorglv.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_S2l6AfkJg1ehDzY0GmnZxg_7jGI0vCq";
const UPLOAD_TTL_SECONDS = 30 * 60;
const SHORT = "public, max-age=60, stale-while-revalidate=600";

// EPUBs go to the private archive bucket. Putting a source archive in the reader
// bucket would publish it over the CDN.
const UPLOAD_KINDS = {
  epub: {
    bucketVar: "R2_ARCHIVE_BUCKET",
    prefix: "uploads/",
    extensions: [".epub"],
    maxBytes: 200 * 1024 * 1024,
    contentTypes: ["application/epub+zip", "application/octet-stream", ""]
  },
  cover: {
    bucketVar: "R2_BUCKET",
    prefix: "covers/uploads/",
    extensions: [".jpg", ".jpeg", ".png", ".webp"],
    maxBytes: 5 * 1024 * 1024,
    contentTypes: ["image/jpeg", "image/png", "image/webp"]
  }
};

const ROUTES = {
  "/api/catalog": handlePublicCatalog,
  "/api/reader/content": handlePublicReaderContent,
  "/api/reader/report-issue": handleReaderIssueReport,
  "/api/reader/term-feedback": handleTermFeedback,
  "/api/reader/tts": handleReaderTts,
  "/api/reader/audio": handleReaderAudioStream,
  "/api/reader/audio-manifest": handleReaderAudioManifest,
  "/api/admin/keys": handleAdminKeys,
  "/api/admin/session": handleSession,
  "/api/admin/login": handleLogin,
  "/api/admin/google-login": handleGoogleLogin,
  "/api/admin/logout": handleLogout,
  "/api/admin/upload": handleUpload,
  "/api/admin/crawler": handleCrawler,
  "/api/admin/translate": handleTranslateStatus,
  "/api/admin/catalog": handleCatalog,
  "/api/admin/analytics": handleAnalytics,
  "/api/admin/users": handleAdminUsers,
  "/api/admin/community": handleAdminCommunity,
  "/api/admin/chat": handleAdminChat,
  "/api/admin/qa": handleAdminQa,
  "/api/admin/gemini-translate": handleAdminGeminiTranslate,
  "/api/admin/chapter-save": handleAdminChapterSave
};

// Returns a Response for an API path, or null when the request is for something
// else and the caller should serve a static file.
export async function handleApiRequest({ request, env, waitUntil = null }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "");

  if (path.startsWith("/api/admin/audio")) {
    try {
      return withSecurityHeaders(await handleAdminAudio({ request, env, url, path, requireAdmin, readJson }), env);
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error(`${url.pathname} lỗi:`, error.message);
      return withSecurityHeaders(json({ error: status < 500 ? error.message : "Hệ thống đang gặp lỗi." }, status), env);
    }
  }
  if (path.startsWith("/api/admin/crawler/")) {
    try {
      return withSecurityHeaders(await handleCrawler({ request, env, url, path }), env);
    } catch (error) {
      const status = error.status || 500;
      if (status >= 500) console.error(`${url.pathname} lỗi:`, error.message);
      const message = error.publicMessage || error.message || "Không thể xử lý crawler.";
      return withSecurityHeaders(json({ error: message }, status), env);
    }
  }

  const route = ROUTES[path];
  if (!route) return null;

  try {
    return withSecurityHeaders(await route({ request, env, url, waitUntil }), env);
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error(`${url.pathname} lỗi:`, error.message);
    const message = error.publicMessage || (status < 500 ? error.message : "Hệ thống đang gặp lỗi. Vui lòng thử lại sau.");
    return withSecurityHeaders(json({ error: message }, status), env);
  }
}

async function handleReaderTts({ request, env }) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  requireSameOrigin(request);
  const body = await readJson(request);
  const text = String(body?.text || "").trim();
  const fullChapter = Boolean(body?.fullChapter);
  const requestedVoice = String(body?.voice || "").trim();
  const allowedVoices = new Set(["vi-VN-HoaiMyNeural", "vi-VN-NamMinhNeural"]);
  const voice = allowedVoices.has(requestedVoice) ? requestedVoice : "vi-VN-HoaiMyNeural";

  let audio;
  if (fullChapter || text.length > 700) {
    audio = await synthesizeFullChapterSpeech(text, { voice });
  } else {
    audio = await synthesizeEdgeSpeech(text, { voice });
  }

  return new Response(audio, {
    status: 200,
    headers: {
      "Content-Type": "audio/mpeg",
      "Cache-Control": "private, no-transform, max-age=86400",
      "X-TTS-Voice": voice
    }
  });
}

// ---- reader audio stream proxy (OAuth Drive API v3 + strict validation) ----
function extractDriveFileId(fileIdParam, rawUrl) {
  const direct = String(fileIdParam || "").trim();
  if (/^[A-Za-z0-9_-]{10,120}$/.test(direct)) return direct;
  const candidate = String(rawUrl || "").trim();
  const idMatch =
    candidate.match(/[?&]id=([A-Za-z0-9_-]{10,120})/) ||
    candidate.match(/\/file\/d\/([A-Za-z0-9_-]{10,120})/) ||
    candidate.match(/\/files\/([A-Za-z0-9_-]{10,120})/);
  return idMatch ? idMatch[1] : "";
}

function resolveAudioContentType(upstreamType, fmtParam) {
  const cleanUpstream = String(upstreamType || "").split(";", 1)[0].trim().toLowerCase();
  if (cleanUpstream.startsWith("audio/")) {
    return cleanUpstream === "audio/x-m4a" ? "audio/mp4" : cleanUpstream;
  }
  const fmt = String(fmtParam || "").toLowerCase();
  if (fmt === "m4a" || fmt === "mp4" || fmt === "aac") return "audio/mp4";
  if (fmt === "ogg" || fmt === "opus") return "audio/ogg";
  if (fmt === "webm") return "audio/webm";
  return "audio/mpeg";
}

async function handleReaderAudioStream({ request, env, waitUntil = null }) {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  const url = new URL(request.url);
  const fileId = extractDriveFileId(url.searchParams.get("fileId"), url.searchParams.get("url"));
  const rawUrl = url.searchParams.get("url") || "";
  const fmt = url.searchParams.get("fmt") || "";
  const range = request.headers.get("range") || "";

  if (!fileId && !(rawUrl && /^https:\/\/(drive\.google\.com|drive\.usercontent\.google\.com)/.test(rawUrl))) {
    return json({ error: "Tham số audio không hợp lệ." }, 400);
  }

  const edgeCache = typeof caches !== "undefined" && caches?.default ? caches.default : null;
  const cacheUrl = fileId
    ? `${url.origin}/api/reader/audio?fileId=${encodeURIComponent(fileId)}${fmt ? `&fmt=${encodeURIComponent(fmt)}` : ""}`
    : request.url;
  const cacheKey = new Request(cacheUrl, { method: "GET" });
  if (edgeCache && request.method === "GET" && !range) {
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) return cached;
  }

  try {
    let driveRes;
    const hasOAuth = Boolean(env?.GOOGLE_DRIVE_CLIENT_ID && env?.GOOGLE_DRIVE_CLIENT_SECRET && env?.GOOGLE_DRIVE_REFRESH_TOKEN);
    if (fileId && hasOAuth) {
      driveRes = await fetchDriveMediaByFileId(env, fileId, { range, method: request.method });
    } else {
      const driveUrl = fileId
        ? `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`
        : rawUrl;
      driveRes = await fetch(driveUrl, {
        method: request.method,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          ...(range ? { Range: range } : {})
        }
      });
    }

    if (driveRes.status === 404) {
      return json({ error: "Bản thu âm không còn tồn tại trên máy chủ lưu trữ." }, 404);
    }
    if (driveRes.status === 429) {
      return json({ error: "Máy chủ audio đang quá tải tạm thời, vui lòng thử lại sau." }, 503);
    }
    if (driveRes.status === 416) {
      return new Response(null, { status: 416, headers: { "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*" } });
    }
    if (!driveRes.ok && driveRes.status !== 206) {
      return json({ error: `Không thể tải audio từ Google Drive (HTTP ${driveRes.status}).` }, 502);
    }

    const upstreamType = String(driveRes.headers.get("content-type") || "").toLowerCase();
    if (upstreamType.includes("text/html") || upstreamType.includes("application/json") || upstreamType.includes("text/xml")) {
      return json({ error: "Google Drive trả về phản hồi không phải tệp âm thanh." }, 502);
    }

    const contentType = resolveAudioContentType(upstreamType, fmt);
    const headers = new Headers();
    headers.set("Content-Type", contentType);
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges, Content-Type");
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    if (fileId) headers.set("ETag", `"drive-${fileId}"`);

    const contentRange = driveRes.headers.get("content-range");
    if (contentRange) headers.set("Content-Range", contentRange);
    const contentLength = driveRes.headers.get("content-length");
    if (contentLength) headers.set("Content-Length", contentLength);

    const status = driveRes.status === 206 ? 206 : 200;
    const response = new Response(request.method === "HEAD" ? null : driveRes.body, { status, headers });

    if (edgeCache && request.method === "GET" && status === 200 && !range) {
      const lengthNum = Number(contentLength || 0);
      if (!lengthNum || lengthNum <= 12 * 1024 * 1024) {
        const putOp = edgeCache.put(cacheKey, response.clone()).catch(() => {});
        if (waitUntil) waitUntil(putOp);
      }
    }
    return response;
  } catch (err) {
    return json({ error: "Không thể phát audio từ Google Drive: " + err.message }, 502);
  }
}

// ---- public audio manifest v2 (short TTL, avoids 7-day stale chapter JSON) -
async function handleReaderAudioManifest({ request, env, url }) {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  const bookId = String(url.searchParams.get("bookId") || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(bookId)) {
    throw fail(400, "bookId không hợp lệ.");
  }

  const key = `audio-jobs/manifests/${bookId}.json`;
  let rawBytes = null;
  if (env?.GOOGLE_DRIVE_REFRESH_TOKEN) {
    const stored = await readDriveFile(env, key).catch(() => null);
    rawBytes = stored?.body || null;
  }
  const bucket = env?.NOVEL_STORAGE || env?.R2_READER;
  if (!rawBytes && bucket) {
    const reader = createR2BindingStorage(bucket);
    rawBytes = await reader.get(key).catch(() => null);
  }

  let audioChapters = {};
  let updatedAt = null;
  if (rawBytes) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBytes));
      updatedAt = parsed.updatedAt || null;
      const isV2Manifest = Number(parsed.schemaVersion || 0) >= 2;
      const entries = parsed.audioChapters && typeof parsed.audioChapters === "object" ? parsed.audioChapters : {};
      for (const [chNum, meta] of Object.entries(entries)) {
        if (!meta || !meta.ready) continue;
        const isV2Entry = isV2Manifest || Number(meta.audioVersion || 0) >= 2 || meta.format === "m4a";
        if (!isV2Entry) continue;
        if (!meta.fileId && !meta.url) continue;
        audioChapters[chNum] = {
          ready: true,
          audioVersion: 2,
          format: meta.format || "m4a",
          tier: meta.tier || "studio-ngan",
          voiceName: meta.voiceName || "Nguyễn Ngọc Ngạn",
          fileId: meta.fileId || "",
          url: meta.url || "",
          durationSeconds: Number(meta.durationSeconds || 0),
          bytes: Number(meta.bytes || 0),
          timeline: Array.isArray(meta.timeline) ? meta.timeline : undefined
        };
      }
    } catch {}
  }

  return new Response(
    request.method === "HEAD"
      ? null
      : JSON.stringify({ schemaVersion: 2, bookId, updatedAt, count: Object.keys(audioChapters).length, audioChapters }),
    {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=60, stale-while-revalidate=300",
        "Access-Control-Allow-Origin": "*"
      }
    }
  );
}

// ---- public catalog --------------------------------------------------------
async function handlePublicCatalog({ request, env, waitUntil = null }) {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  const reqUrl = new URL(request.url);
  const bypassEdge = reqUrl.searchParams.has("t");
  const edgeCache = !bypassEdge && typeof caches !== "undefined" && caches?.default ? caches.default : null;
  const cacheKey = new Request(`${reqUrl.origin}/api/catalog`, { method: "GET" });
  if (edgeCache && request.method === "GET") {
    const cached = await edgeCache.match(cacheKey).catch(() => null);
    if (cached) {
      const hit = new Response(cached.body, cached);
      hit.headers.set("X-Edge-Cache", "HIT");
      return hit;
    }
  }

  if (env.GOOGLE_DRIVE_REFRESH_TOKEN) {
    const stored = await readDriveFile(env, "catalog/latest.json");
    if (stored) {
      const response = new Response(request.method === "HEAD" ? null : stored.body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
          "Access-Control-Allow-Origin": "*",
          "X-Edge-Cache": "MISS"
        }
      });
      if (edgeCache && request.method === "GET") {
        const putOp = edgeCache.put(cacheKey, response.clone()).catch(() => {});
        if (waitUntil) waitUntil(putOp);
      }
      return response;
    }
  }
  const bucket = env.NOVEL_STORAGE || env.R2_READER;
  if (bucket) {
    const reader = createR2BindingStorage(bucket);
    const raw = await reader.get("catalog/latest.json").catch(() => null);
    if (raw) {
      return new Response(raw, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }
  }

  try {
    const cdnBase = String(env.R2_PUBLIC_BASE_URL || "https://cdn.tram-chu.online").replace(/\/$/, "");
    const cdnRes = await fetch(`${cdnBase}/catalog/latest.json`, { signal: AbortSignal.timeout(10000) });
    if (cdnRes.ok) {
      const data = await cdnRes.text();
      return new Response(data, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
          "Access-Control-Allow-Origin": "*"
        }
      });
    }
  } catch {}

  throw fail(404, "Chưa có dữ liệu catalog.");
}

// Local development and Pages preview domains are not in the public CDN's CORS
// allow-list. Proxy only the same JSON objects that are already public on the
// CDN; the production reader keeps fetching the CDN directly and costs no Worker
// invocation. A strict key allow-list prevents this endpoint becoming a generic
// R2 object browser.
async function handlePublicReaderContent({ request, env, url }) {
  if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed("GET, HEAD");
  const key = String(url.searchParams.get("key") || "");
  const allowed = key === "catalog/latest.json" ||
    /^books\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/index\.json$/.test(key) ||
    /^books\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/r\d{1,10}\/ch\/\d{1,10}\.json$/.test(key);
  if (!allowed) throw fail(400, "Đường dẫn nội dung đọc không hợp lệ.");

  let body = null;
  if (env.GOOGLE_DRIVE_REFRESH_TOKEN) {
    const stored = await readDriveFile(env, key);
    body = stored?.body || null;
  }
  const bucket = env.NOVEL_STORAGE || env.R2_READER;
  if (!body && bucket) {
    const reader = createR2BindingStorage(bucket);
    body = await reader.get(key).catch(() => null);
  }

  if (!body) {
    const cdnBase = String(env.R2_PUBLIC_BASE_URL || "https://cdn.tram-chu.online").replace(/\/$/, "");
    const upstream = await fetch(`${cdnBase}/${key}`, { signal: AbortSignal.timeout(10000) });
    if (!upstream.ok) throw fail(upstream.status === 404 ? 404 : 502, "Không tải được nội dung đọc.");
    body = await upstream.arrayBuffer();
  }

  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      // These reader documents are mutable: translation and QA replace them in
      // place. The proxy is the freshness path when a CDN edge still has an old
      // chapter, so neither browsers nor Cloudflare may cache its response.
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*"
    }
  });
}

// ---- admin session ---------------------------------------------------------

function getAllowedAdminEmails(env) {
  const configured = String(env?.ADMIN_EMAILS || env?.ADMIN_EMAIL || "")
    .split(/[\s,;]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return configured.length > 0 ? configured : DEFAULT_ADMIN_EMAILS;
}

async function verifySupabaseAccessToken(accessToken, env) {
  if (!accessToken || typeof accessToken !== "string") return null;
  if (typeof env?.__verifySupabaseUser === "function") {
    return env.__verifySupabaseUser(accessToken);
  }
  const baseUrl = String(env?.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/$/, "");
  const apiKey = env?.SUPABASE_SERVICE_ROLE_KEY || env?.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY;
  if (!baseUrl || !apiKey) throw fail(503, "Chức năng đăng nhập Gmail chưa được cấu hình trên máy chủ.");

  const response = await fetch(`${baseUrl}/auth/v1/user`, {
    method: "GET",
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${accessToken}`
    },
    signal: AbortSignal.timeout(10000)
  });
  if (!response.ok) return null;
  return response.json().catch(() => null);
}

async function handleSession({ request, env }) {
  if (request.method === "DELETE") return handleLogout({ request, env });
  if (request.method !== "GET") return methodNotAllowed("GET, DELETE");
  const session = readSessionToken(readCookie(request, COOKIE_NAME), env.LIBRARY_SESSION_SECRET);
  const authenticated = Boolean(session);
  const payload = {
    authenticated,
    // Drive is the primary store; retain the legacy R2 predicate only while a
    // deployment has not yet received Drive OAuth.
    storageReady: Boolean(
      (env.GOOGLE_DRIVE_CLIENT_ID && env.GOOGLE_DRIVE_CLIENT_SECRET && env.GOOGLE_DRIVE_REFRESH_TOKEN) ||
      (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_ARCHIVE_BUCKET)
    )
  };
  if (authenticated && session?.email) {
    payload.email = session.email;
  }
  return json(payload);
}

async function handleGoogleLogin({ request, env }) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  requireSameOrigin(request);

  if (!env.LIBRARY_SESSION_SECRET) {
    throw fail(503, "Chức năng quản trị chưa được cấu hình.");
  }

  let body = {};
  try {
    body = await readJson(request);
  } catch (error) {
    if (error.status && error.status !== 400) throw error;
  }

  const authHeader = String(request.headers.get("authorization") || "").trim();
  const bearerToken = /^Bearer\s+(.+)$/i.test(authHeader) ? authHeader.replace(/^Bearer\s+/i, "").trim() : "";
  const accessToken = bearerToken || String(body?.accessToken || "").trim();
  if (!accessToken) {
    throw fail(401, "Thiếu phiên đăng nhập Google.");
  }

  const user = await verifySupabaseAccessToken(accessToken, env);
  if (!user || !user.email) {
    throw fail(401, "Phiên đăng nhập Google không hợp lệ hoặc đã hết hạn.");
  }

  const email = String(user.email).trim().toLowerCase();
  const provider = String(user?.app_metadata?.provider || "").toLowerCase();
  const providers = Array.isArray(user?.app_metadata?.providers)
    ? user.app_metadata.providers.map((item) => String(item).toLowerCase())
    : [];
  const isVerifiedEmail = Boolean(user.email_confirmed_at || user.confirmed_at || provider === "google" || providers.includes("google"));
  if (!isVerifiedEmail) {
    throw fail(403, "Tài khoản Gmail chưa được xác minh.");
  }

  const allowed = getAllowedAdminEmails(env);
  if (!allowed.includes(email)) {
    throw fail(403, "Tài khoản Gmail này không có quyền quản trị Trạm Chữ.");
  }

  const meta = user.user_metadata || {};
  const token = issueSessionToken(env.LIBRARY_SESSION_SECRET, {
    email,
    provider: "google",
    ttlMs: OAUTH_SESSION_TTL_SECONDS * 1000
  });

  return json({
    authenticated: true,
    isAdmin: true,
    email,
    name: meta.full_name || meta.name || email.split("@")[0],
    avatarUrl: meta.avatar_url || meta.picture || "",
    expiresIn: OAUTH_SESSION_TTL_SECONDS
  }, 200, {
    "set-cookie": sessionCookie(token, OAUTH_SESSION_TTL_SECONDS)
  });
}

async function handleLogin({ request, env }) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  requireSameOrigin(request);

  if (!env.LIBRARY_UPLOAD_PASSWORD_HASH || !env.LIBRARY_SESSION_SECRET) {
    throw fail(503, "Chức năng quản trị chưa được cấu hình.");
  }

  const body = await readJson(request);
  if (!verifyPassword(body?.password, env.LIBRARY_UPLOAD_PASSWORD_HASH)) {
    // A fixed delay on failure, so a wrong password is not measurably faster
    // than a right one. Per-IP attempt counting lived in a module-level Map,
    // which is pointless across Worker isolates - Cloudflare's own rate limiting
    // is the right tool if this ever needs more.
    await new Promise((resolve) => setTimeout(resolve, 350));
    throw fail(401, "Mật khẩu không đúng.");
  }

  return json({ authenticated: true, expiresIn: SESSION_TTL_SECONDS }, 200, {
    "set-cookie": sessionCookie(issueSessionToken(env.LIBRARY_SESSION_SECRET), SESSION_TTL_SECONDS)
  });
}

async function handleLogout({ request, env }) {
  requireSameOrigin(request);
  return json({ authenticated: false }, 200, { "set-cookie": sessionCookie("", 0) });
}

// ---- admin upload ----------------------------------------------------------

async function handleUpload({ request, env }) {
  await requireAdmin(request, env);

  // Cover bytes are small enough to flow through Pages safely. EPUB archives
  // remain a separate resumable-ingest concern; never proxy a 200 MB archive
  // through a Worker body limit.
  if (request.method === "PUT") return receiveDriveCoverUpload(request, env);
  if (request.method !== "POST") return methodNotAllowed("POST, PUT");

  const body = await readJson(request);
  return body.action === "ingest" ? dispatchIngest(body, env) : presignUpload(body, env);
}

async function presignUpload(body, env) {
  const rule = UPLOAD_KINDS[body.kind];
  if (!rule) throw fail(400, "Loại file không hợp lệ.");

  const size = Number(body.size);
  if (!Number.isFinite(size) || size <= 0) throw fail(400, "Thiếu kích thước file.");
  if (size > rule.maxBytes) throw fail(400, `File vượt giới hạn ${Math.round(rule.maxBytes / 1024 / 1024)} MB.`);
  if (body.contentType != null && !rule.contentTypes.includes(String(body.contentType))) {
    throw fail(400, "Content-Type không được phép.");
  }

  const extension = extensionOf(body.filename, rule.extensions);
  // The client proposes a filename; the server decides the key. A random segment
  // means one upload can never overwrite another, and no user input reaches the
  // path unescaped.
  const random = crypto.getRandomValues(new Uint8Array(12));
  const key = `${rule.prefix}${[...random].map((b) => b.toString(16).padStart(2, "0")).join("")}${extension}`;

  if (body.kind === "cover" && hasDriveStorage(env)) {
    return json({
      uploadUrl: `/api/admin/upload?kind=cover&key=${encodeURIComponent(key)}`,
      method: "PUT",
      key,
      maxBytes: rule.maxBytes,
      storage: "drive"
    });
  }

  if (body.kind === "epub" && hasDriveStorage(env)) {
    const upload = await readerStorage(env).initiateResumableUpload(key, {
      contentType: String(body.contentType || "application/epub+zip"),
      size,
      cacheControl: "private, max-age=0"
    });
    return json({ ...upload, method: "PUT", storage: "drive-resumable" });
  }

  const bucketName = env[rule.bucketVar];
  if (!bucketName || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw fail(503, body.kind === "epub"
      ? "Upload EPUB qua Drive resumable chưa được cấu hình."
      : "Storage chưa được cấu hình trên Worker.");
  }

  // Presigned rather than proxied: Cloudflare caps a request body at 100 MB and
  // an EPUB may be 200 MB, so the bytes must go straight to R2.
  const signed = presignR2Url({
    method: "PUT",
    bucket: bucketName,
    key,
    accountId: env.R2_ACCOUNT_ID,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    endpoint: env.R2_ENDPOINT,
    expiresIn: UPLOAD_TTL_SECONDS
  });

  return json({ uploadUrl: signed.url, method: "PUT", key, expiresAt: signed.expiresAt, maxBytes: rule.maxBytes });
}

function hasDriveStorage(env) {
  return Boolean(env.GOOGLE_DRIVE_CLIENT_ID && env.GOOGLE_DRIVE_CLIENT_SECRET && env.GOOGLE_DRIVE_REFRESH_TOKEN);
}

async function receiveDriveCoverUpload(request, env) {
  if (!hasDriveStorage(env)) throw fail(503, "Google Drive chưa được cấu hình.");
  const url = new URL(request.url);
  const key = String(url.searchParams.get("key") || "");
  const rule = UPLOAD_KINDS.cover;
  if (!/^covers\/uploads\/[a-f0-9]{24}\.(?:jpg|jpeg|png|webp)$/i.test(key)) throw fail(400, "Khóa ảnh bìa không hợp lệ.");
  const type = String(request.headers.get("content-type") || "").split(";", 1)[0];
  if (!rule.contentTypes.includes(type)) throw fail(400, "Content-Type ảnh bìa không được phép.");
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared && (!Number.isFinite(declared) || declared > rule.maxBytes)) throw fail(413, "Ảnh bìa vượt giới hạn 5 MB.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > rule.maxBytes) throw fail(413, "Ảnh bìa vượt giới hạn 5 MB.");
  await readerStorage(env).put(key, bytes, { contentType: type, cacheControl: "public, max-age=604800" });
  return json({ uploaded: true, key, size: bytes.length, storage: "drive" });
}

// Ingest is minutes of work for a large EPUB, so it runs in GitHub Actions and
// this only starts it.
async function dispatchIngest(body, env) {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_REPOSITORY) {
    throw fail(503, "Chưa cấu hình GITHUB_DISPATCH_TOKEN / GITHUB_REPOSITORY.");
  }

  const archiveKey = String(body.archiveKey || "");
  if (!archiveKey.startsWith(UPLOAD_KINDS.epub.prefix) || archiveKey.includes("..")) {
    throw fail(400, "archiveKey không hợp lệ.");
  }

  const response = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/ingest-book.yml/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        // GitHub rejects API requests without a User-Agent.
        "User-Agent": "tram-chu-admin"
      },
      body: JSON.stringify({
        ref: env.GITHUB_DISPATCH_REF || "main",
        inputs: {
          archive_key: archiveKey,
          title: String(body.title || "").slice(0, 200),
          author: String(body.author || "").slice(0, 200),
          genre: String(body.genre || "").slice(0, 100),
          cover_key: String(body.coverKey || "").slice(0, 300),
          translate: body.translate === false ? "false" : "true"
        }
      }),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    // Status only: GitHub's error body is verbose and can echo request details.
    console.error("Workflow dispatch failed with status", response.status);
    throw fail(502, "Không gọi được workflow ingest.");
  }

  return json({ dispatched: true, archiveKey }, 202);
}

// ---- crawler configuration -------------------------------------------------

async function handleCrawler({ request, env }) {
  await requireAdmin(request, env);
  const state = crawlerState(env);
  const path = new URL(request.url).pathname.replace(/\/$/, "");

  if (path.endsWith("/search") && request.method === "GET") {
    const query = text(new URL(request.url).searchParams.get("q"), 200);
    if (!query) throw fail(400, "Hãy nhập tên hoặc ID truyện.");
    return json({ results: await searchCrawlerBooks(query) });
  }
  if (path.endsWith("/start") && request.method === "POST") {
    const body = await readJson(request);
    const source = ["fanqie", "qidian", "bianhua"].includes(body.source) ? body.source : "fanqie";
    const sourceId = String(body.sourceId || "").replace(/^(?:fanqie|qidian|bianhua)-/, "");
    if (!/^\d{5,30}$/.test(sourceId)) throw fail(400, "ID truyện không hợp lệ.");
    const bookTitle = text(body.title, 300) || `${source} ${sourceId}`;
    await state.writeConfig({ enabled: false });
    await state.writeStatus({
      state: "queued",
      message: `Đã xếp hàng cào ${bookTitle}. Đang khởi chạy máy chủ...`,
      currentBookId: sourceId,
      currentBookTitle: bookTitle,
      currentChapters: 0,
      currentTotalChapters: 0,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    try {
      await dispatchCrawler({ source, sourceId }, env);
    } catch (dispatchError) {
      await state.writeStatus({
        state: "error",
        message: `Lỗi khởi chạy crawler: ${dispatchError.message}`,
        currentBookId: sourceId,
        currentBookTitle: bookTitle,
        finishedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        recentErrors: [
          { sourceId, title: bookTitle, error: dispatchError.message, at: new Date().toISOString() }
        ]
      });
      throw dispatchError;
    }
    return json({ queued: true, source, sourceId, title: bookTitle });
  }

  if (request.method === "POST") {
    const body = await readJson(request);
    // excludedSourceIds is managed by deletions, not by the form, so the form
    // cannot clear it by omission.
    const { excludedSourceIds, ...patch } = body || {};
    await state.writeConfig(patch);
  } else if (request.method !== "GET") {
    return methodNotAllowed("GET, POST");
  }

  const [config, status] = await Promise.all([state.readConfig(), state.readStatus()]);
  return json({
    config,
    status,
    categories: CATEGORY_DEFINITIONS,
    // Option vocabularies come from the server so the admin form and the worker
    // can never disagree about which Fanqie filter values are valid.
    wordCountBuckets: WORD_COUNT_BUCKETS,
    creationStatuses: CREATION_STATUSES,
    workerReady: true
  });
}

async function searchCrawlerBooks(query) {
  const numeric = query.match(/\d{5,30}/)?.[0];
  if (numeric) {
    const previews = await Promise.allSettled([
      fetchCrawlerPreview("fanqie", numeric),
      fetchCrawlerPreview("qidian", numeric),
      fetchCrawlerPreview("bianhua", numeric)
    ]);
    return previews.filter((item) => item.status === "fulfilled" && item.value).map((item) => item.value);
  }

  const [qidianRes, bianhuaRes] = await Promise.allSettled([
    (async () => {
      const response = await fetch(`https://m.qidian.com/search?kw=${encodeURIComponent(query)}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        },
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return [];
      const html = await response.text();
      const results = [];
      const seen = new Set();
      const plain = (value) => String(value || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
      const itemRegex = /<a\b[^>]*data-bid=["'](\d+)["'][^>]*>([\s\S]*?)<\/a>/gi;
      let match;
      while ((match = itemRegex.exec(html)) !== null) {
        const bid = match[1];
        if (seen.has(bid)) continue;
        seen.add(bid);
        const block = match[2];
        const nameMatch = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
        const descMatch = block.match(/<p[^>]*class=["'][^"']*searchBookDesc[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
        const authorMatch = block.match(/<p[^>]*class=["'][^"']*searchBookAuthor[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
        const coverMatch = block.match(/data-src=["']([^"']+)["']/i) || block.match(/src=["']([^"']+)["']/i);

        let cover = coverMatch ? coverMatch[1] : "";
        if (cover.startsWith("//")) cover = "https:" + cover;

        results.push({
          source: "qidian",
          sourceId: bid,
          title: plain(nameMatch ? nameMatch[1] : `Qidian ${bid}`),
          author: plain(authorMatch ? authorMatch[1] : ""),
          cover,
          description: plain(descMatch ? descMatch[1] : ""),
          sourceUrl: `https://book.qidian.com/info/${bid}/`
        });
        if (results.length >= 8) break;
      }
      return results;
    })(),
    (async () => {
      const response = await fetch(`https://www.bianhuaxs.com/page/search.html?searchkey=${encodeURIComponent(query)}`, {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36" },
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) return [];
      const html = await response.text();
      const results = [];
      const seen = new Set();
      const plain = (value) => String(value || "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
      const boxRegex = /<div class=["']sitebox["']>[\s\S]*?<dl>([\s\S]*?)<\/dl>/gi;
      let match;
      while ((match = boxRegex.exec(html)) !== null) {
        const block = match[1];
        const idMatch = block.match(/href=["'](?:\/|https:\/\/www\.bianhuaxs\.com\/)(\d+)\.html["']/i);
        if (!idMatch) continue;
        const id = idMatch[1];
        if (seen.has(id)) continue;
        seen.add(id);

        const titleMatch = block.match(/<h3>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i) || block.match(/alt=["']([^"']+)["']/i);
        const authorMatch = block.match(/作者：<span>([\s\S]*?)<\/span>/i);
        const descMatch = block.match(/<dd class=["']book_des["']>([\s\S]*?)<\/dd>/i);
        const coverMatch = block.match(/<img\b[^>]*?\bsrc=["']([^"']+)["']/i);

        let cover = coverMatch ? coverMatch[1] : "";
        if (cover.startsWith("/")) cover = "https://www.bianhuaxs.com" + cover;

        const title = plain(titleMatch ? titleMatch[1] : `Bianhua ${id}`);
        if (!title || /玄幻|仙侠|都市|穿越|网游|科幻|灵异|言情|其他|首页|目录/i.test(title)) continue;

        results.push({
          source: "bianhua",
          sourceId: id,
          title,
          author: plain(authorMatch ? authorMatch[1] : ""),
          cover,
          description: plain(descMatch ? descMatch[1] : ""),
          sourceUrl: `https://www.bianhuaxs.com/${id}.html`
        });
        if (results.length >= 8) break;
      }
      return results;
    })()
  ]);

  const qidianResults = qidianRes.status === "fulfilled" ? qidianRes.value : [];
  const bianhuaResults = bianhuaRes.status === "fulfilled" ? bianhuaRes.value : [];
  const combined = [...qidianResults, ...bianhuaResults];
  if (!combined.length && (qidianRes.status === "rejected" && bianhuaRes.status === "rejected")) {
    throw fail(502, "Không thể kết nối đến máy chủ tìm kiếm.");
  }
  return combined.slice(0, 16);
}

async function fetchCrawlerPreview(source, sourceId) {
  let sourceUrl = source === "qidian"
    ? `https://book.qidian.com/info/${sourceId}/`
    : source === "bianhua"
      ? `https://www.bianhuaxs.com/${sourceId}.html`
      : `https://fanqienovel.com/page/${sourceId}`;
  let response = await fetch(sourceUrl, { headers: { "User-Agent": "Mozilla/5.0 tram-chu-admin" }, signal: AbortSignal.timeout(12000) }).catch(() => null);
  let html = response && response.ok ? await response.text() : "";

  if ((!html || response?.status !== 200) && source === "qidian") {
    sourceUrl = `https://m.qidian.com/book/${sourceId}/`;
    const mRes = await fetch(sourceUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15",
        Accept: "text/html"
      },
      signal: AbortSignal.timeout(12000)
    }).catch(() => null);
    if (mRes && mRes.ok) {
      html = await mRes.text();
    }
  }

  if (!html) return null;
  const decode = (value) => String(value || "").replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const meta = (names) => {
    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i")) || html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"));
      if (match) return decode(match[1]);
    }
    return "";
  };
  const jsonValue = (keys) => {
    for (const key of keys) { const match = html.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "i")); if (match) return decode(match[1]); }
    return "";
  };
  const title = meta(["og:novel:book_name", "og:title"]) || jsonValue(["bookName", "book_name", "title"]) || (html.match(/<title>([^<]+)<\/title>/i)?.[1] ? decode(html.match(/<title>([^<]+)<\/title>/i)[1]).replace(/_.*$/, "") : "");
  if (!title) return null;
  return {
    source,
    sourceId,
    title,
    author: meta(["og:novel:author"]) || jsonValue(["author", "authorName"]),
    cover: meta(["og:image"]) || jsonValue(["thumbUrl", "coverUrl", "cover"]),
    description: meta(["description", "og:description"]) || jsonValue(["abstract", "description"]),
    sourceUrl: source === "qidian" ? `https://book.qidian.com/info/${sourceId}/` : sourceUrl
  };
}

async function dispatchCrawler({ source, sourceId }, env) {
  if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_REPOSITORY) throw fail(503, "Chưa cấu hình GitHub dispatch cho crawler.");
  const targetBookId = source === "qidian" ? `qidian-${sourceId}` : source === "bianhua" ? `bianhua-${sourceId}` : sourceId;
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/fanqie-crawler.yml/dispatches`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "tram-chu-admin" },
    body: JSON.stringify({ ref: env.GITHUB_DISPATCH_REF || "main", inputs: { target_book_id: targetBookId, source } }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    throw fail(502, `Không khởi chạy được crawler (GitHub HTTP ${response.status}: ${errorText || "lỗi không xác định"}).`);
  }
}

// ---- catalogue -------------------------------------------------------------

async function handleCatalog({ request, env }) {
  await requireAdmin(request, env);
  const db = requireSupabase(env);

  if (request.method === "DELETE") {
    const body = await readJson(request);
    const id = String(body?.id || "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) throw fail(400, "ID truyện không hợp lệ.");

    const rows = await db.request("books", { query: `?select=id,title,source,source_id&id=eq.${encodeURIComponent(id)}` });
    const book = rows?.[0];
    if (!book) throw fail(404, "Không tìm thấy truyện cần xóa.");

    // Stop the crawler picking it straight back up.
    if (book.source === "fanqie" && /^\d{10,30}$/.test(String(book.source_id || ""))) {
      const state = crawlerState(env);
      const config = await state.readConfig();
      await state.writeConfig({
        excludedSourceIds: [...new Set([...(config.excludedSourceIds || []), String(book.source_id)])]
      });
    }

    const cleanupErrors = [];
    const storage = readerStorage(env);
    try {
      const [bookObjects, jobObjects] = await Promise.all([
        storage.list(`books/${id}/`),
        storage.list(`jobs/${id}/`)
      ]);
      const keys = [
        ...bookObjects.map((object) => object.key),
        ...jobObjects.map((object) => object.key),
        `covers/${id}.jpg`,
        `covers/${id}.jpeg`,
        `covers/${id}.png`,
        `covers/${id}.webp`
      ];
      await storage.removeMany(keys);

      const translationConfig = await readTranslationConfig(storage);
      if (translationConfig.focusBookId === id) {
        await writeTranslationConfig(storage, { focusBookId: "" });
      }
    } catch (error) {
      cleanupErrors.push(`Reader storage: ${error.message}`);
    }

    const archive = privateStorage(env);
    if (archive) {
      try {
        const objects = await archive.list(`archives/${id}`);
        await archive.removeMany(objects.map((object) => object.key));
      } catch (error) {
        cleanupErrors.push(`Private archive: ${error.message}`);
      }
    }

    try {
      await db.request("chapters", { method: "DELETE", query: `?book_id=eq.${encodeURIComponent(id)}` });
      await db.request("book_categories", { method: "DELETE", query: `?book_id=eq.${encodeURIComponent(id)}` });
      await db.request("books", { method: "DELETE", query: `?id=eq.${encodeURIComponent(id)}` });
    } catch (error) {
      cleanupErrors.push(`Supabase: ${error.message}`);
      // Keep it invisible even if a related table prevented permanent deletion.
      await db.upsertBook({ id, title: book.title, published: false }).catch(() => {});
    }

    return json({
      deleted: { id, title: book.title },
      cleanupFailed: cleanupErrors.length > 0,
      cleanupErrors,
      catalog: await republish(env)
    });
  }

  if (request.method !== "POST") return methodNotAllowed("POST, DELETE");

  const body = await readJson(request);
  const id = String(body?.id || "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) throw fail(400, "ID truyện không hợp lệ.");

  const existing = (await db.request("books", { query: `?select=*&id=eq.${encodeURIComponent(id)}` }))?.[0];
  if (!existing) throw fail(404, "Không tìm thấy truyện. Truyện mới được thêm qua ingest.");

  // Only the editable fields; provenance and counts belong to ingest.
  await db.upsertBook({
    id,
    title: text(body.title, 300) || existing.title,
    author: text(body.author, 200),
    description: text(body.description, 5000),
    cover: text(body.cover, 500) || existing.cover_url,
    status: text(body.status, 100) || existing.status,
    featured: Boolean(body.featured),
    published: body.published !== false,
    revision: existing.revision,
    totalChapters: existing.total_chapters,
    translatedChapters: existing.translated_chapters,
    source: existing.source,
    sourceId: existing.source_id,
    sourceUrl: existing.source_url,
    lastCrawledAt: existing.last_crawled_at
  });

  // Genre is normalized through the same category relation used by the
  // crawler and public catalog. The books table intentionally has no genre
  // column, so ignoring this link made the admin edit appear to save while the
  // website continued showing the previous category.
  const genreSlug = categorySlugForLabel(body.genre);
  const genreDefinition = genreSlug ? CATEGORY_DEFINITIONS[genreSlug] : null;
  if (genreDefinition) {
    const [category] = await db.upsertCategories([{
      slug: genreSlug,
      name: genreDefinition.label,
      sourceId: genreDefinition.categoryIds?.[0] ?? null
    }]);
    await db.setBookCategory(id, category?.id || null);
  } else if (String(body.genre || "").trim() === "") {
    await db.setBookCategory(id, null);
  }

  const catalog = await republish(env);
  const book = catalog.books.find((item) => item.id === id) || { id };
  return json({ book, catalog });
}

// The catalogue the reader loads is a static object on R2, so any admin change
// has to republish it or the change is invisible.
async function republish(env) {
  const storage = readerStorage(env);
  return publishCatalogSnapshot({
    storage,
    env,
    site: { name: "Trạm Chữ", tagline: "Một góc đọc truyện Trung được tuyển chọn và dịch." }
  });
}

// ---- analytics -------------------------------------------------------------

// ---- translation status ----------------------------------------------------

async function readStorageJson(storage, key) {
  try {
    const raw = await storage.get(key);
    if (!raw) return null;
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
}

async function handleTranslateStatus({ request, env }) {
  await requireAdmin(request, env);
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");

  if (request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    if (String(body?.action || "").startsWith("gemini-web")) {
      throw fail(410, "Điều khiển Gemini Web trên dashboard đã được gỡ; chỉ chạy reviewer bằng file BAT trên máy local.");
    }
    if (body?.action === "focus") {
      const storage = readerStorage(env);
      const focusBookId = String(body?.focusBookId || "").trim();
      if (focusBookId) {
        const catalogRaw = await storage.get("catalog/latest.json").catch(() => null);
        const catalog = catalogRaw ? JSON.parse(catalogRaw.toString("utf8")) : { books: [] };
        if (!(catalog.books || []).some((book) => book.id === focusBookId)) {
          throw fail(400, "Bộ truyện được chọn không còn trong thư viện.");
        }
      }
      const config = await writeTranslationConfig(storage, { focusBookId });
      let dispatchStarted = false;
      if (env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPOSITORY) {
        try {
          await dispatchTranslationWorkflow(env, {
            book: focusBookId,
            budget: "5000",
            replaceCurrent: true
          });
          dispatchStarted = true;
        } catch (error) {
          console.error("Unable to replace translation run after focus change:", error.message);
        }
      }
      return json({
        success: true,
        config,
        dispatchStarted,
        message: focusBookId
          ? dispatchStarted
            ? "Đã lưu ưu tiên và đang chuyển worker sang bộ truyện này ngay."
            : "Đã lưu bộ truyện ưu tiên; worker sẽ áp dụng ở lượt chạy kế tiếp."
          : dispatchStarted
            ? "Đã chuyển về tự động và đang khởi động lại worker."
            : "Đã chuyển về chế độ tự động chọn bộ truyện."
      });
    }

    if (!env.GITHUB_DISPATCH_TOKEN || !env.GITHUB_REPOSITORY) {
      throw fail(503, "Chưa cấu hình GITHUB_DISPATCH_TOKEN / GITHUB_REPOSITORY.");
    }
    const { book, budget } = normalizeTranslationDispatch(body);

    await dispatchTranslationWorkflow(env, { book, budget });

    return json({ success: true, message: "Đã kích hoạt worker dịch trên GitHub Actions thành công!" }, 202);
  }

  let status = null;
  let config = { schema: 1, focusBookId: "", updatedAt: "" };
  let publishedBookIds = null;
  try {
    {
      const storage = readerStorage(env);
      config = await readTranslationConfig(storage);
      const catalogRaw = await storage.get("catalog/latest.json").catch(() => null);
      if (catalogRaw) {
        const catalog = JSON.parse(catalogRaw.toString("utf8"));
        if (Array.isArray(catalog.books)) {
          publishedBookIds = new Set(catalog.books.map((book) => book.id));
        }
      }
      const raw = await storage.get("jobs/translate-status.json").catch(() => null);
      if (raw) status = JSON.parse(raw.toString("utf8"));

      // Status is a heartbeat snapshot and can outlive a deleted book. Never
      // expose those stale entries to the dashboard, and release a stale focus
      // so the next worker run can select a real published title.
      if (publishedBookIds) {
        if (Array.isArray(status?.queue)) {
          status.queue = status.queue.filter((job) => publishedBookIds.has(job.bookId));
        }
        if (Array.isArray(status?.recentActivity)) {
          status.recentActivity = status.recentActivity.filter((activity) => publishedBookIds.has(activity.bookId));
        }
        if (config.focusBookId && !publishedBookIds.has(config.focusBookId)) {
          config = await writeTranslationConfig(storage, { focusBookId: "" });
        }
        if (status?.currentBookId && !publishedBookIds.has(status.currentBookId)) {
          status = {
            ...status,
            state: "idle",
            currentBookId: "",
            currentBookTitle: "",
            currentChapter: 0,
            currentCompleted: 0,
            currentTotalChapters: 0,
            message: "Truyện của trạng thái cũ đã bị xóa; đang chờ worker chọn bộ tiếp theo."
          };
        }
      }
    }
    if (!status && privateStorage(env)) {
      const archive = privateStorage(env);
      const raw = await archive.get("jobs/translate-status.json").catch(() => null);
      if (raw) status = JSON.parse(raw.toString("utf8"));
    }
  } catch {}

  if (!status) {
    status = {
      state: "idle",
      message: "Chưa có dữ liệu từ worker dịch (đang chờ phiên chạy tiếp theo hoặc worker vừa khởi động).",
      updatedAt: null,
      translatedThisRun: 0,
      spentRequests: 0,
      queue: []
    };
  }

  // Heartbeat timeout check: 5 minutes
  const beat = status.updatedAt || status.finishedAt;
  const heartbeatStale = Boolean(beat && Date.now() - new Date(beat).getTime() > 5 * 60 * 1000);
  const isRunning = status.state === "running" && !heartbeatStale;
  if (status.state === "running" && heartbeatStale) {
    status.state = "idle";
    status.message = "Worker đã dừng hoặc mất tín hiệu kết nối (quá 5 phút không có nhịp tim).";
  }

  // Calculate detailed worker life state & stop reasons
  const deadKeys = Number(status.deadKeyCount || 0);
  const totalKeys = Number(status.activeKeyCount || 0);
  const dailyExhausted = Number(status.dailyExhaustedKeyCount || 0);
  const readyKeys = Number(status.readyKeyCount || 0);
  const isQuotaPaused = status.state === "paused_quota" || status.activityState === "waiting_quota";

  let stopReason = "idle";
  let stopReasonTitle = "Hệ thống đang nghỉ";
  let stopReasonDetails = "Không có tác vụ dịch đang chạy.";

  if (isRunning) {
    stopReason = "running";
    stopReasonTitle = "🟢 Worker đang hoạt động bình thường (Online)";
    stopReasonDetails = `Worker đang xử lý theo thời gian thực (Nhịp tim gần nhất: ${describeTimeAgo(beat)}).`;
  } else if (isQuotaPaused || (totalKeys > 0 && dailyExhausted >= totalKeys) || (totalKeys > 0 && readyKeys === 0 && dailyExhausted > 0)) {
    stopReason = "quota_tpd_rpd";
    stopReasonTitle = "🟡 Tạm dừng chờ hồi Quota (Hết RPD / TPD ngày)";
    const resumesText = status.resumesAt ? ` Dự kiến tự động tiếp tục vào ${new Date(status.resumesAt).toLocaleTimeString("vi-VN")}.` : "";
    stopReasonDetails = `Đã chạm trần hạn mức ngày của cụm Google Gemini API (1.500 requests/ngày hoặc 1M tokens/ngày).${resumesText} Bạn có thể nạp thêm API Key mới để chạy tiếp ngay.`;
  } else if (totalKeys > 0 && deadKeys >= totalKeys) {
    stopReason = "all_keys_dead";
    stopReasonTitle = "🔴 Toàn bộ API Key bị lỗi / vô hiệu hóa";
    stopReasonDetails = "Tất cả API Key Gemini trong hệ thống đã bị thu hồi hoặc gặp lỗi 401/403. Vui lòng kiểm tra và thay thế trong tab 'Sức khỏe API Keys'.";
  } else if (status.state === "completed" || (Array.isArray(status.queue) && status.queue.length === 0 && Number(status.translatedThisRun || 0) > 0)) {
    stopReason = "completed_all";
    stopReasonTitle = "🎉 Đã hoàn tất quét toàn bộ thư viện hôm nay";
    stopReasonDetails = "Tất cả các bộ truyện trong hệ thống đã được quét hậu kiểm và đạt chuẩn chất lượng 100%.";
  } else if (heartbeatStale) {
    stopReason = "stale_offline";
    stopReasonTitle = "🔴 Worker đã dừng / Mất tín hiệu (Offline)";
    stopReasonDetails = `Tiến trình worker đã kết thúc hoặc bị gián đoạn (Nhịp tim cuối: ${describeTimeAgo(beat)}). Bấm 'Dịch ngay' hoặc khởi động lại daemon để tiếp tục.`;
  } else if (status.lastError) {
    stopReason = "error";
    stopReasonTitle = "⚠️ Tạm dừng do phát sinh lỗi";
    stopReasonDetails = `Lỗi ghi nhận: ${status.lastError}`;
  }

  // Build list of books scanned/processed today
  const dailyScannedBooks = [];
  const scannedMap = new Map();

  // 1. Current active book if any
  if (status.currentBookId) {
    scannedMap.set(status.currentBookId, {
      bookId: status.currentBookId,
      bookTitle: status.currentBookTitle || status.currentBookId,
      scannedChapters: Number(status.currentCompleted || status.currentChapter || 0),
      totalChapters: Number(status.currentTotalChapters || 0),
      repairedChapters: Number(status.translatedThisRun || 0),
      fluencyScore: 10,
      status: isRunning ? "scanning" : (isQuotaPaused ? "paused_quota" : "done"),
      statusLabel: isRunning ? "Đang quét & tái dịch..." : (isQuotaPaused ? "Tạm dừng chờ quota" : "Đã quét trong phiên"),
      lastScannedAt: status.updatedAt || new Date().toISOString()
    });
  }

  // 2. From recent activity / daily logs
  if (Array.isArray(status.recentActivity)) {
    for (const act of status.recentActivity) {
      if (!act || !act.bookId) continue;
      const existing = scannedMap.get(act.bookId);
      const count = Number(act.count || 1);
      if (existing) {
        existing.repairedChapters = Math.max(existing.repairedChapters, count);
        if (act.at && new Date(act.at).getTime() > new Date(existing.lastScannedAt).getTime()) {
          existing.lastScannedAt = act.at;
        }
      } else {
        scannedMap.set(act.bookId, {
          bookId: act.bookId,
          bookTitle: act.bookTitle || act.bookId,
          scannedChapters: Number(act.chapterNumber || count),
          totalChapters: Number(act.totalChapters || 0),
          repairedChapters: count,
          fluencyScore: 10,
          status: "done",
          statusLabel: "Đã chuẩn hóa hoàn tất",
          lastScannedAt: act.at || new Date().toISOString()
        });
      }
    }
  }

  // 3. From status.dailyScannedBooks if present
  if (Array.isArray(status.dailyScannedBooks)) {
    for (const b of status.dailyScannedBooks) {
      if (b && b.bookId) {
        scannedMap.set(b.bookId, { ...scannedMap.get(b.bookId), ...b });
      }
    }
  }

  status.workerAlive = isRunning;
  status.stopReason = stopReason;
  status.stopReasonTitle = stopReasonTitle;
  status.stopReasonDetails = stopReasonDetails;
  status.dailyScannedBooks = Array.from(scannedMap.values());
  status.focusBookId = config.focusBookId;
  status.selectionMode = config.focusBookId ? "focused" : "automatic";
  return json({ status, config });
}

function describeTimeAgo(isoString) {
  if (!isoString) return "Chưa rõ";
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(isoString).getTime()) / 1000));
  if (diffSec < 60) return `${diffSec} giây trước`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHour = Math.floor(diffMin / 60);
  return `${diffHour} giờ trước`;
}

async function dispatchTranslationWorkflow(env, { book = "", budget = "5000", replaceCurrent = false } = {}) {
  const response = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/workflows/translate-worker.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "tram-chu-admin"
        },
        body: JSON.stringify({
          ref: env.GITHUB_DISPATCH_REF || "main",
          inputs: {
            book,
            budget,
            replace_current: replaceCurrent ? "true" : "false"
          }
        }),
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      // GitHub's diagnostic can echo workflow inputs. Status is sufficient here,
      // and keeping the body out of logs prevents attacker-controlled data from
      // becoming an operational log-injection surface.
      console.error("Workflow dispatch translate-worker failed:", response.status);
      throw fail(502, `Không gọi được GitHub Actions translate worker (HTTP ${response.status}).`);
    }
}

// ---- analytics -------------------------------------------------------------

// Reads the aggregated view, never raw events. RLS blocks the anon key from
// reading analytics_events at all, so this needs the service role - which is why
// it lives here and not in the browser.
async function handleAnalytics({ request, env }) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  await requireAdmin(request, env);

  const db = createSupabase(env);
  if (!db) {
    return json({ summary: { storageReady: false }, days: [], books: [] });
  }

  const [rows, topBooks, bookmarks] = await Promise.all([
    db.readAnalyticsDaily().catch((error) => {
      console.error("Analytics read failed:", error.message);
      return [];
    }),
    db.readTopBooks?.().catch(() => []) || [],
    db.readUserBookmarkCount?.().catch(() => 0) || 0
  ]);

  return json(summarizeDaily(rows, topBooks, bookmarks));
}

function summarizeDaily(rows, topBooks = [], bookmarks = 0) {
  const days = (rows || []).map((row) => ({
    day: String(row.day || "").slice(0, 10),
    visits: Number(row.visits || 0),
    reads: Number(row.reads || 0),
    sessions: Number(row.sessions || row.visits || 0)
  }));
  const total = (field) => days.reduce((sum, day) => sum + (day[field] || 0), 0);
  const recent = (count, field) => days.slice(0, count).reduce((sum, day) => sum + (day[field] || 0), 0);
  const today = days[0] || { visits: 0, reads: 0, sessions: 0 };

  return {
    summary: {
      storageReady: true,
      today: { visits: today.visits, reads: today.reads, sessions: today.sessions },
      last7: { visits: recent(7, "visits"), reads: recent(7, "reads"), sessions: recent(7, "sessions") },
      last30: { visits: recent(30, "visits"), reads: recent(30, "reads"), sessions: recent(30, "sessions") },
      allTime: { visits: total("visits"), reads: total("reads"), sessions: total("sessions") },
      bookmarks,
      firstDay: days.length ? days[days.length - 1].day : ""
    },
    days,
    books: topBooks
  };
}

// ---- admin users -----------------------------------------------------------

async function handleAdminUsers({ request, env }) {
  if (request.method !== "GET") return methodNotAllowed("GET");
  await requireAdmin(request, env);

  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    return json({
      totalUsers: 0,
      active7Days: 0,
      totalChaptersRead: 0,
      totalExp: 0,
      users: []
    });
  }

  // 1. Fetch Auth Users, Leaderboard profiles & Bookmarks concurrently
  const [authUsersRes, profilesRes, bookmarksRes] = await Promise.all([
    fetch(`${url}/auth/v1/admin/users?page=1&per_page=1000`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000)
    }).catch(() => null),
    fetch(`${url}/rest/v1/reader_leaderboard?select=id,display_name,school,exp,chapters_read,level_title,badge_class,avatar_url,updated_at&limit=1000`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000)
    }).catch(() => null),
    fetch(`${url}/rest/v1/user_bookmark_counts?select=user_id,bookmark_count&limit=1000`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000)
    }).catch(() => null)
  ]);

  let authUsers = [];
  if (authUsersRes && authUsersRes.ok) {
    const data = await authUsersRes.json().catch(() => ({}));
    authUsers = Array.isArray(data.users) ? data.users : (Array.isArray(data) ? data : []);
  }

  let profiles = [];
  if (profilesRes && profilesRes.ok) {
    profiles = await profilesRes.json().catch(() => []);
    if (!Array.isArray(profiles)) profiles = [];
  }

  let bookmarks = [];
  if (bookmarksRes && bookmarksRes.ok) {
    bookmarks = await bookmarksRes.json().catch(() => []);
    if (!Array.isArray(bookmarks)) bookmarks = [];
  } else {
    // Rolling-deploy compatibility: code may reach Pages a few minutes before
    // migration 0005 creates the aggregate view.
    const legacy = await fetch(`${url}/rest/v1/user_bookmarks?select=user_id&limit=1000`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10000)
    }).catch(() => null);
    if (legacy?.ok) {
      const rows = await legacy.json().catch(() => []);
      const counts = new Map();
      for (const row of Array.isArray(rows) ? rows : []) {
        if (row.user_id) counts.set(row.user_id, (counts.get(row.user_id) || 0) + 1);
      }
      bookmarks = [...counts].map(([user_id, bookmark_count]) => ({ user_id, bookmark_count }));
    }
  }

  // Map bookmarks by user_id
  const bookmarkCounts = {};
  for (const bm of bookmarks) {
    if (bm.user_id) {
      bookmarkCounts[bm.user_id] = Number(bm.bookmark_count) || 0;
    }
  }

  // Map profiles by id
  const profileMap = new Map();
  for (const p of profiles) {
    if (p.id) profileMap.set(p.id, p);
  }

  // Set of processed user IDs
  const processedIds = new Set();
  const mergedUsers = [];
  const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
  let active7DaysCount = 0;
  let totalChaptersRead = 0;
  let totalExp = 0;

  for (const u of authUsers) {
    const meta = u.user_metadata || {};
    const email = String(u.email || meta.email || "").trim();
    if (!email || u.is_anonymous) continue;

    processedIds.add(u.id);
    const p = profileMap.get(u.id) || {};
    const fullName = meta.full_name || meta.name || "";
    const avatarUrl = meta.avatar_url || meta.picture || p.avatar_url || "";
    const displayName = fullName || email.split("@")[0] || "Người dùng";
    const chaptersRead = Number(p.chapters_read) || 0;
    const activityCandidates = [u.last_sign_in_at, p.updated_at]
      .filter(Boolean)
      .map((ts) => ({ ts, ms: new Date(ts).getTime() }))
      .filter((entry) => Number.isFinite(entry.ms))
      .sort((a, b) => b.ms - a.ms);
    const lastActive = activityCandidates.length ? activityCandidates[0].ts : null;
    const isRecentlyActive = lastActive && new Date(lastActive).getTime() > sevenDaysAgo;
    if (isRecentlyActive) active7DaysCount++;

    totalChaptersRead += chaptersRead;

    mergedUsers.push({
      id: u.id,
      email,
      fullName,
      displayName,
      avatarUrl,
      chaptersRead,
      bookmarkCount: bookmarkCounts[u.id] || 0,
      createdAt: u.created_at,
      lastSignInAt: u.last_sign_in_at,
      lastActiveAt: lastActive,
      isGuest: false
    });
  }

  // Sort by most recently active, then chapters read
  mergedUsers.sort((a, b) => {
    const timeDiff = new Date(b.lastActiveAt || 0).getTime() - new Date(a.lastActiveAt || 0).getTime();
    if (timeDiff !== 0) return timeDiff;
    return (b.chaptersRead || 0) - (a.chaptersRead || 0);
  });

  return json({
    totalUsers: mergedUsers.length,
    active7Days: active7DaysCount,
    totalChaptersRead,
    totalExp,
    users: mergedUsers
  });
}

// ---- admin live chat moderation --------------------------------------------

async function handleAdminChat({ request, env, url }) {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  await requireAdmin(request, env);

  const supaUrl = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supaUrl || !serviceKey) {
    throw fail(503, "Chưa cấu hình Supabase cho phòng chat.");
  }

  const headers = {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    "Content-Type": "application/json"
  };

  if (request.method === "GET") {
    const room = String(url.searchParams.get("room") || "").trim();
    const roomFilter = room && room !== "all" ? `&room_id=eq.${encodeURIComponent(room)}` : "";
    const [msgRes, bansRes] = await Promise.all([
      fetch(`${supaUrl}/rest/v1/chat_messages?select=id,room_id,user_id,author_name,avatar_url,content,reply_to_author,book_ref_id,book_ref_title,book_ref_chapter,is_pinned,is_admin,created_at${roomFilter}&order=created_at.desc&limit=100`, {
        headers,
        signal: AbortSignal.timeout(10000)
      }),
      fetch(`${supaUrl}/rest/v1/chat_bans?select=user_id,email,reason,expires_at,created_at&order=created_at.desc&limit=100`, {
        headers,
        signal: AbortSignal.timeout(10000)
      })
    ]);

    const messages = msgRes.ok ? await msgRes.json().catch(() => []) : [];
    const bans = bansRes.ok ? await bansRes.json().catch(() => []) : [];
    const now = Date.now();
    const activeBans = (Array.isArray(bans) ? bans : []).filter(
      (b) => !b.expires_at || new Date(b.expires_at).getTime() > now
    );
    return json({
      messages: Array.isArray(messages) ? messages : [],
      bans: activeBans
    });
  }

  const body = await readJson(request);
  const action = String(body?.action || "").toLowerCase();

  if (action === "delete") {
    const id = String(body?.messageId || "").trim();
    if (!id) throw fail(400, "Thiếu ID tin nhắn cần xóa.");
    const resp = await fetch(`${supaUrl}/rest/v1/chat_messages?id=eq.${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => null);
      throw fail(resp.status >= 400 && resp.status < 500 ? 400 : 500, errBody?.message || "Không xóa được tin nhắn.");
    }
    return json({ ok: true, deletedId: id });
  }

  if (action === "pin" || action === "unpin") {
    const id = String(body?.messageId || "").trim();
    if (!id) throw fail(400, "Thiếu ID tin nhắn.");
    const resp = await fetch(`${supaUrl}/rest/v1/chat_messages?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { ...headers, Prefer: "return=representation" },
      body: JSON.stringify({ is_pinned: action === "pin" }),
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => null);
      throw fail(resp.status >= 400 && resp.status < 500 ? 400 : 500, errBody?.message || "Không cập nhật được trạng thái ghim.");
    }
    return json({ ok: true, messageId: id, isPinned: action === "pin" });
  }

  if (action === "ban") {
    const userId = String(body?.userId || "").trim();
    if (!userId) throw fail(400, "Thiếu ID người dùng cần khóa.");
    const hours = Number(body?.durationHours);
    const expiresAt = Number.isFinite(hours) && hours > 0
      ? new Date(Date.now() + hours * 3600 * 1000).toISOString()
      : null;
    const resp = await fetch(`${supaUrl}/rest/v1/chat_bans?on_conflict=user_id`, {
      method: "POST",
      headers: { ...headers, Prefer: "resolution=merge-duplicates,return=representation" },
      body: JSON.stringify({
        user_id: userId,
        email: String(body?.email || "").slice(0, 120),
        reason: String(body?.reason || "Vi phạm nội quy phòng chat").slice(0, 200),
        expires_at: expiresAt
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => null);
      throw fail(resp.status >= 400 && resp.status < 500 ? 400 : 500, errBody?.message || "Không thể khóa tài khoản này.");
    }
    return json({ ok: true, userId, expiresAt });
  }

  if (action === "unban") {
    const userId = String(body?.userId || "").trim();
    if (!userId) throw fail(400, "Thiếu ID người dùng.");
    const resp = await fetch(`${supaUrl}/rest/v1/chat_bans?user_id=eq.${encodeURIComponent(userId)}`, {
      method: "DELETE",
      headers,
      signal: AbortSignal.timeout(10000)
    });
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => null);
      throw fail(resp.status >= 400 && resp.status < 500 ? 400 : 500, errBody?.message || "Không thể mở khóa tài khoản này.");
    }
    return json({ ok: true, userId });
  }

  if (action === "announce") {
    const content = String(body?.content || "").trim();
    if (!content || content.length > 400) throw fail(400, "Nội dung thông báo phải từ 1 đến 400 ký tự.");
    const roomId = String(body?.roomId || "global").trim().replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 110) || "global";
    const row = {
      room_id: roomId,
      user_id: "00000000-0000-0000-0000-000000000001",
      author_name: String(body?.authorName || "Quản trị viên").trim().slice(0, 60),
      avatar_url: /^https:\/\//.test(String(body?.avatarUrl || "")) ? String(body.avatarUrl).slice(0, 980) : "",
      content,
      is_admin: true,
      is_pinned: Boolean(body?.pin)
    };
    if (body?.replyTo?.id) {
      row.reply_to_id = String(body.replyTo.id);
      row.reply_to_author = String(body.replyTo.author || "").slice(0, 60);
      row.reply_to_snippet = String(body.replyTo.snippet || "").slice(0, 140);
    }
    if (body?.bookRef?.id) {
      row.book_ref_id = String(body.bookRef.id).slice(0, 100);
      row.book_ref_title = String(body.bookRef.title || "").slice(0, 160);
      if (Number.isFinite(Number(body.bookRef.chapter)) && Number(body.bookRef.chapter) > 0) {
        row.book_ref_chapter = Math.floor(Number(body.bookRef.chapter));
      }
    }
    const resp = await fetch(`${supaUrl}/rest/v1/chat_messages`, {
      method: "POST",
      headers: { ...headers, Prefer: "return=representation" },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(10000)
    });
    const inserted = await resp.json().catch(() => null);
    if (!resp.ok) throw fail(resp.status >= 400 && resp.status < 500 ? 400 : 500, inserted?.message || "Không gửi được thông báo quản trị.");
    return json({ ok: true, message: Array.isArray(inserted) ? inserted[0] : inserted });
  }

  throw fail(400, "Thao tác không hợp lệ.");
}

// ---- admin community ------------------------------------------------------
async function handleAdminCommunity({ request, env }) {
  await requireAdmin(request, env);

  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;

  if (request.method === "DELETE") {
    const reqUrl = new URL(request.url);
    const id = reqUrl.searchParams.get("id");
    if (!id) throw fail(400, "Thiếu ID bình luận.");
    if (!url || !key) throw fail(503, "Supabase chưa được cấu hình.");

    const delRes = await fetch(`${url}/rest/v1/paragraph_comments?id=eq.${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { apikey: key, Authorization: `Bearer ${key}` }
    });
    if (!delRes.ok) throw fail(delRes.status, "Không thể xóa bình luận.");
    return json({ ok: true, message: "Đã xóa bình luận thành công." });
  }

  if (request.method !== "GET") return methodNotAllowed("GET, DELETE");

  // Fetch comments & book list from Supabase
  let comments = [];
  let books = [];

  if (url && key) {
    const [commentsRes, booksRes] = await Promise.all([
      fetch(`${url}/rest/v1/paragraph_comments?select=id,book_id,chapter_index,paragraph_index,author_name,content,likes_count,created_at&order=created_at.desc&limit=300`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10000)
      }).catch(() => null),
      fetch(`${url}/rest/v1/books?select=id,title,author&limit=500`, {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(10000)
      }).catch(() => null)
    ]);

    if (commentsRes?.ok) comments = (await commentsRes.json().catch(() => [])) || [];
    if (booksRes?.ok) books = (await booksRes.json().catch(() => [])) || [];
  }

  const bookMap = new Map();
  for (const b of books) {
    if (b.id) bookMap.set(b.id, b);
  }

  const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
  let todayCommentsCount = 0;
  const bookCommentCountMap = new Map();

  const formattedComments = (Array.isArray(comments) ? comments : []).map((c) => {
    const b = bookMap.get(c.book_id) || {};
    const createdAtTime = new Date(c.created_at).getTime();
    if (createdAtTime > oneDayAgo) todayCommentsCount++;
    const count = (bookCommentCountMap.get(c.book_id) || 0) + 1;
    bookCommentCountMap.set(c.book_id, count);

    return {
      id: c.id,
      bookId: c.book_id,
      bookTitle: b.title || c.book_id,
      chapterIndex: Number(c.chapter_index) || 0,
      chapterNumber: (Number(c.chapter_index) || 0) + 1,
      paragraphIndex: Number(c.paragraph_index) || 0,
      authorName: c.author_name || "Độc giả",
      content: c.content || "",
      likesCount: Number(c.likes_count) || 0,
      createdAt: c.created_at
    };
  });

  let topBookId = "";
  let topBookCount = 0;
  for (const [bid, cnt] of bookCommentCountMap.entries()) {
    if (cnt > topBookCount) {
      topBookCount = cnt;
      topBookId = bid;
    }
  }
  const topBookObj = bookMap.get(topBookId);
  const topBookTitle = topBookObj ? topBookObj.title : (topBookId || "Chưa có");

  return json({
    ok: true,
    stats: {
      totalComments: formattedComments.length,
      todayComments: todayCommentsCount,
      topDiscussedBook: topBookTitle
    },
    comments: formattedComments
  });
}

// ---- admin QA queue --------------------------------------------------------
async function handleAdminQa({ request, env }) {
  await requireAdmin(request, env);
  let storage = null;
  const sourceErrors = [];
  try {
    storage = readerStorage(env);
  } catch (err) {
    if (request.method === "POST") throw err;
    sourceErrors.push(`storage: ${err.message || "Chưa cấu hình R2 binding."}`);
  }

  if (request.method === "POST") {
    requireSameOrigin(request);
    if (!storage) throw fail(503, "Chưa cấu hình R2 Storage.");
    const body = await readJson(request);
    const action = String(body?.action || "");
    if (action === "dismiss-report" || action === "delete-report") {
      const id = String(body?.id || "");
      const doc = await readStorageJson(storage, "reports/reader-issues.json") || { reports: [] };
      const reports = Array.isArray(doc.reports) ? doc.reports : [];
      const nextReports = action === "delete-report"
        ? reports.filter((report) => String(report.id) !== id)
        : reports.map((report) => String(report.id) === id
          ? { ...report, status: "dismissed", updatedAt: new Date().toISOString() }
          : report);
      await storage.put("reports/reader-issues.json", JSON.stringify({ ...doc, updatedAt: new Date().toISOString(), reports: nextReports }, null, 2), { cacheControl: "private, no-store" });
      return json({ ok: true, message: action === "delete-report" ? "Đã xóa báo lỗi khỏi hàng chờ." : "Đã ẩn báo lỗi khỏi hàng chờ." });
    }

    if (action === "approve-glossary") {
      const bookId = String(body?.bookId || "").trim();
      const sourceTerm = String(body?.sourceTerm || "").trim().slice(0, 80);
      const suggestedTerm = String(body?.suggestedTerm || "").trim().slice(0, 120);
      if (!bookId || !sourceTerm || !suggestedTerm) throw fail(400, "Thiếu thông tin thuật ngữ.");
      const glossaryKey = `glossary/${bookId}.json`;
      const glossary = await readStorageJson(storage, glossaryKey) || {};
      glossary[sourceTerm] = suggestedTerm;
      await storage.put(glossaryKey, JSON.stringify(glossary, null, 2), { cacheControl: "public, max-age=60" });
      await markGlossarySuggestion(env, body?.id, "approved");
      return json({ ok: true, message: `Đã duyệt thuật ngữ: ${sourceTerm} -> ${suggestedTerm}` });
    }

    if (action === "reject-glossary") {
      await markGlossarySuggestion(env, body?.id, "rejected");
      return json({ ok: true, message: "Đã từ chối gợi ý thuật ngữ." });
    }

    throw fail(400, "Hành động QA không hợp lệ.");
  }

  if (request.method !== "GET") return methodNotAllowed("GET, POST");

  let reportsDoc = null;
  let translationStatus = null;
  if (storage) {
    try {
      reportsDoc = await readStorageJson(storage, "reports/reader-issues.json");
    } catch (error) {
      sourceErrors.push(`reports: ${error.message}`);
    }
    try {
      translationStatus = await readStorageJson(storage, "jobs/translate-status.json");
    } catch (error) {
      sourceErrors.push(`status: ${error.message}`);
    }
    if (!translationStatus && env.NOVEL_ARCHIVE) {
      try {
        const archive = createR2BindingStorage(env.NOVEL_ARCHIVE);
        translationStatus = await readStorageJson(archive, "jobs/translate-status.json");
      } catch {}
    }
  }

  let failedChapters = [];
  let glossarySuggestions = [];
  if (storage) {
    try {
      failedChapters = await listQaChapters(storage, translationStatus);
    } catch (error) {
      sourceErrors.push(`failed-chapters: ${error.message}`);
    }
  }
  try {
    glossarySuggestions = await listGlossarySuggestions(env);
  } catch (error) {
    sourceErrors.push(`glossary: ${error.message}`);
  }
  const reports = (Array.isArray(reportsDoc?.reports) ? reportsDoc.reports : [])
    .filter((report) => report.status !== "dismissed")
    .slice(0, 80);
  return json({
    ok: true,
    summary: {
      reports: reports.length,
      failedChapters: failedChapters.length,
      glossarySuggestions: glossarySuggestions.length,
      workerState: translationStatus?.state || "idle",
      currentBookTitle: translationStatus?.currentBookTitle || "",
      currentChapter: Number(translationStatus?.currentChapter || 0),
      lastSuccessAt: translationStatus?.lastSuccessAt || ""
    },
    reports,
    failedChapters,
    glossarySuggestions,
    warnings: sourceErrors
  });
}

async function listQaChapters(storage, translationStatus) {
  if (!storage) return [];
  const rows = [];

  if (Array.isArray(translationStatus?.failedChapters)) {
    return translationStatus.failedChapters.slice(0, 50);
  }

  try {
    const objects = await storage.list("jobs/").catch(() => []);
    const queueKeys = (Array.isArray(objects) ? objects : [])
      .map((item) => item.key)
      .filter((key) => /^jobs\/[^/]+\/translation\.json$/.test(key))
      .slice(0, 8);

    const jobResults = await Promise.all(
      queueKeys.map(async (key) => {
        try {
          const state = await readStorageJson(storage, key);
          if (!state || !Array.isArray(state.chapters)) return [];
          const index = await readStorageJson(storage, `books/${state.bookId}/index.json`);
          const title = index?.title || state.bookId;
          const bookFailed = [];
          for (const entry of state.chapters) {
            if (!["failed", "retrying"].includes(entry.status)) continue;
            bookFailed.push({
              bookId: state.bookId,
              bookTitle: title,
              revision: state.revision,
              chapter: Number(entry.n || 0),
              status: entry.status,
              attempts: Number(entry.attempts || 0),
              lastError: String(entry.lastError || "").slice(0, 240),
              nextAttemptAt: Number(entry.nextAttemptAt || 0),
              updatedAt: state.updatedAt || ""
            });
          }
          return bookFailed;
        } catch {
          return [];
        }
      })
    );

    for (const items of jobResults) {
      if (Array.isArray(items)) rows.push(...items);
    }
  } catch {}

  return rows
    .sort((a, b) => {
      if (a.status !== b.status) return a.status === "failed" ? -1 : 1;
      return b.attempts - a.attempts;
    })
    .slice(0, 50);
}

async function listGlossarySuggestions(env) {
  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return [];
  const timeoutOptions = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? { signal: AbortSignal.timeout(10000) }
    : {};
  const response = await fetch(`${url}/rest/v1/glossary_suggestions?select=id,book_id,source_term,suggested_term,context_snippet,note,status,created_at&status=eq.pending&order=created_at.desc&limit=100`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    ...timeoutOptions
  }).catch(() => null);
  if (!response?.ok) return [];
  const rows = await response.json().catch(() => []);
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: row.id,
    bookId: row.book_id || "",
    sourceTerm: row.source_term || "",
    suggestedTerm: row.suggested_term || "",
    contextSnippet: row.context_snippet || "",
    note: row.note || "",
    createdAt: row.created_at || ""
  }));
}

async function markGlossarySuggestion(env, id, status) {
  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key || !id) return;
  const timeoutOptions = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? { signal: AbortSignal.timeout(10000) }
    : {};
  await fetch(`${url}/rest/v1/glossary_suggestions?id=eq.${encodeURIComponent(String(id))}`, {
    method: "PATCH",
    headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
    ...timeoutOptions
  }).catch(() => null);
}

// ---- shared ----------------------------------------------------------------

function readerStorage(env) {
  // Drive is now the canonical reader store. Keep the binding fallback solely
  // for older test/development deployments that have not received Drive OAuth.
  if (env.GOOGLE_DRIVE_CLIENT_ID && env.GOOGLE_DRIVE_CLIENT_SECRET && env.GOOGLE_DRIVE_REFRESH_TOKEN) {
    return createDriveStorage(env);
  }
  const bucket = env.NOVEL_STORAGE || env.R2_READER || env.R2_STORAGE || env.STORAGE || env.NOVEL_ARCHIVE;
  if (!bucket) throw fail(503, "Thiếu R2 binding NOVEL_STORAGE hoặc R2_READER.");
  return createR2BindingStorage(bucket, { publicBase: env.R2_PUBLIC_BASE_URL });
}

function privateStorage(env) {
  if (hasDriveStorage(env)) return createDriveStorage(env);
  if (env.NOVEL_ARCHIVE) return createR2BindingStorage(env.NOVEL_ARCHIVE);
  return null;
}

function crawlerState(env) {
  const storage = privateStorage(env);
  if (!storage) throw fail(503, "Thiếu private storage cho crawler.");
  return createCrawlerState({
    // Crawler state is operational, so it is not exposed through reader routes.
    storage,
    readerStorage: readerStorage(env),
    db: createSupabase(env) || false
  });
}

function requireSupabase(env) {
  const db = createSupabase(env);
  if (!db) throw fail(503, "Chưa cấu hình Supabase trên Worker.");
  return db;
}

async function isAdmin(request, env) {
  return verifySessionToken(readCookie(request, COOKIE_NAME), env.LIBRARY_SESSION_SECRET);
}

async function requireAdmin(request, env) {
  requireSameOrigin(request);
  if (!(await isAdmin(request, env))) throw fail(401, "Phiên quản trị đã hết hạn.");
}

// A cross-site POST would otherwise ride along on the session cookie. A missing
// Origin is allowed because same-origin navigations may omit it.
function requireSameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin) return;
  try {
    if (new URL(origin).origin !== new URL(request.url).origin) throw fail(403, "Yêu cầu không hợp lệ.");
  } catch (error) {
    throw error.status ? error : fail(403, "Yêu cầu không hợp lệ.");
  }
}

function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") || "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return decodeURIComponent(part.slice(at + 1).trim());
  }
  return "";
}

function sessionCookie(value, maxAge) {
  return [
    `${COOKIE_NAME}=${value}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
    `Max-Age=${maxAge}`
  ].join("; ");
}

// ---- dynamic key storage helpers -------------------------------------------

const KEYS_STORAGE_KEY = "config/api-keys.json";

function storageForKeys(env) {
  // The Drive adapter exposes only allow-listed reader paths, so config keys in
  // Drive are private just as they were in the former archive bucket.
  return privateStorage(env);
}

const GEMINI_KEY_RE = /^(?:AIza|AQ\.)[A-Za-z0-9_.-]{14,280}$/;

function isGeminiApiKey(key) {
  return GEMINI_KEY_RE.test(String(key || "").trim());
}

async function getActiveKeyList(env) {
  const storage = storageForKeys(env);
  if (storage) {
    try {
      const raw = await storage.get(KEYS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw.toString("utf8"));
        if (Array.isArray(parsed) && parsed.length > 0) {
          const geminiStored = parsed
            .filter((k) => typeof k === "string" && isGeminiApiKey(k))
            .map((k) => k.trim());
          if (geminiStored.length > 0) return geminiStored;
        }
      }
    } catch {}
  }
  const fromEnv =
    env.GEMINI_API_KEYS ||
    env.GEMINI_API_KEY ||
    env.EPUB_STUDIO_API_KEYS ||
    "";
  const { parseApiKeys } = await import("../server/gemini.js");
  return parseApiKeys(fromEnv).filter(isGeminiApiKey);
}

async function saveActiveKeyList(env, list) {
  const storage = storageForKeys(env);
  if (!storage) throw fail(503, "Private storage chưa được cấu hình để lưu API Key.");
  const cleanList = (list || []).map((k) => String(k || "").trim()).filter(isGeminiApiKey);
  await storage.put(KEYS_STORAGE_KEY, JSON.stringify(cleanList, null, 2), {
    contentType: "application/json",
    cacheControl: "no-cache"
  });
}

// ---- admin keys health dashboard ------------------------------------------

async function handleAdminKeys({ request, env }) {
  if (request.method !== "GET" && request.method !== "POST") return methodNotAllowed("GET, POST");
  requireSameOrigin(request);

  await requireAdmin(request, env);

  const keyList = await getActiveKeyList(env);
  const model = env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const fallbackModels = env.GEMINI_FALLBACK_MODELS || "gemini-flash-lite-latest,gemini-3.6-flash,gemini-flash-latest";

  if (request.method === "POST") {
    const body = await readJson(request);
    const action = String(body?.action || "ping").toLowerCase();

    if (action === "add") {
      const newKey = String(body?.key || "").trim();
      if (!isGeminiApiKey(newKey)) {
        throw fail(400, "API Key không hợp lệ. Hệ thống chỉ sử dụng Google Gemini API Key (bắt đầu bằng 'AIza' hoặc 'AQ.').");
      }
      if (keyList.includes(newKey)) {
        throw fail(400, "Google Gemini API Key này đã tồn tại trong danh sách.");
      }
      const updatedList = [...keyList, newKey];
      await saveActiveKeyList(env, updatedList);
      return json({
        success: true,
        message: "Đã thêm Google Gemini API Key mới thành công.",
        totalKeys: updatedList.length,
        keys: updatedList.map((k, i) => ({
          id: i + 1,
          masked: k.slice(0, 8) + "..." + k.slice(-6),
          provider: "Google Gemini",
          status: "ready"
        })),
        activeModel: model,
        fallbackModels,
        dailyCapacityEstimate: `~${Math.round(updatedList.length * 1500).toLocaleString("vi-VN")} req/ngày`
      });
    }

    if (action === "delete") {
      const targetMasked = String(body?.masked || "").trim();
      const targetIndex = Number(body?.index);

      let targetKey = "";
      if (!Number.isNaN(targetIndex) && targetIndex >= 0 && targetIndex < keyList.length) {
        targetKey = keyList[targetIndex];
      } else if (targetMasked) {
        targetKey = keyList.find((k) => (k.slice(0, 8) + "..." + k.slice(-6)) === targetMasked);
      }

      if (!targetKey) {
        throw fail(404, "Không tìm thấy Google Gemini API Key cần xóa.");
      }

      if (keyList.length <= 1) {
        throw fail(400, "Hệ thống phải duy trì ít nhất 1 Google Gemini API Key đang hoạt động.");
      }

      const updatedList = keyList.filter((k) => k !== targetKey);
      await saveActiveKeyList(env, updatedList);
      return json({
        success: true,
        message: "Đã xóa Google Gemini API Key thành công.",
        totalKeys: updatedList.length,
        keys: updatedList.map((k, i) => ({
          id: i + 1,
          masked: k.slice(0, 8) + "..." + k.slice(-6),
          provider: "Google Gemini",
          status: "ready"
        })),
        activeModel: model,
        fallbackModels,
        dailyCapacityEstimate: `~${Math.round(updatedList.length * 1500).toLocaleString("vi-VN")} req/ngày`
      });
    }

    // Default action: "ping" - Probe all Gemini keys live
    const results = [];
    for (let i = 0; i < keyList.length; i++) {
      const key = String(keyList[i] || "").trim();
      const masked = key.length >= 14 ? key.slice(0, 8) + "..." + key.slice(-6) : key;
      const startTime = Date.now();

      try {
        const geminiBaseUrl = (env.GEMINI_BASE_URL || env.GOOGLE_AI_GATEWAY || "https://gateway.ai.cloudflare.com/v1/aa644d98f2377007f0fa98abcafe3d21/tram-chu/google-ai-studio").replace(/\/$/, "");
        const cfToken = env.CLOUDFLARE_API_TOKEN || "";
        const headers = {};
        if (geminiBaseUrl.includes("gateway.ai.cloudflare.com") && cfToken) {
          headers["cf-aig-authorization"] = `Bearer ${cfToken}`;
        }
        const resp = await fetch(`${geminiBaseUrl}/v1beta/models?key=${encodeURIComponent(key)}`, {
          headers,
          signal: AbortSignal.timeout(15000)
        });
        const data = await resp.json().catch(() => null);
        const ok = resp.ok;
        let status = ok ? "ready" : "error";
        let statusMessage = ok ? "Sẵn sàng (Google Gemini API)" : `Lỗi HTTP ${resp.status}`;
        let error = null;

        if (ok) {
          status = "ready";
          statusMessage = "Sẵn sàng (Google Gemini API)";
        } else if (resp.status === 429) {
          status = "tpd_limited";
          statusMessage = "Hết hạn mức Quota (Chạm RPD/TPD/RPM)";
          error = data?.error?.message || "Tạm hết quota ngày (1.500 RPD) hoặc token (1M TPM) của Gemini";
        } else if (data?.error?.message && data.error.message.includes("User location is not supported")) {
          status = "error";
          statusMessage = "Vùng IP không được Google hỗ trợ (User location not supported)";
          error = "Vùng IP của máy chủ Cloudflare không được Google Gemini hỗ trợ trực tiếp (User location is not supported). Hãy cấu hình GEMINI_BASE_URL (Cloudflare AI Gateway / Proxy US) trong Settings để mở khóa.";
        } else if (resp.status === 401 || resp.status === 403) {
          status = "error";
          statusMessage = "Key không hợp lệ / Chưa bật Gemini API";
          error = data?.error?.message || `Key không hợp lệ hoặc đã bị thu hồi (HTTP ${resp.status})`;
        } else {
          status = "error";
          statusMessage = data?.error?.message ? `Lỗi: ${data.error.message.slice(0, 80)}` : `Lỗi HTTP ${resp.status}`;
          error = data?.error?.message || `Lỗi HTTP ${resp.status}`;
        }

        results.push({
          id: i + 1,
          masked,
          provider: "Google Gemini",
          status,
          statusMessage,
          latencyMs: Date.now() - startTime,
          ok,
          error,
          usageInfo: ok ? "15 RPM · 1M TPM · 1.500 RPD" : null,
          remainingTokens: ok ? 1000000 : null,
          limitTokens: ok ? 1000000 : null,
          resetTokens: ok ? "0s" : null,
          remainingRequests: ok ? 1500 : null,
          limitRequests: ok ? 1500 : null
        });
      } catch (err) {
        results.push({
          id: i + 1,
          masked,
          provider: "Google Gemini",
          status: "error",
          statusMessage: err.message,
          error: err.message,
          ok: false
        });
      }
    }

    const healthyCount = results.filter((r) => r.ok).length;
    const dailyCapacity = Math.round(keyList.length * 1500);
    const safeSpacingSec = Math.max(1, Math.round(18 / Math.max(1, healthyCount)));

    return json({
      keys: results,
      activeModel: model,
      fallbackModels,
      totalKeys: keyList.length,
      healthyKeys: healthyCount,
      dailyCapacityEstimate: `~${dailyCapacity.toLocaleString("vi-VN")} req/ngày`,
      safePacingEstimate: `${safeSpacingSec}s/chương (Dịch 24/24 liên tục)`
    });
  }

  const summary = keyList.map((key, i) => ({
    id: i + 1,
    masked: key.length >= 14 ? key.slice(0, 8) + "..." + key.slice(-6) : key,
    provider: "Google Gemini",
    status: "ready"
  }));

  return json({
    totalKeys: keyList.length,
    keys: summary,
    activeModel: model,
    fallbackModels,
    dailyCapacityEstimate: `~${Math.round(keyList.length * 1500).toLocaleString("vi-VN")} req/ngày`
  });
}

async function handleAdminChapterSave({ request, env }) {
  await requireAdmin(request, env);
  if (request.method !== "POST") return methodNotAllowed("POST");

  const body = await readJson(request, 1024 * 1024);
  const bookId = String(body?.bookId || "").trim();
  const chapterNumber = Number(body?.chapterNumber);
  const revision = Number(body?.revision || 1);
  const title = cleanAdminChapterTitle(String(body?.title || "").trim(), chapterNumber);
  const strippedContent = stripAdminTitleFromContent(String(body?.content || "").trim(), title, chapterNumber);
  const content = repairTranslationTextArtifacts(strippedContent, { title }).text;
  const status = String(body?.status || "completed").trim();

  if (!bookId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(bookId)) {
    throw fail(400, "ID truyện không hợp lệ.");
  }
  if (!Number.isSafeInteger(chapterNumber) || chapterNumber < 1) {
    throw fail(400, "Số chương không hợp lệ.");
  }
  if (!content) {
    throw fail(400, "Nội dung chương không được để trống.");
  }

  const storage = readerStorage(env);
  const key = `books/${bookId}/r${revision}/ch/${chapterNumber}.json`;

  let doc;
  try {
    doc = await readStorageJson(storage, key);
  } catch {}

  if (!doc) {
    doc = {
      schema: 1,
      bookId,
      revision,
      chapterNumber,
      title: title || `Chương ${chapterNumber}`,
      content,
      translationStatus: status,
      characters: content.length,
      updatedAt: new Date().toISOString(),
      manualEdited: true
    };
  } else {
    doc.title = title || doc.title || `Chương ${chapterNumber}`;
    doc.content = content;
    doc.translationStatus = status;
    doc.characters = content.length;
    doc.updatedAt = new Date().toISOString();
    doc.manualEdited = true;
  }

  await storage.put(key, JSON.stringify(doc), {
    contentType: "application/json; charset=utf-8",
    cacheControl: SHORT
  });

  // Keep the translation queue in sync with manual edits. Otherwise the local
  // worker can still see this chapter as pending/retrying and overwrite the
  // editor's saved prose on the next 24/7 pass.
  try {
    const stateKey = `jobs/${bookId}/translation.json`;
    const state = await readStorageJson(storage, stateKey);
    if (state && Array.isArray(state.chapters)) {
      const entry = state.chapters.find((chapter) => Number(chapter.n) === chapterNumber);
      if (entry) {
        entry.status = status;
        entry.lastError = "";
        entry.nextAttemptAt = 0;
        entry.startedAt = "";
        entry.completedAt = doc.updatedAt;
        entry.manualEdited = true;
      }
      state.updatedAt = doc.updatedAt;
      await storage.put(stateKey, JSON.stringify(state), {
        contentType: "application/json; charset=utf-8",
        cacheControl: "private, no-store"
      });
    }
  } catch (err) {
    console.warn("Unable to update translation queue on chapter save:", err);
  }

  // Update book index on R2 so worker skips this chapter and catalog progress updates
  try {
    const indexKey = `books/${bookId}/index.json`;
    const indexDoc = await readStorageJson(storage, indexKey);
    if (indexDoc) {
      if (Array.isArray(indexDoc?.chapters)) {
        const entry = indexDoc.chapters.find((c) => c.n === chapterNumber);
        if (entry) {
          entry.title = doc.title;
          entry.status = doc.translationStatus;
          entry.manualEdited = true;
        }
        indexDoc.translatedChapters = indexDoc.chapters.filter((c) => c.status === "completed").length;
        indexDoc.updatedAt = new Date().toISOString();
        await storage.put(indexKey, JSON.stringify(indexDoc), {
          contentType: "application/json; charset=utf-8",
          cacheControl: SHORT
        });
      }
    }
  } catch (err) {
    console.warn("Unable to update index.json on chapter save:", err);
  }

  if (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const db = createSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      await db.request("chapters", {
        method: "PATCH",
        query: `?book_id=eq.${encodeURIComponent(bookId)}&chapter_number=eq.${chapterNumber}`,
        body: {
          title: doc.title,
          translation_status: doc.translationStatus,
          updated_at: doc.updatedAt
        }
      }).catch(() => {});
    } catch {}
  }

  return json({
    ok: true,
    chapter: {
      n: chapterNumber,
      title: doc.title,
      characters: doc.characters,
      updatedAt: doc.updatedAt
    }
  });
}

async function readJson(request, limit = 64 * 1024) {
  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > limit) throw fail(413, `Body vượt giới hạn ${Math.round(limit / 1024)} KB.`);

  try {
    if (!request.body) return {};
    const reader = request.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw fail(413, `Body vượt giới hạn ${Math.round(limit / 1024)} KB.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (!text.trim()) return {};
    return JSON.parse(text);
  } catch (error) {
    if (error?.status) throw error;
    throw fail(400, "Body không đúng định dạng JSON.");
  }
}

function normalizeTranslationDispatch(body) {
  const book = String(body?.book || "").trim();
  if (book && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(book)) {
    throw fail(400, "ID truyện không hợp lệ.");
  }

  const rawBudget = String(body?.budget ?? "5000").trim();
  if (!/^\d{1,5}$/.test(rawBudget)) throw fail(400, "Budget dịch không hợp lệ.");
  const parsedBudget = Number(rawBudget);
  if (!Number.isSafeInteger(parsedBudget) || parsedBudget < 1 || parsedBudget > 10000) {
    throw fail(400, "Budget dịch phải từ 1 đến 10.000 lượt gọi.");
  }
  return { book, budget: String(parsedBudget) };
}

function extensionOf(filename, allowed) {
  const lower = String(filename || "").toLowerCase();
  const match = allowed.find((extension) => lower.endsWith(extension));
  if (!match) throw fail(400, `Chỉ nhận ${allowed.join(", ")}.`);
  return match;
}

function text(value, max) {
  return String(value == null ? "" : value).slice(0, max).trim();
}

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers }
  });
}

function methodNotAllowed(allow) {
  return json({ error: "Method not allowed." }, 405, { allow });
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  error.publicMessage = message;
  return error;
}

// ---- admin gemini translate (VIP EPUB Studio) -------------------------------
let epubStudioKeyCursor = 0;
const epubStudioKeyCooldowns = new Map();

function studioApiKeys(env) {
  return String(env.EPUB_STUDIO_API_KEYS || "")
    .split(/[\r\n,;]+/)
    .map((key) => key.trim())
    .filter(Boolean);
}

function studioKeyCooldownMs(status, message) {
  if (status === 401 || status === 403) return 24 * 60 * 60_000;
  if (/\b(tpd|rpd)\b|tokens? per day|requests? per day|daily quota/i.test(message)) return 24 * 60 * 60_000;
  return 10 * 60_000;
}

async function handleAdminGeminiTranslate({ request, env }) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  requireSameOrigin(request);
  await requireAdmin(request, env);

  const body = await readJson(request, 1024 * 1024);
  const content = String(body?.content || "").trim();
  if (!content) throw fail(400, "Thiếu nội dung chương cần dịch.");
  if (content.length > 500000) throw fail(400, "Nội dung chương quá dài (tối đa 500.000 ký tự).");

  const apiKeys = studioApiKeys(env);
  if (!apiKeys.length) throw fail(503, "Cụm API Key riêng của EPUB Studio chưa được cấu hình.");

  const rawModel = String(body?.model || "gemini-3.6-flash").trim();
  const allowedModels = new Set([
    "gemini-3.7-flash",
    "gemini-3.6-flash",
    "gemini-3.5-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite"
  ]);
  if (!allowedModels.has(rawModel)) throw fail(400, "Model Gemini không được EPUB Studio hỗ trợ.");
  const model = rawModel;
  const title = String(body?.title || "").trim();

  const prompt = "Dịch văn bản tiếng Trung sau sang tiếng Việt tự nhiên, đúng văn phong và ngữ cảnh. Không dịch bám trật tự từ tiếng Trung; không bỏ sót nội dung, không để lại chữ Hán, không tự thêm ý. Giữ nguyên phân đoạn. Chỉ trả bản dịch.\n\n" + content;

  const geminiBaseUrl = (env.GEMINI_BASE_URL || env.GOOGLE_AI_GATEWAY || "https://gateway.ai.cloudflare.com/v1/aa644d98f2377007f0fa98abcafe3d21/tram-chu/google-ai-studio").replace(/\/$/, "");
  const cfToken = env.CLOUDFLARE_API_TOKEN || "";
  const url = `${geminiBaseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);

  try {
    const now = Date.now();
    const orderedKeys = apiKeys.map((_, offset) => apiKeys[(epubStudioKeyCursor + offset) % apiKeys.length]);
    epubStudioKeyCursor = (epubStudioKeyCursor + 1) % apiKeys.length;
    let data = null;
    let translatedText = "";
    let lastProviderError = null;

    for (const apiKey of orderedKeys) {
      if ((epubStudioKeyCooldowns.get(apiKey) || 0) > now) continue;
      const headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "x-goog-api-client": "gl-node/gemini-epub-studio-vip"
      };
      if (geminiBaseUrl.includes("gateway.ai.cloudflare.com") && cfToken) {
        headers["cf-aig-authorization"] = `Bearer ${cfToken}`;
      }
      const response = await fetch(url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 32768 }
        })
      });
      data = await response.json().catch(() => ({}));
      if (response.ok) {
        if (data?.candidates?.[0]?.finishReason === "SAFETY") {
          throw fail(400, "Nội dung chương bị bộ lọc an toàn của Gemini từ chối xử lý.");
        }
        if (data?.candidates?.[0]?.finishReason === "MAX_TOKENS") {
          lastProviderError = fail(502, "Bản dịch bị cắt do hết giới hạn output token.");
          data = null;
          continue;
        }

        translatedText = data?.candidates?.[0]?.content?.parts
          ?.filter((part) => !part.thought)
          .map((part) => part.text || "")
          .join("")
          .trim() || "";
        translatedText = stripAdminTitleFromContent(cleanAdminProviderWrapper(translatedText), title, 0);
        const qualityIssue = assessAdminTranslation(content, translatedText);
        if (!translatedText || qualityIssue) {
          lastProviderError = fail(502, `Bản dịch không qua hậu kiểm: ${qualityIssue || "kết quả rỗng"}`);
          data = null;
          translatedText = "";
          continue;
        }
        break;
      }

      const errMsg = data?.error?.message || `Lỗi Gemini API (HTTP ${response.status})`;
      lastProviderError = fail(response.status >= 500 ? 502 : response.status || 400, errMsg);
      if ([401, 403, 429].includes(response.status) || response.status >= 500) {
        epubStudioKeyCooldowns.set(apiKey, Date.now() + studioKeyCooldownMs(response.status, errMsg));
        data = null;
        continue;
      }
      throw lastProviderError;
    }

    if (!data) {
      throw lastProviderError || fail(429, "Toàn bộ key VIP EPUB Studio đang chờ hồi quota.");
    }

    return json({
      ok: true,
      translation: translatedText,
      model,
      finishReason: data?.candidates?.[0]?.finishReason || "",
      usage: data?.usageMetadata || null
    });
  } catch (error) {
    if (error.name === "AbortError") throw fail(504, "Gemini API phản hồi quá lâu (quá 120 giây).");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function cleanAdminChapterTitle(title, chapterNumber) {
  const fallback = `Chương ${chapterNumber}`;
  let clean = String(title || "").replace(/\s+/g, " ").trim();
  if (!clean) return fallback;
  const quotedBody = clean.match(/^(Chương\s+\d+\s*[:：]\s*[^"“”]{2,80}\p{L}[^"“”]{0,80})\s*["“]/iu);
  if (quotedBody) clean = quotedBody[1].trim();
  if (clean.length > 160 && !/^Chương\s+\d+\s*[:：]/iu.test(clean)) {
    return fallback;
  }
  if (clean.length > 160) {
    const chapterMatch = clean.match(/^(Chương\s+\d+\s*[:：]\s*[^"“”.!?。！？]{1,80})/iu);
    clean = chapterMatch ? chapterMatch[1].trim() : clean.slice(0, 140).replace(/\s+\S*$/, "").trim();
  }
  return clean || fallback;
}

const NARRATION_STARTERS_WORKER = /^(?:Lão\s+(?:đạo|nhân|hòa\s+thượng|thực|bản|bá|đồ\s+tể|tử|gia|thầy|đầu|hán)|Hướng\s+(?:Khuyết|Dịch|Lão\s+Thực|Gia|tiên\s+sinh)|Trần\s+(?:Tam\s+Kim|Sâm\s+Kim|gia|tiên\s+sinh)|Vương\s+(?:Côn\s+Luân|Đại\s+Quân|Lâm\s+Châu|tiên\s+sinh|Huyền\s+Chân)|Lý\s+(?:Thuận|Gia|tiên\s+sinh|Đức\s+Thành)|Đỗ\s+Kim\s+Thập|Tào\s+Thanh|Tiểu\s+(?:Lượng|tam|tứ|ngũ|cửu)|Hai\s+(?:người|bên|tay|mắt|chân)|Đám\s+người|Dân\s+làng|Mọi\s+người|Người\s+(?:đàn\s+ông|phụ\s+nữ|trung\s+niên|họ|trong|nhà|khác|xung\s+quanh)|Nam\s+thanh\s+niên|Nữ\s+thanh\s+niên|Cô\s+gái|Gã\s+đàn\s+ông|Hắn|Nó|Y|Ả|Yêu\s+ma|Con\s+(?:cương\s+thi|quỷ|chó|ngựa)|Cả\s+(?:hai|nhà|thôn|đám|người)|Sau\s+(?:đó|khi|bữa|đây)|Trước\s+(?:đó|khi|mắt)|Trong\s+(?:lúc|khi|phòng|nhà|sân|viện|núi|rừng)|Vừa\s+(?:bước|dứt|nói|thấy|nghe|lúc|mới)|Khi\s+(?:đó|hắn|người|nhìn|bước)|Lúc\s+(?:này|đó|hắn|người)|Từ\s+(?:đó|sau|nhỏ|ngày|gian)|Năm\s+(?:sau|đó|thứ)|Thấy\s+(?:thế|vậy|đối\s+phương|hắn)|Nghe\s+(?:vậy|thấy|tiếng|được)|Nhìn\s+(?:thấy|sang|vào|lên|xuống)|Dứt\s+lời|Nói\s+xong|Bỗng\s+(?:nhiên|chốc)|Đột\s+nhiên|Không\s+(?:lâu|gian|khí)|Mười\s+năm|Quanh\s+đó|Phía\s+(?:trước|sau|trên|dưới)|Ánh\s+mắt|Khuôn\s+mặt|Bàn\s+tay|Cánh\s+tay|Đôi\s+mắt|Chiếc|Căn|Cửa|Toàn\s+bộ|Luồng\s+khí|Hồn\s+phách|Ngọn\s+lửa|Tiếng|Vào\s+lúc|Mãi\s+đến|Tuy\s+nhiên|Thế\s+nhưng|Nếu\s+không|Chẳng\s+mấy\s+chốc|Tại\s+một)\b/u;

function isWorkerPureNarration(text) {
  if (!text) return false;
  const clean = text.replace(/^"+|"+$/g, "").trim();
  if (/[:：]$/.test(clean)) return true;
  if (NARRATION_STARTERS_WORKER.test(clean)) {
    if (/[.:：]$/.test(clean) && !/[!?]$/.test(clean)) return true;
  }
  return false;
}

function formatAdminNovelDialogueAndQuotes(rawContent) {
  if (!rawContent) return "";
  let text = String(rawContent).replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
  text = text.replace(/[“”„]/g, '"').replace(/[’‘]/g, "'");
  text = text.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/i, "");
  text = text.replace(/^(?:Here is the translation|Dưới đây là bản dịch|Bản dịch tiếng Việt|Gemini said|Show code|Copy code)[:\s]*/i, "");
  text = text.replace(/^\s*(?:python|py|javascript|typescript|json|markdown|text)\s*=?\s*(?=["'“]|Chương\s+\d+)/iu, "");
  text = text.replace(/([a-zà-ỹ0-9]),\s*"/gu, '$1:\n\n"');
  text = text.replace(/([a-zà-ỹ0-9]):\s*"/gu, '$1:\n\n"');
  text = text.replace(/([.!?…])"+(?:\s*"+)*\s*([A-ZÀ-ỸÁÀẢÃẠÂẤẦẨẪẬĂẮẰẲẴẶÉÈẺẼẸÊẾỀỂỄỆÍÌỈĨỊÓÒỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÚÙỦŨỤƯỨỪỬỮỰÝỲỶỸỴĐ])/gu, '$1"\n\n"$2');
  text = text.replace(/"{2,}/g, '"');
  text = text.replace(/([.!?…])"\s*"/g, '$1"\n\n"');
  text = text.replace(/([.!?…])"\s*([A-ZÀ-ỸÁÀẢÃẠÂẤẦẨẪẬĂẮẰẲẴẶÉÈẺẼẸÊẾỀỂỄỆÍÌỈĨỊÓÒỎÕỌÔỐỒỔỖỘƠỚỜỞỠỢÚÙỦŨỤƯỨỪỬỮỰÝỲỶỸỴĐ][a-zà-ỹ0-9]+.*)/gu, (match, punc, rest) => {
    rest = rest.trim();
    return isWorkerPureNarration(rest) ? `${punc}"\n\n${rest}` : `${punc}"\n\n"${rest}`;
  });

  const rawParas = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
  const formattedParas = [];
  for (let i = 0; i < rawParas.length; i++) {
    let p = rawParas[i].trim();
    if (!p) continue;
    p = p.replace(/^"\s+/, "").replace(/"{2,}/g, '"');
    if (/[:：]$/.test(p)) {
      p = p.replace(/^"+|"+$/g, "").trim();
      formattedParas.push(p);
      continue;
    }
    if (isWorkerPureNarration(p)) {
      p = p.replace(/^"+|"+$/g, "").trim();
      const soundMatch = p.match(/^([A-ZÀ-Ỹ][a-zà-ỹ0-9\s,]+)"\s*(một tiếng|Một|lập tức|bỗng nhiên|ngọn lửa)/iu);
      if (soundMatch && !p.startsWith('"')) {
        p = `"${soundMatch[1]}" ` + p.slice(soundMatch[0].length - soundMatch[2].length);
      }
      formattedParas.push(p);
      continue;
    }
    if (/^"?[–—-]\s*/.test(p)) {
      p = p.replace(/^"?[–—-]\s*/, "– ").replace(/"$/, "");
      formattedParas.push(p);
      continue;
    }
    const prevP = formattedParas[formattedParas.length - 1] || "";
    const isDirectlyAfterColon = /[:：]$/.test(prevP);
    if (isDirectlyAfterColon || p.startsWith('"') || p.endsWith('"') || /[!?]$/.test(p)) {
      const cleanContent = p.replace(/^"+|"+$/g, "").trim();
      p = `"${cleanContent}"`;
    }
    if (p === '"' || p === '""') continue;
    formattedParas.push(p);
  }
  return formattedParas.join("\n\n");
}

function stripAdminTitleFromContent(content, title, chapterNumber) {
  let clean = String(content || "").replace(/\r\n?/g, "\n").trim();
  if (!clean) return clean;
  const candidates = [title, cleanAdminChapterTitle(title, chapterNumber), `Chương ${chapterNumber}`]
    .filter(Boolean)
    .map((item) => item.replace(/\s+/g, " ").trim())
    .sort((a, b) => b.length - a.length);
  for (const candidate of candidates) {
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    clean = clean.replace(new RegExp(`^\\s*${escaped}\\s*(?:\\n+|(?=[A-Z"'\u201c\u2018]))`, "iu"), "").trim();
  }
  clean = clean
    .replace(/^\s*Chương\s+\d+\s*[:：][^\n]{1,140}\n+/iu, "")
    .replace(/^\s*(?:python|py|javascript|typescript|json|markdown|text)\s*=?\s*(?=["'\u201c]|Chương\s+\d+)/iu, "")
    .trim();
  return clean;
}

function cleanAdminProviderWrapper(value) {
  return String(value || "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .replace(/^\s*(?:Gemini said|Here is the translation|Dưới đây là bản dịch|Bản dịch tiếng Việt)\s*:?\s*/iu, "")
    .replace(/^\s*```(?:text|markdown|plaintext)?\s*\n?/iu, "")
    .replace(/\n?\s*```\s*$/u, "")
    .trim();
}

function assessAdminTranslation(source, translation) {
  if (!translation) return "kết quả rỗng";
  if (/```|\[file-tag:|^\s*(?:Gemini said|Show code|Copy code)\b/imu.test(translation)) return "lẫn rác giao diện hoặc khối code";
  const han = translation.match(/\p{Script=Han}/gu) || [];
  if (han.length) return `còn sót ${han.length} chữ Hán`;
  if (source.length >= 250) {
    const ratio = translation.length / source.length;
    if (ratio < 0.6) return `nội dung có dấu hiệu bị cắt hoặc lược bớt (${Math.round(ratio * 100)}%)`;
    if (ratio > 4.5) return `nội dung dài bất thường (${Math.round(ratio * 100)}%)`;
  }
  const sourceParagraphs = source.split(/\n\s*\n|\n/).map((part) => part.trim()).filter(Boolean).length;
  const outputParagraphs = translation.split(/\n\s*\n|\n/).map((part) => part.trim()).filter(Boolean).length;
  if (sourceParagraphs >= 8 && outputParagraphs < Math.ceil(sourceParagraphs * 0.2)) return `mất cấu trúc đoạn (${outputParagraphs}/${sourceParagraphs})`;
  return "";
}

// ---- reader term feedback -------------------------------------------------
async function handleReaderIssueReport({ request, env }) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const body = await readJson(request);
  const bookId = String(body?.bookId || "").trim().slice(0, 120);
  const bookTitle = String(body?.bookTitle || "").trim().slice(0, 200);
  const chapterIndex = Math.max(0, Number(body?.chapterIndex || 0));
  const chapterTitle = String(body?.chapterTitle || "").trim().slice(0, 200);
  const paragraphIndex = Math.max(0, Number(body?.paragraphIndex || 0));
  const issueType = String(body?.issueType || "other").trim().slice(0, 40);
  const selectedText = String(body?.selectedText || "").trim().slice(0, 700);
  const note = String(body?.note || "").trim().slice(0, 400);
  if (!bookId || (!selectedText && !note)) throw fail(400, "Thiếu truyện hoặc nội dung báo lỗi.");

  const storage = readerStorage(env);
  const key = "reports/reader-issues.json";
  const current = await readStorageJson(storage, key) || { version: 1, reports: [] };
  const reports = Array.isArray(current.reports) ? current.reports : [];
  const report = {
    id: `${Date.now().toString(36)}-${crypto.randomUUID?.() || Math.random().toString(36).slice(2)}`,
    status: "open",
    bookId,
    bookTitle,
    chapterIndex,
    chapterNumber: chapterIndex + 1,
    chapterTitle,
    paragraphIndex,
    issueType,
    selectedText,
    note,
    createdAt: new Date().toISOString()
  };
  reports.unshift(report);
  await storage.put(
    key,
    JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), reports: reports.slice(0, 500) }, null, 2),
    { cacheControl: "private, no-store" }
  );
  return json({ ok: true, reportId: report.id, message: "Đã gửi báo lỗi tới hàng chờ biên tập." });
}

async function handleTermFeedback({ request, env }) {
  if (request.method !== "POST") return methodNotAllowed("POST");
  const body = await readJson(request);
  const bookId = String(body?.bookId || "").trim();
  const originalTerm = String(body?.originalTerm || "").trim().slice(0, 50);
  const suggestedTranslation = String(body?.suggestedTranslation || "").trim().slice(0, 80);
  const contextSnippet = String(body?.contextSnippet || "").trim().slice(0, 300);
  const note = String(body?.note || "").trim().slice(0, 200);

  if (!bookId || !originalTerm || !suggestedTranslation) {
    return json({ error: "Thiếu thông tin bắt buộc (mã truyện, từ gốc, bản dịch đề xuất)." }, 400);
  }

  const url = String(env.SUPABASE_URL || "").replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_ANON_KEY;

  if (url && key) {
    await fetch(`${url}/rest/v1/glossary_suggestions`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        book_id: bookId,
        source_term: originalTerm,
        suggested_term: suggestedTranslation,
        context_snippet: contextSnippet,
        note: note,
        status: "pending"
      })
    }).catch(() => null);
  }

  return json({
    ok: true,
    message: "Cảm ơn bạn! Đề xuất sửa đổi thuật ngữ đã được gửi tới Ban Quản Trị để duyệt.",
    term: { zh: originalTerm, vi: suggestedTranslation }
  });
}

// Workers Assets does serve and honour public/_headers, so static responses
// already carry these. This covers the JSON responses above, which are generated
// here and never touch that file, and acts as a backstop if _headers is missing.
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains"
};

export function withSecurityHeaders(response, env) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  if (!headers.has("Content-Security-Policy")) {
    headers.set("Content-Security-Policy", contentSecurityPolicy(env));
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function contentSecurityPolicy(env) {
  let cdn = "";
  try {
    cdn = env.R2_PUBLIC_BASE_URL ? new URL(env.R2_PUBLIC_BASE_URL).origin : "";
  } catch {
    cdn = "";
  }
  return [
    "default-src 'self'",
    `img-src 'self' data:${cdn ? ` ${cdn}` : ""} https://*.byteimg.com https://*.googleusercontent.com https://lh3.googleusercontent.com https://*.yuewen.com https://*.qidian.com https://*.bianhuaxs.com https://*.image.myqcloud.com`,
    "script-src 'self'",
    "style-src 'self'",
    // Google resumable upload sessions, Supabase analytics and Gemini API.
    `connect-src 'self'${cdn ? ` ${cdn}` : ""} https://www.googleapis.com https://*.supabase.co wss://*.supabase.co https://generativelanguage.googleapis.com https://gateway.ai.cloudflare.com`,
    "media-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self' mailto:"
  ].join("; ");
}

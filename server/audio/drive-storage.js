"use strict";

const fs = require("node:fs");
const path = require("node:path");

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";

function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function resolveAudioFormat(filePath, formatHint = "") {
  const ext = String(formatHint || path.extname(String(filePath || "")).replace(/^\./, "")).toLowerCase();
  if (ext === "mp3") return { ext: "mp3", mimeType: "audio/mpeg" };
  if (ext === "ogg" || ext === "opus") return { ext: "ogg", mimeType: "audio/ogg" };
  return { ext: "m4a", mimeType: "audio/mp4" };
}

function requireDriveConfig(env = process.env) {
  const config = {
    clientId: env.GOOGLE_DRIVE_CLIENT_ID,
    clientSecret: env.GOOGLE_DRIVE_CLIENT_SECRET,
    refreshToken: env.GOOGLE_DRIVE_REFRESH_TOKEN,
    folderId: env.GOOGLE_DRIVE_AUDIO_FOLDER_ID || "1R5zhmL3XQS22Z4Ia1HD5s1m-NW_OOGaw"
  };
  const required = ["clientId", "clientSecret", "refreshToken"];
  const missing = required.filter((key) => !config[key]);
  if (!env.GOOGLE_DRIVE_AUDIO_FOLDER_ID && missing.length === required.length) {
    missing.push("folderId");
  }
  if (missing.length) throw new Error(`Thiếu cấu hình Google Drive: ${missing.join(", ")}`);
  return config;
}

async function getAccessToken(config, fetchImpl = fetch) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: config.refreshToken,
    grant_type: "refresh_token"
  });
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token) throw new Error(`Không lấy được Google OAuth token (${response.status}).`);
  return data.access_token;
}

async function ensureBookFolder({ accessToken, parentFolderId, bookId, bookName, fetchImpl = fetch }) {
  const cleanName = String(bookName || bookId).trim() || String(bookId);
  const query = [
    `'${escapeDriveQuery(parentFolderId)}' in parents`,
    "trashed = false",
    "mimeType = 'application/vnd.google-apps.folder'",
    `(appProperties has { key='audioBookId' and value='${escapeDriveQuery(bookId)}' } or name = '${escapeDriveQuery(cleanName)}')`
  ].join(" and ");
  const findUrl = new URL(DRIVE_FILES_URL);
  findUrl.searchParams.set("q", query);
  findUrl.searchParams.set("fields", "files(id,name,parents,appProperties)");
  findUrl.searchParams.set("pageSize", "10");
  const foundResponse = await fetchImpl(findUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  const found = await foundResponse.json().catch(() => ({}));
  if (!foundResponse.ok) throw new Error(`Không tìm được thư mục bộ truyện trên Drive (${foundResponse.status}).`);
  if (found.files?.[0]) {
    // Prefer exact audioBookId match over display name match
    const exact = found.files.find((f) => f.appProperties?.audioBookId === String(bookId));
    return exact || found.files[0];
  }

  const createResponse = await fetchImpl(`${DRIVE_FILES_URL}?fields=id,name,parents,appProperties`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      name: cleanName,
      parents: [parentFolderId],
      mimeType: "application/vnd.google-apps.folder",
      appProperties: { audioBookId: String(bookId), purpose: "tram-chu-audio-v2" }
    })
  });
  const created = await createResponse.json().catch(() => ({}));
  if (!createResponse.ok || !created.id) throw new Error(`Không tạo được thư mục bộ truyện trên Drive (${createResponse.status}).`);
  return created;
}

async function findAudioFile({ accessToken, folderId, bookId, chapterNumber, sourceSha256, format = "m4a", fetchImpl = fetch }) {
  const { ext } = resolveAudioFormat("", format);
  const name = `${bookId}-chapter-${String(chapterNumber).padStart(4, "0")}.${ext}`;

  if (sourceSha256) {
    const shaQuery = [
      `'${escapeDriveQuery(folderId)}' in parents`,
      "trashed = false",
      `appProperties has { key='bookId' and value='${escapeDriveQuery(bookId)}' }`,
      `appProperties has { key='chapterNumber' and value='${Number(chapterNumber)}' }`,
      `appProperties has { key='sourceSha256' and value='${escapeDriveQuery(sourceSha256)}' }`,
      `appProperties has { key='audioVersion' and value='2' }`
    ].join(" and ");
    const shaUrl = new URL(DRIVE_FILES_URL);
    shaUrl.searchParams.set("q", shaQuery);
    shaUrl.searchParams.set("fields", "files(id,name,size,mimeType,md5Checksum,webContentLink,appProperties)");
    shaUrl.searchParams.set("pageSize", "10");
    const shaRes = await fetchImpl(shaUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
    const shaData = await shaRes.json().catch(() => ({}));
    if (shaData.files?.[0]) return shaData.files[0];
  }

  const nameQuery = [
    `'${escapeDriveQuery(folderId)}' in parents`,
    "trashed = false",
    `name = '${escapeDriveQuery(name)}'`
  ].join(" and ");
  const nameUrl = new URL(DRIVE_FILES_URL);
  nameUrl.searchParams.set("q", nameQuery);
  nameUrl.searchParams.set("fields", "files(id,name,size,mimeType,md5Checksum,webContentLink,appProperties)");
  nameUrl.searchParams.set("pageSize", "10");
  const nameRes = await fetchImpl(nameUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  const nameData = await nameRes.json().catch(() => ({}));
  return nameData.files?.[0] || null;
}

async function uploadAudioFile({ accessToken, folderId, filePath, bookId, chapterNumber, sourceSha256, durationSeconds, tier = "studio-ngan", pipeline = "tram-chu-audio-v2", fetchImpl = fetch }) {
  const stat = fs.statSync(filePath);
  const { ext, mimeType } = resolveAudioFormat(filePath);
  const name = `${bookId}-chapter-${String(chapterNumber).padStart(4, "0")}.${ext}`;
  const metadata = {
    name,
    parents: [folderId],
    mimeType,
    appProperties: {
      bookId: String(bookId),
      chapterNumber: String(Number(chapterNumber)),
      sourceSha256: String(sourceSha256 || ""),
      durationSeconds: String(Number(durationSeconds || 0).toFixed(3)),
      audioVersion: "2",
      format: ext,
      tier: String(tier || "studio-ngan"),
      pipeline: String(pipeline || "tram-chu-audio-v2")
    }
  };
  const initUrl = new URL(DRIVE_UPLOAD_URL);
  initUrl.searchParams.set("uploadType", "resumable");
  initUrl.searchParams.set("fields", "id,name,size,mimeType,md5Checksum,webContentLink,appProperties");
  const init = await fetchImpl(initUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json; charset=utf-8",
      "X-Upload-Content-Type": mimeType,
      "X-Upload-Content-Length": String(stat.size)
    },
    body: JSON.stringify(metadata)
  });
  if (!init.ok) throw new Error(`Không khởi tạo được upload Drive (${init.status}).`);
  const uploadUrl = init.headers.get("location");
  if (!uploadUrl) throw new Error("Google Drive không trả URL upload resumable.");
  const uploaded = await fetchImpl(uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": mimeType, "Content-Length": String(stat.size) },
    body: fs.readFileSync(filePath)
  });
  const result = await uploaded.json().catch(() => ({}));
  if (!uploaded.ok || !result.id) throw new Error(`Upload Drive thất bại (${uploaded.status}).`);
  return result;
}

async function makeFilePublic({ accessToken, fileId, fetchImpl = fetch }) {
  const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}/permissions`;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "anyone", role: "reader", allowFileDiscovery: false })
  });
  if (!response.ok) throw new Error(`Không cấp được quyền nghe công khai cho file Drive (${response.status}).`);
}

async function storeChapterAudio(params, env = process.env, fetchImpl = fetch) {
  const config = requireDriveConfig(env);
  const accessToken = await getAccessToken(config, fetchImpl);
  const bookFolder = await ensureBookFolder({
    accessToken,
    parentFolderId: config.folderId,
    bookId: params.bookId,
    bookName: params.bookName,
    fetchImpl
  });
  const { ext } = resolveAudioFormat(params.filePath, params.format);
  if (!params.forceOverwrite) {
    const existing = await findAudioFile({ ...params, format: ext, accessToken, folderId: bookFolder.id, fetchImpl });
    if (existing && Number(existing.size || 0) >= 8000) {
      await makeFilePublic({ accessToken, fileId: existing.id, fetchImpl });
      return { status: "existing", file: existing };
    }
  }
  const file = await uploadAudioFile({ ...params, accessToken, folderId: bookFolder.id, fetchImpl });
  await makeFilePublic({ accessToken, fileId: file.id, fetchImpl });
  return { status: "uploaded", file };
}

async function findChapterAudioOnDrive({ bookId, chapterNumber, bookName, sourceSha256, format = "m4a", env = process.env, fetchImpl = fetch }) {
  try {
    const config = requireDriveConfig(env);
    const accessToken = await getAccessToken(config, fetchImpl);
    const bookFolder = await ensureBookFolder({
      accessToken,
      parentFolderId: config.folderId,
      bookId,
      bookName,
      fetchImpl
    });
    const file = await findAudioFile({
      accessToken,
      folderId: bookFolder.id,
      bookId,
      chapterNumber,
      sourceSha256,
      format,
      fetchImpl
    });
    if (file && Number(file.size || 0) >= 8000) {
      await makeFilePublic({ accessToken, fileId: file.id, fetchImpl });
      return { status: "ready", file, url: publicDownloadUrl(file.id) };
    }
    return null;
  } catch {
    return null;
  }
}

async function listBookAudioFromDrive({ bookId, bookName, env = process.env, fetchImpl = fetch }) {
  try {
    const config = requireDriveConfig(env);
    const accessToken = await getAccessToken(config, fetchImpl);
    const bookFolder = await ensureBookFolder({
      accessToken,
      parentFolderId: config.folderId,
      bookId,
      bookName,
      fetchImpl
    });
    const url = new URL(DRIVE_FILES_URL);
    url.searchParams.set("q", `'${escapeDriveQuery(bookFolder.id)}' in parents and trashed = false`);
    url.searchParams.set("fields", "files(id,name,size,mimeType,appProperties)");
    url.searchParams.set("pageSize", "1000");
    const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await response.json().catch(() => ({}));
    const map = new Map();
    for (const f of data.files || []) {
      const match = f.name.match(/-chapter-(\d+)\.(m4a|mp3|ogg)$/);
      const chNum = f.appProperties?.chapterNumber ? Number(f.appProperties.chapterNumber) : (match ? Number(match[1]) : null);
      if (chNum && !map.has(chNum)) {
        map.set(chNum, {
          fileId: f.id,
          name: f.name,
          format: f.appProperties?.format || match?.[2] || "m4a",
          size: Number(f.size || 0),
          url: publicDownloadUrl(f.id)
        });
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

function publicDownloadUrl(fileId) {
  return `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`;
}

module.exports = {
  escapeDriveQuery,
  resolveAudioFormat,
  requireDriveConfig,
  getAccessToken,
  ensureBookFolder,
  findAudioFile,
  uploadAudioFile,
  makeFilePublic,
  storeChapterAudio,
  findChapterAudioOnDrive,
  listBookAudioFromDrive,
  publicDownloadUrl
};

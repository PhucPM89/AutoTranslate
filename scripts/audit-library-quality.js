#!/usr/bin/env node
"use strict";

/**
 * Full-library deterministic quality audit & zero-token artifact fixer.
 * Scans every translated chapter directly via Google Drive file IDs (1 API call/chapter),
 * classifies every concrete defect, auto-fixes deterministic artifacts when --fix-deterministic
 * is passed, and saves the exact repair queue to data/qa-audit-report.json + Drive jobs/qa-audit-report.json.
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
for (const file of [".env", ".env.local"]) {
  const target = path.join(ROOT, file);
  if (!fs.existsSync(target)) continue;
  for (const line of fs.readFileSync(target, "utf8").split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match && !process.env[match[1]]) {
      process.env[match[1]] = match[2].replace(/^["']|["']$/g, "").trim();
    }
  }
}

const { createStorage } = require("../server/storage");
const { detectRawHanVietTranscription, repairTranslationTextArtifacts } = require("../server/translation-artifacts");

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArg = (f, fb = "") => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : fb;
};

const ONLY_BOOK = getArg("--book", "");
const FIX_DETERMINISTIC = hasFlag("--fix-deterministic");
const UPLOAD_REPORT = !hasFlag("--no-upload");
const CONCURRENCY = Math.max(1, Math.min(12, Number(getArg("--concurrency", "6"))));
const MIN_INTERVAL_MS = Math.max(50, Number(getArg("--interval-ms", "95"))); // ~10 QPS polite cap
const REPORT_PATH = getArg("--out", ONLY_BOOK ? path.join(ROOT, "data", `qa-audit-${ONLY_BOOK}.json`) : path.join(ROOT, "data", "qa-audit-report.json"));
const DRIVE_REPORT_KEY = ONLY_BOOK ? `jobs/qa-audit-${ONLY_BOOK}.json` : "jobs/qa-audit-report.json";

const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

let cachedToken = null;
let tokenExpiresAt = 0;
let nextAllowedAt = 0;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pace() {
  const now = Date.now();
  const scheduled = Math.max(now, nextAllowedAt);
  nextAllowedAt = scheduled + MIN_INTERVAL_MS;
  const wait = scheduled - now;
  if (wait > 0) await sleep(wait);
}

async function getToken() {
  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt - 60_000) return cachedToken;
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_DRIVE_CLIENT_ID,
      client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
      grant_type: "refresh_token"
    })
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) throw new Error(`OAuth failed: ${JSON.stringify(data)}`);
  cachedToken = data.access_token;
  tokenExpiresAt = now + (Number(data.expires_in) || 3600) * 1000;
  return cachedToken;
}

async function driveFetch(url, options = {}, retries = 5) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    await pace();
    const token = await getToken();
    try {
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(25_000),
        headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) }
      });
      if (res.status === 429 || (res.status === 403 && attempt < retries) || res.status >= 500) {
        const backoff = Math.min(12_000, 1000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400));
        await sleep(backoff);
        continue;
      }
      return res;
    } catch (err) {
      if (attempt < retries) {
        await sleep(Math.min(10_000, 1000 * Math.pow(2, attempt)));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Drive request exhausted retries: ${url}`);
}

async function listFolderFiles(folderId) {
  const all = [];
  let pageToken = "";
  do {
    const q = `'${folderId}' in parents and trashed = false`;
    const url = new URL(DRIVE_FILES_URL);
    url.searchParams.set("q", q);
    url.searchParams.set("fields", "nextPageToken,files(id,name,size,mimeType,appProperties)");
    url.searchParams.set("pageSize", "1000");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await driveFetch(url.toString());
    if (!res.ok) throw new Error(`List folder ${folderId} HTTP ${res.status}`);
    const data = await res.json();
    for (const f of data.files || []) all.push(f);
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return all;
}

async function downloadJsonById(fileId) {
  const res = await driveFetch(`${DRIVE_FILES_URL}/${fileId}?alt=media`);
  if (!res.ok) return null;
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { __corruptJson: true, rawSnippet: text.slice(0, 160) };
  }
}

async function updateJsonById(fileId, doc) {
  const res = await driveFetch(`${DRIVE_UPLOAD_URL}/${fileId}?uploadType=media`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: Buffer.from(JSON.stringify(doc, null, 2), "utf8")
  });
  if (!res.ok) throw new Error(`PATCH ${fileId} failed HTTP ${res.status}`);
}

const FOREIGN_SCRIPT_RE = /[\u0600-\u06ff\uac00-\ud7af\u0400-\u04ff\u0980-\u09ff\u3040-\u30ff\u0e00-\u0e7f]/;
const HAN_RE = /[\u3400-\u9fff]/g;
const PROMPT_LEAK_RE = /(__?\s*TC[ _-]*NAME|```|^\s*(?:Dưới đây là bản dịch|Đây là bản dịch|Bản dịch tiếng Việt|Lưu ý của (?:dịch giả|AI)|Ghi chú của dịch giả)\s*[:：]|As an AI\b|I cannot fulfill|I'm sorry, I cannot)/imu;
const FRONT_MATTER_RE = /^(?:giới thiệu|mục lục|lời tác giả|lời nói đầu|tựa|văn án|quyển\s*\d+|phần\s*mở\s*đầu)/iu;

function detectRepetitionLoop(content) {
  const lines = String(content || "")
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 25);
  const counts = new Map();
  for (const l of lines) {
    const c = (counts.get(l) || 0) + 1;
    if (c >= 4) return l.slice(0, 60);
    counts.set(l, c);
  }
  return "";
}

function inspectChapter(doc, { chNum, transBytes, origBytes, indexTitle }) {
  if (!doc || doc.__corruptJson) {
    return { severity: "critical", needsAi: true, issues: ["corrupt_json"] };
  }
  const title = String(doc.title || indexTitle || "").trim();
  const content = String(doc.content || "").trim();
  const issues = [];
  let needsAi = false;

  const isFrontMatter = FRONT_MATTER_RE.test(title) || chNum <= 0;

  if (!content) {
    issues.push("empty_content");
    needsAi = true;
  } else {
    const hanMatches = content.match(HAN_RE) || [];
    if (hanMatches.length > 0) {
      issues.push(`han_in_content:${hanMatches.length}`);
      needsAi = true;
    }

    if (FOREIGN_SCRIPT_RE.test(content)) {
      issues.push("foreign_script_in_content");
      needsAi = true;
    }

    if (detectRawHanVietTranscription(content)) {
      issues.push("raw_hanviet_convert");
      needsAi = true;
    }

    if (PROMPT_LEAK_RE.test(content)) {
      issues.push("prompt_or_token_leak");
      needsAi = true;
    }

    const rep = detectRepetitionLoop(content);
    if (rep) {
      issues.push("repetition_loop");
      needsAi = true;
    }

    if (!isFrontMatter && content.length < 250) {
      issues.push(`too_short:${content.length}`);
      needsAi = true;
    }

    if (!isFrontMatter && origBytes >= 1500 && transBytes > 0) {
      const ratio = transBytes / origBytes;
      if (ratio < 0.62) {
        issues.push(`truncated_ratio:${ratio.toFixed(2)}`);
        needsAi = true;
      } else if (ratio > 3.5) {
        issues.push(`bloated_ratio:${ratio.toFixed(2)}`);
        needsAi = true;
      }
    }
  }

  const titleHan = title.match(HAN_RE) || [];
  if (titleHan.length > 0 || /^第[0-9一二三四五六七八九十百千]+章/.test(title)) {
    issues.push(`han_in_title:${titleHan.length || 1}`);
    needsAi = true;
  }

  // Check deterministic fixable artifacts
  const repaired = repairTranslationTextArtifacts(content, { title });
  const deterministicReasons = repaired.reasons || [];

  // Note: some foreign script chars in TEXT_REPLACEMENTS are actually deterministic-fixable!
  if (deterministicReasons.length > 0 && needsAi && issues.every((i) => i === "foreign_script_in_content")) {
    if (!FOREIGN_SCRIPT_RE.test(repaired.text)) {
      // Purely deterministic fix!
      issues.length = 0;
      needsAi = false;
    }
  }

  const severity = needsAi ? "critical" : deterministicReasons.length > 0 ? "deterministic" : "clean";
  return {
    severity,
    needsAi,
    issues,
    deterministicReasons,
    repairedText: deterministicReasons.length > 0 ? repaired.text : null,
    title,
    contentLength: content.length,
    provider: doc.provider || "",
    model: doc.model || ""
  };
}

async function mapConcurrent(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const i = cursor++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}

async function main() {
  const startedAt = new Date().toISOString();
  const storage = createStorage();
  const catalogRaw = await storage.get("catalog/latest.json");
  const catalog = JSON.parse(catalogRaw.toString("utf8"));
  let books = (catalog.books || []).filter((b) => Number(b.translatedChapters || 0) > 0);
  if (ONLY_BOOK) books = books.filter((b) => b.id === ONLY_BOOK);

  // Sort smallest first so we get rapid feedback, then giant books
  books.sort((a, b) => Number(a.translatedChapters || 0) - Number(b.translatedChapters || 0));

  // Locate 'books' root folder and map all book subfolders
  const rootId = process.env.GOOGLE_DRIVE_STORAGE_FOLDER_ID;
  const rootChildren = await listFolderFiles(rootId);
  const booksFolder = rootChildren.find((f) => f.name === "books" && f.mimeType === "application/vnd.google-apps.folder");
  if (!booksFolder) throw new Error("books folder not found on Drive");
  const bookFolders = await listFolderFiles(booksFolder.id);

  console.log(`=== FULL LIBRARY QA AUDIT (${books.length} books, fixDeterministic=${FIX_DETERMINISTIC}) ===`);

  const report = {
    startedAt,
    updatedAt: startedAt,
    fixDeterministic: FIX_DETERMINISTIC,
    totals: {
      booksAudited: 0,
      chaptersScanned: 0,
      clean: 0,
      deterministicFixed: 0,
      deterministicFound: 0,
      criticalNeedsAi: 0,
      missingTranslatedFile: 0,
      issueBreakdown: {}
    },
    books: [],
    repairQueue: []
  };

  function saveLocalReport() {
    report.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
  }

  for (const book of books) {
    const bookId = book.id;
    // Match folders containing (bookId) or equal to bookId
    const matchingFolders = bookFolders.filter(
      (f) => f.name === bookId || f.name.endsWith(`(${bookId})`)
    );

    const fileMap = new Map(); // relPath -> file
    const transByCh = new Map(); // chNum -> file
    const origByCh = new Map(); // chNum -> file
    let indexFile = null;

    for (const folder of matchingFolders) {
      const files = await listFolderFiles(folder.id);
      for (const f of files) {
        const rel = f.appProperties?.relPath || "";
        if (rel) fileMap.set(rel, f);
        if (f.name === "index.json" || rel === `books/${bookId}/index.json`) {
          indexFile = f;
        }
        const origMatch = f.name.match(/^(\d+)\.original\.json$/);
        if (origMatch) {
          origByCh.set(Number(origMatch[1]), f);
          continue;
        }
        const chMatch = f.name.match(/^(\d+)\.json$/);
        if (chMatch && !rel.includes("/draft/")) {
          transByCh.set(Number(chMatch[1]), f);
        }
      }
    }

    const indexDoc = indexFile ? await downloadJsonById(indexFile.id) : null;
    const revision = Number(indexDoc?.revision || book.revision || 1);
    const indexChapters = new Map();
    for (const c of indexDoc?.chapters || []) {
      const n = Number(c.n || c.chapterNumber);
      if (n) indexChapters.set(n, c);
    }

    const completedNums = [...indexChapters.entries()]
      .filter(([, c]) => c.status === "completed" || c.translationStatus === "completed")
      .map(([n]) => n);

    // Audit ONLY chapters published as completed in index.json (skip pending untranslated raw stubs)
    const allChNums = [...new Set(completedNums)].sort((a, b) => a - b);

    const bookSummary = {
      bookId,
      title: book.title,
      revision,
      totalChapters: indexDoc?.chapters?.length || Number(book.chapterCount || 0),
      scanned: 0,
      clean: 0,
      deterministicFound: 0,
      deterministicFixed: 0,
      criticalNeedsAi: 0,
      missingTranslatedFile: 0,
      issueBreakdown: {}
    };

    const bookCritical = [];

    await mapConcurrent(allChNums, CONCURRENCY, async (chNum) => {
      const transFile = transByCh.get(chNum);
      const origFile = origByCh.get(chNum);
      const idxCh = indexChapters.get(chNum);

      if (!transFile) {
        if (idxCh && (idxCh.status === "completed" || idxCh.translationStatus === "completed")) {
          bookSummary.missingTranslatedFile++;
          report.totals.missingTranslatedFile++;
          bookCritical.push({
            bookId,
            bookTitle: book.title,
            revision,
            chapterNumber: chNum,
            hasOriginal: Boolean(origFile),
            origFileId: origFile?.id || null,
            transFileId: null,
            issues: ["missing_translated_file"]
          });
        }
        return;
      }

      const doc = await downloadJsonById(transFile.id);
      const transBytes = Number(transFile.size || 0);
      const origBytes = Number(origFile?.size || 0);
      const res = inspectChapter(doc, {
        chNum,
        transBytes,
        origBytes,
        indexTitle: idxCh?.title || ""
      });

      bookSummary.scanned++;
      report.totals.chaptersScanned++;

      if (res.severity === "clean") {
        bookSummary.clean++;
        report.totals.clean++;
      } else if (res.severity === "deterministic") {
        bookSummary.deterministicFound++;
        report.totals.deterministicFound++;
        for (const r of res.deterministicReasons) {
          const key = `det:${r}`;
          bookSummary.issueBreakdown[key] = (bookSummary.issueBreakdown[key] || 0) + 1;
          report.totals.issueBreakdown[key] = (report.totals.issueBreakdown[key] || 0) + 1;
        }
        if (FIX_DETERMINISTIC && res.repairedText && doc && !doc.__corruptJson) {
          const updated = {
            ...doc,
            content: res.repairedText,
            qaArtifactFixedAt: new Date().toISOString()
          };
          await updateJsonById(transFile.id, updated);
          bookSummary.deterministicFixed++;
          report.totals.deterministicFixed++;
        }
      } else {
        bookSummary.criticalNeedsAi++;
        report.totals.criticalNeedsAi++;
        for (const issue of res.issues) {
          const tag = issue.split(":")[0];
          bookSummary.issueBreakdown[tag] = (bookSummary.issueBreakdown[tag] || 0) + 1;
          report.totals.issueBreakdown[tag] = (report.totals.issueBreakdown[tag] || 0) + 1;
        }
        bookCritical.push({
          bookId,
          bookTitle: book.title,
          revision,
          chapterNumber: chNum,
          title: res.title,
          provider: res.provider,
          model: res.model,
          contentLength: res.contentLength,
          transBytes,
          origBytes,
          hasOriginal: Boolean(origFile),
          transFileId: transFile.id,
          origFileId: origFile?.id || null,
          issues: res.issues
        });
      }

      if (bookSummary.scanned % 100 === 0) {
        console.log(
          `  [${bookId}] ${bookSummary.scanned}/${allChNums.length} scanned | critical=${bookSummary.criticalNeedsAi} | det=${bookSummary.deterministicFound} (fixed=${bookSummary.deterministicFixed})`
        );
      }
    });

    bookCritical.sort((a, b) => a.chapterNumber - b.chapterNumber);
    report.totals.booksAudited++;
    report.books.push(bookSummary);
    report.repairQueue.push(...bookCritical);
    saveLocalReport();

    console.log(
      `✓ ${book.title} (${bookId}): scanned=${bookSummary.scanned} | clean=${bookSummary.clean} | det=${bookSummary.deterministicFound} (fixed=${bookSummary.deterministicFixed}) | CRITICAL=${bookSummary.criticalNeedsAi} | missing=${bookSummary.missingTranslatedFile}`
    );
    if (Object.keys(bookSummary.issueBreakdown).length > 0) {
      console.log(`    issues: ${JSON.stringify(bookSummary.issueBreakdown)}`);
    }
  }

  saveLocalReport();
  if (UPLOAD_REPORT) {
    await storage.put(DRIVE_REPORT_KEY, JSON.stringify(report, null, 2), {
      contentType: "application/json",
      cacheControl: "private, no-store"
    });
    console.log(`Uploaded report to Drive: ${DRIVE_REPORT_KEY}`);
  }

  console.log("\n=== FINAL AUDIT SUMMARY ===");
  console.log(JSON.stringify(report.totals, null, 2));
  console.log(`Report saved to: ${REPORT_PATH}`);
}

main().catch((err) => {
  console.error("Audit failed:", err);
  process.exit(1);
});

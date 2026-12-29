#!/usr/bin/env node
"use strict";

/**
 * Automated AI repair worker for chapters flagged by scripts/audit-library-quality.js.
 * Reads jobs/qa-audit-report.json from Google Drive, repairs every broken chapter
 * (re-translating from .original.json when available, or repairing title-only when content is clean),
 * verifies quality gates before writing back, updates book index.json, and checkpoints progress.
 */

const dns = require("node:dns");
if (typeof dns.setDefaultResultOrder === "function") dns.setDefaultResultOrder("ipv4first");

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
const { translateText, parseApiKeys, generateStructuredText } = require("../server/gemini");
const { createTranslationEngine } = require("../server/translation-engine");
const { evaluateTranslationQuality } = require("../server/translation-quality");
const { repairTranslationTextArtifacts, detectRawHanVietTranscription } = require("../server/translation-artifacts");
const { formatVietnameseChapterTitle } = require("../server/chapter-titles");

const args = process.argv.slice(2);
const hasFlag = (f) => args.includes(f);
const getArg = (f, fb = "") => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : fb;
};

const ONLY_BOOK = getArg("--book", process.env.QA_REPAIR_BOOK || "");
const MAX_CHAPTERS = Math.max(1, Number(getArg("--max-chapters", process.env.QA_REPAIR_MAX_CHAPTERS || "150")));
const RUN_MINUTES = Math.max(5, Number(getArg("--minutes", process.env.QA_REPAIR_MINUTES || "95")));
const DRY_RUN = hasFlag("--dry-run");
const USE_LOCAL_REPORT = hasFlag("--local");
const DRIVE_REPORT_KEY = "jobs/qa-audit-report.json";
const LOCAL_REPORT_PATH = path.join(ROOT, "data", "qa-audit-report.json");
const RESERVE_MS = 3 * 60_000;

const HAN_RE = /[\u3400-\u9fff]/g;
const FOREIGN_SCRIPT_RE = /[\u0600-\u06ff\uac00-\ud7af\u0400-\u04ff\u0980-\u09ff\u3040-\u30ff\u0e00-\u0e7f]/;
const PROMPT_LEAK_RE = /(__?\s*TC[ _-]*NAME|```|^\s*(?:Dưới đây là bản dịch|Đây là bản dịch|Bản dịch tiếng Việt|Lưu ý của (?:dịch giả|AI)|Ghi chú của dịch giả)\s*[:：]|As an AI\b|I cannot fulfill|I'm sorry, I cannot)/imu;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function readJson(storage, key) {
  try {
    const raw = await storage.get(key);
    return raw ? JSON.parse(raw.toString("utf8")) : null;
  } catch {
    return null;
  }
}

async function putJson(storage, key, obj, options = {}) {
  await storage.put(key, JSON.stringify(obj, null, 2), {
    contentType: "application/json",
    cacheControl: key.startsWith("jobs/") ? "private, no-store" : "public, max-age=300",
    ...options
  });
}

function isTitleOnlyIssue(issues) {
  return Array.isArray(issues) && issues.length > 0 && issues.every((i) => String(i).startsWith("han_in_title"));
}

function cleanTitleText(raw, chNum) {
  let t = String(raw || "")
    .replace(/\r?\n[\s\S]*/g, "")
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, "")
    .replace(/^(?:Tiêu đề|Tên chương|Chương\s*\d+\s*[:：.\-])\s*/iu, "")
    .trim();
  if (!t) return `Chương ${chNum}`;
  try {
    return formatVietnameseChapterTitle(t, chNum) || `Chương ${chNum}: ${t}`;
  } catch {
    return /^Chương\s+\d+/i.test(t) ? t : `Chương ${chNum}: ${t}`;
  }
}

async function translateChapterTitle(rawTitle, chNum, apiKeys, bookTitle) {
  const prompt = [
    `Dịch tiêu đề chương truyện "${bookTitle}" sang tiếng Việt tự nhiên, ngắn gọn, chuẩn văn phong tiểu thuyết.`,
    `Tuyệt đối không để lại chữ Hán, không giải thích, chỉ trả về đúng 1 dòng tiêu đề tiếng Việt (không cần ghi "Chương ${chNum}:" phía trước).`,
    `Tiêu đề gốc: ${rawTitle}`
  ].join("\n");

  const res = await generateStructuredText(prompt, apiKeys, {
    temperature: 0.2,
    maxOutputTokens: 120
  });
  const text = String(res?.text || res?.rawText || "").trim();
  const formatted = cleanTitleText(text, chNum);
  if (HAN_RE.test(formatted)) {
    throw new Error(`Title still contains Han chars: ${formatted}`);
  }
  return formatted;
}

async function repairDraftWithoutOriginal(draftContent, title, issues, apiKeys, bookTitle) {
  const prompt = [
    `Bạn là biên tập viên tiểu thuyết Trung - Việt cho bộ "${bookTitle}".`,
    `Đoạn chương dưới đây đang mắc các lỗi sau: ${issues.join(", ")}.`,
    "Yêu cầu bắt buộc:",
    "- Sửa triệt để mọi chữ Hán sót, ký tự ngoại ngữ lỗi, cụm convert Hán-Việt thô (đích, liễu, ngã môn, tựu...), câu lặp vòng vô nghĩa, và xóa mọi lời bình/ghi chú của AI.",
    "- Bảo toàn đầy đủ toàn bộ tình tiết và số đoạn của chương, tuyệt đối KHÔNG tóm tắt hay cắt ngắn.",
    "- Chỉ trả về toàn văn chương tiếng Việt đã sửa sạch sẽ, không thêm lời mở đầu hay markdown.",
    "",
    "<NOI_DUNG_CAN_SUA>",
    draftContent,
    "</NOI_DUNG_CAN_SUA>"
  ].join("\n");

  const res = await generateStructuredText(prompt, apiKeys, {
    temperature: 0.25,
    maxOutputTokens: 8192
  });
  const text = String(res?.text || res?.rawText || "").trim();
  if (!text) throw new Error("Empty repair response");
  return repairTranslationTextArtifacts(text, { title }).text;
}

function validateRepairedContent(sourceText, newContent, newTitle) {
  const issues = [];
  const trimmed = String(newContent || "").trim();
  if (!trimmed) issues.push("empty_content");
  if (HAN_RE.test(trimmed)) issues.push(`han_in_content:${(trimmed.match(HAN_RE) || []).length}`);
  if (FOREIGN_SCRIPT_RE.test(trimmed)) issues.push("foreign_script");
  if (PROMPT_LEAK_RE.test(trimmed)) issues.push("prompt_leak");
  if (detectRawHanVietTranscription(trimmed)) issues.push("raw_hanviet");
  if (HAN_RE.test(String(newTitle || ""))) issues.push("han_in_title");

  const q = evaluateTranslationQuality(sourceText || "", trimmed);
  if (q.qaRequired) {
    for (const qi of q.qaIssues) issues.push(qi);
  }
  return { ok: issues.length === 0, issues };
}

function issuePriority(item) {
  const issues = item.issues || [];
  if (issues.some((i) => i.startsWith("empty") || i.startsWith("missing") || i.startsWith("corrupt"))) return 1;
  if (issues.some((i) => i.startsWith("truncated") || i.startsWith("too_short"))) return 2;
  if (issues.some((i) => i.startsWith("raw_hanviet") || i.startsWith("repetition") || i.startsWith("prompt"))) return 3;
  if (issues.some((i) => i.startsWith("han_in_content") || i.startsWith("foreign_script"))) return 4;
  return 5; // title-only
}

async function main() {
  const startMs = Date.now();
  const deadlineMs = startMs + RUN_MINUTES * 60_000 - RESERVE_MS;

  const geminiKeys = parseApiKeys(process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || "");
  const groqKeys = parseApiKeys(process.env.GROQ_API_KEYS || process.env.GROQ_API_KEY || "");
  const allKeys = [...geminiKeys, ...groqKeys];

  if (!DRY_RUN && geminiKeys.length === 0) {
    throw new Error("Thiếu GEMINI_API_KEYS / GEMINI_API_KEY để chạy AI repair.");
  }

  const storage = createStorage();
  const engine = createTranslationEngine({ storage });

  let report = null;
  if (USE_LOCAL_REPORT && fs.existsSync(LOCAL_REPORT_PATH)) {
    report = JSON.parse(fs.readFileSync(LOCAL_REPORT_PATH, "utf8"));
  } else {
    report = await readJson(storage, DRIVE_REPORT_KEY);
    if (!report && fs.existsSync(LOCAL_REPORT_PATH)) {
      report = JSON.parse(fs.readFileSync(LOCAL_REPORT_PATH, "utf8"));
    }
  }

  if (!report || !Array.isArray(report.repairQueue)) {
    console.log("Không tìm thấy jobs/qa-audit-report.json hoặc repairQueue rỗng.");
    return;
  }

  const queue = report.repairQueue;
  let targets = queue.filter((item) => !item.repaired && !item.permanentError);
  if (ONLY_BOOK) targets = targets.filter((item) => item.bookId === ONLY_BOOK);

  targets.sort((a, b) => issuePriority(a) - issuePriority(b) || a.bookId.localeCompare(b.bookId) || a.chapterNumber - b.chapterNumber);

  console.log(
    `=== QA AI REPAIR WORKER ===\n` +
      `Total pending in queue: ${targets.length} | maxChapters=${MAX_CHAPTERS} | minutes=${RUN_MINUTES} | geminiKeys=${geminiKeys.length} | groqKeys=${groqKeys.length}`
  );

  if (targets.length === 0) {
    console.log("Tất cả chương trong hàng đợi kiểm duyệt đã được sửa xong!");
    return;
  }

  const indexCache = new Map();
  const dirtyBooks = new Set();
  let fixedCount = 0;
  let failedCount = 0;
  let attempted = 0;

  async function getBookIndex(bookId) {
    if (indexCache.has(bookId)) return indexCache.get(bookId);
    const idx = await readJson(storage, `books/${bookId}/index.json`);
    indexCache.set(bookId, idx);
    return idx;
  }

  async function flushBookIndexes() {
    for (const bookId of dirtyBooks) {
      const idx = indexCache.get(bookId);
      if (!idx) continue;
      idx.updatedAt = new Date().toISOString();
      if (!DRY_RUN) {
        await putJson(storage, `books/${bookId}/index.json`, idx, { bookTitle: idx.title });
      }
      console.log(`  [SYNC] Updated books/${bookId}/index.json`);
    }
    dirtyBooks.clear();
  }

  async function checkpointReport() {
    report.updatedAt = new Date().toISOString();
    report.repairQueue = report.repairQueue.filter((item) => !item.repaired);
    report.totals.criticalNeedsAi = report.repairQueue.filter((i) => !i.permanentError).length;
    if (!DRY_RUN) {
      await putJson(storage, DRIVE_REPORT_KEY, report);
    }
    try {
      fs.mkdirSync(path.dirname(LOCAL_REPORT_PATH), { recursive: true });
      fs.writeFileSync(LOCAL_REPORT_PATH, JSON.stringify(report, null, 2), "utf8");
    } catch {}
  }

  for (const item of targets) {
    if (attempted >= MAX_CHAPTERS) {
      console.log(`Đã đạt giới hạn --max-chapters (${MAX_CHAPTERS}).`);
      break;
    }
    if (Date.now() >= deadlineMs) {
      console.log("Sắp hết thời gian phiên chạy — lưu checkpoint để relay phiên tiếp theo.");
      break;
    }

    const { bookId, revision = 1, chapterNumber, issues = [] } = item;
    const chKey = `books/${bookId}/r${revision}/ch/${chapterNumber}.json`;
    const origKey = `books/${bookId}/r${revision}/ch/${chapterNumber}.original.json`;
    attempted++;

    console.log(`\n[${attempted}/${Math.min(targets.length, MAX_CHAPTERS)}] ${bookId} #${chapterNumber} | issues=${issues.join(", ")}`);
    if (DRY_RUN) continue;

    try {
      const [published, original, bookIdx, glossary] = await Promise.all([
        readJson(storage, chKey),
        readJson(storage, origKey),
        getBookIndex(bookId),
        engine.loadGlossary(bookId)
      ]);
      const bookTitle = bookIdx?.title || item.bookTitle || bookId;

      let newTitle = String(published?.title || item.title || `Chương ${chapterNumber}`).trim();
      let newContent = String(published?.content || "").trim();
      let usedModel = published?.model || "";
      let usedProvider = published?.provider || "";

      if (isTitleOnlyIssue(issues) && newContent.length >= 200 && !HAN_RE.test(newContent)) {
        // Fast title-only repair
        const srcTitle = String(original?.title || newTitle).trim();
        newTitle = await translateChapterTitle(srcTitle, chapterNumber, geminiKeys, bookTitle);
        console.log(`  ✓ Sửa tiêu đề: "${published?.title}" -> "${newTitle}"`);
      } else {
        // Full content repair
        const prevDoc = chapterNumber > 1 ? await readJson(storage, `books/${bookId}/r${revision}/ch/${chapterNumber - 1}.json`) : null;
        const previousContext = String(prevDoc?.content || "").slice(-1500);
        const sourceText = String(original?.content || original?.text || "").trim();

        if (sourceText.length >= 50) {
          const translated = await translateText(sourceText, geminiKeys, {
            forceCloud: true,
            bookTitle,
            glossary,
            previousContext,
            qualityAttempts: 3
          });
          newContent = repairTranslationTextArtifacts(translated.translation, { title: newTitle }).text;
          usedModel = (translated.modelsUsed || [])[0] || "gemini-repair";
          usedProvider = (translated.providersUsed || [])[0] || "gemini";

          // Also repair title if it has Han chars
          if (HAN_RE.test(newTitle) || /^第[0-9一二三四五六七八九十百千]+章/.test(newTitle) || !newTitle) {
            const rawTitle = String(original?.title || newTitle || `Chương ${chapterNumber}`).trim();
            if (HAN_RE.test(rawTitle)) {
              newTitle = await translateChapterTitle(rawTitle, chapterNumber, geminiKeys, bookTitle);
            }
          }
        } else if (newContent.length >= 50) {
          newContent = await repairDraftWithoutOriginal(newContent, newTitle, issues, geminiKeys, bookTitle);
          usedModel = "gemini-draft-repair";
          usedProvider = "gemini";
        } else {
          item.permanentError = "Thiếu cả bản gốc lẫn bản dịch để sửa.";
          failedCount++;
          console.warn(`  ✗ Bỏ qua: ${item.permanentError}`);
          continue;
        }

        const check = validateRepairedContent(sourceText, newContent, newTitle);
        if (!check.ok) {
          console.warn(`  ⚠ Sau sửa lần 1 vẫn còn: ${check.issues.join(", ")} -> thử tinh chỉnh thêm 1 lượt`);
          // One targeted polish pass on remaining issues
          newContent = await repairDraftWithoutOriginal(newContent, newTitle, check.issues, allKeys, bookTitle);
          const check2 = validateRepairedContent(sourceText, newContent, newTitle);
          if (!check2.ok) {
            throw new Error(`Chưa vượt quality gate sau 2 lượt: ${check2.issues.join(", ")}`);
          }
        }
      }

      const nowIso = new Date().toISOString();
      const updatedDoc = {
        ...(published || { bookId, revision, chapterNumber }),
        bookId,
        revision,
        chapterNumber,
        title: newTitle,
        content: newContent,
        provider: usedProvider || "gemini",
        model: usedModel || "gemini-qa-repair",
        status: "completed",
        qaReviewed: true,
        qaStatus: "approved",
        qaIssues: [],
        qaRepairedAt: nowIso,
        updatedAt: nowIso
      };

      await putJson(storage, chKey, updatedDoc, { bookTitle });

      if (bookIdx && Array.isArray(bookIdx.chapters)) {
        const entry = bookIdx.chapters.find((c) => Number(c.n || c.chapterNumber) === chapterNumber);
        if (entry) {
          entry.title = newTitle;
          entry.status = "completed";
          entry.translationStatus = "completed";
          entry.qaReviewed = true;
          entry.qaRequired = false;
          entry.qaIssues = [];
          entry.provider = updatedDoc.provider;
          entry.model = updatedDoc.model;
          dirtyBooks.add(bookId);
        }
      }

      item.repaired = true;
      fixedCount++;
      console.log(`  ✓ Đã sửa & kiểm duyệt đạt chuẩn (${newContent.length} ký tự)`);

      if (fixedCount % 10 === 0) {
        await flushBookIndexes();
        await checkpointReport();
      }
      await sleep(500);
    } catch (err) {
      failedCount++;
      item.attempts = (item.attempts || 0) + 1;
      item.lastError = String(err.message || err).slice(0, 240);
      if (item.attempts >= 3) {
        item.permanentError = item.lastError;
      }
      console.error(`  ✗ Lỗi khi sửa ${bookId} #${chapterNumber}: ${item.lastError}`);
      if (/quota|429|resource_exhausted|rate/i.test(item.lastError)) {
        await sleep(8000);
      }
    }
  }

  await flushBookIndexes();
  await checkpointReport();

  const remaining = report.repairQueue.filter((i) => !i.repaired && !i.permanentError).length;
  console.log(`\n=== QA REPAIR SESSION DONE ===`);
  console.log(`Fixed: ${fixedCount} | Failed: ${failedCount} | Remaining: ${remaining}`);

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `fixed=${fixedCount}\nremaining=${remaining}\n`);
  }
}

main().catch((err) => {
  console.error("QA Repair failed:", err);
  process.exit(1);
});

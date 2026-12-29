"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { createStorage } = require("../server/storage");
const { nextAudioJob, updateAudioJob, updateAudioManifest } = require("../server/audio/job-queue");
const { generate } = require("./generate-drive-audio");
const { storeChapterAudio, publicDownloadUrl, findChapterAudioOnDrive } = require("../server/audio/drive-storage");
const { resolveGenreVoice } = require("../server/audio/genre-voice-map");

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
}
loadEnv(path.resolve(".env.local"));
loadEnv(path.resolve(".env"));

function exec(command, args, options = {}) {
  return new Promise((resolve, reject) => execFile(command, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
}

async function inspectAudio(filePath, text) {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration,size", "-of", "json", filePath], { timeout: 30000 });
  const format = JSON.parse(stdout).format || {};
  const durationSeconds = Number(format.duration || 0);
  const bytes = Number(format.size || 0);
  const charCount = String(text).replace(/\s+/g, "").length;
  const charsPerSecond = durationSeconds > 0 ? charCount / durationSeconds : 0;
  // Minimum 3KB for very short chapters in AAC 32kbps; disallow empty or runaway artifacts
  if (durationSeconds < 1.5 || bytes < 3_000 || charsPerSecond < 3 || charsPerSecond > 40) {
    throw new Error(`Audio không đạt QA (duration=${durationSeconds.toFixed(1)}s, bytes=${bytes}, chars/s=${charsPerSecond.toFixed(1)}).`);
  }
  return { durationSeconds, bytes, charsPerSecond };
}

async function validatePublicAudio(url) {
  try {
    const response = await fetch(url, { headers: { Range: "bytes=0-1023" }, redirect: "follow" });
    if (response.status === 206 || response.status === 200) {
      return;
    }
    console.warn(`[AUDIO-WORKER] Cảnh báo kiểm tra public Drive: HTTP ${response.status}`);
  } catch (err) {
    console.warn(`[AUDIO-WORKER] Bỏ qua kiểm tra public Drive do mạng: ${err.message}`);
  }
}

async function processJob(job, storage) {
  await updateAudioJob(job.id, { status: "running", attempts: Number(job.attempts || 0) + 1, error: null }, storage);
  const isForce = job.mode === "force_all";
  const startAt = Math.max(1, Number(job.startChapter || 1));
  const synthEngine = String(process.env.AUDIO_SYNTH_ENGINE || "studio").toLowerCase();
  const isEdgeFast = synthEngine === "edge" || synthEngine === "edge-fast";

  // Preload v2 manifest once into memory to skip completed chapters in <1ms without spamming Drive API
  const rawManifest = await storage.get(`audio-jobs/manifests/${job.bookId}.json`).catch(() => null);
  const cachedManifest = rawManifest ? JSON.parse(rawManifest.toString("utf8")) : null;
  const readyChapters = new Set();
  if (!isForce && cachedManifest && cachedManifest.audioChapters && typeof cachedManifest.audioChapters === "object") {
    const isV2Manifest = Number(cachedManifest.schemaVersion || 0) >= 2;
    for (const [chStr, info] of Object.entries(cachedManifest.audioChapters)) {
      const isV2Entry = isV2Manifest || Number(info?.audioVersion || 0) >= 2 || info?.format === "m4a";
      if (info && info.ready && isV2Entry && (info.fileId || info.url)) {
        // If running studio GPU, allow upgrading edge-fast chapters later if requested
        if (!isEdgeFast && info.tier === "edge-fast" && process.env.UPGRADE_EDGE_TO_STUDIO === "1") continue;
        readyChapters.add(Number(chStr));
      }
    }
  }
  if (readyChapters.size > 0) {
    console.log(`[AUDIO-WORKER] Bỏ qua ${readyChapters.size} chương v2 đã hoàn thiện có sẵn trong Manifest.`);
  }

  for (let chapterNumber = startAt; chapterNumber <= job.totalChapters; chapterNumber += 1) {
    if (!isForce && readyChapters.has(chapterNumber)) {
      continue;
    }
    const fresh = await (async () => { const raw = await storage.get(`audio-jobs/jobs/${job.id}.json`); return raw && JSON.parse(raw.toString("utf8")); })();
    if (fresh?.status === "canceled") return;

    const key = `books/${job.bookId}/r${job.revision}/ch/${chapterNumber}.json`;
    const raw = await storage.get(key);
    if (!raw) throw new Error(`Thiếu dữ liệu chương ${chapterNumber}.`);
    const chapter = JSON.parse(raw.toString("utf8"));
    const text = String(chapter.content || chapter.text || "").trim();
    if (!text || /[\u3400-\u9fff]/.test(text.slice(0, 1000))) {
      console.log(`[AUDIO-WORKER] Dừng tại chương ${chapterNumber}: chưa có bản dịch tiếng Việt.`);
      await updateAudioJob(job.id, {
        status: chapterNumber > 1 ? "completed" : "waiting",
        stageMessage: chapterNumber > 1
          ? `Đã tạo audio v2 đến chương ${chapterNumber - 1}. Các chương tiếp theo chưa có bản dịch tiếng Việt.`
          : `Chưa thể tạo audio: chương ${chapterNumber} chưa có bản dịch tiếng Việt.`
      }, storage);
      return;
    }
    const sourceSha256 = crypto.createHash("sha256").update(text).digest("hex");

    // 1. Only trust v2 chapter audio (M4A / audioVersion >= 2); ignore wiped legacy v1 metadata
    if (!isForce && chapter.audio?.status === "ready" && Number(chapter.audio?.audioVersion || 0) >= 2 && chapter.audio.fileId) {
      await updateAudioManifest(job.bookId, chapterNumber, {
        ready: true,
        audioVersion: 2,
        format: chapter.audio.format || "m4a",
        tier: chapter.audio.tier || "studio-ngan",
        voiceName: chapter.audio.voiceName || "Nguyễn Ngọc Ngạn",
        url: chapter.audio.url,
        fileId: chapter.audio.fileId,
        durationSeconds: chapter.audio.durationSeconds || 0,
        bytes: chapter.audio.bytes || 0,
        timeline: chapter.audio.timeline
      }, storage);
      await updateAudioJob(job.id, {
        completedChapters: Math.max(Number(job.completedChapters || 0), chapterNumber),
        currentChapter: chapterNumber,
        progress: Math.round(chapterNumber / job.totalChapters * 100),
        stageMessage: `Chương ${chapterNumber} đã có sẵn audio v2 hợp lệ.`
      }, storage);
      continue;
    }

    // 2. Check if v2 M4A file already exists on Google Drive
    if (!isForce) {
      try {
        const driveAudio = await findChapterAudioOnDrive({
          bookId: job.bookId,
          chapterNumber,
          bookName: job.bookTitle,
          sourceSha256,
          format: "m4a"
        });
        if (driveAudio && driveAudio.url) {
          chapter.audio = {
            status: "ready",
            audioVersion: 2,
            format: "m4a",
            mimeType: "audio/mp4",
            tier: driveAudio.file.appProperties?.tier || "studio-ngan",
            provider: "google-drive-v2",
            voiceName: driveAudio.file.appProperties?.tier === "edge-fast" ? "Hoài My (AI)" : "Nguyễn Ngọc Ngạn",
            url: driveAudio.url,
            fileId: driveAudio.file.id,
            sourceSha256: driveAudio.file.appProperties?.sourceSha256 || sourceSha256,
            durationSeconds: Number(driveAudio.file.appProperties?.durationSeconds || 0),
            bytes: Number(driveAudio.file.size || 0),
            verifiedAt: new Date().toISOString()
          };
          await storage.put(key, Buffer.from(JSON.stringify(chapter, null, 2)), { contentType: "application/json; charset=utf-8" });
          await updateAudioManifest(job.bookId, chapterNumber, {
            ready: true,
            audioVersion: 2,
            format: "m4a",
            tier: chapter.audio.tier,
            voiceName: chapter.audio.voiceName,
            url: driveAudio.url,
            fileId: driveAudio.file.id,
            durationSeconds: chapter.audio.durationSeconds,
            bytes: chapter.audio.bytes
          }, storage);
          await updateAudioJob(job.id, {
            completedChapters: Math.max(Number(job.completedChapters || 0), chapterNumber),
            currentChapter: chapterNumber,
            consecutiveFailures: 0,
            progress: Math.round(chapterNumber / job.totalChapters * 100),
            stageMessage: `Chương ${chapterNumber} đã có M4A v2 trên Drive, liên kết thành công.`
          }, storage);
          continue;
        }
      } catch (driveCheckErr) {
        console.warn(`[AUDIO-WORKER] Kiểm tra Drive chương ${chapterNumber}:`, driveCheckErr.message);
      }
    }

    // 3. Synthesize Audio v2 (M4A AAC-LC 32kbps + loudnorm + faststart + exact timeline)
    const voiceConfig = resolveGenreVoice(job.genre || "", job.bookTitle || "");
    const voiceSignature = crypto.createHash("sha256").update(JSON.stringify({
      engine: synthEngine,
      genreKey: voiceConfig.genreKey
    })).digest("hex").slice(0, 8);
    const workDir = path.resolve("scratch", "audio-cache", `${job.bookId}-ch-${chapterNumber}-${sourceSha256.slice(0, 12)}-${voiceSignature}`);
    fs.mkdirSync(workDir, { recursive: true });
    const output = path.join(workDir, `${job.bookId}-chapter-${String(chapterNumber).padStart(4, "0")}.m4a`);

    console.log(`[AUDIO-WORKER] "${job.bookTitle}" Chương ${chapterNumber}/${job.totalChapters} [Engine: ${synthEngine}]`);
    await updateAudioJob(job.id, { currentChapter: chapterNumber, stageMessage: `Đang tạo audio v2 chương ${chapterNumber}/${job.totalChapters} [${isEdgeFast ? "Edge-TTS CPU" : voiceConfig.voiceName}]...` }, storage);

    const generated = await generate(text, output, workDir, {
      voiceConfig,
      engine: synthEngine,
      onProgress: async ({ completed, total }) => {
        if (completed === 1 || completed === total || completed % 5 === 0) {
          const chapterBase = (chapterNumber - 1) / job.totalChapters;
          const within = completed / total / job.totalChapters;
          await updateAudioJob(job.id, {
            progress: Math.min(99, Math.round((chapterBase + within) * 100)),
            stageMessage: `Chương ${chapterNumber} [${generatedLabel(isEdgeFast, voiceConfig)}]: đoạn ${completed}/${total}`
          }, storage).catch(() => {});
        }
      }
    });
    const qa = await inspectAudio(output, text);
    const stored = await storeChapterAudio({
      bookId: job.bookId,
      bookName: job.bookTitle,
      chapterNumber,
      sourceSha256,
      durationSeconds: qa.durationSeconds,
      tier: generated.tier,
      pipeline: isEdgeFast ? "edge-tts-m4a-v2" : "vieneu-m4a-v2",
      forceOverwrite: isForce,
      filePath: output
    });
    const url = publicDownloadUrl(stored.file.id);
    await validatePublicAudio(url);

    chapter.audio = {
      status: "ready",
      audioVersion: 2,
      format: "m4a",
      mimeType: "audio/mp4",
      tier: generated.tier,
      provider: isEdgeFast ? "edge-tts-v2" : "nguyen-ngoc-ngan-ai-v2",
      voiceName: generated.voiceName,
      url,
      fileId: stored.file.id,
      sourceSha256,
      durationSeconds: qa.durationSeconds,
      bytes: qa.bytes,
      timeline: generated.timeline,
      verifiedAt: new Date().toISOString()
    };
    await storage.put(key, Buffer.from(JSON.stringify(chapter, null, 2)), { contentType: "application/json; charset=utf-8" });
    await updateAudioManifest(job.bookId, chapterNumber, {
      ready: true,
      audioVersion: 2,
      format: "m4a",
      tier: generated.tier,
      voiceName: generated.voiceName,
      url,
      fileId: stored.file.id,
      durationSeconds: qa.durationSeconds,
      bytes: qa.bytes,
      timeline: generated.timeline
    }, storage);
    fs.rmSync(workDir, { recursive: true, force: true });
    await updateAudioJob(job.id, {
      completedChapters: Math.max(Number(job.completedChapters || 0), chapterNumber),
      currentChapter: chapterNumber,
      consecutiveFailures: 0,
      progress: Math.round(chapterNumber / job.totalChapters * 100),
      stageMessage: `Đã kiểm định & công bố M4A v2 chương ${chapterNumber}/${job.totalChapters} (${(qa.bytes / 1024).toFixed(0)} KB).`
    }, storage);
  }

  const finalStatus = await (async () => { const raw = await storage.get(`audio-jobs/jobs/${job.id}.json`); return raw && JSON.parse(raw.toString("utf8")); })();
  if (finalStatus?.status !== "canceled") {
    await updateAudioJob(job.id, {
      status: "completed",
      progress: 100,
      completedChapters: job.totalChapters,
      currentChapter: job.totalChapters,
      stageMessage: "Đã tạo và kiểm định toàn bộ audio v2 (M4A +faststart).",
      finishedAt: new Date().toISOString()
    }, storage);
  }
}

function generatedLabel(isEdgeFast, voiceConfig) {
  return isEdgeFast ? "Edge-TTS AI" : (voiceConfig?.voiceName || "Nguyễn Ngọc Ngạn");
}

async function runOnce(storage = createStorage()) {
  console.log(`[AUDIO-WORKER] Kiểm tra hàng đợi audio v2 (Driver: ${storage.driver}, Engine: ${process.env.AUDIO_SYNTH_ENGINE || "studio"})...`);
  let job = null;
  try {
    job = await nextAudioJob(storage);
  } catch (queueError) {
    console.error(`[AUDIO-WORKER] Lỗi truy vấn hàng đợi audio job: ${queueError.message}`);
    return false;
  }
  if (!job) {
    console.log("[AUDIO-WORKER] Không có audio job nào đang chờ xử lý.");
    return false;
  }
  console.log(`[AUDIO-WORKER] Bắt đầu xử lý job ${job.id} cho sách "${job.bookTitle}" (${job.completedChapters}/${job.totalChapters})...`);
  try {
    await processJob(job, storage);
  } catch (error) {
    const failures = Number(job.consecutiveFailures || 0) + 1;
    const delayMinutes = Math.min(60, 2 ** Math.min(failures, 6));
    try {
      await updateAudioJob(job.id, {
        status: "retrying",
        consecutiveFailures: failures,
        error: error.message,
        retryAt: new Date(Date.now() + delayMinutes * 60000).toISOString(),
        stageMessage: `Lỗi tạm thời; tự thử lại sau ${delayMinutes} phút.`
      }, storage);
    } catch (saveErr) {
      console.error(`[AUDIO-WORKER] Không thể lưu trạng thái lỗi của job ${job.id}: ${saveErr.message}`);
    }
    console.error(`[AUDIO] ${job.id}: ${error.message}`);
  }
  return true;
}

async function main() {
  const isAllowedEnv = Boolean(
    process.env.KAGGLE_KERNEL_RUN_TYPE ||
    process.env.KAGGLE_URL_BASE ||
    process.env.AUDIO_EXECUTION_ENV === "kaggle" ||
    process.env.GITHUB_ACTIONS ||
    process.env.CI
  );
  if (!isAllowedEnv) {
    throw new Error("Audio synthesis chỉ được phép chạy trên Kaggle hoặc worker kích hoạt trên GitHub Actions. Máy local chỉ quản lý hàng đợi.");
  }
  const once = process.argv.includes("--once");
  do { const worked = await runOnce(); if (once) break; await new Promise((resolve) => setTimeout(resolve, worked ? 2000 : 60000)); } while (true);
}

if (require.main === module) main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { inspectAudio, validatePublicAudio, processJob, runOnce };

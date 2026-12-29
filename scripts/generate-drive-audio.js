"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { storeChapterAudio, publicDownloadUrl } = require("../server/audio/drive-storage");

const INTER_CHUNK_PAUSE_SEC = 0.3;

function exec(command, args, options = {}) {
  return new Promise((resolve, reject) => execFile(command, args, options, (error, stdout, stderr) => {
    if (error) return reject(Object.assign(error, { stdout, stderr }));
    resolve({ stdout, stderr });
  }));
}

function loadEnv() {
  for (const name of [".env.local", ".env"]) {
    const file = path.resolve(__dirname, "..", name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!match || process.env[match[1]]) continue;
      process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
    }
  }
}

function splitText(text, maxChars = 800) {
  const pieces = String(text).split(/\n+/).map((part) => part.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const piece of pieces) {
    if (current && current.length + piece.length + 2 > maxChars) {
      chunks.push(current);
      current = "";
    }
    if (piece.length > maxChars) {
      const sentences = piece.match(/[^.!?…]+[.!?…]+|[^.!?…]+$/g) || [piece];
      for (const sentence of sentences) {
        if (sentence.length > maxChars) {
          if (current) chunks.push(current.trim());
          current = "";
          for (let offset = 0; offset < sentence.length; offset += maxChars) {
            chunks.push(sentence.slice(offset, offset + maxChars).trim());
          }
          continue;
        }
        if (current && current.length + sentence.length + 1 > maxChars) {
          chunks.push(current.trim());
          current = "";
        }
        current += `${current ? " " : ""}${sentence.trim()}`;
      }
    } else current = current ? `${current}\n\n${piece}` : piece;
  }
  if (current) chunks.push(current.trim());
  return chunks;
}

async function duration(file) {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file]);
  return Number(stdout.trim()) || 0;
}

async function createBreathSilenceWav(workDir, seconds = INTER_CHUNK_PAUSE_SEC) {
  const silencePath = path.join(workDir, "pause_breath.wav");
  if (fs.existsSync(silencePath) && fs.statSync(silencePath).size > 100) return silencePath;
  await exec("ffmpeg", [
    "-y", "-v", "error",
    "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono",
    "-t", String(seconds),
    "-c:a", "pcm_s16le",
    silencePath
  ], { timeout: 30000 });
  return silencePath;
}

async function synthesizeChunkViaEdgeCli(chunkText, outWav, workDir, idx, voice = "vi-VN-HoaiMyNeural", rate = "-4%") {
  const rawMp3 = path.join(workDir, `edge-${String(idx + 1).padStart(3, "0")}.mp3`);
  const txtFile = path.join(workDir, `edge-${String(idx + 1).padStart(3, "0")}.txt`);
  fs.writeFileSync(txtFile, chunkText, "utf8");
  try {
    await exec("edge-tts", [
      "--voice", voice,
      `--rate=${rate}`,
      "--file", txtFile,
      "--write-media", rawMp3
    ], { timeout: 90000 });
    await exec("ffmpeg", [
      "-y", "-v", "error",
      "-i", rawMp3,
      "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le",
      outWav
    ], { timeout: 60000 });
  } finally {
    if (fs.existsSync(rawMp3)) fs.rmSync(rawMp3, { force: true });
    if (fs.existsSync(txtFile)) fs.rmSync(txtFile, { force: true });
  }
}

async function synthesizeChunkViaVieneu(chunkText, outWav, idx, endpoint) {
  const rawWav = `${outWav}.raw.wav`;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: chunkText,
        seed_index: idx,
        engine: "nguyen-ngoc-ngan-ai",
        genre_key: "nguyen-ngoc-ngan"
      }),
      signal: AbortSignal.timeout(180000)
    });
    if (!response.ok) throw new Error(`VieNeu-TTS trả về HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
    fs.writeFileSync(rawWav, Buffer.from(await response.arrayBuffer()));
    // Standardize to 24kHz mono PCM so concat never mismatches sample rate/channels
    await exec("ffmpeg", [
      "-y", "-v", "error",
      "-i", rawWav,
      "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le",
      outWav
    ], { timeout: 60000 });
  } finally {
    if (fs.existsSync(rawWav)) fs.rmSync(rawWav, { force: true });
  }
}

async function generate(text, output, workDir, { onProgress = null, voiceConfig = null, engine = "" } = {}) {
  const synthEngine = String(engine || process.env.AUDIO_SYNTH_ENGINE || "studio").toLowerCase();
  const isEdgeFast = synthEngine === "edge" || synthEngine === "edge-fast";
  const chunks = splitText(text, isEdgeFast ? 900 : 750);
  const endpoint = process.env.VIENEU_TTS_URL || "http://127.0.0.1:8989/synthesize";
  const edgeVoice = process.env.EDGE_TTS_VOICE || "vi-VN-HoaiMyNeural";
  const voiceName = isEdgeFast ? (edgeVoice.includes("NamMinh") ? "Nam Minh (AI)" : "Hoài My (AI)") : (voiceConfig?.voiceName || "Nguyễn Ngọc Ngạn");

  const silenceWav = await createBreathSilenceWav(workDir, INTER_CHUNK_PAUSE_SEC);
  const list = [];
  const timeline = [];
  let accumChars = 0;
  let accumSec = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    const partWav = path.join(workDir, `part-${String(i + 1).padStart(3, "0")}.wav`);
    let partDuration = 0;

    if (fs.existsSync(partWav) && fs.statSync(partWav).size > 2000) {
      try {
        partDuration = await duration(partWav);
        if (partDuration > 0.1) {
          console.log(`[AUDIO] Dùng lại phần ${i + 1}/${chunks.length} từ cache (${partDuration.toFixed(2)}s).`);
          await onProgress?.({ completed: i + 1, total: chunks.length, phase: "synthesis", cached: true });
        }
      } catch {
        partDuration = 0;
      }
      if (partDuration <= 0.1) fs.rmSync(partWav, { force: true });
    }

    if (partDuration <= 0.1) {
      console.log(`[AUDIO] Tạo phần ${i + 1}/${chunks.length} [${synthEngine} / ${voiceName}]...`);
      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          if (isEdgeFast) {
            await synthesizeChunkViaEdgeCli(chunks[i], partWav, workDir, i, edgeVoice);
          } else {
            await synthesizeChunkViaVieneu(chunks[i], partWav, i, endpoint);
          }
          partDuration = await duration(partWav);
          if (fs.existsSync(partWav) && fs.statSync(partWav).size > 1000 && partDuration > 0.1) {
            lastError = null;
            break;
          }
          throw new Error("TTS trả về file âm thanh rỗng hoặc quá ngắn.");
        } catch (error) {
          lastError = error;
          if (fs.existsSync(partWav)) fs.rmSync(partWav, { force: true });
          console.warn(`[AUDIO] Phần ${i + 1}, lần ${attempt}/3 thất bại (${error.message}); sẽ ${attempt < 3 ? "thử lại" : "dừng"}.`);
          if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
        }
      }
      if (lastError) throw new Error(`Không tạo được phần ${i + 1}/${chunks.length} sau 3 lần: ${lastError.message}`);
      await onProgress?.({ completed: i + 1, total: chunks.length, phase: "synthesis", cached: false });
    }

    list.push(`file '${partWav.replace(/'/g, "'\\''").replace(/\\/g, "/")}'`);
    accumChars += chunks[i].length;
    accumSec += partDuration;
    if (i < chunks.length - 1) {
      list.push(`file '${silenceWav.replace(/'/g, "'\\''").replace(/\\/g, "/")}'`);
      accumSec += INTER_CHUNK_PAUSE_SEC;
    }
    timeline.push([accumChars, Number(accumSec.toFixed(2))]);
  }

  const concat = path.join(workDir, "concat.txt");
  fs.writeFileSync(concat, list.join("\n"), "utf8");

  // Audio v2 encoding: AAC-LC 32kbps mono 24kHz + EBU R128 loudnorm + faststart (moov atom at byte 0)
  // Measured: 3.7x smaller than 128k MP3, 1.86x smaller than 64k MP3, 100% iOS/Android/Desktop native.
  const isM4a = output.toLowerCase().endsWith(".m4a");
  const encodeArgs = isM4a
    ? [
        "-y", "-v", "error",
        "-f", "concat", "-safe", "0", "-i", concat,
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
        "-c:a", "aac", "-b:a", "32k", "-ac", "1", "-ar", "24000",
        "-map_metadata", "-1",
        "-movflags", "+faststart",
        output
      ]
    : [
        "-y", "-v", "error",
        "-f", "concat", "-safe", "0", "-i", concat,
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
        "-c:a", "libmp3lame", "-b:a", "48k", "-ac", "1", "-ar", "24000",
        "-map_metadata", "-1",
        output
      ];
  await exec("ffmpeg", encodeArgs, { timeout: 240000 });

  return {
    chunks: chunks.length,
    durationSeconds: await duration(output),
    format: isM4a ? "m4a" : "mp3",
    tier: isEdgeFast ? "edge-fast" : "studio-ngan",
    voiceName,
    timeline
  };
}

async function main() {
  const isAllowedEnv = Boolean(
    process.env.KAGGLE_KERNEL_RUN_TYPE ||
    process.env.KAGGLE_URL_BASE ||
    process.env.AUDIO_EXECUTION_ENV === "kaggle" ||
    process.env.GITHUB_ACTIONS ||
    process.env.CI
  );
  if (!isAllowedEnv) throw new Error("Tạo audio chỉ được phép chạy trên Kaggle hoặc worker kích hoạt trên GitHub Actions.");
  loadEnv();
  const [bookId, chapterArg, inputArg, bookNameArg] = process.argv.slice(2);
  const chapterNumber = Number(chapterArg);
  if (!bookId || !Number.isInteger(chapterNumber) || !inputArg) throw new Error("Usage: node scripts/generate-drive-audio.js <bookId> <chapterNumber> <chapter.txt> [bookName]");
  const input = path.resolve(inputArg);
  const candidate = fs.readFileSync(input, "utf8").replace(/^\uFEFF/, "").trim();
  const sourceSha256 = crypto.createHash("sha256").update(candidate).digest("hex");
  const safeBookId = String(bookId).replace(/[^A-Za-z0-9._-]/g, "_");
  const cacheRoot = path.resolve(__dirname, "..", "scratch", "audio-cache");
  const workDir = path.join(cacheRoot, `${safeBookId}-chapter-${chapterNumber}-${sourceSha256.slice(0, 16)}`);
  fs.mkdirSync(workDir, { recursive: true });
  const output = path.join(workDir, `${bookId}-chapter-${String(chapterNumber).padStart(4, "0")}.m4a`);
  const audio = await generate(candidate, output, workDir);
  const inferredBookName = path.basename(path.dirname(input)).split("-").map((word) => word ? word[0].toUpperCase() + word.slice(1) : word).join(" ");
  const stored = await storeChapterAudio({
    bookId,
    bookName: bookNameArg || inferredBookName,
    chapterNumber,
    sourceSha256,
    durationSeconds: audio.durationSeconds,
    tier: audio.tier,
    filePath: output
  });
  console.log(JSON.stringify({ ok: true, ...audio, sourceSha256, status: stored.status, fileId: stored.file.id, url: publicDownloadUrl(stored.file.id) }, null, 2));
  fs.rmSync(workDir, { recursive: true, force: true });
}

if (require.main === module) main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });

module.exports = { splitText, generate };

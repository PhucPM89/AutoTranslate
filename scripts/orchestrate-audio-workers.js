"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
}
loadEnv(path.resolve(".env.local"));
loadEnv(path.resolve(".env"));

const { createStorage } = require("../server/storage");
const { nextAudioJob } = require("../server/audio/job-queue");

const KERNEL_SLUG = "phucpm2003/f5-tts-vietnamese-expressive-worker";
const KERNEL_DIR = path.resolve(__dirname, "../kaggle-kernel");

function writeGithubOutput(key, value) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  try {
    fs.appendFileSync(outFile, `${key}=${value}\n`, "utf8");
  } catch {}
}

function getKaggleStatus() {
  const res = spawnSync("kaggle", ["kernels", "status", KERNEL_SLUG], { encoding: "utf8" });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || res.stdout || "").trim() };
  }
  const text = (res.stdout || "").trim();
  const match = text.match(/status\s+"([^"]+)"/i);
  const status = match ? match[1] : text;
  return { ok: true, status };
}

function pushKaggleKernel() {
  console.log(`[ORCHESTRATOR] Đang đóng gói Kaggle GPU Audio Worker v2 (${KERNEL_SLUG})...`);
  const buildDir = path.resolve(__dirname, "../scratch/kaggle-deploy");
  fs.mkdirSync(buildDir, { recursive: true });

  const metadataPath = path.join(KERNEL_DIR, "kernel-metadata.json");
  const workerSrcPath = path.join(KERNEL_DIR, "kaggle_audio_worker.py");

  fs.copyFileSync(metadataPath, path.join(buildDir, "kernel-metadata.json"));

  let code = fs.readFileSync(workerSrcPath, "utf8");
  const clientId = process.env.GOOGLE_DRIVE_CLIENT_ID || "";
  const clientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET || "";
  const refreshToken = process.env.GOOGLE_DRIVE_REFRESH_TOKEN || "";

  code = code.replace(
    'DRIVE_CLIENT_ID = os.environ.get("GOOGLE_DRIVE_CLIENT_ID", "")',
    `DRIVE_CLIENT_ID = os.environ.get("GOOGLE_DRIVE_CLIENT_ID", ${JSON.stringify(clientId)})`
  );
  code = code.replace(
    'DRIVE_CLIENT_SECRET = os.environ.get("GOOGLE_DRIVE_CLIENT_SECRET", "")',
    `DRIVE_CLIENT_SECRET = os.environ.get("GOOGLE_DRIVE_CLIENT_SECRET", ${JSON.stringify(clientSecret)})`
  );
  code = code.replace(
    'DRIVE_REFRESH_TOKEN = os.environ.get("GOOGLE_DRIVE_REFRESH_TOKEN", "")',
    `DRIVE_REFRESH_TOKEN = os.environ.get("GOOGLE_DRIVE_REFRESH_TOKEN", ${JSON.stringify(refreshToken)})`
  );

  fs.writeFileSync(path.join(buildDir, "kaggle_audio_worker.py"), code, "utf8");

  console.log(`[ORCHESTRATOR] Đẩy Kaggle GPU Audio Worker v2 lên máy chủ Kaggle...`);
  const res = spawnSync("kaggle", ["kernels", "push", "-p", buildDir], { encoding: "utf8" });
  try {
    fs.rmSync(buildDir, { recursive: true, force: true });
  } catch (_) {}

  if (res.status === 0 && (res.stdout || "").includes("successfully pushed")) {
    return { ok: true, message: (res.stdout || "").trim() };
  }
  return { ok: false, error: (res.stderr || res.stdout || "").trim() };
}

async function orchestrate({ kaggleOnly = process.argv.includes("--kaggle-only") } = {}) {
  const storage = createStorage();
  console.log(`[ORCHESTRATOR] Kiểm tra hàng đợi audio v2 (Driver: ${storage.driver}, kaggleOnly=${kaggleOnly})...`);

  let job = await nextAudioJob(storage);
  if (!job) {
    console.log("[ORCHESTRATOR] Hàng đợi trống -> tự động quét danh mục Drive tìm bộ truyện đã dịch full...");
    const { autoScanAndEnqueue } = require("./enqueue-audio-books");
    const newlyEnqueued = await autoScanAndEnqueue(storage);
    if (newlyEnqueued.length > 0) {
      console.log(`[ORCHESTRATOR] Đã xếp hàng ${newlyEnqueued.length} bộ truyện mới cho Audio v2!`);
      job = await nextAudioJob(storage);
    } else {
      console.log("[ORCHESTRATOR] Chưa có bộ truyện mới cần tạo audio.");
      writeGithubOutput("needs_failover", "false");
      writeGithubOutput("action", "idle");
      return { action: "idle" };
    }
  }

  console.log(`[ORCHESTRATOR] Job mục tiêu: ${job.bookTitle} (${job.completedChapters}/${job.totalChapters} chương).`);

  // 1. Prioritize Kaggle GPU (Studio Nguyễn Ngọc Ngạn M4A v2)
  const kaggleStatus = getKaggleStatus();
  console.log(`[ORCHESTRATOR] Trạng thái Kaggle Kernel: ${kaggleStatus.ok ? kaggleStatus.status : kaggleStatus.error}`);

  if (kaggleStatus.ok) {
    const isRunning = kaggleStatus.status.includes("RUNNING") || kaggleStatus.status.includes("QUEUED");
    if (isRunning) {
      const now = Date.now();
      const lastUpdated = job.updatedAt ? new Date(job.updatedAt).getTime() : 0;
      const isFresh = (now - lastUpdated) < 10 * 60 * 1000;

      if (isFresh && job.status === "running") {
        console.log(">>> [KAGGLE ACTIVE] Kaggle GPU v2 đang hoạt động bình thường. Không cần failover CPU. <<<");
        writeGithubOutput("needs_failover", "false");
        writeGithubOutput("action", "kaggle_running");
        return { action: "kaggle_running" };
      }
      console.log("[ORCHESTRATOR] Kaggle báo RUNNING nhưng job > 10 phút chưa cập nhật -> push lại Kaggle.");
    }

    const pushResult = pushKaggleKernel();
    if (pushResult.ok) {
      console.log(">>> [KAGGLE TRIGGERED] Đã kích hoạt Kaggle GPU Audio Worker v2! <<<");
      writeGithubOutput("needs_failover", "false");
      writeGithubOutput("action", "kaggle_triggered");
      return { action: "kaggle_triggered" };
    } else {
      console.warn(`[KAGGLE LIMIT] Không thể push Kaggle: ${pushResult.error}`);
    }
  } else {
    console.warn(`[KAGGLE UNAVAILABLE] Không truy vấn được Kaggle API: ${kaggleStatus.error}`);
  }

  // 2. Failover signal: fast Edge-TTS M4A batch on GitHub Actions CPU (never heavy PyTorch on 2-core CPU)
  writeGithubOutput("needs_failover", "true");
  writeGithubOutput("action", "needs_failover");
  if (kaggleOnly) {
    console.log(">>> [ORCHESTRATOR] Kaggle không khả dụng -> chuyển sang bước CPU Edge-TTS M4A failover. <<<");
    return { action: "needs_failover" };
  }

  console.log(">>> [FAILOVER CPU] Chạy Edge-TTS M4A v2 batch worker (nhanh gấp ~40x trên CPU)... <<<");
  process.env.AUDIO_SYNTH_ENGINE = process.env.AUDIO_SYNTH_ENGINE || "edge";
  const { runOnce } = require("./audio-worker");
  await runOnce(storage);
  return { action: "github_actions_executed" };
}

if (require.main === module) {
  orchestrate().catch((err) => {
    console.error("[ORCHESTRATOR ERROR]", err);
    process.exit(1);
  });
}

module.exports = { orchestrate, getKaggleStatus, pushKaggleKernel };

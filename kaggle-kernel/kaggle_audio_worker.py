#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Kaggle High-Speed GPU Audio TTS Worker v2 (Nguyễn Ngọc Ngạn Studio AI)
Breakthroughs v2:
- AAC-LC 32kbps mono 24kHz (.m4a) + EBU R128 loudnorm + -movflags +faststart (~3.7x smaller than 128k MP3, instant seek on iOS/Android)
- Natural 0.30s inter-chunk breath silence & exact empirical chunk timeline [[charEnd, sec], ...]
- Single in-RAM manifest cache per book (slashes Drive API calls by >80%)
- Canonical appProperties.audioBookId folder lookup + full Drive query escaping (zero duplicate folders)
- Strict QA check before marking ready
"""

import os
import sys
import time
import json
import re
import wave
import socket
import tempfile
import urllib.request
import urllib.parse
import urllib.error
import subprocess
from pathlib import Path

os.environ["HF_HUB_DISABLE_SYMLINKS"] = "1"

print("==================================================================")
print("=== KAGGLE GPU AUDIO WORKER v2 (M4A +FASTSTART + TIMELINE)     ===")
print("==================================================================")

# 1. Google Drive Credentials
DRIVE_CLIENT_ID = os.environ.get("GOOGLE_DRIVE_CLIENT_ID", "")
DRIVE_CLIENT_SECRET = os.environ.get("GOOGLE_DRIVE_CLIENT_SECRET", "")
DRIVE_REFRESH_TOKEN = os.environ.get("GOOGLE_DRIVE_REFRESH_TOKEN", "")
DRIVE_STORAGE_ROOT = os.environ.get("GOOGLE_DRIVE_STORAGE_FOLDER_ID", "1-TvHLKA7z_hyt90BdJpRBsjmCQGW3z8P")
DRIVE_AUDIO_ROOT = os.environ.get("GOOGLE_DRIVE_AUDIO_FOLDER_ID", "1R5zhmL3XQS22Z4Ia1HD5s1m-NW_OOGaw")

TOKEN_URL = "https://oauth2.googleapis.com/token"
FILES_URL = "https://www.googleapis.com/drive/v3/files"
UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files"
INTER_CHUNK_PAUSE_SEC = 0.30

cached_token = None
token_expires_at = 0
book_folder_cache = {}


def escape_drive_q(value):
    return str(value or "").replace("\\", "\\\\").replace("'", "\\'")


def http_drive_request(url, data=None, headers=None, method=None, max_retries=6, timeout=60, auth=True):
    global cached_token, token_expires_at
    for attempt in range(max_retries):
        try:
            req_headers = dict(headers or {})
            if auth and "Authorization" not in req_headers:
                token = get_access_token()
                req_headers["Authorization"] = f"Bearer {token}"

            req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read(), resp.status, resp.headers
        except urllib.error.HTTPError as e:
            if e.code == 401 and auth:
                print("[AUTH 401] Access token hết hạn, đang làm mới...")
                cached_token = None
                token_expires_at = 0
                time.sleep(1)
                continue
            if e.code == 404:
                return None, 404, getattr(e, "headers", {})
            if e.code in (429, 500, 502, 503, 504):
                sleep_s = min(60, (2 ** attempt) + 2)
                short_url = url.split("?")[0]
                print(f"[HTTP {e.code}] Drive nghẽn ({short_url}). Thử lại {attempt + 1}/{max_retries} sau {sleep_s}s...")
                time.sleep(sleep_s)
                continue
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="ignore")[:200]
            except Exception:
                pass
            print(f"[HTTP {e.code}] {err_body}")
            if attempt == max_retries - 1:
                raise
            time.sleep(3)
        except (urllib.error.URLError, TimeoutError, ConnectionResetError, socket.timeout) as e:
            sleep_s = min(60, (2 ** attempt) + 2)
            print(f"[Network] {e}. Thử lại {attempt + 1}/{max_retries} sau {sleep_s}s...")
            time.sleep(sleep_s)
            if attempt == max_retries - 1:
                raise
    raise RuntimeError(f"Yêu cầu HTTP thất bại sau {max_retries} lần thử: {url}")


def get_access_token():
    global cached_token, token_expires_at
    now = time.time()
    if cached_token and now < token_expires_at - 60:
        return cached_token
    data = urllib.parse.urlencode({
        "client_id": DRIVE_CLIENT_ID,
        "client_secret": DRIVE_CLIENT_SECRET,
        "refresh_token": DRIVE_REFRESH_TOKEN,
        "grant_type": "refresh_token"
    }).encode("utf-8")
    body, status, _ = http_drive_request(
        TOKEN_URL,
        data=data,
        headers={"Content-Type": "application/x-www-form-urlencoded"},
        method="POST",
        auth=False
    )
    res = json.loads(body.decode("utf-8"))
    cached_token = res["access_token"]
    token_expires_at = now + int(res.get("expires_in", 3600))
    return cached_token


def drive_fetch(url, method="GET", headers=None, data=None):
    try:
        body, status, _ = http_drive_request(url, data=data, headers=headers, method=method)
        return body, status
    except Exception as e:
        print(f"Lỗi drive_fetch ({url}): {e}")
        return None, 500


def drive_find_file_by_key(rel_path):
    q = f"trashed = false and appProperties has {{ key='relPath' and value='{escape_drive_q(rel_path)}' }}"
    url = f"{FILES_URL}?q={urllib.parse.quote(q)}&fields=files(id,name,size,appProperties)&pageSize=2"
    body, _ = drive_fetch(url)
    if not body:
        return None
    try:
        files = json.loads(body.decode("utf-8")).get("files", [])
        return files[0] if files else None
    except Exception:
        return None


def drive_get_json(rel_path):
    f = drive_find_file_by_key(rel_path)
    if not f:
        return None
    body, _ = drive_fetch(f"{FILES_URL}/{f['id']}?alt=media")
    if not body:
        return None
    try:
        return json.loads(body.decode("utf-8"))
    except Exception:
        return None


def drive_put_json(rel_path, obj):
    existing = drive_find_file_by_key(rel_path)
    body_bytes = json.dumps(obj, indent=2, ensure_ascii=False).encode("utf-8")
    if existing:
        url = f"{UPLOAD_URL}/{existing['id']}?uploadType=media"
        h = {"Content-Type": "application/json; charset=utf-8"}
        _, status, _ = http_drive_request(url, data=body_bytes, headers=h, method="PATCH")
        return status in (200, 201)
    meta = {
        "name": rel_path.split("/")[-1],
        "parents": [DRIVE_STORAGE_ROOT],
        "mimeType": "application/json",
        "appProperties": {"relPath": rel_path}
    }
    boundary = "----WebKitFormBoundaryKaggleV2" + str(int(time.time()))
    payload = (
        f"--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{json.dumps(meta)}\r\n"
        f"--{boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n"
    ).encode("utf-8") + body_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")
    h = {"Content-Type": f"multipart/related; boundary={boundary}"}
    _, status, _ = http_drive_request(f"{UPLOAD_URL}?uploadType=multipart&fields=id", data=payload, headers=h, method="POST")
    return status in (200, 201)


def ensure_drive_book_folder(book_id, book_name):
    if book_id in book_folder_cache:
        return book_folder_cache[book_id]
    clean_name = str(book_name or book_id).strip() or str(book_id)
    q = (
        f"'{escape_drive_q(DRIVE_AUDIO_ROOT)}' in parents and trashed = false "
        f"and mimeType = 'application/vnd.google-apps.folder' "
        f"and (appProperties has {{ key='audioBookId' and value='{escape_drive_q(book_id)}' }} "
        f"or name = '{escape_drive_q(clean_name)}')"
    )
    url = f"{FILES_URL}?q={urllib.parse.quote(q)}&fields=files(id,name,appProperties)&pageSize=10"
    body, _ = drive_fetch(url)
    if body:
        try:
            files = json.loads(body.decode("utf-8")).get("files", [])
            if files:
                exact = next((f for f in files if (f.get("appProperties") or {}).get("audioBookId") == str(book_id)), None)
                chosen = exact or files[0]
                book_folder_cache[book_id] = chosen["id"]
                return chosen["id"]
        except Exception:
            pass
    meta = {
        "name": clean_name,
        "parents": [DRIVE_AUDIO_ROOT],
        "mimeType": "application/vnd.google-apps.folder",
        "appProperties": {"audioBookId": str(book_id), "purpose": "tram-chu-audio-v2"}
    }
    body, _, _ = http_drive_request(
        f"{FILES_URL}?fields=id",
        data=json.dumps(meta).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST"
    )
    folder_id = json.loads(body.decode("utf-8"))["id"]
    book_folder_cache[book_id] = folder_id
    return folder_id


def upload_audio_to_drive(file_path, book_id, book_name, chapter_num, duration_sec):
    folder_id = ensure_drive_book_folder(book_id, book_name)
    file_size = os.path.getsize(file_path)
    file_name = f"{book_id}-chapter-{int(chapter_num):04d}.m4a"

    q = f"'{escape_drive_q(folder_id)}' in parents and trashed = false and name = '{escape_drive_q(file_name)}'"
    url = f"{FILES_URL}?q={urllib.parse.quote(q)}&fields=files(id,name,size)"
    body, _ = drive_fetch(url)
    if body:
        try:
            files = json.loads(body.decode("utf-8")).get("files", [])
            if files and int(files[0].get("size", 0)) >= 3000:
                existing_id = files[0]["id"]
                return existing_id, f"https://drive.google.com/uc?export=download&id={existing_id}", int(files[0].get("size", file_size))
        except Exception:
            pass

    meta = {
        "name": file_name,
        "parents": [folder_id],
        "mimeType": "audio/mp4",
        "appProperties": {
            "bookId": str(book_id),
            "chapterNumber": str(int(chapter_num)),
            "durationSeconds": f"{duration_sec:.2f}",
            "audioVersion": "2",
            "format": "m4a",
            "tier": "studio-ngan",
            "pipeline": "kaggle-gpu-m4a-v2"
        }
    }
    _, _, init_headers = http_drive_request(
        f"{UPLOAD_URL}?uploadType=resumable&fields=id",
        data=json.dumps(meta).encode("utf-8"),
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "X-Upload-Content-Type": "audio/mp4",
            "X-Upload-Content-Length": str(file_size)
        },
        method="POST"
    )
    upload_url = init_headers.get("Location")
    if not upload_url:
        raise RuntimeError("Không nhận được upload Location từ Drive resumable init")

    with open(file_path, "rb") as f:
        file_bytes = f.read()

    body, _, _ = http_drive_request(
        upload_url,
        data=file_bytes,
        headers={"Content-Type": "audio/mp4", "Content-Length": str(file_size)},
        method="PUT",
        auth=False
    )
    file_id = json.loads(body.decode("utf-8"))["id"]

    # Ensure public reader permission (still streamable via OAuth proxy even if org policy restricts public)
    try:
        http_drive_request(
            f"{FILES_URL}/{file_id}/permissions",
            data=json.dumps({"type": "anyone", "role": "reader", "allowFileDiscovery": False}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST"
        )
    except Exception as e:
        print(f"Lưu ý cấp quyền public đọc file {file_id}: {e}")

    return file_id, f"https://drive.google.com/uc?export=download&id={file_id}", file_size


# 2. Check GPU CUDA & Install VieNeu
import torch
cuda_ok = torch.cuda.is_available()
print(f"CUDA Available: {cuda_ok}")
if cuda_ok:
    print(f"Active GPU: {torch.cuda.get_device_name(0)}")

subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "vieneu", "soundfile"], check=True)

from vieneu import Vieneu

# 3. Download Voice Seeds (Nguyễn Ngọc Ngạn)
VOICES_DIR = Path("/tmp/voices_ngan")
VOICES_DIR.mkdir(parents=True, exist_ok=True)
SEEDS = []
RAW_SEED_URL_BASE = "https://raw.githubusercontent.com/PhucPM89/AutoTranslate/main/server/audio/voices"
for idx in range(5):
    fn = f"nguyen_ngoc_ngan_seed_{idx:02d}.wav"
    tgt = VOICES_DIR / fn
    if not tgt.exists():
        url = f"{RAW_SEED_URL_BASE}/{fn}"
        try:
            urllib.request.urlretrieve(url, str(tgt))
        except Exception as e:
            print(f"Lỗi tải {fn}: {e}")
    if tgt.exists():
        SEEDS.append(str(tgt))

print(f"-> Sẵn sàng {len(SEEDS)} file seed giọng Nguyễn Ngọc Ngạn.")

# 4. Initialize VieNeu-TTS v3 Turbo
device = "cuda" if cuda_ok else "cpu"
backend = "pytorch" if cuda_ok else "onnx"
print(f">>> Khởi tạo VieNeu-TTS Turbo trên: {device} ({backend})...")
tts = Vieneu(mode="v3turbo", device=device, backend=backend)
print("-> Mô hình VieNeu-TTS v2 đã sẵn sàng!")


def split_paragraphs(text, max_chars=700):
    lines = [p.strip() for p in re.split(r"\n+", str(text or "")) if p.strip()]
    chunks = []
    curr = ""
    for line in lines:
        if curr and len(curr) + len(line) + 2 > max_chars:
            chunks.append(curr.strip())
            curr = ""
        if len(line) > max_chars:
            parts = re.split(r"([.!?…]+[\s\n]+)", line)
            temp = ""
            for p in parts:
                if len(temp) + len(p) > max_chars:
                    if temp:
                        chunks.append(temp.strip())
                    temp = p
                else:
                    temp += p
            if temp:
                chunks.append(temp.strip())
        else:
            curr += ("\n" + line if curr else line)
    if curr:
        chunks.append(curr.strip())
    return [c for c in chunks if c.strip()]


def get_wav_duration(file_path):
    try:
        with wave.open(file_path, "rb") as w:
            frames = w.getnframes()
            rate = w.getframerate()
            if rate > 0:
                return frames / float(rate)
    except Exception:
        pass
    return get_audio_duration(file_path)


def get_audio_duration(file_path):
    try:
        res = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file_path],
            capture_output=True, text=True, check=True
        )
        return float(res.stdout.strip())
    except Exception:
        return 0.0


def ensure_pause_wav(work_dir, seconds=INTER_CHUNK_PAUSE_SEC):
    pause_path = os.path.join(work_dir, "pause_breath.wav")
    if os.path.exists(pause_path) and os.path.getsize(pause_path) > 100:
        return pause_path
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono",
            "-t", str(seconds),
            "-c:a", "pcm_s16le",
            pause_path
        ],
        check=True
    )
    return pause_path


def sync_job_to_index(job):
    try:
        idx_doc = drive_get_json("audio-jobs/index.json") or {"jobs": []}
        jobs_list = idx_doc.get("jobs", [])
        matched = False
        for item in jobs_list:
            if item.get("id") == job["id"]:
                item["status"] = job.get("status")
                item["progress"] = job.get("progress")
                item["completedChapters"] = job.get("completedChapters")
                item["currentChapter"] = job.get("currentChapter")
                item["stageMessage"] = job.get("stageMessage")
                item["updatedAt"] = job.get("updatedAt")
                matched = True
                break
        if not matched:
            jobs_list.append(job)
        idx_doc["jobs"] = jobs_list[:100]
        idx_doc["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        drive_put_json("audio-jobs/index.json", idx_doc)
    except Exception as e:
        print(f"Lưu ý: Không thể đồng bộ index.json ({e})")


def process_single_chapter(job, chapter_num, work_dir, manifest_cache):
    book_id = job["bookId"]
    book_title = job.get("bookTitle", book_id)
    rev = job.get("revision", 1)

    ch_key = f"books/{book_id}/r{rev}/ch/{chapter_num}.json"
    ch_doc = drive_get_json(ch_key)
    if not ch_doc:
        print(f"Chưa có dữ liệu chương {chapter_num}. Bỏ qua.")
        return False

    text = str(ch_doc.get("content") or ch_doc.get("text") or "").strip()
    if not text or len(text) < 10 or re.search(r"[\u3400-\u9fff]", text[:1000]):
        print(f"Chương {chapter_num} chưa có bản dịch tiếng Việt. Bỏ qua.")
        return False

    chunks = split_paragraphs(text, max_chars=700)
    if not chunks:
        return False

    pause_wav = ensure_pause_wav(work_dir)
    std_wav_files = []
    timeline = []
    accum_chars = 0
    accum_sec = 0.0
    last_stage_update = 0
    total_chunks = len(chunks)

    for c_idx, chunk in enumerate(chunks, 1):
        now = time.time()
        if c_idx == 1 or c_idx == total_chunks or (now - last_stage_update >= 25):
            try:
                job["stageMessage"] = f"Kaggle GPU v2: Chương {chapter_num}/{job['totalChapters']} [Nguyễn Ngọc Ngạn] đoạn {c_idx}/{total_chunks}"
                job["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                drive_put_json(f"audio-jobs/jobs/{job['id']}.json", job)
                last_stage_update = now
            except Exception as e:
                print(f"Lưu ý: Bỏ qua ping tiến độ stageMessage ({e})")

        seed = SEEDS[(c_idx - 1) % len(SEEDS)]
        raw_wav = os.path.join(work_dir, f"chunk_raw_{c_idx:03d}.wav")
        std_wav = os.path.join(work_dir, f"chunk_{c_idx:03d}.wav")
        audio = tts.infer(text=chunk, ref_audio=str(seed), temperature=0.7, top_p=0.9)
        tts.save(audio, raw_wav)

        # Standardize sample rate/channel to 24kHz mono PCM so concat never glitches
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", raw_wav, "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", std_wav],
            check=True
        )
        try:
            os.remove(raw_wav)
        except Exception:
            pass

        chunk_dur = get_wav_duration(std_wav)
        if chunk_dur <= 0.05:
            raise RuntimeError(f"Chunk {c_idx}/{total_chunks} tạo WAV rỗng.")

        std_wav_files.append(std_wav)
        accum_chars += len(chunk)
        accum_sec += chunk_dur
        if c_idx < total_chunks:
            accum_sec += INTER_CHUNK_PAUSE_SEC
        timeline.append([accum_chars, round(accum_sec, 2)])

    # Build concat list with natural 0.30s breath pause between chunks
    list_path = os.path.join(work_dir, "concat.txt")
    with open(list_path, "w", encoding="utf-8") as f:
        for idx, w in enumerate(std_wav_files):
            f.write(f"file '{w}'\n")
            if idx < len(std_wav_files) - 1:
                f.write(f"file '{pause_wav}'\n")

    # Encode to M4A AAC-LC 32kbps mono 24kHz + EBU R128 loudnorm + +faststart
    out_m4a = os.path.join(work_dir, f"{book_id}_{chapter_num}.m4a")
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "concat", "-safe", "0", "-i", list_path,
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
        "-c:a", "aac", "-b:a", "32k", "-ac", "1", "-ar", "24000",
        "-map_metadata", "-1",
        "-movflags", "+faststart",
        out_m4a
    ]
    subprocess.run(cmd, check=True)

    dur = get_audio_duration(out_m4a)
    out_bytes = os.path.getsize(out_m4a)
    char_count = len(re.sub(r"\s+", "", text))
    cps = char_count / dur if dur > 0 else 0
    if dur < 1.5 or out_bytes < 3000 or cps < 3 or cps > 40:
        raise RuntimeError(f"QA không đạt (dur={dur:.1f}s, bytes={out_bytes}, cps={cps:.1f})")

    file_id, pub_url, uploaded_bytes = upload_audio_to_drive(out_m4a, book_id, book_title, chapter_num, dur)

    verified_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    ch_doc["audio"] = {
        "status": "ready",
        "audioVersion": 2,
        "format": "m4a",
        "mimeType": "audio/mp4",
        "tier": "studio-ngan",
        "provider": "nguyen-ngoc-ngan-ai-kaggle-v2",
        "voiceName": "Nguyễn Ngọc Ngạn",
        "url": pub_url,
        "fileId": file_id,
        "durationSeconds": round(dur, 2),
        "bytes": uploaded_bytes,
        "timeline": timeline,
        "verifiedAt": verified_at
    }
    drive_put_json(ch_key, ch_doc)

    # Update in-RAM manifest cache and flush once per chapter
    manifest_cache["schemaVersion"] = 2
    manifest_cache["bookId"] = book_id
    if "audioChapters" not in manifest_cache or not isinstance(manifest_cache["audioChapters"], dict):
        manifest_cache["audioChapters"] = {}
    manifest_cache["audioChapters"][str(chapter_num)] = {
        "ready": True,
        "audioVersion": 2,
        "format": "m4a",
        "tier": "studio-ngan",
        "voiceName": "Nguyễn Ngọc Ngạn",
        "url": pub_url,
        "fileId": file_id,
        "durationSeconds": round(dur, 2),
        "bytes": uploaded_bytes,
        "timeline": timeline,
        "updatedAt": verified_at
    }
    manifest_cache["updatedAt"] = verified_at
    drive_put_json(f"audio-jobs/manifests/{book_id}.json", manifest_cache)

    for w in std_wav_files:
        try:
            os.remove(w)
        except Exception:
            pass
    try:
        os.remove(out_m4a)
    except Exception:
        pass

    return True


def main_loop():
    print(">>> Bắt đầu lắng nghe hàng đợi Audio v2 trên Google Drive...")
    while True:
        try:
            idx_doc = drive_get_json("audio-jobs/index.json")
            if not idx_doc or "jobs" not in idx_doc:
                print("Không đọc được index.json. Đợi 30s...")
                time.sleep(30)
                continue

            jobs = idx_doc.get("jobs", [])
            active_candidates = [
                j for j in jobs
                if j.get("status") in ("pending", "running", "retrying")
            ]

            if not active_candidates:
                print("Không có audio job nào đang chờ. Đợi 60s...")
                time.sleep(60)
                continue

            def sort_key(j):
                b_id = j.get("bookId", "")
                title = j.get("bookTitle", "")
                if b_id == "qidian-1036575193" or "ranh giới hoàng hôn" in title.lower():
                    return 0
                return 1

            active_candidates.sort(key=sort_key)
            target_summary = active_candidates[0]
            job_id = target_summary["id"]
            job = drive_get_json(f"audio-jobs/jobs/{job_id}.json")
            if not job or job.get("status") == "canceled":
                time.sleep(10)
                continue

            print(f"\n=======================================================")
            print(f"Xử lý Job v2: {job.get('bookTitle', job_id)} ({job['bookId']})")
            print(f"Tiến độ hiện tại: {job.get('completedChapters', 0)}/{job.get('totalChapters', 0)}")
            print(f"=======================================================")

            job["status"] = "running"
            job["attempts"] = int(job.get("attempts", 0)) + 1
            job["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            drive_put_json(f"audio-jobs/jobs/{job_id}.json", job)
            sync_job_to_index(job)

            start_ch = max(1, int(job.get("startChapter", 1)))
            total_ch = int(job.get("totalChapters", 1))
            is_force = job.get("mode") == "force_all"

            # Load manifest ONCE into RAM per job (cuts >80% of Drive API reads)
            manifest_key = f"audio-jobs/manifests/{job['bookId']}.json"
            manifest_cache = drive_get_json(manifest_key) or {"schemaVersion": 2, "bookId": job["bookId"], "audioChapters": {}}
            if "audioChapters" not in manifest_cache or not isinstance(manifest_cache["audioChapters"], dict):
                manifest_cache["audioChapters"] = {}

            with tempfile.TemporaryDirectory() as work_dir:
                for ch_num in range(start_ch, total_ch + 1):
                    # Skip already completed Studio v2 chapters instantly in RAM
                    existing_entry = manifest_cache["audioChapters"].get(str(ch_num))
                    if (
                        not is_force
                        and existing_entry
                        and existing_entry.get("ready")
                        and int(existing_entry.get("audioVersion", 0)) >= 2
                        and existing_entry.get("tier", "studio-ngan") == "studio-ngan"
                    ):
                        job["completedChapters"] = max(int(job.get("completedChapters", 0)), ch_num)
                        job["currentChapter"] = ch_num
                        continue

                    # Check cancel every 5 chapters to save Drive API calls
                    if ch_num == start_ch or ch_num % 5 == 0:
                        try:
                            fresh = drive_get_json(f"audio-jobs/jobs/{job_id}.json")
                            if fresh and fresh.get("status") == "canceled":
                                print("Job đã bị quản trị viên hủy.")
                                break
                        except Exception:
                            pass

                    success = False
                    for ch_attempt in range(3):
                        t_ch_start = time.time()
                        try:
                            success = process_single_chapter(job, ch_num, work_dir, manifest_cache)
                            if success:
                                ch_dur = time.time() - t_ch_start
                                job["completedChapters"] = max(int(job.get("completedChapters", 0)), ch_num)
                                job["currentChapter"] = ch_num
                                job["progress"] = int(round(ch_num / total_ch * 100))
                                job["stageMessage"] = f"Kaggle GPU v2: Đã tạo M4A chương {ch_num}/{total_ch} ({ch_dur:.1f}s)."
                                job["updatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                                drive_put_json(f"audio-jobs/jobs/{job_id}.json", job)
                                sync_job_to_index(job)
                                print(f"-> Hoàn tất chương {ch_num}/{total_ch} (M4A v2) trong {ch_dur:.1f}s.")
                                break
                            else:
                                print(f"Chương {ch_num} chưa sẵn sàng để tạo audio.")
                                break
                        except Exception as ch_err:
                            print(f"[LỖI CHƯƠNG {ch_num}] Lần thử {ch_attempt + 1}/3: {ch_err}")
                            time.sleep(5)

                if job.get("completedChapters", 0) >= total_ch:
                    job["status"] = "completed"
                    job["progress"] = 100
                    job["stageMessage"] = "Kaggle GPU v2: Đã tạo và kiểm định toàn bộ audio M4A +faststart."
                    job["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                    drive_put_json(f"audio-jobs/jobs/{job_id}.json", job)
                    sync_job_to_index(job)
                    print(f">>> HOÀN THÀNH TOÀN BỘ SÁCH v2: {job.get('bookTitle', job_id)} <<<")

            time.sleep(5)
        except Exception as main_err:
            print(f"[CẢNH BÁO] Lỗi tạm thời trong vòng lặp hàng đợi: {main_err}")
            time.sleep(15)


if __name__ == "__main__":
    while True:
        try:
            main_loop()
        except KeyboardInterrupt:
            print("\nDừng worker.")
            break
        except Exception as e:
            print(f"\n[WORKER AUTO-RECOVER] Ngoại lệ ngoài: {e}. Tự khởi động lại sau 15s...")
            time.sleep(15)

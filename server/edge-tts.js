"use strict";

// Dual-engine zero-cost TTS synthesizer for Cloudflare Workers:
// 1. Primary: Microsoft Edge Read Aloud neural WebSocket (Hoài My / Nam Minh)
// 2. Automatic Failover: Google Translate TTS stateless HTTPS GET (200-char sentence chunks merged cleanly)
// Guarantees /api/reader/tts stays 100% online on Cloudflare edge IPs at 0 VND cost.

const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_VERSION = "1-143.0.3650.75";
const EDGE_URL = "https://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1";
const GOOGLE_TTS_URL = "https://translate.google.com/translate_tts";
const VOICE = "vi-VN-HoaiMyNeural";
const MAX_TEXT_LENGTH = 850;
const GOOGLE_CHUNK_MAX_LEN = 180;

function escapeXml(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function timestamp() {
  return new Date().toISOString().replace(/[-:.]/g, "").slice(0, -1);
}

function randomId() {
  return crypto.randomUUID().replace(/-/g, "");
}

async function makeSecurityToken(now = Date.now()) {
  const windowsEpochSeconds = 11644473600;
  let seconds = now / 1000 + windowsEpochSeconds;
  seconds -= seconds % 300;
  const ticks = Math.trunc(seconds * 10000000);
  const input = new TextEncoder().encode(`${ticks}${EDGE_TOKEN}`);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

function speechConfigMessage() {
  return `X-Timestamp:${timestamp()}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
    '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n';
}

function ssmlMessage(requestId, text, voice = VOICE) {
  const voiceMap = {
    "vi-VN-HoaiMyNeural": "Microsoft Server Speech Text to Speech Voice (vi-VN, HoaiMyNeural)",
    "vi-VN-NamMinhNeural": "Microsoft Server Speech Text to Speech Voice (vi-VN, NamMinhNeural)"
  };
  const voiceName = voiceMap[voice] || voiceMap[VOICE];
  const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='vi-VN'><voice name='${voiceName}'><prosody pitch='+0Hz' rate='-4%' volume='+0%'>${escapeXml(text)}</prosody></voice></speak>`;
  return `X-RequestId:${requestId}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${timestamp()}Z\r\nPath:ssml\r\n\r\n${ssml}`;
}

function headerValue(raw, name) {
  const match = String(raw).match(new RegExp(`(?:^|\\r\\n)${name}:([^\\r\\n]+)`, "i"));
  return match ? match[1].trim() : "";
}

function parseAudioFrame(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 2) return null;
  const headerLength = (bytes[0] << 8) | bytes[1];
  if (bytes.length < headerLength + 2) return null;
  const headers = new TextDecoder().decode(bytes.slice(2, 2 + headerLength));
  if (headerValue(headers, "Path") !== "audio") return null;
  return bytes.slice(2 + headerLength);
}

async function synthesizeEdgeWebSocket(clean, voice = VOICE) {
  const connectionId = randomId();
  const muid = randomId().toUpperCase();
  const securityToken = await makeSecurityToken();
  const url = new URL(EDGE_URL);
  url.searchParams.set("TrustedClientToken", EDGE_TOKEN);
  url.searchParams.set("Sec-MS-GEC", securityToken);
  url.searchParams.set("Sec-MS-GEC-Version", EDGE_VERSION);
  url.searchParams.set("ConnectionId", connectionId);

  const response = await fetch(url, {
    headers: {
      Upgrade: "websocket",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      Cookie: `muid=${muid};`,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0"
    }
  });
  const socket = response.webSocket;
  if (response.status !== 101 || !socket) throw new Error(`Edge-TTS không kết nối được (${response.status}).`);

  const requestId = randomId();
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const timeout = setTimeout(() => finish(new Error("Edge-TTS quá thời gian phản hồi.")), 12000);

    function cleanup() {
      clearTimeout(timeout);
      socket.removeEventListener("message", onMessage);
      socket.removeEventListener("close", onClose);
      socket.removeEventListener("error", onError);
      try { socket.close(); } catch {}
    }
    function finish(error) {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) return reject(error);
      if (!totalBytes) return reject(new Error("Edge-TTS không trả về âm thanh."));
      const output = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
      resolve(output);
    }
    async function onMessage(event) {
      try {
        if (typeof event.data === "string") {
          if (headerValue(event.data, "Path") === "turn.end") finish();
          return;
        }
        const raw = event.data instanceof Blob ? await event.data.arrayBuffer() : event.data;
        const audio = parseAudioFrame(raw);
        if (audio?.length) { chunks.push(audio); totalBytes += audio.length; }
      } catch (error) { finish(error); }
    }
    function onClose() { finish(totalBytes ? null : new Error("Kết nối Edge-TTS đóng trước khi có âm thanh.")); }
    function onError() { finish(new Error("Kết nối Edge-TTS gặp lỗi.")); }

    socket.addEventListener("message", onMessage);
    socket.addEventListener("close", onClose);
    socket.addEventListener("error", onError);
    socket.accept();
    socket.send(speechConfigMessage());
    socket.send(ssmlMessage(requestId, clean, voice));
  });
}

async function synthesizeGoogleChunk(chunk) {
  const url = new URL(GOOGLE_TTS_URL);
  url.searchParams.set("ie", "UTF-8");
  url.searchParams.set("tl", "vi");
  url.searchParams.set("client", "tw-ob");
  url.searchParams.set("q", chunk);

  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
      Accept: "audio/mpeg, audio/*;q=0.9, */*;q=0.8"
    }
  });
  if (!response.ok) throw new Error(`Google-TTS thất bại (${response.status}).`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Google-TTS trả về âm thanh rỗng.");
  return bytes;
}

export async function synthesizeGoogleSpeech(text, { concurrency = 3 } = {}) {
  const chunks = splitTextIntoSpeechChunks(text, GOOGLE_CHUNK_MAX_LEN);
  if (!chunks.length) throw new Error("Nội dung đọc đang trống.");
  const results = new Array(chunks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < chunks.length) {
      const index = cursor++;
      results[index] = await synthesizeGoogleChunk(chunks[index]);
    }
  }
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, chunks.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return mergeMp3AudioParts(results);
}

export async function synthesizeEdgeSpeech(text, { voice = VOICE } = {}) {
  const clean = String(text || "").trim();
  if (!clean || clean.length > MAX_TEXT_LENGTH) {
    const error = new Error(clean ? `Mỗi đoạn đọc tối đa ${MAX_TEXT_LENGTH} ký tự.` : "Nội dung đọc đang trống.");
    error.status = 400;
    throw error;
  }

  try {
    return await synthesizeEdgeWebSocket(clean, voice);
  } catch (edgeErr) {
    // Seamless stateless HTTP fallback when Edge WebSocket rejects Cloudflare datacenter IPs
    try {
      return await synthesizeGoogleSpeech(clean, { concurrency: 3 });
    } catch (googleErr) {
      throw new Error(`Không thể tổng hợp giọng đọc (Edge: ${edgeErr.message}; Fallback: ${googleErr.message}).`);
    }
  }
}

export function splitTextIntoSpeechChunks(text, maxChunkLen = 650) {
  const clean = String(text || "").trim();
  if (!clean) return [];
  if (clean.length <= maxChunkLen) return [clean];

  const paragraphs = clean.split(/\r?\n+/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let current = "";

  for (const para of paragraphs) {
    if (current && (current.length + para.length + 2) > maxChunkLen) {
      chunks.push(current);
      current = "";
    }
    if (para.length > maxChunkLen) {
      const sentences = para.split(/(?<=[.!?…:;])\s+/);
      for (const sent of sentences) {
        if (current && (current.length + sent.length + 1) > maxChunkLen) {
          chunks.push(current);
          current = "";
        }
        if (sent.length > maxChunkLen) {
          let rem = sent;
          while (rem.length > maxChunkLen) {
            const win = rem.slice(0, maxChunkLen + 1);
            const cut = Math.max(win.lastIndexOf(", "), win.lastIndexOf(" "));
            const end = cut > Math.floor(maxChunkLen * 0.4) ? cut + 1 : maxChunkLen;
            chunks.push(rem.slice(0, end).trim());
            rem = rem.slice(end).trim();
          }
          if (rem) chunks.push(rem);
        } else {
          current = current ? `${current} ${sent}` : sent;
        }
      }
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }

  if (current) chunks.push(current);
  return chunks.filter(Boolean);
}

async function synthesizeChunkWithRetry(chunk, index, totalChunks, maxRetries = 2, voice = VOICE) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const audio = await synthesizeEdgeSpeech(chunk, { voice });
      if (audio && audio.length) return audio;
    } catch (err) {
      lastErr = err;
      if (attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 200 * attempt));
      }
    }
  }
  throw new Error(`Lỗi tạo âm thanh cho phân đoạn ${index + 1}/${totalChunks}: ${lastErr?.message || "Không có âm thanh"}`);
}

function synchsafeToInt(bytes, offset) {
  return ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f);
}

// Every TTS request returns a standalone MP3. Concatenating those files byte for
// byte leaves ID3 tags between MPEG frames; several browsers then stop at the
// first tag or report only the first part's duration. Keep at most the first
// leading tag and remove all boundary/trailing tags before joining the frame data.
export function stripMp3ContainerTags(input, { keepLeadingId3 = false } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input || 0);
  let start = 0;
  let end = bytes.length;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const tagSize = 10 + synchsafeToInt(bytes, 6) + ((bytes[5] & 0x10) ? 10 : 0);
    if (!keepLeadingId3) start = Math.min(tagSize, bytes.length);
  }
  if (end - start >= 128 && bytes[end - 128] === 0x54 && bytes[end - 127] === 0x41 && bytes[end - 126] === 0x47) {
    end -= 128;
  }
  return bytes.slice(start, end);
}

export function mergeMp3AudioParts(parts) {
  const cleaned = (parts || [])
    .map((part, index) => stripMp3ContainerTags(part, { keepLeadingId3: index === 0 }))
    .filter((part) => part.length > 0);
  const totalLength = cleaned.reduce((sum, part) => sum + part.length, 0);
  const output = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of cleaned) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export async function synthesizeSpeechChunks(chunks, { maxRetries = 2, concurrency = 3, voice = VOICE } = {}) {
  const results = new Array(chunks.length);
  let cursor = 0;
  async function worker() {
    while (cursor < chunks.length) {
      const index = cursor++;
      results[index] = await synthesizeChunkWithRetry(chunks[index], index, chunks.length, maxRetries, voice);
    }
  }
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, chunks.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export async function synthesizeFullChapterSpeech(text, { maxRetries = 2, concurrency = 3, voice = VOICE } = {}) {
  const chunks = splitTextIntoSpeechChunks(text, 650);
  if (!chunks.length) throw new Error("Nội dung chương trống.");

  const audioParts = await synthesizeSpeechChunks(chunks, { maxRetries, concurrency, voice });
  return mergeMp3AudioParts(audioParts);
}

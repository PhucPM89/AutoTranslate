"use strict";

// Trạm Chữ Audio Engine v2 — Zero-Failure 3-Tier Playback
// Tier 1: Pre-recorded Studio AI Audio (M4A AAC-LC 32kbps +faststart via OAuth Drive / R2 CDN)
// Tier 2: Instant Cloud Neural TTS (Edge-TTS Hoài My / Nam Minh streaming with 2-chunk lookahead + CacheStorage)
// Tier 3: Offline Device SpeechSynthesis (zero-cost browser native Vietnamese fallback)
//
// Core reliability guarantees:
// - Single persistent HTMLAudioElement reused across chapters (preserves iOS/Android autoplay lock)
// - Exact empirical chunk timeline interpolation (`timeline: [[charEnd, timeSec], ...]`) when present
// - Automatic seamless failover Tier 1 -> Tier 2 -> Tier 3

const TTS_ENDPOINT = "/api/reader/tts";
const TTS_CACHE = "tram-chu-tts-v4";
const TTS_VOICES = Object.freeze([
  Object.freeze({
    name: "Tự động (Studio AI → Đọc nhanh)",
    voiceURI: "auto",
    lang: "vi-VN",
    engine: "auto"
  }),
  Object.freeze({
    name: "Nguyễn Ngọc Ngạn (Studio AI)",
    voiceURI: "vieneu-kaggle",
    lang: "vi-VN",
    engine: "studio"
  }),
  Object.freeze({
    name: "Hoài My (Đọc nhanh AI)",
    voiceURI: "vi-VN-HoaiMyNeural",
    lang: "vi-VN",
    engine: "edge"
  }),
  Object.freeze({
    name: "Nam Minh (Đọc nhanh AI)",
    voiceURI: "vi-VN-NamMinhNeural",
    lang: "vi-VN",
    engine: "edge"
  }),
  Object.freeze({
    name: "Giọng thiết bị (Offline)",
    voiceURI: "device-native",
    lang: "vi-VN",
    engine: "device"
  })
]);
const TTS_VOICE = TTS_VOICES[0];
const TTS_MAX_CONSECUTIVE_ERRORS = 3;
const TTS_CHAPTER_CHUNK_SIZE = 650;
const EDGE_SNIPPET_MAX_CHARS = 620;

function splitChapterForAudio(text, limit = TTS_CHAPTER_CHUNK_SIZE) {
  const paragraphs = String(text || "").split(/\n+/).map((part) => part.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  for (const paragraph of paragraphs.flatMap((part) => splitLongParagraph(part, limit))) {
    if (current && current.length + paragraph.length + 2 > limit) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${paragraph}` : paragraph;
  }
  if (current) chunks.push(current);
  return chunks;
}

function stripMp3Tags(bytes, keepLeadingId3 = false) {
  let start = 0;
  let end = bytes.length;
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
    if (!keepLeadingId3) start = Math.min(10 + size + ((bytes[5] & 0x10) ? 10 : 0), bytes.length);
  }
  if (end - start >= 128 && bytes[end - 128] === 0x54 && bytes[end - 127] === 0x41 && bytes[end - 126] === 0x47) end -= 128;
  return bytes.slice(start, end);
}

async function mergeMp3Blobs(blobs) {
  const parts = [];
  for (let index = 0; index < blobs.length; index += 1) {
    const bytes = new Uint8Array(await blobs[index].arrayBuffer());
    parts.push(stripMp3Tags(bytes, index === 0));
  }
  return new Blob(parts, { type: "audio/mpeg" });
}

class TTSEngine {
  constructor() {
    this.synth = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
    this.voices = [...TTS_VOICES];
    this.nativeVoices = [];
    this.selectedVoice = TTS_VOICES[0];
    this.speed = 1;
    this.paragraphs = [];
    this.paragraphOffsets = [];
    this.totalChars = 0;
    this.timeline = null; // Optional exact empirical [[charEnd, timeSec], ...] from Audio v2 pipeline
    this.currentIndex = 0;
    this.isPlaying = false;
    this.isPaused = false;
    this.isLoading = false;
    this.mode = "auto"; // "studio" | "edge" | "device" | "auto"
    this.activeTier = "studio"; // actual running tier
    this.activeVoiceLabel = "Studio AI";
    this.isFullChapter = false;

    this.bookId = "";
    this.chapterNumber = 0;
    this.chapterTitle = "";
    this.prebuiltAudioUrl = "";
    this.prebuiltVoiceName = "";
    this.nextChapterAudioUrl = "";
    this._prefetchedNextUrl = "";

    this.currentUtterance = null;
    // Persistent HTMLAudioElement reused across chapter transitions to preserve mobile autoplay gesture
    this._audioEl = null;
    this.audio = null;
    this.audioUrl = "";
    this._session = 0;
    this._pending = new Map();
    this._memoryCache = new Map();
    this._utterances = new Set();
    this._consecutiveErrors = 0;
    this.pendingStartIndex = 0;

    this.timerMinutes = 0;
    this.timerRemainingSeconds = 0;
    this.timerInterval = null;
    this.stopAtChapterEnd = false;

    this.onParagraphChange = null;
    this.onStateChange = null;
    this.onTimeUpdate = null;
    this.onTimerTick = null;
    this.onFinished = null;
    this.onVoicesLoaded = null;
    this.onError = null;
    this.onNotice = null;

    this.mediaMetadata = {
      title: "Trạm Chữ",
      artist: "Đọc truyện",
      album: "Trạm Chữ",
      coverUrl: ""
    };

    this.initSpeechSynthesis();
    setTimeout(() => this.onVoicesLoaded?.(this.getAvailableVoices(), this.selectedVoice), 0);
  }

  initSpeechSynthesis() {
    if (!this.synth) return;
    const load = () => {
      try {
        this.nativeVoices = this.synth.getVoices() || [];
      } catch {
        this.nativeVoices = [];
      }
    };
    load();
    if (typeof this.synth.addEventListener === "function") {
      this.synth.addEventListener("voiceschanged", load);
    }
  }

  _ensureAudioElement() {
    if (this._audioEl) return this._audioEl;
    if (typeof Audio === "undefined") return null;
    const el = new Audio();
    el.preload = "auto";
    el.playsInline = true;
    this._audioEl = el;
    return el;
  }

  updateMediaSession(metadata = {}) {
    this.mediaMetadata = { ...this.mediaMetadata, ...metadata };
    if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
    try {
      const { title, artist, album, coverUrl } = this.mediaMetadata;
      const artwork = coverUrl ? [{ src: coverUrl, sizes: "512x512" }] : [];
      if (typeof MediaMetadata !== "undefined") {
        navigator.mediaSession.metadata = new MediaMetadata({ title, artist, album, artwork });
      }
      navigator.mediaSession.setActionHandler("play", () => this.resume());
      navigator.mediaSession.setActionHandler("pause", () => this.pause());
      navigator.mediaSession.setActionHandler("previoustrack", () => this.previous());
      navigator.mediaSession.setActionHandler("nexttrack", () => this.next());
      navigator.mediaSession.setActionHandler("seekbackward", () => {
        if (this.activeTier === "studio" && this.audio?.duration) this.seekToTime(this.audio.currentTime - 15);
        else this.previous();
      });
      navigator.mediaSession.setActionHandler("seekforward", () => {
        if (this.activeTier === "studio" && this.audio?.duration) this.seekToTime(this.audio.currentTime + 15);
        else this.next();
      });
      navigator.mediaSession.setActionHandler("stop", () => this.stop());
    } catch (error) {
      console.warn("Unable to setup MediaSession:", error);
    }
  }

  setMediaPlaybackState(state = "none") {
    try {
      if (typeof navigator !== "undefined" && "mediaSession" in navigator) {
        navigator.mediaSession.playbackState = state;
      }
    } catch {}
  }

  isSupported() {
    return typeof Audio !== "undefined" || typeof fetch === "function" || Boolean(this.synth);
  }

  initVoices() {
    this.initSpeechSynthesis();
  }

  isVietnameseVoice(voice) {
    return voice?.lang === "vi-VN" || String(voice?.lang || "").toLowerCase().startsWith("vi");
  }

  isChineseVoice() {
    return false;
  }

  getVietnameseVoices() {
    return this.getAvailableVoices();
  }

  getAvailableVoices() {
    return [...TTS_VOICES];
  }

  setVoice(voiceURI) {
    const found = TTS_VOICES.find((v) => v.voiceURI === voiceURI) || TTS_VOICES[0];
    this.selectedVoice = found;
    this.mode = found.engine;
    this.notifyState();
  }

  getEdgeVoiceId() {
    if (this.selectedVoice?.voiceURI === "vi-VN-NamMinhNeural") return "vi-VN-NamMinhNeural";
    return "vi-VN-HoaiMyNeural";
  }

  setSpeed(speed) {
    this.speed = Math.max(0.5, Math.min(2.5, Number(speed) || 1));
    if (this.audio) this.audio.playbackRate = this.speed;
    if (this.currentUtterance) this.currentUtterance.rate = this.speed;
    this.notifyState();
  }

  calculateOffsets() {
    this.paragraphOffsets = [];
    let accum = 0;
    for (const p of this.paragraphs) {
      accum += p.length;
      this.paragraphOffsets.push(accum);
    }
    this.totalChars = accum;
  }

  loadText(text, options = {}) {
    this.stop();
    this.bookId = options.bookId || "";
    this.chapterNumber = Number(options.chapterNumber || 0);
    this.chapterTitle = options.title || "";
    this.prebuiltAudioUrl = options.audioUrl || "";
    this.prebuiltVoiceName = options.voiceName || "";
    this.nextChapterAudioUrl = options.nextAudioUrl || "";
    this._prefetchedNextUrl = "";
    this.timeline = Array.isArray(options.timeline) && options.timeline.length ? options.timeline : null;
    this.isFullChapter = options.fullChapter !== undefined ? Boolean(options.fullChapter) : Boolean(this.prebuiltAudioUrl);
    if (options.mode) this.mode = options.mode;

    if (Array.isArray(options.paragraphs) && options.paragraphs.length) {
      this.paragraphs = options.paragraphs.map((p) => String(p || "").trim()).filter(Boolean);
    } else {
      this.paragraphs = String(text || "")
        .split(/\n+/)
        .map((part) => part.trim())
        .filter(Boolean)
        .flatMap((part) => splitLongParagraph(part));
    }
    this.calculateOffsets();
    this.currentIndex = 0;
  }

  loadChapter({
    bookId = "",
    chapterNumber = 0,
    text = "",
    paragraphs = null,
    title = "",
    audioUrl = "",
    voiceName = "",
    timeline = null,
    nextAudioUrl = ""
  } = {}) {
    this.loadText(text, {
      bookId,
      chapterNumber,
      paragraphs,
      title,
      audioUrl,
      voiceName,
      timeline,
      nextAudioUrl,
      fullChapter: true
    });
  }

  // Exact piecewise-linear interpolation when empirical chunk timeline exists,
  // otherwise proportional character offset fallback.
  getParagraphStartTime(index) {
    if (!this.audio?.duration || !this.totalChars) return 0;
    const startChars = index <= 0 ? 0 : (this.paragraphOffsets[index - 1] || 0);
    if (this.timeline && this.timeline.length) {
      let prevChar = 0;
      let prevTime = 0;
      for (const [endChar, endTime] of this.timeline) {
        if (startChars <= endChar) {
          const span = Math.max(1, endChar - prevChar);
          const frac = Math.max(0, Math.min(1, (startChars - prevChar) / span));
          return Math.min(this.audio.duration, prevTime + frac * (endTime - prevTime));
        }
        prevChar = endChar;
        prevTime = endTime;
      }
      return Math.min(this.audio.duration, prevTime);
    }
    return (startChars / this.totalChars) * this.audio.duration;
  }

  getParagraphIndexFromTime(currentTime) {
    if (!this.audio?.duration || !this.totalChars) return 0;
    let targetChars;
    if (this.timeline && this.timeline.length) {
      let prevChar = 0;
      let prevTime = 0;
      targetChars = this.totalChars;
      for (const [endChar, endTime] of this.timeline) {
        if (currentTime <= endTime) {
          const dt = Math.max(0.001, endTime - prevTime);
          const frac = Math.max(0, Math.min(1, (currentTime - prevTime) / dt));
          targetChars = prevChar + frac * (endChar - prevChar);
          break;
        }
        prevChar = endChar;
        prevTime = endTime;
      }
    } else {
      targetChars = (currentTime / this.audio.duration) * this.totalChars;
    }
    for (let i = 0; i < this.paragraphOffsets.length; i += 1) {
      if (targetChars <= this.paragraphOffsets[i]) return i;
    }
    return Math.max(0, this.paragraphs.length - 1);
  }

  _resolveStartingTier() {
    const pref = this.selectedVoice?.engine || this.mode || "auto";
    if (pref === "device") return "device";
    if (pref === "edge") return "edge";
    if (pref === "studio") return this.prebuiltAudioUrl ? "studio" : "edge";
    // "auto": Studio pre-recorded first if available, else instant Cloud Neural Edge-TTS
    return this.prebuiltAudioUrl ? "studio" : "edge";
  }

  play(startIndex = 0) {
    if (!this.isSupported() || !this.paragraphs.length) return false;
    this.currentIndex = Math.min(Math.max(0, startIndex), this.paragraphs.length - 1);
    this.isPlaying = true;
    this.isPaused = false;
    this._consecutiveErrors = 0;
    this.setMediaPlaybackState("playing");

    const tier = this._resolveStartingTier();
    this.activeTier = tier;
    if (tier === "studio") {
      this.activeVoiceLabel = this.prebuiltVoiceName || "Studio AI";
      this.notifyState();
      void this.playFullChapter(this.currentIndex);
    } else if (tier === "edge") {
      this.activeVoiceLabel = this.getEdgeVoiceId() === "vi-VN-NamMinhNeural" ? "Nam Minh AI" : "Hoài My AI";
      this.notifyState();
      void this.speakSnippet(this.currentIndex);
    } else {
      this.activeVoiceLabel = "Giọng thiết bị";
      this.notifyState();
      this.playSpeechSynthesis(this.currentIndex);
    }
    return true;
  }

  _maybePrefetchNextChapter(progressPercent) {
    if (progressPercent < 85 || !this.nextChapterAudioUrl || this._prefetchedNextUrl === this.nextChapterAudioUrl) return;
    this._prefetchedNextUrl = this.nextChapterAudioUrl;
    if (typeof fetch === "function") {
      // Warm Edge Cache / initial range for zero-gap chapter switch
      fetch(this.nextChapterAudioUrl, { headers: { Range: "bytes=0-65535" } }).catch(() => {});
    }
  }

  async playFullChapter(startIndex = 0) {
    const session = ++this._session;
    this.releaseAudio();
    this.isLoading = true;
    this.isPaused = false;
    this.activeTier = "studio";
    this.activeVoiceLabel = this.prebuiltVoiceName || "Studio AI";
    this.currentIndex = startIndex;
    this.pendingStartIndex = startIndex;
    this.onParagraphChange?.(startIndex);
    this.notifyState();

    if (!this.prebuiltAudioUrl) {
      if (session === this._session && this.isPlaying) {
        return this._failoverToEdge(startIndex, "Chương chưa có bản Studio, tự động chuyển sang giọng đọc AI nhanh.");
      }
      return;
    }

    if (session !== this._session || !this.isPlaying) return;
    this.isLoading = false;
    this.audioUrl = this.prebuiltAudioUrl;
    return this.playPreparedAudio(session, startIndex);
  }

  async playPreparedAudio(session, startIndex = 0) {
    const audio = this._ensureAudioElement();
    if (!audio) {
      return this._failoverToEdge(startIndex, "Trình duyệt không hỗ trợ audio streaming, chuyển sang giọng đọc AI.");
    }
    this.audio = audio;
    audio.preload = "auto";
    audio.playbackRate = this.speed;

    let seekApplied = false;
    const applyInitialSeek = () => {
      if (seekApplied || session !== this._session) return;
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
      seekApplied = true;
      const startTime = this.getParagraphStartTime(startIndex);
      if (startTime > 0 && startTime < audio.duration) {
        try { audio.currentTime = startTime; } catch {}
      }
      this.notifyState();
    };

    audio.onloadedmetadata = applyInitialSeek;
    audio.oncanplay = applyInitialSeek;
    audio.ontimeupdate = () => {
      if (session !== this._session || !this.isPlaying || this.isPaused) return;
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0;
      const pct = dur > 0 ? (audio.currentTime / dur) * 100 : 0;
      const index = this.getParagraphIndexFromTime(audio.currentTime);
      if (index !== this.currentIndex) {
        this.currentIndex = index;
        this.onParagraphChange?.(index);
      }
      this._maybePrefetchNextChapter(pct);
      this.onTimeUpdate?.({
        currentTime: audio.currentTime,
        duration: dur,
        progressPercent: pct,
        currentIndex: index,
        totalParagraphs: this.paragraphs.length
      });
    };
    audio.onended = () => {
      if (session === this._session && this.isPlaying && !this.isPaused) {
        this.handleChapterFinished();
      }
    };
    audio.onerror = () => {
      if (session !== this._session || !this.isPlaying) return;
      // Seamless Tier 1 -> Tier 2 failover instead of hard-failing playback
      void this._failoverToEdge(this.currentIndex, "Bản thu âm Studio tạm gián đoạn — tự động chuyển sang giọng AI đọc tiếp.");
    };

    audio.src = this.audioUrl;
    audio.playbackRate = this.speed;
    this.notifyState();

    if (!this.isPaused) {
      try {
        await audio.play();
      } catch (err) {
        if (session !== this._session) return;
        if (err?.name === "NotAllowedError") {
          this.isPaused = true;
          this.setMediaPlaybackState("paused");
          this.notifyState();
          this.onNotice?.("Bấm nút Phát để tiếp tục nghe chương mới.");
          return;
        }
        void this._failoverToEdge(this.currentIndex, "Không tải được audio Studio — đang chuyển sang giọng AI đọc ngay.");
      }
    }
  }

  async _failoverToEdge(startIndex, notice) {
    if (!this.isPlaying) return;
    if (notice) this.onNotice?.(notice);
    this.activeTier = "edge";
    this.activeVoiceLabel = this.getEdgeVoiceId() === "vi-VN-NamMinhNeural" ? "Nam Minh AI" : "Hoài My AI";
    this._consecutiveErrors = 0;
    return this.speakSnippet(startIndex);
  }

  fallbackToSpeechSynthesis(userNotice) {
    if (!this.synth) {
      this.releaseAudio();
      this.handleError(new Error(userNotice || "Thiết bị không hỗ trợ giọng đọc ngoại tuyến."));
      return false;
    }
    if (userNotice) this.onNotice?.(userNotice);
    this.releaseAudio();
    this.activeTier = "device";
    this.activeVoiceLabel = "Giọng thiết bị";
    this.isLoading = false;
    this.isPlaying = true;
    this.isPaused = false;
    this.playSpeechSynthesis(this.currentIndex);
    return true;
  }

  playSpeechSynthesis(index = 0) {
    if (!this.synth || typeof SpeechSynthesisUtterance === "undefined") {
      this.handleError(new Error("Trình duyệt không hỗ trợ đọc giọng thiết bị."));
      return;
    }
    if (index >= this.paragraphs.length) return this.handleChapterFinished();
    const session = ++this._session;
    try { this.synth.cancel(); } catch {}
    this.activeTier = "device";
    this.activeVoiceLabel = "Giọng thiết bị";
    this.currentIndex = index;
    this.isLoading = false;
    this.onParagraphChange?.(index);
    this.notifyState();

    const text = this.paragraphs[index];
    if (!text) return this.playSpeechSynthesis(index + 1);

    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "vi-VN";
    utterance.rate = this.speed;
    const viVoice = (this.nativeVoices || []).find((v) => this.isVietnameseVoice(v));
    if (viVoice) utterance.voice = viVoice;

    this.currentUtterance = utterance;
    this._utterances.add(utterance);

    utterance.onend = () => {
      this._utterances.delete(utterance);
      if (session !== this._session || !this.isPlaying || this.isPaused) return;
      if (index + 1 < this.paragraphs.length) this.playSpeechSynthesis(index + 1);
      else this.handleChapterFinished();
    };
    utterance.onerror = (event) => {
      this._utterances.delete(utterance);
      if (event?.error === "canceled" || event?.error === "interrupted") return;
      if (session === this._session) {
        this.handleError(new Error("Không thể đọc bằng giọng thiết bị."));
      }
    };

    const pct = this.paragraphs.length ? (index / this.paragraphs.length) * 100 : 0;
    this.onTimeUpdate?.({
      currentTime: index,
      duration: this.paragraphs.length,
      progressPercent: pct,
      currentIndex: index,
      totalParagraphs: this.paragraphs.length
    });
    this.synth.speak(utterance);
  }

  pause() {
    if (!this.isPlaying || this.isPaused) return;
    this.isPaused = true;
    if (this.activeTier === "device") {
      try { this.synth?.pause(); } catch {}
    } else {
      this.audio?.pause();
    }
    this.setMediaPlaybackState("paused");
    this.notifyState();
  }

  resume() {
    if (!this.isPlaying || !this.isPaused) return;
    this.isPaused = false;
    this.setMediaPlaybackState("playing");
    this.notifyState();

    if (this.activeTier === "device") {
      try {
        if (this.synth?.paused) this.synth.resume();
        else this.playSpeechSynthesis(this.currentIndex);
      } catch {
        this.playSpeechSynthesis(this.currentIndex);
      }
      return;
    }
    if (this.audio?.src) {
      void this.audio.play().catch((error) => this.handleError(error));
    } else if (this.activeTier === "studio") {
      void this.playFullChapter(this.currentIndex);
    } else {
      void this.speakSnippet(this.currentIndex);
    }
  }

  stop() {
    this._session += 1;
    this.isPlaying = false;
    this.isPaused = false;
    this.isLoading = false;
    this._consecutiveErrors = 0;
    this.setMediaPlaybackState("none");
    this.releaseAudio();
    if (this.synth) {
      try { this.synth.cancel(); } catch {}
    }
    this.currentUtterance = null;
    this._utterances.clear();
    this.notifyState();
    this.onParagraphChange?.(-1);
  }

  releaseAudio() {
    if (this.audio) {
      this.audio.pause();
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.ontimeupdate = null;
      this.audio.onloadedmetadata = null;
      this.audio.oncanplay = null;
      this.audio.removeAttribute("src");
      this.audio.load?.();
    }
    this.audio = null;
    if (this.audioUrl && typeof URL !== "undefined" && this.audioUrl.startsWith("blob:")) {
      URL.revokeObjectURL(this.audioUrl);
    }
    this.audioUrl = "";
  }

  seekToParagraph(index) {
    const target = Math.max(0, Math.min(index, this.paragraphs.length - 1));
    this.currentIndex = target;
    this.onParagraphChange?.(target);

    if (this.activeTier === "studio" && this.audio && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      const targetTime = this.getParagraphStartTime(target);
      this.audio.currentTime = targetTime;
      if (this.isPaused) {
        this.isPaused = false;
        void this.audio.play().catch(() => {});
      }
      this.notifyState();
      return;
    }
    if (this.isPlaying) {
      if (this.activeTier === "device") this.playSpeechSynthesis(target);
      else if (this.activeTier === "edge") void this.speakSnippet(target);
      else void this.playFullChapter(target);
    } else {
      void this.play(target);
    }
  }

  seekToTime(seconds) {
    if (this.activeTier === "studio" && this.audio && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      this.audio.currentTime = Math.max(0, Math.min(seconds, this.audio.duration));
      const targetIndex = this.getParagraphIndexFromTime(this.audio.currentTime);
      if (targetIndex !== this.currentIndex) {
        this.currentIndex = targetIndex;
        this.onParagraphChange?.(targetIndex);
      }
      this.notifyState();
    }
  }

  seekToPercent(percent) {
    const clamped = Math.max(0, Math.min(Number(percent) || 0, 100));
    if (this.activeTier === "studio" && this.audio && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
      this.seekToTime((clamped / 100) * this.audio.duration);
      return;
    }
    if (this.paragraphs.length) {
      const targetIndex = Math.min(this.paragraphs.length - 1, Math.floor((clamped / 100) * this.paragraphs.length));
      this.seekToParagraph(targetIndex);
    }
  }

  previous() {
    if (!this.paragraphs.length) return;
    this.seekToParagraph(Math.max(0, this.currentIndex - 1));
  }

  next() {
    if (!this.paragraphs.length) return;
    const target = this.currentIndex + 1;
    if (target < this.paragraphs.length) this.seekToParagraph(target);
    else this.handleChapterFinished();
  }

  async speakParagraph(index) {
    if (!this.isSupported() || !this.isPlaying) return;
    if (index >= this.paragraphs.length) return this.handleChapterFinished();

    if (this.activeTier === "studio") {
      if (this.audio && Number.isFinite(this.audio.duration) && this.audio.duration > 0) {
        return this.seekToParagraph(index);
      }
      this.pendingStartIndex = index;
      if (!this.isLoading && !this.audio) return this.playFullChapter(index);
      return;
    }
    if (this.activeTier === "device") return this.playSpeechSynthesis(index);
    return this.speakSnippet(index);
  }

  _prefetchUpcomingSnippets(fromIndex, count = 2) {
    const voice = this.getEdgeVoiceId();
    for (let offset = 1; offset <= count; offset += 1) {
      const idx = fromIndex + offset;
      if (idx >= this.paragraphs.length) break;
      const snippet = String(this.paragraphs[idx] || "").trim().slice(0, EDGE_SNIPPET_MAX_CHARS);
      if (snippet) {
        this.getAudioBlob(snippet, { fullChapter: false, voice }).catch(() => {});
      }
    }
  }

  async speakSnippet(index) {
    if (index >= this.paragraphs.length) return this.handleChapterFinished();
    const rawText = String(this.paragraphs[index] || "").trim();
    if (!rawText) return this.speakSnippet(index + 1);

    const session = ++this._session;
    this.releaseAudio();
    this.activeTier = "edge";
    this.activeVoiceLabel = this.getEdgeVoiceId() === "vi-VN-NamMinhNeural" ? "Nam Minh AI" : "Hoài My AI";
    this.currentIndex = index;
    this.isLoading = true;
    this.isPaused = false;
    this.onParagraphChange?.(index);
    this.notifyState();

    // Start 2-paragraph lookahead prefetch immediately in parallel
    this._prefetchUpcomingSnippets(index, 2);

    try {
      const voice = this.getEdgeVoiceId();
      const blob = rawText.length > EDGE_SNIPPET_MAX_CHARS
        ? await this.getAudioBlob(rawText, { fullChapter: true, voice })
        : await this.getAudioBlob(rawText, { fullChapter: false, voice });
      if (session !== this._session || !this.isPlaying) return;
      this.isLoading = false;
      this.audioUrl = URL.createObjectURL(blob);
      this._consecutiveErrors = 0;

      const audio = this._ensureAudioElement();
      if (!audio) throw new Error("Trình duyệt không hỗ trợ phát âm thanh.");
      this.audio = audio;
      audio.preload = "auto";
      audio.playbackRate = this.speed;

      audio.ontimeupdate = () => {
        if (session !== this._session || !this.isPlaying || this.isPaused) return;
        const base = index / Math.max(1, this.paragraphs.length);
        const sub = audio.duration ? (audio.currentTime / audio.duration) / Math.max(1, this.paragraphs.length) : 0;
        this.onTimeUpdate?.({
          currentTime: index + (audio.duration ? audio.currentTime / audio.duration : 0),
          duration: this.paragraphs.length,
          progressPercent: Math.min(100, (base + sub) * 100),
          currentIndex: index,
          totalParagraphs: this.paragraphs.length
        });
      };

      audio.onended = () => {
        if (session !== this._session || !this.isPlaying || this.isPaused) return;
        if (this.currentIndex + 1 < this.paragraphs.length) void this.speakSnippet(this.currentIndex + 1);
        else this.handleChapterFinished();
      };

      audio.onerror = () => {
        void this.removeAudioCache(rawText, { fullChapter: rawText.length > EDGE_SNIPPET_MAX_CHARS, voice });
        if (session === this._session) this.handleParagraphError(new Error("Không phát được đoạn audio AI."), index);
      };

      audio.src = this.audioUrl;
      audio.playbackRate = this.speed;
      this.notifyState();
      if (!this.isPaused) await audio.play();
    } catch (error) {
      if (session === this._session) this.handleParagraphError(error, index);
    }
  }

  async cacheKey(text, options = {}) {
    const prefix = options.fullChapter ? "v4|full" : "v4|part";
    const voice = options.voice || this.getEdgeVoiceId();
    const source = `${prefix}|${voice}|rate=-4%|${text}`;
    if (globalThis.crypto?.subtle) {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    let hash = 2166136261;
    for (let i = 0; i < source.length; i += 1) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(16);
  }

  async getAudioBlob(text, options = {}) {
    const digest = await this.cacheKey(text, options);
    const key = options.fullChapter && options.bookId && options.chapterNumber
      ? `chapter|${options.bookId}|${options.chapterNumber}|${digest}`
      : digest;

    if (this._memoryCache.has(key)) return this._memoryCache.get(key);
    if (this._pending.has(key)) return this._pending.get(key);

    const pending = (async () => {
      const origin = typeof location !== "undefined" ? location.origin : "https://tram-chu.local";
      const cacheUrl = `${origin}/__tts_cache__/${key}.mp3`;
      const cache = typeof caches !== "undefined" ? await caches.open(TTS_CACHE).catch(() => null) : null;
      const cached = cache ? await cache.match(cacheUrl) : null;
      if (cached) {
        const blob = await cached.blob();
        if (blob.size > 0) {
          this._memoryCache.set(key, blob);
          return blob;
        }
      }

      const blob = await this.fetchAudioBlobWithRetry(text, 3, options);
      if (!blob.size) throw new Error("Audio AI đang trống.");

      if (cache) {
        await cache
          .put(cacheUrl, new Response(blob, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "max-age=31536000" } }))
          .catch(() => {});
      }
      // Cap in-memory blob cache to 24 entries to keep mobile RAM low
      if (this._memoryCache.size >= 24) {
        const oldestKey = this._memoryCache.keys().next().value;
        this._memoryCache.delete(oldestKey);
      }
      this._memoryCache.set(key, blob);
      return blob;
    })();

    this._pending.set(key, pending);
    try {
      return await pending;
    } finally {
      this._pending.delete(key);
    }
  }

  async fetchAudioBlobWithRetry(text, attempts = 3, options = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await this.fetchAudioBlob(text, options);
      } catch (error) {
        lastError = error;
        if (attempt < attempts) await delay(250 * attempt);
      }
    }
    throw lastError || new Error("Không tạo được giọng đọc.");
  }

  async fetchAudioBlob(text, options = {}) {
    if (options.fullChapter && String(text).length > TTS_CHAPTER_CHUNK_SIZE) {
      return this.fetchFullChapterAudioBlob(text, options);
    }
    const payload = {
      text,
      voice: options.voice || this.getEdgeVoiceId(),
      bookId: options.bookId || this.bookId || "",
      chapterNumber: options.chapterNumber || this.chapterNumber || 0,
      fullChapter: options.fullChapter !== undefined ? Boolean(options.fullChapter) : false
    };

    const response = await fetch(TTS_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      let message = "Không tạo được giọng đọc. Vui lòng thử lại.";
      try { message = (await response.json()).error || message; } catch {}
      throw new Error(message);
    }
    return response.blob();
  }

  async fetchFullChapterAudioBlob(text, options = {}) {
    const chunks = splitChapterForAudio(text);
    const blobs = new Array(chunks.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < chunks.length) {
        const index = cursor++;
        blobs[index] = await this.fetchAudioBlobWithRetry(chunks[index], 3, { ...options, fullChapter: false });
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, chunks.length) }, () => worker()));
    return mergeMp3Blobs(blobs);
  }

  async removeAudioCache(text, options = {}) {
    try {
      const digest = await this.cacheKey(text, options);
      const key = options.fullChapter && options.bookId && options.chapterNumber
        ? `chapter|${options.bookId}|${options.chapterNumber}|${digest}`
        : digest;
      this._memoryCache.delete(key);
      if (typeof caches === "undefined") return;
      const cache = await caches.open(TTS_CACHE).catch(() => null);
      const origin = typeof location !== "undefined" ? location.origin : "https://tram-chu.local";
      if (cache) await cache.delete(`${origin}/__tts_cache__/${key}.mp3`).catch(() => {});
    } catch {}
  }

  handleParagraphError(error, index) {
    console.warn("Audio paragraph error:", error);
    this._consecutiveErrors += 1;
    if (this._consecutiveErrors < TTS_MAX_CONSECUTIVE_ERRORS && index + 1 < this.paragraphs.length) {
      void this.speakSnippet(index + 1);
      return;
    }
    // Tier 2 -> Tier 3 automatic fallback to device SpeechSynthesis if available
    if (this.synth) {
      this.fallbackToSpeechSynthesis("Máy chủ giọng AI đang bận — tự động chuyển sang giọng đọc của thiết bị.");
      return;
    }
    this.handleError(error);
  }

  handleError(error) {
    console.warn("TTS error:", error);
    this.isLoading = false;
    this.isPlaying = false;
    this.isPaused = false;
    this.setMediaPlaybackState("none");
    this.releaseAudio();
    this.notifyState();
    this.onParagraphChange?.(-1);
    this.onError?.(error instanceof Error ? error.message : (error?.message || "Không thể phát audio."));
  }

  handleChapterFinished() {
    if (this.stopAtChapterEnd) {
      this.stop();
      this.setSleepTimer(0);
      return;
    }
    if (this.onFinished) this.onFinished();
    else this.stop();
  }

  setSleepTimer(minutes) {
    clearInterval(this.timerInterval);
    this.timerInterval = null;
    this.timerMinutes = minutes;
    this.stopAtChapterEnd = false;
    if (minutes === -1) {
      this.stopAtChapterEnd = true;
      this.timerRemainingSeconds = 0;
      this.onTimerTick?.("Hết chương");
      return;
    }
    if (minutes <= 0) {
      this.timerRemainingSeconds = 0;
      this.onTimerTick?.("");
      return;
    }
    this.timerRemainingSeconds = minutes * 60;
    this.notifyTimer();
    this.timerInterval = setInterval(() => {
      this.timerRemainingSeconds -= 1;
      this.notifyTimer();
      if (this.timerRemainingSeconds <= 0) {
        clearInterval(this.timerInterval);
        this.timerInterval = null;
        this.stop();
        this.onTimerTick?.("Đã tắt");
      }
    }, 1000);
  }

  notifyTimer() {
    const mins = Math.floor(this.timerRemainingSeconds / 60);
    const secs = this.timerRemainingSeconds % 60;
    this.onTimerTick?.(`${mins}:${String(secs).padStart(2, "0")}`);
  }

  notifyState() {
    this.onStateChange?.({
      isPlaying: this.isPlaying,
      isPaused: this.isPaused,
      isLoading: this.isLoading,
      currentIndex: this.currentIndex,
      totalParagraphs: this.paragraphs.length,
      speed: this.speed,
      mode: this.mode,
      activeTier: this.activeTier,
      activeVoiceLabel: this.activeVoiceLabel,
      duration: this.activeTier === "studio" ? (this.audio?.duration || 0) : this.paragraphs.length,
      currentTime: this.activeTier === "studio" ? (this.audio?.currentTime || 0) : this.currentIndex,
      hasTimer: this.timerRemainingSeconds > 0 || this.stopAtChapterEnd,
      timerLabel: this.stopAtChapterEnd
        ? "Hết chương"
        : this.timerRemainingSeconds > 0
        ? `${Math.ceil(this.timerRemainingSeconds / 60)}p`
        : ""
    });
  }
}

function splitLongParagraph(text, maxLength = 2800) {
  if (text.length <= maxLength) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    const window = remaining.slice(0, maxLength + 1);
    const candidates = [
      window.lastIndexOf(". "),
      window.lastIndexOf("! "),
      window.lastIndexOf("? "),
      window.lastIndexOf("; "),
      window.lastIndexOf(", "),
      window.lastIndexOf(" ")
    ];
    const splitAt = Math.max(...candidates);
    const end = splitAt >= Math.floor(maxLength * 0.55) ? splitAt + 1 : maxLength;
    chunks.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTTS() {
  return new TTSEngine();
}

export { createTTS, TTSEngine, TTS_CACHE, TTS_VOICE, TTS_VOICES, splitLongParagraph, splitChapterForAudio, mergeMp3Blobs };

"use strict";

const MAX_MESSAGE_LENGTH = 400;
const HEARTBEAT_MS = 25000;
const IDLE_DISCONNECT_MS = 5 * 60 * 1000;

function normalizeRoomId(raw) {
  const value = String(raw || "global").trim();
  if (!value || value === "global") return "global";
  const cleaned = value.replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 110);
  return cleaned || "global";
}

function buildBookRoomId(bookId) {
  const clean = String(bookId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  return clean ? `book:${clean}` : "global";
}

function safeAvatarUrl(raw) {
  const url = String(raw || "").trim();
  return /^https:\/\/([a-z0-9-]+\.)?googleusercontent\.com\/[^\s"'<>]{1,460}$/i.test(url) ? url : "";
}

function buildRealtimeWsUrl(supabaseUrl, anonKey) {
  const base = String(supabaseUrl || "").trim().replace(/\/$/, "");
  if (!base || !anonKey) return "";
  const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  const query = new URLSearchParams({ apikey: anonKey, vsn: "1.0.0" });
  return `${wsBase}/realtime/v1/websocket?${query.toString()}`;
}

function formatChatTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const hhmm = date.toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return hhmm;
  const ddmm = date.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
  return `${ddmm} ${hhmm}`;
}

function mergeChatMessages(existing = [], incoming = [], maxKeep = 200) {
  const map = new Map();
  for (const item of existing) {
    if (item && item.id) map.set(item.id, item);
  }
  for (const item of incoming) {
    if (item && item.id) map.set(item.id, { ...(map.get(item.id) || {}), ...item });
  }
  const sorted = [...map.values()].sort(
    (a, b) => new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime()
  );
  return sorted.length > maxKeep ? sorted.slice(sorted.length - maxKeep) : sorted;
}

function applyPresenceDiff(stateMap, diff = {}) {
  const next = new Map(stateMap);
  const joins = diff.joins && typeof diff.joins === "object" ? diff.joins : {};
  const leaves = diff.leaves && typeof diff.leaves === "object" ? diff.leaves : {};

  for (const [key, entry] of Object.entries(joins)) {
    const metas = Array.isArray(entry?.metas) ? entry.metas : [];
    const current = next.get(key) || [];
    const merged = [...current];
    for (const m of metas) {
      if (!merged.some((x) => x.phx_ref && x.phx_ref === m.phx_ref)) merged.push(m);
    }
    next.set(key, merged);
  }

  for (const [key, entry] of Object.entries(leaves)) {
    const metas = Array.isArray(entry?.metas) ? entry.metas : [];
    const leaveRefs = new Set(metas.map((m) => m.phx_ref).filter(Boolean));
    const remaining = (next.get(key) || []).filter((m) => !leaveRefs.has(m.phx_ref));
    if (remaining.length > 0) next.set(key, remaining);
    else next.delete(key);
  }

  return next;
}

function countPresenceUsers(stateMap) {
  if (!stateMap || typeof stateMap.size !== "number") return 0;
  return stateMap.size;
}

async function fetchRoomMessages({ supabaseUrl, anonKey, roomId = "global", limit = 80, fetchImpl = fetch }) {
  const base = String(supabaseUrl || "").replace(/\/$/, "");
  if (!base || !anonKey) return [];
  const room = normalizeRoomId(roomId);
  const params = new URLSearchParams({
    room_id: `eq.${room}`,
    select: "id,room_id,user_id,author_name,avatar_url,content,reply_to_id,reply_to_author,reply_to_snippet,book_ref_id,book_ref_title,book_ref_chapter,is_pinned,is_admin,created_at",
    order: "created_at.desc",
    limit: String(Math.min(200, Math.max(10, Number(limit) || 80)))
  });
  const resp = await fetchImpl(`${base}/rest/v1/chat_messages?${params.toString()}`, {
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${anonKey}`
    }
  });
  if (!resp.ok) {
    const body = await resp.json().catch(() => ({}));
    throw new Error(body.message || `Không tải được phòng chat (HTTP ${resp.status}).`);
  }
  const rows = await resp.json().catch(() => []);
  return Array.isArray(rows) ? rows.reverse() : [];
}

async function sendRoomMessage({
  supabaseUrl,
  anonKey,
  accessToken,
  roomId = "global",
  userId,
  authorName,
  avatarUrl = "",
  content,
  replyTo = null,
  bookRef = null,
  fetchImpl = fetch
}) {
  const base = String(supabaseUrl || "").replace(/\/$/, "");
  if (!base || !anonKey) throw new Error("Chưa cấu hình dịch vụ phòng chat.");
  if (!accessToken || !userId) throw new Error("Vui lòng đăng nhập Google để nhắn tin.");

  const trimmed = String(content || "").trim();
  if (!trimmed) throw new Error("Nội dung tin nhắn không được để trống.");
  if (trimmed.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Tin nhắn tối đa ${MAX_MESSAGE_LENGTH} ký tự.`);
  }

  const payload = {
    room_id: normalizeRoomId(roomId),
    user_id: String(userId),
    author_name: String(authorName || "Độc giả").trim().slice(0, 60),
    avatar_url: safeAvatarUrl(avatarUrl),
    content: trimmed,
    is_pinned: false,
    is_admin: false
  };

  if (replyTo && replyTo.id) {
    payload.reply_to_id = String(replyTo.id);
    payload.reply_to_author = String(replyTo.author || "").trim().slice(0, 60);
    payload.reply_to_snippet = String(replyTo.snippet || "").trim().slice(0, 140);
  }
  if (bookRef && bookRef.id) {
    payload.book_ref_id = String(bookRef.id).trim().slice(0, 100);
    payload.book_ref_title = String(bookRef.title || "").trim().slice(0, 160);
    if (Number.isFinite(Number(bookRef.chapter)) && Number(bookRef.chapter) > 0) {
      payload.book_ref_chapter = Math.floor(Number(bookRef.chapter));
    }
  }

  const resp = await fetchImpl(`${base}/rest/v1/chat_messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: anonKey,
      Authorization: `Bearer ${accessToken}`,
      Prefer: "return=representation"
    },
    body: JSON.stringify(payload)
  });

  const data = await resp.json().catch(() => null);
  if (!resp.ok) {
    const msg = data?.message || data?.hint || `Không gửi được tin nhắn (HTTP ${resp.status}).`;
    throw new Error(msg);
  }
  return Array.isArray(data) ? data[0] : data;
}

async function deleteOwnMessage({ supabaseUrl, anonKey, accessToken, messageId, fetchImpl = fetch }) {
  const base = String(supabaseUrl || "").replace(/\/$/, "");
  if (!base || !anonKey || !accessToken || !messageId) return false;
  const resp = await fetchImpl(`${base}/rest/v1/chat_messages?id=eq.${encodeURIComponent(messageId)}`, {
    method: "DELETE",
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${accessToken}`
    }
  });
  return resp.ok;
}

// Lightweight zero-dependency Phoenix / Supabase Realtime channel client.
function createRealtimeRoomClient({
  supabaseUrl,
  anonKey,
  accessToken = "",
  roomId = "global",
  presenceKey = "",
  presenceMeta = {},
  WebSocketImpl = typeof WebSocket !== "undefined" ? WebSocket : null,
  onInsert = null,
  onUpdate = null,
  onDelete = null,
  onPresence = null,
  onTyping = null,
  onStatus = null
}) {
  const wsUrl = buildRealtimeWsUrl(supabaseUrl, anonKey);
  const room = normalizeRoomId(roomId);
  const topic = `realtime:chat-room-${room}`;

  let socket = null;
  let heartbeatTimer = null;
  let reconnectTimer = null;
  let closedByUser = false;
  let refSeq = 1;
  let joinRef = null;
  let retryDelayMs = 1500;
  let presenceState = new Map();

  function nextRef() {
    return String(refSeq++);
  }

  function sendPacket(packet) {
    if (!socket || socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(packet));
      return true;
    } catch {
      return false;
    }
  }

  function clearTimers() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    heartbeatTimer = null;
    reconnectTimer = null;
  }

  function joinChannel() {
    joinRef = nextRef();
    sendPacket({
      topic,
      event: "phx_join",
      payload: {
        config: {
          broadcast: { self: false },
          presence: { key: presenceKey || `guest-${Math.random().toString(36).slice(2, 9)}` },
          postgres_changes: [
            {
              event: "*",
              schema: "public",
              table: "chat_messages",
              filter: `room_id=eq.${room}`
            }
          ]
        },
        access_token: accessToken || anonKey
      },
      ref: joinRef,
      join_ref: joinRef
    });
  }

  function trackPresence() {
    sendPacket({
      topic,
      event: "presence",
      payload: {
        type: "presence",
        event: "track",
        payload: {
          name: presenceMeta.name || "Khách",
          online_at: new Date().toISOString()
        }
      },
      ref: nextRef(),
      join_ref: joinRef
    });
  }

  function handleMessage(rawData) {
    let msg;
    try {
      msg = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.event === "phx_reply" && msg.topic === topic && msg.ref === joinRef) {
      if (msg.payload?.status === "ok") {
        retryDelayMs = 1500;
        onStatus?.("connected");
        trackPresence();
      } else {
        onStatus?.("error");
      }
      return;
    }

    if (msg.event === "postgres_changes") {
      const data = msg.payload?.data || {};
      const type = String(data.type || "").toUpperCase();
      if (type === "INSERT" && data.record) onInsert?.(data.record);
      else if (type === "UPDATE" && data.record) onUpdate?.(data.record);
      else if (type === "DELETE" && data.old_record) onDelete?.(data.old_record);
      return;
    }

    if (msg.event === "presence_state") {
      const rawState = msg.payload && typeof msg.payload === "object" ? msg.payload : {};
      presenceState = new Map(
        Object.entries(rawState).map(([k, v]) => [k, Array.isArray(v?.metas) ? v.metas : []])
      );
      onPresence?.(countPresenceUsers(presenceState));
      return;
    }

    if (msg.event === "presence_diff") {
      presenceState = applyPresenceDiff(presenceState, msg.payload || {});
      onPresence?.(countPresenceUsers(presenceState));
      return;
    }

    if (msg.event === "broadcast" && msg.payload?.event === "typing") {
      onTyping?.(msg.payload?.payload || {});
    }
  }

  function connect() {
    if (!WebSocketImpl || !wsUrl || closedByUser) return;
    clearTimers();
    onStatus?.("connecting");
    try {
      socket = new WebSocketImpl(wsUrl);
    } catch {
      onStatus?.("error");
      return;
    }

    socket.onopen = () => {
      joinChannel();
      heartbeatTimer = setInterval(() => {
        sendPacket({ topic: "phoenix", event: "heartbeat", payload: {}, ref: nextRef() });
      }, HEARTBEAT_MS);
    };

    socket.onmessage = (ev) => handleMessage(ev.data);

    socket.onerror = () => {
      onStatus?.("reconnecting");
    };

    socket.onclose = () => {
      clearTimers();
      if (closedByUser) {
        onStatus?.("disconnected");
        return;
      }
      onStatus?.("reconnecting");
      reconnectTimer = setTimeout(() => {
        retryDelayMs = Math.min(15000, Math.round(retryDelayMs * 1.6));
        connect();
      }, retryDelayMs);
    };
  }

  function sendTyping(name) {
    sendPacket({
      topic,
      event: "broadcast",
      payload: {
        type: "broadcast",
        event: "typing",
        payload: { name: String(name || "Ai đó").slice(0, 40), at: Date.now() }
      },
      ref: nextRef(),
      join_ref: joinRef
    });
  }

  function disconnect() {
    closedByUser = true;
    clearTimers();
    if (socket) {
      try {
        if (socket.readyState === 1) {
          sendPacket({ topic, event: "phx_leave", payload: {}, ref: nextRef(), join_ref: joinRef });
        }
        socket.close();
      } catch {}
      socket = null;
    }
    presenceState = new Map();
    onStatus?.("disconnected");
  }

  return {
    connect,
    disconnect,
    sendTyping,
    getOnlineCount: () => countPresenceUsers(presenceState)
  };
}

module.exports = {
  MAX_MESSAGE_LENGTH,
  IDLE_DISCONNECT_MS,
  normalizeRoomId,
  buildBookRoomId,
  safeAvatarUrl,
  buildRealtimeWsUrl,
  formatChatTime,
  mergeChatMessages,
  applyPresenceDiff,
  countPresenceUsers,
  fetchRoomMessages,
  sendRoomMessage,
  deleteOwnMessage,
  createRealtimeRoomClient
};

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeRoomId,
  buildBookRoomId,
  buildRealtimeWsUrl,
  mergeChatMessages,
  applyPresenceDiff,
  countPresenceUsers,
  sendRoomMessage,
  createRealtimeRoomClient
} = require("./live-chat-core.js");

test("live-chat-core: room id normalization and WebSocket URL construction", () => {
  assert.equal(normalizeRoomId(""), "global");
  assert.equal(normalizeRoomId("book:fanqie-123"), "book:fanqie-123");
  assert.equal(normalizeRoomId("book:../evil<script>"), "book:evilscript");
  assert.equal(buildBookRoomId("qidian-1036575193"), "book:qidian-1036575193");

  const wsUrl = buildRealtimeWsUrl("https://bckwrfucultwxirorglv.supabase.co/", "anon-key-123");
  assert.equal(wsUrl, "wss://bckwrfucultwxirorglv.supabase.co/realtime/v1/websocket?apikey=anon-key-123&vsn=1.0.0");
});

test("live-chat-core: mergeChatMessages deduplicates and sorts chronologically", () => {
  const existing = [
    { id: "2", content: "Second", created_at: "2026-12-30T05:01:00Z" },
    { id: "1", content: "First", created_at: "2026-12-30T05:00:00Z" }
  ];
  const incoming = [
    { id: "2", content: "Second", is_pinned: true, created_at: "2026-12-30T05:01:00Z" },
    { id: "3", content: "Third", created_at: "2026-12-30T05:02:00Z" }
  ];
  const merged = mergeChatMessages(existing, incoming);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map((m) => m.id), ["1", "2", "3"]);
  assert.equal(merged[1].is_pinned, true);
});

test("live-chat-core: presence diff tracks joins and leaves accurately", () => {
  let map = new Map();
  map = applyPresenceDiff(map, {
    joins: {
      u1: { metas: [{ phx_ref: "r1", name: "A" }] },
      u2: { metas: [{ phx_ref: "r2", name: "B" }] }
    }
  });
  assert.equal(countPresenceUsers(map), 2);
  map = applyPresenceDiff(map, {
    leaves: { u1: { metas: [{ phx_ref: "r1" }] } }
  });
  assert.equal(countPresenceUsers(map), 1);
});

test("live-chat-core: sendRoomMessage requires authenticated token and enforces 400-char limit", async () => {
  await assert.rejects(
    () => sendRoomMessage({ supabaseUrl: "https://x.supabase.co", anonKey: "k", content: "Hi" }),
    /đăng nhập Google/
  );
  await assert.rejects(
    () => sendRoomMessage({
      supabaseUrl: "https://x.supabase.co",
      anonKey: "k",
      accessToken: "jwt",
      userId: "u1",
      content: "a".repeat(401)
    }),
    /400 ký tự/
  );

  let captured = null;
  const saved = await sendRoomMessage({
    supabaseUrl: "https://x.supabase.co",
    anonKey: "anon",
    accessToken: "user-jwt",
    userId: "u-123",
    authorName: "Minh Phuc",
    roomId: "book:fanqie-999",
    content: "Truyện này hay quá!",
    bookRef: { id: "fanqie-999", title: "Ranh Giới Hoàng Hôn", chapter: 12 },
    fetchImpl: async (url, init) => {
      captured = { url, headers: init.headers, body: JSON.parse(init.body) };
      return new Response(JSON.stringify([{ id: "m1", ...captured.body }]), { status: 201 });
    }
  });

  assert.equal(saved.id, "m1");
  assert.equal(captured.headers.Authorization, "Bearer user-jwt");
  assert.equal(captured.body.room_id, "book:fanqie-999");
  assert.equal(captured.body.is_admin, false);
  assert.equal(captured.body.is_pinned, false);
  assert.equal(captured.body.book_ref_chapter, 12);
});

test("live-chat-core: Realtime WebSocket joins channel, handles INSERT/DELETE and presence", () => {
  const sent = [];
  let wsInstance = null;
  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      wsInstance = this;
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }

  const inserts = [];
  const deletes = [];
  const onlineCounts = [];
  const client = createRealtimeRoomClient({
    supabaseUrl: "https://x.supabase.co",
    anonKey: "anon",
    roomId: "global",
    presenceKey: "user-1",
    WebSocketImpl: MockWebSocket,
    onInsert: (r) => inserts.push(r),
    onDelete: (r) => deletes.push(r),
    onPresence: (n) => onlineCounts.push(n)
  });

  client.connect();
  wsInstance.onopen();
  assert.equal(sent[0].event, "phx_join");
  assert.equal(sent[0].topic, "realtime:chat-room-global");

  // Simulate join reply
  wsInstance.onmessage({
    data: JSON.stringify({ topic: "realtime:chat-room-global", event: "phx_reply", ref: sent[0].ref, payload: { status: "ok" } })
  });
  assert.equal(sent[1].event, "presence");

  // Simulate presence_state
  wsInstance.onmessage({
    data: JSON.stringify({
      topic: "realtime:chat-room-global",
      event: "presence_state",
      payload: { "user-1": { metas: [{ phx_ref: "1" }] }, "user-2": { metas: [{ phx_ref: "2" }] } }
    })
  });
  assert.equal(onlineCounts.at(-1), 2);

  // Simulate Postgres INSERT and DELETE
  wsInstance.onmessage({
    data: JSON.stringify({
      topic: "realtime:chat-room-global",
      event: "postgres_changes",
      payload: { data: { type: "INSERT", record: { id: "m1", content: "Hello" } } }
    })
  });
  wsInstance.onmessage({
    data: JSON.stringify({
      topic: "realtime:chat-room-global",
      event: "postgres_changes",
      payload: { data: { type: "DELETE", old_record: { id: "m1" } } }
    })
  });

  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].id, "m1");
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].id, "m1");
  client.disconnect();
});

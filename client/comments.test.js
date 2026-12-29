"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { fetchChapterComments, postComment, clearCommentsCache } = require("./comments.js");

test("comments: handles missing credentials cleanly without throwing", async () => {
  clearCommentsCache();
  const map = await fetchChapterComments({
    supabaseUrl: "",
    supabaseKey: "",
    bookId: "test-book",
    chapterIndex: 0
  });

  assert.equal(map.size, 0, "Returns empty Map when credentials are empty");
});

test("comments: posting requires an authenticated reader token", async () => {
  await assert.rejects(
    postComment({ supabaseUrl: "https://project.supabase.co", supabaseKey: "anon", content: "hello" }),
    /đăng nhập/
  );
});


test("comments: deduplicates concurrent in-flight fetches for the same chapter", async () => {
  clearCommentsCache();
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return new Response(JSON.stringify([{ id: 1, paragraph_index: 2, author_name: "Độc giả", content: "Hay quá!" }]), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
  try {
    const [a, b] = await Promise.all([
      fetchChapterComments({ supabaseUrl: "https://example.supabase.co", supabaseKey: "anon", bookId: "book-sf", chapterIndex: 0 }),
      fetchChapterComments({ supabaseUrl: "https://example.supabase.co", supabaseKey: "anon", bookId: "book-sf", chapterIndex: 0 })
    ]);
    assert.equal(calls, 1, "Concurrent calls must share one network request");
    assert.equal(a.get(2)?.length, 1);
    assert.equal(b.get(2)?.length, 1);
  } finally {
    global.fetch = originalFetch;
    clearCommentsCache();
  }
});

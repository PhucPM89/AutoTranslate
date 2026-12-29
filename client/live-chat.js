const {
  MAX_MESSAGE_LENGTH,
  IDLE_DISCONNECT_MS,
  normalizeRoomId,
  buildBookRoomId,
  safeAvatarUrl,
  formatChatTime,
  mergeChatMessages,
  fetchRoomMessages,
  sendRoomMessage,
  deleteOwnMessage,
  createRealtimeRoomClient
} = require("./live-chat-core.js");

let mounted = false;
let host = null;
let drawerEl = null;
let overlayEl = null;
let activeRoomId = "global";
let activeBookContext = null;
let messages = [];
let replyTarget = null;
let attachedBookRef = null;
let realtimeClient = null;
let typingUsers = new Map();
let lastTypingBroadcastAt = 0;
let idleTimer = null;
let isOpen = false;
let isAdminMode = false;
let statusText = "";

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getAuthSession() {
  return host?.authClient?.getSession?.() || null;
}

function getAuthUser() {
  return host?.authClient?.getUser?.() || getAuthSession()?.user || null;
}

function ensureDrawerDom() {
  if (drawerEl) return;

  overlayEl = document.createElement("div");
  overlayEl.id = "liveChatOverlay";
  overlayEl.className = "live-chat-overlay";
  overlayEl.hidden = true;
  overlayEl.addEventListener("click", closeLiveChat);

  drawerEl = document.createElement("aside");
  drawerEl.id = "liveChatDrawer";
  drawerEl.className = "live-chat-drawer";
  drawerEl.hidden = true;
  drawerEl.setAttribute("role", "dialog");
  drawerEl.setAttribute("aria-label", "Phòng chat trực tuyến");

  drawerEl.innerHTML = `
    <header class="lc-header">
      <div class="lc-header-title">
        <h3>Phòng chat</h3>
        <span id="lcOnlineStatus" class="lc-online-status">
          <i class="lc-dot" aria-hidden="true"></i>
          <span id="lcOnlineText">Đang kết nối...</span>
        </span>
      </div>
      <div class="lc-header-actions">
        <button id="lcRefreshBtn" class="icon-button lc-icon-btn" type="button" aria-label="Tải lại tin nhắn" title="Tải lại tin nhắn">
          <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M20 6v6h-6M4 18v-6h6"></path><path d="M18.49 9A7 7 0 0 0 5.64 6.64L4 9M20 15l-1.64 2.36A7 7 0 0 1 5.51 15"></path></svg>
        </button>
        <button id="lcCloseBtn" class="icon-button lc-icon-btn" type="button" aria-label="Đóng phòng chat" title="Đóng">
          <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"></path></svg>
        </button>
      </div>
    </header>

    <div class="lc-room-tabs" role="tablist" aria-label="Chọn phòng chat">
      <button id="lcTabGlobal" class="lc-room-tab active" type="button" role="tab" aria-selected="true" data-room-kind="global">Sảnh chung</button>
      <button id="lcTabBook" class="lc-room-tab" type="button" role="tab" aria-selected="false" data-room-kind="book" hidden>Truyện này</button>
    </div>

    <div id="lcPinnedBanner" class="lc-pinned-banner" hidden>
      <span class="lc-pinned-label">Ghim</span>
      <p id="lcPinnedText" class="lc-pinned-text"></p>
      <button id="lcPinnedUnpinBtn" class="lc-inline-btn" type="button" hidden>Bỏ ghim</button>
    </div>

    <div id="lcMessagesList" class="lc-messages-list" aria-live="polite">
      <p class="lc-empty-state">Đang tải tin nhắn...</p>
    </div>

    <div id="lcTypingBar" class="lc-typing-bar" hidden></div>
    <p id="lcErrorBar" class="lc-error-bar" hidden role="alert"></p>

    <div id="lcComposerWrap" class="lc-composer-wrap">
      <div id="lcReplyPreview" class="lc-context-chip" hidden>
        <div class="lc-context-chip-text">
          <strong id="lcReplyAuthor"></strong>
          <span id="lcReplySnippet"></span>
        </div>
        <button id="lcReplyCancel" class="lc-chip-close" type="button" aria-label="Hủy trả lời">&times;</button>
      </div>

      <div id="lcBookRefPreview" class="lc-context-chip is-book" hidden>
        <div class="lc-context-chip-text">
          <strong>Chia sẻ truyện</strong>
          <span id="lcBookRefLabel"></span>
        </div>
        <button id="lcBookRefCancel" class="lc-chip-close" type="button" aria-label="Bỏ đính kèm truyện">&times;</button>
      </div>

      <div id="lcGuestBar" class="lc-guest-bar" hidden>
        <span>Đăng nhập Google để tham gia trò chuyện</span>
        <button id="lcGoogleLoginBtn" class="primary-action lc-login-btn" type="button">Đăng nhập</button>
      </div>

      <form id="lcForm" class="lc-form">
        <button id="lcShareBookBtn" class="icon-button lc-share-btn" type="button" title="Chia sẻ truyện đang đọc vào phòng chat" aria-label="Chia sẻ truyện đang đọc" hidden>
          <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1-2.5-2.5Z"></path><path d="M6 6h10"></path></svg>
        </button>
        <textarea id="lcInput" class="lc-input" rows="1" maxlength="${MAX_MESSAGE_LENGTH}" placeholder="Nhập tin nhắn..." aria-label="Nhập tin nhắn"></textarea>
        <button id="lcSendBtn" class="lc-send-btn" type="submit" aria-label="Gửi tin nhắn">Gửi</button>
      </form>
      <div class="lc-composer-foot">
        <span id="lcCharCount" class="lc-char-count">0/${MAX_MESSAGE_LENGTH}</span>
        <label id="lcAdminPostToggle" class="lc-admin-toggle" hidden>
          <input id="lcPostAsAdmin" type="checkbox" checked>
          <span>Gửi dưới tên Trạm Chữ (Quản trị)</span>
        </label>
      </div>
    </div>
  `;

  document.body.appendChild(overlayEl);
  document.body.appendChild(drawerEl);

  drawerEl.querySelector("#lcCloseBtn")?.addEventListener("click", closeLiveChat);
  drawerEl.querySelector("#lcRefreshBtn")?.addEventListener("click", () => loadRoomMessages(activeRoomId));
  drawerEl.querySelector("#lcTabGlobal")?.addEventListener("click", () => switchRoom("global"));
  drawerEl.querySelector("#lcTabBook")?.addEventListener("click", () => {
    if (activeBookContext?.id) switchRoom(buildBookRoomId(activeBookContext.id));
  });
  drawerEl.querySelector("#lcReplyCancel")?.addEventListener("click", () => {
    replyTarget = null;
    renderComposerContext();
  });
  drawerEl.querySelector("#lcBookRefCancel")?.addEventListener("click", () => {
    attachedBookRef = null;
    renderComposerContext();
  });
  drawerEl.querySelector("#lcShareBookBtn")?.addEventListener("click", () => {
    if (!activeBookContext?.id) return;
    attachedBookRef = {
      id: activeBookContext.id,
      title: activeBookContext.title || activeBookContext.id,
      chapter: activeBookContext.chapter || null
    };
    renderComposerContext();
    drawerEl.querySelector("#lcInput")?.focus();
  });
  drawerEl.querySelector("#lcGoogleLoginBtn")?.addEventListener("click", () => {
    host?.authClient?.signInWithGoogle?.();
  });
  drawerEl.querySelector("#lcPinnedUnpinBtn")?.addEventListener("click", async () => {
    const pinned = getLatestPinnedMessage();
    if (!pinned) return;
    await runAdminModeration({ action: "unpin", messageId: pinned.id });
  });

  const inputEl = drawerEl.querySelector("#lcInput");
  const formEl = drawerEl.querySelector("#lcForm");

  inputEl?.addEventListener("input", () => {
    resetIdleTimer();
    const len = inputEl.value.length;
    const countEl = drawerEl.querySelector("#lcCharCount");
    if (countEl) countEl.textContent = `${len}/${MAX_MESSAGE_LENGTH}`;
    inputEl.style.height = "auto";
    inputEl.style.height = `${Math.min(96, Math.max(36, inputEl.scrollHeight))}px`;

    const now = Date.now();
    const user = getAuthUser();
    if (user && len > 0 && now - lastTypingBroadcastAt > 2500) {
      lastTypingBroadcastAt = now;
      const name = isAdminMode ? "Trạm Chữ" : (user.fullName || user.email?.split("@")[0] || "Độc giả");
      realtimeClient?.sendTyping?.(name);
    }
  });

  inputEl?.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      formEl?.requestSubmit();
    }
  });

  formEl?.addEventListener("submit", handleSendSubmit);

  drawerEl.querySelector("#lcMessagesList")?.addEventListener("click", handleMessageListClick);
}

function setError(message) {
  const errEl = drawerEl?.querySelector("#lcErrorBar");
  if (!errEl) return;
  errEl.textContent = message || "";
  errEl.hidden = !message;
}

function updateOnlineUi(count, connState) {
  const textEl = drawerEl?.querySelector("#lcOnlineText");
  const dotEl = drawerEl?.querySelector(".lc-dot");
  if (!textEl || !dotEl) return;

  if (connState === "connecting") {
    textEl.textContent = "Đang kết nối...";
    dotEl.dataset.state = "connecting";
  } else if (connState === "reconnecting") {
    textEl.textContent = "Đang nối lại...";
    dotEl.dataset.state = "reconnecting";
  } else if (connState === "connected") {
    const safeCount = Math.max(1, Number(count || 1));
    textEl.textContent = `${safeCount} đang trực tuyến`;
    dotEl.dataset.state = "connected";
  } else if (connState === "error") {
    textEl.textContent = "Chế độ cơ bản";
    dotEl.dataset.state = "idle";
  } else {
    textEl.textContent = "Tạm ngắt kết nối";
    dotEl.dataset.state = "idle";
  }
}

function renderRoomTabs() {
  if (!drawerEl) return;
  const tabGlobal = drawerEl.querySelector("#lcTabGlobal");
  const tabBook = drawerEl.querySelector("#lcTabBook");
  const hasBook = Boolean(activeBookContext?.id);
  const bookRoomId = hasBook ? buildBookRoomId(activeBookContext.id) : "";

  if (tabBook) {
    tabBook.hidden = !hasBook;
    if (hasBook) {
      const shortTitle = String(activeBookContext.title || "Truyện này").trim();
      tabBook.textContent = shortTitle.length > 22 ? `${shortTitle.slice(0, 21)}...` : shortTitle;
      tabBook.title = shortTitle;
    }
  }

  const isBookActive = hasBook && activeRoomId === bookRoomId;
  tabGlobal?.classList.toggle("active", !isBookActive);
  tabGlobal?.setAttribute("aria-selected", String(!isBookActive));
  tabBook?.classList.toggle("active", isBookActive);
  tabBook?.setAttribute("aria-selected", String(isBookActive));

  const shareBtn = drawerEl.querySelector("#lcShareBookBtn");
  if (shareBtn) shareBtn.hidden = !hasBook || !getAuthSession();
}

function renderComposerAuth() {
  if (!drawerEl) return;
  const signedIn = Boolean(getAuthSession());
  const guestBar = drawerEl.querySelector("#lcGuestBar");
  const formEl = drawerEl.querySelector("#lcForm");
  const footEl = drawerEl.querySelector(".lc-composer-foot");
  const adminToggle = drawerEl.querySelector("#lcAdminPostToggle");

  if (guestBar) guestBar.hidden = signedIn;
  if (formEl) formEl.hidden = !signedIn;
  if (footEl) footEl.hidden = !signedIn;
  if (adminToggle) adminToggle.hidden = !(signedIn && isAdminMode);
  renderRoomTabs();
}

function renderComposerContext() {
  if (!drawerEl) return;
  const replyWrap = drawerEl.querySelector("#lcReplyPreview");
  const replyAuthor = drawerEl.querySelector("#lcReplyAuthor");
  const replySnippet = drawerEl.querySelector("#lcReplySnippet");
  if (replyWrap) {
    replyWrap.hidden = !replyTarget;
    if (replyTarget) {
      if (replyAuthor) replyAuthor.textContent = `Trả lời ${replyTarget.author}`;
      if (replySnippet) replySnippet.textContent = replyTarget.snippet;
    }
  }

  const bookWrap = drawerEl.querySelector("#lcBookRefPreview");
  const bookLabel = drawerEl.querySelector("#lcBookRefLabel");
  if (bookWrap) {
    bookWrap.hidden = !attachedBookRef;
    if (attachedBookRef && bookLabel) {
      const chPart = attachedBookRef.chapter ? ` (Chương ${attachedBookRef.chapter})` : "";
      bookLabel.textContent = `${attachedBookRef.title}${chPart}`;
    }
  }
}

function getLatestPinnedMessage() {
  const pinned = messages.filter((m) => m.is_pinned);
  return pinned.length ? pinned[pinned.length - 1] : null;
}

function renderPinnedBanner() {
  if (!drawerEl) return;
  const banner = drawerEl.querySelector("#lcPinnedBanner");
  const textEl = drawerEl.querySelector("#lcPinnedText");
  const unpinBtn = drawerEl.querySelector("#lcPinnedUnpinBtn");
  const pinned = getLatestPinnedMessage();
  if (!banner) return;
  banner.hidden = !pinned;
  if (pinned && textEl) {
    textEl.textContent = `${pinned.author_name}: ${pinned.content}`;
  }
  if (unpinBtn) unpinBtn.hidden = !(pinned && isAdminMode);
}

function renderMessages({ stickToBottom = false } = {}) {
  const listEl = drawerEl?.querySelector("#lcMessagesList");
  if (!listEl) return;

  const wasNearBottom = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 90;
  renderPinnedBanner();

  if (!messages.length) {
    listEl.innerHTML = `<p class="lc-empty-state">Chưa có tin nhắn nào trong phòng này. Hãy mở lời trước nhé.</p>`;
    return;
  }

  const meId = getAuthUser()?.id || "";
  listEl.innerHTML = messages.map((msg) => {
    const isMine = Boolean(meId && msg.user_id === meId);
    const initial = msg.is_admin ? "TC" : String(msg.author_name || "Đ").trim().charAt(0).toUpperCase();
    const avatar = msg.is_admin ? "" : safeAvatarUrl(msg.avatar_url);
    const avatarHtml = avatar
      ? `<img class="lc-avatar-img" src="${escapeHtml(avatar)}" alt="" loading="lazy">`
      : `<span class="lc-avatar-fallback" aria-hidden="true">${escapeHtml(initial)}</span>`;

    const replyHtml = msg.reply_to_snippet
      ? `<div class="lc-reply-quote"><strong>${escapeHtml(msg.reply_to_author || "Độc giả")}</strong><span>${escapeHtml(msg.reply_to_snippet)}</span></div>`
      : "";

    const bookCardHtml = msg.book_ref_id
      ? `<button type="button" class="lc-book-card" data-open-book="${escapeHtml(msg.book_ref_id)}" data-open-chapter="${msg.book_ref_chapter || ""}">
           <span class="lc-book-card-label">Truyện được chia sẻ</span>
           <strong>${escapeHtml(msg.book_ref_title || msg.book_ref_id)}</strong>
           ${msg.book_ref_chapter ? `<small>Mở Chương ${Number(msg.book_ref_chapter)}</small>` : `<small>Xem giới thiệu truyện</small>`}
         </button>`
      : "";

    const actions = [];
    if (getAuthSession()) {
      actions.push(`<button type="button" class="lc-msg-act" data-act="reply" data-id="${escapeHtml(msg.id)}">Trả lời</button>`);
    }
    if (isMine && !isAdminMode) {
      actions.push(`<button type="button" class="lc-msg-act is-danger" data-act="delete-own" data-id="${escapeHtml(msg.id)}">Xóa</button>`);
    }
    if (isAdminMode) {
      actions.push(`<button type="button" class="lc-msg-act" data-act="${msg.is_pinned ? "unpin" : "pin"}" data-id="${escapeHtml(msg.id)}">${msg.is_pinned ? "Bỏ ghim" : "Ghim"}</button>`);
      actions.push(`<button type="button" class="lc-msg-act is-danger" data-act="admin-delete" data-id="${escapeHtml(msg.id)}">Xóa</button>`);
      if (!isMine && !msg.is_admin && msg.user_id) {
        actions.push(`<button type="button" class="lc-msg-act is-danger" data-act="admin-ban" data-uid="${escapeHtml(msg.user_id)}" data-author="${escapeHtml(msg.author_name)}">Khóa 24h</button>`);
      }
    }

    return `
      <article class="lc-msg ${isMine ? "is-mine" : ""} ${msg.is_admin ? "is-admin-msg" : ""}" data-msg-id="${escapeHtml(msg.id)}">
        <div class="lc-avatar">${avatarHtml}</div>
        <div class="lc-msg-body">
          <div class="lc-msg-head">
            <strong class="lc-msg-author">${escapeHtml(msg.author_name)}</strong>
            ${msg.is_admin ? `<span class="lc-admin-badge">Quản trị</span>` : ""}
            <time class="lc-msg-time">${escapeHtml(formatChatTime(msg.created_at))}</time>
          </div>
          ${replyHtml}
          <div class="lc-msg-text">${escapeHtml(msg.content)}</div>
          ${bookCardHtml}
          ${actions.length ? `<div class="lc-msg-actions">${actions.join("")}</div>` : ""}
        </div>
      </article>
    `;
  }).join("");

  if (stickToBottom || wasNearBottom) {
    requestAnimationFrame(() => {
      listEl.scrollTop = listEl.scrollHeight;
    });
  }
}

function renderTypingBar() {
  const bar = drawerEl?.querySelector("#lcTypingBar");
  if (!bar) return;
  const now = Date.now();
  for (const [name, ts] of typingUsers.entries()) {
    if (now - ts > 4000) typingUsers.delete(name);
  }
  const names = [...typingUsers.keys()];
  if (!names.length) {
    bar.hidden = true;
    bar.textContent = "";
    return;
  }
  bar.hidden = false;
  bar.textContent = names.length === 1
    ? `${names[0]} đang nhập...`
    : `${names.slice(0, 2).join(", ")} đang nhập...`;
}

async function loadRoomMessages(roomId) {
  const listEl = drawerEl?.querySelector("#lcMessagesList");
  setError("");
  try {
    const rows = await fetchRoomMessages({
      supabaseUrl: host.supabaseUrl,
      anonKey: host.supabaseAnonKey,
      roomId,
      limit: 80
    });
    if (roomId !== activeRoomId) return;
    messages = rows;
    renderMessages({ stickToBottom: true });
  } catch (err) {
    setError(err.message || "Không tải được tin nhắn.");
    if (listEl && !messages.length) {
      listEl.innerHTML = `<p class="lc-empty-state">Chưa thể kết nối phòng chat. Nhấn làm mới để thử lại.</p>`;
    }
  }
}

function disconnectRealtime() {
  if (realtimeClient) {
    realtimeClient.disconnect();
    realtimeClient = null;
  }
  typingUsers.clear();
  renderTypingBar();
}

function connectRealtime(roomId) {
  disconnectRealtime();
  if (!isOpen || document.hidden) return;

  const session = getAuthSession();
  const user = getAuthUser();
  const presenceKey = isAdminMode
    ? "admin-staff"
    : (user?.id || `guest-${Math.random().toString(36).slice(2, 10)}`);
  const presenceName = isAdminMode
    ? "Trạm Chữ"
    : (user?.fullName || user?.email?.split("@")[0] || "Khách");

  realtimeClient = createRealtimeRoomClient({
    supabaseUrl: host.supabaseUrl,
    anonKey: host.supabaseAnonKey,
    accessToken: session?.accessToken || "",
    roomId,
    presenceKey,
    presenceMeta: { name: presenceName },
    onInsert(record) {
      if (normalizeRoomId(record.room_id) !== activeRoomId) return;
      messages = mergeChatMessages(messages, [record]);
      renderMessages({ stickToBottom: false });
    },
    onUpdate(record) {
      if (normalizeRoomId(record.room_id) !== activeRoomId) return;
      messages = mergeChatMessages(messages, [record]);
      renderMessages({ stickToBottom: false });
    },
    onDelete(oldRecord) {
      if (!oldRecord?.id) return;
      messages = messages.filter((m) => m.id !== oldRecord.id);
      renderMessages({ stickToBottom: false });
    },
    onPresence(count) {
      updateOnlineUi(count, "connected");
    },
    onTyping(payload) {
      const name = String(payload?.name || "").trim();
      if (!name) return;
      typingUsers.set(name, Date.now());
      renderTypingBar();
      setTimeout(renderTypingBar, 4100);
    },
    onStatus(state) {
      statusText = state;
      updateOnlineUi(realtimeClient?.getOnlineCount?.() || 1, state);
    }
  });

  realtimeClient.connect();
}

function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  if (!isOpen) return;
  idleTimer = setTimeout(() => {
    if (isOpen && realtimeClient) {
      disconnectRealtime();
      updateOnlineUi(0, "disconnected");
      setError("Đã tạm ngắt kết nối do không hoạt động. Nhấn làm mới để kết nối lại.");
    }
  }, IDLE_DISCONNECT_MS);
}

async function switchRoom(nextRoomId) {
  const normalized = normalizeRoomId(nextRoomId);
  activeRoomId = normalized;
  replyTarget = null;
  messages = [];
  renderRoomTabs();
  renderComposerContext();
  await loadRoomMessages(normalized);
  connectRealtime(normalized);
  resetIdleTimer();
}

async function runAdminModeration(payload) {
  setError("");
  const resp = await fetch("/api/admin/chat", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roomId: activeRoomId, ...payload })
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    setError(body.error || "Không thể thực hiện thao tác quản trị.");
    return false;
  }
  await loadRoomMessages(activeRoomId);
  return true;
}

async function handleSendSubmit(event) {
  event.preventDefault();
  resetIdleTimer();
  setError("");

  const inputEl = drawerEl.querySelector("#lcInput");
  const sendBtn = drawerEl.querySelector("#lcSendBtn");
  const content = String(inputEl?.value || "").trim();
  if (!content) return;

  const session = await host?.authClient?.ensureFreshToken?.();
  const accessToken = typeof session === "string"
    ? session
    : String(session?.accessToken || getAuthSession()?.accessToken || "").trim();
  const user = getAuthUser();
  if (!accessToken || !user?.id) {
    renderComposerAuth();
    setError("Vui lòng đăng nhập Google để gửi tin nhắn.");
    return;
  }

  const postAsAdmin = Boolean(isAdminMode && drawerEl.querySelector("#lcPostAsAdmin")?.checked);
  if (sendBtn) sendBtn.disabled = true;

  try {
    if (postAsAdmin) {
      const ok = await runAdminModeration({
        action: "announce",
        content,
        authorName: "Trạm Chữ",
        avatarUrl: "",
        replyTo: replyTarget,
        bookRef: attachedBookRef
      });
      if (!ok) return;
    } else {
      const saved = await sendRoomMessage({
        supabaseUrl: host.supabaseUrl,
        anonKey: host.supabaseAnonKey,
        accessToken,
        roomId: activeRoomId,
        userId: user.id,
        authorName: user.fullName || user.email?.split("@")[0] || "Độc giả",
        avatarUrl: user.avatarUrl || "",
        content,
        replyTo: replyTarget,
        bookRef: attachedBookRef
      });
      if (saved) {
        messages = mergeChatMessages(messages, [saved]);
        renderMessages({ stickToBottom: true });
      }
    }

    if (inputEl) {
      inputEl.value = "";
      inputEl.style.height = "36px";
    }
    const countEl = drawerEl.querySelector("#lcCharCount");
    if (countEl) countEl.textContent = `0/${MAX_MESSAGE_LENGTH}`;
    replyTarget = null;
    attachedBookRef = null;
    renderComposerContext();
  } catch (err) {
    setError(err.message || "Không thể gửi tin nhắn.");
  } finally {
    if (sendBtn) sendBtn.disabled = false;
    inputEl?.focus();
  }
}

async function handleMessageListClick(event) {
  resetIdleTimer();

  const bookCard = event.target.closest("[data-open-book]");
  if (bookCard) {
    const bookId = bookCard.dataset.openBook;
    const ch = Number(bookCard.dataset.openChapter || 0) || null;
    closeLiveChat();
    host?.onNavigateBook?.({ bookId, chapter: ch });
    return;
  }

  const btn = event.target.closest("[data-act]");
  if (!btn) return;
  const act = btn.dataset.act;
  const msgId = btn.dataset.id;

  if (act === "reply") {
    const target = messages.find((m) => m.id === msgId);
    if (!target) return;
    replyTarget = {
      id: target.id,
      author: target.author_name,
      snippet: String(target.content || "").slice(0, 120)
    };
    renderComposerContext();
    drawerEl.querySelector("#lcInput")?.focus();
    return;
  }

  if (act === "delete-own") {
    const fresh = await host?.authClient?.ensureFreshToken?.();
    const token = typeof fresh === "string" ? fresh : (fresh?.accessToken || getAuthSession()?.accessToken || "");
    if (!token) return;
    const ok = await deleteOwnMessage({
      supabaseUrl: host.supabaseUrl,
      anonKey: host.supabaseAnonKey,
      accessToken: token,
      messageId: msgId
    });
    if (ok) {
      messages = messages.filter((m) => m.id !== msgId);
      renderMessages();
    }
    return;
  }

  if (act === "pin" || act === "unpin" || act === "admin-delete") {
    await runAdminModeration({ action: act === "admin-delete" ? "delete" : act, messageId: msgId });
    return;
  }

  if (act === "admin-ban") {
    const uid = btn.dataset.uid;
    const author = btn.dataset.author || "người dùng này";
    if (!confirm(`Khóa quyền nhắn tin của ${author} trong 24 giờ?`)) return;
    await runAdminModeration({ action: "ban", userId: uid, durationHours: 24, reason: "Vi phạm nội quy phòng chat" });
  }
}

async function checkAdminPrivilege() {
  try {
    const resp = await fetch("/api/admin/session", { credentials: "same-origin" });
    const data = await resp.json().catch(() => ({}));
    isAdminMode = Boolean(data?.authenticated);
  } catch {
    isAdminMode = false;
  }
  renderComposerAuth();
  renderMessages();
}

export async function openLiveChat(options = {}) {
  if (!host) return;
  ensureDrawerDom();

  if (options.bookContext !== undefined) {
    activeBookContext = options.bookContext;
  } else if (typeof host.getBookContext === "function") {
    activeBookContext = host.getBookContext();
  }

  isOpen = true;
  drawerEl.hidden = false;
  overlayEl.hidden = false;
  document.body.classList.add("live-chat-open");

  const preferredRoom = options.roomId
    ? normalizeRoomId(options.roomId)
    : activeBookContext?.id
      ? buildBookRoomId(activeBookContext.id)
      : "global";

  renderComposerAuth();
  renderComposerContext();
  await checkAdminPrivilege();
  await switchRoom(preferredRoom);
}

export function closeLiveChat() {
  isOpen = false;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  disconnectRealtime();
  if (drawerEl) drawerEl.hidden = true;
  if (overlayEl) overlayEl.hidden = true;
  document.body.classList.remove("live-chat-open");
}

export function syncLiveChatContext(bookContext) {
  activeBookContext = bookContext || null;
  if (isOpen) renderRoomTabs();
}

export function mountLiveChat(options = {}) {
  host = options;
  if (!mounted) {
    mounted = true;
    host.authClient?.subscribe?.(async () => {
      if (drawerEl) {
        renderComposerAuth();
        if (isOpen) {
          await checkAdminPrivilege();
          connectRealtime(activeRoomId);
        }
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (!isOpen) return;
      if (document.hidden) {
        disconnectRealtime();
      } else {
        loadRoomMessages(activeRoomId);
        connectRealtime(activeRoomId);
        resetIdleTimer();
      }
    });
    window.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && isOpen) closeLiveChat();
    });
  }
  return openLiveChat(options);
}

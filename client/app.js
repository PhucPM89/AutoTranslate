"use strict";

// Force clear old service workers and stale caches from previous builds
(function forcePwaUpdate() {
  if (typeof window === "undefined") return;
  const BUILD_VERSION = typeof __BUILD_VERSION__ !== "undefined" ? String(__BUILD_VERSION__) : "dev";
  const stored = localStorage.getItem("app_build_epoch");
  if (stored !== BUILD_VERSION) {
    localStorage.setItem("app_build_epoch", BUILD_VERSION);
    if ("caches" in window) {
      caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))).catch(() => {});
    }
    if ("indexedDB" in window) {
      try { indexedDB.deleteDatabase("epubTranslator.cache"); } catch (_) {}
    }
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
        for (const reg of registrations) {
          reg.unregister().catch(() => {});
        }
      }).catch(() => {});
    }
  }
})();

// Reader accounts. Bundled rather than loaded on demand because the header has
// to know on first paint whether anyone is signed in, and answering that costs
// one localStorage read.
const { initAuth } = require("./auth.js");
const { createUserSync } = require("./user-sync.js");
const { renderQuoteCard } = require("./quote-card.js");
const {
  updatePageMeta,
  shareContent,
  toSlug,
  getBookSlugParam,
  DEFAULT_TITLE,
  DEFAULT_DESC,
  DEFAULT_IMAGE,
  BASE_URL
} = require("./seo.js");
const { applyInvisibleWatermark, initSecurityGuards, formatCopyWithAttribution } = require("./security.js");
const { extractTitleFromContent, formatVietnameseChapterTitle, displayIndexLabel, isFrontmatterSection, extractStoryChapterNumber } = require("./chapter-title.js");
const { normalizeReaderText, splitReaderParagraphs } = require("./reader-text.js");
const {
  initSpotlight,
  updateSpotlightBooks,
  REALM_THEMES,
  DEFAULT_THEME,
  formatExcerpt,
  setWorldAtmosphere,
  resetWorldAtmosphere
} = require("./spotlight.js");
const { createTTS } = require("./tts.js");
const { selectTranslationRanking, translationProgress } = require("./book-ranking.js");
const { drawQRCodeToCanvas } = require("./qr-generator.js");
const {
  getReaderProfile,
  addReaderExp,
  setRankSchool,
  getRankSchools,
  calculateRank,
  getReaderId,
  getReaderNickname,
  setReaderNickname,
  getStoredChaptersRead,
  incrementChaptersRead,
  fetchLeaderboard,
  syncReaderLeaderboard,
  safeRankBadgeClass,
  safeAvatarUrl
} = require("./reader-rank.js");
const {
  fetchChapterComments,
  postComment,
  clearCommentsCache
} = require("./comments.js");

let activeShelfTab = "all";
let userSync = null;
let autoScrollRaf = null;
let isAutoScrolling = false;
let selectedQuoteText = "";
let currentQuoteFormat = "post";
let currentQuoteTheme = "nebula";
let activeQuoteText = "";
let activeCommentParagraphIndex = 0;
let ttsEngine = null;
let isZenMode = false;
let lastForegroundDataRefresh = 0;

const state = {
  // "epub" is the legacy path (download the whole book, parse with JSZip).
  // "cdn" fetches one chapter JSON at a time. Both stay supported during
  // migration so a CDN miss can fall back instead of breaking the reader.
  mode: "epub",
  cdnTemplate: "",
  cdnCacheBust: "",
  bookId: "",
  fileName: "",
  title: "",
  cover: "",
  chapters: [],
  currentIndex: 0,
  translations: {}
};

const libraryState = {
  site: {},
  books: [],
  recentProgress: null,
  detailBook: null,
  featuredBook: null,
  catalogPage: 1
};

const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BRAND_NAME = "Trạm Chữ";
const CATALOG_PAGE_SIZE = 12;
const CACHE_DB_NAME = "epubTranslator.cache";
const CACHE_DB_VERSION = 2;
const CACHE_STORE = "books";
const PROGRESS_STORE = "progress";
const TRANSLATION_STORE = "translations";
const LEGACY_MIGRATION_KEY = "epubTranslator.cacheMigratedV2";
const CHAPTER_DECODE_CONCURRENCY = 6;
const CHAPTER_ROW_HEIGHT = 50;
const CHAPTER_LIST_OVERSCAN = 8;
const SEARCH_DEBOUNCE_MS = 160;

const chapterListView = {
  indices: [],
  positions: new Map(),
  start: -1,
  end: -1,
  raf: 0
};
const CACHE_WRITE_DEBOUNCE_MS = 800;
const ANALYTICS_VISIT_KEY = "epubTranslator.visitCounted";
const ANALYTICS_READ_KEY = "epubTranslator.readCounted";
const JSZIP_URL = __ASSET_JSZIP__;
const ADMIN_MODULE_URL = __ASSET_ADMIN__;
// Drive-backed reader data is served same-origin through Pages Functions. A CDN
// value is retained only for an explicitly enabled legacy deployment.
const CDN_BASE = String(__CDN_BASE__ || "").replace(/\/$/, "");
// Analytics goes straight to Supabase so a page view costs no serverless
// invocation. The anon key is public by design: RLS lets it insert events and
// nothing else - verified against the live project.
const SUPABASE_URL = String(__SUPABASE_URL__ || "https://bckwrfucultwxirorglv.supabase.co").replace(/\/$/, "");
const SUPABASE_ANON_KEY = String(__SUPABASE_ANON_KEY__ || "sb_publishable_S2l6AfkJg1ehDzY0GmnZxg_7jGI0vCq");
const READER_CDN_ENABLED = typeof __READER_CDN_ENABLED__ !== "undefined" ? Boolean(__READER_CDN_ENABLED__) : Boolean(CDN_BASE);
const FALLBACK_BOOK_COVERS = [
  "/library/covers/night-temple.webp",
  "/library/covers/misty-pagoda.webp",
  "/library/covers/lantern-temple.webp"
];
const els = {
  adminOpen: document.getElementById("adminOpen"),
  adminWorkspaceView: document.getElementById("adminDialog"),
  navEpubStudioBtn: document.getElementById("navEpubStudioBtn"),
  accountOpen: document.getElementById("accountOpen"),
  accountIcon: document.getElementById("accountIcon"),
  accountInitial: document.getElementById("accountInitial"),
  authDialog: document.getElementById("authDialog"),
  authClose: document.getElementById("authClose"),
  authTitle: document.getElementById("authTitle"),
  authGuest: document.getElementById("authGuest"),
  authGoogleBtn: document.getElementById("authGoogleBtn"),
  authAccount: document.getElementById("authAccount"),
  authAccountAvatar: document.getElementById("authAccountAvatar"),
  authAccountInitial: document.getElementById("authAccountInitial"),
  authAccountName: document.getElementById("authAccountName"),
  authAccountEmail: document.getElementById("authAccountEmail"),
  authSignOut: document.getElementById("authSignOut"),
  authMessage: document.getElementById("authMessage"),
  libraryView: document.getElementById("libraryView"),
  readerView: document.getElementById("readerView"),
  bookView: document.getElementById("bookView"),
  epubStudioView: document.getElementById("epubStudioView"),
  studioBackToLibrary: document.getElementById("studioBackToLibrary"),
  bookBackToLibrary: document.getElementById("bookBackToLibrary"),
  bookThemeToggle: document.getElementById("bookThemeToggle"),
  bookViewBackdrop: document.getElementById("bookViewBackdrop"),
  bookViewCover: document.getElementById("bookViewCover"),
  bookViewGenre: document.getElementById("bookViewGenre"),
  bookViewStatus: document.getElementById("bookViewStatus"),
  bookViewTitle: document.getElementById("bookViewTitle"),
  bookViewAuthor: document.getElementById("bookViewAuthor"),
  bookViewChapters: document.getElementById("bookViewChapters"),
  bookViewUpdated: document.getElementById("bookViewUpdated"),
  bookViewProgress: document.getElementById("bookViewProgress"),
  bookViewRead: document.getElementById("bookViewRead"),
  bookViewReadLabel: document.getElementById("bookViewReadLabel"),
  bookViewRestart: document.getElementById("bookViewRestart"),
  bookViewDescription: document.getElementById("bookViewDescription"),
  bookViewChaptersPanel: document.getElementById("bookViewChaptersPanel"),
  bookViewChaptersBadge: document.getElementById("bookViewChaptersBadge"),
  bookViewChapterSearch: document.getElementById("bookViewChapterSearch"),
  bookViewSortToggle: document.getElementById("bookViewSortToggle"),
  bookViewSortLabel: document.getElementById("bookViewSortLabel"),
  bookViewChapterRanges: document.getElementById("bookViewChapterRanges"),
  bookViewChapterList: document.getElementById("bookViewChapterList"),
  bookViewRelated: document.getElementById("bookViewRelated"),
  bookViewRelatedEmpty: document.getElementById("bookViewRelatedEmpty"),
  libraryBrand: document.getElementById("libraryBrand"),
  libraryName: document.getElementById("libraryName"),
  libraryTagline: document.getElementById("libraryTagline"),
  featuredBackdrop: document.getElementById("featuredBackdrop"),
  featuredPoster: document.getElementById("featuredPoster"),
  featuredPosterLink: document.getElementById("featuredPosterLink"),
  rankSection: document.getElementById("rankSection"),
  rankRail: document.getElementById("rankRail"),
  rankPrev: document.getElementById("rankPrev"),
  rankNext: document.getElementById("rankNext"),
  genrePills: document.getElementById("genrePills"),
  featuredStory: document.getElementById("featuredStory"),
  featuredGenre: document.getElementById("featuredGenre"),
  featuredStatus: document.getElementById("featuredStatus"),
  featuredTitle: document.getElementById("featuredTitle"),
  featuredDescription: document.getElementById("featuredDescription"),
  featuredAuthor: document.getElementById("featuredAuthor"),
  featuredChapters: document.getElementById("featuredChapters"),
  featuredRead: document.getElementById("featuredRead"),
  supportQrOpen: document.getElementById("supportQrOpen"),
  supportQrClose: document.getElementById("supportQrClose"),
  supportDialog: document.getElementById("supportDialog"),
  librarySearch: document.getElementById("librarySearch"),
  libraryGenre: document.getElementById("libraryGenre"),
  viewAllBooks: document.getElementById("viewAllBooks"),
  viewMyShelf: document.getElementById("viewMyShelf"),
  statusFilter: document.getElementById("statusFilter"),
  lengthFilter: document.getElementById("lengthFilter"),
  sortOrder: document.getElementById("sortOrder"),
  catalogGrid: document.getElementById("catalogGrid"),
  catalogEmpty: document.getElementById("catalogEmpty"),
  catalogEmptyText: document.getElementById("catalogEmptyText"),
  catalogPagination: document.getElementById("catalogPagination"),
  catalogPaginationSummary: document.getElementById("catalogPaginationSummary"),
  catalogPageNumbers: document.getElementById("catalogPageNumbers"),
  catalogPrevPage: document.getElementById("catalogPrevPage"),
  catalogNextPage: document.getElementById("catalogNextPage"),
  bookCount: document.getElementById("bookCount"),
  genreCount: document.getElementById("genreCount"),
  contactLink: document.getElementById("contactLink"),
  contactEmail: document.getElementById("contactEmail"),
  continueSection: document.getElementById("continueSection"),
  continueTitle: document.getElementById("continueTitle"),
  continueMeta: document.getElementById("continueMeta"),
  continueReading: document.getElementById("continueReading"),
  backToLibrary: document.getElementById("backToLibrary"),
  bookViewBookmark: document.getElementById("bookViewBookmark"),
  bookViewBookmarkLabel: document.getElementById("bookViewBookmarkLabel"),
  readerThemeToggle: document.getElementById("readerThemeToggle"),
  readerThemeSelect: document.getElementById("readerThemeSelect"),
  readerFontFamily: document.getElementById("readerFontFamily"),
  readerSpacingSelect: document.getElementById("readerSpacingSelect"),
  autoScrollBtn: document.getElementById("autoScrollBtn"),
  autoScrollLabel: document.getElementById("autoScrollLabel"),
  autoScrollSpeed: document.getElementById("autoScrollSpeed"),
  selectionTooltip: document.getElementById("selectionTooltip"),
  quoteCopyBtn: document.getElementById("quoteCopyBtn"),
  quoteCardBtn: document.getElementById("quoteCardBtn"),
  quoteDialog: document.getElementById("quoteDialog"),
  quoteDialogClose: document.getElementById("quoteDialogClose"),
  quoteThemeBar: document.getElementById("quoteThemeBar"),
  quoteCanvas: document.getElementById("quoteCanvas"),
  quotePreviewImg: document.getElementById("quotePreviewImg"),
  quoteDownloadBtn: document.getElementById("quoteDownloadBtn"),
  quoteCopyImgBtn: document.getElementById("quoteCopyImgBtn"),
  quoteShareLinkBtn: document.getElementById("quoteShareLinkBtn"),
  readerImportButton: document.getElementById("readerImportButton"),
  fileInput: document.getElementById("fileInput"),
  bookTitle: document.getElementById("bookTitle"),
  bookMeta: document.getElementById("bookMeta"),
  readerBookCover: document.getElementById("readerBookCover"),
  globalSearch: document.getElementById("globalSearch"),
  chapterJumpInput: document.getElementById("chapterJumpInput"),
  chapterJumpTotal: document.getElementById("chapterJumpTotal"),
  chapterJumpButton: document.getElementById("chapterJumpButton"),
  chapterList: document.getElementById("chapterList"),
  documentCount: document.getElementById("documentCount"),
  progressLabel: document.getElementById("progressLabel"),
  progressBar: document.getElementById("progressBar"),
  paperTitle: document.getElementById("paperTitle"),
  outputStatus: document.getElementById("outputStatus"),
  prevChapter: document.getElementById("prevChapter"),
  nextChapter: document.getElementById("nextChapter"),
  bottomPrevChapter: document.getElementById("bottomPrevChapter"),
  bottomNextChapter: document.getElementById("bottomNextChapter"),
  chapterCounter: document.getElementById("chapterCounter"),
  bottomChapterCounter: document.getElementById("bottomChapterCounter"),
  sourceText: document.getElementById("sourceText"),
  translationText: document.getElementById("translationText"),
  translateButton: document.getElementById("translateButton"),
  retranslateButton: document.getElementById("retranslateButton"),
  themeToggle: document.getElementById("themeToggle"),
  themeLabel: document.getElementById("themeLabel"),
  fontDecrease: document.getElementById("fontDecrease"),
  fontIncrease: document.getElementById("fontIncrease"),
  fontSizeLabel: document.getElementById("fontSizeLabel"),
  widthPreset: document.getElementById("widthPreset"),
  bookViewShare: document.getElementById("bookViewShare"),
  readerShareBtn: document.getElementById("readerShareBtn"),
  bookViewTranslateProgress: document.getElementById("bookViewTranslateProgress"),
  bookViewTranslatePercent: document.getElementById("bookViewTranslatePercent"),
  bookViewTranslateFill: document.getElementById("bookViewTranslateFill"),
  bookViewTranslateState: document.getElementById("bookViewTranslateState"),
  ttsToggleBtn: document.getElementById("ttsToggleBtn"),
  ttsToggleLabel: document.getElementById("ttsToggleLabel"),
  zenModeBtn: document.getElementById("zenModeBtn"),
  zenExitBtn: document.getElementById("zenExitBtn"),
  ttsAudioBar: document.getElementById("ttsAudioBar"),
  ttsChapterTitle: document.getElementById("ttsChapterTitle"),
  ttsEngineBadge: document.getElementById("ttsEngineBadge"),
  ttsStatusText: document.getElementById("ttsStatusText"),
  ttsSeekBar: document.getElementById("ttsSeekBar"),
  ttsPrevParBtn: document.getElementById("ttsPrevParBtn"),
  ttsPlayPauseBtn: document.getElementById("ttsPlayPauseBtn"),
  ttsNextParBtn: document.getElementById("ttsNextParBtn"),
  ttsSpeedSelect: document.getElementById("ttsSpeedSelect"),
  ttsVoiceSelect: document.getElementById("ttsVoiceSelect"),
  ttsTimerBtn: document.getElementById("ttsTimerBtn"),
  ttsTimerLabel: document.getElementById("ttsTimerLabel"),
  ttsStopCloseBtn: document.getElementById("ttsStopCloseBtn"),
  sleepTimerDialog: document.getElementById("sleepTimerDialog"),
  sleepTimerClose: document.getElementById("sleepTimerClose"),
  crossDeviceQrBtn: document.getElementById("crossDeviceQrBtn"),
  crossDeviceQrDialog: document.getElementById("crossDeviceQrDialog"),
  crossDeviceQrClose: document.getElementById("crossDeviceQrClose"),
  crossDeviceQrCanvas: document.getElementById("crossDeviceQrCanvas"),
  suggestTermBtn: document.getElementById("suggestTermBtn"),
  reportIssueBtn: document.getElementById("reportIssueBtn"),
  suggestGlossaryDialog: document.getElementById("suggestGlossaryDialog"),
  suggestGlossaryClose: document.getElementById("suggestGlossaryClose"),
  suggestGlossaryForm: document.getElementById("suggestGlossaryForm"),
  suggestSourceTerm: document.getElementById("suggestSourceTerm"),
  suggestTranslationTerm: document.getElementById("suggestTranslationTerm"),
  suggestNote: document.getElementById("suggestNote"),
  suggestGlossaryCancel: document.getElementById("suggestGlossaryCancel"),
  readerReportDialog: document.getElementById("readerReportDialog"),
  readerReportClose: document.getElementById("readerReportClose"),
  readerReportForm: document.getElementById("readerReportForm"),
  readerReportMeta: document.getElementById("readerReportMeta"),
  readerReportQuote: document.getElementById("readerReportQuote"),
  readerReportOptions: document.getElementById("readerReportOptions"),
  readerReportNote: document.getElementById("readerReportNote"),
  readerReportCancel: document.getElementById("readerReportCancel"),
  readerReportSubmit: document.getElementById("readerReportSubmit"),
  quoteFormatPost: document.getElementById("quoteFormatPost"),
  quoteFormatStory: document.getElementById("quoteFormatStory"),
  commentsDrawer: document.getElementById("commentsDrawer"),
  commentsOverlay: document.getElementById("commentsOverlay"),
  commentsDrawerClose: document.getElementById("commentsDrawerClose"),
  commentsDrawerTitle: document.getElementById("commentsDrawerTitle"),
  commentsSnippet: document.getElementById("commentsSnippet"),
  commentsList: document.getElementById("commentsList"),
  commentForm: document.getElementById("commentForm"),
  commentAuthorInput: document.getElementById("commentAuthorInput"),
  commentContentInput: document.getElementById("commentContentInput"),
  commentSubmitBtn: document.getElementById("commentSubmitBtn"),
  commentSelectionBtn: document.getElementById("commentSelectionBtn"),
  streakBadge: document.getElementById("streakBadge"),
  streakDays: document.getElementById("streakDays"),
  sponsorOpenBtn: document.getElementById("sponsorOpenBtn"),
  sponsorDialog: document.getElementById("sponsorDialog"),
  sponsorDialogClose: document.getElementById("sponsorDialogClose"),
  dmcaOpenBtn: document.getElementById("dmcaOpenBtn"),
  dmcaModal: document.getElementById("dmcaModal"),
  dmcaCloseBtn: document.getElementById("dmcaCloseBtn"),
  chapterSponsorSlot: document.getElementById("chapterSponsorSlot"),
  sponsorSlotTriggerBtn: document.getElementById("sponsorSlotTriggerBtn"),
  sponsorSlotDismissBtn: document.getElementById("sponsorSlotDismissBtn"),
  readerRankBadge: document.getElementById("readerRankBadge"),
  rankBadgeIcon: document.getElementById("rankBadgeIcon"),
  rankBadgeTitle: document.getElementById("rankBadgeTitle"),
  commentRankTriggerBtn: document.getElementById("commentRankTriggerBtn"),
  commentRankIcon: document.getElementById("commentRankIcon"),
  commentRankText: document.getElementById("commentRankText"),
  rankSchoolDialog: document.getElementById("rankSchoolDialog"),
  rankSchoolClose: document.getElementById("rankSchoolClose"),
  rankTabLeaderboard: document.getElementById("rankTabLeaderboard"),
  rankTabProfile: document.getElementById("rankTabProfile"),
  rankPanelLeaderboard: document.getElementById("rankPanelLeaderboard"),
  rankPanelProfile: document.getElementById("rankPanelProfile"),
  leaderboardPodium: document.getElementById("leaderboardPodium"),
  leaderboardList: document.getElementById("leaderboardList"),
  leaderboardEmpty: document.getElementById("leaderboardEmpty"),
  myStandingName: document.getElementById("myStandingName"),
  myStandingBadge: document.getElementById("myStandingBadge"),
  myStandingMeta: document.getElementById("myStandingMeta"),
  myStandingRankNumber: document.getElementById("myStandingRankNumber"),
  myStandingIcon: document.getElementById("myStandingIcon"),
  myStandingEditNameBtn: document.getElementById("myStandingEditNameBtn"),
  readerNicknameInput: document.getElementById("readerNicknameInput"),
  saveNicknameBtn: document.getElementById("saveNicknameBtn"),
  schoolCardsGrid: document.getElementById("schoolCardsGrid"),
  rankModalIcon: document.getElementById("rankModalIcon"),
  rankModalIconProfile: document.getElementById("rankModalIconProfile"),
  rankModalSchool: document.getElementById("rankModalSchool"),
  rankModalTitle: document.getElementById("rankModalTitle"),
  rankModalTotalExp: document.getElementById("rankModalTotalExp"),
  rankModalProgressFill: document.getElementById("rankModalProgressFill"),
  rankModalProgressLabel: document.getElementById("rankModalProgressLabel"),
  rankModalNextTitle: document.getElementById("rankModalNextTitle"),
  readerTopRankBtn: document.getElementById("readerTopRankBtn"),
  readerTopRankIcon: document.getElementById("readerTopRankIcon"),
  readerTopRankTitle: document.getElementById("readerTopRankTitle"),
  floatingAudioBar: document.getElementById("floatingAudioBar"),
  floatingAudioPlayPause: document.getElementById("floatingAudioPlayPause"),
  floatingAudioTitle: document.getElementById("floatingAudioTitle"),
  floatingAudioProgress: document.getElementById("floatingAudioProgress"),
  floatingAudioPrev: document.getElementById("floatingAudioPrev"),
  floatingAudioNext: document.getElementById("floatingAudioNext"),
  floatingAudioSpeed: document.getElementById("floatingAudioSpeed"),
  floatingAudioTimerBtn: document.getElementById("floatingAudioTimerBtn"),
  floatingAudioTimerLabel: document.getElementById("floatingAudioTimerLabel"),
  floatingAudioClose: document.getElementById("floatingAudioClose"),
  forceRefreshAppBtn: document.getElementById("forceRefreshAppBtn")
};

const parser = new DOMParser();

initPreferences();
initDialogScrollLock();
bindEvents();
initQuoteCardAndSelection();
initCrossDeviceQrController();
initGlossarySuggestionController();
initReaderReportModal();
initCommentsController();
initStreakTracker();
initSponsorController();
initDmcaController();
initReaderRankController();
initSecurityGuards();
registerServiceWorker();
initTTSController();
initZenModeController();
initReaderSettingsController();

function initDialogScrollLock() {
  if (typeof document === "undefined") return;

  function updateLock() {
    const hasOpen = Boolean(document.querySelector("dialog[open]"));
    document.body.classList.toggle("dialog-open", hasOpen);
    document.documentElement.classList.toggle("dialog-open", hasOpen);
  }

  document.querySelectorAll("dialog").forEach((dlg) => {
    dlg.addEventListener("close", updateLock);
    dlg.addEventListener("cancel", updateLock);
  });

  if (typeof HTMLDialogElement !== "undefined" && HTMLDialogElement.prototype) {
    const origShow = HTMLDialogElement.prototype.show;
    const origShowModal = HTMLDialogElement.prototype.showModal;
    const origClose = HTMLDialogElement.prototype.close;

    if (origShowModal) {
      HTMLDialogElement.prototype.showModal = function() {
        const res = origShowModal.apply(this, arguments);
        updateLock();
        return res;
      };
    }
    if (origShow) {
      HTMLDialogElement.prototype.show = function() {
        const res = origShow.apply(this, arguments);
        updateLock();
        return res;
      };
    }
    if (origClose) {
      HTMLDialogElement.prototype.close = function() {
        const res = origClose.apply(this, arguments);
        updateLock();
        return res;
      };
    }
  }

  try {
    const observer = new MutationObserver(updateLock);
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ["open"] });
  } catch {}
}
// Before initializeLibrary, because a confirmation link comes back with tokens in
// the URL fragment and they have to be consumed and wiped before anything else
// reads the hash.
const ADMIN_OWNER_EMAIL = "minhphuc2308031@gmail.com";
const ADMIN_PREVIEW_KEY = "tramchu.adminPreviewReader";

function isOwnerAdminEmail(email) {
  return String(email || "").trim().toLowerCase() === ADMIN_OWNER_EMAIL;
}

function isAdminPreviewingReader() {
  try {
    return sessionStorage.getItem(ADMIN_PREVIEW_KEY) === "1";
  } catch {
    return false;
  }
}

function setAdminPreviewingReader(flag) {
  try {
    if (flag) sessionStorage.setItem(ADMIN_PREVIEW_KEY, "1");
    else sessionStorage.removeItem(ADMIN_PREVIEW_KEY);
  } catch {}
}

function parseAdminTabFromHash() {
  const match = String(window.location.hash || "").match(/^#admin(?:\/([a-zA-Z0-9_-]+))?$/);
  if (!match) return null;
  return match[1] || "overview";
}

function isAdminLocation() {
  return window.location.pathname === "/admin" || window.location.pathname === "/admin/" || parseAdminTabFromHash() !== null;
}

const authClient = initAuth({ url: SUPABASE_URL, anonKey: SUPABASE_ANON_KEY, els, isAdminEmail: isOwnerAdminEmail });
userSync = createUserSync({
  url: SUPABASE_URL,
  anonKey: SUPABASE_ANON_KEY,
  authClient,
  storage: typeof localStorage !== "undefined" ? localStorage : null
});
userSync.subscribe(() => {
  if (activeShelfTab === "myShelf") renderCatalog();
  if (libraryState.detailBook) updateBookViewBookmark(libraryState.detailBook);
});
function getAuthUser() {
  if (!authClient) return null;
  if (typeof authClient.getUser === "function") return authClient.getUser();
  if (typeof authClient.getSession === "function") return authClient.getSession()?.user || null;
  return null;
}

function syncAdminEntryVisibility(session) {
  const ownerSignedIn = isOwnerAdminEmail(session?.user?.email);
  if (els.adminOpen) {
    els.adminOpen.hidden = !ownerSignedIn;
  }
  if (!ownerSignedIn) {
    setAdminPreviewingReader(false);
    return;
  }
  const onEpubStudio = window.location.hash === "#epub-studio" || window.location.hash === "#vip-epub";
  if (!isAdminPreviewingReader() && !onEpubStudio) {
    showAdminWorkspace({ tab: parseAdminTabFromHash() || "overview", updateHash: true, autoAuth: true });
  }
}

authClient?.subscribe((session) => {
  syncAdminEntryVisibility(session);
});

if (isAdminLocation() && !isOwnerAdminEmail(authClient?.getUser?.()?.email)) {
  showAdminWorkspace({ tab: parseAdminTabFromHash() || "overview", updateHash: false, autoAuth: true });
}

initializeLibrary();

function bindEvents() {
  window.addEventListener("hashchange", handleHashChange);
  window.addEventListener("load", () => setTimeout(alignHashedSection, 400));
  els.fileInput?.addEventListener("change", handleFile);
  els.libraryBrand?.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
  els.librarySearch?.addEventListener("input", debounce(resetCatalogPage, SEARCH_DEBOUNCE_MS));
  els.libraryGenre?.addEventListener("change", resetCatalogPage);
  els.viewAllBooks?.addEventListener("click", () => {
    activeShelfTab = "all";
    els.viewAllBooks?.classList.add("active");
    els.viewAllBooks?.setAttribute("aria-selected", "true");
    els.viewMyShelf?.classList.remove("active");
    els.viewMyShelf?.setAttribute("aria-selected", "false");
    resetCatalogPage();
  });
  els.viewMyShelf?.addEventListener("click", () => {
    activeShelfTab = "myShelf";
    els.viewMyShelf?.classList.add("active");
    els.viewMyShelf?.setAttribute("aria-selected", "true");
    els.viewAllBooks?.classList.remove("active");
    els.viewAllBooks?.setAttribute("aria-selected", "false");
    resetCatalogPage();
  });
  els.statusFilter?.addEventListener("change", resetCatalogPage);
  els.lengthFilter?.addEventListener("change", resetCatalogPage);
  els.sortOrder?.addEventListener("change", resetCatalogPage);
  els.bookViewBookmark?.addEventListener("click", () => {
    const book = libraryState.detailBook;
    if (book && userSync) {
      userSync.toggleBookmark(book.id);
      updateBookViewBookmark(book);
      if (activeShelfTab === "myShelf") resetCatalogPage();
    }
  });
  els.bookViewShare?.addEventListener("click", () => {
    const book = libraryState.detailBook;
    if (!book) return;
    shareContent({
      title: book.title,
      text: `Đọc truyện "${book.title}" (${book.genre || "Tiểu thuyết"}) của tác giả ${book.author || "Khuyết danh"} trên Trạm Chữ`,
      url: `${window.location.origin}/?book=${encodeURIComponent(book.id)}`
    }, showToast);
  });
  els.readerShareBtn?.addEventListener("click", () => {
    const chapterTitle = displayChapterTitle(state.currentIndex);
    shareContent({
      title: `${chapterTitle} — ${state.title}`,
      text: `Đang đọc "${chapterTitle}" trong bộ truyện "${state.title}" trên Trạm Chữ`,
      url: `${window.location.origin}/?book=${encodeURIComponent(state.bookId)}&ch=${state.currentIndex + 1}`
    }, showToast);
  });
  els.readerThemeSelect?.addEventListener("change", (event) => applyTheme(event.target.value));
  els.readerFontFamily?.addEventListener("change", (event) => applyFont(event.target.value));
  els.readerSpacingSelect?.addEventListener("change", updateReaderSettings);
  els.autoScrollBtn?.addEventListener("click", toggleAutoScroll);
  window.addEventListener("wheel", () => { if (isAutoScrolling) stopAutoScroll(); }, { passive: true });
  window.addEventListener("touchstart", (e) => {
    if (isAutoScrolling && !e.target.closest("#autoScrollBtn")) stopAutoScroll();
  }, { passive: true });
  els.adminOpen?.addEventListener("click", () => {
    setAdminPreviewingReader(false);
    showAdminWorkspace({ tab: "overview", updateHash: true, autoAuth: true });
  });
  els.navEpubStudioBtn?.addEventListener("click", () => showEpubStudioView());
  els.studioBackToLibrary?.addEventListener("click", showLibrary);
  els.featuredRead?.addEventListener("click", openFeaturedBook);
  document.getElementById("heroCtaRead")?.addEventListener("click", openFeaturedBook);
  document.getElementById("topbarSearch")?.addEventListener("click", () => {
    setTimeout(() => els.librarySearch?.focus(), 150);
  });
  els.supportQrOpen?.addEventListener("click", () => els.supportDialog?.showModal());
  els.supportQrClose?.addEventListener("click", () => els.supportDialog?.close());
  els.supportDialog?.addEventListener("click", (event) => {
    if (event.target === els.supportDialog) els.supportDialog?.close();
  });
  trackMobileBar();
  els.rankPrev?.addEventListener("click", () => scrollRail(-1));
  els.rankNext?.addEventListener("click", () => scrollRail(1));
  els.catalogPrevPage?.addEventListener("click", () => changeCatalogPage(libraryState.catalogPage - 1));
  els.catalogNextPage?.addEventListener("click", () => changeCatalogPage(libraryState.catalogPage + 1));
  els.continueReading?.addEventListener("click", resumeCachedBook);
  els.backToLibrary?.addEventListener("click", handleReaderBack);
  els.bookBackToLibrary?.addEventListener("click", showLibrary);
  els.bookThemeToggle?.addEventListener("click", toggleTheme);
  els.bookViewRead?.addEventListener("click", () => {
    const book = libraryState.detailBook;
    if (book) loadCatalogBook(book);
  });
  els.bookViewRestart?.addEventListener("click", () => {
    const book = libraryState.detailBook;
    if (book) loadCatalogBook(book, fallbackCoverForBook(book), { startAtFirstChapter: true });
  });
  els.bookViewChapterSearch?.addEventListener("input", (e) => {
    detailChaptersState.searchQuery = e.target.value.trim();
    const currentBook = libraryState.detailBook;
    if (currentBook) updateDetailChapterView(currentBook);
  });
  els.bookViewSortToggle?.addEventListener("click", () => {
    detailChaptersState.isAsc = !detailChaptersState.isAsc;
    if (els.bookViewSortLabel) els.bookViewSortLabel.textContent = detailChaptersState.isAsc ? "Cũ nhất" : "Mới nhất";
    const currentBook = libraryState.detailBook;
    if (currentBook) updateDetailChapterView(currentBook);
  });
  els.readerImportButton?.addEventListener("click", () => els.fileInput?.click());
  els.readerThemeToggle?.addEventListener("click", toggleTheme);
  els.prevChapter?.addEventListener("click", () => goToChapter(state.currentIndex - 1));
  els.nextChapter?.addEventListener("click", () => goToChapter(state.currentIndex + 1));
  els.bottomPrevChapter?.addEventListener("click", () => goToChapter(state.currentIndex - 1));
  els.bottomNextChapter?.addEventListener("click", () => goToChapter(state.currentIndex + 1));
  els.chapterJumpButton?.addEventListener("click", goToChapterFromPicker);
  els.chapterJumpInput?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    goToChapterFromPicker();
  });
  els.chapterList?.addEventListener("click", (event) => {
    const item = event.target.closest(".document-item");
    if (item) goToChapter(Number(item.dataset.index));
  });
  els.chapterList?.addEventListener("scroll", scheduleChapterWindowRender, { passive: true });
  els.globalSearch?.addEventListener("input", debounce(() => {
    renderChapterControls({ resetScroll: true });
  }, SEARCH_DEBOUNCE_MS));
  window.addEventListener("resize", debounce(() => {
    renderChapterControls({ ensureCurrent: true });
  }, 120));
  els.translateButton?.addEventListener("click", () => translateCurrentChapter(false));
  els.retranslateButton?.addEventListener("click", () => translateCurrentChapter(true));
  els.themeToggle?.addEventListener("click", toggleTheme);
  els.fontDecrease?.addEventListener("click", () => changeFontSize(-1));
  els.fontIncrease?.addEventListener("click", () => changeFontSize(1));
  els.widthPreset?.addEventListener("change", updateReaderSettings);
}

// JSZip (~95 KB) is only needed once a reader actually opens a book, and the
// admin bundle (~110 KB) only for the owner, so neither blocks the first paint.
let jszipPromise = null;

function loadJsZip() {
  if (window.JSZip) return Promise.resolve(window.JSZip);
  if (!jszipPromise) {
    jszipPromise = loadScript(JSZIP_URL)
      .then(() => {
        if (!window.JSZip) throw new Error("JSZip không khởi tạo được.");
        return window.JSZip;
      })
      .catch((error) => {
        jszipPromise = null;
        throw error;
      });
  }
  return jszipPromise;
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("Không tải được thư viện đọc EPUB."));
    document.head.appendChild(script);
  });
}

function bootstrapAdminPanel(options = {}) {
  if (els.adminOpen) els.adminOpen.disabled = true;
  if (els.navEpubStudioBtn) els.navEpubStudioBtn.disabled = true;
  return import(ADMIN_MODULE_URL)
    .then((module) => module.mountAdmin({
      authClient,
      onExitToReader: ({ markPreview = true } = {}) => exitAdminWorkspaceToReader({ markPreview }),
      onOpenEpubStudio: () => {
        if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = true;
        document.body.classList.remove("is-admin-workspace");
        showEpubStudioView({ updateHash: true });
      },
      onToggleTheme: () => toggleTheme(),
      ...options
    }))
    .catch((error) => {
      console.warn("Unable to load the admin bundle.", error);
    })
    .finally(() => {
      if (els.adminOpen) els.adminOpen.disabled = false;
      if (els.navEpubStudioBtn) els.navEpubStudioBtn.disabled = false;
    });
}

function showAdminWorkspace({ tab = "overview", updateHash = true, autoAuth = true } = {}) {
  updateContinueReading();
  if (ttsEngine) ttsEngine.stop();
  if (els.authDialog?.open) {
    try { els.authDialog.close(); } catch {}
  }
  if (isZenMode) {
    isZenMode = false;
    document.body.classList.remove("zen-mode");
    if (els.zenExitBtn) els.zenExitBtn.hidden = true;
    if (els.zenModeBtn) els.zenModeBtn.classList.remove("is-active");
  }
  if (els.libraryView) els.libraryView.hidden = true;
  if (els.bookView) els.bookView.hidden = true;
  if (els.readerView) els.readerView.hidden = true;
  if (els.epubStudioView) els.epubStudioView.hidden = true;
  if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = false;
  document.body.classList.add("is-admin-workspace");
  libraryState.detailBook = null;
  if (updateHash) {
    const targetHash = tab && tab !== "overview" ? `#admin/${encodeURIComponent(tab)}` : "#admin";
    if (window.location.hash !== targetHash) {
      history.replaceState(null, "", `${window.location.pathname}${targetHash}`);
    }
  }
  updatePageMeta({
    title: "Quản trị Hệ thống · Trạm Chữ",
    description: "Bảng điều khiển thống kê và quản trị hệ thống Trạm Chữ."
  });
  window.scrollTo({ top: 0 });
  bootstrapAdminPanel({ tab, autoAuth });
}

function exitAdminWorkspaceToReader({ markPreview = true } = {}) {
  if (markPreview && isOwnerAdminEmail(authClient?.getUser?.()?.email)) {
    setAdminPreviewingReader(true);
  } else if (!markPreview) {
    setAdminPreviewingReader(false);
  }
  if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = true;
  document.body.classList.remove("is-admin-workspace");
  if (els.adminOpen) {
    els.adminOpen.hidden = !isOwnerAdminEmail(authClient?.getUser?.()?.email);
  }
  if (window.location.pathname === "/admin" || window.location.pathname === "/admin/") {
    history.replaceState(null, "", "/#catalog");
  } else if (parseAdminTabFromHash() !== null) {
    history.replaceState(null, "", `${window.location.pathname}#catalog`);
  }
  showLibrary();
}

// Anonymous counters for the admin panel. Deliberately once per browser session
// (and once per book) rather than per pageview, so a visitor costs one or two
// function invocations instead of one per navigation.
function countVisit() {
  if (readSessionFlag(ANALYTICS_VISIT_KEY)) return;
  writeSessionFlag(ANALYTICS_VISIT_KEY, "1");
  sendBeacon({ type: "visit" });
}

function countBookOpened(bookId) {
  if (!bookId) return;
  const counted = new Set(String(readSessionFlag(ANALYTICS_READ_KEY) || "").split("|").filter(Boolean));
  if (counted.has(bookId)) return;
  counted.add(bookId);
  writeSessionFlag(ANALYTICS_READ_KEY, [...counted].slice(-40).join("|"));
  sendBeacon({ type: "read", bookId });
}

function sendBeacon(payload) {
  // Analytics is never allowed to affect reading: every path here swallows its
  // own errors and nothing awaits the result.
  if (SUPABASE_URL && SUPABASE_ANON_KEY) {
    fetch(`${SUPABASE_URL}/rest/v1/analytics_events`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal"
      },
      body: JSON.stringify([
        {
          event_type: payload.type,
          book_id: payload.bookId || null,
          session_id: analyticsSessionId()
        }
      ]),
      keepalive: true
    }).catch(() => {});
    return;
  }

  // No fallback: analytics is a nice-to-have and there is no server route to
  // post to. Without Supabase configured, page views simply are not counted.
}

// A random per-session value, kept only in sessionStorage. No IP, no user agent,
// nothing that identifies a person or survives the session.
function analyticsSessionId() {
  const key = "epubTranslator.analyticsSession";
  let id = readSessionFlag(key);
  if (!id) {
    id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    writeSessionFlag(key, id);
  }
  return id;
}

function readSessionFlag(key) {
  try {
    return sessionStorage.getItem(key);
  } catch (_error) {
    return null;
  }
}

function writeSessionFlag(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch (_error) {
    // Private-mode storage failures must not break the reader.
  }
}

function debounce(callback, delay) {
  let timeoutId = 0;
  return (...args) => {
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => callback(...args), delay);
  };
}

function initPreferences() {
  const theme = localStorage.getItem("epubTranslator.theme") || "dark";
  applyTheme(theme);

  const font = localStorage.getItem("epubTranslator.fontFamily") || "literata";
  applyFont(font);

  const spacing = localStorage.getItem("epubTranslator.readerSpacing") || "comfortable";
  if (els.readerSpacingSelect) els.readerSpacingSelect.value = spacing;

  localStorage.setItem(
    "epubTranslator.fontSize",
    localStorage.getItem("epubTranslator.fontSize") || "20"
  );
  if (els.widthPreset) els.widthPreset.value = localStorage.getItem("epubTranslator.widthPreset") || "comfortable";
  updateReaderSettings();
}

function applyTheme(theme) {
  document.body.classList.remove("dark", "theme-sepia", "theme-oled", "theme-forest", "theme-light");
  if (theme === "dark") {
    document.body.classList.add("dark");
  } else if (theme === "sepia") {
    document.body.classList.add("theme-sepia");
  } else if (theme === "oled") {
    document.body.classList.add("dark", "theme-oled");
  } else if (theme === "forest") {
    document.body.classList.add("dark", "theme-forest");
  } else if (theme === "light") {
    document.body.classList.add("theme-light");
  }
  if (els.themeLabel) els.themeLabel.textContent = theme === "dark" || theme === "oled" || theme === "forest" ? "Light" : "Dark";
  if (els.readerThemeSelect) els.readerThemeSelect.value = theme;
  localStorage.setItem("epubTranslator.theme", theme);
}

function applyFont(font) {
  const fontClasses = ["font-serif", "font-sans", "font-literata", "font-lora", "font-merriweather", "font-bevietnam", "font-inter"];
  fontClasses.forEach((cls) => document.body.classList.remove(cls));

  if (font === "literata") {
    document.body.classList.add("font-literata");
  } else if (font === "lora") {
    document.body.classList.add("font-lora");
  } else if (font === "merriweather") {
    document.body.classList.add("font-merriweather");
  } else if (font === "bevietnam") {
    document.body.classList.add("font-bevietnam");
  } else if (font === "inter") {
    document.body.classList.add("font-inter");
  } else if (font === "serif") {
    document.body.classList.add("font-serif");
  } else {
    document.body.classList.add("font-sans");
  }

  if (els.readerFontFamily) els.readerFontFamily.value = font;
  localStorage.setItem("epubTranslator.fontFamily", font);
}

function updateReaderSettings() {
  const fontSize = Number(localStorage.getItem("epubTranslator.fontSize") || "20");
  const widthMap = {
    compact: "680px",
    comfortable: "820px",
    wide: "1020px"
  };
  const spacingPreset = els.readerSpacingSelect?.value || localStorage.getItem("epubTranslator.readerSpacing") || "comfortable";

  const spacingConfig = {
    compact: { lineHeight: "1.8", parSpacing: "1.3em", letterSpacing: "0.01em" },
    comfortable: { lineHeight: "2.0", parSpacing: "1.85em", letterSpacing: "0.015em" },
    loose: { lineHeight: "2.25", parSpacing: "2.4em", letterSpacing: "0.02em" }
  };

  const currentSpacing = spacingConfig[spacingPreset] || spacingConfig.comfortable;

  document.documentElement.style.setProperty("--content-font-size", `${fontSize}px`);
  document.documentElement.style.setProperty("--document-width", widthMap[els.widthPreset?.value] || widthMap.comfortable);
  document.documentElement.style.setProperty("--reader-line-height", currentSpacing.lineHeight);
  document.documentElement.style.setProperty("--reader-par-spacing", currentSpacing.parSpacing);
  document.documentElement.style.setProperty("--reader-letter-spacing", currentSpacing.letterSpacing);

  if (els.fontSizeLabel) els.fontSizeLabel.textContent = `${fontSize}px`;
  if (els.widthPreset) localStorage.setItem("epubTranslator.widthPreset", els.widthPreset.value);
  if (els.readerSpacingSelect) localStorage.setItem("epubTranslator.readerSpacing", spacingPreset);
}

function changeFontSize(delta) {
  const current = Number(localStorage.getItem("epubTranslator.fontSize") || "20");
  const next = Math.min(28, Math.max(16, current + delta));
  localStorage.setItem("epubTranslator.fontSize", String(next));
  updateReaderSettings();
}

function toggleTheme() {
  const current = localStorage.getItem("epubTranslator.theme") || "dark";
  const next = current === "dark" ? "light" : "dark";
  applyTheme(next);
}

async function initializeLibrary() {
  countVisit();
  try {
    initSpotlight({
      books: libraryState.books,
      onReadBook: (book) => {
        loadCatalogBook(book, fallbackCoverForBook(book), { startAtFirstChapter: true });
      },
      onShowDetail: (book) => {
        showBookDetail(book);
      },
      onSelectGenre: (genre) => {
        if (els.libraryGenre) {
          els.libraryGenre.value = genre;
          resetCatalogPage();
          renderGenrePills();
          document.getElementById("catalog")?.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }
    });
  } catch (err) {
    console.warn("Spotlight initialization failed:", err);
  }
  await Promise.all([loadLibraryManifest(), loadRecentProgress()]);
  updateContinueReading();
  // Housekeeping never blocks the landing page.
  requestIdle(() => {
    deleteExpiredCachedBooks().catch((error) => console.warn("Unable to prune the EPUB cache.", error));
    migrateLegacyCache().catch((error) => console.warn("Unable to migrate the EPUB cache.", error));
  });
}

function requestIdle(callback) {
  if (typeof requestIdleCallback === "function") requestIdleCallback(callback, { timeout: 4000 });
  else setTimeout(callback, 1200);
}

async function loadLibraryManifest() {
  const cached = readCachedCatalogSnapshot();
  let appliedCachedHash = "";
  if (cached && (!cached.savedAt || Date.now() - cached.savedAt < 24 * 60 * 60 * 1000)) {
    try {
      appliedCachedHash = JSON.stringify(cached.books.map((b) => [b.id, b.translatedChapters, b.chapterCount, b.updatedAt]));
      await applyLibraryManifest({ site: cached.site || {}, books: cached.books });
    } catch {}
  }

  try {
    let manifest = await loadCatalogSnapshot();
    if (!manifest) {
      const response = await fetch("/library.json");
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      manifest = await response.json();
    }
    const freshHash = JSON.stringify((manifest.books || []).map((b) => [b.id, b.translatedChapters, b.chapterCount, b.updatedAt]));
    if (!appliedCachedHash || freshHash !== appliedCachedHash) {
      await applyLibraryManifest(manifest);
    }
  } catch (error) {
    if (appliedCachedHash) return;
    console.warn("Unable to load the source library.", error);
    els.catalogGrid.innerHTML = "";
    els.catalogEmpty.hidden = false;
    els.catalogPagination.hidden = true;
  }
}

const CATALOG_CACHE_KEY = "tramchu.catalogSnapshot.v1";

function readCachedCatalogSnapshot() {
  try {
    const raw = localStorage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.books) && parsed.books.length > 0) {
      return parsed;
    }
  } catch {}
  return null;
}

function writeCachedCatalogSnapshot(snapshot) {
  try {
    if (!snapshot || !Array.isArray(snapshot.books) || !snapshot.books.length) return;
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify({
      savedAt: Date.now(),
      site: snapshot.site || {},
      books: snapshot.books
    }));
  } catch {}
}

// The snapshot stores the same shape the manifest already uses. Using a stable
// URL on normal loads lets Cloudflare Edge Cache (s-maxage=300) serve it in
// ~40ms instead of triggering a cold 1.3s Google Drive round-trip every visit.
async function loadCatalogSnapshot({ forceFresh = false } = {}) {
  const urls = [];
  const bust = forceFresh ? `?t=${Date.now()}` : "";
  if (READER_CDN_ENABLED && shouldProxyReaderCdn()) urls.push(`/api/catalog${bust}`);
  else if (READER_CDN_ENABLED && CDN_BASE) urls.push(`${cdnUrl("catalog/latest.json")}${bust}`);
  if (!urls.some((url) => url.startsWith("/api/catalog"))) urls.push(`/api/catalog${bust}`);
  urls.push("/library.json");

  for (const u of urls) {
    try {
      const response = await fetch(u, forceFresh ? { cache: "no-store" } : undefined);
      if (!response.ok) continue;
      const text = await response.text();
      if (!text || !text.trim().startsWith("{")) continue;
      const snapshot = JSON.parse(text);
      if (snapshot && Array.isArray(snapshot.books) && snapshot.books.length > 0) {
        const normalized = { site: snapshot.site || {}, books: snapshot.books };
        writeCachedCatalogSnapshot(normalized);
        return normalized;
      }
    } catch (err) {
      console.warn(`Không đọc được catalog từ ${u}:`, err.message);
    }
  }
  return null;
}

async function applyLibraryManifest(manifest) {
  libraryState.site = manifest?.site && typeof manifest.site === "object" ? manifest.site : {};
  libraryState.books = Array.isArray(manifest?.books) ? manifest.books.filter(isValidLibraryBook) : [];
  applyLibrarySiteSettings();
  renderFeaturedBook();
  try {
    updateSpotlightBooks(libraryState.books);
  } catch (_) {}
  renderGenreOptions();
  renderGenrePills();
  renderRankRail();
  renderCatalog();
  // A shared link (#read/<id>/<ch>, ?book=<id>&ch=<n>, #book/<id>) resolves once the catalog has arrived.
  if (els.adminWorkspaceView && !els.adminWorkspaceView.hidden) return;
  const opened = await openFromUrl();
  if (!opened) alignHashedSection();
}

async function handleHashChange() {
  const adminTab = parseAdminTabFromHash();
  if (adminTab !== null) {
    showAdminWorkspace({ tab: adminTab, updateHash: false, autoAuth: true });
    return;
  }
  if (window.location.hash === "#epub-studio" || window.location.hash === "#vip-epub") {
    showEpubStudioView({ updateHash: false });
    return;
  }
  if (await openFromUrl()) return;
  if (els.epubStudioView && !els.epubStudioView.hidden && (window.location.hash === "#catalog" || window.location.hash === "" || window.location.hash === "#request" || window.location.hash === "#support")) {
    showLibrary();
    return;
  }
  if (!els.bookView.hidden) showLibrary();
  alignHashedSection();
}

function alignHashedSection() {
  if (!["#catalog", "#request", "#support"].includes(window.location.hash)) return;
  const align = () => {
    document.querySelector(window.location.hash)?.scrollIntoView({ block: "start" });
  };
  requestAnimationFrame(() => requestAnimationFrame(align));
  setTimeout(align, 300);
}

function renderFeaturedBook() {
  const sorted = [...libraryState.books].sort((a, b) =>
    Number(Boolean(b.featured)) - Number(Boolean(a.featured)) ||
    Number(Number(b.translatedChapters || 0) > 0) - Number(Number(a.translatedChapters || 0) > 0) ||
    Number(b.translatedChapters || 0) - Number(a.translatedChapters || 0) ||
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );
  const book = sorted.find((item) => Number(item.translatedChapters || 0) > 0 && item.cover) || sorted.find((item) => item.cover) || sorted[0] || null;
  libraryState.featuredBook = book;
  els.featuredStory.hidden = !book;
  els.featuredRead.disabled = !book;
  if (!book) return;

  const fallbackCover = fallbackCoverForBook(book);
  const backdrop = coverImageUrl(book.cover) || heroVariant(fallbackCover);
  if (els.featuredBackdrop.getAttribute("src") !== backdrop) els.featuredBackdrop.src = backdrop;
  els.featuredBackdrop.addEventListener("error", () => { els.featuredBackdrop.src = heroVariant(fallbackCover); }, { once: true });
  // The same artwork twice: blurred and bled across the panel as light, and sharp
  // as a poster. It is decorative - the heading and the button already name and
  // open the book - so it stays out of the accessibility tree and the tab order.
  if (els.featuredPoster) {
    const poster = coverImageUrl(book.cover) || fallbackCover;
    if (els.featuredPoster.getAttribute("src") !== poster) els.featuredPoster.src = poster;
    els.featuredPoster.addEventListener("error", () => { els.featuredPoster.src = fallbackCover; }, { once: true });
  }
  els.featuredGenre.textContent = book.genre || "Đề cử hôm nay";
  els.featuredStatus.textContent = book.status || "Có sẵn";
  els.featuredTitle.textContent = book.title;
  els.featuredDescription.textContent = book.description || "Mở truyện để xem mục lục và bắt đầu dịch theo chương.";
  els.featuredAuthor.textContent = book.author ? `Tác giả ${book.author}` : "Tác giả đang cập nhật";
  const featuredCh = Number(book.chapterCount || book.totalChapters || 0);
  els.featuredChapters.textContent = featuredCh > 0 ? `${featuredCh.toLocaleString("vi-VN")} chương` : "Đang cập nhật";
}

function openFeaturedBook() {
  const book = libraryState.featuredBook;
  if (book) loadCatalogBook(book, fallbackCoverForBook(book));
}

function updateFeaturedCard(book) {
  if (!book) return;
  libraryState.featuredBook = book;
  if (els.featuredStory) els.featuredStory.hidden = false;
  if (els.featuredRead) els.featuredRead.disabled = false;
  if (els.featuredGenre) els.featuredGenre.textContent = book.genre || "Đề cử vũ trụ 3D";
  if (els.featuredStatus) els.featuredStatus.textContent = book.status || "Có sẵn";
  if (els.featuredTitle) els.featuredTitle.textContent = book.title;
  if (els.featuredDescription) els.featuredDescription.textContent = book.description || "Mở truyện để xem mục lục và bắt đầu dịch theo chương.";
  if (els.featuredAuthor) els.featuredAuthor.textContent = book.author ? `Tác giả ${book.author}` : "Tác giả đang cập nhật";
  const featuredCh = Number(book.chapterCount || book.totalChapters || 0);
  if (els.featuredChapters) els.featuredChapters.textContent = featuredCh > 0 ? `${featuredCh.toLocaleString("vi-VN")} chương` : "Đang cập nhật";
}

window.addEventListener("library:refresh", (event) => {
  if (event.detail?.books) applyLibraryManifest(event.detail);
  else loadLibraryManifest();
});

function isValidLibraryBook(book) {
  if (!book || typeof book.id !== "string" || typeof book.title !== "string") return false;
  // A book is readable two ways: chapters on the CDN, addressed by revision, or a
  // legacy single EPUB URL. Requiring `epub` dropped every CDN book on the floor.
  return typeof book.epub === "string" || Number(book.revision) > 0;
}

function applyLibrarySiteSettings() {
  const name = BRAND_NAME;
  const tagline = libraryState.site.tagline || "Thư viện truyện dịch cá nhân";
  const email = libraryState.site.contactEmail || "support@tram-chu.online";
  els.libraryName.textContent = name;
  els.libraryTagline.textContent = tagline;
  els.contactEmail.textContent = email;
  els.contactLink.href = `mailto:${email}?subject=${encodeURIComponent("Yêu cầu thêm truyện vào thư viện")}`;
  els.bookCount.textContent = String(libraryState.books.length);
  els.genreCount.textContent = String(new Set(libraryState.books.map((book) => book.genre).filter(Boolean)).size);
}

function renderGenreOptions() {
  const selected = els.libraryGenre.value;
  const genres = Array.from(new Set(libraryState.books.map((book) => book.genre).filter(Boolean))).sort((a, b) =>
    a.localeCompare(b, "vi")
  );
  els.libraryGenre.innerHTML = '<option value="">Tất cả thể loại</option>';
  genres.forEach((genre) => {
    const option = document.createElement("option");
    option.value = genre;
    option.textContent = genre;
    els.libraryGenre.appendChild(option);
  });
  els.libraryGenre.value = genres.includes(selected) ? selected : "";
}

// Fades tiles in as they come into view, with a small stagger so a shelf builds
// rather than appearing all at once.
//
// Deliberately additive: the .reveal class is applied here, in script, so a page
// without JS never has hidden content waiting for an observer that will not run.
// Anyone who has asked for less motion gets the content immediately.
const revealObserver =
  typeof IntersectionObserver === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches
    ? new IntersectionObserver(
        (entries, observer) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            entry.target.classList.add("is-visible");
            // One-shot: re-animating on every scroll past is noise, not polish.
            observer.unobserve(entry.target);
          }
        },
        { rootMargin: "0px 0px -8% 0px", threshold: 0.06 }
      )
    : null;

function revealOnScroll(elements) {
  if (!revealObserver) return;
  const targets = [...elements];
  targets.forEach((element, index) => {
    element.classList.add("reveal");
    element.style.transitionDelay = `${Math.min(index, 8) * 45}ms`;
    revealObserver.observe(element);
  });
  // Insurance. A tile starts at opacity 0, so anything that stops the observer
  // from firing - a container that never intersects, a browser quirk - would
  // leave the shelf permanently blank. Animation is a nicety; showing the books
  // is not, so after a moment they are shown regardless.
  setTimeout(() => {
    for (const element of targets) element.classList.add("is-visible");
  }, 1600);
}

// The ranked rail. A shelf of equal tiles says nothing about what to read first,
// so the longest few get a horizontal strip of their own with the position set in
// big numerals beside the artwork.
// One item's width per click, so the arrows move the rail in the same steps the
// snap points use.
// The bottom bar shipped with "Thư viện" marked active in the markup, which is a
// lie the moment you scroll. This keeps the highlight on whichever section is
// actually in view. Cheap: one observer over four sections, no scroll handler.
function trackMobileBar() {
  const items = [...document.querySelectorAll(".mobile-bar-item")];
  if (!items.length || typeof IntersectionObserver !== "function") return;

  const byId = new Map();
  for (const item of items) {
    const id = (item.getAttribute("href") || "").replace("#", "");
    const section = id && document.getElementById(id);
    if (section) byId.set(section, item);
  }
  if (!byId.size) return;

  const observer = new IntersectionObserver(
    (entries) => {
      // The entry closest to filling the viewport wins, so passing through a
      // short section does not steal the highlight from a long one.
      const best = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
      if (!best) return;
      for (const item of items) item.classList.remove("is-active");
      byId.get(best.target)?.classList.add("is-active");
    },
    { threshold: [0.25, 0.5, 0.75] }
  );
  for (const section of byId.keys()) observer.observe(section);
}

function scrollRail(direction) {
  if (!els.rankRail) return;
  const first = els.rankRail.firstElementChild;
  const step = first ? first.getBoundingClientRect().width + 32 : 320;
  els.rankRail.scrollBy({ left: step * direction, behavior: "smooth" });
}

function renderRankRail() {
  if (!els.rankRail) return;
  const ranked = selectTranslationRanking(libraryState.books, 6);

  els.rankSection.hidden = ranked.length < 3;
  els.rankRail.innerHTML = "";
  if (ranked.length < 3) return;

  const champion = ranked[0];
  const contenders = ranked.slice(1);

  // 1. Champion Stage (Rank 1 - Bạch Kim Quán Quân)
  const championStage = document.createElement("article");
  championStage.className = "rank-champion-stage";
  championStage.setAttribute("aria-label", `Quán quân bảng vàng: ${champion.title}`);

  const champFallback = fallbackCoverForBook(champion);
  const champCover = coverImageUrl(champion.cover) || champFallback;
  const { total: champTotal, translated: champTrans, percent: champPercent } = translationProgress(champion);
  const champTheme = REALM_THEMES[champion.genre] || DEFAULT_THEME;
  const champExcerpt = formatExcerpt(champion);

  championStage.innerHTML = `
    <div class="champion-bg-watermark" aria-hidden="true">01</div>
    <div class="champion-display" role="button" tabindex="0" title="Bấm để xem chi tiết truyện">
      <div class="champion-book-perspective">
        <div class="champion-book-cover-wrap">
          <img class="champion-book-img" src="${champCover}" alt="Bìa truyện ${escapeHtml(champion.title)}" loading="eager" decoding="async" onerror="this.onerror=null;this.src='/library/covers/default-cover.webp';">
          <div class="champion-cover-sheen" aria-hidden="true"></div>
          <div class="champion-gold-badge">★ DẪN ĐẦU SỐ CHƯƠNG DỊCH</div>
        </div>
      </div>
    </div>
    <div class="champion-info">
      <div class="champion-badges">
        <span class="champion-rank-pill">HẠNG 01</span>
        <span class="champion-genre-tag" style="border-color:${champTheme.color}50; color:${champTheme.color}">${escapeHtml(champion.genre || "Tiểu thuyết")}</span>
        <span class="champion-status-pill">${champion.status || "Đang ra"}</span>
      </div>
      <h3 class="champion-title">${escapeHtml(champion.title)}</h3>
      <p class="champion-author">
        <svg class="icon icon-quill" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19l7-7 3 3-7 7-3-3z"></path><path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z"></path><path d="M2 2l7.586 7.586"></path><circle cx="11" cy="11" r="2"></circle></svg>
        <span>Chấp bút: <strong>${escapeHtml(champion.author || "Tác giả đang cập nhật")}</strong></span>
      </p>
      <blockquote class="champion-quote">${escapeHtml(champExcerpt)}</blockquote>
      <div class="champion-meta-row">
        <span class="champion-stat">
          <strong class="stat-num">${champTrans > 0 ? `${formatNumber(champTrans)}/${formatNumber(champTotal)}` : formatNumber(champTotal)}</strong>
          <span class="stat-label">${champTrans > 0 ? "Chương dịch" : "Chương"}</span>
        </span>
        ${champTrans > 0 && champTotal > 0 ? `
        <span class="champion-stat">
          <strong class="stat-num">${Math.round(champPercent)}%</strong>
          <span class="stat-label">Tiến độ dịch</span>
        </span>
        ` : ""}
      </div>
      <div class="champion-actions">
        <button type="button" class="champion-read-btn">
          <svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2Z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7Z"></path></svg>
          <span>Đọc bộ dẫn đầu</span>
        </button>
        <button type="button" class="champion-detail-btn">
          <span>Xem chi tiết</span>
        </button>
      </div>
    </div>
  `;

  championStage.querySelector(".champion-read-btn")?.addEventListener("click", () => {
    loadCatalogBook(champion, champFallback);
  });
  championStage.querySelector(".champion-detail-btn")?.addEventListener("click", () => {
    showBookDetail(champion);
  });
  championStage.querySelector(".champion-display")?.addEventListener("click", () => {
    showBookDetail(champion);
  });
  championStage.addEventListener("mouseenter", () => {
    setWorldAtmosphere(champion.genre);
  });
  championStage.addEventListener("mouseleave", () => {
    resetWorldAtmosphere();
  });

  // 2. Contenders Stack
  const contendersStack = document.createElement("div");
  contendersStack.className = "rank-contenders-stack";
  contendersStack.setAttribute("role", "list");

  const contendersHeader = document.createElement("div");
  contendersHeader.className = "contenders-stack-header";
  contendersHeader.innerHTML = `
    <span class="contenders-label">NHIỀU CHƯƠNG DỊCH NHẤT (#02 – #06)</span>
    <span class="contenders-hint">Bấm xem chi tiết</span>
  `;
  contendersStack.appendChild(contendersHeader);

  contenders.forEach((book, idx) => {
    const rankNum = idx + 2;
    const rankNumStr = String(rankNum).padStart(2, "0");
    const bookFallback = fallbackCoverForBook(book);
    const bookCover = coverImageUrl(book.cover) || bookFallback;
    const { total, translated: trans, percent } = translationProgress(book);
    const theme = REALM_THEMES[book.genre] || DEFAULT_THEME;

    const item = document.createElement("button");
    item.type = "button";
    item.className = `contender-row rank-pos-${rankNum}`;
    item.setAttribute("role", "listitem");
    item.setAttribute("aria-label", `Hạng ${rankNum}: ${book.title}`);

    const badgeModifier = rankNum === 2 ? "badge-silver" : (rankNum === 3 ? "badge-bronze" : "");

    item.innerHTML = `
      <div class="contender-rank-badge ${badgeModifier}">
        <span class="contender-rank-num">${rankNumStr}</span>
      </div>
      <div class="contender-thumb-wrap">
        <img class="contender-thumb-img" src="${bookCover}" alt="${escapeHtml(book.title)}" loading="eager" decoding="async" onerror="this.onerror=null;this.src='/library/covers/default-cover.webp';" />
      </div>
      <div class="contender-info">
        <div class="contender-meta">
          <span class="contender-genre" style="color:${theme.color}">${escapeHtml(book.genre || "Tiểu thuyết")}</span>
          <span class="contender-status">${formatNumber(trans)}/${formatNumber(total)} chương · ${Math.round(percent)}%</span>
        </div>
        <h4 class="contender-title">${escapeHtml(book.title)}</h4>
        <p class="contender-author">${escapeHtml(book.author || "Tác giả đang cập nhật")}</p>
      </div>
      <div class="contender-action-icon" aria-hidden="true">
        <svg class="icon" viewBox="0 0 24 24"><path d="m9 18 6-6-6-6"></path></svg>
      </div>
    `;

    item.addEventListener("click", () => {
      showBookDetail(book);
    });

    item.addEventListener("mouseenter", () => {
      setWorldAtmosphere(book.genre);
    });

    item.addEventListener("mouseleave", () => {
      resetWorldAtmosphere();
    });

    contendersStack.appendChild(item);
  });

  els.rankRail.append(championStage, contendersStack);
  revealOnScroll(els.rankRail.children);
}

// Pills instead of a <select>. A dropdown hides the genres until you ask; the
// whole point is that they are the first thing you see. The original select stays
// in the DOM as the single source of the current value so every existing filter
// path keeps working, but it is hidden from assistive tech and the tab order -
// these buttons are the real control.
function renderGenrePills() {
  if (!els.genrePills) return;
  const genres = [...new Set(libraryState.books.map((book) => book.genre).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, "vi")
  );
  els.genrePills.hidden = !genres.length;
  els.genrePills.innerHTML = "";
  const current = els.libraryGenre.value;
  for (const [value, label] of [["", "Tất cả"], ...genres.map((genre) => [genre, genre])]) {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "genre-pill";
    pill.textContent = label;
    pill.setAttribute("aria-pressed", String(value === current));
    pill.addEventListener("click", () => {
      els.libraryGenre.value = value;
      resetCatalogPage();
      renderGenrePills();
      document.getElementById("catalog")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    els.genrePills.appendChild(pill);
  }
}

function formatNumber(value) {
  return Number(value || 0).toLocaleString("vi-VN");
}

function getCatalogPageMetrics(totalBooks) {
  const FIRST_PAGE_SIZE = 11;
  const OTHER_PAGE_SIZE = 12;
  if (totalBooks <= FIRST_PAGE_SIZE) {
    return { totalPages: 1, start: 0, count: totalBooks };
  }
  const remaining = totalBooks - FIRST_PAGE_SIZE;
  const totalPages = 1 + Math.ceil(remaining / OTHER_PAGE_SIZE);
  const page = Math.min(Math.max(1, libraryState.catalogPage), totalPages);
  const start = page === 1 ? 0 : FIRST_PAGE_SIZE + (page - 2) * OTHER_PAGE_SIZE;
  const count = page === 1 ? FIRST_PAGE_SIZE : OTHER_PAGE_SIZE;
  return { totalPages, start, count };
}

function renderCatalog() {
  const books = getFilteredCatalogBooks();
  const { totalPages, start, count } = getCatalogPageMetrics(books.length);
  libraryState.catalogPage = Math.min(Math.max(1, libraryState.catalogPage), totalPages);
  const visibleBooks = books.slice(start, start + count);

  els.catalogGrid.innerHTML = "";
  visibleBooks.forEach((book, index) => els.catalogGrid.appendChild(createBookCard(book, start + index)));
  revealOnScroll(els.catalogGrid.children);
  els.catalogEmpty.hidden = books.length > 0;
  renderCatalogPagination(books.length, totalPages, start, visibleBooks.length);
}

function resetCatalogPage() {
  libraryState.catalogPage = 1;
  renderCatalog();
}

function changeCatalogPage(page) {
  const books = getFilteredCatalogBooks();
  const { totalPages } = getCatalogPageMetrics(books.length);
  const nextPage = Math.min(Math.max(1, page), totalPages);
  if (nextPage === libraryState.catalogPage) return;
  libraryState.catalogPage = nextPage;
  renderCatalog();
  document.getElementById("catalog").scrollIntoView({ behavior: "smooth", block: "start" });
}

function getFilteredCatalogBooks() {
  const query = normalizeSearch(els.librarySearch?.value || "");
  const genre = els.libraryGenre?.value || "";
  const status = els.statusFilter?.value || "";
  const length = els.lengthFilter?.value || "";
  const sort = els.sortOrder?.value || "latest";

  let list = libraryState.books;

  if (activeShelfTab === "myShelf") {
    list = list.filter((book) => userSync && userSync.isBookmarked(book.id));
  }

  list = list
    .filter((book) => !genre || book.genre === genre)
    .filter((book) => {
      if (!status) return true;
      const total = Number(book.chapterCount || book.totalChapters || book.total_chapters || 0);
      const translated = Number(book.translatedChapters || 0);
      const isBookFull = total > 0 && translated >= total;
      if (status === "Hoàn thành" || status === "Full") return isBookFull;
      if (status === "Đang cập nhật" || status === "Đang ra" || status === "Đang dịch") return !isBookFull && translated > 0;
      if (status === "Chờ dịch" || status === "Chưa dịch") return translated === 0;
      return (book.status || "Đang cập nhật") === status;
    })
    .filter((book) => {
      if (!length) return true;
      const count = Number(book.chapterCount || book.totalChapters || book.total_chapters || 0);
      if (length === "under500") return count < 500;
      if (length === "500to1000") return count >= 500 && count <= 1000;
      if (length === "over1000") return count > 1000;
      return true;
    })
    .filter((book) => !query || normalizeSearch(`${book.title} ${book.author || ""} ${book.genre || ""}`).includes(query));

  return list.sort((a, b) => {
    if (sort === "chaptersDesc") {
      const ca = Number(a.chapterCount || a.totalChapters || a.total_chapters || 0);
      const cb = Number(b.chapterCount || b.totalChapters || b.total_chapters || 0);
      return cb - ca;
    }
    if (sort === "titleAsc") {
      return String(a.title || "").localeCompare(String(b.title || ""), "vi");
    }
    if (sort === "translatedDesc") {
      const ta = Number(a.translatedChapters || 0);
      const tb = Number(b.translatedChapters || 0);
      if (ta !== tb) return tb - ta;
    }
    // Default ("latest"): Truyện mới nhất lên đầu tiên
    const timeA = new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
    const timeB = new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
    if (timeA !== timeB) return timeB - timeA;

    // So sánh ID số đối với truyện Fanqie (ID số lớn hơn = vừa được thêm mới hơn)
    const numA = BigInt(String(a.id || "").replace(/\D/g, "") || "0");
    const numB = BigInt(String(b.id || "").replace(/\D/g, "") || "0");
    if (numB > numA) return 1;
    if (numA > numB) return -1;
    return 0;
  });
}

function renderCatalogPagination(totalBooks, totalPages, start, visibleCount) {
  els.catalogPagination.hidden = totalBooks === 0;
  if (!totalBooks) return;

  els.catalogPaginationSummary.textContent = `${start + 1}–${start + visibleCount} / ${totalBooks} truyện`;
  els.catalogPrevPage.disabled = libraryState.catalogPage === 1;
  els.catalogNextPage.disabled = libraryState.catalogPage === totalPages;
  els.catalogPageNumbers.innerHTML = "";

  paginationItems(totalPages, libraryState.catalogPage).forEach((item) => {
    if (item === "ellipsis") {
      appendTextElement(els.catalogPageNumbers, "span", "pagination-ellipsis", "…");
      return;
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "pagination-page";
    button.textContent = String(item);
    button.setAttribute("aria-label", `Trang ${item}`);
    if (item === libraryState.catalogPage) {
      button.classList.add("active");
      button.setAttribute("aria-current", "page");
    }
    button.addEventListener("click", () => changeCatalogPage(item));
    els.catalogPageNumbers.appendChild(button);
  });
}

function paginationItems(totalPages, currentPage) {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1);
  const pages = Array.from(new Set([1, totalPages, currentPage - 1, currentPage, currentPage + 1]))
    .filter((page) => page >= 1 && page <= totalPages)
    .sort((a, b) => a - b);
  const items = [];
  pages.forEach((page, index) => {
    if (index && page - pages[index - 1] > 1) items.push("ellipsis");
    items.push(page);
  });
  return items;
}

function createBookCard(book, index = 0) {
  const article = document.createElement("article");
  article.className = "book-card";

  const isLead = (index === 0 && libraryState.catalogPage === 1);
  if (isLead) {
    article.classList.add("is-editorial-lead");
  }

  const coverButton = document.createElement("button");
  coverButton.type = "button";
  coverButton.className = "book-cover";
  const image = document.createElement("img");
  const fallbackCover = fallbackCoverForBook(book);
  image.alt = `Bìa truyện ${book.title}`;
  image.loading = "lazy";
  image.decoding = "async";
  image.width = 480;
  image.height = 720;
  image.onerror = function() {
    this.onerror = null;
    this.src = fallbackCover || "/library/covers/default-cover.webp";
  };
  image.src = coverImageUrl(book.cover) || fallbackCover;
  coverButton.appendChild(image);
  appendTextElement(coverButton, "span", "book-order", String(index + 1).padStart(2, "0"));

  if (isLead) {
    appendTextElement(coverButton, "span", "editorial-lead-badge", "★ ĐẦU KỆ TUYỂN CHỌN");
  }

  const coverAction = document.createElement("span");
  coverAction.className = "book-cover-action";
  coverAction.setAttribute("aria-hidden", "true");
  coverAction.innerHTML = '<svg class="icon" viewBox="0 0 24 24"><path d="m5 3 14 9-14 9V3Z"></path></svg>';
  coverButton.appendChild(coverAction);
  coverButton.setAttribute("aria-label", `Xem giới thiệu ${book.title}`);
  // The cover opens the preview; the explicit button below still reads directly.
  coverButton.addEventListener("click", () => showBookDetail(book));

  // A quiet progress hairline along the bottom of the cover. It reads at any
  // ratio (a 1% sliver still looks intentional, unlike a mostly-empty bar) and
  // uses the same accent gradient as the reader, tying the shelf to the reading
  // surface. Populated from the catalog totals computed just below.
  const coverProgress = document.createElement("span");
  coverProgress.className = "book-cover-progress";
  coverProgress.setAttribute("aria-hidden", "true");
  const coverProgressFill = document.createElement("span");
  coverProgress.appendChild(coverProgressFill);
  coverButton.appendChild(coverProgress);

  const body = document.createElement("div");
  body.className = "book-card-body";
  const meta = document.createElement("div");
  meta.className = "book-card-meta";
  const catalogBook = libraryState.books.find((b) => b.id === book.id) || book;
  const translated = Number(catalogBook.translatedChapters || book.translatedChapters || 0);
  const total = Number(catalogBook.chapterCount || book.chapterCount || catalogBook.totalChapters || book.totalChapters || 0);
  const isFull = total > 0 && translated >= total;
  let statusLabel = "Chờ dịch";
  let statusClass = "status-untranslated";
  if (isFull) {
    statusLabel = "Full";
    statusClass = "status-full";
  } else if (translated > 0) {
    statusLabel = "Đang dịch";
    statusClass = "status-ongoing";
  }
  appendTextElement(meta, "span", "genre-tag", book.genre || catalogBook.genre || "Chưa phân loại");
  appendTextElement(meta, "span", `book-status ${statusClass}`, statusLabel);
  const title = appendTextElement(body, "h3", "", book.title);
  const author = appendTextElement(body, "p", "book-author", book.author ? `Tác giả: ${book.author}` : "Tác giả chưa cập nhật");
  const description = appendTextElement(body, "p", "book-description", book.description || "Mở truyện để xem mục lục và bắt đầu dịch theo chương.");
  const footer = document.createElement("div");
  footer.className = "book-card-footer";
  if (total > 0 && translated > 0) {
    coverProgressFill.style.width = `${Math.max(2, Math.min(100, (translated / total) * 100))}%`;
  } else {
    coverProgress.remove();
  }
  if (translated > 0) {
    const badge = document.createElement("span");
    badge.className = "catalog-translate-badge";
    if (total > 0) {
      const rawPct = (translated / total) * 100;
      const pctLabel = rawPct >= 1 ? `${rawPct.toFixed(0)}%` : `${rawPct.toFixed(1)}%`;
      badge.innerHTML = `<svg class="icon" viewBox="0 0 24 24" style="width:12px;height:12px;display:inline"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg> Dịch ${translated}/${total} (${pctLabel})`;
    } else {
      badge.innerHTML = `<svg class="icon" viewBox="0 0 24 24" style="width:12px;height:12px;display:inline"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg> Đã dịch ${translated} ch`;
    }
    footer.appendChild(badge);
  } else {
    appendTextElement(footer, "span", "", total ? `${total} chương` : "EPUB");
  }
  const readButton = document.createElement("button");
  readButton.type = "button";
  readButton.className = "book-read-button";
  readButton.innerHTML = '<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2Z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7Z"></path></svg><span>Đọc ngay</span>';
  readButton.addEventListener("click", () => loadCatalogBook(book, fallbackCover));
  footer.appendChild(readButton);
  body.append(meta, title, author, description, footer);
  article.append(coverButton, body);

  // Living World Atmosphere Reaction on Hover
  article.setAttribute("data-genre", book.genre || "");
  article.addEventListener("mouseenter", () => {
    if (book.genre) setWorldAtmosphere(book.genre);
  });
  article.addEventListener("mouseleave", () => {
    resetWorldAtmosphere();
  });

  return article;
}

// The hero spans the viewport, the cards are ~300 px wide, so the bundled
// fallbacks ship in two sizes instead of one oversized file serving both.
function heroVariant(coverUrl) {
  return coverUrl.startsWith("/library/covers/") ? coverUrl.replace(/\.webp$/, "-hero.webp") : coverUrl;
}

function fallbackCoverForBook(book) {
  const seed = String(book?.id || book?.title || "tang-thu");
  const hash = Array.from(seed).reduce((value, character) => ((value * 31) + character.charCodeAt(0)) >>> 0, 0);
  return FALLBACK_BOOK_COVERS[hash % FALLBACK_BOOK_COVERS.length];
}

function appendTextElement(parent, tagName, className, value) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  element.textContent = value;
  parent.appendChild(element);
  return element;
}

function normalizeSearch(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function showEpubStudioView({ updateHash = true } = {}) {
  updateContinueReading();
  if (ttsEngine) ttsEngine.stop();
  if (isZenMode) {
    isZenMode = false;
    document.body.classList.remove("zen-mode");
    if (els.zenExitBtn) els.zenExitBtn.hidden = true;
    if (els.zenModeBtn) els.zenModeBtn.classList.remove("is-active");
  }
  if (els.libraryView) els.libraryView.hidden = true;
  if (els.bookView) els.bookView.hidden = true;
  if (els.readerView) els.readerView.hidden = true;
  if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = true;
  document.body.classList.remove("is-admin-workspace");
  if (els.epubStudioView) els.epubStudioView.hidden = false;
  libraryState.detailBook = null;
  if (updateHash) {
    history.replaceState(null, "", `${window.location.pathname}#epub-studio`);
  }
  updatePageMeta({
    title: "VIP Dịch EPUB Cá Nhân · Trạm Chữ",
    description: "Công cụ đọc & dịch EPUB tức thời bằng Gemini AI dành cho Quản trị viên Trạm Chữ."
  });
  window.scrollTo({ top: 0 });
  bootstrapAdminPanel({ view: "epubStudio" });
}

function showReader() {
  if (els.libraryView) els.libraryView.hidden = true;
  if (els.bookView) els.bookView.hidden = true;
  if (els.epubStudioView) els.epubStudioView.hidden = true;
  if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = true;
  document.body.classList.remove("is-admin-workspace");
  if (els.readerView) els.readerView.hidden = false;
  window.scrollTo({ top: 0 });
  requestAnimationFrame(() => renderChapterControls({ ensureCurrent: true }));
}

function handleReaderBack() {
  if (state.bookId) {
    const cleanId = cleanBookId(state.bookId);
    const book = libraryState.books.find((item) => cleanBookId(item.id) === cleanId || item.id === state.bookId);
    if (book) {
      showBookDetail(book);
      return;
    }
  }
  showLibrary();
}

function showLibrary() {
  updateContinueReading();
  if (ttsEngine) ttsEngine.stop();
  if (isZenMode) {
    isZenMode = false;
    document.body.classList.remove("zen-mode");
    if (els.zenExitBtn) els.zenExitBtn.hidden = true;
    if (els.zenModeBtn) els.zenModeBtn.classList.remove("is-active");
  }
  if (els.readerView) els.readerView.hidden = true;
  if (els.bookView) els.bookView.hidden = true;
  if (els.epubStudioView) els.epubStudioView.hidden = true;
  if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = true;
  document.body.classList.remove("is-admin-workspace");
  if (els.libraryView) els.libraryView.hidden = false;
  libraryState.detailBook = null;
  updatePageMeta();
  if (window.location.hash.startsWith("#book/") || window.location.hash.startsWith("#read/") || window.location.hash.startsWith("#admin") || window.location.hash === "#epub-studio" || window.location.hash === "#vip-epub") {
    history.replaceState(null, "", `${window.location.pathname}#catalog`);
  }
  window.scrollTo({ top: 0 });
}

function showToast(message, duration = 2500) {
  let toast = document.getElementById("appToast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "appToast";
    toast.className = "app-toast";
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.add("visible");
  clearTimeout(toast._timeout);
  toast._timeout = setTimeout(() => {
    toast.classList.remove("visible");
  }, duration);
}

// A preview step between the catalog and the reader: everything here comes from
// the catalog manifest, so no EPUB is downloaded until the reader asks for it.
async function showBookDetail(book, { updateHash = true } = {}) {
  libraryState.detailBook = book;
  if (els.libraryView) els.libraryView.hidden = true;
  if (els.readerView) els.readerView.hidden = true;
  if (els.epubStudioView) els.epubStudioView.hidden = true;
  if (els.adminWorkspaceView) els.adminWorkspaceView.hidden = true;
  document.body.classList.remove("is-admin-workspace");
  if (els.bookView) els.bookView.hidden = false;
  if (updateHash) history.replaceState(null, "", `${window.location.pathname}#book/${encodeURIComponent(book.id)}`);
  
  const fallbackCover = fallbackCoverForBook(book);
  const cover = book.cover || fallbackCover;
  const fullCoverUrl = coverImageUrl(cover);
  const bookSlugParam = getBookSlugParam(book);
  updatePageMeta({
    title: book.title,
    description: book.description,
    image: fullCoverUrl,
    url: `${window.location.origin}/?book=${encodeURIComponent(bookSlugParam)}`,
    book
  });
  window.scrollTo({ top: 0 });

  els.bookViewCover.onerror = function() {
    this.onerror = null;
    this.src = fallbackCover || "/library/covers/default-cover.webp";
  };
  els.bookViewCover.src = coverImageUrl(cover) || fallbackCover;
  els.bookViewCover.alt = `Bìa truyện ${book.title}`;
  els.bookViewBackdrop.onerror = function() {
    this.onerror = null;
    this.src = heroVariant(fallbackCover);
  };
  els.bookViewBackdrop.src = coverImageUrl(book.cover) || heroVariant(fallbackCover);
  els.bookViewGenre.textContent = book.genre || "Chưa phân loại";
  const catalogBook = libraryState.books.find((b) => b.id === book.id) || book;
  const totalCh = Number(catalogBook.chapterCount || catalogBook.totalChapters || book.chapterCount || book.totalChapters || 0);
  const transCh = Number(catalogBook.translatedChapters || book.translatedChapters || 0);
  const isFullDetail = totalCh > 0 && transCh >= totalCh;
  let statusDetailText = "Chưa dịch (Chờ dịch)";
  let statusDetailClass = "status-untranslated";
  if (isFullDetail) {
    statusDetailText = "Đã dịch Full (100%)";
    statusDetailClass = "status-full";
  } else if (transCh > 0) {
    statusDetailText = `Đang dịch (${transCh}/${totalCh} chương)`;
    statusDetailClass = "status-ongoing";
  }
  els.bookViewStatus.textContent = statusDetailText;
  els.bookViewStatus.className = `book-status ${statusDetailClass}`;
  els.bookViewTitle.textContent = book.title;
  els.bookViewAuthor.textContent = book.author ? `Tác giả: ${book.author}` : "Tác giả chưa cập nhật";
  els.bookViewChapters.textContent = totalCh > 0 ? `${totalCh.toLocaleString("vi-VN")} chương` : "Đang cập nhật";

  let transPctStr = "0%";
  let fillWidthPct = 0;
  if (totalCh > 0 && transCh > 0) {
    const rawPct = (transCh / totalCh) * 100;
    if (rawPct >= 100 || transCh >= totalCh) {
      transPctStr = "100%";
      fillWidthPct = 100;
    } else if (rawPct >= 1) {
      transPctStr = `${rawPct.toFixed(1)}%`;
      fillWidthPct = rawPct;
    } else {
      transPctStr = `${rawPct.toFixed(2)}%`;
      fillWidthPct = Math.max(3.5, rawPct);
    }
  }

  if (els.bookViewTranslateProgress) {
    if (isFullDetail) {
      els.bookViewTranslateProgress.textContent = `${totalCh.toLocaleString("vi-VN")} / ${totalCh.toLocaleString("vi-VN")} chương (Hoàn tất)`;
    } else if (transCh > 0) {
      els.bookViewTranslateProgress.textContent = `${transCh.toLocaleString("vi-VN")} / ${totalCh.toLocaleString("vi-VN")} chương`;
    } else {
      els.bookViewTranslateProgress.textContent = "Chưa có bản dịch";
    }
  }
  if (els.bookViewTranslatePercent) {
    els.bookViewTranslatePercent.textContent = transPctStr;
  }
  if (els.bookViewTranslateFill) {
    els.bookViewTranslateFill.style.width = `${fillWidthPct}%`;
  }
  if (els.bookViewTranslateState) {
    const pendingChapters = Math.max(0, totalCh - transCh);
    els.bookViewTranslateState.textContent = pendingChapters === 0 && totalCh > 0
      ? "Bản dịch tiếng Việt đã hoàn tất đủ theo danh sách chương hiện có."
      : transCh > 0
        ? `Đang cập nhật tự động, còn khoảng ${pendingChapters.toLocaleString("vi-VN")} chương.`
        : "Truyện đang nằm trong hàng đợi dịch tự động.";
  }

  const finalDescription = book.description || catalogBook.description || "";
  renderBookDescription(finalDescription);
  if (!finalDescription && READER_CDN_ENABLED) {
    fetchBookIndex(cleanBookId(book.id)).then((idx) => {
      if (idx?.description && libraryState.detailBook?.id === book.id) {
        renderBookDescription(idx.description);
      }
    }).catch(() => {});
  }
  renderRelatedBooks(book);
  updateBookViewBookmark(book);

  els.bookViewProgress.textContent = "Đang kiểm tra...";
  els.bookViewReadLabel.textContent = "Đọc từ đầu";
  els.bookViewRestart.hidden = true;

  const progress = await findProgressForBook(book);
  if (libraryState.detailBook !== book) return;
  if (progress?.chapterCount && Number(progress.currentIndex) >= 0) {
    const index = Math.min(Number(progress.currentIndex) || 0, progress.chapterCount - 1);
    const storyNumMatch = progress.chapterTitle?.match(/Chương\s*(\d+)/i);
    const storyNum = progress.storyNumber || (storyNumMatch ? parseInt(storyNumMatch[1], 10) : (index + 1));
    const totalChapters = progress.totalStoryChapters || (progress.chapterCount > 3 ? progress.chapterCount - 3 : progress.chapterCount);
    els.bookViewProgress.textContent = `${progress.chapterTitle || `Chương ${storyNum}`} · ${storyNum}/${totalChapters}`;
    els.bookViewReadLabel.textContent = `Đọc tiếp chương ${storyNum}`;
    els.bookViewRestart.hidden = false;
  } else {
    els.bookViewProgress.textContent = "Chưa đọc";
    els.bookViewReadLabel.textContent = "Đọc từ đầu";
    els.bookViewRestart.hidden = true;
  }
  renderDetailChapters(book);
}

// The catalog description is plain text from Gemini, so paragraphs are rebuilt
// with textContent rather than innerHTML.
function renderBookDescription(description) {
  const paragraphs = String(description || "").split(/\n{2,}|\n/).map((line) => line.trim()).filter(Boolean);
  if (!paragraphs.length) {
    els.bookViewDescription.replaceChildren();
    appendTextElement(els.bookViewDescription, "p", "book-view-empty", "Truyện này chưa có phần giới thiệu.");
    return;
  }
  const fragment = document.createDocumentFragment();
  paragraphs.forEach((line) => appendTextElement(fragment, "p", "", line));
  els.bookViewDescription.replaceChildren(fragment);
}

function renderRelatedBooks(book) {
  const related = libraryState.books
    .filter((item) => item.id !== book.id && item.genre && item.genre === book.genre)
    .slice(0, 6);

  const fragment = document.createDocumentFragment();
  related.forEach((item) => {
    const fallbackCover = fallbackCoverForBook(item);
    const entry = document.createElement("button");
    entry.type = "button";
    entry.className = "book-view-related-item";
    const image = document.createElement("img");
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.width = 480;
    image.height = 720;
    image.onerror = function() {
      this.onerror = null;
      this.src = fallbackCover || "/library/covers/default-cover.webp";
    };
    image.src = coverImageUrl(item.cover) || fallbackCover;
    const body = document.createElement("div");
    appendTextElement(body, "strong", "", item.title);
    appendTextElement(body, "span", "", item.author ? `Tác giả: ${item.author}` : "Khuyết danh");
    entry.appendChild(image);
    entry.appendChild(body);
    entry.addEventListener("click", () => showBookDetail(item));
    fragment.appendChild(entry);
  });

  els.bookViewRelated.replaceChildren(fragment);
  els.bookViewRelatedEmpty.hidden = related.length > 0;
}

const detailChaptersState = {
  bookId: null,
  chapters: [],
  filtered: [],
  selectedRange: 0,
  isAsc: true,
  searchQuery: "",
  pageSize: 50
};

async function renderDetailChapters(book) {
  if (!els.bookViewChapterList) return;
  const cleanId = cleanBookId(typeof book === "object" ? book.id : book);
  detailChaptersState.bookId = cleanId;
  detailChaptersState.selectedRange = 0;
  detailChaptersState.searchQuery = "";
  if (els.bookViewChapterSearch) els.bookViewChapterSearch.value = "";

  els.bookViewChapterList.innerHTML = `<div class="book-view-chapters-loading">Đang tải danh sách chương...</div>`;
  if (els.bookViewChaptersBadge) els.bookViewChaptersBadge.textContent = "Đang nạp...";
  if (els.bookViewChapterRanges) els.bookViewChapterRanges.innerHTML = "";

  try {
    const index = await fetchBookIndex(cleanId);
    if (!index || !Array.isArray(index.chapters) || !index.chapters.length || detailChaptersState.bookId !== cleanId) {
      if (els.bookViewChapterList) els.bookViewChapterList.innerHTML = `<div class="book-view-chapters-empty">Chưa có danh sách chương.</div>`;
      if (els.bookViewChaptersBadge) els.bookViewChaptersBadge.textContent = "0 chương";
      return;
    }

    const totalChapters = index.chapters.length;
    const isChTranslated = (ch) => {
      if (ch.translationStatus === "completed") return true;
      if (ch.status === "completed") {
        if (ch.translationStatus === "pending") return false;
        if (ch.provider === "crawler-convert" || ch.provider === "hachimi") return false;
        return Boolean(ch.provider || ch.translatedText || ch.words);
      }
      return false;
    };

    const actualCompletedCount = index.chapters.filter(isChTranslated).length;
    // If index.translatedChapters is recorded, cross-check: if actualCompletedCount is 0, it's a phantom count and must be 0
    let transCount = actualCompletedCount;
    if (typeof index.translatedChapters === "number") {
      transCount = actualCompletedCount > 0 ? index.translatedChapters : 0;
    }

    if (els.bookViewChaptersBadge) {
      els.bookViewChaptersBadge.textContent = transCount > 0
        ? `${transCount.toLocaleString("vi-VN")} / ${totalChapters.toLocaleString("vi-VN")} đã dịch`
        : `0 / ${totalChapters.toLocaleString("vi-VN")} đã dịch`;
    }

    detailChaptersState.chapters = index.chapters.map((ch, idx) => {
      const isDone = transCount > 0 && isChTranslated(ch);
      return {
        index: idx,
        n: ch.n,
        title: ch.title || `Chương ${ch.n}`,
        status: isDone ? "completed" : "pending"
      };
    });

    updateDetailChapterView(book);
  } catch (e) {
    if (els.bookViewChapterList) els.bookViewChapterList.innerHTML = `<div class="book-view-chapters-empty">Không thể tải mục lục chương.</div>`;
  }
}

function updateDetailChapterView(book) {
  let list = [...detailChaptersState.chapters];
  if (!detailChaptersState.isAsc) {
    list.reverse();
  }

  if (detailChaptersState.searchQuery) {
    const q = detailChaptersState.searchQuery.toLowerCase();
    list = list.filter((item) => item.title.toLowerCase().includes(q) || String(item.n).includes(q));
    if (els.bookViewChapterRanges) els.bookViewChapterRanges.hidden = true;
  } else {
    if (els.bookViewChapterRanges) {
      els.bookViewChapterRanges.hidden = false;
      renderDetailChapterRanges(list.length);
    }
    const start = detailChaptersState.selectedRange * detailChaptersState.pageSize;
    list = list.slice(start, start + detailChaptersState.pageSize);
  }

  detailChaptersState.filtered = list;
  renderDetailChapterGrid(list, book);
}

function renderDetailChapterRanges(total) {
  if (!els.bookViewChapterRanges) return;
  const numRanges = Math.ceil(total / detailChaptersState.pageSize);
  if (numRanges <= 1) {
    els.bookViewChapterRanges.innerHTML = "";
    return;
  }

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < numRanges; i++) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `book-view-range-btn ${i === detailChaptersState.selectedRange ? "active" : ""}`;
    const startCh = i * detailChaptersState.pageSize + 1;
    const endCh = Math.min((i + 1) * detailChaptersState.pageSize, total);
    btn.textContent = `${startCh} - ${endCh}`;
    btn.addEventListener("click", () => {
      detailChaptersState.selectedRange = i;
      const currentBook = libraryState.detailBook;
      if (currentBook) updateDetailChapterView(currentBook);
    });
    fragment.appendChild(btn);
  }
  els.bookViewChapterRanges.replaceChildren(fragment);
}

function renderDetailChapterGrid(items, book) {
  if (!els.bookViewChapterList) return;
  if (!items.length) {
    els.bookViewChapterList.innerHTML = `<div class="book-view-chapters-empty">Không tìm thấy chương phù hợp.</div>`;
    return;
  }

  const fragment = document.createDocumentFragment();
  const fallbackCover = fallbackCoverForBook(book);

  items.forEach((ch) => {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "book-view-chapter-item";

    const isDone = ch.status === "completed";
    const statusText = isDone ? "Đã dịch" : "Chờ dịch";
    const statusClass = isDone ? "translated" : "pending";

    const titleSpan = document.createElement("span");
    titleSpan.className = "ch-title";
    titleSpan.title = ch.title;
    titleSpan.textContent = ch.title;

    const tagSpan = document.createElement("span");
    tagSpan.className = `ch-tag ${statusClass}`;
    tagSpan.textContent = statusText;

    card.appendChild(titleSpan);
    card.appendChild(tagSpan);

    card.addEventListener("click", () => {
      loadCatalogBook(book, fallbackCover, { targetChapterIndex: ch.index });
    });

    fragment.appendChild(card);
  });

  els.bookViewChapterList.replaceChildren(fragment);
}

function updateBookViewBookmark(book) {
  if (!els.bookViewBookmark || !book) return;
  const bookmarked = userSync && userSync.isBookmarked(book.id);
  els.bookViewBookmark.classList.toggle("is-bookmarked", Boolean(bookmarked));
  if (els.bookViewBookmarkLabel) {
    els.bookViewBookmarkLabel.textContent = bookmarked ? "Đã lưu vào tủ" : "Lưu vào tủ truyện";
  }
}

async function openFromUrl() {
  if (isAdminLocation()) {
    showAdminWorkspace({ tab: parseAdminTabFromHash() || "overview", updateHash: false, autoAuth: true });
    return true;
  }
  if (window.location.hash === "#epub-studio" || window.location.hash === "#vip-epub") {
    showEpubStudioView({ updateHash: false });
    return true;
  }

  function findBookById(rawId) {
    if (!rawId) return null;
    const cleanId = cleanBookId(rawId);
    return libraryState.books.find((item) => cleanBookId(item.id) === cleanId || item.id === rawId);
  }

  // 1. Check Hash: #read/<bookId>/<chapterNumber>?p=<par> or #book/<bookId>/<chapterNumber>?p=<par>
  const rawHash = window.location.hash;
  const hashWithoutQuery = rawHash.split("?")[0];
  const hashQuery = rawHash.includes("?") ? rawHash.slice(rawHash.indexOf("?") + 1) : "";
  const hashParams = new URLSearchParams(hashQuery);

  const readMatch = hashWithoutQuery.match(/^#(?:read|book)\/([^/]+)(?:\/(\d+))?$/);
  if (readMatch && (readMatch[2] || hashWithoutQuery.startsWith("#read/"))) {
    const bookId = decodeURIComponent(readMatch[1]);
    const chNum = Number(readMatch[2]) || null;
    const parParam = hashParams.get("p") ?? hashParams.get("par") ?? hashParams.get("paragraph");
    const targetPar = parParam !== null && parParam !== "" ? Number(parParam) : null;
    if (Number.isFinite(targetPar) && targetPar >= 0) {
      pendingTargetParagraph = targetPar;
    }
    const catalogBook = findBookById(bookId);
    if (catalogBook) {
      const cover = catalogBook.cover || fallbackCoverForBook(catalogBook);
      showReader();
      const opened = READER_CDN_ENABLED ? await openBookFromCdn(catalogBook, cover, { startAtFirstChapter: false }) : false;
      if (opened) {
        if (chNum !== null) goToChapter(Math.max(0, chNum - 1));
        return true;
      }
      await loadCatalogBook(catalogBook, cover);
      if (chNum !== null) goToChapter(Math.max(0, chNum - 1));
      return true;
    }
  }

  // 2. Check Query Params: ?book=<id>&ch=<n>&p=<par>
  const urlParams = new URLSearchParams(window.location.search);
  const paramBook = urlParams.get("book");
  if (paramBook) {
    const chNum = Number(urlParams.get("chapter") || urlParams.get("ch")) || 1;
    const parParam = urlParams.get("p") ?? urlParams.get("par") ?? urlParams.get("paragraph");
    const targetPar = parParam !== null && parParam !== "" ? Number(parParam) : null;
    if (Number.isFinite(targetPar) && targetPar >= 0) {
      pendingTargetParagraph = targetPar;
    }
    const catalogBook = findBookById(paramBook);
    if (catalogBook) {
      const cover = catalogBook.cover || fallbackCoverForBook(catalogBook);
      showReader();
      const opened = READER_CDN_ENABLED ? await openBookFromCdn(catalogBook, cover, { startAtFirstChapter: false }) : false;
      if (opened) {
        goToChapter(Math.max(0, chNum - 1));
        return true;
      }
      await loadCatalogBook(catalogBook, cover);
      goToChapter(Math.max(0, chNum - 1));
      return true;
    }
  }

  const searchQuery = urlParams.get("q") || urlParams.get("search");
  if (searchQuery && els.librarySearch) {
    els.librarySearch.value = searchQuery;
    resetCatalogPage();
    document.getElementById("catalog")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // 3. Check Book Detail: #book/<id>
  return openDetailFromHash();
}

function openDetailFromHash() {
  const match = window.location.hash.match(/^#book\/([^?]+)/);
  if (!match) return false;
  const id = decodeURIComponent(match[1]);
  const cleanId = cleanBookId(id);
  const book = libraryState.books.find((item) => cleanBookId(item.id) === cleanId || item.id === id);
  if (!book) return false;
  showBookDetail(book, { updateHash: false });
  return true;
}

async function resumeCachedBook() {
  const progress = libraryState.recentProgress;
  if (!state.chapters.length && progress) {
    showReader();
    setBusy(`Đang mở ${progress.title || "truyện đã lưu"}...`);
    try {
      // CDN books have bookId like "cdn:fanqie-xxx:rN" or "library:fanqie-xxx:..."
      const isCdnBook = progress.id && (progress.id.startsWith("cdn:") || progress.id.startsWith("library:"));
      if (isCdnBook) {
        // Extract the real book ID from the progress key
        const parts = progress.id.split(":");
        const realBookId = parts[1] || "";
        const catalogBook = libraryState.books.find((b) => b.id === realBookId);
        if (catalogBook) {
          const cover = catalogBook.cover || fallbackCoverForBook(catalogBook);
          const opened = READER_CDN_ENABLED
            ? await openBookFromCdn(catalogBook, cover, { startAtFirstChapter: false })
            : false;
          if (opened) {
            goToChapter(progress.currentIndex || 0);
            return;
          }
          // Fall through to legacy EPUB if CDN open failed
          await loadCatalogBook(catalogBook, cover);
          return;
        }
        // Book not in catalog anymore — try cached EPUB as last resort
      }

      const cachedBook = await readCachedBook(progress.id);
      if (!cachedBook) throw new Error("Bản lưu trên thiết bị đã hết hạn.");
      await openCachedBook(cachedBook, progress.currentIndex || 0);
    } catch (error) {
      resetReader(`Không thể mở bản đã lưu: ${error.message}`);
    }
    return;
  }
  if (state.chapters.length) showReader();
}

function updateContinueReading() {
  const progress = libraryState.recentProgress;
  if (!progress || !progress.chapterCount) {
    els.continueSection.hidden = true;
    return;
  }
  const index = Math.min(Number(progress.currentIndex) || 0, progress.chapterCount - 1);
  const storyNumMatch = progress.chapterTitle?.match(/Chương\s*(\d+)/i);
  const storyNum = progress.storyNumber || (storyNumMatch ? parseInt(storyNumMatch[1], 10) : (index + 1));
  const totalChapters = progress.totalStoryChapters || (progress.chapterCount > 3 ? progress.chapterCount - 3 : progress.chapterCount);
  els.continueTitle.textContent = progress.title || progress.fileName || "EPUB gần đây";
  els.continueMeta.textContent = `${progress.chapterTitle || `Chương ${storyNum}`} · ${storyNum}/${totalChapters}`;
  els.continueSection.hidden = false;
}

function triggerBookOpeningTransition(book, coverUrl, onComplete) {
  if (typeof window === "undefined" || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
    onComplete();
    return;
  }

  const existing = document.querySelector(".book-opening-portal");
  if (existing) existing.remove();

  const portal = document.createElement("div");
  portal.className = "book-opening-portal";
  portal.setAttribute("aria-hidden", "true");

  const title = book?.title || "Trạm Chữ";
  const author = book?.author || "Tác phẩm tuyển chọn";
  const cover = coverUrl || "/library/covers/misty-pagoda.webp";

  portal.innerHTML = `
    <div class="opening-stage">
      <div class="opening-book">
        <div class="opening-cover">
          <img src="${cover}" alt="" class="opening-cover-img" />
          <div class="opening-spine"></div>
          <div class="opening-sheen"></div>
        </div>
        <div class="opening-page">
          <div class="opening-parchment">
            <span class="opening-brand">TRẠM CHỮ • KHAI MỞ VŨ TRỤ</span>
            <h2 class="opening-title">${escapeHtml(title)}</h2>
            <p class="opening-author">${escapeHtml(author)}</p>
            <div class="opening-line-divider"></div>
            <div class="opening-text-mock">
              <div class="mock-line"></div>
              <div class="mock-line"></div>
              <div class="mock-line"></div>
              <div class="mock-line short"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.appendChild(portal);

  requestAnimationFrame(() => {
    portal.classList.add("is-active");
  });

  setTimeout(() => {
    onComplete();
    portal.classList.add("is-fading");
    setTimeout(() => {
      portal.remove();
    }, 280);
  }, 360);
}

async function loadCatalogBook(book, assignedFallbackCover = fallbackCoverForBook(book), { startAtFirstChapter = false, targetChapterIndex = null } = {}) {
  if (!book) return;
  const cleanId = cleanBookId(typeof book === "object" ? book.id : book);
  const cover = coverImageUrl((typeof book === "object" ? book.cover : null) || assignedFallbackCover) || assignedFallbackCover;

  triggerBookOpeningTransition(book, cover, () => {
    showReader();
    setBusy(`Đang tải ${book.title || "truyện"}...`);
    els.bookTitle.textContent = book.title || "Trạm Chữ";
    els.bookMeta.textContent = "Đang chuẩn bị mục lục...";
    els.readerBookCover.src = cover;
  });
  countBookOpened(cleanId);

  // Preferred path: one small chapter JSON from the CDN.
  try {
    const opened = await openBookFromCdn(book, cover, { startAtFirstChapter, targetChapterIndex });
    if (opened) return;
  } catch (error) {
    console.error("Lỗi khi mở truyện từ CDN:", error);
  }

  // Fallback for legacy standalone EPUB files
  if (typeof book.epub === "string" && book.epub) {
    state.mode = "epub";
    try {
      const bookId = `library:${cleanId}:${book.updatedAt || "current"}`;
      const cachedBook = await readCachedBook(bookId).catch(() => null);
      if (cachedBook?.chapters?.length) {
        const savedProgress = startAtFirstChapter ? null : await readProgress(bookId).catch(() => null);
        await openCachedBook(cachedBook, Number(savedProgress?.currentIndex) || 0);
        return;
      }

      const response = await fetch(book.epub);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const arrayBuffer = await response.arrayBuffer();
      await applyLoadedEpub(arrayBuffer, {
        bookId,
        fileName: book.epub.split("/").pop() || `${cleanId}.epub`,
        displayTitle: book.title,
        cover,
        startAtFirstChapter
      });
      return;
    } catch (error) {
      console.error("Lỗi khi tải EPUB:", error);
    }
  }

  resetReader("Chưa thể tải mục lục từ máy chủ CDN. Vui lòng thử lại sau.");
}

async function applyLoadedEpub(arrayBuffer, options) {
  const book = await parseEpub(arrayBuffer, options.fileName);
  if (!book.chapters.length) throw new Error("Không tìm thấy chương có thể đọc.");

  const savedProgress = options.startAtFirstChapter ? null : await readProgress(options.bookId).catch(() => null);
  state.bookId = options.bookId;
  state.fileName = options.fileName;
  state.title = options.displayTitle || book.title || options.fileName.replace(/\.epub$/i, "");
  state.cover = coverImageUrl(options.cover) || fallbackCoverForBook({ id: state.bookId, title: state.title });
  state.chapters = book.chapters;
  state.translations = {};

  applyReaderHeader();
  renderChapterControls();
  // The chapter text is written once per book; navigation only touches progress.
  await putCachedBook(buildBookRecord());
  const savedIndex = options.startAtFirstChapter
    ? 0
    : Number(savedProgress?.currentIndex ?? localStorage.getItem(currentChapterKey()) ?? "0");
  goToChapter(Number.isInteger(savedIndex) ? savedIndex : 0);
}

async function openCachedBook(cachedBook, index) {
  applyCachedBook(cachedBook);
  renderChapterControls();
  await touchCachedBook(cachedBook);
  goToChapter(index);
  showReader();
}

function applyReaderHeader() {
  els.bookTitle.textContent = state.title;
  els.bookMeta.textContent = `${BRAND_NAME} · ${state.chapters.length} chương · Lưu tiến độ 7 ngày`;
  els.readerBookCover.src = coverImageUrl(state.cover);
  document.title = `${state.title} | ${BRAND_NAME}`;
}

async function handleFile(event) {
  const file = event.target.files?.[0];
  if (!file) return;

  showReader();
  setBusy("Đang mở EPUB từ thiết bị...");

  try {
    const arrayBuffer = await file.arrayBuffer();
    await applyLoadedEpub(arrayBuffer, {
      bookId: makeBookId(file),
      fileName: file.name
    });
  } catch (error) {
    resetReader(`Không thể mở EPUB: ${error.message}`);
  } finally {
    event.target.value = "";
  }
}

async function parseEpub(arrayBuffer, fileName) {
  const JSZipModule = await loadJsZip();
  const zip = await JSZipModule.loadAsync(arrayBuffer);
  const containerFile = zip.file("META-INF/container.xml");
  if (!containerFile) throw new Error("Thiếu META-INF/container.xml.");

  const containerXml = parser.parseFromString(await containerFile.async("text"), "application/xml");
  const opfPath = containerXml.querySelector("rootfile")?.getAttribute("full-path");
  if (!opfPath) throw new Error("Không tìm thấy OPF package.");

  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error("Không mở được OPF package.");

  const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";
  const opfXml = parser.parseFromString(await opfFile.async("text"), "application/xml");
  const title = textOf(opfXml, "metadata title") || fileName.replace(/\.epub$/i, "");
  const manifest = buildManifest(opfXml, opfDir);
  const spineItems = Array.from(opfXml.querySelectorAll("spine itemref"))
    .map((item) => manifest.get(item.getAttribute("idref")))
    .filter(Boolean);
  const navTitles = await readNavigationTitles(zip, opfXml, manifest);

  const documentItems = spineItems.filter(
    (item) => zip.file(item.href) && isDocumentType(item.mediaType, item.href)
  );

  // Inflating and parsing spine entries in batches keeps a 1000-chapter novel
  // from serialising a thousand round trips through the zip reader.
  const parsed = await mapWithConcurrency(documentItems, CHAPTER_DECODE_CONCURRENCY, async (item) => {
    const html = await zip.file(item.href).async("text");
    const text = extractReadableText(html);
    if (!text) return null;
    return {
      navTitle: navTitles.get(stripFragment(item.href)) || "",
      html,
      text
    };
  });

  const chapters = [];
  for (const entry of parsed) {
    if (!entry) continue;
    chapters.push(
      buildChapter(
        entry.navTitle || guessChapterTitle(entry.html) || `Chương ${chapters.length + 1}`,
        entry.text
      )
    );
  }

  return { title, chapters };
}

// The word count is stored with the chapter so the sidebar never has to re-scan
// the whole book while the reader types in the search box.
function buildChapter(title, text) {
  return { title, text, words: countWords(text) };
}

function countWords(text) {
  const matches = String(text || "").match(/\S+/g);
  return matches ? matches.length : 0;
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await mapper(items[index], index);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function buildManifest(opfXml, opfDir) {
  const manifest = new Map();
  for (const item of opfXml.querySelectorAll("manifest item")) {
    const id = item.getAttribute("id");
    const href = item.getAttribute("href");
    if (!id || !href) continue;
    manifest.set(id, {
      href: normalizeZipPath(opfDir + href),
      mediaType: item.getAttribute("media-type") || "",
      properties: item.getAttribute("properties") || ""
    });
  }
  return manifest;
}

async function readNavigationTitles(zip, opfXml, manifest) {
  const titles = new Map();
  const navItem = Array.from(manifest.values()).find((item) => item.properties.includes("nav"));
  if (navItem && zip.file(navItem.href)) {
    const navDoc = parser.parseFromString(await zip.file(navItem.href).async("text"), "text/html");
    for (const link of navDoc.querySelectorAll("nav a[href]")) {
      titles.set(resolveRelative(navItem.href, link.getAttribute("href")), normalizeSpace(link.textContent));
    }
  }

  const ncxId = opfXml.querySelector("spine")?.getAttribute("toc");
  const ncxItem = ncxId ? manifest.get(ncxId) : Array.from(manifest.values()).find((item) => item.href.endsWith(".ncx"));
  if (ncxItem && zip.file(ncxItem.href)) {
    const ncx = parser.parseFromString(await zip.file(ncxItem.href).async("text"), "application/xml");
    for (const navPoint of ncx.querySelectorAll("navPoint")) {
      const src = navPoint.querySelector("content")?.getAttribute("src");
      const label = normalizeSpace(navPoint.querySelector("navLabel text")?.textContent || "");
      if (src && label) titles.set(resolveRelative(ncxItem.href, src), label);
    }
  }

  return titles;
}

function extractReadableText(html) {
  const doc = parser.parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, nav, header, footer, aside").forEach((node) => node.remove());

  const blocks = Array.from(
    doc.body.querySelectorAll("h1, h2, h3, h4, h5, h6, p, div, section, article, blockquote, li")
  );
  const paragraphs = blocks
    .map((node) => normalizeSpace(node.textContent))
    .filter((text, index, list) => text && text !== list[index - 1]);

  if (paragraphs.length) return paragraphs.join("\n\n");
  return normalizeSpace(doc.body.textContent || "");
}

function guessChapterTitle(html) {
  const doc = parser.parseFromString(html, "text/html");
  return normalizeSpace(doc.querySelector("h1, h2, h3, title")?.textContent || "");
}

function isChapterListVisible() {
  return Boolean(
    els.chapterList &&
    getComputedStyle(els.chapterList).display !== "none" &&
    els.chapterList.clientHeight > 0
  );
}

function createChapterListItem(index, position, total) {
  const chapter = state.chapters[index];
  const button = document.createElement("button");
  button.type = "button";
  button.className = "document-item";
  button.dataset.index = String(index);
  button.setAttribute("aria-posinset", String(position + 1));
  button.setAttribute("aria-setsize", String(total));
  if (index === state.currentIndex) button.classList.add("active");
  const chapterIndex = appendTextElement(button, "span", "document-index", chapterIndexLabel(index));
  chapterIndex.setAttribute("aria-hidden", "true");
  appendTextElement(button, "span", "", displayChapterTitle(index));
  appendTextElement(button, "small", "", formatWordCount(chapter));
  return button;
}

function getFrontmatterOffset() {
  let offset = 0;
  for (let i = 0; i < Math.min(10, state.chapters.length); i++) {
    const chapter = state.chapters[i] || {};
    const content = state.translations[i] || (typeof chapter.text === "string" ? chapter.text : "");
    if (isFrontmatterSection(chapter.translatedTitle || chapter.title, content)) {
      offset++;
    } else {
      break;
    }
  }
  return offset;
}

function getStoryChapterNumber(index) {
  if (index < 0 || index >= state.chapters.length) return null;
  const chapter = state.chapters[index] || {};
  const content = state.translations[index] || (typeof chapter.text === "string" ? chapter.text : "");
  if (isFrontmatterSection(chapter.translatedTitle || chapter.title, content)) {
    return null;
  }
  const extracted = extractStoryChapterNumber(chapter.translatedTitle || chapter.title) || extractStoryChapterNumber(content);
  if (extracted !== null && extracted > 0) {
    return extracted;
  }
  const offset = getFrontmatterOffset();
  return Math.max(1, index - offset + 1);
}

function getTotalStoryChapters() {
  const offset = getFrontmatterOffset();
  return Math.max(1, state.chapters.length - offset);
}

function chapterIndexLabel(index) {
  const chapter = state.chapters[index] || {};
  const content = state.translations[index] || (typeof chapter.text === "string" ? chapter.text : "");
  const storyNum = getStoryChapterNumber(index);
  return displayIndexLabel({
    rawTitle: chapter.translatedTitle || chapter.title,
    content,
    fallbackNumber: storyNum !== null ? storyNum : (index + 1)
  });
}

function renderChapterWindow(force = false) {
  if (!isChapterListVisible()) {
    els.chapterList?.replaceChildren();
    chapterListView.start = -1;
    chapterListView.end = -1;
    return;
  }

  const total = chapterListView.indices.length;
  if (!total) {
    const empty = document.createElement("div");
    empty.className = "empty-list";
    empty.textContent = "Không tìm thấy chương phù hợp";
    els.chapterList.replaceChildren(empty);
    chapterListView.start = 0;
    chapterListView.end = 0;
    return;
  }

  const visibleRows = Math.max(1, Math.ceil(els.chapterList.clientHeight / CHAPTER_ROW_HEIGHT));
  const firstVisible = Math.floor(els.chapterList.scrollTop / CHAPTER_ROW_HEIGHT);
  const start = Math.max(0, firstVisible - CHAPTER_LIST_OVERSCAN);
  const end = Math.min(total, firstVisible + visibleRows + CHAPTER_LIST_OVERSCAN);
  if (!force && start === chapterListView.start && end === chapterListView.end) return;

  const fragment = document.createDocumentFragment();
  const topSpacer = document.createElement("div");
  topSpacer.className = "chapter-list-spacer";
  topSpacer.style.height = `${start * CHAPTER_ROW_HEIGHT}px`;
  topSpacer.setAttribute("aria-hidden", "true");
  fragment.appendChild(topSpacer);

  for (let position = start; position < end; position += 1) {
    fragment.appendChild(createChapterListItem(chapterListView.indices[position], position, total));
  }

  const bottomSpacer = document.createElement("div");
  bottomSpacer.className = "chapter-list-spacer";
  bottomSpacer.style.height = `${Math.max(0, total - end) * CHAPTER_ROW_HEIGHT}px`;
  bottomSpacer.setAttribute("aria-hidden", "true");
  fragment.appendChild(bottomSpacer);

  els.chapterList.replaceChildren(fragment);
  chapterListView.start = start;
  chapterListView.end = end;
}

function scheduleChapterWindowRender() {
  if (chapterListView.raf) return;
  chapterListView.raf = requestAnimationFrame(() => {
    chapterListView.raf = 0;
    renderChapterWindow();
  });
}

function centerChapterInList(index) {
  if (!isChapterListVisible()) return;
  const position = chapterListView.positions.get(index);
  if (!Number.isInteger(position)) return;
  const centeredTop = position * CHAPTER_ROW_HEIGHT -
    (els.chapterList.clientHeight - CHAPTER_ROW_HEIGHT) / 2;
  els.chapterList.scrollTop = Math.max(0, centeredTop);
  renderChapterWindow(true);
}

function renderChapterControls({ resetScroll = false, ensureCurrent = false } = {}) {
  const query = els.globalSearch.value.trim().toLowerCase();
  const indices = [];
  state.chapters.forEach((chapter, index) => {
    const title = displayChapterTitle(index);
    if (query && !title.toLowerCase().includes(query)) return;
    indices.push(index);
  });

  chapterListView.indices = indices;
  chapterListView.positions = new Map(indices.map((index, position) => [index, position]));
  chapterListView.start = -1;
  chapterListView.end = -1;
  if (chapterListView.raf) {
    cancelAnimationFrame(chapterListView.raf);
    chapterListView.raf = 0;
  }
  if (resetScroll && els.chapterList) els.chapterList.scrollTop = 0;
  const totalStory = getTotalStoryChapters();
  const currentStoryNum = getStoryChapterNumber(state.currentIndex);
  els.documentCount.textContent = String(totalStory);
  const hasChapters = Boolean(state.chapters.length);
  els.chapterJumpInput.disabled = !hasChapters;
  els.chapterJumpButton.disabled = !hasChapters;
  els.chapterJumpInput.max = String(totalStory);
  els.chapterJumpInput.value = hasChapters ? (currentStoryNum !== null ? String(currentStoryNum) : "1") : "";
  els.chapterJumpTotal.textContent = `/ ${totalStory}`;
  if (
    ensureCurrent &&
    isChapterListVisible() &&
    chapterListView.positions.has(state.currentIndex)
  ) {
    centerChapterInList(state.currentIndex);
  } else {
    renderChapterWindow(true);
  }
}

function goToChapterFromPicker() {
  if (!state.chapters.length) return;
  const requestedStory = Number.parseInt(els.chapterJumpInput.value, 10);
  if (!Number.isFinite(requestedStory)) {
    const currentStoryNum = getStoryChapterNumber(state.currentIndex);
    els.chapterJumpInput.value = currentStoryNum !== null ? String(currentStoryNum) : "1";
    return;
  }
  const offset = getFrontmatterOffset();
  let targetIndex = -1;
  for (let i = 0; i < state.chapters.length; i++) {
    if (getStoryChapterNumber(i) === requestedStory) {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex === -1) {
    targetIndex = Math.min(Math.max(offset + requestedStory - 1, 0), state.chapters.length - 1);
  }
  goToChapter(targetIndex);
  els.chapterJumpInput.select();
}

function goToChapter(index) {
  if (!state.chapters.length) return;
  const targetIndex = Math.min(Math.max(index, 0), state.chapters.length - 1);
  if (targetIndex !== state.currentIndex && ttsEngine && (ttsEngine.isPlaying || ttsEngine.isPaused)) {
    ttsEngine.stop();
  }
  state.currentIndex = targetIndex;

  const chapter = state.chapters[state.currentIndex];
  els.sourceText.textContent = chapter.text || "";
  const documentLabel = displayChapterTitle(state.currentIndex);
  const storyNum = getStoryChapterNumber(state.currentIndex);
  const totalStory = getTotalStoryChapters();
  const chapterLabel = storyNum !== null
    ? `${documentLabel} · ${storyNum} / ${totalStory}`
    : `${documentLabel} · Phần mở đầu`;
  const progress = storyNum !== null
    ? Math.ceil((storyNum / totalStory) * 100)
    : Math.ceil(((state.currentIndex + 1) / state.chapters.length) * 100);
  els.paperTitle.textContent = documentLabel;
  els.progressLabel.textContent = `${progress}%`;
  els.progressBar.style.width = `${progress}%`;
  els.chapterCounter.textContent = chapterLabel;
  els.bottomChapterCounter.textContent = chapterLabel;
  els.chapterJumpInput.value = storyNum !== null ? String(storyNum) : "1";
  els.chapterJumpTotal.textContent = `/ ${totalStory}`;

  if (state.title) {
    const coverUrl = state.cover ? (state.cover.startsWith("http") ? state.cover : (state.cover.startsWith("/") ? `${window.location.origin}${state.cover}` : `${CDN_BASE}/${state.cover}`)) : null;
    const bookSlugParam = getBookSlugParam({ id: state.bookId, title: state.title });
    updatePageMeta({
      title: `${documentLabel} — ${state.title}`,
      description: `Đọc ${documentLabel} truyện ${state.title} (${state.author || "Khuyết danh"}) trên Trạm Chữ`,
      image: coverUrl,
      url: `${window.location.origin}/?book=${encodeURIComponent(bookSlugParam)}&ch=${state.currentIndex + 1}`,
      book: { title: state.title, author: state.author, genre: state.genre }
    });
  }

  if (state.bookId) {
    const cleanId = cleanBookId(state.bookId);
    history.replaceState(null, "", `${window.location.pathname}#read/${encodeURIComponent(cleanId)}/${state.currentIndex + 1}`);
  }

  const isFirstChapter = state.currentIndex === 0;
  const isLastChapter = state.currentIndex === state.chapters.length - 1;
  els.prevChapter.disabled = isFirstChapter;
  els.bottomPrevChapter.disabled = isFirstChapter;
  els.nextChapter.disabled = isLastChapter;
  els.bottomNextChapter.disabled = isLastChapter;
  els.translateButton.disabled = false;

  els.chapterList.querySelector(".document-item.active")?.classList.remove("active");
  requestAnimationFrame(() => centerChapterInList(state.currentIndex));

  scrollReaderToChapterStart();

  if (getAuthUser()) {
    const expResult = addReaderExp(5, "read_chapter");
    incrementChaptersRead();
    syncReaderLeaderboard({
      supabaseUrl: SUPABASE_URL,
      supabaseKey: SUPABASE_ANON_KEY,
      accessToken: authClient?.getSession()?.accessToken || "",
      user: getAuthUser()
    }).catch(() => {});
    if (expResult.leveledUp) {
      showToast(`🎉 CHÚC MỪNG! Đột phá cảnh giới: ${expResult.title}!`, 4000);
    }
    updateRankBadgeUI();
  }

  saveProgressSoon();
  const cdnPromise = state.mode === "cdn" ? loadCdnChapter(state.currentIndex) : loadCachedTranslation();
  setTimeout(() => preloadNextChapter(state.currentIndex + 1), 600);
  return cdnPromise;
}

function scrollReaderToChapterStart() {
  // Chapter navigation can happen while the reader is still being revealed.
  // Two animation frames let responsive layout settle before measuring it.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!els.readerView || els.readerView.hidden) return;
    const readerBar = els.readerView.querySelector(".reader-bar");
    if (!readerBar) return;

    const topbar = els.readerView.querySelector(".topbar");
    const topbarPosition = topbar ? getComputedStyle(topbar).position : "static";
    const stickyOffset = topbar && (topbarPosition === "sticky" || topbarPosition === "fixed")
      ? topbar.getBoundingClientRect().height
      : 0;
    const targetTop = window.scrollY + readerBar.getBoundingClientRect().top - stickyOffset;

    // Long chapters can be tens of screens tall. An immediate jump avoids a
    // multi-second smooth-scroll animation and guarantees the new title is in
    // view before its CDN body finishes loading.
    window.scrollTo({ top: Math.max(0, Math.round(targetTop)), behavior: "auto" });
  }));
}

function shouldPreloadNext() {
  if (typeof navigator === "undefined") return true;
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  if (conn) {
    if (conn.saveData) return false;
    if (conn.effectiveType === "slow-2g" || conn.effectiveType === "2g") return false;
  }
  return true;
}

function preloadNextChapter(nextIndex) {
  if (!shouldPreloadNext()) return;
  if (!state.bookId || nextIndex >= state.chapters.length) return;
  if (typeof state.translations[nextIndex] === "string") return;

  const nextChapter = state.chapters[nextIndex];
  if (nextChapter?._loaded || nextChapter?._preloading) return;
  if (state.mode === "cdn" && state.cdnTemplate && nextChapter) {
    nextChapter._preloading = true;
    const url = chapterUrlFor({ bookId: bookIdFromState(), revision: revisionFromState(), chapterUrlTemplate: state.cdnTemplate }, nextChapter.chapterNumber);
    fetchCdnOrProxy(url)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.content && data.translationStatus === "completed") {
          nextChapter.text = data.content;
          nextChapter.status = data.translationStatus;
          nextChapter.words = countWords(nextChapter.text);
          nextChapter._loaded = true;
        }
      })
      .catch(() => {});
  } else {
    readTranslation(state.bookId, nextIndex)
      .then((cached) => {
        if (cached) state.translations[nextIndex] = cached;
      })
      .catch(() => {});
  }
}

function toggleAutoScroll() {
  if (isAutoScrolling) stopAutoScroll();
  else startAutoScroll();
}

function startAutoScroll() {
  if (isAutoScrolling) return;
  isAutoScrolling = true;
  els.autoScrollBtn?.classList.add("is-active");
  if (els.autoScrollLabel) els.autoScrollLabel.textContent = "Dừng";

  let lastTimestamp = performance.now();

  function scrollStep(now) {
    if (!isAutoScrolling) return;
    const delta = now - lastTimestamp;
    lastTimestamp = now;

    const speedMultiplier = Number(els.autoScrollSpeed?.value || 1);
    const pixelsPerSecond = 40 * speedMultiplier;
    const scrollAmount = (pixelsPerSecond * delta) / 1000;

    window.scrollBy({ top: scrollAmount, behavior: "auto" });

    // When reaching the bottom of the page, smoothly transition to next chapter
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 30) {
      if (state.currentIndex < state.chapters.length - 1) {
        goToChapter(state.currentIndex + 1);
      } else {
        stopAutoScroll();
        return;
      }
    }

    autoScrollRaf = requestAnimationFrame(scrollStep);
  }

  autoScrollRaf = requestAnimationFrame(scrollStep);
}

function stopAutoScroll() {
  isAutoScrolling = false;
  if (autoScrollRaf) {
    cancelAnimationFrame(autoScrollRaf);
    autoScrollRaf = null;
  }
  els.autoScrollBtn?.classList.remove("is-active");
  if (els.autoScrollLabel) els.autoScrollLabel.textContent = "Cuộn";
}

function initQuoteCardAndSelection() {
  document.addEventListener("selectionchange", debounce(handleSelectionChange, 120));

  els.quoteCopyBtn?.addEventListener("click", () => {
    if (!selectedQuoteText) return;
    const clean = selectedQuoteText.trim();
    if (clean.length > 250) {
      showToast("⚠️ Đoạn trích quá dài. Vui lòng dùng 'Tạo ảnh' 9:16 để chia sẻ!");
      hideSelectionTooltip();
      return;
    }
    const textWithAttribution = formatCopyWithAttribution(clean);
    navigator.clipboard?.writeText(textWithAttribution);
    showToast("✓ Đã sao chép trích dẫn kèm nguồn Trạm Chữ");
    hideSelectionTooltip();
  });

  els.quoteCardBtn?.addEventListener("click", () => {
    if (!selectedQuoteText) return;
    openQuoteCardModal(selectedQuoteText);
    hideSelectionTooltip();
  });

  els.suggestTermBtn?.addEventListener("click", () => {
    if (!selectedQuoteText) return;
    openGlossarySuggestionModal(selectedQuoteText);
    hideSelectionTooltip();
  });

  els.reportIssueBtn?.addEventListener("click", () => {
    if (!selectedQuoteText) return;
    openReaderReportModal(selectedQuoteText);
    hideSelectionTooltip();
  });

  els.commentSelectionBtn?.addEventListener("click", () => {
    if (!selectedQuoteText) return;
    const parIdx = selectedParagraphIndex();
    openCommentsDrawer(parIdx, selectedQuoteText);
    hideSelectionTooltip();
  });

  els.quoteThemeBar?.addEventListener("click", async (e) => {
    const btn = e.target.closest(".quote-theme-btn");
    if (!btn || !btn.dataset.theme) return;
    currentQuoteTheme = btn.dataset.theme;
    els.quoteThemeBar.querySelectorAll(".quote-theme-btn").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.theme === currentQuoteTheme);
    });
    await refreshQuoteCard();
  });

  els.quoteFormatPost?.addEventListener("click", async () => {
    currentQuoteFormat = "post";
    els.quoteFormatPost?.classList.add("is-active");
    els.quoteFormatStory?.classList.remove("is-active");
    await refreshQuoteCard();
  });

  els.quoteFormatStory?.addEventListener("click", async () => {
    currentQuoteFormat = "story";
    els.quoteFormatStory?.classList.add("is-active");
    els.quoteFormatPost?.classList.remove("is-active");
    await refreshQuoteCard();
  });

  els.quoteDialogClose?.addEventListener("click", () => els.quoteDialog?.close());
  els.quoteDialog?.addEventListener("click", (e) => {
    if (e.target === els.quoteDialog) els.quoteDialog?.close();
  });

  els.quoteDownloadBtn?.addEventListener("click", () => {
    if (!els.quoteCanvas) return;
    const link = document.createElement("a");
    link.download = `tram-chu-quote-${currentQuoteTheme}-${currentQuoteFormat}-${Date.now()}.png`;
    link.href = els.quoteCanvas.toDataURL("image/png");
    link.click();
    showToast("✓ Đã tải ảnh trích dẫn HD về máy!");
  });

  els.quoteCopyImgBtn?.addEventListener("click", () => {
    if (!els.quoteCanvas || !navigator.clipboard) return;
    els.quoteCanvas.toBlob((blob) => {
      if (blob) {
        navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(() => {
          showToast("✓ Đã sao chép ảnh trích dẫn vào bộ nhớ tạm!");
          if (els.quoteCopyImgBtn) {
            els.quoteCopyImgBtn.textContent = "✓ Đã sao chép";
            setTimeout(() => { if (els.quoteCopyImgBtn) els.quoteCopyImgBtn.textContent = "Sao chép ảnh"; }, 2000);
          }
        }).catch(() => {
          showToast("Trình duyệt không cho phép sao chép ảnh trực tiếp, hãy bấm Tải ảnh về máy!");
        });
      }
    });
  });

  els.quoteShareLinkBtn?.addEventListener("click", () => {
    const bookTitle = state.title || libraryState.detailBook?.title || "Trạm Chữ";
    const chapterTitle = displayChapterTitle(state.currentIndex);
    const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
    const chNum = state.currentIndex + 1;
    const shareUrl = bookId ? `${window.location.origin}/?book=${encodeURIComponent(bookId)}&ch=${chNum}` : window.location.origin;

    shareContent({
      title: `${bookTitle} — ${chapterTitle}`,
      text: `“${activeQuoteText.slice(0, 100)}...” — Đọc trọn bộ "${bookTitle}" trên Trạm Chữ`,
      url: shareUrl
    }, showToast);
  });
}

function initZenModeController() {
  function toggleZenMode() {
    isZenMode = !isZenMode;
    document.body.classList.toggle("zen-mode", isZenMode);
    if (els.zenExitBtn) els.zenExitBtn.hidden = !isZenMode;
    if (els.zenModeBtn) els.zenModeBtn.classList.toggle("is-active", isZenMode);

    if (isZenMode) {
      if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
      showToast("Chế độ Zen: Bấm Esc hoặc Z để thoát");
    } else {
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
    }
  }

  els.zenModeBtn?.addEventListener("click", toggleZenMode);
  els.zenExitBtn?.addEventListener("click", toggleZenMode);

  window.addEventListener("keydown", (e) => {
    if (els.readerView.hidden) return;
    if (e.target.matches("input, textarea, select")) return;
    if (e.key === "z" || e.key === "Z" || e.key === "f" || e.key === "F") {
      e.preventDefault();
      toggleZenMode();
    } else if (e.key === "Escape" && isZenMode) {
      toggleZenMode();
    }
  });
}

// Reading-settings popover: the display controls (font, theme, spacing, width,
// utilities) were moved out of the reading bar into a panel so the bar stays
// calm. This only opens/closes that panel — the controls inside keep their own
// ids and their existing listeners, so behaviour is unchanged.
function initReaderSettingsController() {
  const trigger = document.getElementById("readerSettingsBtn");
  const panel = document.getElementById("readerSettingsPanel");
  const closeBtn = document.getElementById("readerSettingsClose");
  if (!trigger || !panel) return;

  function isOpen() {
    return !panel.hidden;
  }
  function open() {
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    trigger.classList.add("is-active");
    // Defer so the click that opened it does not immediately close it.
    requestAnimationFrame(() => document.addEventListener("pointerdown", onOutside));
  }
  function close() {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    trigger.classList.remove("is-active");
    document.removeEventListener("pointerdown", onOutside);
  }
  function toggle() {
    isOpen() ? close() : open();
  }
  function onOutside(event) {
    if (!panel.contains(event.target) && !trigger.contains(event.target)) close();
  }

  trigger.addEventListener("click", (e) => {
    e.stopPropagation();
    toggle();
  });
  closeBtn?.addEventListener("click", close);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) {
      close();
      trigger.focus();
    }
  });
}

function initTTSController() {
  ttsEngine = createTTS();

  ttsEngine.onParagraphChange = (index) => {
    const paragraphs = els.translationText.querySelectorAll(".tts-paragraph-highlight");
    paragraphs.forEach((p, idx) => {
      if (idx === index) {
        p.classList.add("tts-active");
        p.scrollIntoView({ behavior: "smooth", block: "center" });
      } else {
        p.classList.remove("tts-active");
      }
    });

  };

  function formatTtsTime(seconds) {
    if (!seconds || isNaN(seconds) || seconds < 0) return "00:00";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  let isDraggingTtsSeekBar = false;

  ttsEngine.onTimeUpdate = ({ currentTime, duration, progressPercent, currentIndex, totalParagraphs }) => {
    if (!isDraggingTtsSeekBar && els.ttsSeekBar) {
      const pct = Number.isFinite(progressPercent) ? progressPercent : (duration > 0 ? (currentTime / duration) * 100 : 0);
      els.ttsSeekBar.value = pct;
      els.ttsSeekBar.style.setProperty("--seek-percent", `${pct}%`);
    }
    if (els.ttsStatusText && !ttsEngine.isLoading) {
      if (ttsEngine.activeTier === "studio" && duration > 0) {
        els.ttsStatusText.textContent = `${formatTtsTime(currentTime)} / ${formatTtsTime(duration)}`;
      } else if (totalParagraphs > 0) {
        els.ttsStatusText.textContent = `Đoạn ${Math.min(totalParagraphs, currentIndex + 1)} / ${totalParagraphs}`;
      }
    }
  };

  ttsEngine.onStateChange = ({ isPlaying, isPaused, isLoading, hasTimer, timerLabel, currentIndex, totalParagraphs, activeTier, activeVoiceLabel, duration, currentTime }) => {
    const active = isPlaying || isPaused || isLoading;

    if (els.ttsAudioBar) {
      els.ttsAudioBar.hidden = !active;
      els.ttsAudioBar.classList.toggle("is-paused", isPaused);
    }
    document.body.classList.toggle("has-audio-bar", active);
    if (els.ttsChapterTitle) {
      els.ttsChapterTitle.textContent = displayChapterTitle(state.currentIndex);
    }
    if (els.ttsEngineBadge) {
      els.ttsEngineBadge.textContent = activeVoiceLabel || (activeTier === "studio" ? "Studio AI" : activeTier === "device" ? "Thiết bị" : "Đọc nhanh AI");
    }
    if (els.ttsToggleBtn) {
      els.ttsToggleBtn.classList.toggle("is-active", active);
    }
    if (els.ttsToggleLabel) {
      els.ttsToggleLabel.textContent = isPlaying ? (isPaused ? "Đang dừng" : (isLoading ? "Đang tải" : "Đang đọc")) : "Audio";
    }
    if (els.ttsStatusText) {
      const isStudio = activeTier === "studio";
      if (isPaused) {
        els.ttsStatusText.textContent = isStudio && duration > 0
          ? `${formatTtsTime(currentTime)} / ${formatTtsTime(duration)} (Tạm dừng)`
          : `Đoạn ${Math.min(totalParagraphs || 1, currentIndex + 1)}/${totalParagraphs || 1} (Tạm dừng)`;
      } else if (isLoading) {
        els.ttsStatusText.textContent = isStudio ? "Đang tải audio Studio..." : "Đang tổng hợp giọng AI...";
      } else if (isStudio && duration > 0) {
        els.ttsStatusText.textContent = `${formatTtsTime(currentTime)} / ${formatTtsTime(duration)}`;
      } else if (totalParagraphs > 0) {
        els.ttsStatusText.textContent = `Đoạn ${Math.min(totalParagraphs, currentIndex + 1)} / ${totalParagraphs}`;
      } else {
        els.ttsStatusText.textContent = "Đang phát...";
      }
    }
    if (!isDraggingTtsSeekBar && els.ttsSeekBar) {
      const pct = duration > 0 ? (currentTime / duration) * 100 : 0;
      els.ttsSeekBar.value = pct;
      els.ttsSeekBar.style.setProperty("--seek-percent", `${pct}%`);
    }

    const playIcon = els.ttsPlayPauseBtn?.querySelector(".tts-icon-play");
    const pauseIcon = els.ttsPlayPauseBtn?.querySelector(".tts-icon-pause");
    const showPause = isPlaying && !isPaused;
    // SVGElement has no .hidden IDL setter; toggleAttribute updates the DOM attribute reliably.
    if (playIcon) playIcon.toggleAttribute("hidden", showPause);
    if (pauseIcon) pauseIcon.toggleAttribute("hidden", !showPause);
    if (els.ttsPlayPauseBtn) {
      els.ttsPlayPauseBtn.setAttribute("aria-label", showPause ? "Tạm dừng" : "Tiếp tục phát");
      els.ttsPlayPauseBtn.title = showPause ? "Tạm dừng" : "Tiếp tục phát";
    }

    if (els.ttsTimerBtn) {
      els.ttsTimerBtn.classList.toggle("has-timer", hasTimer);
    }
    if (els.ttsTimerLabel) {
      els.ttsTimerLabel.textContent = timerLabel || "Hẹn giờ";
    }
    const prevSub = els.ttsPrevParBtn?.querySelector(".tts-btn-sub");
    const nextSub = els.ttsNextParBtn?.querySelector(".tts-btn-sub");
    if (prevSub) prevSub.textContent = activeTier === "studio" ? "-15s" : "Lùi";
    if (nextSub) nextSub.textContent = activeTier === "studio" ? "+15s" : "Tới";
  };

  ttsEngine.onError = (message) => {
    showToast(message || "Không thể phát audio.");
  };

  ttsEngine.onNotice = (message) => {
    if (message) showToast(message, 3600);
  };

  ttsEngine.onTimerTick = (timeStr) => {
    if (els.ttsTimerLabel) els.ttsTimerLabel.textContent = timeStr || "Hẹn giờ";
  };

  function getVerifiedV2AudioMeta(chapter) {
    if (!chapter) return null;
    const chNum = String(chapter.chapterNumber || "");
    const manifestEntry = state.audioManifest && chNum ? state.audioManifest[chNum] : null;
    if (manifestEntry && manifestEntry.ready && (manifestEntry.fileId || manifestEntry.url)) {
      return manifestEntry;
    }
    const localAudio = chapter.audio;
    if (localAudio && typeof localAudio === "object") {
      // Strictly accept v2 audio (or M4A) so wiped legacy v1 MP3 links in cached chapter JSON never trigger 404
      const isV2 = Number(localAudio.audioVersion || 0) >= 2 || localAudio.format === "m4a";
      if (isV2 && (localAudio.fileId || localAudio.url)) return localAudio;
    }
    return null;
  }

  function resolveChapterAudioUrl(audioMeta) {
    if (!audioMeta) return "";
    const fmt = typeof audioMeta === "object" && audioMeta.format ? String(audioMeta.format).toLowerCase() : "";
    const fmtQuery = fmt ? `&fmt=${encodeURIComponent(fmt)}` : "";
    if (typeof audioMeta === "string") {
      const idParam = audioMeta.match(/[?&]id=([A-Za-z0-9_-]+)/);
      if (idParam) return `/api/reader/audio?fileId=${encodeURIComponent(idParam[1])}${fmtQuery}`;
      const fileD = audioMeta.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
      if (fileD) return `/api/reader/audio?fileId=${encodeURIComponent(fileD[1])}${fmtQuery}`;
      const openId = audioMeta.match(/\/open\?id=([A-Za-z0-9_-]+)/);
      if (openId) return `/api/reader/audio?fileId=${encodeURIComponent(openId[1])}${fmtQuery}`;
      if (audioMeta.startsWith("/api/reader/audio")) return audioMeta;
      if (/drive\.google\.com|drive\.usercontent\.google\.com/.test(audioMeta)) {
        return `/api/reader/audio?url=${encodeURIComponent(audioMeta)}${fmtQuery}`;
      }
      return audioMeta;
    }
    if (typeof audioMeta === "object") {
      if (audioMeta.cdnUrl) return audioMeta.cdnUrl;
      if (audioMeta.fileId) return `/api/reader/audio?fileId=${encodeURIComponent(audioMeta.fileId)}${fmtQuery}`;
      if (audioMeta.url) return resolveChapterAudioUrl(audioMeta.url);
    }
    return "";
  }

  ttsEngine.onFinished = async () => {
    if (state.currentIndex < state.chapters.length - 1) {
      const nextIdx = state.currentIndex + 1;
      showToast("Đang chuyển sang chương tiếp theo...");
      await goToChapter(nextIdx);
      startTTSFromCurrent();
    } else {
      ttsEngine.stop();
      showToast("Đã đọc hết bộ truyện.");
    }
  };

  function startTTSFromCurrent(startIndex = 0) {
    const chapter = state.chapters[state.currentIndex];
    const audioMeta = getVerifiedV2AudioMeta(chapter);
    const resolvedAudio = resolveChapterAudioUrl(audioMeta);
    const nextChapter = state.chapters[state.currentIndex + 1];
    const nextAudioUrl = resolveChapterAudioUrl(getVerifiedV2AudioMeta(nextChapter));

    const text = normalizeReaderText(state.translations[state.currentIndex] || (chapter && chapter.text ? chapter.text : ""));
    if (!text || isChineseText(text) || els.translationText.classList.contains("empty") || text.includes("Chưa có bản dịch") || text.includes("Đang tải")) {
      showToast("Chương này chưa có bản dịch tiếng Việt để đọc");
      return;
    }

    const rawParagraphs = splitReaderParagraphs(text);
    const existingNodes = els.translationText.querySelectorAll("p.tts-paragraph-highlight");
    if (existingNodes.length !== rawParagraphs.length) {
      els.translationText.innerHTML = "";
      rawParagraphs.forEach((pText, i) => {
        const pEl = document.createElement("p");
        pEl.className = "tts-paragraph-highlight";
        pEl.dataset.parIndex = String(i);
        pEl.textContent = pText;
        pEl.addEventListener("click", () => {
          if (ttsEngine.isPlaying || ttsEngine.isPaused) {
            ttsEngine.seekToParagraph(i);
          }
        });
        els.translationText.appendChild(pEl);
      });
    }

    const coverUrl = state.cover ? (state.cover.startsWith("http") ? state.cover : (state.cover.startsWith("/") ? `${window.location.origin}${state.cover}` : `${CDN_BASE}/${state.cover}`)) : "";
    ttsEngine.updateMediaSession({
      title: displayChapterTitle(state.currentIndex),
      artist: state.title || "Trạm Chữ",
      album: "Trạm Chữ Audio",
      coverUrl
    });

    const chapterNumber = chapter?.chapterNumber || (state.currentIndex + 1);
    const bookId = state.bookId || "";

    ttsEngine.loadChapter({
      bookId,
      chapterNumber,
      text,
      paragraphs: rawParagraphs,
      title: displayChapterTitle(state.currentIndex),
      audioUrl: resolvedAudio,
      voiceName: audioMeta?.voiceName || "",
      timeline: audioMeta?.timeline || null,
      nextAudioUrl
    });
    ttsEngine.play(startIndex);
  }

  els.ttsToggleBtn?.addEventListener("click", () => {
    if (ttsEngine.isPlaying || ttsEngine.isPaused) {
      if (ttsEngine.isPaused) ttsEngine.resume();
      else ttsEngine.pause();
    } else {
      startTTSFromCurrent();
    }
  });

  els.ttsPlayPauseBtn?.addEventListener("click", () => {
    if (ttsEngine.isPaused) ttsEngine.resume();
    else if (ttsEngine.isPlaying) ttsEngine.pause();
    else startTTSFromCurrent();
  });

  els.ttsPrevParBtn?.addEventListener("click", () => {
    if (ttsEngine.activeTier === "studio" && ttsEngine.audio && Number.isFinite(ttsEngine.audio.duration) && ttsEngine.audio.duration > 0) {
      ttsEngine.seekToTime(ttsEngine.audio.currentTime - 15);
    } else {
      ttsEngine.previous();
    }
  });

  els.ttsNextParBtn?.addEventListener("click", () => {
    if (ttsEngine.activeTier === "studio" && ttsEngine.audio && Number.isFinite(ttsEngine.audio.duration) && ttsEngine.audio.duration > 0) {
      ttsEngine.seekToTime(ttsEngine.audio.currentTime + 15);
    } else {
      ttsEngine.next();
    }
  });

  els.ttsSeekBar?.addEventListener("input", (e) => {
    isDraggingTtsSeekBar = true;
    const pct = Number(e.target.value);
    els.ttsSeekBar.style.setProperty("--seek-percent", `${pct}%`);
    if (els.ttsStatusText) {
      if (ttsEngine.activeTier === "studio" && ttsEngine.audio && Number.isFinite(ttsEngine.audio.duration) && ttsEngine.audio.duration > 0) {
        const previewTime = (pct / 100) * ttsEngine.audio.duration;
        els.ttsStatusText.textContent = `${formatTtsTime(previewTime)} / ${formatTtsTime(ttsEngine.audio.duration)}`;
      } else if (ttsEngine.paragraphs.length > 0) {
        const previewIdx = Math.min(ttsEngine.paragraphs.length, Math.max(1, Math.floor((pct / 100) * ttsEngine.paragraphs.length) + 1));
        els.ttsStatusText.textContent = `Đoạn ${previewIdx} / ${ttsEngine.paragraphs.length}`;
      }
    }
  });

  els.ttsSeekBar?.addEventListener("change", (e) => {
    isDraggingTtsSeekBar = false;
    const pct = Number(e.target.value);
    ttsEngine.seekToPercent(pct);
  });

  function populateVoiceSelect() {
    if (!els.ttsVoiceSelect) return;
    const rawSaved = localStorage.getItem("epubTranslator.ttsVoice") || "auto";
    const saved = (rawSaved === "vi-VN-HoaiMyNeural" || rawSaved === "vi-VN-NamMinhNeural")
      ? "cloud-ai"
      : (rawSaved === "drive" ? "auto" : rawSaved);
    const voices = ttsEngine.getAvailableVoices();
    const currentChapter = state.chapters?.[state.currentIndex];
    const hasStudioNow = Boolean(getVerifiedV2AudioMeta(currentChapter));

    els.ttsVoiceSelect.innerHTML = "";
    voices.forEach((voice) => {
      const opt = document.createElement("option");
      opt.value = voice.voiceURI;
      if (voice.voiceURI === "vieneu-kaggle") {
        opt.textContent = hasStudioNow ? "Nguyễn Ngọc Ngạn (Studio · Sẵn sàng)" : "Nguyễn Ngọc Ngạn (Studio · Đang thu)";
      } else {
        opt.textContent = voice.name;
      }
      if (voice.voiceURI === saved) opt.selected = true;
      els.ttsVoiceSelect.appendChild(opt);
    });
    if (!els.ttsVoiceSelect.value && voices.length) {
      els.ttsVoiceSelect.value = voices[0].voiceURI;
    }
    els.ttsVoiceSelect.disabled = false;
    els.ttsVoiceSelect.title = "Chọn giọng đọc thật (Studio AI · Giọng AI chuẩn · Giọng thiết bị)";
    ttsEngine.setVoice(els.ttsVoiceSelect.value || "auto");
  }

  ttsEngine.onVoicesLoaded = () => {
    populateVoiceSelect();
  };

  els.ttsVoiceSelect?.addEventListener("change", (e) => {
    const val = e.target.value;
    const chosen = ttsEngine.setVoice(val);
    localStorage.setItem("epubTranslator.ttsVoice", val);
    const chapter = state.chapters?.[state.currentIndex];
    const hasStudioNow = Boolean(getVerifiedV2AudioMeta(chapter));
    const wasActive = ttsEngine.isPlaying || ttsEngine.isPaused;
    const resumeIdx = ttsEngine.currentIndex || 0;

    if (wasActive) {
      startTTSFromCurrent(resumeIdx);
    }

    if (val === "vieneu-kaggle" && !hasStudioNow) {
      showToast("Chương này đang chờ thu giọng Nguyễn Ngọc Ngạn — tạm phát bằng Giọng AI chuẩn.", 3800);
    } else if (val === "auto") {
      showToast(
        hasStudioNow
          ? "Tự động: đang phát giọng Nguyễn Ngọc Ngạn (Studio)."
          : "Tự động: chương chưa có Studio, đang đọc bằng Giọng AI chuẩn.",
        3200
      );
    } else {
      showToast(`Đã chuyển sang: ${chosen?.name || "Giọng đọc mới"}`, 3200);
    }
  });

  els.ttsSpeedSelect?.addEventListener("change", (e) => {
    ttsEngine.setSpeed(Number(e.target.value));
  });

  els.ttsTimerBtn?.addEventListener("click", () => {
    els.sleepTimerDialog?.showModal();
  });

  els.sleepTimerClose?.addEventListener("click", () => {
    els.sleepTimerDialog?.close();
  });

  els.sleepTimerDialog?.addEventListener("click", (e) => {
    if (e.target === els.sleepTimerDialog) els.sleepTimerDialog.close();
  });

  document.querySelectorAll(".sleep-option-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mins = Number(btn.dataset.minutes);
      ttsEngine.setSleepTimer(mins);
      els.sleepTimerDialog?.close();
      if (mins === 0) showToast("Đã tắt hẹn giờ");
      else if (mins === -1) showToast("Sẽ dừng sau khi đọc xong chương này");
      else showToast(`Sẽ tự động tắt sau ${mins} phút`);
    });
  });

  els.ttsStopCloseBtn?.addEventListener("click", () => {
    ttsEngine.stop();
  });
}

function handleSelectionChange() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) {
    hideSelectionTooltip();
    return;
  }

  const text = selection.toString().trim();
  if (text.length < 5 || text.length > 500) {
    hideSelectionTooltip();
    return;
  }

  const range = selection.getRangeAt(0);
  const container = range.commonAncestorContainer;
  const isInsideReader = els.translationText?.contains(container) || els.sourceText?.contains(container);

  if (!isInsideReader) {
    hideSelectionTooltip();
    return;
  }

  selectedQuoteText = text;
  const rect = range.getBoundingClientRect();
  if (els.selectionTooltip) {
    els.selectionTooltip.style.top = `${rect.top + window.scrollY}px`;
    els.selectionTooltip.style.left = `${rect.left + rect.width / 2 + window.scrollX}px`;
    els.selectionTooltip.hidden = false;
  }
}

function hideSelectionTooltip() {
  if (els.selectionTooltip) els.selectionTooltip.hidden = true;
}

function selectedParagraphIndex() {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount <= 0) return 0;
  const node = selection.getRangeAt(0).startContainer;
  const parEl = node.nodeType === 1
    ? node.closest(".tts-paragraph-highlight")
    : node.parentElement?.closest(".tts-paragraph-highlight");
  return parEl && parEl.dataset.parIndex !== undefined ? Number(parEl.dataset.parIndex) || 0 : 0;
}

let pendingTargetParagraph = null;

function scrollToParagraph(parIndex, options = { highlight: true }) {
  if (parIndex === null || parIndex === undefined || isNaN(parIndex) || parIndex < 0) return;
  const attemptScroll = (retries = 4) => {
    const pEl = els.translationText?.querySelector(`.tts-paragraph-highlight[data-par-index="${parIndex}"]`);
    if (pEl) {
      pEl.scrollIntoView({ behavior: "smooth", block: "center" });
      if (options.highlight) {
        pEl.classList.remove("report-target-highlight");
        void pEl.offsetWidth;
        pEl.classList.add("report-target-highlight");
        setTimeout(() => {
          pEl.classList.remove("report-target-highlight");
        }, 5000);
      }
    } else if (retries > 0) {
      setTimeout(() => attemptScroll(retries - 1), 150);
    }
  };
  requestAnimationFrame(() => requestAnimationFrame(() => attemptScroll()));
}

window.addEventListener("reader:jump-paragraph", (e) => {
  const { bookId, chapter, paragraph } = e.detail || {};
  if (Number.isFinite(paragraph) && paragraph >= 0) {
    pendingTargetParagraph = paragraph;
  }
  const chIdx = Math.max(0, (Number(chapter) || 1) - 1);
  const currentClean = state.bookId ? cleanBookId(state.bookId) : "";
  const targetClean = bookId ? cleanBookId(bookId) : "";
  if ((state.bookId === bookId || currentClean === targetClean) && state.currentIndex === chIdx) {
    if (pendingTargetParagraph !== null) {
      scrollToParagraph(pendingTargetParagraph);
      pendingTargetParagraph = null;
    }
  } else if (state.bookId === bookId || currentClean === targetClean) {
    goToChapter(chIdx);
  }
});

let activeReportText = "";
let activeReportParIndex = 0;
let activeReportIssueType = "residual_han";
let activeReportIssueDesc = "Còn sót chữ Hán";

function openReaderReportModal(text) {
  if (!els.readerReportDialog) return;
  activeReportText = String(text || "").trim();
  activeReportParIndex = selectedParagraphIndex();
  activeReportIssueType = "residual_han";
  activeReportIssueDesc = "Còn sót chữ Hán";

  if (els.readerReportMeta) {
    const chLabel = displayChapterTitle(state.currentIndex);
    els.readerReportMeta.textContent = `${chLabel} · Đoạn ${activeReportParIndex + 1}`;
  }
  if (els.readerReportQuote) {
    els.readerReportQuote.textContent = activeReportText.length > 240
      ? activeReportText.slice(0, 240) + "..."
      : activeReportText;
  }
  if (els.readerReportNote) {
    els.readerReportNote.value = "";
  }
  if (els.readerReportOptions) {
    els.readerReportOptions.querySelectorAll(".report-option-btn").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.type === activeReportIssueType);
    });
  }

  els.readerReportDialog.showModal();
}

function initReaderReportModal() {
  els.readerReportClose?.addEventListener("click", () => els.readerReportDialog?.close());
  els.readerReportCancel?.addEventListener("click", () => els.readerReportDialog?.close());
  els.readerReportDialog?.addEventListener("click", (e) => {
    if (e.target === els.readerReportDialog) els.readerReportDialog?.close();
  });

  els.readerReportOptions?.addEventListener("click", (e) => {
    const btn = e.target.closest(".report-option-btn");
    if (!btn || !btn.dataset.type) return;
    activeReportIssueType = btn.dataset.type;
    activeReportIssueDesc = btn.dataset.desc || btn.textContent.trim();
    els.readerReportOptions.querySelectorAll(".report-option-btn").forEach((b) => {
      b.classList.toggle("is-active", b === btn);
    });
  });

  els.readerReportForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (els.readerReportSubmit) els.readerReportSubmit.disabled = true;

    const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
    if (!bookId) {
      showToast("Không xác định được truyện để gửi báo lỗi.");
      if (els.readerReportSubmit) els.readerReportSubmit.disabled = false;
      return;
    }

    const extraNote = String(els.readerReportNote?.value || "").trim();
    const finalNote = extraNote ? `${activeReportIssueDesc}: ${extraNote}` : activeReportIssueDesc;

    try {
      const res = await fetch("/api/reader/report-issue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bookId,
          bookTitle: state.title || libraryState.detailBook?.title || "",
          chapterIndex: state.currentIndex,
          chapterTitle: displayChapterTitle(state.currentIndex),
          paragraphIndex: activeReportParIndex,
          issueType: activeReportIssueType,
          selectedText: activeReportText,
          note: finalNote
        })
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(result.error || result.message || "Không thể gửi báo lỗi.");
      els.readerReportDialog?.close();
      showToast("✓ Đã gửi báo lỗi tới hàng chờ biên tập.");
    } catch (err) {
      console.warn("Unable to submit reader issue:", err);
      showToast(err.message || "Không thể gửi báo lỗi.");
    } finally {
      if (els.readerReportSubmit) els.readerReportSubmit.disabled = false;
    }
  });
}

async function refreshQuoteCard() {
  if (!els.quoteCanvas || !activeQuoteText) return;
  const bookTitle = state.title || libraryState.detailBook?.title || "Trạm Chữ";
  const author = libraryState.detailBook?.author || "";
  const chapterTitle = displayChapterTitle(state.currentIndex);
  const profile = getReaderProfile();
  const nickname = getReaderNickname();
  const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
  const chNum = state.currentIndex + 1;
  const shareUrl = bookId ? `${window.location.origin}/?book=${encodeURIComponent(bookId)}&ch=${chNum}` : window.location.origin;

  await renderQuoteCard({
    canvas: els.quoteCanvas,
    quote: activeQuoteText,
    bookTitle,
    author,
    chapterTitle,
    readerNickname: nickname,
    readerRankTitle: profile.title,
    theme: currentQuoteTheme,
    format: currentQuoteFormat,
    shareUrl
  });

  if (els.quotePreviewImg) {
    els.quotePreviewImg.src = els.quoteCanvas.toDataURL("image/png");
  }
}

async function openQuoteCardModal(text) {
  if (!els.quoteCanvas || !els.quoteDialog) return;
  activeQuoteText = text;
  await refreshQuoteCard();
  els.quoteDialog.showModal();
}

function initCrossDeviceQrController() {
  els.crossDeviceQrBtn?.addEventListener("click", () => {
    if (!els.crossDeviceQrCanvas || !els.crossDeviceQrDialog) return;
    const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
    const chNum = state.currentIndex + 1;
    const url = `${window.location.origin}/#read/${encodeURIComponent(bookId)}/${chNum}`;

    drawQRCodeToCanvas(els.crossDeviceQrCanvas, url, {
      width: 240,
      margin: 2,
      colorDark: "#130f24",
      colorLight: "#ffffff"
    });

    els.crossDeviceQrDialog.showModal();
  });

  els.crossDeviceQrClose?.addEventListener("click", () => els.crossDeviceQrDialog?.close());
  els.crossDeviceQrDialog?.addEventListener("click", (e) => {
    if (e.target === els.crossDeviceQrDialog) els.crossDeviceQrDialog.close();
  });
}

function openGlossarySuggestionModal(sourceText) {
  if (!els.suggestGlossaryDialog) return;
  if (els.suggestSourceTerm) els.suggestSourceTerm.value = sourceText.slice(0, 80);
  if (els.suggestTranslationTerm) els.suggestTranslationTerm.value = "";
  if (els.suggestNote) els.suggestNote.value = "";
  els.suggestGlossaryDialog.showModal();
}

function initGlossarySuggestionController() {
  els.suggestGlossaryClose?.addEventListener("click", () => els.suggestGlossaryDialog?.close());
  els.suggestGlossaryCancel?.addEventListener("click", () => els.suggestGlossaryDialog?.close());
  els.suggestGlossaryDialog?.addEventListener("click", (e) => {
    if (e.target === els.suggestGlossaryDialog) els.suggestGlossaryDialog.close();
  });

  els.suggestGlossaryForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const sourceTerm = els.suggestSourceTerm?.value.trim();
    const suggestedTerm = els.suggestTranslationTerm?.value.trim();
    const note = els.suggestNote?.value.trim();
    if (!sourceTerm || !suggestedTerm) return;

    const bookId = state.mode === "cdn" ? bookIdFromState() : (state.bookId || "general");

    const accessToken = authClient?.getSession()?.accessToken || "";
    if (SUPABASE_URL && SUPABASE_ANON_KEY && accessToken) {
      try {
        const res = await fetch(`${SUPABASE_URL}/rest/v1/glossary_suggestions`, {
          method: "POST",
          headers: {
            apikey: SUPABASE_ANON_KEY,
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal"
          },
          body: JSON.stringify({
            book_id: bookId,
            source_term: sourceTerm,
            suggested_term: suggestedTerm,
            context_snippet: selectedQuoteText.slice(0, 150),
            note: note || ""
          })
        });
        if (res.ok) {
          showToast("✓ Cảm ơn bạn! Đã gửi gợi ý thuật ngữ tới ban biên tập.");
          els.suggestGlossaryDialog?.close();
          return;
        }
      } catch (err) {
        console.warn("Unable to submit glossary suggestion:", err);
      }
    }
    showToast("✓ Đã ghi nhận gợi ý thuật ngữ của bạn.");
    els.suggestGlossaryDialog?.close();
  });
}

function initCommentsController() {
  els.commentsDrawerClose?.addEventListener("click", closeCommentsDrawer);
  els.commentsOverlay?.addEventListener("click", closeCommentsDrawer);

  els.commentForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const content = els.commentContentInput?.value.trim();
    const author = els.commentAuthorInput?.value.trim() || "Độc giả";
    if (!content) return;

    const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
    const chIdx = state.currentIndex;
    const parIdx = activeCommentParagraphIndex;
    const profile = getReaderProfile();
    const authorWithRank = `[${profile.title}] ${author}`;

    try {
      if (els.commentSubmitBtn) els.commentSubmitBtn.disabled = true;
      await postComment({
        supabaseUrl: SUPABASE_URL,
        supabaseKey: SUPABASE_ANON_KEY,
        accessToken: authClient?.getSession()?.accessToken || "",
        bookId,
        chapterIndex: chIdx,
        paragraphIndex: parIdx,
        authorName: authorWithRank,
        content
      });

      if (els.commentContentInput) els.commentContentInput.value = "";
      localStorage.setItem("epubTranslator.commentAuthor", author);
      
      const expResult = addReaderExp(20, "comment");
      if (expResult.leveledUp) {
        showToast(`🎉 CHÚC MỪNG! Bạn đã thăng cấp: ${expResult.title}!`, 4000);
      }
      updateRankBadgeUI();
      showToast("✓ Đã đăng bình luận (+20 EXP)");

      await renderCommentsListForParagraph(bookId, chIdx, parIdx);
      await updateParagraphCommentBadge(parIdx);
    } catch (err) {
      showToast(err.message || "Không thể gửi bình luận");
    } finally {
      if (els.commentSubmitBtn) els.commentSubmitBtn.disabled = false;
    }
  });

  const savedAuthor = localStorage.getItem("epubTranslator.commentAuthor");
  if (savedAuthor && els.commentAuthorInput) {
    els.commentAuthorInput.value = savedAuthor;
  }
}

async function openCommentsDrawer(parIndex, parText) {
  if (!els.commentsDrawer) return;
  activeCommentParagraphIndex = parIndex;
  if (els.commentsDrawerTitle) els.commentsDrawerTitle.textContent = `Đoạn ${parIndex + 1}`;
  if (els.commentsSnippet) els.commentsSnippet.textContent = `"${parText.slice(0, 100)}${parText.length > 100 ? "..." : ""}"`;

  updateRankBadgeUI();
  els.commentsDrawer.hidden = false;
  if (els.commentsOverlay) els.commentsOverlay.hidden = false;

  const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
  const chIdx = state.currentIndex;
  await renderCommentsListForParagraph(bookId, chIdx, parIndex);
}

function closeCommentsDrawer() {
  if (els.commentsDrawer) els.commentsDrawer.hidden = true;
  if (els.commentsOverlay) els.commentsOverlay.hidden = true;
}

async function renderCommentsListForParagraph(bookId, chIdx, parIdx) {
  if (!els.commentsList) return;
  const grouped = await fetchChapterComments({
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_ANON_KEY,
    bookId,
    chapterIndex: chIdx
  });

  const list = grouped.get(parIdx) || [];
  if (!list.length) {
    els.commentsList.innerHTML = `<p class="comments-empty">Chưa có bình luận nào cho đoạn này. Hãy là người đầu tiên!</p>`;
    return;
  }

  els.commentsList.innerHTML = "";
  list.forEach((c) => {
    const item = document.createElement("div");
    item.className = "comment-item";
    const timeStr = c.created_at ? new Date(c.created_at).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" }) : "";
    
    const rawName = String(c.author_name || "Độc giả");
    const rankMatch = rawName.match(/^\[(.*?)\]\s*(.*)$/);
    let authorDisplay = "";
    if (rankMatch) {
      const badgeTitle = escapeHtml(rankMatch[1]);
      const cleanName = escapeHtml(rankMatch[2] || "Độc giả");
      authorDisplay = `<span class="comment-rank-badge rank-4">[${badgeTitle}]</span><span class="comment-author-name">${cleanName}</span>`;
    } else {
      authorDisplay = `<span class="comment-author-name">${escapeHtml(rawName)}</span>`;
    }

    item.innerHTML = `
      <div class="comment-header">
        <span class="comment-author">${authorDisplay}</span>
        <span class="comment-time">${timeStr}</span>
      </div>
      <div class="comment-body">${escapeHtml(c.content)}</div>
    `;
    els.commentsList.appendChild(item);
  });
  els.commentsList.scrollTop = els.commentsList.scrollHeight;
}

async function attachCommentBubblesToChapter(bookId, chapterIndex) {
  const paragraphs = els.translationText.querySelectorAll(".tts-paragraph-highlight");
  if (!paragraphs.length) return;

  let grouped = new Map();
  if (SUPABASE_URL && SUPABASE_ANON_KEY) {
    try {
      grouped = await fetchChapterComments({
        supabaseUrl: SUPABASE_URL,
        supabaseKey: SUPABASE_ANON_KEY,
        bookId,
        chapterIndex
      });
    } catch (e) {
      console.warn("Unable to attach comment bubbles:", e);
    }
  }

  paragraphs.forEach((pEl, i) => {
    pEl.querySelector(".paragraph-comment-bubble")?.remove();
    const count = (grouped.get(i) || []).length;
    const bubble = document.createElement("span");
    bubble.className = count > 0 ? "paragraph-comment-bubble" : "paragraph-comment-bubble is-empty";
    bubble.textContent = count > 0 ? `💬 ${count}` : "💬";
    bubble.title = count > 0 ? `${count} bình luận` : "Thêm bình luận cho đoạn này";
    bubble.addEventListener("click", (e) => {
      e.stopPropagation();
      openCommentsDrawer(i, pEl.textContent);
    });
    pEl.appendChild(bubble);
  });
}

async function updateParagraphCommentBadge(parIdx) {
  const pEl = els.translationText.querySelector(`.tts-paragraph-highlight[data-par-index="${parIdx}"]`);
  if (!pEl) return;
  const bookId = state.mode === "cdn" ? bookIdFromState() : state.bookId;
  const grouped = await fetchChapterComments({
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_ANON_KEY,
    bookId,
    chapterIndex: state.currentIndex
  });
  const count = (grouped.get(parIdx) || []).length;
  pEl.querySelector(".paragraph-comment-bubble")?.remove();
  const bubble = document.createElement("span");
  bubble.className = count > 0 ? "paragraph-comment-bubble" : "paragraph-comment-bubble is-empty";
  bubble.textContent = count > 0 ? `💬 ${count}` : "💬";
  bubble.title = count > 0 ? `${count} bình luận` : "Thêm bình luận cho đoạn này";
  bubble.addEventListener("click", (e) => {
    e.stopPropagation();
    openCommentsDrawer(parIdx, pEl.textContent);
  });
  pEl.appendChild(bubble);
}

function initStreakTracker() {
  const STREAK_KEY = "epubTranslator.readingStreak";
  const STREAK_DATE_KEY = "epubTranslator.lastStreakDate";

  const today = new Date().toISOString().slice(0, 10);
  const lastDate = localStorage.getItem(STREAK_DATE_KEY);
  let streak = Number(localStorage.getItem(STREAK_KEY) || 1);

  if (lastDate) {
    const diffDays = Math.round((new Date(today) - new Date(lastDate)) / (1000 * 60 * 60 * 24));
    if (diffDays === 1) {
      streak += 1;
      localStorage.setItem(STREAK_KEY, String(streak));
      localStorage.setItem(STREAK_DATE_KEY, today);
      addReaderExp(50, "streak");
    } else if (diffDays > 1) {
      streak = 1;
      localStorage.setItem(STREAK_KEY, "1");
      localStorage.setItem(STREAK_DATE_KEY, today);
    }
  } else {
    localStorage.setItem(STREAK_KEY, "1");
    localStorage.setItem(STREAK_DATE_KEY, today);
    addReaderExp(50, "streak_first");
  }

  if (els.streakBadge && els.streakDays) {
    els.streakBadge.hidden = false;
    els.streakDays.textContent = `${streak} ngày`;
  }
  updateRankBadgeUI();
}

function initSponsorController() {
  const SPONSOR_DISMISSED_KEY = "epubTranslator.hideSponsorSlot";

  function openSponsorModal() {
    if (!els.sponsorDialog) return;
    // Move to body before showModal: transformed/contained reader ancestors on
    // mobile Chromium can paint only the backdrop while clipping the dialog.
    if (els.sponsorDialog.parentElement !== document.body) document.body.appendChild(els.sponsorDialog);
    if (!els.sponsorDialog.open) els.sponsorDialog.showModal();
    requestAnimationFrame(() => els.sponsorDialogClose?.focus({ preventScroll: true }));
  }

  function closeSponsorModal() {
    els.sponsorDialog?.close();
  }

  els.sponsorOpenBtn?.addEventListener("click", openSponsorModal);
  els.sponsorSlotTriggerBtn?.addEventListener("click", openSponsorModal);
  els.sponsorDialogClose?.addEventListener("click", closeSponsorModal);
  els.sponsorDialog?.addEventListener("click", (e) => {
    if (e.target === els.sponsorDialog) closeSponsorModal();
  });

  els.sponsorSlotDismissBtn?.addEventListener("click", () => {
    if (els.chapterSponsorSlot) els.chapterSponsorSlot.hidden = true;
    sessionStorage.setItem(SPONSOR_DISMISSED_KEY, "1");
  });

  if (sessionStorage.getItem(SPONSOR_DISMISSED_KEY) === "1") {
    if (els.chapterSponsorSlot) els.chapterSponsorSlot.hidden = true;
  }
}

function initDmcaController() {
  function openDmca() {
    els.dmcaModal?.showModal();
  }
  function closeDmca() {
    els.dmcaModal?.close();
  }
  els.dmcaOpenBtn?.addEventListener("click", openDmca);
  els.dmcaCloseBtn?.addEventListener("click", closeDmca);
  els.dmcaModal?.addEventListener("click", (e) => {
    if (e.target === els.dmcaModal) closeDmca();
  });
}

function updateRankBadgeUI() {
  const profile = getReaderProfile();
  const nickname = getReaderNickname();
  const myNickname = nickname || getAuthUser()?.user_metadata?.full_name || getAuthUser()?.fullName || getAuthUser()?.email?.split("@")[0] || "Ẩn danh đạo hữu";

  // Topbar badge
  if (els.rankBadgeIcon) els.rankBadgeIcon.textContent = profile.schoolIcon;
  if (els.rankBadgeTitle) els.rankBadgeTitle.textContent = profile.title;
  if (els.readerRankBadge) {
    els.readerRankBadge.className = `reader-rank-badge ${profile.badgeClass}`;
  }

  // Reader topbar badge
  if (els.readerTopRankIcon) els.readerTopRankIcon.textContent = profile.schoolIcon;
  if (els.readerTopRankTitle) els.readerTopRankTitle.textContent = profile.title;
  if (els.readerTopRankBtn) {
    els.readerTopRankBtn.className = `tool-button reader-top-rank-btn ${profile.badgeClass}`;
  }

  // Comment drawer trigger
  if (els.commentRankIcon) els.commentRankIcon.textContent = profile.schoolIcon;
  if (els.commentRankText) els.commentRankText.textContent = profile.title;

  // Dialog current card
  if (els.rankModalIcon) els.rankModalIcon.textContent = profile.schoolIcon;
  if (els.rankModalIconProfile) els.rankModalIconProfile.textContent = profile.schoolIcon;
  if (els.rankModalSchool) els.rankModalSchool.textContent = profile.schoolName;
  if (els.rankModalTitle) els.rankModalTitle.textContent = `${profile.title} (Cấp ${profile.levelNumber})`;
  if (els.rankModalTotalExp) els.rankModalTotalExp.textContent = `${profile.exp.toLocaleString("vi-VN")} EXP`;
  if (els.rankModalProgressFill) els.rankModalProgressFill.style.width = `${profile.progressPct}%`;
  if (els.rankModalProgressLabel) {
    els.rankModalProgressLabel.textContent = profile.nextMinExp
      ? `${profile.exp.toLocaleString("vi-VN")} / ${profile.nextMinExp.toLocaleString("vi-VN")} EXP để đột phá`
      : "Đã đạt cảnh giới tối cao";
  }
  if (els.rankModalNextTitle) {
    els.rankModalNextTitle.textContent = profile.nextTitle ? `Cảnh giới kế: ${profile.nextTitle}` : "Đỉnh phong tuyệt đối";
  }

  // Nickname input in dialog
  if (els.readerNicknameInput) {
    els.readerNicknameInput.value = nickname;
  }

  // User standing footer in dialog
  if (els.myStandingName) els.myStandingName.textContent = myNickname;
  if (els.myStandingBadge) {
    els.myStandingBadge.textContent = `[${profile.title}]`;
    els.myStandingBadge.className = `reader-rank-badge ${profile.badgeClass}`;
  }
  if (els.myStandingIcon) els.myStandingIcon.textContent = profile.schoolIcon;
  const chaptersRead = getStoredChaptersRead();
  if (els.myStandingMeta) {
    els.myStandingMeta.textContent = `${profile.exp.toLocaleString("vi-VN")} Tu Vi · ${chaptersRead} chương`;
  }

  // Highlight active school card in dialog
  if (els.schoolCardsGrid) {
    els.schoolCardsGrid.querySelectorAll(".school-card").forEach((card) => {
      const isCurrent = card.dataset.school === profile.school;
      card.classList.toggle("is-active", isCurrent);
    });
  }
}

let currentLeaderboardSchool = "all";
let activeRankHubTab = "profile";

function switchRankHubTab(tabName) {
  activeRankHubTab = tabName;
  const isLeaderboard = tabName === "leaderboard";

  if (els.rankTabLeaderboard) {
    els.rankTabLeaderboard.classList.toggle("active", isLeaderboard);
    els.rankTabLeaderboard.setAttribute("aria-selected", String(isLeaderboard));
  }
  if (els.rankTabProfile) {
    els.rankTabProfile.classList.toggle("active", !isLeaderboard);
    els.rankTabProfile.setAttribute("aria-selected", String(!isLeaderboard));
  }

  if (els.rankPanelLeaderboard) els.rankPanelLeaderboard.hidden = !isLeaderboard;
  if (els.rankPanelProfile) els.rankPanelProfile.hidden = isLeaderboard;

  if (isLeaderboard) {
    renderLeaderboardData(currentLeaderboardSchool);
  } else {
    updateRankBadgeUI();
  }
}

async function renderLeaderboardData(school = "all") {
  currentLeaderboardSchool = school;

  if (els.rankPanelLeaderboard) {
    els.rankPanelLeaderboard.querySelectorAll(".leaderboard-pill").forEach((pill) => {
      pill.classList.toggle("active", pill.dataset.school === school);
    });
  }

  const profile = getReaderProfile();
  const myUid = getAuthUser()?.id || getReaderId();
  const myExp = profile.exp;
  const nickname = getReaderNickname();
  const myNickname = nickname || getAuthUser()?.user_metadata?.full_name || getAuthUser()?.fullName || getAuthUser()?.email?.split("@")[0] || "Ẩn danh đạo hữu";

  // Render bottom user standing
  if (els.myStandingName) els.myStandingName.textContent = myNickname;
  if (els.myStandingBadge) {
    els.myStandingBadge.textContent = `[${profile.title}]`;
    els.myStandingBadge.className = `reader-rank-badge ${profile.badgeClass}`;
  }
  if (els.myStandingIcon) els.myStandingIcon.textContent = profile.schoolIcon;
  const chaptersRead = getStoredChaptersRead();
  if (els.myStandingMeta) {
    els.myStandingMeta.textContent = `${myExp.toLocaleString("vi-VN")} Tu Vi · ${chaptersRead} chương`;
  }
  if (els.readerNicknameInput) els.readerNicknameInput.value = nickname;

  const items = await fetchLeaderboard({
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_ANON_KEY,
    school,
    limit: 20
  });

  const myIdx = items.findIndex((item) => item.id === myUid);
  const rankStr = myIdx >= 0 ? `#${myIdx + 1}` : items.length > 0 ? `> #${items.length}` : "#1";
  if (els.myStandingRankNumber) els.myStandingRankNumber.textContent = rankStr;

  // Render Podium (Top 3)
  if (els.leaderboardPodium) {
    els.leaderboardPodium.innerHTML = "";
    if (items.length > 0) {
      const top3 = items.slice(0, 3);
      const podiumSlots = [
        { rank: 2, medal: "🥈", cls: "podium-rank-2", item: top3[1] },
        { rank: 1, medal: "🥇", cls: "podium-rank-1", item: top3[0] },
        { rank: 3, medal: "🥉", cls: "podium-rank-3", item: top3[2] }
      ];

      podiumSlots.forEach(({ rank, medal, cls, item }) => {
        if (!item) return;
        const slot = document.createElement("div");
        slot.className = `podium-slot ${cls}`;
        const avatarLetter = escapeHtml((item.display_name || "Đ")[0].toUpperCase());
        const avatarUrl = safeAvatarUrl(item.avatar_url);
        const badgeClass = safeRankBadgeClass(item.badge_class);
        slot.innerHTML = `
          <span class="podium-medal">${medal}</span>
          <div class="podium-avatar">
            ${avatarUrl ? `<img src="${escapeHtml(avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;">` : `<span>${avatarLetter}</span>`}
          </div>
          <strong class="podium-name">${escapeHtml(item.display_name || "Ẩn danh")}</strong>
          <span class="reader-rank-badge ${badgeClass} podium-badge">[${escapeHtml(item.level_title || 'Phàm Nhân')}]</span>
          <span class="podium-exp">${Number(item.exp || 0).toLocaleString("vi-VN")} Tu Vi</span>
          <small class="podium-chapters">${Number(item.chapters_read || 0)} chương</small>
        `;
        els.leaderboardPodium.appendChild(slot);
      });
    }
  }

  // Render Top 4-20 List
  if (els.leaderboardList) {
    els.leaderboardList.innerHTML = "";
    const rest = items.slice(3);
    if (els.leaderboardEmpty) els.leaderboardEmpty.hidden = items.length > 0;

    rest.forEach((item, idx) => {
      const rank = idx + 4;
      const li = document.createElement("li");
      li.className = `leaderboard-item ${item.id === myUid ? 'is-me' : ''}`;
      const avatarLetter = escapeHtml((item.display_name || "Đ")[0].toUpperCase());
      const avatarUrl = safeAvatarUrl(item.avatar_url);
      const badgeClass = safeRankBadgeClass(item.badge_class);
      li.innerHTML = `
        <span class="lb-rank">#${rank}</span>
        <div class="lb-avatar">
          ${avatarUrl ? `<img src="${escapeHtml(avatarUrl)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%">` : `<span>${avatarLetter}</span>`}
        </div>
        <div class="lb-info">
          <div class="lb-name-row">
            <strong class="lb-name">${escapeHtml(item.display_name || "Ẩn danh")}</strong>
            <span class="reader-rank-badge ${badgeClass}">[${escapeHtml(item.level_title || 'Phàm Nhân')}]</span>
          </div>
          <small class="lb-meta">${Number(item.chapters_read || 0)} chương đã luyện</small>
        </div>
        <div class="lb-score">
          <strong class="lb-exp">${Number(item.exp || 0).toLocaleString("vi-VN")}</strong>
          <small class="lb-chapters">Tu Vi</small>
        </div>
      `;
      els.leaderboardList.appendChild(li);
    });
  }
}

function initReaderRankController() {
  updateRankBadgeUI();

  function openRankModal(defaultTab = "profile") {
    updateRankBadgeUI();
    switchRankHubTab(defaultTab);
    els.rankSchoolDialog?.showModal();
    syncReaderRank(false).catch(() => {});
  }

  function closeRankModal() {
    els.rankSchoolDialog?.close();
  }

  els.readerRankBadge?.addEventListener("click", () => openRankModal("profile"));
  els.readerTopRankBtn?.addEventListener("click", () => openRankModal("profile"));
  els.commentRankTriggerBtn?.addEventListener("click", () => openRankModal("profile"));
  els.rankSchoolClose?.addEventListener("click", closeRankModal);
  els.rankSchoolDialog?.addEventListener("click", (e) => {
    if (e.target === els.rankSchoolDialog) closeRankModal();
  });

  els.rankTabLeaderboard?.addEventListener("click", () => switchRankHubTab("leaderboard"));
  els.rankTabProfile?.addEventListener("click", () => switchRankHubTab("profile"));

  els.myStandingEditNameBtn?.addEventListener("click", () => {
    switchRankHubTab("profile");
    setTimeout(() => {
      els.readerNicknameInput?.focus();
      els.readerNicknameInput?.select();
    }, 150);
  });

  async function handleSaveNickname() {
    const raw = els.readerNicknameInput?.value || "";
    const clean = setReaderNickname(raw);
    if (els.commentAuthorInput) els.commentAuthorInput.value = clean;
    updateRankBadgeUI();
    showToast(clean ? `✓ Đã lưu đạo hiệu: ${clean}` : "✓ Đã đặt lại đạo hiệu mặc định", 2500);
    await syncReaderRank(true);
  }

  els.saveNicknameBtn?.addEventListener("click", handleSaveNickname);
  els.readerNicknameInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSaveNickname();
    }
  });

  els.rankPanelLeaderboard?.addEventListener("click", (e) => {
    const pill = e.target.closest(".leaderboard-pill");
    if (!pill || !pill.dataset.school) return;
    renderLeaderboardData(pill.dataset.school);
  });

  els.schoolCardsGrid?.addEventListener("click", async (e) => {
    const card = e.target.closest(".school-card");
    if (!card || !card.dataset.school) return;
    const schoolId = card.dataset.school;
    const newProfile = setRankSchool(schoolId);
    updateRankBadgeUI();
    showToast(`✓ Đã chuyển sang ${newProfile.schoolName}: [${newProfile.title}]`, 3000);
    await syncReaderRank(true);
  });
}

function syncReaderRank(force = false) {
  return syncReaderLeaderboard({
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_ANON_KEY,
    accessToken: authClient?.getSession()?.accessToken || "",
    user: getAuthUser(),
    force
  });
}

function registerServiceWorker() {
  const refreshForegroundData = async () => {
    if (document.visibilityState === "hidden") return;
    const now = Date.now();
    if (now - lastForegroundDataRefresh < 5000) return;
    lastForegroundDataRefresh = now;
    if (state.mode === "cdn" && state.bookId && !els.readerView.hidden) {
      await refreshOpenCdnBook().catch((error) => console.warn("Không làm mới được chương đang đọc.", error));
    } else {
      await loadLibraryManifest().catch(() => {});
    }
  };
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) refreshForegroundData();
  });
  window.addEventListener("focus", refreshForegroundData);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshForegroundData();
  });

  if ("serviceWorker" in navigator && typeof window !== "undefined" && window.location.protocol.startsWith("http")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker
        .register("/sw.js")
        .then((reg) => {
          // Check for SW updates on window focus or visibilitychange
          window.addEventListener("focus", () => reg.update().catch(() => {}));
          document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") {
              reg.update().catch(() => {});
            }
          });

          reg.addEventListener("updatefound", () => {
            const newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener("statechange", () => {
              if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
                newWorker.postMessage({ type: "SKIP_WAITING" });
              }
            });
          });
        })
        .catch(() => {});

      navigator.serviceWorker.addEventListener("controllerchange", () => {
        loadLibraryManifest().catch(() => {});
      });
    });
  }

  els.forceRefreshAppBtn?.addEventListener("click", async () => {
    showToast("Đang làm mới dữ liệu & kiểm tra truyện mới...");
    if ("caches" in window) {
      try {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      } catch {}
    }
    if ("serviceWorker" in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update().catch(() => {});
    }
    await loadLibraryManifest();
    showToast("✓ Đã cập nhật truyện và giao diện mới nhất!");
  });
}

// Translations live in their own object store, so switching chapters reads and
// writes a single small record instead of the whole book.
function loadCachedTranslation() {
  const index = state.currentIndex;
  const bookId = state.bookId;
  const inMemory = state.translations[index];
  if (typeof inMemory === "string") {
    renderTranslation(inMemory, index);
    return;
  }

  renderTranslation("", index);
  readTranslation(bookId, index)
    .then((cached) => {
      if (!cached || bookId !== state.bookId || index !== state.currentIndex) return;
      state.translations[index] = cached;
      renderTranslation(cached, index);
    })
    .catch((error) => console.warn("Unable to read the cached translation.", error));
}

function renderTranslation(cached, index) {
  const chapter = state.chapters[index];
  if (cached && chapter && !isUsableTranslation(chapter.text, cached)) {
    delete state.translations[index];
    deleteTranslation(state.bookId, index).catch(() => {});
    cached = "";
  }

  if (cached) {
    const displayText = renderReaderText(cached);

    els.translationText.classList.remove("empty", "status-error", "is-loading");
    els.outputStatus.textContent = "Đã lưu";
    els.translateButton.hidden = true;
    els.retranslateButton.hidden = false;

    if (ttsEngine && (ttsEngine.isPlaying || ttsEngine.isLoading) && !ttsEngine.isPaused) {
      startTTSFromCurrent();
    }

    const extracted = extractTitleFromContent(displayText);
    if (extracted && chapter && chapter.translatedTitle !== extracted) {
      chapter.translatedTitle = extracted;
      syncChapterUiTitle(index);
    }
    attachCommentBubblesToChapter(state.bookId, index);
    if (pendingTargetParagraph !== null && Number.isFinite(pendingTargetParagraph)) {
      const par = pendingTargetParagraph;
      pendingTargetParagraph = null;
      scrollToParagraph(par);
    }
  } else {
    els.translationText.textContent = "Chưa có bản dịch.";
    els.translationText.classList.add("empty");
    els.translationText.classList.remove("status-error", "is-loading");
    els.outputStatus.textContent = "Chờ dịch";
    els.translateButton.hidden = false;
    els.retranslateButton.hidden = true;
  }
}

function renderReaderText(text) {
  const normalized = normalizeReaderText(text);
  const watermarked = applyInvisibleWatermark(normalized);
  const paragraphs = splitReaderParagraphs(watermarked);
  els.translationText.innerHTML = "";
  paragraphs.forEach((pText, i) => {
    const pEl = document.createElement("p");
    pEl.className = "tts-paragraph-highlight";
    if (pText.startsWith("【") || /^[【(（].*[:：]/.test(pText)) {
      pEl.classList.add("system-stat-line");
    }
    pEl.dataset.parIndex = String(i);
    pEl.textContent = pText;
    pEl.addEventListener("click", () => {
      if (ttsEngine && ttsEngine.isPlaying) {
        ttsEngine.speakParagraph(i);
      }
    });
    els.translationText.appendChild(pEl);
  });
  return normalized;
}

async function translateCurrentChapter(force) {
  // CDN chapters arrive already translated. Guard so no reader can ever trigger
  // a Gemini call, even if a stale button is clicked.
  if (state.mode === "cdn") return;
  const chapter = state.chapters[state.currentIndex];
  if (!chapter) return;

  if (!force) {
    const cached = state.translations[state.currentIndex] || (await readTranslation(state.bookId, state.currentIndex));
    if (cached) {
      state.translations[state.currentIndex] = cached;
      renderTranslation(cached, state.currentIndex);
      return;
    }
  }
  setTranslationStatus("Processing document...");
  els.outputStatus.textContent = "Đang dịch";
  els.translateButton.disabled = true;
  els.retranslateButton.disabled = true;

  try {
    // On-demand translation needed a server that could call Gemini. Nothing in
    // this deployment can: translation happens once, during ingest, in GitHub
    // Actions, and the result is served as a static file. A chapter that arrives
    // untranslated is waiting in the queue, not waiting for a click.
    throw new Error(
      "Bản dịch được tạo sẵn khi thêm truyện, không dịch trực tiếp trên trang. Chương này đang trong hàng đợi dịch."
    );
  } catch (error) {
    setTranslationStatus(error.message, true);
  } finally {
    els.translateButton.disabled = false;
    els.retranslateButton.disabled = false;
  }
}

function setTranslationStatus(message, isError = false) {
  els.translationText.textContent = message;
  els.translationText.classList.toggle("status-error", isError);
  els.translationText.classList.toggle("empty", !isError);
  els.translationText.classList.toggle("is-loading", !isError);
  if (isError) els.outputStatus.textContent = "Lỗi";
}

function setBusy(message) {
  els.sourceText.textContent = message;
  els.translationText.textContent = "Chưa có bản dịch.";
  els.translationText.classList.add("empty");
  els.translationText.classList.remove("is-loading", "status-error");
  els.outputStatus.textContent = "Đang tải";
}

function resetReader(message) {
  state.bookId = "";
  state.fileName = "";
  state.title = "";
  state.cover = "";
  state.chapters = [];
  state.currentIndex = 0;
  state.translations = {};
  els.bookTitle.textContent = BRAND_NAME;
  els.bookMeta.textContent = message;
  els.readerBookCover.src = FALLBACK_BOOK_COVERS[1];
  els.sourceText.textContent = message;
  els.chapterCounter.textContent = "Chưa có mục lục";
  els.bottomChapterCounter.textContent = "Chưa có mục lục";
  els.paperTitle.textContent = "Nội dung chương";
  els.outputStatus.textContent = "Chờ dịch";
  els.progressLabel.textContent = "0%";
  els.progressBar.style.width = "0%";
  els.documentCount.textContent = "0";
  els.chapterJumpInput.value = "";
  els.chapterJumpInput.disabled = true;
  els.chapterJumpInput.max = "1";
  els.chapterJumpButton.disabled = true;
  els.chapterJumpTotal.textContent = "/ 0";
  els.chapterList.innerHTML = "";
  els.prevChapter.disabled = true;
  els.bottomPrevChapter.disabled = true;
  els.nextChapter.disabled = true;
  els.bottomNextChapter.disabled = true;
  els.translateButton.disabled = true;
}

// Only the small progress record is read at startup; the chapter text of every
// cached book used to be deserialised here just to fill the "continue" band.
async function loadRecentProgress() {
  try {
    libraryState.recentProgress = await readMostRecentProgress();
  } catch (error) {
    console.warn("Unable to read the local reading progress.", error);
  }
}

function applyCachedBook(cachedBook) {
  state.bookId = cachedBook.id;
  state.fileName = cachedBook.fileName || "";
  state.title = cachedBook.title || cachedBook.fileName || "Truyện đã lưu";
  state.cover = cachedBook.cover || fallbackCoverForBook({ id: state.bookId, title: state.title });
  state.chapters = Array.isArray(cachedBook.chapters) ? cachedBook.chapters : [];
  state.currentIndex = Number(cachedBook.currentIndex) || 0;
  state.translations = {};
  els.bookTitle.textContent = state.title;
  els.bookMeta.textContent = `${BRAND_NAME} · ${state.chapters.length} chương · Đã lưu trên thiết bị`;
  els.readerBookCover.src = coverImageUrl(state.cover);
  document.title = `${state.title} | ${BRAND_NAME}`;
}

function buildBookRecord() {
  const now = Date.now();
  return {
    id: state.bookId,
    fileName: state.fileName,
    title: state.title,
    cover: state.cover,
    chapters: state.chapters,
    createdAt: now,
    expiresAt: now + CACHE_TTL_MS
  };
}

function buildProgressRecord() {
  const now = Date.now();
  const storyNum = getStoryChapterNumber(state.currentIndex);
  const totalStory = getTotalStoryChapters();
  return {
    id: state.bookId,
    title: state.title,
    fileName: state.fileName,
    cover: state.cover,
    chapterCount: state.chapters.length,
    chapterTitle: displayChapterTitle(state.currentIndex),
    currentIndex: state.currentIndex,
    storyNumber: storyNum,
    totalStoryChapters: totalStory,
    lastOpenedAt: now,
    expiresAt: now + CACHE_TTL_MS
  };
}

const flushProgress = debounce(() => {
  const progress = libraryState.recentProgress;
  if (progress) putProgress(progress).catch((error) => console.warn("Unable to save reading progress.", error));
}, CACHE_WRITE_DEBOUNCE_MS);

// In-memory state updates right away so the library band stays accurate; only
// the IndexedDB write waits for the reader to settle on a chapter.
function saveProgressSoon() {
  if (!state.bookId || !state.chapters.length) return;
  libraryState.recentProgress = buildProgressRecord();
  flushProgress();
  if (userSync) {
    const pct = state.chapters.length ? Math.round(((state.currentIndex + 1) / state.chapters.length) * 100) : 0;
    userSync.saveProgress(state.bookId, {
      chapterIndex: state.currentIndex,
      chapterTitle: displayChapterTitle(state.currentIndex),
      progressPct: pct
    });
  }
}

async function touchCachedBook(cachedBook) {
  const now = Date.now();
  await putCachedBook({ ...cachedBook, chapters: state.chapters, expiresAt: now + CACHE_TTL_MS }).catch((error) =>
    console.warn("Unable to refresh the EPUB cache.", error)
  );
}

function openCacheDb() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB is not available."));
      return;
    }

    const request = indexedDB.open(CACHE_DB_NAME, CACHE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(CACHE_STORE)) {
        const store = db.createObjectStore(CACHE_STORE, { keyPath: "id" });
        store.createIndex("lastOpenedAt", "lastOpenedAt");
        store.createIndex("expiresAt", "expiresAt");
      }
      if (!db.objectStoreNames.contains(PROGRESS_STORE)) {
        const store = db.createObjectStore(PROGRESS_STORE, { keyPath: "id" });
        store.createIndex("lastOpenedAt", "lastOpenedAt");
      }
      if (!db.objectStoreNames.contains(TRANSLATION_STORE)) {
        const store = db.createObjectStore(TRANSLATION_STORE, { keyPath: "key" });
        store.createIndex("bookId", "bookId");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(storeName, mode, callback) {
  const db = await openCacheDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    let callbackResult;

    transaction.oncomplete = () => {
      db.close();
      resolve(callbackResult);
    };
    transaction.onerror = () => {
      db.close();
      reject(transaction.error);
    };
    transaction.onabort = () => {
      db.close();
      reject(transaction.error || new Error("IndexedDB transaction aborted."));
    };

    callbackResult = callback(transaction.objectStore(storeName), transaction);
  });
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function putCachedBook(cachedBook) {
  return withStore(CACHE_STORE, "readwrite", (store) => {
    store.put(cachedBook);
  });
}

async function readCachedBook(bookId) {
  const cachedBook = await withStore(CACHE_STORE, "readonly", (store) => requestToPromise(store.get(bookId)));
  if (!cachedBook || cachedBook.expiresAt <= Date.now()) return null;
  return cachedBook;
}

function putProgress(progress) {
  return withStore(PROGRESS_STORE, "readwrite", (store) => {
    store.put(progress);
  });
}

function readProgress(bookId) {
  return withStore(PROGRESS_STORE, "readonly", (store) => requestToPromise(store.get(bookId)));
}

function findProgressForBook(book) {
  if (!book || !book.id) return Promise.resolve(null);
  const rawId = book.id;
  const cleanId = String(rawId).replace(/^cdn:/, "").split(":")[0];

  return withStore(PROGRESS_STORE, "readonly", (store) => {
    return new Promise((resolve) => {
      const request = store.openCursor();
      let bestProgress = null;
      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor) {
          return resolve(bestProgress);
        }
        const val = cursor.value;
        const valId = String(val.id || "");
        if (
          valId === rawId ||
          valId === cleanId ||
          valId.startsWith(`cdn:${cleanId}:`) ||
          valId.startsWith(`library:${cleanId}:`) ||
          valId.includes(cleanId)
        ) {
          if (!bestProgress || (Number(val.lastOpenedAt) || 0) > (Number(bestProgress.lastOpenedAt) || 0)) {
            bestProgress = val;
          }
        }
        cursor.continue();
      };
      request.onerror = () => resolve(null);
    });
  }).catch(() => null);
}

// A reverse cursor stops at the first live record instead of loading them all.
function readMostRecentProgress() {
  return withStore(PROGRESS_STORE, "readonly", (store) => {
    const request = store.index("lastOpenedAt").openCursor(null, "prev");
    return new Promise((resolve, reject) => {
      const now = Date.now();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(null);
        const progress = cursor.value;
        if (progress.expiresAt > now && progress.chapterCount) return resolve(progress);
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
  });
}

function translationRecordKey(bookId, index) {
  return `${bookId}::${index}`;
}

async function readTranslation(bookId, index) {
  if (!bookId) return "";
  try {
    const record = await withStore(TRANSLATION_STORE, "readonly", (store) =>
      requestToPromise(store.get(translationRecordKey(bookId, index)))
    );
    if (record?.text) return record.text;
  } catch (error) {
    console.warn("Unable to read the translation store.", error);
  }
  return localStorage.getItem(`epubTranslator.translation.${bookId}.${index}`) || "";
}

function putTranslation(bookId, index, text) {
  if (!bookId) return Promise.resolve();
  return withStore(TRANSLATION_STORE, "readwrite", (store) => {
    store.put({ key: translationRecordKey(bookId, index), bookId, index, text, updatedAt: Date.now() });
  });
}

function deleteTranslation(bookId, index) {
  localStorage.removeItem(`epubTranslator.translation.${bookId}.${index}`);
  if (!bookId) return Promise.resolve();
  return withStore(TRANSLATION_STORE, "readwrite", (store) => {
    store.delete(translationRecordKey(bookId, index));
  });
}

async function deleteExpiredCachedBooks() {
  const now = Date.now();
  const expiredIds = await withStore(CACHE_STORE, "readonly", (store) =>
    requestToPromise(store.index("expiresAt").getAllKeys(IDBKeyRange.upperBound(now)))
  );
  if (!expiredIds.length) return;

  await withStore(CACHE_STORE, "readwrite", (store) => {
    expiredIds.forEach((id) => store.delete(id));
  });
  await withStore(PROGRESS_STORE, "readwrite", (store) => {
    expiredIds.forEach((id) => store.delete(id));
  });
  await withStore(TRANSLATION_STORE, "readwrite", (store) => {
    expiredIds.forEach((id) => {
      store.index("bookId").openKeyCursor(IDBKeyRange.only(id)).onsuccess = (event) => {
        const cursor = event.target.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
  });
}

// One-off move of v1 records, where every book carried its whole translation map.
async function migrateLegacyCache() {
  if (localStorage.getItem(LEGACY_MIGRATION_KEY) === "done") return;

  const books = await withStore(CACHE_STORE, "readonly", (store) => requestToPromise(store.getAll()));
  for (const book of books) {
    if (!Array.isArray(book.chapters) || !book.chapters.length) continue;
    const legacyTranslations = book.translations && typeof book.translations === "object" ? book.translations : {};

    for (const [index, text] of Object.entries(legacyTranslations)) {
      if (typeof text === "string" && text.trim()) await putTranslation(book.id, Number(index), text);
    }

    const currentIndex = Math.min(Number(book.currentIndex) || 0, book.chapters.length - 1);
    if (!(await readProgress(book.id))) {
      await putProgress({
        id: book.id,
        title: book.title || book.fileName || "Truyện đã lưu",
        fileName: book.fileName || "",
        cover: book.cover || "",
        chapterCount: book.chapters.length,
        chapterTitle: book.chapters[currentIndex]?.title || `Chương ${currentIndex + 1}`,
        currentIndex,
        lastOpenedAt: Number(book.lastOpenedAt) || Date.now(),
        expiresAt: Number(book.expiresAt) || Date.now() + CACHE_TTL_MS
      });
    }

    if ("translations" in book || "currentIndex" in book) {
      const { translations: _translations, currentIndex: _currentIndex, lastOpenedAt: _lastOpenedAt, ...rest } = book;
      await putCachedBook(rest);
    }
  }

  localStorage.setItem(LEGACY_MIGRATION_KEY, "done");
  if (!libraryState.recentProgress) {
    await loadRecentProgress();
    updateContinueReading();
  }
}

function currentChapterKey() {
  return `epubTranslator.currentChapter.${state.bookId}`;
}

function makeBookId(file) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function displayChapterTitle(index) {
  const chapter = state.chapters[index];
  if (!chapter) return `Chương ${index + 1}`;

  const content = state.translations[index] || (typeof chapter.text === "string" ? chapter.text : "");
  const storyNum = getStoryChapterNumber(index) || (index + 1);

  if (chapter.translatedTitle) return formatVietnameseChapterTitle(chapter.translatedTitle, storyNum, content);

  if (content) {
    const extracted = extractTitleFromContent(content);
    if (extracted) {
      chapter.translatedTitle = extracted;
      return formatVietnameseChapterTitle(extracted, storyNum, content);
    }
  }

  return formatVietnameseChapterTitle(chapter.title, storyNum, content);
}

function formatWordCount(chapter) {
  // In CDN mode the body has not been fetched yet, so there is nothing to count.
  if (!Number.isFinite(chapter.words) && typeof chapter.text !== "string") return "";
  if (!Number.isFinite(chapter.words)) chapter.words = countWords(chapter.text);
  if (chapter.words >= 1000) return `${Math.round(chapter.words / 100) / 10}k từ`;
  return `${chapter.words} từ`;
}

function isDocumentType(mediaType, href) {
  return mediaType.includes("html") || /\.(xhtml|html|htm)$/i.test(href);
}

function textOf(doc, selector) {
  return normalizeSpace(doc.querySelector(selector)?.textContent || "");
}

function normalizeSpace(value) {
  return value
    .normalize("NFC")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim()
    .normalize("NFC");
}

function isUsableTranslation(source, translation) {
  const sourceStats = getScriptStats(source);
  if (sourceStats.han < 20 || sourceStats.hanRatio < 0.3) return Boolean(translation?.trim());

  const outputStats = getScriptStats(translation);
  return Boolean(translation?.trim()) && !(outputStats.han >= 12 && outputStats.hanRatio >= 0.25);
}

function getScriptStats(value) {
  const text = String(value || "");
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) || []).length;
  return {
    han,
    latin,
    hanRatio: han / Math.max(1, han + latin)
  };
}

function normalizeZipPath(path) {
  const parts = [];
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(decodeURIComponent(part));
  }
  return parts.join("/");
}

function resolveRelative(baseFile, relativePath) {
  const cleanRelative = stripFragment(relativePath);
  const baseDir = baseFile.includes("/") ? baseFile.slice(0, baseFile.lastIndexOf("/") + 1) : "";
  return normalizeZipPath(baseDir + cleanRelative);
}

function stripFragment(path) {
  return normalizeZipPath(path.split("#")[0]);
}

// ---------------------------------------------------------------------------
// Reader CDN path
//
// A book that has been ingested has an index at
//   {CDN_BASE}/books/{bookId}/index.json
// which lists chapter titles and a URL template. Chapter bodies are fetched one
// at a time and rendered directly: the JSON already holds the translated text,
// so this path never calls /api/translate and never touches Gemini.
// Any failure here returns false and the caller falls back to the EPUB reader.
// ---------------------------------------------------------------------------

function cdnUrl(pathname) {
  return `${CDN_BASE}/${String(pathname).replace(/^\//, "")}`;
}

// Catalog cover paths are stored as root-relative R2 keys. Resolve them via
// the CDN so the public site does not request the key from its own origin and
// fall back to the generic cover.
function coverImageUrl(cover) {
  const value = String(cover || "").trim();
  if (!value) return "/library/covers/default-cover.webp";

  // If pointing to dead cdn.tram-chu.online, rewrite to same-origin /covers/
  if (/^https?:\/\/cdn\.tram-chu\.online\/(.*)$/i.test(value)) {
    const match = value.match(/^https?:\/\/cdn\.tram-chu\.online\/(.*)$/i);
    return `/${match[1].replace(/^\/+/, "")}`;
  }

  // If already a root-relative path (e.g. /covers/xxx.jpg or /library/covers/xxx.webp)
  if (value.startsWith("/")) {
    return value;
  }

  // If relative path like "covers/xxx.jpg"
  if (value.startsWith("covers/")) {
    return `/${value}`;
  }

  // If plain filename like "fanqie-123.jpg" or "qidian-456.jpg"
  if (/\.(jpg|jpeg|png|webp|avif)$/i.test(value)) {
    return `/covers/${value}`;
  }

  // If absolute external URL (e.g. Google Drive, Fanqie, Qidian CDN)
  if (/^https?:\/\//i.test(value)) {
    return value;
  }

  return `/covers/${value.replace(/^\/+/, "")}`;
}

function shouldProxyReaderCdn() {
  if (typeof window === "undefined") return false;
  return READER_CDN_ENABLED && window.location.hostname !== "tram-chu.online";
}

function readerContentUrl(url) {
  if (!READER_CDN_ENABLED) return readerContentProxyUrl(url) || url;
  if (!shouldProxyReaderCdn()) return url;
  try {
    const parsed = new URL(url, window.location.origin);
    const cdn = new URL(CDN_BASE);
    if (parsed.origin !== cdn.origin) return url;
    const key = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
    return `/api/reader/content?key=${encodeURIComponent(key)}`;
  } catch {
    return url;
  }
}

function readerContentProxyUrl(url) {
  try {
    const parsed = new URL(url, typeof window !== "undefined" ? window.location.origin : "https://tram-chu.online");
    const cdn = CDN_BASE ? new URL(CDN_BASE) : null;
    if ((cdn && parsed.origin === cdn.origin) || parsed.pathname.startsWith("/books/") || parsed.pathname.startsWith("/catalog/")) {
      const key = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
      return `/api/reader/content?key=${encodeURIComponent(key)}`;
    }
  } catch {}
  return "";
}

async function fetchCdnOrProxy(url, options) {
  const primaryUrl = readerContentUrl(url);
  try {
    const response = await fetch(primaryUrl, options);
    if (response.ok) return response;
  } catch {}

  // Fallback 1: Direct Cloudflare Worker R2 proxy (reads directly from R2 binding, bypasses stale edge 404s)
  const proxy = readerContentProxyUrl(url);
  if (proxy && proxy !== primaryUrl) {
    try {
      const response = await fetch(proxy, options);
      if (response.ok) return response;
    } catch {}
  }

  // Fallback 2: Cache-bust query against CDN
  try {
    const separator = url.includes("?") ? "&" : "?";
    const bustUrl = `${url}${separator}_t=${Date.now()}`;
    const response = await fetch(readerContentUrl(bustUrl), options);
    if (response.ok) return response;
  } catch {}

  throw new Error("Không tải được nội dung từ CDN.");
}

async function fetchFreshReaderContent(url) {
  const proxy = readerContentProxyUrl(url);
  if (proxy) {
    const response = await fetch(withQueryParam(proxy, "_t", Date.now()), { cache: "no-store" }).catch(() => null);
    if (response?.ok) return response;
  }
  return fetchCdnOrProxy(withQueryParam(url, "_t", Date.now()), { cache: "reload" });
}

async function fetchBookIndex(bookId) {
  const clean = cleanBookId(bookId);
  if (!clean) return null;
  const cdnIndexUrl = `${cdnUrl(`books/${clean}/index.json`)}?_v=${Date.now()}`;
  try {
    const response = await fetchCdnOrProxy(cdnIndexUrl, { cache: "no-store" });
    const index = await response.json();
    if (!index || !Array.isArray(index.chapters) || !index.chapters.length) {
      console.error(`fetchBookIndex invalid chapters payload from ${cdnIndexUrl}:`, index);
      return null;
    }
    return index;
  } catch (error) {
    console.error(`fetchBookIndex error fetching ${cdnIndexUrl}:`, error);
    return null;
  }
}

async function refreshOpenCdnBook() {
  const cleanId = cleanBookId(state.bookId);
  const index = await fetchBookIndex(cleanId);
  if (!index || !Array.isArray(index.chapters) || !index.chapters.length) return;
  const currentNumber = state.chapters[state.currentIndex]?.chapterNumber;
  if (Number(index.revision || 1) !== revisionFromState()) {
    const catalogBook = libraryState.books.find((book) => cleanBookId(book.id) === cleanId) || { id: cleanId, title: index.title };
    await openBookFromCdn(catalogBook, state.cover, {
      targetChapterIndex: Math.max(0, index.chapters.findIndex((chapter) => Number(chapter.n) === Number(currentNumber)))
    });
    return;
  }

  const loadedByNumber = new Map(state.chapters.map((chapter) => [Number(chapter.chapterNumber), chapter]));
  state.cdnTemplate = index.chapterUrlTemplate || state.cdnTemplate;
  state.cdnCacheBust = String(Date.now());
  state.chapters = index.chapters.map((entry) => {
    const loaded = loadedByNumber.get(Number(entry.n));
    return {
      title: entry.title || loaded?.title || `Chương ${entry.n}`,
      chapterNumber: entry.n,
      status: entry.status || loaded?.status || "pending",
      audio: entry.audio || loaded?.audio || null,
      audioUrl: entry.audioUrl || loaded?.audioUrl || "",
      text: loaded?.text ?? null,
      words: loaded?.words ?? null,
      _loaded: false
    };
  });
  const nextIndex = state.chapters.findIndex((chapter) => Number(chapter.chapterNumber) === Number(currentNumber));
  state.currentIndex = nextIndex >= 0 ? nextIndex : Math.min(state.currentIndex, state.chapters.length - 1);
  els.bookMeta.textContent = `${BRAND_NAME} · ${index.totalChapters || state.chapters.length} chương · ${index.translatedChapters || 0} đã dịch`;
  renderChapterControls();
  await loadCdnChapter(state.currentIndex, true);
}

function chapterUrlFor(index, chapterNumber) {
  const template = String(index.chapterUrlTemplate || "");
  if (!template) return cdnUrl(`books/${index.bookId}/r${index.revision}/ch/${chapterNumber}.json`);
  // Ingest writes an absolute URL when a public base was configured at ingest
  // time, and a bucket-relative one otherwise; both resolve here.
  const resolved = template.replace("{n}", String(chapterNumber));
  return /^https?:\/\//i.test(resolved) ? resolved : cdnUrl(resolved);
}

function withQueryParam(url, key, value) {
  if (!value) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

// Returns true when the book was opened from the CDN.
async function openBookFromCdn(book, cover, { startAtFirstChapter = false, targetChapterIndex = null } = {}) {
  const cleanId = cleanBookId(typeof book === "object" ? book.id : book);
  if (!cleanId) return false;
  const index = await fetchBookIndex(cleanId);
  if (!index || !Array.isArray(index.chapters) || !index.chapters.length) return false;

  state.mode = "cdn";
  state.cdnTemplate = index.chapterUrlTemplate || "";
  state.cdnCacheBust = String(Date.now());
  state.bookId = `cdn:${cleanId}:r${index.revision || 1}`;
  state.fileName = "";
  state.title = (typeof book === "object" ? book.title : "") || index.title || "Truyện";
  state.cover = coverImageUrl(cover || index.cover) || fallbackCoverForBook(typeof book === "object" ? book : { id: cleanId, title: state.title });
  state.translations = {};
  state.audioManifest = {};
  void fetch(`/api/reader/audio-manifest?bookId=${encodeURIComponent(cleanId)}`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      if (data && data.audioChapters && cleanBookId(state.bookId) === cleanId) {
        state.audioManifest = data.audioChapters;
        ttsEngine?.onVoicesLoaded?.();
      }
    })
    .catch(() => {});
  // Only titles live in memory. Bodies are fetched per chapter, so a
  // 4,000-chapter novel costs the same as a short one to open.
  state.chapters = index.chapters.map((entry) => ({
    title: entry.title || `Chương ${entry.n}`,
    chapterNumber: entry.n,
    status: entry.status || "pending",
    audio: entry.audio || null,
    audioUrl: entry.audioUrl || "",
    text: null,
    words: null
  }));

  showReader();
  applyReaderHeader();
  els.bookMeta.textContent = `${BRAND_NAME} · ${index.totalChapters || state.chapters.length} chương · ${index.translatedChapters || 0} đã dịch`;
  renderChapterControls();

  const savedProgress = startAtFirstChapter
    ? null
    : ((await readProgress(state.bookId).catch(() => null)) || (await findProgressForBook(typeof book === "object" ? book : { id: cleanId })));
  const initialIndex = targetChapterIndex !== null ? targetChapterIndex : (startAtFirstChapter ? 0 : Number(savedProgress?.currentIndex) || 0);
  goToChapter(initialIndex);
  return true;
}

// Fetches and renders one chapter. R2 chapter objects can be manually corrected
// after publish, so each page load gets a stable cache-bust token.
const inFlightCdnChapters = new Map();

async function loadCdnChapter(index, force = false) {
  const chapter = state.chapters[index];
  if (!chapter) return;

  if (!force && typeof chapter.text === "string" && chapter._loaded) {
    renderCdnChapter(chapter, index);
    return;
  }

  els.translationText.textContent = "Đang tải chương...";
  els.translationText.classList.add("empty", "is-loading");
  els.translationText.classList.remove("status-error");
  els.outputStatus.textContent = "Đang tải";

  const flightKey = `${bookIdFromState()}:${revisionFromState()}:${chapter.chapterNumber}`;
  try {
    const rawChapterUrl = chapterUrlFor({ bookId: bookIdFromState(), revision: revisionFromState(), chapterUrlTemplate: state.cdnTemplate }, chapter.chapterNumber);
    let docPromise = !force ? inFlightCdnChapters.get(flightKey) : null;
    if (!docPromise) {
      const chapterUrl = withQueryParam(rawChapterUrl, "_v", force ? Date.now() : state.cdnCacheBust);
      docPromise = (force
        ? fetchFreshReaderContent(rawChapterUrl)
        : fetchCdnOrProxy(chapterUrl, { cache: "no-store" })
      ).then((r) => r.json());
      inFlightCdnChapters.set(flightKey, docPromise);
      docPromise.finally(() => {
        if (inFlightCdnChapters.get(flightKey) === docPromise) inFlightCdnChapters.delete(flightKey);
      });
    }
    const document_ = await docPromise;
    if (index !== state.currentIndex) return;
    chapter.text = Array.isArray(document_.content)
      ? document_.content.map((paragraph) => String(paragraph || "").trim()).filter(Boolean).join("\n\n")
      : String(document_.content || "");
    chapter.audio = document_.audio || chapter.audio || null;
    chapter.audioUrl = document_.audioUrl || document_.audio?.url || chapter.audioUrl || "";
    chapter.status = document_.translationStatus || chapter.status;
    chapter.words = countWords(chapter.text);
    chapter._loaded = true;
    renderCdnChapter(chapter, index);
  } catch (error) {
    if (index !== state.currentIndex) return;
    console.warn("Không tải được chương từ CDN.", error);
    els.translationText.textContent = "Không tải được chương này. Hãy thử lại.";
    els.translationText.classList.remove("empty", "is-loading");
    els.translationText.classList.add("status-error");
    els.outputStatus.textContent = "Lỗi";
  }
}

function renderCdnChapter(chapter, index) {
  if (index !== state.currentIndex) return;
  els.sourceText.textContent = chapter.text || "";

  const isTranslated = chapter.status === "completed" || !isChineseText(chapter.text);

  if (isTranslated && chapter.text) {
    const displayText = renderReaderText(chapter.text);
    els.translationText.classList.remove("empty", "is-loading", "status-error");
    els.outputStatus.textContent = "Đã dịch";

    if (ttsEngine && (ttsEngine.isPlaying || ttsEngine.isLoading) && !ttsEngine.isPaused) {
      startTTSFromCurrent();
    }
    attachCommentBubblesToChapter(bookIdFromState(), index);
    if (pendingTargetParagraph !== null && Number.isFinite(pendingTargetParagraph)) {
      const par = pendingTargetParagraph;
      pendingTargetParagraph = null;
      scrollToParagraph(par);
    }
  } else {
    // Untranslated Chinese chapter (Handled safely by background worker)
    els.translationText.innerHTML = `
      <div class="untranslated-notice">
        <p><strong>⏳ Chương này đang trong hàng đợi dịch tự động.</strong></p>
        <p>Hệ thống dịch nền AI đang xử lý theo thứ tự để đảm bảo chất lượng và văn phong tốt nhất.</p>
      </div>
      <div class="raw-chinese-text">${escapeHtml(chapter.text || "Chưa có nội dung.")}</div>
    `;
    els.translationText.classList.remove("is-loading", "status-error");
    els.translationText.classList.add("empty");
    els.outputStatus.textContent = "Chưa dịch";
  }

  const extracted = extractTitleFromContent(normalizeReaderText(chapter.text));
  if (extracted && chapter.translatedTitle !== extracted) {
    chapter.translatedTitle = extracted;
    syncChapterUiTitle(index);
  }

  // Update Page SEO metadata and Schema.org for this chapter
  try {
    const chapterTitle = displayChapterTitle(index);
    const bookId = bookIdFromState();
    const bookObj = libraryState.books.find((b) => b.id === bookId) || state.book || { id: bookId, title: state.title };
    updatePageMeta({
      title: `${chapterTitle} — ${state.title}`,
      description: `Đọc truyện ${state.title} ${chapterTitle} bản dịch tiếng Việt chuẩn, đọc mượt không quảng cáo tại Trạm Chữ.`,
      url: `${window.location.origin}/?book=${encodeURIComponent(bookId)}&chapter=${index + 1}`,
      book: bookObj,
      chapter: {
        number: index + 1,
        title: chapterTitle
      }
    });
  } catch (err) {
    console.warn("Unable to sync SEO metadata for chapter", err);
  }

  // Translation happened at ingest, so the reader has nothing to trigger.
  els.translateButton.hidden = true;
  els.retranslateButton.hidden = true;
}

function isChineseText(text) {
  if (!text) return false;
  const chineseMatches = text.match(/[\u4e00-\u9fa5]/g) || [];
  return chineseMatches.length > 20 && (chineseMatches.length / text.length) > 0.15;
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function syncChapterUiTitle(index) {
  const documentLabel = displayChapterTitle(index);
  els.paperTitle.textContent = documentLabel;
  const storyNum = getStoryChapterNumber(index);
  const totalStory = getTotalStoryChapters();
  const chapterLabel = storyNum !== null
    ? `${documentLabel} · ${storyNum} / ${totalStory}`
    : `${documentLabel} · Phần mở đầu`;
  els.chapterCounter.textContent = chapterLabel;
  els.bottomChapterCounter.textContent = chapterLabel;

  const itemEl = els.chapterList?.querySelector(`.document-item[data-index="${index}"] span:not(.document-index)`);
  if (itemEl) itemEl.textContent = documentLabel;
}

function cleanBookId(rawId) {
  if (!rawId) return "";
  let id = String(rawId).replace(/^(cdn|library):/, "").split(":")[0];
  const match = id.match(/--([A-Za-z0-9._-]+)$/);
  return match ? match[1] : id;
}

function bookIdFromState() {
  return cleanBookId(state.bookId);
}

function revisionFromState() {
  const match = String(state.bookId || "").match(/:r(\d+)$/);
  return match ? Number(match[1]) : 1;
}

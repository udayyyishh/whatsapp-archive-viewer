/**
 * Main PWA Viewer bootstrap: Service Worker, IndexedDB restore, file import,
 * merge/deduplication, sender alias mapping UI, virtualizer, and controls.
 */

import {
  clearAllData,
  getMediaBlob,
  getMediaCount,
  getSavedTheme,
  loadChatArchive,
  saveChatArchive,
  saveMediaEntries,
  saveMediaFiles,
  saveTheme,
  updateChatMeta,
} from "./db.js";
import {
  MediaUrlCache,
  createRowRenderer,
  estimateMessageRowHeight,
  formatDateLabel,
  pad2,
} from "./renderer.js";
import { DateJumpController, SearchController } from "./search.js";
import { VirtualScroller } from "./virtualizer.js";

const els = {
  chatAvatar: document.getElementById("chatAvatar"),
  chatTitle: document.getElementById("chatTitle"),
  chatSubtitle: document.getElementById("chatSubtitle"),
  viewAsWrap: document.getElementById("viewAsWrap"),
  viewAsSelect: document.getElementById("viewAsSelect"),
  searchToggleBtn: document.getElementById("searchToggleBtn"),
  dateJumpBtn: document.getElementById("dateJumpBtn"),
  themeToggleBtn: document.getElementById("themeToggleBtn"),
  menuBtn: document.getElementById("menuBtn"),

  searchBar: document.getElementById("searchBar"),
  searchInput: document.getElementById("searchInput"),
  searchCount: document.getElementById("searchCount"),
  searchPrevBtn: document.getElementById("searchPrevBtn"),
  searchNextBtn: document.getElementById("searchNextBtn"),
  searchCloseBtn: document.getElementById("searchCloseBtn"),

  welcomeScreen: document.getElementById("welcomeScreen"),
  dropzone: document.getElementById("dropzone"),
  pickJsonBtn: document.getElementById("pickJsonBtn"),
  pickMediaBtn: document.getElementById("pickMediaBtn"),
  jsonFileInput: document.getElementById("jsonFileInput"),
  mediaFilesInput: document.getElementById("mediaFilesInput"),
  mergeFileInput: document.getElementById("mergeFileInput"),
  importProgress: document.getElementById("importProgress"),
  importProgressLabel: document.getElementById("importProgressLabel"),
  importProgressFill: document.getElementById("importProgressFill"),

  stickyDateWrap: document.getElementById("stickyDateWrap"),
  stickyDatePill: document.getElementById("stickyDatePill"),
  chatScroller: document.getElementById("chatScroller"),
  virtualSpacer: document.getElementById("virtualSpacer"),
  virtualViewport: document.getElementById("virtualViewport"),
  scrollBottomBtn: document.getElementById("scrollBottomBtn"),

  dateJumpModal: document.getElementById("dateJumpModal"),
  dateJumpClose: document.getElementById("dateJumpClose"),
  dateJumpCancel: document.getElementById("dateJumpCancel"),
  dateJumpGo: document.getElementById("dateJumpGo"),
  jumpYear: document.getElementById("jumpYear"),
  jumpMonth: document.getElementById("jumpMonth"),
  jumpDay: document.getElementById("jumpDay"),
  jumpDateNative: document.getElementById("jumpDateNative"),

  menuModal: document.getElementById("menuModal"),
  menuClose: document.getElementById("menuClose"),
  menuMergeBtn: document.getElementById("menuMergeBtn"),
  menuImportNewBtn: document.getElementById("menuImportNewBtn"),
  menuAttachMediaBtn: document.getElementById("menuAttachMediaBtn"),
  menuClearDataBtn: document.getElementById("menuClearDataBtn"),
  storageStatsText: document.getElementById("storageStatsText"),

  aliasModal: document.getElementById("aliasModal"),
  aliasClose: document.getElementById("aliasClose"),
  aliasDesc: document.getElementById("aliasDesc"),
  aliasRows: document.getElementById("aliasRows"),
  aliasCancelBtn: document.getElementById("aliasCancelBtn"),
  aliasApplyBtn: document.getElementById("aliasApplyBtn"),

  lightboxModal: document.getElementById("lightboxModal"),
  lightboxClose: document.getElementById("lightboxClose"),
  lightboxContent: document.getElementById("lightboxContent"),

  toast: document.getElementById("toast"),
};

const state = {
  chatTitle: "Chat Archive",
  participants: [],
  activeUser: null,
  messages: [],
  dateIndex: {},
  idToIndex: new Map(),
  searchQuery: "",
};

let toastTimer = null;
let stickyHideTimer = null;
let pendingAliasSelects = [];

function showToast(message, durationMs = 3500) {
  els.toast.textContent = message;
  els.toast.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add("hidden");
  }, durationMs);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  saveTheme(theme);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", theme === "dark" ? "#202c33" : "#008069");
  }
}

applyTheme(getSavedTheme());

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => {});
  });
}

const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
const mediaCache = new MediaUrlCache(getMediaBlob);

const virtualizer = new VirtualScroller({
  scrollerEl: els.chatScroller,
  spacerEl: els.virtualSpacer,
  viewportEl: els.virtualViewport,
  estimateRowHeight: (i) =>
    estimateMessageRowHeight(state.messages[i], i > 0 ? state.messages[i - 1] : null),
  renderRow: createRowRenderer(state, mediaCache, {
    onReplyClick: (replyId) => {
      const targetIdx = state.idToIndex.get(replyId);
      if (targetIdx !== undefined) {
        virtualizer.scrollToIndex(targetIdx, "center", true);
      } else {
        showToast("Quoted message is outside this archive.");
      }
    },
    onMediaOpen: (type, url, filename) => {
      els.lightboxContent.innerHTML = "";
      if (type === "image") {
        const img = document.createElement("img");
        img.src = url;
        img.alt = filename;
        els.lightboxContent.appendChild(img);
      }
      els.lightboxModal.classList.remove("hidden");
    },
  }),
  onVisibleRange: ({ firstVisibleIdx, distanceFromBottom }) => {
    const msg = state.messages[firstVisibleIdx];
    if (msg) {
      els.stickyDatePill.textContent = formatDateLabel(msg.timestamp);
      els.stickyDateWrap.classList.remove("hidden");
      els.stickyDateWrap.classList.add("is-visible");
      clearTimeout(stickyHideTimer);
      stickyHideTimer = setTimeout(() => {
        els.stickyDateWrap.classList.remove("is-visible");
      }, 1300);
    }

    if (distanceFromBottom > 350) {
      els.scrollBottomBtn.classList.remove("hidden");
    } else {
      els.scrollBottomBtn.classList.add("hidden");
    }
  },
});

const searchCtrl = new SearchController({
  barEl: els.searchBar,
  inputEl: els.searchInput,
  countEl: els.searchCount,
  prevBtn: els.searchPrevBtn,
  nextBtn: els.searchNextBtn,
  closeBtn: els.searchCloseBtn,
  toggleBtn: els.searchToggleBtn,
  worker,
  onQueryChange: (query) => {
    state.searchQuery = query;
    virtualizer.refreshVisible();
  },
  onJumpToIndex: (idx) => {
    virtualizer.scrollToIndex(idx, "center", true);
  },
});

const dateJumpCtrl = new DateJumpController({
  modalEl: els.dateJumpModal,
  openBtn: els.dateJumpBtn,
  closeBtn: els.dateJumpClose,
  cancelBtn: els.dateJumpCancel,
  goBtn: els.dateJumpGo,
  yearEl: els.jumpYear,
  monthEl: els.jumpMonth,
  dayEl: els.jumpDay,
  nativeDateEl: els.jumpDateNative,
  onJumpToIndex: (idx) => {
    virtualizer.scrollToIndex(idx, "start", true);
  },
});

function buildDateIndexFromMessages(messages) {
  const dateIndex = Object.create(null);
  for (let i = 0; i < messages.length; i++) {
    const d = new Date(messages[i].timestamp);
    const key = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    if (dateIndex[key] === undefined) {
      dateIndex[key] = i;
    }
  }
  return dateIndex;
}

function buildIdMap(messages) {
  const map = new Map();
  for (let i = 0; i < messages.length; i++) {
    map.set(messages[i].id, i);
  }
  return map;
}

function collectParticipants(messages) {
  const seen = new Map();
  for (const msg of messages) {
    if (msg.sender && !seen.has(msg.sender.toLowerCase())) {
      seen.set(msg.sender.toLowerCase(), msg.sender);
    }
  }
  return Array.from(seen.values());
}

function openAliasModal({ filename, incomingCount, unknownSenders }) {
  els.aliasDesc.textContent =
    `Detected ${unknownSenders.length} unmapped sender name${unknownSenders.length === 1 ? "" : "s"} ` +
    `in "${filename}" (${incomingCount.toLocaleString()} messages). Map them to existing participants so duplicates match.`;

  els.aliasRows.innerHTML = "";
  pendingAliasSelects = [];

  for (const rawSender of unknownSenders) {
    const row = document.createElement("div");
    row.className = "alias-row";

    const src = document.createElement("div");
    src.className = "alias-source";
    src.title = rawSender;
    src.textContent = rawSender;

    const arrow = document.createElement("span");
    arrow.className = "alias-arrow";
    arrow.innerHTML = "&rarr;";

    const select = document.createElement("select");
    select.className = "field-select";
    select.dataset.rawSender = rawSender;

    const keepOpt = document.createElement("option");
    keepOpt.value = "";
    keepOpt.textContent = "Keep as new participant";
    select.appendChild(keepOpt);

    for (const participant of state.participants) {
      const opt = document.createElement("option");
      opt.value = participant;
      opt.textContent = participant;
      select.appendChild(opt);
    }

    pendingAliasSelects.push(select);
    row.appendChild(src);
    row.appendChild(arrow);
    row.appendChild(select);
    els.aliasRows.appendChild(row);
  }

  els.aliasModal.classList.remove("hidden");
}

function closeAliasModal() {
  els.aliasModal.classList.add("hidden");
  pendingAliasSelects = [];
}

function startStagedMerge(aliases) {
  showToast("Deduplicating & merging...", 10000);
  const existingIds = state.messages.map((m) => m.id);
  worker.postMessage({
    type: "EXECUTE_STAGED_MERGE",
    payload: { existingIds, aliases },
  });
}

worker.onmessage = async (event) => {
  const { type, payload } = event.data || {};

  if (type === "PARSED_JSON" || type === "PARSED_TXT_IMPORT") {
    try {
      setProgress("Saving to IndexedDB...", 0.2);
      if (payload.mediaEntries && payload.mediaEntries.length > 0) {
        await saveMediaEntries(payload.mediaEntries);
        mediaCache.revokeAll();
      }

      const activeUser = payload.participants[0] || null;
      await saveChatArchive(
        {
          chatTitle: payload.chatTitle,
          participants: payload.participants,
          activeUser,
          exportedAt: payload.exportedAt,
          messages: payload.messages,
          dateIndex: payload.dateIndex,
        },
        (ratio) => {
          setProgress(`Saving ${payload.messages.length.toLocaleString()} messages...`, 0.2 + ratio * 0.8);
        }
      );

      loadIntoViewer({
        chatTitle: payload.chatTitle,
        participants: payload.participants,
        activeUser,
        messages: payload.messages,
        dateIndex: payload.dateIndex,
      });
      hideProgress();
      showToast(`Loaded ${payload.messages.length.toLocaleString()} messages offline.`);
    } catch (err) {
      hideProgress();
      showToast(`Failed to save archive: ${err.message}`);
    }
    return;
  }

  if (type === "MERGE_EXPORT_INSPECTED") {
    const knownLower = new Set(state.participants.map((p) => p.toLowerCase()));
    const unknownSenders = (payload.detectedSenders || []).filter(
      (s) => !knownLower.has(s.toLowerCase())
    );

    if (unknownSenders.length > 0) {
      openAliasModal({
        filename: payload.filename,
        incomingCount: payload.incomingCount,
        unknownSenders,
      });
    } else {
      startStagedMerge(null);
    }
    return;
  }

  if (type === "MERGE_COMPLETE") {
    try {
      if (payload.mediaEntries && payload.mediaEntries.length > 0) {
        await saveMediaEntries(payload.mediaEntries);
        mediaCache.revokeAll();
      }

      const combined = state.messages.concat(payload.newMessages);
      combined.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));

      const participants = collectParticipants(combined);
      const dateIndex = buildDateIndexFromMessages(combined);
      const activeUser = participants.includes(state.activeUser)
        ? state.activeUser
        : participants[0] || null;

      await saveChatArchive({
        chatTitle: state.chatTitle,
        participants,
        activeUser,
        exportedAt: new Date().toISOString(),
        messages: combined,
        dateIndex,
      });

      loadIntoViewer({
        chatTitle: state.chatTitle,
        participants,
        activeUser,
        messages: combined,
        dateIndex,
      });

      worker.postMessage({ type: "INDEX_MESSAGES", payload: { messages: combined } });

      const { added, skipped } = payload.stats;
      showToast(
        `+${added.toLocaleString()} new message${added === 1 ? "" : "s"} added, ` +
          `${skipped.toLocaleString()} duplicate${skipped === 1 ? "" : "s"} skipped.`,
        5000
      );
    } catch (err) {
      showToast(`Merge failed: ${err.message}`);
    }
    return;
  }

  if (type === "SEARCH_RESULTS") {
    searchCtrl.handleWorkerResults(payload);
    return;
  }

  if (type === "WORKER_ERROR") {
    hideProgress();
    closeAliasModal();
    showToast(`Import error: ${payload.message}`);
  }
};

function setProgress(label, fraction) {
  els.importProgress.classList.remove("hidden");
  els.importProgressLabel.textContent = label;
  els.importProgressFill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

function hideProgress() {
  els.importProgress.classList.add("hidden");
  els.importProgressFill.style.width = "0%";
}

function loadIntoViewer({ chatTitle, participants, activeUser, messages, dateIndex }) {
  state.chatTitle = chatTitle || "Chat Archive";
  state.participants = participants || [];
  state.activeUser = activeUser || state.participants[0] || null;
  state.messages = messages || [];
  state.dateIndex = dateIndex || {};
  state.idToIndex = buildIdMap(state.messages);
  state.searchQuery = "";

  els.chatTitle.textContent = state.chatTitle;
  els.chatAvatar.textContent = (state.chatTitle[0] || "C").toUpperCase();
  els.chatSubtitle.textContent = `${state.messages.length.toLocaleString()} messages • Offline`;

  els.viewAsSelect.innerHTML = "";
  for (const person of state.participants) {
    const opt = document.createElement("option");
    opt.value = person;
    opt.textContent = person;
    els.viewAsSelect.appendChild(opt);
  }
  if (state.activeUser) {
    els.viewAsSelect.value = state.activeUser;
  }

  els.viewAsWrap.classList.toggle("hidden", state.participants.length === 0);
  els.searchToggleBtn.classList.remove("hidden");
  els.dateJumpBtn.classList.remove("hidden");
  els.menuMergeBtn.classList.remove("hidden");
  els.welcomeScreen.classList.add("hidden");
  els.chatScroller.classList.remove("hidden");

  dateJumpCtrl.setDateIndex(state.dateIndex);
  searchCtrl.reset();

  virtualizer.setItems(state.messages.length);
  requestAnimationFrame(() => virtualizer.scrollToBottom());
}

function resetToWelcomeScreen() {
  state.messages = [];
  state.participants = [];
  state.activeUser = null;
  state.dateIndex = {};
  state.idToIndex.clear();
  mediaCache.revokeAll();
  virtualizer.setItems(0);

  els.chatTitle.textContent = "Chat Archive";
  els.chatAvatar.textContent = "W";
  els.chatSubtitle.textContent = "Offline empty viewer shell";
  els.viewAsWrap.classList.add("hidden");
  els.searchToggleBtn.classList.add("hidden");
  els.dateJumpBtn.classList.add("hidden");
  els.menuMergeBtn.classList.add("hidden");
  els.stickyDateWrap.classList.add("hidden");
  els.scrollBottomBtn.classList.add("hidden");
  els.chatScroller.classList.add("hidden");
  els.welcomeScreen.classList.remove("hidden");
  searchCtrl.reset();
}

async function handleIncomingFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const jsonFile = files.find((f) => f.name.toLowerCase().endsWith(".json"));
  const chatExportFile = files.find(
    (f) => f.name.toLowerCase().endsWith(".txt") || f.name.toLowerCase().endsWith(".zip")
  );
  const mediaFiles = files.filter((f) => f !== jsonFile && f !== chatExportFile);

  if (mediaFiles.length > 0) {
    const count = await saveMediaFiles(mediaFiles);
    mediaCache.revokeAll();
    if (state.messages.length > 0) {
      virtualizer.refreshVisible();
    }
    showToast(`Saved ${count} media file${count === 1 ? "" : "s"} to IndexedDB.`);
  }

  if (jsonFile) {
    setProgress(`Parsing ${jsonFile.name}...`, 0.1);
    worker.postMessage({ type: "PARSE_JSON", payload: { file: jsonFile } });
    return;
  }

  if (chatExportFile) {
    if (state.messages.length > 0) {
      worker.postMessage({ type: "INSPECT_MERGE_EXPORT", payload: { file: chatExportFile } });
    } else {
      setProgress(`Parsing ${chatExportFile.name}...`, 0.1);
      worker.postMessage({ type: "PARSE_TXT_OR_ZIP", payload: { file: chatExportFile } });
    }
  }
}

// Event Listeners
els.themeToggleBtn.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
});

els.viewAsSelect.addEventListener("change", () => {
  state.activeUser = els.viewAsSelect.value;
  virtualizer.refreshVisible();
  updateChatMeta({ activeUser: state.activeUser }).catch(() => {});
});

els.scrollBottomBtn.addEventListener("click", () => virtualizer.scrollToBottom());

els.pickJsonBtn.addEventListener("click", () => els.jsonFileInput.click());
els.pickMediaBtn.addEventListener("click", () => els.mediaFilesInput.click());

els.dropzone.addEventListener("click", () => els.jsonFileInput.click());
els.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    els.jsonFileInput.click();
  }
});

els.dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  els.dropzone.classList.add("is-dragover");
});

els.dropzone.addEventListener("dragleave", () => {
  els.dropzone.classList.remove("is-dragover");
});

els.dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  els.dropzone.classList.remove("is-dragover");
  handleIncomingFiles(e.dataTransfer.files);
});

els.jsonFileInput.addEventListener("change", () => {
  handleIncomingFiles(els.jsonFileInput.files);
  els.jsonFileInput.value = "";
});

els.mediaFilesInput.addEventListener("change", () => {
  handleIncomingFiles(els.mediaFilesInput.files);
  els.mediaFilesInput.value = "";
});

els.mergeFileInput.addEventListener("change", () => {
  const file = els.mergeFileInput.files && els.mergeFileInput.files[0];
  els.mergeFileInput.value = "";
  if (file) {
    worker.postMessage({ type: "INSPECT_MERGE_EXPORT", payload: { file } });
  }
});

// Archive Menu Modal
els.menuBtn.addEventListener("click", async () => {
  const mediaCount = await getMediaCount().catch(() => 0);
  els.storageStatsText.textContent = state.messages.length
    ? `Stored locally: ${state.messages.length.toLocaleString()} messages, ${mediaCount.toLocaleString()} media files.`
    : "No chat archive stored locally yet.";
  els.menuModal.classList.remove("hidden");
});

els.menuClose.addEventListener("click", () => els.menuModal.classList.add("hidden"));
els.menuModal.addEventListener("click", (e) => {
  if (e.target === els.menuModal) els.menuModal.classList.add("hidden");
});

els.menuMergeBtn.addEventListener("click", () => {
  els.menuModal.classList.add("hidden");
  els.mergeFileInput.click();
});

els.menuImportNewBtn.addEventListener("click", () => {
  els.menuModal.classList.add("hidden");
  els.jsonFileInput.click();
});

els.menuAttachMediaBtn.addEventListener("click", () => {
  els.menuModal.classList.add("hidden");
  els.mediaFilesInput.click();
});

els.menuClearDataBtn.addEventListener("click", async () => {
  await clearAllData();
  els.menuModal.classList.add("hidden");
  resetToWelcomeScreen();
  showToast("Local IndexedDB storage cleared.");
});

// Alias Modal
els.aliasClose.addEventListener("click", closeAliasModal);
els.aliasCancelBtn.addEventListener("click", closeAliasModal);
els.aliasModal.addEventListener("click", (e) => {
  if (e.target === els.aliasModal) closeAliasModal();
});

els.aliasApplyBtn.addEventListener("click", () => {
  const aliases = {};
  for (const sel of pendingAliasSelects) {
    const rawSender = sel.dataset.rawSender;
    const mapped = sel.value;
    if (rawSender && mapped) {
      aliases[rawSender] = mapped;
    }
  }
  closeAliasModal();
  startStagedMerge(aliases);
});

// Lightbox Modal
function closeLightbox() {
  els.lightboxModal.classList.add("hidden");
  els.lightboxContent.innerHTML = "";
}

els.lightboxClose.addEventListener("click", closeLightbox);
els.lightboxModal.addEventListener("click", (e) => {
  if (e.target === els.lightboxModal) closeLightbox();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.lightboxModal.classList.contains("hidden")) {
    closeLightbox();
  }
});

// Restore saved archive from IndexedDB on startup.
(async function bootstrap() {
  try {
    const saved = await loadChatArchive();
    if (saved && saved.messages.length > 0) {
      loadIntoViewer({
        chatTitle: saved.meta.chatTitle,
        participants: saved.meta.participants,
        activeUser: saved.meta.activeUser,
        messages: saved.messages,
        dateIndex: saved.meta.dateIndex,
      });
      worker.postMessage({ type: "INDEX_MESSAGES", payload: { messages: saved.messages } });
    }
  } catch (err) {
    showToast(`IndexedDB unavailable: ${err.message}`);
  }
})();

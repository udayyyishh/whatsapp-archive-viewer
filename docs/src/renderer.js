/**
 * WhatsApp message row renderer, date formatter, and media blob URL resolver.
 */

const URL_RE = /(https?:\/\/[^\s<>"']+)/gi;

const DATE_FMT = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "long",
  year: "numeric",
});

const TIME_FMT = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

export function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}

export function getDateKey(tsMs) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatDateLabel(tsMs) {
  const d = new Date(tsMs);
  const now = new Date();
  const todayKey = getDateKey(now.getTime());
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterdayKey = getDateKey(yest.getTime());
  const key = getDateKey(tsMs);

  if (key === todayKey) return "Today";
  if (key === yesterdayKey) return "Yesterday";
  return DATE_FMT.format(d);
}

export function escapeHtml(str) {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightEscapedText(escapedSegment, query) {
  if (!query) return escapedSegment;
  const re = new RegExp(`(${escapeRegExp(escapeHtml(query))})`, "gi");
  return escapedSegment.replace(re, "<mark>$1</mark>");
}

export function formatMessageTextHtml(text, searchQuery = "") {
  if (!text) return "";
  const parts = text.split(URL_RE);
  let html = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      const safeHref = escapeHtml(part);
      const label = highlightEscapedText(safeHref, searchQuery);
      html += `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    } else {
      html += highlightEscapedText(escapeHtml(part), searchQuery);
    }
  }
  return html;
}

export function senderColorVar(sender, participants) {
  if (!sender) return "var(--sender-color-1)";
  const idx = participants.indexOf(sender);
  const slot = ((idx >= 0 ? idx : sender.charCodeAt(0)) % 4) + 1;
  return `var(--sender-color-${slot})`;
}

const DAY_MS = 86_400_000;
const TZ_OFFSET_MS = new Date().getTimezoneOffset() * 60_000;

export function estimateMessageRowHeight(msg, prevMsg) {
  let height = 38;
  const curDay = Math.floor((msg.timestamp - TZ_OFFSET_MS) / DAY_MS);
  const prevDay = prevMsg ? Math.floor((prevMsg.timestamp - TZ_OFFSET_MS) / DAY_MS) : -1;
  if (curDay !== prevDay) height += 40;

  if (msg.type === "system") {
    return height + 16;
  }

  const text = msg.text;
  if (text) {
    let wrappedLines = 0;
    let start = 0;
    while (start <= text.length) {
      const nl = text.indexOf("\n", start);
      const lineLen = (nl === -1 ? text.length : nl) - start;
      wrappedLines += lineLen <= 42 ? 1 : Math.ceil(lineLen / 42);
      if (nl === -1) break;
      start = nl + 1;
    }
    height += wrappedLines * 20;
  }

  if (msg.replyTo) height += 46;
  if (msg.media) {
    if (msg.type === "image" || msg.type === "video" || msg.type === "sticker") {
      height += 54;
    } else {
      height += 48;
    }
  }
  if (msg.reactions && msg.reactions.length > 0) height += 16;

  return height;
}

export class MediaUrlCache {
  constructor(getBlobFn) {
    this.getBlobFn = getBlobFn;
    this.cache = new Map();
    this.pending = new Map();
  }

  getCached(filename) {
    if (!filename) return undefined;
    return this.cache.get(filename.toLowerCase());
  }

  async resolve(filename) {
    if (!filename) return null;
    const key = filename.toLowerCase();
    if (this.cache.has(key)) return this.cache.get(key);
    if (this.pending.has(key)) return this.pending.get(key);

    const promise = (async () => {
      const blob = await this.getBlobFn(filename);
      const url = blob ? URL.createObjectURL(blob) : null;
      this.cache.set(key, url);
      this.pending.delete(key);
      return url;
    })();

    this.pending.set(key, promise);
    return promise;
  }

  revokeAll() {
    for (const url of this.cache.values()) {
      if (url) URL.revokeObjectURL(url);
    }
    this.cache.clear();
    this.pending.clear();
  }
}

export function createRowRenderer(state, mediaCache, callbacks) {
  return function renderRow(index, isFlash = false) {
    const msg = state.messages[index];
    const prevMsg = index > 0 ? state.messages[index - 1] : null;
    const isNewDay = !prevMsg || getDateKey(msg.timestamp) !== getDateKey(prevMsg.timestamp);

    const row = document.createElement("div");
    row.className = "virtual-row";

    if (isNewDay) {
      const dateDiv = document.createElement("div");
      dateDiv.className = "row-date-divider";
      const pill = document.createElement("span");
      pill.className = "date-pill";
      pill.textContent = formatDateLabel(msg.timestamp);
      dateDiv.appendChild(pill);
      row.appendChild(dateDiv);
    }

    if (msg.type === "system") {
      const sysWrap = document.createElement("div");
      sysWrap.className = "row-system";
      const sysPill = document.createElement("div");
      sysPill.className = "system-pill";
      sysPill.innerHTML = formatMessageTextHtml(msg.text || "System notice", state.searchQuery);
      sysWrap.appendChild(sysPill);
      row.appendChild(sysWrap);
      return row;
    }

    const isOutgoing = Boolean(state.activeUser && msg.sender === state.activeUser);
    const isFirstInGroup =
      isNewDay || !prevMsg || prevMsg.type === "system" || prevMsg.sender !== msg.sender;

    const wrap = document.createElement("div");
    const hasReactions = Array.isArray(msg.reactions) && msg.reactions.length > 0;
    wrap.className = `msg-wrap ${isOutgoing ? "msg-wrap--out" : "msg-wrap--in"}${
      hasReactions ? " msg-wrap--with-reactions" : ""
    }`;

    const bubble = document.createElement("div");
    bubble.className = `bubble ${isOutgoing ? "bubble--out" : "bubble--in"}${
      isFirstInGroup ? " bubble--tail" : ""
    }${isFlash ? " bubble--flash" : ""}`;

    if (!isOutgoing && isFirstInGroup && msg.sender) {
      const senderEl = document.createElement("div");
      senderEl.className = "bubble-sender";
      senderEl.style.color = senderColorVar(msg.sender, state.participants);
      senderEl.textContent = msg.sender;
      bubble.appendChild(senderEl);
    }

    if (msg.replyTo) {
      const replyBtn = document.createElement("button");
      replyBtn.type = "button";
      replyBtn.className = "reply-card";
      replyBtn.addEventListener("click", () => {
        if (callbacks.onReplyClick && msg.replyTo.id) {
          callbacks.onReplyClick(msg.replyTo.id);
        }
      });

      const rSender = document.createElement("div");
      rSender.className = "reply-sender";
      rSender.style.color = senderColorVar(msg.replyTo.sender, state.participants);
      rSender.textContent = msg.replyTo.sender || "Unknown";

      const rSnippet = document.createElement("div");
      rSnippet.className = "reply-snippet";
      rSnippet.textContent = msg.replyTo.snippet || "[Message]";

      replyBtn.appendChild(rSender);
      replyBtn.appendChild(rSnippet);
      bubble.appendChild(replyBtn);
    }

    if (msg.media && msg.media.filename) {
      const mediaBox = renderMediaBox(msg, mediaCache, callbacks.onMediaOpen);
      bubble.appendChild(mediaBox);
    }

    if (msg.text) {
      const textEl = document.createElement("div");
      textEl.className = "bubble-text";
      textEl.innerHTML = formatMessageTextHtml(msg.text, state.searchQuery);
      bubble.appendChild(textEl);
    }

    const metaEl = document.createElement("div");
    metaEl.className = "bubble-meta";
    const timeSpan = document.createElement("span");
    timeSpan.textContent = TIME_FMT.format(new Date(msg.timestamp));
    metaEl.appendChild(timeSpan);

    if (isOutgoing) {
      const ticks = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      ticks.setAttribute("viewBox", "0 0 16 11");
      ticks.setAttribute("class", "ticks-icon");
      ticks.setAttribute("aria-hidden", "true");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute(
        "d",
        "M11.07 0.65L4.57 7.15L2.07 4.65L0.93 5.79L4.57 9.43L12.21 1.79L11.07 0.65ZM14.85 0.65L8.35 7.15L7.63 6.43L6.49 7.57L8.35 9.43L16 1.79L14.85 0.65Z"
      );
      ticks.appendChild(path);
      metaEl.appendChild(ticks);
    }

    bubble.appendChild(metaEl);

    if (hasReactions) {
      const reactBar = document.createElement("div");
      reactBar.className = "reactions-bar";
      const counts = new Map();
      for (const r of msg.reactions) {
        counts.set(r.emoji, (counts.get(r.emoji) || 0) + 1);
      }
      for (const [emoji, count] of counts.entries()) {
        const chip = document.createElement("span");
        chip.textContent = count > 1 ? `${emoji} ${count}` : emoji;
        reactBar.appendChild(chip);
      }
      bubble.appendChild(reactBar);
    }

    wrap.appendChild(bubble);
    row.appendChild(wrap);
    return row;
  };
}

function renderMediaBox(msg, mediaCache, onMediaOpen) {
  const box = document.createElement("div");
  box.className = "media-box";
  const filename = msg.media.filename;
  const cached = mediaCache.getCached(filename);

  const renderPlaceholder = () => {
    box.innerHTML = "";
    const chip = document.createElement("div");
    chip.className = "media-placeholder";
    const badge = document.createElement("span");
    badge.className = "media-badge";
    badge.textContent = msg.type;
    const name = document.createElement("span");
    name.className = "media-name";
    name.textContent = filename;
    chip.appendChild(badge);
    chip.appendChild(name);
    box.appendChild(chip);
  };

  const renderResolvedUrl = (url) => {
    if (!url) {
      renderPlaceholder();
      return;
    }
    box.innerHTML = "";
    if (msg.type === "image" || msg.type === "sticker") {
      const img = document.createElement("img");
      img.className = "media-img";
      img.src = url;
      img.alt = filename;
      img.loading = "lazy";
      img.addEventListener("click", () => onMediaOpen && onMediaOpen("image", url, filename));
      box.appendChild(img);
    } else if (msg.type === "video") {
      const vid = document.createElement("video");
      vid.className = "media-video";
      vid.src = url;
      vid.controls = true;
      vid.preload = "metadata";
      box.appendChild(vid);
    } else if (msg.type === "audio") {
      const aud = document.createElement("audio");
      aud.className = "media-audio";
      aud.src = url;
      aud.controls = true;
      aud.preload = "metadata";
      box.appendChild(aud);
    } else {
      const link = document.createElement("a");
      link.className = "media-placeholder";
      link.href = url;
      link.download = filename;
      link.innerHTML = `<span class="media-badge">FILE</span><span class="media-name">${escapeHtml(filename)}</span>`;
      box.appendChild(link);
    }
  };

  if (cached !== undefined) {
    renderResolvedUrl(cached);
  } else {
    renderPlaceholder();
    mediaCache.resolve(filename).then((url) => {
      if (url && box.isConnected) {
        renderResolvedUrl(url);
      }
    });
  }

  return box;
}

/**
 * Browser port of Python Mode A parser (txt_parser.py) & deterministic SHA-256 IDs (schema.py).
 */

const INVISIBLE_CHARS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const WHITESPACE_RE = /\s+/g;

const ANDROID_LINE_RE =
  /^(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?)\s+-\s+(.*)$/i;
const IOS_LINE_RE =
  /^\[(\d{1,4}[./-]\d{1,2}[./-]\d{1,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?)\]\s+(.*)$/i;

const ANDROID_ATTACHED_RE = /^(.+?)\s*\(file attached\)\s*$/i;
const IOS_ATTACHED_RE = /^<attached:\s*(.+?)>\s*$/i;

const OMITTED_MAP = {
  "<media omitted>": ["document", "[Media omitted]"],
  "image omitted": ["image", "[Image omitted]"],
  "video omitted": ["video", "[Video omitted]"],
  "audio omitted": ["audio", "[Audio omitted]"],
  "sticker omitted": ["sticker", "[Sticker omitted]"],
  "gif omitted": ["image", "[GIF omitted]"],
  "document omitted": ["document", "[Document omitted]"],
  "contact card omitted": ["document", "[Contact omitted]"],
};

const SYSTEM_PHRASES = [
  "end-to-end encrypted",
  "changed the subject",
  "changed this group",
  "changed the group",
  "changed their phone number",
  "security code changed",
  "created group",
  "joined using",
  "added ",
  "removed ",
  "left",
  "you were added",
  "messages to this chat",
  "disappearing messages",
];

const EXT_TO_TYPE_MIME = {
  ".jpg": ["image", "image/jpeg"],
  ".jpeg": ["image", "image/jpeg"],
  ".png": ["image", "image/png"],
  ".gif": ["image", "image/gif"],
  ".webp": ["image", "image/webp"],
  ".bmp": ["image", "image/bmp"],
  ".heic": ["image", "image/heic"],
  ".svg": ["image", "image/svg+xml"],
  ".mp4": ["video", "video/mp4"],
  ".mov": ["video", "video/quicktime"],
  ".3gp": ["video", "video/3gpp"],
  ".mkv": ["video", "video/x-matroska"],
  ".webm": ["video", "video/webm"],
  ".avi": ["video", "video/x-msvideo"],
  ".opus": ["audio", "audio/ogg; codecs=opus"],
  ".ogg": ["audio", "audio/ogg"],
  ".mp3": ["audio", "audio/mpeg"],
  ".m4a": ["audio", "audio/mp4"],
  ".aac": ["audio", "audio/aac"],
  ".wav": ["audio", "audio/wav"],
  ".amr": ["audio", "audio/amr"],
  ".pdf": ["document", "application/pdf"],
  ".doc": ["document", "application/msword"],
  ".docx": ["document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".xls": ["document", "application/vnd.ms-excel"],
  ".xlsx": ["document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ".txt": ["document", "text/plain"],
  ".csv": ["document", "text/csv"],
  ".vcf": ["document", "text/vcard"],
  ".zip": ["document", "application/zip"],
};

export function cleanInvisibleChars(value) {
  return value ? value.replace(INVISIBLE_CHARS_RE, "") : "";
}

export function normalizeAliasMap(rawAliases) {
  const map = new Map();
  if (!rawAliases) return map;
  const entries = rawAliases instanceof Map ? rawAliases.entries() : Object.entries(rawAliases);
  for (const [k, v] of entries) {
    const key = cleanInvisibleChars(String(k)).replace(WHITESPACE_RE, " ").trim().normalize("NFC").toLowerCase();
    const val = cleanInvisibleChars(String(v)).replace(WHITESPACE_RE, " ").trim().normalize("NFC");
    if (key && val) map.set(key, val);
  }
  return map;
}

export function resolveSender(rawSender, aliasMap = null) {
  if (rawSender === null || rawSender === undefined) return null;
  const cleaned = cleanInvisibleChars(String(rawSender)).replace(WHITESPACE_RE, " ").trim();
  if (!cleaned) return null;
  const normalized = cleaned.normalize("NFC");
  if (aliasMap && aliasMap.size > 0) {
    const mapped = aliasMap.get(normalized.toLowerCase());
    if (mapped) return mapped;
  }
  return normalized;
}

function baseName(filePath) {
  const parts = String(filePath).split(/[\\/]/);
  return parts[parts.length - 1] || "";
}

export function guessMediaType(filename) {
  const name = baseName(filename);
  const lower = name.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : "";

  if (lower.startsWith("stk-") && ext === ".webp") {
    return ["sticker", "image/webp"];
  }
  if (ext && EXT_TO_TYPE_MIME[ext]) {
    return EXT_TO_TYPE_MIME[ext];
  }
  return ["document", "application/octet-stream"];
}

function buildMediaObject(filename, mediaPrefix = "media") {
  const cleanName = baseName(filename);
  const [msgType, mimeType] = guessMediaType(cleanName);
  const relPath = `${mediaPrefix.replace(/\/+$/, "")}/${cleanName}`;
  return [
    msgType,
    {
      filename: cleanName,
      mimeType,
      relativePath: relPath,
    },
  ];
}

function detectDayFirst(dateTokens, preference = "auto") {
  if (preference === "dmy") return true;
  if (preference === "mdy") return false;
  const limit = Math.min(dateTokens.length, 500);
  for (let i = 0; i < limit; i++) {
    const parts = dateTokens[i].split(/[./-]/);
    if (parts.length !== 3 || parts[0].length === 4) continue;
    const first = Number(parts[0]);
    const second = Number(parts[1]);
    if (first > 12) return true;
    if (second > 12) return false;
  }
  return true;
}

function parseTimestampMs(dateStr, timeStr, dayFirst) {
  const rawParts = dateStr.split(/[./-]/);
  const parts = rawParts.map((p) => Number(p));
  let year, month, day;
  if (rawParts[0].length === 4) {
    [year, month, day] = parts;
  } else {
    const [a, b, y] = parts;
    year = y < 100 ? 2000 + y : y;
    if (dayFirst) {
      day = a;
      month = b;
    } else {
      month = a;
      day = b;
    }
  }

  let normTime = cleanInvisibleChars(timeStr)
    .replace(/[\u202f\u00a0]/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\./g, "");

  let ampm = null;
  if (normTime.endsWith("am") || normTime.endsWith("pm")) {
    ampm = normTime.slice(-2);
    normTime = normTime.slice(0, -2).trim();
  }

  const tParts = normTime.split(":").map((x) => Number(x));
  let hour = tParts[0];
  const minute = tParts[1] || 0;
  const second = tParts[2] || 0;

  if (ampm === "pm" && hour < 12) hour += 12;
  else if (ampm === "am" && hour === 12) hour = 0;

  return Date.UTC(year, month - 1, day, hour, minute, second, 0);
}

function splitSenderAndBody(rest) {
  const colonIdx = rest.indexOf(": ");
  if (colonIdx === -1) {
    if (rest.endsWith(":")) {
      const candidate = rest.slice(0, -1).trim();
      const lowerCand = candidate.toLowerCase();
      if (candidate && !SYSTEM_PHRASES.some((p) => lowerCand.includes(p))) {
        return [candidate, ""];
      }
    }
    return [null, rest];
  }

  const candidate = rest.slice(0, colonIdx).trim();
  const lowerCand = candidate.toLowerCase();
  if (!candidate || candidate.length > 64 || SYSTEM_PHRASES.some((p) => lowerCand.includes(p))) {
    return [null, rest];
  }
  return [candidate, rest.slice(colonIdx + 2)];
}

function interpretBody(rawBody, sender, mediaPrefix = "media") {
  const lines = rawBody.split("\n");
  if (!lines.length) {
    return [sender === null ? "system" : "text", "", null];
  }

  if (sender === null) {
    return ["system", cleanInvisibleChars(rawBody).trim(), null];
  }

  const firstClean = cleanInvisibleChars(lines[0]).trim();
  const lowerFirst = firstClean.toLowerCase();

  if (OMITTED_MAP[lowerFirst]) {
    const [omittedType, label] = OMITTED_MAP[lowerFirst];
    const extra = lines.slice(1).join("\n").trim();
    const text = extra ? `${label}\n${extra}`.trim() : label;
    return [omittedType, text, null];
  }

  for (const re of [ANDROID_ATTACHED_RE, IOS_ATTACHED_RE]) {
    const match = firstClean.match(re);
    if (match) {
      const filename = cleanInvisibleChars(match[1]).trim();
      const [msgType, media] = buildMediaObject(filename, mediaPrefix);
      const caption = lines.slice(1).join("\n").trim();
      return [msgType, caption, media];
    }
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const cleanedLine = cleanInvisibleChars(lines[idx]).trim();
    for (const re of [ANDROID_ATTACHED_RE, IOS_ATTACHED_RE]) {
      const match = cleanedLine.match(re);
      if (match) {
        const filename = cleanInvisibleChars(match[1]).trim();
        const [msgType, media] = buildMediaObject(filename, mediaPrefix);
        const remaining = lines.filter((_, j) => j !== idx).join("\n").trim();
        return [msgType, remaining, media];
      }
    }
  }

  return ["text", cleanInvisibleChars(rawBody).trim(), null];
}

function normalizeTextForId(text) {
  if (!text) return "";
  return cleanInvisibleChars(text)
    .replace(/\r\n|\r/g, "\n")
    .replace(/[\u202f\u00a0]/g, " ")
    .normalize("NFC")
    .trim();
}

function canonicalIdKey(timestampMs, sender, msgType, text, media) {
  const mBucket = Math.floor(timestampMs / 60000);
  const senderKey = (sender || "__system__").toLowerCase();
  const normText = normalizeTextForId(text);
  let bodyKey;
  if (media && media.filename) {
    const fname = baseName(media.filename).toLowerCase();
    bodyKey = normText ? `media:${fname}|${normText}` : `media:${fname}`;
  } else {
    bodyKey = msgType === "system" ? `system:${normText}` : `text:${normText}`;
  }
  return [mBucket, senderKey, bodyKey];
}

async function sha256Hex16(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Parse raw .txt content into intermediate message records (without final IDs yet)
 * so sender aliases can be inspected and mapped before SHA-256 hashing.
 */
export function extractRawTxtEntries(content, dateFormat = "auto", mediaPrefix = "media") {
  const rawLines = content.replace(/\r\n|\r/g, "\n").split("\n");
  const matchedEntries = [];
  const dateTokens = [];

  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i];
    const line = cleanInvisibleChars(rawLine).replace(/[\u202f\u00a0]/g, " ");
    const stripped = line.replace(/^\s+/, "");
    const match = stripped.match(IOS_LINE_RE) || stripped.match(ANDROID_LINE_RE);
    if (match) {
      dateTokens.push(match[1]);
      matchedEntries.push([match[1], match[2], match[3]]);
    } else if (matchedEntries.length > 0) {
      const prev = matchedEntries[matchedEntries.length - 1];
      prev[2] = `${prev[2]}\n${rawLine}`;
    }
  }

  const dayFirst = detectDayFirst(dateTokens, dateFormat);
  const rawMessages = [];
  const rawSendersSet = new Set();

  for (const [dateTok, timeTok, rest] of matchedEntries) {
    const timestamp = parseTimestampMs(dateTok, timeTok, dayFirst);
    const [rawSender, rawBody] = splitSenderAndBody(rest);
    const normalizedRawSender = rawSender !== null ? resolveSender(rawSender, null) : null;
    if (normalizedRawSender) {
      rawSendersSet.add(normalizedRawSender);
    }
    const [type, text, media] = interpretBody(rawBody, normalizedRawSender, mediaPrefix);
    rawMessages.push({
      timestamp,
      rawSender: normalizedRawSender,
      type,
      text,
      media,
    });
  }

  return {
    rawMessages,
    detectedSenders: Array.from(rawSendersSet),
  };
}

/**
 * Finalize intermediate entries by applying sender aliases and computing deterministic SHA-256 IDs.
 */
export async function finalizeTxtMessages(rawMessages, rawAliases = null) {
  const aliasMap = normalizeAliasMap(rawAliases);
  const counts = new Map();
  const payloads = new Array(rawMessages.length);
  const senders = new Array(rawMessages.length);

  for (let i = 0; i < rawMessages.length; i++) {
    const item = rawMessages[i];
    const sender = resolveSender(item.rawSender, aliasMap);
    senders[i] = sender;
    const [mBucket, senderKey, bodyKey] = canonicalIdKey(
      item.timestamp,
      sender,
      item.type,
      item.text,
      item.media
    );
    const mapKey = `${mBucket}|${senderKey}|${bodyKey}`;
    const seq = counts.get(mapKey) || 0;
    counts.set(mapKey, seq + 1);
    payloads[i] = `${mapKey}|${seq}`;
  }

  // Hash in batches via Promise.all for high throughput on 50k+ lines.
  const BATCH = 2000;
  const ids = new Array(rawMessages.length);
  for (let start = 0; start < payloads.length; start += BATCH) {
    const end = Math.min(payloads.length, start + BATCH);
    const slicePromises = [];
    for (let j = start; j < end; j++) {
      slicePromises.push(sha256Hex16(payloads[j]));
    }
    const resolved = await Promise.all(slicePromises);
    for (let j = 0; j < resolved.length; j++) {
      ids[start + j] = resolved[j];
    }
  }

  const messages = new Array(rawMessages.length);
  for (let i = 0; i < rawMessages.length; i++) {
    const item = rawMessages[i];
    messages[i] = {
      id: ids[i],
      timestamp: item.timestamp,
      sender: senders[i],
      type: item.type,
      text: item.text,
      replyTo: null,
      reactions: [],
      media: item.media,
      source: "txt",
    };
  }

  return messages;
}

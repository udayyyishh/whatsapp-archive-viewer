/**
 * Web Worker for off-thread JSON/TXT/ZIP parsing, SHA-256 deduplication,
 * date indexing, and fast keyword search.
 */

import { strFromU8, unzipSync } from "../vendor/fflate.min.js";
import {
  extractRawTxtEntries,
  finalizeTxtMessages,
  guessMediaType,
} from "./parser-txt.js";

let searchCorpus = [];
let cachedIdSet = new Set();
let stagedExport = null;

function pad2(n) {
  return n < 10 ? `0${n}` : `${n}`;
}

function toDateKey(tsMs) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function buildIndices(messages) {
  const dateIndex = Object.create(null);
  const corpus = new Array(messages.length);
  const idSet = new Set();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.id) idSet.add(msg.id);
    const dKey = toDateKey(msg.timestamp);
    if (dateIndex[dKey] === undefined) {
      dateIndex[dKey] = i;
    }
    corpus[i] = {
      text: (msg.text || "").toLowerCase(),
      sender: (msg.sender || "").toLowerCase(),
      media: (msg.media && msg.media.filename ? msg.media.filename : "").toLowerCase(),
    };
  }

  searchCorpus = corpus;
  cachedIdSet = idSet;
  return dateIndex;
}

async function readTxtOrZipFile(file) {
  const lowerName = file.name.toLowerCase();
  const titleBase = file.name
    .replace(/\.(txt|zip)$/i, "")
    .replace(/^WhatsApp Chat with\s+/i, "")
    .trim();

  if (lowerName.endsWith(".txt")) {
    const text = await file.text();
    const { rawMessages, detectedSenders } = extractRawTxtEntries(text);
    return {
      chatTitle: titleBase || "Chat Archive",
      rawMessages,
      detectedSenders,
      mediaEntries: [],
    };
  }

  if (lowerName.endsWith(".zip")) {
    const buf = new Uint8Array(await file.arrayBuffer());
    const files = unzipSync(buf);
    const names = Object.keys(files).filter((n) => !n.endsWith("/"));
    const txtNames = names.filter((n) => n.toLowerCase().endsWith(".txt"));
    if (txtNames.length === 0) {
      throw new Error(`No .txt chat export found inside ${file.name}`);
    }

    txtNames.sort((a, b) => {
      const aBase = a.split(/[\\/]/).pop().toLowerCase();
      const bBase = b.split(/[\\/]/).pop().toLowerCase();
      if (aBase === "_chat.txt" && bBase !== "_chat.txt") return -1;
      if (bBase === "_chat.txt" && aBase !== "_chat.txt") return 1;
      return a.length - b.length;
    });

    const chosenTxt = txtNames[0];
    const text = strFromU8(files[chosenTxt]);
    const { rawMessages, detectedSenders } = extractRawTxtEntries(text);

    const mediaEntries = [];
    for (const entryName of names) {
      if (entryName === chosenTxt) continue;
      const base = entryName.split(/[\\/]/).pop();
      if (!base) continue;
      const [, mimeType] = guessMediaType(base);
      const bytes = files[entryName];
      mediaEntries.push({
        filename: base,
        mimeType,
        blob: new Blob([bytes], { type: mimeType }),
      });
    }

    return {
      chatTitle: titleBase || "Chat Archive",
      rawMessages,
      detectedSenders,
      mediaEntries,
    };
  }

  throw new Error(`Unsupported file type: ${file.name}`);
}

self.onmessage = async (event) => {
  const { type, payload } = event.data || {};

  try {
    if (type === "PARSE_JSON") {
      const rawText = await payload.file.text();
      const parsed = JSON.parse(rawText);
      if (!parsed || !Array.isArray(parsed.messages)) {
        throw new Error("Invalid JSON format: expected top-level 'messages' array.");
      }

      const messages = parsed.messages.slice().sort((a, b) => a.timestamp - b.timestamp);
      const dateIndex = buildIndices(messages);

      const participants = Array.isArray(parsed.participants) && parsed.participants.length > 0
        ? parsed.participants
        : Array.from(new Set(messages.map((m) => m.sender).filter(Boolean)));

      self.postMessage({
        type: "PARSED_JSON",
        payload: {
          chatTitle: parsed.chatTitle || "Chat Archive",
          participants,
          exportedAt: parsed.exportedAt || null,
          messages,
          dateIndex,
        },
      });
      return;
    }

    if (type === "PARSE_TXT_OR_ZIP") {
      const parsed = await readTxtOrZipFile(payload.file);
      const messages = await finalizeTxtMessages(parsed.rawMessages, payload.aliases || null);
      messages.sort((a, b) => a.timestamp - b.timestamp);
      const dateIndex = buildIndices(messages);
      const participants = Array.from(new Set(messages.map((m) => m.sender).filter(Boolean)));

      self.postMessage({
        type: "PARSED_TXT_IMPORT",
        payload: {
          chatTitle: parsed.chatTitle,
          participants,
          exportedAt: new Date().toISOString(),
          messages,
          dateIndex,
          mediaEntries: parsed.mediaEntries,
        },
      });
      return;
    }

    if (type === "INSPECT_MERGE_EXPORT") {
      stagedExport = await readTxtOrZipFile(payload.file);
      self.postMessage({
        type: "MERGE_EXPORT_INSPECTED",
        payload: {
          filename: payload.file.name,
          incomingCount: stagedExport.rawMessages.length,
          detectedSenders: stagedExport.detectedSenders,
          mediaCount: stagedExport.mediaEntries.length,
        },
      });
      return;
    }

    if (type === "EXECUTE_STAGED_MERGE") {
      if (!stagedExport) {
        throw new Error("No export staged for merge.");
      }
      const currentExport = stagedExport;
      stagedExport = null;

      const existingIds =
        Array.isArray(payload.existingIds) && payload.existingIds.length > 0
          ? new Set(payload.existingIds)
          : new Set(cachedIdSet);
      const finalized = await finalizeTxtMessages(currentExport.rawMessages, payload.aliases || null);

      const newMessages = [];
      let skipped = 0;
      for (let i = 0; i < finalized.length; i++) {
        const msg = finalized[i];
        if (existingIds.has(msg.id)) {
          skipped += 1;
        } else {
          existingIds.add(msg.id);
          newMessages.push(msg);
        }
      }

      self.postMessage({
        type: "MERGE_COMPLETE",
        payload: {
          newMessages,
          mediaEntries: currentExport.mediaEntries,
          stats: {
            incoming: finalized.length,
            added: newMessages.length,
            skipped,
          },
        },
      });
      return;
    }

    if (type === "INDEX_MESSAGES") {
      const dateIndex = buildIndices(payload.messages || []);
      self.postMessage({
        type: "INDEX_READY",
        payload: { dateIndex, count: searchCorpus.length },
      });
      return;
    }

    if (type === "SEARCH") {
      const { query, requestId } = payload;
      const needle = (query || "").trim().toLowerCase();
      if (!needle) {
        self.postMessage({
          type: "SEARCH_RESULTS",
          payload: { requestId, query, matches: [] },
        });
        return;
      }

      const matches = [];
      for (let i = 0; i < searchCorpus.length; i++) {
        const entry = searchCorpus[i];
        if (
          entry.text.includes(needle) ||
          entry.sender.includes(needle) ||
          entry.media.includes(needle)
        ) {
          matches.push(i);
        }
      }

      self.postMessage({
        type: "SEARCH_RESULTS",
        payload: { requestId, query, matches },
      });
    }
  } catch (err) {
    self.postMessage({
      type: "WORKER_ERROR",
      payload: { message: err instanceof Error ? err.message : String(err) },
    });
  }
};

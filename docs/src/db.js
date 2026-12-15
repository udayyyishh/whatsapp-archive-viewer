/**
 * IndexedDB persistence layer for chat metadata, chunked messages, and media blobs.
 */

const DB_NAME = "WhatsAppArchiveDB";
const DB_VERSION = 1;
const CHUNK_SIZE = 2000;

let dbPromise = null;

export function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("chunks")) {
        db.createObjectStore("chunks", { keyPath: "chunkIndex" });
      }
      if (!db.objectStoreNames.contains("mediaBlobs")) {
        db.createObjectStore("mediaBlobs", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txComplete(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction error"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

export async function saveChatArchive(archive, onProgress = null) {
  const db = await openDatabase();
  const messages = archive.messages || [];
  const totalChunks = Math.ceil(messages.length / CHUNK_SIZE);

  // Clear existing chunks before writing new archive.
  {
    const clearTx = db.transaction(["chunks", "meta"], "readwrite");
    clearTx.objectStore("chunks").clear();
    clearTx.objectStore("meta").delete("chatMeta");
    await txComplete(clearTx);
  }

  // Write chunks in batches so progress updates stay responsive on mobile.
  const BATCH_CHUNKS = 5;
  for (let startChunk = 0; startChunk < totalChunks; startChunk += BATCH_CHUNKS) {
    const endChunk = Math.min(totalChunks, startChunk + BATCH_CHUNKS);
    const tx = db.transaction(["chunks"], "readwrite");
    const store = tx.objectStore("chunks");
    for (let c = startChunk; c < endChunk; c++) {
      const slice = messages.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
      store.put({ chunkIndex: c, messages: slice });
    }
    await txComplete(tx);
    if (onProgress) {
      onProgress(Math.min(1, endChunk / Math.max(1, totalChunks)));
    }
  }

  const metaTx = db.transaction(["meta"], "readwrite");
  metaTx.objectStore("meta").put({
    key: "chatMeta",
    chatTitle: archive.chatTitle || "Chat Archive",
    participants: archive.participants || [],
    activeUser: archive.activeUser || (archive.participants && archive.participants[0]) || null,
    totalCount: messages.length,
    totalChunks,
    dateIndex: archive.dateIndex || {},
    exportedAt: archive.exportedAt || null,
    updatedAt: Date.now(),
  });
  await txComplete(metaTx);
}

export async function loadChatArchive() {
  const db = await openDatabase();
  const metaTx = db.transaction(["meta"], "readonly");
  const meta = await reqToPromise(metaTx.objectStore("meta").get("chatMeta"));
  if (!meta || !meta.totalCount) return null;

  const chunkTx = db.transaction(["chunks"], "readonly");
  const chunkStore = chunkTx.objectStore("chunks");
  const allChunks = await reqToPromise(chunkStore.getAll());
  allChunks.sort((a, b) => a.chunkIndex - b.chunkIndex);

  const messages = [];
  for (const chunk of allChunks) {
    if (Array.isArray(chunk.messages)) {
      for (let i = 0; i < chunk.messages.length; i++) {
        messages.push(chunk.messages[i]);
      }
    }
  }
  return { meta, messages };
}

export async function updateChatMeta(patch) {
  const db = await openDatabase();
  const tx = db.transaction(["meta"], "readwrite");
  const store = tx.objectStore("meta");
  const existing = await reqToPromise(store.get("chatMeta"));
  if (!existing) return;
  store.put({ ...existing, ...patch, updatedAt: Date.now() });
  await txComplete(tx);
}

export async function saveMediaFiles(files) {
  if (!files || files.length === 0) return 0;
  const db = await openDatabase();
  const tx = db.transaction(["mediaBlobs"], "readwrite");
  const store = tx.objectStore("mediaBlobs");
  let saved = 0;

  for (const file of files) {
    const baseName = file.name.split(/[\\/]/).pop();
    if (!baseName) continue;
    store.put({
      key: baseName.toLowerCase(),
      filename: baseName,
      mimeType: file.type || "",
      blob: file,
    });
    saved += 1;
  }
  await txComplete(tx);
  return saved;
}

export async function saveMediaEntries(entries) {
  if (!entries || entries.length === 0) return 0;
  const db = await openDatabase();
  const tx = db.transaction(["mediaBlobs"], "readwrite");
  const store = tx.objectStore("mediaBlobs");
  let saved = 0;

  for (const entry of entries) {
    if (!entry || !entry.filename || !entry.blob) continue;
    store.put({
      key: entry.filename.toLowerCase(),
      filename: entry.filename,
      mimeType: entry.mimeType || "",
      blob: entry.blob,
    });
    saved += 1;
  }
  await txComplete(tx);
  return saved;
}

export async function loadAllMediaKeys() {
  const db = await openDatabase();
  const tx = db.transaction(["mediaBlobs"], "readonly");
  const keys = await reqToPromise(tx.objectStore("mediaBlobs").getAllKeys());
  return new Set(keys);
}

export async function getMediaBlob(filename) {
  if (!filename) return null;
  const key = filename.split(/[\\/]/).pop().toLowerCase();
  const db = await openDatabase();
  const tx = db.transaction(["mediaBlobs"], "readonly");
  const record = await reqToPromise(tx.objectStore("mediaBlobs").get(key));
  return record ? record.blob : null;
}

export async function getMediaCount() {
  const db = await openDatabase();
  const tx = db.transaction(["mediaBlobs"], "readonly");
  return reqToPromise(tx.objectStore("mediaBlobs").count());
}

export async function clearAllData() {
  const db = await openDatabase();
  const tx = db.transaction(["meta", "chunks", "mediaBlobs"], "readwrite");
  tx.objectStore("meta").delete("chatMeta");
  tx.objectStore("chunks").clear();
  tx.objectStore("mediaBlobs").clear();
  await txComplete(tx);
}

export function getSavedTheme() {
  try {
    return localStorage.getItem("wa_archive_theme") || "light";
  } catch {
    return "light";
  }
}

export function saveTheme(theme) {
  try {
    localStorage.setItem("wa_archive_theme", theme);
  } catch {
    // Ignore storage restriction errors.
  }
}

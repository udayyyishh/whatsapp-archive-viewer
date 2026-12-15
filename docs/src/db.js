/**
 * IndexedDB persistence layer for chat metadata, chunked messages, and media blobs.
 */

const DB_NAME = "WhatsAppArchiveDB";
const DB_VERSION = 1;
const CHUNK_SIZE = 5000;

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

  // Pre-serialize chunks off the IDB transaction so the write transaction commits in one fsync.
  const serializedChunks = new Array(totalChunks);
  for (let c = 0; c < totalChunks; c++) {
    const slice = messages.slice(c * CHUNK_SIZE, (c + 1) * CHUNK_SIZE);
    serializedChunks[c] = { chunkIndex: c, payload: JSON.stringify(slice) };
    if (onProgress && totalChunks > 0) {
      onProgress(0.5 * ((c + 1) / totalChunks));
    }
  }

  const tx = db.transaction(["chunks", "meta"], "readwrite");
  const chunkStore = tx.objectStore("chunks");
  const metaStore = tx.objectStore("meta");
  chunkStore.clear();
  for (let c = 0; c < totalChunks; c++) {
    chunkStore.put(serializedChunks[c]);
  }
  metaStore.put({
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
  await txComplete(tx);
  if (onProgress) onProgress(1);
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

  const messages = new Array(meta.totalCount);
  let writeIdx = 0;
  for (const chunk of allChunks) {
    const arr = typeof chunk.payload === "string" ? JSON.parse(chunk.payload) : chunk.messages;
    if (Array.isArray(arr)) {
      for (let i = 0; i < arr.length; i++) {
        messages[writeIdx++] = arr[i];
      }
    }
  }
  if (writeIdx !== messages.length) {
    messages.length = writeIdx;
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

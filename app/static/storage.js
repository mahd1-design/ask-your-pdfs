"use strict";

/*
 * Browser-side persistence.
 *
 * - The document library (file list + passages + embeddings) lives in IndexedDB,
 *   because a few PDFs produce several MB of vectors (too big for localStorage).
 * - The chat history is small text, so it lives in localStorage.
 *
 * Everything is best-effort: private windows or blocked storage just mean
 * nothing is remembered, and the app works exactly as before.
 *
 * Library shape:
 *   { version, savedAt, dim, files: [{name, pages, chunks}],
 *     chunks: [{source, page, text}], vectors: Float32Array (chunks.length * dim) }
 */
(() => {
  const DB_NAME = "ask-your-pdfs";
  const STORE = "library";
  const KEY = "current";
  const CHAT_KEY = "ayp.chat.v1";
  const VERSION = 1;
  const MAX_AGE_MS = 30 * 24 * 3600 * 1000; // forget documents after 30 days
  const MAX_CHAT = 40;

  let dbPromise = null;

  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        if (!("indexedDB" in window)) { reject(new Error("IndexedDB unavailable")); return; }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
  }

  async function tx(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req && req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  // ---------- encoding ----------

  function b64ToFloat32(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  }

  function float32ToB64(arr) {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  // ---------- library operations (pure) ----------

  function fromUpload(res) {
    return {
      version: VERSION,
      savedAt: Date.now(),
      dim: res.index.dim,
      files: res.files.map(({ name, pages, chunks }) => ({ name, pages, chunks })),
      chunks: res.index.chunks,
      vectors: b64ToFloat32(res.index.vectors_b64),
    };
  }

  // Keep only the chunks (and their vector rows) whose source passes `keep`.
  function filterRows(lib, keep) {
    const rows = [];
    lib.chunks.forEach((c, i) => { if (keep(c.source)) rows.push(i); });
    const vectors = new Float32Array(rows.length * lib.dim);
    rows.forEach((r, j) => vectors.set(lib.vectors.subarray(r * lib.dim, (r + 1) * lib.dim), j * lib.dim));
    return { chunks: rows.map((r) => lib.chunks[r]), vectors };
  }

  // Add `incoming` to `base`; a file with the same name replaces the old one.
  function merge(base, incoming) {
    if (!base || base.dim !== incoming.dim) return incoming;
    const replaced = new Set(incoming.files.map((f) => f.name));
    const kept = filterRows(base, (src) => !replaced.has(src));
    const vectors = new Float32Array(kept.vectors.length + incoming.vectors.length);
    vectors.set(kept.vectors, 0);
    vectors.set(incoming.vectors, kept.vectors.length);
    return {
      version: VERSION,
      savedAt: Date.now(),
      dim: base.dim,
      files: [...base.files.filter((f) => !replaced.has(f.name)), ...incoming.files],
      chunks: [...kept.chunks, ...incoming.chunks],
      vectors,
    };
  }

  function without(lib, name) {
    const kept = filterRows(lib, (src) => src !== name);
    return { ...lib, savedAt: Date.now(), files: lib.files.filter((f) => f.name !== name), ...kept };
  }

  function toRestorePayload(lib) {
    return {
      files: lib.files,
      index: { dim: lib.dim, vectors_b64: float32ToB64(lib.vectors), chunks: lib.chunks },
    };
  }

  // ---------- persistence ----------

  async function load() {
    try {
      const lib = await tx("readonly", (s) => s.get(KEY));
      if (!lib || lib.version !== VERSION || !lib.files?.length) return null;
      if (Date.now() - lib.savedAt > MAX_AGE_MS) { await clear(); return null; }
      if (!(lib.vectors instanceof Float32Array) || lib.vectors.length !== lib.chunks.length * lib.dim) return null;
      return lib;
    } catch { return null; }
  }

  async function save(lib) {
    try { await tx("readwrite", (s) => s.put(lib, KEY)); return true; } catch { return false; }
  }

  async function clear() {
    try { await tx("readwrite", (s) => s.delete(KEY)); } catch { /* ignore */ }
  }

  function loadChat() {
    try {
      const items = JSON.parse(localStorage.getItem(CHAT_KEY) || "[]");
      return Array.isArray(items) ? items : [];
    } catch { return []; }
  }

  function saveChat(items) {
    try { localStorage.setItem(CHAT_KEY, JSON.stringify(items.slice(-MAX_CHAT))); } catch { /* full or blocked */ }
  }

  function clearChat() {
    try { localStorage.removeItem(CHAT_KEY); } catch { /* ignore */ }
  }

  window.LocalLibrary = {
    fromUpload, merge, without, toRestorePayload,
    load, save, clear, loadChat, saveChat, clearChat,
  };
})();

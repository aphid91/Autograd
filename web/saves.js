// Boards saved in the browser: whole .npz files, in IndexedDB.
//
// They used to live in localStorage, base64, and that is what ran out:
// localStorage is about 5M characters per site (measured in Chromium), a
// save is 75-625 KB of .npz and a third more as base64, and the four saves
// the app keeps by itself are each a whole copy of the board -- so a big
// board's autosaves alone took most of the quota and every later write,
// the exitsave included, failed as "storage full". IndexedDB keeps the bytes
// as they are and its quota is a share of the disk, not a fixed 5 MB.
//
// One save is still written to localStorage, on request (`{ sync: true }`):
// the exitsave. It is written as the app is hidden, which on a phone is the
// only warning a close gives, and an IndexedDB write is asynchronous -- it
// may not finish before the page is frozen or killed. localStorage writes
// synchronously, and one copy fits easily.
//
// Each name lives in exactly one of the two stores: writing it to one
// removes it from the other. listSaves() merges them, and stays synchronous
// -- the index is held in memory (`idbIndex`), loaded by openSaves() --
// while reading, writing and deleting a save's bytes are asynchronous.
//
// openSaves() also moves the saves an older version left in localStorage
// into IndexedDB (freeing the quota they filled), and asks for persistent
// storage (see requestPersist()). Without IndexedDB (a private window, or
// it refuses to open) everything falls back to localStorage, as before.
// Every access is guarded: storage can be absent, full, or throw.

import { persistEnabled } from "./persist.js";

const INDEX_KEY = "gates.web.saves.v1";
const ITEM_KEY = (name) => `gates.web.save.v1:${name}`;
const DB_NAME = "gates.web.saves";
const DB_VERSION = 1;
// Two stores, keyed by name: "meta" ({ name, savedAt, bytes, ... }) and
// "data" ({ name, bytes: Uint8Array }), so listing never reads a board.
const META = "meta", DATA = "data";

let db = null;                // the open IDBDatabase, or null: localStorage only
const idbIndex = new Map();   // name -> meta, for the saves in IndexedDB

// --- localStorage ------------------------------------------------------------

function readIndex() {
  try {
    const v = JSON.parse(localStorage.getItem(INDEX_KEY) || "[]");
    return Array.isArray(v) ? v.filter(e => e && typeof e.name === "string") : [];
  } catch { return []; }
}

function writeIndex(index) {
  localStorage.setItem(INDEX_KEY, JSON.stringify(index));
}

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function lsPut(name, bytes, meta) {
  const index = readIndex().filter(e => e.name !== name);
  index.push({ ...meta, name, savedAt: Date.now(), bytes: bytes.length });
  try {
    localStorage.setItem(ITEM_KEY(name), toBase64(bytes));
    writeIndex(index);
  } catch (err) {
    // Do not leave a half-written save listed, or an item nothing lists.
    try { if (!readIndex().some(e => e.name === name)) localStorage.removeItem(ITEM_KEY(name)); } catch { /* */ }
    throw new Error(`the browser would not store it (${quotaText(err)})`);
  }
}

function lsRemove(name) {
  try {
    const index = readIndex();
    if (index.some(e => e.name === name)) writeIndex(index.filter(e => e.name !== name));
    localStorage.removeItem(ITEM_KEY(name));
  } catch { /* nothing to do */ }
}

function lsGet(name) {
  try {
    const text = localStorage.getItem(ITEM_KEY(name));
    return text === null ? null : fromBase64(text);
  } catch { return null; }
}

function quotaText(err) {
  return err?.name === "QuotaExceededError" ? "storage is full -- delete an old save" : (err?.message || String(err));
}

// --- IndexedDB -----------------------------------------------------------------

// A request or a transaction as a promise.
const done = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
const committed = (tx) => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = () => rej(tx.error);
  tx.onabort = () => rej(tx.error || new Error("the write was abandoned"));
});

function openDb() {
  return new Promise((res, rej) => {
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); } catch (e) { rej(e); return; }
    req.onupgradeneeded = () => {
      const d = req.result;
      if (!d.objectStoreNames.contains(META)) d.createObjectStore(META, { keyPath: "name" });
      if (!d.objectStoreNames.contains(DATA)) d.createObjectStore(DATA, { keyPath: "name" });
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
    req.onblocked = () => rej(new Error("blocked"));
  });
}

async function idbPut(name, bytes, meta) {
  const entry = { ...meta, name, savedAt: Date.now(), bytes: bytes.length };
  const tx = db.transaction([META, DATA], "readwrite");
  tx.objectStore(META).put(entry);
  // A copy: the caller's array may be a view on a buffer it goes on using.
  tx.objectStore(DATA).put({ name, bytes: bytes.slice() });
  await committed(tx);
  idbIndex.set(name, entry);
}

async function idbDelete(name) {
  if (!db || !idbIndex.has(name)) return;
  const tx = db.transaction([META, DATA], "readwrite");
  tx.objectStore(META).delete(name);
  tx.objectStore(DATA).delete(name);
  await committed(tx);
  idbIndex.delete(name);
}

// Move every save localStorage holds into IndexedDB, then free it there --
// only once the move has committed, so a failure loses nothing.
// `keep(name)` names saves that belong in localStorage (the exitsave); a
// save already in IndexedDB under the same name is the older of the two
// only if its timestamp says so.
async function migrate(keep) {
  const entries = readIndex().filter(e => !keep(e.name));
  if (!entries.length) return;
  const moved = [];
  const tx = db.transaction([META, DATA], "readwrite");
  for (const e of entries) {
    const bytes = lsGet(e.name);
    if (!bytes) continue;
    const there = idbIndex.get(e.name);
    if (!there || (there.savedAt || 0) < (e.savedAt || 0)) {
      tx.objectStore(META).put({ ...e, bytes: bytes.length });
      tx.objectStore(DATA).put({ name: e.name, bytes });
    }
    moved.push(e);
  }
  await committed(tx);
  for (const e of moved) {
    const there = idbIndex.get(e.name);
    if (!there || (there.savedAt || 0) < (e.savedAt || 0)) idbIndex.set(e.name, { ...e });
    lsRemove(e.name);
  }
}

// Open the store: load the index, move localStorage's saves across, and ask
// for persistent storage. Call once, before listing; resolves either way.
// `keep(name)`: the saves that are written with { sync: true } and so stay
// in localStorage.
export async function openSaves({ keep = () => false } = {}) {
  try {
    if (typeof indexedDB === "undefined") throw new Error("no IndexedDB");
    db = await openDb();
    for (const e of await done(db.transaction(META).objectStore(META).getAll())) idbIndex.set(e.name, e);
  } catch (e) {
    console.warn("browser saves: IndexedDB unavailable, using localStorage:", e);
    db = null;
    return;
  }
  if (persistEnabled()) {
    try { await migrate(keep); } catch (e) { console.warn("browser saves: could not move the old saves:", e); }
    requestPersist();
  }
}

// Ask the browser to keep this site's storage until the player clears it.
// Without it, storage is "best effort": the browser may evict the whole
// site's data under disk pressure. Chrome grants or refuses without asking
// (an installed app, or a site used often, is granted); it does not change
// the quota. Resolves to whether storage is persistent.
let persisted = null;
export async function requestPersist() {
  try {
    const st = navigator.storage;
    if (!st?.persist) return false;
    persisted = (await st.persisted?.()) || (await st.persist());
  } catch { persisted = false; }
  return persisted;
}

// How much the site stores, for the panel: { usage, quota, persisted } in
// bytes, or null where the browser does not say.
export async function storageInfo() {
  try {
    const e = await navigator.storage?.estimate?.();
    if (!e) return null;
    if (persisted === null && navigator.storage.persisted) persisted = await navigator.storage.persisted();
    return { usage: e.usage ?? 0, quota: e.quota ?? 0, persisted: !!persisted };
  } catch { return null; }
}

// --- the API -------------------------------------------------------------------

// Every browser save, most recently saved first: { name, savedAt, bytes }.
export function listSaves() {
  const all = new Map(idbIndex);
  for (const e of readIndex()) {
    const there = all.get(e.name);
    if (!there || (there.savedAt || 0) <= (e.savedAt || 0)) all.set(e.name, e);
  }
  return [...all.values()].sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

// Store `bytes` under `name`, replacing a save of the same name. Rejects
// with a readable message when the browser refuses (quota, storage off).
// `meta` is kept in the index beside it (the autosaves record which board
// they are of). `sync`: write to localStorage, synchronously, before this
// returns -- for the save made as the app is hidden; the promise is then
// already settled in all but the clean-up of an older IndexedDB copy.
export function putSave(name, bytes, meta = {}, { sync = false } = {}) {
  if (!persistEnabled()) return Promise.resolve();
  if (sync || !db) {
    lsPut(name, bytes, meta);   // throws synchronously, so the caller knows now
    return idbDelete(name).catch(() => { /* listSaves prefers the newer anyway */ });
  }
  return idbPut(name, bytes, meta).then(
    () => lsRemove(name),
    (err) => { throw new Error(`the browser would not store it (${quotaText(err)})`); });
}

// The .npz bytes of a save, or null.
export async function getSave(name) {
  const ls = readIndex().find(e => e.name === name);
  const idb = idbIndex.get(name);
  // Whichever is newer, as listSaves() shows it.
  if (ls && (!idb || (idb.savedAt || 0) <= (ls.savedAt || 0))) {
    const bytes = lsGet(name);
    if (bytes) return bytes;
  }
  if (db && idb) {
    try {
      const rec = await done(db.transaction(DATA).objectStore(DATA).get(name));
      if (rec?.bytes) return new Uint8Array(rec.bytes);
    } catch { /* fall through */ }
  }
  return lsGet(name);
}

export async function deleteSave(name) {
  if (!persistEnabled()) return;
  lsRemove(name);
  try { await idbDelete(name); } catch { /* nothing to do */ }
}

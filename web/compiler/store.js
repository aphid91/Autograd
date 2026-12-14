// Compiler programs saved in the browser, as hackstore.js keeps the
// assembler's: { name -> { text, savedAt } } under one localStorage key, and
// the editor's unsaved draft under another. Every access is guarded.

const KEY = "gates.web.cc.v1";
const DRAFT_KEY = "gates.web.cc.draft.v1";

function read() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}");
    return v && typeof v === "object" ? v : {};
  } catch { return {}; }
}

export function listPrograms() {
  return Object.entries(read())
    .filter(([, p]) => p && typeof p.text === "string")
    .map(([name, p]) => ({ name, savedAt: p.savedAt || 0, size: p.text.length }))
    .sort((a, b) => b.savedAt - a.savedAt);
}

export function getProgram(name) {
  const p = read()[name];
  return p && typeof p.text === "string" ? p.text : null;
}

export function putProgram(name, text) {
  const all = read();
  all[name] = { text, savedAt: Date.now() };
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch (e) {
    throw new Error(`The browser refused to save "${name}" (${e.name || "storage error"}).`);
  }
}

export function deleteProgram(name) {
  const all = read();
  delete all[name];
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* nothing more to do */ }
}

export function getDraft() {
  try {
    const v = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
    return v && typeof v.text === "string" ? v : null;
  } catch { return null; }
}
export function putDraft(d) {
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify(d)); } catch { /* not persisted */ }
}

// The editor's options (head-on tunnels, the cost weights): a plain object.
const OPTS_KEY = "gates.web.cc.opts.v1";
export function getOptions() {
  try {
    const v = JSON.parse(localStorage.getItem(OPTS_KEY) || "{}");
    return v && typeof v === "object" ? v : {};
  } catch { return {}; }
}
export function putOptions(o) {
  try { localStorage.setItem(OPTS_KEY, JSON.stringify(o)); } catch { /* not persisted */ }
}

// The module library (library.js): the player's module layouts, by
// signature, as the same JSON its export writes -- so a file exported on one
// device imports on another, like the other browser-only saves.
import { exportLibrary, importLibrary } from "./library.js";
const LIB_KEY = "gates.web.cc.library.v1";
export function getLibrary() {
  try { return importLibrary(localStorage.getItem(LIB_KEY) || '{"entries":[]}'); } catch { return new Map(); }
}
export function putLibrary(lib) {
  try { localStorage.setItem(LIB_KEY, exportLibrary(lib)); } catch (e) {
    throw new Error(`The browser refused to save the module library (${e.name || "storage error"}).`);
  }
}

// The compiler's cache (compile.js opts.cache): layouts computed once --
// dense-compacted modules, small programs -- keyed by what they depend on,
// so a change to any of it is a new key. Newest last; past CACHE_MAX the
// oldest go. Plain JSON with -0 and NaN spelled out, as the library's.
const CACHE_KEY = "gates.web.cc.cache.v1", CACHE_MAX = 600;
const SPECIAL = { "-0": -0, NaN: NaN, Infinity: Infinity, "-Infinity": -Infinity };
const encV = (k, v) => (typeof v === "number" && (Object.is(v, -0) || !Number.isFinite(v)) ? String(Object.is(v, -0) ? "-0" : v) : v);
const decV = (k, v) => (typeof v === "string" && k !== "sig" && k !== "type" && k !== "port" && k !== "0" && v in SPECIAL ? SPECIAL[v] : v);
export function getCache() {
  try { return new Map(JSON.parse(localStorage.getItem(CACHE_KEY) || "[]", decV)); } catch { return new Map(); }
}
export function putCacheAdds(adds) {
  if (!adds?.length) return;
  const m = getCache();
  for (const [k, v] of adds) { m.delete(k); m.set(k, v); }
  const all = [...m].slice(-CACHE_MAX);
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(all, encV)); } catch { /* a cache: losing it costs time, not work */ }
}

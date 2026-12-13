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

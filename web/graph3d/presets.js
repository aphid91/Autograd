// Graph3D presets: the 3D view's settings under a name, as the editor keeps
// audio, view and die-shot presets (audiopresets.js is the pattern) -- in
// this browser, and as a .json file to move between devices. A few are
// built in, listed first, and cannot be deleted.
//
// A record is { params, target, slew, rw, view, rate }: the solver, the size
// targets and resize speed, the rewriting rules, the look (light, ports,
// snake tokens, editor colours) and the tick rate. NOT in it: the readout
// switch and the board, which are about the screen and the factory, not
// the look. Loading sets the whole record -- a key a preset lacks goes back
// to its default, rather than keeping whatever was there -- so a preset
// always means the same thing.
//
// Pure apart from the storage, which is passed in.

export const PRESETS_KEY = "gates.graph3d.presets.v1";
export const PRESET_FORMAT = "gates-3d-preset";
const NAME_MAX = 60;
const cleanName = (n) => String(n ?? "").trim().slice(0, NAME_MAX);

// The parts of a record and, per part, which keys of the live settings it
// takes (the view part leaves out the readout switch).
export const PARTS = ["params", "target", "slew", "rw", "view"];
export const VIEW_KEYS = ["ports", "snake", "editorColours", "lightAz", "lightEl", "activity", "activityHot", "activityCold", "activityTau",
  "tubeDetail", "bulge", "gateShape", "roundness",
  "background", "lightColour", "lightStrength", "sky", "ground", "ambient", "gloss", "highlight", "rim",
  "fog", "fogStart", "fogEnd", "filmic", "crowding", "crowdRadius"];

// Known keys only, of the type the default has, numbers finite.
function clean(defaults, from) {
  const out = { ...defaults };
  if (!from || typeof from !== "object") return out;
  for (const k of Object.keys(defaults)) {
    const v = from[k];
    if (typeof v === typeof defaults[k] && (typeof v !== "number" || Number.isFinite(v))) out[k] = v;
  }
  return out;
}

// `defaults`: { params, target, slew, rw, view, rate } -- main.js's.
export function presetRecord(r, defaults) {
  const out = {};
  for (const p of PARTS) out[p] = clean(defaults[p], r?.[p]);
  out.rate = Number.isFinite(r?.rate) && r.rate > 0 ? r.rate : defaults.rate;
  return out;
}

// The live settings as a record (only a preset's keys).
export function recordOf(live) {
  const view = Object.fromEntries(VIEW_KEYS.map(k => [k, live.view[k]]));
  return { params: { ...live.params }, target: { ...live.target }, slew: { ...live.slew }, rw: { ...live.rw }, view, rate: live.rate };
}

// Built-in presets, as partial records over the defaults.
export const BUILTIN_PRESETS = {
  "Default": {},
  "Calm": { params: { temperature: 0.02, damping: 8 } },
  "Hot spaghetti": { params: { temperature: 2.5, damping: 1.5, bend: 0.05 }, target: { noodleR: 0.15 } },
  "Stiff noodles": { params: { bend: 0.5, substeps: 16 }, target: { noodleR: 0.3 } },
  "Big gates": { target: { gateScale: 2.5, restScale: 1.5 } },
  "Snakes": { view: { snake: true }, target: { tokenR: 0.45, noodleR: 0.25 } },
  "Tighten (shrink)": { rw: { shrink: true, windowTicks: 1000, shrinkWindows: 2 }, params: { temperature: 0.1 } },
};
export const builtinNames = () => Object.keys(BUILTIN_PRESETS);
export const isBuiltin = (name) => builtinNames().some(b => b.toLowerCase() === cleanName(name).toLowerCase());

// A built-in record, filled out over the defaults part by part.
function builtinRecord(name, defaults) {
  const b = BUILTIN_PRESETS[name] || {};
  const r = { rate: b.rate ?? defaults.rate };
  for (const p of PARTS) r[p] = { ...defaults[p], ...(b[p] || {}) };
  return presetRecord(r, defaults);
}

// The player's own: { name: record } from storage, anything malformed dropped.
export function readPresets(store, defaults) {
  let raw;
  try { raw = JSON.parse(store.getItem(PRESETS_KEY) || "{}"); } catch { return {}; }
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [name, r] of Object.entries(raw)) {
    const n = cleanName(name);
    if (n && !isBuiltin(n) && r && typeof r === "object") out[n] = presetRecord(r, defaults);
  }
  return out;
}

// Every name: the built-ins first in their order, then the player's, sorted.
export function presetNames(store, defaults) {
  return [...builtinNames(), ...Object.keys(readPresets(store, defaults)).sort((a, b) => a.localeCompare(b))];
}

export function getPreset(store, name, defaults) {
  if (isBuiltin(name)) return builtinRecord(builtinNames().find(b => b.toLowerCase() === cleanName(name).toLowerCase()), defaults);
  return readPresets(store, defaults)[cleanName(name)] || null;
}

// Store a record under `name`. A built-in's name is refused, so a built-in
// always means what it shipped as. Throws a readable message.
export function putPreset(store, name, record, defaults) {
  const n = cleanName(name);
  if (!n) throw new Error("a preset needs a name");
  if (isBuiltin(n)) throw new Error(`"${n}" is a built-in preset; pick another name`);
  const all = readPresets(store, defaults);
  all[n] = presetRecord(record, defaults);
  try { store.setItem(PRESETS_KEY, JSON.stringify(all)); }
  catch (err) { throw new Error(`the browser would not store it (${err.message})`); }
  return n;
}

export function deletePreset(store, name, defaults) {
  if (isBuiltin(name)) return false;
  const all = readPresets(store, defaults);
  if (!(name in all)) return false;
  delete all[name];
  store.setItem(PRESETS_KEY, JSON.stringify(all));
  return true;
}

// The .json file: tagged, so importing some other JSON (an audio preset, a
// save's metadata) is refused rather than read as a preset of defaults.
export function presetFile(name, record) {
  return JSON.stringify({ format: PRESET_FORMAT, version: 1, name: cleanName(name), ...record }, null, 2);
}

export function parsePresetFile(text, defaults, fallbackName = "Imported") {
  let v;
  try { v = JSON.parse(text); } catch { throw new Error("not a JSON file"); }
  if (!v || typeof v !== "object" || v.format !== PRESET_FORMAT) throw new Error("not a 3D view preset file");
  let name = cleanName(v.name) || cleanName(fallbackName) || "Imported";
  if (isBuiltin(name)) name = `${name} (imported)`;
  return { name, record: presetRecord(v, defaults) };
}

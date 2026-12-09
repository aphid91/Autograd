// Die shot presets: every View > die shot dial (but the switch itself)
// kept under a name, in this browser and as a tagged .json file -- the
// same shape as audio and view presets (audiopresets.js, viewpresets.js).
//
// A record is complete: loading one sets EVERY dial, defaults filled in for
// any the record lacks, so a preset made before a dial existed still loads
// the whole look rather than leaving that dial as it was.
//
// The built-in presets are the processes in dieparams.js (DIE_PRESETS),
// each completed the same way. Always listed first, in their own order;
// their names are reserved (case ignored), so Save, Import and Delete
// refuse them.
//
// Pure apart from the storage, which is passed in (localStorage in the app,
// a Map-backed stand-in in the tests; null when nothing may be stored).

import { DIE_DEFAULTS, DIE_PRESETS, cleanDie } from "./dieparams.js";

export const DIE_PRESETS_KEY = "gates.web.diePresets.v1";
export const DIE_PRESET_FORMAT = "gates-die-preset";
const NAME_MAX = 60;

const cleanName = (n) => String(n ?? "").trim().slice(0, NAME_MAX);

// Every dial, cleaned, without the mode's switch (a preset is a look; it
// never turns the mode on or off).
export function dieRecord(v) {
  const r = cleanDie({ ...DIE_DEFAULTS, ...(v && typeof v === "object" ? v : {}) });
  delete r.dieShot;
  return r;
}

export const builtinDiePresetNames = () => Object.keys(DIE_PRESETS);
export const isBuiltinDiePreset = (name) => {
  const n = cleanName(name).toLowerCase();
  return builtinDiePresetNames().some(b => b.toLowerCase() === n);
};

// { name: record } from storage. Anything malformed is dropped.
export function readDiePresets(store) {
  if (!store) return {};
  let raw;
  try { raw = JSON.parse(store.getItem(DIE_PRESETS_KEY) || "{}"); } catch { return {}; }
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, r] of Object.entries(raw)) {
    const n = cleanName(name);
    if (n && !isBuiltinDiePreset(n) && r && typeof r === "object") out[n] = dieRecord(r);
  }
  return out;
}

export function allDiePresets(store) {
  const out = {};
  for (const [n, r] of Object.entries(DIE_PRESETS)) out[n] = dieRecord(r);
  return Object.assign(out, readDiePresets(store));
}
export const allDiePresetNames = (store) =>
  [...builtinDiePresetNames(), ...Object.keys(readDiePresets(store)).sort((a, b) => a.localeCompare(b))];

// Store the dials `v` under `name` (replacing one of that name). Throws a
// readable message when it cannot.
export function putDiePreset(store, name, v) {
  const n = cleanName(name);
  if (!n) throw new Error("a preset needs a name");
  if (isBuiltinDiePreset(n)) throw new Error(`"${n}" is a built-in preset; pick another name`);
  if (!store) throw new Error("nothing can be stored here");
  const all = readDiePresets(store);
  all[n] = dieRecord(v);
  try { store.setItem(DIE_PRESETS_KEY, JSON.stringify(all)); }
  catch (err) { throw new Error(`the browser would not store it (${err.message})`); }
  return n;
}

export function deleteDiePreset(store, name) {
  if (!store || isBuiltinDiePreset(name)) return;
  const all = readDiePresets(store);
  if (!(name in all)) return;
  delete all[name];
  store.setItem(DIE_PRESETS_KEY, JSON.stringify(all));
}

// The .json file: tagged, so importing some other JSON is refused rather
// than read as a preset of all defaults.
export function diePresetFile(name, record) {
  return JSON.stringify({ format: DIE_PRESET_FORMAT, version: 1, name: cleanName(name), dials: dieRecord(record) }, null, 2);
}

// A file's text back into { name, record }. Throws a readable message.
export function parseDiePresetFile(text, fallbackName = "Imported") {
  let v;
  try { v = JSON.parse(text); } catch { throw new Error("not a JSON file"); }
  if (!v || typeof v !== "object" || v.format !== DIE_PRESET_FORMAT) throw new Error("not a die shot preset file");
  return { name: cleanName(v.name) || cleanName(fallbackName) || "Imported", record: dieRecord(v.dials) };
}

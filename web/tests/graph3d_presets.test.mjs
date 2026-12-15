// Graph3D presets (graph3d/presets.js): stored and read back exactly,
// cleaned, built-ins first and fixed, files tagged.

import { test } from "node:test";
import assert from "node:assert/strict";
import { presetRecord, recordOf, readPresets, presetNames, getPreset, putPreset, deletePreset, presetFile, parsePresetFile,
         builtinNames, isBuiltin, PRESETS_KEY, BUILTIN_PRESETS } from "../graph3d/presets.js";

const D = {
  params: { temperature: 0.3, damping: 3, bend: 0.15, collide: true },
  target: { gateScale: 1, restScale: 1, tokenR: 0.3, noodleR: 0.2 },
  slew: { v: 1 },
  rw: { parks: true, shrink: false, windowTicks: 2000 },
  view: { ports: true, snake: false, editorColours: true, lightAz: 25, lightEl: 34 },
  rate: 30,
};
const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), m }; };

test("a preset round-trips exactly, and a missing key goes back to its default", () => {
  const s = store();
  const live = { params: { ...D.params, temperature: 1.7 }, target: { ...D.target, gateScale: 2 }, slew: { v: 3 }, rw: { ...D.rw, shrink: true },
                 view: { ...D.view, snake: true, stats: false }, rate: 500 };
  putPreset(s, "  mine ", recordOf(live), D);
  const got = getPreset(s, "mine", D);
  assert.deepEqual(got, { ...recordOf(live), view: { ...D.view, snake: true } });
  assert.equal(got.view.stats, undefined, "the readout switch is not part of a preset");
  // A record from an older build, lacking keys, loads with the defaults.
  s.setItem(PRESETS_KEY, JSON.stringify({ old: { params: { temperature: 5 } } }));
  assert.deepEqual(getPreset(s, "old", D), { ...D, params: { ...D.params, temperature: 5 } });
});

test("cleaning: unknown keys, wrong types and non-finite numbers are dropped", () => {
  const r = presetRecord({ params: { temperature: "hot", damping: NaN, bend: 0.4, junk: 1 }, view: { lightAz: Infinity, snake: true }, rate: -3 }, D);
  assert.equal(r.params.temperature, D.params.temperature);
  assert.equal(r.params.damping, D.params.damping);
  assert.equal(r.params.bend, 0.4);
  assert.equal(r.params.junk, undefined);
  assert.equal(r.view.lightAz, D.view.lightAz);
  assert.equal(r.view.snake, true);
  assert.equal(r.rate, D.rate);
  const s = store();
  s.setItem(PRESETS_KEY, "not json");
  assert.deepEqual(readPresets(s, D), {});
});

test("built-ins: listed first, loadable, never stored over or deleted", () => {
  const s = store();
  putPreset(s, "b", recordOf(D), D); putPreset(s, "a", recordOf(D), D);
  assert.deepEqual(presetNames(s, D), [...builtinNames(), "a", "b"]);
  assert.ok(isBuiltin("default") && isBuiltin("Calm"));
  assert.throws(() => putPreset(s, "calm", recordOf(D), D), /built-in/);
  assert.equal(deletePreset(s, "Calm", D), false);
  assert.deepEqual(getPreset(s, "Default", D), presetRecord(D, D), "Default is the defaults");
  assert.equal(getPreset(s, "Calm", D).params.temperature, BUILTIN_PRESETS.Calm.params.temperature);
  assert.equal(getPreset(s, "Calm", D).params.collide, true, "a built-in fills out over the defaults");
  assert.ok(deletePreset(s, "a", D));
  assert.deepEqual(presetNames(s, D), [...builtinNames(), "b"]);
});

test("files: tagged, round-trip, and another format is refused", () => {
  const rec = presetRecord({ ...D, params: { ...D.params, bend: 0.5 } }, D);
  const back = parsePresetFile(presetFile("Mine", rec), D);
  assert.deepEqual(back, { name: "Mine", record: rec });
  assert.throws(() => parsePresetFile(JSON.stringify({ format: "gates-audio-preset", dials: {} }), D), /not a 3D view preset/);
  assert.throws(() => parsePresetFile("{", D), /not a JSON file/);
  assert.equal(parsePresetFile(presetFile("Calm", rec), D).name, "Calm (imported)", "a file named like a built-in does not shadow it");
});

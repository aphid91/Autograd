// Die shot presets (diepresets.js): complete records, the built-ins, the
// store, and the file round trip.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DIE_DEFAULTS, DIE_PRESETS } from "../dieparams.js";
import { dieRecord, allDiePresets, allDiePresetNames, builtinDiePresetNames, readDiePresets, putDiePreset,
         deleteDiePreset, diePresetFile, parseDiePresetFile, DIE_PRESETS_KEY } from "../diepresets.js";

const memStore = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m };
};
const dials = Object.keys(DIE_DEFAULTS).filter(k => k !== "dieShot");

test("a record holds every dial but the switch, whatever it was made from", () => {
  const r = dieRecord({ dieTM1: 999, dieShot: true, junk: 1 });
  assert.deepEqual(Object.keys(r).sort(), [...dials].sort());
  assert.equal(r.dieTM1, 999);
  assert.ok(!("dieShot" in r) && !("junk" in r));
  assert.deepEqual(dieRecord(null), dieRecord({}));
});

test("every built-in sets every dial: loading one after another leaves nothing of the first", () => {
  const all = allDiePresets(null);
  assert.deepEqual(Object.keys(all), builtinDiePresetNames());
  for (const [name, r] of Object.entries(all)) {
    assert.deepEqual(Object.keys(r).sort(), [...dials].sort(), name);
    for (const [k, v] of Object.entries(DIE_PRESETS[name])) assert.equal(r[k], v, `${name} ${k}`);
  }
  // A dial no process names (fill, dust, the camera) is still set: to its default.
  const view = { ...DIE_DEFAULTS, dieDust: 0.9, dieNoise: 1.7, dieFill: true };
  Object.assign(view, all["Vintage NMOS"]);
  assert.equal(view.dieDust, DIE_DEFAULTS.dieDust);
  assert.equal(view.dieNoise, DIE_DEFAULTS.dieNoise);
  assert.equal(view.dieFill, false);
});

test("stored presets: put, list after the built-ins, replace, delete; built-in names refused", () => {
  const st = memStore();
  assert.equal(putDiePreset(st, "  Mine  ", { ...DIE_DEFAULTS, dieTM2: 42 }), "Mine");
  putDiePreset(st, "Another", { dieDust: 0.5 });
  assert.deepEqual(allDiePresetNames(st), [...builtinDiePresetNames(), "Another", "Mine"]);
  assert.equal(allDiePresets(st).Mine.dieTM2, 42);
  assert.equal(allDiePresets(st).Another.dieTM1, DIE_DEFAULTS.dieTM1);
  putDiePreset(st, "Mine", { dieTM2: 7 });
  assert.equal(readDiePresets(st).Mine.dieTM2, 7);
  assert.throws(() => putDiePreset(st, "modern", {}), /built-in/);
  assert.throws(() => putDiePreset(st, "  ", {}), /name/);
  assert.throws(() => putDiePreset(null, "x", {}), /stored/);
  deleteDiePreset(st, "Modern");                  // a built-in: nothing happens
  deleteDiePreset(st, "Mine");
  assert.deepEqual(Object.keys(readDiePresets(st)), ["Another"]);
  // A stored entry shadowing a built-in (an older build, a hand edit) is ignored.
  st.setItem(DIE_PRESETS_KEY, JSON.stringify({ "Modern": { dieTM2: 1 }, ok: { dieTM2: 2 }, bad: 3 }));
  assert.equal(allDiePresets(st).Modern.dieTM2, DIE_PRESETS.Modern.dieTM2);
  assert.deepEqual(Object.keys(readDiePresets(st)), ["ok"]);
  st.setItem(DIE_PRESETS_KEY, "{not json");
  assert.deepEqual(readDiePresets(st), {});
});

test("a preset file round-trips, and other JSON is refused", () => {
  const r = dieRecord({ dieMode: "DIC", dieTM1: 123 });
  const back = parseDiePresetFile(diePresetFile("Look", r));
  assert.equal(back.name, "Look");
  assert.deepEqual(back.record, r);
  assert.equal(parseDiePresetFile(diePresetFile("", r), "fromfile").name, "fromfile");
  assert.throws(() => parseDiePresetFile('{"format":"gates-view-preset"}'), /not a die shot preset/);
  assert.throws(() => parseDiePresetFile("nope"), /not a JSON/);
});

test("gate style is a die dial: cleaned, and stored by presets", async () => {
  const { cleanDie, DIE_GATE_STYLES } = await import("../dieparams.js");
  const { dieRecord } = await import("../diepresets.js");
  for (const k of ["dieGateStyle", "dieGateStyleCtl", "dieGateStyleSrc"]) {
    assert.equal(cleanDie({ [k]: "nonsense" })[k], cleanDie({})[k], k);
    for (const st of DIE_GATE_STYLES) assert.equal(cleanDie({ [k]: st })[k], st);
  }
  const r = dieRecord({ dieGateStyle: "gold block", dieGateWire: 2.5 });
  assert.equal(r.dieGateStyle, "gold block");
  assert.equal(r.dieGateWire, 2.5);
});

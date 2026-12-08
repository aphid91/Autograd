// Interaction scripts (script.js): cleaning, the rate timeline, the camera
// path and its smoothing, the layers and inputs by tick.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanScript, Timeline, CameraPath, layersAt, inputsOf, InputCursor, Replay } from "../script.js";

const cam = (cx, cy, hw = 10, hh = 5) => ({ cx, cy, hw, hh });
const near = (a, b, e = 1e-6, m = "") => assert.ok(Math.abs(a - b) <= e, `${m} ${a} vs ${b}`);
const mk = (events, rate = 10, end = undefined) => cleanScript({ start: { cam: cam(0, 0), rate, layers: null }, events, end });

test("cleaning: bad events dropped, events sorted, end at least the last event", () => {
  const s = cleanScript({
    start: { cam: cam(1, 2), rate: 5 },
    events: [{ t: 9, k: "rate", rate: 20 }, { t: 3, k: "cam", ...cam(4, 4) }, { t: 4, k: "press", row: 7, d: 2 },
             { t: 4.7, k: "key", row: 7, code: 65 }, { t: -1, k: "rate", rate: 3 }, { t: 2, k: "bogus" }, null],
    end: 5,
  });
  assert.deepEqual(s.events.map(e => [e.t, e.k]), [[3, "cam"], [4, "key"], [9, "rate"]]);
  assert.equal(s.end, 9, "end raised to the last event");
  assert.equal(cleanScript({ start: { cam: { cx: 0, cy: 0, hw: 0, hh: 1 } } }), null, "a degenerate start view is no script");
});

test("timeline: a constant rate is a straight line; a jump changes the slope at its tick", () => {
  const tl = new Timeline(mk([], 10, 100));
  near(tl.secAt(50), 5, 1e-6); near(tl.tickAt(5), 50, 1e-6); near(tl.rateAt(30), 10);
  near(tl.tickAt(20), 200, 1e-6, "past the table: the last rate");
  const j = new Timeline(mk([{ t: 50, k: "rate", rate: 100 }], 10, 150));
  near(j.secAt(50), 5, 0.01); near(j.secAt(150), 6, 0.01, "100 ticks at 100 tps after it");
  for (const t of [0, 7, 49.5, 51, 120, 149]) near(j.tickAt(j.secAt(t)), t, 1e-6, "round trip");
});

test("timeline: a glide eases the rate in log space, monotone, and arrives within the glide", () => {
  const tl = new Timeline(mk([{ t: 10, k: "rate", rate: 1000 }], 10, 5000), 2);
  const s0 = tl.secAt(10);
  let prev = 0;
  for (let s = s0; s < s0 + 3; s += 0.05) { const r = tl.rateAt(tl.tickAt(s)); assert.ok(r >= prev - 1e-9); prev = r; }
  assert.ok(tl.rateAt(tl.tickAt(s0 + 0.5)) < 900, "not there at once");
  near(tl.rateAt(tl.tickAt(s0 + 2.01)), 1000, 1e-6, "all the way there after the glide");
});

test("timeline: an increase begins at its tick; the ticks before keep the slow rate", () => {
  const tl = new Timeline(mk([{ t: 100, k: "rate", rate: 1000 }], 10, 5000), 3);
  near(tl.rateAt(99), 10, 1e-9, "still slow just before");
  near(tl.secAt(100), 10, 0.01, "100 ticks at 10 tps");
  assert.ok(tl.rateAt(105) > 10, "rising after it");
});

test("timeline: a decrease ends at its tick; the ticks after it play slowly", () => {
  const G = 3;
  const tl = new Timeline(mk([{ t: 5000, k: "rate", rate: 10 }], 1000, 6000), G);
  near(tl.rateAt(5000.5), 10, 0.05, "slow by its tick");
  near(tl.secAt(5100) - tl.secAt(5000), 10, 0.05, "100 ticks after it take 10 s");
  assert.ok(tl.rateAt(4900) < 1000 && tl.rateAt(4900) > 10, "already slowing before it");
  near(tl.rateAt(4000), 1000, 1e-9, "full speed well before");
  // The ease lasts the glide: from leaving 1000 to reaching 10 is G seconds.
  let a = 0; while (tl.rate[a] >= 1000 - 1e-9) a++;
  let b = a; while (tl.rate[b] > 10 + 1e-9) b++;
  near(tl.sec[b] - tl.sec[a - 1], G, 0.02, "eases over the whole glide");
  // Jumps without a glide: at the tick, both ways.
  const j = new Timeline(mk([{ t: 50, k: "rate", rate: 1 }], 10, 60));
  near(j.rateAt(49.9), 10, 1e-9); near(j.secAt(60) - j.secAt(50), 10, 0.05, "to within a 240 Hz step");
});

test("timeline: a decrease too close to the change before it starts there, and still ends at its tick", () => {
  const tl = new Timeline(mk([{ t: 100, k: "rate", rate: 1000 }, { t: 150, k: "rate", rate: 10 }], 10, 400), 3);
  near(tl.rateAt(99), 10, 1e-9, "nothing moves before the first change");
  near(tl.rateAt(150.5), 10, 0.05, "slow again by the second change's tick");
  near(tl.secAt(400) - tl.secAt(150), 25, 0.1, "250 ticks at 10 tps after it");
  // Several rate events on one tick: the last wins.
  const same = new Timeline(mk([{ t: 20, k: "rate", rate: 50 }, { t: 20, k: "rate", rate: 5 }], 10, 40), 0);
  near(same.rateAt(30), 5, 1e-9);
});

test("camera: joined straight between samples, a paused jump a step, and smoothing keeps the path's ends", () => {
  const s = mk([{ t: 10, k: "cam", ...cam(10, 0) }, { t: 20, k: "cam", ...cam(10, 0, 40, 20) },
                { t: 20, k: "cam", ...cam(30, 0, 40, 20) }], 10, 40);
  const tl = new Timeline(s);
  const raw = new CameraPath(s, tl, 0);
  near(raw.at(0.5).cx, 5, 1e-9, "halfway to the first sample");
  near(raw.at(1.5).hw, 20, 1e-9, "size geometric: 10 -> 40 is 20 halfway");
  near(raw.at(2).cx, 30, 1e-9, "a later sample at the same tick wins");
  const sm = new CameraPath(s, tl, 1);
  near(sm.at(0).cx, raw.at(0).cx, 2, "starts near the start (zero lag: a move at once is anticipated a little)");
  near(sm.at(10).cx, 30, 1e-6, "settles on the last view");
  // The step at 2 s is a glide: no frame-to-frame jump bigger than a sliver of it.
  let worst = 0;
  for (let t = 1; t < 3; t += 1 / 60) worst = Math.max(worst, Math.abs(sm.at(t + 1 / 60).cx - sm.at(t).cx));
  assert.ok(worst < 2, `smoothed step moves at most ${worst} cells a frame`);
  // Zero lag: the smoothed path crosses the step's midpoint at the step.
  near(sm.at(2).cx, 20, 1.5, "centred on the step");
});

test("layers and inputs by tick", () => {
  const L = (id, active) => ({ current: id, showLabels: true, list: [{ id: 0, active }, { id: 1, active: true }] });
  const s = cleanScript({ start: { cam: cam(0, 0), rate: 10, layers: L(0, true) },
    events: [{ t: 5, k: "layers", layers: L(1, false) }, { t: 3, k: "press", row: 4, d: 1 }, { t: 3, k: "press", row: 4, d: -1 },
             { t: 8, k: "key", row: 9, code: 10 }] });
  assert.equal(layersAt(s, 4).list[0].active, true);
  assert.equal(layersAt(s, 5).list[0].active, false);
  assert.deepEqual(inputsOf(s), [[3, 0, 4, 1], [3, 0, 4, -1], [8, 1, 9, 10]]);
  const got = [], c = new InputCursor(inputsOf(s));
  for (let t = 0; t <= 9; t++) c.due(t, (k, r, v) => got.push([t, k, r, v]));
  assert.deepEqual(got, [[3, 0, 4, 1], [3, 0, 4, -1], [8, 1, 9, 10]], "each once, at its tick, in order");
  const late = new InputCursor(inputsOf(s), 5), g2 = [];
  late.due(8, (k, r, v) => g2.push(v));
  assert.deepEqual(g2, [10], "a cursor made mid-script skips what is past");
  const jumped = new InputCursor(inputsOf(s)), g3 = [];
  jumped.due(5, (k, r, v) => g3.push(v));
  jumped.due(8, (k, r, v) => g3.push(v));
  assert.deepEqual(g3, [10], "ticks it missed are skipped, never applied late");
  // Resolving: an input's machine found at its cell, or dropped.
  const s2 = cleanScript({ start: { cam: cam(0, 0), rate: 10 },
    events: [{ t: 1, k: "press", row: 4, x: 3, y: 3, d: 1 }, { t: 2, k: "key", row: 9, x: 7, y: 7, code: 65 }] });
  assert.deepEqual(inputsOf(s2, (e) => (e.x === 3 ? 40 : -1)), [[1, 0, 40, 1]]);
});

test("replay: seconds, and the camera by tick through the rate", () => {
  const r = new Replay(mk([{ t: 50, k: "rate", rate: 100 }, { t: 150, k: "cam", ...cam(60, 0) }], 10, 150));
  near(r.seconds, 6, 0.01);
  near(r.camAt(150).cx, 60, 1e-6);
  near(r.camAt(50).cx, 50, 0.2, "five of the six seconds along the straight line");
});

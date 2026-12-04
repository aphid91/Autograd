// The button (button.js): a machine that answers each poll on its input
// with its value while "on", else 0. These hold the sim's side -- the three
// modes, the forecast, a fresh start, the wake list -- and the worker's:
// presses sent to the worker while it ticks reach the mirror exactly as a
// reference timeline pressed directly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { installWebTypes } from "../webtypes.js";
import { BUTTON_TYPE, BTN_EVENT, BTN_HOLD, BTN_TOGGLE, BUTTON_EVENT_MAX, BUTTON_DEFAULT_VALUE, F_BTN_VALUE } from "../button.js";
import { SimHost, applyDelta, exportFull, boardMessage } from "../simhost.js";
import { stateLine } from "./sim_state.mjs";
import { InputCursor, applyInput } from "../script.js";
import { bakeAudio } from "../audio-bake.js";
import { Recorder } from "../audio.js";
import { GatesSynth } from "../audio-dsp.js";
import { AUDIO_DEFAULTS } from "../audio-params.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const SOURCE = Number(Object.keys(T.types).find(k => T.types[k].name === "source"));
const V = 7;

// cpu.npz with a button in a free strip. A Source two belts to its west
// polls it every tick (its east port feeds the button's input); `len` belts
// east of the button take its answers to a dangling end.
async function rig(mode = BTN_EVENT, len = 140, wait = false) {
  const board = await Board.fromNpz(T, buf(readFileSync(join(root, "cpu.npz"))));
  const x = 300, y = 440;
  for (let dx = -4; dx < 3 + len; dx++) for (let dy = 0; dy < 3; dy++) assert.ok(board.isFree(x + dx, y + dy), "the corner is free");
  const row = board.spawnStructure(BUTTON_TYPE, [x, y], 0, false, { emit: V, mode, wait, derive: false });
  assert.ok(row > 0);
  const src = board.spawnStructure(SOURCE, [x - 4, y + 1], 0, false, { emit: 99, derive: false });
  assert.ok(src > 0);
  board.spawnBelt(x - 2, y + 1, 0); board.spawnBelt(x - 1, y + 1, 0);
  for (let i = 0; i < len; i++) board.spawnBelt(x + 3 + i, y + 1, 0);
  board.derive();
  return { board, row, x, y };
}

const runOf = (sim, x, y) => sim.order.find(s => s.cells.some(([cx, cy]) => cx === x && cy === y));
const itemsOf = (sim, seg) => { const out = []; for (let k = seg.head; k < seg.tail; k++) out.push(seg.payload[k % seg.cap]); return out; };
const out = (sim, r) => itemsOf(sim, runOf(sim, r.x + 3, r.y + 1));
const count = (xs, v) => xs.filter(a => a === v).length;
const tap = (sim, row) => { assert.ok(sim.press(row, 1)); sim.press(row, -1); };

test("the button type: 3x3, in and out across the middle, flip is a no-op", () => {
  const td = T.types[BUTTON_TYPE];
  assert.equal(td.class, "Button");
  assert.equal(td.chiral, false);
  for (let d = 0; d < 4; d++) {
    const o = td.orient[`${d}0`], f = td.orient[`${d}1`];
    assert.deepEqual([o.w, o.h], [3, 3]);
    assert.equal(o.inputs.length, 1); assert.equal(o.outputs.length, 1);
    assert.deepEqual(o.pass, []);
    const [ix, iy, fi] = o.inputs[0], [ox, oy, fo] = o.outputs[0];
    assert.equal(fi, (d + 2) % 4, "input faces against the facing");
    assert.equal(fo, d, "output faces along it");
    // The middle of opposite sides, straight across.
    if (d % 2 === 0) { assert.equal(iy, 1); assert.equal(oy, 1); assert.equal(Math.abs(ix - ox), 2); }
    else { assert.equal(ix, 1); assert.equal(ox, 1); assert.equal(Math.abs(iy - oy), 2); }
    assert.deepEqual(f, o, "a mirror changes nothing");
  }
  assert.equal(installWebTypes(T), T, "installing twice changes nothing");
});

test("a placed button: its value, mode and ASCII flag in the row, a default value of 1", async () => {
  const { board, row, x, y } = await rig(BTN_HOLD);
  const info = board.describe(row);
  assert.equal(info.emit, V); assert.equal(info.mode, BTN_HOLD); assert.equal(info.ascii, false);
  // Copied and pasted, all three travel.
  board.setAscii(row, true);
  const [e] = board.capture([row]);
  assert.deepEqual([e.emit, e.mode, e.ascii], [V, BTN_HOLD, true]);
  const r2 = board.spawnStructure(BUTTON_TYPE, [x, y + 5], 1, false, {});
  assert.equal(board.describe(r2).emit, BUTTON_DEFAULT_VALUE);
  assert.equal(board.describe(r2).mode, BTN_EVENT);
  // The input channel is live: polling must not touch the value.
  const sim = new Sim(T, board);
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(board.field(row, F_BTN_VALUE), V);
  assert.equal(board.describe(row).emit, V);
});

test("event: each press answers one poll with the value, every other poll 0", async () => {
  const r = await rig(BTN_EVENT);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 10; t++) sim.step();
  assert.ok(out(sim, r).length > 3, "polled and answered");
  assert.equal(count(out(sim, r), V), 0, "unpressed, only 0s");
  tap(sim, r.row); tap(sim, r.row);
  // A held finger is one press, however long it stays.
  sim.press(r.row, 1);
  for (let t = 0; t < 10; t++) sim.step();
  sim.press(r.row, -1);
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(count(out(sim, r), V), 3);
  assert.ok(out(sim, r).every(v => v === 0 || v === V));
  // The cap.
  for (let i = 0; i < BUTTON_EVENT_MAX + 5; i++) tap(sim, r.row);
  for (let t = 0; t < 30; t++) sim.step();
  assert.equal(count(out(sim, r), V), 3 + BUTTON_EVENT_MAX);
});

test("hold: the value while a finger is on it, 0 after", async () => {
  const r = await rig(BTN_HOLD);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 10; t++) sim.step();
  const before = out(sim, r).length;
  sim.press(r.row, 1);
  sim.press(r.row, 1);   // two fingers
  for (let t = 0; t < 5; t++) sim.step();
  sim.press(r.row, -1);
  for (let t = 0; t < 3; t++) sim.step();
  sim.press(r.row, -1);
  const during = out(sim, r).slice(before);
  assert.equal(during.length, 8, "one poll a tick");
  assert.ok(during.every(v => v === V), "held by one finger or two");
  for (let t = 0; t < 5; t++) sim.step();
  assert.ok(out(sim, r).slice(before + 8).every(v => v === 0), "let go");
  assert.equal(sim.buttonLit(r.row), false);
});

test("toggle: each press flips it", async () => {
  const r = await rig(BTN_TOGGLE);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 5; t++) sim.step();
  tap(sim, r.row);
  assert.ok(sim.buttonOn(r.row) && sim.buttonLit(r.row));
  const n0 = out(sim, r).length;
  for (let t = 0; t < 6; t++) sim.step();
  assert.ok(out(sim, r).slice(n0).every(v => v === V));
  tap(sim, r.row);
  const n1 = out(sim, r).length;
  for (let t = 0; t < 6; t++) sim.step();
  assert.ok(out(sim, r).slice(n1).every(v => v === 0));
  assert.equal(sim.press(sim.gates.find(g => g.td.name === "source").row, 1), false, "only a button is pressed");
});

test("a forecast does not take an event; a clone owns its state; a fresh start forgets", async () => {
  const r = await rig(BTN_EVENT);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 5; t++) sim.step();
  tap(sim, r.row);
  const fc = sim.forecast();
  assert.ok(fc.fires.has(r.row), "the forecast sees the coming fire");
  assert.equal(sim.buttons.get(r.row).ev, 1, "but the event is still there");
  sim.step();
  assert.equal(sim.buttons.get(r.row).ev, 0);
  tap(sim, r.row);
  const c = sim.clone();
  c.step();
  assert.equal(sim.buttons.get(r.row).ev, 1, "the clone took its own copy");
  sim.reset();
  assert.equal(sim.buttonOn(r.row), false, "Reset forgets");
  tap(sim, r.row);
  r.board.setEmit(r.row, 3);
  sim.sync();
  assert.equal(sim.buttonOn(r.row), false, "so does an edit");
});

test("the wake list: a sleeping and a full timeline agree, pressed mid-run", async () => {
  for (const mode of [BTN_EVENT, BTN_HOLD, BTN_TOGGLE]) {
    const a = await rig(mode, 20), b = await rig(mode, 20);
    const sa = new Sim(T, a.board), sb = new Sim(T, b.board);
    sb.setSleeping(false);
    for (let t = 0; t < 200; t++) {
      if (t % 23 === 5) { sa.press(a.row, 1); sb.press(b.row, 1); }
      if (t % 23 === 9) { sa.press(a.row, -1); sb.press(b.row, -1); }
      sa.step(); sb.step();
      assert.equal(stateLine(sa), stateLine(sb), `mode ${mode}, tick ${t}`);
    }
  }
});

test("presses sent to the worker reach the mirror as pressed into a reference", async () => {
  const a = await rig(BTN_EVENT), r = await rig(BTN_EVENT);
  const mirror = new Sim(T, a.board), ref = new Sim(T, r.board);
  let epoch = 0;
  const inbox = [];
  const host = new SimHost(T, (m) => inbox.push(structuredClone(m)));
  const send = (m) => { const { transfer, ...rest } = m; host.message(structuredClone(rest)); };
  mirror.onRebuild = (alloc) => send({ ...boardMessage(mirror, alloc, false), epoch: ++epoch });
  send({ ...boardMessage(mirror, mirror.lastAlloc, true), epoch: ++epoch });
  const frame = () => {
    mirror.sync();
    send({ type: "pull" });
    for (const d of inbox.splice(0)) if (d.epoch === epoch) applyDelta(mirror, d);
  };
  for (let f = 0; f < 40; f++) {
    if (f % 5 === 1) for (const delta of [1, -1]) {
      send({ type: "press", row: a.row, delta, revision: a.board.revision });
      ref.press(r.row, delta);
    }
    const n = 1 + (f % 3);
    for (let i = 0; i < n; i++) { host.ticker().step(); ref.step(); }
    frame();
    assert.equal(stateLine(mirror), stateLine(ref), `frame ${f}`);
    assert.deepEqual(mirror.buttons.get(a.row) ?? null, ref.buttons.get(r.row) ?? null, `the mirror's button, frame ${f}`);
  }
  assert.ok(count(out(mirror, a), V) >= 7, "the presses came out");
  send({ type: "press", row: a.row, delta: 1, revision: a.board.revision - 1 });
  assert.equal(host.ticker().buttons.get(a.row)?.ev ?? 0, 0, "a stale press is dropped");
  // The main thread takes over with an event waiting: its full state carries it.
  mirror.press(a.row, 1);
  send({ ...exportFull(mirror), epoch: ++epoch });
  assert.equal(host.ticker().buttons.get(a.row).ev, 1, "a full state carries the button");
});

// Wait (button.js WAIT_BIT, beside the mode in slot 26): a poll is not
// answered with 0 but waits, unconsumed, until the button is on.
test("wait: off for a fresh button; stored beside the mode, each kept by the other's setter", async () => {
  const { board, row } = await rig(BTN_TOGGLE, 4, true);
  assert.equal(board.describe(row).wait, true);
  assert.equal(board.describe(row).mode, BTN_TOGGLE, "Toggle + wait is still Toggle");
  board.setButtonMode(row, BTN_HOLD);
  assert.deepEqual([board.describe(row).mode, board.describe(row).wait], [BTN_HOLD, true], "the mode keeps the wait");
  assert.ok(board.setWait(row, false));
  assert.deepEqual([board.describe(row).mode, board.describe(row).wait], [BTN_HOLD, false], "the wait keeps the mode");
  const [e] = board.capture([row]);
  assert.deepEqual([e.mode, e.wait], [BTN_HOLD, false]);
  const fresh = await rig(BTN_EVENT, 4);
  assert.equal(fresh.board.describe(fresh.row).wait, false, "a fresh button answers every poll");
  assert.equal(board.setWait(board.structs.find(s => s.emit !== null && s.row !== row).row, true), false, "only a button or keyboard waits");
});

test("wait + event: a tap arms it, and it fires once per tap, never 0", async () => {
  const r = await rig(BTN_EVENT, 140, true);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(out(sim, r).length, 0, "unpressed, nothing");
  assert.ok(sim.inHeld(r.row, 0), "the poll waits on the input");
  tap(sim, r.row); tap(sim, r.row);
  for (let t = 0; t < 10; t++) sim.step();
  assert.deepEqual(out(sim, r), [V, V], "one per tap");
  tap(sim, r.row);
  for (let t = 0; t < 10; t++) sim.step();
  assert.deepEqual(out(sim, r), [V, V, V]);
});

test("wait + hold: it fires only while held", async () => {
  const r = await rig(BTN_HOLD, 140, true);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(out(sim, r).length, 0);
  sim.press(r.row, 1);
  for (let t = 0; t < 6; t++) sim.step();
  sim.press(r.row, -1);
  const n = out(sim, r).length;
  assert.ok(n >= 5, "a poll a tick while held");
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(out(sim, r).length, n, "nothing once let go");
  assert.ok(out(sim, r).every(v => v === V));
});

test("wait + toggle: it fires only while toggled on", async () => {
  const r = await rig(BTN_TOGGLE, 140, true);
  const sim = new Sim(T, r.board);
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(out(sim, r).length, 0, "off: nothing");
  tap(sim, r.row);
  for (let t = 0; t < 6; t++) sim.step();
  tap(sim, r.row);
  const n = out(sim, r).length;
  assert.ok(n >= 5);
  for (let t = 0; t < 10; t++) sim.step();
  assert.equal(out(sim, r).length, n, "toggled off: nothing");
  assert.ok(out(sim, r).every(v => v === V));
});

test("the wake list: a waiting button asleep on its poll wakes on a press", async () => {
  for (const mode of [BTN_EVENT, BTN_HOLD, BTN_TOGGLE]) {
    const a = await rig(mode, 20, true), b = await rig(mode, 20, true);
    const sa = new Sim(T, a.board), sb = new Sim(T, b.board);
    sb.setSleeping(false);
    for (let t = 0; t < 200; t++) {
      // Long quiet stretches first, so the waiting button falls asleep.
      if (t % 29 === 13) { sa.press(a.row, 1); sb.press(b.row, 1); }
      if (t % 29 === 17) { sa.press(a.row, -1); sb.press(b.row, -1); }
      sa.step(); sb.step();
      assert.equal(stateLine(sa), stateLine(sb), `mode ${mode}, tick ${t}`);
    }
    assert.ok(count(out(sa, a), V) > 0, `mode ${mode}: it fired`);
  }
});

// Interaction scripts (script.js): the worker reports the tick each press
// landed on, and a script of those presses, replayed by a worker that is
// told them up front, presses at exactly those ticks -- the same board as
// the recording, tick for tick.
test("a recorded press's tick, replayed as a script on a worker, lands where it did", async () => {
  const rec = await rig(BTN_EVENT), rep = await rig(BTN_EVENT);
  const host = (s) => {
    const inbox = [], h = new SimHost(T, (m) => inbox.push(structuredClone(m)));
    const send = (m) => { const { transfer, ...rest } = m; h.message(structuredClone(rest)); };
    send({ ...boardMessage(s, s.lastAlloc, true), epoch: 1 });
    return { h, send, inbox };
  };
  const a = new Sim(T, rec.board), b = new Sim(T, rep.board);
  const A = host(a), B = host(b);
  // Record: presses sent at uneven moments, between slices of ticks.
  const got = [];
  for (let f = 0; f < 60; f++) {
    if (f % 7 === 2) A.send({ type: "press", row: rec.row, delta: 1, revision: rec.board.revision });
    if (f % 7 === 3) A.send({ type: "press", row: rec.row, delta: -1, revision: rec.board.revision });
    for (let i = 0; i < 1 + (f % 4); i++) A.h.ticker().step();
    A.send({ type: "pull" });
    for (const d of A.inbox.splice(0)) if (d.inputs) got.push(...d.inputs);
  }
  assert.ok(got.length >= 16, "the presses were reported");
  assert.ok(got.every(([t, k]) => k === 0 && t > 0));
  // Replay: the same presses as a script, the worker stepping on its own.
  B.send({ type: "script", inputs: got, revision: rep.board.revision });
  const end = A.h.ticker().tick;
  while (B.h.ticker().tick < end) { if (B.h.script) B.h.scriptDue(); B.h.ticker().step(); }
  assert.equal(stateLine(B.h.current()), stateLine(A.h.current()), "the replay is the recording");
  assert.ok(count(out(B.h.current(), rep), V) >= 7, "and the presses came out");
  // An edit drops the script.
  B.send({ type: "script", inputs: got, revision: rep.board.revision });
  B.send({ ...boardMessage(b, b.lastAlloc, false), epoch: 2 });
  assert.equal(B.h.script, null);
});

// A script's presses click in the sound (script.js applyInput()), at their
// own tick's sample: in a bake -- a video's soundtrack -- and through the
// worker's audio tap, ingested by the main thread's recorder -- live play,
// a follow preview and a presentation. A finger's press is not this path
// (it clicks at once, main.js pressButton()). Only the clicks sound here:
// every other gain is 0.
const QUIET = { ...AUDIO_DEFAULTS, beltGain: 0, g0Gain: 0, g1Gain: 0, softClip: false, startTick: 0 };
const SR = 48000, RATE = 20, SPT = SR / RATE;
const firstSound = (a) => a.findIndex(x => x !== 0);
const armed = (inputs) => (c) => {
  const cur = new InputCursor(inputs, c.tick);
  c.beforeStep = (x) => cur.due(x.tick, (k, row, v) => applyInput(x, k, row, v));
};

test("a script's presses click in a bake, each at its tick", async () => {
  const r = await rig(BTN_HOLD);
  const sim = new Sim(T, r.board);
  sim.sync();
  const inputs = [[10, 0, r.row, 1], [16, 0, r.row, -1]];
  const bake = (params, prepare) => bakeAudio({ start: sim, params, rate: RATE, seconds: 1.5, sampleRate: SR, t0: 0, prepare });
  const none = await bake(QUIET, null);
  assert.equal(firstSound(none.samples), -1, "nothing else sounds");
  const both = await bake(QUIET, armed(inputs));
  assert.equal(firstSound(both.samples), 10 * SPT, "the press clicks at tick 10's sample");
  const up = await bake({ ...QUIET, btnGain: 0 }, armed(inputs));
  assert.equal(firstSound(up.samples), 16 * SPT, "the release at tick 16's");
  // A press the button did not take (no machine at the row) is silent.
  const gone = await bake(QUIET, armed([[10, 0, 999999, 1]]));
  assert.equal(firstSound(gone.samples), -1);
});

test("a script's presses on a worker reach the main thread's recorder and click", async () => {
  const r = await rig(BTN_HOLD);
  const mirror = new Sim(T, r.board);
  mirror.sync();
  const inbox = [], h = new SimHost(T, (m) => inbox.push(structuredClone(m)));
  const send = (m) => { const { transfer, ...rest } = m; h.message(structuredClone(rest)); };
  send({ ...boardMessage(mirror, mirror.lastAlloc, true), epoch: 1 });
  // The bake's synth, and two realtime ones (the block renderer) hearing
  // only the press or only the release.
  const synth = new GatesSynth(SR, { offline: true }), live = new GatesSynth(SR), liveUp = new GatesSynth(SR);
  synth.message({ type: "params", p: { ...QUIET } });
  live.message({ type: "params", p: { ...QUIET, btnUpGain: 0 } });
  liveUp.message({ type: "params", p: { ...QUIET, btnGain: 0 } });
  const rec = new Recorder({ postMessage: (m) => { for (const x of [synth, live, liveUp]) x.message(structuredClone(m)); } }, QUIET);
  rec.attach(mirror);
  rec.ensure(mirror);
  send({ type: "audio", cfg: rec.tapConfig(mirror) });
  send({ type: "script", inputs: [[10, 0, r.row, 1], [16, 0, r.row, -1]], revision: r.board.revision, from: 0 });
  // Each pull's ticks are flushed and that much time rendered, as frames
  // do live: realtime playback skips a backlog it is handed all at once.
  const ke = [], N = 40 * SPT, out = new Float32Array(N), a = new Float32Array(N), b = new Float32Array(N);
  let at = 0;
  while (h.ticker().tick < 30) {
    for (let i = 0; i < 4; i++) { if (h.script) h.scriptDue(); h.ticker().step(); }
    send({ type: "pull" });
    for (const d of inbox.splice(0)) if (d.audio) {
      if (d.audio.ke) for (let q = 0; q < d.audio.ke.length; q += 2) ke.push(d.audio.tick0 + d.audio.ke[q], d.audio.ke[q + 1]);
      rec.ingest(d.audio);
    }
    rec.flush(RATE);
    for (const end = at + 4 * SPT; at < end; at += 128) {
      live.render(a.subarray(at, at + 128), 128);
      liveUp.render(b.subarray(at, at + 128), 128);
    }
  }
  assert.deepEqual(ke, [10, 1, 16, 0], "the tap filed each under its tick");
  for (let i = 0; i < N; i += 128) synth.render(out.subarray(i, i + 128), 128);
  assert.equal(firstSound(out), 10 * SPT, "and the bake's synth clicks at that tick");
  // Realtime (the block renderer): both heard, as far apart as their ticks
  // (to within a block or two; the playback speed steers on the lag).
  const pa = firstSound(a), pb = firstSound(b);
  assert.ok(pa > 0 && pb > pa, `realtime: both heard, press first (${pa}, ${pb})`);
  assert.ok(Math.abs((pb - pa) - 6 * SPT) <= 256, `six ticks apart: ${pb - pa} samples`);
});

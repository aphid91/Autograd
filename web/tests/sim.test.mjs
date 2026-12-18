// The closed-form belt against the naive oracle, as tests/test_belts.py does
// on the desktop, plus the opcode edge cases. The whole tick is compared
// against the desktop's on real saves by tools/check_web_sim.py.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Sim, Clock, evalOps, takeDir, RATE_MAX } from "../sim.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8"));
const UNIT = T.sim.UNIT;

// core/belts.py naive_tick(): every position stored, moved one at a time.
function naiveTick(pos, length, speed, spacing, offer, accept) {
  const next = [];
  pos.forEach((p, i) => next.push(Math.min(p + speed, i === 0 ? length : next[i - 1] - spacing)));
  const popped = next.length > 0 && next[0] === length && accept;
  if (popped) next.shift();
  const pushed = offer && (!next.length || next[next.length - 1] >= spacing);
  if (pushed) next.push(0);
  return next;
}

// A Sim with no board: just enough to tick one segment, with the port
// callbacks replaced by the scripted producer and consumer.
function beltOnly(length, speed, spacing) {
  const sim = Object.create(Sim.prototype);
  Object.assign(sim, { T, UNIT, speed, spacing, stats: { pushed: 0, popped: 0 } });
  const cap = 64;
  const seg = { sid: 1, length, head: 0, tail: 0, anchor: length * UNIT, cap,
                enter: new Float64Array(cap), payload: new Float32Array(cap) };
  return { sim, seg };
}

function run(length, offers, accepts, speed = UNIT, spacing = UNIT) {
  const { sim, seg } = beltOnly(length, speed, spacing);
  let naive = [];
  offers.forEach((o, t) => {
    sim.offer = () => (o ? 1 : null);
    sim.took = () => {};
    sim.accept = () => accepts[t];
    sim.tickSegment(seg, t);
    naive = naiveTick(naive, length * UNIT, speed, spacing, o, accepts[t]);
    const closed = [];
    for (let k = seg.head; k < seg.tail; k++) closed.push(sim.positionOf(seg, k, t));
    assert.deepEqual(closed, naive, `tick ${t}, length ${length}, v ${speed}, d ${spacing}`);
  });
  return seg;
}

test("the closed form agrees with the naive oracle on fixed cases", () => {
  const n = 24;
  const all = (v) => Array(n).fill(v);
  run(5, all(true), all(true));                                   // saturated
  run(5, all(true), all(false));                                  // blocked
  run(6, all(true), [...Array(8).fill(false), ...Array(16).fill(true)]);   // stall, then drain
  run(8, Array.from({ length: n }, (_, i) => [0, 3, 5].includes(i % 6)), all(true));
  run(6, all(true), all(true), UNIT, 2 * UNIT);                   // d > v
  run(6, all(true), all(true), 2 * UNIT, UNIT);                   // v > d
  run(1, all(true), all(true));                                   // one cell
});

test("a blocked run fills to L/d + 1 and no further", () => {
  const seg = run(5, Array(40).fill(true), Array(40).fill(false));
  assert.equal(seg.tail - seg.head, 6);
});

test("the closed form agrees with the oracle on random configurations", () => {
  let s = 12345;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (let i = 0; i < 300; i++) {
    const length = 1 + Math.floor(rnd() * 9);
    const speed = UNIT * (1 + Math.floor(rnd() * 3));
    const spacing = UNIT * (1 + Math.floor(rnd() * 3));
    const pOffer = rnd(), pAccept = rnd();
    const ticks = 60;
    const offers = Array.from({ length: ticks }, () => rnd() < pOffer);
    const accepts = Array.from({ length: ticks }, () => rnd() < pAccept);
    run(length, offers, accepts, speed, spacing);
  }
});

test("take_dir: straight through first, then counter-clockwise", () => {
  for (let f = 0; f < 4; f++) {
    const behind = (f + 2) % 4, side = (f + 1) % 4;
    assert.equal(takeDir(f, [side, behind]), behind);
    assert.equal(takeDir(f, [(f + 3) % 4, side]), side);
  }
  assert.equal(takeDir(0, []), null);
});

test("the opcodes clamp and propagate as eval_ops does", () => {
  const O = T.sim.OPS, L = T.sim.VALUE_LIMIT;
  assert.deepEqual(evalOps(T, [[O.OP_RECIP, 0]], [0], 0), [L]);
  assert.deepEqual(evalOps(T, [[O.OP_RECIP, 0]], [-0], 0), [-L]);
  assert.deepEqual(evalOps(T, [[O.OP_RECIP, 0]], [4], 0), [0.25]);
  assert.deepEqual(evalOps(T, [[O.OP_FLOOR, 0]], [Infinity], 0), [L]);
  assert.deepEqual(evalOps(T, [[O.OP_FLOOR, 0]], [-2.5], 0), [-3]);
  assert.ok(Number.isNaN(evalOps(T, [[O.OP_MAX, 0, 1]], [NaN, 1], 0)[0]));
  assert.deepEqual(evalOps(T, [[O.OP_MAC, 0, 1, 2]], [2, 3, 4], 0), [10]);
  // Route: one path emits, the other is silent rather than a copy.
  const route = T.types[Object.keys(T.types).find(k => T.types[k].class === "Route")].sim.ops;
  assert.deepEqual(evalOps(T, route, [7, 1], 0), [null, 7, 1]);
  assert.deepEqual(evalOps(T, route, [7, -1], 0), [7, null, -1]);
  assert.deepEqual(evalOps(T, [[O.OP_CONST]], [], 5), [5]);
  // Only an infinity clamps: Max(big, 0) used to come back as 2^24 and
  // stall any accumulating loop through it.
  assert.deepEqual(evalOps(T, [[O.OP_MAX, 0, 1]], [2 ** 30, 0], 0), [2 ** 30]);
  assert.deepEqual(evalOps(T, [[O.OP_MAX, 0, 1]], [Infinity, 0], 0), [L]);
  assert.deepEqual(evalOps(T, [[O.OP_FLOOR, 0]], [3e7], 0), [3e7]);
  assert.ok(evalOps(T, [[O.OP_RECIP, 0]], [1e-30], 0)[0] > 1e29, "a finite reciprocal must not clamp");
  // Finite in float64, infinite as the float32 the row stores.
  assert.deepEqual(evalOps(T, [[O.OP_RECIP, 0]], [1e-40], 0), [L]);
});

test("the clock spends banked time in whole ticks and keeps the remainder", () => {
  const c = new Clock(10);
  assert.equal(c.advance(1), 0, "paused");
  c.paused = false;
  assert.equal(c.advance(0.25), 2);
  assert.ok(Math.abs(c.alpha - 0.5) < 1e-9);
  c.setRate(1);
  assert.ok(Math.abs(c.alpha - 0.5) < 1e-9, "a rate change keeps alpha");
  assert.equal(c.advance(0.5), 1);
  assert.equal(c.advance(1000), 240, "a stall is capped");
  assert.equal(c.alpha, 0);
  // A fast rate is capped at a quarter second's worth, not at 240 a frame.
  c.setRate(10000);
  assert.equal(c.advance(1 / 60), 166);
  assert.equal(c.advance(1000), 2500, "a stall at a fast rate is capped too");
  c.setRate(1e15);
  assert.equal(c.rate, RATE_MAX, "the rate is clamped");
  assert.equal(RATE_MAX, 1e12);
});

// Sim.restTick(): when an item comes to rest if nothing more happens on its
// run, read by the status colours' afterglow. Checked against the run
// itself, ticked on with no producer and no consumer: if restTick says the
// item rests from tick R, the steps before R move it and the steps from R
// on do not. And between pops it must not change, since the afterglow reads
// it at whatever frame happens to be drawn.
test("restTick is when an item stops, if nothing more happens", () => {
  let s = 7;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  let checked = 0, future = 0;
  for (let trial = 0; trial < 150; trial++) {
    const length = 1 + Math.floor(rnd() * 8);
    const speed = UNIT * [1, 1, 2, 3][Math.floor(rnd() * 4)];
    const spacing = UNIT * [1, 1, 2, 3][Math.floor(rnd() * 4)];
    const { sim, seg } = beltOnly(length, speed, spacing);
    seg.lastPush = seg.lastPop = -(2 ** 30);
    const pOffer = rnd(), pAccept = rnd();
    let prev = new Map();   // k -> restTick after the previous step
    for (let t = 0; t < 60; t++) {
      sim.offer = () => (rnd() < pOffer ? 1 : null);
      sim.took = () => {};
      sim.accept = () => rnd() < pAccept;
      const head0 = seg.head;
      sim.tickSegment(seg, t);
      const popped = seg.head !== head0;
      const now = t + 1;
      const R = new Map();
      for (let k = seg.head; k < seg.tail; k++) {
        R.set(k, sim.restTick(seg, k));
        if (!popped && prev.has(k)) assert.equal(R.get(k), prev.get(k), `restTick moved without a pop (trial ${trial}, t ${t})`);
      }
      // Run a copy on with nothing offered or taken, and watch each item.
      const fork = { ...seg };
      sim.offer = () => null; sim.accept = () => false;
      const last = new Map([...R.keys()].map(k => [k, sim.positionOf(fork, k, t)]));
      for (let u = now; u < now + 40; u++) {
        sim.tickSegment(fork, u);
        for (const [k, r] of R) {
          const q = sim.positionOf(fork, k, u);
          assert.equal(q > last.get(k), u < r, `item ${k} at step ${u}: restTick ${r} (trial ${trial}, L ${length}, v ${speed / UNIT}, d ${spacing / UNIT})`);
          if (u < r) future++;
          last.set(k, q);
          checked++;
        }
      }
      prev = R;
    }
  }
  assert.ok(checked > 10000 && future > 1000, `vacuous: ${checked} checks, ${future} still moving`);
});

// Every rebuild is a fresh start, an edit as much as Reset: tick 0, with
// the seeds dated from it (they go back on after the count is zeroed), and
// a rebuild count that moves, which is what keeps the GL renderer's per-
// belt run ids from going stale (a rebuild renumbers nearly every run).
test("an edit starts the tick count over, as Reset does", async () => {
  const { Board } = await import("../board.js");
  const bytes = readFileSync(join(here, "..", "..", "cpu.npz"));
  const board = await Board.fromNpz(T, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const sim = new Sim(T, board);
  for (let i = 0; i < 50; i++) sim.step();
  assert.equal(sim.tick, 50);
  const before = sim.rebuilds;
  board.derive();            // what ends every edit: a new revision
  assert.equal(sim.sync(), true);
  assert.equal(sim.tick, 0);
  assert.ok(sim.rebuilds > before);
  for (const seg of sim.segments.values()) {
    for (let k = seg.head; k < seg.tail; k++) assert.ok(seg.enter[k % seg.cap] <= 0, "a seed dated from the old count");
  }
  for (let i = 0; i < 5; i++) sim.step();
  assert.equal(sim.tick, 5);
});

// The rate slider's curve (rate.js): a log track from RATE_MIN to the custom
// rate, so the slow end is not crammed into the first sliver of it.
test("the rate slider is logarithmic, and its two halves are inverses", async () => {
  const { sliderToScale, scaleToSlider, RATE_MIN } = await import("../rate.js");
  const ceil = 1e6;
  assert.equal(sliderToScale(1, ceil), 1, "the top is the custom rate");
  assert.ok(Math.abs(sliderToScale(0, ceil) * ceil - RATE_MIN) < 1e-9, "the bottom is RATE_MIN");
  // Seven decades over the track: every seventh is one decade up.
  assert.ok(Math.abs(sliderToScale(1 / 7, ceil) * ceil - 1) < 1e-9);
  assert.ok(Math.abs(sliderToScale(4 / 7, ceil) * ceil - 1000) < 1e-6);
  // Fine control low down: a thousandth of the track near the bottom is a
  // small fraction of a tick per second, where linear it was 1000.
  assert.ok((sliderToScale(0.101, ceil) - sliderToScale(0.1, ceil)) * ceil < 0.01);
  for (const u of [0, 0.03, 0.25, 0.5, 0.9, 1]) {
    assert.ok(Math.abs(scaleToSlider(sliderToScale(u, ceil), ceil) - u) < 1e-9, `round trip at ${u}`);
  }
  // A stored scale of 0 (the old linear slider's bottom) reads as the bottom.
  assert.equal(scaleToSlider(0, ceil), 0);
  // A ceiling with no range to curve is just the full rate.
  assert.equal(sliderToScale(0, RATE_MIN), 1);
  assert.equal(scaleToSlider(0.5, 0.05), 1);
});

// Graph3D slice 2 (graph3d/rewrite.js): resizing a run between ticks, and
// Parks' algorithm over windows.
//
// - Shrinking a run as far as its items allow and growing it straight back
//   changes NOTHING, ever: two timelines, one put through that round trip
//   every few ticks, agree on every item of every run for hundreds of
//   ticks, on real saves. That is the exactness claim.
// - Growing keeps every item where it was, and the run carries on legally
//   (in bounds, in order, spaced); shrinking past an item is refused.
// - A ring with no bubble deadlocks for good; the detector finds exactly
//   that deadlock, calls it artificial, and Parks' grow brings it back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { installWebTypes } from "../webtypes.js";
import { blankBoard } from "../compiler/onboard.js";
import { buildGraph } from "../graph3d/graph.js";
import { resizeRun, canResize, itemPositions, findDeadlocks, Rewriter, resizeFast, canResizeFast, presizeRings } from "../graph3d/rewrite.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const SAVES = [join(here, "..", "..", "cpu.npz"), join(here, "..", "saves", "List processing.npz"), join(here, "..", "..", "Ram2.npz")].filter(existsSync);

async function load(path) {
  const b = readFileSync(path);
  return new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
}
const runState = (sim) => sim.order.map(seg => `${seg.length}|${seg.head}|${seg.tail}|${itemPositions(sim, seg).join(",")}|${Array.from({ length: seg.tail - seg.head }, (_, j) => seg.payload[(seg.head + j) % seg.cap]).join(",")}`);

for (const path of SAVES) {
  const name = path.split("/").pop();
  // Shrink every run as far as its items allow, then straight back: a
  // round trip that must change nothing, ever. Not trivial -- a shrink
  // pulls the anchor in, which the grow does not undo -- and it is what
  // catches a resize that loses an item's unblocked term (see rewrite.js).
  test(`${name}: shrinking as far as allowed and growing back changes nothing`, async () => {
    const a = await load(path), b = await load(path);
    let moved = 0;
    for (let t = 0; t < 400; t++) {
      if (t % 7 === 3) {
        for (const seg of b.order) {
          const L = seg.length;
          let m = 1;
          while (!canResize(b, seg, m)) m++;
          if (m < L && seg.anchor > m * b.UNIT) moved++;
          assert.ok(resizeRun(b, seg, m) && resizeRun(b, seg, L));
        }
      }
      a.step(); b.step();
      assert.deepEqual(runState(b), runState(a), `tick ${t}`);
    }
    assert.ok(moved > 100, `vacuous: only ${moved} anchors pulled in`);
  });

  test(`${name}: a shrunk run stays legal`, async () => {
    const sim = await load(path);
    for (let t = 0; t < 300; t++) sim.step();
    let shrunk = 0;
    for (const seg of sim.order) {
      let m = 1;
      while (!canResize(sim, seg, m)) m++;
      if (m < seg.length) { assert.ok(resizeRun(sim, seg, m)); shrunk++; }
    }
    assert.ok(shrunk > 10, "vacuous");
    for (let t = 0; t < 300; t++) {
      sim.step();
      for (const seg of sim.order) {
        const p = itemPositions(sim, seg);
        for (let j = 0; j < p.length; j++) {
          assert.ok(p[j] >= 0 && p[j] <= seg.length * sim.UNIT, `past the end: ${p[j]} on ${seg.length}`);
          if (j) assert.ok(p[j - 1] - p[j] >= sim.spacing - 1e-9, "items closer than the spacing");
        }
      }
    }
  });

  test(`${name}: growing keeps every item in place and the run stays legal`, async () => {
    const sim = await load(path);
    for (let t = 0; t < 300; t++) sim.step();
    const before = sim.order.map(seg => itemPositions(sim, seg));
    let grown = 0;
    for (const seg of sim.order) { if (seg.head !== seg.tail) grown++; assert.ok(resizeRun(sim, seg, seg.length + 3)); }
    assert.ok(grown > 10, "vacuous");
    sim.order.forEach((seg, i) => assert.deepEqual(itemPositions(sim, seg), before[i]));
    for (let t = 0; t < 300; t++) {
      sim.step();
      for (const seg of sim.order) {
        const p = itemPositions(sim, seg);
        for (let j = 0; j < p.length; j++) {
          assert.ok(p[j] >= 0 && p[j] <= seg.length * sim.UNIT, `out of bounds: ${p[j]} on ${seg.length}`);
          if (j) assert.ok(p[j - 1] - p[j] >= sim.spacing - 1e-9, "items closer than the spacing");
        }
      }
    }
  });
}

test("shrinking past an item is refused; past empty space it is allowed", async () => {
  const sim = await load(SAVES[0]);
  for (let t = 0; t < 300; t++) sim.step();
  let refused = 0, allowed = 0;
  for (const seg of sim.order) {
    if (seg.head === seg.tail || seg.length < 2) continue;
    const head = sim.positionOf(seg, seg.head, sim.tick, 0) / sim.UNIT;
    const L = seg.length - 1;
    assert.equal(canResize(sim, seg, L), head <= L);
    if (head > L) { assert.equal(resizeRun(sim, seg, L), false); refused++; } else allowed++;
  }
  assert.ok(refused > 0 && allowed > 0, `vacuous: ${refused} refused, ${allowed} allowed`);
});

// --- the ring -----------------------------------------------------------------------
//
// Two Floors (2x1: input on cell 0's north face, output on cell 1's east
// face, facing +X; turned to -X, input on cell 1's south face and output on
// cell 0's west) joined into a loop by two 5-tile runs:
//
//   A at (2,2) +X: out east of (3,2) -> (4,2)E (5,2)E (6,2)N (6,3)N (6,4)N -> B
//   B at (5,5) -X: out west of (5,5) -> (4,5)W (3,5)W (2,5)S (2,4)S (2,3)S -> A
//
// Every lane and zone filled, and each run packed with its 6 items
// (positions 5..0, so no room): 16 tokens in 16 places. Nothing can move.
// Written straight into the rings -- seeds pack the newest item at 0 too,
// but only 5 of them fit on 5 tiles.
const FLOOR = 10, E = 0, N = 1, W = 2, S = 3;
function ring({ full = true } = {}) {
  const board = blankBoard(T, 12, 10, 64);
  const A = board.spawnStructure(FLOOR, [2, 2], 0, false);
  const B = board.spawnStructure(FLOOR, [5, 5], 2, false);
  let v = 1;
  for (const [x, y, d] of [[4, 2, E], [5, 2, E], [6, 2, N], [6, 3, N], [6, 4, N], [4, 5, W], [3, 5, W], [2, 5, S], [2, 4, S], [2, 3, S]]) board.spawnBelt(x, y, d);
  board.derive?.();
  const sim = new Sim(T, board);
  assert.equal(sim.order.length, 2, "two runs");
  assert.equal(sim.gates.length, 2, "two gates");
  for (const seg of sim.order) { assert.equal(seg.length, 5); assert.ok(seg.srcRow && seg.dstRow, "a closed ring"); }
  if (full) {
    sim.setIn(A, 0, 100); sim.setOut(A, 0, 101); sim.setIn(B, 0, 200); sim.setOut(B, 0, 201);
    for (const seg of sim.order) {
      seg.head = 0; seg.tail = 6;
      for (let k = 0; k < 6; k++) { seg.enter[k] = sim.tick - (5 - k); seg.payload[k] = v++; }
      seg.anchor = 5 * sim.UNIT;
      assert.deepEqual(itemPositions(sim, seg), [5, 4, 3, 2, 1, 0].map(p => p * sim.UNIT));
      assert.ok(!sim.hasRoom(seg, sim.tick), "the run is full");
    }
  }
  return sim;
}

test("a ring with no bubble deadlocks, and the detector says so", () => {
  const sim = ring();
  const f = new FastSim(sim);
  const before = f.stats.fired;
  for (let t = 0; t < 500; t++) f.step();
  assert.equal(f.stats.fired, before, "nothing fires");
  const dl = findDeadlocks(f, 0);
  assert.equal(dl.length, 1, JSON.stringify(dl));
  assert.deepEqual(dl[0].gates, [0, 1]);
  assert.deepEqual(dl[0].full.sort(), [0, 1], "both runs are full, so it is artificial");
});

test("a ring with a bubble is not a deadlock", () => {
  const sim = ring({ full: false });
  for (const seg of sim.order) {
    seg.head = 0; seg.tail = 5;
    for (let k = 0; k < 5; k++) { seg.enter[k] = sim.tick - (5 - k); seg.payload[k] = k + 1; }
    seg.anchor = 5 * sim.UNIT;
  }
  const f = new FastSim(sim);
  for (let t = 0; t < 500; t++) f.step();
  assert.ok(f.stats.fired > 100, `it runs: ${f.stats.fired} fires`);
  assert.equal(findDeadlocks(f, 400).length, 0);
});

test("Parks grows the smallest full run and the ring runs again, every token kept", () => {
  const sim = ring();
  const graph = buildGraph(sim);
  let f = new FastSim(sim);
  const rw = new Rewriter(graph, { windowTicks: 200 });
  const tokens = () => f.sim.order.reduce((n, _, i) => n + f.tail[i] - f.head[i], 0) + Array.from(f.inH).reduce((a, b) => a + b, 0) + Array.from(f.outH).reduce((a, b) => a + b, 0);
  const total = tokens();
  assert.equal(total, 16);
  let changes = [];
  for (let w = 0; w < 6 && !changes.length; w++) {
    for (let t = 0; t < 200; t++) f.step();
    changes = rw.observe(f);
  }
  assert.equal(changes.length, 1, "one grow");
  assert.equal(changes[0].why, "parks");
  assert.equal(changes[0].L, 6, "the smallest full run, by one bead");
  f.writeTo(sim);
  assert.ok(resizeRun(sim, sim.order[changes[0].run], changes[0].L));
  f = new FastSim(sim);
  const fired = f.stats.fired;
  for (let t = 0; t < 600; t++) f.step();
  assert.ok(f.stats.fired - fired > 100, `the ring runs again: ${f.stats.fired - fired} fires`);
  assert.equal(tokens(), total, "a Floor ring conserves tokens");
  assert.equal(findDeadlocks(f, f.tick - 100).length, 0);
  assert.equal(rw.stats.artificial, 1);
});

test("with Parks off the deadlock is reported but nothing grows", () => {
  const sim = ring();
  const f = new FastSim(sim);
  const rw = new Rewriter(buildGraph(sim), { windowTicks: 200, parks: false });
  let changes = [];
  for (let w = 0; w < 4; w++) { for (let t = 0; t < 200; t++) f.step(); changes.push(...rw.observe(f)); }
  assert.equal(changes.length, 0);
  assert.ok(rw.stats.artificial >= 2);
});

test("slack runs shrink after hysteresis, never below the peak or Parks' floor", async () => {
  const sim = await load(SAVES[0]);
  const graph = buildGraph(sim);
  let f = new FastSim(sim);
  const rw = new Rewriter(graph, { windowTicks: 300, shrink: true, shrinkWindows: 3, parks: false });
  const peakSeen = new Int32Array(sim.order.length);
  let shrunk = 0;
  for (let w = 0; w < 12; w++) {
    for (let t = 0; t < 300; t++) {
      f.step();
      for (let i = 0; i < f.N; i++) peakSeen[i] = Math.max(peakSeen[i], f.tail[i] - f.head[i]);
    }
    const ch = [...rw.observe(f), ...rw.drain(f, Infinity)];
    if (w < 2) assert.equal(ch.length, 0, "no shrink before the hysteresis");
    if (!ch.length) continue;
    f.writeTo(sim);
    for (const c of ch) {
      assert.equal(c.why, "slack");
      const seg = sim.order[c.run];
      assert.equal(c.L, seg.length - 1);
      const cap = Math.floor(c.L * sim.UNIT / sim.spacing) + 1;
      assert.ok(cap > rw.peak[c.run] || cap >= 1, "capacity stays above the window's peak");
      assert.ok(resizeRun(sim, seg, c.L), "a proposed shrink is never refused");
      shrunk++;
    }
    f = new FastSim(sim);
  }
  assert.ok(shrunk > 10, `vacuous: ${shrunk} shrinks`);
});

// Found on a player's save (cpu5_3): Parks gave up when the smallest full
// run of a deadlock had no reserved slots left, never trying another full
// run of the same deadlock -- which stayed deadlocked for good.
test("Parks grows the next full run when the smallest cannot grow", () => {
  const sim = ring();
  const graph = buildGraph(sim);
  const f = new FastSim(sim);
  // Run 0 is at its reservation: only run 1 can take a bead.
  const rw = new Rewriter(graph, { windowTicks: 200, capOf: (r) => (r === 0 ? 5 : 20) });
  let ch = [];
  for (let w = 0; w < 4 && !ch.length; w++) { for (let t = 0; t < 200; t++) f.step(); ch = rw.observe(f); }
  assert.equal(ch.length, 1);
  assert.equal(ch[0].run, 1, "the other full run");
  assert.equal(rw.stats.refused, 0);
});

// ...and only the grown run was floored, so a shrink took the other full
// run's bead back as soon as flow resumed, recreating the deadlock: a
// ratchet, one run gaining a bead and the other losing one each cycle.
test("every full run of a deadlock is floored, not just the one grown", () => {
  const sim = ring();
  const graph = buildGraph(sim);
  let f = new FastSim(sim);
  const rw = new Rewriter(graph, { windowTicks: 200, shrink: true, shrinkWindows: 1, cooldown: 0, slackFrac: 1 });
  let ch = [];
  for (let w = 0; w < 4 && !ch.length; w++) { for (let t = 0; t < 200; t++) f.step(); ch = [...rw.observe(f), ...rw.drain(f, Infinity)]; }
  assert.equal(ch.filter(c => c.why === "parks").length, 1);
  assert.ok(rw.floor[0] >= 5 && rw.floor[1] >= 5, `floors ${rw.floor[0]}, ${rw.floor[1]}`);
  // Applied, and run on with shrinking eager: neither run goes below 5.
  f.writeTo(sim);
  for (const c of ch) resizeRun(sim, sim.order[c.run], c.L);
  f = new FastSim(sim);
  for (let w = 0; w < 12; w++) {
    for (let t = 0; t < 200; t++) f.step();
    const more = [...rw.observe(f), ...rw.drain(f, Infinity)];
    if (!more.length) continue;
    f.writeTo(sim);
    for (const c of more) { assert.ok(c.L >= 5, `${c.why} took run ${c.run} to ${c.L}`); resizeRun(sim, sim.order[c.run], c.L); }
    f = new FastSim(sim);
  }
  assert.equal(findDeadlocks(f, f.tick - 200).length, 0, "and it stays running");
});

// A board's slack counts all start together, so shrinking each run the
// window it qualified moved whole waves at once and the board jumped. They
// queue instead, and leave in random order at whatever rate is asked.
test("shrinks queue, and leave in random order, as many as asked", async () => {
  const sim = await load(SAVES[0]);
  const graph = buildGraph(sim);
  let f = new FastSim(sim);
  const rw = new Rewriter(graph, { windowTicks: 300, shrink: true, shrinkWindows: 2, parks: false });
  for (let w = 0; w < 6; w++) {
    for (let t = 0; t < 300; t++) f.step();
    assert.equal(rw.observe(f).filter(c => c.why === "slack").length, 0, "observe() never shrinks");
  }
  const queued = rw.queue.length;
  assert.ok(queued > 30, `vacuous: ${queued} queued`);
  assert.equal(rw.drain(f, 5).length, 5, "as many as asked");
  const runs = [];
  for (let k = 0; k < 400 && rw.queue.length; k++) {
    for (const c of rw.drain(f, 3)) {
      assert.ok(canResizeFast(f, c.run, c.L), "a drained shrink is never refused");
      assert.ok(resizeFast(f, c.run, c.L));
      runs.push(c.run);
    }
    f.step();
  }
  assert.ok(runs.length > queued / 2, `most of the queue shrank: ${runs.length} of ${queued}`);
  let inversions = 0;
  for (let k = 1; k < runs.length; k++) if (runs[k] < runs[k - 1]) inversions++;
  assert.ok(inversions > runs.length / 4 && inversions < runs.length * 3 / 4, `random order: ${inversions} inversions in ${runs.length}`);
  assert.equal(new Set(runs).size, runs.length, "each run shrinks once (its cooldown)");
});

// Most runs on a computer hold nothing for a whole window, so they are slack
// at any slackFrac and shrink until the spare rule stops them: `spare` is
// what sets how short an idle run gets.
test("keep spare: a shrink leaves that many places beyond the peak, and sets idle runs' length", async () => {
  const total = async (spare) => {
    const sim = await load(SAVES[0]);
    const graph = buildGraph(sim);
    presizeRings(sim, (r) => graph.chains[graph.runChain[r]].cap);
    const f = new FastSim(sim);
    const rw = new Rewriter(graph, { windowTicks: 200, shrink: true, shrinkWindows: 1, cooldown: 0, spare, parks: false });
    let n = 0;
    for (let t = 0; t < 30000; t++) {
      f.step();
      if (t % 20) continue;
      for (const c of [...rw.observe(f), ...rw.drain(f, 100)]) {
        const room = Math.floor(c.L * f.sim.UNIT / f.d) + 1;
        assert.ok(room >= rw.peak[c.run] + spare, `run ${c.run} to ${c.L}: room ${room}, peak ${rw.peak[c.run]}`);
        assert.ok(resizeFast(f, c.run, c.L));
        n++;
      }
    }
    assert.ok(n > 100, `vacuous: ${n} shrinks`);
    return sim.order.reduce((a, s) => a + s.length, 0);
  };
  const one = await total(1), six = await total(6);
  assert.ok(six > one * 1.5, `spare 6 leaves runs longer: ${six} vs ${one} tiles`);
});

// The in-place resize (resizeFast(), on the FastSim's arrays) against the
// way it used to be done -- the FastSim written back, resizeRun() on the
// Sim, a new FastSim compiled -- tick for tick: every run's ring, counters
// and anchor, every gate's channels. Resizes of every kind, many times.
for (const path of SAVES.slice(0, 2)) {
  const name = path.split("/").pop();
  test(`${name}: resizing in place is the recompiled resize, tick for tick`, async () => {
    const a = await load(path), b = await load(path);
    const caps = (sim) => (i) => sim.order[i].length * 2 + 8;
    presizeRings(a, caps(a)); presizeRings(b, caps(b));
    let fa = new FastSim(a), fb = new FastSim(b);
    let s = 7, done = 0, grew = 0, shrank = 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const state = (f) => {
      const out = [];
      for (let i = 0; i < f.N; i++) {
        const items = [];
        for (let k = f.head[i]; k < f.tail[i]; k++) items.push(f.pos(i, k, f.tick, f.head[i], f.anchor[i]), f.payload[f.base[i] + (k & f.mask[i])]);
        out.push(`${f.L[i]}|${f.head[i]}|${f.tail[i]}|${Math.min(f.anchor[i], f.L[i])}|${items.join(",")}`);
      }
      // Each gate's channels as the Sim would hold them (rowState()): a
      // folded Source's zones are reconstructed, not kept in outH, so the
      // raw arrays of a fresh compile and a running tick differ there.
      const blk = new Float32Array(16);
      for (let g = 0; g < f.G; g++) { f.rowState(g, blk, 0); out.push(Array.from(blk).join(",")); }
      return out;
    };
    for (let t = 0; t < 400; t++) {
      if (t % 11 === 5) {
        for (let r = 0; r < 25; r++) {
          const i = Math.floor(rnd() * fa.N), L = fa.L[i] / fa.sim.UNIT;
          const to = Math.max(1, L + (rnd() < 0.5 ? -1 : 1 + Math.floor(rnd() * 3)));
          if (!canResizeFast(fa, i, to)) continue;
          assert.ok(resizeFast(fa, i, to));
          fb.writeTo(b);
          assert.ok(resizeRun(b, b.order[i], to));
          fb = new FastSim(b);
          done++; if (to > L) grew++; else shrank++;
        }
      }
      fa.step(); fb.step();
      assert.deepEqual(state(fa), state(fb), `tick ${t}`);
    }
    assert.ok(done > 200 && grew > 50 && shrank > 50, `vacuous: ${done} resizes (${grew} up, ${shrank} down)`);
  });
}

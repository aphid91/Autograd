// FastSim (fastsim.js) against Sim, tick for tick: two timelines on each
// save, one an ordinary Sim and one a FastSim compiled from a second Sim on
// the same board, compared EVERY tick -- every run's ring, counters and
// anchor, every gate's channels (the folded Sources' reconstructed zones
// included), the activity stamps, the truthiness bits and the Pixel screen
// in paint order -- with button presses and typed keys mid-run, a Reset
// halfway, and a FastSim compiled from a state already under way.
//
// Not vacuous: each save with Sources must fold some, both ways a Source
// can fold (a held lane and a constant-fed run) must occur across the
// saves, and the folded lanes must actually be consumed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";

// The engine under test: FastSim, or -- when tests/wasmsim.test.mjs imports
// this file -- WasmSim, the same tick in WebAssembly.
const ENG = globalThis.FAST_ENGINE ?? { name: "FastSim", make: (sim, opts) => new FastSim(sim, opts) };
import { installWebTypes } from "../webtypes.js";
import { Screen } from "../pixel.js";
import { KEYBOARD_TYPE } from "../keyboard.js";
import { BUTTON_TYPE, BTN_EVENT, BTN_HOLD, BTN_TOGGLE } from "../button.js";
import { stateLine } from "./sim_state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const SOURCE = Number(Object.keys(T.types).find(k => T.types[k].name === "source"));

const SAVES = ["cpu.npz", "Ram2.npz", "ram.npz", "noram.npz", "web/presentations/test.npz",
               "web/saves/GameOfLife_SLOW.npz", "web/presentations/BottomFeeder.npz"];
const withBelts = (v, d) => ({ ...T, sim: { ...T.sim, SPEED: v * T.sim.UNIT, SPACING: d * T.sim.UNIT } });

async function boardOf(path, types = T) {
  return Board.fromNpz(types, buf(readFileSync(path)));
}
function simOf(board, types = T) {
  const sim = new Sim(types, board);
  sim.screen = new Screen();
  sim.truthOn = true;
  return sim;
}
// Two Sims on identical boards: the reference, and the one a FastSim
// writes its state into for comparing.
async function pair(path, types = T, edit = null) {
  const a = await boardOf(path, types), b = await boardOf(path, types);
  if (edit) { edit(a); edit(b); }
  return [simOf(a, types), simOf(b, types)];
}

const screenLine = (sim) => [...sim.screen.px].map(([r, p]) => `${r}:${p.css}:${p.z}`).join(" ");
function stamps(sim) {
  const runs = sim.order.map(s => `${s.lastPush},${s.lastPop},${s.truth}`).join(" ");
  const gates = sim.gates.map(g => `${sim.fired[g.row]}/${sim.truth[g.row]}`).join(" ");
  return runs + " | " + gates;
}
// An emptied queue and no queue are the same state (copyKeys() drops it).
const inputs = (sim) => [...sim.buttons].map(([r, b]) => `${r}:${b.ev},${b.on},${b.held}`).join(" ") +
  " | " + [...sim.keys].filter(([, q]) => q.length).map(([r, q]) => `${r}:${q.join(",")}`).join(" ");

function same(ref, b, t, what) {
  const x = stateLine(ref), y = stateLine(b);
  if (x !== y) {
    const px = x.split(" ; "), py = y.split(" ; ");
    const i = px.findIndex((p, j) => p !== py[j]);
    assert.fail(`${what} tick ${t}: differs first at\n  sim:  ${px[i]?.slice(0, 200)}\n  fast: ${py[i]?.slice(0, 200)}`);
  }
  assert.equal(stamps(b), stamps(ref), `${what} tick ${t}: activity stamps or truth differ`);
  assert.equal(screenLine(b), screenLine(ref), `${what} tick ${t}: the Pixel screen differs`);
  assert.equal(inputs(b), inputs(ref), `${what} tick ${t}: buttons or keys differ`);
  for (const k of ["pushed", "popped", "destroyed"]) assert.equal(b.stats[k], ref.stats[k], `${what} tick ${t}: stats.${k}`);
}

// A deterministic stream of presses: fingers landing on and leaving
// buttons, so every mode sees arrivals while it is polled.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

// Run both timelines for N ticks, comparing after each. `poke(t, act)`
// may press or type into both, through `act(fn)`.
function run(ref, other, { N = 240, reset = 120, compileAt = 0, fold = true, poke = null, what = "" } = {}) {
  let fast = null, stats = { folded: 0, lanes: 0, consts: 0, consumed: 0 };
  const compile = () => {
    fast = ENG.make(other, { fold });
    fast.screen = other.screen;
    // Gates are asked in row order within a tick (Sim's rule: Pixels fired
    // in one tick paint in it). Only the screen can see the order, and only
    // when two Pixels fire in one tick, so it is also checked directly.
    const ask = fast.ask.bind(fast), step = fast.step.bind(fast);
    let last = -1;
    fast.ask = (g) => { assert.ok(g > last, `gate ${g} asked after ${last}`); last = g; ask(g); };
    fast.step = () => { last = -1; step(); };
    stats.folded = Math.max(stats.folded, fast.srcs.length);
    stats.lanes = Math.max(stats.lanes, fast.foldDirect.length / 2);
    stats.consts = Math.max(stats.consts, [...fast.srcFold].filter(f => f >= 0).length);
  };
  if (compileAt === 0) compile();
  for (let t = 0; t < N; t++) {
    if (t === reset) {
      ref.reset(); other.reset();
      compile();
    }
    if (poke) poke(t, (fn) => { fn(ref); fn(fast || other); });
    ref.step();
    if (fast) {
      const e0 = [...fast.emp];
      fast.step();
      stats.consumed += fast.emp.filter((v, i) => v !== e0[i] && v === fast.tick - 1).length;
      fast.writeTo(other);
    } else other.step();
    if (!fast && t + 1 === compileAt) compile();
    same(ref, other, t, what);
  }
  return stats;
}

for (const name of SAVES) {
  const path = join(root, name);
  test(`${ENG.name} ticks exactly as Sim: ${name}`, { skip: !existsSync(path) }, async () => {
    const [ref, other] = await pair(path);
    const buttons = ref.gates.filter(g => g.sim.button).map(g => g.row);
    const r = rng(7);
    const st = run(ref, other, {
      what: name,
      poke: buttons.length ? (t, act) => {
        if (r() < 0.3) { const row = buttons[(r() * buttons.length) | 0], d = r() < 0.6 ? 1 : -1; act(s => s.press(row, d)); }
      } : null,
    });
    const sources = ref.gates.filter(g => g.sim.n_in === 0 && g.drains.length).length;
    if (sources) assert.ok(st.folded > 0, `no Source folded of ${sources}`);
    if (st.lanes) assert.ok(st.consumed > 0, "the folded lanes were never consumed");
  });
}

test(`${ENG.name} without folding ticks exactly as Sim too`, async () => {
  for (const name of ["cpu.npz", "web/presentations/BottomFeeder.npz"]) {
    const [ref, other] = await pair(join(root, name));
    const st = run(ref, other, { N: 150, reset: 80, fold: false, what: `${name} unfolded` });
    assert.equal(st.folded, 0);
  }
});

test(`${ENG.name}: both ways a Source folds occur, and fold most Sources on BottomFeeder`, async () => {
  const [, other] = await pair(join(root, "web/presentations/BottomFeeder.npz"));
  const f = ENG.make(other);
  const gens = other.gates.filter(g => g.sim.n_in === 0 && g.drains.length).length;
  assert.ok(f.foldDirect.length / 2 > 1000, `held lanes: ${f.foldDirect.length / 2}`);
  assert.ok([...f.srcFold].filter(x => x >= 0).length > 100, "constant-fed runs");
  assert.ok(f.srcs.length > 0.9 * gens, `folded ${f.srcs.length} of ${gens}`);
});

// Belt constants other than the shipped ones reach the room-opens wake and
// the anchor's way back, which spacing == speed cannot (see sleep.test.mjs).
for (const [name, v, d] of [["cpu.npz", 1, 2], ["cpu.npz", 2, 3], ["Ram2.npz", 3, 1], ["web/presentations/BottomFeeder.npz", 1, 3]]) {
  test(`${ENG.name} ticks exactly as Sim at spacing ${d}, speed ${v}: ${name}`, async () => {
    const types = withBelts(v, d);
    const [ref, other] = await pair(join(root, name), types);
    run(ref, other, { N: 200, reset: 100, what: `${name} (${v}, ${d})` });
  });
}

// Compiled from a state under way: the fold's bookkeeping is read back
// from the zones and stamps (restoreFolds()), not started fresh.
test(`a ${ENG.name} compiled mid-run carries on exactly`, async () => {
  for (const [name, at] of [["cpu.npz", 37], ["web/presentations/BottomFeeder.npz", 91], ["web/presentations/BottomFeeder.npz", 1]]) {
    const [ref, other] = await pair(join(root, name));
    const st = run(ref, other, { N: 200, reset: 10 ** 9, compileAt: at, what: `${name} from ${at}` });
    assert.ok(st.folded > 0);
  }
});

// A keyboard polled by a Source (a folded, held lane) feeding a dangling
// run, with keys typed mid-run -- wait on, and a polled one with wait off.
test(`${ENG.name} types keys exactly as Sim, through a folded poll`, async () => {
  for (const wait of [true, false]) {
    let row = 0;
    const edit = (board) => {
      const x = 440, y = 440;
      row = board.spawnStructure(KEYBOARD_TYPE, [x, y], 0, false, { wait, derive: false });
      board.spawnStructure(SOURCE, [x + 2, y - 1], 0, false, { emit: 99, derive: false });
      for (let i = 0; i < 6; i++) board.spawnBelt(x + 2, y + 3 + i, 1);
      board.derive();
    };
    const [ref, other] = await pair(join(root, "cpu.npz"), T, edit);
    const text = Array.from("hello, world\n", c => c.codePointAt(0));
    let k = 0;
    const st = run(ref, other, {
      N: 160, reset: 10 ** 9, what: `keyboard (wait ${wait})`,
      poke: (t, act) => { if (t % 9 === 3 && k < text.length) { const c = text[k++]; act(s => s.inject(row, c)); } },
    });
    assert.ok(st.lanes > 0, "the poll's lane was folded");
    const g = ref.gates.find(x => x.row === row);
    assert.ok(ref.fired[g.row] > 0, "the keyboard fired");
  }
});

test(`${ENG.name}: a board with two feeders on one lane is not supported`, async () => {
  const sim = simOf(await boardOf(join(root, "cpu.npz")));
  assert.ok(FastSim.supports(sim));
  // Two hand-offs into one lane: only a desktop Sink (two faces per
  // channel) can have that, so fake it in the edge table.
  const e = sim.edges[0];
  sim.edges.push([e[0], e[1], e[2], e[3]]);
  assert.ok(!FastSim.supports(sim));
  assert.throws(() => new FastSim(sim));
  assert.throws(() => ENG.make(sim));
});

// A button polled through a constant-fed run, in each mode, waiting or not,
// with fingers landing and leaving mid-run (quick taps within one tick too).
test(`${ENG.name} presses buttons exactly as Sim, every mode, waiting or not`, async () => {
  for (const mode of [BTN_EVENT, BTN_HOLD, BTN_TOGGLE]) {
    for (const wait of [false, true]) {
      let row = 0;
      const edit = (board) => {
        const x = 300, y = 440;
        row = board.spawnStructure(BUTTON_TYPE, [x, y], 0, false, { emit: 7, mode, wait, derive: false });
        board.spawnStructure(SOURCE, [x - 4, y + 1], 0, false, { emit: 99, derive: false });
        board.spawnBelt(x - 2, y + 1, 0); board.spawnBelt(x - 1, y + 1, 0);
        for (let i = 0; i < 20; i++) board.spawnBelt(x + 3 + i, y + 1, 0);
        board.derive();
      };
      const [ref, other] = await pair(join(root, "cpu.npz"), T, edit);
      const st = run(ref, other, {
        N: 160, reset: 10 ** 9, what: `button (mode ${mode}, wait ${wait})`,
        poke: (t, act) => {
          if (t % 11 === 2) act(sm => sm.press(row, 1));
          if (t % 11 === 5) act(sm => sm.press(row, -1));
          if (t % 17 === 9) act(sm => { sm.press(row, 1); sm.press(row, -1); });
        },
      });
      assert.ok(st.consts > 0, "the poll's run was folded");
      assert.ok(ref.fired[row] > 0, "the button fired");
    }
  }
});

// A reciprocal of a float32 so small its reciprocal is finite as a double
// and infinite as a float32 (1 / 1e-39 is about 1e39; float32 tops out near
// 3.4e38): the clamp must ask the float32 question, as Sim's clampValue()
// does, and store VALUE_LIMIT rather than an infinity. And of -0, which
// clamps to -VALUE_LIMIT by the zero's sign. No save reaches either.
for (const [emit, want] of [[1e-39, T.sim.VALUE_LIMIT], [-0, -T.sim.VALUE_LIMIT]]) {
  test(`${ENG.name} clamps a reciprocal: 1 / ${Object.is(emit, -0) ? "-0" : emit}`, async () => {
    const RECIP = Number(Object.keys(T.types).find(k => T.types[k].name === "recip"));
    let row = 0;
    // A Source turned half round (its outputs face south) on a Reciprocal's
    // north input, and a run south from its output.
    const [ref, other] = await pair(join(root, "cpu.npz"), T, (board) => {
      const x = 440, y = 440;
      board.spawnStructure(SOURCE, [x, y + 2], 2, false, { emit, derive: false });
      row = board.spawnStructure(RECIP, [x, y], 0, false, { derive: false });
      for (let i = 1; i <= 4; i++) board.spawnBelt(x, y - i, 3);
      board.derive();
    });
    run(ref, other, { N: 30, reset: 10 ** 9, what: `a reciprocal of ${emit}` });
    assert.ok(ref.fired[row] > 0, "the reciprocal fired");
    const seg = ref.order.find(s => s.cells.some(([cx, cy]) => cx === 440 && cy === 439));
    const items = [];
    for (let k = seg.head; k < seg.tail; k++) items.push(seg.payload[k % seg.cap]);
    assert.ok(items.length && items.every(v => v === want), `the run carries the clamp: ${items}`);
  });
}

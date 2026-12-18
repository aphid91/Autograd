// The web's Sim on one case, for viewer/tests/test_sim.py to hold the native
// tick to. Writes the case's board bundle to OUT, then one JSON line a tick:
// the presses and keys made before it, and a CRC of each part of the whole
// state after it.
//
//   node viewer/tests/reference.mjs '{"save": "cpu.npz", "ticks": 240}' OUT

import { readFileSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { Board } from "../../web/board.js";
import { Sim } from "../../web/sim.js";
import { installWebTypes } from "../../web/webtypes.js";
import { KEYBOARD_TYPE } from "../../web/keyboard.js";
import { BUTTON_TYPE } from "../../web/button.js";
import { packBoard } from "../../web/simbundle.js";
import { buildGraph, fillTokens } from "../../web/graph3d/graph.js";

const spec = JSON.parse(process.argv[2]), root = new URL("../../", import.meta.url);
let T = installWebTypes(JSON.parse(readFileSync(new URL("web/types.json", root), "utf8")));
if (spec.belts) {
  const [v, d] = spec.belts;
  T = { ...T, sim: { ...T.sim, SPEED: v * T.sim.UNIT, SPACING: d * T.sim.UNIT } };
}
const typeId = (name) => Number(Object.keys(T.types).find((k) => T.types[k].name === name));

// A Floor with nothing on its output, taking from cell (x, y) whatever moves
// into it along `dir`: without a consumer a rig's run fills and jams.
function drain(b, x, y, dir) {
  const id = typeId("floor");
  for (let d = 0; d < 4; d++) {
    const port = T.types[id].orient[`${d}0`].inputs.find(([, , face]) => face === (dir + 2) % 4);
    if (port) return b.spawnStructure(id, [x - port[0], y - port[1]], d, false, { derive: false });
  }
  throw new Error("no way round for a Floor");
}

// Small rigs for what no save does, built on an empty corner of the board.
const RIGS = {
  button(b, { mode, wait }) {
    const x = 300, y = 440;
    b.spawnStructure(BUTTON_TYPE, [x, y], 0, false, { emit: 7, mode, wait, derive: false });
    b.spawnStructure(typeId("source"), [x - 4, y + 1], 0, false, { emit: 99, derive: false });
    b.spawnBelt(x - 2, y + 1, 0); b.spawnBelt(x - 1, y + 1, 0);
    for (let i = 0; i < 5; i++) b.spawnBelt(x + 3 + i, y + 1, 0);
    drain(b, x + 8, y + 1, 0);
  },
  keyboard(b, { wait }) {
    const x = 440, y = 440;
    b.spawnStructure(KEYBOARD_TYPE, [x, y], 0, false, { wait, derive: false });
    b.spawnStructure(typeId("source"), [x + 2, y - 1], 0, false, { emit: 99, derive: false });
    for (let i = 0; i < 6; i++) b.spawnBelt(x + 2, y + 3 + i, 1);
    drain(b, x + 2, y + 9, 1);
  },
  reciprocal(b, { emit }) {
    const x = 440, y = 440;
    b.spawnStructure(typeId("source"), [x, y + 2], 2, false, { emit, derive: false });
    b.spawnStructure(typeId("recip"), [x, y], 0, false, { derive: false });
    for (let i = 1; i <= 4; i++) b.spawnBelt(x, y - i, 3);
  },
};

async function makeSim() {
  const f = readFileSync(new URL(spec.save, root));
  const board = await Board.fromNpz(T, f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength));
  if (spec.rig) { RIGS[spec.rig.name](board, { ...spec.rig, emit: spec.rig.emit === "-0" ? -0 : spec.rig.emit }); board.derive(); }
  const sim = new Sim(T, board);
  sim.truthOn = true;
  sim.sync();
  return sim;
}
const sim = await makeSim();
writeFileSync(process.argv[3], packBoard(await makeSim()));

// The Pixels' raw inputs, the latest to fire last.
const px = new Map();
sim.screen = { fire(row, v) { px.delete(row); px.set(row, v); }, clear() { px.clear(); } };

// A NaN's sign and payload are the machine's own business.
const floats = (a) => { for (let i = 0; i < a.length; i++) if (a[i] !== a[i]) a[i] = NaN; return a; };
const crc = (...arrays) => arrays.reduce((c, a) => crc32(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), c), 0);
const graph = buildGraph(sim), items = new Float32Array((graph.itemCap + 1) * 4);
const runs = sim.order, gates = sim.gates, E = sim.board.entities;
const buttons = gates.filter((g) => g.sim.button).map((g) => g.row);
const keyboards = gates.filter((g) => g.sim.keyboard).map((g) => g.row);
const total = runs.reduce((n, s) => n + s.cap, 0);

function digest() {
  const enter = new Float64Array(total), payload = new Float32Array(total), rows = new Float32Array(gates.length * 16);
  let at = 0;
  for (const s of runs) { enter.set(s.enter, at); payload.set(s.payload, at); at += s.cap; }
  gates.forEach((g, i) => { const o = g.row * sim.ST + sim.F_IN_VALUE; rows.set(E.subarray(o, o + 16), i * 16); });
  const b = buttons.flatMap((r) => { const s = sim.buttons.get(r); return s ? [s.ev, +s.on, s.held] : [0, 0, 0]; });
  const k = keyboards.flatMap((r) => { const q = sim.keys.get(r) || []; return [q.length, ...q]; });
  const p = [...px].flatMap(([r, v]) => [r, ...v]);
  return {
    runs: crc(Float64Array.from(runs.flatMap((s) => [s.head, s.tail, s.anchor, s.lastPush, s.lastPop, s.truth]))),
    rings: crc(enter, floats(payload)),
    gates: crc(floats(rows)),
    stamps: crc(Float64Array.from(gates.flatMap((g) => [sim.fired[g.row], sim.truth[g.row]]))),
    inputs: crc(Float64Array.from(b), Float64Array.from(k)),
    screen: crc(floats(Float64Array.from(p))),
    tokens: crc(floats(items.subarray(0, 4 * fillTokens(sim, graph, 0.375, items)))),
    stats: crc(Float64Array.from([sim.stats.pushed, sim.stats.popped, sim.stats.destroyed])),
  };
}

let seed = 7;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const pick = (a) => a[(rnd() * a.length) | 0];
const out = [];
// Not vacuous: what this case reached, for the test to ask about.
const seen = { pressed: 0, typed: 0, answered: 0, pixels: 0 };
for (let t = 0; t < spec.ticks; t++) {
  const poke = [];
  if (buttons.length) for (let i = 0; i < 3; i++) if (rnd() < 0.3) poke.push(["press", pick(buttons), rnd() < 0.6 ? 1 : -1]);
  // Now and then far more keys than the queue holds.
  if (keyboards.length && (t === 60 || rnd() < 0.3)) for (let i = t === 60 ? 300 : 1; i > 0; i--) poke.push(["inject", pick(keyboards), 32 + ((rnd() * 95) | 0)]);
  for (const p of poke) p.push(sim[p[0]](p[1], p[2]));
  sim.step();
  seen.pressed += poke.filter((p) => p[0] === "press").length;
  seen.typed += poke.filter((p) => p[0] === "inject").length;
  for (const r of [...buttons, ...keyboards]) if (sim.fired[r] === sim.tick) seen.answered++;
  out.push(JSON.stringify({ poke, crc: digest() }));
}
seen.pixels = px.size;
out.push(JSON.stringify({ seen, buttons: buttons.length, keyboards: keyboards.length }));
process.stdout.write(out.join("\n"));

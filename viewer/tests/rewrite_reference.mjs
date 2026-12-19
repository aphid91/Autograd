// The web's rewriting (web/graph3d/rewrite.js) on one board, for
// viewer/tests/test_rewrite.py to hold the viewer's to: its rules, its
// deadlock search, and runs resized on the fast tick. The tension readings
// are made up, from a seed.
//
//   node viewer/tests/rewrite_reference.mjs '{"save": "cpu.npz", ...}' OUT
//
// OUT gets the board's bundle; a JSON line a round, what was done and found,
// with a CRC of the tick's state, goes to stdout.

import { readFileSync, writeFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { Board } from "../../web/board.js";
import { Sim } from "../../web/sim.js";
import { FastSim } from "../../web/fastsim.js";
import { installWebTypes } from "../../web/webtypes.js";
import { blankBoard } from "../../web/compiler/onboard.js";
import { buildGraph } from "../../web/graph3d/graph.js";
import { Rewriter, presizeRings, resizeFast } from "../../web/graph3d/rewrite.js";
import { packBoard } from "../../web/simbundle.js";

const spec = JSON.parse(process.argv[2]), root = new URL("../../", import.meta.url);
const T = installWebTypes(JSON.parse(readFileSync(new URL("web/types.json", root), "utf8")));

// web/tests/graph3d_rewrite.test.mjs's ring: two Floors joined in a loop by
// two 5-tile runs. `packed`: six items on each and every lane and zone held,
// so that nothing can move. The bundle takes the board empty; the test fills
// it the same way.
function ring() {
  const board = blankBoard(T, 12, 10, 64);
  board.spawnStructure(10, [2, 2], 0, false);
  board.spawnStructure(10, [5, 5], 2, false);
  for (const [x, y, d] of [[4, 2, 0], [5, 2, 0], [6, 2, 1], [6, 3, 1], [6, 4, 1], [4, 5, 2], [3, 5, 2], [2, 5, 3], [2, 4, 3], [2, 3, 3]]) board.spawnBelt(x, y, d);
  board.derive?.();
  return board;
}
function pack(f) {
  let v = 1;
  for (let i = 0; i < 2; i++) {
    f.head[i] = 0; f.tail[i] = 6;
    for (let k = 0; k < 6; k++) { f.enter[f.base[i] + k] = f.tick - (5 - k); f.payload[f.base[i] + k] = v++; }
    f.anchor[i] = f.L[i];
    f.wake(i);
  }
  for (const g of [0, 1]) { f.setIn(g * 4, 100 + g); f.setOut(g * 4, 200 + g); }
}
async function makeSim() {
  if (spec.save === "ring") return new Sim(T, ring());
  const b = readFileSync(new URL(spec.save, root));
  return new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
}
writeFileSync(process.argv[3], packBoard(await makeSim()));
const sim = await makeSim(), graph = buildGraph(sim), capOf = (r) => graph.chains[graph.runChain[r]].cap;
presizeRings(sim, capOf);
const f = new FastSim(sim), rw = new Rewriter(graph, { ...spec.rules, capOf });
if (spec.save === "ring") pack(f);

let seed = 11;
const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const crc = (...arrays) => arrays.reduce((c, a) => crc32(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), c), 0);
const floats = (a) => { const b = a.slice(); for (let i = 0; i < b.length; i++) if (b[i] !== b[i]) b[i] = NaN; return b; };
// A run settles some rounds after it changed, as a splice takes its time.
const out = [], settling = [];
for (let round = 0; round < spec.rounds; round++) {
  for (let t = 0; t < spec.ticks; t++) f.step();
  const line = { did: [] };
  const apply = (changes) => {
    for (const c of changes) {
      const took = resizeFast(f, c.run, c.L);
      line.did.push([c.run, c.L, c.why, took]);
      if (took) { rw.busy(c.run); settling.push([round + 2, c.run]); }
    }
  };
  if (spec.ticks) apply(rw.observe(f));
  while (settling.length && settling[0][0] <= round) rw.settled(settling.shift()[1], round);
  if (round % 3 === 0) rw.setTension(Float32Array.from({ length: f.N }, () => Math.fround(rnd() * spec.spread - spec.slack)), round);
  apply(rw.drain(f, spec.drain, { playing: spec.ticks > 0 }));
  line.status = crc(Int32Array.from({ length: f.N }, (_, i) => rw.status(f, i, spec.ticks > 0)));
  line.deadlocks = rw.last && rw.last.map((d) => [d.gates, d.full]);
  line.crc = crc(f.L, f.head, f.tail, f.anchor, f.lim, f.ceilL, f.lastPush, f.lastPop, f.enter, floats(f.payload), floats(f.inV), f.inH, floats(f.outV), f.outH, f.fired);
  out.push(JSON.stringify(line));
}
out.push(JSON.stringify({ stats: rw.stats, spread: rw.tenseStats }));
process.stdout.write(out.join("\n"));

// The web's physics (web/graph3d/physics.js), run by Node on this machine's
// GPU, for viewer/tests/test_physics.py to hold the CUDA port to:
//
//   node viewer/tests/physics_reference.mjs '{"save": "cpu.npz", ...}' OUTDIR
//
// It writes the board's bundle and, around single substeps spread over the
// run, the whole state before and after. Needs the `webgpu` npm package
// (Dawn): `npm install` in viewer/tests.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { create, globals } from "webgpu";
import { Board } from "../../web/board.js";
import { Sim } from "../../web/sim.js";
import { installWebTypes } from "../../web/webtypes.js";
import { buildGraph, scatterPositions, setLength, beginFuse, cancelFuse, endFuse } from "../../web/graph3d/graph.js";
import { packBoard } from "../../web/simbundle.js";

Object.assign(globalThis, globals);
// With room in the contact hash for every contact. Its buckets hold 8, and
// which ones a fuller bucket drops is down to the GPU's timing: in a dense
// tangle the web's own step does not repeat itself.
const web3d = new URL("../../web/graph3d/", import.meta.url);
const source = readFileSync(new URL("physics.js", web3d), "utf8");
const roomy = source.replace("const SLOTS = 8;", "const SLOTS = 64;").replace('"./graph.js"', JSON.stringify(new URL("graph.js", web3d).href));
if (!roomy.includes("SLOTS = 64") || roomy.includes('"./')) throw new Error("physics.js is not as this expects");
const { Physics } = await import(`data:text/javascript;base64,${Buffer.from(roomy).toString("base64")}`);

const spec = JSON.parse(process.argv[2]), out = process.argv[3], root = new URL("../../", import.meta.url);
const T = installWebTypes(JSON.parse(readFileSync(new URL("web/types.json", root), "utf8")));
const f = readFileSync(new URL(spec.save, root));
const sim = new Sim(T, await Board.fromNpz(T, f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength)));
sim.sync();
writeFileSync(join(out, "board.gsim"), packBoard(sim));

const gpu = create([]), adapter = await gpu.requestAdapter();
const device = await adapter.requestDevice();
let failed = null;
device.addEventListener("uncapturederror", (e) => { failed ||= e.error.message; });
const graph = buildGraph(sim), phys = new Physics(device, graph);
Object.assign(phys.p, spec.params || {});
// Scattered, everything starts tangled: far more contacts, and real forces.
if (spec.scatter) {
  let s = 7;
  const p = scatterPositions(graph, () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32));
  phys.setLayout(p.beadXYZ, p.gateXYZ);
}

const h = 1 / (60 * Math.max(1, phys.p.substeps | 0));
async function steps(n) {
  while (n > 0) {
    const k = Math.min(n, 2 * phys.p.substeps), enc = device.createCommandEncoder();
    phys.owed = 0;
    if (phys.step(enc, k * h * 1.0001) !== k) throw new Error("not the steps asked for");
    device.queue.submit([enc.finish()]);
    n -= k;
  }
  await device.queue.onSubmittedWorkDone();
}
const STATE = { pos: "pos0", vel: "vel", gs: "gs0", gvel: "gvel", rest: "rest" };
async function dump(name) {
  for (const [k, b] of Object.entries(STATE)) writeFileSync(join(out, `${name}.${k}`), new Uint8Array(await phys.readBuffer(phys.b[b])));
}
for (const [k, b] of [["stat", "stat"], ["info", "info"], ["rest", "rest"]]) writeFileSync(join(out, k), new Uint8Array(await phys.readBuffer(phys.b[b])));

// What rewriting does to the physics (main.js applyRewrites(), finishSplices()):
// every rewritable chain, by turns, longer by one, longer by three, shorter,
// or left alone. `again`: the closing ones opened again, by a grow of two.
// `done`: those still closing merged. The test does the same.
const closing = new Set();
function rewrite(what) {
  const recs = [], touched = [];
  const grow = (ci, c, gain) => {
    const n0 = c.n;
    setLength(graph, ci, c.L + gain);
    const to = graph.beadNext[c.beadStart + c.n - 1];
    for (let k = n0; k < c.n; k++) recs.push({ bead: c.beadStart + k, from: c.beadStart + n0 - 1, to, j: k - n0, n: c.n - n0 });
    touched.push(ci);
  };
  graph.chains.forEach((c, ci) => {
    if (!c.rewritable) return;
    if (what === "start") {
      if (ci % 4 === 0) grow(ci, c, 1);
      else if (ci % 4 === 1) grow(ci, c, 3);
      else if (ci % 4 === 2 && beginFuse(graph, ci)) { phys.setRamp(c.beadStart + c.n - 2, 0.05); touched.push(ci); closing.add(ci); }
    } else if (closing.has(ci) && what === "again" && ci % 8 === 2) {
      cancelFuse(graph, ci);
      const y = c.beadStart + c.n - 2;
      phys.setRamp(y, graph.beadRest[y * 2 + 1]);
      grow(ci, c, 1);
      closing.delete(ci);
    } else if (closing.has(ci) && what === "done") {
      const z = c.beadStart + c.n - 1, y = z - 1;
      endFuse(graph, ci);
      recs.push({ merge: true, z, y, to: graph.beadNext[y] });
      touched.push(ci);
    }
  });
  if (touched.length) phys.relinked(recs, touched);
}

const marks = [];
let at = 0;
for (const t of spec.at) {
  await steps(t - at);
  // The spacing force is worked out every few substeps: have it due now.
  phys.spaceTick = 0;
  marks.push({ frame: phys.frame, time: phys.time });
  await dump(`${marks.length - 1}.before`);
  if (spec.rewrite) { await rewrite(spec.rewrite[marks.length - 1]); }
  await steps(1);
  await dump(`${marks.length - 1}.after`);
  if (spec.rewrite) {
    const enc = device.createCommandEncoder();
    phys.tension(enc);
    device.queue.submit([enc.finish()]);
    writeFileSync(join(out, `${marks.length - 1}.tension`), await phys.readTension());
    for (const k of ["info", "stat"]) writeFileSync(join(out, `${marks.length - 1}.${k}`), new Uint8Array(await phys.readBuffer(phys.b[k])));
  }
  at = t + 1;
}
if (spec.time) {
  await steps(16);
  const t0 = performance.now();
  await steps(160);
  marks.ms = (performance.now() - t0) / 160;
}
if (failed) throw new Error(failed);
console.log(JSON.stringify({ marks, ms: marks.ms }));
process.exit(0);

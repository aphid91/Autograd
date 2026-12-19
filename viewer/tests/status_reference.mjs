// The web's colours for one board (web/graph3d/status.js), for
// viewer/tests/test_status.py to hold the viewer's to. Writes the board's
// bundle and, for each moment and each set of view settings, every gate's
// and every chain's colour.
//
//   node viewer/tests/status_reference.mjs '{"save": "cpu.npz", "ticks": 60, ...}' OUTDIR

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Board } from "../../web/board.js";
import { Sim } from "../../web/sim.js";
import { FastSim } from "../../web/fastsim.js";
import { installWebTypes } from "../../web/webtypes.js";
import { buildGraph } from "../../web/graph3d/graph.js";
import { StatusColours, STATUS_COLOUR_DEFAULTS, VIEW_DEFAULTS } from "../../web/graph3d/status.js";
import { packBoard } from "../../web/simbundle.js";

const spec = JSON.parse(process.argv[2]), out = process.argv[3], root = new URL("../../", import.meta.url);
const T = installWebTypes(JSON.parse(readFileSync(new URL("web/types.json", root), "utf8")));
async function makeSim() {
  const b = readFileSync(new URL(spec.save, root));
  const sim = new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
  sim.truthOn = true;
  // Every kind of layer: hidden, inactive, part tinted, grey, and neither.
  sim.board.layers.list.forEach((l, i) => {
    l.visible = i % 7 !== 3; l.active = i % 5 !== 2;
    if (l.colour) { l.tint = [1, 0.4, 0, 0.75][i % 4]; if (i % 11 === 5) l.colour = "#808080"; }
  });
  return sim;
}
const prefs = spec.views.map((v) => ({ view: { ...VIEW_DEFAULTS, ...v }, colours: { ...STATUS_COLOUR_DEFAULTS, beltEmpty: "#123456" } }));
writeFileSync(join(out, "board.gsim"), packBoard(await makeSim(), "", prefs[0]));
const sim = await makeSim(), f = new FastSim(sim), graph = buildGraph(sim), status = new StatusColours(graph, sim.board);
const all = [], gates = new Float32Array(graph.gates.length * 4), chains = new Float32Array(graph.chains.length * 4);
for (const n of spec.steps) {
  for (let i = 0; i < n; i++) f.step();
  for (const p of prefs) for (const own of [false, true]) {
    status.fill(f, f.tick + spec.alpha, spec.rate, p, gates, chains, own);
    all.push(gates.slice(), chains.slice());
  }
}
writeFileSync(join(out, "colours.f4"), Buffer.concat(all.map((a) => Buffer.from(a.buffer))));

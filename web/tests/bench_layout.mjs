// The compiler's layout, measured: area, belts, tunnels and time for every
// editor example and every program in compiler/bench.js. Not a test: run by
// hand to justify a change to layout.js. Every layout is also held to the
// layout-vs-schematic check, so a variant that wins by breaking the circuit
// fails here rather than reading as an improvement.
//
//   node web/tests/bench_layout.mjs [OPTS_JSON] [--only SUBSTR] [--seeds N] [--avg N] [--rows]
//   node web/tests/bench_layout.mjs --effort
//
// --effort times compile() (lowering and layout) at every setting in
// compiler/effort.js, over the same programs, and prints each one's 80th
// percentile: the numbers effort.js shows in the editor. Run it on a quiet
// machine -- it is a timing.
//
// OPTS_JSON is passed to layout() (e.g. '{"annealRounds":200}'). --seeds N
// lays each program out N times (seed 0..N-1) and keeps the one with the
// lowest layoutScore() (run length + the area weight per cell), reporting
// the total time. --avg N lays each out with
// seeds 0..N-1 and reports the mean: the seed alone moves the totals by 20%
// (mostly a routing failure sending a program up the scale ladder), so
// compare variants with --avg, never one run. --rows prints a line per
// program as well as the totals; `scales` counts the layouts that routed at
// each spacing.
//
// Columns: area (w x h after the squeeze), belts (surface belt cells), tun
// (underground pairs), len (run length: every routed path, buried tiles
// included -- latency, since an item moves a tile a tick), score
// (layoutScore(): len + the area weight per cell, opts.weights.cell), ms.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { installWebTypes } from "../webtypes.js";
import { parse } from "../compiler/parse.js";
import { lower } from "../compiler/lower.js";
import { layout, runLength, layoutScore } from "../compiler/layout.js";
import { placeOnBoard, lvs } from "../compiler/onboard.js";
import { EXAMPLES } from "../compiler/examples.js";
import { BENCH } from "../compiler/bench.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v; };
const only = flag("--only");
const seeds = Number(flag("--seeds") || 1);
const avg = Number(flag("--avg") || 0);
const seed0 = Number(flag("--seed0") || 0);   // the first seed: run another set of seeds
const rows = args.includes("--rows");
const opts = JSON.parse(args.find(a => a.startsWith("{")) || "{}");

if (args.includes("--effort")) {
  const { EFFORTS } = await import("../compiler/effort.js");
  const { compile } = await import("../compiler/compile.js");
  const programs = [...EXAMPLES, ...BENCH].filter(p => !only || p.name.includes(only));
  const q = (ms, f) => { const s = [...ms].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(f * s.length) - 1)]; };
  for (const e of EFFORTS) {
    // As the editor compiles: blocks on, dense up to 8 machines, this
    // effort's tries, orders and dense restarts -- cold (an empty cache),
    // then warm (the cache the cold pass filled).
    const cache = new Map();
    const o = { layout: { tries: e.tries }, orders: e.orders, netlists: e.netlists ?? 1, denseRestarts: e.dense, denseMax: 8, blocks: true, cache };
    const cold = [], warm = [];
    let score = 0;
    for (const p of programs) { const t0 = performance.now(); const out = compile(T, p.text, o); cold.push(performance.now() - t0); score += layoutScore(out.lay); }
    for (const p of programs) { const t0 = performance.now(); compile(T, p.text, o); warm.push(performance.now() - t0); }
    console.log(`${e.key.padEnd(9)} tries ${String(e.tries).padStart(2)}  cold p50 ${q(cold, 0.5).toFixed(0)} p80 ${q(cold, 0.8).toFixed(0)} max ${q(cold, 1).toFixed(0)} ms | warm p50 ${q(warm, 0.5).toFixed(0)} p80 ${q(warm, 0.8).toFixed(0)} max ${q(warm, 1).toFixed(0)} ms | score ${score.toFixed(0)} (${programs.length} programs)`);
  }
  process.exit(0);
}

function measure(lay) {
  const e = lay.entries;
  return { area: lay.w * lay.h, w: lay.w, h: lay.h, belts: e.filter(x => x.type === "belt").length,
    tun: e.filter(x => x.type === "under").length / 2, len: runLength(lay), score: layoutScore(lay, opts) };
}
const score = (m) => m.score;

const programs = [...EXAMPLES, ...BENCH].filter(p => !only || p.name.includes(only));
const tot = { area: 0, belts: 0, tun: 0, len: 0, score: 0, ms: 0 };
const scales = {};
let failed = 0;
for (const p of programs) {
  const net = lower(T, parse(p.text));
  let best = null, ms = 0;
  const runs = avg || seeds, sum = { area: 0, belts: 0, tun: 0, len: 0, score: 0 };
  let n = 0;
  for (let s = 0; s < runs; s++) {
    const t0 = performance.now();
    let lay;
    try { lay = layout(T, net, { ...opts, ...(s + seed0 ? { seed: s + seed0 } : {}) }); }
    catch (e) { console.log(`${p.name}: ${e.message}`); failed++; continue; }
    ms += performance.now() - t0;
    const bad = lvs(T, net, lay, placeOnBoard(T, lay));
    if (bad.length) { console.log(`${p.name} (seed ${s}): LVS ${bad.slice(0, 3).join("; ")}`); failed++; continue; }
    scales[lay.scale] = (scales[lay.scale] || 0) + 1;
    const m = measure(lay);
    for (const k in sum) sum[k] += m[k];
    n++;
    if (!best || score(m) < score(best)) best = m;
  }
  if (avg && n) best = { ...best, ...Object.fromEntries(Object.entries(sum).map(([k, v]) => [k, Math.round(v / n)])), w: "~", h: "~" };
  if (avg) ms /= Math.max(1, n);
  if (!best) continue;
  for (const k of ["area", "belts", "tun", "len", "score"]) tot[k] += best[k];
  tot.ms += ms;
  if (rows) console.log(`${p.name.padEnd(28)} ${`${best.w}x${best.h}`.padStart(8)} area ${String(best.area).padStart(6)} belts ${String(best.belts).padStart(5)} tun ${String(best.tun).padStart(4)} len ${String(best.len).padStart(5)} ${ms.toFixed(0).padStart(6)} ms`);
}
console.log(`${JSON.stringify(opts)} ${programs.length} programs${avg ? ` (mean of ${avg} seeds)` : seeds > 1 ? ` (best of ${seeds})` : ""}  area ${tot.area}  belts ${tot.belts}  tun ${tot.tun}  len ${tot.len}  score ${Math.round(tot.score)}  ${(tot.ms / 1000).toFixed(1)} s  scales ${JSON.stringify(scales)}${failed ? `  FAILED ${failed}` : ""}`);
if (failed) process.exitCode = 1;

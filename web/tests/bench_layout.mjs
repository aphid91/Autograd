// The compiler's layout, measured: area, belts, tunnels and time for every
// editor example and every program in compiler/bench.js. Not a test: run by
// hand to justify a change to layout.js. Every layout is also held to the
// layout-vs-schematic check, so a variant that wins by breaking the circuit
// fails here rather than reading as an improvement.
//
//   node web/tests/bench_layout.mjs [OPTS_JSON] [--only SUBSTR] [--seeds N] [--avg N] [--rows]
//
// OPTS_JSON is passed to layout() (e.g. '{"annealRounds":200}'). --seeds N
// lays each program out N times (seed 0..N-1) and keeps the one with the
// fewest belts + area/4, reporting the total time. --avg N lays each out with
// seeds 0..N-1 and reports the mean: the seed alone moves the totals by 20%
// (mostly a routing failure sending a program up the scale ladder), so
// compare variants with --avg, never one run. --rows prints a line per
// program as well as the totals; `scales` counts the layouts that routed at
// each spacing.
//
// Columns: area (w x h after the squeeze), belts (surface belt cells), tun
// (underground pairs), len (every routed path's length, buried tiles
// included: the belt a run would be with no tunnels), ms.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { installWebTypes } from "../webtypes.js";
import { parse } from "../compiler/parse.js";
import { lower } from "../compiler/lower.js";
import { layout } from "../compiler/layout.js";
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
const rows = args.includes("--rows");
const opts = JSON.parse(args.find(a => a.startsWith("{")) || "{}");

export function measure(lay) {
  const e = lay.entries;
  const belts = e.filter(x => x.type === "belt").length;
  const unders = e.filter(x => x.type === "under");
  let buried = 0;
  for (const u of unders) if (u.exit) { const p = e[u.partner]; buried += Math.abs(u.dx - p.dx) + Math.abs(u.dy - p.dy) - 1; }
  return { area: lay.w * lay.h, w: lay.w, h: lay.h, belts, tun: unders.length / 2, len: belts + unders.length + buried };
}
const score = (m) => m.belts + m.area / 4;

const programs = [...EXAMPLES, ...BENCH].filter(p => !only || p.name.includes(only));
const tot = { area: 0, belts: 0, tun: 0, len: 0, ms: 0 };
const scales = {};
let failed = 0;
for (const p of programs) {
  const net = lower(T, parse(p.text));
  let best = null, ms = 0;
  const runs = avg || seeds, sum = { area: 0, belts: 0, tun: 0, len: 0 };
  let n = 0;
  for (let s = 0; s < runs; s++) {
    const t0 = performance.now();
    let lay;
    try { lay = layout(T, net, { ...opts, ...(s ? { seed: s } : {}) }); }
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
  for (const k of ["area", "belts", "tun", "len"]) tot[k] += best[k];
  tot.ms += ms;
  if (rows) console.log(`${p.name.padEnd(28)} ${`${best.w}x${best.h}`.padStart(8)} area ${String(best.area).padStart(6)} belts ${String(best.belts).padStart(5)} tun ${String(best.tun).padStart(4)} len ${String(best.len).padStart(5)} ${ms.toFixed(0).padStart(6)} ms`);
}
console.log(`${JSON.stringify(opts)} ${programs.length} programs${avg ? ` (mean of ${avg} seeds)` : seeds > 1 ? ` (best of ${seeds})` : ""}  area ${tot.area}  belts ${tot.belts}  tun ${tot.tun}  len ${tot.len}  ${(tot.ms / 1000).toFixed(1)} s  scales ${JSON.stringify(scales)}${failed ? `  FAILED ${failed}` : ""}`);
if (failed) process.exitCode = 1;

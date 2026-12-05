// Ticks per second, Sim (wake list) against FastSim (folded and not), on
// a save. Not a test: run by hand.
//
//   node web/tests/bench_fastsim.mjs SAVE.npz [TICKS]

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { WasmSim, loadWasm } from "../wasmsim.js";
import { installWebTypes } from "../webtypes.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const [path, ticksArg] = process.argv.slice(2);
const N = Number(ticksArg || 100000);
const bytes = readFileSync(path);
const fresh = async () => new Sim(T, await Board.fromNpz(T, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));

// `per`: ticks a call of `stepper` runs.
function time(label, stepper, per = 1) {
  for (let i = 0; i < 2000 / per; i++) stepper();
  let best = Infinity;
  for (let r = 0; r < 3; r++) {
    const t0 = performance.now();
    for (let i = 0; i < N / per; i++) stepper();
    best = Math.min(best, performance.now() - t0);
  }
  console.log(`${label.padEnd(16)} ${(best / N * 1000).toFixed(3)} µs/tick  ${Math.round(N / best * 1000).toLocaleString()} tps`);
}

const s = await fresh();
time("Sim", () => s.step());
const f = new FastSim(await fresh());
time("FastSim", () => f.step());
const u = new FastSim(await fresh(), { fold: false });
time("FastSim no fold", () => u.step());
await loadWasm(readFileSync(join(here, "..", "fastsim.wasm")));
const w = WasmSim.createSync(await fresh());
time("WasmSim step", () => w.step());
const r = WasmSim.createSync(await fresh());
time("WasmSim run(32)", () => r.run(32), 32);
console.log(`folded ${f.srcs.length} Sources; items in flight: Sim ${s.liveItems()}, FastSim ${f.liveItems()}`);

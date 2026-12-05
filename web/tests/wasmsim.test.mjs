// WasmSim (wasmsim.js, wasm/fastsim.c) held to Sim exactly as FastSim is:
// every check in fastsim.test.mjs, run again with the WebAssembly step. And
// the committed fastsim.wasm is what tools/build_wasm.sh makes of the
// source, where clang is here to say so.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WasmSim, loadWasm } from "../wasmsim.js";

const here = dirname(fileURLToPath(import.meta.url));
const web = join(here, "..");
await loadWasm(readFileSync(join(web, "fastsim.wasm")));
globalThis.FAST_ENGINE = { name: "WasmSim", make: (sim, opts) => WasmSim.createSync(sim, opts) };
await import("./fastsim.test.mjs?wasm");
// The audio tap's hooks, the worker and the bakes with the WebAssembly step:
// chunk.test.mjs's rig takes the engine above, and SimHost and bakeAudio()
// pick WasmSim themselves now the module is loaded.
await import("./chunk.test.mjs?wasm");
await import("./fastworker.test.mjs?wasm");
await import("./bake.test.mjs?wasm");

let clang = false;
try { execFileSync("clang", ["--version"], { stdio: "ignore" }); clang = true; } catch { /* no compiler here */ }
test("the committed fastsim.wasm is built from wasm/fastsim.c", { skip: !clang && "no clang" }, () => {
  const out = join(mkdtempSync(join(tmpdir(), "wasm-")), "fastsim.wasm");
  execFileSync("bash", [join(web, "..", "tools", "build_wasm.sh"), out]);
  assert.ok(existsSync(out));
  assert.ok(Buffer.compare(readFileSync(out), readFileSync(join(web, "fastsim.wasm"))) === 0,
            "fastsim.wasm is stale: run tools/build_wasm.sh and commit it");
});

// Not vacuous: with the module loaded, the worker and a bake really do tick
// in WebAssembly (and the suites above ran on it).
test("the worker and a bake pick WasmSim when the module is loaded", async () => {
  const { Board } = await import("../board.js");
  const { Sim } = await import("../sim.js");
  const { SimHost, boardMessage } = await import("../simhost.js");
  const { fastOf } = await import("../audio-bake.js");
  const { installWebTypes } = await import("../webtypes.js");
  const T = installWebTypes(JSON.parse(readFileSync(join(web, "types.json"), "utf8")));
  const b = readFileSync(join(web, "..", "cpu.npz"));
  const sim = new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
  const host = new SimHost(T, () => {});
  host.message(structuredClone({ ...boardMessage(sim, sim.lastAlloc, true), transfer: undefined, epoch: 1 }));
  assert.ok(host.fast instanceof WasmSim, "the worker's tick");
  host.message({ type: "wasm", on: false });
  assert.ok(host.fast && !(host.fast instanceof WasmSim), "Debug > wasm tick off: the JS one");
  assert.ok((await fastOf(sim.clone())) instanceof WasmSim, "a bake's tick");
});

// Graph3D's shared colours (graph3d/status.js) against the editor's rules.
//
// The editor's gateStatus() / beltStatus() live in its main.js, which
// cannot be imported here, so the reference below is those functions
// written against a Sim -- asking the Sim's own authorities
// (inputsReady(), restTick(), its fire stamps and truth bits) exactly as
// main.js does. status.js reads a FastSim's arrays instead, reconstructing
// what the Sim would hold. Two timelines on one board -- a Sim, and a
// FastSim compiled from a twin -- must colour every gate and every run the
// same, tick after tick, at several sub-tick times and view settings.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { installWebTypes } from "../webtypes.js";
import { buildGraph } from "../graph3d/graph.js";
import { StatusColours, readEditorPrefs, STATUS_COLOUR_DEFAULTS, VIEW_DEFAULTS, EDITOR_PREFS_KEY } from "../graph3d/status.js";
import { hexRgb, mix } from "../layers.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const SAVES = [join(here, "..", "..", "cpu.npz"), join(here, "..", "saves", "List processing.npz"), join(here, "..", "saves", "GameOfLife_SLOW.npz")].filter(existsSync);
async function load(path) {
  const b = readFileSync(path);
  return new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
}

// --- the reference: main.js's rules over a Sim -------------------------------------
// Its own copies of main.js's constants and glow functions -- importing
// status.js's would compare the port against itself (mutation-tested: the
// afterglow hold changed in status.js passed while these were imported).
const AFTERGLOW_HOLD = 2, HEAT_LEVELS = 16, GLOW_REF_LENGTH = 10;
const GATE_RUNNING = 0, GATE_STARVED = 1, GATE_BLOCKED = 2, BELT_EMPTY = 0, BELT_STALLED = 1;
function heatLevel(end, at, fadeTicks) {
  const since = at - end;
  if (since < AFTERGLOW_HOLD) return HEAT_LEVELS;
  if (!(fadeTicks > 0)) return 0;
  return Math.max(0, Math.round(HEAT_LEVELS * (1 - (since - AFTERGLOW_HOLD) / fadeTicks)));
}
const glowTicks = (view, rate) => (view.statusGlowTime ? (view.statusGlowS || 0) * rate : (view.statusGlow || 0));
const INTERACTIVE = new Set(["Keyboard", "Button"]);
function refPalette(c) {
  const ramp = (cool, hot) => Array.from({ length: HEAT_LEVELS + 1 }, (_, l) => mix(cool, hot, l / HEAT_LEVELS));
  const h = (k) => hexRgb(c[k]);
  const gateOf = (run) => [ramp(run, run), ramp(h("gateStarved"), run), ramp(h("gateBlocked"), run)];
  const beltOf = (moving) => [ramp(h("beltEmpty"), moving), ramp(h("beltStalled"), moving)];
  return { gate: gateOf(h("gateRunning")), gateF: gateOf(h("gateRunningF")), belt: beltOf(h("beltMoving")), beltF: beltOf(h("beltMovingF")) };
}
function refGate(s, g, view, pal, at, rate) {
  if (!view.keysStatus && INTERACTIVE.has(g.td.class)) return null;
  const blocked = g.drains.some(ch => s.outHeld(g.row, ch));
  const starved = (g.sim.n_in > 0 || g.sim.keyboard) && !s.inputsReady(g);
  const st = blocked ? GATE_BLOCKED : starved ? GATE_STARVED : GATE_RUNNING;
  return (view.truthiness && !s.truth[g.row] ? pal.gateF : pal.gate)[st][st === GATE_RUNNING ? HEAT_LEVELS : heatLevel(s.fired[g.row], at, glowTicks(view, rate))];
}
function refRunEnd(s, seg, whole) {
  let end = whole ? Math.max(seg.lastPush, seg.lastPop) : seg.lastPop;
  if (seg.head !== seg.tail) end = Math.max(end, s.restTick(seg, whole ? seg.tail - 1 : seg.head));
  return end;
}
function refBelt(s, seg, view, pal, at, rate) {
  const fade = glowTicks(view, rate), slug = view.statusSluggish || 0;
  const f = slug ? fade * (seg.length / GLOW_REF_LENGTH) ** slug : fade;
  return (view.truthiness && !seg.truth ? pal.beltF : pal.belt)[seg.head === seg.tail ? BELT_EMPTY : BELT_STALLED][heatLevel(refRunEnd(s, seg, view.beltActive !== false), at, f)];
}

const close = (a, b) => Math.abs(a - b) < 1e-5;

for (const path of SAVES) {
  const name = path.split("/").pop();
  test(`${name}: gates and runs coloured as the editor colours them`, async () => {
    const a = await load(path), b = await load(path);
    a.truthOn = true; b.truthOn = true;
    const graph = buildGraph(a);
    const f = new FastSim(b);
    const sc = new StatusColours(graph, b.board);
    const gates = new Float32Array(graph.gates.length * 4), chains = new Float32Array(graph.chains.length * 4);
    const VIEWS = [
      { ...VIEW_DEFAULTS },
      { ...VIEW_DEFAULTS, truthiness: true, statusGlow: 40 },
      { ...VIEW_DEFAULTS, beltActive: false, statusSluggish: 1.3, statusGlowTime: true, statusGlowS: 0.25 },
      { ...VIEW_DEFAULTS, keysStatus: true, statusGlow: 0 },
    ];
    const seen = { [GATE_RUNNING]: 0, [GATE_STARVED]: 0, [GATE_BLOCKED]: 0, hot: 0, warm: 0, stalled: 0 };
    for (let t = 0; t < 160; t++) {
      a.step(); f.step();
      if (t % 5) continue;
      for (const view of VIEWS) {
        const prefs = { view, colours: STATUS_COLOUR_DEFAULTS }, pal = refPalette(STATUS_COLOUR_DEFAULTS);
        for (const alpha of [0, 0.5]) {
          const at = a.tick + alpha, rate = 240;
          sc.fill(f, at, rate, prefs, gates, chains);
          a.gates.forEach((g, gi) => {
            const want = refGate(a, g, view, pal, at, rate);
            if (!want) return;
            const got = [gates[gi * 4], gates[gi * 4 + 1], gates[gi * 4 + 2]];
            assert.ok(got.every((v, k) => close(v, want[k])), `tick ${t} gate ${gi} (${g.td.name}) view ${JSON.stringify(view)}: ${got} vs ${want}`);
            const blocked = g.drains.some(ch => a.outHeld(g.row, ch));
            seen[blocked ? GATE_BLOCKED : (g.sim.n_in > 0 && !a.inputsReady(g)) ? GATE_STARVED : GATE_RUNNING]++;
          });
          a.order.forEach((seg, i) => {
            const want = refBelt(a, seg, view, pal, at, rate), ci = graph.runChain[i];
            const got = [chains[ci * 4], chains[ci * 4 + 1], chains[ci * 4 + 2]];
            assert.ok(got.every((v, k) => close(v, want[k])), `tick ${t} run ${i} view ${JSON.stringify(view)}: ${got} vs ${want}`);
            const e = refRunEnd(a, seg, true);
            if (at - e < 2) seen.hot++; else if (at - e < 40) seen.warm++;
            if (seg.head !== seg.tail) seen.stalled++;
          });
        }
      }
    }
    // Not vacuous: every resting state, and every stage of a glow, occurred.
    for (const [k, n] of Object.entries(seen)) assert.ok(n > 0, `never saw ${k}: ${JSON.stringify(seen)}`);
  });
}

test("the colour defaults are the editor's", () => {
  const src = readFileSync(join(here, "..", "panel.js"), "utf8");
  const block = src.slice(src.indexOf("export const STATUS_COLOUR_DEFAULTS"), src.indexOf("};", src.indexOf("export const STATUS_COLOUR_DEFAULTS")));
  const found = Object.fromEntries([...block.matchAll(/(\w+): "(#[0-9a-f]{6})"/gi)].map(m => [m[1], m[2]]));
  assert.deepEqual(found, STATUS_COLOUR_DEFAULTS);
  // ...and the view defaults read here are the editor's too.
  const viewLine = src.slice(src.indexOf("this.view = {"), src.indexOf("...LAYER_STATUS_DEFAULTS", src.indexOf("this.view = {")));
  for (const k of Object.keys(VIEW_DEFAULTS)) {
    const m = viewLine.match(new RegExp(`\\b${k}: ([^,]+),`));
    if (m) assert.equal(String(VIEW_DEFAULTS[k]), m[1].trim(), k);
  }
});

test("readEditorPrefs: known keys of the right type, defaults for the rest", () => {
  const store = (v) => ({ getItem: (k) => (k === EDITOR_PREFS_KEY ? v : null) });
  assert.deepEqual(readEditorPrefs(store(null)), { view: VIEW_DEFAULTS, colours: STATUS_COLOUR_DEFAULTS });
  assert.deepEqual(readEditorPrefs(store("not json")), { view: VIEW_DEFAULTS, colours: STATUS_COLOUR_DEFAULTS });
  const p = readEditorPrefs(store(JSON.stringify({
    view: { truthiness: true, statusGlow: 40, gateStatus: "yes", grid: true },
    colours: { gateRunning: "#112233", beltEmpty: "red", junk: "#000000" },
  })));
  assert.equal(p.view.truthiness, true);
  assert.equal(p.view.statusGlow, 40);
  assert.equal(p.view.gateStatus, true, "a wrong type is ignored");
  assert.equal(p.view.grid, undefined, "an unknown key is not taken");
  assert.equal(p.colours.gateRunning, "#112233");
  assert.equal(p.colours.beltEmpty, STATUS_COLOUR_DEFAULTS.beltEmpty, "not a #rrggbb");
  assert.equal(p.colours.junk, undefined);
});

test("layer tints blend over status colours, with the hue override", async () => {
  const sim = await load(SAVES[0]);
  const graph = buildGraph(sim), f = new FastSim(sim);
  for (let t = 0; t < 20; t++) f.step();
  const t = sim.board.layers;
  // Two layers, every gate on the second.
  t.list.push({ id: 7, name: "red", colour: "#ff0000", tint: 1, visible: true, active: true });
  for (const g of graph.gates) sim.board.setField(g.row, 27, 7);
  const sc = new StatusColours(graph, sim.board);
  const gates = new Float32Array(graph.gates.length * 4), chains = new Float32Array(graph.chains.length * 4);
  const view = { ...VIEW_DEFAULTS, layers: true };
  sc.fill(f, f.tick, 30, { view, colours: STATUS_COLOUR_DEFAULTS }, gates, chains);
  for (let g = 0; g < graph.gates.length; g++) {
    if (["Keyboard", "Button"].includes(graph.gates[g].cls)) continue;
    assert.deepEqual([gates[g * 4], gates[g * 4 + 1], gates[g * 4 + 2]], [1, 0, 0], "tint 1: the layer's colour");
  }
  sc.fill(f, f.tick, 30, { view: { ...view, layerHue: true }, colours: STATUS_COLOUR_DEFAULTS }, gates, chains);
  let reds = 0;
  for (let g = 0; g < graph.gates.length; g++) if (gates[g * 4] > gates[g * 4 + 1] && gates[g * 4] > gates[g * 4 + 2]) reds++;
  assert.ok(reds > graph.gates.length / 2, "hue-locked to red");
  sc.fill(f, f.tick, 30, { view: { ...view, layers: false }, colours: STATUS_COLOUR_DEFAULTS }, gates, chains);
  assert.ok(!(gates[0] === 1 && gates[1] === 0 && gates[2] === 0), "View > layers off: no tint");
});

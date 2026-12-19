// Graph3D's colours, shared with the editor (see web/graph3d.md, "Shared
// view settings"). Pure: no DOM, no GPU, so Node tests it.
//
//   readEditorPrefs(storage)       the editor's view settings and colours
//   new StatusColours(graph, board) per gate and per chain, per frame
//
// The rules are the editor's (main.js gateStatus(), beltStatus(),
// statusPalette(), runEnd(), layerView()), ported to read the fast tick's
// arrays instead of a Sim: a gate rests running, starved or blocked and
// glows from that toward the running colour after it fires; a run rests
// empty or stalled and glows toward moving after it acts; truthiness
// swaps the hot colour for its falsy one; a layer's tint blends over all of
// it. What the editor does with the colours on screen -- hiding, washing
// out inactive layers, labels -- is not ported.

import { hexRgb, mix, hueLock, rgbToHsv, liftValue, isVisible, isActive } from "../layers.js";

// The editor's colour defaults (panel.js STATUS_COLOUR_DEFAULTS), copied
// rather than imported: panel.js pulls in the whole editor and Tweakpane.
// tests/graph3d_status.test.mjs reads panel.js's source and fails if these
// drift.
export const STATUS_COLOUR_DEFAULTS = {
  gateRunning: "#45a854", gateStarved: "#c7423d", gateBlocked: "#dbb82e",
  beltMoving: "#50a05c", beltEmpty: "#b04842", beltStalled: "#d6b43a",
  gateRunningF: "#4a7fd4", beltMovingF: "#4f86c9",
};
// The view keys read, with the editor's defaults (panel.js this.view).
export const VIEW_DEFAULTS = {
  gateStatus: true, beltStatus: true, beltActive: true,
  statusGlow: 15, statusGlowTime: false, statusGlowS: 0.5, statusSluggish: 0,
  truthiness: false, keysStatus: false,
  layers: false, layerHue: false, layerSoloMin: 0,
};
export const EDITOR_PREFS_KEY = "gates.web.pane.v1";

// The editor's settings, as it stores them (panel.js loadPrefs()): known
// keys only, of the type expected, defaults for the rest. Read-only: the
// editor owns them.
export function readEditorPrefs(storage = globalThis.localStorage) {
  let p = {};
  try { p = JSON.parse(storage?.getItem(EDITOR_PREFS_KEY) || "null") || {}; } catch { p = {}; }
  return pickEditorPrefs(p);
}
// The same from any { view, colours }: the desktop viewer's bundle is made
// with the editor's live ones (simbundle.js).
export function pickEditorPrefs(p) {
  const view = { ...VIEW_DEFAULTS };
  for (const k of Object.keys(VIEW_DEFAULTS)) if (p.view && typeof p.view[k] === typeof VIEW_DEFAULTS[k]) view[k] = p.view[k];
  const colours = { ...STATUS_COLOUR_DEFAULTS };
  for (const k of Object.keys(colours)) if (/^#[0-9a-f]{6}$/i.test(p.colours?.[k] ?? "")) colours[k] = p.colours[k];
  return { view, colours };
}

export const AFTERGLOW_HOLD = 2, HEAT_LEVELS = 16, GLOW_REF_LENGTH = 10;
export const GATE_RUNNING = 0, GATE_STARVED = 1, GATE_BLOCKED = 2;
export const BELT_EMPTY = 0, BELT_STALLED = 1;
const INTERACTIVE = new Set(["Keyboard", "Button"]);
const K_BUTTON = 2, K_KEYBOARD = 3;   // fastsim.js's gate kinds

// main.js heatLevel(): 0..HEAT_LEVELS from the tick it last acted.
export function heatLevel(end, at, fadeTicks) {
  const since = at - end;
  if (since < AFTERGLOW_HOLD) return HEAT_LEVELS;
  if (!(fadeTicks > 0)) return 0;
  return Math.max(0, Math.round(HEAT_LEVELS * (1 - (since - AFTERGLOW_HOLD) / fadeTicks)));
}
// main.js glowTicks().
export const glowTicks = (view, rate) => (view.statusGlowTime ? (view.statusGlowS || 0) * rate : (view.statusGlow || 0));

// A gate's resting state from its channel block (16 floats as the entity
// row holds it: in values, in held, out values, out held), as main.js
// gateStateOf() asks Sim.inputsReady().
export function gateState(f, g, blk) {
  const drains = f.drains[g], nIn = f.nIn[g], kind = f.kind[g];
  for (let c = 0; c < 4; c++) if ((drains >> c & 1) && blk[12 + c] > 0) return GATE_BLOCKED;
  if (nIn === 0 && kind !== K_KEYBOARD) return GATE_RUNNING;
  let fed = 0;
  for (let c = 0; c < nIn; c++) if (blk[4 + c] > 0) fed++;
  const rule = f.rule[g];
  let ready = rule === 0 ? fed === nIn : fed > 0;
  if (ready && rule === 2) {
    const ctl = f.sel[g * 3];
    ready = blk[4 + ctl] > 0 && blk[4 + (blk[ctl] > 0 ? f.sel[g * 3 + 1] : f.sel[g * 3 + 2])] > 0;
  }
  if (ready && kind >= K_BUTTON && f.waits[g]) {
    ready = kind === K_KEYBOARD ? (f.keys.get(f.gRow[g])?.length > 0) : f.buttonOn(g);
  }
  return ready ? GATE_RUNNING : GATE_STARVED;
}

// main.js runEnd(), with Sim.restTick() over the fast tick's arrays: the
// tick a run last acted -- a push or pop, or an item still closing up (with
// "stalled but moving: green" off, only a pop or the head on its way).
export function runEnd(f, i, whole) {
  let end = whole ? Math.max(f.lastPush[i], f.lastPop[i]) : f.lastPop[i];
  const head = f.head[i], tail = f.tail[i];
  if (head !== tail) {
    const k = whole ? tail - 1 : head, L = f.L[i], v = f.v, d = f.d;
    const P = Math.max(0, L - (k - head) * d);
    const unblocked = f.enter[f.base[i] + (k & f.mask[i])] + Math.ceil(P / v) + 1;
    const anchor = f.lastPop[i] + Math.ceil(Math.min(d, L) / v);
    end = Math.max(end, Math.max(unblocked, anchor));
  }
  return end;
}

export class StatusColours {
  // `board`: for the layer table and each row's layer.
  constructor(graph, board) {
    this.graph = graph;
    this.board = board;
    this.blk = new Float32Array(16);
    this.gateLayer = Int32Array.from(graph.gates, g => board.layerOf(g.row));
    this.chainLayer = Int32Array.from(graph.chains, c => (c.row ? board.layerOf(c.row) : -1));
    this.pal = null;
  }

  palette(colours) {
    const key = JSON.stringify(colours);
    if (this.pal?.key === key) return this.pal;
    const h = (k) => hexRgb(colours[k]);
    const ramp = (cool, hot) => Array.from({ length: HEAT_LEVELS + 1 }, (_, l) => mix(cool, hot, l / HEAT_LEVELS));
    const gateOf = (run) => [ramp(run, run), ramp(h("gateStarved"), run), ramp(h("gateBlocked"), run)];
    const beltOf = (moving) => [ramp(h("beltEmpty"), moving), ramp(h("beltStalled"), moving)];
    return (this.pal = { key, gate: gateOf(h("gateRunning")), gateF: gateOf(h("gateRunningF")), belt: beltOf(h("beltMoving")), beltF: beltOf(h("beltMovingF")) });
  }

  // The layer tint as layerView() applies it, or null: off with View >
  // layers off, and for a layer with no colour or no tint.
  tinter(view) {
    if (!view.layers) return null;
    const t = this.board.layers, tints = new Map();
    for (const l of t.list) if (l.colour && l.tint > 0 && isVisible(t, l.id)) tints.set(l.id, { rgb: hexRgb(l.colour), hsv: rgbToHsv(hexRgb(l.colour)), k: l.tint });
    const soloOn = t.list.some(l => !isActive(t, l.id));
    const solo = view.layerSoloMin > 0 && soloOn ? Math.min(1, view.layerSoloMin) : 0;
    const hue = !!view.layerHue;
    if (!tints.size && !solo) return null;
    return (id, base, isStatus) => {
      const tt = tints.get(id);
      let c = tt ? mix(base, hue && isStatus ? hueLock(base, tt.hsv) : tt.rgb, tt.k) : base;
      if (isStatus && solo > 0 && isActive(t, id)) c = liftValue(c, solo);
      return c;
    };
  }

  // Fill `gates` (G * 4: rgb, 0) and `chains` (C * 4: rgb, the flash slot
  // left alone) from fast tick `f` at time `at` (ticks, alpha included) and
  // `rate`. `prefs`: readEditorPrefs(). `own`: the 3D view's own look
  // instead (the editor colours switched off).
  fill(f, at, rate, prefs, gates, chains, own = false) {
    const g3 = this.graph, { view, colours } = prefs;
    const pal = this.palette(colours), fade = glowTicks(view, rate), blk = this.blk;
    const truth = !!view.truthiness, keys = !!view.keysStatus, whole = view.beltActive !== false;
    const slug = view.statusSluggish || 0;
    const tint = own ? null : this.tinter(view);
    const ownFade = Math.max(15, rate * 0.4);
    const ownHeat = (end) => Math.max(0, Math.min(1, 1 - (at - end) / ownFade));
    const G = g3.gates.length;
    const gateHot = new Float32Array(G);   // the source gate's heat, for direct hand-offs
    for (let g = 0; g < G; g++) {
      const gate = g3.gates[g], fired = f.firedAt(g);
      let rgb;
      const lvl = heatLevel(fired, at, fade);
      gateHot[g] = own ? ownHeat(fired) : lvl / HEAT_LEVELS;
      if (own || !view.gateStatus || (!keys && INTERACTIVE.has(gate.cls))) {
        // Its type's colour; in the 3D view's own look, brightened by firing.
        const h = own ? ownHeat(fired) : 0;
        rgb = gate.colour.map(c => Math.min(1, c * (0.75 + 0.6 * h) + 0.12 * h));
        if (tint) rgb = tint(this.gateLayer[g], rgb, false);
      } else {
        f.rowState(g, blk, 0);
        const st = gateState(f, g, blk);
        rgb = (truth && !f.truthAt(g) ? pal.gateF : pal.gate)[st][st === GATE_RUNNING ? HEAT_LEVELS : lvl];
        if (tint) rgb = tint(this.gateLayer[g], rgb, true);
      }
      gates[g * 4] = rgb[0]; gates[g * 4 + 1] = rgb[1]; gates[g * 4 + 2] = rgb[2]; gates[g * 4 + 3] = 0;
    }
    const grey = [0.42, 0.44, 0.48], amber = [0.95, 0.78, 0.38];
    g3.chains.forEach((c, ci) => {
      let rgb;
      if (own || !view.beltStatus) {
        const h = c.run >= 0 ? ownHeat(Math.max(f.lastPush[c.run], f.lastPop[c.run])) : gateHot[g3.ports[c.src].gate];
        rgb = own ? mix(grey, amber, h) : grey;
      } else if (c.run >= 0) {
        const i = c.run, L = f.L[i] / f.sim.UNIT;
        const fadeL = slug ? fade * (L / GLOW_REF_LENGTH) ** slug : fade;
        const st = f.head[i] === f.tail[i] ? BELT_EMPTY : BELT_STALLED;
        rgb = (truth && !f.runTruth[i] ? pal.beltF : pal.belt)[st][heatLevel(runEnd(f, i, whole), at, fadeL)];
      } else {
        // A direct hand-off has no belt in the editor; here it is a noodle
        // that glows as its source gate fires.
        rgb = pal.belt[BELT_EMPTY][Math.round(gateHot[g3.ports[c.src].gate] * HEAT_LEVELS)];
      }
      if (tint && c.row) rgb = tint(this.chainLayer[ci], rgb, view.beltStatus && !own);
      chains[ci * 4] = rgb[0]; chains[ci * 4 + 1] = rgb[1]; chains[ci * 4 + 2] = rgb[2];
    });
  }
}

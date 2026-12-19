// A board, ready to tick, as one block of bytes for the desktop viewer
// (viewer/sim.py): everything FastSim's constructor works out from a synced
// Sim -- the gates, the runs, the folded Sources, the wake list -- so the
// viewer needs none of the board's rules, only the arrays. And the board as
// Graph3D's graph of gates, ports and bead chains, for its physics.
//
// The format: "GSIM", a u32 version, a u32 header length, the header as
// UTF-8 JSON (padded with spaces so the data starts on 8 bytes), then the
// arrays, each on 8 bytes. The header names each array's type, offset (from
// the start of the data) and length. Little-endian, as typed arrays are on
// every machine this runs on.
//
// Bump BUNDLE_VERSION, here and in viewer/bundle.py, whenever an array's
// meaning changes or one is removed.

import { FastSim } from "./fastsim.js";
import { INIT_ARRAYS, checkOps } from "./wasmsim.js";
import { buildGraph } from "./graph3d/graph.js";
import { pickEditorPrefs } from "./graph3d/status.js";
import { isVisible } from "./layers.js";

export const BUNDLE_VERSION = 2;

// Beside what the C's init() reads: what Python needs to know of each gate.
const EXTRA = [["i4", "gRow"], ["i4", "srcK"], ["u1", "waits"], ["u1", "mode"]];
const TYPES = { f8: Float64Array, i4: Int32Array, f4: Float32Array, u1: Uint8Array, i1: Int8Array };

// One typed array after another, each on 8 bytes, and where each landed.
class Pile {
  constructor() { this.arrays = {}; this.parts = []; this.size = 0; }
  put(type, name, src) {
    const a = src instanceof TYPES[type] ? src : TYPES[type].from(src);
    this.arrays[name] = [type, this.size, a.length];
    this.parts.push([this.size, new Uint8Array(a.buffer, a.byteOffset, a.byteLength)]);
    this.size = (this.size + a.byteLength + 7) & ~7;
  }
}

// A synced Sim's board, as the viewer takes it: the tick and the 3D graph.
// Throws on a board the fast tick cannot run. `prefs`: the editor's view
// settings and status colours ({ view, colours }), or nothing for a board
// opened without an editor.
export function packBoard(sim, name = "", prefs = null) {
  if (!FastSim.supports(sim)) throw new Error("two things feed one input lane, which the fast tick cannot run");
  return pack(new FastSim(sim), buildGraph(sim), name, { prefs: prefs && pickEditorPrefs(prefs), board: sim.board });
}

// `fast`: a FastSim (or WasmSim) compiled from a fresh Sim, at tick 0.
// `graph`: buildGraph() of the same Sim. `look`: packBoard()'s `prefs`, and
// the board, for its layers.
export function pack(fast, graph, name = "", look = null) {
  if (fast.tick !== 0) throw new Error("the viewer starts boards at tick 0");
  checkOps(fast.T);
  const pile = new Pile();
  // The wheel is the C's own (the caller makes it), so it is named in the
  // order but not sent.
  const order = INIT_ARRAYS.map(([type, nm, own]) => {
    if (!own) pile.put(type, nm, fast[nm]);
    return [type, nm];
  });
  for (const [type, nm] of EXTRA) pile.put(type, nm, fast[nm]);
  const header = {
    name, order,
    G: fast.G, N: fast.N, K: fast.srcs.length, NE: fast.eSrc.length, NFD: fast.foldDirect.length, WM: fast.WM,
    speed: fast.v, spacing: fast.d, ceilD: fast.ceilD, limit: fast.LIMIT, unit: fast.T.sim.UNIT,
    gLen: fast.gLen, dLen: fast.dLen, aLen: fast.aLen,
    stats: { ...fast.stats },   // seeds count as pushed before the first tick
    fillPending: fast.fillPending, truthOn: !!fast.truthOn, opNone: fast.OP.OP_NONE,
    graph: packGraph(pile, graph),
    ...(look ? { prefs: look.prefs, layers: packLayers(pile, graph, look.board) } : {}),
    arrays: pile.arrays,
  };
  const json = new TextEncoder().encode(JSON.stringify(header));
  const padded = new Uint8Array(Math.ceil((json.length + 12) / 8) * 8 - 12).fill(32);
  padded.set(json);
  const out = new Uint8Array(12 + padded.length + pile.size), dv = new DataView(out.buffer);
  out.set([0x47, 0x53, 0x49, 0x4d]);   // "GSIM"
  dv.setUint32(4, BUNDLE_VERSION, true);
  dv.setUint32(8, padded.length, true);
  out.set(padded, 12);
  for (const [at, bytes] of pile.parts) out.set(bytes, 12 + padded.length + at);
  return out;
}

// The board's layers as the editor shows them now, and which one each gate
// and each chain is on (-1: a direct hand-off, which has no belt to be on
// one). The current layer always shows, so that is settled here. `active` is
// its own switch: a hidden layer shown again is as it was.
function packLayers(pile, graph, board) {
  const t = board.layers, id = (row) => board.layerOf(row);
  pile.put("i4", "g_gateLayer", graph.gates.map((g) => id(g.row)));
  pile.put("i4", "g_chainLayer", graph.chains.map((c) => (c.row ? id(c.row) : -1)));
  return { showLabels: t.showLabels !== false, list: t.list.map((l) => ({
    id: l.id, name: l.name, colour: l.colour, tint: l.tint || 0, visible: isVisible(t, l.id), active: l.id === t.current || l.active,
    label: l.label || 0, labelDx: l.labelDx || 0, labelDy: l.labelDy || 0 })) };
}

// The graph (graph3d/graph.js) as flat tables, named g_*. Their columns are
// named in viewer/graph.py, which is the one reader.
function packGraph(pile, g) {
  const { gates, ports, chains } = g;
  pile.put("f4", "g_gates", gates.flatMap((t) => [t.x, t.y, t.w, t.h, ...t.colour.slice(0, 3)]));
  pile.put("i4", "g_gatePorts", gates.flatMap((t) => [t.ports.length ? t.ports[0] : 0, t.ports.length]));
  pile.put("f4", "g_ports", ports.flatMap((p) => [p.ox, p.oy, p.nx, p.ny, p.rest]));
  pile.put("i4", "g_portInfo", ports.flatMap((p) => [p.gate, p.io === "in" ? 0 : 1, p.link, p.ch]));
  pile.put("i4", "g_chains", chains.flatMap((c) => [c.run, c.L, c.n, c.cap, c.beadStart, c.src, c.dst,
    +c.ring, +c.direct, +c.rewritable, c.springStart, c.springSlots]));
  for (const k of ["beadXYZ", "beadRest"]) pile.put("f4", `g_${k}`, g[k]);
  for (const k of ["runChain", "beadPrev", "beadNext", "beadChain", "beadIdx", "springSlot"]) pile.put("i4", `g_${k}`, g[k]);
  pile.put("u1", "g_beadLive", g.beadLive);
  return { classes: gates.map((t) => t.cls), extent: g.extent, middle: g.middle, itemCap: g.itemCap, springCap: g.springCap };
}

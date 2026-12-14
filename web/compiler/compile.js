// The compiler's front door: source text -> a stamp the board pastes. Pure.
//
//   compile(T, source) -> { prog, net, lay, stamp, pins, census }   pins: the
//   stubs, { ins, outs: [{ name, x, y }] }, in the stamp's frame
//   throws CompileError { msg, line, col } for a mistake in the source
//
// The stamp is the app's own (stamp.js): machines, belts and underground
// pairs, plus a label at each input and output stub naming it. Each stub is
// a belt on an edge of the stamp, wherever the layout found best: an input's
// tail is open to the outside (point a belt into it across that edge), an
// output ends facing out of the stamp (continue it with a belt). The block takes one value from
// every input per activation and gives one to every output.

import { parse } from "./parse.js";
import { lower, census } from "./lower.js";
import { layout } from "./layout.js";
import { lowerIn } from "./domain.js";
import { moduleRewriter } from "./modlib.js";
import { instances, subnet, layoutModule, entryFromDense } from "./library.js";
import { denseLayout, DENSE_VERSION } from "./dense.js";
import { layoutScore } from "./layout.js";
import { makeStamp } from "../stamp.js";
import { layerName, layerColour } from "./modules.js";

const LABEL_SIZE = 0;                      // notes.js TEXT_SIZES[0]: 0.5 cells
const IN_COLOUR = 3, OUT_COLOUR = 2;       // notes.js PALETTE: cyan, green

// A stub's label, beside its cell on the outside of the box's edge where it
// can: above it on the east and west edges (flush with that edge), and past
// it on the north and south ones. `side` is the stub's outward direction.
function label(text, x, y, colour, side) {
  const h = 0.85, w = Math.max(1.5, 0.32 * text.length + 0.5);
  const rect = side === 0 ? [x + 1 - w, y + 1 + h, w, h]     // east: above, flush right
    : side === 2 ? [x, y + 1 + h, w, h]                       // west: above, flush left
    : side === 1 ? [x + 0.5 - w / 2, y + 1 + h, w, h]         // north: above
    : [x + 0.5 - w / 2, y, w, h];                             // south: below
  return { kind: "text", colour, size: LABEL_SIZE, text, rect };
}

// opts.domain: "float" (every value, bit for bit; the default), "int" or
// "bool" -- the contracts domain.js describes, which allow smaller circuits.
// opts.lower and opts.layout go to lower() and layout().
//
// Then the choices the editor's effort and dials make, each kept only where
// it scores better (layoutScore()):
//   opts.orders    lower with that many copy orders (lower()'s orderSeed)
//                  and take the fewest machines; an order whose netlist will
//                  not lay out falls back to the next
//   opts.denseMax  a program of at most that many machines is also placed by
//                  dense.js (opts.denseRestarts)
//   opts.blocks    every module also placed as a block: the library's layout
//                  of its signature (opts.library, the player's), else the
//                  cache's (opts.cache: compacted by dense.js once per
//                  signature and settings; new ones are returned in
//                  `cacheAdds` for the caller to keep)
// A netlist as a cache key: its nodes and edges, nothing positional.
export function netKey(net) {
  const n = net.nodes.map(x => [x.type, x.consts, x.emit ?? null, x.cap ?? null, x.label === "fork" ? 1 : 0]);
  const e = net.edges.map(x => [x.from, x.to, x.seeds, x.back ? 1 : 0]);
  const str = JSON.stringify([n, e, net.ins, net.outs], (k, v) => (Object.is(v, -0) ? "-0" : v));
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) { h1 = Math.imul(h1 ^ str.charCodeAt(i), 0x01000193); h2 = Math.imul(h2 ^ str.charCodeAt(i), 0x85ebca6b) ^ (h2 >>> 13); }
  return `${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}${str.length}`;
}
// A layout as plain data for the cache (edges by index into the netlist),
// and back.
function packLayout(lay, net) {
  const ei = new Map(net.edges.map((e, i) => [e, i]));
  return {
    w: lay.w, h: lay.h, pins: lay.pins,
    entries: lay.entries.map(({ edge, ...e }) => (edge ? { ...e, edge: ei.get(edge) } : e)),
    direct: [...lay.direct].map(e => ei.get(e)),
  };
}
function unpackLayout(p, net) {
  return { w: p.w, h: p.h, pins: p.pins, net, entries: p.entries.map(e => (e.edge !== undefined ? { ...e, edge: net.edges[e.edge] } : e)), direct: new Set(p.direct.map(i => net.edges[i])) };
}

export function compile(T, source, opts = {}) {
  const prog = parse(source);
  const domain = opts.domain && opts.domain !== "float" ? opts.domain : null;
  // opts.modules: functional modules (modlib.js), each put in place of any
  // piece computing what it computes -- in float mode bit for bit, under a
  // contract as that contract reads values.
  const mods = (opts.modules || []).filter(m => m && m.net);
  const extra = mods.length ? moduleRewriter(mods, { mode: domain || "float", slack: 4 }) : null;
  const lowerAt = (seed) => (domain || extra ? lowerIn(T, prog, domain || "float", { orderSeed: seed, extra }) : lower(T, prog, { ...opts.lower, orderSeed: seed }));
  const nets = [];
  for (let s = 0; s < Math.max(1, opts.orders || 1); s++) nets.push(lowerAt(s));
  const machines = (n) => n.nodes.filter(x => !["input", "output", "seed", "fifo"].includes(x.type)).length;
  nets.sort((a, b) => machines(a) - machines(b));   // stable: order 0 first among equals
  const cacheAdds = [];
  let net = null, lay = null, err = null;
  for (const cand of nets) {
    try { lay = place(cand); net = cand; break; } catch (e) { if (!e.routing) throw e; err = e; }
  }
  if (!lay) throw err;

  // A functional module's own layout (from its stamp) serves an instance
  // whose internal edges are exactly the module's; anything else is laid out
  // by signature like the rest.
  function handModuleEntry(inst) {
    const mod = mods.find(m => m.name === inst.type && m.entry);
    if (!mod) return null;
    const nMem = mod.net.nodes.filter(n => n.type !== "input" && n.type !== "output").length;
    if (inst.members.length !== nMem) return null;
    const ix = new Map(inst.members.map((id, i) => [id, i]));
    const have = new Set(inst.internal.map(e => `${ix.get(e.from[0])}.${e.from[1]}>${ix.get(e.to[0])}.${e.to[1]}`));
    const want = new Set(mod.net.edges.filter(e => e.from[0] < nMem && e.to[0] < nMem).map(e => `${e.from[0]}.${e.from[1]}>${e.to[0]}.${e.to[1]}`));
    if (have.size !== want.size || [...want].some(k => !have.has(k))) return null;
    return { ...mod.entry, sig: inst.sig };
  }

  function place(net) {
    const tries = [];
    const attempt = (f) => { try { const l = f(); if (l) tries.push(l); } catch (e) { if (!e.routing) throw e; } };
    attempt(() => layout(T, net, opts.layout));
    const nm = machines(net);
    if (opts.denseMax && nm <= opts.denseMax && opts.denseRestarts !== 0 && !net.nodes.some(n => n.type === "fifo")) {
      // Cached by the netlist itself and the settings, like the modules.
      const restarts = opts.denseRestarts ?? 6;
      const key = `prog|${netKey(net)}|${opts.layout?.weights?.cell ?? 0.25}|${restarts}|${DENSE_VERSION}`;
      const hit = opts.cache?.get(key);
      if (hit) attempt(() => (hit.none ? null : unpackLayout(hit, net)));
      else attempt(() => {
        const d = denseLayout(T, net, { weights: opts.layout?.weights, restarts });
        const packed = d ? packLayout(d, net) : { none: true };
        opts.cache?.set(key, packed); cacheAdds.push([key, packed]);
        return d;
      });
    }
    if (opts.blocks) {
      const lib = new Map();
      const cell = opts.layout?.weights?.cell ?? 0.25;
      for (const inst of instances(net)) {
        if (lib.has(inst.sig)) continue;
        const mine = opts.library?.get(inst.sig) || handModuleEntry(inst);
        if (mine) { lib.set(inst.sig, mine); continue; }
        const key = `${inst.sig}|${cell}|${DENSE_VERSION}`;
        let e = opts.cache?.get(key);
        if (!e) {
          // dense.js for modules it can solve in a second or two; a bigger
          // one is laid out alone by the main placer.
          const sub = subnet(net, inst);
          const d = inst.members.length <= (opts.denseModuleMax ?? 6) ? denseLayout(T, sub, { pins: true, weights: opts.layout?.weights, restarts: 4 }) : null;
          e = d ? entryFromDense(d, sub, inst) : layoutModule(T, net, inst, { tries: 2 });
          opts.cache?.set(key, e);
          cacheAdds.push([key, e]);
        }
        lib.set(inst.sig, e);
      }
      // Only the tight spacings: past them the blocks are not paying, and
      // the plain layout is already in hand.
      attempt(() => layout(T, net, { ...opts.layout, library: lib, scales: [0.5, 0.75] }));
    }
    if (!tries.length) { const e = new Error("could not lay it out"); e.routing = true; throw e; }
    tries.sort((a, b) => layoutScore(a, opts.layout || {}) - layoutScore(b, opts.layout || {}));
    return tries[0];
  }
  // Each module type on a layer of its own name: a machine (and the
  // constants docked on it) by its module, a belt when both its ends are in
  // the same one. Everything else goes on whatever layer is current.
  const modOf = new Map(net.nodes.filter(n => n.mod !== undefined).map(n => [n.id, n.mod]));
  const ref = (m) => (m === undefined ? undefined : { name: layerName(net.modules[m].type), colour: layerColour(net.modules[m].type) });
  const entries = lay.entries.map(({ node, constFor, edge, ...e }) => {
    let m;
    if (node !== undefined) m = modOf.get(node);
    else if (constFor) m = modOf.get(constFor[0]);
    else if (edge && modOf.get(edge.from[0]) !== undefined && modOf.get(edge.from[0]) === modOf.get(edge.to[0])) m = modOf.get(edge.from[0]);
    const layerRef = opts.layers === false ? undefined : ref(m);
    return layerRef ? { ...e, layerRef } : e;
  });
  const notes = [
    ...lay.pins.ins.map(p => label(p.name, p.x, p.y, IN_COLOUR, p.side ?? 2)),
    ...lay.pins.outs.map(p => label(p.name, p.x, p.y, OUT_COLOUR, p.side ?? 0)),
  ];
  const { stamp, origin: [sx, sy] } = makeStamp(T, entries, notes);
  // The stubs in the stamp's own frame (makeStamp moves the box to 0, 0).
  const shift = (p) => ({ name: p.name, x: p.x - sx, y: p.y - sy, side: p.side });
  const pins = { ins: lay.pins.ins.map(shift), outs: lay.pins.outs.map(shift) };
  return { prog, net, lay, stamp, pins, census: census(net), cacheAdds };
}

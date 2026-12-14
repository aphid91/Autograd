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
import { lower, census, machineInfo } from "./lower.js";
import { layout } from "./layout.js";
import { lowerIn } from "./domain.js";
import { moduleRewriter, exactEntryFor } from "./modlib.js";
import { bindDevices } from "./devices.js";
import { instances, subnet, layoutModule, entryFromDense } from "./library.js";
import { denseLayout, DENSE_VERSION } from "./dense.js";
import { layoutScore } from "./layout.js";
import { loopWeights } from "./loops.js";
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
//   opts.netlists  lay out the best that many distinct netlists of those
//                  orders, keeping the best score (default 1)
//   opts.denseMax  a program of at most that many machines is also placed by
//                  dense.js (opts.denseRestarts)
//   opts.blocks    every module also placed as a block: the library's layout
//                  of its signature (opts.library, the player's), else the
//                  cache's (opts.cache: compacted by dense.js once per
//                  signature and settings; new ones are returned in
//                  `cacheAdds` for the caller to keep)
//   opts.loops     { guess }: weigh each run by the loops it is in
//                  (loops.js) -- a known count as itself, one the inputs
//                  decide as `guess` -- in every program-level layout and
//                  the score that picks between them. Module blocks are laid
//                  out unweighted (and cached as before); a block's belts
//                  weigh what its heaviest internal run does.
// A netlist as a cache key: its nodes and edges, nothing positional.
export function netKey(net) {
  const n = net.nodes.map(x => [x.type, x.consts, x.emit ?? null, x.cap ?? null, x.label === "fork" ? 1 : 0]);
  // A loop weight joins the key only where there is one, so a key without
  // loop weights is what it always was.
  const e = net.edges.map(x => [x.from, x.to, x.seeds, x.back ? 1 : 0, ...(x.lw !== undefined && x.lw !== 1 ? [x.lw] : [])]);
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

// Does every entity of a layout have its cells to itself?
function fitsTogetherWith(M, lay) {
  const seen = new Set();
  for (const e of lay.entries) {
    let w = 1, h = 1;
    if (e.type !== "belt" && e.type !== "under") { const o = M.get(e.type)?.td.orient[`${e.dir}${e.flip ? 1 : 0}`]; if (!o) return false; w = o.w; h = o.h; }
    for (let x = 0; x < w; x++) for (let y = 0; y < h; y++) { const k = `${e.dx + x},${e.dy + y}`; if (seen.has(k)) return false; seen.add(k); }
  }
  return true;
}

export function compile(T, source, opts = {}) {
  const fitsTogether = (lay) => fitsTogetherWith(machineInfo(T), lay);
  const prog = parse(source);
  // Head-on tunnels reach every layout this makes -- the dense ones and the
  // module blocks too (they did not, and side-fed entrances got through) --
  // and are part of their cache keys.
  const headOn = !!opts.layout?.headOn, straightExits = !!opts.layout?.straightExits;
  const hk = (headOn ? "|h" : "") + (straightExits ? "|x" : "");

  const domain = opts.domain && opts.domain !== "float" ? opts.domain : null;
  // opts.modules: functional modules (modlib.js), each put in place of any
  // piece computing what it computes -- in float mode bit for bit, under a
  // contract as that contract reads values.
  const mods = (opts.modules || []).filter(m => m && m.net);
  // Module instances the program declares (`use stack s;`): bound to the
  // library's modules (devices.js).
  bindDevices(T, prog, mods);
  // Exact modules (state: a Route, a Merge, a seed) are not rewritten in:
  // they stand in for a piece wired exactly like them (exactModuleEntry()).
  const fmods = mods.filter(m => !m.exact), xmods = mods.filter(m => m.exact);
  const extra = fmods.length ? moduleRewriter(fmods, { mode: domain || "float", slack: 4 }) : null;
  const lowerAt = (seed) => (domain || extra ? lowerIn(T, prog, domain || "float", { orderSeed: seed, extra }) : lower(T, prog, { ...opts.lower, orderSeed: seed }));
  const nets = [];
  for (let s = 0; s < Math.max(1, opts.orders || 1); s++) nets.push(lowerAt(s));
  const machines = (n) => n.nodes.filter(x => !["input", "output", "seed", "fifo"].includes(x.type)).length;
  nets.sort((a, b) => machines(a) - machines(b));   // stable: order 0 first among equals
  const cacheAdds = [];
  let net = null, lay = null, err = null;
  // opts.netlists: lay out that many distinct netlists (copy orders), fewest
  // machines first, and keep the best score -- not only the first. Measured
  // better than spending the same time on more tries of one (CLAUDE.md,
  // "Experiments on the score").
  const want = opts.netlists ?? 1, seen = new Set();
  let got = 0;
  for (const cand of nets) {
    if (got >= want) break;
    const k = netKey(cand);
    if (seen.has(k)) continue;
    seen.add(k);
    try {
      const l = place(cand);
      got++;
      if (!lay || layoutScore(l, opts.layout || {}) < layoutScore(lay, opts.layout || {})) { lay = l; net = cand; }
    } catch (e) { if (!e.routing) throw e; err = e; }
  }
  if (!lay) throw err;

  // A functional module's own layout (from its stamp) serves an instance
  // whose internal edges are exactly the module's; anything else is laid out
  // by signature like the rest.
  function handModuleEntry(inst) {
    const mod = fmods.find(m => m.name === inst.type && m.entry);
    if (!mod) return null;
    const nMem = mod.net.nodes.filter(n => n.type !== "input" && n.type !== "output").length;
    if (inst.members.length !== nMem) return null;
    const ix = new Map(inst.members.map((id, i) => [id, i]));
    const have = new Set(inst.internal.map(e => `${ix.get(e.from[0])}.${e.from[1]}>${ix.get(e.to[0])}.${e.to[1]}`));
    const want = new Set(mod.net.edges.filter(e => e.from[0] < nMem && e.to[0] < nMem).map(e => `${e.from[0]}.${e.from[1]}>${e.to[0]}.${e.to[1]}`));
    if (have.size !== want.size || [...want].some(k => !have.has(k))) return null;
    return { ...mod.entry, sig: inst.sig };
  }

  // An exact module's layout, for an instance wired exactly like it.
  function exactModuleEntry(net, inst) {
    if (!xmods.length) return null;
    const sub = subnet(net, inst);
    for (const m of xmods) { const e = exactEntryFor(m, sub, inst); if (e) return e; }
    return null;
  }

  function place(net0) {
    // The netlist the program-level layouts see: with loop weights, a copy
    // whose edges carry them (`lw`).
    let net = net0;
    if (opts.loops) {
      const w = loopWeights(net0, opts.loops.guess ?? 1);
      net = { ...net0, edges: net0.edges.map(e => ({ ...e, lw: w.get(e) })) };
    }
    const tries = [];
    // A candidate that puts two entities on one cell is not a board -- one
    // of them would simply not be placed -- whatever made it; it is dropped
    // (a dense run that crossed its own cell got through this way once).
    const attempt = (f) => { try { const l = f(); if (l && fitsTogether(l)) tries.push(l); } catch (e) { if (!e.routing) throw e; } };
    attempt(() => layout(T, net, opts.layout));
    const nm = machines(net);
    if (opts.denseMax && nm <= opts.denseMax && opts.denseRestarts !== 0 && !net.nodes.some(n => n.type === "fifo")) {
      // Cached by the netlist itself and the settings, like the modules.
      const restarts = opts.denseRestarts ?? 6;
      const key = `prog|${netKey(net)}|${opts.layout?.weights?.cell ?? 0.25}|${restarts}|${DENSE_VERSION}${hk}`;
      const hit = opts.cache?.get(key);
      if (hit) attempt(() => (hit.none ? null : unpackLayout(hit, net)));
      else attempt(() => {
        const d = denseLayout(T, net, { weights: opts.layout?.weights, restarts, headOn, straightExits });
        const packed = d ? packLayout(d, net) : { none: true };
        opts.cache?.set(key, packed); cacheAdds.push([key, packed]);
        return d;
      });
    }
    if (opts.blocks) {
      const lib = new Map();
      const cell = opts.layout?.weights?.cell ?? 0.25;
      // Modules from the unweighted netlist: a block is laid out (and cached)
      // the same whatever loops its instances sit in.
      for (const inst of instances(net0)) {
        if (lib.has(inst.sig)) continue;
        const mine = opts.library?.get(inst.sig) || handModuleEntry(inst) || exactModuleEntry(net0, inst);
        if (mine) { lib.set(inst.sig, mine); continue; }
        const key = `${inst.sig}|${cell}|${DENSE_VERSION}${hk}`;
        let e = opts.cache?.get(key);
        if (!e) {
          // dense.js for modules it can solve in a second or two; a bigger
          // one is laid out alone by the main placer.
          const sub = subnet(net0, inst);
          const d = inst.members.length <= (opts.denseModuleMax ?? 6) ? denseLayout(T, sub, { pins: true, weights: opts.layout?.weights, restarts: 4, headOn, straightExits }) : null;
          e = d ? entryFromDense(d, sub, inst) : layoutModule(T, net0, inst, { tries: 2, headOn, straightExits });
          opts.cache?.set(key, e);
          cacheAdds.push([key, e]);
        }
        lib.set(inst.sig, e);
      }
      // Only the tight spacings: past them the blocks are not paying, and
      // the plain layout is already in hand.
      attempt(() => layout(T, net, { ...opts.layout, library: lib, scales: [0.5, 0.75] }));
    } else if (mods.length || opts.library?.size) {
      // Blocks off: the player's own layouts still get their chance -- a
      // module made from a stamp, or a layout saved for a signature -- and
      // nothing else is laid out as a block.
      const lib = new Map();
      for (const inst of instances(net0)) {
        if (lib.has(inst.sig)) continue;
        const mine = opts.library?.get(inst.sig) || handModuleEntry(inst) || exactModuleEntry(net0, inst);
        if (mine) lib.set(inst.sig, mine);
      }
      if (lib.size) attempt(() => layout(T, net, { ...opts.layout, library: lib }));
    }
    if (!tries.length) { const e = new Error("could not lay it out"); e.routing = true; throw e; }
    tries.sort((a, b) => layoutScore(a, opts.layout || {}) - layoutScore(b, opts.layout || {}));
    return tries[0];
  }
  // Each module type on a layer of its own name. A machine (and the
  // constants docked on it) goes on its module's. A run goes on the layer of
  // what feeds it: the machine whose output it leaves -- except that a
  // pass-through output and a copy fork carry a value they did not make, so
  // those look further upstream, to where the value was made (and a fork
  // itself takes that layer too). So a module is one layer, the runs between
  // its machines included, and its outgoing runs keep its layer through any
  // copying until they reach a machine that computes something. A seed's run
  // has no producer and takes its consumer's layer; a block's own belts its
  // module's. Everything else goes on whatever layer is current.
  const lnet = lay.net || net;
  const byIdL = new Map(lnet.nodes.map(n => [n.id, n]));
  const modOf = new Map(lnet.nodes.filter(n => n.mod !== undefined).map(n => [n.id, n.mod]));
  const M = machineInfo(T);
  const inEdge = new Map(lnet.edges.map(e => [`${e.to[0]}:${e.to[1]}`, e]));
  const passIn = (type, outCh) => {
    const pass = M.get(type)?.pass || {};
    for (const [i, o] of Object.entries(pass)) if (o === outCh) return Number(i);
    return undefined;
  };
  const isFork = (n) => n.label === "fork";
  const memo = new Map();
  // The module a value comes from: its maker's, through forks and
  // pass-throughs (a loop of pass-throughs stops where it started).
  const madeBy = (id, ch, seen = new Set()) => {
    const k = `${id}:${ch}`;
    if (memo.has(k)) return memo.get(k);
    const n = byIdL.get(id);
    let m;
    if (!n || n.type === "input" || n.type === "seed") m = undefined;
    else if (seen.has(k)) m = modOf.get(id);
    else {
      seen.add(k);
      const inCh = isFork(n) ? 0 : passIn(n.type, ch);
      const e = inCh !== undefined ? inEdge.get(`${id}:${inCh}`) : null;
      const src = e && byIdL.get(e.from[0]);
      // A program input made it in no module; a seed's token, and a
      // constant, were put there for this machine.
      m = !e ? modOf.get(id) : src.type === "input" ? undefined : src.type === "seed" ? modOf.get(id) : madeBy(e.from[0], e.from[1], seen);
    }
    memo.set(k, m);
    return m;
  };
  const machineMod = (id) => (isFork(byIdL.get(id) || {}) ? madeBy(id, 0) : modOf.get(id));
  const ref = (m) => (m === undefined ? undefined : { name: layerName(lnet.modules[m].type), colour: layerColour(lnet.modules[m].type) });
  const entries = lay.entries.map(({ node, constFor, edge, macroMod, ...e }) => {
    let m;
    if (node !== undefined) m = machineMod(node);
    else if (constFor) m = machineMod(constFor[0]);
    else if (macroMod !== undefined) m = macroMod;
    else if (edge) m = byIdL.get(edge.from[0])?.type === "seed" ? machineMod(edge.to[0]) : madeBy(edge.from[0], edge.from[1]);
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

// Layout: a netlist -> stamp entries (machines, belts, underground pairs).
// Pure; Node tests it. Big but simple, by design (web/compiler.md §9):
//
//   blocks   each machine with a Source docked against every constant
//            input (a fully-direct Source folds into a held lane), its port
//            cells reserved: a port's neighbour cell is where its belt
//            starts or ends, or -- a dangling output -- stays empty, so no
//            belt can be picked up by a port it was not meant for
//   place    columns by longest path from the inputs (loops' back edges
//            ignored), rows ordered by barycentre; the inputs' belt stubs on
//            the left edge, the outputs' on the right; each machine turned
//            to whichever of its eight orientations shortens its wires
//   anneal   units moved and lone machines turned by simulated annealing
//            on wire length plus area; the gap between units is a rising
//            penalty for the first half (soft), then legalised and hard
//   route    every edge is a two-pin net. A* over (cell, heading) with an
//            underground jump (2..5 cells, straight on after) as one move,
//            inside PathFinder's negotiated congestion: route all, price the
//            cells two nets want, reroute, until nothing is shared
//
// Two-pin nets keep the design rules local. A belt only ever points at the
// next cell of its own path, so belts of different nets never join; the
// reserved port cells keep every machine to its own nets; and underground
// pairs are explicit in the stamp (`partner`), so a parallel tunnel on the
// same line cannot steal an end. lvs.js checks all of it on a real board.
//
// layout(T, net, opts) -> { entries, w, h, at: Map(nodeId -> entry index),
//                     pins: { ins: [{ name, x, y }], outs: [...] } }
//   opts.headOn   every underground entrance is fed straight along its axis
//                 (legal either way; side-loading is an aesthetic choice)
//   opts.straightExits  and the belt out of every exit carries on straight
//                 before it turns (costly: see the router)
//   opts.tries    lay out with that many seeds, keep the best (see layout())
//   opts.seed     the annealer's seed
//   opts.soft     false: the gap is a hard rule from the start (the old way)
//   opts.annealTurn  false: the annealer moves units but never turns them
//   opts.force    start the annealer from a spring settle (force.js), not
//                 the columns: an experiment, neutral today (CLAUDE.md)
//   opts.polish   false: skip the finishing pass (polishFinal(): every run
//                 rerouted at its shortest on the squeezed layout, stubs
//                 free to slide along the edge, then a second squeeze)
//   opts.ugCost, opts.turnCost  the router's price of a tunnel (5) and a
//                 turn (0.15) on top of their tiles
// Measure any change with tests/bench_layout.mjs, over several seeds.

import { machineInfo } from "./lower.js";
import { forceSettle } from "./force.js";
import { instances } from "./library.js";

const STEP = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const opp = (d) => (d + 2) % 4;
const k2 = (x, y) => `${x},${y}`;

// --- blocks: a machine and its constant Sources -------------------------------------

function orientOf(T, type, dir, flip) {
  const M = machineInfo(T);
  return M.get(type).td.orient[`${dir}${flip ? 1 : 0}`];
}

// Build the block for machine node `n` at one orientation, or null if its
// constants cannot all be docked.
function buildBlock(T, n, dir, flip, usedOut) {
  const M = machineInfo(T);
  const info = M.get(n.type);
  const o = orientOf(T, n.type, dir, flip);
  const ents = [{ type: n.type, x: 0, y: 0, dir, flip, emit: n.type === "source" ? n.emit : null, node: n.id }];
  const body = new Map();          // cell -> entity index
  for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) body.set(k2(x, y), 0);
  // Port neighbour cells: "pin" (a belt starts or ends here), "keep" (must
  // stay empty), or the cell of a Source docked there.
  const res = new Map();
  const pins = { in: {}, out: {} };
  const inPorts = o.inputs.map(([x, y, f], i) => ({ x, y, f, ch: info.td.sim.in_ch[i] }));
  const outPorts = o.outputs.map(([x, y, f], i) => ({ x, y, f, ch: info.td.sim.out_ch[i] }));
  const claim = (x, y, what) => {
    const k = k2(x, y), had = res.get(k);
    if (had === undefined) { res.set(k, what); return true; }
    return had === "keep" && what === "keep";
  };
  for (const p of inPorts) {
    if (n.consts[p.ch] !== undefined) continue;
    const nx = p.x + STEP[p.f][0], ny = p.y + STEP[p.f][1];
    if (!claim(nx, ny, "pin")) return null;
    pins.in[p.ch] = { x: nx, y: ny, face: opp(p.f) };    // the belt there faces the port
  }
  for (const p of outPorts) {
    const nx = p.x + STEP[p.f][0], ny = p.y + STEP[p.f][1];
    if (usedOut.has(p.ch)) {
      if (!claim(nx, ny, "pin")) return null;
      pins.out[p.ch] = { x: nx, y: ny };
    } else if (!claim(nx, ny, "keep")) return null;
  }
  // Dock a Source against each constant input.
  const so = [];
  for (let d = 0; d < 4; d++) for (const fl of [false, true]) so.push([d, fl, orientOf(T, "source", d, fl)]);
  const inputAt = (x, y, face) => {
    // Does some entity of the block take input at cell (x, y) from `face`?
    const ei = body.get(k2(x, y));
    if (ei === undefined) return false;
    const e = ents[ei];
    if (e.type === "source") return false;
    return inPorts.some(p => p.x === x && p.y === y && p.f === face);
  };
  for (const p of inPorts) {
    const v = n.consts[p.ch];
    if (v === undefined) continue;
    const tx = p.x + STEP[p.f][0], ty = p.y + STEP[p.f][1];   // where the Source's output port must sit
    let best = null;
    for (const [d, fl, s] of so) {
      s.outputs.forEach(([sx, sy, sf], j) => {
        if (sf !== opp(p.f)) return;
        const ox = tx - sx, oy = ty - sy;
        const cells = [];
        for (let x = 0; x < s.w; x++) for (let y = 0; y < s.h; y++) cells.push([ox + x, oy + y]);
        // Not over the block, nor over a pin or another dock.
        for (const [x, y] of cells) {
          if (body.has(k2(x, y))) return;
          const r = res.get(k2(x, y));
          if (r !== undefined && r !== "keep" && !(x === tx && y === ty && r === undefined)) return;
        }
        // Its other outputs must not feed anything, nor sit against a pin.
        const keeps = [];
        for (let jj = 0; jj < s.outputs.length; jj++) {
          if (jj === j) continue;
          const [qx, qy, qf] = s.outputs[jj];
          const nx = ox + qx + STEP[qf][0], ny = oy + qy + STEP[qf][1];
          if (cells.some(([x, y]) => x === nx && y === ny)) continue;
          if (inputAt(nx, ny, opp(qf))) return;
          if (body.has(k2(nx, ny))) continue;            // against a body with no port there: harmless
          const r = res.get(k2(nx, ny));
          if (r !== undefined && r !== "keep") return;
          keeps.push([nx, ny]);
        }
        // Score: the block's box with it added.
        let x0 = 0, y0 = 0, x1 = o.w - 1, y1 = o.h - 1;
        for (const k of [...body.keys(), ...res.keys()]) { const [x, y] = k.split(",").map(Number); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        for (const [x, y] of [...cells, ...keeps]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        const score = (x1 - x0 + 1) * (y1 - y0 + 1);
        if (!best || score < best.score) best = { score, d, fl, ox, oy, cells, keeps, j };
      });
    }
    if (!best) return null;
    const ei = ents.length;
    ents.push({ type: "source", x: best.ox, y: best.oy, dir: best.d, flip: best.fl, emit: v, node: n.id, ch: p.ch,
      dockCh: M.get("source").td.sim.out_ch[best.j] });
    for (const [x, y] of best.cells) { body.set(k2(x, y), ei); res.delete(k2(x, y)); }
    for (const [x, y] of best.keeps) res.set(k2(x, y), "keep");
  }
  // Normalise to a box from (0, 0).
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const k of [...body.keys(), ...res.keys()]) { const [x, y] = k.split(",").map(Number); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  const sh = (c) => ({ ...c, x: c.x - x0, y: c.y - y0 });
  return {
    node: n.id, dir, flip,
    w: x1 - x0 + 1, h: y1 - y0 + 1,
    ents: ents.map(sh),
    body: [...body.keys()].map(k => { const [x, y] = k.split(",").map(Number); return [x - x0, y - y0]; }),
    keep: [...res.entries()].filter(([, r]) => r === "keep").map(([k]) => { const [x, y] = k.split(",").map(Number); return [x - x0, y - y0]; }),
    pins: {
      in: Object.fromEntries(Object.entries(pins.in).map(([c, p]) => [c, sh(p)])),
      out: Object.fromEntries(Object.entries(pins.out).map(([c, p]) => [c, sh(p)])),
    },
  };
}

// Every orientation of machine n that can dock its constants (dense.js).
export function blockVariants(T, n, usedOut) {
  const out = [];
  for (let d = 0; d < 4; d++) for (const fl of [false, true]) { const b = buildBlock(T, n, d, fl, usedOut); if (b) out.push(b); }
  return out;
}

// --- units: machines joined directly, no belt between -----------------------
//
// A unit is a set of machines (with their docked constants) whose ports
// touch where the netlist says they connect: an output face against the
// input it feeds. assembleUnit() checks a candidate arrangement whole --
// every face against a body is a connection the netlist wants, every port
// with a belt to come has its cell free (a pin), every unused output's cell
// kept empty, nothing claimed twice -- and returns the block, or null.

const pk = (node, kind, ch) => `${node}/${kind}/${ch}`;

// `allowed`: further netlist edges that may be made direct if the faces
// happen to meet (they are then reported in `edges`).
function assembleUnit(T, ents, role, intended, allowed = null) {
  const madeEdges = new Set();
  const M = machineInfo(T);
  const body = new Map();
  const ports = [];          // { e, x, y, f, kind, ch, role }
  for (let i = 0; i < ents.length; i++) {
    const e = ents[i];
    const info = M.get(e.type), o = info.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) {
      const k = k2(e.x + x, e.y + y);
      if (body.has(k)) return null;
      body.set(k, i);
    }
    o.inputs.forEach(([x, y, f], j) => {
      const ch = info.td.sim.in_ch[j];
      ports.push({ i, x: e.x + x, y: e.y + y, f, kind: "in", ch, role: e.dock !== undefined ? "unused" : role(e.node, "in", ch) });
    });
    o.outputs.forEach(([x, y, f], j) => {
      const ch = info.td.sim.out_ch[j];
      ports.push({ i, x: e.x + x, y: e.y + y, f, kind: "out", ch, role: e.dock !== undefined ? (ch === e.dockCh ? "dock" : "unused") : role(e.node, "out", ch) });
    });
  }
  const claims = new Map();    // cell -> "keep" | pin key
  const claim = (x, y, what) => {
    const k = k2(x, y), had = claims.get(k);
    if (had === undefined) { claims.set(k, what); return true; }
    return had === "keep" && what === "keep";
  };
  const made = new Set();
  for (const p of ports) {
    const nx = p.x + STEP[p.f][0], ny = p.y + STEP[p.f][1];
    const other = body.get(k2(nx, ny));
    if (other !== undefined) {
      // Facing a body: a connection if a port there faces back.
      const q = ports.find(q => q.i === other && q.x === nx && q.y === ny && q.f === opp(p.f) && q.kind !== p.kind);
      if (q) {
        const [o, i2] = p.kind === "out" ? [p, q] : [q, p];
        const eo = ents[o.i], ei = ents[i2.i];
        const ekey = `${eo.node}:${o.ch}>${ei.node}:${i2.ch}`;
        const want = o.role === "dock" ? (eo.dock === ei.node && eo.dockCh === i2.ch && i2.role === "const")
          : intended.has(ekey) || (allowed && allowed.has(ekey));
        if (!want) return null;
        made.add(`${o.i}:${o.ch}>${i2.i}:${i2.ch}`);
        if (o.role !== "dock") madeEdges.add(ekey);
        continue;
      }
      if (p.role === "unused") continue;      // an unused output against a body: harmless
      return null;                             // a port that needs its cell, covered
    }
    if (p.role === "routed") {
      if (!claim(nx, ny, pk(ents[p.i].node, p.kind, p.ch))) return null;
    } else if (p.role === "unused" && p.kind === "out") {
      if (!claim(nx, ny, "keep")) return null;
    } else if (p.role === "unused" && p.kind === "in") {
      continue;     // a dock Source's side: it has no inputs
    } else return null;                        // direct, dock or const, not made
  }
  // Every intended connection inside is made.
  for (const key of intended) {
    const [a, b] = key.split(">");
    const [an, ac] = a.split(":").map(Number), [bn, bc] = b.split(":").map(Number);
    const ia = ents.findIndex(e => e.node === an && e.dock === undefined), ib = ents.findIndex(e => e.node === bn && e.dock === undefined);
    if (ia < 0 || ib < 0) continue;            // not both in this unit
    if (!made.has(`${ia}:${ac}>${ib}:${bc}`)) return null;
  }
  for (const e of ents) {
    if (e.dock === undefined) continue;
    const owner = ents.findIndex(x => x.node === e.dock && x.dock === undefined);
    if (!made.has(`${ents.indexOf(e)}:${e.dockCh}>${owner}:${e.forCh}`)) return null;
  }
  // Normalise to a box from (0, 0).
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const k of [...body.keys(), ...claims.keys()]) { const [x, y] = k.split(",").map(Number); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  // Every pin must be reachable from outside the box, over cells nothing
  // claims: a belt has to get there.
  const wall = (x, y) => body.has(k2(x, y)) || claims.has(k2(x, y));
  const seen = new Set(), q = [];
  for (let x = x0 - 1; x <= x1 + 1; x++) for (const y of [y0 - 1, y1 + 1]) { seen.add(k2(x, y)); q.push([x, y]); }
  for (let y = y0; y <= y1; y++) for (const x of [x0 - 1, x1 + 1]) { seen.add(k2(x, y)); q.push([x, y]); }
  while (q.length) {
    const [x, y] = q.pop();
    for (const [dx, dy] of STEP) {
      const nx = x + dx, ny = y + dy, k = k2(nx, ny);
      if (nx < x0 || ny < y0 || nx > x1 || ny > y1 || seen.has(k) || wall(nx, ny)) continue;
      seen.add(k); q.push([nx, ny]);
    }
  }
  for (const [k, v] of claims) {
    if (v === "keep") continue;
    const [x, y] = k.split(",").map(Number);
    if (!STEP.some(([dx, dy]) => seen.has(k2(x + dx, y + dy)))) return null;
  }
  const pinMap = new Map();
  for (const p of ports) {
    if (p.role !== "routed") continue;
    const nx = p.x + STEP[p.f][0] - x0, ny = p.y + STEP[p.f][1] - y0;
    pinMap.set(pk(ents[p.i].node, p.kind, p.ch), p.kind === "in" ? { x: nx, y: ny, face: opp(p.f) } : { x: nx, y: ny });
  }
  return {
    w: x1 - x0 + 1, h: y1 - y0 + 1,
    ents: ents.map(e => ({ ...e, x: e.x - x0, y: e.y - y0 })),
    body: [...body.keys()].map(k => { const [x, y] = k.split(",").map(Number); return [x - x0, y - y0]; }),
    keep: [...claims].filter(([, v]) => v === "keep").map(([k]) => { const [x, y] = k.split(",").map(Number); return [x - x0, y - y0]; }),
    pinMap,
    edges: madeEdges,
  };
}

// A machine's entities from buildBlock(), in assembleUnit()'s terms.
function entsOf(b) {
  return b.ents.map(e => (e.ch !== undefined
    ? { type: e.type, x: e.x, y: e.y, dir: e.dir, flip: e.flip, emit: e.emit, node: e.node, dock: e.node, dockCh: e.dockCh, forCh: e.ch }
    : { type: e.type, x: e.x, y: e.y, dir: e.dir, flip: e.flip, emit: e.emit, node: e.node }));
}

// A queue: a serpentine of belts, rows back and forth, `cap` cells long --
// with the belts the routes add, the run holds at least cap values. In
// enters from the west at the bottom left; out leaves the last row's end.
// Belts only ever point along their own run, so nothing beside it joins.
function buildFifo(n) {
  const len = Math.max(2, n.cap);
  const w = Math.max(2, Math.min(16, Math.ceil(Math.sqrt(len * 2))));
  const rows = Math.ceil(len / w);
  const ents = [], body = [];
  let k = 0;
  for (let r = 0; r < rows && k < len; r++) {
    const east = r % 2 === 0;
    for (let i = 0; i < w && k < len; i++, k++) {
      const x = east ? i : w - 1 - i, y = r;
      const last = k === len - 1, rowEnd = i === w - 1;
      const dir = last ? (east ? 0 : 2) : rowEnd ? 1 : (east ? 0 : 2);
      ents.push({ type: "belt", x: x + 1, y, dir, flip: false, emit: null, node: n.id });
      body.push([x + 1, y]);
    }
  }
  const lastE = ents[ents.length - 1];
  const outX = lastE.dir === 0 ? lastE.x + 1 : lastE.x - 1;
  return {
    node: n.id, dir: 0, flip: false, fifo: true,
    w: w + 2, h: rows,
    ents, body, keep: [],
    pins: { in: { 0: { x: 0, y: 0, face: 0 } }, out: { 0: { x: outX, y: lastE.y } } },
  };
}

// --- a binary heap for A* -------------------------------------------------------------

class Heap {
  constructor() { this.k = []; this.v = []; }
  get size() { return this.k.length; }
  push(key, val) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v, top = v[0];
    const lk = k.pop(), lv = v.pop();
    if (k.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= k.length) break;
        if (c + 1 < k.length && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

// --- placement ------------------------------------------------------------------------

function columns(net) {
  const machine = (n) => n.type !== "input" && n.type !== "output" && n.type !== "seed";
  const preds = new Map(net.nodes.map(n => [n.id, []]));
  for (const e of net.edges) if (!e.back) preds.get(e.to[0]).push(e.from[0]);
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const col = new Map();
  const visit = (id, stack = new Set()) => {
    if (col.has(id)) return col.get(id);
    if (stack.has(id)) throw new Error("internal: a forward cycle");
    stack.add(id);
    const n = byId.get(id);
    let c = 0;
    if (n.type !== "input" && n.type !== "seed") for (const p of preds.get(id)) c = Math.max(c, visit(p, stack) + (byId.get(p).type === "seed" ? 0 : 1));
    stack.delete(id);
    col.set(id, c);
    return c;
  };
  for (const n of net.nodes) visit(n.id);
  let last = 0;
  for (const n of net.nodes) if (machine(n)) last = Math.max(last, col.get(n.id));
  for (const n of net.nodes) {
    if (n.type === "input") col.set(n.id, 0);
    if (n.type === "output") col.set(n.id, last + 1);
  }
  return col;
}

// --- the whole layout -----------------------------------------------------------------

// What a layout costs: its run length -- every routed path's length, a
// tunnel's buried tiles included, since an item crosses one a tile a tick --
// plus `cell` (opts.weights.cell, 0.25) per cell of the box.
const cellWeight = (opts) => opts.weights?.cell ?? 0.25;
// Each tile weighs its run's loop weight (loops.js: `lw` on the netlist
// edge, or on a block's own belt), 1 when there is none.
export function runLength(lay) {
  let n = 0;
  lay.entries.forEach((e, i) => {
    const w = e.edge?.lw ?? e.lw ?? 1;
    if (e.type === "belt") n += w;
    else if (e.type === "under") {
      n += w;
      if (e.exit) { const p = lay.entries[e.partner]; n += w * (Math.abs(e.dx - p.dx) + Math.abs(e.dy - p.dy) - 1); }
    }
  });
  return n;
}
// Tunnels on one line, facing the same way (rule "axis": either way), whose
// spans overlap, ends included: pairs [i, j] of exit entry indices. Factorio
// would pair their ends wrongly; the router forbids them (see the routing).
export function tunnelClashes(lay, rule = "facing") {
  const ts = [];
  lay.entries.forEach((e, i) => {
    if (e.type !== "under" || !e.exit) return;
    const a = lay.entries[e.partner], h = e.dir % 2 === 0;
    const p = h ? [a.dx, e.dx] : [a.dy, e.dy];
    ts.push({ i, d: e.dir, line: h ? e.dy : e.dx, lo: Math.min(...p), hi: Math.max(...p) });
  });
  const out = [];
  for (let x = 0; x < ts.length; x++) for (let y = x + 1; y < ts.length; y++) {
    const a = ts[x], b = ts[y];
    if ((rule === "axis" ? a.d % 2 !== b.d % 2 : a.d !== b.d) || a.line !== b.line || a.hi < b.lo || b.hi < a.lo) continue;
    out.push([a.i, b.i]);
  }
  return out;
}
export const layoutScore = (lay, opts = {}) => runLength(lay) + cellWeight(opts) * lay.w * lay.h;

export function layout(T, net, opts = {}) {
  // opts.tries: lay out with that many seeds and keep the lowest score. The
  // annealer's answer varies a lot from seed to seed (15-20% on the
  // benchmark's totals), so this is the cheap way to buy a better layout.
  // opts.progress(done, tries) is called after each.
  const tries = opts.tries ?? 1;
  if (tries > 1) {
    let best = null, bestScore = Infinity, err = null;
    for (let t = 0; t < tries; t++) {
      let lay;
      try { lay = layout(T, net, { ...opts, tries: 1, seed: (opts.seed ?? 0) + 104729 * t }); }
      catch (e) { if (!e.routing) throw e; err = e; continue; }
      finally { opts.progress?.(t + 1, tries); }
      const score = layoutScore(lay, opts);
      if (score < bestScore) { best = lay; bestScore = score; }
    }
    if (!best) throw err;
    return best;
  }
  let err = null;
  // A routing failure is usually one unlucky placement rather than too
  // little room: retry the same spacing with another seed (opts.retries
  // times) before widening every gap.
  const retries = opts.retries ?? 1;
  let attempt = 0;
  for (const scale of opts.scales || [0.5, 0.75, 1, 1.6, 2.4, 3.5]) {
    for (let r = 0; r <= retries; r++, attempt++) {
      try {
        return layoutOnce(T, net, scale, attempt ? { ...opts, seed: (opts.seed ?? 0) + 7919 * attempt } : opts);
      } catch (e) {
        if (!e.routing) throw e;
        err = e;
      }
    }
  }
  throw err;
}

function layoutOnce(T, net0, scale, opts) {
  // A copy of the netlist this layout may rewire: the annealer hands a copy
  // tree's leaves to different consumers (see annealPlace), and the result
  // carries the netlist it lays out (`net`), which LVS checks against.
  const net = { ...net0, nodes: net0.nodes.map(n => ({ ...n, consts: { ...n.consts } })), edges: net0.edges.map(e => ({ ...e, from: [...e.from], to: [...e.to] })) };
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const isMachine = (n) => n.type !== "input" && n.type !== "output" && n.type !== "seed";
  const usedOut = new Map(net.nodes.map(n => [n.id, new Set()]));
  for (const e of net.edges) usedOut.get(e.from[0]).add(e.from[1]);
  const col = columns(net);
  const nCols = Math.max(...net.nodes.map(n => col.get(n.id))) + 1;

  // Blocks at the authored orientation first; turned later. Memoised: the
  // turn pass and the annealer's turn moves ask for each orientation often.
  const blockMemo = new Map();
  const blockFor = (n, dir, flip) => {
    const mk = `${n.id}/${dir}/${flip ? 1 : 0}`;
    if (blockMemo.has(mk)) return blockMemo.get(mk);
    const b0 = buildBlock(T, n, dir, flip, usedOut.get(n.id));
    const b = b0 && withPins(n, b0);
    blockMemo.set(mk, b);
    return b;
  };
  const withPins = (n, b) => {
    const pinMap = new Map();
    for (const [c, pin] of Object.entries(b.pins.in)) pinMap.set(pk(n.id, "in", +c), pin);
    for (const [c, pin] of Object.entries(b.pins.out)) pinMap.set(pk(n.id, "out", +c), pin);
    return { ...b, pinMap };
  };
  const units = new Map();      // rep node id -> { nodes: [ids], block }
  const unitsMap = units;       // (forcePlace shadows the name)
  const unitOf = new Map();     // node id -> rep
  for (const n of net.nodes) {
    if (!isMachine(n)) continue;
    let b;
    if (n.type === "fifo") {
      b = buildFifo(n);
      b.pinMap = new Map([[pk(n.id, "in", 0), b.pins.in[0]], [pk(n.id, "out", 0), b.pins.out[0]]]);
    } else {
      b = blockFor(n, 0, false);
      for (let d = 0; !b && d < 4; d++) for (const fl of [false, true]) { b = b || blockFor(n, d, fl); }
      if (!b) throw new Error(`cannot dock the constants of ${n.type} #${n.id}`);
    }
    units.set(n.id, { nodes: [n.id], block: b });
    unitOf.set(n.id, n.id);
  }

  // Library modules (opts.library: Map signature -> entry, library.js):
  // every instance whose signature has an entry becomes one rigid block,
  // its machines, docked Sources, belts and tunnels as laid out there. Its
  // internal edges are made inside it, so they join `direct` (never routed
  // or annealed); its ports' pins are on a ring of cells just outside it,
  // where the entry's stubs point (in) or end (out).
  const direct = new Set();
  const macroOf = new Map();          // node id -> instance, for members of a placed macro
  const macroInside = new Set(), macroDirect = new Set();   // their internal edges; those made by docking
  if (opts.library?.size) {
    const M = machineInfo(T);
    for (const inst of instances(net)) {
      const entry = opts.library.get(inst.sig);
      if (!entry) continue;
      const b = macroBlock(inst, entry, M);
      if (!b) continue;
      for (const id of inst.members) { units.delete(id); macroOf.set(id, inst); unitOf.set(id, inst.members[0]); }
      units.set(inst.members[0], { nodes: [...inst.members], block: b });
      for (const e of [...inst.internal, ...inst.seeds]) { direct.add(e); macroInside.add(e); }
    }
  }
  function macroBlock(inst, entry, M) {
    const ents = [], cells = new Set(), keep = new Set();
    // The block's own belts carry its internal runs: they weigh what the
    // heaviest of those does (loops.js).
    const blockLw = Math.max(1, ...inst.internal.map(e => e.lw ?? 1), ...inst.seeds.map(e => e.lw ?? 1));
    for (const e of entry.ents) {
      const base = { type: e.type, x: e.x, y: e.y, dir: e.dir, flip: e.flip, emit: e.emit ?? null };
      if (e.m !== undefined) ents.push({ ...base, node: inst.members[e.m] });
      else if (e.dockFor) ents.push({ ...base, type: "source", node: inst.members[e.dockFor[0]], forCh: e.dockFor[1], dock: inst.members[e.dockFor[0]] });
      else ents.push({ ...base, macro: true, mod: inst.mod, seed: e.seed ?? null, exit: !!e.exit, partner: e.partner ?? null, lw: blockLw });
      if (e.type === "belt" || e.type === "under") cells.add(k2(e.x, e.y));
      else {
        const o = M.get(e.type).td.orient[`${e.dir}${e.flip ? 1 : 0}`];
        for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) cells.add(k2(e.x + x, e.y + y));
      }
    }
    const pinMap = new Map(), pinCells = new Set();
    const unusedPins = [];
    for (const p of entry.pins) {
      // "i3" / "o1": the port by its index in the signature; "i@m.ch" /
      // "o@m.ch" (a functional module, modlib.js): by the member port it
      // serves -- an instance may leave some of its outputs unused, and
      // then that pin's cell is just kept empty.
      const at = /^([io])@(\d+)\.(\d+)$/.exec(p.port);
      if (at) {
        const node = inst.members[Number(at[2])], ch = Number(at[3]);
        if (at[1] === "i") { const e = inst.ins.find(q => q.to[0] === node && q.to[1] === ch); if (!e) return null; pinMap.set(pk(e.to[0], "in", e.to[1]), { x: p.x, y: p.y, face: p.face }); }
        else {
          const e = inst.outs.find(q => q.from[0] === node && q.from[1] === ch);
          if (!e) { unusedPins.push(k2(p.x, p.y)); continue; }
          pinMap.set(pk(e.from[0], "out", e.from[1]), { x: p.x, y: p.y });
        }
        pinCells.add(k2(p.x, p.y));
        continue;
      }
      const k = Number(p.port.slice(1));
      if (p.port[0] === "i") { const e = inst.ins[k]; if (!e) return null; pinMap.set(pk(e.to[0], "in", e.to[1]), { x: p.x, y: p.y, face: p.face }); }
      else { const e = inst.outs[k]; if (!e) return null; pinMap.set(pk(e.from[0], "out", e.from[1]), { x: p.x, y: p.y }); }
      pinCells.add(k2(p.x, p.y));
    }
    if (pinMap.size !== inst.ins.length + inst.outs.length) return null;
    for (const k of unusedPins) keep.add(k);
    // Dangling outputs keep their cell empty.
    for (const e of ents) {
      if (e.type === "belt" || e.type === "under") continue;
      const info = M.get(e.type), o = info.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
      o.outputs.forEach(([x, y, f], j) => {
        const ch = info.td.sim.out_ch[j];
        const used = e.dock === undefined && usedOut.get(e.node).has(ch);
        const nx = e.x + x + STEP[f][0], ny = e.y + y + STEP[f][1];
        if (!used && !cells.has(k2(nx, ny)) && !pinCells.has(k2(nx, ny))) keep.add(k2(nx, ny));
      });
    }
    // Every pin must be reachable from outside the box, over free cells.
    let x0 = 0, y0 = 0, x1 = entry.w - 1, y1 = entry.h - 1;
    for (const k of [...keep, ...pinCells, ...cells]) { const [x, y] = k.split(",").map(Number); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
    const wall = (x, y) => cells.has(k2(x, y)) || keep.has(k2(x, y)) || pinCells.has(k2(x, y));
    const seen = new Set(), q = [];
    for (let x = x0 - 1; x <= x1 + 1; x++) for (const y of [y0 - 1, y1 + 1]) { seen.add(k2(x, y)); q.push([x, y]); }
    for (let y = y0; y <= y1; y++) for (const x of [x0 - 1, x1 + 1]) { seen.add(k2(x, y)); q.push([x, y]); }
    while (q.length) {
      const [x, y] = q.pop();
      for (const [dx, dy] of STEP) {
        const nx = x + dx, ny = y + dy, kk = k2(nx, ny);
        if (nx < x0 || ny < y0 || nx > x1 || ny > y1 || seen.has(kk) || wall(nx, ny)) continue;
        seen.add(kk); q.push([nx, ny]);
      }
      // Or by a tunnel under a wall (2..5, a free exit and a free cell
      // after it), as the router can: a seeded ring walls in some pins.
      for (const [dx, dy] of STEP) for (let j = 2; j <= 5; j++) {
        const ex = x + dx * j, ey = y + dy * j, ax = ex + dx, ay = ey + dy, ka = k2(ax, ay);
        if (ax < x0 - 1 || ay < y0 - 1 || ax > x1 + 1 || ay > y1 + 1) break;
        if (wall(ex, ey) || seen.has(ka)) continue;
        if (wall(ax, ay)) { if (pinCells.has(ka)) seen.add(ka); continue; }   // the exit feeds the pin
        seen.add(ka); q.push([ax, ay]);
      }
    }
    for (const k of pinCells) { const [x, y] = k.split(",").map(Number); if (!seen.has(k) && !STEP.some(([dx, dy]) => seen.has(k2(x + dx, y + dy)))) return null; }
    const xy = (k) => k.split(",").map(Number).map((v, i) => v - (i ? y0 : x0));
    const sh = (o) => ({ ...o, x: o.x - x0, y: o.y - y0 });
    const pm = new Map([...pinMap].map(([k, v]) => [k, sh(v)]));
    const insideDirect = new Set(entry.direct || []);
    const ix = new Map(inst.members.map((id, i) => [id, i]));
    for (const e of inst.internal) if (insideDirect.has(`${ix.get(e.from[0])}.${e.from[1]}>${ix.get(e.to[0])}.${e.to[1]}`)) macroDirect.add(e);
    return { macro: true, unit: true, w: x1 - x0 + 1, h: y1 - y0 + 1, ents: ents.map(sh), body: [...cells].map(xy), keep: [...keep].map(xy), pinMap: pm };
  }
  const dkey = (e) => `${e.from[0]}:${e.from[1]}>${e.to[0]}:${e.to[1]}`;
  if (opts.direct !== false) {
    const M = machineInfo(T);
    const plain = (n) => isMachine(n) && n.type !== "fifo";
    const cand = net.edges.filter(e => !e.seeds.length && e.from[0] !== e.to[0] && plain(byId.get(e.from[0])) && plain(byId.get(e.to[0])) && !macroOf.has(e.from[0]) && !macroOf.has(e.to[0]));
    const sameMod = (e) => byId.get(e.from[0]).mod !== undefined && byId.get(e.from[0]).mod === byId.get(e.to[0]).mod;
    cand.sort((a, b) => (sameMod(b) - sameMod(a)) || (a.from[0] - b.from[0]));
    const role = (dset) => (node, kind, ch) => {
      const n = byId.get(node);
      if (kind === "in") {
        if (n.consts[ch] !== undefined) return "const";
        return [...dset].some(e => e.to[0] === node && e.to[1] === ch) ? "direct" : "routed";
      }
      if ([...dset].some(e => e.from[0] === node && e.from[1] === ch)) return "direct";
      return usedOut.get(node).has(ch) ? "routed" : "unused";
    };
    const portOf = (e, kind, node, ch) => {
      const info = M.get(e.type), o = info.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
      const list = kind === "in" ? o.inputs : o.outputs, chs = kind === "in" ? info.td.sim.in_ch : info.td.sim.out_ch;
      const j = chs.indexOf(ch);
      const [x, y, f] = list[j];
      return { x: e.x + x, y: e.y + y, f };
    };
    const MAX_NODES = opts.unitMax ?? 12, MAX_SIDE = 16;
    for (const e of cand) {
      const ra = unitOf.get(e.from[0]), rb = unitOf.get(e.to[0]);
      if (ra === rb) continue;
      const A = units.get(ra), B = units.get(rb);
      let fixed, moverId, fixedRep, moverRep, moverIsConsumer;
      if (B.nodes.length === 1) { fixed = A; fixedRep = ra; moverId = e.to[0]; moverRep = rb; moverIsConsumer = true; }
      else if (A.nodes.length === 1) { fixed = B; fixedRep = rb; moverId = e.from[0]; moverRep = ra; moverIsConsumer = false; }
      else continue;
      if (fixed.nodes.length >= MAX_NODES) continue;
      const fixedEnts = entsOf(fixed.block);
      const fe = fixedEnts.find(x => x.node === (moverIsConsumer ? e.from[0] : e.to[0]) && x.dock === undefined);
      const fport = portOf(fe, moverIsConsumer ? "out" : "in", fe.node, moverIsConsumer ? e.from[1] : e.to[1]);
      const tx = fport.x + STEP[fport.f][0], ty = fport.y + STEP[fport.f][1];
      const dset = new Set([...direct, e]);
      const intended = new Set([...dset].map(dkey));
      const allowed = new Set(cand.filter(x => !dset.has(x)).map(dkey));
      let best = null;
      for (let d = 0; d < 4; d++) for (const fl of [false, true]) {
        const bm = blockFor(byId.get(moverId), d, fl);
        if (!bm) continue;
        const ments = entsOf(bm);
        const me = ments.find(x => x.dock === undefined);
        const mport = portOf(me, moverIsConsumer ? "in" : "out", moverId, moverIsConsumer ? e.to[1] : e.from[1]);
        if (mport.f !== opp(fport.f)) continue;
        const dx = tx - mport.x, dy = ty - mport.y;
        const merged = [...fixedEnts, ...ments.map(x => ({ ...x, x: x.x + dx, y: x.y + dy }))];
        const blk = assembleUnit(T, merged, role(dset), intended, allowed);
        if (!blk || blk.w > MAX_SIDE || blk.h > MAX_SIDE) continue;
        if (!best || blk.w * blk.h < best.w * best.h) best = blk;
      }
      if (!best) continue;
      direct.add(e);
      // Other connections that came for free, faces meeting.
      for (const k of best.edges) { const x = cand.find(c => dkey(c) === k); if (x) direct.add(x); }
      const nodes = [...fixed.nodes, moverId];
      units.delete(moverRep);
      units.set(fixedRep, { nodes, block: { ...best, unit: true } });
      for (const id of nodes) unitOf.set(id, fixedRep);
    }
  }
  // An edge between two machines of one unit that was not made direct has
  // its two pins inside the unit's box, which is fine: it is routed.
  const blocks = new Map([...units].map(([rep, u]) => [rep, u.block]));
  const repOf = (id) => unitOf.get(id) ?? id;

  // Columns per unit: the earliest of its machines'.
  const ucol = new Map();
  for (const n of net.nodes) {
    if (n.type === "seed") continue;
    const r = repOf(n.id);
    ucol.set(r, Math.min(ucol.get(r) ?? Infinity, col.get(n.id)));
  }

  // Order within columns by barycentre of neighbours, a few sweeps.
  const cols = Array.from({ length: nCols }, () => []);
  for (const [r, c] of ucol) cols[c].push(r);
  for (const c of cols) c.sort((a, b) => a - b);
  const nbrs = new Map([...ucol.keys()].map(r => [r, []]));
  for (const e of net.edges) {
    if (byId.get(e.from[0]).type === "seed") continue;
    const a = repOf(e.from[0]), b = repOf(e.to[0]);
    if (a === b) continue;
    nbrs.get(a).push(b); nbrs.get(b).push(a);
  }
  // Inputs and outputs keep their declaration order.
  cols[0].sort((a, b) => (byId.get(a).type === "input" ? byId.get(a).index : 1e9) - (byId.get(b).type === "input" ? byId.get(b).index : 1e9));
  for (let sweep = 0; sweep < 6; sweep++) {
    const rank = new Map();
    cols.forEach(c => c.forEach((id, i) => rank.set(id, i / Math.max(1, c.length - 1))));
    for (let ci = 1; ci < nCols - 1; ci++) {
      const bc = (id) => { const ns = nbrs.get(id).filter(x => rank.has(x)); return ns.length ? ns.reduce((s, x) => s + rank.get(x), 0) / ns.length : rank.get(id); };
      const val = new Map(cols[ci].map(id => [id, bc(id)]));
      cols[ci].sort((a, b) => val.get(a) - val.get(b));
      cols[ci].forEach((id, i) => rank.set(id, i / Math.max(1, cols[ci].length - 1)));
    }
  }

  // Edges crossing each gap, to size the channels.
  const cross = new Array(nCols).fill(0);
  for (const e of net.edges) {
    if (byId.get(e.from[0]).type === "seed" || direct.has(e)) continue;
    const a = ucol.get(repOf(e.from[0])), b = ucol.get(repOf(e.to[0]));
    // A back edge runs round the outside (the margins), so it does not
    // widen the channels it passes.
    if (e.back) continue;
    for (let g = Math.min(a, b); g < Math.max(a, b); g++) cross[g]++;
  }
  const backs = net.edges.filter(e => e.back).length;
  const VG = Math.round(2 * scale);
  const margin = Math.round((2 + Math.ceil(backs / 3)) * scale);

  const place = () => {
    const pos = new Map();
    let x = 0;
    let H = 0;
    const colX = [], colW = [];
    for (let ci = 0; ci < nCols; ci++) {
      const ids = cols[ci];
      const w = Math.max(1, ...ids.map(id => (blocks.get(id)?.w ?? 1)));
      colX.push(x); colW.push(w);
      let h = 0;
      for (const id of ids) h += (blocks.get(id)?.h ?? 1) + VG;
      H = Math.max(H, h);
      x += w + Math.round((2 + Math.ceil(cross[ci] * 0.5)) * scale);
    }
    const W = colX[nCols - 1] + 1;
    H += 2 * margin;
    for (let ci = 0; ci < nCols; ci++) {
      const ids = cols[ci];
      let h = 0;
      for (const id of ids) h += (blocks.get(id)?.h ?? 1) + VG;
      let y = margin + Math.floor((H - 2 * margin - h) / 2) + Math.floor(VG / 2);
      for (const id of ids) {
        const b = blocks.get(id);
        const bx = b ? colX[ci] + Math.floor((colW[ci] - b.w) / 2) : (ci === 0 ? 0 : W - 1);
        pos.set(id, { x: bx, y });
        y += (b?.h ?? 1) + VG;
      }
    }
    return { pos, W, H };
  };

  // Simulated annealing over unit positions and, for a lone machine, its
  // orientation (one of eight). The cost is every routed edge's pin-to-pin
  // distance plus lambda times the box's area; units keep a gap apart so
  // belts can pass. Turning happens here as well as before the annealing:
  // the turn pass chooses against the column placement, and a machine the
  // annealer then moves wants its pins facing where its partners went.
  function annealPlace(P0) {
    const gap = Math.max(1, Math.round(1.5 * scale));
    const reps = [...blocks.keys()];
    const pos = new Map(reps.map(r => [r, { ...P0.pos.get(r) }]));
    // The stubs: each on a side of the box (its outward direction: 0 east,
    // 1 north, 2 west, 3 south) at a coordinate along it (y on east and west,
    // x on north and south). The box is the units' extent plus a margin of
    // the gap, and one more line on a side that has stubs: they sit on it.
    const ioIds = [...net.ins, ...net.outs];
    const io = new Map(ioIds.map(id => [id, { side: P0.side?.get(id) ?? (byId.get(id).type === "input" ? 2 : 0), t: P0.pos.get(id).y }]));
    // Edges as two ends: { r, key } on a unit (the pin is looked up, so a
    // turned block moves it), or { io }.
    const end = (id, kind, ch) => {
      const n = byId.get(id);
      if (n.type === "input" || n.type === "output") return { io: id };
      return { r: repOf(id), key: pk(id, kind, ch) };
    };
    const es = [], esEdge = [];
    for (const e of net.edges) {
      if (direct.has(e) || byId.get(e.from[0]).type === "seed") continue;
      es.push([end(e.from[0], "out", e.from[1]), end(e.to[0], "in", e.to[1])]);
      esEdge.push(e);
    }
    const inc = new Map();
    const touch = (k, i) => { if (!inc.has(k)) inc.set(k, []); inc.get(k).push(i); };
    es.forEach(([a, b], i) => { for (const t of [a, b]) touch(t.r ?? `io${t.io}`, i); });
    // Copy trees: forks joined fork to fork (lower.js's fanout() chains them),
    // each carrying one value to all its leaves. Any leaf can feed any of the
    // tree's consumers: no fork depends on a consumer (a consumer upstream of
    // the tree's input would already have been a cycle), so handing the
    // leaves round is always acyclic, and every consumer still gets the value
    // once per activation. Seeded and back edges, and leaves made direct by
    // docking, stay put.
    const isFork = (id) => byId.get(id)?.label === "fork";
    const parent = new Map();
    const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    for (const n of net.nodes) if (isFork(n.id)) parent.set(n.id, n.id);
    for (const e of net.edges) if (isFork(e.from[0]) && isFork(e.to[0]) && e.to[1] === 0) parent.set(find(e.from[0]), find(e.to[0]));
    const treeLeaves = new Map();
    esEdge.forEach((e, i) => {
      if (!isFork(e.from[0]) || e.seeds.length || e.back) return;
      if (isFork(e.to[0]) && e.to[1] === 0 && find(e.to[0]) === find(e.from[0])) return;
      const t = find(e.from[0]);
      if (!treeLeaves.has(t)) treeLeaves.set(t, []);
      treeLeaves.get(t).push(i);
    });
    const trees = [...treeLeaves.values()].filter(l => l.length > 1);
    const nLeaves = trees.reduce((a, l) => a + l.length, 0);
    // Edges to stubs move with the box's edges, so any move that changes the
    // box re-prices them all: a unit's own list leaves them out.
    const ioEdges = es.map((_, i) => i).filter(i => es[i][0].io !== undefined || es[i][1].io !== undefined);
    const own = new Map([...inc].map(([k, ids]) => [k, ids.filter(i => es[i][0].io === undefined && es[i][1].io === undefined)]));
    // ...and its edges to stubs, which are all a move re-prices when the box
    // stays put: the rest of them have not moved. ioSum is their total.
    const ioOf = new Map([...inc].map(([k, ids]) => [k, ids.filter(i => es[i][0].io !== undefined || es[i][1].io !== undefined)]));
    let ioSum = 0;
    let bx0 = 0, bx1 = 0, by0 = 0, by1 = 0;
    // The units' extent (ux*), from which the box follows. A full pass, or
    // -- for one unit moved from (ox, oy, ow, oh) -- the extent grown by its
    // new rectangle when its old one touched no edge of the extent: the
    // same answer for a fraction of the work. A refused move puts the saved
    // values back rather than recomputing (state()/restore()).
    let ux0 = 0, ux1 = 0, uy0 = 0, uy1 = 0;
    const box = () => {
      const has = [false, false, false, false];
      for (const v of io.values()) has[v.side] = true;
      bx0 = ux0 - gap - (has[2] ? 1 : 0); bx1 = ux1 - 1 + gap + (has[0] ? 1 : 0);
      by0 = uy0 - gap - (has[3] ? 1 : 0); by1 = uy1 - 1 + gap + (has[1] ? 1 : 0);
    };
    const recompute = () => {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const r of reps) { const p = pos.get(r), b = blocks.get(r); x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + b.w); y1 = Math.max(y1, p.y + b.h); }
      ux0 = x0; ux1 = x1; uy0 = y0; uy1 = y1;
      box();
    };
    const recomputeFor = (r, ox, oy, ow, oh) => {
      if (ox === ux0 || oy === uy0 || ox + ow === ux1 || oy + oh === uy1) { recompute(); return; }
      const p = pos.get(r), b = blocks.get(r);
      ux0 = Math.min(ux0, p.x); uy0 = Math.min(uy0, p.y); ux1 = Math.max(ux1, p.x + b.w); uy1 = Math.max(uy1, p.y + b.h);
      box();
    };
    recompute();
    const clampT = (side, t) => (side === 0 || side === 2 ? Math.min(by1 - 1, Math.max(by0 + 1, t)) : Math.min(bx1 - 1, Math.max(bx0 + 1, t)));
    const ioAt = (v) => {
      const t = clampT(v.side, v.t);
      return v.side === 0 ? [bx1, t] : v.side === 2 ? [bx0, t] : v.side === 1 ? [t, by1] : [t, by0];
    };
    const at = (t) => {
      if (t.r !== undefined) { const p = pos.get(t.r), pin = blocks.get(t.r).pinMap.get(t.key); return [p.x + pin.x, p.y + pin.y]; }
      return ioAt(io.get(t.io));
    };
    // A unit end caches its position object and its pin, re-read only when
    // the unit's block changes (a turn): the map lookups were a tenth of a
    // Deep compile.
    const endX = (t) => {
      if (t.r === undefined) { const v = io.get(t.io); return v.side === 0 ? bx1 : v.side === 2 ? bx0 : clampT(v.side, v.t); }
      const b = blocks.get(t.r);
      if (b !== t.b) { t.b = b; t.pin = b.pinMap.get(t.key); t.p = pos.get(t.r); }
      return t.p.x + t.pin.x;
    };
    const endY = (t) => {
      if (t.r === undefined) { const v = io.get(t.io); return v.side === 1 ? by1 : v.side === 3 ? by0 : clampT(v.side, v.t); }
      return t.p.y + t.pin.y;               // endX() ran first and filled the cache
    };
    // A run's length weighs its loop weight (loops.js), 1 without one.
    const ew = esEdge.map(e => e.lw ?? 1);
    const len = (i) => { const e = es[i], a = e[0], b = e[1]; const ax = endX(a), ay = endY(a), bx = endX(b), by = endY(b); return ew[i] * (Math.abs(ax - bx) + Math.abs(ay - by)); };
    const sumLen = (ids) => { let s = 0; for (const i of ids) s += len(i); return s; };
    const clash = (r, x, y) => {
      const b = blocks.get(r);
      for (const o of reps) {
        if (o === r) continue;
        const ob = blocks.get(o), op = pos.get(o);
        if (x < op.x + ob.w + gap && op.x < x + b.w + gap && y < op.y + ob.h + gap && op.y < y + b.h + gap) return true;
      }
      return false;
    };
    // How far unit r at (x, y) intrudes on the others, gap included: zero
    // exactly when clash() is false.
    const overlap = (r, x, y) => {
      const b = blocks.get(r);
      let s = 0;
      for (const o of reps) {
        if (o === r) continue;
        const ob = blocks.get(o), op = pos.get(o);
        const ox = Math.min(x + b.w, op.x + ob.w) + gap - Math.max(x, op.x);
        if (ox <= 0) continue;
        const oy = Math.min(y + b.h, op.y + ob.h) + gap - Math.max(y, op.y);
        if (oy > 0) s += ox * oy;
      }
      return s;
    };
    const bbox = () => (bx1 - bx0 + 1) * (by1 - by0 + 1);
    // Two stubs on one side keep a cell between them.
    const stubClash = (id, side, t) => {
      const tt = clampT(side, t);
      for (const [o, v] of io) if (o !== id && v.side === side && Math.abs(clampT(side, v.t) - tt) < 2) return true;
      return false;
    };
    // The area term. Wire length here is pin-to-pin distance before routing
    // and the box is before the squeeze, so the weight that balances them is
    // not the score's: 0.16 x the score's weight keeps the default (0.25 a
    // cell) where it was measured best (CLAUDE.md, "Measuring layout").
    const lambda = 0.16 * cellWeight(opts);
    let s = (opts.seed ?? 0) + 0x9e3779b9 >>> 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    // Which units may turn: a lone machine (a unit's orientation is fixed by
    // its docking; a queue's serpentine has one).
    // A one-member macro is not a lone machine: turning it as one would put
    // a bare machine in place of the block, its belts and tokens lost.
    const turnable = opts.annealTurn === false ? [] : reps.filter(r => units.get(r)?.nodes.length === 1 && !units.get(r).block?.macro && byId.get(r).type !== "fifo");
    const pTurn = turnable.length ? 0.25 * turnable.length / reps.length : 0;
    const anySide = opts.stubSides !== "lr";
    const pSwap = !opts.copySwap || !nLeaves ? 0 : 0.5 * nLeaves / (nLeaves + reps.length);
    let cost = es.reduce((a, _, i) => a + len(i), 0) + lambda * bbox();
    let T = Math.max(2, cost / Math.max(1, es.length) / 2) * (opts.t0Scale ?? 1);
    const rounds = opts.annealRounds ?? 60, per = 30 * (reps.length + ioIds.length);
    let R = Math.max(4, Math.round(Math.ceil(Math.sqrt(reps.length)) * 4 * (opts.r0Scale ?? 1)));
    // Make a soft placement legal: each unit that intrudes, biggest first,
    // moves to the nearest place (in rings of growing Manhattan radius) where
    // it clashes with nothing.
    function legalize() {
      const order = [...reps].sort((a, b) => blocks.get(b).w * blocks.get(b).h - blocks.get(a).w * blocks.get(a).h);
      for (const r of order) {
        const p = pos.get(r);
        if (!clash(r, p.x, p.y)) continue;
        let done = false;
        for (let rad = 1; !done && rad < 1000; rad++) {
          for (let dx = -rad; dx <= rad && !done; dx++) {
            const dy = rad - Math.abs(dx);
            for (const sy of dy ? [dy, -dy] : [0]) {
              if (!clash(r, p.x + dx, p.y + sy)) { p.x += dx; p.y += sy; done = true; break; }
            }
          }
        }
      }
      recompute();
    }
    const accept = (d) => d <= 0 || rnd() < Math.exp(-d / T);
    // Soft placement (on unless opts.soft is false): for the first softRounds
    // the gap rule is a penalty, mu per cell of intrusion, rising each round;
    // then everything is legalised and the rest of the rounds are hard.
    const softRounds = opts.soft !== false ? Math.round(rounds * (opts.softFrac ?? 0.5)) : 0;
    let mu = opts.mu0 ?? 0.05;
    if (!softRounds) legalize();       // a start from forcePlace may overlap
    // A move's change in cost: `fn` makes the move and returns its overlap
    // change (or null to refuse); `undo` puts it back.
    // `mine`: the moved thing's own edges to stubs (the only ones that can
    // change unless the box does). Lengths are whole numbers, so ioSum is
    // exactly the sum it stands for and every decision is the same.
    // `r`: the unit the move shifts or turns, if any (a stub's move leaves
    // the units' extent alone).
    const tryMove = (ids, mine, fn, undo, r) => {
      const x0 = bx0, x1 = bx1, y0 = by0, y1 = by1, u0 = ux0, u1 = ux1, v0 = uy0, v1 = uy1;
      let ox, oy, ow, oh;
      if (r !== undefined) { const p = pos.get(r), b = blocks.get(r); ox = p.x; oy = p.y; ow = b.w; oh = b.h; }
      const mineBefore = sumLen(mine);
      const before = sumLen(ids) + ioSum + lambda * bbox();
      const dov = fn();
      if (dov === null) return;
      if (r !== undefined) recomputeFor(r, ox, oy, ow, oh); else box();
      const io2 = x0 === bx0 && x1 === bx1 && y0 === by0 && y1 === by1 ? ioSum - mineBefore + sumLen(mine) : sumLen(ioEdges);
      const d = sumLen(ids) + io2 + lambda * bbox() - before + mu * dov;
      if (accept(d)) { cost += d; ioSum = io2; }
      else { undo(); bx0 = x0; bx1 = x1; by0 = y0; by1 = y1; ux0 = u0; ux1 = u1; uy0 = v0; uy1 = v1; }
    };
    const NONE = [];
    for (let round = 0; round < rounds; round++) {
      const soft = round < softRounds;
      if (round === softRounds && softRounds) legalize();
      ioSum = sumLen(ioEdges);
      for (let m = 0; m < per; m++) {
        if (ioIds.length && rnd() < ioIds.length / (reps.length + ioIds.length)) {
          // A stub: along its side, or (now and then) onto another side,
          // keeping its place as near as that side allows.
          const id = ioIds[Math.floor(rnd() * ioIds.length)];
          const v = io.get(id), old = { ...v };
          let side = v.side, t = clampT(v.side, v.t);
          if (anySide && rnd() < 0.2) {
            const [x, y] = ioAt(v);
            side = Math.floor(rnd() * 4);
            t = side === 0 || side === 2 ? y : x;
          } else t += Math.round((rnd() * 2 - 1) * R);
          if (stubClash(id, side, t)) continue;
          tryMove(NONE, ioOf.get(`io${id}`) || NONE, () => { v.side = side; v.t = t; return 0; }, () => { v.side = old.side; v.t = old.t; });
          continue;
        }
        if (pSwap && rnd() < pSwap) {
          // Hand two leaves of one copy tree to each other's consumers.
          const l = trees[Math.floor(rnd() * trees.length)];
          const i = l[Math.floor(rnd() * l.length)], j = l[Math.floor(rnd() * l.length)];
          if (i === j) continue;
          const before = len(i) + len(j);
          const a = es[i][0], b = es[j][0];
          es[i][0] = b; es[j][0] = a;
          const d = len(i) + len(j) - before;
          if (!accept(d)) { es[i][0] = a; es[j][0] = b; continue; }
          cost += d;
          const fi = esEdge[i].from; esEdge[i].from = esEdge[j].from; esEdge[j].from = fi;
          if (a.r !== b.r) {
            for (const m of [inc, own, ioOf]) {
              const la = m.get(a.r), lb = m.get(b.r);
              if (la?.includes(i)) la[la.indexOf(i)] = j;
              if (lb?.includes(j)) lb[lb.indexOf(j)] = i;
            }
          }
          ioSum = sumLen(ioEdges);
          continue;
        }
        if (pTurn && rnd() < pTurn) {
          // Turn a lone machine about its middle.
          const r = turnable[Math.floor(rnd() * turnable.length)];
          const nb = blockFor(byId.get(r), Math.floor(rnd() * 4), rnd() < 0.5);
          const ob = blocks.get(r);
          if (!nb || nb === ob) continue;
          const p = pos.get(r), ox = p.x, oy = p.y;
          const nx = ox + Math.floor((ob.w - nb.w) / 2), ny = oy + Math.floor((ob.h - nb.h) / 2);
          tryMove(own.get(r) || NONE, ioOf.get(r) || NONE, () => {
            let dov = 0;
            if (soft) { dov -= overlap(r, ox, oy); blocks.set(r, nb); dov += overlap(r, nx, ny); }
            else { blocks.set(r, nb); if (clash(r, nx, ny)) { blocks.set(r, ob); return null; } }
            p.x = nx; p.y = ny;
            return dov;
          }, () => { blocks.set(r, ob); p.x = ox; p.y = oy; }, r);
          if (blocks.get(r) === nb) units.get(r).block = nb;
          continue;
        }
        const r = reps[Math.floor(rnd() * reps.length)];
        const p = pos.get(r), x = p.x + Math.round((rnd() * 2 - 1) * R), y = p.y + Math.round((rnd() * 2 - 1) * R);
        const ox = p.x, oy = p.y;
        tryMove(own.get(r) || NONE, ioOf.get(r) || NONE, () => {
          let dov = 0;
          if (soft) dov = overlap(r, x, y) - overlap(r, ox, oy);
          else if (clash(r, x, y)) return null;
          p.x = x; p.y = y;
          return dov;
        }, () => { p.x = ox; p.y = oy; }, r);
      }
      T *= 0.9;
      R = Math.max(1, Math.round(R * 0.93));
      if (soft) mu *= opts.muGrow ?? 1.25;
    }
    if (softRounds >= rounds) legalize();
    // Normalise: the box from (0, 0). Stubs on one side are spread two
    // apart first: clamping to a box that shrank under them can stack two
    // on one cell. Past the end of the side, the box grows.
    recompute();
    for (let sd = 0; sd < 4; sd++) {
      const on = [...io.values()].filter(v => v.side === sd).sort((a, b) => clampT(sd, a.t) - clampT(sd, b.t));
      let last = -Infinity;
      for (const v of on) { v.t = Math.max(clampT(sd, v.t), last + 2); last = v.t; }
      if (on.length) {
        if (sd === 0 || sd === 2) by1 = Math.max(by1, last + 1); else bx1 = Math.max(bx1, last + 1);
      }
    }
    const out = new Map(), side = new Map();
    for (const r of reps) { const p = pos.get(r); out.set(r, { x: p.x - bx0, y: p.y - by0 }); }
    for (const [id, v] of io) { const t = v.t, [x, y] = v.side === 0 ? [bx1, t] : v.side === 2 ? [bx0, t] : v.side === 1 ? [t, by1] : [t, by0]; out.set(id, { x: x - bx0, y: y - by0 }); side.set(id, v.side); }
    return { pos: out, W: bx1 - bx0 + 1, H: by1 - by0 + 1, side };
  }

  // The springs (opts.force): settle the units as rigid bodies off the grid
  // (force.js), then snap each to the cell nearest its centre, turned to the
  // orientation whose pins sit nearest their partners there. The result may
  // overlap; the annealer (soft) or its legaliser sorts that out.
  function forcePlace(P0) {
    const reps = [...blocks.keys()];
    const ri = new Map(reps.map((r, i) => [r, i]));
    const units = reps.map(r => {
      const b = blocks.get(r), p = P0.pos.get(r);
      return { w: b.w, h: b.h, x: p.x + b.w / 2, y: p.y + b.h / 2, turn: unitsMap.get(r)?.nodes.length === 1 && !b.macro && byId.get(r).type !== "fifo" };
    });
    const pins = [], edges = [], ioPin = new Map();
    const pinOf = (id, kind, ch) => {
      const n = byId.get(id);
      if (n.type === "input" || n.type === "output") {
        if (!ioPin.has(id)) { const p = P0.pos.get(id); ioPin.set(id, pins.length); pins.push({ u: -1, qx: p.x, qy: p.y, side: n.type === "input" ? -1 : 1, io: id }); }
        return ioPin.get(id);
      }
      const r = repOf(id), b = blocks.get(r), pin = b.pinMap.get(pk(id, kind, ch));
      pins.push({ u: ri.get(r), qx: pin.x + 0.5 - b.w / 2, qy: pin.y + 0.5 - b.h / 2, key: pk(id, kind, ch) });
      return pins.length - 1;
    };
    for (const e of net.edges) {
      if (direct.has(e) || byId.get(e.from[0]).type === "seed") continue;
      edges.push([pinOf(e.from[0], "out", e.from[1]), pinOf(e.to[0], "in", e.to[1])]);
    }
    const gap = Math.max(1, Math.round(1.5 * scale));
    const res = forceSettle({ units, pins, edges }, { gap, seed: opts.seed, steps: opts.forceSteps, gravity: opts.gravity, repel: opts.repel });
    // Partner positions, continuous, for choosing each unit's orientation.
    const where = (i) => {
      const p = pins[i];
      if (p.u < 0) return [res.io[i].x, res.io[i].y];
      const c = Math.cos(res.th[p.u]), sn = Math.sin(res.th[p.u]);
      return [res.x[p.u] + c * p.qx - sn * p.qy, res.y[p.u] + sn * p.qx + c * p.qy];
    };
    const partners = new Map();     // unit index -> [[key, [x, y]]]
    for (const [a, b] of edges) for (const [m, o] of [[a, b], [b, a]]) {
      const u = pins[m].u;
      if (u < 0) continue;
      if (!partners.has(u)) partners.set(u, []);
      partners.get(u).push([pins[m].key, where(o)]);
    }
    const pos = new Map();
    reps.forEach((r, i) => {
      let b = blocks.get(r);
      if (units[i].turn) {
        let best = null;
        for (let d = 0; d < 4; d++) for (const fl of [false, true]) {
          const nb = blockFor(byId.get(r), d, fl);
          if (!nb) continue;
          const x0 = res.x[i] - nb.w / 2, y0 = res.y[i] - nb.h / 2;
          let c = 0;
          for (const [key, [ox, oy]] of partners.get(i) || []) { const pin = nb.pinMap.get(key); c += Math.abs(x0 + pin.x + 0.5 - ox) + Math.abs(y0 + pin.y + 0.5 - oy); }
          if (!best || c < best.c) best = { c, nb };
        }
        if (best) { b = best.nb; blocks.set(r, b); unitsMap.get(r).block = b; }
      }
      pos.set(r, { x: Math.round(res.x[i] - b.w / 2), y: Math.round(res.y[i] - b.h / 2) });
    });
    let x0 = Infinity, y0 = Infinity, W = 0, H = 0;
    for (const r of reps) { x0 = Math.min(x0, pos.get(r).x); y0 = Math.min(y0, pos.get(r).y); }
    for (const p of pins) if (p.u < 0) y0 = Math.min(y0, Math.round(res.io[pins.indexOf(p)].y));
    const dx = gap + 1 - x0, dy = gap - y0;
    const out = new Map();
    for (const r of reps) { const p = pos.get(r); out.set(r, { x: p.x + dx, y: p.y + dy }); W = Math.max(W, p.x + dx + blocks.get(r).w); H = Math.max(H, p.y + dy + blocks.get(r).h); }
    W += gap + 1;
    // Stubs: their settled heights, kept two apart on each side.
    for (const side of ["input", "output"]) {
      const ids = (side === "input" ? net.ins : net.outs).filter(id => ioPin.has(id));
      const ys = ids.map(id => [id, Math.round(res.io[ioPin.get(id)].y) + dy]).sort((a, b) => a[1] - b[1]);
      let last = -Infinity;
      for (const [id, y] of ys) { const yy = Math.max(y, last + 2); out.set(id, { x: side === "input" ? 0 : W - 1, y: yy }); last = yy; H = Math.max(H, yy + 1); }
    }
    for (const id of [...net.ins, ...net.outs]) if (!out.has(id)) out.set(id, P0.pos.get(id));
    H += gap;
    return { pos: out, W, H };
  }

  // Turn each lone machine to the orientation that shortens its wires,
  // against the others' first positions.
  let P = place();
  const pinXY = (id, kind, ch) => {
    const n = byId.get(id), r = repOf(id), p = P.pos.get(r);
    if (!isMachine(n)) return [p.x, p.y];
    const pin = blocks.get(r).pinMap.get(pk(id, kind, ch));
    return pin ? [p.x + pin.x, p.y + pin.y] : [p.x, p.y];
  };
  if (opts.turn !== false) {
    for (let pass = 0; pass < 2; pass++) {
      for (const n of net.nodes) {
        if (!isMachine(n) || n.type === "fifo" || units.get(repOf(n.id)).nodes.length > 1 || units.get(repOf(n.id)).block?.macro) continue;
        const p = P.pos.get(n.id), cur = blocks.get(n.id);
        const ends = net.edges.filter(e => (e.from[0] === n.id || e.to[0] === n.id) && byId.get(e.from[0]).type !== "seed");
        let best = null;
        for (let d = 0; d < 4; d++) for (const fl of [false, true]) {
          const b = blockFor(n, d, fl);
          if (!b) continue;
          let cost = 0;
          const cx = p.x + Math.floor((cur.w - b.w) / 2), cy = p.y;
          for (const e of ends) {
            const mine = e.from[0] === n.id ? ["out", e.from[1]] : ["in", e.to[1]];
            const other = e.from[0] === n.id ? pinXY(e.to[0], "in", e.to[1]) : pinXY(e.from[0], "out", e.from[1]);
            const pin = b.pinMap.get(pk(n.id, mine[0], mine[1]));
            if (!pin) continue;
            const ax = cx + pin.x, ay = cy + pin.y;
            // Distance, plus a little for the pin facing away from the other end.
            cost += Math.abs(ax - other[0]) + Math.abs(ay - other[1]);
            const out = mine[0] === "out";
            if (out ? other[0] < ax : other[0] > ax) cost += 1;
          }
          cost += (b.w * b.h) * 0.05;
          if (!best || cost < best.cost - 1e-9) best = { cost, b };
        }
        if (best) { blocks.set(n.id, best.b); units.get(n.id).block = best.b; }
      }
      P = place();
    }
  }

  // Pack the units in 2D: simulated annealing from the column placement,
  // on wire length (each routed edge's pin-to-pin distance) plus the box's
  // area, with every two units at least a gap apart so belts can pass.
  if (opts.force && blocks.size > 1) P = forcePlace(P);
  if (opts.anneal !== false && blocks.size > 1) P = annealPlace(P);

  // --- the routing grid ---
  const W = P.W, H = P.H;
  const N = W * H;
  const idx = (x, y) => y * W + x;
  const inside = (x, y) => x >= 0 && y >= 0 && x < W && y < H;
  const solid = new Uint8Array(N);       // a machine's body
  const owner = new Int32Array(N).fill(-1);   // -1 free, -2 kept empty, k: net k's pin
  const entries = [], at = new Map(), macroTunnels = [];
  for (const [id, b] of blocks) {
    const p = P.pos.get(id);
    for (const [x, y] of b.body) solid[idx(p.x + x, p.y + y)] = 1;
    for (const [x, y] of b.keep) owner[idx(p.x + x, p.y + y)] = -2;
    const base = entries.length;
    for (const e of b.ents) {
      if (e.macro) {
        // A macro's own belt or tunnel end; partners index its ents.
        entries.push({ type: e.type, dx: p.x + e.x, dy: p.y + e.y, dir: e.dir, flip: false, exit: e.exit, partner: e.partner === null ? null : base + e.partner, emit: null, seed: e.seed, macroMod: e.mod, ...(e.lw !== undefined && e.lw !== 1 ? { lw: e.lw } : {}) });
        if (e.type === "under" && e.exit) macroTunnels.push([entries[base + e.partner], entries[entries.length - 1]]);
        continue;
      }
      const dock = e.dock !== undefined || (e.ch !== undefined && !b.unit);
      if (!dock && e.type !== "belt") at.set(e.node, entries.length);
      const forCh = e.forCh ?? e.ch;
      entries.push({ type: e.type, dx: p.x + e.x, dy: p.y + e.y, dir: e.dir, flip: e.flip, exit: false, partner: null, emit: e.type === "source" ? e.emit : null, seed: null, ...(dock ? { constFor: [e.node, forCh] } : { node: e.node }) });
    }
  }

  // Nets: one per edge. A stub's side is its outward direction: an input's
  // belt never faces it, an output's ends facing it.
  const ioSide = (id) => P.side?.get(id) ?? (byId.get(id).type === "input" ? 2 : 0);
  const nets = [];
  const pins = { ins: [], outs: [] };
  for (const id of net.ins) { const n = byId.get(id), p = P.pos.get(id); pins.ins.push({ name: n.name, x: p.x, y: p.y, node: id, side: ioSide(id) }); }
  for (const id of net.outs) { const n = byId.get(id), p = P.pos.get(id); pins.outs.push({ name: n.name, x: p.x, y: p.y, node: id, side: ioSide(id) }); }
  const seedBelts = [];
  for (const e of net.edges) {
    const src = byId.get(e.from[0]), dst = byId.get(e.to[0]);
    let to;
    if (dst.type === "output") { const p = P.pos.get(dst.id); to = { x: p.x, y: p.y, face: ioSide(dst.id) }; }
    else if (direct.has(e)) continue;
    else { const r = repOf(dst.id), p = P.pos.get(r), pin = blocks.get(r).pinMap.get(pk(dst.id, "in", e.to[1])); to = { x: p.x + pin.x, y: p.y + pin.y, face: pin.face }; }
    if (src.type === "seed") { seedBelts.push({ ...to, seeds: e.seeds }); continue; }
    let from;
    if (src.type === "input") { const p = P.pos.get(src.id); from = { x: p.x, y: p.y, input: true, side: ioSide(src.id) }; }
    else { const r = repOf(src.id), p = P.pos.get(r), pin = blocks.get(r).pinMap.get(pk(src.id, "out", e.from[1])); from = { x: p.x + pin.x, y: p.y + pin.y }; }
    nets.push({ e, from, to, path: null });
  }
  nets.forEach((nt, k) => {
    for (const c of [nt.from, nt.to]) {
      const i = idx(c.x, c.y);
      if (owner[i] >= 0 && owner[i] !== k) throw new Error(`internal: pin ${c.x},${c.y} claimed twice`);
      owner[i] = k;
    }
  });
  for (const s of seedBelts) {
    const i = idx(s.x, s.y);
    if (owner[i] !== -1) throw new Error("internal: a seed's pin is taken");
    owner[i] = -3;
    entries.push({ type: "belt", dx: s.x, dy: s.y, dir: s.face, flip: false, exit: false, partner: null, emit: null, seed: s.seeds[0] ?? 0 });
  }

  // --- negotiated-congestion routing ---
  const hist = new Float32Array(N);
  const occ = new Int32Array(N);
  // Tunnels: two on one line facing the same way must not overlap, ends
  // included. The board pairs an end with the nearest *unpaired* match and
  // the stamp names every partner, so nested or interleaved tunnels work
  // here -- but Factorio pairs with the nearest match, paired or not, and
  // would join them wrongly, so the compiler keeps to that rule. A span is a
  // resource like a cell, one layer per facing (opts.tunnelRule "axis": one
  // per axis, so opposite-facing tunnels may not weave either), negotiated
  // with the same present and history prices.
  const ugLayer = (d) => (opts.tunnelRule === "axis" ? d & 1 : d);
  const ugOcc = new Int32Array(N * 4), ugHist = new Float32Array(N * 4);
  const spanOf = (path) => {
    const out = [];
    path.forEach((c, i) => {
      if (c.kind !== "in") return;
      const e = path[i + 1], L = ugLayer(c.dir);
      for (let x = c.x, y = c.y; ; x += STEP[c.dir][0], y += STEP[c.dir][1]) { out.push(idx(x, y) * 4 + L); if (x === e.x && y === e.y) break; }
    });
    return out;
  };
  const ugCost = (x, y, d, j) => {
    const L = ugLayer(d);
    let c = 0;
    for (let t = 0; t <= j; t++) { const u = idx(x + STEP[d][0] * t, y + STEP[d][1] * t) * 4 + L; c += (1 + ugHist[u]) * pres * ugOcc[u] * 4 + ugHist[u]; }
    return c;
  };
  // A macro's tunnels are fixed: external tunnels on their lines must keep
  // clear of them too.
  for (const [a, b] of macroTunnels) {
    const L = ugLayer(b.dir);
    for (let x = a.dx, y = a.dy; ; x += STEP[b.dir][0], y += STEP[b.dir][1]) { ugOcc[idx(x, y) * 4 + L]++; if (x === b.dx && y === b.dy) break; }
  }
  let pres = 0.5;
  // A tunnel costs more than the belts it replaces, so the router uses one
  // to cross something, not to save belts on an open straight run.
  // UG 5 measured best (7 before: -1.6% over 12 seeds; 4 and below lose
  // area, since tunnel ends block the squeeze). See CLAUDE.md, "Experiments
  // on the score".
  const TURN = opts.turnCost ?? 0.15, UG = opts.ugCost ?? 5;
  const passable = (x, y, k) => inside(x, y) && !solid[idx(x, y)] && (owner[idx(x, y)] === -1 || owner[idx(x, y)] === k);
  const cost = (i, mine) => (1 + hist[i]) * (1 + pres * (occ[i] - (mine ? 1 : 0)));

  // One net's path. With `need` > 1 (an edge seeded with that many tokens)
  // the path must hold that many belts: the state then also counts the
  // cells so far (capped at need), and tunnels are off, since a seed sits
  // on a belt.
  // The search's arrays, made once and stamped per search: allocating and
  // filling them per route was a fifth of a Deep compile.
  const maxLV = Math.max(1, ...nets.map(nt => nt.e.seeds.length));
  const RSZ = N * 5 * maxLV;
  const rg = new Float64Array(RSZ), rprev = new Int32Array(RSZ), rhow = new Int8Array(RSZ), rstamp = new Uint32Array(RSZ);
  let rgen = 0;
  function route(k, extra = null) {
    const nt = nets[k];
    const S = nt.from, D = nt.to;
    const sI = idx(S.x, S.y), dI = idx(D.x, D.y);
    const need = Math.max(1, nt.e.seeds.length);
    const LV = need;                       // levels: cells so far, 1..need (capped)
    const gen = ++rgen;
    const gOf = (s) => (rstamp[s] === gen ? rg[s] : Infinity);
    const setG = (s, v, p, j) => { rstamp[s] = gen; rg[s] = v; rprev[s] = p; rhow[s] = j; };
    const heap = new Heap();
    const hh = (x, y) => Math.abs(x - D.x) + Math.abs(y - D.y);
    const enc = (ci, a, l) => (ci * 5 + a) * LV + (l - 1);
    const s0 = enc(sI, 4, 1);
    setG(s0, 0, -1, 0);
    heap.push(hh(S.x, S.y), s0);
    let goal = -1;
    const extraCost = (i) => (extra ? extra[i] : 0);
    while (heap.size) {
      const key = heap.k[0];
      const st = heap.pop();
      const l = (st % LV) + 1, rest = (st - (l - 1)) / LV;
      const ci = Math.floor(rest / 5), a = rest % 5;
      const cx = ci % W, cy = Math.floor(ci / W);
      const gs = rg[st];
      // A stale entry (the state was reached more cheaply since): expanding
      // it again relaxes nothing, so skip it.
      if (key > gs + hh(cx, cy) + 1e-9) continue;
      if (ci === dI) {
        if ((a === 4 || a !== opp(D.face)) && l >= need) { goal = st; break; }
        continue;                                   // the target ends the path
      }
      for (let d = 0; d < 4; d++) {
        if (a !== 4 && d === opp(a)) continue;
        if (ci === sI && S.input && d === S.side) continue;      // an input stub never faces off the edge
        const turn = a !== 4 && d !== a ? TURN : 0;
        const nx = cx + STEP[d][0], ny = cy + STEP[d][1];
        if (passable(nx, ny, k) && idx(nx, ny) !== sI) {
          const ni = idx(nx, ny), ns = enc(ni, d, Math.min(need, l + 1));
          const ng = gs + cost(ni, false) + turn + extraCost(ni);
          if (ng < gOf(ns)) { setG(ns, ng, st, 0); heap.push(ng + hh(nx, ny), ns); }
        }
        // An underground jump: entrance here, exit 2..5 on, then straight on.
        if (ci === sI || ci === dI || need > 1) continue;
        // Head on (opts.headOn): the belt into an entrance runs along the
        // tunnel's own axis, never into its side. opts.straightExits also
        // has the belt out of an exit carry on along it before it may turn,
        // so a jump lands one cell past that belt (`how` j + 8) unless it is
        // the run's last and already faces on. Off by default: it cost +22%
        // and 3x the time (many programs stop routing at the tightest
        // spacing).
        if (opts.headOn && d !== a) continue;
        for (let j = 2; j <= 5; j++) {
          const ex = cx + STEP[d][0] * j, ey = cy + STEP[d][1] * j;
          const ax = ex + STEP[d][0], ay = ey + STEP[d][1];
          if (!inside(ax, ay)) break;
          if (idx(ex, ey) === dI || idx(ex, ey) === sI || idx(ax, ay) === sI || !passable(ex, ey, k) || !passable(ax, ay, k)) continue;
          const ei = idx(ex, ey), ai = idx(ax, ay);
          let ng = gs + cost(ei, false) + cost(ai, false) + UG + turn + extraCost(ei) + extraCost(ai) + ugCost(cx, cy, d, j);
          let ns = enc(ai, d, 1), lx = ax, ly = ay, hw = j;
          if (opts.straightExits && ai === dI) { if (D.face !== d) continue; }
          else if (opts.straightExits) {
            lx = ax + STEP[d][0]; ly = ay + STEP[d][1];
            if (!inside(lx, ly) || idx(lx, ly) === sI || !passable(lx, ly, k)) continue;
            const bi = idx(lx, ly);
            ng += cost(bi, false) + extraCost(bi);
            ns = enc(bi, d, 1); hw = j + 8;
          }
          if (ng < gOf(ns)) { setG(ns, ng, st, hw); heap.push(ng + hh(lx, ly), ns); }
        }
      }
    }
    if (goal < 0) return null;
    // Back out the path: [{ x, y, kind: "belt" | "in" | "out", dir }].
    const rev = [];
    let st = goal;
    while (st !== -1) { rev.push(st); st = rprev[st]; }
    rev.reverse();
    const cellOf = (st) => Math.floor(Math.floor(st / LV) / 5);
    const path = [];
    for (let i = 0; i < rev.length; i++) {
      const ci = cellOf(rev[i]), x = ci % W, y = Math.floor(ci / W);
      const nextSt = rev[i + 1];
      if (nextSt === undefined) { path.push({ x, y, kind: "belt", dir: D.face }); break; }
      const d = Math.floor(nextSt / LV) % 5, hw = rhow[nextSt], j = hw & 7;
      if (j === 0) path.push({ x, y, kind: "belt", dir: d });
      else {
        path.push({ x, y, kind: "in", dir: d });
        path.push({ x: x + STEP[d][0] * j, y: y + STEP[d][1] * j, kind: "out", dir: d });
        // Head on: the exit's straight belt, the cell the jump passed.
        if (hw & 8) path.push({ x: x + STEP[d][0] * (j + 1), y: y + STEP[d][1] * (j + 1), kind: "belt", dir: d });
      }
    }
    // A path may not use a surface cell twice. (Mostly a long seeded ring
    // spiralling to make up its length: try again with its own cells dear.)
    const seen = new Set();
    for (const c of path) {
      const kk = idx(c.x, c.y);
      if (seen.has(kk)) {
        if ((extra?.tries ?? 0) >= 6) return null;
        const e2 = extra ? extra : Object.assign(new Float32Array(N), { tries: 0 });
        for (const q of path) e2[idx(q.x, q.y)] += 3;
        e2.tries++;
        return route(k, e2);
      }
      seen.add(kk);
    }
    return path;
  }

  const order = nets.map((_, k) => k);
  const iters = opts.iterations || 40;
  let ok = false;
  for (let it = 0; it < iters; it++) {
    for (const k of order) {
      const nt = nets[k];
      if (nt.path) { for (const c of nt.path) occ[idx(c.x, c.y)]--; for (const u of nt.spans) ugOcc[u]--; }
      nt.path = route(k);
      if (!nt.path) { const e = new Error(`could not route edge ${JSON.stringify(nt.e.from)} -> ${JSON.stringify(nt.e.to)}`); e.routing = true; throw e; }
      for (const c of nt.path) occ[idx(c.x, c.y)]++;
      nt.spans = spanOf(nt.path);
      for (const u of nt.spans) ugOcc[u]++;
    }
    let over = 0;
    for (let i = 0; i < N; i++) if (occ[i] > 1) { over++; hist[i] += 1; }
    for (let u = 0; u < ugOcc.length; u++) if (ugOcc[u] > 1) { over++; ugHist[u] += 1; }
    if (!over) { ok = true; break; }
    pres *= 1.6;
  }
  if (!ok) { const e = new Error("routing did not converge"); e.routing = true; throw e; }


  // --- entries for the paths ---
  for (const nt of nets) {
    let pending = null;
    const pathEntries = [];
    nt.path.forEach((c, i) => {
      const seed = i < nt.e.seeds.length ? nt.e.seeds[i] : null;
      const edge = nt.e;
      if (c.kind === "belt") entries.push({ type: "belt", dx: c.x, dy: c.y, dir: c.dir, flip: false, exit: false, partner: null, emit: null, seed, edge });
      else if (c.kind === "in") { pending = entries.length; entries.push({ type: "under", dx: c.x, dy: c.y, dir: c.dir, flip: false, exit: false, partner: null, emit: null, seed: null, edge }); }
      else { entries[pending].partner = entries.length; entries.push({ type: "under", dx: c.x, dy: c.y, dir: c.dir, flip: false, exit: true, partner: pending, emit: null, seed: null, edge }); }
      pathEntries.push(entries[entries.length - 1]);
    });
    pathEntries.forEach((e, i) => { e.prevE = pathEntries[i - 1] || null; e.nextE = pathEntries[i + 1] || null; e.pinEnd = i === 0 || i === pathEntries.length - 1; });
    nt.first = pathEntries[0]; nt.last = pathEntries[pathEntries.length - 1];
    if (nt.e.seeds.length > nt.path.filter(c => c.kind === "belt").length) throw new Error("internal: more seeds than belts");
  }
  // Pins follow their belts through the squeeze.
  for (const p of pins.ins) p.e = nets.find(nt => nt.from.input && nt.from.x === p.x && nt.from.y === p.y)?.first;
  for (const p of pins.outs) p.e = nets.find(nt => nt.to.x === p.x && nt.to.y === p.y)?.last;
  const keep = [];
  for (let i = 0; i < N; i++) if (owner[i] === -2) keep.push({ x: i % W, y: Math.floor(i / W) });
  const sq = opts.squeeze === false ? { entries, w: W, h: H } : squeeze(T, entries, keep, W, H, !!opts.straightExits);
  for (const p of [...pins.ins, ...pins.outs]) if (p.e) { p.x = p.e.dx; p.y = p.e.dy; }
  // Drop the squeezed-out entries, renumbering the partner links and `at`.
  const alive = sq.entries.map(e => !e.gone);
  const newIdx = [];
  let k = 0;
  for (let i = 0; i < sq.entries.length; i++) newIdx.push(alive[i] ? k++ : -1);
  const out = [];
  sq.entries.forEach((e, i) => {
    if (!alive[i]) return;
    const { prevE, nextE, pinEnd, gone, ...rest } = e;
    if (rest.partner !== null && rest.partner !== undefined) rest.partner = newIdx[rest.partner];
    out.push(rest);
  });
  let at2 = new Map([...at].map(([id, i]) => [id, newIdx[i]]));
  for (const p of [...pins.ins, ...pins.outs]) delete p.e;
  if (opts.polish !== false) {
    const pr = polishFinal(T, out, sq.w, sq.h, keep, opts, net, pins);
    out.length = 0; out.push(...pr.entries);
    at2 = new Map([...at2].map(([id, i]) => [id, pr.idx[i]]));
  }
  let W2 = sq.w, H2 = sq.h;
  if (opts.polish !== false) {
    // Squeeze again: shorter runs may leave more lines that are only slack.
    // The runs' links are rebuilt from the entries (each run's in path
    // order); pins follow their end cells.
    const runs = new Map();
    out.forEach(e => { if (e.edge && (e.type === "belt" || e.type === "under")) { if (!runs.has(e.edge)) runs.set(e.edge, []); runs.get(e.edge).push(e); } });
    for (const run of runs.values()) run.forEach((e, i) => { e.prevE = run[i - 1] || null; e.nextE = run[i + 1] || null; e.pinEnd = i === 0 || i === run.length - 1; });
    const firstAt = new Map(), lastAt = new Map();
    for (const run of runs.values()) { firstAt.set(`${run[0].dx},${run[0].dy}`, run[0]); lastAt.set(`${run[run.length - 1].dx},${run[run.length - 1].dy}`, run[run.length - 1]); }
    for (const p of pins.ins) p.e = firstAt.get(`${p.x},${p.y}`);
    for (const p of pins.outs) p.e = lastAt.get(`${p.x},${p.y}`);
    const sq2 = squeeze(T, out, keep, W2, H2, !!opts.straightExits);
    W2 = sq2.w; H2 = sq2.h;
    for (const p of [...pins.ins, ...pins.outs]) { if (p.e) { p.x = p.e.dx; p.y = p.e.dy; } delete p.e; }
    const map = [], kept = [];
    out.forEach((e, i) => { if (e.gone) { map.push(-1); return; } map.push(kept.length); const { prevE, nextE, pinEnd, gone, ...rest } = e; kept.push(rest); });
    for (const e of kept) if (e.partner !== null && e.partner !== undefined) e.partner = map[e.partner];
    out.length = 0; out.push(...kept);
    at2 = new Map([...at2].map(([id, i]) => [id, map[i]]));
  }
  // `direct` as LVS reads it: hand-offs. A macro's internal runs are runs.
  const handOffs = new Set([...direct].filter(e => !macroInside.has(e) || macroDirect.has(e)));
  return { entries: out, w: W2, h: H2, at: at2, pins, scale, direct: handOffs, net };
}

// --- the polish: every run at its shortest, on the finished layout -----------
//
// After the squeeze the box is fixed, so a shorter run is a lower score and
// nothing else. Each unseeded run is ripped up and routed again between its
// own first and last cells -- the first left any way, the last facing as it
// did -- at its score's length (a belt 1, a tunnel its span plus the cell it
// lands on), every other cell, span and kept cell a wall. Kept if shorter.
// Safe on the board for the router's reasons: a belt faces only its own next
// cell, a port's cell is a pin or kept empty, and a span may not overlap
// another on its line and facing.
function polishFinal(T, entries, W, H, keep, opts, net, pins) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  // Stubs: a program input's run may start, and an
  // output's end, on any free cell of the box's edge (not a corner, and a
  // cell clear of every other stub), not only where the annealer put it.
  const pinOf = new Map([...pins.ins, ...pins.outs].map(p => [p.node, p]));
  const stubAt = new Set([...pins.ins, ...pins.outs].map(p => `${p.x},${p.y}`));
  const edgeSide = (x, y) => (x === W - 1 ? 0 : y === H - 1 ? 1 : x === 0 ? 2 : y === 0 ? 3 : -1);
  const corner = (x, y) => (x === 0 || x === W - 1) && (y === 0 || y === H - 1);
  const stubOk = (x, y) => edgeSide(x, y) >= 0 && !corner(x, y) && ![-1, 0, 1].some(dx => [-1, 0, 1].some(dy => stubAt.has(`${x + dx},${y + dy}`)));
  const M = machineInfo(T);
  const N = W * H, id = (x, y) => y * W + x, ins = (x, y) => x >= 0 && y >= 0 && x < W && y < H;
  const used = new Int32Array(N);        // 0 free, else 1 + an owner (-1: fixed)
  const ug = new Int32Array(N * 4);      // spans per facing
  const L = (d) => (opts.tunnelRule === "axis" ? d & 1 : d);
  const own = (e) => (e.edge ? e.edge : null);
  const mark = (e, v) => {
    if (e.type === "belt" || e.type === "under") { used[id(e.dx, e.dy)] += v; return; }
    const o = M.get(e.type).td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) used[id(e.dx + x, e.dy + y)] += v;
  };
  const spanCells = (a, b) => { const out = []; for (let x = a.dx, y = a.dy; ; x += STEP[b.dir][0], y += STEP[b.dir][1]) { out.push(id(x, y) * 4 + L(b.dir)); if (x === b.dx && y === b.dy) break; } return out; };
  for (const e of entries) mark(e, 1);
  for (const c of keep) used[id(c.x, c.y)]++;
  entries.forEach((e, i) => { if (e.type === "under" && e.exit) for (const u of spanCells(entries[e.partner], e)) ug[u]++; });
  // The runs: entries by edge, in path order.
  const runs = new Map();
  entries.forEach((e, i) => { const k = own(e); if (!k || (e.type !== "belt" && e.type !== "under")) return; if (!runs.has(k)) runs.set(k, []); runs.get(k).push(i); });
  const gone = new Set(), added = [];
  const g = new Float64Array(N * 5), prev = new Int32Array(N * 5), how = new Int8Array(N * 5), stamp = new Uint32Array(N * 5);
  let gen = 0;
  for (let pass = 0; pass < (opts.polishPasses ?? 2); pass++) {
    let better = false;
    for (const [edge, idx] of runs) {
      if (idx.length < 3 || idx.some(i => entries[i]?.seed !== null && entries[i]?.seed !== undefined)) continue;
      const cur = idx.map(i => (typeof i === "number" ? entries[i] : i));
      const first = cur[0], last = cur[cur.length - 1];
      // Lift it.
      for (const e of cur) used[id(e.dx, e.dy)]--;
      for (const e of cur) if (e.type === "under" && e.exit) for (const u of spanCells(partnerOf(e), e)) ug[u]--;
      const tI = id(last.dx, last.dy);
      let face = last.dir;
      const free = (x, y) => ins(x, y) && used[id(x, y)] === 0;
      const slideIn = byId.get(edge.from[0]).type === "input" && byId.get(edge.to[0]).type !== "output";
      const slideOut = byId.get(edge.to[0]).type === "output" && byId.get(edge.from[0]).type !== "input";
      const myStub = slideIn ? pinOf.get(edge.from[0]) : slideOut ? pinOf.get(edge.to[0]) : null;
      if (myStub) stubAt.delete(`${myStub.x},${myStub.y}`);
      gen++;
      const G = (s) => (stamp[s] === gen ? g[s] : Infinity);
      const set = (s, v, p, j) => { stamp[s] = gen; g[s] = v; prev[s] = p; how[s] = j; };
      const hh = slideOut ? (x, y) => Math.min(x, W - 1 - x, y, H - 1 - y) : (x, y) => Math.abs(x - last.dx) + Math.abs(y - last.dy);
      const heap = new Heap();
      const srcs = new Set([id(first.dx, first.dy)]);
      if (slideIn) for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if ((x === 0 || y === 0 || x === W - 1 || y === H - 1) && free(x, y) && stubOk(x, y)) srcs.add(id(x, y));
      for (const sc of srcs) { set(sc * 5 + 4, 1, -1, 0); heap.push(1 + hh(sc % W, Math.floor(sc / W)), sc * 5 + 4); }
      const isGoal = (ci, a) => {
        if (slideOut) { const x = ci % W, y = Math.floor(ci / W), sd = edgeSide(x, y); return (ci === tI || (sd >= 0 && stubOk(x, y))) && sd >= 0 && (a === 4 || a !== (sd + 2) % 4) ? sd : -1; }
        return ci === tI && (a === 4 || a !== (face + 2) % 4) ? face : -1;
      };
      let goal = -1;
      while (heap.size) {
        const key = heap.k[0], st = heap.pop();
        const ci = Math.floor(st / 5), a = st % 5, cx = ci % W, cy = Math.floor(ci / W), gs = g[st];
        if (key > gs + hh(cx, cy) + 1e-9) continue;
        const fg = isGoal(ci, a);
        if (fg >= 0) { goal = st; face = fg; break; }
        if (ci === tI && !slideOut) continue;
        for (let d = 0; d < 4; d++) {
          if (a !== 4 && d === (a + 2) % 4) continue;
          const turn = a !== 4 && d !== a ? 1e-3 : 0;
          const nx = cx + STEP[d][0], ny = cy + STEP[d][1];
          if (free(nx, ny) && !srcs.has(id(nx, ny))) { const ns = id(nx, ny) * 5 + d, ng = gs + 1 + turn; if (ng < G(ns)) { set(ns, ng, st, 0); heap.push(ng + hh(nx, ny), ns); } }
          if (a === 4 || (opts.headOn && d !== a)) continue;
          for (let j = 2; j <= 5; j++) {
            const ex = cx + STEP[d][0] * j, ey = cy + STEP[d][1] * j, ax = ex + STEP[d][0], ay = ey + STEP[d][1];
            if (!ins(ax, ay)) break;
            if (!free(ex, ey) || !free(ax, ay) || id(ex, ey) === tI || srcs.has(id(ex, ey)) || srcs.has(id(ax, ay))) continue;
            let clash = false;
            for (let t = 0; t <= j && !clash; t++) if (ug[id(cx + STEP[d][0] * t, cy + STEP[d][1] * t) * 4 + L(d)] > 0) clash = true;
            if (clash) continue;
            let ns = id(ax, ay) * 5 + d, ng = gs + j + 1 + turn, hw = j, lx = ax, ly = ay;
            // Straight exits (see the router), unless the cell after the
            // exit is the run's last and already faces on.
            if (opts.straightExits && !(id(ax, ay) === tI && !slideOut && face === d)) {
              lx = ax + STEP[d][0]; ly = ay + STEP[d][1];
              if (!free(lx, ly) || srcs.has(id(lx, ly))) continue;
              ns = id(lx, ly) * 5 + d; ng += 1; hw = j + 8;
            }
            if (ng < G(ns)) { set(ns, ng, st, hw); heap.push(ng + hh(lx, ly), ns); }
          }
        }
      }
      const oldLen = lenOf2(cur);
      let path = null;
      if (goal >= 0 && g[goal] < oldLen - 0.5) {
        const chain = [];
        for (let s2 = goal; s2 >= 0; s2 = prev[s2]) chain.push(s2);
        chain.reverse();
        path = [];
        for (let i = 0; i < chain.length; i++) {
          const ci = Math.floor(chain[i] / 5), x = ci % W, y = Math.floor(ci / W), nk = chain[i + 1];
          if (nk === undefined) { path.push({ type: "belt", dx: x, dy: y, dir: face }); break; }
          const d = nk % 5, hw = how[nk], j = hw & 7;
          if (!j) path.push({ type: "belt", dx: x, dy: y, dir: d });
          else {
            const ent = { type: "under", dx: x, dy: y, dir: d, exit: false }; const ex = { type: "under", dx: x + STEP[d][0] * j, dy: y + STEP[d][1] * j, dir: d, exit: true, partnerE: ent }; ent.partnerE = ex; path.push(ent, ex);
            if (hw & 8) path.push({ type: "belt", dx: x + STEP[d][0] * (j + 1), dy: y + STEP[d][1] * (j + 1), dir: d });
          }
        }
        // A path may not use a cell twice.
        if (new Set(path.map(c => id(c.dx, c.dy))).size !== path.length) path = null;
      }
      if (myStub) {
        if (path) {
          const c = slideIn ? path[0] : path[path.length - 1];
          myStub.x = c.dx; myStub.y = c.dy; myStub.side = slideIn ? edgeSide(c.dx, c.dy) : face;
        }
        stubAt.add(`${myStub.x},${myStub.y}`);
      }
      const keepIt = path ? path.map(c => ({ ...c, flip: false, partner: null, emit: null, seed: null, edge })) : cur;
      if (path) {
        for (const e of keepIt) if (e.partnerE) e.partnerE = keepIt[path.indexOf(e.partnerE)];
        for (const i of idx) if (typeof i === "number") gone.add(i);
        runs.set(edge, keepIt);
        better = true;
      }
      for (const e of keepIt) used[id(e.dx, e.dy)]++;
      for (const e of keepIt) if (e.type === "under" && e.exit) for (const u of spanCells(partnerOf(e), e)) ug[u]++;
    }
    if (!better) break;
  }
  function partnerOf(e) { return e.partnerE || entries[e.partner]; }
  function lenOf2(cur) { let n = 0; for (const e of cur) { n += e.type === "under" && e.exit ? Math.abs(e.dx - partnerOf(e).dx) + Math.abs(e.dy - partnerOf(e).dy) : 1; } return n; }
  // The new entries: the kept old ones renumbered, then the replaced runs.
  const idxMap = [], outE = [];
  entries.forEach((e, i) => { if (gone.has(i)) { idxMap.push(-1); return; } idxMap.push(outE.length); outE.push(e); });
  for (const e of outE) if (e.partner !== null && e.partner !== undefined) e.partner = idxMap[e.partner];
  for (const run of runs.values()) {
    if (typeof run[0] === "number") continue;
    const base = outE.length;
    run.forEach((e, k) => { e._k = base + k; });
    for (const e of run) { const { partnerE, _k, ...rest } = e; if (partnerE) rest.partner = partnerE._k; outE.push(rest); }
  }
  return { entries: outE, idx: idxMap };
}

// --- the squeeze: delete every column (row) that is only slack ----------------
//
// A column can go when every cell in it is empty (and not kept empty for a
// dangling port) or a belt running straight across it -- unseeded, inside
// its path (not a pin), with its path's cells on both sides in the same
// row. Deleting it joins those neighbours; everything to its right moves
// one left. Nothing that points across it is lost: only a path's own cells
// point at each other, and a machine's port cells are kept or pins. A
// tunnel passing under the column just gets one shorter. Rows likewise.
function squeeze(T, entries, keep, W, H, straightExits = false) {
  const M = machineInfo(T);
  const fixedCells = (e) => {
    if (e.type === "belt" || e.type === "under") return [[e.dx, e.dy]];
    const o = M.get(e.type).td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    const cs = [];
    for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) cs.push([e.dx + x, e.dy + y]);
    return cs;
  };
  const passes = (e, axis) => {
    if (e.type !== "belt" || e.seed !== null || e.pinEnd || !e.prevE || !e.nextE || e.node !== undefined) return false;
    // Straight exits: the belt straight out of an exit goes only if the
    // next one carries on the same way -- it would then be the exit's own.
    // (Head on into an entrance needs nothing: the belt behind is in line.)
    if (straightExits && e.prevE.type === "under" && e.prevE.exit && e.nextE.dir !== e.dir) return false;
    const a = e.prevE, b = e.nextE;
    if (axis === 0) return a.dy === e.dy && b.dy === e.dy && Math.abs(a.dx - e.dx) === 1 && Math.abs(b.dx - e.dx) === 1 && a.dx !== b.dx;
    return a.dx === e.dx && b.dx === e.dx && Math.abs(a.dy - e.dy) === 1 && Math.abs(b.dy - e.dy) === 1 && a.dy !== b.dy;
  };
  for (let guard = 0; guard < 4000; guard++) {
    let did = false;
    for (const axis of [0, 1]) {
      const size = axis === 0 ? W : H;
      // What occupies each line.
      const ok = new Array(size).fill(true), removable = Array.from({ length: size }, () => []);
      for (const e of entries) {
        if (e.gone) continue;
        if (passes(e, axis)) { removable[axis === 0 ? e.dx : e.dy].push(e); continue; }
        for (const [x, y] of fixedCells(e)) ok[axis === 0 ? x : y] = false;
      }
      for (const c of keep) ok[axis === 0 ? c.x : c.y] = false;
      // Never the outer lines: the stubs live there.
      ok[0] = false; ok[size - 1] = false;
      for (let line = size - 2; line >= 1; line--) {
        if (!ok[line]) continue;
        for (const e of removable[line]) { e.gone = true; e.prevE.nextE = e.nextE; e.nextE.prevE = e.prevE; }
        for (const e of entries) {
          if (e.gone) continue;
          if (axis === 0 && e.dx > line) e.dx--;
          if (axis === 1 && e.dy > line) e.dy--;
        }
        for (const c of keep) { if (axis === 0 && c.x > line) c.x--; if (axis === 1 && c.y > line) c.y--; }
        if (axis === 0) W--; else H--;
        did = true;
        break;
      }
      if (did) break;
    }
    if (!did) break;
  }
  return { entries, w: W, h: H };
}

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

import { machineInfo } from "./lower.js";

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
        if (!best || score < best.score) best = { score, d, fl, ox, oy, cells, keeps };
      });
    }
    if (!best) return null;
    const ei = ents.length;
    ents.push({ type: "source", x: best.ox, y: best.oy, dir: best.d, flip: best.fl, emit: v, node: n.id, ch: p.ch });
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

export function layout(T, net, opts = {}) {
  let err = null;
  for (const scale of opts.scales || [1, 1.6, 2.4, 3.5]) {
    try {
      return layoutOnce(T, net, scale, opts);
    } catch (e) {
      if (!e.routing) throw e;
      err = e;
    }
  }
  throw err;
}

function layoutOnce(T, net, scale, opts) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const isMachine = (n) => n.type !== "input" && n.type !== "output" && n.type !== "seed";
  const usedOut = new Map(net.nodes.map(n => [n.id, new Set()]));
  for (const e of net.edges) usedOut.get(e.from[0]).add(e.from[1]);
  const col = columns(net);
  const nCols = Math.max(...net.nodes.map(n => col.get(n.id))) + 1;

  // Blocks at the authored orientation first; turned later.
  const blocks = new Map();
  const blockFor = (n, dir, flip) => buildBlock(T, n, dir, flip, usedOut.get(n.id));
  for (const n of net.nodes) {
    if (!isMachine(n)) continue;
    if (n.type === "fifo") { blocks.set(n.id, buildFifo(n)); continue; }
    let b = blockFor(n, 0, false);
    for (let d = 0; !b && d < 4; d++) for (const fl of [false, true]) { b = b || blockFor(n, d, fl); }
    if (!b) throw new Error(`cannot dock the constants of ${n.type} #${n.id}`);
    blocks.set(n.id, b);
  }

  // Order within columns by barycentre of neighbours, a few sweeps.
  const cols = Array.from({ length: nCols }, () => []);
  for (const n of net.nodes) if (n.type !== "seed") cols[col.get(n.id)].push(n.id);
  for (const c of cols) c.sort((a, b) => a - b);
  const nbrs = new Map(net.nodes.map(n => [n.id, []]));
  for (const e of net.edges) {
    if (byId.get(e.from[0]).type === "seed") continue;
    nbrs.get(e.from[0]).push(e.to[0]); nbrs.get(e.to[0]).push(e.from[0]);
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
    if (byId.get(e.from[0]).type === "seed") continue;
    const a = col.get(e.from[0]), b = col.get(e.to[0]);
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

  // Turn each machine to the orientation that shortens its wires, against
  // the others' first positions.
  let P = place();
  const pinXY = (id, kind, ch) => {
    const n = byId.get(id), p = P.pos.get(id);
    if (!isMachine(n)) return [p.x, p.y];
    const pin = blocks.get(id).pins[kind][ch];
    return pin ? [p.x + pin.x, p.y + pin.y] : [p.x, p.y];
  };
  if (opts.turn !== false) {
    for (let pass = 0; pass < 2; pass++) {
      for (const n of net.nodes) {
        if (!isMachine(n) || n.type === "fifo") continue;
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
            const pin = b.pins[mine[0]][mine[1]];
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
        if (best) blocks.set(n.id, best.b);
      }
      P = place();
    }
  }

  // --- the routing grid ---
  const W = P.W, H = P.H;
  const N = W * H;
  const idx = (x, y) => y * W + x;
  const inside = (x, y) => x >= 0 && y >= 0 && x < W && y < H;
  const solid = new Uint8Array(N);       // a machine's body
  const owner = new Int32Array(N).fill(-1);   // -1 free, -2 kept empty, k: net k's pin
  const entries = [], at = new Map();
  for (const [id, b] of blocks) {
    const p = P.pos.get(id);
    for (const [x, y] of b.body) solid[idx(p.x + x, p.y + y)] = 1;
    for (const [x, y] of b.keep) owner[idx(p.x + x, p.y + y)] = -2;
    for (const e of b.ents) {
      if (e === b.ents[0]) at.set(id, entries.length);
      entries.push({ type: e.type, dx: p.x + e.x, dy: p.y + e.y, dir: e.dir, flip: e.flip, exit: false, partner: null, emit: e.type === "source" ? e.emit : null, seed: null, ...(e.ch !== undefined ? { constFor: [id, e.ch] } : { node: id }) });
    }
  }

  // Nets: one per edge.
  const nets = [];
  const pins = { ins: [], outs: [] };
  for (const id of net.ins) { const n = byId.get(id), p = P.pos.get(id); pins.ins.push({ name: n.name, x: p.x, y: p.y, node: id }); }
  for (const id of net.outs) { const n = byId.get(id), p = P.pos.get(id); pins.outs.push({ name: n.name, x: W - 1, y: p.y, node: id }); }
  const seedBelts = [];
  for (const e of net.edges) {
    const src = byId.get(e.from[0]), dst = byId.get(e.to[0]);
    let to;
    if (dst.type === "output") { const p = P.pos.get(dst.id); to = { x: W - 1, y: p.y, face: 0 }; }
    else { const p = P.pos.get(dst.id), pin = blocks.get(dst.id).pins.in[e.to[1]]; to = { x: p.x + pin.x, y: p.y + pin.y, face: pin.face }; }
    if (src.type === "seed") { seedBelts.push({ ...to, seeds: e.seeds }); continue; }
    let from;
    if (src.type === "input") { const p = P.pos.get(src.id); from = { x: 0, y: p.y, input: true }; }
    else { const p = P.pos.get(src.id), pin = blocks.get(src.id).pins.out[e.from[1]]; from = { x: p.x + pin.x, y: p.y + pin.y }; }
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
  let pres = 0.5;
  // A tunnel costs more than the belts it replaces, so the router uses one
  // to cross something, not to save belts on an open straight run.
  const TURN = 0.15, UG = 7;
  const passable = (x, y, k) => inside(x, y) && !solid[idx(x, y)] && (owner[idx(x, y)] === -1 || owner[idx(x, y)] === k);
  const cost = (i, mine) => (1 + hist[i]) * (1 + pres * (occ[i] - (mine ? 1 : 0)));

  // One net's path. With `need` > 1 (an edge seeded with that many tokens)
  // the path must hold that many belts: the state then also counts the
  // cells so far (capped at need), and tunnels are off, since a seed sits
  // on a belt.
  function route(k, extra = null) {
    const nt = nets[k];
    const S = nt.from, D = nt.to;
    const sI = idx(S.x, S.y), dI = idx(D.x, D.y);
    const need = Math.max(1, nt.e.seeds.length);
    const LV = need;                       // levels: cells so far, 1..need (capped)
    const SZ = N * 5 * LV;
    const g = new Float64Array(SZ).fill(Infinity);
    const prev = new Int32Array(SZ).fill(-1);
    const how = new Int8Array(SZ);         // 0 belt step, j an underground jump of j
    const heap = new Heap();
    const hh = (x, y) => Math.abs(x - D.x) + Math.abs(y - D.y);
    const enc = (ci, a, l) => (ci * 5 + a) * LV + (l - 1);
    const s0 = enc(sI, 4, 1);
    g[s0] = 0;
    heap.push(hh(S.x, S.y), s0);
    let goal = -1;
    const extraCost = (i) => (extra ? extra[i] : 0);
    while (heap.size) {
      const st = heap.pop();
      const l = (st % LV) + 1, rest = (st - (l - 1)) / LV;
      const ci = Math.floor(rest / 5), a = rest % 5;
      const cx = ci % W, cy = Math.floor(ci / W);
      const gs = g[st];
      if (ci === dI) {
        if ((a === 4 || a !== opp(D.face)) && l >= need) { goal = st; break; }
        continue;                                   // the target ends the path
      }
      for (let d = 0; d < 4; d++) {
        if (a !== 4 && d === opp(a)) continue;
        if (ci === sI && S.input && d === 2) continue;      // an input stub never faces off the edge
        const turn = a !== 4 && d !== a ? TURN : 0;
        const nx = cx + STEP[d][0], ny = cy + STEP[d][1];
        if (passable(nx, ny, k) && idx(nx, ny) !== sI) {
          const ni = idx(nx, ny), ns = enc(ni, d, Math.min(need, l + 1));
          const ng = gs + cost(ni, false) + turn + extraCost(ni);
          if (ng < g[ns]) { g[ns] = ng; prev[ns] = st; how[ns] = 0; heap.push(ng + hh(nx, ny), ns); }
        }
        // An underground jump: entrance here, exit 2..5 on, then straight on.
        if (ci === sI || ci === dI || need > 1) continue;
        // Head on (opts.headOn): the belt into an entrance runs along the
        // tunnel's own axis, never into its side.
        if (opts.headOn && d !== a) continue;
        for (let j = 2; j <= 5; j++) {
          const ex = cx + STEP[d][0] * j, ey = cy + STEP[d][1] * j;
          const ax = ex + STEP[d][0], ay = ey + STEP[d][1];
          if (!inside(ax, ay)) break;
          if (idx(ex, ey) === dI || idx(ex, ey) === sI || idx(ax, ay) === sI || !passable(ex, ey, k) || !passable(ax, ay, k)) continue;
          const ei = idx(ex, ey), ai = idx(ax, ay), ns = enc(ai, d, 1);
          const ng = gs + cost(ei, false) + cost(ai, false) + UG + turn + extraCost(ei) + extraCost(ai);
          if (ng < g[ns]) { g[ns] = ng; prev[ns] = st; how[ns] = j; heap.push(ng + hh(ax, ay), ns); }
        }
      }
    }
    if (goal < 0) return null;
    // Back out the path: [{ x, y, kind: "belt" | "in" | "out", dir }].
    const rev = [];
    let st = goal;
    while (st !== -1) { rev.push(st); st = prev[st]; }
    rev.reverse();
    const cellOf = (st) => Math.floor(Math.floor(st / LV) / 5);
    const path = [];
    for (let i = 0; i < rev.length; i++) {
      const ci = cellOf(rev[i]), x = ci % W, y = Math.floor(ci / W);
      const nextSt = rev[i + 1];
      if (nextSt === undefined) { path.push({ x, y, kind: "belt", dir: D.face }); break; }
      const d = Math.floor(nextSt / LV) % 5, j = how[nextSt];
      if (j === 0) path.push({ x, y, kind: "belt", dir: d });
      else {
        path.push({ x, y, kind: "in", dir: d });
        path.push({ x: x + STEP[d][0] * j, y: y + STEP[d][1] * j, kind: "out", dir: d });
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
      if (nt.path) for (const c of nt.path) occ[idx(c.x, c.y)]--;
      nt.path = route(k);
      if (!nt.path) { const e = new Error(`could not route edge ${JSON.stringify(nt.e.from)} -> ${JSON.stringify(nt.e.to)}`); e.routing = true; throw e; }
      for (const c of nt.path) occ[idx(c.x, c.y)]++;
    }
    let over = 0;
    for (let i = 0; i < N; i++) if (occ[i] > 1) { over++; hist[i] += 1; }
    if (!over) { ok = true; break; }
    pres *= 1.6;
  }
  if (!ok) { const e = new Error("routing did not converge"); e.routing = true; throw e; }

  // --- entries for the paths ---
  for (const nt of nets) {
    let pending = null;
    nt.path.forEach((c, i) => {
      const seed = i < nt.e.seeds.length ? nt.e.seeds[i] : null;
      const edge = nt.e;
      if (c.kind === "belt") entries.push({ type: "belt", dx: c.x, dy: c.y, dir: c.dir, flip: false, exit: false, partner: null, emit: null, seed, edge });
      else if (c.kind === "in") { pending = entries.length; entries.push({ type: "under", dx: c.x, dy: c.y, dir: c.dir, flip: false, exit: false, partner: null, emit: null, seed: null, edge }); }
      else { entries[pending].partner = entries.length; entries.push({ type: "under", dx: c.x, dy: c.y, dir: c.dir, flip: false, exit: true, partner: pending, emit: null, seed: null, edge }); }
    });
    if (nt.e.seeds.length > nt.path.filter(c => c.kind === "belt").length) throw new Error("internal: more seeds than belts");
  }
  return { entries, w: W, h: H, at, pins, scale };
}

// Graph3D's model: a board's simulation as a graph of rigid gates joined by
// chains of beads (see web/graph3d.md). Pure: no DOM, no GPU, so Node tests
// it.
//
//   buildGraph(sim) -> graph       from a synced Sim (its runs, gates, edges)
//   scatterPositions(graph, rnd)   random initial conditions for that graph
//   fillTokens(src, graph, alpha, out) -> count   the tick's items, per chain
//
// A run of length L (cells plus buried tiles: the sim's seg.length) becomes
// L beads, bead k standing for closed-form position k; its springs run
// source port -> bead 0 -> ... -> bead L-1 -> destination port, L+1 of them
// when both ends are connected. A direct hand-off is a chain of 0 beads: one
// spring, port to port. Coordinates are cells, board x and y kept, centred
// on the board's middle; z is out of the board, and a buried underground
// tile sits at z = -1.

export const BEAD_REST = 1;        // bead to bead
export const PORT_REST = 0.5;      // port anchor to its bead (a half cell)
export const DIRECT_REST = 0;      // port to port, a direct hand-off: the faces stay docked
export const BURIED_Z = -1;

// Bead slots a rewritable chain reserves past its length (slice 2): it can
// grow into them with nothing moving -- a grown bead is appended before the
// destination port, a shrunk one retired from there. At least RESERVE_MIN,
// or the chain's own length if more (so a chain can double).
export const RESERVE_MIN = 8;

// A spring end: a bead index (>= 0), a port (<= -2, port p is -2 - p), or
// nothing (-1).
export const NONE = -1;
export const portRef = (p) => -2 - p;
export const refPort = (ref) => -2 - ref;

export function buildGraph(sim) {
  sim.sync();
  const T = sim.T, S = T.cell.DIR_STEPS;
  const gates = [], ports = [], chains = [];
  const beadXYZ = [], beadChain = [], beadIdx = [];

  // --- gates and their ports ----------------------------------------------------
  // One graph gate per sim gate, in the sim's order (row order), so gate g is
  // FastSim's gate g too.
  const portAt = new Map();   // `${row}:${io}:${x},${y},${face}` -> port index
  for (const g of sim.gates) {
    const o = sim.orientOf(g.row), [ox, oy] = sim.originOf(g.row);
    const w = o.w, h = o.h, cx = ox + w / 2, cy = oy + h / 2;
    const gi = gates.length;
    const gate = {
      row: g.row, name: g.td.name, cls: g.td.class, colour: g.td.colour || [0.6, 0.6, 0.6],
      x: cx, y: cy, w, h, ports: [], cells: [],
    };
    for (let ly = 0; ly < h; ly++) for (let lx = 0; lx < w; lx++) gate.cells.push([ox + lx + 0.5 - cx, oy + ly + 0.5 - cy]);
    const add = (f, io) => {
      const [dx, dy] = S[f.face];
      const p = {
        gate: gi, io, ch: f.ch, face: f.face,
        // The anchor: the middle of the port's face, relative to the centre.
        ox: f.x + 0.5 + dx / 2 - cx, oy: f.y + 0.5 + dy / 2 - cy,
        nx: dx, ny: dy, link: NONE, rest: PORT_REST,
      };
      portAt.set(`${g.row}:${io}:${f.x},${f.y},${f.face}`, ports.length);
      gate.ports.push(ports.length);
      ports.push(p);
    };
    for (const f of g.inFaces) add(f, "in");
    for (const f of g.outFaces) add(f, "out");
    gates.push(gate);
  }
  const gateOfRow = new Map(gates.map((g, i) => [g.row, i]));

  // --- runs -----------------------------------------------------------------------
  // `runChain[i]`: the chain of sim.order[i] (FastSim's run i).
  const runChain = new Int32Array(sim.order.length);
  sim.order.forEach((seg, i) => {
    const ci = chains.length;
    runChain[i] = ci;
    const L = seg.length, start = beadXYZ.length / 3;
    const lastXYZ = () => beadXYZ.slice(beadXYZ.length - 3);
    // Bead k at closed-form position k: a cell's position is its offset; a
    // buried tile lies between the two ends it joins, below the board.
    const cellAtOff = new Map();
    seg.cells.forEach(([x, y], j) => cellAtOff.set(seg.offs[j], [x + 0.5, y + 0.5]));
    let last = null;
    for (let k = 0; k < L; k++) {
      let p = cellAtOff.get(k);
      if (p) { beadXYZ.push(p[0], p[1], 0); last = [k, p]; }
      else {
        // Between `last` and the next cell along.
        let nk = k + 1;
        while (!cellAtOff.has(nk) && nk < L) nk++;
        const q = cellAtOff.get(nk) || last[1];
        const t = (k - last[0]) / Math.max(1, nk - last[0]);
        beadXYZ.push(last[1][0] + (q[0] - last[1][0]) * t, last[1][1] + (q[1] - last[1][1]) * t, BURIED_Z);
      }
      beadChain.push(ci); beadIdx.push(k);
    }
    // The ports the sim resolved (srcRow/dstRow: validated live ports).
    let src = NONE, dst = NONE;
    if (seg.srcRow) {
      const [row, face] = seg.src, [tx, ty] = seg.cells[0];
      src = portAt.get(`${row}:out:${tx - S[face][0]},${ty - S[face][1]},${face}`) ?? NONE;
    }
    if (seg.dstRow) {
      const [row, face] = seg.dst, [hx, hy] = seg.cells[seg.cells.length - 1];
      dst = portAt.get(`${row}:in:${hx - S[face][0]},${hy - S[face][1]},${face}`) ?? NONE;
    }
    // A closed loop: no tail was found, so the sim cut it somewhere and its
    // last cell feeds its first.
    let ring = false;
    if (src === NONE && dst === NONE && seg.cells.length > 1) {
      const nxt = sim.nextCell(...seg.cells[seg.cells.length - 1]);
      const [fx, fy] = seg.cells[0];
      ring = !!nxt && nxt[0][0] === fx && nxt[0][1] === fy;
    }
    // Only a run between two gates is rewritten: a dangling run is a sink
    // or a source, and a ring has no ports to grow toward.
    const rewritable = src !== NONE && dst !== NONE && !ring && L > 0;
    const cap = rewritable ? L + Math.max(RESERVE_MIN, L) : L;
    // Reserved slots start just past the last bead, a hair apart so that a
    // revived one never sits exactly on another (a zero-length spring has
    // no direction and is skipped). The GPU places a revived bead properly.
    const tip = L > 0 ? lastXYZ() : [0, 0, 0];
    for (let k = L; k < cap; k++) { beadXYZ.push(tip[0], tip[1], tip[2] + 0.02 * (k - L + 1)); beadChain.push(ci); beadIdx.push(k); }
    // `row`: the run's first cell's entity, whose layer the run is on (the
    // editor's rule: a run counts for its first cell's layer).
    chains.push({ run: i, sid: seg.sid, row: sim.rowAt(...seg.cells[0]), L, n: L, L0: L, cap, beadStart: start, src, dst, ring, direct: false, rewritable });
  });

  // --- direct hand-offs: a chain of no beads ----------------------------------------
  for (const [srcRow, srcCh, dstRow, dstCh] of sim.edges) {
    const ga = gates[gateOfRow.get(srcRow)], gb = gateOfRow.get(dstRow);
    if (!ga || gb === undefined) continue;
    // The output face of srcRow, on channel srcCh, whose neighbour is dstRow.
    let pa = NONE, pb = NONE;
    for (const pi of ga.ports) {
      const p = ports[pi];
      if (p.io !== "out" || p.ch !== srcCh) continue;
      const g = sim.gateOf.get(srcRow);
      const f = g.outFaces.find(q => q.face === p.face && q.ch === p.ch && Math.abs(q.x + 0.5 + S[q.face][0] / 2 - ga.x - p.ox) < 1e-9 && Math.abs(q.y + 0.5 + S[q.face][1] / 2 - ga.y - p.oy) < 1e-9);
      if (!f) continue;
      const nx = f.x + S[f.face][0], ny = f.y + S[f.face][1];
      if (sim.rowAt(nx, ny) !== dstRow) continue;
      const k = portAt.get(`${dstRow}:in:${nx},${ny},${(f.face + 2) % 4}`);
      if (k === undefined || ports[k].ch !== dstCh) continue;
      pa = pi; pb = k;
      break;
    }
    if (pa === NONE) continue;
    chains.push({ run: -1, sid: 0, L: 0, n: 0, L0: 0, cap: 0, beadStart: beadXYZ.length / 3, src: pa, dst: pb, ring: false, direct: true, rewritable: false });
    ports[pa].rest = ports[pb].rest = DIRECT_REST;
  }

  // --- centre everything on the board's middle ---------------------------------------
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const g of gates) { x0 = Math.min(x0, g.x - g.w / 2); x1 = Math.max(x1, g.x + g.w / 2); y0 = Math.min(y0, g.y - g.h / 2); y1 = Math.max(y1, g.y + g.h / 2); }
  for (let i = 0; i < beadXYZ.length; i += 3) { x0 = Math.min(x0, beadXYZ[i]); x1 = Math.max(x1, beadXYZ[i]); y0 = Math.min(y0, beadXYZ[i + 1]); y1 = Math.max(y1, beadXYZ[i + 1]); }
  if (!isFinite(x0)) { x0 = y0 = x1 = y1 = 0; }
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  for (const g of gates) { g.x -= mx; g.y -= my; }
  for (let i = 0; i < beadXYZ.length; i += 3) { beadXYZ[i] -= mx; beadXYZ[i + 1] -= my; }

  const nBeads = beadXYZ.length / 3;
  const graph = {
    gates, ports, chains, runChain,
    nBeads,
    beadXYZ: Float32Array.from(beadXYZ),
    beadChain: Int32Array.from(beadChain), beadIdx: Int32Array.from(beadIdx),
    beadPrev: new Int32Array(nBeads), beadNext: new Int32Array(nBeads), beadLive: new Uint8Array(nBeads),
    extent: [x1 - x0, y1 - y0],
    middle: [mx, my],   // the board point at the origin: board = graph + middle
    itemCap: chains.reduce((n, c) => n + (c.direct ? 0 : c.cap + 2), 0),
    springCap: 0,
    revision: 0,
  };
  // Each chain owns a fixed block of spring slots (springStart, springSlots),
  // so a resize rewrites its own block alone (setLength()).
  for (const c of chains) { c.springStart = graph.springCap; c.springSlots = c.direct ? 1 : c.cap + 1; graph.springCap += c.springSlots; }
  graph.springSlot = new Int32Array(Math.max(1, graph.springCap) * 4);
  graph.nSprings = 0;
  Object.defineProperty(graph, "springs", { get: () => liveSprings(graph), enumerable: false });
  relink(graph);
  const { beadPrev, beadNext } = graph;
  // Each bead's rest length to its previous and next neighbour. One tile,
  // except a spring touching a buried tile: its starting length, so a tunnel
  // keeps its dip rather than pulling its chain taut -- a straight span of
  // k+1 tiles cannot dip below the board at unit spacing. Port ends rest
  // at the port's own length (the stat table); these are bead-to-bead.
  // Reserved slots rest at one tile; only a live tunnel spring differs.
  const beadRest = new Float32Array(nBeads * 2).fill(BEAD_REST);
  const at = (i) => [beadXYZ[i * 3], beadXYZ[i * 3 + 1], beadXYZ[i * 3 + 2]];
  for (let i = 0; i < nBeads; i++) {
    if (!graph.beadLive[i]) continue;
    for (const [slot, j] of [[0, beadPrev[i]], [1, beadNext[i]]]) {
      if (j < 0 || (beadXYZ[i * 3 + 2] === 0 && beadXYZ[j * 3 + 2] === 0)) continue;
      const a = at(i), b = at(j);
      beadRest[i * 2 + slot] = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    }
  }
  graph.beadRest = beadRest;
  return graph;
}

// Everything that follows from the chains' current lengths: each live
// bead's neighbours, which slots are live, the springs, and the port links.
// Called by buildGraph() and after every rewrite (setLength()).
export function relink(graph) {
  graph.beadPrev.fill(NONE); graph.beadNext.fill(NONE); graph.beadLive.fill(0);
  graph.springSlot.fill(0);
  graph.nSprings = 0;
  graph.chains.forEach((c, ci) => linkChain(graph, ci));
  graph.revision++;
}

// One chain's links, written over its own bead slots, its ports' links and
// its own block of spring slots, and nothing else -- so a resize costs the
// chain's reservation, not the board. A spring slot is (a, b, chain, live):
// slot 0 the source port's spring, slot k (1..n-1) bead k-1 to bead k, slot
// n the destination port's (or a ring's closing spring); dead slots have
// live 0 and draw nothing. It links the chain's `n` live beads, which is its
// length `L` except while a shrink is being spliced out (beginFuse()).
function linkChain(graph, ci) {
  const { chains, ports, beadPrev, beadNext, beadLive, springSlot: sp } = graph;
  const c = chains[ci], o = c.springStart * 4;
  for (let j = 0; j < c.springSlots; j++) {
    if (sp[o + j * 4 + 3]) graph.nSprings--;
    sp[o + j * 4] = NONE; sp[o + j * 4 + 1] = NONE; sp[o + j * 4 + 2] = ci; sp[o + j * 4 + 3] = 0;
  }
  const put = (j, a, b) => { sp[o + j * 4] = a; sp[o + j * 4 + 1] = b; sp[o + j * 4 + 3] = 1; graph.nSprings++; };
  if (c.direct) {
    ports[c.src].link = portRef(c.dst); ports[c.dst].link = portRef(c.src);
    put(0, portRef(c.src), portRef(c.dst));
    return;
  }
  const s = c.beadStart, L = c.n;
  for (let k = 0; k < c.cap; k++) {
    if (k >= L) { beadLive[s + k] = 0; beadPrev[s + k] = NONE; beadNext[s + k] = NONE; continue; }
    beadLive[s + k] = 1;
    beadPrev[s + k] = k > 0 ? s + k - 1 : c.src !== NONE ? portRef(c.src) : c.ring && L > 2 ? s + L - 1 : NONE;
    beadNext[s + k] = k < L - 1 ? s + k + 1 : c.dst !== NONE ? portRef(c.dst) : c.ring && L > 2 ? s : NONE;
  }
  if (c.src !== NONE) ports[c.src].link = L > 0 ? s : NONE;
  if (c.dst !== NONE) ports[c.dst].link = L > 0 ? s + L - 1 : NONE;
  if (c.src !== NONE && L > 0) put(0, portRef(c.src), s);
  for (let k = 1; k < L; k++) put(k, s + k - 1, s + k);
  if (c.dst !== NONE && L > 0) put(L, s + L - 1, portRef(c.dst));
  if (c.ring && L > 2) put(L, s + L - 1, s);
}

// The live springs, in slot order: [a, b, chain] each. Built on demand (for
// tests and the readout); the GPU reads springSlot itself.
function liveSprings(graph) {
  const sp = graph.springSlot, out = [];
  for (let j = 0; j < graph.springCap; j++) if (sp[j * 4 + 3]) out.push([sp[j * 4], sp[j * 4 + 1], sp[j * 4 + 2]]);
  return out;
}

// Resize a rewritable chain to L beads, in place: its own slots only (see
// linkChain()). Returns the beads that came alive (to be placed), or null
// if refused.
export function setLength(graph, ci, L) {
  const c = graph.chains[ci];
  if (!c.rewritable || L < 1 || L > c.cap) return null;
  const born = [];
  for (let k = c.n; k < L; k++) born.push(c.beadStart + k);
  c.L = L; c.n = L;
  linkChain(graph, ci);
  graph.revision++;
  return born;
}

// --- a shrink, spliced out over time (see web/graph3d.md, "Splices") ------------------
// The run is one tile shorter at once (the tick's length, `L`, which the
// tokens are drawn by), but its last bead stays live (`n` = L + 1) while the
// physics shrinks the link before it to nothing; endFuse() then retires it.
// cancelFuse() takes the shrink back before it ends (a grow arriving).
export function beginFuse(graph, ci) {
  const c = graph.chains[ci];
  if (!c.rewritable || c.n !== c.L || c.L < 2) return false;
  c.L--;
  graph.revision++;
  return true;
}
export function cancelFuse(graph, ci) {
  const c = graph.chains[ci];
  if (c.n !== c.L + 1) return false;
  c.L++;
  graph.revision++;
  return true;
}
export function endFuse(graph, ci) {
  const c = graph.chains[ci];
  if (c.n !== c.L + 1) return false;
  c.n = c.L;
  linkChain(graph, ci);
  graph.revision++;
  return true;
}

// Random initial conditions for a graph: gates anywhere in a cube sized to
// the board, each chain's beads along the line between its ports (or from
// its source, or a random point, onward), jittered. Returns
// { beadXYZ, gateXYZ } and leaves the graph alone; gates start unrotated.
export function scatterPositions(graph, rnd = Math.random) {
  const side = Math.max(8, Math.cbrt(graph.extent[0] * graph.extent[1] * 8));
  const r = () => (rnd() - 0.5) * side;
  const gateXYZ = new Float32Array(graph.gates.length * 3);
  graph.gates.forEach((g, i) => { gateXYZ[i * 3] = r(); gateXYZ[i * 3 + 1] = r(); gateXYZ[i * 3 + 2] = r(); });
  const anchor = (p) => {
    const P = graph.ports[p], g = P.gate;
    return [gateXYZ[g * 3] + P.ox, gateXYZ[g * 3 + 1] + P.oy, gateXYZ[g * 3 + 2]];
  };
  const beadXYZ = new Float32Array(graph.nBeads * 3);
  for (const c of graph.chains) {
    const n = c.n;   // live beads: L, or one more while a shrink is spliced out
    if (c.direct || n === 0) continue;
    const a = c.src !== NONE ? anchor(c.src) : [r(), r(), r()];
    const b = c.dst !== NONE ? anchor(c.dst) : [a[0] + (rnd() - 0.5) * n, a[1] + (rnd() - 0.5) * n, a[2] + (rnd() - 0.5) * n];
    for (let k = 0; k < n; k++) {
      const t = (k + 1) / (n + 1), i = (c.beadStart + k) * 3;
      for (let d = 0; d < 3; d++) beadXYZ[i + d] = a[d] + (b[d] - a[d]) * t + (rnd() - 0.5) * 0.5;
    }
    // Reserved slots: just past the last live bead, a hair apart.
    const last = (c.beadStart + n - 1) * 3;
    for (let k = n; k < c.cap; k++) {
      const i = (c.beadStart + k) * 3;
      beadXYZ[i] = beadXYZ[last]; beadXYZ[i + 1] = beadXYZ[last + 1]; beadXYZ[i + 2] = beadXYZ[last + 2] + 0.02 * (k - n + 1);
    }
  }
  return { beadXYZ, gateXYZ };
}

// The tick's items, for drawing: per item its chain, its closed-form
// position (cells from the tail cell's centre, so bead k is position k and
// L is the hand-off into the next machine) and its value, as four floats
// [chain, pos, value, 0] into `out`. `src` is a FastSim (its arrays read
// directly) or a Sim. Returns the number of items written.
export function fillTokens(src, graph, alpha, out) {
  let n = 0;
  const max = out.length >> 2;
  if (src.base) {
    // FastSim: its run i is sim.order[i].
    const f = src, t = f.tick, v = f.v, d = f.d, U = f.sim.UNIT;
    for (let i = 0; i < f.N && n < max; i++) {
      const head = f.head[i], tail = f.tail[i];
      if (head === tail) continue;
      const L = f.L[i], b = f.base[i], m = f.mask[i], lim = f.lim[i];
      const anchor = Math.min(f.anchor[i] + alpha * v, L), ci = graph.runChain[i];
      for (let k = head; k < tail && n < max; k++) {
        let age = t - f.enter[b + (k & m)] + alpha;
        if (age > lim) age = lim;
        const un = age * v, pk = anchor - (k - head) * d;
        const o = n * 4;
        out[o] = ci; out[o + 1] = (un < pk ? un : pk) / U; out[o + 2] = f.payload[b + (k & m)]; out[o + 3] = 0;
        n++;
      }
    }
    return n;
  }
  const sim = src;
  sim.order.forEach((seg, i) => {
    for (let k = seg.head; k < seg.tail && n < max; k++) {
      const o = n * 4;
      out[o] = graph.runChain[i];
      out[o + 1] = sim.positionOf(seg, k, sim.tick, alpha) / sim.UNIT;
      out[o + 2] = seg.payload[k % seg.cap]; out[o + 3] = 0;
      n++;
    }
  });
  return n;
}

// A placer for small nets: no gap between machines, every candidate scored
// on its real routed result. Pure; Node tests it.
//
// layout.js places units a gap apart and makes direct connections only in a
// greedy pass before placement, which suits a hundred machines and leaves a
// three-machine program with a belt on every edge. Here a machine may touch
// another wherever the two faces are a connection the netlist wants (a
// direct hand-off, no belt), every other port keeps its cell free, and each
// placement is routed for real -- cheap when there are a handful of edges.
// Simulated annealing over positions and orientations, with restarts.
//
//   denseLayout(T, net, opts) -> a layout, as layout() returns it (entries,
//                                w, h, pins, direct, net), or null
//   opts.pins: true  -- a module: its inputs and outputs are pins at the
//                       ports (no stubs), each reachable from outside;
//                       pins.ins/outs carry `pin: true` and an input's `face`
//              false -- a program: inputs and outputs are stubs on the box's
//                       edge, routed from outside
//   opts.weights.cell, opts.seed, opts.restarts, opts.moves, opts.headOn,
//   opts.straightExits
//
// The arithmetic is all typed arrays over one fixed window, stamped with a
// generation number rather than cleared: an evaluation is a few tens of
// microseconds for a handful of machines, so thousands of them are cheap.

import { machineInfo } from "./lower.js";
import { blockVariants } from "./layout.js";

// Bumped whenever a change here can change what it lays out: cached module
// layouts (compile.js, opts.cache) are keyed by it, so they are recomputed
// once after a change and never otherwise.
export const DENSE_VERSION = 4;
// What a pin reachable only by a tunnel costs a module's score: about what
// the tunnel costs the program's router (its belts plus 6).
const TUNNEL_PIN = 10;

const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
const opp = (d) => (d + 2) % 4;

export function denseLayout(T, net, opts = {}) {
  const M = machineInfo(T);
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const isIo = (n) => n.type === "input" || n.type === "output";
  const machines = net.nodes.filter(n => !isIo(n) && n.type !== "seed");
  if (!machines.length || machines.some(n => n.type === "fifo")) return null;
  const usedOut = new Map(net.nodes.map(n => [n.id, new Set()]));
  for (const e of net.edges) usedOut.get(e.from[0]).add(e.from[1]);
  const E = net.edges;                       // every edge, seeds' included, by index
  const isSeed = (e) => byId.get(e.from[0]).type === "seed";
  const cellW = opts.weights?.cell ?? 0.25;

  // Each machine's variants: an orientation with its constants docked, as
  // body cells and ports. A port: { x, y, f, kind: 0 in | 1 out, e: edge
  // index or -1, keep: a dangling output (its cell must stay empty) }.
  const variants = machines.map(n => blockVariants(T, n, usedOut.get(n.id)).map(b => {
    const own = new Set(b.body.map(([x, y]) => `${x},${y}`));
    const ports = [];
    for (const en of b.ents) {
      const info = M.get(en.type), o = info.td.orient[`${en.dir}${en.flip ? 1 : 0}`];
      const add = (x, y, f, kind, e, keep) => { if (!own.has(`${x + DX[f]},${y + DY[f]}`)) ports.push({ x, y, f, kind, e, keep }); };
      if (en.type !== "source") o.inputs.forEach(([x, y, f], j) => {
        const ch = info.td.sim.in_ch[j];
        if (n.consts[ch] !== undefined) return;
        add(en.x + x, en.y + y, f, 0, E.findIndex(q => q.to[0] === n.id && q.to[1] === ch), false);
      });
      o.outputs.forEach(([x, y, f], j) => {
        const ch = info.td.sim.out_ch[j];
        if (en.ch !== undefined) { if (ch !== en.dockCh) add(en.x + x, en.y + y, f, 1, -1, true); return; }
        const e = E.findIndex(q => q.from[0] === n.id && q.from[1] === ch);
        add(en.x + x, en.y + y, f, 1, e, e < 0);
      });
    }
    let w = 0, h = 0;
    for (const [x, y] of b.body) { w = Math.max(w, x + 1); h = Math.max(h, y + 1); }
    return { b, body: b.body, ports, w, h };
  }));
  const N = machines.length;

  // The window: placements in [0, S), with PAD around for ports, routes
  // and the stubs' ring.
  const S = Math.ceil(Math.sqrt(N)) * 6 + 6, PAD = 8, G = S + 2 * PAD + 4;
  const ID = (x, y) => (y + PAD) * G + (x + PAD);
  const inWin = (x, y) => x >= -PAD && y >= -PAD && x < G - PAD && y < G - PAD;
  const occ = new Int16Array(G * G), occG = new Uint32Array(G * G);
  const res = new Int32Array(G * G), resG = new Uint32Array(G * G);   // edge index + 1, or -1 keep
  const used = new Int32Array(G * G), usedG = new Uint32Array(G * G);
  const portAt = new Int32Array(G * G * 4), portG = new Uint32Array(G * G * 4);  // (block << 8 | port) + 1
  let gen = 0;
  // The router's arrays, stamped per search.
  // A run holding several seeds must be at least that many belts: the state
  // counts cells so far, up to one past the seeds, or a longer path through
  // a cell already reached more cheaply is never found. Four seeds at most.
  const NL = 5;
  const RS = G * G * 5 * NL;
  const rDist = new Float64Array(RS), rG = new Uint32Array(RS), rPrev = new Int32Array(RS), rJump = new Int8Array(RS), rSteps = new Int16Array(RS);
  let rgen = 0;
  const hk = [], hv = [];

  let s = (opts.seed ?? 0) + 777 >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);

  function evaluate(st, keep = false, limit = Infinity) {
    gen++;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (let i = 0; i < N; i++) {
      const v = variants[i][st[i].v];
      for (const [bx, by] of v.body) {
        const x = st[i].x + bx, y = st[i].y + by;
        if (!inWin(x, y)) return null;
        const c = ID(x, y);
        if (occG[c] === gen) return null;
        occG[c] = gen; occ[c] = i;
        if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
      }
      v.ports.forEach((p, j) => { const c = ID(st[i].x + p.x, st[i].y + p.y) * 4 + p.f; portG[c] = gen; portAt[c] = ((i << 8) | j) + 1; });
    }
    const direct = new Set(), pinIn = new Map(), pinOut = new Map();
    for (let i = 0; i < N; i++) {
      const v = variants[i][st[i].v];
      for (const p of v.ports) {
        const nx = st[i].x + p.x + DX[p.f], ny = st[i].y + p.y + DY[p.f];
        if (!inWin(nx, ny)) return null;
        const c = ID(nx, ny);
        if (occG[c] === gen) {
          const k = c * 4 + opp(p.f);
          const q = portG[k] === gen ? variants[(portAt[k] - 1) >> 8][st[(portAt[k] - 1) >> 8].v].ports[(portAt[k] - 1) & 255] : null;
          if (p.keep) { if (q && q.kind === 0) return null; continue; }
          if (!q || q.kind === p.kind || q.e !== p.e || p.e < 0) return null;
          if (E[p.e].seeds.length) return null;            // a seed sits on a belt
          direct.add(p.e);
          continue;
        }
        const want = p.keep ? -1 : p.e + 1;
        if (!p.keep && p.e < 0) return null;
        if (resG[c] === gen && res[c] !== want) return null;
        resG[c] = gen; res[c] = want;
        if (nx < x0) x0 = nx; if (ny < y0) y0 = ny; if (nx > x1) x1 = nx; if (ny > y1) y1 = ny;
        if (!p.keep) (p.kind === 0 ? pinIn : pinOut).set(p.e, { x: nx, y: ny, face: opp(p.f) });
      }
    }
    // Route what is not handed off, nearest first.
    const box = { x0, y0, x1, y1 };
    const todo = [];
    for (let k = 0; k < E.length; k++) {
      if (direct.has(k)) continue;
      const e = E[k], src = byId.get(e.from[0]), dst = byId.get(e.to[0]);
      const io = src.type === "input" ? "in" : dst.type === "output" ? "out" : null;
      if (io && opts.pins) continue;
      todo.push({ k, e, a: src.type === "input" ? null : isSeed(e) ? "seed" : pinOut.get(k), b: dst.type === "output" ? null : pinIn.get(k), need: Math.max(1, e.seeds.length) });
    }
    const md = (t) => (t.a && t.b && t.a !== "seed" ? Math.abs(t.a.x - t.b.x) + Math.abs(t.a.y - t.b.y) : 99);
    // A bound below the score -- each run at least its pins' distance, the
    // box at least the bodies' -- and if even that would be refused, the
    // routing is not worth doing: the decision is the same.
    // A run's length weighs its loop weight (loops.js: `lw`), 1 without one.
    const lbOf = (t) => (t.e.lw ?? 1) * (t.a === "seed" ? 1 : t.a && t.b ? md(t) + 1 : 2);
    let rest = 0;
    for (const t of todo) rest += lbOf(t);
    if (limit < Infinity && cellW * (x1 - x0 + 1) * (y1 - y0 + 1) + rest > limit) return Infinity;
    todo.sort((p, q) => md(p) - md(q));
    const spans = [], paths = new Map();
    let fail = 0, failW = 0, tunnelPins = 0, len = 0, bx0 = x0, by0 = y0, bx1 = x1, by1 = y1;
    for (const t of todo) {
      const path = route(t, box, spans);
      rest -= lbOf(t);
      if (!path) failW += 60 * (t.e.lw ?? 1);       // a heavy run's failure costs as much more
      else {
        for (const c of path) {
          usedG[ID(c.x, c.y)] = gen; used[ID(c.x, c.y)] = t.k;
          len += (c.span || 1) * (t.e.lw ?? 1);
          if (c.x < bx0) bx0 = c.x; if (c.y < by0) by0 = c.y; if (c.x > bx1) bx1 = c.x; if (c.y > by1) by1 = c.y;
        }
        paths.set(t.k, path);
      }
      // The same bound as it goes -- the runs so far as routed, the rest at
      // their pins' distance -- so a move that will be refused stops being
      // routed as soon as that is certain. The decision is unchanged.
      if (limit < Infinity && len + failW + rest + cellW * (bx1 - bx0 + 1) * (by1 - by0 + 1) > limit) return Infinity;
    }
    // A module's pins must be reachable from outside, over free cells.
    const ioPins = [];
    if (opts.pins) {
      for (const [k, p] of pinIn) if (byId.get(E[k].from[0]).type === "input") ioPins.push({ k, p, io: "in" });
      for (const [k, p] of pinOut) if (byId.get(E[k].to[0]).type === "output") ioPins.push({ k, p, io: "out" });
      const wall = (x, y) => { const c = ID(x, y); return occG[c] === gen || usedG[c] === gen || resG[c] === gen; };
      const lx = bx0 - 1, ly = by0 - 1, hx = bx1 + 1, hy = by1 + 1;
      const pinAt = new Set(ioPins.map(({ p }) => ID(p.x, p.y)));
      // Over the surface; with `tunnels`, also under a wall as the program's
      // router can: a jump of 2..5 to a free exit, then a free cell or the
      // pin itself. A seeded ring round a machine (a Merge's control looped
      // back on itself) walls in some of its pins, and a run reaches them
      // only that way -- but it costs the program a tunnel, so a pin reached
      // only so is charged TUNNEL_PIN rather than counted as free. Charged,
      // not refused: refusing left `in turn` with no layout at all, and
      // free let tunnel-only pins win modules they should not (+3% over
      // the corpus).
      const flood = (tunnels) => {
        const seen = new Uint8Array(G * G), q = [];
        for (let x = lx; x <= hx; x++) for (const y of [ly, hy]) { seen[ID(x, y)] = 1; q.push(x, y); }
        for (let y = ly; y <= hy; y++) for (const x of [lx, hx]) { seen[ID(x, y)] = 1; q.push(x, y); }
        while (q.length) {
          const y = q.pop(), x = q.pop();
          for (let d = 0; d < 4; d++) {
            const nx = x + DX[d], ny = y + DY[d];
            if (nx < lx || ny < ly || nx > hx || ny > hy || seen[ID(nx, ny)] || wall(nx, ny)) continue;
            seen[ID(nx, ny)] = 1; q.push(nx, ny);
          }
          if (tunnels) for (let d = 0; d < 4; d++) for (let j = 2; j <= 5; j++) {
            const ex = x + DX[d] * j, ey = y + DY[d] * j, ax = ex + DX[d], ay = ey + DY[d];
            if (ax < lx || ay < ly || ax > hx || ay > hy) break;
            if (wall(ex, ey) || seen[ID(ax, ay)]) continue;
            if (wall(ax, ay)) { if (pinAt.has(ID(ax, ay))) seen[ID(ax, ay)] = 1; continue; }   // the exit feeds the pin
            seen[ID(ax, ay)] = 1; q.push(ax, ay);
          }
        }
        return seen;
      };
      const reached = (seen, p) => !!seen[ID(p.x, p.y)] || [0, 1, 2, 3].some(d => seen[ID(p.x + DX[d], p.y + DY[d])]);
      const surface = flood(false);
      let under = null;
      // On its box's edge too, with opts.pinsOnEdge: reachable is not quite
      // enough once the module is a block among others -- two pins in one
      // pocket must share a cell to be reached, and one program would not
      // route for exactly that. But measured, the rule leaves 47 of the
      // corpus' 62 signatures with no legal layout at all, and the gain went
      // with them, so it is off: compile() keeps the best layout that routes,
      // and a block layout that does not is simply not chosen.
      const edge = !!opts.pinsOnEdge;
      for (const { p } of ioPins) {
        if (edge && !(p.x === bx0 || p.x === bx1 || p.y === by0 || p.y === by1)) { fail++; continue; }
        if (reached(surface, p)) continue;
        if (!under) under = flood(true);
        if (reached(under, p)) tunnelPins++; else fail++;
      }
    }
    const score = len + cellW * (bx1 - bx0 + 1) * (by1 - by0 + 1) + 60 * fail + failW + TUNNEL_PIN * tunnelPins;
    fail += failW > 0 ? 1 : 0;
    if (!keep) return score;
    return { score, fail, direct, paths, ioPins, box: [bx0, by0, bx1, by1] };
  }

  // One edge's run: Dijkstra over (cell, heading), an underground jump of
  // 2..5 as one move. From outside: start on the ring round the box (never
  // facing off it); to outside: end on the ring facing off it.
  function route(t, box, spans) {
    const lx = box.x0 - 3, ly = box.y0 - 3, W = box.x1 - box.x0 + 7, H = box.y1 - box.y0 + 7;
    const onRing = (x, y) => (x === box.x0 - 1 || x === box.x1 + 1) !== (y === box.y0 - 1 || y === box.y1 + 1) && x >= box.x0 - 1 && x <= box.x1 + 1 && y >= box.y0 - 1 && y <= box.y1 + 1;
    const outward = (x, y) => (x === box.x1 + 1 ? 0 : y === box.y1 + 1 ? 1 : x === box.x0 - 1 ? 2 : 3);
    const free = (x, y) => {
      if (x < lx || y < ly || x >= lx + W || y >= ly + H || !inWin(x, y)) return false;
      const c = ID(x, y);
      return occG[c] !== gen && usedG[c] !== gen && (resG[c] !== gen || res[c] === t.k + 1);
    };
    if (t.a === "seed") return t.b && free(t.b.x, t.b.y) ? [{ x: t.b.x, y: t.b.y, kind: "belt", dir: t.b.face }] : null;
    rgen++;
    hk.length = 0; hv.length = 0;
    const D = (k) => (rG[k] === rgen ? rDist[k] : Infinity);
    const setD = (k, v, p, j, n) => { rG[k] = rgen; rDist[k] = v; rPrev[k] = p; rJump[k] = j; rSteps[k] = n; };
    if (t.need > NL - 1) return null;
    // Levels: cells so far, capped one past the seeds. The seeds sit on the
    // first `need` cells, which must be belts, so a tunnel may start only
    // past them -- its entrance is the cell it leaves from. Without that,
    // a seeded ring round a machine walls in the pins inside it (a Merge's
    // control looped back on itself encloses either its lanes or its output).
    const cap = t.need > 1 ? t.need + 1 : 1;
    const st = (x, y, a, l = 1) => ((((y - ly) * W + (x - lx)) * 5 + a) * NL) + (l - 1);
    const dec = (k) => { const l = k % NL + 1, r = (k - (l - 1)) / NL, a = r % 5, cidx = (r - a) / 5; return [lx + cidx % W, ly + Math.floor(cidx / W), a, l]; };
    // A*: the distance to the target, or to the ring for an output to outside.
    const hh = t.b ? (x, y) => Math.abs(x - t.b.x) + Math.abs(y - t.b.y)
      : (x, y) => Math.max(0, Math.min(x - (box.x0 - 1), box.x1 + 1 - x, y - (box.y0 - 1), box.y1 + 1 - y));
    const push = (k, v) => { hk.push(k); hv.push(v); let i = hk.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; } hk[i] = k; hv[i] = v; };
    const pop = () => { const v = hv[0], lk = hk.pop(), lv = hv.pop(); if (hk.length) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= hk.length) break; if (c + 1 < hk.length && hk[c + 1] < hk[c]) c++; if (hk[c] >= lk) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c; } hk[i] = lk; hv[i] = lv; } return v; };
    // A pin walled in on every side cannot be reached: say so at once
    // rather than searching the whole window to find out (the commonest
    // failure, and a failed search is the costliest kind). The exact same
    // answer: the run's last step enters its target from a neighbour, and
    // its first leaves its source to one (a run from outside may end on
    // its first cell, the ring, and a run whose two pins share a cell is
    // that one cell: neither is checked).
    if (t.a && t.b && !(t.a.x === t.b.x && t.a.y === t.b.y)) {
      let inOk = false, outOk = false;
      for (let d = 0; d < 4; d++) {
        if (free(t.b.x + DX[d], t.b.y + DY[d]) || (t.a.x === t.b.x + DX[d] && t.a.y === t.b.y + DY[d])) inOk = true;
        if (free(t.a.x + DX[d], t.a.y + DY[d]) || (t.b.x === t.a.x + DX[d] && t.b.y === t.a.y + DY[d])) outOk = true;
      }
      if (!inOk || !outOk) return null;
    }
    if (t.a) { if (!free(t.a.x, t.a.y)) return null; const k = st(t.a.x, t.a.y, 4); setD(k, 1, -1, 0, 1); push(1 + hh(t.a.x, t.a.y), k); }
    else for (let x = box.x0 - 1; x <= box.x1 + 1; x++) for (let y = box.y0 - 1; y <= box.y1 + 1; y++) if (onRing(x, y) && free(x, y)) { const k = st(x, y, 4); setD(k, 1, -1, 0, 1); push(1 + hh(x, y), k); }
    let goal = -1;
    while (hk.length) {
      const kk = hk[0];
      const k = pop(), [x, y, a, l] = dec(k), c = rDist[k];
      if (kk > c + hh(x, y) + 1e-9) continue;      // a stale heap entry
      if (t.b ? x === t.b.x && y === t.b.y : onRing(x, y) && (t.a || a !== 4)) {
        const face = t.b ? t.b.face : outward(x, y);
        if (l >= t.need && (a === 4 || a !== opp(face))) { goal = k; break; }
        if (t.b) continue;
      }
      for (let d = 0; d < 4; d++) {
        if (a !== 4 && d === opp(a)) continue;
        if (!t.a && a === 4 && d === outward(x, y)) continue;
        const turn = a !== 4 && d !== a ? 0.1 : 0;
        const nx = x + DX[d], ny = y + DY[d];
        if (free(nx, ny)) {
          const nk = st(nx, ny, d, Math.min(cap, l + 1)), nc = c + 1 + turn;
          if (nc < D(nk)) { setD(nk, nc, k, 0, 0); push(nc + hh(nx, ny), nk); }
        }
        if (a === 4 || (t.need > 1 && l <= t.need)) continue;
        // Head on (opts.headOn, as layout.js): fed along the tunnel's axis.
        // Straight exits (opts.straightExits): a straight belt out of the
        // exit before any turn -- the jump lands past it (rJump j + 8)
        // unless it is the run's last cell and already faces on.
        if (opts.headOn && d !== a) continue;
        for (let j = 2; j <= 5; j++) {
          const ex = x + DX[d] * j, ey = y + DY[d] * j, ax = ex + DX[d], ay = ey + DY[d];
          if (!free(ax, ay)) { if (ax < lx || ay < ly || ax >= lx + W || ay >= ly + H) break; continue; }
          if (!free(ex, ey) || (t.b && ex === t.b.x && ey === t.b.y)) continue;
          const h = d % 2 === 0, line = h ? y : x, lo = Math.min(h ? x : y, h ? ex : ey), hi = Math.max(h ? x : y, h ? ex : ey);
          let clash = false;
          for (const [sd, sl, slo, shi] of spans) if (sd === d && sl === line && !(shi < lo || hi < slo)) { clash = true; break; }
          if (clash) continue;
          let nk = st(ax, ay, d, cap), nc = c + j + 1 + 6, hw = j, gx = ax, gy = ay;   // a tunnel costs more than its belts
          if (opts.straightExits && t.b && ax === t.b.x && ay === t.b.y) { if (t.b.face !== d) continue; }
          else if (opts.straightExits) {
            gx = ax + DX[d]; gy = ay + DY[d];
            if (!free(gx, gy)) continue;
            nk = st(gx, gy, d, cap); nc += 1; hw = j + 8;
          }
          if (nc < D(nk)) { setD(nk, nc, k, hw, 1); push(nc + hh(gx, gy), nk); }
        }
      }
    }
    if (goal < 0) return null;
    const chain = [];
    for (let k = goal; k >= 0; k = rPrev[k]) chain.push(k);
    chain.reverse();
    const xy = (k) => dec(k).slice(0, 2);
    const out = [], spans0 = spans.length;
    for (let i = 0; i < chain.length; i++) {
      const [x, y] = xy(chain[i]);
      const nk = chain[i + 1];
      if (nk === undefined) { out.push({ x, y, kind: "belt", dir: t.b ? t.b.face : outward(x, y) }); break; }
      const d = dec(nk)[2], hw = rJump[nk], j = hw & 7;
      const side = i === 0 && !t.a ? { side: outward(x, y) } : {};
      if (!j) out.push({ x, y, kind: "belt", dir: d, ...side });
      else {
        out.push({ x, y, kind: "in", dir: d, ...side });
        const ex = x + DX[d] * j, ey = y + DY[d] * j;
        out.push({ x: ex, y: ey, kind: "out", dir: d, span: j });
        if (hw & 8) out.push({ x: ex + DX[d], y: ey + DY[d], kind: "belt", dir: d });   // head on: straight out
        const h = d % 2 === 0;
        spans.push([d, h ? y : x, Math.min(h ? x : y, h ? ex : ey), Math.max(h ? x : y, h ? ex : ey)]);
      }
    }
    // A run may not use a cell twice. The search does not see its own path
    // (a seeded ring making up its length can loop back through a cell, and
    // a tunnel's exit can be crossed again later), and two entities on one
    // cell are a board that does not fit together: one of them is simply
    // not placed. So it is a failed route, as the main router's is.
    const cellsSeen = new Set();
    for (const c of out) { const kk = ID(c.x, c.y); if (cellsSeen.has(kk)) { spans.length = spans0; return null; } cellsSeen.add(kk); }
    return out;
  }

  // --- the search ---
  let best = null;
  const restarts = opts.restarts ?? 6, moves = opts.moves ?? 1000 + 700 * N;
  const meanW = E.length ? E.reduce((a, e) => a + (e.lw ?? 1), 0) / E.length : 1;
  for (let r = 0; r < restarts; r++) {
    let st = null, cur = null;
    for (let tries = 0; tries < 2000 && cur === null; tries++) {
      st = machines.map((_, i) => ({ x: Math.floor(rnd() * S), y: Math.floor(rnd() * S), v: Math.floor(rnd() * variants[i].length) }));
      cur = evaluate(st);
    }
    if (cur === null) continue;
    // Scaled by the runs' mean loop weight (loops.js), or weighted lengths
    // would anneal that much colder.
    const T0 = 4 * meanW;
    for (let m = 0; m < moves; m++) {
      const Tm = T0 * Math.pow(0.003, m / moves);
      const i = Math.floor(rnd() * N), old = { ...st[i] };
      const k = rnd();
      let j = -1, oldj = null;
      if (k < 0.5) { const r2 = Math.max(1, Math.round(4 * (1 - m / moves))); st[i].x += Math.round((rnd() * 2 - 1) * r2); st[i].y += Math.round((rnd() * 2 - 1) * r2); }
      else if (k < 0.8) st[i].v = Math.floor(rnd() * variants[i].length);
      else if (N > 1) { j = Math.floor(rnd() * N); if (j === i) continue; oldj = { ...st[j] }; [st[i].x, st[j].x] = [st[j].x, st[i].x]; [st[i].y, st[j].y] = [st[j].y, st[i].y]; }
      if (st[i].x < 0 || st[i].y < 0 || st[i].x >= S || st[i].y >= S) { st[i] = old; if (j >= 0) st[j] = oldj; continue; }
      // Accept if the score is under cur + Tm * -ln(u): the Metropolis test,
      // drawn first so evaluate() can stop early.
      const limit = cur - Tm * Math.log(Math.max(1e-12, rnd()));
      const sc = evaluate(st, false, limit);
      if (sc !== null && sc <= limit) { cur = sc; if (!best || cur < best.score - 1e-9) best = { score: cur, st: st.map(q => ({ ...q })) }; }
      else { st[i] = old; if (j >= 0) st[j] = oldj; }
    }
  }
  if (!best) return null;
  const ev = evaluate(best.st, true);
  if (ev.fail) return null;

  // --- the result, as layout() gives one ---
  const [bx0, by0, bx1, by1] = ev.box;
  const sx = (x) => x - bx0, sy = (y) => y - by0;
  const entries = [], at = new Map();
  for (let i = 0; i < N; i++) {
    const b = variants[i][best.st[i].v].b, n = machines[i];
    for (const en of b.ents) {
      const dock = en.ch !== undefined;
      if (!dock) at.set(n.id, entries.length);
      entries.push({ type: en.type, dx: sx(best.st[i].x + en.x), dy: sy(best.st[i].y + en.y), dir: en.dir, flip: en.flip, exit: false, partner: null, emit: en.type === "source" ? en.emit : null, seed: null, ...(dock ? { constFor: [n.id, en.ch] } : { node: n.id }) });
    }
  }
  const pins = { ins: [], outs: [] };
  for (const [k, path] of ev.paths) {
    const e = E[k];
    let pending = null;
    path.forEach((c, q) => {
      const seed = q < e.seeds.length ? e.seeds[q] : null;
      if (c.kind === "belt") entries.push({ type: "belt", dx: sx(c.x), dy: sy(c.y), dir: c.dir, flip: false, exit: false, partner: null, emit: null, seed, edge: e });
      else if (c.kind === "in") { pending = entries.length; entries.push({ type: "under", dx: sx(c.x), dy: sy(c.y), dir: c.dir, flip: false, exit: false, partner: null, emit: null, seed: null, edge: e }); }
      else { entries[pending].partner = entries.length; entries.push({ type: "under", dx: sx(c.x), dy: sy(c.y), dir: c.dir, flip: false, exit: true, partner: pending, emit: null, seed: null, edge: e }); }
    });
    const src = byId.get(e.from[0]), dst = byId.get(e.to[0]);
    if (src.type === "input") pins.ins.push({ name: src.name, node: src.id, x: sx(path[0].x), y: sy(path[0].y), side: path[0].side });
    if (dst.type === "output") { const l = path[path.length - 1]; pins.outs.push({ name: dst.name, node: dst.id, x: sx(l.x), y: sy(l.y), side: l.dir }); }
  }
  for (const { k, p, io } of ev.ioPins) {
    const node = io === "in" ? byId.get(E[k].from[0]) : byId.get(E[k].to[0]);
    (io === "in" ? pins.ins : pins.outs).push({ name: node.name, node: node.id, x: sx(p.x), y: sy(p.y), face: p.face, pin: true });
  }
  return { entries, w: bx1 - bx0 + 1, h: by1 - by0 + 1, at, pins, direct: new Set([...ev.direct].map(k => E[k])), net, scale: 0, dense: true, score: ev.score };
}

// Narrower contracts than "every float32, bit for bit": an integer mode and
// a boolean mode, and the rewrites they allow. Pure; Node tests it.
//
//   int    every input is an integer (magnitude under 2^23, so sums stay
//          exact), and an output of -0 is the same as 0
//   bool   every input is 0 or 1, and an output is only read for its
//          truthiness (> 0, as the machines test it)
//
// The search (search.js) already knows the smallest circuit of one or two
// machines for every function it can tell apart. Under a narrower contract it
// can tell fewer apart, so more pieces of a program have a smaller twin: the
// difference is in the test vectors (integers, or 0 and 1, rather than every
// special float) and in what counts as the same output (an integer with -0
// equal to 0, or just which side of zero). Which of those apply to a piece is
// decided per wire, from what the program can put there:
//
//   types(L, live, mode)    each wire's values: bool (0 or 1), int, or real.
//                           Integer arithmetic stays int; a division or a
//                           reciprocal makes real; a floor makes int again.
//   observe(L, live, mode)  how each wire is read: "truth" if only by tests
//                           (a Swap, Route or Merge control, or a bool-mode
//                           output), "int" if as an integer where -0 cannot
//                           matter (no reciprocal downstream), else "exact".
//
// domainRewriter(mode) is a rewrite pass for lower() (opts.rewrite), the same
// shape as modules.js's rewriter(): wherever a piece of pure machines has a
// smaller equivalent under its wires' contract, it is replaced. A piece is
// tested on its own inputs' domain and compared by its output's observation.

import { buildTables, pieces, evalPiece, evalBody, vectors as floatVectors, key as tableKey, sameBits } from "./search.js";
import { liveFrom, lower } from "./lower.js";
import { simulate } from "./tokensim.js";

const ORDER = { none: 0, bool: 1, int: 2, real: 3 };
const NAMES = ["none", "bool", "int", "real"];
const join = (a, b) => NAMES[Math.max(ORDER[a], ORDER[b])];
const typeOfConst = (v) => (v === 0 || v === 1 ? "bool" : Number.isInteger(v) && Math.abs(v) < 2 ** 23 ? "int" : "real");
const arith = (...ts) => (ts.every(t => t === "bool" || t === "int" || t === "none") ? "int" : "real");
const wk = (n, ch) => `${n}:${ch}`;

// What each output of a machine computes from which inputs, from its opcode
// table (types.json's sim.ops): [opcode, ...args].
function opsOf(L, type) { return L.M.get(type)?.td.sim?.ops || null; }

export function types(L, live, mode) {
  const O = L.T.sim.OPS;
  const t = new Map();
  const tin = (sl) => (!sl ? "none" : sl.c !== undefined ? typeOfConst(sl.c) : t.get(wk(sl.w.n, sl.w.ch)) || "none");
  const inputType = mode === "bool" ? "bool" : mode === "int" ? "int" : "real";
  for (let changed = true, guard = 0; changed && guard < 100; guard++) {
    changed = false;
    const set = (k, v) => { const old = t.get(k) || "none"; const j = join(old, v); if (j !== old) { t.set(k, j); changed = true; } };
    for (const id of live) {
      const n = L.nodes[id];
      if (n.type === "input") { set(wk(id, 0), inputType); continue; }
      if (n.type === "seed") { set(wk(id, 0), typeOfConst(n.value ?? 1)); continue; }
      if (n.type === "fifo") { set(wk(id, 0), tin(n.ins[0])); continue; }
      if (n.type === "output") continue;
      const ops = opsOf(L, n.type);
      if (!ops) { for (let o = 0; o < n.nOut; o++) set(wk(id, o), "real"); continue; }
      ops.forEach(([op, ...a], o) => {
        const ti = (i) => tin(n.ins[i]);
        let r;
        switch (op) {
          case O.OP_IN: r = ti(a[0]); break;
          case O.OP_ADD: r = arith(ti(a[0]), ti(a[1])); break;
          case O.OP_MAC: r = arith(ti(a[0]), ti(a[1]), ti(a[2])); break;
          // Max against the lowest float is a copy (lower.js's fork): its
          // type is the other input's, or every value after a fork read real.
          case O.OP_MAX: {
            const lowest = (i) => n.ins[i]?.c !== undefined && n.ins[i].c <= -3e38;
            r = lowest(a[1]) ? ti(a[0]) : lowest(a[0]) ? ti(a[1]) : join(ti(a[0]), ti(a[1]));
            break;
          }
          case O.OP_FLOOR: r = "int"; break;
          case O.OP_SEL: r = join(ti(a[1]), ti(a[2])); break;
          case O.OP_GATED: r = ti(a[1]); break;
          case O.OP_CONST: r = typeOfConst(n.emit ?? 0); break;
          default: r = "real";
        }
        set(wk(id, o), r);
      });
    }
  }
  return t;
}

// The control inputs of the machines that test a sign, and the output each
// passes that control through on (or -1).
function controls(L, type) {
  const O = L.T.sim.OPS, ops = opsOf(L, type);
  if (!ops) return new Map();
  const ctl = new Map();
  for (const [op, ...a] of ops) if (op === O.OP_SEL || op === O.OP_GATED) ctl.set(a[0], -1);
  ops.forEach(([op, ...a], o) => { if (op === O.OP_IN && ctl.has(a[0])) ctl.set(a[0], o); });
  return ctl;
}

export function observe(L, live, mode, ty = types(L, live, mode)) {
  const O = L.T.sim.OPS;
  const uses = new Map();
  for (const id of live) {
    L.nodes[id].ins.forEach((sl, ch) => {
      if (!sl || !sl.w) return;
      const k = wk(sl.w.n, sl.w.ch);
      if (!uses.has(k)) uses.set(k, []);
      uses.get(k).push([id, ch]);
    });
  }
  // Truth-only: every use is a control (whose pass-through, if used, is
  // truth-only too), or a bool-mode output. A greatest fixpoint.
  const truth = new Map([...uses.keys()].map(k => [k, true]));
  for (let changed = true; changed;) {
    changed = false;
    for (const [k, us] of uses) {
      if (!truth.get(k)) continue;
      const ok = us.every(([id, ch]) => {
        const n = L.nodes[id];
        if (n.type === "output") return mode === "bool";
        const c = controls(L, n.type);
        if (!c.has(ch)) return false;
        const pass = c.get(ch);
        return pass < 0 || !uses.has(wk(id, pass)) || truth.get(wk(id, pass));
      });
      if (!ok) { truth.set(k, false); changed = true; }
    }
  }
  // Zero-sensitive: -0 could reach a reciprocal (the one machine whose
  // answer tells -0 from 0) or, in float mode, an output. A least fixpoint.
  const zs = new Map();
  for (let changed = true; changed;) {
    changed = false;
    for (const [k, us] of uses) {
      if (zs.get(k)) continue;
      const hit = us.some(([id, ch]) => {
        const n = L.nodes[id];
        if (n.type === "output") return mode === "float";
        if (n.type === "recip") return true;
        if (n.type === "fifo") return !!zs.get(wk(id, 0));
        const ops = opsOf(L, n.type);
        if (!ops) return true;
        return ops.some(([op, ...a], o) => {
          const data = op === O.OP_SEL ? a.slice(1, 3) : op === O.OP_GATED ? [a[1]] : op === O.OP_CONST ? [] : a.slice(0, op === O.OP_MAC ? 3 : op === O.OP_IN || op === O.OP_FLOOR || op === O.OP_RECIP ? 1 : 2);
          return data.includes(ch) && !!zs.get(wk(id, o));
        });
      });
      if (hit) { zs.set(k, true); changed = true; }
    }
  }
  const obs = new Map();
  obs.zs = zs;
  for (const k of uses.keys()) {
    const t = ty.get(k) || "real";
    obs.set(k, truth.get(k) && mode !== "float" ? "truth" : mode !== "float" && (t === "int" || t === "bool") && !zs.get(k) ? "int" : "exact");
  }
  return obs;
}

// --- vectors and comparisons per contract ------------------------------------

const INTS_SCREEN = [0, -0, 1, -1, 2, -3, 7, 100, -1000, 65536];
const INTS_FULL = [0, -0, 1, -1, 2, -2, 3, -3, 4, 5, -5, 7, 8, 10, -10, 16, 100, -100, 255, 1000, -1000, 65536, -65536, 1048575];
// search.js's float lists.
const REALS_SCREEN = [0, -0, 1, -1, 2, 0.5, -3, 16777216, -3e38, NaN];
const REALS_FULL = [0, -0, 1, -1, 2, -2, 0.5, -0.5, 3, -3, 7, 1 / 3, 1e-30, -1e-30, 16777216, -16777216, 3e38, -3e38, NaN, 123.75];
const domainValues = (t, full) => (t === "bool" ? [0, 1] : t === "int" ? (full ? INTS_FULL : INTS_SCREEN) : full ? REALS_FULL : REALS_SCREEN);
const vcache = new Map();
// Test vectors for a piece whose inputs are of types tx, ty: every pair from
// each one's values, and random ones from each one's domain. Two reals are
// exactly search.js's vectors, so float pieces match its table.
export function vectorsFor(tx, ty, full) {
  const real = (t) => t !== "int" && t !== "bool";
  if (real(tx) && real(ty)) return floatVectors(full);
  const k = `${tx}/${ty}/${full}`;
  if (vcache.has(k)) return vcache.get(k);
  const xs = [], ys = [];
  for (const a of domainValues(tx, full)) for (const b of domainValues(ty, full)) { xs.push(a); ys.push(b); }
  let s = 999;
  const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const rand = (t) => (t === "bool" ? (r() < 0.5 ? 0 : 1) : t === "int" ? Math.round((r() - 0.5) * 2 ** 17) : Math.fround((r() - 0.5) * 200));
  if (tx !== "bool" || ty !== "bool") for (let i = 0; i < (full ? 64 : 24); i++) { xs.push(rand(tx)); ys.push(rand(ty)); }
  const v = { xs: Float32Array.from(xs), ys: Float32Array.from(ys), n: xs.length };
  vcache.set(k, v);
  return v;
}
// What counts as the same output.
export function normFor(obs) {
  if (obs === "truth") return (a) => Float32Array.from(a, v => (v > 0 ? 1 : 0));
  if (obs === "int") return (a) => Float32Array.from(a, v => (Object.is(v, -0) ? 0 : v));
  return null;
}

// Tables per (input types, observation), built on first use and kept: the
// three observations of one pair of input types in one pass.
const OBS = ["exact", "int", "truth"];
const tables = new Map();
export function tableFor(tx, ty, obs) {
  const k = `${tx}/${ty}`;
  if (!tables.has(k)) {
    const ts = buildTables({ gates: 2, V: vectorsFor(tx, ty, false), as: [0, 1, 2] });
    tables.set(k, Object.fromEntries(OBS.map((o, i) => [o, ts[i]])));
  }
  return tables.get(k)[obs];
}

// The rewrite pass. Stats land in `stats` if given: { replaced, saved }.
export function domainRewriter(mode, { stats = null, weights = { machines: 1, subunits: 1 } } = {}) {
  return (L, io, live) => {
    if (mode === "float") return live;
    for (let round = 0; round < 200; round++) {
      if (stats?.limit !== undefined && (stats.replaced || 0) >= stats.limit) break;
      const ty = types(L, live, mode), ob = observe(L, live, mode, ty);
      let done = false;
      const ps = pieces(L, live).sort((a, b) => b.nodes.length - a.nodes.length);
      const uses = new Map();
      for (const id of live) for (const sl of L.nodes[id].ins) if (sl?.w) { const k = `${sl.w.n}:${sl.w.ch}`; uses.set(k, (uses.get(k) || 0) + 1); }
      for (const p of ps) {
        const obs = ob.get(wk(p.root, p.och)) || "exact";
        const tExt = p.ext.map(k => ty.get(k) || "real");
        if (obs === "exact" && tExt.every(t => t === "real")) continue;     // the float search's business
        for (const order of p.ext.length === 1 ? [[0, 1]] : [[0, 1], [1, 0]]) {
          const tx = tExt[order.indexOf(0)], tyy = p.ext.length === 1 ? tx : tExt[order.indexOf(1)];
          const V = vectorsFor(tx, tyy, false), norm = normFor(obs);
          const arr = evalPiece(L, p, V.xs, V.ys, V.n, order);
          const best = tableFor(tx, tyy, obs).get(tableKey(arr, OBS.indexOf(obs)));
          if (!best || best.cost >= p.nodes.length) continue;
          const before = new Set(p.nodes.map(id => (L.nodes[id].mod !== undefined ? `m${L.nodes[id].mod}` : `n${id}`))).size;
          const after = best.cost >= 2 ? 1 : best.cost;
          // A circuit that reads an input more often than the piece did needs
          // that many more copies of it (a fork each, unless a pass-through
          // happens to serve), and one that reads it less frees some.
          const usesIn = (refs) => [0, 1].map(e => refs.filter(r => r === e).length);
          const pieceRefs = [];
          for (const id of p.nodes) for (const sl of L.nodes[id].ins) if (sl?.w) { const e = p.ext.indexOf(`${sl.w.n}:${sl.w.ch}`); if (e >= 0) pieceRefs.push(order[e]); }
          const bestRefs = best.out === "x" ? [0] : best.out === "y" ? [1] : best.body.flatMap(g => g.ins.filter(r => r === "x" || r === "y").map(r => (r === "x" ? 0 : 1)));
          const [p0, p1] = usesIn(pieceRefs), [b0, b1] = usesIn(bestRefs);
          // Copies of an input: (uses - 1) of them, counting its uses outside too.
          const outside = (e) => (uses.get(p.ext[order.indexOf(e)]) || 0) - (e === 0 ? p0 : p1);
          const copies = (e, n) => Math.max(0, outside(e) + n - 1);
          const dCopies = p.ext.length ? copies(0, b0) - copies(0, p0) + (p.ext.length > 1 ? copies(1, b1) - copies(1, p1) : 0) : 0;
          const gain = weights.machines * (p.nodes.length - best.cost - dCopies) + weights.subunits * (before - after);
          if (gain <= 0) continue;
          // Confirm on the full vectors of the same domain, plus values made
          // from the piece's own constants: a test against 6 is "always true"
          // on vectors that never hold a 6, and the first version of this
          // pass rewrote a Calculator's "o == 6" to exactly that.
          const F = withConstants(vectorsFor(tx, tyy, true), L, p, tx, tyy);
          const a = evalPiece(L, p, F.xs, F.ys, F.n, order), b = evalBody(best.body, best.out, F.xs, F.ys, F.n);
          if (!sameBits(norm ? norm(a) : a, norm ? norm(b) : b)) continue;
          if (stats?.log) stats.log.push({ nodes: p.nodes.map(id => `${L.nodes[id].type}${JSON.stringify(L.nodes[id].ins.map(sl => (sl?.c !== undefined ? sl.c : sl?.w ? `${sl.w.n}:${sl.w.ch}` : null)))}`), ext: p.ext, tExt, obs, out: `${p.root}:${p.och}`, best: best.body.map(g => `${g.type}(${g.ins.join(",")})`).join("; ") + ` -> ${best.out}` });
          apply(L, p, best, order);
          if (stats) { stats.replaced = (stats.replaced || 0) + 1; stats.saved = (stats.saved || 0) + p.nodes.length - best.cost; }
          live = liveFrom(L);
          done = true;
          break;
        }
        if (done) break;
      }
      if (!done) break;
    }
    return live;
  };
}

// The vectors, and around each constant c in the piece: c, c +- 1, -c,
// -c +- 1 and c / 2 for either input, and pairs whose difference or sum is
// c -- where a comparison against c changes its mind. Only values the
// input's domain can hold.
function withConstants(V, L, p, tx, ty) {
  const cs = new Set();
  for (const id of p.nodes) for (const sl of L.nodes[id].ins) if (sl && sl.c !== undefined && Number.isFinite(sl.c) && Math.abs(sl.c) < 1e30) cs.add(sl.c);
  if (!cs.size) return V;
  const fits = (t, v) => (t === "bool" ? v === 0 || v === 1 : t === "int" ? Number.isInteger(v) && Math.abs(v) < 2 ** 23 : true);
  const vals = new Set();
  for (const c of cs) for (const v of [c, c - 1, c + 1, -c, -c - 1, -c + 1, c / 2]) vals.add(Math.fround(v));
  const base = [0, 1, -1, 2, 3, -3, 7];
  const xs = Array.from(V.xs), ys = Array.from(V.ys);
  const add = (x, y) => { if (fits(tx, x) && fits(ty, y)) { xs.push(Math.fround(x)); ys.push(Math.fround(y)); } };
  for (const v of vals) for (const b of base) { add(v, b); add(b, v); }
  for (const v of vals) for (const w of vals) add(v, w);
  for (const c of cs) for (const b of base) { add(b + c, b); add(b, b + c); add(c - b, b); add(b, c - b); }
  return { xs: Float32Array.from(xs), ys: Float32Array.from(ys), n: xs.length };
}

// lower() under a contract: the rewrite, then copies made by Shear(x, 0)
// where -0 cannot matter (opts.copier: "shear", the default, or "max"), and
// the plain lowering kept instead if that came out smaller -- the rewrite
// prices the copies it causes only roughly.
export function lowerIn(T, prog, mode, { copier = "shear", stats = null, orderSeed = 0, extra = null } = {}) {
  // `extra`: a rewrite run after the contract's (modlib.js's modules), under
  // the same safety net: if the result disagrees with the plain lowering,
  // it is dropped first.
  const plain = lower(T, prog, { orderSeed });
  if (extra) {
    const base = mode === "float" ? plain : lowerIn(T, prog, mode, { copier, stats, orderSeed });
    const cand = mode === "float" ? lower(T, prog, { orderSeed, rewrite: extra }) : lowerInWith(T, prog, mode, { copier, orderSeed, extra });
    const inMode = mode === "bool" ? "bool" : "int";
    const ref = probe(T, prog, plain, inMode);
    return agrees(probe(T, prog, cand, inMode, ref.inputs), ref, mode === "float" ? "exact" : mode) ? cand : base;
  }
  if (mode === "float") return plain;
  const copy = copier === "shear" ? (L, live) => {
    const zs = observe(L, live, mode).zs;
    return (w) => (zs.get(`${w.n}:${w.ch}`) ? "max" : "shear");
  } : null;
  const build = (limit) => lower(T, prog, { rewrite: domainRewriter(mode, { stats: limit === undefined ? stats : { limit } }), copier: copy, orderSeed });
  let net = build();
  // The safety net. Each rewrite is confirmed piece by piece, but a smaller
  // piece reshapes how copies are chained (lower.js's fanout()), and one such
  // reshaping was seen to deadlock a fuzzed program -- every piece right, the
  // whole stalled. So the result is run against the plain lowering by the
  // token simulator on random inputs of the domain, and if they disagree,
  // only the longest prefix of the rewrites that agrees is kept.
  const ref = probe(T, prog, plain, mode);
  if (!agrees(probe(T, prog, net, mode, ref.inputs), ref, mode)) {
    let lo = 0, hi = stats?.replaced ?? 64;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (agrees(probe(T, prog, build(mid), mode, ref.inputs), ref, mode)) lo = mid; else hi = mid - 1;
    }
    net = lo ? build(lo) : plain;
    if (stats) stats.kept = lo;
  }
  const m = (n) => n.nodes.filter(x => !["input", "output", "seed", "fifo"].includes(x.type)).length;
  return m(net) <= m(plain) ? net : plain;
}

function lowerInWith(T, prog, mode, { copier, orderSeed, extra }) {
  const copy = copier === "shear" ? (L, live) => {
    const zs = observe(L, live, mode).zs;
    return (w) => (zs.get(`${w.n}:${w.ch}`) ? "max" : "shear");
  } : null;
  const dom = domainRewriter(mode);
  return lower(T, prog, { orderSeed, copier: copy, rewrite: (L, io, live) => dom(L, io, extra(L, io, live)) });
}

// The token simulator's answers on a few random inputs of the domain.
function probe(T, prog, net, mode, inputs = null) {
  if (!inputs) {
    let s = 4242;
    const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const vals = mode === "bool" ? [0, 1] : [-7, -3, -1, 0, 1, 2, 3, 5, 6, 12, 100];
    inputs = [];
    for (let k = 0; k < 4; k++) inputs.push(Object.fromEntries(prog.ins.map(d => [d.name, Array.from({ length: 8 }, () => vals[Math.floor(r() * vals.length)])])));
  }
  const outs = inputs.map(ins => { try { return simulate(T, net, { inputs: ins, cap: 2, untilIdle: true, maxTicks: 20000 }).outputs; } catch { return null; } });
  return { inputs, outs };
}
function agrees(a, b, mode) {
  const same = (x, y) => (mode === "exact" ? Object.is(Math.fround(x), Math.fround(y)) : mode === "bool" ? (x > 0) === (y > 0) : (Object.is(x, -0) ? 0 : x) === (Object.is(y, -0) ? 0 : y) || (Number.isNaN(x) && Number.isNaN(y)));
  return a.outs.every((o, i) => {
    const r = b.outs[i];
    if (!o || !r) return o === r;
    return Object.keys(r).every(k => o[k].length === r[k].length && o[k].every((v, j) => same(v, r[k][j])));
  });
}

// Put `best` in place of piece p (modules.js's apply(), with the domain's
// module name).
function apply(L, p, best, order) {
  const ext = p.ext.map(k => { const [n, ch] = k.split(":").map(Number); return { n, ch }; });
  const x = ext[order.indexOf(0)], y = ext[order.indexOf(1)];
  const inst = best.cost >= 2 ? L.newInstance("simplified") : null;
  const made = [];
  const leaf = (r) => (r === "x" ? x : r === "y" ? y : Array.isArray(r) ? L.out(made[r[1]], r[2]) : r);
  for (const g of best.body) {
    const nd = L.gate(g.type, g.ins.map(leaf), "simplified");
    if (inst) nd.mod = inst.id;
    made.push(nd);
  }
  const result = best.out === "x" ? x : best.out === "y" ? y : L.out(made[best.out[0]], best.out[1]);
  for (const nd of L.nodes) {
    nd.ins.forEach((sl, i) => {
      if (sl && sl.w && sl.w.n === p.root && sl.w.ch === p.och) nd.ins[i] = { ...sl, w: result };
    });
  }
}

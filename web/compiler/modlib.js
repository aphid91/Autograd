// Functional modules: a small circuit with named inputs and outputs, put in
// place of ANY piece of a program that computes the same functions of its
// inputs -- not only a piece built the same way. Pure; Node tests it.
//
// A module is made from a stamp (the player's own design, stampModule()) or
// mined from the corpus (mine()). Its machines must all be ones that fire on
// every input and emit on every output (search.js's PURE: Shear, Mac, Max,
// Floor, 1/x, Swap), so that swapping one circuit for another changes
// values, never tokens -- the same condition the search's rewrite relies on.
//
//   module: { name, net, inputs: [name], outputs: [name], entry?, mined? }
//     net   in library.js's subnet form: members 0..m-1, then an input node
//           per input (index k), then an output node per output (index k)
//     entry its layout (library.js), pins named "i@m.ch" / "o@m.ch" by the
//           member port they serve, so an instance that leaves an output
//           unused still finds the rest
//
//   moduleRewriter(mods) -> a lower() rewrite pass: every piece computing
//     what a module computes (at least as many machines, the same number
//     of inputs, every result leaving it one of the module's outputs) is
//     replaced by an instance of the module, a module of its name
//   mine(T, programs) -> candidate modules, ranked
//
// Pieces are found by growing connected sets of pure machines up to a size,
// and tested by fingerprint: each output's float32 bits over test vectors
// (special values, random ones, and values made from the piece's own
// constants), for every assignment of its inputs to the module's. A match is
// confirmed on a second, larger set before anything is replaced.

import { evalGate, PURE } from "./search.js";
import { liveFrom, lower } from "./lower.js";
import { parse } from "./parse.js";
import { types as wireTypes, observe } from "./domain.js";

const PURE_SET = new Set(PURE);
const SPECIAL = [0, -0, 1, -1, 2, -2, 0.5, -0.5, 3, -3, 7, 1 / 3, 1e-30, 16777216, -16777216, 3e38, -3e38, NaN, 123.75, 100];
const keyOf = (arr) => Array.from(new Uint32Array(arr.buffer, arr.byteOffset, arr.length)).join(",");
const passOf = (type, o, ins) => (type === "shear" ? (o === 0 ? ins[0] : null) : type === "mac" ? (o < 2 ? ins[o] : null) : type === "swap" ? (o === 0 ? ins[0] : null) : null);

// k input arrays: every special value against every other in the first two
// inputs, the rest drawn, plus random values, plus values round `consts`.
function vectors(k, consts, n, doms = null) {
  let s = 4242 + k * 31 + n;
  const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const near = [];
  for (const c of consts) if (Number.isFinite(c) && Math.abs(c) < 1e30) near.push(c, c - 1, c + 1, -c, c / 2);
  const pool = [...SPECIAL, ...near];
  const X = Array.from({ length: k }, () => new Float32Array(n));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < k; j++) {
      const u = r();
      const d = doms?.[j];
      X[j][i] = d === "bool" ? (u < 0.5 ? 0 : 1)
        : d === "int" ? (u < 0.4 ? Math.round(pool[Math.floor(r() * pool.length)]) || 0 : u < 0.8 ? Math.round((r() - 0.5) * 40) : Math.round((r() - 0.5) * 2 ** 17))
        : u < 0.55 ? pool[Math.floor(r() * pool.length)] : u < 0.8 ? Math.round((r() - 0.5) * 40) : Math.fround((r() - 0.5) * 2000);
      if (d === "int" && !Number.isFinite(X[j][i])) X[j][i] = 0;
    }
    // Pairs a constant apart, where a comparison against it turns.
    if (k >= 2 && near.length && r() < 0.15 && doms?.[1] !== "bool") { X[1][i] = X[0][i] - near[Math.floor(r() * near.length)]; if (doms?.[1] === "int") X[1][i] = Math.round(X[1][i]); }
  }
  return X;
}

// --- a module's own functions ----------------------------------------------------

function topoMembers(net, nMem) {
  const indeg = new Array(nMem).fill(0), succ = Array.from({ length: nMem }, () => []);
  for (const e of net.edges) if (e.from[0] < nMem && e.to[0] < nMem) { indeg[e.to[0]]++; succ[e.from[0]].push(e.to[0]); }
  const q = [], out = [];
  for (let i = 0; i < nMem; i++) if (!indeg[i]) q.push(i);
  while (q.length) { const i = q.shift(); out.push(i); for (const j of succ[i]) if (!--indeg[j]) q.push(j); }
  return out.length === nMem ? out : null;
}
export function membersOf(mod) { return mod.net.nodes.filter(n => n.type !== "input" && n.type !== "output" && n.type !== "seed").length; }

// The module's outputs on input arrays X: one array per output.
export function evalModule(mod, X, n) {
  const net = mod.net, nMem = membersOf(mod);
  const vals = new Map();             // "m:ch" -> array
  const inOf = new Map(net.edges.map(e => [`${e.to[0]}:${e.to[1]}`, e]));
  for (const m of topoMembers(net, nMem)) {
    const nd = net.nodes[m];
    const ins = [];
    const nIn = { shear: 2, mac: 3, max: 2, floor: 1, recip: 1, swap: 3 }[nd.type];
    for (let ch = 0; ch < nIn; ch++) {
      if (nd.consts[ch] !== undefined) { ins.push(new Float32Array(n).fill(nd.consts[ch])); continue; }
      const e = inOf.get(`${m}:${ch}`);
      const src = net.nodes[e.from[0]];
      ins.push(src.type === "input" ? X[src.index] : vals.get(`${e.from[0]}:${e.from[1]}`));
    }
    evalGate(nd.type, ins, n).forEach((a, o) => vals.set(`${m}:${o}`, a || passOf(nd.type, o, ins)));
  }
  return mod.outputs.map((_, k) => {
    const e = net.edges.find(q => net.nodes[q.to[0]].type === "output" && net.nodes[q.to[0]].index === k);
    return vals.get(`${e.from[0]}:${e.from[1]}`);
  });
}
const modConsts = (mod) => mod.net.nodes.flatMap(n => Object.values(n.consts || {}));

// --- pieces of a program -----------------------------------------------------------

// Connected sets of pure machines (adjacent through a wire), sizes lo..hi.
function connectedSets(L, live, lo, hi) {
  const pure = [...live].filter(id => PURE_SET.has(L.nodes[id].type) && L.nodes[id].device === undefined);
  const isP = new Set(pure);
  const adj = new Map(pure.map(id => [id, new Set()]));
  for (const id of pure) for (const sl of L.nodes[id].ins) if (sl?.w && isP.has(sl.w.n) && !sl.back) { adj.get(id).add(sl.w.n); adj.get(sl.w.n).add(id); }
  // Machines reading the same wire are neighbours too: a compare-exchange's
  // max and its min share their inputs and nothing else.
  const readers = new Map();
  for (const id of pure) for (const sl of L.nodes[id].ins) if (sl?.w && !sl.back) { const k = `${sl.w.n}:${sl.w.ch}`; if (!readers.has(k)) readers.set(k, []); readers.get(k).push(id); }
  for (const rs of readers.values()) for (const a of rs) for (const b of rs) if (a !== b) adj.get(a).add(b);
  const out = [];
  // ESU: each set once, grown from its smallest member.
  for (const v of pure) {
    const ext = (set, extn, w) => {
      if (set.length >= lo) out.push(set.slice());
      if (set.length >= hi) return;
      const cand = [...extn];
      while (cand.length) {
        const u = cand.pop();
        extn.delete(u);
        const next = new Set(extn);
        for (const x of adj.get(u)) if (x > v && !set.includes(x) && !nbr(set, x)) next.add(x);
        set.push(u); ext(set, next, w); set.pop();
      }
    };
    const nbr = (set, x) => set.some(y => adj.get(y).has(x));
    ext([v], new Set([...adj.get(v)].filter(x => x > v)), v);
  }
  return out;
}

// A set's inputs (wires in from outside, constants aside) and results (its
// outputs used outside it, or by an output).
function shape(L, live, set, usesOf) {
  const inSet = new Set(set), ext = [], extKey = new Set(), leaving = [];
  for (const id of set) for (const sl of L.nodes[id].ins) {
    if (!sl) return null;
    if (sl.w && !inSet.has(sl.w.n)) { const k = `${sl.w.n}:${sl.w.ch}`; if (!extKey.has(k)) { extKey.add(k); ext.push({ n: sl.w.n, ch: sl.w.ch }); } }
  }
  for (const id of set) for (let ch = 0; ch < L.nodes[id].nOut; ch++) {
    const us = usesOf.get(`${id}:${ch}`) || [];
    if (us.some(u => !inSet.has(u))) leaving.push({ n: id, ch });
  }
  return { ext, leaving };
}

// The set's results on input arrays (ext[i] <- X[perm[i]]).
function evalSet(L, set, ext, X, perm, n, leaving) {
  const inSet = new Set(set), vals = new Map();
  const extIdx = new Map(ext.map((w, i) => [`${w.n}:${w.ch}`, i]));
  const done = new Set();
  const get = (sl) => {
    if (sl.c !== undefined) return new Float32Array(n).fill(sl.c);
    const k = `${sl.w.n}:${sl.w.ch}`;
    if (extIdx.has(k)) return X[perm[extIdx.get(k)]];
    run(sl.w.n);
    return vals.get(k);
  };
  const run = (id) => {
    if (done.has(id) || !inSet.has(id)) return;
    done.add(id);
    const nd = L.nodes[id], ins = nd.ins.map(get);
    evalGate(nd.type, ins, n).forEach((a, o) => vals.set(`${id}:${o}`, a || passOf(nd.type, o, ins)));
  };
  for (const id of set) run(id);
  return leaving.map(w => vals.get(`${w.n}:${w.ch}`));
}
function* perms(k) {
  const a = [...Array(k).keys()];
  const go = function* (i) { if (i === k) { yield a.slice(); return; } for (let j = i; j < k; j++) { [a[i], a[j]] = [a[j], a[i]]; yield* go(i + 1); [a[i], a[j]] = [a[j], a[i]]; } };
  yield* go(0);
}

// Does `set` compute what `mod` does? -> { perm, outOf: [module output per
// leaving wire] } or null.
// Under a contract (domain.js: int or bool), a piece is tested on its
// inputs' domains and each result compared as it is read -- by sign where
// only tests read it, as an integer (-0 is 0) where that is all that can
// matter -- so a module that agrees only where the contract holds still
// matches. `dom`: { tExt: [type per input], obs: [observation per result] }.
const NORM = {
  truth: (a) => Float32Array.from(a, v => (v > 0 ? 1 : 0)),
  int: (a) => Float32Array.from(a, v => (Object.is(v, -0) ? 0 : v)),
  exact: (a) => a,
};
function matchSet(L, set, sh, mod, cache, dom = null) {
  const k = mod.inputs.length;
  if (sh.ext.length !== k || sh.leaving.length === 0 || sh.leaving.length > mod.outputs.length) return null;
  const consts = [...modConsts(mod)];
  for (const id of set) for (const sl of L.nodes[id].ins) if (sl?.c !== undefined) consts.push(sl.c);
  let found = null;
  for (const perm of perms(k)) {
    // Module input perm[i] is fed by the piece's input i, in its domain.
    const doms = dom ? (() => { const d = new Array(k); perm.forEach((mi, i) => { d[mi] = dom.tExt[i]; }); return d; })() : null;
    let ok = true, outOf = null;
    for (const n of [96, 640]) {
      const X = vectors(k, consts, n, doms);
      const ck = `${n}|${doms ? doms.join(",") : ""}`;
      if (!cache.has(ck)) cache.set(ck, evalModule(mod, X, n));
      const mOut = cache.get(ck);
      const got = evalSet(L, set, sh.ext, X, perm, n, sh.leaving);
      outOf = got.map((g, i) => {
        const norm = NORM[dom?.obs[i] || "exact"];
        const gk = keyOf(norm(g));
        return mOut.findIndex(mo => keyOf(norm(mo)) === gk);
      });
      if (!outOf.every(i => i >= 0) || new Set(outOf).size !== outOf.length) { ok = false; break; }
    }
    if (ok) { found = { perm, outOf }; break; }
  }
  return found;
}

// --- the rewrite --------------------------------------------------------------------

export function moduleRewriter(mods, { stats = null, slack = 2, mode = "float" } = {}) {
  const usable = mods.filter(m => m.net && membersOf(m) > 0 && m.net.nodes.every(n => n.type === "input" || n.type === "output" || PURE_SET.has(n.type)) && topoMembers(m.net, membersOf(m)));
  return (L, io, live) => {
    // A node this pass made is never matched again: modules that compute
    // the same thing would otherwise trade one piece back and forth.
    const placed = new Set();
    for (let round = 0; round < 500; round++) {
      const usesOf = new Map();
      for (const id of live) L.nodes[id].ins.forEach(sl => { if (sl?.w) { const k = `${sl.w.n}:${sl.w.ch}`; if (!usesOf.has(k)) usesOf.set(k, []); usesOf.get(k).push(id); } });
      let applied = false;
      const ty = mode !== "float" ? wireTypes(L, live, mode) : null, ob = ty ? observe(L, live, mode, ty) : null;
      for (const mod of usable) {
        const nm = membersOf(mod), cache = new Map();
        // Never more machines than the piece: a module is used where it is
        // at least as small as what it replaces.
        const sets = connectedSets(L, live, nm, nm + slack).sort((a, b) => b.length - a.length);
        for (const set of sets) {
          if (set.some(id => placed.has(id))) continue;
          const sh = shape(L, live, set, usesOf);
          if (!sh) continue;
          // Copies count: a module that reads an input more often than the
          // piece did needs that many more of it (a fork each), so the
          // machines it costs are its own plus those.
          const pieceUses = sh.ext.map(w => set.reduce((a, id) => a + L.nodes[id].ins.filter(sl => sl?.w && sl.w.n === w.n && sl.w.ch === w.ch).length, 0));
          const modUses = mod.inputs.map((_, k) => mod.net.edges.filter(e => mod.net.nodes[e.from[0]].type === "input" && mod.net.nodes[e.from[0]].index === k).length);
          if (sh.ext.length !== mod.inputs.length) continue;
          // The contract applies only where every input is in its domain.
          let dom = null;
          if (ty) {
            const tExt = sh.ext.map(w => ty.get(`${w.n}:${w.ch}`) || "real");
            if (tExt.every(t => t === "int" || t === "bool")) dom = { tExt, obs: sh.leaving.map(w => ob.get(`${w.n}:${w.ch}`) || "exact") };
          }
          const m = matchSet(L, set, sh, mod, dom ? new Map() : cache, dom);
          if (!m) continue;
          const extra = sh.ext.reduce((a, w, i) => a + Math.max(0, modUses[m.perm[i]] - pieceUses[i]), 0);
          if (nm + extra > set.length) continue;
          for (const g of place(L, mod, sh, m)) placed.add(g.id);
          if (stats) { stats.replaced = (stats.replaced || 0) + 1; stats.saved = (stats.saved || 0) + set.length - nm; (stats.by ||= {})[mod.name] = (stats.by[mod.name] || 0) + 1; }
          live = liveFrom(L);
          applied = true;
          break;
        }
        if (applied) break;
      }
      if (!applied) break;
    }
    return live;
  };
}

// An instance of `mod` in L, fed by the piece's inputs, its outputs taking
// over the piece's results.
function place(L, mod, sh, m) {
  const net = mod.net, nMem = membersOf(mod);
  const inst = L.newInstance(mod.name);
  const made = new Array(nMem);
  const inOf = new Map(net.edges.map(e => [`${e.to[0]}:${e.to[1]}`, e]));
  // ext[i] feeds module input perm[i].
  const extFor = new Map(m.perm.map((mi, i) => [mi, sh.ext[i]]));
  for (const k of topoMembers(net, nMem)) {
    const nd = net.nodes[k];
    const nIn = { shear: 2, mac: 3, max: 2, floor: 1, recip: 1, swap: 3 }[nd.type];
    const ins = [];
    for (let ch = 0; ch < nIn; ch++) {
      if (nd.consts[ch] !== undefined) { ins.push(nd.consts[ch]); continue; }
      const e = inOf.get(`${k}:${ch}`), src = net.nodes[e.from[0]];
      ins.push(src.type === "input" ? extFor.get(src.index) : L.out(made[e.from[0]], e.from[1]));
    }
    const g = L.gate(nd.type, ins, mod.name);
    g.mod = inst.id;
    made[k] = g;
  }
  const mine = new Set(made);
  const outWire = (k) => {
    const e = net.edges.find(q => net.nodes[q.to[0]].type === "output" && net.nodes[q.to[0]].index === k);
    return L.out(made[e.from[0]], e.from[1]);
  };
  sh.leaving.forEach((w, i) => {
    const to = outWire(m.outOf[i]);
    for (const nd of L.nodes) { if (mine.has(nd)) continue; nd.ins.forEach((sl, j) => { if (sl?.w && sl.w.n === w.n && sl.w.ch === w.ch) nd.ins[j] = { ...sl, w: to }; }); }
  });
  return made;
}

// --- mining the corpus ------------------------------------------------------------

// Every connected piece of 2..maxSize pure machines with 1..3 inputs and
// 1..2 results, across the programs, grouped by what it computes (its
// results' fingerprints, the inputs in the order that gives the smallest
// key). Each group: how often, its smallest circuit, and a score -- uses
// times machines, what a tight block of it is worth. Returns modules
// (named by their machines) with `mined: { uses, programs, size }`.
export function mine(T, programs, { maxSize = 5, minUses = 3 } = {}) {
  const groups = new Map();
  for (const p of programs) {
    let prog;
    try { prog = parse(p.text); } catch { continue; }
    if (prog.devices?.length) continue;          // uses module instances: not mined
    let captured = null;
    lower(T, prog, { rewrite: (L, io, live) => { captured = { L, live }; return live; } });
    const { L, live } = captured;
    const usesOf = new Map();
    for (const id of live) L.nodes[id].ins.forEach(sl => { if (sl?.w) { const k = `${sl.w.n}:${sl.w.ch}`; if (!usesOf.has(k)) usesOf.set(k, []); usesOf.get(k).push(id); } });
    for (const set of connectedSets(L, live, 2, maxSize)) {
      const sh = shape(L, live, set, usesOf);
      if (!sh || sh.ext.length < 1 || sh.ext.length > 3 || sh.leaving.length < 1 || sh.leaving.length > 2) continue;
      const k = sh.ext.length, X = vectors(k, [], 96);
      let best = null;
      for (const perm of perms(k)) {
        const key = evalSet(L, set, sh.ext, X, perm, 96, sh.leaving).map(keyOf).sort().join("|");
        if (best === null || key < best.key) best = { key, perm };
      }
      const gk = `${k}|${best.key}`;
      if (!groups.has(gk)) groups.set(gk, { uses: 0, programs: new Set(), smallest: null });
      const g = groups.get(gk);
      g.uses++;
      g.programs.add(p.name);
      if (!g.smallest || set.length < g.smallest.set.length) g.smallest = { set, sh, L, perm: best.perm };
    }
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.uses < minUses) continue;
    const mod = moduleOfSet(g.smallest);
    mod.mined = { uses: g.uses, programs: [...g.programs], size: g.smallest.set.length, score: g.uses * g.smallest.set.length };
    out.push(mod);
  }
  // A piece inside a bigger one that is always there too is noise: keep the
  // biggest of nested ones with the same uses.
  out.sort((a, b) => b.mined.score - a.mined.score);
  return out;
}

// A module from a piece of a value graph: its machines in creation order,
// its inputs in the piece's own order, its results as outputs.
function moduleOfSet({ set, sh, L }) {
  const order = [...set].sort((a, b) => a - b), ix = new Map(order.map((id, i) => [id, i]));
  const nodes = order.map((id, i) => {
    const nd = L.nodes[id], consts = {};
    nd.ins.forEach((sl, ch) => { if (sl?.c !== undefined) consts[ch] = sl.c; });
    return { id: i, type: nd.type, consts };
  });
  const edges = [];
  const extIdx = new Map(sh.ext.map((w, i) => [`${w.n}:${w.ch}`, i]));
  const inputs = sh.ext.map((_, i) => `in ${i}`), outputs = sh.leaving.map((_, i) => `out ${i}`);
  inputs.forEach((_, k) => nodes.push({ id: nodes.length, type: "input", consts: {}, name: `i${k}`, index: k }));
  outputs.forEach((_, k) => nodes.push({ id: nodes.length, type: "output", consts: {}, name: `o${k}`, index: k }));
  const inBase = order.length, outBase = order.length + inputs.length;
  for (const id of order) L.nodes[id].ins.forEach((sl, ch) => {
    if (!sl?.w) return;
    const k = `${sl.w.n}:${sl.w.ch}`;
    if (extIdx.has(k)) edges.push({ from: [inBase + extIdx.get(k), 0], to: [ix.get(id), ch], seeds: [] });
    else edges.push({ from: [ix.get(sl.w.n), sl.w.ch], to: [ix.get(id), ch], seeds: [] });
  });
  sh.leaving.forEach((w, k) => edges.push({ from: [ix.get(w.n), w.ch], to: [outBase + k, 0], seeds: [] }));
  const types = order.map(id => L.nodes[id].type);
  const name = `${types.join("·")} (${inputs.length}→${outputs.length})`;
  return { name, net: { nodes, edges, ins: inputs.map((_, k) => inBase + k), outs: outputs.map((_, k) => outBase + k), modules: [] }, inputs, outputs };
}

// --- a module from a stamp ---------------------------------------------------------
//
// The player designs a circuit, copies it (a stamp), and makes it a module:
// openPorts() lists every machine port with nothing on it inside the stamp;
// the player names the inputs and the outputs to keep (the rest are
// discarded, as a dangling output is); moduleFromStamp() reads the netlist
// off the board's own simulation of the stamp and keeps the stamp itself as
// the module's layout. Constants are Sources docked against the port they
// feed. Every machine must fire on every input (PURE), or swapping it for a
// piece of a program could change when values flow, not just what they are.

import { placeOnBoard } from "./onboard.js";
import { typeByName } from "../stamp.js";
import { machineInfo } from "./lower.js";

const STEPS = [[1, 0], [0, 1], [-1, 0], [0, -1]];

// -> [{ id, kind: "in" | "out", type, ch, e, cell, pin, face?, belt }]
// Two kinds of open port. A machine port with nothing on it: `cell` is the
// empty cell it faces (a belt goes there to test it, and that is the pin).
// A belt run with an open end -- a compiled program's stubs, or any run the
// player left loose: a run fed by nothing into a machine is an input (`cell`
// its tail, the pin the cell behind it), a run out of a machine ending at an
// empty cell an output (`cell` its head, the pin the cell it points at).
// `type`/`ch`/`e` name the machine port it serves, `face` an input pin's.
export function openPorts(T, stamp) {
  const M = machineInfo(T);
  const occupied = new Set();
  for (const e of stamp.entries) {
    if (e.type === "belt" || e.type === "under") { occupied.add(`${e.dx},${e.dy}`); continue; }
    const o = M.get(typeByName(T, e.type)?.td.name ?? e.type)?.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    if (o) for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) occupied.add(`${e.dx + x},${e.dy + y}`);
  }
  const out = [];
  stamp.entries.forEach((e, i) => {
    if (e.type === "belt" || e.type === "under" || e.type === "source") return;
    const info = M.get(typeByName(T, e.type)?.td.name ?? e.type);
    if (!info) return;
    const o = info.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    for (const [kind, list, chs] of [["in", o.inputs, info.td.sim.in_ch], ["out", o.outputs, info.td.sim.out_ch]]) {
      list.forEach(([x, y, f], j) => {
        const cx = e.dx + x + STEPS[f][0], cy = e.dy + y + STEPS[f][1];
        if (occupied.has(`${cx},${cy}`)) return;
        out.push({ id: out.length, kind, type: info.td.name, e: i, ch: chs[j], cell: [cx, cy], pin: [cx, cy], face: (f + 2) % 4, testDir: kind === "in" ? (f + 2) % 4 : f, belt: false });
      });
    }
  });
  // Belt runs with an open end, read off the board's own segments.
  let P;
  try { P = placeOnBoard(T, { entries: stamp.entries.map(e => ({ ...e })), w: stamp.w + 2, h: stamp.h + 2 }); } catch { return out; }
  const { board, sim, ox, oy } = P;
  const entryAtRow = new Map();
  stamp.entries.forEach((e, i) => { if (e.type !== "belt" && e.type !== "under") entryAtRow.set(board.entityAt(ox + e.dx, oy + e.dy), i); });
  const beltAt = new Map(stamp.entries.filter(e => e.type === "belt").map(e => [`${e.dx},${e.dy}`, e]));
  for (const seg of sim.segments.values()) {
    const first = [seg.cells[0][0] - ox, seg.cells[0][1] - oy], last = [seg.cells[seg.cells.length - 1][0] - ox, seg.cells[seg.cells.length - 1][1] - oy];
    if (!seg.srcRow && seg.dstRow && entryAtRow.has(seg.dstRow)) {
      const t = beltAt.get(`${first[0]},${first[1]}`);
      if (!t) continue;
      const pin = [first[0] - STEPS[t.dir][0], first[1] - STEPS[t.dir][1]];
      if (occupied.has(`${pin[0]},${pin[1]}`)) continue;
      const e = entryAtRow.get(seg.dstRow);
      // A seeded run fed by nothing is not an input: it is the module's own
      // token (the lowering's "seed" node), part of what the module is.
      const seeds = runSeeds(seg, beltAt, ox, oy);
      out.push({ id: out.length, kind: seeds.length ? "seed" : "in", type: typeByName(T, stamp.entries[e].type)?.td.name ?? stamp.entries[e].type, e, ch: seg.dstCh, cell: first, pin, face: t.dir, belt: true, ...(seeds.length ? { seeds } : {}) });
    } else if (seg.srcRow && !seg.dstRow && entryAtRow.has(seg.srcRow)) {
      const h = beltAt.get(`${last[0]},${last[1]}`);
      if (!h) continue;
      const pin = [last[0] + STEPS[h.dir][0], last[1] + STEPS[h.dir][1]];
      if (occupied.has(`${pin[0]},${pin[1]}`)) continue;
      const e = entryAtRow.get(seg.srcRow);
      out.push({ id: out.length, kind: "out", type: typeByName(T, stamp.entries[e].type)?.td.name ?? stamp.entries[e].type, e, ch: seg.srcCh, cell: last, pin, belt: true });
    }
  }
  return out;
}

// A run's seeds, tail to head: the order layout.js lays an edge's `seeds`.
function runSeeds(seg, beltAt, ox, oy) {
  const out = [];
  for (const [x, y] of seg.cells) {
    const b = beltAt.get(`${x - ox},${y - oy}`);
    if (b && b.seed !== null && b.seed !== undefined) out.push(Math.fround(b.seed));
  }
  return out;
}

// choices: { name, inputs: [{ port: id, name }], outputs: [{ port: id, name }] }
// (outputs not listed are discarded). -> { module } or { error }.
export function moduleFromStamp(T, stamp, choices) {
  const M = machineInfo(T);
  const ports = openPorts(T, stamp);
  const byPort = new Map(ports.map(p => [p.id, p]));
  if (!choices.name?.trim()) return { error: "give the module a name" };
  const ins = choices.inputs.map(c => ({ ...byPort.get(c.port), name: c.name }));
  const outs = choices.outputs.map(c => ({ ...byPort.get(c.port), name: c.name }));
  if (ins.some(p => !p.kind) || outs.some(p => !p.kind)) return { error: "a port that is not on the stamp" };
  if (ins.some(p => p.kind !== "in") || outs.some(p => p.kind !== "out")) return { error: "an input that is not an open input, or an output that is not an open output" };
  if (!outs.length) return { error: "a module needs an output" };
  const unnamedIn = ports.filter(p => p.kind === "in" && !ins.some(q => q.id === p.id));
  if (unnamedIn.length) return { error: `every open input must be one of the module's inputs (${unnamedIn.length} left over)` };
  // The board's view, with a belt on every kept port: runs into the inputs,
  // out of the outputs, so its own segments say what joins what.
  // An output's belt points at a free cell -- straight on if it can --
  // never into a run of the stamp's, which it would join (captureEntry()'s
  // rule).
  const taken = new Set([...ins, ...outs].map(p => `${p.cell[0]},${p.cell[1]}`));
  for (const e of stamp.entries) {
    if (e.type === "belt" || e.type === "under") { taken.add(`${e.dx},${e.dy}`); continue; }
    const o = M.get(typeByName(T, e.type)?.td.name ?? e.type)?.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    if (o) for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) taken.add(`${e.dx + x},${e.dy + y}`);
  }
  const aim = (p) => p.kind === "in" ? p.testDir : [p.testDir, (p.testDir + 1) % 4, (p.testDir + 3) % 4].find(d => !taken.has(`${p.cell[0] + STEPS[d][0]},${p.cell[1] + STEPS[d][1]}`)) ?? p.testDir;
  const extra = [...ins, ...outs].filter(p => !p.belt).map(p => ({ type: "belt", dx: p.cell[0], dy: p.cell[1], dir: aim(p), flip: false, exit: false, partner: null, emit: null, seed: null }));
  const entries = [...stamp.entries.map(e => ({ ...e })), ...extra];
  let P;
  try { P = placeOnBoard(T, { entries, w: stamp.w + 2, h: stamp.h + 2 }); } catch (e) { return { error: `the stamp does not fit together: ${e.message}` }; }
  const { board, sim, ox, oy } = P;
  const rowOf = (e) => board.entityAt(ox + e.dx, oy + e.dy);
  // Members: every machine but a constant's Source -- one that hands its
  // value straight into a machine and feeds no belt. A Source feeding a
  // belt is a constant *stream* (a compiled program's "go round", say), and
  // is a member like any machine.
  const members = [], memberOfRow = new Map();
  const sources = new Map();       // row -> entry
  const beltFrom = new Set([...sim.segments.values()].map(s => s.srcRow).filter(Boolean));
  stamp.entries.forEach((e, i) => {
    if (e.type === "belt" || e.type === "under") return;
    const t = typeByName(T, e.type)?.td.name ?? e.type;
    if (t === "source" && !beltFrom.has(rowOf(e))) { sources.set(rowOf(e), e); return; }
    memberOfRow.set(rowOf(e), members.length);
    members.push({ e: i, type: t, ...(t === "source" ? { emit: Math.fround(e.emit ?? 0) } : {}) });
  });
  // Pure machines and no seeds: a functional module, put in place of any
  // piece computing the same thing. Anything else -- a Route, a Merge, a
  // seeded run -- holds state or decides when values flow, which trying
  // values cannot see, so it is an *exact* module: used only where a piece
  // of a program is wired exactly like it (exactEntryFor()).
  const seeded = stamp.entries.some(e => e.type === "belt" && e.seed !== null && e.seed !== undefined);
  const exact = seeded || members.some(m => !PURE_SET.has(m.type));
  const beltAt = new Map(stamp.entries.filter(e => e.type === "belt").map(e => [`${e.dx},${e.dy}`, e]));
  const seedRuns = ports.filter(p => p.kind === "seed");
  const nodes = members.map((m, i) => ({ id: i, type: m.type, consts: {}, ...(m.emit !== undefined ? { emit: m.emit } : {}) }));
  const edges = [];
  const inNode = (k) => members.length + k, outNode = (k) => members.length + ins.length + k;
  const seedNode = (k) => members.length + ins.length + outs.length + k;
  ins.forEach((p, k) => nodes.push({ id: inNode(k), type: "input", consts: {}, name: p.name, index: k }));
  outs.forEach((p, k) => nodes.push({ id: outNode(k), type: "output", consts: {}, name: p.name, index: k }));
  seedRuns.forEach((p, k) => nodes.push({ id: seedNode(k), type: "seed", consts: {}, value: p.seeds[0] }));
  const direct = [];
  // Hand-offs: a Source's is a constant; a machine's is an internal edge.
  for (const [r1, c1, r2, c2] of sim.edges) {
    if (!memberOfRow.has(r2)) return { error: "something hands straight into a Source" };
    if (sources.has(r1)) { nodes[memberOfRow.get(r2)].consts[c2] = Math.fround(sources.get(r1).emit ?? 0); continue; }
    edges.push({ from: [memberOfRow.get(r1), c1], to: [memberOfRow.get(r2), c2], seeds: [] });
    direct.push(`${memberOfRow.get(r1)}.${c1}>${memberOfRow.get(r2)}.${c2}`);
  }
  // Runs: machine to machine, or a kept port's.
  const cellOf = (p) => `${ox + p.cell[0]},${oy + p.cell[1]}`;
  for (const s of sim.segments.values()) {
    const first = `${s.cells[0][0]},${s.cells[0][1]}`, last = `${s.cells[s.cells.length - 1][0]},${s.cells[s.cells.length - 1][1]}`;
    const ki = ins.findIndex(p => cellOf(p) === first), ko = outs.findIndex(p => cellOf(p) === last);
    const kz = seedRuns.findIndex(p => cellOf(p) === first);
    const sd = runSeeds(s, beltAt, ox, oy);
    if (s.srcRow && sources.has(s.srcRow)) return { error: "a constant's Source must sit against the port it feeds, not reach it by belt" };
    if (sd.length && (ki >= 0 || ko >= 0)) return { error: "a seed on a module's input or output run: put it on a run inside" };
    if (kz >= 0 && !s.srcRow && s.dstRow && memberOfRow.has(s.dstRow)) { edges.push({ from: [seedNode(kz), 0], to: [memberOfRow.get(s.dstRow), s.dstCh], seeds: sd }); continue; }
    if (ki >= 0 && !s.srcRow && s.dstRow && memberOfRow.has(s.dstRow)) { edges.push({ from: [inNode(ki), 0], to: [memberOfRow.get(s.dstRow), s.dstCh], seeds: [] }); continue; }
    if (ko >= 0 && s.srcRow && memberOfRow.has(s.srcRow) && !s.dstRow) { edges.push({ from: [memberOfRow.get(s.srcRow), s.srcCh], to: [outNode(ko), 0], seeds: [] }); continue; }
    if (s.srcRow && s.dstRow && memberOfRow.has(s.srcRow) && memberOfRow.has(s.dstRow)) { edges.push({ from: [memberOfRow.get(s.srcRow), s.srcCh], to: [memberOfRow.get(s.dstRow), s.dstCh], seeds: sd }); continue; }
    return { error: `a belt at ${s.cells[0][0] - ox},${s.cells[0][1] - oy} goes nowhere useful` };
  }
  // Every member input fed once, by a constant, an edge or an input.
  for (let m = 0; m < members.length; m++) {
    const nIn = M.get(members[m].type)?.nIn ?? 0;
    for (let ch = 0; ch < nIn; ch++) {
      const n = (nodes[m].consts[ch] !== undefined ? 1 : 0) + edges.filter(e => e.to[0] === m && e.to[1] === ch).length;
      if (n !== 1) return { error: `a ${members[m].type}'s input ${ch} is ${n ? "fed twice" : "not fed"}` };
    }
  }
  const net = { nodes, edges, ins: ins.map((_, k) => inNode(k)), outs: outs.map((_, k) => outNode(k)), modules: [] };
  const mod = { kind: "module", name: choices.name.trim(), inputs: ins.map(p => p.name), outputs: outs.map(p => p.name), net, hand: true, ...(exact ? { exact: true } : {}) };
  // A loop is a functional module's mistake, and an exact one's state.
  if (!exact && !topoMembers(net, members.length)) return { error: "its machines loop back on themselves" };
  // The layout: the stamp, pins on the kept ports' cells, by member port.
  const ents = stamp.entries.map(e => {
    const o = { type: e.type, x: e.dx, y: e.dy, dir: e.dir, flip: !!e.flip };
    if (e.type === "belt") o.seed = exact ? (e.seed ?? null) : null;
    if (e.type === "under") { o.exit = !!e.exit; o.partner = e.partner ?? null; }
    const row = rowOf(e);
    if (memberOfRow.has(row)) { o.m = memberOfRow.get(row); if (members[o.m].emit !== undefined) o.emit = members[o.m].emit; }
    else if (sources.has(row)) {
      const [, , r2, c2] = sim.edges.find(([r1]) => r1 === row) || [];
      if (r2 === undefined) return null;
      o.dockFor = [memberOfRow.get(r2), c2]; o.emit = e.emit;
    }
    return o;
  });
  if (ents.some(x => x === null)) return { error: "a Source feeds nothing" };
  const pinName = (p, kind) => `${kind}@${memberOfRow.get(rowOf(stamp.entries[p.e]))}.${p.ch}`;
  const pins = [
    ...ins.map(p => ({ port: pinName(p, "i"), x: p.pin[0], y: p.pin[1], face: p.face })),
    ...outs.map(p => ({ port: pinName(p, "o"), x: p.pin[0], y: p.pin[1] })),
  ];
  // Discarded outputs: their cells stay empty.
  let x0 = 0, y0 = 0, x1 = stamp.w - 1, y1 = stamp.h - 1;
  for (const p of pins) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  mod.entry = {
    sig: `module:${mod.name}`, type: mod.name, w: x1 - x0 + 1, h: y1 - y0 + 1, hand: true, direct,
    ents: ents.map(e => ({ ...e, x: e.x - x0, y: e.y - y0 })), pins: pins.map(p => ({ ...p, x: p.x - x0, y: p.y - y0 })),
  };
  return { module: mod };
}

// --- exact modules -----------------------------------------------------------------
//
// A module holding state -- a Route, a Merge, a seeded run -- is used only
// where a piece of a program is wired exactly like it: the same machines
// with the same constants, the same runs between them with the same seeds
// in the same order, its own tokens (seed nodes) on the same ports, an input
// on every port the piece takes from outside, and every output the piece
// uses among the module's. Then the two do the same thing token for token,
// whatever the timing, and the module's layout can stand in.
//
// exactEntryFor(mod, sub, inst) -> a library entry for the instance (its
// signature, members and ports renamed to the instance's), or null.
// `sub` is subnet(net, inst). Back flags are the lowering's bookkeeping and
// are ignored, and so are an input run's seeds, which stay on the run the
// program's router lays outside the block.
function wiring(net) {
  const isMem = (n) => n.type !== "input" && n.type !== "output" && n.type !== "seed";
  const nMem = net.nodes.filter(isMem).length;
  if (net.nodes.some((n, i) => isMem(n) !== (i < nMem))) return null;      // members first
  const fed = new Map();            // "m.ch" -> { kind: "edge" | "seed" | "in", from?, seeds }
  const outs = new Set();
  for (const e of net.edges) {
    const a = net.nodes[e.from[0]], b = net.nodes[e.to[0]];
    if (b.type === "output") { outs.add(`${e.from[0]}.${e.from[1]}`); continue; }
    const k = `${e.to[0]}.${e.to[1]}`;
    if (fed.has(k)) return null;
    if (a.type === "input") fed.set(k, { kind: "in", input: a.index });
    else if (a.type === "seed") fed.set(k, { kind: "seed", seeds: e.seeds || [] });
    else fed.set(k, { kind: "edge", from: e.from, seeds: e.seeds || [] });
  }
  return { nMem, nodes: net.nodes, fed, outs };
}
const sameSeeds = (a, b) => a.length === b.length && a.every((v, i) => Object.is(Math.fround(v), Math.fround(b[i])));
const sameEmit = (a, b) => (a.type !== "source" || Object.is(Math.fround(a.emit ?? 0), Math.fround(b.emit ?? 0)));
const sameConsts = (a, b) => {
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => k in b && Object.is(Math.fround(a[k]), Math.fround(b[k])));
};
export function exactEntryFor(mod, sub, inst) {
  if (!mod.exact || !mod.entry || !mod.net) return null;
  const A = wiring(mod.net), B = wiring(sub);
  if (!A || !B || A.nMem !== B.nMem || A.fed.size !== B.fed.size) return null;
  const n = A.nMem, map = new Array(n).fill(-1), used = new Array(n).fill(false);
  // A member's in-ports agree once both ends of each are mapped.
  const portOk = (i) => {
    for (const [k, fa] of A.fed) {
      const [m, ch] = k.split(".").map(Number);
      if (m !== i && !(fa.kind === "edge" && fa.from[0] === i)) continue;
      if (map[m] < 0 || (fa.kind === "edge" && map[fa.from[0]] < 0)) continue;
      const fb = B.fed.get(`${map[m]}.${ch}`);
      if (!fb || fb.kind !== fa.kind) return false;
      if (fa.kind === "edge" && (fb.from[0] !== map[fa.from[0]] || fb.from[1] !== fa.from[1] || !sameSeeds(fa.seeds, fb.seeds))) return false;
      if (fa.kind === "seed" && !sameSeeds(fa.seeds, fb.seeds)) return false;
    }
    return true;
  };
  const go = (i) => {
    if (i === n) return true;
    const a = A.nodes[i];
    for (let j = 0; j < n; j++) {
      const b = B.nodes[j];
      if (used[j] || b.type !== a.type || !sameConsts(a.consts || {}, b.consts || {}) || !sameEmit(a, b)) continue;
      map[i] = j; used[j] = true;
      if (portOk(i) && go(i + 1)) return true;
      map[i] = -1; used[j] = false;
    }
    return false;
  };
  if (!go(0)) return null;
  // Every output the piece uses must be one the module keeps.
  const back = new Map(map.map((j, i) => [j, i]));
  for (const k of B.outs) { const [m, ch] = k.split(".").map(Number); if (!A.outs.has(`${back.get(m)}.${ch}`)) return null; }
  const re = (port) => port.replace(/^([io])@(\d+)\.(\d+)$/, (_, io, m, ch) => `${io}@${map[Number(m)]}.${ch}`);
  const e = mod.entry;
  return {
    ...e, sig: inst.sig, type: inst.type, exactOf: mod.name,
    ents: e.ents.map(x => ({ ...x, ...(x.m !== undefined ? { m: map[x.m] } : {}), ...(x.dockFor ? { dockFor: [map[x.dockFor[0]], x.dockFor[1]] } : {}) })),
    pins: e.pins.map(p => ({ ...p, port: re(p.port) })),
    direct: (e.direct || []).map(d => d.replace(/^(\d+)\.(\d+)>(\d+)\.(\d+)$/, (_, a, b, c, d2) => `${map[Number(a)]}.${b}>${map[Number(c)]}.${d2}`)),
  };
}

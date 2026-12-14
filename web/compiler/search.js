// Systematic search for small circuits (compiler.md §8.4): enumerate every
// netlist of one or two machines over two inputs x, y and a few constants,
// fingerprint what each computes, and keep the smallest circuit for each
// function. Then measure a corpus: cut the compiled programs into small
// pieces, fingerprint each piece, and wherever the search knows a smaller
// circuit for the same function, that is a saving -- a candidate module.
// Pure; Node tests it.
//
// Only machines that fire on every input and emit on every output take
// part (Shear, Mac, Max, Floor, Reciprocal, Swap): replacing one such
// circuit by another of the same function then changes no token's timing
// that matters, only the values -- which the fingerprint pins exactly,
// float32 bits, -0, NaN and the clamps included.
//
//   buildTable(opts) -> table: Map(fingerprint -> best { cost, body, out })
//   measure(T, programs, table) -> [{ key, name, uses, saved, size, best }]
//   pieces(L, live) -> every replaceable piece of a value graph

import * as ops from "./ops.js";

export const PURE = ["shear", "mac", "max", "floor", "recip", "swap"];
export const CONSTS = [0, -0, 1, -1, 2, -2, 0.5, ops.NEG_HUGE];

// The test vectors: every pair from the special values, and random ones.
// The search screens with a smaller set (fast); a match is then confirmed
// on the full one before anything is called equivalent.
const SPECIAL = [0, -0, 1, -1, 2, -2, 0.5, -0.5, 3, -3, 7, 1 / 3, 1e-30, -1e-30, 16777216, -16777216, 3e38, -3e38, NaN, 123.75];
const SCREEN = [0, -0, 1, -1, 2, 0.5, -3, 16777216, -3e38, NaN];
const cache = new Map();
export function vectors(full = true) {
  if (cache.has(full)) return cache.get(full);
  const sp = full ? SPECIAL : SCREEN;
  const xs = [], ys = [];
  for (const a of sp) for (const b of sp) { xs.push(a); ys.push(b); }
  let s = 12345;
  const r = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let i = 0; i < (full ? 64 : 24); i++) { xs.push(Math.fround((r() - 0.5) * 200)); ys.push(Math.fround((r() - 0.5) * 200)); }
  const v = { xs: Float32Array.from(xs), ys: Float32Array.from(ys), n: xs.length };
  cache.set(full, v);
  return v;
}

// What one machine computes over the vectors: an array per output (null
// for a pass-through, which computes nothing new).
export function evalGate(type, ins, n) {
  const out = (f) => { const r = new Float32Array(n); for (let i = 0; i < n; i++) r[i] = f(i); return r; };
  const [a, b, c] = ins;
  switch (type) {
    case "shear": return [null, out(i => ops.add(a[i], b[i]))];
    case "mac": return [null, null, out(i => ops.mac(a[i], b[i], c[i]))];
    case "max": { const m = out(i => ops.max(a[i], b[i])); return [m, m]; }
    case "floor": return [out(i => ops.floor(a[i]))];
    case "recip": return [out(i => ops.recip(a[i]))];
    case "swap": return [null, out(i => (a[i] > 0 ? c[i] : b[i])), out(i => (a[i] > 0 ? b[i] : c[i]))];
  }
  throw new Error(type);
}
const ARITY = { shear: 2, mac: 3, max: 2, floor: 1, recip: 1, swap: 3 };

// A function's fingerprint, as a table key: a 53-bit hash of its float32
// bits. Two functions may collide; that only hides a circuit from a table,
// never makes a wrong one: every match is confirmed bit for bit (confirm(),
// sameBits()) before anything is replaced.
// `as`: 0 bit for bit, 1 as an integer (-0 is 0), 2 by sign (> 0 or not) --
// the observations domain.js compares outputs by, hashed with no copy.
export function key(arr, as = 0) {
  const u = new Uint32Array(arr.buffer, arr.byteOffset, arr.length);
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < u.length; i++) {
    const w = as === 0 ? u[i] : as === 1 ? (u[i] === 0x80000000 ? 0 : u[i]) : (arr[i] > 0 ? 1 : 0);
    h1 = Math.imul(h1 ^ w, 0x01000193);
    h2 = Math.imul(h2 ^ w, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return (h1 >>> 0) * 2097152 + ((h2 >>> 0) & 0x1fffff);
}
const keyOf = key;
export function sameBits(a, b) {
  if (a.length !== b.length) return false;
  const ua = new Uint32Array(a.buffer, a.byteOffset, a.length), ub = new Uint32Array(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
  return true;
}

// Every machine-input choice from `opts` (indices), as arrays.
function* choices(arity, nopts) {
  const idx = new Array(arity).fill(0);
  for (;;) {
    yield idx.slice();
    let k = 0;
    while (k < arity && ++idx[k] === nopts) { idx[k] = 0; k++; }
    if (k === arity) return;
  }
}

// The table of smallest circuits. A body is a little netlist over leaves
// "x", "y" and constants: [{ type, ins: [leaf | ["g", i, ch]] }], with the
// result at out = [gateIndex, ch].
// `V` (the screening vectors) and `as` (what counts as the same output: bit
// for bit by default; see key()) let domain.js build tables for narrower
// contracts -- integer or 0/1 inputs, outputs compared as integers or by
// sign. buildTables() builds one table per norm in a single pass over
// the circuits, which is where the time goes.
export function buildTable({ gates = 2, progress = null, V = vectors(false) } = {}) {
  return buildTables({ gates, progress, V, as: [0] })[0];
}
// One table per entry of `as` (key()'s comparisons).
export function buildTables({ gates = 2, progress = null, V = vectors(false), as = [0] } = {}) {
  const keys = as.map(a => (arr) => keyOf(arr, a));
  const norms = as;
  const leaves = [{ ref: "x", v: V.xs }, { ref: "y", v: V.ys }, ...CONSTS.map(c => ({ ref: c, v: new Float32Array(V.n).fill(c) }))];
  const tables = norms.map(() => new Map());
  const offer = (arr, cost, body, out) => {
    for (let i = 0; i < tables.length; i++) {
      const k = keys[i](arr), had = tables[i].get(k);
      if (!had || had.cost > cost) tables[i].set(k, { cost, body, out, arr });
    }
  };
  // Inputs themselves: a wire costs nothing.
  offer(V.xs, 0, [], "x"); offer(V.ys, 0, [], "y");
  // One machine. The first machines of two-machine circuits are kept by
  // their exact function, whatever the norms: a second machine sees the
  // first's values, not their class.
  const level1 = new Map();
  for (const type of PURE) {
    for (const ch of choices(ARITY[type], leaves.length)) {
      if (ch.every(i => i >= 2)) continue;            // all constants: folded at compile time
      const res = evalGate(type, ch.map(i => leaves[i].v), V.n);
      res.forEach((arr, o) => {
        if (!arr) return;
        const body = [{ type, ins: ch.map(i => leaves[i].ref) }];
        offer(arr, 1, body, [0, o]);
        const k = keyOf(arr);
        if (!level1.has(k) && k !== keyOf(V.xs) && k !== keyOf(V.ys)) level1.set(k, { arr, body, out: [0, o] });
      });
    }
  }
  if (gates >= 2) {
    // Two machines: the second takes the first's result (once or more).
    const firsts = [...level1.values()];
    let done = 0;
    for (const f of firsts) {
      if (progress && (++done % 50 === 0)) progress(done / firsts.length);
      const opts2 = [...leaves, { ref: ["g", 0, f.out[1]], v: f.arr }];
      const g = opts2.length - 1;
      for (const type of PURE) {
        for (const ch of choices(ARITY[type], opts2.length)) {
          if (!ch.includes(g)) continue;
          const res = evalGate(type, ch.map(i => opts2[i].v), V.n);
          res.forEach((arr, o) => {
            if (!arr) return;
            const body = [f.body[0], { type, ins: ch.map(i => opts2[i].ref) }];
            for (let i = 0; i < tables.length; i++) {
              const k = keys[i](arr), had = tables[i].get(k);
              if (!had || had.cost > 2) tables[i].set(k, { cost: 2, body, out: [1, o], arr });
            }
          });
        }
      }
    }
  }
  return tables;
}

// Run a body over arrays for x and y.
export function evalBody(body, out, xs, ys, n) {
  if (out === "x") return xs;
  if (out === "y") return ys;
  const vals = [];
  const leaf = (r) => (r === "x" ? xs : r === "y" ? ys : Array.isArray(r) ? vals[r[1]][r[2]] : new Float32Array(n).fill(r));
  body.forEach((g, i) => { vals[i] = evalGate(g.type, g.ins.map(leaf), n); });
  return vals[out[0]][out[1]];
}

// --- pieces of a compiled program -------------------------------------------
//
// A piece is a set of pure machines with one result that leaves it, every
// other value made inside used only inside, and at most two outside wires
// coming in (constants are part of the piece). Grown from each result
// backwards, up to `maxSize` machines.
export function pieces(L, live, maxSize = 4) {
  const uses = new Map();     // "n:ch" -> [consumer node ids]
  for (const id of live) {
    for (const sl of L.nodes[id].ins) {
      if (!sl || !sl.w) continue;
      const k = `${sl.w.n}:${sl.w.ch}`;
      if (!uses.has(k)) uses.set(k, []);
      uses.get(k).push(id);
    }
  }
  // A module instance's machines (lower.js device()) are the module's, not
  // a piece to replace.
  const pure = (id) => live.has(id) && PURE.includes(L.nodes[id].type) && L.nodes[id].device === undefined;
  const found = [];
  const seen = new Set();
  for (const root of live) {
    if (!pure(root)) continue;
    const rn = L.nodes[root];
    for (let och = 0; och < rn.nOut; och++) {
      if (!uses.has(`${root}:${och}`)) continue;
      // Grow: sets containing root, closed under "its internal values stay
      // inside", adding producers of the inputs.
      const grow = (set) => {
        const sig = [...set].sort((a, b) => a - b).join(",") + `>${och}`;
        if (seen.has(`${root}|${sig}`)) return;
        seen.add(`${root}|${sig}`);
        const piece = check(set, root, och);
        if (piece) found.push(piece);
        if (set.size >= maxSize) return;
        for (const id of set) {
          for (const sl of L.nodes[id].ins) {
            if (!sl || !sl.w || set.has(sl.w.n) || !pure(sl.w.n) || sl.back) continue;
            grow(new Set([...set, sl.w.n]));
          }
        }
      };
      grow(new Set([root]));
    }
  }
  function check(set, root, och) {
    // Every value made inside, but the result, is used only inside.
    for (const id of set) {
      for (let ch = 0; ch < L.nodes[id].nOut; ch++) {
        const us = uses.get(`${id}:${ch}`) || [];
        if (id === root && ch === och) continue;
        if (us.some(u => !set.has(u))) return null;
      }
    }
    // At most two wires in from outside; any number of constants.
    const ext = [];
    for (const id of set) {
      for (const sl of L.nodes[id].ins) {
        if (!sl) return null;
        if (sl.w && !set.has(sl.w.n)) {
          if (sl.back) return null;
          const k = `${sl.w.n}:${sl.w.ch}`;
          if (!ext.includes(k)) ext.push(k);
        }
      }
    }
    if (ext.length > 2 || !ext.length) return null;
    return { nodes: [...set], root, och, ext };
  }
  return found;
}

// What a piece computes over the vectors, with its outside wires as x and y
// (in the order given).
export function evalPiece(L, piece, xs, ys, n, order = [0, 1]) {
  const vals = new Map();
  const extArr = [xs, ys];
  const get = (sl) => {
    if (sl.c !== undefined) return new Float32Array(n).fill(sl.c);
    const k = `${sl.w.n}:${sl.w.ch}`;
    const e = piece.ext.indexOf(k);
    if (e >= 0) return extArr[order[e]];
    return compute(sl.w.n)[sl.w.ch];
  };
  const compute = (id) => {
    if (vals.has(id)) return vals.get(id);
    const nd = L.nodes[id];
    const r = evalGate(nd.type, nd.ins.map(get), n);
    // A pass-through output is its input.
    const passArr = nd.ins.map(get);
    const full = r.map((a, o) => a || passOf(nd.type, o, passArr));
    vals.set(id, full);
    return full;
  };
  return compute(piece.root)[piece.och];
}
function passOf(type, o, ins) {
  switch (type) {
    case "shear": return o === 0 ? ins[0] : null;
    case "mac": return o < 2 ? ins[o] : null;
    case "swap": return o === 0 ? ins[0] : null;
  }
  return null;
}

// The same function on the full vectors, bit for bit?
export function confirm(L, p, best, order, F = vectors(true)) {
  const a = evalPiece(L, p, F.xs, F.ys, F.n, order);
  const b = evalBody(best.body, best.out, F.xs, F.ys, F.n);
  return sameBits(a, b);
}

// Every piece of every program whose function the table knows a smaller
// circuit for, grouped by that function.
export function measure(graphs, table) {
  const V = vectors(false), F = vectors(true);
  const byKey = new Map();
  for (const { L, live, name } of graphs) {
    for (const p of pieces(L, live)) {
      for (const order of [[0, 1], [1, 0]]) {
        if (p.ext.length === 1 && order[0] !== 0) continue;
        const arr = evalPiece(L, p, V.xs, V.ys, V.n, order);
        const best = table.get(key(arr));
        if (!best || best.cost >= p.nodes.length) continue;
        if (!confirm(L, p, best, order, F)) continue;
        const k = key(arr);
        if (!byKey.has(k)) byKey.set(k, { key: k, best, uses: 0, saved: 0, sizes: [], programs: new Set() });
        const e = byKey.get(k);
        e.uses++;
        e.saved += p.nodes.length - best.cost;
        e.sizes.push(p.nodes.length);
        e.programs.add(name);
        break;
      }
    }
  }
  return [...byKey.values()].sort((a, b) => b.saved - a.saved);
}

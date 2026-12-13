// The module library (compiler.md §8): named small circuits, and what the
// compiler does with them. Pure; Node tests it.
//
// Two sources:
//   idioms     the lowering's own constructs, each built inside a group()
//              so every machine knows which instance of which module it
//              belongs to: arithmetic (abs, min, mod...), a loop's
//              variable, and the stream-ordering gadgets. These are the
//              authored modules: they ARE what the compiler emits.
//   the search search.js's table of smallest circuits: wherever a piece of
//              a program computes, bit for bit, what the table does with
//              fewer machines, rewrite() puts the smaller circuit in.
//
// On the board each module type is a layer of its own name (a stamp
// entry's layerRef: pasting merges it into a layer of that name, or makes
// one), so a compiled program reads as named parts.

import { pieces, evalPiece, confirm, vectors, key } from "./search.js";
import { liveFrom } from "./lower.js";

export const IDIOMS = {
  "abs": "|x|: a Mac negates a copy, a Max keeps the larger.",
  "min": "-max(-a, -b): Macs negate, a Max takes the larger, a Mac negates back.",
  "mod": "a - b * floor(a / b): a Reciprocal, a multiply, a Floor and a multiply-subtract.",
  "divide": "a * (1 / b): a Reciprocal and a Mac.",
  "equals": "|a - b| tested against zero: a subtract and an abs.",
  "and": "Both conditions: the smaller of two signals that are > 0 when true.",
  "or": "Either condition: the larger of the two signals.",
  "loop variable": "One variable of a loop: a Merge takes the initial value or the one coming round (its control the loop's condition, seeded to start), a Route sends it round again or out.",
  "loop go": "The loop's GO token, for constants inside it: a loop variable that carries no value.",
  "sequence order": "Puts one region's effects on a stream after another's: markers merged by a state that flips at each end.",
  "branch order": "The effects of the side a condition picks: the side fetched at each execution's start, held while its markers are data.",
  "loop order": "A loop's effects: each event's header, then the body if it continues; every event's end is dropped but the exit's.",
  "in turn": "A fixed number of values per execution, taken (or given) in turn by Merges (Routes) each clocked by its own seeded ring.",
  "simplified": "A piece of the program the search knows a smaller circuit for, put in its place.",
};

// A layer colour per module type, fixed by its name.
const COLOURS = ["#e06c75", "#61afef", "#98c379", "#e5c07b", "#c678dd", "#56b6c2", "#d19a66", "#be5046", "#7ec8a0", "#a9a1e6", "#f0a6ca", "#9ccc65"];
export function layerColour(type) {
  let h = 0;
  for (const ch of type) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLOURS[h % COLOURS.length];
}
export const layerName = (type) => type;     // named after the module, merged with a layer of that name

// The cost of a design, by the editor's dials: each module counts once
// (subunits), each machine once, each cell of the stamp's box once.
export const DEFAULT_WEIGHTS = { subunits: 1, machines: 1, area: 0.02 };
export function cost(census, area, w = DEFAULT_WEIGHTS) {
  return w.subunits * census.subunits + w.machines * census.machines + w.area * area;
}

// A rewrite pass for lower(): wherever a piece computes what a smaller
// circuit in `table` does (screened by fingerprint, confirmed on the full
// vectors), and the weighted cost goes down, the smaller one replaces it.
export function rewriter(table, weights = DEFAULT_WEIGHTS) {
  return (L, io, live) => {
    for (let round = 0; round < 50; round++) {
      const V = vectors(false);
      let done = false;
      const ps = pieces(L, live).sort((a, b) => b.nodes.length - a.nodes.length);
      for (const p of ps) {
        for (const order of p.ext.length === 1 ? [[0, 1]] : [[0, 1], [1, 0]]) {
          const best = table.get(key(evalPiece(L, p, V.xs, V.ys, V.n, order)));
          if (!best || best.cost >= p.nodes.length) continue;
          // Subunits before: the pieces' distinct modules, or loose machines.
          const before = new Set(p.nodes.map(id => (L.nodes[id].mod !== undefined ? `m${L.nodes[id].mod}` : `n${id}`))).size;
          const after = best.cost >= 2 ? 1 : best.cost;
          const gain = weights.machines * (p.nodes.length - best.cost) + weights.subunits * (before - after);
          if (gain <= 0 || !confirm(L, p, best, order)) continue;
          apply(L, p, best, order);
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

// Lowering: a parsed program -> a netlist of machines joined by two-pin
// edges. Pure; Node tests it.
//
// The program is executed symbolically. A variable holds a Value: a number
// (a constant, folded at compile time with ops.js) or a Wire (an output of a
// machine). Straight-line code builds an expression graph; control flow uses
// the dataflow schemas (web/compiler.md §4):
//
//   if, no loop inside   both sides computed, each changed variable picked by
//                        a Swap whose loser output dangles (and is destroyed)
//   if, a loop inside    each live wire steered by a Route into the side that
//                        runs; the sides joined by a Merge on the same signal
//   while                each loop variable enters through a Merge whose
//                        control is the predicate, fed back with one seed
//                        token that selects the initial value; a Route per
//                        variable sends it round again or out
//   a loop whose variables are all constants is run at compile time
//
// Then dead machines are dropped, and every wire used more than once is
// copied (fanout()): through the pass-through output of a consumer that
// re-emits it (free), or a Max(x, lowest float32) fork, whose two outputs are
// both x.
//
// The netlist:
//   nodes  [{ id, type, consts: { ch: value }, name? }]   type: a machine's
//          types.json name, or "input" / "output" (the program's streams), or
//          "seed" (a token from nowhere: a seeded belt and nothing feeding it)
//   edges  [{ from: [id, ch], to: [id, ch], seeds: [values], back? }]   back:
//          a loop's edge into its entry Merge (a cycle is closed by these)
//   ins, outs   node ids in declaration order

import { CompileError } from "./parse.js";
import * as ops from "./ops.js";

const f = Math.fround;
const FUEL = 100000;          // iterations of a compile-time loop

// --- machine facts, read from types.json --------------------------------------

const infoCache = new WeakMap();
export function machineInfo(T) {
  let m = infoCache.get(T);
  if (m) return m;
  m = new Map();
  const IN = T.sim.OPS.OP_IN;
  for (const td of Object.values(T.types)) {
    const s = td.sim;
    if (!s) continue;
    // pass[inCh] = the output channel that re-emits that input unchanged.
    const pass = {};
    s.ops.forEach((op, out) => { if (op[0] === IN) pass[op[1]] = out; });
    // twins[out] = another output computing exactly the same thing (Max).
    const twins = {};
    s.ops.forEach((op, out) => {
      if (op[0] === IN) return;
      s.ops.forEach((op2, out2) => { if (out2 !== out && JSON.stringify(op2) === JSON.stringify(op)) twins[out] = out2; });
    });
    m.set(td.name, { td, nIn: s.n_in, nOut: s.n_out, pass, twins, select: s.select });
  }
  infoCache.set(T, m);
  return m;
}

const isWire = (v) => typeof v === "object" && v !== null;
const same = (a, b) => (isWire(a) && isWire(b)) ? (a.n === b.n && a.ch === b.ch) : (!isWire(a) && !isWire(b) && Object.is(a, b));

// --- scopes (the interpreter's rules) -------------------------------------------

class Env {
  constructor(vars = new Map(), scopes = [[]]) { this.vars = vars; this.scopes = scopes; }
  clone() { return new Env(new Map(this.vars), this.scopes.map(s => [...s])); }
  push() { this.scopes.push([]); }
  pop() { for (const n of this.scopes.pop()) this.vars.delete(n); }
  declare(node, v) {
    if (this.vars.has(node.name)) throw new CompileError(`'${node.name}' is already declared`, node.line, node.col);
    this.vars.set(node.name, v);
    this.scopes[this.scopes.length - 1].push(node.name);
  }
  get(node) {
    if (!this.vars.has(node.name)) throw new CompileError(`unknown name '${node.name}'`, node.line, node.col);
    return this.vars.get(node.name);
  }
  set(node, v) {
    if (!this.vars.has(node.name)) throw new CompileError(`unknown name '${node.name}'`, node.line, node.col);
    this.vars.set(node.name, v);
  }
}

// --- what a piece of syntax reads, writes and contains ---------------------------

function exprReads(e, out = new Set()) {
  switch (e.k) {
    case "var": out.add(e.name); break;
    case "unary": exprReads(e.e, out); break;
    case "binary": case "cmp": case "logic": exprReads(e.l, out); exprReads(e.r, out); break;
    case "cond": exprReads(e.c, out); exprReads(e.a, out); exprReads(e.b, out); break;
    case "call": for (const a of e.args) exprReads(a, out); break;
  }
  return out;
}
function stmtReads(s, out = new Set()) {
  if (!s) return out;
  switch (s.k) {
    case "let": case "assign": exprReads(s.value, out); break;
    case "block": for (const t of s.body) stmtReads(t, out); break;
    case "if": exprReads(s.c, out); stmtReads(s.then, out); stmtReads(s.else, out); break;
    case "while": exprReads(s.c, out); stmtReads(s.body, out); break;
  }
  return out;
}
function stmtAssigns(s, out = new Set()) {
  if (!s) return out;
  switch (s.k) {
    case "assign": out.add(s.name); break;
    case "block": for (const t of s.body) stmtAssigns(t, out); break;
    case "if": stmtAssigns(s.then, out); stmtAssigns(s.else, out); break;
    case "while": stmtAssigns(s.body, out); break;
  }
  return out;
}

// --- the lowering ------------------------------------------------------------------

export class Lowerer {
  constructor(T, prog) {
    this.T = T;
    this.prog = prog;
    this.M = machineInfo(T);
    this.nodes = [];
    this.stack = [];
    this.loopMemo = new Map();
  }

  node(type, nIn, nOut, extra = {}) {
    const n = { id: this.nodes.length, type, ins: new Array(nIn).fill(null), nOut, ...extra };
    this.nodes.push(n);
    return n;
  }
  slot(v, extra = {}) { return isWire(v) ? { w: v, ...extra } : { c: v }; }
  gate(type, ins, label) {
    const info = this.M.get(type);
    if (!info) throw new Error(`no machine '${type}'`);
    const n = this.node(type, info.nIn, info.nOut, label ? { label } : {});
    ins.forEach((v, i) => { if (v !== undefined && v !== null) n.ins[i] = this.slot(v); });
    return n;
  }
  out(n, ch) { return { n: n.id, ch }; }

  // --- arithmetic, folding constants --------------------------------------
  add(a, b) {
    if (!isWire(a) && !isWire(b)) return ops.add(a, b);
    if (!isWire(a)) [a, b] = [b, a];
    if (Object.is(b, -0)) return a;                       // x + -0 == x, exactly
    return this.out(this.gate("shear", [a, b], "+"), 1);
  }
  sub(a, b) {
    if (!isWire(a) && !isWire(b)) return ops.sub(a, b);
    if (!isWire(b)) return Object.is(b, 0) ? a : this.add(a, f(-b));   // a - b == a + (-b)
    return this.out(this.gate("mac", [b, -1, a], "-"), 2);
  }
  mul(a, b) {
    if (!isWire(a) && !isWire(b)) return ops.mul(a, b);
    if (!isWire(a)) [a, b] = [b, a];
    if (b === 1) return a;
    return this.out(this.gate("mac", [a, b, -0], "*"), 2);
  }
  neg(a) { return isWire(a) ? this.out(this.gate("mac", [a, -1, -0], "neg"), 2) : ops.neg(a); }
  recip(a) { return isWire(a) ? this.out(this.gate("recip", [a], "1/x"), 0) : ops.recip(a); }
  div(a, b) { return this.mul(a, this.recip(b)); }
  // Max keeps its operand order: max(-0, +0) and max(+0, -0) differ.
  max(a, b) { return (!isWire(a) && !isWire(b)) ? ops.max(a, b) : this.out(this.gate("max", [a, b], "max"), 0); }
  min(a, b) { return this.neg(this.max(this.neg(a), this.neg(b))); }
  abs(a) { return this.max(a, this.neg(a)); }
  floor(a) { return isWire(a) ? this.out(this.gate("floor", [a], "floor"), 0) : ops.floor(a); }
  mod(a, b) { return this.sub(a, this.mul(b, this.floor(this.div(a, b)))); }

  // --- conditions: { s, n } = "s > 0", negated when n --------------------------
  truth(c) { return c.n ? !(c.s > 0) : c.s > 0; }
  cmp(op, a, b) {
    switch (op) {
      case ">": return { s: this.sub(a, b), n: false };
      case "<": return { s: this.sub(b, a), n: false };
      case ">=": return { s: this.sub(b, a), n: true };
      case "<=": return { s: this.sub(a, b), n: true };
      case "==": return { s: this.abs(this.sub(a, b)), n: true };
      case "!=": return { s: this.abs(this.sub(a, b)), n: false };
    }
    throw new Error(op);
  }
  // A condition as a plain signal that is > 0 exactly when it holds.
  positive(c) {
    if (!c.n) return c.s;
    if (!isWire(c.s)) return this.truth(c) ? 1 : 0;
    return this.out(this.gate("swap", [c.s, 1, 0], "not"), 1);
  }
  and(a, b) {
    if (!isWire(a.s)) return this.truth(a) ? b : a;
    if (!isWire(b.s)) return this.truth(b) ? a : b;
    if (a.n && b.n) return { s: this.max(a.s, b.s), n: true };    // !A && !B == !(A || B)
    return { s: this.min(this.positive(a), this.positive(b)), n: false };
  }
  or(a, b) {
    if (!isWire(a.s)) return this.truth(a) ? a : b;
    if (!isWire(b.s)) return this.truth(b) ? b : a;
    if (a.n && b.n) return { s: this.min(a.s, b.s), n: true };    // !A || !B == !(A && B)
    return { s: this.max(this.positive(a), this.positive(b)), n: false };
  }
  // 1 or 0, as C's comparisons give.
  bool(c) {
    if (!isWire(c.s)) return this.truth(c) ? 1 : 0;
    return this.out(this.gate("swap", c.n ? [c.s, 1, 0] : [c.s, 0, 1], "bool"), 1);
  }
  // c ? a : b with both computed: Swap's out1 is x > 0 ? z : y, and its
  // other output (the loser) dangles.
  mux(c, a, b) {
    if (!isWire(c.s)) return this.truth(c) ? a : b;
    if (same(a, b)) return a;
    return this.out(this.gate("swap", c.n ? [c.s, a, b] : [c.s, b, a], "?:"), 1);
  }

  cond(e, env) {
    switch (e.k) {
      case "cmp": return this.cmp(e.op, this.expr(e.l, env), this.expr(e.r, env));
      case "logic": {
        const a = this.cond(e.l, env), b = this.cond(e.r, env);
        return e.op === "&&" ? this.and(a, b) : this.or(a, b);
      }
      case "unary": if (e.op === "!") { const c = this.cond(e.e, env); return { s: c.s, n: !c.n }; } break;
    }
    // A value as a condition: true when not zero, i.e. |x| > 0.
    return { s: this.abs(this.expr(e, env)), n: false };
  }

  expr(e, env) {
    switch (e.k) {
      case "num": return f(e.v);
      case "var": return env.get(e);
      case "unary":
        if (e.op === "-") return this.neg(this.expr(e.e, env));
        { const c = this.cond(e.e, env); return this.bool({ s: c.s, n: !c.n }); }
      case "binary": {
        const a = this.expr(e.l, env), b = this.expr(e.r, env);
        return { "+": () => this.add(a, b), "-": () => this.sub(a, b), "*": () => this.mul(a, b), "/": () => this.div(a, b), "%": () => this.mod(a, b) }[e.op]();
      }
      case "cmp": case "logic": return this.bool(this.cond(e, env));
      case "cond": {
        const c = this.cond(e.c, env);
        if (!isWire(c.s)) return this.truth(c) ? this.expr(e.a, env) : this.expr(e.b, env);
        if (!this.exprLoops(e.a) && !this.exprLoops(e.b)) return this.mux(c, this.expr(e.a, env), this.expr(e.b, env));
        // A loop in an arm: steer, so only the arm chosen runs.
        const reads = new Set([...exprReads(e.a), ...exprReads(e.b)]);
        const [e1, e2] = this.steer(c, env, reads);
        return this.join(c, this.expr(e.a, e1), this.expr(e.b, e2));
      }
      case "call": return this.call(e, env);
    }
    throw new CompileError(`cannot compile a '${e.k}'`, e.line, e.col);
  }

  call(e, env) {
    const b = ops.BUILTINS[e.name];
    if (b) {
      if (e.args.length !== b.n) throw new CompileError(`${e.name}() takes ${b.n} argument${b.n > 1 ? "s" : ""}`, e.line, e.col);
      const a = e.args.map(x => this.expr(x, env));
      return this[e.name](...a);
    }
    const fn = this.prog.fns.get(e.name);
    if (!fn) throw new CompileError(`unknown function '${e.name}'`, e.line, e.col);
    if (e.args.length !== fn.params.length) throw new CompileError(`${e.name}() takes ${fn.params.length} argument${fn.params.length === 1 ? "" : "s"}`, e.line, e.col);
    if (this.stack.includes(fn.name)) throw new CompileError(`'${fn.name}' calls itself: recursion cannot be compiled into a fixed board`, e.line, e.col);
    const args = e.args.map(a => this.expr(a, env));
    const fenv = new Env();
    fn.params.forEach((p, i) => fenv.declare({ name: p, line: fn.line, col: fn.col }, args[i]));
    this.stack.push(fn.name);
    try {
      for (const s of fn.body) this.stmt(s, fenv);
      return this.expr(fn.ret, fenv);
    } finally { this.stack.pop(); }
  }

  // Does running this need a loop (its own, or one in a function it calls)?
  fnLoops(name, seen = new Set()) {
    if (this.loopMemo.has(name)) return this.loopMemo.get(name);
    const fn = this.prog.fns.get(name);
    if (!fn || seen.has(name)) return false;
    seen.add(name);
    const r = fn.body.some(s => this.stmtLoops(s, seen)) || this.exprLoops(fn.ret, seen);
    this.loopMemo.set(name, r);
    return r;
  }
  exprLoops(e, seen = new Set()) {
    switch (e.k) {
      case "unary": return this.exprLoops(e.e, seen);
      case "binary": case "cmp": case "logic": return this.exprLoops(e.l, seen) || this.exprLoops(e.r, seen);
      case "cond": return this.exprLoops(e.c, seen) || this.exprLoops(e.a, seen) || this.exprLoops(e.b, seen);
      case "call": return e.args.some(a => this.exprLoops(a, seen)) || this.fnLoops(e.name, seen);
    }
    return false;
  }
  stmtLoops(s, seen = new Set()) {
    if (!s) return false;
    switch (s.k) {
      case "let": case "assign": return this.exprLoops(s.value, seen);
      case "block": return s.body.some(t => this.stmtLoops(t, seen));
      case "if": return this.exprLoops(s.c, seen) || this.stmtLoops(s.then, seen) || this.stmtLoops(s.else, seen);
      case "while": return true;
    }
    return false;
  }

  // Route every wire `names` touches into two copies of env: the side that
  // runs when c holds, and the other.
  steer(c, env, names) {
    const e1 = env.clone(), e2 = env.clone();
    for (const name of [...names].sort()) {
      const v = env.vars.get(name);
      if (!isWire(v)) continue;
      const r = this.gate("route", [v, c.s], `steer ${name}`);
      e1.vars.set(name, this.out(r, c.n ? 0 : 1));
      e2.vars.set(name, this.out(r, c.n ? 1 : 0));
    }
    return [e1, e2];
  }
  // A Merge picking the side that ran: its lane a is taken when the signal
  // is > 0.
  join(c, v1, v2, name) {
    if (same(v1, v2)) return v1;
    return this.out(this.gate("merge", c.n ? [v2, v1, c.s] : [v1, v2, c.s], name ? `join ${name}` : "join"), 0);
  }

  // --- statements ----------------------------------------------------------------
  scoped(s, env) { env.push(); this.stmt(s, env); env.pop(); }

  stmt(s, env) {
    switch (s.k) {
      case "let": env.declare(s, this.expr(s.value, env)); return;
      case "assign": env.set(s, this.expr(s.value, env)); return;
      case "block":
        env.push();
        for (const t of s.body) this.stmt(t, env);
        env.pop();
        return;
      case "if": return this.ifStmt(s, env);
      case "while": return this.whileStmt(s, env);
    }
    throw new CompileError(`cannot compile a '${s.k}' here`, s.line, s.col);
  }

  ifStmt(s, env) {
    const c = this.cond(s.c, env);
    if (!isWire(c.s)) {
      const br = this.truth(c) ? s.then : s.else;
      if (br) this.scoped(br, env);
      return;
    }
    const outer = [...env.vars.keys()];
    if (!this.stmtLoops(s.then) && !this.stmtLoops(s.else)) {
      const e1 = env.clone(), e2 = env.clone();
      this.scoped(s.then, e1);
      if (s.else) this.scoped(s.else, e2);
      for (const name of outer) env.vars.set(name, this.mux(c, e1.vars.get(name), e2.vars.get(name)));
      return;
    }
    const touched = new Set([...stmtReads(s.then), ...stmtReads(s.else), ...stmtAssigns(s.then), ...stmtAssigns(s.else)]);
    const [e1, e2] = this.steer(c, env, [...touched].filter(n => env.vars.has(n)));
    this.scoped(s.then, e1);
    if (s.else) this.scoped(s.else, e2);
    const assigned = new Set([...stmtAssigns(s.then), ...stmtAssigns(s.else)]);
    for (const name of outer) {
      if (assigned.has(name)) env.vars.set(name, this.join(c, e1.vars.get(name), e2.vars.get(name), name));
    }
  }

  whileStmt(s, env) {
    const outer = [...env.vars.keys()];
    const assigned = stmtAssigns(s.body);
    const reads = new Set([...stmtReads(s.body), ...exprReads(s.c)]);
    const L = outer.filter(n => assigned.has(n) || (reads.has(n) && isWire(env.vars.get(n)))).sort();
    if (!L.some(n => isWire(env.vars.get(n)))) {
      // Nothing it touches varies at run time: run it now.
      for (let i = 0; ; i++) {
        const c = this.cond(s.c, env);
        if (isWire(c.s)) throw new Error("internal: a constant loop has a varying condition");
        if (!this.truth(c)) return;
        if (i >= FUEL) throw new CompileError(`this loop does not end (it was run at compile time, ${FUEL} times)`, s.line, s.col);
        this.scoped(s.body, env);
      }
    }
    const merges = new Map(), inside = env.clone();
    for (const name of L) {
      const m = this.node("merge", 3, 2, { label: `loop ${name}` });
      merges.set(name, m);
      inside.vars.set(name, this.out(m, 0));
    }
    const c = this.cond(s.c, inside);
    if (!isWire(c.s)) {
      if (this.truth(c)) throw new CompileError("this loop never ends: its condition is always true", s.line, s.col);
      return;   // never runs; the merges are dead and dropped
    }
    const body = env.clone(), exits = new Map();
    for (const name of L) {
      const r = this.gate("route", [inside.vars.get(name), c.s], `loop ${name}`);
      body.vars.set(name, this.out(r, c.n ? 0 : 1));
      exits.set(name, this.out(r, c.n ? 1 : 0));
    }
    this.scoped(s.body, body);
    for (const name of L) {
      const m = merges.get(name), init = env.vars.get(name), back = body.vars.get(name);
      // The control is the predicate, one token per iteration, plus a seed
      // that selects the initial value. Lane a is taken when it is > 0.
      if (!c.n) { m.ins[0] = this.slot(back, { back: true }); m.ins[1] = this.slot(init); }
      else { m.ins[0] = this.slot(init); m.ins[1] = this.slot(back, { back: true }); }
      m.ins[2] = { w: c.s, back: true, seeds: [c.n ? 1 : 0] };
      env.vars.set(name, exits.get(name));
    }
  }

  // --- the whole program -------------------------------------------------------
  program() {
    const env = new Env();
    const inputs = this.prog.ins.map((d, i) => {
      const n = this.node("input", 0, 1, { name: d.name, index: i });
      env.declare(d, this.out(n, 0));
      return n;
    });
    for (const d of this.prog.outs) env.declare(d, 0);
    for (const s of this.prog.body) this.stmt(s, env);
    const outputs = this.prog.outs.map((d, i) => {
      const n = this.node("output", 1, 0, { name: d.name, index: i });
      let v = env.vars.get(d.name);
      if (!isWire(v)) v = this.constant(v, inputs);
      n.ins[0] = this.slot(v);
      return n;
    });
    return { inputs, outputs };
  }

  // A constant output still needs one value per activation, not a Source's
  // endless stream: a Swap passes it through once per token of the first
  // input -- or, with no inputs, once, from a seed.
  constant(v, inputs) {
    const n = this.gate("swap", [null, v, v], "const");
    if (inputs.length) n.ins[0] = { w: this.out(inputs[0], 0) };
    else n.ins[0] = { w: this.out(this.node("seed", 0, 1), 0), seeds: [1] };
    return this.out(n, 1);
  }
}

// --- clean-up passes -------------------------------------------------------------

// Keep only what an output depends on. An input nothing reads is drained by
// a Floor with nowhere to send its result, so its stream never backs up.
function prune(L, { inputs, outputs }) {
  const live = new Set();
  const stack = outputs.map(n => n.id);
  while (stack.length) {
    const id = stack.pop();
    if (live.has(id)) continue;
    live.add(id);
    for (const s of L.nodes[id].ins) if (s && s.w) stack.push(s.w.n);
  }
  for (const n of inputs) {
    if (live.has(n.id)) continue;
    const d = L.gate("floor", [L.out(n, 0)], `drain ${n.name}`);
    live.add(n.id); live.add(d.id);
  }
  return live;
}

// Ancestors before descendants, ignoring the back edges of loops.
function topoOrder(L, live) {
  const indeg = new Map(), succ = new Map();
  for (const id of live) { indeg.set(id, 0); succ.set(id, []); }
  for (const id of live) {
    for (const s of L.nodes[id].ins) {
      if (!s || !s.w || s.back) continue;
      indeg.set(id, indeg.get(id) + 1);
      succ.get(s.w.n).push(id);
    }
  }
  // Ready nodes in creation order, which follows the source: an output,
  // made last, comes after the machines that also read what it reads.
  const order = new Map(), q = [...live].filter(id => indeg.get(id) === 0);
  while (q.length) {
    let bi = 0;
    for (let i = 1; i < q.length; i++) if (q[i] < q[bi]) bi = i;
    const id = q.splice(bi, 1)[0];
    order.set(id, order.size);
    for (const t of succ.get(id)) {
      indeg.set(t, indeg.get(t) - 1);
      if (indeg.get(t) === 0) q.push(t);
    }
  }
  if (order.size !== live.size) throw new Error("internal: the graph has a cycle without a back edge");
  return order;
}

// Every wire used more than once gets copies. Uses are taken in order --
// ordinary ones by the topological order of their machines, then back
// edges, then seeded back edges last -- and each is fed from a pool of
// copies: when the pool would run dry, a use whose port has a free
// pass-through output re-emits the value for the next (a chain, at no cost),
// and otherwise a Max fork makes two. A seed rides the first seeded edge
// only: everything downstream of it already carries that token.
//
// One topological order serves every wire, which is what keeps the chains
// acyclic: each chain link runs forward in it, so their union does too.
// Ordering each wire's uses on its own (by reachability) is not enough --
// two chains can then point opposite ways and close a cycle.
function fanout(L, live, order) {
  const uses = new Map();
  const key = (w) => `${w.n}:${w.ch}`;
  for (const id of live) {
    L.nodes[id].ins.forEach((s, ch) => {
      if (!s || !s.w) return;
      const k = key(s.w);
      if (!uses.has(k)) uses.set(k, []);
      uses.get(k).push({ node: id, ch, back: !!s.back, seeds: s.seeds || null });
    });
  }
  const used = (w) => uses.has(key(w));
  const edges = [];
  const forks = [];
  const pos = (u) => (u.seeds ? 2 : u.back ? 1 : 0) * 1e9 + (order.get(u.node) ?? 1e8) * 8 + u.ch;
  for (const [k, list] of uses) {
    const [n, ch] = k.split(":").map(Number);
    const src0 = { n, ch };
    const prod = L.nodes[n];
    if (prod.type === "seed") {
      // A seed is not a machine: each use is its own seeded stub.
      for (const u of list) edges.push({ from: [n, ch], to: [u.node, u.ch], seeds: u.seeds || [], back: u.back });
      continue;
    }
    list.sort((a, b) => pos(a) - pos(b));
    const pool = [{ w: src0, carried: false }];
    const info = L.M.get(prod.type);
    const twin = info?.twins[ch];
    if (twin !== undefined && !used({ n, ch: twin })) pool.push({ w: { n, ch: twin }, carried: false });
    list.forEach((u, i) => {
      const src = pool.shift();
      let target = [u.node, u.ch];
      const more = list.length - i - 1;
      const cons = L.nodes[u.node], cinfo = L.M.get(cons.type);
      if (pool.length === 0 && more > 0) {
        const pch = cinfo?.pass[u.ch];
        const nextNode = list[i + 1].node;
        if (pch !== undefined && !used({ n: u.node, ch: pch }) && nextNode !== u.node) {
          pool.push({ w: { n: u.node, ch: pch }, carried: src.carried || !!u.seeds });
        } else {
          const fk = L.gate("max", [null, ops.NEG_HUGE], "fork");
          forks.push(fk.id);
          edges.push({ from: [src.w.n, src.w.ch], to: [fk.id, 0], seeds: [], back: false });
          pool.push({ w: { n: fk.id, ch: 1 }, carried: src.carried });
          src.w = { n: fk.id, ch: 0 };
        }
      }
      if (src.carried && !u.seeds) throw new Error("internal: a seeded copy reached an unseeded use");
      edges.push({ from: [src.w.n, src.w.ch], to: target, seeds: (u.seeds && !src.carried) ? u.seeds : [], back: u.back });
    });
  }
  return { edges, forks };
}

export function lower(T, prog) {
  const L = new Lowerer(T, prog);
  const io = L.program();
  const live = prune(L, io);
  const order = topoOrder(L, live);
  const { edges, forks } = fanout(L, live, order);
  // Renumber densely, in creation order.
  const keep = [...live, ...forks].sort((a, b) => a - b);
  const id = new Map(keep.map((old, i) => [old, i]));
  const nodes = keep.map(old => {
    const n = L.nodes[old];
    const consts = {};
    n.ins.forEach((s, ch) => { if (s && s.c !== undefined) consts[ch] = s.c; });
    const o = { id: id.get(old), type: n.type, consts };
    if (n.name !== undefined) o.name = n.name;
    if (n.label) o.label = n.label;
    return o;
  });
  return {
    nodes,
    edges: edges.map(e => ({ from: [id.get(e.from[0]), e.from[1]], to: [id.get(e.to[0]), e.to[1]], seeds: e.seeds, ...(e.back ? { back: true } : {}) })),
    ins: io.inputs.map(n => id.get(n.id)),
    outs: io.outputs.map(n => id.get(n.id)),
  };
}

// Machines by type, and the total -- the measure the module library will
// want to shrink.
export function census(net) {
  const by = {};
  for (const n of net.nodes) {
    if (n.type === "input" || n.type === "output" || n.type === "seed") continue;
    by[n.type] = (by[n.type] || 0) + 1;
  }
  const consts = net.nodes.reduce((s, n) => s + Object.keys(n.consts).length, 0);
  return { machines: Object.values(by).reduce((a, b) => a + b, 0), by, consts };
}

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
//   (peeled: the moment a variable comes to vary, the rest is built)
//
// Streams: every read, emit, push and pop is an EFFECT on a stream, and the
// effects on one stream must happen in program order, wherever in the
// control flow they sit. Each region (a block, a branch, a loop body) yields
// per stream either a PATTERN -- a fixed list of slots per execution, one
// wire each, which composes for free (sequence: concatenate; branches with
// equal counts: join slot by slot) -- or a DYNAMIC stream: its data (v) and a
// marker stream f, one D (+1) per datum and one E (-1) closing each
// execution. Three small gadgets put dynamic streams in order: seq (one
// region after another), if (the side a condition picks) and the loop
// (events until the exit). For reads the same gadgets run backwards: the
// markers say where the next input value must go, and Routes take it there.
// So a single read site is a plain belt, and the machinery appears only
// where the order is decided at run time. See compiler.md and CLAUDE.md.
//
// GO is a hidden variable carrying one token per execution of wherever it
// is: a constant emitted, or a loop variable starting from a constant, is
// released by it, or it would be a Source's endless stream. After a read the
// value read is the GO.
//
// Then dead machines are dropped, and every wire used more than once is
// copied (fanout()): through the pass-through output of a consumer that
// re-emits it (free), or a Max(x, lowest float32) fork, whose two outputs are
// both x.
//
// The netlist:
//   nodes  [{ id, type, consts: { ch: value }, name?, emit?, cap? }]   type: a
//          machine's types.json name ("source" carries its emit value), or
//          "input" / "output" (the program's streams), "seed" (a token from
//          nowhere: a seeded belt and nothing feeding it), or "fifo" (a
//          queue: a belt of `cap` places between its pushes and its pops)
//   edges  [{ from: [id, ch], to: [id, ch], seeds: [values], back? }]   back:
//          an edge closing a cycle (a loop's way back, a gadget's state)
//   ins, outs   node ids in declaration order

import { CompileError } from "./parse.js";
import * as ops from "./ops.js";
import { Interpreter } from "./interp.js";
import { portNodes, isMember } from "./devices.js";

const f = Math.fround;
const FUEL = 100000;          // iterations of a compile-time loop
const UNROLL_FX = 64;         // ...of one with effects, before it is built instead
const D = 1, E = -1;          // markers: a datum, the end of an execution
const GO = "%go";
const EMPTY = () => ({ pat: [] });
const isEmpty = (x) => !x.dyn && !x.pat.length;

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
    case "let": case "assign": case "emit": exprReads(s.value, out); break;
    case "block": for (const t of s.body) stmtReads(t, out); break;
    case "if": exprReads(s.c, out); stmtReads(s.then, out); stmtReads(s.else, out); break;
    case "while": exprReads(s.c, out); stmtReads(s.body, out); break;
    case "forever": stmtReads(s.body, out); break;
  }
  return out;
}
function stmtAssigns(s, out = new Set()) {
  if (!s) return out;
  switch (s.k) {
    case "assign": out.add(s.name); break;
    case "block": for (const t of s.body) stmtAssigns(t, out); break;
    case "if": stmtAssigns(s.then, out); stmtAssigns(s.else, out); break;
    case "while": case "forever": stmtAssigns(s.body, out); break;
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
    this.fxE = new Map();     // the current region's effects, per stream
    this.fxR = new Map();
    this.readSites = [];      // every read's relay, to drain any whose value goes unused
    // Module instances: what each machine is part of (see modules.js). The
    // lowering's own idioms are the first modules -- every machine made
    // inside group() belongs to that instance; an instance left with one
    // machine is not one.
    this.instances = [];
    this.inst = null;
    // The loops built as hardware (a loop peeled away at compile time is not
    // one), each { id, forever, trips }: trips its count per entry when the
    // compiler knows it, else null. Every node made while one is being built
    // carries the ids of the loops it sits in (`loops`), for the layout's
    // loop weights (loops.js).
    this.loops = [];
    this.loopStack = [];
  }

  group(type, fn) {
    if (this.inst) return fn();       // the outermost idiom names it
    const inst = { id: this.instances.length, type };
    this.instances.push(inst);
    this.inst = inst;
    try { return fn(); } finally { this.inst = null; }
  }
  newInstance(type) {
    const inst = { id: this.instances.length, type };
    this.instances.push(inst);
    return inst;
  }

  node(type, nIn, nOut, extra = {}) {
    const n = { id: this.nodes.length, type, ins: new Array(nIn).fill(null), nOut, ...extra };
    if (this.inst && n.mod === undefined) n.mod = this.inst.id;
    if (this.loopStack.length) n.loops = this.loopStack.slice();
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
  div(a, b) { return this.group("divide", () => this.mul(a, this.recip(b))); }
  // Max keeps its operand order: max(-0, +0) and max(+0, -0) differ.
  max(a, b) { return (!isWire(a) && !isWire(b)) ? ops.max(a, b) : this.out(this.gate("max", [a, b], "max"), 0); }
  min(a, b) { return this.group("min", () => this.neg(this.max(this.neg(a), this.neg(b)))); }
  abs(a) { return this.group("abs", () => this.max(a, this.neg(a))); }
  floor(a) { return isWire(a) ? this.out(this.gate("floor", [a], "floor"), 0) : ops.floor(a); }
  mod(a, b) { return this.group("mod", () => this.sub(a, this.mul(b, this.floor(this.div(a, b))))); }

  // --- conditions: { s, n } = "s > 0", negated when n --------------------------
  truth(c) { return c.n ? !(c.s > 0) : c.s > 0; }
  cmp(op, a, b) {
    switch (op) {
      case ">": return { s: this.sub(a, b), n: false };
      case "<": return { s: this.sub(b, a), n: false };
      case ">=": return { s: this.sub(b, a), n: true };
      case "<=": return { s: this.sub(a, b), n: true };
      case "==": return this.group("equals", () => ({ s: this.abs(this.sub(a, b)), n: true }));
      case "!=": return this.group("equals", () => ({ s: this.abs(this.sub(a, b)), n: false }));
    }
    throw new Error(op);
  }
  // A condition as a plain signal that is > 0 exactly when it holds.
  positive(c) {
    if (!c.n) return c.s;
    if (!isWire(c.s)) return this.truth(c) ? 1 : 0;
    return this.out(this.gate("swap", [c.s, 1, 0], "not"), 1);
  }
  and(a, b) { return this.group("and", () => this.and0(a, b)); }
  and0(a, b) {
    if (!isWire(a.s)) return this.truth(a) ? b : a;
    if (!isWire(b.s)) return this.truth(b) ? a : b;
    if (a.n && b.n) return { s: this.max(a.s, b.s), n: true };    // !A && !B == !(A || B)
    return { s: this.min(this.positive(a), this.positive(b)), n: false };
  }
  or(a, b) { return this.group("or", () => this.or0(a, b)); }
  or0(a, b) {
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
        if (this.exprLoops(e.r)) throw new CompileError(`a read or a loop on the right of '${e.op}' would always run here: use an if`, e.line, e.col);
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
        const reads = new Set([GO, ...exprReads(e.a), ...exprReads(e.b)]);
        const [e1, e2] = this.steer(c, env, [...reads].filter(n => env.vars.has(n)));
        let va, vb;
        const fx1 = this.capture(() => { va = this.expr(e.a, e1); });
        const fx2 = this.capture(() => { vb = this.expr(e.b, e2); });
        env.vars.set(GO, this.join(c, e1.vars.get(GO), e2.vars.get(GO), "go"));
        this.appendIf(c, fx1, fx2);
        return this.join(c, va, vb);
      }
      case "call": return this.call(e, env);
      case "read": return this.read(e, env);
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
    fenv.vars.set(GO, env.vars.get(GO));      // effects inside go on in order
    this.stack.push(fn.name);
    try {
      for (const s of fn.body) this.stmt(s, fenv);
      const v = this.expr(fn.ret, fenv);
      env.vars.set(GO, fenv.vars.get(GO));
      return v;
    } finally { this.stack.pop(); }
  }

  // Must running this be steered rather than computed on both sides: does it
  // loop, or touch a stream (its own code, or a function it calls)?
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
      case "read": return true;
    }
    return false;
  }
  stmtLoops(s, seen = new Set()) {
    if (!s) return false;
    switch (s.k) {
      case "let": case "assign": return this.exprLoops(s.value, seen);
      case "block": return s.body.some(t => this.stmtLoops(t, seen));
      case "if": return this.exprLoops(s.c, seen) || this.stmtLoops(s.then, seen) || this.stmtLoops(s.else, seen);
      case "while": case "forever": case "emit": return true;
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

  // --- effects: reads and emits, put in program order ----------------------
  //
  // A region's effects on one stream: { pat: [slots] } -- a fixed number per
  // execution, each slot a wire (emit: the value; read: a relay the value
  // will be delivered to) -- or { dyn: true, v, f }: the data (emit: a wire;
  // read: a relay port the values are delivered to; null if it never has
  // any) and the markers f, a D per datum and an E closing each execution.

  fxList(map, stream) {
    if (!map.has(stream)) map.set(stream, []);
    return map.get(stream);
  }
  relay(extra = {}) { return this.node("relay", 1, 1, extra); }
  setRelay(r, w) {
    if (r.ins[0]) throw new Error("internal: a relay fed twice");
    r.ins[0] = this.slot(w);
  }
  // A constant, once per token of GO.
  trigger(v, env) {
    return this.out(this.gate("swap", [env.vars.get(GO), v, v], "const"), 1);
  }

  read(e, env) {
    const r = this.relay({ read: e.stream });
    this.readSites.push(r);
    this.fxList(this.fxR, e.stream).push({ pat: [r] });
    const w = this.out(r, 0);
    env.vars.set(GO, w);          // what comes after waits for it
    return w;
  }
  emit(s, env) {
    let v = this.expr(s.value, env);
    if (!isWire(v)) v = this.trigger(v, env);
    this.fxList(this.fxE, s.stream).push({ pat: [v] });
  }

  // Run `fn` with fresh effect lists; return the region's effects per stream.
  capture(fn) {
    const saveE = this.fxE, saveR = this.fxR;
    this.fxE = new Map(); this.fxR = new Map();
    try {
      fn();
      const fold = (map, kind) => new Map([...map].map(([k, list]) => [k, list.reduce((a, b) => this.seqX(kind, a, b), EMPTY())]));
      return { E: fold(this.fxE, "E"), R: fold(this.fxR, "R") };
    } finally { this.fxE = saveE; this.fxR = saveR; }
  }
  // Append a region's effects to the current one, stream by stream.
  append(fx) {
    for (const [k, x] of fx.E) if (!isEmpty(x)) this.fxList(this.fxE, k).push(x);
    for (const [k, x] of fx.R) if (!isEmpty(x)) this.fxList(this.fxR, k).push(x);
  }
  streamsOf(...fxs) {
    const E = new Set(), R = new Set();
    for (const fx of fxs) { for (const k of fx.E.keys()) E.add(k); for (const k of fx.R.keys()) R.add(k); }
    return { E: [...E], R: [...R] };
  }

  // A pattern made dynamic. Emits: the slots taken in turn by a chain of
  // Merges, each clocked by its own pass-through looped back with the
  // pattern seeded on it. Reads: the same with Routes.
  toDyn(kind, x) {
    if (x.dyn) return x;
    const n = x.pat.length;
    const f = this.ringPattern([...Array(n).fill(D), E]);
    if (!n) return { dyn: true, v: null, f };
    return { dyn: true, v: kind === "E" ? this.serialize(x.pat) : this.deserialize(x.pat), f };
  }
  // An endless marker pattern: a Max whose first output loops back into it
  // through a belt seeded with the pattern. One marker is just a constant.
  ringPattern(pat) {
    if (pat.length === 1) return pat[0];
    const m = this.node("max", 2, 2, { label: "pattern" });
    m.ins[0] = { w: this.out(m, 0), back: true, seeds: pat };
    m.ins[1] = { c: ops.NEG_HUGE };
    return this.out(m, 1);
  }
  serialize(ws) { return this.group("in turn", () => this.serialize0(ws)); }
  serialize0(ws) {
    let acc = ws[ws.length - 1];
    for (let i = ws.length - 2; i >= 0; i--) {
      const rest = ws.length - 1 - i;
      const m = this.node("merge", 3, 2, { label: "in turn" });
      m.ins[0] = this.slot(ws[i]); m.ins[1] = this.slot(acc);
      m.ins[2] = { w: this.out(m, 1), back: true, seeds: [D, ...Array(rest).fill(E)] };
      acc = this.out(m, 0);
    }
    return acc;
  }
  deserialize(rs) { return rs.length === 1 ? rs[0] : this.group("in turn", () => this.deserialize0(rs)); }
  deserialize0(rs) {
    if (rs.length === 1) return rs[0];
    const port = this.relay();
    let src = this.out(port, 0);
    for (let i = 0; i < rs.length - 1; i++) {
      const rest = rs.length - 1 - i;
      const r = this.node("route", 2, 3, { label: "in turn" });
      r.ins[0] = this.slot(src);
      r.ins[1] = { w: this.out(r, 2), back: true, seeds: [D, ...Array(rest).fill(E)] };
      this.setRelay(rs[i], this.out(r, 1));
      src = this.out(r, 0);
    }
    this.setRelay(rs[rs.length - 1], src);
    return port;
  }
  // Data from two sources in the order `ctl` gives (> 0: the first), or two
  // destinations for one source.
  pick(kind, a, b, ctl, aLater = false) {
    if (!a || !b) return a || b;
    if (kind === "E") {
      const m = this.gate("merge", [a, b, ctl], "order");
      if (aLater) m.ins[0].back = true;
      return this.out(m, 0);
    }
    const port = this.relay();
    const r = this.gate("route", [this.out(port, 0), ctl], "order");
    this.setRelay(a, this.out(r, 1));
    this.setRelay(b, this.out(r, 0));
    return port;
  }

  // A then B. State sig: -1 while taking A's markers, +1 while taking B's.
  // A's closing E is dropped (emit = max(sig, t)); B's ends the whole.
  seqX(kind, A, B) {
    if (!A.dyn && !B.dyn) return { pat: [...A.pat, ...B.pat] };
    if (isEmpty(A)) return B;
    if (isEmpty(B)) return A;
    A = this.toDyn(kind, A); B = this.toDyn(kind, B);
    return this.group("sequence order", () => this.seqX0(kind, A, B));
  }
  seqX0(kind, A, B) {
    // B's lanes are only taken after A's, and B's markers and data may well
    // depend on A's (a read whose value bounds a later loop): edges back in
    // program time, so marked as such for the ordering passes.
    const tm = this.node("merge", 3, 2, { label: "seq" });
    tm.ins[0] = this.slot(B.f, { back: true }); tm.ins[1] = this.slot(A.f);
    const t = this.out(tm, 0), sig = this.out(tm, 1);
    const keep = this.out(this.gate("max", [sig, t], "seq"), 0);
    const f = this.out(this.gate("route", [t, keep], "seq"), 1);
    const ctl = this.out(this.gate("route", [sig, t], "seq"), 1);
    tm.ins[2] = { w: this.out(this.gate("mac", [sig, t, -0], "seq"), 2), back: true, seeds: [-1] };
    return { dyn: true, v: this.pick(kind, B.v, A.v, ctl, true), f };
  }

  // The side condition c picks, once per execution. State: the side is
  // fetched from c at each execution's start and held while its markers
  // are D.
  ifX(kind, c, A, B) {
    if (!isWire(c.s) || (!A.dyn && !B.dyn && A.pat.length === B.pat.length) || (isEmpty(A) && isEmpty(B))) return this.ifX0(kind, c, A, B);
    A = this.toDyn(kind, A); B = this.toDyn(kind, B);
    return this.group("branch order", () => this.ifX0(kind, c, A, B));
  }
  ifX0(kind, c, A, B) {
    if (!isWire(c.s)) return this.truth(c) ? A : B;
    if (!A.dyn && !B.dyn && A.pat.length === B.pat.length) {
      if (kind === "E") return { pat: A.pat.map((w, i) => this.join(c, w, B.pat[i], "emit")) };
      return { pat: A.pat.map((ra, i) => {
        const r = this.relay();
        const rt = this.gate("route", [this.out(r, 0), c.s], "steer read");
        this.setRelay(ra, this.out(rt, c.n ? 0 : 1));
        this.setRelay(B.pat[i], this.out(rt, c.n ? 1 : 0));
        return r;
      }) };
    }
    if (isEmpty(A) && isEmpty(B)) return EMPTY();
    A = this.toDyn(kind, A); B = this.toDyn(kind, B);
    const sm = this.node("merge", 3, 2, { label: "if fx" });
    sm.ins[1] = this.slot(c.s);
    const [la, lb] = c.n ? [B, A] : [A, B];     // lane a is taken when > 0
    const tm = this.gate("merge", [la.f, lb.f, this.out(sm, 0)], "if fx");
    const t = this.out(tm, 0);
    const hold = this.out(this.gate("route", [this.out(tm, 1), t], "if fx"), 1);
    sm.ins[0] = { w: hold, back: true };
    sm.ins[2] = { w: t, back: true, seeds: [-1] };
    return { dyn: true, v: this.pick(kind, la.v, lb.v, hold), f: t };
  }

  // A loop: per event (each test of the condition) the header's effects,
  // then -- if it continues -- the body's. Across events the E closing each
  // event is dropped, except the exit's.
  loopX(kind, p, H, Body) {
    if (isEmpty(H) && isEmpty(Body)) return EMPTY();
    // The body's and header's own gadgets are built first, outside the group.
    const ev = this.toDyn(kind, this.seqX(kind, H, this.ifX(kind, p, Body, EMPTY())));
    return this.group("loop order", () => this.loopX0(kind, p, ev));
  }
  loopX0(kind, p, ev) {
    const pF = !isWire(p.s) ? (this.truth(p) ? -1 : 1)
      : this.out(this.gate("swap", p.n ? [p.s, -1, 1] : [p.s, 1, -1], "exit?"), 1);
    // The exit test is taken only at the E closing an event, after the
    // header's effects (which it may depend on): a lane back in time.
    const pm = this.gate("merge", [1, pF, ev.f], "loop fx");
    if (pm.ins[1].w) pm.ins[1].back = true;
    const pE = this.out(pm, 0);
    const f = this.out(this.gate("route", [ev.f, pE], "loop fx"), 1);
    return { dyn: true, v: ev.v, f };
  }

  // --- statements ----------------------------------------------------------------
  scoped(s, env) { env.push(); this.stmt(s, env); env.pop(); }

  stmt(s, env) {
    switch (s.k) {
      case "let": env.declare(s, this.expr(s.value, env)); return;
      case "assign": env.set(s, this.expr(s.value, env)); return;
      case "emit": return this.emit(s, env);
      case "block":
        env.push();
        for (const t of s.body) this.stmt(t, env);
        env.pop();
        return;
      case "if": return this.ifStmt(s, env);
      case "while": return this.whileStmt(s, env);
      case "forever": return this.loop(s, { k: "num", v: 1, line: s.line, col: s.col }, s.body, env, true);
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
    const touched = new Set([GO, ...stmtReads(s.then), ...stmtReads(s.else), ...stmtAssigns(s.then), ...stmtAssigns(s.else)]);
    const [e1, e2] = this.steer(c, env, [...touched].filter(n => env.vars.has(n)));
    const fx1 = this.capture(() => this.scoped(s.then, e1));
    const fx2 = this.capture(() => { if (s.else) this.scoped(s.else, e2); });
    const assigned = new Set([GO, ...stmtAssigns(s.then), ...stmtAssigns(s.else)]);
    for (const name of outer) {
      if (assigned.has(name)) env.vars.set(name, this.join(c, e1.vars.get(name), e2.vars.get(name), name));
    }
    this.appendIf(c, fx1, fx2);
  }
  appendIf(c, fx1, fx2) {
    const st = this.streamsOf(fx1, fx2);
    for (const k of st.E) { const x = this.ifX("E", c, fx1.E.get(k) || EMPTY(), fx2.E.get(k) || EMPTY()); if (!isEmpty(x)) this.fxList(this.fxE, k).push(x); }
    for (const k of st.R) { const x = this.ifX("R", c, fx1.R.get(k) || EMPTY(), fx2.R.get(k) || EMPTY()); if (!isEmpty(x)) this.fxList(this.fxR, k).push(x); }
  }

  whileStmt(s, env) { this.loop(s, s.c, s.body, env, false); }

  // while (cond) body, or forever body. Peeled at compile time for as long
  // as nothing it touches varies; then built.
  loop(s, cond, bodyStmt, env, forever) {
    const effects = this.stmtLoops(bodyStmt) || this.exprLoops(cond);
    const varying = (n) => n !== GO && isWire(env.vars.get(n));
    if (!forever) {
      for (let i = 0; ; i++) {
        const assigned = stmtAssigns(bodyStmt);
        const reads = new Set([...stmtReads(bodyStmt), ...exprReads(cond)]);
        const touched = [...env.vars.keys()].filter(n => assigned.has(n) || reads.has(n));
        if (touched.some(varying) || this.exprLoops(cond)) break;
        if (effects && i >= UNROLL_FX) break;
        const c = this.cond(cond, env);
        if (isWire(c.s)) throw new Error("internal: a constant loop has a varying condition");
        if (!this.truth(c)) return;
        if (i >= FUEL) throw new CompileError(`this loop does not end (it was run at compile time, ${FUEL} times)`, s.line, s.col);
        this.scoped(bodyStmt, env);
      }
    }
    const rec = { id: this.loops.length, forever, trips: forever ? null : this.tripsOf(cond, bodyStmt, env), line: s.line };
    this.loops.push(rec);
    this.loopStack.push(rec.id);
    try { this.loopBuilt(s, cond, bodyStmt, env, forever); } finally { this.loopStack.pop(); }
  }

  // How many times `while (cond) body` runs from here, when that does not
  // depend on anything the program reads: the variables the condition
  // depends on -- through the body's assignments to them, and the tests
  // they sit under -- are all constants now, and none of those expressions
  // reads a stream. Then the loop's own slice (those assignments alone) is
  // run by the interpreter. Otherwise null: decided at run time.
  tripsOf(cond, bodyStmt, env, limit = 1e6) {
    if (this.exprLoops(cond)) return null;
    const slice = exprReads(cond);
    const exprs = [cond];
    // Grow the slice to a fixpoint: an assignment to a member adds what its
    // value reads and what the tests above it read.
    const walk = (st, ctl) => {
      if (!st) return false;
      let grew = false;
      const add = (set) => { for (const n of set) if (!slice.has(n)) { slice.add(n); grew = true; } };
      switch (st.k) {
        case "let": case "assign":
          if (slice.has(st.name)) { add(exprReads(st.value)); add(ctl); if (!exprs.includes(st.value)) exprs.push(st.value); }
          break;
        case "block": for (const t of st.body) grew = walk(t, ctl) || grew; break;
        case "if": case "while": {
          const c2 = new Set([...ctl, ...exprReads(st.c)]);
          const before = slice.size;
          if (st.k === "if") { walk(st.then, c2); walk(st.else, c2); } else walk(st.body, c2);
          if (slice.size !== before) { grew = true; if (!exprs.includes(st.c)) exprs.push(st.c); }
          break;
        }
        case "forever": return false;
      }
      return grew;
    };
    while (walk(bodyStmt, new Set())) { /* to a fixpoint */ }
    if (exprs.some(e => this.exprLoops(e))) return null;
    const vars = new Map();
    for (const n of slice) {
      if (n === GO || !env.vars.has(n)) continue;        // declared inside the body
      const v = env.vars.get(n);
      if (isWire(v) || typeof v !== "number") return null;
      vars.set(n, v);
    }
    // The slice as statements: assignments to its members, and the tests
    // and loops they sit under; emits and everything else dropped.
    const keep = (st) => {
      if (!st) return null;
      switch (st.k) {
        case "let": case "assign": return slice.has(st.name) ? st : null;
        case "block": { const b = st.body.map(keep).filter(Boolean); return b.length ? { ...st, body: b } : null; }
        case "if": { const a = keep(st.then), b = keep(st.else); return a || b ? { ...st, then: a || { k: "block", body: [] }, else: b } : null; }
        case "while": { const b = keep(st.body); return b ? { ...st, body: b } : null; }
      }
      return null;
    };
    const body = keep(bodyStmt) || { k: "block", body: [] };
    return new Interpreter(this.prog).loopTrips(cond, body, vars, limit);
  }

  loopBuilt(s, cond, bodyStmt, env, forever) {
    const outer = [...env.vars.keys()];
    const entry = env.clone();             // the values on entry (the env changes below)
    const assigned = stmtAssigns(bodyStmt);
    const reads = new Set([...stmtReads(bodyStmt), ...exprReads(cond)]);
    const L = outer.filter(n => n === GO || assigned.has(n) || (reads.has(n) && isWire(env.vars.get(n)))).sort();
    const merges = new Map(), inside = env.clone();
    const varInst = new Map();
    for (const name of L) {
      const inst = this.newInstance(name === GO ? "loop go" : "loop variable");
      varInst.set(name, inst);
      const m = this.node("merge", 3, 2, { label: `loop ${name}`, mod: inst.id });
      merges.set(name, m);
      inside.vars.set(name, this.out(m, 0));
    }
    let c;
    const H = this.capture(() => { c = this.cond(cond, inside); });
    if (!isWire(c.s) && !this.truth(c)) return;      // never runs; the merges are dead
    if (!forever && !isWire(c.s)) throw new CompileError("this loop never ends: its condition is always true (write forever if that is meant)", s.line, s.col);
    const body = forever ? inside : env.clone(), exits = new Map();
    if (!forever) {
      for (const name of L) {
        const r = this.gate("route", [inside.vars.get(name), c.s], `loop ${name}`);
        r.mod = varInst.get(name).id;
        body.vars.set(name, this.out(r, c.n ? 0 : 1));
        exits.set(name, this.out(r, c.n ? 1 : 0));
      }
    }
    const B = this.capture(() => this.scoped(bodyStmt, body));
    // The control: the predicate, one token per iteration, with a seed that
    // selects the initial value. A forever loop's is a Source's endless "go
    // round", after the same seed.
    const ctl = forever ? this.out(this.node("source", 0, 3, { emit: 1, label: "forever" }), 0) : c.s;
    const neg = forever ? false : c.n;
    for (const name of L) {
      const m = merges.get(name), back = body.vars.get(name);
      let init = entry.vars.get(name);
      if (!isWire(init)) init = this.trigger(init, entry);    // once per entry, not for ever
      // back: "loop" -- an iteration boundary, unlike a gadget's back edges
      // (see fanout()).
      if (!neg) { m.ins[0] = this.slot(back, { back: "loop" }); m.ins[1] = this.slot(init); }
      else { m.ins[0] = this.slot(init); m.ins[1] = this.slot(back, { back: "loop" }); }
      m.entryCh = neg ? 0 : 1;               // the lane a value enters by, once per entry (loops.js)
      m.ins[2] = { w: ctl, back: "loop", seeds: [neg ? 1 : 0] };
      if (!forever) env.vars.set(name, exits.get(name));
    }
    const p = forever ? { s: 1, n: false } : c;
    const st = this.streamsOf(H, B);
    for (const k of st.E) { const x = this.loopX("E", p, H.E.get(k) || EMPTY(), B.E.get(k) || EMPTY()); if (!isEmpty(x)) this.fxList(this.fxE, k).push(x); }
    for (const k of st.R) { const x = this.loopX("R", p, H.R.get(k) || EMPTY(), B.R.get(k) || EMPTY()); if (!isEmpty(x)) this.fxList(this.fxR, k).push(x); }
  }

  // --- the whole program -------------------------------------------------------
  program() {
    const env = new Env();
    env.vars.set(GO, this.out(this.node("seed", 0, 1, { value: 1 }), 0));
    const inputs = this.prog.ins.map((d, i) => this.node("input", 0, 1, { name: d.name, index: i }));
    const top = this.capture(() => { for (const s of this.prog.body) this.stmt(s, env); });
    const outputs = this.prog.outs.map((d, i) => {
      const n = this.node("output", 1, 0, { name: d.name, index: i });
      const x = top.E.get(d.name);
      if (!x || isEmpty(x)) throw new CompileError(`nothing is ever sent to the output '${d.name}'`, d.line, d.col);
      n.ins[0] = this.slot(this.toDyn("E", x).v);
      return n;
    });
    const drains = [];
    inputs.forEach((n, i) => {
      const x = top.R.get(n.name);
      if (!x || isEmpty(x)) {      // never read: drained, so it never backs up
        drains.push(this.gate("floor", [this.out(n, 0)], `drain ${n.name}`));
        return;
      }
      this.setRelay(this.toDyn("R", x).v, this.out(n, 0));
    });
    for (const q of this.prog.queues) {
      const pushes = top.E.get(q.name), pops = top.R.get(q.name);
      if (!pushes || isEmpty(pushes)) throw new CompileError(`nothing is ever pushed to the queue '${q.name}'`, q.line, q.col);
      if (!pops || isEmpty(pops)) throw new CompileError(`nothing is ever popped from the queue '${q.name}'`, q.line, q.col);
      const fifo = this.node("fifo", 1, 1, { cap: q.cap, name: q.name });
      fifo.ins[0] = this.slot(this.toDyn("E", pushes).v);
      this.setRelay(this.toDyn("R", pops).v, this.out(fifo, 0));
    }
    for (const d of this.prog.devices || []) this.device(d, top);
    return { inputs, outputs, drains };
  }
}

// --- module instances (devices.js) ---------------------------------------------
//
// An instance is a queue with more ports: its module's netlist, built once,
// each input port fed by the one ordered stream of every emit to it, each
// output port read by the one stream every read of it splits. Its machines
// are one module instance (type: the module's name), so the layout places it
// as a block -- the module's own layout, where it has one -- on its own layer.
Lowerer.prototype.device = function (d, top) {
  if (!d.def) throw new CompileError(`the module instance '${d.name}' was never bound to the library`, d.line, d.col);
  const net = d.def.net;
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const { ins, outs } = portNodes(net);
  const inst = this.newInstance(d.def.name);
  const made = new Map();             // module node id -> lowering node
  for (const n of net.nodes) {
    if (n.type === "seed") { made.set(n.id, this.node("seed", 0, 1, { value: n.value ?? 1 })); continue; }
    if (!isMember(n)) continue;
    const info = this.M.get(n.type);
    if (!info) throw new CompileError(`the module '${d.def.name}' holds a '${n.type}', which this build does not know`, d.line, d.col);
    // `device`: no rewrite (modlib.js, domain.js via search.js pieces())
    // touches an instance's machines -- the program asked for this module.
    const m = this.node(n.type, info.nIn, info.nOut, { mod: inst.id, device: d.name, ...(n.label ? { label: n.label } : {}), ...(n.emit !== undefined ? { emit: n.emit } : {}) });
    for (const [ch, v] of Object.entries(n.consts || {})) m.ins[Number(ch)] = { c: Math.fround(v) };
    made.set(n.id, m);
  }
  // Its loops: an edge closing a cycle among the members is a back edge,
  // as a lowered loop's way round is (topoOrder() and fanout() rely on it).
  const inner = net.edges.filter(e => made.has(e.from[0]) && made.has(e.to[0]) && isMember(byId.get(e.to[0])));
  const succ = new Map();
  for (const e of inner) { if (!succ.has(e.from[0])) succ.set(e.from[0], []); succ.get(e.from[0]).push(e); }
  const back = new Set(), state = new Map();
  const visit = (id) => {
    state.set(id, 1);
    for (const e of succ.get(id) || []) {
      const t = e.to[0];
      if (state.get(t) === 1) back.add(e);
      else if (!state.has(t)) visit(t);
    }
    state.set(id, 2);
  };
  for (const id of made.keys()) if (!state.has(id)) visit(id);
  for (const e of inner) {
    const src = byId.get(e.from[0]), to = made.get(e.to[0]);
    if (src.type === "seed") {
      // The module's own token: a seeded run fed by nothing.
      made.get(src.id).seeds = e.seeds?.length ? [...e.seeds] : [src.value ?? 1];
      to.ins[e.to[1]] = { w: this.out(made.get(src.id), 0) };
      continue;
    }
    to.ins[e.to[1]] = { w: this.out(made.get(src.id), e.from[1]), ...(e.seeds?.length ? { seeds: [...e.seeds] } : {}), ...(back.has(e) || e.seeds?.length ? { back: true } : {}) };
  }
  // Inputs: every emit to the port, as one stream.
  ins.forEach((pn, k) => {
    const x = top.E.get(`${d.name}.#i${k}`);
    if (!x || isEmpty(x)) throw new CompileError(`nothing is ever emitted to '${d.name}.${d.inNames[k]}'`, d.line, d.col);
    const v = this.toDyn("E", x).v;
    // A back edge, as a loop's way round is: a value read from the instance
    // may be emitted back into it (ce.a <- ce.hi), a cycle through the
    // shared instance that its tokens' order makes sound, as a queue's is.
    for (const e of net.edges) if (e.from[0] === pn.id) made.get(e.to[0]).ins[e.to[1]] = this.slot(v, { back: true });
  });
  // Outputs: every read of the port, split from one stream. An output
  // nothing reads is left dangling: what reaches it is discarded.
  let read = 0;
  outs.forEach((pn, k) => {
    const x = top.R.get(`${d.name}.#o${k}`);
    if (!x || isEmpty(x)) return;
    const e = net.edges.find(q => q.to[0] === pn.id);
    if (!e) throw new CompileError(`the module '${d.def.name}' does not drive its output '${d.outNames[k]}'`, d.line, d.col);
    this.setRelay(this.toDyn("R", x).v, this.out(made.get(e.from[0]), e.from[1]));
    read++;
  });
  if (!read) throw new CompileError(`nothing is ever read from '${d.name}': it would do nothing anyone can see`, d.line, d.col);
};

// --- clean-up passes -------------------------------------------------------------

// Relays (a read's placeholder for the value the stream networks deliver)
// are resolved away, then only what an output depends on is kept. Every
// read must still take its value, or its stream backs up: one whose value
// nothing live uses is drained by a Floor with nowhere to send its result.
function finalize(L, io) {
  const resolve = (w) => {
    for (let n = L.nodes[w.n], i = 0; n.type === "relay"; n = L.nodes[w.n], i++) {
      if (!n.ins[0]) throw new Error("internal: a read was never connected");
      if (i > L.nodes.length) throw new Error("internal: relays in a cycle");
      w = n.ins[0].w;
    }
    return w;
  };
  for (const n of L.nodes) {
    if (n.type === "relay") continue;
    n.ins.forEach((sl, i) => { if (sl && sl.w) n.ins[i] = { ...sl, w: resolve(sl.w) }; });
  }
  L.roots = [...io.outputs, ...io.drains].map(n => n.id);   // what a later pass (a rewrite) re-walks from
  L.resolve = resolve;
  return drained(L);
}

// The live set from the roots, with a Floor draining every value read from
// a stream that nothing uses (or its stream would back up). Again after a
// rewrite: replacing a piece can leave a read with no use, and an input
// stream that nothing drains stalls the program.
function drained(L) {
  const roots = L.roots, resolve = L.resolve;
  for (;;) {
    const live = new Set(), stack = [...roots];
    while (stack.length) {
      const id = stack.pop();
      if (live.has(id)) continue;
      live.add(id);
      for (const sl of L.nodes[id].ins) if (sl && sl.w) stack.push(sl.w.n);
    }
    const used = new Set();
    for (const id of live) for (const sl of L.nodes[id].ins) if (sl && sl.w) used.add(`${sl.w.n}:${sl.w.ch}`);
    let added = false;
    for (const r of L.readSites) {
      const w = resolve({ n: r.id, ch: 0 });
      if (used.has(`${w.n}:${w.ch}`)) continue;
      const d = L.gate("floor", [w], `drain ${r.read}`);
      roots.push(d.id);
      used.add(`${w.n}:${w.ch}`);
      added = true;
    }
    if (!added) return live;
  }
}

// Ancestors before descendants, ignoring the back edges of loops.
function topoOrder(L, live, seed = 0) {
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
  // With a seed (lower()'s opts.orderSeed), ties go at random instead:
  // every topological order keeps the chains acyclic, and which one copies
  // are chained along decides how many forks are needed.
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const order = new Map(), q = [...live].filter(id => indeg.get(id) === 0);
  while (q.length) {
    let bi = 0;
    if (seed) bi = Math.floor(rnd() * q.length);
    else for (let i = 1; i < q.length; i++) if (q[i] < q[bi]) bi = i;
    const id = q.splice(bi, 1)[0];
    order.set(id, order.size);
    for (const t of succ.get(id)) {
      indeg.set(t, indeg.get(t) - 1);
      if (indeg.get(t) === 0) q.push(t);
    }
  }
  if (order.size !== live.size) {
    // Name one cycle, for the error.
    const left = [...live].filter(id => !order.has(id));
    const lab = (id) => `${L.nodes[id].type}#${id}${L.nodes[id].label ? `(${L.nodes[id].label})` : ""}`;
    let at = left[0], path = [];
    const seen = new Map();
    while (!seen.has(at)) {
      seen.set(at, path.length); path.push(at);
      const nx = L.nodes[at].ins.find(sl => sl && sl.w && !sl.back && !order.has(sl.w.n));
      if (!nx) break;
      at = nx.w.n;
    }
    throw new Error(`internal: the graph has a cycle without a back edge: ${path.slice(seen.get(at) ?? 0).map(lab).join(" <- ")}`);
  }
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
//
// And a link is made only if the next use's machine cannot reach this one
// over any edge but a loop's way back (an iteration boundary). The stream
// gadgets have edges marked back that are real dependencies for some of
// their tokens (a Merge lane taken later), so the order alone does not
// see them: chaining an if-gadget's condition through the Merge that joins
// the branches -- which fires only once the gadget has delivered the
// branch's read -- deadlocked the first fuzzed stream programs.
function fanout(L, live, order, copier = null) {
  const succ = new Map([...live].map(id => [id, new Set()]));
  for (const id of live) {
    for (const sl of L.nodes[id].ins) if (sl && sl.w && sl.back !== "loop" && succ.has(sl.w.n)) succ.get(sl.w.n).add(id);
  }
  const reaches = (from, to) => {
    const seen = new Set([from]), stack = [from];
    while (stack.length) {
      const x = stack.pop();
      if (x === to) return true;
      for (const y of succ.get(x) || []) if (!seen.has(y)) { seen.add(y); stack.push(y); }
    }
    return false;
  };
  const uses = new Map();
  const key = (w) => `${w.n}:${w.ch}`;
  for (const id of live) {
    L.nodes[id].ins.forEach((s, ch) => {
      if (!s || !s.w) return;
      const k = key(s.w);
      if (!uses.has(k)) uses.set(k, []);
      uses.get(k).push({ node: id, ch, back: !!s.back, loop: s.back === "loop", seeds: s.seeds || null });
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
      for (const u of list) edges.push({ from: [n, ch], to: [u.node, u.ch], seeds: prod.seeds ? [...prod.seeds] : [prod.value ?? 1], back: u.back });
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
        // Every later copy will come through this machine, so none of their
        // machines may lead back to it -- except across an iteration: a
        // loop's entry Merge takes its control for the NEXT iteration.
        const later = list.slice(i + 1).filter(v => !v.loop).map(v => v.node);
        if (pch !== undefined && !used({ n: u.node, ch: pch }) && nextNode !== u.node && !later.some(v => v === u.node || reaches(v, u.node))) {
          pool.push({ w: { n: u.node, ch: pch }, carried: src.carried || !!u.seeds });
          for (const v of later) succ.get(u.node).add(v);
        } else {
          // The copier: Max(x, lowest), exact for every value; or, where the
          // contract allows (domain.js: no reciprocal can see -0), Shear(x,
          // 0), whose second output is x + 0 -- +0 for a -0.
          const fk = copier?.(src.w) === "shear" ? L.gate("shear", [null, 0], "fork") : L.gate("max", [null, ops.NEG_HUGE], "fork");
          // A copy made inside one module belongs to it.
          if (L.nodes[src.w.n].mod !== undefined && L.nodes[src.w.n].mod === cons.mod) fk.mod = cons.mod;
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

// The value graph before copies are made: the Lowerer and its live set.
// Each value may have many uses here, which is what pattern matching wants.
export function liveFrom(L) {
  const live = new Set(), stack = [...L.roots];
  while (stack.length) {
    const id = stack.pop();
    if (live.has(id)) continue;
    live.add(id);
    for (const sl of L.nodes[id].ins) if (sl && sl.w) stack.push(sl.w.n);
  }
  return live;
}

export function valueGraph(T, prog) {
  const L = new Lowerer(T, prog);
  const io = L.program();
  const live = finalize(L, io);
  return { L, io, live };
}

export function lower(T, prog, opts = {}) {
  const { L, io, live: live0 } = valueGraph(T, prog);
  let live = live0;
  if (opts.rewrite) { opts.rewrite(L, io, live); live = drained(L); }
  const order = topoOrder(L, live, opts.orderSeed || 0);
  const { edges, forks } = fanout(L, live, order, opts.copier?.(L, live));
  // Renumber densely, in creation order.
  const keep = [...live, ...forks].sort((a, b) => a - b);
  const id = new Map(keep.map((old, i) => [old, i]));
  // Modules: the instances left with two machines or more.
  const members = new Map();
  for (const old of keep) {
    const m = L.nodes[old].mod;
    if (m !== undefined && L.M.has(L.nodes[old].type)) members.set(m, (members.get(m) || 0) + 1);
  }
  const modId = new Map();
  const modules = [];
  for (const [m, n] of [...members].sort((a, b) => a[0] - b[0])) {
    if (n < 2) continue;
    modId.set(m, modules.length);
    modules.push({ id: modules.length, type: L.instances[m].type, size: n });
  }
  const nodes = keep.map(old => {
    const n = L.nodes[old];
    const consts = {};
    n.ins.forEach((s, ch) => { if (s && s.c !== undefined) consts[ch] = s.c; });
    const o = { id: id.get(old), type: n.type, consts };
    if (n.name !== undefined) o.name = n.name;
    if (n.label) o.label = n.label;
    if (n.emit !== undefined) o.emit = n.emit;
    if (n.cap !== undefined) o.cap = n.cap;
    if (modId.has(n.mod)) o.mod = modId.get(n.mod);
    if (n.loops) o.loops = n.loops;
    if (n.entryCh !== undefined) o.entryCh = n.entryCh;
    return o;
  });
  return {
    nodes,
    edges: edges.map(e => ({ from: [id.get(e.from[0]), e.from[1]], to: [id.get(e.to[0]), e.to[1]], seeds: e.seeds, ...(e.back ? { back: true } : {}) })),
    ins: io.inputs.map(n => id.get(n.id)),
    outs: io.outputs.map(n => id.get(n.id)),
    modules,
    loops: L.loops.map(l => ({ id: l.id, forever: l.forever, trips: l.trips })),
  };
}

// Machines by type, and the total -- the measure the module library will
// want to shrink.
export function census(net) {
  const by = {};
  for (const n of net.nodes) {
    if (n.type === "input" || n.type === "output" || n.type === "seed" || n.type === "fifo") continue;
    by[n.type] = (by[n.type] || 0) + 1;
  }
  const consts = net.nodes.reduce((s, n) => s + Object.keys(n.consts).length, 0);
  const machines = Object.values(by).reduce((a, b) => a + b, 0);
  // Subunits: each module counts once, each machine outside one once.
  const inMods = net.nodes.filter(n => n.mod !== undefined).length;
  const mods = {};
  for (const m of net.modules || []) mods[m.type] = (mods[m.type] || 0) + 1;
  return { machines, by, consts, subunits: (net.modules || []).length + machines - inMods, modules: mods };
}

// The reference interpreter: what a program means, run directly on the AST,
// one activation at a time. It is the oracle the compiled netlist and the
// compiled board are held to, so it shares only the arithmetic primitives
// (ops.js) with the lowering -- never its control flow. Pure.

import { CompileError } from "./parse.js";
import * as ops from "./ops.js";

const f = Math.fround;

// Scoping rules shared with the lowering: a block's declarations end with the
// block, a name may not shadow one already visible, and functions see only
// their parameters.
class Env {
  constructor(vars = new Map()) { this.vars = vars; this.scopes = [[]]; }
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

// Why a run stopped: a read found its input used up (the program would wait
// for it for ever), a pop found its queue empty (likewise), every output
// had what was asked for, or the fuel ran out (a generator never stops).
class Stop { constructor(reason) { this.reason = reason; } }

export class Interpreter {
  constructor(prog, { fuel = 1e6 } = {}) {
    this.prog = prog;
    this.fuel0 = fuel;
  }

  // Run the program over whole input streams: { name: [values] } in,
  // { outputs: { name: [values] }, reason } out. `maxOut` stops it once
  // every output holds that many values.
  runStreams(inputs, { maxOut = Infinity } = {}) {
    this.fuel = this.fuel0;
    this.stack = [];
    this.inputs = new Map(this.prog.ins.map(d => [d.name, { v: (inputs[d.name] || []).map(Math.fround), at: 0 }]));
    this.outputs = new Map(this.prog.outs.map(d => [d.name, []]));
    this.queues = new Map(this.prog.queues.map(d => [d.name, { v: [], cap: d.cap, d }]));
    this.initDevices();
    this.maxOut = maxOut;
    let reason = "done";
    try {
      const env = new Env();
      for (const s of this.prog.body) this.exec(s, env);
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      reason = e.reason;
    }
    return { outputs: Object.fromEntries(this.outputs), reason };
  }

  // One activation of an activation program: one value per input in, one
  // per output out.
  run(inputs) {
    const r = this.runStreams(Object.fromEntries(this.prog.ins.map((d, i) => [d.name, [inputs[i] ?? 0]])), { maxOut: 1 });
    return this.prog.outs.map(d => r.outputs[d.name][0]);
  }

  // How many times `while (cond) body` runs from `vars` (name -> value), or
  // null if it would read a stream, does not end within `limit`, or fails.
  // The lowering asks this of a loop whose count the program's inputs cannot
  // change (lower.js tripsOf()), for the layout's loop weights.
  loopTrips(cond, body, vars, limit = 1e6) {
    this.fuel = Infinity;
    this.stack = [];
    this.inputs = new Map(this.prog.ins.map(d => [d.name, { v: [], at: 0 }]));
    this.outputs = new Map(this.prog.outs.map(d => [d.name, []]));
    this.queues = new Map((this.prog.queues || []).map(d => [d.name, { v: [], cap: d.cap, d }]));
    this.devices = new Map();          // a read from one stops the count: not a known count
    this.maxOut = Infinity;
    const env = new Env(new Map(vars));
    let n = 0;
    try {
      while (this.test(cond, env)) {
        if (++n > limit) return null;
        this.scoped(body, env);
      }
    } catch { return null; }
    return n;
  }

  // A module instance's port, by its canonical stream name (`s.#i0`, set by
  // devices.js bindDevices()): { d, ins, got, port }, or null.
  device(stream) {
    const m = /^(.*)\.#([io])(\d+)$/.exec(stream);
    if (!m) return null;
    const dv = this.devices.get(m[1]);
    if (!dv) throw new CompileError(`'${m[1]}' was never bound to a module`);
    return { ...dv, port: Number(m[3]) };
  }
  initDevices() {
    this.devices = new Map((this.prog.devices || []).map(d => {
      if (!d.run) throw new CompileError(`the module instance '${d.name}' was never bound to the library`, d.line, d.col);
      const nIn = d.inNames.length, nOut = d.outNames.length;
      return [d.name, { d, ins: Array.from({ length: nIn }, () => []), got: new Array(nOut).fill(0) }];
    }));
  }

  burn(s) {
    if (--this.fuel < 0) throw new Stop("fuel");
  }

  exec(s, env) {
    switch (s.k) {
      case "let": env.declare(s, this.eval(s.value, env)); return;
      case "assign": env.set(s, this.eval(s.value, env)); return;
      case "emit": {
        const v = this.eval(s.value, env);
        const dv = this.device(s.stream);
        if (dv) { dv.ins[dv.port].push(Math.fround(v)); return; }
        const q = this.queues.get(s.stream);
        if (q) {
          if (q.v.length >= q.cap) throw new CompileError(`queue '${s.stream}' overflowed its ${q.cap} places`, s.line, s.col);
          q.v.push(v);
          return;
        }
        const out = this.outputs.get(s.stream);
        out.push(v);
        if ([...this.outputs.values()].every(o => o.length >= this.maxOut)) throw new Stop("enough");
        return;
      }
      case "block":
        env.push();
        try { for (const t of s.body) this.exec(t, env); } finally { env.pop(); }
        return;
      case "if": {
        const branch = this.test(s.c, env) ? s.then : s.else;
        if (branch) this.scoped(branch, env);
        return;
      }
      case "while":
        while (this.test(s.c, env)) {
          this.burn(s);
          this.scoped(s.body, env);
        }
        return;
      case "forever":
        for (;;) { this.burn(s); this.scoped(s.body, env); }
    }
    throw new CompileError(`cannot run a '${s.k}' here`, s.line, s.col);
  }

  // A branch or loop body is a scope even when it is not written as a block.
  scoped(s, env) {
    env.push();
    try { this.exec(s, env); } finally { env.pop(); }
  }

  test(e, env) {
    switch (e.k) {
      case "cmp": return ops.compare(e.op, this.eval(e.l, env), this.eval(e.r, env));
      case "logic": return e.op === "&&" ? (this.test(e.l, env) && this.test(e.r, env)) : (this.test(e.l, env) || this.test(e.r, env));
      case "unary": if (e.op === "!") return !this.test(e.e, env); break;
    }
    return ops.truthy(this.eval(e, env));
  }

  eval(e, env) {
    switch (e.k) {
      case "num": return f(e.v);
      case "var": return env.get(e);
      case "unary": return e.op === "-" ? ops.neg(this.eval(e.e, env)) : (this.test(e.e, env) ? 0 : 1);
      case "binary": return ops.BINARY[e.op](this.eval(e.l, env), this.eval(e.r, env));
      case "cmp": case "logic": return this.test(e, env) ? 1 : 0;
      case "cond": return this.test(e.c, env) ? this.eval(e.a, env) : this.eval(e.b, env);
      case "call": return this.call(e, env);
      case "read": {
        const dv = this.device(e.stream);
        if (dv) {
          // The instance's next value on that port: its netlist run on
          // everything emitted to it so far (devices.js makeRunner()).
          const out = dv.d.run(dv.ins)[dv.port];
          if (dv.got[dv.port] >= out.length) throw new Stop("device");
          return out[dv.got[dv.port]++];
        }
        const q = this.queues.get(e.stream);
        if (q) {
          if (!q.v.length) throw new Stop("empty queue");
          return q.v.shift();
        }
        const src = this.inputs.get(e.stream);
        if (src.at >= src.v.length) throw new Stop("blocked");
        return src.v[src.at++];
      }
    }
    throw new CompileError(`cannot evaluate a '${e.k}'`, e.line, e.col);
  }

  call(e, env) {
    const b = ops.BUILTINS[e.name];
    if (b) {
      if (e.args.length !== b.n) throw new CompileError(`${e.name}() takes ${b.n} argument${b.n > 1 ? "s" : ""}`, e.line, e.col);
      return b.fn(...e.args.map(a => this.eval(a, env)));
    }
    const fn = this.prog.fns.get(e.name);
    if (!fn) throw new CompileError(`unknown function '${e.name}'`, e.line, e.col);
    if (e.args.length !== fn.params.length) throw new CompileError(`${e.name}() takes ${fn.params.length} argument${fn.params.length === 1 ? "" : "s"}`, e.line, e.col);
    if (this.stack.includes(fn.name)) throw new CompileError(`'${fn.name}' calls itself: recursion cannot be compiled into a fixed board`, e.line, e.col);
    const args = e.args.map(a => this.eval(a, env));
    const fenv = new Env();
    fn.params.forEach((p, i) => fenv.declare({ name: p, line: fn.line, col: fn.col }, args[i]));
    this.stack.push(fn.name);
    try {
      for (const s of fn.body) this.exec(s, fenv);
      return this.eval(fn.ret, fenv);
    } finally { this.stack.pop(); }
  }
}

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

export class Interpreter {
  constructor(prog, { fuel = 1e6 } = {}) {
    this.prog = prog;
    this.fuel0 = fuel;
  }

  // One activation: `inputs` is one value per `in`, in declaration order.
  // Returns one value per `out`.
  run(inputs) {
    this.fuel = this.fuel0;
    this.stack = [];
    const env = new Env();
    this.prog.ins.forEach((d, i) => env.declare(d, f(inputs[i] ?? 0)));
    for (const d of this.prog.outs) env.declare(d, 0);
    for (const s of this.prog.body) this.exec(s, env);
    return this.prog.outs.map(d => env.vars.get(d.name));
  }

  exec(s, env) {
    switch (s.k) {
      case "let": env.declare(s, this.eval(s.value, env)); return;
      case "assign": env.set(s, this.eval(s.value, env)); return;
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
          if (--this.fuel < 0) throw new CompileError("the loop ran out of fuel (does it end?)", s.line, s.col);
          this.scoped(s.body, env);
        }
        return;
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

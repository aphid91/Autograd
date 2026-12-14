// The language: C-like syntax over float32 values. Pure; Node tests it.
//
//   in a, b;                 // input streams: one value per activation each
//   out sum, big;            // output streams: one value per activation each
//                            // (an output starts each activation at 0)
//   fn sq(x) { return x * x; }
//   sum = a + b;
//   let t = sq(a - b);       // also: var, int, float, bool
//   if (t > 10) big = 1; else big = 0;
//   while (t > 1) t = t / 2;
//   for (let i = 0; i < 4; i++) sum += i;
//
// Expressions: numbers, names, calls (user functions, floor, abs, min, max),
// unary - and !, * / %, + -, < <= > >=, == !=, &&, ||, c ? a : b.
// Statements: declarations, assignment (= += -= *= /= %=, ++, --), if/else,
// while, for, blocks, and `return e;` as the last statement of a function.
// There is no break or continue, no pointers, no arrays and no bitwise ops.
//
// Module instances: `use stack s;` (or `use "compare-exchange" ce;` for a
// name that is not an identifier) puts one instance of a library module in
// the program, shared by every use of it. Its ports are streams:
// `emit(s.push, x)` sends a value to an input port, `read(s.top)` takes one
// from an output port. Which ports a module has is the library's business,
// so the parser only checks that `s` is an instance (devices.js does the
// rest, once the library is known).
//
// And called like a function, when its ports line up (devices.js):
//   let y = f(a, b);          // one argument per input, its one output
//   let h = ce(a, b).hi;      // one output of several, by name
//   let (lo, hi) = ce(a, b);  // all of them (_ drops one); also (lo, hi) = ...
//   s(x);                     // for its effect on a stateful module
//
// parse(source) -> Program, or throws CompileError { msg, line, col }.

export class CompileError extends Error {
  constructor(msg, line = 0, col = 0) {
    super(line ? `line ${line}: ${msg}` : msg);
    this.msg = msg;
    this.line = line;
    this.col = col;
  }
}

const DECL = new Set(["let", "var", "int", "float", "bool"]);
const KEYWORDS = new Set([...DECL, "in", "out", "fn", "if", "else", "while", "for", "return", "void", "forever", "queue", "use"]);
// Stream operations: read(s) and pop(q) are expressions, emit(s, v) and
// push(q, v) statements. The first argument names a stream, not a variable.
const READS = new Set(["read", "pop"]), EMITS = new Set(["emit", "push"]);
const PUNCT = ["+=", "-=", "*=", "/=", "%=", "++", "--", "<=", ">=", "==", "!=", "&&", "||",
  "(", ")", "{", "}", "[", "]", ",", ";", "=", "+", "-", "*", "/", "%", "<", ">", "!", "?", ":", "."];

export function lex(src) {
  const toks = [];
  let i = 0, line = 1, col = 1;
  const adv = (n) => {
    for (let k = 0; k < n; k++) {
      if (src[i] === "\n") { line++; col = 1; } else col++;
      i++;
    }
  };
  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\r" || c === "\n") { adv(1); continue; }
    if (src.startsWith("//", i)) { while (i < src.length && src[i] !== "\n") adv(1); continue; }
    if (src.startsWith("/*", i)) {
      const l0 = line, c0 = col;
      adv(2);
      while (i < src.length && !src.startsWith("*/", i)) adv(1);
      if (i >= src.length) throw new CompileError("unterminated comment", l0, c0);
      adv(2);
      continue;
    }
    const at = { line, col };
    const num = /^(?:\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)/.exec(src.slice(i, i + 64));
    if (num) {
      toks.push({ t: "num", v: Number(num[0]), s: num[0], ...at });
      adv(num[0].length);
      continue;
    }
    // A string: only a module's name, in `use "name" x;`.
    if (c === '"') {
      const m = /^"([^"\n]*)"/.exec(src.slice(i, i + 256));
      if (!m) throw new CompileError("unterminated string", line, col);
      toks.push({ t: "str", s: m[1], ...at });
      adv(m[0].length);
      continue;
    }
    const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i, i + 256));
    if (id) {
      toks.push({ t: KEYWORDS.has(id[0]) ? id[0] : "id", s: id[0], ...at });
      adv(id[0].length);
      continue;
    }
    const p = PUNCT.find(p => src.startsWith(p, i));
    if (p) { toks.push({ t: p, s: p, ...at }); adv(p.length); continue; }
    throw new CompileError(`unexpected character '${c}'`, line, col);
  }
  toks.push({ t: "eof", s: "end of file", line, col });
  return toks;
}

export function parse(src) {
  const toks = lex(src);
  let p = 0;
  const peek = (k = 0) => toks[Math.min(p + k, toks.length - 1)];
  const at = (t) => peek().t === t;
  const next = () => toks[p++];
  const fail = (msg, tok = peek()) => { throw new CompileError(msg, tok.line, tok.col); };
  const expect = (t, what = `'${t}'`) => (at(t) ? next() : fail(`expected ${what}, found '${peek().s}'`));
  const pos = (tok) => ({ line: tok.line, col: tok.col });

  const prog = { ins: [], outs: [], queues: [], devices: [], fns: new Map(), body: [] };
  // A stream's name: a name, or an instance's port (`s.top`).
  const streamName = () => {
    const st = expect("id", "a stream name");
    if (!at(".")) return { name: st.s };
    next();
    const port = expect("id", "a port name");
    return { name: `${st.s}.${port.s}`, port: true };
  };
  const names = new Map();   // top-level declared names, for duplicate checks
  const declare = (tok, kind) => {
    if (names.has(tok.s)) fail(`'${tok.s}' is already declared`, tok);
    names.set(tok.s, kind);
  };

  // --- expressions, by precedence -----------------------------------------
  function primary() {
    const tok = peek();
    if (at("num")) { next(); return { k: "num", v: tok.v, ...pos(tok) }; }
    if (at("(")) { next(); const e = expr(); expect(")"); return e; }
    if (at("id") && READS.has(tok.s) && peek(1).t === "(") {
      next(); next();
      const st = streamName();
      expect(")");
      return { k: "read", stream: st.name, op: tok.s, ...pos(tok) };
    }
    if (at("id")) {
      next();
      if (at("(")) {
        next();
        const args = [];
        if (!at(")")) { do args.push(expr()); while (at(",") && next()); }
        expect(")");
        // A module instance's call may pick one of its outputs: ce(a, b).hi
        if (at(".")) { next(); const port = expect("id", "an output's name"); return { k: "call", name: tok.s, args, pick: port.s, ...pos(tok) }; }
        return { k: "call", name: tok.s, args, ...pos(tok) };
      }
      return { k: "var", name: tok.s, ...pos(tok) };
    }
    return fail(`expected an expression, found '${tok.s}'`);
  }
  function unary() {
    const tok = peek();
    if (at("-") || at("!") || at("+")) {
      next();
      const e = unary();
      if (tok.t === "+") return e;
      if (tok.t === "-" && e.k === "num") return { ...e, v: -e.v };
      return { k: "unary", op: tok.t, e, ...pos(tok) };
    }
    return primary();
  }
  function binary(ops, sub, kind = "binary") {
    return function () {
      let l = sub();
      while (ops.includes(peek().t)) {
        const tok = next();
        l = { k: kind, op: tok.t, l, r: sub(), ...pos(tok) };
      }
      return l;
    };
  }
  const mult = binary(["*", "/", "%"], unary);
  const addit = binary(["+", "-"], mult);
  const rel = binary(["<", "<=", ">", ">="], addit, "cmp");
  const eq = binary(["==", "!="], rel, "cmp");
  const and = binary(["&&"], eq, "logic");
  const or = binary(["||"], and, "logic");
  function expr() {
    const c = or();
    if (at("?")) {
      const tok = next();
      const a = expr();
      expect(":");
      const b = expr();
      return { k: "cond", c, a, b, ...pos(tok) };
    }
    return c;
  }

  // --- statements --------------------------------------------------------------
  function simple(endTok) {
    // A declaration, an assignment, ++/--, or emit/push, without the terminator.
    const tok = peek();
    if (at("id") && EMITS.has(tok.s) && peek(1).t === "(") {
      next(); next();
      const st = streamName();
      expect(",");
      const value = expr();
      expect(")");
      return { k: "emit", stream: st.name, op: tok.s, value, ...pos(tok) };
    }
    // let (lo, hi) = ce(a, b);  /  (lo, hi) = ce(a, b);  -- a module
    // instance's outputs, all of them (devices.js).
    const tupleAt = (k) => peek(k).t === "(" && peek(k + 1).t === "id" && [",", ")"].includes(peek(k + 2).t);
    if ((DECL.has(tok.t) && tupleAt(1)) || tupleAt(0)) {
      const decl = DECL.has(tok.t);
      if (decl) next();
      next();
      const names = [];
      do names.push(expect("id", "a name").s); while (at(",") && next());
      expect(")");
      expect("=", "'=' and a module's call");
      const value = expr();
      if (value.k !== "call") fail("only a module's call gives several values", tok);
      return { k: "tuple", decl, names, value, ...pos(tok) };
    }
    if (DECL.has(tok.t)) {
      next();
      const name = expect("id", "a name");
      expect("=", "'=' (a declaration needs a value)");
      return { k: "let", name: name.s, value: expr(), ...pos(name) };
    }
    if ((at("++") || at("--")) && peek(1).t === "id") {
      const op = next(), name = next();
      return { k: "assign", name: name.s, value: { k: "binary", op: op.t[0], l: { k: "var", name: name.s, ...pos(name) }, r: { k: "num", v: 1, ...pos(op) }, ...pos(op) }, ...pos(name) };
    }
    if (at("id")) {
      const name = next();
      const op = peek();
      if (op.t === "++" || op.t === "--") {
        next();
        return { k: "assign", name: name.s, value: { k: "binary", op: op.t[0], l: { k: "var", name: name.s, ...pos(name) }, r: { k: "num", v: 1, ...pos(op) }, ...pos(op) }, ...pos(name) };
      }
      if (["=", "+=", "-=", "*=", "/=", "%="].includes(op.t)) {
        next();
        let value = expr();
        if (op.t !== "=") value = { k: "binary", op: op.t[0], l: { k: "var", name: name.s, ...pos(name) }, r: value, ...pos(op) };
        return { k: "assign", name: name.s, value, ...pos(name) };
      }
      if (op.t === "(") {
        // Only a module instance's call does something on its own; which
        // names are instances is checked once the whole program is read.
        p--;
        const call = primary();
        if (at(".")) fail("a call on its own keeps none of its outputs", peek());
        return { k: "callstmt", call, ...pos(name) };
      }
      fail(`expected '=' after '${name.s}', found '${op.s}'`, op);
    }
    return fail(`expected a statement, found '${tok.s}'${endTok ? "" : ""}`);
  }
  function stmt(inFn) {
    const tok = peek();
    if (at("{")) return block(inFn);
    if (at(";")) { next(); return { k: "block", body: [], ...pos(tok) }; }
    if (at("if")) {
      next(); expect("(");
      const c = expr(); expect(")");
      const then = stmt(inFn);
      let els = null;
      if (at("else")) { next(); els = stmt(inFn); }
      return { k: "if", c, then, else: els, ...pos(tok) };
    }
    if (at("forever")) {
      next();
      return { k: "forever", body: stmt(inFn), ...pos(tok) };
    }
    if (at("while")) {
      next(); expect("(");
      const c = expr(); expect(")");
      return { k: "while", c, body: stmt(inFn), ...pos(tok) };
    }
    if (at("for")) {
      // for (init; cond; step) body  ==  { init; while (cond) { body; step } }
      next(); expect("(");
      const init = at(";") ? null : simple();
      expect(";");
      const c = at(";") ? { k: "num", v: 1, ...pos(peek()) } : expr();
      expect(";");
      const step = at(")") ? null : simple();
      expect(")");
      const body = stmt(inFn);
      const loopBody = { k: "block", body: step ? [body, step] : [body], ...pos(tok) };
      return { k: "block", body: [...(init ? [init] : []), { k: "while", c, body: loopBody, ...pos(tok) }], ...pos(tok) };
    }
    if (at("return")) {
      if (!inFn) fail("'return' outside a function");
      next();
      const value = expr();
      expect(";");
      return { k: "return", value, ...pos(tok) };
    }
    if (at("in") || at("out")) fail(`'${tok.s}' declarations belong at the top level`);
    if (at("fn")) fail("functions are defined at the top level");
    const s = simple();
    expect(";");
    return s;
  }
  function block(inFn) {
    const tok = expect("{");
    const body = [];
    while (!at("}")) {
      if (at("eof")) fail("missing '}'", tok);
      body.push(stmt(inFn));
    }
    next();
    return { k: "block", body, ...pos(tok) };
  }
  function fnDef() {
    const name = expect("id", "a function name");
    if (names.has(name.s)) fail(`'${name.s}' is already declared`, name);
    names.set(name.s, "fn");
    expect("(");
    const params = [];
    if (!at(")")) {
      do {
        if (DECL.has(peek().t)) next();   // an optional C-style type
        const prm = expect("id", "a parameter name");
        if (params.includes(prm.s)) fail(`parameter '${prm.s}' appears twice`, prm);
        params.push(prm.s);
      } while (at(",") && next());
    }
    expect(")");
    const body = block(true);
    const ret = body.body.findIndex(s => s.k === "return");
    if (ret < 0) fail(`function '${name.s}' has no 'return'`, name);
    if (ret !== body.body.length - 1) fail("'return' must be the last statement of the function", body.body[ret]);
    // A return nested anywhere else is refused too.
    const nested = (s) => s && (s.k === "return" ? s : s.k === "block" ? s.body.map(nested).find(Boolean)
      : s.k === "if" ? nested(s.then) || nested(s.else) : s.k === "while" ? nested(s.body) : null);
    const bad = body.body.slice(0, -1).map(nested).find(Boolean);
    if (bad) fail("'return' must be the last statement of the function", bad);
    prog.fns.set(name.s, { name: name.s, params, body: body.body.slice(0, -1), ret: body.body[ret].value, ...pos(name) });
  }

  while (!at("eof")) {
    const tok = peek();
    if (at("in") || at("out")) {
      next();
      do {
        const name = expect("id", "a name");
        declare(name, tok.t);
        (tok.t === "in" ? prog.ins : prog.outs).push({ name: name.s, ...pos(name) });
      } while (at(",") && next());
      expect(";");
      continue;
    }
    if (at("fn")) { next(); fnDef(); continue; }
    if (at("use")) {
      // use stack s, t;  -- instances of a library module, one per name
      next();
      const mod = at("str") ? next() : expect("id", "a module's name");
      do {
        const name = expect("id", "a name for the instance");
        declare(name, "device");
        prog.devices.push({ module: mod.s, name: name.s, ...pos(name) });
      } while (at(",") && next());
      expect(";");
      continue;
    }
    if (at("queue")) {
      // queue q[64];  -- a FIFO of that many places, a belt on the board
      next();
      do {
        const name = expect("id", "a queue name");
        declare(name, "queue");
        expect("[", "'[' and a size");
        const n = expect("num", "a size");
        if (!(n.v >= 1 && n.v <= 4096 && Number.isInteger(n.v))) fail("a queue holds 1 to 4096 values", n);
        expect("]");
        prog.queues.push({ name: name.s, cap: n.v, ...pos(name) });
      } while (at(",") && next());
      expect(";");
      continue;
    }
    // C style: `float name(...) {` at the top level is a function.
    if ((DECL.has(tok.t) || tok.t === "void") && peek(1).t === "id" && peek(2).t === "(") { next(); fnDef(); continue; }
    prog.body.push(stmt(false));
  }
  unreachable(prog.body);
  for (const fn of prog.fns.values()) unreachable(fn.body);
  return normalize(prog);
}

// Nothing may follow a forever loop in the same block: it would never run.
function unreachable(list) {
  list.forEach((s, i) => {
    if (s.k === "forever" && i < list.length - 1) throw new CompileError("nothing after a forever loop can run", list[i + 1].line, list[i + 1].col);
    if (s.k === "block") unreachable(s.body);
    if (s.k === "if") { if (s.then?.k === "block") unreachable(s.then.body); if (s.else?.k === "block") unreachable(s.else.body); }
    if ((s.k === "while" || s.k === "forever") && s.body.k === "block") unreachable(s.body.body);
  });
}

// --- the two kinds of program ------------------------------------------------
//
// A program that never says read, emit, push or pop is an ACTIVATION program
// (the language's first form): every activation takes one value from each
// input and gives one to each output, which starts the activation at 0. It
// is exactly this stream program, and is rewritten into it here, so the
// interpreter and the compiler both see only streams:
//
//   forever { let a = read(a); ...; let y = 0; <body>; emit(y, y); }
//
// (with no inputs it runs once instead of forever). In a STREAM program the
// in and out names are streams, used only through read and emit; the code
// at the top level runs once, and a forever loop is how it keeps going.

function hasEffects(s, fns, seen = new Set()) {
  if (!s || typeof s !== "object") return false;
  if (Array.isArray(s)) return s.some(x => hasEffects(x, fns, seen));
  if (s.k === "read" || s.k === "emit" || s.k === "forever") return true;
  if (s.k === "call" && fns.has(s.name) && !seen.has(s.name)) {
    seen.add(s.name);
    const fn = fns.get(s.name);
    if (hasEffects(fn.body, fns, seen) || hasEffects(fn.ret, fns, seen)) return true;
  }
  return Object.values(s).some(v => typeof v === "object" && hasEffects(v, fns, seen));
}

export function normalize(prog) {
  // Module calls alone (f(a, b)) leave a program an activation program:
  // only a raw emit or read on a port makes it a stream program.
  const stream = prog.queues.length > 0 || hasEffects(prog.body, prog.fns) ||
    [...prog.fns.values()].some(fn => hasEffects(fn.body, prog.fns) || hasEffects(fn.ret, prog.fns));
  prog.mode = stream ? "stream" : "activation";
  checkStreams(prog);
  if (stream) return prog;
  const at = { line: 0, col: 0 };
  const body = [
    ...prog.ins.map(d => ({ k: "let", name: d.name, value: { k: "read", stream: d.name, op: "read", ...pos0(d) }, ...pos0(d) })),
    ...prog.outs.map(d => ({ k: "let", name: d.name, value: { k: "num", v: 0, ...pos0(d) }, ...pos0(d) })),
    { k: "block", body: prog.body, ...at },
    ...prog.outs.map(d => ({ k: "emit", stream: d.name, op: "emit", value: { k: "var", name: d.name, ...pos0(d) }, ...pos0(d) })),
  ];
  const block = { k: "block", body, ...at };
  prog.body = [prog.ins.length ? { k: "forever", body: block, ...at } : block];
  return prog;
}
const pos0 = (d) => ({ line: d.line, col: d.col });

// Every read names an input or a queue, every emit an output or a queue.
function checkStreams(prog) {
  const ins = new Set(prog.ins.map(d => d.name)), outs = new Set(prog.outs.map(d => d.name));
  const qs = new Set(prog.queues.map(d => d.name));
  const devs = new Set((prog.devices || []).map(d => d.name));
  const walk = (s) => {
    if (!s || typeof s !== "object") return;
    if (Array.isArray(s)) { s.forEach(walk); return; }
    if (s.k === "callstmt" && !devs.has(s.call.name)) throw new CompileError("a call on its own does nothing: functions have no side effects", s.line, s.col);
    if (s.k === "tuple" && !devs.has(s.value.name)) throw new CompileError(`only a module instance's call gives several values, and '${s.value.name}' is not one`, s.line, s.col);
    if (s.k === "call" && s.pick !== undefined && !devs.has(s.name)) throw new CompileError(`'${s.name}(...).${s.pick}': only a module instance's call has named outputs`, s.line, s.col);
    if ((s.k === "read" || s.k === "emit") && (s.stream.includes(".") || devs.has(s.stream))) {
      // A module instance's port: that the port exists is devices.js's to say.
      const [dev] = s.stream.split(".");
      if (!devs.has(dev)) throw new CompileError(`'${dev}' is not a module instance (declare it: use <module> ${dev};)`, s.line, s.col);
      if (!s.stream.includes(".")) throw new CompileError(`'${dev}' is a module: name one of its ports, as ${dev}.port`, s.line, s.col);
      for (const v of Object.values(s)) if (typeof v === "object") walk(v);
      return;
    }
    if (s.k === "read" && !ins.has(s.stream) && !qs.has(s.stream)) {
      throw new CompileError(outs.has(s.stream) ? `'${s.stream}' is an output: it cannot be read` : `'${s.stream}' is not an input or a queue`, s.line, s.col);
    }
    if (s.k === "emit" && !outs.has(s.stream) && !qs.has(s.stream)) {
      throw new CompileError(ins.has(s.stream) ? `'${s.stream}' is an input: nothing can be emitted to it` : `'${s.stream}' is not an output or a queue`, s.line, s.col);
    }
    for (const v of Object.values(s)) if (typeof v === "object") walk(v);
  };
  walk(prog.body);
  for (const fn of prog.fns.values()) { walk(fn.body); walk(fn.ret); }
}

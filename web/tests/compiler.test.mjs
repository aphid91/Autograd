// The compiler (web/compiler/, design in web/compiler.md): source -> netlist
// -> stamp, held to the reference interpreter at both ends.
//
//   the netlist   run by the token simulator (no layout) with small, varied
//                 edge capacities, so a deadlock or a token in the wrong
//                 place shows as a stall or a wrong stream
//   the board     the stamp placed on a real Board and ticked by the real
//                 Sim, after the layout-vs-schematic check has confirmed the
//                 board's own segment and gate tables are the netlist
//
// over a corpus of hand-written programs and a fuzzer's random ones.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse, CompileError } from "../compiler/parse.js";
import { lower, census } from "../compiler/lower.js";
import { simulate } from "../compiler/tokensim.js";
import { Interpreter } from "../compiler/interp.js";
import { layout, tunnelClashes } from "../compiler/layout.js";
import { placeOnBoard, lvs, runOnBoard } from "../compiler/onboard.js";
import { compile } from "../compiler/compile.js";
import { installWebTypes } from "../webtypes.js";
import * as ops from "../compiler/ops.js";
import { lowerIn, types } from "../compiler/domain.js";

const T = installWebTypes(JSON.parse(readFileSync(new URL("../types.json", import.meta.url))));

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const CORPUS = {
  arith: `in a, b; out s, d, p, q; s = a + b; d = a - b; p = a * b; q = a / (abs(b) + 1);`,
  builtins: `in a, b; out x, y, z, w, m; x = floor(a / 3); y = abs(a - b); z = min(a, b); w = max(a, b); m = a % 3;`,
  consts: `in a; out y; y = (a + 2) * 3 - 4 / 2 + 0 * a;`,
  compare: `in a, b; out y; y = (a < b) + 2 * (a <= b) + 4 * (a > b) + 8 * (a >= b) + 16 * (a == b) + 32 * (a != b);`,
  logic: `in a, b; out y; y = (a > 0 && b > 0) + 2 * (a > 0 || b > 0) + 4 * !(a > b) + 8 * (!(a > 0) && !(b > 0)) + 16 * (!(a > 0) || b > 1);`,
  truthy: `in a; out y; if (a) y = 1; else y = 2;`,
  ternary: `in a, b; out y; y = a > b ? a - b : b - a;`,
  ifelse: `in a; out y, z; if (a > 2) { y = a * 2; z = 1; } else y = -a;`,
  nested_if: `in a, b; out y; if (a > 0) { if (b > 0) y = 1; else y = 2; } else { if (b > 0) y = 3; else y = 4; }`,
  sum_to: `in n; out s; let i = 0; s = 0; while (i < n) { s = s + i; i = i + 1; }`,
  for_loop: `in n; out s; s = 1; for (let i = 0; i < n; i++) s *= 2;`,
  nested_loops: `in n, m; out s; s = 0; for (let i = 0; i < n; i++) { for (let j = 0; j < m; j++) s += 1; }`,
  loop_in_if: `fn fact(n) { let r = 1; while (n > 1) { r *= n; n -= 1; } return r; } in a; out y; if (a >= 0) y = fact(a); else y = -1;`,
  loop_in_ternary: `fn tri(n) { let s = 0; while (n > 0) { s += n; n -= 1; } return s; } in a; out y; y = a > 0 ? tri(a) : 0;`,
  collatz: `in n; out steps; let k = n; steps = 0; while (k > 1) { if (k % 2 == 0) k = k / 2; else k = 3 * k + 1; steps++; }`,
  gcd: `in a, b; out g; let x = abs(a); let y = abs(b); while (y > 0) { let t = x % y; x = y; y = t; } g = x;`,
  const_out: `in a; out y, z; y = 7; z = a;`,
  no_input: `out y, z; y = 3 * 4; z = -1;`,
  const_loop: `in a; out y; let s = 0; for (let i = 0; i < 5; i++) s += i; y = s + a;`,
  unused_in: `in a, b; out y; y = a * 2;`,
  passthrough: `in a, b; out x, y; x = b; y = a;`,
  fns: `fn sq(x) { return x * x; } float hyp(float a, float b) { return sq(a) + sq(b); } in a, b; out y; y = hyp(a, b - 1);`,
  one_branch: `in a; out y; y = 5; if (a > 0) y = a;`,
  invariant: `in n, k; out s; s = 0; let i = 0; while (i < n) { s += k; i++; }`,
  counted_down: `in n; out y; let x = n; y = 0; while (x > 0) { x = x - 2; y = y + 1; } `,
};

const INPUTS = [-3, -1, 0, 1, 2, 3, 4, 5, 0.5, -2.5, 7, 12];

function cases(prog, r, n = 8) {
  const ins = {};
  for (const d of prog.ins) ins[d.name] = Array.from({ length: n }, () => INPUTS[Math.floor(r() * INPUTS.length)]);
  return ins;
}

function expected(prog, ins) {
  const I = new Interpreter(prog);
  const n = prog.ins.length ? ins[prog.ins[0].name].length : 1;
  const out = Object.fromEntries(prog.outs.map(d => [d.name, []]));
  for (let i = 0; i < n; i++) {
    const vals = I.run(prog.ins.map(d => ins[d.name][i]));
    prog.outs.forEach((d, j) => out[d.name].push(vals[j]));
  }
  return out;
}

function sameStreams(got, want, msg) {
  for (const k of Object.keys(want)) {
    assert.equal(got[k].length, want[k].length, `${msg}: '${k}' has ${got[k].length} values, expected ${want[k].length}`);
    want[k].forEach((v, i) => assert.ok(Object.is(Math.fround(got[k][i]), Math.fround(v)), `${msg}: '${k}'[${i}] is ${got[k][i]}, expected ${v}`));
  }
}

test("the netlist computes what the interpreter does, at any buffering", () => {
  for (const [name, src] of Object.entries(CORPUS)) {
    const prog = parse(src);
    const net = lower(T, prog);
    for (const seed of [1, 2, 3]) {
      const r = rng(seed * 101 + name.length);
      const ins = cases(prog, r);
      const res = simulate(T, net, { inputs: ins, cap: 3, rnd: r });
      assert.ok(!res.stalled, `${name}: the netlist stalled (seed ${seed})`);
      sameStreams(res.outputs, expected(prog, ins), `${name} (seed ${seed})`);
    }
    // Capacity one everywhere: the tightest buffering a belt can have.
    const ins = cases(prog, rng(9));
    const res = simulate(T, net, { inputs: ins, cap: 1 });
    assert.ok(!res.stalled, `${name}: stalled at capacity 1`);
    sameStreams(res.outputs, expected(prog, ins), `${name} (capacity 1)`);
  }
});

test("on a real board: the layout is the netlist, and it computes the same", () => {
  for (const [name, src] of Object.entries(CORPUS)) {
    const prog = parse(src);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], `${name}: layout vs schematic`);
    const ins = cases(prog, rng(name.length * 7), 5);
    const res = runOnBoard(T, net, lay, ins, { placed: P, maxTicks: 60000 });
    assert.ok(!res.stalled, `${name}: the board stalled after ${res.ticks} ticks`);
    sameStreams(res.outputs, expected(prog, ins), `${name} on the board`);
  }
});

// --- the fuzzer ---------------------------------------------------------------

function randomProgram(r) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  const ins = ["a", "b", "c"].slice(0, 1 + Math.floor(r() * 3));
  const outs = ["x", "y"].slice(0, 1 + Math.floor(r() * 2));
  let fresh = 0;
  const num = () => String(pick([0, 1, 2, 3, -1, -2, 0.5]));
  function expr(vars, d) {
    if (d <= 0 || r() < 0.25) return r() < 0.7 && vars.length ? pick(vars) : num();
    const e = () => expr(vars, d - 1);
    switch (Math.floor(r() * 11)) {
      case 0: return `(${e()} + ${e()})`;
      case 1: return `(${e()} - ${e()})`;
      case 2: return `(${e()} * ${e()})`;
      case 3: return `(${e()} / (abs(${e()}) + 1))`;
      case 4: return `(${e()} % (abs(${e()}) + 1))`;
      case 5: return `${pick(["floor", "abs"])}(${e()})`;
      case 6: return `${pick(["min", "max"])}(${e()}, ${e()})`;
      case 7: return `(${e()} ${pick(["<", "<=", ">", ">=", "==", "!="])} ${e()})`;
      case 8: return `(${cond(vars, d - 1)} ? ${e()} : ${e()})`;
      case 9: return `-(${e()})`;
      default: return `(${cond(vars, d - 1)} ${pick(["&&", "||"])} ${cond(vars, d - 1)})`;
    }
  }
  function cond(vars, d) {
    const e = () => expr(vars, Math.max(0, d - 1));
    return r() < 0.8 ? `${e()} ${pick(["<", "<=", ">", ">=", "==", "!="])} ${e()}` : `!(${e()} > ${e()})`;
  }
  function block(vars, assignable, depth, n) {
    const lines = [];
    const local = [];
    for (let i = 0; i < n; i++) {
      const k = r();
      const all = [...vars, ...local];
      if (k < 0.35 || depth <= 0) {
        if (r() < 0.4) { const v = `t${fresh++}`; lines.push(`let ${v} = ${expr(all, 3)};`); local.push(v); }
        else lines.push(`${pick([...assignable, ...local])} = ${expr(all, 3)};`);
      } else if (k < 0.7) {
        const inner = () => block(all, [...assignable, ...local], depth - 1, 1 + Math.floor(r() * 2));
        lines.push(`if (${cond(all, 2)}) { ${inner()} }${r() < 0.6 ? ` else { ${inner()} }` : ""}`);
      } else {
        // A loop that ends: a counter it does not touch, up to a small bound.
        const i = `i${fresh++}`;
        const lim = r() < 0.5 ? String(Math.floor(r() * 4)) : `(abs(floor(${pick(all)})) % 4)`;
        lines.push(`for (let ${i} = 0; ${i} < ${lim}; ${i}++) { ${block([...all, i], [...assignable, ...local], depth - 1, 1 + Math.floor(r() * 2))} }`);
      }
    }
    return lines.join(" ");
  }
  const src = `in ${ins.join(", ")}; out ${outs.join(", ")}; ${block([...ins, ...outs], [...ins, ...outs], 2, 3 + Math.floor(r() * 3))}`;
  return src;
}

test("random programs: the netlist agrees with the interpreter", () => {
  for (let seed = 0; seed < 150; seed++) {
    const r = rng(seed + 1000);
    const src = randomProgram(r);
    const prog = parse(src);
    let net;
    try { net = lower(T, prog); } catch (e) { assert.fail(`seed ${seed}: ${e.message}\n${src}`); }
    const ins = cases(prog, r, 6);
    const res = simulate(T, net, { inputs: ins, cap: 2, rnd: r });
    assert.ok(!res.stalled, `seed ${seed}: stalled\n${src}`);
    try { sameStreams(res.outputs, expected(prog, ins), `seed ${seed}`); } catch (e) { e.message += `\n${src}`; throw e; }
  }
});

test("random programs on the board", () => {
  for (let seed = 0; seed < 12; seed++) {
    const r = rng(seed + 5000);
    const src = randomProgram(r);
    const prog = parse(src);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], `seed ${seed}: layout vs schematic\n${src}`);
    const ins = cases(prog, r, 4);
    const res = runOnBoard(T, net, lay, ins, { placed: P, maxTicks: 80000 });
    assert.ok(!res.stalled, `seed ${seed}: the board stalled\n${src}`);
    try { sameStreams(res.outputs, expected(prog, ins), `seed ${seed} on the board`); } catch (e) { e.message += `\n${src}`; throw e; }
  }
});

// --- the front end ------------------------------------------------------------

test("errors name the line", () => {
  const err = (src) => { try { compile(T, src); } catch (e) { return e; } return null; };
  const cases = [
    ["in a;\nout y;\ny = a +;", 3, /expected an expression/],
    ["in a;\nout y;\ny = q;", 3, /unknown name 'q'/],
    ["in a;\nout y;\nlet a = 1;", 3, /already declared/],
    ["fn f(n) { return f(n); }\nin a; out y;\ny = f(a);", 1, /recursion/],
    ["out y;\nlet i = 0;\nwhile (i >= 0) i = i + 1;", 3, /does not end/],
    ["in a; out y;\nwhile (1 > 0) y = a;", 2, /never ends/],
    ["fn f(x) { return x; x = 1; }", 1, /last statement/],
    ["in a; out y;\ny = floor(a, a);", 2, /takes 1 argument/],
    ["in a; out y;\nf(a);", 2, /no side effects/],
    ["in a; out y; y = a $ 2;", 1, /unexpected character/],
  ];
  for (const [src, line, re] of cases) {
    const e = err(src);
    assert.ok(e instanceof CompileError, `no error for ${JSON.stringify(src)}`);
    assert.match(e.msg, re, src);
    assert.equal(e.line, line, `${src}: line`);
  }
});

test("constants fold, and an unchanged variable costs nothing", () => {
  const net = lower(T, parse(`in a; out y; let k = 2 * 3 + 1; y = a + k * 0 + (k - 7);`));
  // a + 0 is one Shear (x + 0 is not x for -0), (k - 7) == 0 is folded into it.
  assert.ok(census(net).machines <= 2, JSON.stringify(census(net)));
  const id = lower(T, parse(`in a; out y; y = a * 1;`));
  assert.equal(census(id).machines, 0);
});

test("the arithmetic is the machines' own", () => {
  // Division is a reciprocal and a multiply; 1/0 clamps; max keeps operand order.
  assert.equal(ops.div(1, 0), ops.VALUE_LIMIT);
  assert.ok(Object.is(ops.recip(-0), -ops.VALUE_LIMIT));
  assert.ok(Object.is(ops.max(-0, 0), 0));
  assert.ok(Object.is(ops.max(0, -0), -0));
  assert.ok(Object.is(ops.mul(-0, 3), -0));
  assert.equal(ops.mod(-7, 3), 2);
  assert.equal(ops.max(NaN, 1) !== ops.max(NaN, 1), true);
});

test("compile() makes a stamp the board accepts", () => {
  const out = compile(T, `in a, b; out s; s = a + b;`);
  assert.ok(out.stamp.entries.length > 0);
  assert.ok(out.stamp.w > 0 && out.stamp.h > 0);
  assert.deepEqual(out.census.by, { shear: 1 });
});

test("every example in the editor compiles and runs on the board", async () => {
  const { EXAMPLES } = await import("../compiler/examples.js");
  // Inputs that exercise each one; anything else gets a short list.
  const special = {
    "Run-length encode (stream)": { a: [5, 5, 5, 2, 7, 7, -1, 1, -1] },
    "Sort (stream, queue)": { a: [5, 3, 9, 1, -1, 2, 2, 1, -1] },
    "Find and replace (stream)": { text: [120, 97, 98, 97, 97, 98, 99, 97, 10, 98] },
    "Bits to number (stream)": { bits: [1, 0, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0, 1] },
    "Count zeros (stream)": { a: [0, 0, 1, 0, 1, 1, 0, 0, 0, 1] },
  };
  for (const ex of EXAMPLES) {
    const prog = parse(ex.text);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], ex.name);
    const ins = special[ex.name] || Object.fromEntries(prog.ins.map(d => [d.name, [3, 7, 0, 12, 1, 0, 1, 1]]));
    const I = streamExpect(prog, ins);
    for (const k of Object.keys(I.outputs)) assert.ok(I.outputs[k].length > 0, `${ex.name}: '${k}' gets nothing from these inputs`);
    const res = runOnBoard(T, net, lay, ins, { placed: P, want: counts(I.outputs), maxTicks: 200000 });
    assert.ok(!res.stalled, `${ex.name}: stalled`);
    prefixOf(res.outputs, I.outputs, ex.name);
  }
});

test("every layout benchmark program runs on the board", async () => {
  // compiler/bench.js: bigger than the examples, each with its own inputs.
  const { BENCH } = await import("../compiler/bench.js");
  for (const b of BENCH) {
    const prog = parse(b.text);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], b.name);
    const I = streamExpect(prog, b.inputs);
    for (const k of Object.keys(I.outputs)) assert.ok(I.outputs[k].length > 0, `${b.name}: '${k}' gets nothing from these inputs`);
    const res = runOnBoard(T, net, lay, b.inputs, { placed: P, want: counts(I.outputs), maxTicks: 400000 });
    assert.ok(!res.stalled, `${b.name}: stalled`);
    prefixOf(res.outputs, I.outputs, b.name);
  }
});

test("the stubs are where the player wires to them", () => {
  // Each stub is a belt on an edge of the stamp (its `side`): an input's
  // never faces out across that edge, so a belt can feed it from outside; an
  // output's faces out across it. Off the edge, outside the stamp, is free.
  const STEP = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  const sides = new Set();
  for (const [name, src] of Object.entries(CORPUS)) {
    const { stamp, pins: lay } = compile(T, src);
    const at = (x, y) => stamp.entries.find(e => e.dx === x && e.dy === y);
    const onEdge = (p) => [p.x === stamp.w - 1, p.y === stamp.h - 1, p.x === 0, p.y === 0][p.side];
    for (const p of [...lay.ins, ...lay.outs]) {
      const e = at(p.x, p.y);
      assert.ok(onEdge(p), `${name}: stub '${p.name}' is on its edge (side ${p.side})`);
      const ox = p.x + STEP[p.side][0], oy = p.y + STEP[p.side][1];
      assert.ok(ox < 0 || oy < 0 || ox >= stamp.w || oy >= stamp.h, `${name}: '${p.name}' opens off the stamp`);
      sides.add(p.side);
    }
    for (const p of lay.ins) {
      const e = at(p.x, p.y);
      assert.ok(e && e.type === "belt" && e.dir !== p.side, `${name}: input '${p.name}' is a belt not facing off the edge`);
    }
    for (const p of lay.outs) {
      const e = at(p.x, p.y);
      assert.ok(e && e.type === "belt" && e.dir === p.side, `${name}: output '${p.name}' faces off the edge`);
    }
    assert.equal(stamp.notes.length, lay.ins.length + lay.outs.length, `${name}: one label per stub`);
  }
  assert.ok(sides.size > 2, `stubs land on more than two edges over the corpus (${[...sides]})`);
});

test("no two tunnels on one line, facing the same way, overlap", async () => {
  // Factorio pairs an underground end with the nearest match, paired or not,
  // so nested or interleaved tunnels on one line would join wrongly there.
  const { EXAMPLES } = await import("../compiler/examples.js");
  const { BENCH } = await import("../compiler/bench.js");
  let tunnels = 0;
  for (const p of [...EXAMPLES, ...BENCH]) {
    const net = lower(T, parse(p.text));
    for (const seed of [0, 1]) {
      const lay = layout(T, net, { seed });
      tunnels += lay.entries.filter(e => e.type === "under" && e.exit).length;
      assert.deepEqual(tunnelClashes(lay), [], `${p.name} (seed ${seed})`);
    }
  }
  assert.ok(tunnels > 500, `the corpus tunnels (${tunnels})`);
  // The stricter rule: no weaving either way.
  const net = lower(T, parse(BENCH.find(b => b.name.startsWith("Sorting")).text));
  assert.deepEqual(tunnelClashes(layout(T, net, { tunnelRule: "axis" }), "axis"), []);
});

test("head-on tunnels: every entrance is fed straight along its axis", () => {
  const STEP = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  let entrances = 0, sideFed = 0;
  for (const [name, src] of Object.entries(CORPUS)) {
    for (const headOn of [false, true]) {
      const prog = parse(src), net = lower(T, prog);
      const lay = layout(T, net, { headOn });
      assert.deepEqual(lvs(T, net, lay, placeOnBoard(T, lay)), [], `${name} (head on: ${headOn})`);
      const at = new Map(lay.entries.map(e => [`${e.dx},${e.dy}`, e]));
      for (const e of lay.entries) {
        if (e.type !== "under" || e.exit) continue;
        const b = at.get(`${e.dx - STEP[e.dir][0]},${e.dy - STEP[e.dir][1]}`);
        const straight = b && (b.type === "belt" || (b.type === "under" && b.exit)) && b.dir === e.dir;
        if (headOn) { entrances++; assert.ok(straight, `${name}: an entrance at ${e.dx},${e.dy} is side-fed`); }
        else if (!straight) sideFed++;
      }
    }
  }
  assert.ok(entrances > 10, `only ${entrances} entrances: the check is vacuous`);
  assert.ok(sideFed > 0, "without the option nothing was side-fed, so the option was never tested");
});

// --- streams ------------------------------------------------------------------

const STREAMS = {
  count0: [`in a; out y; let c = 0; forever { let x = read(a); if (x == 1) { emit(y, c); c = 0; } else c += 1; }`, { a: [0, 0, 1, 0, 1, 1, 0, 0, 0, 1, 0] }],
  latch: [`in reset, set; out y; let s = 0; forever { if (read(reset) > 0) s = 0; if (read(set) > 0) s = 1; emit(y, s); }`, { reset: [0, 0, 0, 1, 0, 0, 1], set: [0, 1, 0, 0, 0, 1, 0] }],
  reverse4: [`in a; out y; forever { let a0 = read(a); let a1 = read(a); let a2 = read(a); let a3 = read(a); emit(y, a3); emit(y, a2); emit(y, a1); emit(y, a0); }`, { a: [1, 2, 3, 4, 5, 6, 7, 8] }],
  repeat5: [`in a; out y; forever { let x = read(a); for (let i = 0; i < 5; i++) emit(y, x); }`, { a: [3, 9] }],
  prefixed: [`in a; out y; forever { let n = read(a); let s = 0; for (let i = 0; i < n; i++) s += read(a); emit(y, s); }`, { a: [2, 5, 6, 0, 3, 1, 1, 1, 1, 7] }],
  once: [`in a; out y; emit(y, read(a) + read(a));`, { a: [4, 5, 6] }],
  generator: [`out y; let i = 0; forever { emit(y, i); i++; }`, {}],
  sum_to_end: [`in a; out y; forever { let s = 0; let x = read(a); while (x != -1) { s += x; x = read(a); } emit(y, s); }`, { a: [1, 2, 3, -1, -1, 5, -1] }],
  interleave: [`in a, b; out y; forever { emit(y, read(a)); emit(y, read(b)); }`, { a: [1, 2, 3], b: [10, 20, 30] }],
  nested: [`in a; out y; forever { let n = read(a); for (let i = 0; i < n; i++) { for (let j = 0; j < i; j++) emit(y, j); } emit(y, -1); }`, { a: [3, 0, 4] }],
  two_outs: [`in a; out lo, hi; forever { let x = read(a); if (x < 5) emit(lo, x); else { emit(hi, x); emit(hi, x * 10); } }`, { a: [1, 7, 3, 9, 9, 2] }],
  ternary_read: [`in a, b; out y; forever { let c = read(a); emit(y, c > 0 ? read(b) : -c); }`, { a: [1, -2, 3, 0, 1], b: [10, 20, 30] }],
  fn_effects: [`fn next2(dummy) { return read(a) * 10 + read(a); } in a; out y; forever emit(y, next2(0));`, { a: [1, 2, 3, 4, 5] }],
  // A constant emitted after a read must wait for it (GO follows the read),
  // or it is a Source's endless stream.
  ticker: [`in a; out y; forever { let x = read(a); emit(y, 5); }`, { a: [1, 2, 3] }],
  // A loop variable starting from a constant must start once per entry
  // (triggered by GO), or the loop runs again and again on its own.
  free_loop: [`in a; out y; forever { let s = read(a); let i = 0; while (i < 3) { s += 1; i++; } emit(y, i); }`, { a: [1, 2, 3] }],
};

// A stream program's outputs, from the interpreter.
function streamExpect(prog, ins, maxOut = Infinity) {
  return new Interpreter(prog, { fuel: 200000 }).runStreams(ins, { maxOut });
}
const counts = (outs) => Object.fromEntries(Object.entries(outs).map(([n, v]) => [n, v.length]));
const prefixOf = (got, want, msg) => {
  for (const k of Object.keys(want)) {
    assert.ok(got[k].length >= want[k].length, `${msg}: '${k}' has ${got[k].length} values, expected ${want[k].length}`);
    want[k].forEach((v, i) => assert.ok(Object.is(Math.fround(got[k][i]), Math.fround(v)), `${msg}: '${k}'[${i}] is ${got[k][i]}, expected ${v}`));
  }
};

test("stream programs: the netlist does what the interpreter does", () => {
  for (const [name, [src, ins]] of Object.entries(STREAMS)) {
    const prog = parse(src);
    assert.equal(prog.mode, "stream", name);
    const I = streamExpect(prog, ins, name === "generator" ? 12 : Infinity);
    const net = lower(T, prog);
    for (const [cap, seed] of [[1, 0], [3, 1], [3, 2]]) {
      const r = simulate(T, net, { inputs: ins, want: counts(I.outputs), cap, rnd: seed ? rng(seed) : null });
      assert.ok(!r.stalled, `${name}: stalled (cap ${cap})`);
      prefixOf(r.outputs, I.outputs, `${name} (cap ${cap})`);
    }
    // And no more than that, once the input is used up.
    if (name !== "generator") {
      const idle = simulate(T, net, { inputs: ins, untilIdle: true, maxTicks: 20000 });
      for (const k of Object.keys(I.outputs)) assert.equal(idle.outputs[k].length, I.outputs[k].length, `${name}: '${k}' made more than the program does`);
    }
  }
});

test("stream programs on the board", () => {
  for (const [name, [src, ins]] of Object.entries(STREAMS)) {
    const prog = parse(src);
    const I = streamExpect(prog, ins, name === "generator" ? 12 : Infinity);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], `${name}: layout vs schematic`);
    const res = runOnBoard(T, net, lay, ins, { placed: P, want: counts(I.outputs), maxTicks: 100000 });
    assert.ok(!res.stalled, `${name}: the board stalled after ${res.ticks} ticks`);
    prefixOf(res.outputs, I.outputs, `${name} on the board`);
  }
});

test("a queue: a sort that keeps its values on a belt", () => {
  const src = `in a; out y; queue q[16];
    forever {
      let n = 0; let x = read(a);
      while (x != -1) { push(q, x); n++; x = read(a); }
      while (n > 0) {
        let m = pop(q);
        for (let i = 1; i < n; i++) { let v = pop(q); if (v < m) { push(q, m); m = v; } else push(q, v); }
        emit(y, m); n--;
      }
      emit(y, -1);
    }`;
  const ins = { a: [5, 3, 9, 1, -1, 2, 2, 1, -1] };
  const prog = parse(src);
  const I = streamExpect(prog, ins);
  assert.deepEqual(I.outputs.y, [1, 3, 5, 9, -1, 1, 2, 2, -1]);
  const net = lower(T, prog);
  assert.ok(net.nodes.some(n => n.type === "fifo" && n.cap === 16));
  const r = simulate(T, net, { inputs: ins, want: counts(I.outputs), cap: 1 });
  assert.ok(!r.stalled);
  prefixOf(r.outputs, I.outputs, "sort");
  const lay = layout(T, net);
  const P = placeOnBoard(T, lay);
  assert.deepEqual(lvs(T, net, lay, P), [], "sort: layout vs schematic");
  const res = runOnBoard(T, net, lay, ins, { placed: P, want: counts(I.outputs), maxTicks: 100000 });
  prefixOf(res.outputs, I.outputs, "sort on the board");
});

test("a single read and a single emit are plain belts", () => {
  // No ordering machinery where the order cannot vary.
  const net = lower(T, parse(`in a; out y; forever emit(y, read(a) + 1);`));
  assert.deepEqual(census(net).by, { shear: 1 });
});

function randomStreamProgram(r) {
  const pick = (a) => a[Math.floor(r() * a.length)];
  const ins = ["a", "b"].slice(0, 1 + Math.floor(r() * 2));
  const outs = ["x", "y"].slice(0, 1 + Math.floor(r() * 2));
  let fresh = 0;
  const num = () => String(pick([0, 1, 2, -1, 3]));
  function expr(vars, d) {
    if (d <= 0 || r() < 0.3) return r() < 0.15 ? `read(${pick(ins)})` : (vars.length && r() < 0.7 ? pick(vars) : num());
    const e = () => expr(vars, d - 1);
    switch (Math.floor(r() * 6)) {
      case 0: return `(${e()} + ${e()})`;
      case 1: return `(${e()} - ${e()})`;
      case 2: return `(${e()} * ${e()})`;
      case 3: return `max(${e()}, ${e()})`;
      case 4: return `(${e()} < ${e()})`;
      default: return `(${e()} % (abs(${e()}) + 1))`;
    }
  }
  function block(vars, depth, n) {
    const lines = [], local = [];
    for (let i = 0; i < n; i++) {
      const all = [...vars, ...local], k = r();
      if (k < 0.25) { const v = `t${fresh++}`; lines.push(`let ${v} = ${expr(all, 2)};`); local.push(v); }
      else if (k < 0.5) lines.push(`emit(${pick(outs)}, ${expr(all, 2)});`);
      else if (k < 0.6 && all.length) lines.push(`${pick(all)} = ${expr(all, 2)};`);
      else if (k < 0.8 && depth > 0) lines.push(`if (${expr(all, 2)} > 0) { ${block(all, depth - 1, 1 + Math.floor(r() * 2))} }${r() < 0.5 ? ` else { ${block(all, depth - 1, 1 + Math.floor(r() * 2))} }` : ""}`);
      else if (depth > 0) {
        const i = `i${fresh++}`;
        const lim = r() < 0.5 ? String(Math.floor(r() * 3)) : `(abs(floor(${expr(all, 1)})) % 3)`;
        lines.push(`for (let ${i} = 0; ${i} < ${lim}; ${i}++) { ${block(all, depth - 1, 1 + Math.floor(r() * 2))} }`);
      } else lines.push(`emit(${pick(outs)}, ${expr(all, 1)});`);
    }
    return lines.join(" ");
  }
  const state = r() < 0.5 ? ["s"] : [];
  return `in ${ins.join(", ")}; out ${outs.join(", ")}; ${state.map(v => `let ${v} = 0;`).join(" ")} forever { let z = read(${pick(ins)}); ${block([...state, "z"], 2, 2 + Math.floor(r() * 3))} ${outs.map(o => `emit(${o}, z);`).join(" ")} }`;
}

test("random stream programs: the netlist agrees with the interpreter", () => {
  let reads = 0, dyn = 0;
  for (let seed = 0; seed < 120; seed++) {
    const r = rng(seed + 7000);
    const src = randomStreamProgram(r);
    const prog = parse(src);
    const ins = Object.fromEntries(prog.ins.map(d => [d.name, Array.from({ length: 12 }, () => INPUTS[Math.floor(r() * 8)])]));
    const I = streamExpect(prog, ins, 40);
    let net;
    try { net = lower(T, prog); } catch (e) { assert.fail(`seed ${seed}: ${e.message}\n${src}`); }
    if (net.nodes.some(n => n.label === "seq" || n.label === "if fx" || n.label === "loop fx")) dyn++;
    reads += (src.match(/read\(/g) || []).length;
    const res = simulate(T, net, { inputs: ins, want: counts(I.outputs), cap: 2, rnd: r, maxTicks: 50000 });
    assert.ok(!res.stalled, `seed ${seed}: stalled\n${src}\nwant ${JSON.stringify(I.outputs)}\ngot ${JSON.stringify(res.outputs)}`);
    try { prefixOf(res.outputs, I.outputs, `seed ${seed}`); } catch (e) { e.message += `\n${src}`; throw e; }
  }
  assert.ok(dyn > 30, `only ${dyn} programs needed the ordering gadgets: the fuzzer is too tame`);
});

test("random stream programs on the board", () => {
  for (let seed = 0; seed < 8; seed++) {
    const r = rng(seed + 9000);
    const src = randomStreamProgram(r);
    const prog = parse(src);
    const ins = Object.fromEntries(prog.ins.map(d => [d.name, Array.from({ length: 8 }, () => INPUTS[Math.floor(r() * 8)])]));
    const I = streamExpect(prog, ins, 20);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], `seed ${seed}: layout vs schematic\n${src}`);
    const res = runOnBoard(T, net, lay, ins, { placed: P, want: counts(I.outputs), maxTicks: 150000 });
    assert.ok(!res.stalled, `seed ${seed}: the board stalled\n${src}`);
    try { prefixOf(res.outputs, I.outputs, `seed ${seed} on the board`); } catch (e) { e.message += `\n${src}`; throw e; }
  }
});

// --- modules --------------------------------------------------------------------

test("the lowering's idioms are modules, and each module type is a layer", async () => {
  const { layerName } = await import("../compiler/modules.js");
  const out = compile(T, CORPUS.gcd);
  assert.ok(out.census.subunits < out.census.machines, "modules group machines");
  assert.ok(out.census.modules.abs >= 2 && out.census.modules.mod >= 1 && out.census.modules["loop variable"] >= 2, JSON.stringify(out.census.modules));
  for (const m of out.net.modules) {
    assert.ok(m.size >= 2, "a module has two machines or more");
    assert.equal(out.net.nodes.filter(n => n.mod === m.id).filter(n => !["input", "output", "seed", "fifo"].includes(n.type)).length, m.size);
  }
  const names = new Set(out.stamp.entries.filter(e => e.layerRef).map(e => e.layerRef.name));
  for (const t of Object.keys(out.census.modules)) assert.ok(names.has(layerName(t)), `a layer for ${t}`);
  // A machine and its docked constants share their module's layer.
  const mods = out.stamp.entries.filter(e => e.type !== "belt" && e.type !== "under" && e.layerRef);
  assert.ok(mods.length > 0);
});

test("the search: smallest circuits, and a rewrite that uses them", async () => {
  const { buildTable, measure, vectors, key, evalBody } = await import("../compiler/search.js");
  const { rewriter } = await import("../compiler/modules.js");
  const { valueGraph } = await import("../compiler/lower.js");
  const table = buildTable({ gates: 1 });
  const V = vectors(false);
  // A wire is free; one Floor is the smallest floor.
  assert.equal(table.get(key(V.xs)).cost, 0);
  const fl = Float32Array.from(V.xs, ops.floor);
  assert.equal(table.get(key(fl)).cost, 1);
  // -(-a), floor(floor(b)) and max(a, a) are each smaller than written.
  const src = `in a, b; out y; y = -(-a) + floor(floor(b)) + max(a, a);`;
  const prog = parse(src);
  const found = measure([{ ...valueGraph(T, prog), name: "t" }], table);
  assert.ok(found.reduce((s, f) => s + f.saved, 0) >= 4, JSON.stringify(found.map(f => [f.uses, f.saved])));
  const plain = lower(T, prog), simple = lower(T, prog, { rewrite: rewriter(table) });
  assert.ok(census(simple).machines < census(plain).machines - 3, `${census(plain).machines} -> ${census(simple).machines}`);
  const ins = { a: [1, -0, 2.5, -3, NaN, 3e38], b: [0.5, -1.5, 7, 0, -0, 1] };
  const r = simulate(T, simple, { inputs: ins });
  sameStreams(r.outputs, expected(prog, ins), "rewritten");
  // Rewriting never changes what a program computes: the whole corpus.
  for (const [name, s2] of Object.entries(CORPUS)) {
    const p2 = parse(s2);
    const net = lower(T, p2, { rewrite: rewriter(table) });
    const ins2 = cases(p2, rng(3), 6);
    const res = simulate(T, net, { inputs: ins2, cap: 2, rnd: rng(4) });
    assert.ok(!res.stalled, name);
    sameStreams(res.outputs, expected(p2, ins2), `${name} rewritten`);
  }
});

// --- the integer and boolean modes (domain.js) ---------------------------------

// The same output under a contract: int, -0 is 0; bool, only the sign class.
const sameIn = (mode, a, b) => (mode === "bool" ? (a > 0) === (b > 0) : mode === "int" ? (Object.is(a, -0) ? 0 : a) === (Object.is(b, -0) ? 0 : b) || (Number.isNaN(a) && Number.isNaN(b)) : Object.is(Math.fround(a), Math.fround(b)));
function sameStreamsIn(mode, got, want, msg) {
  for (const k of Object.keys(want)) {
    assert.equal(got[k].length, want[k].length, `${msg}: '${k}' has ${got[k].length} values, expected ${want[k].length}`);
    want[k].forEach((v, i) => assert.ok(sameIn(mode, got[k][i], v), `${msg}: '${k}'[${i}] is ${got[k][i]}, expected ${v} (${mode})`));
  }
}

test("the integer and boolean modes: smaller, and right under their contracts", async () => {
  const { BENCH } = await import("../compiler/bench.js");
  let floatM = 0, boolM = 0;
  for (const b of BENCH) {
    const prog = parse(b.text);
    const I = new Interpreter(prog, { fuel: 200000 }).runStreams(b.inputs);
    const want = Object.fromEntries(Object.entries(I.outputs).map(([k, v]) => [k, v.length]));
    for (const mode of b.modes || []) {
      const net = lowerIn(T, prog, mode);
      const res = simulate(T, net, { inputs: b.inputs, cap: 1, want, untilIdle: true });
      sameStreamsIn(mode, res.outputs, I.outputs, `${b.name} (${mode})`);
      if (mode === "bool") { boolM += census(net).machines; floatM += census(lower(T, prog)).machines; }
    }
  }
  // The logic programs: well under half the machines.
  assert.ok(boolM < floatM * 0.5, `bool mode: ${boolM} machines against ${floatM}`);
  // On the board, through layout and LVS: a full adder in bool mode, primes in int.
  for (const [name, mode] of [["Full adder (bool)", "bool"], ["Primes (stream)", "int"]]) {
    const b = BENCH.find(x => x.name === name), prog = parse(b.text);
    const net = lowerIn(T, prog, mode), lay = layout(T, net), P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], name);
    const I = new Interpreter(prog, { fuel: 200000 }).runStreams(b.inputs);
    const res = runOnBoard(T, net, lay, b.inputs, { placed: P, want: counts(I.outputs), maxTicks: 400000 });
    assert.ok(!res.stalled, `${name}: stalled`);
    for (const k of Object.keys(I.outputs)) I.outputs[k].forEach((v, i) => assert.ok(sameIn(mode, res.outputs[k][i], v), `${name} on the board: '${k}'[${i}] ${res.outputs[k][i]} vs ${v}`));
  }
});

test("a mode's rewrite is tested at the program's own constants", () => {
  // "o == 6" is true on every test vector that does not hold a 6: confirming
  // on vectors alone once rewrote the Calculator's dispatch to "always".
  const prog = parse(`in o; out y; y = o == 6 ? 10 : 20; `);
  const net = lowerIn(T, prog, "int");
  const ins = { o: [5, 6, 7, 6, 0] };
  const res = simulate(T, net, { inputs: ins, cap: 1 });
  sameStreamsIn("int", res.outputs, expected(prog, ins), "o == 6");
});

test("types: integer arithmetic stays int, a division makes real, a floor int again", () => {
  const prog = parse(`in a, b; out x, y, z; x = a + b * 3; y = a / 2; z = floor(a / 2);`);
  const { valueGraph } = { valueGraph: null };
  return import("../compiler/lower.js").then(({ valueGraph }) => {
    const { L, io, live } = valueGraph(T, prog);
    const ty = types(L, live, "int");
    const at = (name) => { const o = io.outputs.find(n => n.name === name); const sl = o.ins[0]; return ty.get(`${sl.w.n}:${sl.w.ch}`); };
    assert.equal(at("x"), "int");
    assert.equal(at("y"), "real");
    assert.equal(at("z"), "int");
    assert.equal(types(L, live, "bool").get(`${io.inputs[0].id}:0`), "bool");
  });
});

test("random programs in the integer and boolean modes agree with the interpreter", () => {
  const INTS = [-3, -1, 0, 1, 2, 3, 4, 5, 7, 12];
  for (let seed = 0; seed < 60; seed++) {
    const r = rng(seed + 7000);
    const src = randomProgram(r);
    const prog = parse(src);
    for (const mode of ["int", "bool"]) {
      const vals = mode === "bool" ? [0, 1] : INTS;
      const ins = {};
      for (const d of prog.ins) ins[d.name] = Array.from({ length: 6 }, () => vals[Math.floor(r() * vals.length)]);
      const net = lowerIn(T, prog, mode);
      const res = simulate(T, net, { inputs: ins, cap: 2, rnd: r });
      assert.ok(!res.stalled, `seed ${seed} (${mode}): stalled\n${src}`);
      try { sameStreamsIn(mode, res.outputs, expected(prog, ins), `seed ${seed} (${mode})`); } catch (e) { e.message += `\n${src}`; throw e; }
    }
  }
});

// --- the module library (library.js) --------------------------------------------

test("module layouts go to the board and back, turned and mirrored, and are used as blocks", async () => {
  const L = await import("../compiler/library.js");
  const { rotated, mirrored } = await import("../stamp.js");
  const { BENCH } = await import("../compiler/bench.js");
  for (const name of ["Primes (stream)", "4-bit compare (bool)", "Calculator (stream)"]) {
    const b = BENCH.find(x => x.name === name), prog = parse(b.text), net = lower(T, prog);
    const lib = new Map();
    for (const inst of L.instances(net)) {
      if (lib.has(inst.sig)) continue;
      const entry = L.layoutModule(T, net, inst);
      for (const [how, f] of [["turned", s => rotated(T, s, true)], ["mirrored", s => mirrored(T, s)]]) {
        const r = L.captureEntry(T, net, inst, f(L.entryStamp(T, entry)));
        assert.equal(r.error, undefined, `${name}: ${inst.type} ${how}: ${r.error}`);
        lib.set(inst.sig, r.entry);
      }
    }
    assert.ok(lib.size > 0, `${name} has modules`);
    // The whole program with every module a captured block: LVS, and the
    // interpreter's answers on the board.
    const lay = layout(T, net, { library: lib });
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], `${name} as blocks`);
    assert.deepEqual(tunnelClashes(lay), [], `${name} as blocks: tunnels`);
    const I = new Interpreter(prog, { fuel: 200000 }).runStreams(b.inputs);
    const res = runOnBoard(T, net, lay, b.inputs, { placed: P, want: counts(I.outputs), maxTicks: 400000 });
    assert.ok(!res.stalled, `${name} as blocks: stalled`);
    prefixOf(res.outputs, I.outputs, `${name} as blocks`);
  }
});

test("a module layout that does not do what the module does is refused", async () => {
  const L = await import("../compiler/library.js");
  const net = lower(T, parse(`in a, b; out x, y; x = min(a, b) * 3; y = abs(a - b);`));
  const inst = L.instances(net).find(i => i.type === "min");
  const st = L.entryStamp(T, L.layoutModule(T, net, inst));
  assert.equal(L.captureEntry(T, net, inst, st).error, undefined, "the untouched stamp is accepted");
  // A machine turned half round.
  const m = st.entries.findIndex(e => e.type === "max");
  const turned = { ...st, entries: st.entries.map((e, i) => (i === m ? { ...e, dir: (e.dir + 2) % 4 } : e)) };
  assert.ok(L.captureEntry(T, net, inst, turned).error, "a turned machine");
  // A docked constant with another value.
  const k = st.entries.findIndex(e => e.type === "source");
  if (k >= 0) {
    const off = { ...st, entries: st.entries.map((e, i) => (i === k ? { ...e, emit: 5 } : e)) };
    assert.ok(L.captureEntry(T, net, inst, off).error, "a constant changed");
  }
  // A port's label missing.
  assert.match(L.captureEntry(T, net, inst, { ...st, notes: st.notes.slice(1) }).error, /no label/);
});

test("the module library exports and imports, and a bad entry costs only itself", async () => {
  const L = await import("../compiler/library.js");
  const net = lower(T, parse(CORPUS.gcd));
  const lib = new Map();
  assert.ok(L.fillLibrary(T, net, lib) > 0);
  const back = L.importLibrary(L.exportLibrary(lib));
  assert.deepEqual([...back.keys()], [...lib.keys()]);
  assert.deepEqual(back.get([...lib.keys()][0]), lib.get([...lib.keys()][0]));
  const j = JSON.parse(L.exportLibrary(lib));
  j.entries.push({ sig: 3 }, null, { sig: "x", ents: "no" });
  assert.equal(L.importLibrary(JSON.stringify(j)).size, lib.size);
});

test("every program compiles with its modules as blocks", async () => {
  const { EXAMPLES } = await import("../compiler/examples.js");
  const { BENCH } = await import("../compiler/bench.js");
  for (const p of [...EXAMPLES, ...BENCH]) {
    const out = compile(T, p.text, { blocks: true });
    const net = out.lay.net;
    assert.deepEqual(lvs(T, net, out.lay, placeOnBoard(T, out.lay)), [], p.name);
  }
});

// --- dense placement, copy orders, functional modules ------------------------------

const NEG_LOWEST = -3.4028234663852886e38;
// fork(a); mac(b, -1, a) = a - b; swap(a - b, a, b): min on out 1, max on out 2.
const CE_NET = { nodes: [
  { id: 0, type: "max", consts: { 1: NEG_LOWEST }, label: "fork" }, { id: 1, type: "mac", consts: { 1: -1 } }, { id: 2, type: "swap", consts: {} },
  { id: 3, type: "input", consts: {}, index: 0, name: "a" }, { id: 4, type: "input", consts: {}, index: 1, name: "b" },
  { id: 5, type: "output", consts: {}, index: 0, name: "lo" }, { id: 6, type: "output", consts: {}, index: 1, name: "hi" }],
  edges: [{ from: [3, 0], to: [0, 0], seeds: [] }, { from: [0, 0], to: [1, 2], seeds: [] }, { from: [0, 1], to: [2, 1], seeds: [] },
    { from: [4, 0], to: [1, 0], seeds: [] }, { from: [1, 0], to: [2, 2], seeds: [] }, { from: [1, 2], to: [2, 0], seeds: [] },
    { from: [2, 1], to: [5, 0], seeds: [] }, { from: [2, 2], to: [6, 0], seeds: [] }],
  ins: [3, 4], outs: [5, 6], modules: [] };

async function ceModule() {
  const { denseLayout } = await import("../compiler/dense.js");
  const { makeStamp } = await import("../stamp.js");
  const ML = await import("../compiler/modlib.js");
  const d = denseLayout(T, CE_NET, { pins: true });
  const stamp = makeStamp(T, d.entries.map(({ node, constFor, edge, ...e }) => e)).stamp;
  const ports = ML.openPorts(T, stamp);
  const pick = (kind, type, ch) => ports.find(p => p.kind === kind && p.type === type && p.ch === ch).id;
  const r = ML.moduleFromStamp(T, stamp, { name: "compare-exchange",
    inputs: [{ port: pick("in", "max", 0), name: "a" }, { port: pick("in", "mac", 0), name: "b" }],
    outputs: [{ port: pick("out", "swap", 1), name: "lo" }, { port: pick("out", "swap", 2), name: "hi" }] });
  assert.equal(r.error, undefined, r.error);
  return { stamp, ports, mod: r.module };
}

test("the dense placer: small programs come out tighter, and right on the board", async () => {
  const { denseLayout } = await import("../compiler/dense.js");
  const { layoutScore } = await import("../compiler/layout.js");
  for (const src of [CORPUS.arith.replace("q = a / (abs(b) + 1);", "").replace(", q;", ";"), `in a, b; out s, p; s = a + b; p = a * b;`, `in a; out y; y = min(max(a, 0), 9);`]) {
    const prog = parse(src), net = lower(T, prog);
    const d = denseLayout(T, net, { restarts: 3 });
    assert.ok(d, src);
    const P = placeOnBoard(T, d);
    assert.deepEqual(lvs(T, net, d, P), [], src);
    assert.deepEqual(tunnelClashes(d), [], src);
    assert.ok(layoutScore(d) < layoutScore(layout(T, net)), `${src}: dense ${layoutScore(d)}`);
    const ins = cases(prog, rng(7), 5);
    const res = runOnBoard(T, net, d, ins, { placed: P, maxTicks: 40000 });
    sameStreams(res.outputs, expected(prog, ins), `dense: ${src}`);
  }
});

test("every copy order is the same program, and the best saves forks", () => {
  let saved = 0;
  for (const [name, src] of Object.entries(CORPUS)) {
    const prog = parse(src), base = census(lower(T, prog)).machines;
    for (const seed of [1, 2, 3, 4, 5]) {
      const net = lower(T, prog, { orderSeed: seed });
      const ins = cases(prog, rng(seed), 6);
      const res = simulate(T, net, { inputs: ins, cap: 1 });
      assert.ok(!res.stalled, `${name} (order ${seed}): stalled`);
      sameStreams(res.outputs, expected(prog, ins), `${name} (order ${seed})`);
      saved = Math.max(saved, base - census(net).machines);
    }
  }
  assert.ok(saved > 0, "some order saves a fork");
});

test("compile keeps the best layout it tried, and caches what it computed", async () => {
  const cache = new Map();
  const src = `in a, b; out s, p; s = a + b; p = a * b;`;
  const o = { orders: 4, denseMax: 8, denseRestarts: 2, blocks: true, cache };
  const first = compile(T, src, o);
  assert.ok(first.cacheAdds.length > 0, "the first compile computes");
  const again = compile(T, src, o);
  assert.equal(again.cacheAdds.length, 0, "the second is all cache");
  const P = placeOnBoard(T, again.lay);
  assert.deepEqual(lvs(T, again.lay.net || again.net, again.lay, P), []);
  const { layoutScore } = await import("../compiler/layout.js");
  assert.ok(layoutScore(again.lay) <= layoutScore(compile(T, src, {}).lay));
});

test("a module made from a stamp replaces every piece computing what it computes", async () => {
  const { BENCH } = await import("../compiler/bench.js");
  const { mod } = await ceModule();
  const b = BENCH.find(x => x.name.startsWith("Sorting")), prog = parse(b.text);
  const I = new Interpreter(prog).runStreams(b.inputs);
  // Float: the Swap version differs from min/max on -0 ties, so nothing.
  const f = compile(T, b.text, { modules: [mod] });
  assert.equal(f.net.modules.filter(m => m.type === "compare-exchange").length, 0, "no match bit for bit");
  // Integers: every comparator, the module's own layout, right on the board.
  const out = compile(T, b.text, { domain: "int", modules: [mod], blocks: true, cache: new Map() });
  assert.equal(out.net.modules.filter(m => m.type === "compare-exchange").length, 19);
  assert.ok(out.census.machines < compile(T, b.text, { domain: "int" }).census.machines);
  const net = out.lay.net || out.net, P = placeOnBoard(T, out.lay);
  assert.deepEqual(lvs(T, net, out.lay, P), []);
  const res = runOnBoard(T, net, out.lay, b.inputs, { placed: P, want: counts(I.outputs), maxTicks: 200000 });
  assert.ok(!res.stalled);
  for (const k of Object.keys(I.outputs)) I.outputs[k].forEach((v, i) => assert.ok(sameIn("int", res.outputs[k][i], v), `${k}[${i}]`));
  assert.ok(out.stamp.entries.some(e => e.layerRef?.name === "compare-exchange"), "on a layer of its name");
});

test("a stamp that cannot be a module is refused, with a reason", async () => {
  const ML = await import("../compiler/modlib.js");
  const { stamp, ports } = await ceModule();
  const outs = [{ port: ports.find(p => p.kind === "out").id, name: "y" }];
  // An open input left out.
  assert.match(ML.moduleFromStamp(T, stamp, { name: "x", inputs: [], outputs: outs }).error, /every open input/);
  // Seeds on its runs are not refused: they make it an exact module.
  const seeded = { ...stamp, entries: stamp.entries.map(e => (e.type === "belt" ? { ...e, seed: 1 } : e)) };
  const sm = ML.moduleFromStamp(T, seeded, { name: "x", inputs: ports.filter(p => p.kind === "in").map(p => ({ port: p.id, name: "i" })), outputs: outs });
  assert.ok(!sm.error && sm.module.exact, sm.error);
  // A machine that does not always fire is not refused: it makes an exact module.
  const m = { entries: [{ type: "merge", dx: 0, dy: 0, dir: 0, flip: false, exit: false, partner: null, emit: null, seed: null }], w: 2, h: 1, notes: [] };
  const mp = ML.openPorts(T, m);
  const mm = ML.moduleFromStamp(T, m, { name: "x", inputs: mp.filter(p => p.kind === "in").map(p => ({ port: p.id, name: "i" })), outputs: [{ port: mp.find(p => p.kind === "out").id, name: "o" }] });
  assert.ok(!mm.error && mm.module.exact, mm.error);
  // No name.
  assert.match(ML.moduleFromStamp(T, stamp, { name: " ", inputs: [], outputs: outs }).error, /name/);
});

test("modules mined from the corpus keep every program's answers", async () => {
  const ML = await import("../compiler/modlib.js");
  const { EXAMPLES } = await import("../compiler/examples.js");
  const { BENCH } = await import("../compiler/bench.js");
  const mods = ML.mine(T, [...EXAMPLES, ...BENCH], { maxSize: 4, minUses: 4 });
  assert.ok(mods.length >= 10, `mined ${mods.length}`);
  for (const m of mods) assert.ok(m.mined.uses >= 4 && m.name.includes("→"));
  for (const [name, src] of Object.entries(CORPUS).slice(0, 12)) {
    const prog = parse(src);
    const out = compile(T, src, { modules: mods.slice(0, 8), blocks: true, cache: new Map() });
    const net = out.lay.net || out.net;
    assert.deepEqual(lvs(T, net, out.lay, placeOnBoard(T, out.lay)), [], name);
    const ins = cases(prog, rng(3), 5);
    const res = runOnBoard(T, net, out.lay, ins, { maxTicks: 60000 });
    sameStreams(res.outputs, expected(prog, ins), `${name} with mined modules`);
  }
});

test("a copy fork keeps its input's type", async () => {
  const { valueGraph } = await import("../compiler/lower.js");
  const net = lower(T, parse(`in a; out x, y; x = a + 1; y = a * 2;`));
  const fork = net.nodes.find(n => n.label === "fork");
  if (!fork) return;     // chained through a pass-through: nothing to see
  const { L, live } = valueGraph(T, parse(`in a; out x; x = max(a, -340282346638528860000000000000000000000) + 1;`));
  const ty = types(L, live, "int");
  const out = [...live].map(id => L.nodes[id]).find(n => n.type === "output");
  assert.equal(ty.get(`${out.ins[0].w.n}:${out.ins[0].w.ch}`), "int");
});

test("runs take the layer of what made their value", async () => {
  const { machineInfo } = await import("../compiler/lower.js");
  const M = machineInfo(T);
  for (const src of [CORPUS.gcd, CORPUS.collatz, CORPUS.builtins]) {
    for (const blocks of [false, true]) {
      const out = compile(T, src, { blocks, cache: new Map() });
      const net = out.lay.net || out.net, by = new Map(net.nodes.map(n => [n.id, n]));
      const layerOf = (id) => (by.get(id)?.mod !== undefined ? net.modules[by.get(id).mod].type : undefined);
      let checked = 0;
      out.lay.entries.forEach((e, i) => {
        if (!e.edge) return;
        const s = by.get(e.edge.from[0]);
        const passes = Object.values(M.get(s.type)?.pass || {}).includes(e.edge.from[1]);
        // A computed output (not a copy, not a pass-through): its maker's layer.
        if (s.label === "fork" || passes || s.type === "input" || s.type === "seed") return;
        assert.equal(out.stamp.entries[i].layerRef?.name, layerOf(s.id), `${src.slice(0, 30)}: a run out of ${s.type} #${s.id}`);
        checked++;
      });
      assert.ok(checked > 10, "runs checked");
      // A fork sits on the layer of the value it copies, and so do its runs.
      out.lay.entries.forEach((e, i) => {
        if (e.node === undefined || by.get(e.node).label !== "fork") return;
        const feed = net.edges.find(q => q.to[0] === e.node && q.to[1] === 0);
        const f = by.get(feed.from[0]);
        if (f.label === "fork" || Object.values(M.get(f.type)?.pass || {}).includes(feed.from[1]) || f.type === "input") return;
        assert.equal(out.stamp.entries[i].layerRef?.name, layerOf(f.id), "a fork copies its maker's layer");
      });
    }
  }
});

// A stamp holding state (a Route, a Merge, a seed) becomes an *exact*
// module: it stands in only where a piece is wired exactly like it.
async function exactFrom(net, inst, name = "mine") {
  const L = await import("../compiler/library.js"), ML = await import("../compiler/modlib.js");
  const stamp = L.entryStamp(T, L.layoutModule(T, net, inst, { tries: 1 }));
  const ports = ML.openPorts(T, stamp);
  const r = ML.moduleFromStamp(T, stamp, { name,
    inputs: ports.filter(p => p.kind === "in").map(p => ({ port: p.id, name: `i${p.id}` })),
    outputs: ports.filter(p => p.kind === "out").map(p => ({ port: p.id, name: `o${p.id}` })) });
  assert.ok(!r.error, r.error);
  return { stamp, ports, mod: r.module };
}

test("a stamp with state becomes an exact module, used where a piece is wired alike", async () => {
  const L = await import("../compiler/library.js"), ML = await import("../compiler/modlib.js");
  const { EXAMPLES } = await import("../compiler/examples.js");
  const src = EXAMPLES.find(e => e.name.startsWith("Reverse fours")).text;
  const net = lower(T, parse(src));
  const turns = L.instances(net).filter(i => i.type === "in turn");
  assert.ok(turns.length >= 2);
  const { mod } = await exactFrom(net, turns[0]);
  assert.ok(mod.exact, "merges and seeded rings: exact");
  // It matches its own instance, and the entry is the instance's.
  const e = ML.exactEntryFor(mod, L.subnet(net, turns[0]), turns[0]);
  assert.ok(e);
  assert.equal(e.sig, turns[0].sig);
  // Not one with other seeds: change a token and nothing matches.
  const other = { ...mod, net: { ...mod.net, edges: mod.net.edges.map(x => (x.seeds.length ? { ...x, seeds: x.seeds.map(v => v + 7) } : x)) } };
  assert.equal(ML.exactEntryFor(other, L.subnet(net, turns[0]), turns[0]), null, "seeds are part of the wiring");
  // Not one with another constant.
  const ci = mod.net.nodes.findIndex(n => Object.keys(n.consts).length);
  if (ci >= 0) {
    const nodes = mod.net.nodes.map((n, i) => (i === ci ? { ...n, consts: Object.fromEntries(Object.entries(n.consts).map(([k, v]) => [k, v + 3])) } : n));
    assert.equal(ML.exactEntryFor({ ...mod, net: { ...mod.net, nodes } }, L.subnet(net, turns[0]), turns[0]), null, "constants too");
  }
  // Compiled with it -- blocks on or off -- the board does what the program says.
  for (const blocks of [false, true]) {
    const out = compile(T, src, { modules: [mod], blocks });
    assert.deepEqual(lvs(T, out.lay.net, out.lay, placeOnBoard(T, out.lay)), [], `blocks ${blocks}`);
  }
  // Never rewritten in as a functional module.
  const out = compile(T, src, { modules: [mod] });
  assert.equal(out.net.modules.filter(m => m.type === mod.name).length, 0);
});

test("an exact module's own token: a seeded run fed by nothing", async () => {
  const L = await import("../compiler/library.js"), ML = await import("../compiler/modlib.js");
  // One Merge in a module: lanes from outside, its control a seed of -1.
  const net = { nodes: [
    { id: 0, type: "merge", consts: {}, mod: 0 }, { id: 1, type: "seed", consts: {}, value: -1 },
    { id: 2, type: "input", consts: {}, index: 0, name: "a" }, { id: 3, type: "input", consts: {}, index: 1, name: "b" },
    { id: 4, type: "output", consts: {}, index: 0, name: "y" }],
  edges: [{ from: [2, 0], to: [0, 0], seeds: [] }, { from: [3, 0], to: [0, 1], seeds: [] },
    { from: [1, 0], to: [0, 2], seeds: [-1] }, { from: [0, 0], to: [4, 0], seeds: [] }],
  ins: [2, 3], outs: [4], modules: [{ id: 0, type: "pick" }] };
  const [inst] = L.instances(net);
  assert.equal(inst.seeds.length, 1);
  const { ports, mod } = await exactFrom(net, inst);
  const sp = ports.filter(p => p.kind === "seed");
  assert.equal(sp.length, 1, "the seed's run is the module's own");
  assert.deepEqual(sp[0].seeds, [-1]);
  assert.ok(mod.net.nodes.some(n => n.type === "seed"));
  assert.ok(ML.exactEntryFor(mod, L.subnet(net, inst), inst));
  const flipped = { ...net, edges: net.edges.map(e => (e.seeds.length ? { ...e, seeds: [1] } : e)) };
  const [inst2] = L.instances(flipped);
  assert.equal(ML.exactEntryFor(mod, L.subnet(flipped, inst2), inst2), null, "another token, another module");
  const lay = layout(T, net, { library: new Map([[inst.sig, ML.exactEntryFor(mod, L.subnet(net, inst), inst)]]) });
  assert.deepEqual(lvs(T, net, lay, placeOnBoard(T, lay)), []);
});

// --- loop weights ----------------------------------------------------------------

test("a loop's count is known when the inputs cannot change it, and weighs its runs", async () => {
  const { loopWeights, guessFromSlider, guessToSlider } = await import("../compiler/loops.js");
  const loopsOf = (src) => lower(T, parse(src)).loops.filter(l => !l.forever).map(l => l.trips);
  // A counter over constants: known (the emit keeps it from being unrolled).
  assert.deepEqual(loopsOf(`in a; out y; forever { let x = read(a); for (let i = 0; i < 5; i++) emit(y, x); }`), [5]);
  // The count is an input: decided at run time.
  assert.deepEqual(loopsOf(`in n; out s; forever { let k = read(n); let t = 0; while (k > 0) { t = t + k; k = k - 1; } emit(s, t); }`), [null]);
  // The first iteration is peeled (its read makes v vary): the rest are built.
  assert.deepEqual(loopsOf(`in bits; out n; forever { let v = 0; for (let i = 0; i < 8; i++) v = v * 2 + read(bits); emit(n, v); }`), [7]);
  // A count under a test of a constant, and a step of 3.
  assert.deepEqual(loopsOf(`in a; out y; forever { let x = read(a); let i = 0; while (i < 10) { emit(y, x); if (i < 4) i = i + 1; else i = i + 3; } }`), [6]);
  // Nested, the inner one's count known, the outer's not: runs inside both
  // weigh guess x 3, the outer's own weigh guess.
  const net = lower(T, parse(`in n; out y; forever { let k = read(n); while (k > 0) { for (let j = 0; j < 3; j++) emit(y, k + j); k = k - 1; } }`));
  assert.deepEqual(net.loops.filter(l => !l.forever).map(l => l.trips), [null, 3]);
  const w = [...loopWeights(net, 2).values()];
  assert.ok(w.includes(6) && w.includes(2) && w.includes(1), JSON.stringify([...new Set(w)]));
  // A loop variable's entry lane, and a stream read outside the loop, weigh 1.
  const rn = lower(T, parse(`in a; out y; forever { let x = read(a); for (let i = 0; i < 5; i++) emit(y, x); }`));
  const rw = loopWeights(rn, 1);
  const byId = new Map(rn.nodes.map(n => [n.id, n]));
  const entries = rn.edges.filter(e => byId.get(e.to[0]).entryCh === e.to[1]);
  assert.ok(entries.length && entries.every(e => rw.get(e) === 1), "entry lanes weigh 1");
  assert.ok(rn.edges.filter(e => byId.get(e.from[0]).type === "input").every(e => rw.get(e) === 1), "a read before the loop weighs 1");
  assert.ok(rn.edges.some(e => rw.get(e) === 5), "the loop's own runs weigh 5");
  // Off (every loop counted once), everything weighs 1.
  const n2 = { ...rn, loops: rn.loops.map(l => ({ ...l, trips: 1 })) };
  assert.ok([...loopWeights(n2, 1).values()].every(v => v === 1));
  // The dial: 1 to 32, curved, and its own inverse.
  assert.equal(guessFromSlider(0), 1);
  assert.equal(guessFromSlider(1), 32);
  assert.ok(guessFromSlider(0.5) > 5 && guessFromSlider(0.5) < 6);
  for (const v of [1, 2, 4, 8, 16, 32]) assert.ok(Math.abs(guessFromSlider(guessToSlider(v)) - v) < 0.06, `${v}`);
});

test("compiling with loop weights: the board is right, and the score weighs loop belts", async () => {
  const { runLength } = await import("../compiler/layout.js");
  const src = `in n; out s; forever { let k = read(n); let t = 0; while (k > 0) { t = t + k; k = k - 1; } emit(s, t); }`;
  const off = compile(T, src), on = compile(T, src, { loops: { guess: 8 } });
  for (const out of [off, on]) assert.deepEqual(lvs(T, out.lay.net, out.lay, placeOnBoard(T, out.lay)), []);
  assert.ok(on.lay.entries.some(e => (e.edge?.lw ?? 1) === 8), "the loop's runs carry its weight");
  const tiles = on.lay.entries.filter(e => e.type === "belt").length;
  assert.ok(runLength(on.lay) > tiles, "and the run length weighs them");
  assert.ok(off.lay.entries.every(e => (e.edge?.lw ?? e.lw ?? 1) === 1), "off: no run carries a weight");
});

// --- the polish --------------------------------------------------------------------

test("the polish never lengthens a run or grows the box, and stubs stay on the edge, apart", async () => {
  const { runLength } = await import("../compiler/layout.js");
  const { EXAMPLES } = await import("../compiler/examples.js");
  let before = 0, after = 0;
  for (const p of EXAMPLES.slice(0, 12)) {
    const net = lower(T, parse(p.text));
    for (const seed of [0, 1]) {
      const off = layout(T, net, { seed, polish: false }), on = layout(T, net, { seed });
      assert.deepEqual(lvs(T, on.net, on, placeOnBoard(T, on)), [], `${p.name} seed ${seed}`);
      assert.ok(runLength(on) <= runLength(off), `${p.name}: ${runLength(on)} > ${runLength(off)}`);
      assert.ok(on.w <= off.w && on.h <= off.h, `${p.name}: the box grew`);
      const stubs = [...on.pins.ins, ...on.pins.outs];
      for (const s of stubs) {
        assert.ok(s.x === 0 || s.y === 0 || s.x === on.w - 1 || s.y === on.h - 1, `${p.name}: ${s.name} off the edge`);
        for (const t of stubs) if (t !== s) assert.ok(Math.max(Math.abs(s.x - t.x), Math.abs(s.y - t.y)) >= 2, `${p.name}: ${s.name} against ${t.name}`);
      }
      before += runLength(off); after += runLength(on);
    }
  }
  assert.ok(after < before, `the polish shortened nothing (${after} vs ${before})`);
});

// --- head-on tunnels ---------------------------------------------------------------

test("head-on tunnels are fed straight (and with straightExits leave straight) in every layout compile() makes", async () => {
  const { EXAMPLES } = await import("../compiler/examples.js");
  const ST = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  let tunnels = 0;
  // Small programs (the dense placer's), blocks on (module blocks), and the
  // main layout with its polish and squeezes.
  for (const [i, p] of EXAMPLES.slice(0, 14).entries()) {
    const straightExits = i % 2 === 0;
    const out = compile(T, p.text, { layout: { headOn: true, straightExits }, blocks: true, denseMax: 8, denseRestarts: 1 });
    assert.deepEqual(lvs(T, out.lay.net, out.lay, placeOnBoard(T, out.lay)), [], p.name);
    const at = new Map(out.lay.entries.filter(e => e.type === "belt" || e.type === "under").map(e => [`${e.dx},${e.dy}`, e]));
    for (const e of out.lay.entries) {
      if (e.type !== "under") continue;
      tunnels++;
      if (!e.exit) {
        for (let d = 0; d < 4; d++) {
          if (d === e.dir || d === (e.dir + 2) % 4) continue;
          const n = at.get(`${e.dx - ST[d][0]},${e.dy - ST[d][1]}`);
          assert.ok(!(n && n.type === "belt" && n.dir === d), `${p.name}: an entrance at ${e.dx},${e.dy} fed from its side`);
        }
      } else {
        const n = at.get(`${e.dx + ST[e.dir][0]},${e.dy + ST[e.dir][1]}`);
        if (straightExits) assert.ok(!(n && n.type === "belt" && n.dir !== e.dir), `${p.name}: an exit at ${e.dx},${e.dy} turns at once`);
      }
    }
  }
  assert.ok(tunnels > 20, `too few tunnels to tell (${tunnels})`);
});

// --- module instances: use, emit and read on ports ---------------------------------

// A stateful module: a running total. Shear(total, a) -> (total, total + a);
// the sum is copied, once round the seeded ring (the new total), once out.
const ACC_MOD = { kind: "module", name: "acc", inputs: ["a"], outputs: ["sum"], exact: true, net: { nodes: [
  { id: 0, type: "shear", consts: {} }, { id: 1, type: "max", consts: { 1: NEG_LOWEST } },
  { id: 2, type: "input", consts: {}, index: 0, name: "a" }, { id: 3, type: "output", consts: {}, index: 0, name: "sum" }],
  edges: [{ from: [2, 0], to: [0, 1], seeds: [] }, { from: [0, 1], to: [1, 0], seeds: [] }, { from: [1, 0], to: [0, 0], seeds: [0] }, { from: [1, 1], to: [3, 0], seeds: [] }],
  ins: [2], outs: [3], modules: [] } };
const CE_MOD = { kind: "module", name: "compare-exchange", inputs: ["a", "b"], outputs: ["lo", "hi"], net: CE_NET };

async function deviceAgrees(src, ins, mods, opts = {}) {
  const { bindDevices } = await import("../compiler/devices.js");
  const prog = bindDevices(T, parse(src), mods);
  const I = new Interpreter(prog, { fuel: 200000 }).runStreams(ins);
  const out = compile(T, src, { modules: mods, blocks: true, ...opts });
  assert.deepEqual(lvs(T, out.lay.net, out.lay, placeOnBoard(T, out.lay)), [], src);
  const res = runOnBoard(T, out.net, out.lay, ins, { want: counts(I.outputs), maxTicks: 300000 });
  assert.ok(!res.stalled, `stalled: ${src}`);
  sameStreams(res.outputs, I.outputs, src);
  return { I, out };
}

test("a module instance: ports are streams, one instance shared, the board agrees with the interpreter", async () => {
  // A running total, from one call site, then two (the instance is shared:
  // the second emit adds to what the first did).
  let r = await deviceAgrees(`use acc s; in x; out y; forever { let v = read(x); emit(s.a, v); emit(y, read(s.sum)); }`, { x: [1, 2, 3, 4, 5] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [1, 3, 6, 10, 15]);
  assert.equal(r.out.net.modules.filter(m => m.type === "acc").length, 1);
  r = await deviceAgrees(`use acc s; in x; out y; forever { let v = read(x); emit(s.a, v); emit(s.in0, v * 2); emit(y, read(s.sum)); emit(y, read(s.out0)); }`, { x: [1, 2, 3] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [1, 3, 5, 9, 12, 18], "a port by its name and by position is one stream");
  // In a loop, in a branch, and behind a function (a "method").
  // Every emit makes a sum and a read takes the next one, so here the sums
  // after 3 and after 3+2 (the rest wait their turn on the belt).
  r = await deviceAgrees(`use acc s; in n; out y; forever { let k = read(n); while (k > 0) { emit(s.a, k); k = k - 1; } emit(s.a, 0); emit(y, read(s.sum)); }`, { n: [3, 2] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [3, 5]);
  r = await deviceAgrees(`use acc s; in x; out y; forever { let v = read(x); if (v > 2) { emit(s.a, v); emit(y, read(s.sum)); } else { emit(y, 0 - v); } }`, { x: [1, 5, 2, 7] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [-1, 5, -2, 12]);
  r = await deviceAgrees(`use acc s; in x; out y; fn add(v) { emit(s.a, v); return read(s.sum); } forever { let v = read(x); emit(y, add(v) + add(1)); }`, { x: [1, 2, 3] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [3, 9, 17]);
  // A pure module, a name that is not an identifier, nested calls through
  // one instance, and a value read from it emitted back into it.
  r = await deviceAgrees(`use "compare-exchange" ce; in a, b, c; out y; fn lo(p, q) { emit(ce.a, p); emit(ce.b, q); let h = read(ce.hi); return read(ce.lo); } forever { emit(y, lo(lo(read(a), read(b)), read(c))); }`, { a: [5, 1, 7], b: [2, 9, 7], c: [3, 0, 10] }, [CE_MOD]);
  assert.deepEqual(r.I.outputs.y, [2, 0, 7]);
  assert.equal(r.out.net.modules.filter(m => m.type === "compare-exchange").length, 1, "never rewritten: one instance");
  r = await deviceAgrees(`use "compare-exchange" ce; in a, b, c; out y; forever { let x = read(a); let w = read(b); let z = read(c);
     emit(ce.a, x); emit(ce.b, w); let m = read(ce.lo); let M = read(ce.hi); emit(ce.a, M); emit(ce.b, z); let q = read(ce.lo); emit(y, m + read(ce.hi)); }`, { a: [5, 1, 7], b: [2, 9, 7], c: [3, 4, 10] }, [CE_MOD]);
  assert.deepEqual(r.I.outputs.y, [7, 10, 17]);
  // Under a contract.
  await deviceAgrees(`use acc s; in x; out y; forever { let v = read(x); emit(s.a, v); emit(y, read(s.sum)); }`, { x: [1, 2, 3] }, [ACC_MOD], { domain: "int" });
});

test("module instances: every misuse is an error that says so", () => {
  const err = (src) => { try { compile(T, src, { modules: [ACC_MOD] }); } catch (e) { return e.msg || e.message; } return null; };
  assert.match(err(`use nope s; in x; out y; forever { emit(s.a, read(x)); emit(y, read(s.sum)); }`), /no module 'nope'/);
  assert.match(err(`use acc s; in x; out y; forever { emit(s.b, read(x)); emit(y, read(s.sum)); }`), /no input 'b'.*inputs: a/);
  assert.match(err(`use acc s; in x; out y; forever { emit(s.sum, read(x)); emit(y, read(s.sum)); }`), /output of 'acc'/);
  assert.match(err(`use acc s; in x; out y; forever { emit(s.a, read(x)); emit(y, read(s.a)); }`), /input of 'acc'/);
  assert.match(err(`use acc s; in x; out y; forever { emit(s.a, read(x)); emit(y, read(t.sum)); }`), /'t' is not a module instance/);
  assert.match(err(`use acc s; in x; out y; forever { emit(s, read(x)); emit(y, 1); }`), /name one of its ports/);
  assert.match(err(`use acc s; in x; out y; forever { emit(y, read(s.sum)); }`), /nothing is ever emitted to 's.a'/);
  assert.match(err(`use acc s; in x; out y; forever { emit(s.a, read(x)); emit(y, 1); }`), /nothing is ever read from 's'/);
  assert.match(err(`use acc s, s; in x; out y; forever { emit(s.a, read(x)); emit(y, read(s.sum)); }`), /already declared/);
});

test("a module written as a program, made from its stamp, is used with its own layout", async () => {
  const ML = await import("../compiler/modlib.js");
  // The running total, in the language: compiled, its stamp made a module.
  const made = compile(T, `in a; out sum; let t = 0; forever { t = t + read(a); emit(sum, t); }`);
  const ports = ML.openPorts(T, made.stamp);
  const r = ML.moduleFromStamp(T, made.stamp, { name: "total",
    inputs: ports.filter(p => p.kind === "in").map(p => ({ port: p.id, name: "a" })),
    // The program's own output stub (a belt run), not a dangling machine port.
    outputs: ports.filter(p => p.kind === "out" && p.belt).map(p => ({ port: p.id, name: "sum" })) });
  assert.ok(!r.error, r.error);
  assert.ok(r.module.exact, "a loop with state: an exact module");
  assert.equal(r.module.outputs.length, 1);
  const src = `use total s; in x; out y; forever { let v = read(x); emit(s.a, v); emit(s.a, 10); emit(y, read(s.sum)); emit(y, read(s.sum)); }`;
  const { out, I } = await deviceAgrees(src, { x: [1, 2] }, [r.module], { blocks: false });
  assert.deepEqual(I.outputs.y, [1, 11, 13, 23]);
  assert.ok(out.stamp.entries.some(e => e.layerRef?.name === "total"), "on a layer of its name");
  // Its own layout is what the instance is offered (compile() keeps the
  // better of it and the plain one): the instance matches it exactly, and
  // laid out with it the block is the stamp's and the board is right.
  const L = await import("../compiler/library.js");
  const { bindDevices } = await import("../compiler/devices.js");
  const net = lower(T, bindDevices(T, parse(src), [r.module]));
  const inst = L.instances(net).find(i => i.type === "total");
  const entry = ML.exactEntryFor(r.module, L.subnet(net, inst), inst);
  assert.ok(entry, "the instance is wired exactly as the module");
  const lay = layout(T, net, { library: new Map([[inst.sig, entry]]) });
  assert.ok(lay.entries.some(e => e.macroMod !== undefined), "laid out as its block");
  assert.deepEqual(lvs(T, lay.net, lay, placeOnBoard(T, lay)), []);
});

test("calling a module instance like a function: one value per input, its outputs back", async () => {
  // An activation program: calls alone do not make it a stream program.
  let r = await deviceAgrees(`use acc s; in x; out y; y = s(x);`, { x: [1, 2, 3, 4] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [1, 3, 6, 10]);
  // One output of several, by name -- every call still reads them all, or
  // the one it left would answer the next call.
  r = await deviceAgrees(`use "compare-exchange" ce; in a, b; out y; y = ce(a, b).hi - ce(a, b).lo;`, { a: [5, 1, 7], b: [2, 9, 7] }, [CE_MOD]);
  assert.deepEqual(r.I.outputs.y, [3, 8, 0]);
  // All of them; `_` drops one; nested calls in the arguments (evaluated
  // before any emit, or they would interleave with this call's).
  r = await deviceAgrees(`use "compare-exchange" ce; in a, b, c; out lo, mid, hi;
     let (x, y) = ce(a, b); let (p, q) = ce(y, c); let (u, _) = ce(x, p); lo = u; mid = ce(x, p).hi; hi = q;`, { a: [5, 1, 7, 3], b: [2, 9, 7, 8], c: [3, 0, 10, 1] }, [CE_MOD]);
  assert.deepEqual([r.I.outputs.lo, r.I.outputs.mid, r.I.outputs.hi], [[2, 0, 7, 1], [3, 1, 7, 3], [5, 9, 10, 8]]);
  r = await deviceAgrees(`use "compare-exchange" ce; in a, b, c; out y; let (m, n) = ce(ce(a, b).lo, ce(c, b).hi); y = m * 10 + n;`, { a: [5, 1], b: [2, 9], c: [3, 4] }, [CE_MOD]);
  assert.deepEqual(r.I.outputs.y, [23, 19]);
  r = await deviceAgrees(`use "compare-exchange" ce; in a, b; out lo, hi; lo = 0; hi = 0; (lo, hi) = ce(a, b);`, { a: [5, 1], b: [2, 9] }, [CE_MOD]);
  assert.deepEqual(r.I.outputs.lo, [2, 1]);
  // A call alone, for its effect on a stateful module, in a branch too.
  r = await deviceAgrees(`use acc s; in x; out y; s(x); if (x > 1) s(x); y = s(0);`, { x: [1, 2, 3] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [1, 5, 11]);
  r = await deviceAgrees(`use acc s; in x; out y; forever { let v = read(x); if (v > 2) { emit(y, s(v)); } else { s(1); emit(y, v); } }`, { x: [1, 5, 2, 7] }, [ACC_MOD]);
  assert.deepEqual(r.I.outputs.y, [1, 6, 2, 14]);
  assert.equal(r.out.net.modules.filter(m => m.type === "acc").length, 1, "one instance for every call");
});

test("module calls: every misuse is an error that says so", () => {
  const err = (src) => { try { compile(T, src, { modules: [ACC_MOD, CE_MOD] }); } catch (e) { return e.msg || e.message; } return null; };
  assert.match(err(`use acc s; in x; out y; y = s(x, x);`), /takes 1 value, one per input \(a\), not 2/);
  assert.match(err(`use "compare-exchange" ce; in a, b; out y; y = ce(a, b);`), /has 2 outputs \(lo, hi\): take them all with let \(lo, hi\)/);
  assert.match(err(`use "compare-exchange" ce; in a, b; out y; y = ce(a, b).mid;`), /no output 'mid'/);
  assert.match(err(`use "compare-exchange" ce; in a, b; out y; let (p, q, r) = ce(a, b); y = p;`), /2 outputs \(lo, hi\), not 3/);
  assert.match(err(`in a; out y; fn f(x) { return x; } y = f(a).hi;`), /only a module instance's call has named outputs/);
  assert.match(err(`in a; out y; fn f(x) { return x; } let (p, q) = f(a); y = p;`), /'f' is not one/);
  assert.match(err(`in a; out y; fn f(x) { return x; } f(a); y = a;`), /a call on its own does nothing/);
  assert.match(err(`use "compare-exchange" ce; in a, b; out y; ce(a, b).lo; y = a;`), /cannot also pick one/);
});

// --- the language guide ------------------------------------------------------------

test("every program in LANGUAGE.md compiles, and on the board it agrees with the interpreter", async () => {
  // The guide's complete programs are its ```c blocks (fragments are ```cpp);
  // the ones using modules use these two, by these names.
  const md = readFileSync(new URL("../LANGUAGE.md", import.meta.url), "utf8");
  const blocks = [...md.matchAll(/```c\n([\s\S]*?)```/g)].map(m => m[1]);
  assert.ok(blocks.length >= 10, `only ${blocks.length} programs found`);
  for (const src of blocks) {
    const { bindDevices } = await import("../compiler/devices.js");
    const prog = bindDevices(T, parse(src), [ACC_MOD, CE_MOD]);
    const ins = Object.fromEntries(prog.ins.map((d, k) => [d.name, [3, 7, 0, 12, 1, 5, 0, 2].map(v => v + k)]));
    await deviceAgrees(src, ins, [ACC_MOD, CE_MOD]);
  }
});

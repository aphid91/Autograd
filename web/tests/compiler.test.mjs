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
import { layout } from "../compiler/layout.js";
import { placeOnBoard, lvs, runOnBoard } from "../compiler/onboard.js";
import { compile } from "../compiler/compile.js";
import { installWebTypes } from "../webtypes.js";
import * as ops from "../compiler/ops.js";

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
  for (const ex of EXAMPLES) {
    const prog = parse(ex.text);
    const net = lower(T, prog);
    const lay = layout(T, net);
    const P = placeOnBoard(T, lay);
    assert.deepEqual(lvs(T, net, lay, P), [], ex.name);
    const ins = Object.fromEntries(prog.ins.map(d => [d.name, [3, 7, 0, 12]]));
    const res = runOnBoard(T, net, lay, ins, { placed: P, maxTicks: 60000 });
    assert.ok(!res.stalled, `${ex.name}: stalled`);
    sameStreams(res.outputs, expected(prog, ins), ex.name);
  }
});

test("the stubs are where the player wires to them", () => {
  // Inputs: a belt on the stamp's left edge whose tail is open to the west.
  // Outputs: a belt on the right edge facing east, off the stamp.
  for (const [name, src] of Object.entries(CORPUS)) {
    const { stamp, pins: lay } = compile(T, src);
    const at = (x, y) => stamp.entries.find(e => e.dx === x && e.dy === y);
    for (const p of lay.ins) {
      const e = at(p.x, p.y);
      assert.equal(p.x, 0, `${name}: input '${p.name}' is on the left edge`);
      assert.ok(e && e.type === "belt" && e.dir !== 2, `${name}: input '${p.name}' is a belt not facing off the edge`);
    }
    for (const p of lay.outs) {
      const e = at(p.x, p.y);
      assert.equal(p.x, stamp.w - 1, `${name}: output '${p.name}' is on the right edge`);
      assert.ok(e && e.type === "belt" && e.dir === 0, `${name}: output '${p.name}' faces east`);
    }
    assert.equal(stamp.notes.length, lay.ins.length + lay.outs.length, `${name}: one label per stub`);
  }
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

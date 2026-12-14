// Module instances in a program (`use stack s;`): binding them to the
// library, and running one as the interpreter's oracle. Pure; Node tests it.
//
// A module's ports are streams. An input port is a stream the program emits
// to and an output port one it reads from, so every use of an instance --
// from any call site, in any loop or branch -- goes through the same stream
// machinery as an input, an output or a queue: one ordered stream per port,
// merged and split in program order (lower.js). The instance is built once
// and shared: that is what makes a stateful module (a stack, a RAM) mean
// anything, and for a pure one it trades throughput for area.
//
//   bindDevices(T, prog, modules)   modules: the library's (kind "module",
//       each with a netlist). Resolves every `use`, checks every port named
//       in a read or an emit, and rewrites each to its canonical stream name
//       (`s.#i0`, `s.#o1`), so the two ways of naming a port -- its name, or
//       inK / outK by position -- are one stream. Attaches to each instance
//       `def` (the module) and `run` (for the interpreter). Idempotent.
//
// A port is named by its name with anything that is not a letter, digit or
// underscore dropped ("in 0" is in0), or by position: in0, in1... for the
// inputs and out0... for the outputs.
//
// Calls (phase 2): an instance called like a function -- one argument per
// input port, in order -- is desugared here into what phase 1 already
// compiles, so neither the interpreter nor the lowering knows calls exist:
//   f(a, b)            a call to a generated function `f#call#k`: it emits
//                      each argument to its port, then reads EVERY output
//                      and returns output k (the only one, or .port's).
//                      Reading them all is the point: an output a call left
//                      unread would hand its value to the next call.
//   let (x, y) = f(..) the arguments into temporaries (all evaluated before
//   (x, y) = f(..)     any emit, or a nested call to the same instance would
//   f(..);             interleave its tokens with this one's), the emits,
//                      then a read per output -- `_`, or none for a call
//                      alone, drops it.
// The ports must line up: a function-like module takes one value on each
// input per call and gives one on each output. Anything else -- a stack
// with a push port and a pop port -- is used through emit and read.

import { CompileError } from "./parse.js";
import { simulate } from "./tokensim.js";

const NEG_LOWEST = -3.4028234663852886e38;
const ident = (name) => String(name ?? "").replace(/[^A-Za-z0-9_]/g, "");
const isMember = (n) => n.type !== "input" && n.type !== "output" && n.type !== "seed";

// The module's input and output nodes in port order (their `index`, or the
// order net.ins / net.outs lists them).
export function portNodes(net) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const order = (ids) => ids.map(id => byId.get(id)).sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return { ins: order(net.ins), outs: order(net.outs) };
}

export function bindDevices(T, prog, modules = []) {
  if (!prog.devices?.length) return prog;
  const byName = new Map(modules.filter(m => m && m.net).map(m => [m.name, m]));
  const devs = new Map();
  for (const d of prog.devices) {
    const def = byName.get(d.module);
    if (!def) throw new CompileError(`there is no module '${d.module}' in the library`, d.line, d.col);
    const { ins, outs } = portNodes(def.net);
    const names = (list, prefix, labels) => {
      const m = new Map();
      list.forEach((_, k) => { m.set(`${prefix}${k}`, k); });
      list.forEach((_, k) => { const id = ident(labels?.[k]); if (id) m.set(id, k); });
      return m;
    };
    d.def = def;
    d.inPorts = names(ins, "in", def.inputs);
    d.outPorts = names(outs, "out", def.outputs);
    d.inNames = ins.map((_, k) => ident(def.inputs?.[k]) || `in${k}`);
    d.outNames = outs.map((_, k) => ident(def.outputs?.[k]) || `out${k}`);
    d.run = makeRunner(T, def.net);
    devs.set(d.name, d);
  }
  desugarCalls(prog, devs);
  // Every port a read or an emit names: it must exist, and face the right
  // way; then its canonical stream.
  const fix = (s) => {
    if (!s || typeof s !== "object") return;
    if (Array.isArray(s)) { s.forEach(fix); return; }
    if ((s.k === "read" || s.k === "emit") && s.stream.includes(".") && !s.stream.includes("#")) {
      const [dev, port] = s.stream.split(".");
      const d = devs.get(dev);
      const isIn = d.inPorts.has(port), isOut = d.outPorts.has(port);
      if (s.k === "emit" && !isIn) throw new CompileError(isOut ? `'${dev}.${port}' is an output of '${d.module}': it can only be read` : `'${d.module}' has no input '${port}' (its inputs: ${d.inNames.join(", ") || "none"})`, s.line, s.col);
      if (s.k === "read" && !isOut) throw new CompileError(isIn ? `'${dev}.${port}' is an input of '${d.module}': nothing can be read from it` : `'${d.module}' has no output '${port}' (its outputs: ${d.outNames.join(", ") || "none"})`, s.line, s.col);
      s.portText = `${dev}.${port}`;
      s.stream = s.k === "emit" ? `${dev}.#i${d.inPorts.get(port)}` : `${dev}.#o${d.outPorts.get(port)}`;
    }
    for (const v of Object.values(s)) if (typeof v === "object") fix(v);
  };
  fix(prog.body);
  for (const fn of prog.fns.values()) { fix(fn.body); fix(fn.ret); }
  return prog;
}

// --- calls ------------------------------------------------------------------------

function desugarCalls(prog, devs) {
  let tmp = 0;
  const at = (n) => ({ line: n.line, col: n.col });
  const check = (call) => {
    const d = devs.get(call.name);
    const nIn = d.inNames.length;
    if (call.args.length !== nIn) throw new CompileError(`'${call.name}' (an instance of ${d.module}) takes ${nIn} value${nIn === 1 ? "" : "s"}, one per input (${d.inNames.join(", ")}), not ${call.args.length}`, call.line, call.col);
    return d;
  };
  const emits = (d, vals, n) => vals.map((v, j) => ({ k: "emit", stream: `${d.name}.#i${j}`, op: "emit", value: v, ...at(n) }));
  const read = (d, m, n) => ({ k: "read", stream: `${d.name}.#o${m}`, op: "read", ...at(n) });
  // The function a call becomes, one per instance and output returned.
  const fnFor = (d, k, n) => {
    const name = `${d.name}#call#${k}`;
    if (!prog.fns.has(name)) {
      const params = d.inNames.map((_, j) => `p${j}`);
      prog.fns.set(name, {
        name, params, ...at(n),
        body: [...emits(d, params.map(q => ({ k: "var", name: q, ...at(n) })), n), ...d.outNames.map((_, m) => ({ k: "let", name: `r${m}`, value: read(d, m, n), ...at(n) }))],
        ret: { k: "var", name: `r${k}`, ...at(n) },
      });
    }
    return name;
  };
  // Expressions: f(a, b) and f(a, b).port.
  const expr = (e) => {
    if (!e || typeof e !== "object") return;
    if (Array.isArray(e)) { e.forEach(expr); return; }
    if (e.k === "tuple") { expr(e.value.args); return; }
    if (e.k === "callstmt") { expr(e.call.args); return; }
    if (e.k === "call" && devs.has(e.name)) {
      const d = check(e);
      expr(e.args);
      let k;
      if (e.pick !== undefined) {
        if (!d.outPorts.has(e.pick)) throw new CompileError(`'${d.module}' has no output '${e.pick}' (its outputs: ${d.outNames.join(", ")})`, e.line, e.col);
        k = d.outPorts.get(e.pick);
      } else if (d.outNames.length === 1) k = 0;
      else throw new CompileError(`'${e.name}' has ${d.outNames.length} outputs (${d.outNames.join(", ")}): take them all with let (${d.outNames.join(", ")}) = ${e.name}(...), or one with ${e.name}(...).${d.outNames[0]}`, e.line, e.col);
      e.name = fnFor(d, k, e);
      delete e.pick;
      return;
    }
    for (const v of Object.values(e)) if (typeof v === "object") expr(v);
  };
  // Statements: let (x, y) = f(..), (x, y) = f(..), and f(..) alone.
  const expand = (s) => {
    const call = s.k === "tuple" ? s.value : s.call;
    const d = check(call);
    if (call.pick !== undefined) throw new CompileError("a call taking all its outputs cannot also pick one", call.line, call.col);
    const names = s.k === "tuple" ? s.names : [];
    if (s.k === "tuple" && names.length !== d.outNames.length) throw new CompileError(`'${call.name}' has ${d.outNames.length} output${d.outNames.length === 1 ? "" : "s"} (${d.outNames.join(", ")}), not ${names.length}`, s.line, s.col);
    const out = [];
    const args = call.args.map(a => { const t = `#t${tmp++}`; out.push({ k: "let", name: t, value: a, ...at(s) }); return { k: "var", name: t, ...at(s) }; });
    out.push(...emits(d, args, s));
    d.outNames.forEach((_, m) => {
      const name = names[m];
      if (!name || name === "_") out.push({ k: "let", name: `#t${tmp++}`, value: read(d, m, s), ...at(s) });
      else if (s.decl) out.push({ k: "let", name, value: read(d, m, s), ...at(s) });
      else out.push({ k: "assign", name, value: read(d, m, s), ...at(s) });
    });
    return out;
  };
  const sugar = (s) => s && (s.k === "tuple" || s.k === "callstmt");
  const list = (arr) => arr.flatMap(x => (sugar(x) ? expand(x) : [stmt(x)]));
  const one = (s) => (sugar(s) ? { k: "block", body: expand(s), ...at(s) } : stmt(s));
  const stmt = (s) => {
    if (!s) return s;
    if (s.k === "block") s.body = list(s.body);
    else if (s.k === "if") { s.then = one(s.then); s.else = s.else ? one(s.else) : s.else; }
    else if (s.k === "while" || s.k === "forever") s.body = one(s.body);
    return s;
  };
  expr(prog.body);
  for (const fn of [...prog.fns.values()]) { expr(fn.body); expr(fn.ret); }
  prog.body = list(prog.body);
  for (const fn of prog.fns.values()) fn.body = list(fn.body);
}

// The interpreter's view of an instance: run(inputs) -> outputs, each an
// array per port (by position), from the module's own netlist in the token
// simulator. A dataflow network's output streams are a function of its input
// streams whatever the timing (Kahn), so running it afresh on everything
// emitted so far gives exactly what the board's instance would have produced
// by now. Port nodes are renamed by position (a module's port names need not
// be unique), and an output that drives more than one edge gets explicit
// copy forks, which the simulator wants.
export function makeRunner(T, net0) {
  const { ins, outs } = portNodes(net0);
  const nodes = net0.nodes.map(n => ({ ...n, consts: { ...(n.consts || {}) } }));
  const byId = new Map(nodes.map(n => [n.id, n]));
  ins.forEach((n, k) => { byId.get(n.id).name = `i${k}`; });
  outs.forEach((n, k) => { byId.get(n.id).name = `o${k}`; });
  let edges = net0.edges.map(e => ({ ...e, from: [...e.from], to: [...e.to], seeds: [...(e.seeds || [])] }));
  let next = Math.max(...nodes.map(n => n.id)) + 1;
  const groups = new Map();
  for (const e of edges) {
    if (byId.get(e.from[0]).type === "seed") continue;
    const k = `${e.from[0]}:${e.from[1]}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  for (const list of groups.values()) {
    // Two or more edges from one output: a chain of Max(x, lowest) copies.
    let src = list[0].from;
    for (let i = 0; i < list.length - 1; i++) {
      const f = { id: next++, type: "max", consts: { 1: NEG_LOWEST } };
      nodes.push(f);
      edges.push({ from: [...src], to: [f.id, 0], seeds: [] });
      list[i].from = [f.id, 0];
      src = [f.id, 1];
    }
    list[list.length - 1].from = [...src];
  }
  const net = { nodes, edges, ins: ins.map(n => n.id), outs: outs.map(n => n.id), modules: [] };
  let memo = null;
  return (inputs) => {
    const key = inputs.map(a => a.length).join(",");
    if (memo?.key === key) return memo.out;
    const r = simulate(T, net, { inputs: Object.fromEntries(inputs.map((a, k) => [`i${k}`, a])), cap: 4, untilIdle: true, maxTicks: 1e6 });
    const out = outs.map((_, k) => r.outputs[`o${k}`] || []);
    memo = { key, out };
    return out;
  };
}

export { isMember };

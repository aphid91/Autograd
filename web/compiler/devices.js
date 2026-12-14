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

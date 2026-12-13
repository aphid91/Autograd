// The token simulator: runs a netlist with no layout at all, as a network
// of machines joined by bounded FIFOs, firing by the machines' own rules
// (types.json: fire rule, select rule, the opcode table through sim.js
// evalOps) -- so it checks the netlist's semantics, and that it cannot
// deadlock, before anything is placed. Pure; Node tests it.
//
// The board's timing is not modelled: an edge is just a queue of a chosen
// capacity. A dataflow network like this one computes the same streams
// whatever the timing (Kahn), so a test can shrink and vary the capacities
// to look for deadlocks, and compare outputs with the interpreter's.
//
//   simulate(T, net, { inputs: { name: [values] }, cap, rnd, maxTicks })
//     -> { outputs: { name: [values] }, ticks, stalled }

import { evalOps } from "../sim.js";
import { machineInfo } from "./lower.js";

export function simulate(T, net, { inputs = {}, cap = 2, rnd = null, maxTicks = 100000, want = null, untilIdle = false } = {}) {
  const M = machineInfo(T);
  const FS = T.sim.FIRE_SELECT;
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const capOf = () => (typeof cap === "function" ? cap() : rnd ? 1 + Math.floor(rnd() * cap) : cap);
  const edges = net.edges.map(e => ({ ...e, q: [...e.seeds], cap: Math.max(capOf(), e.seeds.length) }));
  const outEdge = new Map(), inEdge = new Map();
  for (const e of edges) {
    const k = `${e.from[0]}:${e.from[1]}`;
    if (outEdge.has(k) && byId.get(e.from[0]).type !== "seed") throw new Error(`netlist: output ${k} drives two edges`);
    outEdge.set(k, e);
    const k2 = `${e.to[0]}:${e.to[1]}`;
    if (inEdge.has(k2)) throw new Error(`netlist: input ${k2} is fed twice`);
    inEdge.set(k2, e);
  }
  // Per machine: input slots and output zones.
  const gates = [];
  for (const n of net.nodes) {
    const info = M.get(n.type);
    if (!info) continue;
    const g = { n, info, ops: info.td.sim.ops, inH: [], inV: [], outH: [], outV: [], drains: [] };
    for (let c = 0; c < info.nIn; c++) {
      const k = n.consts[c];
      g.inH.push(k !== undefined); g.inV.push(k ?? 0);
      if (k === undefined && !inEdge.has(`${n.id}:${c}`)) throw new Error(`netlist: ${n.type} #${n.id} input ${c} is not fed`);
    }
    for (let c = 0; c < info.nOut; c++) {
      g.outH.push(false); g.outV.push(0);
      if (outEdge.has(`${n.id}:${c}`)) g.drains.push(c);
    }
    gates.push(g);
  }
  const gateOf = new Map(gates.map(g => [g.n.id, g]));
  // A queue: its own FIFO of `cap` places between an in-edge and an out-edge.
  const fifos = new Map(net.nodes.filter(n => n.type === "fifo").map(n => [n.id, { cap: n.cap, q: [] }]));
  const feed = new Map(), got = {};
  for (const id of net.ins) {
    const n = byId.get(id);
    feed.set(id, [...(inputs[n.name] || [])]);
  }
  for (const id of net.outs) got[byId.get(id).name] = [];
  // How many values each output should get: `want` (a number, or one per
  // output name); by default an activation program's count.
  const target = (name) => (typeof want === "object" && want !== null ? (want[name] ?? 0) : want ?? (net.ins.length ? Math.min(...net.ins.map(id => (inputs[byId.get(id).name] || []).length)) : 1));

  let ticks = 0, idle = 0;
  const done = () => net.outs.every(id => got[byId.get(id).name].length >= target(byId.get(id).name));
  while (ticks < maxTicks && (untilIdle || !done())) {
    let moved = false;
    // Structure phase: every machine that can fire, fires.
    for (const g of gates) {
      const s = g.info;
      let ready;
      if (g.info.td.sim.fire_rule === FS) {
        const [ctl, pos, neg] = s.select;
        ready = g.inH[ctl] && g.inH[g.inV[ctl] > 0 ? pos : neg];
      } else ready = g.inH.every(Boolean);
      if (!ready || g.drains.some(c => g.outH[c])) continue;
      const values = g.inV.map((v, c) => (g.inH[c] ? v : null));
      const res = evalOps(T, g.ops, values, g.n.emit ?? 0);
      for (let c = 0; c < res.length; c++) {
        if (res[c] === null || !g.drains.includes(c)) continue;   // nothing, or dangling: destroyed
        g.outH[c] = true; g.outV[c] = Math.fround(res[c]);
      }
      let consumed;
      if (s.select) { const [ctl, pos, neg] = s.select; consumed = [ctl, values[ctl] > 0 ? pos : neg]; }
      else consumed = g.inV.map((_, c) => c);
      for (const c of consumed) if (g.n.consts[c] === undefined) g.inH[c] = false;
      moved = true;
    }
    // Belt phase: zones onto edges, edges into slots, streams in and out.
    for (const e of edges) {
      const dst = byId.get(e.to[0]);
      if (dst.type === "fifo") {
        const fq = fifos.get(dst.id);
        if (e.q.length && fq.q.length < fq.cap) { fq.q.push(e.q.shift()); moved = true; }
      } else if (dst.type === "output") {
        if (e.q.length) { got[dst.name].push(e.q.shift()); moved = true; }
      } else {
        const g = gateOf.get(e.to[0]);
        if (e.q.length && !g.inH[e.to[1]]) { g.inH[e.to[1]] = true; g.inV[e.to[1]] = e.q.shift(); moved = true; }
      }
      const src = byId.get(e.from[0]);
      if (src.type === "fifo") {
        const fq = fifos.get(src.id);
        if (fq.q.length && e.q.length < e.cap) { e.q.push(fq.q.shift()); moved = true; }
      } else if (src.type === "input") {
        const pend = feed.get(src.id);
        if (pend.length && e.q.length < e.cap) { e.q.push(Math.fround(pend.shift())); moved = true; }
      } else if (src.type !== "seed") {
        const g = gateOf.get(e.from[0]);
        if (g.outH[e.from[1]] && e.q.length < e.cap) { e.q.push(g.outV[e.from[1]]); g.outH[e.from[1]] = false; moved = true; }
      }
    }
    ticks++;
    idle = moved ? 0 : idle + 1;
    if (idle > 2) break;
  }
  return { outputs: got, ticks, stalled: !done() };
}

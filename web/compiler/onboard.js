// The compiled stamp on a real board, run by the real simulation (sim.js):
// the layout-vs-schematic check, and a harness that feeds the input stubs
// and drains the output stubs. Pure (no DOM); Node tests it.
//
//   placeOnBoard(T, lay)            -> { board, sim, ox, oy }
//   lvs(T, net, lay, placed)        -> [problems]; empty means the board's own
//                                      segment and gate tables are the netlist
//   runOnBoard(T, net, lay, inputs) -> { outputs: { name: [values] }, ticks, stalled }

import { Board } from "../board.js";
import { Sim } from "../sim.js";

export function blankBoard(T, W, H, rows = 256) {
  return new Board(T, {
    version: { data: new Int32Array([1]), shape: [1] },
    size: { data: new Int32Array([W, H]), shape: [2] },
    grid: { data: new Int32Array(W * H * 4), shape: [H, W, 4] },
    entities: { data: new Float32Array(rows * T.entity.STRIDE), shape: [rows, T.entity.STRIDE] },
  });
}

export function placeOnBoard(T, lay, margin = 2) {
  const board = blankBoard(T, lay.w + 2 * margin, lay.h + 2 * margin, lay.entries.length + 16);
  const ox = margin, oy = margin;
  const placed = board.placeEntries(lay.entries, lay.entries.map(e => [ox + e.dx, oy + e.dy]));
  if (placed.size !== lay.entries.length) throw new Error(`only ${placed.size} of ${lay.entries.length} entries fit`);
  const sim = new Sim(T, board);
  return { board, sim, ox, oy };
}

const key = (a, b) => `${a}:${b}`;

export function lvs(T, net, lay, { board, sim, ox, oy }) {
  // A layout may rewire its copy trees (layout.js): it carries the netlist it
  // laid out, which is the one the board must be.
  net = lay.net || net;
  const bad = [];
  // A queue is one run through its serpentine: its two edges are one.
  const fifos = new Set(net.nodes.filter(n => n.type === "fifo").map(n => n.id));
  if (fifos.size) {
    const edges = net.edges.filter(e => !fifos.has(e.from[0]) && !fifos.has(e.to[0]));
    for (const id of fifos) {
      const a = net.edges.find(e => e.to[0] === id), b = net.edges.find(e => e.from[0] === id);
      edges.push({ from: a.from, to: b.to, seeds: [...a.seeds, ...b.seeds] });
    }
    net = { ...net, nodes: net.nodes.filter(n => !fifos.has(n.id)), edges };
  }
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const rowOf = new Map();          // node id -> row
  lay.entries.forEach((e, i) => {
    if (e.node !== undefined) rowOf.set(e.node, board.entityAt(ox + e.dx, oy + e.dy));
  });
  const nodeOfRow = new Map([...rowOf].map(([n, r]) => [r, n]));
  const pinAt = (p) => sim.segmentAt(ox + p.x, oy + p.y);
  const inPin = new Map(lay.pins.ins.map(p => [p.node, p]));
  const outPin = new Map(lay.pins.outs.map(p => [p.node, p]));
  const usedSegs = new Set();
  const seedsOf = (seg) => { const v = []; for (let k = seg.head; k < seg.tail; k++) v.push(seg.payload[k % seg.cap]); return v; };
  const name = (id) => (id === undefined ? "an unlisted machine" : `${byId.get(id)?.type ?? "node"} #${id}`);

  const directs = new Set();       // "srcRow:ch>dstRow:ch" a hand-off the layout made on purpose
  for (const e of net.edges) {
    const src = byId.get(e.from[0]), dst = byId.get(e.to[0]);
    if (lay.direct?.has(e)) {
      const k = `${rowOf.get(e.from[0])}:${e.from[1]}>${rowOf.get(e.to[0])}:${e.to[1]}`;
      directs.add(k);
      if (!sim.edges.some(([r1, c1, r2, c2]) => `${r1}:${c1}>${r2}:${c2}` === k)) bad.push(`${name(src.id)} ch ${e.from[1]} does not hand straight to ${name(dst.id)} input ${e.to[1]}`);
      continue;
    }
    let seg;
    if (dst.type === "output") {
      seg = pinAt(outPin.get(dst.id));
      if (!seg) { bad.push(`no belt at output '${dst.name}'`); continue; }
      const [hx, hy] = seg.cells[seg.cells.length - 1];
      if (hx !== ox + outPin.get(dst.id).x || hy !== oy + outPin.get(dst.id).y) bad.push(`output '${dst.name}': the run does not end at its stub`);
      if (seg.dstRow) bad.push(`output '${dst.name}': the run feeds ${name(nodeOfRow.get(seg.dstRow))}`);
    } else {
      const row = rowOf.get(dst.id);
      seg = [...sim.segments.values()].find(s => s.dstRow === row && s.dstCh === e.to[1]);
      if (!seg) { bad.push(`nothing feeds ${name(dst.id)} input ${e.to[1]}`); continue; }
    }
    if (usedSegs.has(seg)) bad.push(`one run carries two edges (into ${name(dst.id)})`);
    usedSegs.add(seg);
    if (src.type === "input") {
      const p = inPin.get(src.id);
      if (seg.srcRow) bad.push(`input '${src.name}': its run is fed by ${name(nodeOfRow.get(seg.srcRow))}`);
      if (seg.cells[0][0] !== ox + p.x || seg.cells[0][1] !== oy + p.y) bad.push(`input '${src.name}': the run into ${name(dst.id)} does not start at its stub`);
    } else if (src.type === "seed") {
      if (seg.srcRow) bad.push(`a seed's run is fed by ${name(nodeOfRow.get(seg.srcRow))}`);
    } else if (seg.srcRow !== rowOf.get(src.id) || seg.srcCh !== e.from[1]) {
      bad.push(`${name(dst.id)} input ${e.to[1]} is fed by ${seg.srcRow ? name(nodeOfRow.get(seg.srcRow)) : "nothing"} ch ${seg.srcCh}, expected ${name(src.id)} ch ${e.from[1]}`);
    }
    const seeds = seedsOf(seg);
    if (JSON.stringify(seeds) !== JSON.stringify(e.seeds.map(Math.fround))) bad.push(`the run into ${name(dst.id)} holds ${JSON.stringify(seeds)}, expected seeds ${JSON.stringify(e.seeds)}`);
  }
  for (const seg of sim.segments.values()) {
    if (!usedSegs.has(seg)) bad.push(`a stray run at ${seg.cells[0]} (${seg.cells.length} cells)`);
  }
  // Direct hand-offs: exactly the docked Sources.
  const docks = new Map();
  lay.entries.forEach(e => {
    if (!e.constFor) return;
    const [id, ch] = e.constFor;
    docks.set(key(rowOf.get(id), ch), { srow: board.entityAt(ox + e.dx, oy + e.dy), v: e.emit, id });
  });
  const seen = new Set();
  for (const [r1, c1, r2, c2] of sim.edges) {
    if (directs.has(`${r1}:${c1}>${r2}:${c2}`)) continue;
    const d = docks.get(key(r2, c2));
    if (!d || d.srow !== r1) { bad.push(`a stray hand-off into ${nodeOfRow.has(r2) ? name(nodeOfRow.get(r2)) : `row ${r2}`} input ${c2}`); continue; }
    seen.add(key(r2, c2));
  }
  for (const [k, d] of docks) {
    if (!seen.has(k)) bad.push(`the constant for ${name(d.id)} input ${k.split(":")[1]} does not reach it`);
    if (!Object.is(Math.fround(board.emitOf(d.srow, T.types[board.field(d.srow, T.entity.F_TYPE)])), Math.fround(d.v))) bad.push(`a constant Source holds the wrong value`);
  }
  // What each machine thinks it can send on: exactly its edges.
  const want = new Map();
  for (const e of net.edges) {
    const k = e.from[0];
    if (!want.has(k)) want.set(k, new Set());
    want.get(k).add(e.from[1]);
  }
  for (const g of sim.gates) {
    if (!nodeOfRow.has(g.row)) continue;     // a Source
    const id = nodeOfRow.get(g.row);
    const w = [...(want.get(id) || [])].sort((a, b) => a - b);
    if (JSON.stringify(g.drains) !== JSON.stringify(w)) bad.push(`${name(id)} sends on ${JSON.stringify(g.drains)}, expected ${JSON.stringify(w)}`);
  }
  for (const n of net.nodes) {
    if (n.type !== "source" || !rowOf.has(n.id)) continue;
    const r = rowOf.get(n.id);
    if (!Object.is(Math.fround(board.emitOf(r, T.types[board.field(r, T.entity.F_TYPE)])), Math.fround(n.emit))) bad.push(`${name(n.id)} emits the wrong value`);
  }
  const machines = net.nodes.filter(n => !["input", "output", "seed"].includes(n.type)).length;
  if (sim.gates.length !== machines + docks.size) bad.push(`${sim.gates.length} machines on the board, expected ${machines + docks.size}`);
  return bad;
}

// Feed each input stub's tail and take from each output stub's head, as a
// belt joined on either side would, and tick until every output has a value
// per activation.
export function runOnBoard(T, net, lay, inputs, { maxTicks = 20000, placed = null, want = null } = {}) {
  net = lay.net || net;
  const P = placed || placeOnBoard(T, lay);
  const { sim, ox, oy } = P;
  sim.setSleeping(false);
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const ins = lay.pins.ins.map(p => ({ seg: sim.segmentAt(ox + p.x, oy + p.y), q: [...(inputs[p.name] || [])] }));
  const outs = lay.pins.outs.map(p => ({ seg: sim.segmentAt(ox + p.x, oy + p.y), name: p.name, got: [] }));
  // How many values each output should get: `want` per output name, or an
  // activation program's count.
  const count = net.ins.length ? Math.min(...net.ins.map(id => (inputs[byId.get(id).name] || []).length)) : 1;
  const tgt = (name) => (want ? (want[name] ?? 0) : count);
  const L = (seg) => seg.length * sim.UNIT;
  let t = 0;
  for (; t < maxTicks; t++) {
    if (outs.every(o => o.got.length >= tgt(o.name))) break;
    for (const i of ins) {
      if (i.q.length && i.seg && sim.hasRoom(i.seg, sim.tick)) sim.push(i.seg, i.q.shift(), sim.tick);
    }
    sim.step();
    for (const o of outs) {
      const s = o.seg;
      while (s && s.head !== s.tail && sim.positionOf(s, s.head, sim.tick) >= L(s)) {
        o.got.push(s.payload[s.head % s.cap]);
        s.head++;
        s.anchor = Math.max(0, L(s) - sim.spacing);
      }
    }
  }
  return { outputs: Object.fromEntries(outs.map(o => [o.name, o.got])), ticks: t, stalled: !outs.every(o => o.got.length >= tgt(o.name)) };
}

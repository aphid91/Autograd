// The module library: a laid-out stamp per module *signature*, which the
// layout places as one rigid block (a macro) wherever an instance with that
// signature appears. Pure; Node tests it.
//
// A module instance (lower.js's net.modules, its members carrying `mod`) is
// identified by its signature: its members' types and constants in creation
// order, its internal edges, and its ports. Two instances of one idiom built
// by the same code path list their members in the same order, so the
// signature needs no graph matching -- isomorphic instances built otherwise
// just do not share a layout.
//
//   instances(net)             -> [{ mod, type, sig, members, ins, outs, internal, seeds }]
//   subnet(net, inst)          -> a netlist of the instance alone: an input
//                                 per in-port (i0, i1, ...), an output per
//                                 out-port (o0, ...), its seeds
//   layoutModule(T, net, inst, opts) -> a library entry, laid out by layout()
//   entry: { sig, type, w, h, ents: [...], pins: [{ port, x, y, face? }], direct }
//          pins: the cell outside each port where its run starts (out) or
//          ends, facing `face` (in); direct: the internal edges made by
//          docking, "m.ch>m.ch", which LVS must see as hand-offs
//          ents: stamp-like entities in the entry's frame, a machine naming
//          its member index (`m`), a docked Source its member and channel
//          (`dockFor: [m, ch]`), belts and underground ends their seed and
//          partner (an index into ents)
//
// Library I/O (the browser's store and export/import) is plain JSON of
// entries, keyed by signature.

import { layout } from "./layout.js";
import { machineInfo } from "./lower.js";
import { placeOnBoard, lvs } from "./onboard.js";
import { makeStamp, typeByName } from "../stamp.js";

export function instances(net) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const out = [];
  for (const m of net.modules) {
    const members = net.nodes.filter(n => n.mod === m.id).map(n => n.id).sort((a, b) => a - b);
    const ix = new Map(members.map((id, i) => [id, i]));
    const internal = [], ins = [], outs = [], seeds = [];
    for (const e of net.edges) {
      const a = ix.has(e.from[0]), b = ix.has(e.to[0]);
      const src = byId.get(e.from[0]);
      if (a && b) internal.push(e);
      else if (b && src.type === "seed") { seeds.push(e); }
      else if (a) outs.push(e);
      else if (b) ins.push(e);
    }
    const key = (e, end) => `${ix.get(e[end][0])}.${e[end][1]}`;
    ins.sort((p, q) => (key(p, "to") < key(q, "to") ? -1 : 1));
    outs.sort((p, q) => (key(p, "from") < key(q, "from") ? -1 : 1));
    const sig = [
      m.type,
      members.map(id => { const n = byId.get(id); return `${n.type}${n.label === "fork" ? "F" : ""}${JSON.stringify(n.consts)}`; }).join(";"),
      internal.map(e => `${key(e, "from")}>${key(e, "to")}${e.seeds.length ? `s${e.seeds.join(",")}` : ""}${e.back ? "b" : ""}`).sort().join(","),
      seeds.map(e => `${key(e, "to")}s${e.seeds.join(",")}`).sort().join(","),
      ins.map(e => `i${key(e, "to")}${e.seeds.length ? `s${e.seeds.join(",")}` : ""}`).join(","),
      outs.map(e => `o${key(e, "from")}`).join(","),
    ].join("|");
    out.push({ mod: m.id, type: m.type, sig, members, ins, outs, internal, seeds });
  }
  return out;
}

// The instance alone. Port edges keep their seeds on the outside: a seed on
// an edge crossing into the module stays on the run the main layout routes.
export function subnet(net, inst) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const nodes = [], edges = [];
  const id = new Map();
  const add = (n) => { id.set(n.id, nodes.length); nodes.push({ ...n, id: nodes.length, consts: { ...n.consts }, mod: undefined }); };
  for (const m of inst.members) add(byId.get(m));
  for (const e of inst.seeds) if (!id.has(e.from[0])) add(byId.get(e.from[0]));
  const ins = [], outs = [];
  inst.ins.forEach((e, k) => { ins.push(nodes.length); nodes.push({ id: nodes.length, type: "input", consts: {}, name: `i${k}`, index: k }); edges.push({ from: [nodes.length - 1, 0], to: [id.get(e.to[0]), e.to[1]], seeds: [] }); });
  inst.outs.forEach((e, k) => { outs.push(nodes.length); nodes.push({ id: nodes.length, type: "output", consts: {}, name: `o${k}`, index: k }); edges.push({ from: [id.get(e.from[0]), e.from[1]], to: [nodes.length - 1, 0], seeds: [] }); });
  for (const e of [...inst.internal, ...inst.seeds]) edges.push({ ...e, from: [id.get(e.from[0]), e.from[1]], to: [id.get(e.to[0]), e.to[1]] });
  return { nodes, edges, ins, outs, modules: [] };
}

// Lay the instance out alone and keep it as an entry.
export function layoutModule(T, net, inst, opts = {}) {
  const sub = subnet(net, inst);
  const lay = layout(T, sub, opts);
  return entryOf(T, lay, sub, inst);
}

// A layout of a module's subnet as an entry. The stub runs to the inputs
// and outputs are dropped: a port's pin is the cell its run touched the
// machine at -- where a belt into the port ends (facing it) or a belt out of
// it starts -- so the macro is only its machines and internal runs, and the
// main layout's routes come right up to its ports. Members are subnet ids
// 0..members-1.
export function entryOf(T, lay, sub, inst) {
  const nMem = inst.members.length;
  const isIo = (id) => sub.nodes[id].type === "input" || sub.nodes[id].type === "output";
  const keepI = [], pins = [];
  const byEdge = new Map();
  lay.entries.forEach((e, i) => {
    if (e.edge && (isIo(e.edge.from[0]) || isIo(e.edge.to[0]))) {
      if (!byEdge.has(e.edge)) byEdge.set(e.edge, []);
      byEdge.get(e.edge).push(e);
    } else keepI.push(i);
  });
  for (const [edge, path] of byEdge) {
    if (isIo(edge.from[0])) { const last = path[path.length - 1]; pins.push({ port: `i${sub.nodes[edge.from[0]].index}`, x: last.dx, y: last.dy, face: last.dir }); }
    else { const first = path[0]; pins.push({ port: `o${sub.nodes[edge.to[0]].index}`, x: first.dx, y: first.dy }); }
  }
  const newIdx = new Map(keepI.map((i, k) => [i, k]));
  let ents = keepI.map(i => {
    const e = lay.entries[i];
    const o = { type: e.type, x: e.dx, y: e.dy, dir: e.dir, flip: !!e.flip };
    if (e.type === "belt") o.seed = e.seed ?? null;
    if (e.type === "under") { o.exit = !!e.exit; o.partner = newIdx.get(e.partner) ?? null; }
    if (e.node !== undefined && e.node < nMem) o.m = e.node;
    if (e.constFor) { o.dockFor = [e.constFor[0], e.constFor[1]]; o.emit = e.emit; }
    else if (e.type === "source") o.emit = e.emit;
    return o;
  });
  // The box: the kept entities and the pins, from (0, 0).
  const M = machineInfo(T);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const see = (x, y) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  for (const e of ents) {
    see(e.x, e.y);
    if (e.type !== "belt" && e.type !== "under") { const o = M.get(e.type).td.orient[`${e.dir}${e.flip ? 1 : 0}`]; see(e.x + o.w - 1, e.y + o.h - 1); }
  }
  for (const p of pins) see(p.x, p.y);
  ents = ents.map(e => ({ ...e, x: e.x - x0, y: e.y - y0 }));
  const direct = [...(lay.direct || [])].filter(e => !isIo(e.from[0]) && !isIo(e.to[0])).map(e => `${e.from[0]}.${e.from[1]}>${e.to[0]}.${e.to[1]}`);
  return { sig: inst.sig, type: inst.type, w: x1 - x0 + 1, h: y1 - y0 + 1, ents, pins: pins.map(p => ({ ...p, x: p.x - x0, y: p.y - y0 })), direct };
}

// Build an entry for every signature in `net` that `lib` lacks. Returns the
// number added.
export function fillLibrary(T, net, lib, opts = {}) {
  let n = 0;
  for (const inst of instances(net)) {
    if (lib.has(inst.sig)) continue;
    lib.set(inst.sig, layoutModule(T, net, inst, opts));
    n++;
  }
  return n;
}

// JSON for export/import: { version, entries: [entry, ...] }. An entry that
// does not parse is dropped, never the whole file.
// JSON has no -0 and no NaN, and the lowering's constants use both (a
// multiply is Mac(a, b, -0)): they travel as strings.
const SPECIAL = { "-0": -0, NaN: NaN, Infinity: Infinity, "-Infinity": -Infinity };
const enc = (k, v) => (typeof v === "number" && (Object.is(v, -0) || !Number.isFinite(v)) ? String(Object.is(v, -0) ? "-0" : v) : v);
const dec = (k, v) => (typeof v === "string" && k !== "sig" && k !== "type" && k !== "port" && v in SPECIAL ? SPECIAL[v] : v);
export function exportLibrary(lib) { return JSON.stringify({ version: 1, entries: [...lib.values()] }, enc); }
export function importLibrary(text, lib = new Map()) {
  const j = JSON.parse(text, dec);
  for (const e of j.entries || []) {
    // A functional module (modlib.js), by name; or a signature's layout.
    if (e?.kind === "module") { if (typeof e.name === "string" && e.net && Array.isArray(e.inputs) && Array.isArray(e.outputs)) lib.set(`module:${e.name}`, e); continue; }
    if (!e || typeof e.sig !== "string" || !Array.isArray(e.ents) || !Array.isArray(e.pins)) continue;
    lib.set(e.sig, e);
  }
  return lib;
}

// --- to the board and back ----------------------------------------------------
//
// A module is edited by hand on the board: entryStamp() makes a stamp of an
// entry, with a label on each port's pin cell ("in 0", "out 1": the port's
// index in the signature), which the player pastes, reworks with the usual
// tools, and selects whole -- labels included -- to save. captureEntry()
// takes that selection back: the labels say where the ports are, the
// machines are matched to the module's members through the connections the
// board's own simulation finds, and lvs() must agree before it is kept.


const STEP4 = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const PIN_RE = /^\s*(in|out)\s+(\d+)\s*$/i;

export function entryStamp(T, entry) {
  const entries = entry.ents.map(e => ({
    type: e.type, dx: e.x, dy: e.y, dir: e.dir, flip: !!e.flip,
    exit: !!e.exit, partner: e.partner ?? null, emit: e.emit ?? null, seed: e.seed ?? null,
  }));
  const notes = entry.pins.map(p => {
    const text = `${p.port[0] === "i" ? "in" : "out"} ${p.port.slice(1)}`, w = 1.6, h = 0.7;
    return { kind: "text", colour: p.port[0] === "i" ? 3 : 2, size: 0, text, rect: [p.x + 0.5 - w / 2, p.y + 0.5 + h / 2, w, h] };
  });
  return makeStamp(T, entries, notes).stamp;
}

// -> { entry } or { error }.
export function captureEntry(T, net, inst, stamp) {
  const M = machineInfo(T);
  const sub = subnet(net, inst);
  const nMem = inst.members.length;
  // The pins, from the labels.
  const pins = [];
  for (const n of stamp.notes || []) {
    const m = PIN_RE.exec(n.text || "");
    if (!m) continue;
    const [x, y, w, h] = n.rect;
    pins.push({ port: `${m[1].toLowerCase() === "in" ? "i" : "o"}${Number(m[2])}`, x: Math.floor(x + w / 2), y: Math.floor(y - h / 2) });
  }
  for (let k = 0; k < inst.ins.length; k++) if (!pins.some(p => p.port === `i${k}`)) return { error: `no label "in ${k}" in the selection` };
  for (let k = 0; k < inst.outs.length; k++) if (!pins.some(p => p.port === `o${k}`)) return { error: `no label "out ${k}" in the selection` };
  // Which machine port each pin sits against, and so which way its belt faces.
  const machines = stamp.entries.map((e, i) => ({ e, i })).filter(({ e }) => e.type !== "belt" && e.type !== "under");
  const portAt = (x, y, kind) => {
    for (const { e, i } of machines) {
      const info = M.get(typeByName(T, e.type)?.td.name ?? e.type);
      if (!info) continue;
      const o = info.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
      const list = kind === "in" ? o.inputs : o.outputs;
      for (let j = 0; j < list.length; j++) {
        const [px, py, f] = list[j];
        if (e.dx + px + STEP4[f][0] === x && e.dy + py + STEP4[f][1] === y) return { i, f, ch: (kind === "in" ? info.td.sim.in_ch : info.td.sim.out_ch)[j] };
      }
    }
    return null;
  };
  for (const p of pins) {
    const q = portAt(p.x, p.y, p.port[0] === "i" ? "in" : "out");
    if (!q) return { error: `the label "${p.port[0] === "i" ? "in" : "out"} ${p.port.slice(1)}" is not against a machine's ${p.port[0] === "i" ? "input" : "output"}` };
    p.face = p.port[0] === "i" ? (q.f + 2) % 4 : q.f;
  }
  // The board's view: place it with a belt on every pin, and read the runs
  // and hand-offs its simulation derives.
  // An output's belt points at a free cell: straight on if it can, never at
  // another pin (two belts pointing on would be one run here, which the
  // main layout's routes, each pointing along its own path, never are).
  const taken = new Set(pins.map(p => `${p.x},${p.y}`));
  for (const e of stamp.entries) {
    if (e.type === "belt" || e.type === "under") { taken.add(`${e.dx},${e.dy}`); continue; }
    const o = M.get(e.type)?.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    if (o) for (let x = 0; x < o.w; x++) for (let y = 0; y < o.h; y++) taken.add(`${e.dx + x},${e.dy + y}`);
  }
  const outDir = (p) => [p.face, (p.face + 1) % 4, (p.face + 3) % 4].find(d => !taken.has(`${p.x + STEP4[d][0]},${p.y + STEP4[d][1]}`)) ?? p.face;
  const pinBelts = pins.map(p => ({ type: "belt", dx: p.x, dy: p.y, dir: p.port[0] === "i" ? p.face : outDir(p), flip: false, exit: false, partner: null, emit: null, seed: null }));
  const layEntries = [...stamp.entries.map(e => ({ ...e })), ...pinBelts];
  let placed;
  try { placed = placeOnBoard(T, { entries: layEntries, w: stamp.w + 2, h: stamp.h + 2 }); } catch (e) { return { error: `it does not fit together: ${e.message}` }; }
  const { board, sim, ox, oy } = placed;
  sim.sync?.();
  const rowOf = (e) => board.entityAt(ox + e.dx, oy + e.dy);
  const conn = new Map();            // "srcRow:ch" -> Set("dstRow:ch"); srcRow 0 for a run fed by nothing
  const add = (a, b) => { if (!conn.has(a)) conn.set(a, new Set()); conn.get(a).add(b); };
  for (const s of sim.segments.values()) add(`${s.srcRow || 0}:${s.srcCh ?? 0}`, `${s.dstRow || 0}:${s.dstCh ?? 0}`);
  for (const [r1, c1, r2, c2] of sim.edges) add(`${r1}:${c1}`, `${r2}:${c2}`);
  const has = (a, b) => conn.get(a)?.has(b);
  // Match members to rows, by type, every internal edge and docked constant
  // present.
  const rows = machines.map(({ e }) => ({ row: rowOf(e), type: typeByName(T, e.type)?.td.name ?? e.type, e }));
  const subEdges = sub.edges.filter(e => e.from[0] < nMem && e.to[0] < nMem);
  const assign = new Array(nMem).fill(null), used = new Set();
  const emitOf = (row) => board.emitOf(row, T.types[board.field(row, T.entity.F_TYPE)]);
  // A member's constants: a Source handing straight into that input, with
  // the value.
  const sources = rows.filter(r => r.type === "source");
  const constOk = (m, row) => Object.entries(sub.nodes[m].consts).every(([ch, v]) =>
    sources.some(r => [0, 1, 2].some(c => has(`${r.row}:${c}`, `${row}:${ch}`)) && Object.is(Math.fround(emitOf(r.row)), Math.fround(v))));
  const fits = (m) => subEdges.every(e => {
    if (e.from[0] > m || e.to[0] > m) return true;            // not both assigned yet
    return has(`${assign[e.from[0]]}:${e.from[1]}`, `${assign[e.to[0]]}:${e.to[1]}`);
  });
  const go = (m) => {
    if (m === nMem) return true;
    for (const r of rows) {
      if (used.has(r.row) || r.type !== sub.nodes[m].type) continue;
      assign[m] = r.row; used.add(r.row);
      if (fits(m) && constOk(m, r.row) && go(m + 1)) return true;
      used.delete(r.row); assign[m] = null;
    }
    return false;
  };
  if (!go(0)) return { error: "its machines do not connect the way the module's do" };
  // The layout as LVS reads it: machines by node, docks by what they feed,
  // the pins' belts as the stubs of the module's inputs and outputs.
  const memberOfRow = new Map(assign.map((r, m) => [r, m]));
  const dockTo = new Map();          // Source row -> [member, ch]
  for (const r of rows) {
    if (memberOfRow.has(r.row) || r.type !== "source") continue;
    for (const [a, bs] of conn) if (a.startsWith(`${r.row}:`)) for (const b of bs) { const [r2, c2] = b.split(":").map(Number); if (memberOfRow.has(r2)) dockTo.set(r.row, [memberOfRow.get(r2), c2]); }
    if (!dockTo.has(r.row)) return { error: "a Source in the selection feeds none of the module's machines" };
  }
  const lay = {
    entries: layEntries.map(e => {
      if (e.type === "belt" || e.type === "under") return e;
      const row = rowOf(e);
      return memberOfRow.has(row) ? { ...e, node: memberOfRow.get(row) } : { ...e, constFor: dockTo.get(row) };
    }),
    pins: {
      ins: pins.filter(p => p.port[0] === "i").map(p => ({ node: sub.ins[Number(p.port.slice(1))], x: p.x, y: p.y })),
      outs: pins.filter(p => p.port[0] === "o").map(p => ({ node: sub.outs[Number(p.port.slice(1))], x: p.x, y: p.y })),
    },
    direct: new Set(subEdges.filter(e => sim.edges.some(([r1, c1, r2, c2]) => r1 === assign[e.from[0]] && c1 === e.from[1] && r2 === assign[e.to[0]] && c2 === e.to[1]))),
  };
  const bad = lvs(T, sub, lay, placed);
  if (bad.length) return { error: `the board does not do what the module does: ${bad[0]}` };
  const ents = stamp.entries.map(e => {
    const o = { type: e.type, x: e.dx, y: e.dy, dir: e.dir, flip: !!e.flip };
    if (e.type === "belt") o.seed = e.seed ?? null;
    if (e.type === "under") { o.exit = !!e.exit; o.partner = e.partner ?? null; }
    if (e.type !== "belt" && e.type !== "under") {
      const row = rowOf(e);
      if (memberOfRow.has(row)) o.m = memberOfRow.get(row);
      else { o.dockFor = dockTo.get(row); o.emit = e.emit; }
    }
    return o;
  });
  const direct = [...lay.direct].map(e => `${e.from[0]}.${e.from[1]}>${e.to[0]}.${e.to[1]}`);
  // The box takes in the pins, which may sit outside the machines' box.
  let x0 = 0, y0 = 0, x1 = stamp.w - 1, y1 = stamp.h - 1;
  for (const p of pins) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
  return { entry: {
    sig: inst.sig, type: inst.type, w: x1 - x0 + 1, h: y1 - y0 + 1,
    ents: ents.map(e => ({ ...e, x: e.x - x0, y: e.y - y0 })),
    pins: pins.map(p => ({ port: p.port, x: p.x - x0, y: p.y - y0, ...(p.port[0] === "i" ? { face: p.face } : {}) })),
    direct, hand: true,
  } };
}

// A module compacted by dense.js (pins mode) as an entry: machines and
// docked Sources by member, belts and tunnels as laid, its pins and the
// internal edges it made as hand-offs.
export function entryFromDense(d, sub, inst) {
  const nMem = inst.members.length;
  const ents = d.entries.map(e => {
    const o = { type: e.type, x: e.dx, y: e.dy, dir: e.dir, flip: !!e.flip };
    if (e.type === "belt") o.seed = e.seed ?? null;
    if (e.type === "under") { o.exit = !!e.exit; o.partner = e.partner; }
    if (e.node !== undefined && e.node < nMem) o.m = e.node;
    if (e.constFor) { o.dockFor = [e.constFor[0], e.constFor[1]]; o.emit = e.emit; }
    return o;
  });
  const pins = [
    ...d.pins.ins.map(p => ({ port: `i${sub.nodes[p.node].index}`, x: p.x, y: p.y, face: p.face })),
    ...d.pins.outs.map(p => ({ port: `o${sub.nodes[p.node].index}`, x: p.x, y: p.y })),
  ];
  const direct = [...d.direct].filter(e => e.from[0] < nMem && e.to[0] < nMem).map(e => `${e.from[0]}.${e.from[1]}>${e.to[0]}.${e.to[1]}`);
  return { sig: inst.sig, type: inst.type, w: d.w, h: d.h, ents, pins, direct, dense: true };
}

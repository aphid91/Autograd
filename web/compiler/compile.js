// The compiler's front door: source text -> a stamp the board pastes. Pure.
//
//   compile(T, source) -> { prog, net, lay, stamp, pins, census }   pins: the
//   stubs, { ins, outs: [{ name, x, y }] }, in the stamp's frame
//   throws CompileError { msg, line, col } for a mistake in the source
//
// The stamp is the app's own (stamp.js): machines, belts and underground
// pairs, plus a label at each input and output stub naming it. Each input
// is a belt stub on the stamp's left edge whose tail is open: point a belt
// into it from the west. Each output is a stub on the right edge that ends
// facing east: continue it with a belt. The block takes one value from
// every input per activation and gives one to every output.

import { parse } from "./parse.js";
import { lower, census } from "./lower.js";
import { layout } from "./layout.js";
import { makeStamp } from "../stamp.js";
import { layerName, layerColour } from "./modules.js";

const LABEL_SIZE = 0;                      // notes.js TEXT_SIZES[0]: 0.5 cells
const IN_COLOUR = 3, OUT_COLOUR = 2;       // notes.js PALETTE: cyan, green

function label(text, x, y, colour, right) {
  const h = 0.85, w = Math.max(1.5, 0.32 * text.length + 0.5);
  // Just above the stub's cell, flush with the stamp's edge.
  return { kind: "text", colour, size: LABEL_SIZE, text, rect: [right ? x + 1 - w : x, y + 1 + h, w, h] };
}

export function compile(T, source, opts = {}) {
  const prog = parse(source);
  const net = lower(T, prog, opts.lower);
  const lay = layout(T, net, opts.layout);
  // Each module type on a layer of its own name: a machine (and the
  // constants docked on it) by its module, a belt when both its ends are in
  // the same one. Everything else goes on whatever layer is current.
  const modOf = new Map(net.nodes.filter(n => n.mod !== undefined).map(n => [n.id, n.mod]));
  const ref = (m) => (m === undefined ? undefined : { name: layerName(net.modules[m].type), colour: layerColour(net.modules[m].type) });
  const entries = lay.entries.map(({ node, constFor, edge, ...e }) => {
    let m;
    if (node !== undefined) m = modOf.get(node);
    else if (constFor) m = modOf.get(constFor[0]);
    else if (edge && modOf.get(edge.from[0]) !== undefined && modOf.get(edge.from[0]) === modOf.get(edge.to[0])) m = modOf.get(edge.from[0]);
    const layerRef = opts.layers === false ? undefined : ref(m);
    return layerRef ? { ...e, layerRef } : e;
  });
  const notes = [
    ...lay.pins.ins.map(p => label(p.name, p.x, p.y, IN_COLOUR, false)),
    ...lay.pins.outs.map(p => label(p.name, p.x, p.y, OUT_COLOUR, true)),
  ];
  const { stamp, origin: [sx, sy] } = makeStamp(T, entries, notes);
  // The stubs in the stamp's own frame (makeStamp moves the box to 0, 0).
  const shift = (p) => ({ name: p.name, x: p.x - sx, y: p.y - sy });
  const pins = { ins: lay.pins.ins.map(shift), outs: lay.pins.outs.map(shift) };
  return { prog, net, lay, stamp, pins, census: census(net) };
}

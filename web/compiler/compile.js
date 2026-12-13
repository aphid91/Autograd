// The compiler's front door: source text -> a stamp the board pastes. Pure.
//
//   compile(T, source) -> { prog, net, lay, stamp, pins, census }   pins: the
//   stubs, { ins, outs: [{ name, x, y }] }, in the stamp's frame
//   throws CompileError { msg, line, col } for a mistake in the source
//
// The stamp is the app's own (stamp.js): machines, belts and underground
// pairs, plus a label at each input and output stub naming it. Each stub is
// a belt on an edge of the stamp, wherever the layout found best: an input's
// tail is open to the outside (point a belt into it across that edge), an
// output ends facing out of the stamp (continue it with a belt). The block takes one value from
// every input per activation and gives one to every output.

import { parse } from "./parse.js";
import { lower, census } from "./lower.js";
import { layout } from "./layout.js";
import { lowerIn } from "./domain.js";
import { fillLibrary } from "./library.js";
import { makeStamp } from "../stamp.js";
import { layerName, layerColour } from "./modules.js";

const LABEL_SIZE = 0;                      // notes.js TEXT_SIZES[0]: 0.5 cells
const IN_COLOUR = 3, OUT_COLOUR = 2;       // notes.js PALETTE: cyan, green

// A stub's label, beside its cell on the outside of the box's edge where it
// can: above it on the east and west edges (flush with that edge), and past
// it on the north and south ones. `side` is the stub's outward direction.
function label(text, x, y, colour, side) {
  const h = 0.85, w = Math.max(1.5, 0.32 * text.length + 0.5);
  const rect = side === 0 ? [x + 1 - w, y + 1 + h, w, h]     // east: above, flush right
    : side === 2 ? [x, y + 1 + h, w, h]                       // west: above, flush left
    : side === 1 ? [x + 0.5 - w / 2, y + 1 + h, w, h]         // north: above
    : [x + 0.5 - w / 2, y, w, h];                             // south: below
  return { kind: "text", colour, size: LABEL_SIZE, text, rect };
}

// opts.domain: "float" (every value, bit for bit; the default), "int" or
// "bool" -- the contracts domain.js describes, which allow smaller circuits.
// opts.lower and opts.layout go to lower() and layout().
export function compile(T, source, opts = {}) {
  const prog = parse(source);
  const net = opts.domain && opts.domain !== "float" ? lowerIn(T, prog, opts.domain) : lower(T, prog, opts.lower);
  // opts.blocks: every module a block -- the library's layout of its
  // signature (opts.library, a Map), or one laid out alone now.
  let layOpts = opts.layout;
  if (opts.blocks) {
    const lib = new Map(opts.library || []);
    fillLibrary(T, net, lib, { tries: 2 });
    layOpts = { ...opts.layout, library: lib };
  }
  const lay = layout(T, net, layOpts);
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
    ...lay.pins.ins.map(p => label(p.name, p.x, p.y, IN_COLOUR, p.side ?? 2)),
    ...lay.pins.outs.map(p => label(p.name, p.x, p.y, OUT_COLOUR, p.side ?? 0)),
  ];
  const { stamp, origin: [sx, sy] } = makeStamp(T, entries, notes);
  // The stubs in the stamp's own frame (makeStamp moves the box to 0, 0).
  const shift = (p) => ({ name: p.name, x: p.x - sx, y: p.y - sy, side: p.side });
  const pins = { ins: lay.pins.ins.map(shift), outs: lay.pins.outs.map(shift) };
  return { prog, net, lay, stamp, pins, census: census(net) };
}

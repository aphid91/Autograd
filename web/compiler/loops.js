// Loop weights: a belt inside a loop is travelled once per iteration, so a
// tile of it costs the layout that many tiles of a belt travelled once per
// execution. Pure; compile.js sets them on the netlist's edges (`lw`) and
// layout.js / dense.js weigh each run's length by them.
//
// The lowering says which loops each node was built in (node.loops, ids into
// net.loops) and how many times each loop runs per entry when the compiler
// knows (loop.trips; lower.js tripsOf()). A forever loop is the program's
// execution itself, so it weighs 1; a loop whose count the program's inputs
// decide weighs `guess` (the player's dial); a known count weighs that count
// (at least 1). Nested loops multiply.
//
// A run is in the loops both of its ends are in. An end that is a program
// input or output is a stream read or written once per time the machine at
// the other end runs, so it takes that machine's loops; a seed's run carries
// its token once and weighs 1; and a run into a loop variable's entry lane
// (node.entryCh) is never in the loop it enters. Machines the lowering did
// not make inside a loop -- copy forks, and the machines a rewrite
// (domain.js, modlib.js) put in -- take the loops all their neighbours share.

export function loopFactor(loop, guess) {
  if (!loop || loop.forever) return 1;
  return loop.trips === null || loop.trips === undefined ? guess : Math.max(1, loop.trips);
}

// -> Map(edge -> weight), for every edge of `net`.
export function loopWeights(net, guess = 1) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const loops = new Map((net.loops || []).map(l => [l.id, l]));
  const io = (n) => n.type === "input" || n.type === "output" || n.type === "seed";
  // Tags: a node's loops, as a Set; undefined while not known.
  const tags = new Map();
  for (const n of net.nodes) if (!io(n) && n.loops) tags.set(n.id, new Set(n.loops));
  // Neighbours as (node, entered): `entered` is the loop a run into a loop
  // variable's entry lane enters, which the run is not in.
  const inner = (n) => (n.loops?.length ? n.loops[n.loops.length - 1] : undefined);
  const enters = (e) => { const b = byId.get(e.to[0]); return b.entryCh === e.to[1] ? inner(b) : undefined; };
  const nbrs = new Map(net.nodes.map(n => [n.id, []]));
  for (const e of net.edges) { const x = enters(e); nbrs.get(e.from[0]).push([e.to[0], x]); nbrs.get(e.to[0]).push([e.from[0], undefined]); }
  // Untagged machines: the loops their tagged machine neighbours share; and
  // a machine with none (made outside every loop, or out of reach) is in no
  // loop. Repeated, since a chain of forks learns its tags one hop at a time.
  const untagged = net.nodes.filter(n => !io(n) && !tags.has(n.id));
  for (let pass = 0; pass < untagged.length + 1; pass++) {
    let changed = false;
    for (const n of untagged) {
      if (tags.has(n.id)) continue;
      let common = null;
      for (const [m, entered] of nbrs.get(n.id)) {
        let t = tags.get(m);
        if (!t) continue;
        if (entered !== undefined) { t = new Set(t); t.delete(entered); }
        common = common ? new Set([...common].filter(x => t.has(x))) : new Set(t);
      }
      if (common) { tags.set(n.id, common); changed = true; }
    }
    if (!changed) break;
  }
  const none = new Set();
  const of = (id) => tags.get(id) || none;
  const w = new Map();
  for (const e of net.edges) {
    const a = byId.get(e.from[0]), b = byId.get(e.to[0]);
    let shared;
    if (a.type === "seed") shared = none;
    else if (io(a)) shared = of(b.id);
    else if (io(b)) shared = of(a.id);
    else { const tb = of(b.id); shared = new Set([...of(a.id)].filter(x => tb.has(x))); }
    // A loop variable's entry lane takes a value once per entry, so it is
    // not in the loop it enters (however its feeder was made: a constant's
    // trigger is built inside the loop).
    const x = enters(e);
    if (x !== undefined) { shared = new Set(shared); shared.delete(x); }
    let f = 1;
    for (const l of shared) f *= loopFactor(loops.get(l), guess);
    w.set(e, f);
  }
  return w;
}

// The dial: 1..32, curved so the low end -- where a step is a large change --
// has most of the travel (2^(5p): the middle is about 5.7).
export const LOOP_GUESS_MAX = 32;
export function guessFromSlider(p) {
  const v = Math.pow(LOOP_GUESS_MAX, Math.min(1, Math.max(0, p)));
  return v < 2 ? Math.round(v * 20) / 20 : v < 8 ? Math.round(v * 10) / 10 : Math.round(v * 2) / 2;
}
export function guessToSlider(v) { return Math.log(Math.min(LOOP_GUESS_MAX, Math.max(1, v))) / Math.log(LOOP_GUESS_MAX); }

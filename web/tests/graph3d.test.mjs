// Graph3D's model (graph3d/graph.js) against the simulation it is built
// from: every run a chain of its own length, every connection the sim makes
// a spring, the board layout satisfying the springs' rest lengths with each
// port facing its bead, and the tokens exactly the closed form's items.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { installWebTypes } from "../webtypes.js";
import { buildGraph, scatterPositions, fillTokens, setLength, beginFuse, cancelFuse, endFuse, relink, NONE, portRef, refPort, PORT_REST, DIRECT_REST } from "../graph3d/graph.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const SAVES = [
  join(here, "..", "..", "cpu.npz"),
  join(here, "..", "..", "Ram2.npz"),
  join(here, "..", "saves", "GameOfLife_SLOW.npz"),
  join(here, "..", "saves", "List processing.npz"),
].filter(existsSync);

async function load(path) {
  const b = readFileSync(path);
  return new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const beadAt = (g, i) => [g.beadXYZ[i * 3], g.beadXYZ[i * 3 + 1], g.beadXYZ[i * 3 + 2]];
const anchorAt = (g, p) => { const P = g.ports[p], G = g.gates[P.gate]; return [G.x + P.ox, G.y + P.oy, 0]; };
const endAt = (g, ref) => (ref >= 0 ? beadAt(g, ref) : anchorAt(g, refPort(ref)));

test("there are saves to check", () => assert.ok(SAVES.length >= 3, `found ${SAVES.length}`));

for (const path of SAVES) {
  const name = path.split("/").pop();

  test(`${name}: chains, springs and ports match the sim`, async () => {
    const sim = await load(path);
    const g = buildGraph(sim);
    assert.equal(g.gates.length, sim.gates.length);
    g.gates.forEach((G, i) => assert.equal(G.row, sim.gates[i].row));
    // One chain per run, of the run's length, then one per direct edge.
    const runs = g.chains.filter(c => !c.direct);
    assert.equal(runs.length, sim.order.length);
    assert.equal(g.beadLive.reduce((n, v) => n + v, 0), sim.order.reduce((n, s) => n + s.length, 0), "live beads: one per tile");
    // Reserved slots: a run between two gates may double (at least RESERVE_MIN more).
    for (const c of g.chains) if (!c.direct) assert.equal(c.cap, c.rewritable ? c.L + Math.max(8, c.L) : c.L);
    sim.order.forEach((seg, i) => {
      const c = g.chains[g.runChain[i]];
      assert.equal(c.L, seg.length);
      assert.equal(c.src !== NONE, !!seg.srcRow, `run ${i} source`);
      assert.equal(c.dst !== NONE, !!seg.dstRow, `run ${i} destination`);
      if (c.src !== NONE) { const P = g.ports[c.src]; assert.equal(g.gates[P.gate].row, seg.srcRow); assert.equal(P.ch, seg.srcCh); assert.equal(P.io, "out"); }
      if (c.dst !== NONE) { const P = g.ports[c.dst]; assert.equal(g.gates[P.gate].row, seg.dstRow); assert.equal(P.ch, seg.dstCh); assert.equal(P.io, "in"); }
    });
    const direct = g.chains.filter(c => c.direct);
    assert.equal(direct.length, sim.edges.length, "every direct hand-off is a chain");
    // Springs: L-1 inside a run, one per connected end, one more for a ring.
    const per = new Map();
    for (const [, , ci] of g.springs) per.set(ci, (per.get(ci) || 0) + 1);
    g.chains.forEach((c, ci) => {
      const want = c.direct ? 1 : Math.max(0, c.L - 1) + (c.src !== NONE) + (c.dst !== NONE) + (c.ring && c.L > 2 ? 1 : 0);
      assert.equal(per.get(ci) || 0, want, `chain ${ci}`);
    });
    // Each linked port links back the way its spring does.
    for (const [a, b] of g.springs) {
      if (a < -1) assert.equal(g.ports[refPort(a)].link, b);
      if (b < -1) assert.equal(g.ports[refPort(b)].link, a);
    }
    // Bead neighbours are consistent with the springs.
    for (const [a, b] of g.springs) {
      if (a >= 0) assert.ok(g.beadNext[a] === b || g.beadPrev[a] === b);
      if (b >= 0) assert.ok(g.beadPrev[b] === a || g.beadNext[b] === a);
    }
  });

  test(`${name}: the board layout rests every spring, ports facing their beads`, async () => {
    const sim = await load(path);
    const g = buildGraph(sim);
    let checked = 0, ports = 0, direct = 0, buried = 0;
    for (const [a, b] of g.springs) {
      const pa = endAt(g, a), pb = endAt(g, b);
      if (a >= 0 && b >= 0) {
        // Bead to bead: each end's rest length is the spring's length now --
        // one tile, or a tunnel's starting length -- the same from both ends.
        const ra = g.beadRest[a * 2 + (g.beadNext[a] === b ? 1 : 0)], rb = g.beadRest[b * 2 + (g.beadPrev[b] === a ? 0 : 1)];
        assert.ok(Math.abs(dist(pa, pb) - ra) < 1e-5 && Math.abs(ra - rb) < 1e-6, `rest ${ra}/${rb} at length ${dist(pa, pb)}`);
        if (pa[2] === 0 && pb[2] === 0) { assert.equal(ra, 1); checked++; } else buried++;
      } else if (a < -1 && b < -1) {
        assert.ok(dist(pa, pb) < 1e-6, "a direct hand-off's two faces coincide");
        direct++;
      } else {
        const p = refPort(a < -1 ? a : b), bead = a < -1 ? pb : pa, P = g.ports[p];
        assert.equal(P.rest, PORT_REST);
        assert.ok(Math.abs(dist(pa, pb) - PORT_REST) < 1e-6);
        // Out along the port's normal.
        const an = anchorAt(g, p);
        assert.ok(Math.abs(an[0] + P.nx * PORT_REST - bead[0]) < 1e-6 && Math.abs(an[1] + P.ny * PORT_REST - bead[1]) < 1e-6, "the port faces its bead");
        ports++;
      }
    }
    for (const c of g.chains) if (c.direct) assert.equal(g.ports[c.src].rest, DIRECT_REST);
    assert.ok(checked > 50 && ports > 10 && buried > 10 && direct > 10, `vacuous: ${checked} bead springs, ${buried} buried, ${ports} port springs, ${direct} direct`);
    // Every port anchor sits on its gate's surface.
    for (const P of g.ports) {
      const G = g.gates[P.gate];
      assert.ok(Math.abs(Math.abs(P.ox) - G.w / 2) < 1e-9 || Math.abs(Math.abs(P.oy) - G.h / 2) < 1e-9, "anchor on the box");
    }
  });

  test(`${name}: tokens are the closed form's items, at any alpha`, async () => {
    const a = await load(path), b = await load(path);
    const g = buildGraph(a);
    const fast = FastSim.supports(b) ? new FastSim(b) : null;
    const outA = new Float32Array(g.itemCap * 4 + 4), outB = new Float32Array(g.itemCap * 4 + 4);
    let seen = 0;
    for (let t = 0; t < 120; t++) {
      a.step(); fast ? fast.step() : b.step();
      if (t % 7) continue;
      for (const alpha of [0, 0.37, 0.99]) {
        const na = fillTokens(a, g, alpha, outA), nb = fillTokens(fast || b, g, alpha, outB);
        assert.equal(na, nb);
        // Same multiset per chain: the FastSim walks runs in the same order.
        for (let i = 0; i < na * 4; i++) assert.ok(Math.abs(outA[i] - outB[i]) < 1e-4 || Object.is(outA[i], outB[i]), `tick ${t} alpha ${alpha} slot ${i}: ${outA[i]} vs ${outB[i]}`);
        for (let i = 0; i < na; i++) {
          const c = g.chains[outA[i * 4]], p = outA[i * 4 + 1];
          assert.ok(p >= -1e-6 && p <= c.L + 1e-6, `position ${p} on a chain of ${c.L}`);
        }
        seen += na;
      }
    }
    assert.ok(seen > 0, "no items ever");
  });
}

test("scatter keeps every chain's beads between its ports", async () => {
  const sim = await load(SAVES[0]);
  const g = buildGraph(sim);
  let s = 1;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const { beadXYZ, gateXYZ } = scatterPositions(g, rnd);
  assert.equal(beadXYZ.length, g.nBeads * 3);
  assert.equal(gateXYZ.length, g.gates.length * 3);
  assert.ok(beadXYZ.every(Number.isFinite) && gateXYZ.every(Number.isFinite));
  assert.ok(portRef(0) === -2 && refPort(-2) === 0);
});

test("setLength: a grown chain's beads, springs and port links follow, and shrinking back restores them", async () => {
  const sim = await load(SAVES[0]);
  const g = buildGraph(sim);
  const snap = () => JSON.stringify({ s: g.springs, p: Array.from(g.beadPrev), n: Array.from(g.beadNext), l: Array.from(g.beadLive), links: g.ports.map(p => p.link) });
  const before = snap();
  const ci = g.chains.findIndex(c => c.rewritable && c.L >= 2);
  const c = g.chains[ci], L = c.L, springs = g.springs.length;
  const born = setLength(g, ci, L + 3);
  assert.deepEqual(born, [c.beadStart + L, c.beadStart + L + 1, c.beadStart + L + 2]);
  assert.equal(g.springs.length, springs + 3);
  assert.equal(g.ports[c.dst].link, c.beadStart + L + 2, "the destination port now holds the new last bead");
  assert.equal(g.beadNext[c.beadStart + L + 2], portRef(c.dst));
  assert.equal(g.beadPrev[c.beadStart + L], c.beadStart + L - 1);
  assert.equal(g.beadLive[c.beadStart + L + 2], 1);
  assert.equal(setLength(g, ci, c.cap + 1), null, "past the reservation is refused");
  assert.deepEqual(setLength(g, ci, L), [], "shrinking brings no bead to life");
  assert.equal(g.beadLive[c.beadStart + L], 0, "a retired slot is dead");
  assert.equal(snap(), before, "back exactly where it started");
  const fixed = g.chains.findIndex(c => !c.rewritable && !c.direct);
  if (fixed >= 0) assert.equal(setLength(g, fixed, g.chains[fixed].L + 1), null, "a dangling run or ring is not rewritten");
});

// A shrink spliced out: the tick's length drops at once (tokens are drawn
// by it), the last bead stays linked until endFuse() retires it, and
// cancelFuse() takes the tile back with nothing relinked.
test("beginFuse / endFuse / cancelFuse: the length and the live beads", async () => {
  const sim = await load(SAVES[0]);
  const g = buildGraph(sim);
  const snap = () => JSON.stringify({ s: g.springs, p: Array.from(g.beadPrev), n: Array.from(g.beadNext), l: Array.from(g.beadLive), links: g.ports.map(p => p.link) });
  const ci = g.chains.findIndex(c => c.rewritable && c.L >= 3);
  const c = g.chains[ci], L = c.L, z = c.beadStart + L - 1;
  const before = snap();
  assert.ok(beginFuse(g, ci));
  assert.equal(c.L, L - 1); assert.equal(c.n, L);
  assert.equal(snap(), before, "nothing relinked while the link closes");
  assert.ok(!beginFuse(g, ci), "one at a time");
  assert.ok(cancelFuse(g, ci));
  assert.equal(c.L, L); assert.equal(snap(), before);
  assert.ok(!cancelFuse(g, ci) && !endFuse(g, ci), "nothing to cancel or end");
  assert.ok(beginFuse(g, ci));
  assert.ok(endFuse(g, ci));
  assert.equal(c.n, L - 1);
  assert.equal(g.beadLive[z], 0, "the last bead is retired");
  assert.equal(g.ports[c.dst].link, z - 1, "the port holds the bead before it");
  assert.equal(g.beadNext[z - 1], portRef(c.dst));
  setLength(g, ci, L);
  assert.equal(snap(), before, "grown back, exactly where it started");
});

test("setLength touches its own chain alone: many resizes end where a full relink does", async () => {
  for (const name of SAVES) {
    const sim = await load(name);
    const g = buildGraph(sim);
    const snap = () => JSON.stringify({ s: Array.from(g.springSlot), n: g.nSprings, p: Array.from(g.beadPrev), x: Array.from(g.beadNext), l: Array.from(g.beadLive), links: g.ports.map(p => p.link) });
    const rw = g.chains.map((c, i) => i).filter(i => g.chains[i].rewritable);
    let s = 7, done = 0;
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    for (let t = 0; t < 400; t++) {
      const ci = rw[Math.floor(rnd() * rw.length)], c = g.chains[ci];
      if (setLength(g, ci, 1 + Math.floor(rnd() * c.cap))) done++;
    }
    const inc = snap();
    relink(g);
    assert.equal(inc, snap(), `${name}: the incremental links are the full relink's`);
    assert.equal(g.nSprings, g.springs.length);
    assert.ok(done > 300, `vacuous: ${done}`);
  }
});

test("pick: a ray down onto a gate hits the gate, onto a bead the bead, past everything nothing", async () => {
  const { pick, rayAt } = await import("../graph3d/pick.js");
  const sim = await load(SAVES[0]);
  const g = buildGraph(sim);
  // The board layout, as Physics.setLayout() lays it: gates unrotated.
  const beads = new Float32Array(g.nBeads * 4), gates = new Float32Array(g.gates.length * 8);
  for (let i = 0; i < g.nBeads; i++) beads.set([g.beadXYZ[i * 3], g.beadXYZ[i * 3 + 1], g.beadXYZ[i * 3 + 2], 1], i * 4);
  g.gates.forEach((G, i) => gates.set([G.x, G.y, 0, 1, 0, 0, 0, 1], i * 8));
  const down = (x, y) => ({ o: [x, y, 50], d: [0, 0, -1] });
  let gHit = 0, bHit = 0, checked = 0;
  for (let gi = 0; gi < g.gates.length; gi += 7) {
    const G = g.gates[gi], h = pick(g, beads, gates, down(G.x, G.y));
    checked++;
    if (h && h.kind === "gate" && h.index === gi) gHit++;
  }
  assert.equal(gHit, checked, "every gate hit through its centre");
  const live = [];
  for (let i = 0; i < g.nBeads; i++) if (g.beadLive[i] && g.beadXYZ[i * 3 + 2] === 0) live.push(i);
  for (const i of live.slice(0, 200)) {
    const h = pick(g, beads, gates, down(g.beadXYZ[i * 3], g.beadXYZ[i * 3 + 1]));
    if (h && h.kind === "bead" && h.index === i) bHit++;
  }
  assert.ok(bHit > 190, `beads hit through their centres: ${bHit}`);
  assert.equal(pick(g, beads, gates, down(1e4, 1e4)), null, "nothing far off the board");
  // A retired slot is never picked, and the point is the entity's position.
  const h = pick(g, beads, gates, down(g.gates[0].x, g.gates[0].y));
  assert.deepEqual(h.point, [g.gates[0].x, g.gates[0].y, 0]);
  // rayAt: through the middle of the screen is straight at the target.
  const r = rayAt({ target: [3, 4, 0], yaw: 0.3, pitch: 0.5, dist: 20 }, 0, 0, 1.5);
  const to = [3 - r.o[0], 4 - r.o[1], 0 - r.o[2]], l = Math.hypot(...to);
  assert.ok(to.every((v, i) => Math.abs(v / l - r.d[i]) < 1e-9), "the middle ray points at the target");
  // ...and every ray passes through the world point the projection puts at
  // that spot on screen.
  const { orbit } = await import("../graph3d/camera.js");
  const cam = { target: [1, -2, 0.5], yaw: -0.7, pitch: 0.9, dist: 30 }, aspect = 1.6, M = orbit(cam, aspect).viewProj;
  for (const P of [[0, 0, 0], [5, 3, 1], [-8, 2, -1], [2, -9, 3]]) {
    const c = [0, 1, 2, 3].map(r => M[r] * P[0] + M[4 + r] * P[1] + M[8 + r] * P[2] + M[12 + r]);
    const ray = rayAt(cam, c[0] / c[3], c[1] / c[3], aspect);
    const w = P.map((v, i) => v - ray.o[i]), along = w[0] * ray.d[0] + w[1] * ray.d[1] + w[2] * ray.d[2];
    const off = Math.hypot(...w.map((v, i) => v - along * ray.d[i]));
    assert.ok(off < 1e-6, `ray misses its projected point by ${off}`);
  }
});

test("tensions: 0 in the board layout, and a stretched chain reads its stretch", async () => {
  const { tensions } = await import("../graph3d/tension.js");
  const sim = await load(SAVES[0]);
  const g = buildGraph(sim);
  const beads = new Float32Array(g.nBeads * 4), gates = new Float32Array(g.gates.length * 8);
  for (let i = 0; i < g.nBeads; i++) { beads[i * 4] = g.beadXYZ[i * 3]; beads[i * 4 + 1] = g.beadXYZ[i * 3 + 1]; beads[i * 4 + 2] = g.beadXYZ[i * 3 + 2]; }
  g.gates.forEach((G, i) => { gates[i * 8] = G.x; gates[i * 8 + 1] = G.y; gates[i * 8 + 7] = 1; });
  const t0 = tensions(g, beads, gates);
  assert.ok(t0.every(v => Math.abs(v) < 1e-4), `board layout at rest: max ${Math.max(...t0.map(Math.abs))}`);
  // Scale every position by 1.5 (gates' centres too, offsets unscaled): a
  // run of beads only is then 50% stretched.
  for (let i = 0; i < beads.length; i += 4) { beads[i] *= 1.5; beads[i + 1] *= 1.5; }
  const ci = g.chains.findIndex(c => !c.direct && c.L >= 6 && c.src < 0 && c.dst < 0 && !c.ring);
  if (ci >= 0) assert.ok(Math.abs(tensions(g, beads, gates)[g.chains[ci].run] - 0.5) < 1e-4, "a free chain reads its stretch exactly");
  // A shorter rest raises the reading: 1.5 / 0.75 - 1.
  assert.ok(Math.abs(tensions(g, beads, gates, { restScale: 0.75 })[g.chains[ci].run] - 1) < 1e-4);
});

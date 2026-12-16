// How stretched each run's noodle is, from positions read back off the GPU
// (Physics.read()): (its length / its rest length) - 1, per run -- 0 at
// rest, 0.3 thirty percent too long, negative when bunched up. For the
// rewriter's tension rule (rewrite.js) and nothing per frame: a readback a
// few times a second is plenty for a rule decided once a window. Pure.
//
// The length counts every spring of the chain: port to first bead, bead to
// bead, last bead to port. The rest length is what the solver is holding
// each to -- the bead's rest (a tunnel's own) times the segment length and
// the chain's easing factor (Physics.easeMul()), a port's half-tile times the
// segment length.

function qrot(q, v) {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

// `beads`: nB * 4 (xyz, w); `gates`: nG * 8 (p xyz, invM, q xyzw).
// `scale(g)`: a gate's size factor (the global gate scale times its own);
// `mul(c)`: chain c's rest-easing factor. Returns a Float32Array per run.
export function tensions(graph, beads, gates, { restScale = 1, scale = () => 1, mul = () => 1 } = {}) {
  const out = new Float32Array(graph.runChain.length);
  const bead = (i) => [beads[i * 4], beads[i * 4 + 1], beads[i * 4 + 2]];
  const anchor = (p) => {
    const P = graph.ports[p], g = P.gate, s = scale(g);
    const q = [gates[g * 8 + 4], gates[g * 8 + 5], gates[g * 8 + 6], gates[g * 8 + 7]];
    const o = qrot(q, [P.ox * s, P.oy * s, 0]);
    return [gates[g * 8] + o[0], gates[g * 8 + 1] + o[1], gates[g * 8 + 2] + o[2]];
  };
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  graph.runChain.forEach((ci, run) => {
    const c = graph.chains[ci], s = c.beadStart, L = c.L, m = mul(ci);
    if (!(L > 0)) return;
    let len = 0, rest = 0;
    for (let k = 0; k + 1 < L; k++) {
      len += dist(bead(s + k), bead(s + k + 1));
      rest += graph.beadRest[(s + k) * 2 + 1] * restScale * m;
    }
    if (c.src >= 0) { len += dist(anchor(c.src), bead(s)); rest += graph.ports[c.src].rest * restScale; }
    if (c.dst >= 0) { len += dist(bead(s + L - 1), anchor(c.dst)); rest += graph.ports[c.dst].rest * restScale; }
    out[run] = rest > 0 ? len / rest - 1 : 0;
  });
  return out;
}

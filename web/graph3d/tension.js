// How stretched each run's noodle is, from positions read back off the GPU
// (Physics.read()): (its length / its rest length) - 1, per run -- 0 at
// rest, 0.3 thirty percent too long, negative when bunched up. For the
// rewriter's tension rule (rewrite.js) and nothing per frame: a readback a
// few times a second is plenty for a rule decided once a window. Pure.
//
// The length counts every spring of the chain: port to first bead, bead to
// bead, last bead to port -- over its live beads (`n`: one more than its
// length while a shrink is being spliced out). The rest length is what the
// solver is holding each to: `restAt(bead, side)` (Physics.restAt(), the
// link's ramped rest, unscaled), times the segment length. Without it, the
// graph's own rests (a bead's one tile or a tunnel's, a port's half-tile).

function qrot(q, v) {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

// `beads`: nB * 4 (xyz, w); `gates`: nG * 8 (p xyz, invM, q xyzw).
// `scale(g)`: a gate's size factor (the global gate scale times its own).
// Returns a Float32Array per run.
export function tensions(graph, beads, gates, { restScale = 1, scale = () => 1, restAt = null } = {}) {
  const own = (i, side) => {
    const j = side ? graph.beadNext[i] : graph.beadPrev[i];
    return j <= -2 ? graph.ports[-2 - j].rest : graph.beadRest[i * 2 + side];
  };
  const rOf = restAt || own;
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
    const c = graph.chains[ci], s = c.beadStart, L = c.n ?? c.L;
    if (!(L > 0)) return;
    let len = 0, rest = 0;
    for (let k = 0; k + 1 < L; k++) {
      len += dist(bead(s + k), bead(s + k + 1));
      rest += rOf(s + k, 1) * restScale;
    }
    if (c.src >= 0) { len += dist(anchor(c.src), bead(s)); rest += rOf(s, 0) * restScale; }
    if (c.dst >= 0) { len += dist(bead(s + L - 1), anchor(c.dst)); rest += rOf(s + L - 1, 1) * restScale; }
    out[run] = rest > 0 ? len / rest - 1 : 0;
  });
  return out;
}

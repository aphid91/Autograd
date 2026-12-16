// What a tap on the 3D view hit: the nearest gate or bead along the ray,
// tested against positions read back from the GPU (Physics.read()). Pure,
// so Node tests it (tests/graph3d.test.mjs).
//
//   rayAt(cam, x, y, aspect) -> { o, d }   a ray from the eye through the
//                                         point (x, y) in -1..1, y up
//   pick(graph, beads, gates, ray, opts) -> { kind: "gate"|"bead", index, point, t } | null
//
// A gate is its box (half extents w/2, h/2, 0.5, times its scale) in its own
// frame; a bead a sphere of the noodle's radius -- but never thinner than
// `slop` pixels at its distance, or a thin noodle far away could not be hit.

import { orbit } from "./camera.js";

const FOV_HALF = 0.4;   // render.js's perspective(0.8, ...)

export function rayAt(cam, x, y, aspect) {
  const o = orbit(cam, aspect), th = Math.tan(FOV_HALF);
  const back = o.eye.map((e, i) => e - cam.target[i]), bl = Math.hypot(...back) || 1;
  const d = [0, 1, 2].map(i => -back[i] / bl + o.right[i] * x * th * aspect + o.up[i] * y * th);
  const l = Math.hypot(...d);
  return { o: o.eye, d: d.map(v => v / l) };
}

function qrot(q, v) {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]);
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)];
}

// `beads`: nB * 4 (xyz, w); `gates`: nG * 8 (xyz, invM, q xyzw).
// opts: noodleR, gateScale, scale(g) (a gate's own factor), slop (pixels),
// pxAt(t) (world size of one pixel at distance t along the ray).
export function pick(graph, beads, gates, ray, { noodleR = 0.2, gateScale = 1, scale = () => 1, slop = 10, pxAt = () => 0 } = {}) {
  const { o, d } = ray;
  let best = null;
  const take = (kind, index, t) => { if (t > 0 && (!best || t < best.t)) best = { kind, index, t }; };
  graph.gates.forEach((G, g) => {
    const c = [gates[g * 8], gates[g * 8 + 1], gates[g * 8 + 2]];
    const q = [gates[g * 8 + 4], gates[g * 8 + 5], gates[g * 8 + 6], gates[g * 8 + 7]], qi = [-q[0], -q[1], -q[2], q[3]];
    const sc = gateScale * scale(g), he = [G.w / 2 * sc, G.h / 2 * sc, 0.5 * sc];
    const lo = qrot(qi, [o[0] - c[0], o[1] - c[1], o[2] - c[2]]), ld = qrot(qi, d);
    let tn = -Infinity, tf = Infinity;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(ld[i]) < 1e-12) { if (Math.abs(lo[i]) > he[i]) return; continue; }
      let a = (-he[i] - lo[i]) / ld[i], b = (he[i] - lo[i]) / ld[i];
      if (a > b) [a, b] = [b, a];
      tn = Math.max(tn, a); tf = Math.min(tf, b);
    }
    if (tn <= tf && tf > 0) take("gate", g, tn > 0 ? tn : tf);
  });
  for (let i = 0; i < graph.nBeads; i++) {
    if (!graph.beadLive[i]) continue;
    const oc = [o[0] - beads[i * 4], o[1] - beads[i * 4 + 1], o[2] - beads[i * 4 + 2]];
    const b = oc[0] * d[0] + oc[1] * d[1] + oc[2] * d[2];
    if (b > 0) continue;   // behind the eye
    const r = Math.max(noodleR, slop * pxAt(-b));
    const h = b * b - (oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - r * r);
    if (h < 0) continue;
    take("bead", i, -b - Math.sqrt(h));
  }
  if (!best) return null;
  const at = best.kind === "gate" ? [gates[best.index * 8], gates[best.index * 8 + 1], gates[best.index * 8 + 2]]
    : [beads[best.index * 4], beads[best.index * 4 + 1], beads[best.index * 4 + 2]];
  return { ...best, point: at };
}

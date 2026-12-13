// A continuous pre-placement: machines as rigid bodies, joined pin to pin by
// springs, pushed apart where they overlap, settled by damped dynamics with a
// little noise that cools. Off the grid and free to turn: its answer is only
// a starting point (where each unit goes, and roughly which way it faces),
// which layout.js snaps to the grid and hands to the annealer.
//
// forceSettle(model, opts) -> { x: Float64Array, y, th }   unit centres and angles
//
//   model.units   [{ w, h, x, y, turn }]   size and starting centre; `turn`:
//                 whether it may rotate (a lone machine) or keeps its angle
//   model.pins    [{ u, qx, qy }]   a pin at offset (qx, qy) from unit u's
//                 centre at angle 0; u === -1 is a free point (an input or
//                 output stub), with its position in qx, qy and `side`
//                 -1 (held left of everything) or +1 (held right)
//   model.edges   [[pinA, pinB]]   springs between pins
//
// The springs are linear in distance (a constant pull, like the wire length
// they stand for), not Hooke's law: a quadratic spring lets one long edge
// dominate and drags everything into a clump around it.

export function forceSettle(model, opts = {}) {
  const U = model.units, P = model.pins, E = model.edges;
  const n = U.length;
  const x = new Float64Array(n), y = new Float64Array(n), th = new Float64Array(n);
  const vx = new Float64Array(n), vy = new Float64Array(n), w = new Float64Array(n);
  const fx = new Float64Array(n), fy = new Float64Array(n), tq = new Float64Array(n);
  U.forEach((u, i) => { x[i] = u.x; y[i] = u.y; });
  const px = new Float64Array(P.length), py = new Float64Array(P.length);
  const gx = new Float64Array(P.length), gy = new Float64Array(P.length);   // forces on free pins
  P.forEach((p, i) => { if (p.u < 0) { px[i] = p.qx; py[i] = p.qy; } });
  const mass = U.map(u => Math.sqrt(u.w * u.h));
  const inertia = U.map(u => Math.sqrt(u.w * u.h) * (u.w * u.w + u.h * u.h) / 12);
  const gap = opts.gap ?? 1;
  const steps = opts.steps ?? 1500;
  const kRep = opts.repel ?? 2, kGrav = opts.gravity ?? 0.05, damp = opts.damp ?? 0.6;
  let s = (opts.seed ?? 0) + 12345 >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) - 0.5;
  const dt = opts.dt ?? 1;

  for (let step = 0; step < steps; step++) {
    const heat = Math.max(0, 1 - step / (steps * 0.7));
    fx.fill(0); fy.fill(0); tq.fill(0); gx.fill(0); gy.fill(0);
    // Pin positions.
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.u < 0) continue;
      const c = Math.cos(th[p.u]), sn = Math.sin(th[p.u]);
      px[i] = x[p.u] + c * p.qx - sn * p.qy;
      py[i] = y[p.u] + sn * p.qx + c * p.qy;
    }
    // Springs: a unit pull along each edge, on both pins.
    for (const [a, b] of E) {
      // A stub is pinned to its side of the box, wherever the box ends: its
      // spring pulls vertically only, or it would drag the chain it starts
      // after it for ever.
      const free = P[a].u < 0 || P[b].u < 0;
      const dx = free ? 0 : px[b] - px[a], dy = py[b] - py[a];
      const d = Math.hypot(dx, dy);
      if (d < 1e-6) continue;
      const f = Math.min(1, d) , ux = f * dx / d, uy = f * dy / d;
      for (const [i, sx, sy] of [[a, ux, uy], [b, -ux, -uy]]) {
        const p = P[i];
        if (p.u < 0) { gx[i] += sx; gy[i] += sy; continue; }
        fx[p.u] += sx; fy[p.u] += sy;
        tq[p.u] += (px[i] - x[p.u]) * sy - (py[i] - y[p.u]) * sx;
      }
    }
    // Overlap: boxes (at their current quarter-turn extents) plus the gap
    // push apart along the axis of least intrusion.
    let cx = 0, cy = 0;
    for (let i = 0; i < n; i++) { cx += x[i]; cy += y[i]; }
    cx /= n; cy /= n;
    const ext = (i) => { const q = Math.round(th[i] / (Math.PI / 2)) & 1; return q ? [U[i].h, U[i].w] : [U[i].w, U[i].h]; };
    const ew = new Float64Array(n), eh = new Float64Array(n);
    for (let i = 0; i < n; i++) { const [a, b] = ext(i); ew[i] = a; eh[i] = b; }
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const ox = (ew[i] + ew[j]) / 2 + gap - Math.abs(x[i] - x[j]);
        if (ox <= 0) continue;
        const oy = (eh[i] + eh[j]) / 2 + gap - Math.abs(y[i] - y[j]);
        if (oy <= 0) continue;
        if (ox < oy) {
          const f = kRep * ox * Math.sign(x[i] - x[j] || rnd());
          fx[i] += f; fx[j] -= f;
        } else {
          const f = kRep * oy * Math.sign(y[i] - y[j] || rnd());
          fy[i] += f; fy[j] -= f;
        }
      }
      // A weak pull to the middle keeps the blob round rather than strung out.
      fx[i] += kGrav * mass[i] * Math.sign(cx - x[i]) * Math.min(1, Math.abs(cx - x[i]));
      fy[i] += kGrav * mass[i] * Math.sign(cy - y[i]) * Math.min(1, Math.abs(cy - y[i]));
    }
    // Integrate, with noise that cools.
    for (let i = 0; i < n; i++) {
      vx[i] = damp * vx[i] + dt * (fx[i] / mass[i] + heat * rnd() * 0.5);
      vy[i] = damp * vy[i] + dt * (fy[i] / mass[i] + heat * rnd() * 0.5);
      x[i] += dt * vx[i]; y[i] += dt * vy[i];
      if (U[i].turn) {
        w[i] = damp * w[i] + dt * (tq[i] / inertia[i] + heat * rnd() * 0.05);
        th[i] += dt * w[i];
      }
    }
    // Free pins (the stubs): follow their springs, held beyond the units on
    // their own side.
    let minX = Infinity, maxX = -Infinity;
    for (let i = 0; i < n; i++) { minX = Math.min(minX, x[i] - ew[i] / 2); maxX = Math.max(maxX, x[i] + ew[i] / 2); }
    for (let i = 0; i < P.length; i++) {
      const p = P[i];
      if (p.u >= 0) continue;
      py[i] += dt * gy[i] * 2;
      px[i] = p.side < 0 ? minX - gap - 1 : maxX + gap + 1;
    }
  }
  const io = P.map((p, i) => (p.u < 0 ? { x: px[i], y: py[i] } : null));
  return { x, y, th, io };
}

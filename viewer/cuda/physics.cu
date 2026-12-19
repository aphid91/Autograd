// Graph3D's physics in CUDA: web/graph3d/physics.js's WebGPU passes, pass
// for pass (why each does what it does is written there, and in
// web/graph3d.md, "Physics"). viewer/tests/test_physics.py holds each
// substep to it on this machine's GPU, so a change to one wants the same
// change to the other.
//
// Everything gathers: a thread writes only its own body. Only the hash
// grids use atomics, to hand out places.

struct Params {
  float dt, decay, kick, centre;
  float bend, align, beadR, sphereR;
  u32 nBeads, nGates, nSpheres, hashMask;
  u32 portBase, sphereBase, slots, seed;
  u32 collide; float maxSpeed, gateScale, restScale;
  float relax, cellSize; u32 spare0, spare1;
  float repel, repelCell; u32 gHashMask, spare2;
  float now, easeTau, sizeExp; u32 spare3;
};

// --- random numbers ------------------------------------------------------------
FN u32 pcg(u32 v) {
  const u32 s = v * 747796405u + 2891336453u;
  const u32 w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
FN float unit(u32 h) { return ((float)(h >> 8u) + 0.5f) / 16777216.0f; }
// Three standard normals from a counter (Box-Muller).
FN float3 gauss3(u32 a, u32 b) {
  const u32 h1 = pcg(a ^ pcg(b)), h2 = pcg(h1), h3 = pcg(h2), h4 = pcg(h3);
  const float r1 = sqrtf(-2.0f * logf(unit(h1))), t1 = 6.2831853f * unit(h2);
  const float r2 = sqrtf(-2.0f * logf(unit(h3))), t2 = 6.2831853f * unit(h4);
  return v3(r1 * cosf(t1), r1 * sinf(t1), r2 * cosf(t2));
}

// --- shared maths ----------------------------------------------------------------
FN int3 cellAt(float3 x, float size) {
  return make_int3((int)floorf(x.x / size), (int)floorf(x.y / size), (int)floorf(x.z / size));
}
FN u32 hashOf(int3 c, u32 mask) {
  return (((u32)c.x * 73856093u) ^ ((u32)c.y * 19349663u) ^ ((u32)c.z * 83492791u)) & mask;
}
FN float3 clampSpeed(const Params &P, float3 v) {
  const float s = length(v);
  return s > P.maxSpeed ? v * (P.maxSpeed / s) : v;
}
// A gate's mass and spacing charge scale with its size to the power sizeExp.
FN float massK(const Params &P, const float4 *stat, u32 g) { return powf(fmaxf(stat[g * 2].z, 1e-3f), P.sizeExp); }
FN float chargeOf(const Params &P, const float4 *stat, u32 g) {
  const float4 h = stat[g * 2];
  return powf(fmaxf(h.z, 1e-3f) * sqrtf(fmaxf(4.0f * h.x * h.y, 1.0f)), P.sizeExp);
}

// --- predict: decay, the thermal kick, the centring pull, then move ----------------
KERNEL predict_beads(Params P, float4 *pos, float4 *prev, float4 *vel, const int4 *info) {
  const u32 i = ID;
  if (i >= P.nBeads) return;
  const float4 p = pos[i];
  prev[i] = p;
  if (p.w == 0.0f || info[i].z < 0) return;
  const float4 v = vel[i];
  const u32 n = (u32)asInt(v.w) + 1u;
  float3 u = v3(v) * P.decay + gauss3(i * 2654435761u + P.seed, n) * (P.kick * sqrtf(p.w)) - v3(p) * (P.centre * P.dt);
  u = clampSpeed(P, u);
  vel[i] = v4(u, asFloat((int)n));
  pos[i] = v4(v3(p) + u * P.dt, p.w);
}

KERNEL predict_gates(Params P, float4 *gs, float4 *gprev, float4 *gvel, const float4 *stat) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  const float4 p = gs[g * 2], q = gs[g * 2 + 1];
  gprev[g * 2] = p; gprev[g * 2 + 1] = q;
  if (p.w == 0.0f) return;
  const float mk = massK(P, stat, g), invI = stat[g * 2].w / mk;
  const float4 v = gvel[g * 2], w = gvel[g * 2 + 1];
  const u32 n = (u32)asInt(v.w) + 1u, s = P.seed ^ 0x9e3779b9u;
  float3 lin = v3(v) * P.decay + gauss3(g * 2246822519u + s, n) * (P.kick * sqrtf(p.w / mk)) - v3(p) * (P.centre * P.dt);
  lin = clampSpeed(P, lin);
  const float3 ang = v3(w) * P.decay + gauss3(g * 3266489917u + s, n) * (P.kick * sqrtf(invI));
  gvel[g * 2] = v4(lin, asFloat((int)n));
  gvel[g * 2 + 1] = v4(ang, 0.0f);
  const float4 dq = qmul(v4(ang, 0.0f), q);
  const float h = 0.5f * P.dt;
  gs[g * 2] = v4(v3(p) + lin * P.dt, p.w);
  gs[g * 2 + 1] = normalize(make_float4(q.x + h * dq.x, q.y + h * dq.y, q.z + h * dq.z, q.w + h * dq.w));
}

// --- the contact hash: counts, then `slots` places a bucket -------------------------
KERNEL hash_insert(Params P, const float4 *pos, const float4 *gs, const float4 *stat, u32 *grid, const int4 *info) {
  const u32 i = ID;
  if (i >= P.nBeads + P.nSpheres) return;
  float3 x;
  if (i < P.nBeads) {
    if (info[i].z < 0) return;
    x = v3(pos[i]);
  } else {
    const float4 e = stat[P.sphereBase + i - P.nBeads];
    const int g = asInt(e.w);
    x = v3(gs[g * 2]) + qrot(gs[g * 2 + 1], v3(e) * (P.gateScale * stat[g * 2].z));
  }
  const u32 b = hashOf(cellAt(x, P.cellSize), P.hashMask);
  const u32 k = atomicAdd(&grid[b], 1u);
  if (k < P.slots) grid[P.hashMask + 1u + b * P.slots + k] = i;
}

// A link end's rest length now, unscaled: (target, from, t0, t1), easing.
FN float restNow(const Params &P, float4 r) {
  if (P.now >= r.w) return r.x;
  float t = (P.now - r.z) / (r.w - r.z);
  t = fminf(fmaxf(t, 0.0f), 1.0f);
  t = t * t * (3.0f - 2.0f * t);
  return r.y * (1.0f - t) + r.x * t;
}

// --- one Jacobi sweep: beads and gates read A, write B --------------------------------
struct World {
  const Params &P;
  const float4 *pos, *gs, *stat, *rest;

  FN float restOf(u32 i, u32 side) const { return restNow(P, rest[i * 2 + side]) * P.restScale; }
  // A gate's inverse mass at a point r from its centre, along n.
  FN float gateW(u32 g, float3 r, float3 n) const {
    const float3 c = cross(r, n);
    return (gs[g * 2].w + dot(c, c) * stat[g * 2].w) / massK(P, stat, g);
  }
  FN float4 sphereAt(u32 s) const {   // centre, gate (as an int)
    const float4 e = stat[P.sphereBase + s];
    const int g = asInt(e.w);
    return v4(v3(gs[g * 2]) + qrot(gs[g * 2 + 1], v3(e) * (P.gateScale * stat[g * 2].z)), e.w);
  }
};
struct Anchor { float3 a, n; float rest; u32 g; float3 gp; };
FN Anchor anchorOf(const World &W, u32 p) {
  const float4 *e = W.stat + W.P.portBase + p * 3;
  const u32 g = (u32)asInt(e[0].w);
  const float3 gp = v3(W.gs[g * 2]);
  const float4 gq = W.gs[g * 2 + 1];
  Anchor A = { gp + qrot(gq, v3(e[0]) * (W.P.gateScale * W.stat[g * 2].z)), qrot(gq, v3(e[1])), e[2].x * W.P.restScale, g, gp };
  return A;
}

KERNEL solve_beads(Params P, const float4 *pos, float4 *out, const int4 *info, const float4 *gs, const float4 *stat,
                   const u32 *grid, const float4 *rest) {
  const u32 i = ID;
  if (i >= P.nBeads) return;
  const World W = { P, pos, gs, stat, rest };
  const float4 me = pos[i];
  const float3 x = v3(me);
  const float w = me.w;
  const int4 inf = info[i];
  if (w == 0.0f || inf.z < 0) { out[i] = me; return; }
  float3 acc = v3(0, 0, 0);
  float n = 0.0f;

  // Its two links.
  for (u32 side = 0; side < 2; side++) {
    const int r = side ? inf.y : inf.x;
    if (r == NONE) continue;
    const float rl = W.restOf(i, side);
    float3 q;
    float wo;
    if (r >= 0) { q = v3(pos[r]); wo = pos[r].w; }
    else {
      const Anchor A = anchorOf(W, (u32)(-2 - r));
      q = A.a;
      const float3 d0 = x - q;
      const float l0 = length(d0);
      wo = W.gateW(A.g, q - A.gp, l0 > 1e-6f ? d0 / l0 : A.n);
      // Alignment: toward the point out along the port's normal.
      const float3 t = q + A.n * rl, dt = x - t;
      const float lt = length(dt);
      if (lt > 1e-6f && P.align > 0.0f) {
        const float wt = W.gateW(A.g, t - A.gp, dt / lt);
        acc += -(w / (w + wt)) * lt * (dt / lt) * P.align;
        n += 1.0f;
      }
    }
    const float3 d = x - q;
    const float len = length(d);
    if (len > 1e-6f) { acc += -(w / (w + wo)) * (len - rl) * (d / len); n += 1.0f; }
  }

  // Bending, reciprocal: this bead's share of the constraint centred on it
  // and of the two centred on its neighbours, so no net force appears.
  if (P.bend > 0.0f) {
    if (inf.x >= 0 && inf.y >= 0) {
      const float4 a = pos[inf.x], b = pos[inf.y];
      const float rp = W.restOf(i, 0), rn = W.restOf(i, 1);
      const float al = rn / fmaxf(rp + rn, 1e-6f), be = 1.0f - al;
      const float3 c = x - (v3(a) * al + v3(b) * be);
      const float sc = 1.0f / (w + al * al * a.w + be * be * b.w);
      acc += -w * sc * c * P.bend;
      n += 1.0f;
    }
    for (u32 side = 0; side < 2; side++) {
      const int j = side ? inf.y : inf.x;
      if (j < 0) continue;
      const int k = side ? info[j].y : info[j].x;   // j's other neighbour
      if (k < 0) continue;
      const float4 bj = pos[j], bk = pos[k];
      const float rpj = W.restOf(j, 0), rnj = W.restOf(j, 1);
      const float alj = rnj / fmaxf(rpj + rnj, 1e-6f), bej = 1.0f - alj;
      // Side 0: j is our prev, so we are its next; side 1 the other way.
      const float3 xp = side ? x : v3(bk), xn = side ? v3(bk) : x;
      const float wp = side ? w : bk.w, wn = side ? bk.w : w, coef = side ? alj : bej;
      const float3 c = v3(bj) - (xp * alj + xn * bej);
      const float sc = 1.0f / (bj.w + alj * alj * wp + bej * bej * wn);
      acc += coef * w * sc * c * P.bend;
      n += 1.0f;
    }
  }

  if (P.collide) {
    const int3 c0 = cellAt(x, P.cellSize);
    for (int dz = -1; dz <= 1; dz++) for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
      const u32 b = hashOf(make_int3(c0.x + dx, c0.y + dy, c0.z + dz), P.hashMask);
      const u32 cnt = min(grid[b], P.slots);
      for (u32 k = 0; k < cnt; k++) {
        const u32 o = grid[P.hashMask + 1u + b * P.slots + k];
        if (o == i) continue;
        float3 q;
        float rs, wo;
        if (o < P.nBeads) {
          if (info[o].z == inf.z && abs(info[o].w - inf.w) <= 2) continue;
          q = v3(pos[o]); rs = 2.0f * P.beadR; wo = pos[o].w;
        } else {
          const float4 sp = W.sphereAt(o - P.nBeads);
          const int g = asInt(sp.w);
          q = v3(sp);
          rs = P.beadR + P.sphereR * stat[g * 2].z;
          const float3 d1 = x - q;
          const float l1 = length(d1);
          wo = W.gateW(g, q - v3(gs[g * 2]), l1 > 1e-6f ? d1 / l1 : v3(0, 0, 1));
        }
        const float3 d = x - q;
        const float len = length(d);
        if (len < rs && len > 1e-6f) { acc += (w / (w + wo)) * (rs - len) * (d / len); n += 1.0f; }
      }
    }
  }
  out[i] = v4(x + acc * (P.relax > 0.0f ? P.relax : 1.0f / fmaxf(n, 1.0f)), w);
}

// A gate's contacts, worked out a collision sphere a thread: into `push`,
// two vec4 a sphere, the turnless and the turning correction and how many
// contacts made them, which solve_gates() adds up. The web does this inside
// its gates pass, where one thread works through all of a gate's spheres --
// and a 672-cell button then holds up the whole step (13 ms, for a board
// that is otherwise under 1).
KERNEL solve_spheres(Params P, const float4 *pos, const float4 *gs, float4 *push, const float4 *stat, const u32 *grid) {
  const u32 s = ID;
  if (s >= P.nSpheres) return;
  const World W = { P, pos, gs, stat, 0 };
  const float4 me = W.sphereAt(s);
  const u32 g = (u32)asInt(me.w);
  const float mk = massK(P, stat, g), invM = gs[g * 2].w / mk, invI = stat[g * 2].w / mk;
  const float3 c = v3(me), r = c - v3(gs[g * 2]);
  const int3 c0 = cellAt(c, P.cellSize);
  float3 dp = v3(0, 0, 0), dth = v3(0, 0, 0);
  float n = 0.0f;
  for (int dz = -1; dz <= 1; dz++) for (int dy = -1; dy <= 1; dy++) for (int dx = -1; dx <= 1; dx++) {
    const u32 bk = hashOf(make_int3(c0.x + dx, c0.y + dy, c0.z + dz), P.hashMask);
    const u32 cnt = min(grid[bk], P.slots);
    for (u32 k = 0; k < cnt; k++) {
      const u32 o = grid[P.hashMask + 1u + bk * P.slots + k];
      float3 b;
      float rs, wb;
      if (o < P.nBeads) { b = v3(pos[o]); wb = pos[o].w; rs = P.beadR + P.sphereR * stat[g * 2].z; }
      else {
        const float4 sp = W.sphereAt(o - P.nBeads);
        const u32 og = (u32)asInt(sp.w);
        if (og == g) continue;
        b = v3(sp); rs = P.sphereR * (stat[g * 2].z + stat[og * 2].z);
        const float3 d1 = c - b;
        const float l1 = length(d1);
        wb = W.gateW(og, b - v3(gs[og * 2]), l1 > 1e-6f ? d1 / l1 : v3(0, 0, 1));
      }
      const float3 d = c - b;
      const float len = length(d);
      if (len < rs && len > 1e-6f) {
        const float3 nn = d / len;
        const float lam = (rs - len) / (W.gateW(g, r, nn) + wb);
        dp += lam * nn * invM; dth += cross(r, lam * nn) * invI; n += 1.0f;
      }
    }
  }
  push[s * 2] = v4(dp, n);
  push[s * 2 + 1] = v4(dth, 0.0f);
}

KERNEL solve_gates(Params P, const float4 *pos, const float4 *gs, float4 *out, const float4 *stat, const float4 *push,
                   const float4 *rest) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  const World W = { P, pos, gs, stat, rest };
  const float4 p4 = gs[g * 2], q = gs[g * 2 + 1];
  const float3 p = v3(p4);
  if (p4.w == 0.0f) { out[g * 2] = p4; out[g * 2 + 1] = q; return; }
  const float mk = massK(P, stat, g), invM = p4.w / mk, invI = stat[g * 2].w / mk;
  const float4 h1 = stat[g * 2 + 1];
  const u32 pStart = asInt(h1.x), pCount = asInt(h1.y), sStart = asInt(h1.z), sCount = asInt(h1.w);
  float3 dp = v3(0, 0, 0), dth = v3(0, 0, 0);
  float n = 0.0f;
  for (u32 j = 0; j < pCount; j++) {
    const u32 pi = pStart + j;
    const int link = asInt(stat[P.portBase + pi * 3 + 1].w);
    if (link == NONE) continue;
    const Anchor me = anchorOf(W, pi);
    float3 b;
    float wb, rl = me.rest;
    if (link >= 0) {
      // The rest is the bead's, so both sides of the link agree.
      rl = W.restOf(link, stat[P.portBase + pi * 3 + 2].y > 0.5f ? 0 : 1);
      b = v3(pos[link]); wb = pos[link].w;
      const float3 t = me.a + me.n * rl, dt = t - b;
      const float lt = length(dt);
      if (lt > 1e-6f && P.align > 0.0f) {
        const float3 nn = dt / lt, r = t - p;
        const float lam = -lt * P.align / (W.gateW(g, r, nn) + wb);
        dp += lam * nn * invM; dth += cross(r, lam * nn) * invI; n += 1.0f;
      }
    } else {
      const Anchor o = anchorOf(W, (u32)(-2 - link));
      b = o.a;
      const float3 d0 = me.a - b;
      const float l0 = length(d0);
      wb = W.gateW(o.g, b - o.gp, l0 > 1e-6f ? d0 / l0 : me.n);
    }
    const float3 d = me.a - b;
    const float len = length(d);
    if (len > 1e-6f) {
      const float3 nn = d / len, r = me.a - p;
      const float lam = -(len - rl) / (W.gateW(g, r, nn) + wb);
      dp += lam * nn * invM; dth += cross(r, lam * nn) * invI; n += 1.0f;
    }
  }
  if (P.collide) for (u32 j = 0; j < sCount; j++) {
    const float4 l = push[(sStart + j) * 2], a = push[(sStart + j) * 2 + 1];
    dp += v3(l); dth += v3(a); n += l.w;
  }
  const float k = P.relax > 0.0f ? P.relax : 1.0f / fmaxf(n, 1.0f);
  const float4 dq = qmul(v4(dth * k, 0.0f), q);
  out[g * 2] = v4(p + dp * k, p4.w);
  out[g * 2 + 1] = normalize(make_float4(q.x + 0.5f * dq.x, q.y + 0.5f * dq.y, q.z + 0.5f * dq.z, q.w + 0.5f * dq.w));
}

// --- velocities from the position change --------------------------------------------------
KERNEL velocity_beads(Params P, const float4 *pos, const float4 *prev, float4 *vel) {
  const u32 i = ID;
  if (i >= P.nBeads) return;
  vel[i] = v4(clampSpeed(P, (v3(pos[i]) - v3(prev[i])) / P.dt), vel[i].w);
}
KERNEL velocity_gates(Params P, const float4 *gs, const float4 *gprev, float4 *gvel) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  const float4 q0 = gprev[g * 2 + 1];
  float4 dq = qmul(gs[g * 2 + 1], v4(-v3(q0), q0.w));
  if (dq.w < 0.0f) dq = make_float4(-dq.x, -dq.y, -dq.z, -dq.w);
  gvel[g * 2] = v4(clampSpeed(P, (v3(gs[g * 2]) - v3(gprev[g * 2])) / P.dt), gvel[g * 2].w);
  gvel[g * 2 + 1] = v4(clampSpeed(P, 2.0f * v3(dq) / P.dt), 0.0f);
}

// --- spacing: a soft repulsion between gates, through a sorted grid ---------------------------
// count, then an exclusive scan of the counts (physics.py), scatter, force;
// apply runs every substep.
FN int3 gcell(const Params &P, float3 x) { return cellAt(x, P.repelCell * 0.5f); }
KERNEL spacing_count(Params P, const float4 *gs, u32 *counts, uint2 *keys) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  const u32 b = hashOf(gcell(P, v3(gs[g * 2])), P.gHashMask);
  keys[g] = make_uint2(b, atomicAdd(&counts[b], 1u));
}
KERNEL spacing_scatter(Params P, const float4 *gs, const float4 *stat, const u32 *starts, uint2 *keys, float4 *sorted) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  const u32 j = starts[keys[g].x] + keys[g].y;
  sorted[j] = v4(v3(gs[g * 2]), chargeOf(P, stat, g));
  keys[g].y = j;
}
KERNEL spacing_force(Params P, const float4 *gs, const float4 *stat, const u32 *starts, const uint2 *keys,
                     const float4 *sorted, float4 *accel) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  const float4 p4 = gs[g * 2];
  if (p4.w == 0.0f) { accel[g] = make_float4(0, 0, 0, 0); return; }
  const float3 x = v3(p4);
  const float R = P.repelCell;
  const int3 c0 = gcell(P, x);
  float3 f = v3(0, 0, 0);
  for (int dz = -2; dz <= 2; dz++) for (int dy = -2; dy <= 2; dy++) for (int dx = -2; dx <= 2; dx++) {
    const int3 c = make_int3(c0.x + dx, c0.y + dy, c0.z + dz);
    const u32 b = hashOf(c, P.gHashMask), end = b < P.gHashMask ? starts[b + 1] : P.nGates;
    for (u32 j = starts[b]; j < end; j++) {
      if (j == keys[g].y) continue;
      const float4 q = sorted[j];
      const int3 qc = gcell(P, v3(q));
      if (qc.x != c.x || qc.y != c.y || qc.z != c.z) continue;   // a stranger hashed in
      const float3 d = x - v3(q);
      const float len = length(d);
      if (len >= R || len < 1e-6f) continue;
      const float s = 1.0f - len / R;
      f += (d / len) * (s * s * q.w);
    }
  }
  accel[g] = v4(f * (P.repel * chargeOf(P, stat, g) * p4.w / massK(P, stat, g)), 0.0f);
}
KERNEL spacing_apply(Params P, float4 *gvel, const float4 *accel) {
  const u32 g = ID;
  if (g >= P.nGates) return;
  gvel[g * 2] = v4(v3(gvel[g * 2]) + v3(accel[g]) * P.dt, gvel[g * 2].w);
}

// --- splices: a noodle longer or shorter without a jolt (physics.js SPLICE) ---------------------
// A record a change: (bead, from, to, j | n << 16), bead j of n new ones
// splitting the link from bead `from` to port `to`; or (z, y, to, -1), a
// shrink's end: y takes the link to the port from z, which is retired. Every
// new link rests at what keeps the pull the old one had, and eases to its own.
FN float4 rampTo(const Params &P, float goal, float start) { return make_float4(goal, start, P.now, P.now + fmaxf(P.easeTau, 0.0f)); }
KERNEL splice(Params P, const int4 *rec, u32 count, float4 *pos, float4 *pos1, float4 *prev, float4 *vel, const float4 *gs,
              const float4 *stat, float4 *rest) {
  if (ID >= count) return;
  const World W = { P, pos, gs, stat, rest };
  const int4 r = rec[ID];
  const float rs = fmaxf(P.restScale, 1e-6f);
  const float3 pb = anchorOf(W, (u32)(-2 - r.z)).a;
  if (r.w < 0) {
    const u32 z = r.x, y = r.y;
    const float3 pz = v3(pos[z]), py = v3(pos[y]);
    const float4 ez = rest[z * 2 + 1];
    const float e = length(pb - pz) - restNow(P, ez) * rs;
    rest[y * 2 + 1] = rampTo(P, ez.x, fmaxf(length(pb - py) - e, 0.05f * rs) / rs);
    vel[y] = v4((v3(vel[y]) + v3(vel[z])) * 0.5f, vel[y].w);
    return;
  }
  const u32 i = r.x, a = r.y;
  const float3 pa = v3(pos[a]);
  const float j = (float)(r.w & 0xffff), n = (float)(r.w >> 16);
  const float4 old = rest[a * 2 + 1];      // splice_link() rewrites it, after every new bead has read it
  const float x = length(pb - pa), e = x - restNow(P, old) * rs;
  const float f = fmaxf(x / (n + 1.0f) - e, 0.05f * rs) / rs, t = (j + 1.0f) / (n + 1.0f);
  // Moving with the bead it grew from, and a hair aside: no two in line.
  pos[i] = pos1[i] = prev[i] = v4(pa * (1.0f - t) + pb * t + gauss3(i * 2654435761u, P.seed) * 0.02f, 1.0f);
  vel[i] = v4(v3(vel[a]), vel[i].w);
  rest[i * 2] = rampTo(P, 1.0f, f);
  rest[i * 2 + 1] = rampTo(P, j == n - 1.0f ? old.x : 1.0f, f);
}
KERNEL splice_link(const int4 *rec, u32 count, float4 *rest) {
  if (ID >= count) return;
  const int4 r = rec[ID];
  if (r.w >= 0 && (r.w & 0xffff) == 0) rest[r.y * 2 + 1] = rest[r.x * 2];
}

// --- tension: each run's stretch, its length over its rest length, less 1 ------------------------
// `runs`: first bead, live beads, source and destination ports.
KERNEL tension(Params P, const int4 *runs, u32 count, const float4 *pos, const float4 *gs, const float4 *stat,
               const float4 *rest, float *out) {
  if (ID >= count) return;
  const World W = { P, pos, gs, stat, rest };
  const int4 c = runs[ID];
  const u32 s = c.x, n = c.y;
  if (c.y <= 0) { out[ID] = 0.0f; return; }
  float len = 0.0f, rl = 0.0f;
  for (u32 k = 0; k + 1 < n; k++) {
    len += length(v3(pos[s + k + 1]) - v3(pos[s + k]));
    rl += W.restOf(s + k, 1);
  }
  if (c.z >= 0) { len += length(v3(pos[s]) - anchorOf(W, c.z).a); rl += W.restOf(s, 0); }
  if (c.w >= 0) { len += length(anchorOf(W, c.w).a - v3(pos[s + n - 1])); rl += W.restOf(s + n - 1, 1); }
  out[ID] = rl > 0.0f ? len / rl - 1.0f : 0.0f;
}

// Graph3D's physics: a position-based (XPBD-style, small steps) solver on
// WebGPU for beads and rigid gates (see web/graph3d.md, "Physics").
//
// Everything is in GATHER form -- each thread writes only its own body, so
// no float atomics (WGSL has none) and it ports straight to CUDA. Jacobi
// iterations ping-pong between two position buffers; a bead and a gate
// work out the same constraint with the same formula from their own sides,
// so the two gathers agree.
//
// Binding budget: at most 8 storage buffers per stage (the SwiftShader
// adapter's limit, and a common one), so the gate data -- headers, ports and
// collision spheres -- is one packed vec4 array (`stat`), and the hash
// grid's counters and slots are one buffer.

import { NONE } from "./graph.js";

export const DEFAULTS = {
  temperature: 0.3,   // energy per degree of freedom, in bead-mass cells^2/s^2
  damping: 3,         // 1/s: velocity decays as exp(-damping t)
  bend: 0.15,         // 0..1: stiffness of the straightening term (reciprocal: see SOLVE)
  align: 0.3,         // 0..1: pull a port's bead out along the port's normal
  substeps: 8,
  iterations: 1,      // Jacobi sweeps per substep, in pairs (A->B->A)
  speed: 1,           // physics seconds per real second
  centre: 0,          // 1/s^2: a pull toward the origin (off: it squeezes the board; thermal kicks are zero-mean)
  collide: true,
  // How a body combines its constraints' corrections in a Jacobi sweep.
  // > 0: every correction times this one factor, on both sides of every
  // constraint -- momentum is conserved exactly. 0: the old way, each body
  // dividing its sum by its own count, which is more stable but leaks
  // momentum wherever the two sides' counts differ (dense tangles).
  relax: 0.4,
  // Seconds a resized chain's rest lengths take to ease back to one tile
  // (main.js): a resize first scales them so the chain's total rest length
  // is what it was, then relaxes -- no sudden tug on a shrink. 0 off.
  restEase: 2,
  // Spacing: a soft repulsion between gates within `repelRange` tiles (times
  // the gate scale), strongest at contact and nothing at the cutoff -- the
  // grid variant of Fruchterman and Reingold's layout. It gives the tangle
  // volume against belts that shrink and pull it together; collisions alone
  // only stop gates at contact, so it clumped. `repel` is the push at
  // contact, in cells/s^2 for a one-mass body. 0 off.
  repel: 0,
  repelRange: 4,
  // The sizes, all slewed by main.js (a slider sets a target):
  gateScale: 1,       // gates' size, ports and collision spheres with them
  restScale: 1,       // bead-to-bead rest length (one tile at 1); a port's rest follows
  noodleR: 0.2,       // the drawn noodle radius; a bead collides at NOODLE_TO_BEAD times it
};

// A bead's collision radius against its drawn radius.
export const NOODLE_TO_BEAD = 1.75;

export const SPHERE_R = 0.45;   // a gate's collision sphere per cell, at gate scale 1
const BEAD_MASS = 1, GATE_MASS_PER_CELL = 4;
const SLOTS = 8;                 // hash-bucket capacity
// The gate spacing hash's bucket capacity. A cutoff-wide cell in a dense
// clump holds many gates, and a pair seen from one end only breaks the
// symmetry the force relies on: at 16 the centre of mass drifted with the
// strength (0.012 cells in 20 frames at 100, 0.034 at 400).
const G_SLOTS = 64;
const WG = 64;

const COMMON = /* wgsl */ `
struct Params {
  dt: f32, decay: f32, kick: f32, centre: f32,
  bend: f32, align: f32, beadR: f32, sphereR: f32,
  nBeads: u32, nGates: u32, nSpheres: u32, hashMask: u32,
  portBase: u32, sphereBase: u32, slots: u32, seed: u32,
  collide: u32, maxSpeed: f32, gateScale: f32, restScale: f32,
  relax: f32, cellSize: f32, nSpawn: u32, pad2: u32,
  repel: f32, repelCell: f32, gHashMask: u32, gSlots: u32,
  now: f32, easeTau: f32, pad3: u32, pad4: u32,
  aoCell: f32, aoMask: u32, aoSlots: u32, pad5: u32,
};
@group(0) @binding(0) var<uniform> P: Params;

fn qrot(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
fn qmul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(a.w * b.xyz + b.w * a.xyz + cross(a.xyz, b.xyz), a.w * b.w - dot(a.xyz, b.xyz));
}
fn pcg(v: u32) -> u32 {
  let s = v * 747796405u + 2891336453u;
  let w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u;
  return (w >> 22u) ^ w;
}
fn unit(h: u32) -> f32 { return (f32(h >> 8u) + 0.5) / 16777216.0; }
// Three standard normals from a counter (Box-Muller).
fn gauss3(a: u32, b: u32) -> vec3f {
  let h1 = pcg(a ^ pcg(b)); let h2 = pcg(h1); let h3 = pcg(h2); let h4 = pcg(h3);
  let r1 = sqrt(-2.0 * log(unit(h1))); let t1 = 6.2831853 * unit(h2);
  let r2 = sqrt(-2.0 * log(unit(h3))); let t2 = 6.2831853 * unit(h4);
  return vec3f(r1 * cos(t1), r1 * sin(t1), r2 * cos(t2));
}
fn cellOf(x: vec3f) -> vec3i { return vec3i(floor(x / P.cellSize)); }
fn bucket(c: vec3i) -> u32 {
  let h = (u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u);
  return h & P.hashMask;
}
fn clampSpeed(v: vec3f) -> vec3f {
  let s = length(v);
  return select(v, v * (P.maxSpeed / s), s > P.maxSpeed);
}
`;

// --- predict: decay, the thermal kick, the centring pull, then move ----------------
const PREDICT = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> prev: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> gs: array<vec4f>;     // gate p (xyz, invM), q
@group(0) @binding(5) var<storage, read_write> gprev: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> gvel: array<vec4f>;   // v (xyz, counter), w
@group(0) @binding(7) var<storage, read> stat: array<vec4f>;
@group(0) @binding(8) var<storage, read> info: array<vec4i>;     // chain < 0: a retired slot

@compute @workgroup_size(${WG}) fn beads(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.nBeads) { return; }
  let p = pos[i];
  prev[i] = p;
  if (p.w == 0.0 || info[i].z < 0) { return; }
  var v = vel[i];
  let n = bitcast<u32>(v.w) + 1u;
  var u = v.xyz * P.decay + gauss3(i * 2654435761u + P.seed, n) * (P.kick * sqrt(p.w)) - p.xyz * (P.centre * P.dt);
  u = clampSpeed(u);
  vel[i] = vec4f(u, bitcast<f32>(n));
  pos[i] = vec4f(p.xyz + u * P.dt, p.w);
}

@compute @workgroup_size(${WG}) fn gates(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let p = gs[g * 2u]; let q = gs[g * 2u + 1u];
  gprev[g * 2u] = p; gprev[g * 2u + 1u] = q;
  if (p.w == 0.0) { return; }
  let invI = stat[g * 2u].w;
  var v = gvel[g * 2u]; var w = gvel[g * 2u + 1u];
  let n = bitcast<u32>(v.w) + 1u;
  let s = P.seed ^ 0x9e3779b9u;
  var lin = v.xyz * P.decay + gauss3(g * 2246822519u + s, n) * (P.kick * sqrt(p.w)) - p.xyz * (P.centre * P.dt);
  lin = clampSpeed(lin);
  let ang = w.xyz * P.decay + gauss3(g * 3266489917u + s, n) * (P.kick * sqrt(invI));
  gvel[g * 2u] = vec4f(lin, bitcast<f32>(n));
  gvel[g * 2u + 1u] = vec4f(ang, 0.0);
  let q2 = normalize(q + 0.5 * P.dt * qmul(vec4f(ang, 0.0), q));
  gs[g * 2u] = vec4f(p.xyz + lin * P.dt, p.w);
  gs[g * 2u + 1u] = q2;
}
`;

// --- the hash grid: clear, then insert beads and gate spheres ----------------------
const HASH = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> gs: array<vec4f>;
@group(0) @binding(3) var<storage, read> stat: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> grid: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> info: array<vec4i>;

@compute @workgroup_size(${WG}) fn clear(@builtin(global_invocation_id) id: vec3u) {
  if (id.x <= P.hashMask) { atomicStore(&grid[id.x], 0u); }
}

fn put(obj: u32, x: vec3f) {
  let b = bucket(cellOf(x));
  let k = atomicAdd(&grid[b], 1u);
  if (k < P.slots) { atomicStore(&grid[P.hashMask + 1u + b * P.slots + k], obj); }
}

@compute @workgroup_size(${WG}) fn insert(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i < P.nBeads) { if (info[i].z >= 0) { put(i, pos[i].xyz); } return; }
  let s = i - P.nBeads;
  if (s >= P.nSpheres) { return; }
  let e = stat[P.sphereBase + s];
  let g = bitcast<u32>(e.w);
  put(i, gs[g * 2u].xyz + qrot(gs[g * 2u + 1u], e.xyz * (P.gateScale * stat[g * 2u].z)));
}
`;

// --- one Jacobi sweep: beads and gates read A, write B ----------------------------
const SOLVE = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> posIn: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> posOut: array<vec4f>;
@group(0) @binding(3) var<storage, read> info: array<vec4i>;      // prev, next, chain, index
@group(0) @binding(4) var<storage, read> gIn: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> gOut: array<vec4f>;
@group(0) @binding(6) var<storage, read> stat: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> grid: array<atomic<u32>>;
@group(0) @binding(8) var<storage, read> rest: array<vec4f>;      // rest to prev, to next; easing factor at t0, t0

// Rest easing: a resized chain's rests start at factor m0 (so its total rest
// is what it was) and relax to 1 as exp(-(now - t0) / tau). Evaluated here,
// so easing a chain costs one write when it is resized and nothing after.
fn easeMul(r: vec4f) -> f32 {
  if (r.z == 1.0 || P.easeTau <= 0.0) { return 1.0; }
  return 1.0 + (r.z - 1.0) * exp(-max(0.0, P.now - r.w) / P.easeTau);
}

// A gate's inverse mass at a point r from its centre, along direction n.
fn gateW(g: u32, r: vec3f, n: vec3f) -> f32 {
  let c = cross(r, n);
  return gIn[g * 2u].w + dot(c, c) * stat[g * 2u].w;
}
struct Anchor { a: vec3f, n: vec3f, rest: f32, g: u32, gp: vec3f };
fn anchorOf(p: u32) -> Anchor {
  let e0 = stat[P.portBase + p * 3u]; let e1 = stat[P.portBase + p * 3u + 1u]; let e2 = stat[P.portBase + p * 3u + 2u];
  let g = bitcast<u32>(e0.w);
  let gp = gIn[g * 2u].xyz; let gq = gIn[g * 2u + 1u];
  return Anchor(gp + qrot(gq, e0.xyz * (P.gateScale * stat[g * 2u].z)), qrot(gq, e1.xyz), e2.x * P.restScale, g, gp);
}
fn sphereAt(s: u32) -> vec4f {   // centre, gate (bitcast)
  let e = stat[P.sphereBase + s];
  let g = bitcast<u32>(e.w);
  return vec4f(gIn[g * 2u].xyz + qrot(gIn[g * 2u + 1u], e.xyz * (P.gateScale * stat[g * 2u].z)), e.w);
}

@compute @workgroup_size(${WG}) fn beads(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.nBeads) { return; }
  let me = posIn[i];
  let x = me.xyz; let w = me.w;
  let inf = info[i];
  if (w == 0.0 || inf.z < 0) { posOut[i] = me; return; }
  var acc = vec3f(0.0); var n = 0.0;
  var ends = array<vec3f, 2>(x, x);
  var both = 0u;
  for (var side = 0u; side < 2u; side++) {
    let r = select(inf.y, inf.x, side == 0u);
    if (r == ${NONE}) { continue; }
    var q: vec3f; var wo: f32; var rl: f32;
    if (r >= 0) {
      let o = posIn[u32(r)]; q = o.xyz; wo = o.w; rl = rest[i][side] * P.restScale * easeMul(rest[i]);
    } else {
      let an = anchorOf(u32(-2 - r));
      q = an.a; rl = an.rest;
      let d0 = x - q; let l0 = length(d0);
      wo = gateW(an.g, q - an.gp, select(an.n, d0 / l0, l0 > 1e-6));
      // Alignment: toward the point out along the port's normal.
      let t = q + an.n * rl;
      let dt = x - t; let lt = length(dt);
      if (lt > 1e-6 && P.align > 0.0) {
        let wt = gateW(an.g, t - an.gp, dt / lt);
        acc += -(w / (w + wt)) * lt * (dt / lt) * P.align; n += 1.0;
      }
    }
    let d = x - q; let len = length(d);
    if (len > 1e-6) {
      acc += -(w / (w + wo)) * (len - rl) * (d / len); n += 1.0;
    }
    ends[side] = q; both += 1u;
  }
  // Bending, reciprocal. The constraint centred on bead j is
  // C = x_j - (x_prev + x_next) / 2, over three beads (never a port end:
  // the alignment term does that job there). Its gradient is 1 at j and
  // -1/2 at each neighbour, so a correction moves j one way and the two
  // neighbours half as far the other -- equal and opposite, no net force.
  // This bead takes its share of three such constraints: its own, and the
  // ones centred on its prev and next. The first version applied only the
  // own term, a net force from nothing that made every curved chain crawl.
  if (P.bend > 0.0) {
    if (inf.x >= 0 && inf.y >= 0) {
      let a = posIn[u32(inf.x)]; let b = posIn[u32(inf.y)];
      let c = x - (a.xyz + b.xyz) * 0.5;
      let sc = 1.0 / (w + 0.25 * (a.w + b.w));
      acc += -w * sc * c * P.bend; n += 1.0;
    }
    for (var side = 0u; side < 2u; side++) {
      let j = select(inf.y, inf.x, side == 0u);
      if (j < 0) { continue; }
      let ji = info[u32(j)];
      // j's other neighbour: its prev if we are its next, else its next.
      // (WGSL's select(f, t, c) is t when c: side 1 -> ji.y.)
      let k = select(ji.x, ji.y, side == 1u);
      if (k < 0) { continue; }
      let bj = posIn[u32(j)]; let bk = posIn[u32(k)];
      let c = bj.xyz - (bk.xyz + x) * 0.5;
      let sc = 1.0 / (bj.w + 0.25 * (bk.w + w));
      acc += 0.5 * w * sc * c * P.bend; n += 1.0;
    }
  }
  if (P.collide != 0u) {
    let c0 = cellOf(x);
    for (var dz = -1; dz <= 1; dz++) { for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
      let b = bucket(c0 + vec3i(dx, dy, dz));
      let cnt = min(atomicLoad(&grid[b]), P.slots);
      for (var k = 0u; k < cnt; k++) {
        let o = atomicLoad(&grid[P.hashMask + 1u + b * P.slots + k]);
        if (o == i) { continue; }
        var q: vec3f; var rs: f32; var wo: f32;
        if (o < P.nBeads) {
          let oi = info[o];
          if (oi.z == inf.z && abs(oi.w - inf.w) <= 2) { continue; }
          let ob = posIn[o]; q = ob.xyz; rs = 2.0 * P.beadR; wo = ob.w;
        } else {
          let sp = sphereAt(o - P.nBeads); q = sp.xyz;
          let g = bitcast<u32>(sp.w);
          rs = P.beadR + P.sphereR * stat[g * 2u].z;
          let d1 = x - q; let l1 = length(d1);
          wo = gateW(g, q - gIn[g * 2u].xyz, select(vec3f(0.0, 0.0, 1.0), d1 / l1, l1 > 1e-6));
        }
        let d = x - q; let len = length(d);
        if (len < rs && len > 1e-6) { acc += (w / (w + wo)) * (rs - len) * (d / len); n += 1.0; }
      }
    }}}
  }
  posOut[i] = vec4f(x + acc * select(1.0 / max(n, 1.0), P.relax, P.relax > 0.0), w);
}

@compute @workgroup_size(${WG}) fn gates(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let p4 = gIn[g * 2u]; let q = gIn[g * 2u + 1u];
  let invM = p4.w; let p = p4.xyz;
  if (invM == 0.0) { gOut[g * 2u] = p4; gOut[g * 2u + 1u] = q; return; }
  let h1 = stat[g * 2u + 1u];
  let invI = stat[g * 2u].w;
  let pStart = bitcast<u32>(h1.x); let pCount = bitcast<u32>(h1.y);
  let sStart = bitcast<u32>(h1.z); let sCount = bitcast<u32>(h1.w);
  var dp = vec3f(0.0); var dth = vec3f(0.0); var n = 0.0;
  // A distance constraint between point a on this gate and point b of
  // weight wb, rest length rest: this gate's share.
  for (var j = 0u; j < pCount; j++) {
    let pi = pStart + j;
    let link = bitcast<i32>(stat[P.portBase + pi * 3u + 1u].w);
    if (link == ${NONE}) { continue; }
    let me = anchorOf(pi);
    var b: vec3f; var wb: f32;
    if (link >= 0) {
      let o = posIn[u32(link)]; b = o.xyz; wb = o.w;
      // Alignment, from this side: the point out along the normal, to the bead.
      let t = me.a + me.n * me.rest;
      let dt = t - b; let lt = length(dt);
      if (lt > 1e-6 && P.align > 0.0) {
        let nn = dt / lt; let r = t - p;
        let wa = gateW(g, r, nn);
        let lam = -lt * P.align / (wa + wb);
        dp += lam * nn * invM; dth += cross(r, lam * nn) * invI; n += 1.0;
      }
    } else {
      let other = anchorOf(u32(-2 - link));
      b = other.a;
      let d0 = me.a - b; let l0 = length(d0);
      wb = gateW(other.g, b - other.gp, select(me.n, d0 / l0, l0 > 1e-6));
    }
    let d = me.a - b; let len = length(d);
    if (len > 1e-6) {
      let nn = d / len; let r = me.a - p;
      let wa = gateW(g, r, nn);
      let lam = -(len - me.rest) / (wa + wb);
      dp += lam * nn * invM; dth += cross(r, lam * nn) * invI; n += 1.0;
    }
  }
  if (P.collide != 0u) {
    for (var j = 0u; j < sCount; j++) {
      let s = sStart + j;
      let c = sphereAt(s).xyz;
      let r = c - p;
      let c0 = cellOf(c);
      for (var dz = -1; dz <= 1; dz++) { for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
        let bk = bucket(c0 + vec3i(dx, dy, dz));
        let cnt = min(atomicLoad(&grid[bk]), P.slots);
        for (var k = 0u; k < cnt; k++) {
          let o = atomicLoad(&grid[P.hashMask + 1u + bk * P.slots + k]);
          var b: vec3f; var rs: f32; var wb: f32;
          if (o < P.nBeads) {
            let ob = posIn[o]; b = ob.xyz; wb = ob.w; rs = P.beadR + P.sphereR * stat[g * 2u].z;
          } else {
            let sp = sphereAt(o - P.nBeads);
            let og = bitcast<u32>(sp.w);
            if (og == g) { continue; }
            b = sp.xyz; rs = P.sphereR * (stat[g * 2u].z + stat[og * 2u].z);
            let d1 = c - b; let l1 = length(d1);
            wb = gateW(og, b - gIn[og * 2u].xyz, select(vec3f(0.0, 0.0, 1.0), d1 / l1, l1 > 1e-6));
          }
          let d = c - b; let len = length(d);
          if (len < rs && len > 1e-6) {
            let nn = d / len;
            let wa = gateW(g, r, nn);
            let lam = (rs - len) / (wa + wb);
            dp += lam * nn * invM; dth += cross(r, lam * nn) * invI; n += 1.0;
          }
        }
      }}}
    }
  }
  let k = select(1.0 / max(n, 1.0), P.relax, P.relax > 0.0);
  gOut[g * 2u] = vec4f(p + dp * k, invM);
  gOut[g * 2u + 1u] = normalize(q + 0.5 * qmul(vec4f(dth * k, 0.0), q));
}
`;

// --- velocities from the position change --------------------------------------------
const VELOCITY = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> prev: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> vel: array<vec4f>;
@group(0) @binding(4) var<storage, read> gs: array<vec4f>;
@group(0) @binding(5) var<storage, read> gprev: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> gvel: array<vec4f>;

@compute @workgroup_size(${WG}) fn beads(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= P.nBeads) { return; }
  let v = vel[i];
  vel[i] = vec4f(clampSpeed((pos[i].xyz - prev[i].xyz) / P.dt), v.w);
}
@compute @workgroup_size(${WG}) fn gates(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let v = gvel[g * 2u];
  var dq = qmul(gs[g * 2u + 1u], vec4f(-gprev[g * 2u + 1u].xyz, gprev[g * 2u + 1u].w));
  if (dq.w < 0.0) { dq = -dq; }
  gvel[g * 2u] = vec4f(clampSpeed((gs[g * 2u].xyz - gprev[g * 2u].xyz) / P.dt), v.w);
  gvel[g * 2u + 1u] = vec4f(clampSpeed(2.0 * dq.xyz / P.dt), 0.0);
}
`;

// --- spacing: a soft repulsion between gates, through a coarse gate-only hash ----
// Cells one cutoff wide (repelCell), so the 27 around a gate hold every gate
// in range. The push is applied as a velocity change before the predict
// pass, in a pass of its own: each gate reads only positions (gs) and
// writes only its own velocity, so there is no race. Every pair sees the
// same force from both ends, divided by each gate's own mass: momentum is
// conserved, as the solver's corrections now are.
const SPACING = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> gs: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> gvel: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> ggrid: array<atomic<u32>>;
fn gcell(x: vec3f) -> vec3i { return vec3i(floor(x / P.repelCell)); }
fn gbucket(c: vec3i) -> u32 {
  return ((u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u)) & P.gHashMask;
}
@compute @workgroup_size(${WG}) fn clear(@builtin(global_invocation_id) id: vec3u) {
  if (id.x <= P.gHashMask) { atomicStore(&ggrid[id.x], 0u); }
}
@compute @workgroup_size(${WG}) fn insert(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let b = gbucket(gcell(gs[g * 2u].xyz));
  let k = atomicAdd(&ggrid[b], 1u);
  if (k < P.gSlots) { atomicStore(&ggrid[P.gHashMask + 1u + b * P.gSlots + k], g); }
}
@compute @workgroup_size(${WG}) fn push(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let p4 = gs[g * 2u];
  if (p4.w == 0.0) { return; }
  let x = p4.xyz; let R = P.repelCell;
  var f = vec3f(0.0);
  let c0 = gcell(x);
  // Two of the 27 cells can hash to one bucket: visiting it twice would
  // count its gates twice, from this end only -- another asymmetry.
  var seen: array<u32, 27>;
  var ns = 0u;
  for (var dz = -1; dz <= 1; dz++) { for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
    let b = gbucket(c0 + vec3i(dx, dy, dz));
    var dup = false;
    for (var q = 0u; q < ns; q++) { if (seen[q] == b) { dup = true; } }
    if (dup) { continue; }
    seen[ns] = b; ns++;
    let cnt = min(atomicLoad(&ggrid[b]), P.gSlots);
    for (var k = 0u; k < cnt; k++) {
      let o = atomicLoad(&ggrid[P.gHashMask + 1u + b * P.gSlots + k]);
      if (o == g) { continue; }
      let d = x - gs[o * 2u].xyz; let len = length(d);
      if (len >= R || len < 1e-6) { continue; }
      let s = 1.0 - len / R;
      f += (d / len) * (s * s);
    }
  }}}
  // A force, so the velocity change is f / M: heavy gates move less.
  let v = gvel[g * 2u];
  gvel[g * 2u] = vec4f(v.xyz + f * (P.repel * P.dt * p4.w), v.w);
}
`;

// --- spawn: place beads a rewrite brought to life ------------------------------------
// One record per born bead: (bead, from, to, j | n << 16) -- the chain's old
// last bead (a bead or a port), what it now leads to (the destination port),
// and this bead's place among the n born, so they spread evenly along the
// gap rather than all landing on one point. Positions live on the GPU, so
// they are placed here; nothing is read back.
const SPAWN = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> pos0: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> pos1: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> prev: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> vel: array<vec4f>;
@group(0) @binding(5) var<storage, read> gs: array<vec4f>;
@group(0) @binding(6) var<storage, read> stat: array<vec4f>;
@group(0) @binding(7) var<storage, read> born: array<vec4i>;
fn endPos(r: i32) -> vec3f {
  if (r >= 0) { return pos0[u32(r)].xyz; }
  let e = stat[P.portBase + u32(-2 - r) * 3u];
  let g = bitcast<u32>(e.w);
  return gs[g * 2u].xyz + qrot(gs[g * 2u + 1u], e.xyz * (P.gateScale * stat[g * 2u].z));
}
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.nSpawn) { return; }
  let r = born[id.x];
  let a = endPos(r.y);
  let b = select(a + vec3f(0.0, 0.0, 0.5), endPos(r.z), r.z != ${NONE});
  let j = f32(r.w & 0xffff); let n = f32(r.w >> 16u);
  let t = (j + 1.0) / (n + 1.0);
  // A hair of sideways jitter so no two land exactly in line.
  let jit = (gauss3(u32(r.x) * 2654435761u, P.seed) * 0.02);
  let p = vec4f(mix(a, b, t) + jit, 1.0);
  let i = u32(r.x);
  pos0[i] = p; pos1[i] = p; prev[i] = p;
  vel[i] = vec4f(0.0, 0.0, 0.0, vel[i].w);
}
`;

// Crowding, for the renderer's shading (render.js shade()): for every live
// bead and every gate, how much stuff is near it -- each bead (weight 1) and
// gate collision sphere (weight 3) within aoCell, weighted (1 - d/R)^2 --
// left as a sum the shader turns into darkening. A dense core reads dark,
// outer strands bright: occlusion's look for one hash, once a frame. A bead
// skips itself and its two chain neighbours (always about a tile away, so
// they would only add a constant); a gate skips its own spheres. A bucket
// past aoSlots drops occluders, which only lightens the most crowded spots.
const AO_SLOTS = 32;
const AO = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> gs: array<vec4f>;
@group(0) @binding(3) var<storage, read> stat: array<vec4f>;
@group(0) @binding(4) var<storage, read> info: array<vec4i>;
@group(0) @binding(5) var<storage, read_write> agrid: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> ao: array<f32>;
fn acell(x: vec3f) -> vec3i { return vec3i(floor(x / P.aoCell)); }
fn abucket(c: vec3i) -> u32 {
  return ((u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u)) & P.aoMask;
}
fn occluder(k: u32) -> vec4f {   // where, weight (0: none)
  if (k < P.nBeads) {
    if (info[k].z < 0) { return vec4f(0.0); }
    return vec4f(pos[k].xyz, 1.0);
  }
  let e = stat[P.sphereBase + (k - P.nBeads)];
  let g = bitcast<u32>(e.w);
  return vec4f(gs[g * 2u].xyz + qrot(gs[g * 2u + 1u], e.xyz * (P.gateScale * stat[g * 2u].z)), 3.0);
}
@compute @workgroup_size(${WG}) fn clear(@builtin(global_invocation_id) id: vec3u) {
  if (id.x <= P.aoMask) { atomicStore(&agrid[id.x], 0u); }
}
@compute @workgroup_size(${WG}) fn insert(@builtin(global_invocation_id) id: vec3u) {
  let k = id.x;
  if (k >= P.nBeads + P.nSpheres) { return; }
  let o = occluder(k);
  if (o.w == 0.0) { return; }
  let b = abucket(acell(o.xyz));
  let s = atomicAdd(&agrid[b], 1u);
  if (s < P.aoSlots) { atomicStore(&agrid[P.aoMask + 1u + b * P.aoSlots + s], k); }
}
@compute @workgroup_size(${WG}) fn gather(@builtin(global_invocation_id) id: vec3u) {
  let q = id.x;
  if (q >= P.nBeads + P.nGates) { return; }
  var x: vec3f;
  var ex0 = 0xffffffffu; var ex1 = 0xffffffffu; var ex2 = 0xffffffffu; var exG = 0xffffffffu;
  if (q < P.nBeads) {
    let inf = info[q];
    if (inf.z < 0) { ao[q] = 0.0; return; }
    x = pos[q].xyz;
    ex0 = q;
    if (inf.x >= 0) { ex1 = u32(inf.x); }
    if (inf.y >= 0) { ex2 = u32(inf.y); }
  } else {
    exG = q - P.nBeads;
    x = gs[exG * 2u].xyz;
  }
  let R = P.aoCell; let c0 = acell(x);
  var sum = 0.0;
  var seen: array<u32, 27>;
  var ns = 0u;
  for (var dz = -1; dz <= 1; dz++) { for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) {
    let b = abucket(c0 + vec3i(dx, dy, dz));
    var dup = false;
    for (var k = 0u; k < ns; k++) { if (seen[k] == b) { dup = true; } }
    if (dup) { continue; }
    seen[ns] = b; ns++;
    let cnt = min(atomicLoad(&agrid[b]), P.aoSlots);
    for (var k = 0u; k < cnt; k++) {
      let o = atomicLoad(&agrid[P.aoMask + 1u + b * P.aoSlots + k]);
      if (o == ex0 || o == ex1 || o == ex2) { continue; }
      if (o >= P.nBeads && bitcast<u32>(stat[P.sphereBase + (o - P.nBeads)].w) == exG) { continue; }
      let it = occluder(o);
      let d = length(it.xyz - x);
      if (d >= R) { continue; }
      let w = 1.0 - d / R;
      sum += it.w * w * w;
    }
  }}}
  // Per volume, scaled to 1 at a reach of 2 tiles: the reach then sets how
  // far it looks, not how dark it gets (raw, the sum grew as R^3: the
  // median bead on cpu5_3 read 0.65 at 2 tiles and 5.7 at 4).
  ao[q] = sum * 8.0 / (R * R * R);
}
`;

const STORAGE = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;

export class Physics {
  // `graph`: from buildGraph(). Buffers are sized to it once; a new graph is
  // a new Physics.
  constructor(device, graph) {
    this.device = device;
    this.graph = graph;
    this.p = { ...DEFAULTS };
    this.frame = 0;
    const nB = graph.nBeads, nG = graph.gates.length;
    // Gate collision spheres: one per footprint cell.
    const spheres = [];
    graph.gates.forEach((g, gi) => { g.sphereStart = spheres.length; for (const [x, y] of g.cells) spheres.push([x, y, gi]); });
    this.nB = nB; this.nG = nG; this.nS = spheres.length; this.nP = graph.ports.length;
    let H = 4096;
    while (H < 2 * (nB + this.nS) && H < (1 << 20)) H *= 2;
    this.H = H;
    let GH = 1024;
    while (GH < 4 * nG && GH < (1 << 18)) GH *= 2;
    this.GH = GH;

    this.portBase = nG * 2;
    this.sphereBase = this.portBase + this.nP * 3;
    this.spheres = spheres;
    // Ports must be contiguous per gate for the header's (start, count).
    graph.gates.forEach(g => g.ports.forEach((p, k) => { if (p !== g.ports[0] + k) throw new Error("graph3d: a gate's ports are not contiguous"); }));
    const stat = this.buildStat(), info = this.buildInfo();

    const buf = (bytes, usage = STORAGE) => device.createBuffer({ size: Math.max(16, bytes), usage });
    const B = this.b = {
      params: buf(144, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST),
      pos0: buf(nB * 16), pos1: buf(nB * 16), prev: buf(nB * 16), vel: buf(nB * 16),
      info: buf(info.byteLength),
      born: buf(16 * 256),
      rest: buf(nB * 16),
      gs0: buf(nG * 32), gs1: buf(nG * 32), gprev: buf(nG * 32), gvel: buf(nG * 32),
      stat: buf(stat.byteLength),
      grid: buf((H + H * SLOTS) * 4),
      ggrid: buf((this.GH + this.GH * G_SLOTS) * 4),
      agrid: buf((Math.min(H, 1 << 16) * (1 + AO_SLOTS)) * 4),
      ao: buf((nB + nG) * 4),
    };
    device.queue.writeBuffer(B.info, 0, info);
    // Per bead: its two rests, then its chain's easing (factor at t0, t0).
    this.restData = new Float32Array(Math.max(1, nB) * 4);
    for (let i = 0; i < nB; i++) { this.restData[i * 4] = graph.beadRest[i * 2]; this.restData[i * 4 + 1] = graph.beadRest[i * 2 + 1]; this.restData[i * 4 + 2] = 1; }
    this.ease = new Map();   // chain -> { m0, t0 }, for easeMul() on the CPU
    this.time = 0;           // seconds of step(), the shader's now
    if (nB) device.queue.writeBuffer(B.rest, 0, this.restData);
    device.queue.writeBuffer(B.stat, 0, stat);

    // Pipelines with explicit layouts: [uniform, then each storage binding
    // as "r" (read-only) or "w" (read-write)].
    const mk = (code, kinds, entries) => {
      const layout = device.createBindGroupLayout({
        entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: "uniform" } },
          ...kinds.map((k, i) => ({ binding: i + 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: k === "r" ? "read-only-storage" : "storage" } }))],
      });
      const module = device.createShaderModule({ code });
      const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });
      const pipes = {};
      for (const e of entries) pipes[e] = device.createComputePipeline({ layout: pl, compute: { module, entryPoint: e } });
      return { layout, pipes, group: (bufs) => device.createBindGroup({ layout, entries: [B.params, ...bufs].map((b, i) => ({ binding: i, resource: { buffer: b } })) }) };
    };
    const pr = mk(PREDICT, ["w", "w", "w", "w", "w", "w", "r", "r"], ["beads", "gates"]);
    const spc = mk(SPACING, ["r", "w", "w"], ["clear", "insert", "push"]);
    const ha = mk(HASH, ["r", "r", "r", "w", "r"], ["clear", "insert"]);
    const sp = mk(SPAWN, ["w", "w", "w", "w", "r", "r", "r"], ["main"]);
    this.mkSpawn = () => [sp.pipes, sp.group([B.pos0, B.pos1, B.prev, B.vel, B.gs0, B.stat, B.born])];
    const so = mk(SOLVE, ["r", "w", "r", "r", "w", "r", "w", "r"], ["beads", "gates"]);
    const ve = mk(VELOCITY, ["r", "r", "w", "r", "r", "w"], ["beads", "gates"]);
    this.k = {
      spacing: null,
      predict: [pr.pipes, pr.group([B.pos0, B.prev, B.vel, B.gs0, B.gprev, B.gvel, B.stat, B.info])],
      hash: [ha.pipes, ha.group([B.pos0, B.gs0, B.stat, B.grid, B.info])],
      spawn: this.mkSpawn(),
      solveAB: [so.pipes, so.group([B.pos0, B.pos1, B.info, B.gs0, B.gs1, B.stat, B.grid, B.rest])],
      solveBA: [so.pipes, so.group([B.pos1, B.pos0, B.info, B.gs1, B.gs0, B.stat, B.grid, B.rest])],
      velocity: [ve.pipes, ve.group([B.pos0, B.prev, B.vel, B.gs0, B.gprev, B.gvel])],
    };
    this.AH = Math.min(H, 1 << 16);
    const aoK = mk(AO, ["r", "r", "r", "r", "w", "w"], ["clear", "insert", "gather"]);
    this.k.ao = [aoK.pipes, aoK.group([B.pos0, B.gs0, B.stat, B.info, B.agrid, B.ao])];
    this.aoRadius = 2;   // tiles (main.js sets it)
    this.mkSpacing = () => [spc.pipes, spc.group([B.gs0, B.gvel, B.ggrid])];
    this.k.spacing = this.mkSpacing();
    this.gSlots = G_SLOTS;
    this.paramsData = new ArrayBuffer(144);
    this.layoutBoard();
  }

  // The spacing hash's bucket room follows the busiest cell. A long range
  // makes cells wide (a range of 16 already put 80 gates in one cell of
  // cpu5_3's board layout, against 64 slots), and a bucket that overflows
  // drops pairs from one end only, which is not momentum-conserving. Read
  // the buckets' counts back now and then (main.js, about once a second
  // while spacing is on) and resize: up to the busiest cell and half again,
  // down when it is under a quarter. Capped at 32 MB of buckets; past that
  // the readout says so.
  async checkSpacing() {
    if (this.spacingBusy || !(this.p.repel > 0)) return;
    this.spacingBusy = true;
    try {
      const buf = this.b.ggrid, bytes = this.GH * 4;
      const dst = this.device.createBuffer({ size: bytes, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = this.device.createCommandEncoder();
      enc.copyBufferToBuffer(buf, 0, dst, 0, bytes);
      this.device.queue.submit([enc.finish()]);
      await dst.mapAsync(GPUMapMode.READ);
      const counts = new Uint32Array(dst.getMappedRange());
      let peak = 0;
      for (let i = 0; i < counts.length; i++) if (counts[i] > peak) peak = counts[i];
      dst.unmap(); dst.destroy();
      if (buf !== this.b.ggrid) return;   // resized meanwhile
      this.spacingPeak = peak;
      const cap = Math.max(G_SLOTS, 2 ** Math.floor(Math.log2((32 << 20) / 4 / this.GH)));
      let want = this.gSlots;
      if (peak > this.gSlots) want = Math.min(cap, 2 ** Math.ceil(Math.log2(peak * 1.5)));
      else if (peak * 4 < this.gSlots) want = Math.max(G_SLOTS, 2 ** Math.ceil(Math.log2(Math.max(1, peak) * 1.5)));
      this.spacingCap = cap;
      if (want === this.gSlots) return;
      const old = this.b.ggrid;
      this.b.ggrid = this.device.createBuffer({ size: (this.GH + this.GH * want) * 4, usage: STORAGE });
      this.gSlots = want;
      this.k.spacing = this.mkSpacing();
      // A frame already submitted may still use the old one.
      this.device.queue.onSubmittedWorkDone().then(() => old.destroy());
    } finally { this.spacingBusy = false; }
  }

  // The packed static gate data: headers, ports (their links change with
  // a rewrite), spheres.
  buildStat() {
    const graph = this.graph;
    const stat = new Float32Array((this.sphereBase + this.nS + 1) * 4);
    const su = new Uint32Array(stat.buffer), si = new Int32Array(stat.buffer);
    graph.gates.forEach((g, gi) => {
      const cells = g.w * g.h, M = GATE_MASS_PER_CELL * cells;
      const I = M * (g.w * g.w + g.h * g.h + 1) / 12;
      // .z: the gate's own size factor (activity sizes; setGateScales()),
      // times the global gate scale everywhere a port or sphere is placed.
      stat[gi * 8 + 0] = g.w / 2; stat[gi * 8 + 1] = g.h / 2; stat[gi * 8 + 2] = this.gScale?.[gi] ?? 1; stat[gi * 8 + 3] = 1 / I;
      su[gi * 8 + 4] = g.ports.length ? g.ports[0] : 0; su[gi * 8 + 5] = g.ports.length;
      su[gi * 8 + 6] = g.sphereStart; su[gi * 8 + 7] = g.cells.length;
      g.invMass = 1 / M;
    });
    graph.ports.forEach((P, pi) => {
      const o = (this.portBase + pi * 3) * 4;
      stat[o] = P.ox; stat[o + 1] = P.oy; stat[o + 2] = 0; su[o + 3] = P.gate;
      stat[o + 4] = P.nx; stat[o + 5] = P.ny; stat[o + 6] = 0; si[o + 7] = P.link;
      stat[o + 8] = P.rest; stat[o + 9] = P.io === "in" ? 0 : 1;
    });
    this.spheres.forEach(([x, y, gi], s) => {
      const o = (this.sphereBase + s) * 4;
      stat[o] = x; stat[o + 1] = y; stat[o + 2] = 0; su[o + 3] = gi;
    });
    return (this.statData = stat);
  }

  // Each gate's own size factor (activity sizes, main.js): into the
  // headers' .z, the header region written whole -- 32 bytes a gate.
  setGateScales(scales) {
    this.gScale = scales;
    let mx = 1;
    for (let g = 0; g < this.nG; g++) { this.statData[g * 8 + 2] = scales[g]; if (scales[g] > mx) mx = scales[g]; }
    this.gScaleMax = mx;
    this.device.queue.writeBuffer(this.b.stat, 0, this.statData, 0, this.nG * 8);
  }

  // Rest easing (main.js): chain ci's rests start at factor m0 now and
  // relax back to 1 on the GPU (easeMul() in the shader). One write, of the
  // chain's own slots.
  setEase(ci, m0) {
    const c = this.graph.chains[ci];
    if (!c || !c.cap) return;
    if (m0 === 1) this.ease.delete(ci); else this.ease.set(ci, { m0, t0: this.time });
    const d = this.restData, a = c.beadStart, n = c.cap;
    for (let k = a; k < a + n; k++) { d[k * 4 + 2] = m0; d[k * 4 + 3] = this.time; }
    this.device.queue.writeBuffer(this.b.rest, a * 16, d, a * 4, n * 4);
  }
  // Chain ci's easing factor now: the shader's formula.
  easeMul(ci) {
    const e = this.ease.get(ci), tau = this.p.restEase;
    if (!e || !(tau > 0)) return 1;
    const m = 1 + (e.m0 - 1) * Math.exp(-Math.max(0, this.time - e.t0) / tau);
    if (Math.abs(m - 1) < 1e-4) { this.ease.delete(ci); return 1; }
    return m;
  }

  // Per bead: prev, next, chain (-1: a retired slot), index.
  buildInfo(from = 0, to = this.nB) {
    const g = this.graph;
    const info = (this.infoData ||= new Int32Array(Math.max(1, this.nB) * 4));
    for (let i = from; i < to; i++) {
      info[i * 4] = g.beadPrev[i]; info[i * 4 + 1] = g.beadNext[i];
      info[i * 4 + 2] = g.beadLive[i] ? g.beadChain[i] : -1; info[i * 4 + 3] = g.beadIdx[i];
    }
    return info;
  }

  // After a rewrite (graph.js setLength()): new links and live flags, and
  // the born beads to place -- [{ bead, from, to, j, n }]. With `chains`,
  // only those chains' bead slots and their two ports' links are written;
  // without, everything.
  relinked(born = [], chains = null) {
    const q = this.device.queue;
    if (!chains) {
      q.writeBuffer(this.b.info, 0, this.buildInfo());
      q.writeBuffer(this.b.stat, 0, this.buildStat());
    } else {
      const g = this.graph, info = this.infoData, si = new Int32Array(this.statData.buffer);
      for (const ci of chains) {
        const c = g.chains[ci];
        if (c.cap) { this.buildInfo(c.beadStart, c.beadStart + c.cap); q.writeBuffer(this.b.info, c.beadStart * 16, info, c.beadStart * 4, c.cap * 4); }
        for (const pi of [c.src, c.dst]) {
          if (pi < 0) continue;
          const o = (this.portBase + pi * 3) * 4;
          si[o + 7] = g.ports[pi].link;
          q.writeBuffer(this.b.stat, (o + 4) * 4, this.statData, o + 4, 4);
        }
      }
    }
    if (!born.length) return;
    this.pendingBorn = (this.pendingBorn || []).concat(born);
  }

  // Positions: `beadXYZ` (nB*3) and gates' centres (nG*3), unrotated, at
  // rest. Defaults to the board's own layout.
  setLayout(beadXYZ, gateXYZ) {
    const { nB, nG, device } = this, B = this.b;
    const pos = new Float32Array(Math.max(1, nB) * 4);
    for (let i = 0; i < nB; i++) {
      pos[i * 4] = beadXYZ[i * 3]; pos[i * 4 + 1] = beadXYZ[i * 3 + 1]; pos[i * 4 + 2] = beadXYZ[i * 3 + 2];
      pos[i * 4 + 3] = 1 / BEAD_MASS;
    }
    const gs = new Float32Array(Math.max(1, nG) * 8);
    this.graph.gates.forEach((g, i) => {
      gs[i * 8] = gateXYZ[i * 3]; gs[i * 8 + 1] = gateXYZ[i * 3 + 1]; gs[i * 8 + 2] = gateXYZ[i * 3 + 2];
      gs[i * 8 + 3] = g.invMass; gs[i * 8 + 7] = 1;
    });
    for (const b of [B.pos0, B.pos1, B.prev]) device.queue.writeBuffer(b, 0, pos);
    for (const b of [B.gs0, B.gs1, B.gprev]) device.queue.writeBuffer(b, 0, gs);
    device.queue.writeBuffer(B.vel, 0, new Float32Array(Math.max(1, nB) * 4));
    device.queue.writeBuffer(B.gvel, 0, new Float32Array(Math.max(1, nG) * 8));
  }

  layoutBoard() {
    const g = this.graph;
    this.setLayout(g.beadXYZ, Float32Array.from(g.gates.flatMap(G => [G.x, G.y, 0])));
  }

  // Advance `seconds` of physics: S substeps, each predict / hash /
  // iterations / velocity. Encoded into `enc`'s own compute pass.
  step(enc, seconds) {
    const p = this.p, S = Math.max(1, p.substeps | 0), dt = seconds * p.speed / S;
    if (!(dt > 0)) return;
    const f = new Float32Array(this.paramsData), u = new Uint32Array(this.paramsData);
    f[0] = dt; f[1] = Math.exp(-p.damping * dt);
    f[2] = Math.sqrt(Math.max(0, 2 * p.damping * p.temperature * dt));
    // The widest a gate's spheres get, for the hash cell: its own size
    // factor at its largest.
    const beadR = p.noodleR * NOODLE_TO_BEAD, sphR = SPHERE_R * p.gateScale * (this.gScaleMax || 1);
    f[3] = p.centre; f[4] = p.bend; f[5] = p.align; f[6] = beadR; f[7] = SPHERE_R * p.gateScale;
    u[8] = this.nB; u[9] = this.nG; u[10] = this.nS; u[11] = this.H - 1;
    u[12] = this.portBase; u[13] = this.sphereBase; u[14] = SLOTS; u[15] = (this.frame++ * 2654435761) >>> 0;
    u[16] = p.collide ? 1 : 0; f[17] = 60; f[18] = p.gateScale; f[19] = p.restScale;
    // A hash cell must span the widest contact, or a 27-cell search misses it.
    f[20] = p.relax; f[21] = Math.max(1, 2 * beadR, beadR + sphR, 2 * sphR);
    f[24] = p.repel || 0; f[25] = Math.max(0.5, (p.repelRange || 4) * p.gateScale); u[26] = this.GH - 1; u[27] = this.gSlots;
    const pass = enc.beginComputePass();
    const run = ([pipes, group], entry, n) => {
      if (n <= 0) return;
      pass.setPipeline(pipes[entry]); pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(n / WG));
    };
    // Born beads first, placed against the positions as they stand.
    const born = this.pendingBorn || [];
    this.pendingBorn = null;
    if (born.length) {
      if (born.length * 16 > this.b.born.size) {
        // Not destroyed: a frame already submitted may still read it. Rare
        // (a rewrite of more than 256 beads at once), and small.
        this.b.born = this.device.createBuffer({ size: born.length * 32, usage: STORAGE });
        this.k.spawn = this.mkSpawn();
      }
      const rec = new Int32Array(born.length * 4);
      born.forEach((r, i) => { rec[i * 4] = r.bead; rec[i * 4 + 1] = r.from; rec[i * 4 + 2] = r.to; rec[i * 4 + 3] = r.j | (r.n << 16); });
      this.device.queue.writeBuffer(this.b.born, 0, rec);
    }
    u[22] = born.length;
    this.time += seconds;
    f[28] = this.time; f[29] = p.restEase > 0 ? p.restEase : 0;
    f[32] = Math.max(0.25, this.aoRadius); u[33] = this.AH - 1; u[34] = AO_SLOTS;
    this.device.queue.writeBuffer(this.b.params, 0, this.paramsData);
    const K = Math.max(1, p.iterations | 0);
    if (born.length) run(this.k.spawn, "main", born.length);
    for (let s = 0; s < S; s++) {
      if (p.repel > 0) {
        run(this.k.spacing, "clear", this.GH); run(this.k.spacing, "insert", this.nG); run(this.k.spacing, "push", this.nG);
      }
      run(this.k.predict, "beads", this.nB); run(this.k.predict, "gates", this.nG);
      if (p.collide) { run(this.k.hash, "clear", this.H); run(this.k.hash, "insert", this.nB + this.nS); }
      for (let k = 0; k < K; k++) {
        run(this.k.solveAB, "beads", this.nB); run(this.k.solveAB, "gates", this.nG);
        run(this.k.solveBA, "beads", this.nB); run(this.k.solveBA, "gates", this.nG);
      }
      run(this.k.velocity, "beads", this.nB); run(this.k.velocity, "gates", this.nG);
    }
    pass.end();
  }

  // For tests and debugging: the bead positions and gate states, read back.
  async read() {
    const { device } = this, B = this.b;
    const copy = async (src, bytes) => {
      const dst = device.createBuffer({ size: Math.max(16, bytes), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(src, 0, dst, 0, Math.max(16, bytes));
      device.queue.submit([enc.finish()]);
      await dst.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(dst.getMappedRange().slice(0));
      dst.unmap(); dst.destroy();
      return out;
    };
    return { beads: await copy(B.pos0, this.nB * 16), gates: await copy(B.gs0, this.nG * 32) };
  }

  // Crowding for the renderer (AO above), from the positions step() just
  // left: one hash and one gather, encoded after step() into `enc` (it
  // reads the params step() wrote). Skipped when the shading does not use it.
  occlusion(enc) {
    const pass = enc.beginComputePass();
    const run = (entry, n) => {
      if (n <= 0) return;
      pass.setPipeline(this.k.ao[0][entry]); pass.setBindGroup(0, this.k.ao[1]);
      pass.dispatchWorkgroups(Math.ceil(n / WG));
    };
    run("clear", this.AH); run("insert", this.nB + this.nS); run("gather", this.nB + this.nG);
    pass.end();
  }

  // A whole buffer's bytes, for checks (web/tests/graph3d_gpu.mjs: the
  // per-chain writes against what a full rebuild would write).
  async readBuffer(buf) {
    const dst = this.device.createBuffer({ size: buf.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = this.device.createCommandEncoder();
    enc.copyBufferToBuffer(buf, 0, dst, 0, buf.size);
    this.device.queue.submit([enc.finish()]);
    await dst.mapAsync(GPUMapMode.READ);
    const out = dst.getMappedRange().slice(0);
    dst.unmap(); dst.destroy();
    return out;
  }

  destroy() { for (const b of Object.values(this.b)) b.destroy(); }
}

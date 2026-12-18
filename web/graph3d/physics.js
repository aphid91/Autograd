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
  // Splice time: seconds a rewrite takes to grow or shrink a noodle by a
  // tile. A splice gives the links it makes rest lengths that keep the
  // stretch they carry now, then eases them to their own (see SPLICE). 0:
  // at once, which snaps.
  restEase: 0.4,
  // Mass and charge (see "Mass and charge" below): a gate's mass, moment of
  // inertia and spacing charge scale with its size to this power. 0 is the
  // old behaviour: mass by footprint, every charge 1.
  sizeExp: 0,
  // Spacing: a soft repulsion between gates within `repelRange` tiles (times
  // the gate scale), strongest at contact and nothing at the cutoff -- the
  // grid variant of Fruchterman and Reingold's layout. It gives the tangle
  // volume against belts that shrink and pull it together; collisions alone
  // only stop gates at contact, so it clumped. `repel` is the push at
  // contact, in cells/s^2 for a one-mass body. 0 off.
  repel: 0,
  repelRange: 4,
  // Substeps between workings-out of the spacing force; it is applied
  // every substep. 8 is once a frame at the default 8 substeps.
  repelEvery: 8,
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

const WG = 64;

const COMMON = /* wgsl */ `
struct Params {
  dt: f32, decay: f32, kick: f32, centre: f32,
  bend: f32, align: f32, beadR: f32, sphereR: f32,
  nBeads: u32, nGates: u32, nSpheres: u32, hashMask: u32,
  portBase: u32, sphereBase: u32, slots: u32, seed: u32,
  collide: u32, maxSpeed: f32, gateScale: f32, restScale: f32,
  relax: f32, cellSize: f32, nSpawn: u32, pad2: u32,
  repel: f32, repelCell: f32, gHashMask: u32, pad6: u32,
  now: f32, easeTau: f32, sizeExp: f32, pad4: u32,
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

// Mass and charge. A gate's size is its activity factor (stat .z, 1 with
// activity sizes off) times the square root of its footprint's cells: the
// side of its box. Its mass is 4 per cell times factor^sizeExp, its moment of
// inertia likewise, and its spacing charge size^sizeExp. At the exponent's
// default of 0 that is exactly the old physics: mass by footprint, every
// charge 1. The mass stays per cell at any exponent, so a footprint law
// never changes; only the charge sees the footprint through the exponent.
fn massK(g: u32) -> f32 { return pow(max(stat[g * 2u].z, 1e-3), P.sizeExp); }
fn chargeOf(g: u32) -> f32 {
  let h = stat[g * 2u];
  return pow(max(h.z, 1e-3) * sqrt(max(4.0 * h.x * h.y, 1.0)), P.sizeExp);
}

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
  let mk = massK(g);
  let invI = stat[g * 2u].w / mk;
  var v = gvel[g * 2u]; var w = gvel[g * 2u + 1u];
  let n = bitcast<u32>(v.w) + 1u;
  let s = P.seed ^ 0x9e3779b9u;
  var lin = v.xyz * P.decay + gauss3(g * 2246822519u + s, n) * (P.kick * sqrt(p.w / mk)) - p.xyz * (P.centre * P.dt);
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
@group(0) @binding(8) var<storage, read> rest: array<vec4f>;      // per bead: the link to prev, then to next (RAMP)

// Mass and charge. A gate's size is its activity factor (stat .z, 1 with
// activity sizes off) times the square root of its footprint's cells: the
// side of its box. Its mass is 4 per cell times factor^sizeExp, its moment of
// inertia likewise, and its spacing charge size^sizeExp. At the exponent's
// default of 0 that is exactly the old physics: mass by footprint, every
// charge 1. The mass stays per cell at any exponent, so a footprint law
// never changes; only the charge sees the footprint through the exponent.
fn massK(g: u32) -> f32 { return pow(max(stat[g * 2u].z, 1e-3), P.sizeExp); }
fn chargeOf(g: u32) -> f32 {
  let h = stat[g * 2u];
  return pow(max(h.z, 1e-3) * sqrt(max(4.0 * h.x * h.y, 1.0)), P.sizeExp);
}

// Every link's rest length, ramped (Physics.setRamp(), SPLICE): a vec4 per
// link end -- (target, from, t0, t1) -- easing from "from" at t0 to the
// target at t1. Both ends of a link hold the same one. A port's link is
// its bead's: a splice changes those too. Unscaled; restScale here.
fn restOf(i: u32, side: u32) -> f32 {
  let r = rest[i * 2u + side];
  if (P.now >= r.w) { return r.x * P.restScale; }
  return mix(r.y, r.x, smoothstep(r.z, r.w, P.now)) * P.restScale;
}

// A gate's inverse mass at a point r from its centre, along direction n.
fn gateW(g: u32, r: vec3f, n: vec3f) -> f32 {
  let c = cross(r, n);
  return (gIn[g * 2u].w + dot(c, c) * stat[g * 2u].w) / massK(g);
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
      let o = posIn[u32(r)]; q = o.xyz; wo = o.w; rl = restOf(i, side);
    } else {
      let an = anchorOf(u32(-2 - r));
      q = an.a; rl = restOf(i, side);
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
  //
  // The point a bead is pulled to is on the line between its neighbours at
  // the share its rests give, not the midpoint: C = x_j - (al x_prev + be
  // x_next), al = r_next / (r_prev + r_next), be = 1 - al, gradient 1, -al,
  // -be. With equal rests that is the midpoint, as it always was; while a
  // splice ramps one link (a half-tile link beside a whole one), the
  // midpoint would push the bead ALONG a straight chain.
  if (P.bend > 0.0) {
    if (inf.x >= 0 && inf.y >= 0) {
      let a = posIn[u32(inf.x)]; let b = posIn[u32(inf.y)];
      let rp = restOf(i, 0u); let rn = restOf(i, 1u);
      let al = rn / max(rp + rn, 1e-6); let be = 1.0 - al;
      let c = x - (a.xyz * al + b.xyz * be);
      let sc = 1.0 / (w + al * al * a.w + be * be * b.w);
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
      let rpj = restOf(u32(j), 0u); let rnj = restOf(u32(j), 1u);
      let alj = rnj / max(rpj + rnj, 1e-6); let bej = 1.0 - alj;
      // Side 0: j is our prev, so we are its next (weight bej); side 1 the
      // other way round.
      var xp = x; var wp = w; var xn = bk.xyz; var wn = bk.w; var coef = alj;
      if (side == 0u) { xp = bk.xyz; wp = bk.w; xn = x; wn = w; coef = bej; }
      let c = bj.xyz - (xp * alj + xn * bej);
      let sc = 1.0 / (bj.w + alj * alj * wp + bej * bej * wn);
      acc += coef * w * sc * c * P.bend; n += 1.0;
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
  let p = p4.xyz;
  if (p4.w == 0.0) { gOut[g * 2u] = p4; gOut[g * 2u + 1u] = q; return; }
  let mk = massK(g);
  let invM = p4.w / mk;
  let h1 = stat[g * 2u + 1u];
  let invI = stat[g * 2u].w / mk;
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
    // A bead's link: its rest is the bead's (restOf(): an output port is
    // its bead's prev, an input its next), so both sides agree mid-splice.
    var rl = me.rest;
    if (link >= 0) {
      rl = restOf(u32(link), select(1u, 0u, stat[P.portBase + pi * 3u + 2u].y > 0.5));
      let o = posIn[u32(link)]; b = o.xyz; wb = o.w;
      // Alignment, from this side: the point out along the normal, to the bead.
      let t = me.a + me.n * rl;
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
      let lam = -(len - rl) / (wa + wb);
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
  gOut[g * 2u] = vec4f(p + dp * k, p4.w);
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

// --- spacing: a soft repulsion between gates, through a sorted grid -----------------
// Every gate within R = repelCell of another pushes it away with
// (1 - d/R)^2 times their two charges (chargeOf(): 1 at the default size
// exponent), the same force from both ends, divided by each gate's own
// mass: momentum is conserved.
//
// The search is a SORTED grid (a counting sort, Green's particle method):
// cells half the cutoff wide, so the 5^3 around a gate hold every gate in
// range while scanning about half the volume the old cutoff-wide 27 cells
// did, and each cell's gates sit together in one array (`sorted`: position
// and charge), so a cell is read as one run rather than gathered from
// scattered slots. Nothing caps a cell -- the old fixed slots could
// overflow, dropping pairs from one end -- and the buffers are a few
// hundred KB rather than tens of MB.
//
//   clear    every bucket's count to 0
//   count    each gate's bucket (a hash of its cell) and its rank in it
//   scan     the counts into each bucket's start (one workgroup)
//   scatter  each gate into its bucket's run of `sorted`
//   force    each gate sums the pushes from the 125 cells around it, into
//            `accel` as an acceleration
//   apply    every substep: velocity += accel * dt
//
// The first five run every `repelEvery` substeps (Physics.step()), the
// last every substep: the push is a soft, slowly changing force, so one
// worked out from the positions at a substep holds for the next few.
// Two cells of the 125 can hash to one bucket; a gate counts only in the
// cell it actually sits in, so that bucket's gates are never counted
// twice, and a stranger hashed into it never counts at all.
const SPACING = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> gs: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> gvel: array<vec4f>;
@group(0) @binding(3) var<storage, read> stat: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> counts: array<atomic<u32>>;   // per bucket: count, then start
@group(0) @binding(5) var<storage, read_write> keys: array<vec2u>;           // per gate: bucket, rank (then sorted index)
@group(0) @binding(6) var<storage, read_write> sorted: array<vec4f>;         // position, charge, bucket by bucket
@group(0) @binding(7) var<storage, read_write> accel: array<vec4f>;          // per gate: acceleration
fn massK(g: u32) -> f32 { return pow(max(stat[g * 2u].z, 1e-3), P.sizeExp); }
fn chargeOf(g: u32) -> f32 {
  let h = stat[g * 2u];
  return pow(max(h.z, 1e-3) * sqrt(max(4.0 * h.x * h.y, 1.0)), P.sizeExp);
}
fn gcell(x: vec3f) -> vec3i { return vec3i(floor(x / (P.repelCell * 0.5))); }
fn gbucket(c: vec3i) -> u32 {
  return ((u32(c.x) * 73856093u) ^ (u32(c.y) * 19349663u) ^ (u32(c.z) * 83492791u)) & P.gHashMask;
}
@compute @workgroup_size(${WG}) fn clear(@builtin(global_invocation_id) id: vec3u) {
  if (id.x <= P.gHashMask) { atomicStore(&counts[id.x], 0u); }
}
@compute @workgroup_size(${WG}) fn count(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let b = gbucket(gcell(gs[g * 2u].xyz));
  keys[g] = vec2u(b, atomicAdd(&counts[b], 1u));
}
// An exclusive scan of every bucket's count, in place, by one workgroup:
// each thread sums its own stretch, the 256 sums are scanned in shared
// memory, and each thread then writes its stretch's starts.
var<workgroup> part: array<u32, 256>;
@compute @workgroup_size(256) fn scan(@builtin(local_invocation_id) lid: vec3u) {
  let n = P.gHashMask + 1u; let per = (n + 255u) / 256u; let a = lid.x * per;
  var sum = 0u;
  for (var i = 0u; i < per; i++) { let k = a + i; if (k < n) { sum += atomicLoad(&counts[k]); } }
  part[lid.x] = sum;
  workgroupBarrier();
  for (var o = 1u; o < 256u; o = o * 2u) {
    var v = 0u;
    if (lid.x >= o) { v = part[lid.x - o]; }
    workgroupBarrier();
    part[lid.x] += v;
    workgroupBarrier();
  }
  var run = 0u;
  if (lid.x > 0u) { run = part[lid.x - 1u]; }
  for (var i = 0u; i < per; i++) {
    let k = a + i;
    if (k < n) { let c = atomicLoad(&counts[k]); atomicStore(&counts[k], run); run += c; }
  }
}
@compute @workgroup_size(${WG}) fn scatter(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let k = keys[g];
  let j = atomicLoad(&counts[k.x]) + k.y;
  sorted[j] = vec4f(gs[g * 2u].xyz, chargeOf(g));
  keys[g] = vec2u(k.x, j);
}
@compute @workgroup_size(${WG}) fn force(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let p4 = gs[g * 2u];
  if (p4.w == 0.0) { accel[g] = vec4f(0.0); return; }
  let x = p4.xyz; let R = P.repelCell; let me = keys[g].y;
  let n = P.gHashMask + 1u;
  var f = vec3f(0.0);
  let c0 = gcell(x);
  for (var dz = -2; dz <= 2; dz++) { for (var dy = -2; dy <= 2; dy++) { for (var dx = -2; dx <= 2; dx++) {
    let c = c0 + vec3i(dx, dy, dz);
    let b = gbucket(c);
    let start = atomicLoad(&counts[b]);
    var end = P.nGates;
    if (b + 1u < n) { end = atomicLoad(&counts[b + 1u]); }
    for (var j = start; j < end; j++) {
      if (j == me) { continue; }
      let q = sorted[j];
      if (any(gcell(q.xyz) != c)) { continue; }
      let d = x - q.xyz; let len = length(d);
      if (len >= R || len < 1e-6) { continue; }
      let s = 1.0 - len / R;
      f += (d / len) * (s * s * q.w);
    }
  }}}
  // A force, so the acceleration is f / M: heavy gates move less.
  accel[g] = vec4f(f * (P.repel * chargeOf(g) * p4.w / massK(g)), 0.0);
}
@compute @workgroup_size(${WG}) fn apply(@builtin(global_invocation_id) id: vec3u) {
  let g = id.x;
  if (g >= P.nGates) { return; }
  let v = gvel[g * 2u];
  gvel[g * 2u] = vec4f(v.xyz + accel[g].xyz * P.dt, v.w);
}
`;

// --- splice: grow or shrink a noodle without a jolt --------------------------------
// One record per change (Physics.relinked()), placed and linked here
// because positions live on the GPU. Two kinds:
//
//   born   (bead, from, to, j | n << 16): bead j of n splitting the link
//          from `from` (the chain's old last bead) to `to` (its destination
//          port). They are spread evenly along it, moving as `from` moves.
//   merge  (z, y, to, -1): the shrink's end. Bead z, the chain's last, is
//          retired (by the host's links); y, before it, takes its link to
//          the port.
//
// A distance constraint's pull is its stretch (length - rest), so each link
// a splice makes gets a rest that keeps the stretch the link it replaces
// carries NOW -- the pull on every bead and gate is what it was -- and then
// eases to its own rest over the splice time (RAMP: restOf() in SOLVE). The
// old way set the new rests at once: a shrink's last bead was yanked a tile
// to its port at the solver's speed limit, a grow's new beads were pushed
// apart from a half-tile gap. A link's rest is never below 0.05 tiles: a
// zero-length link has no direction, and the solver skips it.
const SPLICE = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read_write> pos0: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> pos1: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> prev: array<vec4f>;
@group(0) @binding(4) var<storage, read_write> vel: array<vec4f>;
@group(0) @binding(5) var<storage, read> gs: array<vec4f>;
@group(0) @binding(6) var<storage, read> stat: array<vec4f>;
@group(0) @binding(7) var<storage, read> rec: array<vec4i>;
@group(0) @binding(8) var<storage, read_write> rest: array<vec4f>;
fn endPos(r: i32) -> vec3f {
  if (r >= 0) { return pos0[u32(r)].xyz; }
  let e = stat[P.portBase + u32(-2 - r) * 3u];
  let g = bitcast<u32>(e.w);
  return gs[g * 2u].xyz + qrot(gs[g * 2u + 1u], e.xyz * (P.gateScale * stat[g * 2u].z));
}
// A link end's rest now, unscaled (restOf() in SOLVE, without restScale).
fn restNow(e: vec4f) -> f32 {
  if (P.now >= e.w) { return e.x; }
  return mix(e.y, e.x, smoothstep(e.z, e.w, P.now));
}
fn ramp(goal: f32, start: f32) -> vec4f { return vec4f(goal, start, P.now, P.now + max(P.easeTau, 0.0)); }
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.nSpawn) { return; }
  let r = rec[id.x];
  let rs = max(P.restScale, 1e-6);
  if (r.w < 0) {
    let z = u32(r.x); let y = u32(r.y);
    let pz = pos0[z].xyz; let py = pos0[y].xyz;
    let pb = select(pz, endPos(r.z), r.z != ${NONE});
    let ez = rest[z * 2u + 1u];
    // The stretch z's link to the port carries, now kept by y's.
    let e = length(pb - pz) - restNow(ez) * rs;
    rest[y * 2u + 1u] = ramp(ez.x, max(length(pb - py) - e, 0.05 * rs) / rs);
    let vy = vel[y]; let vz = vel[z];
    vel[y] = vec4f((vy.xyz + vz.xyz) * 0.5, vy.w);
    return;
  }
  let i = u32(r.x); let a = u32(max(r.y, 0));
  let pa = endPos(r.y);
  let pb = select(pa + vec3f(0.0, 0.0, 0.5), endPos(r.z), r.z != ${NONE});
  let j = f32(r.w & 0xffff); let n = f32(r.w >> 16u);
  // The link being split: its rest now and the stretch it carries. Read
  // here, rewritten by link() after: every born bead of it reads it first.
  let old = rest[a * 2u + 1u];
  let x = length(pb - pa);
  let e = x - restNow(old) * rs;
  let f = max(x / (n + 1.0) - e, 0.05 * rs) / rs;
  let t = (j + 1.0) / (n + 1.0);
  // A hair of sideways jitter so no two land exactly in line.
  let jit = (gauss3(i * 2654435761u, P.seed) * 0.02);
  let p = vec4f(mix(pa, pb, t) + jit, 1.0);
  pos0[i] = p; pos1[i] = p; prev[i] = p;
  // Moving with the bead it grew from, not from rest.
  vel[i] = vec4f(vel[a].xyz, vel[i].w);
  rest[i * 2u] = ramp(1.0, f);
  rest[i * 2u + 1u] = ramp(select(1.0, old.x, j == n - 1.0), f);
}
// The old last bead's link to the first born: the same ramp, from its side.
@compute @workgroup_size(${WG}) fn link(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.nSpawn) { return; }
  let r = rec[id.x];
  if (r.w < 0 || (r.w & 0xffff) != 0 || r.y < 0) { return; }
  rest[u32(r.y) * 2u + 1u] = rest[u32(r.x) * 2u];
}
`;

// Tension, for the rewriter (rewrite.js): each run's noodle stretch,
// (length / rest length) - 1, over every link of its live beads, ports
// included, each link's rest the one the solver is holding it to now
// (restOf(), ramps and all). tension.js is the same sum on the host, over
// a full readback; this reads back one float a run, so it can run every
// frame. One thread a run (`runs`: beadStart, live beads, src, dst ports).
const TENSION = COMMON + /* wgsl */ `
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> gs: array<vec4f>;
@group(0) @binding(3) var<storage, read> stat: array<vec4f>;
@group(0) @binding(4) var<storage, read> rest: array<vec4f>;
@group(0) @binding(5) var<storage, read> runs: array<vec4i>;
@group(0) @binding(6) var<storage, read_write> out: array<f32>;
fn restOf(i: u32, side: u32) -> f32 {
  let r = rest[i * 2u + side];
  if (P.now >= r.w) { return r.x * P.restScale; }
  return mix(r.y, r.x, smoothstep(r.z, r.w, P.now)) * P.restScale;
}
fn anchor(p: u32) -> vec3f {
  let e = stat[P.portBase + p * 3u];
  let g = bitcast<u32>(e.w);
  return gs[g * 2u].xyz + qrot(gs[g * 2u + 1u], e.xyz * (P.gateScale * stat[g * 2u].z));
}
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  let r = id.x;
  if (r >= arrayLength(&runs)) { return; }
  let c = runs[r];
  let n = c.y;
  if (n <= 0) { out[r] = 0.0; return; }
  let s = u32(c.x);
  var len = 0.0; var rl = 0.0;
  for (var k = 0u; k + 1u < u32(n); k++) {
    len += length(pos[s + k + 1u].xyz - pos[s + k].xyz);
    rl += restOf(s + k, 1u);
  }
  if (c.z >= 0) { len += length(pos[s].xyz - anchor(u32(c.z))); rl += restOf(s, 0u); }
  if (c.w >= 0) { let e = s + u32(n) - 1u; len += length(anchor(u32(c.w)) - pos[e].xyz); rl += restOf(e, 1u); }
  out[r] = select(0.0, len / rl - 1.0, rl > 0.0);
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
      rest: buf(nB * 32),
      gs0: buf(nG * 32), gs1: buf(nG * 32), gprev: buf(nG * 32), gvel: buf(nG * 32),
      stat: buf(stat.byteLength),
      grid: buf((H + H * SLOTS) * 4),
      gcounts: buf(this.GH * 4), gkeys: buf(nG * 8), gsorted: buf(nG * 16), gforce: buf(nG * 16),
      agrid: buf((Math.min(H, 1 << 16) * (1 + AO_SLOTS)) * 4),
      ao: buf((nB + nG) * 4),
      runs: buf(Math.max(1, graph.runChain.length) * 16),
      tension: buf(Math.max(1, graph.runChain.length) * 4),
      tensionStage: device.createBuffer({ size: Math.max(16, graph.runChain.length * 4), usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
    };
    this.nRuns = graph.runChain.length;
    this.runData = new Int32Array(Math.max(1, this.nRuns) * 4);
    graph.runChain.forEach((ci, r) => this.writeRun(r, false));
    device.queue.writeBuffer(B.runs, 0, this.runData);
    device.queue.writeBuffer(B.info, 0, info);
    // Per bead, per link end (prev, then next): (target, from, t0, t1), the
    // shader's RAMP. Every link starts at its own rest: a bead's to a bead
    // from the graph (one tile, or a tunnel's), a port's the port's. This
    // copy is the host's view of it; a ramp the GPU started (a splice) has
    // a "from" only the GPU knows, kept here as NaN (restAt()).
    this.restData = new Float32Array(Math.max(1, nB) * 8);
    this.time = 0;           // seconds of step(), the shader's now
    for (let i = 0; i < nB; i++) for (let side = 0; side < 2; side++) {
      const o = (i * 2 + side) * 4, t = this.baseRest(i, side);
      this.restData[o] = t; this.restData[o + 1] = t;
    }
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
    const spc = mk(SPACING, ["r", "w", "r", "w", "w", "w", "w"], ["clear", "count", "scan", "scatter", "force", "apply"]);
    const ha = mk(HASH, ["r", "r", "r", "w", "r"], ["clear", "insert"]);
    const sp = mk(SPLICE, ["w", "w", "w", "w", "r", "r", "r", "w"], ["main", "link"]);
    this.mkSpawn = () => [sp.pipes, sp.group([B.pos0, B.pos1, B.prev, B.vel, B.gs0, B.stat, B.born, B.rest])];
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
    const tk = mk(TENSION, ["r", "r", "r", "r", "r", "w"], ["main"]);
    this.k.tension = [tk.pipes, tk.group([B.pos0, B.gs0, B.stat, B.rest, B.runs, B.tension])];
    this.tensionBusy = false;
    this.k.spacing = [spc.pipes, spc.group([B.gs0, B.gvel, B.stat, B.gcounts, B.gkeys, B.gsorted, B.gforce])];
    this.spaceTick = 0;      // substeps since the spacing force was last worked out
    this.paramsData = new ArrayBuffer(144);
    this.layoutBoard();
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

  // A link end's own rest, unscaled: to a port, the port's; to a bead,
  // the graph's (one tile, or a tunnel's measured length).
  baseRest(i, side) {
    const g = this.graph, j = side ? g.beadNext[i] : g.beadPrev[i];
    if (j <= -2) return g.ports[-2 - j].rest;
    return g.beadRest[i * 2 + side];
  }
  // Link end (i, side)'s rest now, unscaled: the shader's restOf() on the
  // host's copy. A ramp the GPU started reads as its target.
  restAt(i, side) {
    const d = this.restData, o = (i * 2 + side) * 4;
    if (!(this.time < d[o + 3]) || !Number.isFinite(d[o + 1])) return d[o];
    const x = Math.min(1, Math.max(0, (this.time - d[o + 2]) / (d[o + 3] - d[o + 2])));
    return d[o + 1] + (d[o] - d[o + 1]) * x * x * (3 - 2 * x);
  }
  // Whether link end (i, side) is still easing.
  ramping(i, side) { return this.time < this.restData[(i * 2 + side) * 4 + 3]; }
  // Ease the link from bead i to its next (and the same link from the other
  // end) from its rest now to `target` over the splice time. Two 16-byte
  // writes. For the host's own ramps: a shrink's link closing, or opening
  // again when a grow cancels it.
  setRamp(i, target) {
    const d = this.restData, tau = Math.max(0, this.p.restEase || 0);
    const rec = [target, this.restAt(i, 1), this.time, this.time + tau];
    const j = this.graph.beadNext[i];
    const ends = [[i, 1]];
    if (j >= 0) ends.push([j, 0]);
    for (const [b, side] of ends) {
      const o = (b * 2 + side) * 4;
      d.set(rec, o);
      this.device.queue.writeBuffer(this.b.rest, o * 4, d, o, 4);
    }
  }

  // Run r's record for the tension pass: (beadStart, live beads, src, dst).
  writeRun(r, upload = true) {
    const c = this.graph.chains[this.graph.runChain[r]], d = this.runData, o = r * 4;
    d[o] = c.beadStart; d[o + 1] = c.n ?? c.L; d[o + 2] = c.src; d[o + 3] = c.dst;
    if (upload) this.device.queue.writeBuffer(this.b.runs, o * 4, d, o, 4);
  }

  // Each run's tension (TENSION), measured from the positions step() just
  // left and copied out, encoded after step() into `enc`; then, once that is
  // submitted, readTension() maps it. False while a reading is still out.
  tension(enc) {
    if (this.tensionBusy || !this.nRuns) return false;
    const pass = enc.beginComputePass();
    pass.setPipeline(this.k.tension[0].main); pass.setBindGroup(0, this.k.tension[1]);
    pass.dispatchWorkgroups(Math.ceil(this.nRuns / WG));
    pass.end();
    enc.copyBufferToBuffer(this.b.tension, 0, this.b.tensionStage, 0, this.nRuns * 4);
    this.tensionBusy = true;
    return true;
  }
  async readTension() {
    try {
      const st = this.b.tensionStage;
      await st.mapAsync(GPUMapMode.READ);
      const out = new Float32Array(st.getMappedRange().slice(0));
      st.unmap();
      return out;
    } finally { this.tensionBusy = false; }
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

  // After a rewrite (graph.js setLength(), endFuse()): new links and live
  // flags, and the splices to make on the GPU (SPLICE) -- born beads
  // { bead, from, to, j, n } and shrinks' ends { merge: true, z, y, to }.
  // With `chains`, only those chains' bead slots and their two ports' links
  // are written; without, everything.
  relinked(born = [], chains = null) {
    const q = this.device.queue;
    if (!chains) {
      q.writeBuffer(this.b.info, 0, this.buildInfo());
      this.graph.runChain.forEach((ci, r) => this.writeRun(r, false));
      q.writeBuffer(this.b.runs, 0, this.runData);
      q.writeBuffer(this.b.stat, 0, this.buildStat());
    } else {
      const g = this.graph, info = this.infoData, si = new Int32Array(this.statData.buffer);
      for (const ci of chains) {
        const c = g.chains[ci];
        if (c.cap) { this.buildInfo(c.beadStart, c.beadStart + c.cap); q.writeBuffer(this.b.info, c.beadStart * 16, info, c.beadStart * 4, c.cap * 4); }
        if (c.run >= 0) this.writeRun(c.run);
        for (const pi of [c.src, c.dst]) {
          if (pi < 0) continue;
          const o = (this.portBase + pi * 3) * 4;
          si[o + 7] = g.ports[pi].link;
          q.writeBuffer(this.b.stat, (o + 4) * 4, this.statData, o + 4, 4);
        }
      }
    }
    if (!born.length) return;
    // The host's copy of the ramps SPLICE starts (their "from" is the GPU's).
    const d = this.restData, tau = Math.max(0, this.p.restEase || 0);
    const set = (b, side, target) => d.set([target, NaN, this.time, this.time + tau], (b * 2 + side) * 4);
    const old = new Map();
    for (const r of born) if (!r.merge && r.from >= 0 && !old.has(r.from)) old.set(r.from, d[(r.from * 2 + 1) * 4]);
    for (const r of born) {
      if (r.merge) { set(r.y, 1, d[(r.z * 2 + 1) * 4]); continue; }
      set(r.bead, 0, 1);
      set(r.bead, 1, r.j === r.n - 1 ? (old.get(r.from) ?? 1) : 1);
      if (r.j === 0 && r.from >= 0) set(r.from, 1, 1);
    }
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
  //
  // FIXED substeps. Each advances h = 1 / (60 S) seconds (times `speed` of
  // physics time), whatever the frame rate: a frame runs as many whole ones
  // as it owes, and the rest waits for the next. A position solver's
  // stiffness goes as 1 / dt^2 and its velocities are position changes over
  // dt, so a step that followed the frame time changed the physics with
  // the frame rate -- a frame-rate dip injected energy. A frame owes at
  // most two frames' worth (2/60 s, 2S substeps): a machine that cannot
  // keep up runs the physics slower, never with bigger steps.
  // `seconds` is the real time since the last call. Returns the substeps run.
  // `ts`: the pass's timestampWrites, for the frame profiler (main.js).
  step(enc, seconds, ts = null) {
    const p = this.p, S = Math.max(1, p.substeps | 0), h = 1 / (60 * S), dt = h * p.speed;
    this.owed = Math.min((this.owed || 0) + Math.max(0, seconds), 2 / 60);
    const n = Math.min(2 * S, Math.floor(this.owed / h + 1e-6));
    this.lastSteps = n > 0 && dt > 0 ? n : 0;
    if (!this.lastSteps) return 0;
    this.owed -= n * h;
    this.simulated = (this.simulated || 0) + n * h;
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
    f[24] = p.repel || 0; f[25] = Math.max(0.5, (p.repelRange || 4) * p.gateScale); u[26] = this.GH - 1;
    const pass = enc.beginComputePass(ts ? { timestampWrites: ts } : undefined);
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
      born.forEach((r, i) => {
        if (r.merge) { rec[i * 4] = r.z; rec[i * 4 + 1] = r.y; rec[i * 4 + 2] = r.to; rec[i * 4 + 3] = -1; return; }
        rec[i * 4] = r.bead; rec[i * 4 + 1] = r.from; rec[i * 4 + 2] = r.to; rec[i * 4 + 3] = r.j | (r.n << 16);
      });
      this.device.queue.writeBuffer(this.b.born, 0, rec);
    }
    u[22] = born.length;
    this.time += n * h;
    f[28] = this.time; f[29] = p.restEase > 0 ? p.restEase : 0; f[30] = p.sizeExp || 0;
    f[32] = Math.max(0.25, this.aoRadius); u[33] = this.AH - 1; u[34] = AO_SLOTS;
    this.device.queue.writeBuffer(this.b.params, 0, this.paramsData);
    const K = Math.max(1, p.iterations | 0);
    // Splices first, against the positions as they stand: placed and
    // linked (main), then the old last beads' links rewritten (link) once
    // every born bead has read them.
    if (born.length) { run(this.k.spawn, "main", born.length); run(this.k.spawn, "link", born.length); }
    // Spacing: the force worked out every `repelEvery` substeps (counted
    // across frames), applied every substep. Switched on, it is worked out
    // at once: the force buffer holds whatever it last held.
    const every = Math.max(1, p.repelEvery | 0);
    if (!(p.repel > 0)) this.spaceTick = 0;
    for (let s = 0; s < n; s++) {
      if (p.repel > 0) {
        if (this.spaceTick % every === 0) this.spacingForce(run);
        this.spaceTick++;
        run(this.k.spacing, "apply", this.nG);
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
    return n;
  }

  // The spacing force's passes (SPACING), into `run` -- a dispatcher on a
  // compute pass whose params are written.
  spacingForce(run) {
    run(this.k.spacing, "clear", this.GH);
    run(this.k.spacing, "count", this.nG);
    run(this.k.spacing, "scan", 1);     // exactly one workgroup (of 256): run() dispatches ceil(n / 64)
    run(this.k.spacing, "scatter", this.nG);
    run(this.k.spacing, "force", this.nG);
  }

  // For tests: the spacing force worked out now, from the positions as
  // they stand, read back (an acceleration per gate, xyz + 0). The params
  // are the last step()'s.
  async spacingNow() {
    const enc = this.device.createCommandEncoder(), pass = enc.beginComputePass();
    const run = ([pipes, group], entry, n) => {
      if (n <= 0) return;
      pass.setPipeline(pipes[entry]); pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(n / WG));
    };
    this.spacingForce(run);
    pass.end();
    this.device.queue.submit([enc.finish()]);
    return new Float32Array(await this.readBuffer(this.b.gforce));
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

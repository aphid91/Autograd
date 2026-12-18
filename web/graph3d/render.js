// Graph3D's renderer: draws straight from the physics buffers, nothing read
// back (see web/graph3d.md, "Drawing").
//
//   chains  a smooth tube: each spring a cubic (Hermite) curve through its
//           beads, cut into a few tapered round-cone impostors; in snake
//           mode the radius swells round each token
//   gates   lit boxes, rounded boxes or ovals in the machine's colour
//   ports   small spheres: blue inputs, red outputs
//   tokens  sphere impostors, green above zero and red at or below, placed
//           by interpolating between beads in the vertex shader
//
// An impostor is a camera-facing square round the shape's bounding sphere;
// the fragment shader casts the pixel's ray at the real shape and writes its
// depth, so impostors and boxes intersect correctly.

import { SPHERE_R } from "./physics.js";

export const PORT_R = 0.12;

const CAMERA = /* wgsl */ `
struct Cam {
  viewProj: mat4x4f,
  eye: vec4f, right: vec4f, up: vec4f,
  light: vec4f,
  misc: vec4f,     // x: port base, y: gate scale, z: noodle radius, w: token radius
  opts: vec4f,     // x: rest scale, y: snake (bulges) on, z: bulge half-length (positions), w: tube pieces per spring
  shape: vec4f,    // x: gate shape (0 box, 1 rounded, 2 oval), y: roundness
  // Lighting (main.js's Lighting folder). Colours are linear when filmic.
  lightCol: vec4f, // rgb, w: strength
  sky: vec4f,      // rgb times ambient, w: filmic (1) or not
  ground: vec4f,   // rgb times ambient
  bg: vec4f,       // rgb as displayed, w: fog strength
  mat: vec4f,      // gloss, highlight, rim, crowding strength
  fog: vec4f,      // fog start, fog end (distance from the eye), beads in the AO table, 0
};
@group(0) @binding(0) var<uniform> C: Cam;

fn qrot(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}
// The two triangles of a quad, as corners in -1..1.
fn corner(vi: u32) -> vec2f {
  var c = array<vec2f, 6>(vec2f(-1, -1), vec2f(1, -1), vec2f(1, 1), vec2f(-1, -1), vec2f(1, 1), vec2f(-1, 1));
  return c[vi];
}
fn aces(x: vec3f) -> vec3f {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0));
}
// The one lighting model: a sky/ground ambient (by the normal's y, the
// light's vertical), one directional light with a Blinn highlight, a rim,
// then optionally filmic tone mapping, then fog toward the background.
// \`occl\` is the crowding sum (Physics.occlusion()); it darkens the ambient
// fully and the light by half, so a dense core reads dark but its lit side
// still shows shape.
fn shade(n: vec3f, base: vec3f, p: vec3f, occl: f32) -> vec3f {
  let filmic = C.sky.w > 0.5;
  let l = normalize(C.light.xyz);
  let v = normalize(C.eye.xyz - p);
  let b = select(base, pow(max(base, vec3f(0.0)), vec3f(2.2)), filmic);
  let ao = select(1.0, exp(-C.mat.w * occl), C.mat.w > 0.0);
  let lit = mix(1.0, ao, 0.5);
  let amb = mix(C.ground.rgb, C.sky.rgb, n.y * 0.5 + 0.5);
  let diff = max(dot(n, l), 0.0);
  let h = normalize(l + v);
  let spec = pow(max(dot(n, h), 0.0), C.mat.x) * C.mat.y;
  let rim = pow(1.0 - max(dot(n, v), 0.0), 3.0) * C.mat.z;
  var c = b * (amb * ao + C.lightCol.rgb * (C.lightCol.w * diff * lit)) + (C.lightCol.rgb * spec + vec3f(rim)) * lit;
  if (filmic) { c = pow(aces(c), vec3f(1.0 / 2.2)); }
  let f = C.bg.w * smoothstep(C.fog.x, C.fog.y, length(p - C.eye.xyz));
  return mix(c, C.bg.rgb, f);
}
fn depthOf(p: vec3f) -> f32 {
  let c = C.viewProj * vec4f(p, 1.0);
  return c.z / c.w;
}
struct Imp {
  @builtin(position) pos: vec4f,
  @location(0) world: vec3f,
  @location(1) a: vec3f,
  @location(2) b: vec3f,
  @location(3) colour: vec4f,     // rgb, radius
  @location(4) ao: f32,           // crowding (shade())
};
// A billboard covering a sphere of radius R at m.
fn billboard(m: vec3f, R: f32, vi: u32) -> vec4f {
  let k = corner(vi) * R * 1.35;
  return vec4f(m + C.right.xyz * k.x + C.up.xyz * k.y, 1.0);
}
struct FragOut { @location(0) colour: vec4f, @builtin(frag_depth) depth: f32 };
`;

const ENDS = /* wgsl */ `
@group(0) @binding(1) var<storage, read> pos: array<vec4f>;
@group(0) @binding(2) var<storage, read> gs: array<vec4f>;
@group(0) @binding(3) var<storage, read> stat: array<vec4f>;
fn anchor(p: u32) -> vec3f {
  let base = u32(C.misc.x);
  let e = stat[base + p * 3u];
  let g = bitcast<u32>(e.w);
  return gs[g * 2u].xyz + qrot(gs[g * 2u + 1u], e.xyz * (C.misc.y * stat[g * 2u].z));
}
fn endPos(r: i32) -> vec3f {
  if (r >= 0) { return pos[u32(r)].xyz; }
  return anchor(u32(-2 - r));
}
`;

const SPHERE_FS = /* wgsl */ `
@fragment fn fs(v: Imp) -> FragOut {
  let ro = C.eye.xyz; let rd = normalize(v.world - ro);
  let oc = ro - v.a; let r = v.colour.w;
  let b = dot(rd, oc); let h = b * b - (dot(oc, oc) - r * r);
  if (h <= 0.0) { discard; }
  let t = -b - sqrt(h);
  if (t <= 0.0) { discard; }
  let p = ro + rd * t;
  return FragOut(vec4f(shade(normalize(p - v.a), v.colour.rgb, p, v.ao), 1.0), depthOf(p));
}
`;

// The chains' centreline: each spring a cubic Hermite curve, its tangent
// at a bead the Catmull-Rom one (half the span from the bead before to the
// bead after, so neighbouring springs join smoothly) and at a port the
// port's own normal -- a noodle leaves and enters a face square, as the
// physics' port align pulls it to. Used by the tubes and by the tokens, so a
// token rides the curve the tube is drawn on.
const CURVE = /* wgsl */ `
@group(0) @binding(7) var<storage, read> info: array<vec4i>;      // the physics' bead table: prev, next, chain, index
fn portNormal(p: u32) -> vec3f {
  let base = u32(C.misc.x);
  let g = bitcast<u32>(stat[base + p * 3u].w);
  return qrot(gs[g * 2u + 1u], stat[base + p * 3u + 1u].xyz);
}
struct Seg { p1: vec3f, p2: vec3f, m1: vec3f, m2: vec3f };
fn segOf(a: i32, b: i32) -> Seg {
  let p1 = endPos(a); let p2 = endPos(b);
  let d = p2 - p1; let len = length(d);
  var m1 = d; var m2 = d;
  if (a >= 0) { let pr = info[u32(a)].x; if (pr != -1) { m1 = (p2 - endPos(pr)) * 0.5; } }
  else { m1 = portNormal(u32(-2 - a)) * len; }
  if (b >= 0) { let nx = info[u32(b)].y; if (nx != -1) { m2 = (endPos(nx) - p1) * 0.5; } }
  else { m2 = -portNormal(u32(-2 - b)) * len; }
  return Seg(p1, p2, m1, m2);
}
fn hermite(s: Seg, t: f32) -> vec3f {
  let t2 = t * t; let t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * s.p1 + (t3 - 2.0 * t2 + t) * s.m1 + (3.0 * t2 - 2.0 * t3) * s.p2 + (t3 - t2) * s.m2;
}
`;

// Ray against a round cone -- a sphere of radius ra at pa, one of rb at
// pb, and the cone tangent to both (iq's intersector). (t, normal), or t
// <= 0 for a miss. Checked against ray-marching its exact SDF on 20,000
// random cones; where one sphere holds the other there is no cone, only
// the caps, which is the bigger sphere.
const TUBE_FS = /* wgsl */ `
fn roundCone(ro: vec3f, rd: vec3f, pa: vec3f, pb: vec3f, ra: f32, rb: f32) -> vec4f {
  let ba = pb - pa; let oa = ro - pa; let ob = ro - pb;
  let rr = ra - rb;
  let m0 = dot(ba, ba); let m1 = dot(ba, oa); let m2 = dot(ba, rd);
  let m3 = dot(rd, oa); let m5 = dot(oa, oa); let m6 = dot(ob, rd); let m7 = dot(ob, ob);
  let d2 = m0 - rr * rr;
  if (d2 > 1e-8) {
    let k2 = d2 - m2 * m2;
    let k1 = d2 * m3 - m1 * m2 + m2 * rr * ra;
    let k0 = d2 * m5 - m1 * m1 + m1 * rr * ra * 2.0 - m0 * ra * ra;
    let h = k1 * k1 - k0 * k2;
    if (h >= 0.0 && abs(k2) > 1e-10) {
      let t = (-sqrt(h) - k1) / k2;
      let y = m1 - ra * rr + t * m2;
      if (y > 0.0 && y < d2) { return vec4f(t, normalize(d2 * (oa + t * rd) - ba * y)); }
    }
  }
  var r = vec4f(-1.0);
  let h1 = m3 * m3 - m5 + ra * ra;
  if (h1 > 0.0) { let t = -m3 - sqrt(h1); r = vec4f(t, (oa + t * rd) / ra); }
  let h2 = m6 * m6 - m7 + rb * rb;
  if (h2 > 0.0) { let t = -m6 - sqrt(h2); if (r.x <= 0.0 || t < r.x) { r = vec4f(t, (ob + t * rd) / rb); } }
  return r;
}
@fragment fn fs(v: TubeV) -> FragOut {
  let ro = C.eye.xyz; let rd = normalize(v.world - ro);
  let h = roundCone(ro, rd, v.a, v.b, v.colour.w, v.rb);
  if (h.x <= 0.0) { discard; }
  let p = ro + rd * h.x;
  return FragOut(vec4f(shade(normalize(h.yzw), v.colour.rgb, p, v.ao), 1.0), depthOf(p));
}
`;

const TUBES = CAMERA + ENDS + CURVE + /* wgsl */ `
@group(0) @binding(4) var<storage, read> springs: array<vec4i>;   // a, b, chain, live (graph.springSlot)
// Per chain, two vec4s: its colour and rewrite flash; its width factor
// (activity sizes), first token and token count.
@group(0) @binding(5) var<storage, read> chainD: array<vec4f>;
@group(0) @binding(6) var<storage, read> ao: array<f32>;          // crowding: beads, then gates (Physics.occlusion())
@group(0) @binding(8) var<storage, read> tokens: array<vec4f>;    // chain, pos, value, 0 -- a chain's together, head first
fn aoEnd(r: i32) -> f32 {
  if (r >= 0) { return ao[u32(r)]; }
  return ao[u32(C.fog.z) + bitcast<u32>(stat[u32(C.misc.x) + u32(-2 - r) * 3u].w)];
}
struct TubeV {
  @builtin(position) pos: vec4f,
  @location(0) world: vec3f,
  @location(1) a: vec3f,
  @location(2) b: vec3f,
  @location(3) colour: vec4f,     // rgb, radius at a
  @location(4) rb: f32,           // radius at b
  @location(5) ao: f32,           // crowding along this piece
};
// A chain's colour (worked out on the CPU: graph3d/status.js); a rewrite
// flashes it cyan (grown) or magenta (shrunk), fading.
fn chainColour(h: vec4f) -> vec3f {
  let flash = select(vec3f(0.95, 0.35, 0.85), vec3f(0.3, 0.9, 1.0), h.w > 0.0);
  return mix(h.rgb, flash, min(abs(h.w), 1.0));
}
// Snake mode: how swollen chain ci is at position u, 0..1 -- the biggest of
// its tokens' bumps (1 - x^2)^2, x the distance in half-lengths. A chain's
// tokens are in falling position, so the first one in reach is found by
// bisection, and the scan stops at the first past it.
fn bulgeAt(ci: u32, u: f32) -> f32 {
  let cx = chainD[ci * 2u + 1u];
  let n = i32(cx.z);
  if (C.opts.y < 0.5 || n <= 0) { return 0.0; }
  let first = i32(cx.y); let w = max(C.opts.z, 0.05);
  var lo = 0; var hi = n;
  loop {
    if (lo >= hi) { break; }
    let mid = (lo + hi) / 2;
    if (tokens[u32(first + mid)].y > u + w) { lo = mid + 1; } else { hi = mid; }
  }
  var b = 0.0;
  for (var k = lo; k < min(n, lo + 16); k++) {
    let x = (tokens[u32(first + k)].y - u) / w;
    if (x <= -1.0) { break; }
    let q = 1.0 - x * x;
    b = max(b, q * q);
  }
  return b;
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> TubeV {
  let sub = max(1u, u32(C.opts.w));
  let s = springs[ii / sub]; let j = ii % sub;
  // A dead slot (a chain's unused reservation): off screen, no fragments.
  if (s.w == 0) { return TubeV(vec4f(2.0, 2.0, 2.0, 1.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec4f(0.0), 0.0, 0.0); }
  let sg = segOf(s.x, s.y);
  let t0 = f32(j) / f32(sub); let t1 = f32(j + 1u) / f32(sub);
  let a = hermite(sg, t0); let b = hermite(sg, t1);
  let ci = u32(s.z);
  let base = C.misc.z * chainD[ci * 2u + 1u].x;
  // Where the spring starts along the chain: its bead's position, or -1
  // from the source port.
  let u0 = select(-1.0, f32(info[u32(max(s.x, 0))].w), s.x >= 0);
  let amp = max(C.misc.w - base, 0.0);
  let ra = base + amp * bulgeAt(ci, u0 + t0);
  let rb = base + amp * bulgeAt(ci, u0 + t1);
  let m = (a + b) * 0.5;
  let p = billboard(m, length(b - a) * 0.5 + max(ra, rb), vi);
  let occ = mix(aoEnd(s.x), aoEnd(s.y), (t0 + t1) * 0.5);
  return TubeV(C.viewProj * p, p.xyz, a, b, vec4f(chainColour(chainD[ci * 2u]), ra), rb, occ);
}
` + TUBE_FS;

// A point along a chain at closed-form position p: bead k at position k,
// the destination port one step past the last bead, the source port one
// step before the first.
const CHAIN = /* wgsl */ `
@group(0) @binding(4) var<storage, read> chains: array<vec4i>;    // beadStart, L, src port, dst port
@group(0) @binding(5) var<storage, read> tokens: array<vec4f>;    // chain, pos, value, 0
@group(0) @binding(6) var<storage, read> chainD: array<vec4f>;    // per chain: colour and flash, then sizes (see TUBES)
@group(0) @binding(8) var<storage, read> ao: array<f32>;          // crowding: beads, then gates
// On the tubes' curve (CURVE), so a token sits in its noodle at a bend.
fn chainPoint(c: vec4i, p0: f32) -> vec3f {
  let L = c.y;
  if (L <= 0) { return vec3f(0.0); }
  let s = c.x;
  if (p0 < 0.0) {
    if (c.z < 0) { return pos[u32(s)].xyz; }
    return hermite(segOf(-2 - c.z, s), clamp(p0 + 1.0, 0.0, 1.0));
  }
  let p = min(p0, f32(L));
  if (p <= f32(L - 1)) {
    let k = min(i32(floor(p)), L - 2);
    if (L == 1) { return pos[u32(s)].xyz; }
    return hermite(segOf(s + k, s + k + 1), p - f32(k));
  }
  if (c.w < 0) { return pos[u32(s + L - 1)].xyz; }
  return hermite(segOf(s + L - 1, -2 - c.w), p - f32(L - 1));
}
`;

const TOKENS = CAMERA + ENDS + CURVE + CHAIN + /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Imp {
  let tk = tokens[ii];
  let c = chains[u32(tk.x)];
  let m = chainPoint(c, tk.y);
  let r = C.misc.w;
  let pos4 = billboard(m, r, vi);
  let col = select(vec3f(0.92, 0.3, 0.28), vec3f(0.35, 0.9, 0.42), tk.z > 0.0);
  let k = clamp(i32(floor(tk.y)), 0, max(c.y - 1, 0));
  return Imp(C.viewProj * pos4, pos4.xyz, m, m, vec4f(col, r), select(0.0, ao[u32(c.x + k)], c.y > 0));
}
` + SPHERE_FS;

const PORTS = CAMERA + ENDS + /* wgsl */ `
@group(0) @binding(4) var<storage, read> ao: array<f32>;
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Imp {
  let m = anchor(ii);
  let isOut = stat[u32(C.misc.x) + ii * 3u + 2u].y;
  let col = select(vec3f(0.35, 0.55, 1.0), vec3f(1.0, 0.4, 0.35), isOut > 0.5);
  let g = bitcast<u32>(stat[u32(C.misc.x) + ii * 3u].w);
  let r = ${PORT_R} * C.misc.y * stat[g * 2u].z;
  let p = billboard(m, r, vi);
  return Imp(C.viewProj * p, p.xyz, m, m, vec4f(col, r), ao[u32(C.fog.z) + g]);
}
` + SPHERE_FS;

const BOXES = CAMERA + /* wgsl */ `
@group(0) @binding(1) var<storage, read> gs: array<vec4f>;
@group(0) @binding(2) var<storage, read> stat: array<vec4f>;
@group(0) @binding(3) var<storage, read> colour: array<vec4f>;    // rgb (graph3d/status.js), unused
@group(0) @binding(4) var<storage, read> ao: array<f32>;
struct V { @builtin(position) pos: vec4f, @location(0) n: vec3f, @location(1) c: vec3f, @location(2) w: vec3f, @location(3) ao: f32 };
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) g: u32) -> V {
  // 6 faces x 2 triangles; face f has normal axis f/2, sign by parity.
  let f = vi / 6u; let k = vi % 6u;
  let axis = f / 2u; let sgn = select(-1.0, 1.0, (f & 1u) == 1u);
  var q2 = array<vec2f, 6>(vec2f(-1, -1), vec2f(1, -1), vec2f(1, 1), vec2f(-1, -1), vec2f(1, 1), vec2f(-1, 1));
  var uv = q2[k];
  if (sgn < 0.0) { uv = vec2f(uv.y, uv.x); }   // keep the winding outward
  var lp: vec3f; var n: vec3f;
  if (axis == 0u) { lp = vec3f(sgn, uv.x, uv.y); n = vec3f(sgn, 0, 0); }
  else if (axis == 1u) { lp = vec3f(uv.y, sgn, uv.x); n = vec3f(0, sgn, 0); }
  else { lp = vec3f(uv.x, uv.y, sgn); n = vec3f(0, 0, sgn); }
  let sc = C.misc.y * stat[g * 2u].z;   // the global gate scale times the gate's own
  let he = vec3f(stat[g * 2u].xy, 0.5) * sc - vec3f(0.06, 0.06, 0.1) * sc;
  let q = gs[g * 2u + 1u];
  let wp = gs[g * 2u].xyz + qrot(q, lp * he);
  let base = colour[g].rgb;
  return V(C.viewProj * vec4f(wp, 1.0), qrot(q, n), base, wp, ao[u32(C.fog.z) + g]);
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  return vec4f(shade(normalize(v.n), v.c, v.w, v.ao), 1.0);
}
`;

// Rounded boxes and ovals: an impostor round the gate's bounding sphere,
// the ray taken into the gate's own frame. An oval is the ellipsoid through
// the box's middle-of-face points scaled by sqrt 2 in the board's plane, so
// it holds every port (a port at a cell's face, off the axis, would float
// outside the ellipsoid through the faces' middles). A rounded box is its
// exact SDF, sphere-traced from where the ray enters the box.
const GATES = CAMERA + /* wgsl */ `
@group(0) @binding(1) var<storage, read> gs: array<vec4f>;
@group(0) @binding(2) var<storage, read> stat: array<vec4f>;
@group(0) @binding(3) var<storage, read> colour: array<vec4f>;
@group(0) @binding(4) var<storage, read> ao: array<f32>;
struct GV { @builtin(position) pos: vec4f, @location(0) world: vec3f, @location(1) @interpolate(flat) g: u32, @location(2) c: vec3f };
fn extentOf(g: u32) -> vec3f {
  let sc = C.misc.y * stat[g * 2u].z;
  let he = vec3f(stat[g * 2u].xy, 0.5) * sc - vec3f(0.06, 0.06, 0.1) * sc;
  return select(he, he * vec3f(1.41421356, 1.41421356, 1.0), C.shape.x > 1.5);
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) g: u32) -> GV {
  let p = billboard(gs[g * 2u].xyz, length(extentOf(g)), vi);
  return GV(C.viewProj * p, p.xyz, g, colour[g].rgb);
}
fn sdRoundBox(p: vec3f, b: vec3f, r: f32) -> f32 {
  let q = abs(p) - b + r;
  return length(max(q, vec3f(0.0))) + min(max(q.x, max(q.y, q.z)), 0.0) - r;
}
@fragment fn fs(v: GV) -> FragOut {
  let ro = C.eye.xyz; let rd = normalize(v.world - ro);
  let q = gs[v.g * 2u + 1u]; let qi = vec4f(-q.xyz, q.w);
  let he = extentOf(v.g);
  let lo = qrot(qi, ro - gs[v.g * 2u].xyz); let ld = qrot(qi, rd);
  var t = -1.0; var n = vec3f(0.0, 0.0, 1.0);
  if (C.shape.x > 1.5) {
    let o = lo / he; let d = ld / he;
    let a = dot(d, d); let b = dot(o, d); let c = dot(o, o) - 1.0;
    let h = b * b - a * c;
    if (h <= 0.0) { discard; }
    t = (-b - sqrt(h)) / a;
    n = (lo + t * ld) / (he * he);
  } else {
    let rad = clamp(C.shape.y, 0.0, 1.0) * min(he.x, min(he.y, he.z));
    let ls = ld + select(vec3f(0.0), vec3f(1e-7), abs(ld) < vec3f(1e-7));
    let ta = (-he - lo) / ls; let tb = (he - lo) / ls;
    let tn = max(max(min(ta.x, tb.x), min(ta.y, tb.y)), min(ta.z, tb.z));
    let tf = min(min(max(ta.x, tb.x), max(ta.y, tb.y)), max(ta.z, tb.z));
    if (tn > tf || tf <= 0.0) { discard; }
    t = max(tn, 0.0);
    var hit = false;
    for (var i = 0; i < 48; i++) {
      let d = sdRoundBox(lo + t * ld, he, rad);
      if (d < 1e-4 * (1.0 + t)) { hit = true; break; }
      t += d;
      if (t > tf) { break; }
    }
    if (!hit) { discard; }
    let p = lo + t * ld; let e = 1e-3;
    n = vec3f(1.0, -1.0, -1.0) * sdRoundBox(p + vec3f(e, -e, -e), he, rad) + vec3f(-1.0, -1.0, 1.0) * sdRoundBox(p + vec3f(-e, -e, e), he, rad)
      + vec3f(-1.0, 1.0, -1.0) * sdRoundBox(p + vec3f(-e, e, -e), he, rad) + vec3f(1.0, 1.0, 1.0) * sdRoundBox(p + vec3f(e, e, e), he, rad);
  }
  if (t <= 0.0) { discard; }
  let wp = ro + rd * t;
  return FragOut(vec4f(shade(normalize(qrot(q, n)), v.c, wp, ao[u32(C.fog.z) + v.g]), 1.0), depthOf(wp));
}
`;

export class Renderer {
  constructor(device, context, format, physics) {
    this.device = device; this.context = context; this.format = format;
    this.phys = physics;
    const g = physics.graph;
    const B = physics.b;
    const buf = (data, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC) => {
      const b = device.createBuffer({ size: Math.max(16, data.byteLength), usage });
      device.queue.writeBuffer(b, 0, data);
      return b;
    };
    this.graph = g;
    this.nPorts = g.ports.length;
    this.nGates = g.gates.length;
    // Sized for every chain at its full reservation, so a rewrite only
    // rewrites them (relinked()).
    const springs = g.springSlot;
    const chains = new Int32Array(Math.max(1, g.chains.length) * 4);
    this.colour = new Float32Array(Math.max(1, g.gates.length) * 4);
    g.gates.forEach((G, i) => { this.colour.set(G.colour, i * 4); });
    this.tokenData = new Float32Array(Math.max(1, g.itemCap + 1) * 4);
    this.nTokens = 0;
    this.r = {
      cam: device.createBuffer({ size: 272, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      springs: buf(springs), chains: buf(chains),
      colour: buf(this.colour), tokens: buf(this.tokenData),
      // Per chain: colour and flash, then width factor, first token, count.
      chainD: buf(this.chainD = new Float32Array(Math.max(1, g.chains.length) * 8)),
    };
    const R = this.r;
    const depth = { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" };
    // Explicit layouts: a shader need not use every binding (the ports use
    // no beads), and "auto" would drop the unused ones from the layout.
    const VIS = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const pipe = (code, buffers, vis = GPUShaderStage.VERTEX) => {
      const module = device.createShaderModule({ code });
      const layout = device.createBindGroupLayout({
        entries: [{ binding: 0, visibility: VIS, buffer: { type: "uniform" } },
          ...buffers.map((_, i) => ({ binding: i + 1, visibility: vis, buffer: { type: "read-only-storage" } }))],
      });
      const p = device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: depth,
      });
      const group = device.createBindGroup({ layout, entries: [R.cam, ...buffers].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
      return { p, group };
    };
    // Bindings 1..8: the CURVE code reads `info` at 7 in both.
    // The tubes bind 8 storage buffers, as many as a stage may.
    this.springs = pipe(TUBES, [B.pos0, B.gs0, B.stat, R.springs, R.chainD, B.ao, B.info, R.tokens]);
    this.tokens = pipe(TOKENS, [B.pos0, B.gs0, B.stat, R.chains, R.tokens, R.chainD, B.info, B.ao]);
    this.gates = pipe(GATES, [B.gs0, B.stat, R.colour, B.ao], VIS);   // the fragment reads the gate's frame
    this.ports = pipe(PORTS, [B.pos0, B.gs0, B.stat, B.ao]);
    this.boxes = pipe(BOXES, [B.gs0, B.stat, R.colour, B.ao]);
    this.camData = new Float32Array(68);
    // Lighting (main.js): colours as "#rrggbb", light and ambient
    // strengths, the material, fog (start and end as multiples of the orbit
    // distance), filmic, crowding strength.
    this.lighting = { background: "#131418", light: "#ffffff", lightStrength: 0.72, sky: "#4a4f5c", ground: "#2e2b29", ambient: 1,
      gloss: 40, highlight: 0.25, rim: 0.15, fog: 0, fogStart: 0.8, fogEnd: 3, filmic: false, crowding: 0 };
    this.orbitDist = 50;
    this.thickData = new Float32Array(Math.max(1, g.chains.length)).fill(1);
    // The look (main.js sets it): tube pieces per spring, the bulge's half
    // length in positions, the gate shape (0 box, 1 rounded, 2 oval) and
    // its roundness.
    this.look = { tubeDetail: 6, bulge: 0.8, gateShape: 0, roundness: 0.5 };
    // The sizes, set from main.js's slewed values each frame.
    this.sizes = { gateScale: 1, noodleR: 0.2, tokenR: 0.3, restScale: 1 };
    this.snakeMode = false;
    this.light = [0.35, 0.55, 0.75];   // toward the light, world space (main.js sets it)
    this.springData = springs; this.chainData = chains;
    this.relinked();
    this.depthTex = null;
    this.showPorts = true;
  }

  // After a rewrite: the springs and the chains' lengths. With `chains`,
  // only those chains' spring slots and records are written. Every slot is
  // drawn; a dead one is degenerate.
  relinked(chains = null) {
    const g = this.graph, ch = this.chainData, q = this.device.queue;
    const rec = (i) => { const c = g.chains[i]; ch[i * 4] = c.beadStart; ch[i * 4 + 1] = c.L; ch[i * 4 + 2] = c.src; ch[i * 4 + 3] = c.dst; };
    this.nSprings = g.springCap;
    if (!chains) {
      g.chains.forEach((c, i) => rec(i));
      q.writeBuffer(this.r.springs, 0, g.springSlot);
      q.writeBuffer(this.r.chains, 0, ch);
      return;
    }
    for (const i of chains) {
      const c = g.chains[i];
      rec(i);
      q.writeBuffer(this.r.chains, i * 16, ch, i * 4, 4);
      q.writeBuffer(this.r.springs, c.springStart * 16, g.springSlot, c.springStart * 4, c.springSlots * 4);
    }
  }

  // Per frame: each chain's colour and flash (C * 4) and each gate's
  // colour (G * 4), as status.js fills them, and the token records
  // (fillTokens()), `n` of them.
  upload(chains, gates, nTokens, thick = null) {
    const d = this.device.queue;
    if (thick) this.thickData.set(thick.subarray(0, this.thickData.length));
    // Per chain: its width factor, and where its tokens are (fillTokens()
    // writes a chain's tokens together), for the bulges.
    const cd = this.chainD, td = this.tokenData, C = this.graph.chains.length;
    for (let i = 0; i < C; i++) {
      const o = i * 8;
      cd[o] = chains[i * 4]; cd[o + 1] = chains[i * 4 + 1]; cd[o + 2] = chains[i * 4 + 2]; cd[o + 3] = chains[i * 4 + 3];
      cd[o + 4] = this.thickData[i]; cd[o + 5] = 0; cd[o + 6] = 0;
    }
    for (let k = 0; k < nTokens; k++) {
      const o = td[k * 4] * 8;
      if (cd[o + 6] === 0) cd[o + 5] = k;
      cd[o + 6]++;
    }
    d.writeBuffer(this.r.chainD, 0, cd);
    d.writeBuffer(this.r.colour, 0, gates);
    this.nTokens = nTokens;
    if (nTokens) d.writeBuffer(this.r.tokens, 0, this.tokenData, 0, nTokens * 4);
  }

  // `cam`: { viewProj (16), eye, right, up (3 each) }.
  // `ts`: the pass's timestampWrites, for the frame profiler (main.js).
  draw(enc, view, w, h, cam, ts = null) {
    if (!this.depthTex || this.depthTex.width !== w || this.depthTex.height !== h) {
      this.depthTex?.destroy();
      this.depthTex = this.device.createTexture({ size: [w, h], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT });
    }
    const c = this.camData;
    c.set(cam.viewProj, 0);
    c.set([...cam.eye, 1], 16); c.set([...cam.right, 0], 20); c.set([...cam.up, 0], 24);
    c.set([...this.light, 0], 28);
    const z = this.sizes;
    c.set([this.phys.portBase, z.gateScale, z.noodleR, z.tokenR], 32);
    const L = this.look;
    c.set([z.restScale, this.snakeMode ? 1 : 0, L.bulge, Math.max(1, Math.min(16, Math.round(L.tubeDetail)))], 36);
    c.set([L.gateShape, L.roundness, 0, 0], 40);
    const li = this.lighting, film = !!li.filmic;
    const hex = (h) => { const n = parseInt(String(h).slice(1), 16); return Number.isFinite(n) ? [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255] : [0.5, 0.5, 0.5]; };
    const lin = (rgb) => (film ? rgb.map(v => v ** 2.2) : rgb);
    const bg = hex(li.background), dist = this.orbitDist;
    c.set([...lin(hex(li.light)), li.lightStrength], 44);
    c.set([...lin(hex(li.sky)).map(v => v * li.ambient), film ? 1 : 0], 48);
    c.set([...lin(hex(li.ground)).map(v => v * li.ambient), 0], 52);
    c.set([...bg, li.fog], 56);
    // Crowding: the shader's exp(-k * sum). At 0.5, crowding 1 leaves the
    // median bead on cpu5_3 at about 0.7 of its ambient and the most crowded
    // tenth at 0.4 or less.
    c.set([li.gloss, li.highlight, li.rim, li.crowding * 0.5], 60);
    const f0 = Math.max(0, li.fogStart) * dist;
    c.set([f0, Math.max(f0 + 1e-3, li.fogEnd * dist), this.phys.nB, 0], 64);
    this.device.queue.writeBuffer(this.r.cam, 0, c);
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view, clearValue: { r: bg[0], g: bg[1], b: bg[2], a: 1 }, loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: this.depthTex.createView(), depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store" },
      ...(ts ? { timestampWrites: ts } : {}),
    });
    const go = ({ p, group }, verts, n) => { if (n > 0) { pass.setPipeline(p); pass.setBindGroup(0, group); pass.draw(verts, n); } };
    if (this.look.gateShape > 0) go(this.gates, 6, this.nGates); else go(this.boxes, 36, this.nGates);
    go(this.springs, 6, this.nSprings * Math.max(1, Math.min(16, Math.round(this.look.tubeDetail))));
    if (this.showPorts) go(this.ports, 6, this.nPorts);
    // Snake mode draws tokens as the tubes' bulges.
    if (!this.snakeMode) go(this.tokens, 6, this.nTokens);
    pass.end();
  }

  destroy() { for (const b of Object.values(this.r)) b.destroy(); this.depthTex?.destroy(); }
}

export { perspective, mul, orbit } from "./camera.js";
export { SPHERE_R };

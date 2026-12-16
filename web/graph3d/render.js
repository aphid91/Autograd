// Graph3D's renderer: draws straight from the physics buffers, nothing read
// back (see web/graph3d.md, "Drawing").
//
//   chains  one capsule impostor per spring, tinted by the run's activity
//   gates   lit boxes in the machine's colour, brightened by recent firing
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
  opts: vec4f,     // x: rest scale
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
fn shade(n: vec3f, base: vec3f, p: vec3f) -> vec3f {
  let l = normalize(C.light.xyz);
  let v = normalize(C.eye.xyz - p);
  let diff = max(dot(n, l), 0.0);
  let h = normalize(l + v);
  let spec = pow(max(dot(n, h), 0.0), 40.0) * 0.25;
  let rim = pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.15;
  return base * (0.28 + 0.72 * diff) + vec3f(spec + rim);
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

// Ray against a capsule a-b of radius r (iq's): the distance, or -1.
const CAPSULE_FS = /* wgsl */ `
fn capsule(ro: vec3f, rd: vec3f, pa: vec3f, pb: vec3f, r: f32) -> f32 {
  let ba = pb - pa; let oa = ro - pa;
  let baba = dot(ba, ba); let bard = dot(ba, rd); let baoa = dot(ba, oa);
  let rdoa = dot(rd, oa); let oaoa = dot(oa, oa);
  let a = baba - bard * bard;
  var b = baba * rdoa - baoa * bard;
  var c = baba * oaoa - baoa * baoa - r * r * baba;
  var h = b * b - a * c;
  if (h >= 0.0 && a > 1e-8) {
    let t = (-b - sqrt(h)) / a;
    let y = baoa + t * bard;
    if (y > 0.0 && y < baba) { return t; }
  }
  // The caps.
  let y0 = baoa;
  let oc = select(ro - pb, oa, y0 <= 0.0 || a <= 1e-8);
  b = dot(rd, oc); c = dot(oc, oc) - r * r; h = b * b - c;
  if (h > 0.0) { return -b - sqrt(h); }
  // The other cap, for a ray that missed the near one.
  let oc2 = select(oa, ro - pb, y0 <= 0.0 || a <= 1e-8);
  b = dot(rd, oc2); c = dot(oc2, oc2) - r * r; h = b * b - c;
  if (h > 0.0) { return -b - sqrt(h); }
  return -1.0;
}
@fragment fn fs(v: Imp) -> FragOut {
  let ro = C.eye.xyz; let rd = normalize(v.world - ro);
  let t = capsule(ro, rd, v.a, v.b, v.colour.w);
  if (t <= 0.0) { discard; }
  let p = ro + rd * t;
  let ba = v.b - v.a;
  let h = clamp(dot(p - v.a, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0);
  let n = normalize(p - v.a - ba * h);
  return FragOut(vec4f(shade(n, v.colour.rgb, p), 1.0), depthOf(p));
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
  return FragOut(vec4f(shade(normalize(p - v.a), v.colour.rgb, p), 1.0), depthOf(p));
}
`;

const SPRINGS = CAMERA + ENDS + /* wgsl */ `
@group(0) @binding(4) var<storage, read> springs: array<vec4i>;   // a, b, chain, live (graph.springSlot)
@group(0) @binding(5) var<storage, read> heat: array<vec4f>;      // per chain: colour, rewrite flash
@group(0) @binding(6) var<storage, read> thick: array<f32>;       // per chain: noodle width factor (activity sizes)
// A chain's colour (worked out on the CPU: graph3d/status.js); a rewrite
// flashes it cyan (grown) or magenta (shrunk), fading.
fn chainColour(h: vec4f) -> vec3f {
  let flash = select(vec3f(0.95, 0.35, 0.85), vec3f(0.3, 0.9, 1.0), h.w > 0.0);
  return mix(h.rgb, flash, min(abs(h.w), 1.0));
}
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Imp {
  let s = springs[ii];
  // A dead slot (a chain's unused reservation): off screen, no fragments.
  if (s.w == 0) { return Imp(vec4f(2.0, 2.0, 2.0, 1.0), vec3f(0.0), vec3f(0.0), vec3f(0.0), vec4f(0.0)); }
  let a = endPos(s.x); let b = endPos(s.y);
  let r = C.misc.z * thick[u32(s.z)];
  let m = (a + b) * 0.5;
  let R = length(b - a) * 0.5 + r;
  let p = billboard(m, R, vi);
  return Imp(C.viewProj * p, p.xyz, a, b, vec4f(chainColour(heat[u32(s.z)]), r));
}
` + CAPSULE_FS;

// A point along a chain at closed-form position p: bead k at position k,
// the destination port one step past the last bead, the source port one
// step before the first.
const CHAIN = /* wgsl */ `
@group(0) @binding(4) var<storage, read> chains: array<vec4i>;    // beadStart, L, src port, dst port
@group(0) @binding(5) var<storage, read> tokens: array<vec4f>;    // chain, pos, value, 0
@group(0) @binding(6) var<storage, read> heat: array<vec4f>;      // per chain: colour, rewrite flash
fn chainColour(h: vec4f) -> vec3f {
  let flash = select(vec3f(0.95, 0.35, 0.85), vec3f(0.3, 0.9, 1.0), h.w > 0.0);
  return mix(h.rgb, flash, min(abs(h.w), 1.0));
}
fn chainPoint(c: vec4i, p0: f32) -> vec3f {
  let L = c.y;
  if (L <= 0) { return vec3f(0.0); }
  let first = pos[u32(c.x)].xyz;
  if (p0 < 0.0) { return select(first, mix(anchor(u32(c.z)), first, clamp(p0 + 1.0, 0.0, 1.0)), c.z >= 0); }
  let p = min(p0, f32(L));
  if (p <= f32(L - 1)) {
    let k = i32(floor(p));
    let k2 = min(k + 1, L - 1);
    return mix(pos[u32(c.x + k)].xyz, pos[u32(c.x + k2)].xyz, p - f32(k));
  }
  let last = pos[u32(c.x + L - 1)].xyz;
  return select(last, mix(last, anchor(u32(c.w)), p - f32(L - 1)), c.w >= 0);
}
`;

const TOKENS = CAMERA + ENDS + CHAIN + /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Imp {
  let tk = tokens[ii];
  let c = chains[u32(tk.x)];
  let m = chainPoint(c, tk.y);
  let r = C.misc.w;
  let pos4 = billboard(m, r, vi);
  let col = select(vec3f(0.92, 0.3, 0.28), vec3f(0.35, 0.9, 0.42), tk.z > 0.0);
  return Imp(C.viewProj * pos4, pos4.xyz, m, m, vec4f(col, r));
}
` + SPHERE_FS;

// Snake mode: a token is a swollen stretch of its own noodle -- a capsule of
// the token radius along the chain, centred on the token, in the noodle's
// colour. Its half-length along the chain follows the radius so a small
// token is a short bump and a big one a long swallowed lump.
const SNAKE = CAMERA + ENDS + CHAIN + /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Imp {
  let tk = tokens[ii];
  let c = chains[u32(tk.x)];
  let r = C.misc.w;
  let h = 0.6 * r / max(C.opts.x, 0.05);   // along the chain, in positions
  let a = chainPoint(c, tk.y - h); let b = chainPoint(c, tk.y + h);
  let m = (a + b) * 0.5;
  let p = billboard(m, length(b - a) * 0.5 + r, vi);
  return Imp(C.viewProj * p, p.xyz, a, b, vec4f(chainColour(heat[u32(tk.x)]), r));
}
` + CAPSULE_FS;

const PORTS = CAMERA + ENDS + /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Imp {
  let m = anchor(ii);
  let isOut = stat[u32(C.misc.x) + ii * 3u + 2u].y;
  let col = select(vec3f(0.35, 0.55, 1.0), vec3f(1.0, 0.4, 0.35), isOut > 0.5);
  let g = bitcast<u32>(stat[u32(C.misc.x) + ii * 3u].w);
  let r = ${PORT_R} * C.misc.y * stat[g * 2u].z;
  let p = billboard(m, r, vi);
  return Imp(C.viewProj * p, p.xyz, m, m, vec4f(col, r));
}
` + SPHERE_FS;

const BOXES = CAMERA + /* wgsl */ `
@group(0) @binding(1) var<storage, read> gs: array<vec4f>;
@group(0) @binding(2) var<storage, read> stat: array<vec4f>;
@group(0) @binding(3) var<storage, read> colour: array<vec4f>;    // rgb (graph3d/status.js), unused
struct V { @builtin(position) pos: vec4f, @location(0) n: vec3f, @location(1) c: vec3f, @location(2) w: vec3f };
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
  return V(C.viewProj * vec4f(wp, 1.0), qrot(q, n), base, wp);
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  return vec4f(shade(normalize(v.n), v.c, v.w), 1.0);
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
    this.heat = new Float32Array(Math.max(4, g.chains.length * 4));
    this.colour = new Float32Array(Math.max(1, g.gates.length) * 4);
    g.gates.forEach((G, i) => { this.colour.set(G.colour, i * 4); });
    this.tokenData = new Float32Array(Math.max(1, g.itemCap + 1) * 4);
    this.nTokens = 0;
    this.r = {
      cam: device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      springs: buf(springs), chains: buf(chains),
      heat: buf(this.heat), colour: buf(this.colour), tokens: buf(this.tokenData),
      thick: buf(this.thick = new Float32Array(Math.max(4, g.chains.length)).fill(1)),
    };
    const R = this.r;
    const depth = { format: "depth24plus", depthWriteEnabled: true, depthCompare: "less" };
    // Explicit layouts: a shader need not use every binding (the ports use
    // no beads), and "auto" would drop the unused ones from the layout.
    const VIS = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const pipe = (code, buffers) => {
      const module = device.createShaderModule({ code });
      const layout = device.createBindGroupLayout({
        entries: [{ binding: 0, visibility: VIS, buffer: { type: "uniform" } },
          ...buffers.map((_, i) => ({ binding: i + 1, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } }))],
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
    this.springs = pipe(SPRINGS, [B.pos0, B.gs0, B.stat, R.springs, R.heat, R.thick]);
    this.tokens = pipe(TOKENS, [B.pos0, B.gs0, B.stat, R.chains, R.tokens, R.heat]);
    this.snake = pipe(SNAKE, [B.pos0, B.gs0, B.stat, R.chains, R.tokens, R.heat]);
    this.ports = pipe(PORTS, [B.pos0, B.gs0, B.stat]);
    this.boxes = pipe(BOXES, [B.gs0, B.stat, R.colour]);
    this.camData = new Float32Array(40);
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
    if (thick) d.writeBuffer(this.r.thick, 0, thick);
    d.writeBuffer(this.r.heat, 0, chains);
    d.writeBuffer(this.r.colour, 0, gates);
    this.nTokens = nTokens;
    if (nTokens) d.writeBuffer(this.r.tokens, 0, this.tokenData, 0, nTokens * 4);
  }

  // `cam`: { viewProj (16), eye, right, up (3 each) }.
  draw(enc, view, w, h, cam) {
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
    c.set([z.restScale, 0, 0, 0], 36);
    this.device.queue.writeBuffer(this.r.cam, 0, c);
    const pass = enc.beginRenderPass({
      colorAttachments: [{ view, clearValue: { r: 0.075, g: 0.08, b: 0.095, a: 1 }, loadOp: "clear", storeOp: "store" }],
      depthStencilAttachment: { view: this.depthTex.createView(), depthClearValue: 1, depthLoadOp: "clear", depthStoreOp: "store" },
    });
    const go = ({ p, group }, verts, n) => { if (n > 0) { pass.setPipeline(p); pass.setBindGroup(0, group); pass.draw(verts, n); } };
    go(this.boxes, 36, this.nGates);
    go(this.springs, 6, this.nSprings);
    if (this.showPorts) go(this.ports, 6, this.nPorts);
    go(this.snakeMode ? this.snake : this.tokens, 6, this.nTokens);
    pass.end();
  }

  destroy() { for (const b of Object.values(this.r)) b.destroy(); this.depthTex?.destroy(); }
}

// --- camera maths ---------------------------------------------------------------------

export function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  // WebGPU clip z in 0..1, column-major.
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far * nf, -1, 0, 0, far * near * nf, 0];
}

export function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

// An orbit camera: { target, yaw, pitch, dist } -> eye, basis and the
// view-projection matrix. yaw = pitch = 0 looks down -z at the board, y up.
export function orbit({ target, yaw, pitch, dist }, aspect) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const back = [sy * cp, sp, cy * cp];                 // from target toward the eye
  const eye = target.map((t, i) => t + back[i] * dist);
  const fwd = back.map(x => -x);
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map(x => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const right = norm(cross(fwd, [0, 1, 0]));
  const up = cross(right, fwd);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const view = [
    right[0], up[0], -fwd[0], 0,
    right[1], up[1], -fwd[1], 0,
    right[2], up[2], -fwd[2], 0,
    -dot(right, eye), -dot(up, eye), dot(fwd, eye), 1,
  ];
  const near = Math.max(0.05, dist * 0.002), far = dist * 20 + 2000;
  return { eye, right, up, viewProj: mul(perspective(0.8, aspect, near, far), view) };
}

export { SPHERE_R };

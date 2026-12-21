// Light in the plane, solved whole: reciprocal holographic radiance cascades
// on WebGPU. Every pixel gets the light arriving at it from every direction,
// with shadows and media, and no noise. Used by lightboard.js (View > light).
//
// The method (after OrionReed/radiance's "Reciprocal HRC"; this is our own
// code, written from the maths):
//
//   A ray of length L crosses L columns and climbs `rise` rows, |rise| <= L.
//   It is kept as what it does from outside: F, the light leaving its far
//   end; B, the light leaving its near end; T, what it lets through. Two
//   rays end to end make one twice as long:
//
//     F = Fq + Tq Fp      B = Bp + Tp Bq      T = Tp Tq
//
//   UP builds every ray of every length that way, from half pixels. An odd
//   rise cannot be halved, so such a ray is the mean of its two bent paths.
//
//   E, the sum over all joins of weight * Fp . Bq, counts every pair of
//   points that see each other. The light at a pixel is dE/d(its emission),
//   and DOWN is that derivative: UP transposed, carrying g = dE/dF and
//   h = dE/dB from long rays to short. (It is reverse-mode autodiff.) g is
//   the light arriving at a ray's far end, h at its near end.
//
//   Lines are within 45 degrees of x; a second round, transposed, does the
//   rest. The cost is ~2 N^2 rays a level, log2(N) levels, up and down.
//
// Three things the plain method has not:
//
//   HEADLIGHTS. A pixel may shine unevenly: `sceneD` holds a direction for
//   its light, as long as the share that is aimed. The aim is applied as the
//   first rays are made, by the slope of the length-2 ray they are for, so a
//   lamp has 16 directions about 27 degrees apart (blended between).
//
//   A SKY. Light from beyond the edge, the same from everywhere: ambient
//   light that does not reach into the thick of things.
//
//   WALLS WITH A GRAIN. `sceneD`'s z and w stop light by the way it is going:
//   z what goes along x, w what goes along y (by the square of each part of
//   its direction). A belt stops what crosses it and not what runs down it.
//
// Rows wrap round through one extra row, which is opaque and shines as sky.

const WG = 256;             // threads a workgroup: the limit every device has
const STRIDE = 256;         // uniform offsets' alignment

// The length of a line's path per column, on a flat step and on a diagonal
// one. A line of slope s mixes them as (1 - s) : s, which can only be linear
// in s where the true length is sqrt(1 + s^2): these are the pair whose
// worst relative error is least (4%, too short at the ends and too long at
// 22.5 degrees).
const K = 2 / (1 + 1 / Math.cos(Math.PI / 8));
export const CHORD = [K, K * Math.SQRT2];

// Each ray's share of the directions, per length 1, 2, 4 ... N, rises
// -length..length: { offset: length -> where it starts, table }. The longest
// rays split the circle (over the path length per column, so that a pixel's
// share of it comes out as an angle); a shorter ray has the sum of the
// longer ones that run through it.
export function coneTable(N, samples = 1 << 18) {
  const [c0, c1] = CHORD, levels = new Map();
  let top = new Float64Array(2 * N + 1);
  for (let i = 0; i < samples; i++) {
    const s = Math.tan((i + 0.5) / samples * Math.PI / 2 - Math.PI / 4), u = N * (s + 1), k = Math.min(2 * N - 1, Math.floor(u));
    const w = Math.PI / samples / (c0 + (c1 - c0) * Math.abs(s));
    top[k] += w * (k + 1 - u); top[k + 1] += w * (u - k);
  }
  levels.set(N, top);
  for (let P = N; P > 1; P /= 2) {
    const L = P / 2, up = levels.get(P), out = new Float64Array(2 * L + 1);
    for (let a = -L; a <= L; a++) for (let b = -1; b <= 1; b++) {
      const r = 2 * a + b;
      if (Math.abs(r) <= P) out[a + L] += (b ? 0.5 : 1) * up[r + P];
    }
    levels.set(L, out);
  }
  const offset = {}, table = [];
  for (let L = 1; L <= N; L *= 2) { offset[L] = table.length; for (const v of levels.get(L)) table.push(v); }
  return { offset, table: new Float32Array(table) };
}

// What a lamp aimed with cos^focus is scaled by so that aiming moves its
// light without making more of it: 1 / the mean of max(0, cos)^focus over
// the 16 directions.
export function lobeNorm(focus) {
  let sum = 0;
  const w = [0, 1, 2].map(k => {   // the share of the circle nearest each: 0, 1/2, 1 of a slope
    let s = 0;
    for (let i = 0; i < 2048; i++) { const t = Math.tan((i + 0.5) / 2048 * Math.PI / 4) * 2; s += Math.max(0, 1 - Math.abs(t - k)); }
    return s / 2048;
  });
  for (let q = 0; q < 4; q++) for (const sg of [1, -1]) for (let k = 0; k < 3; k++) {
    const a = q * Math.PI / 2 + sg * Math.atan(k / 2);
    sum += w[k] / 8 * Math.pow(Math.max(0, Math.cos(a)), focus);
  }
  return 1 / sum;
}

export const rayCount = (N, L) => (N / L) * (2 * L + 1) * (N + 1);

const common = (N) => /* wgsl */`
const N = ${N}; const R = ${N + 1};
const CHORD = vec2f(${CHORD.map(v => v.toFixed(8)).join(", ")});
struct Params { len: i32, count: u32, turned: i32, top: i32, cone: i32, focus: f32, norm: f32, pad: f32, sky: vec4f };
struct Ray { F: vec3f, B: vec3f, T: f32 };
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> leaves: array<vec2u>;   // [step][column][row]: half a pixel's light, and what it lets through
@group(0) @binding(2) var<storage, read> aims: array<vec2u>;     // [column][row]: where it is aimed, and how fast it stops what goes (along, across)
fn unpack(w: vec2u) -> vec4f { return vec4f(unpack2x16float(w.x), unpack2x16float(w.y)); }
fn pack(v: vec4f) -> vec2u { return vec2u(pack2x16float(v.xy), pack2x16float(v.zw)); }
fn wrap(r: i32) -> i32 { return select(select(r, r - R, r >= R), r + R, r < 0); }
fn slot(L: i32, block: i32, rise: i32, row: i32) -> i32 { return (block * (2 * L + 1) + rise + L) * R + row; }
fn half(k: i32, x: i32, r: i32) -> vec4f {
  if (r == N) { return vec4f(P.sky.rgb, 0.0); }
  return unpack(leaves[(k * N + x) * N + r]);
}
// The same to light going along d: a wall with a grain takes its share.
fn halfTo(k: i32, x: i32, r: i32, d: vec2f) -> vec4f {
  let h = half(k, x, r); if (r == N) { return h; }
  let g = aims[x * N + r].y; if (g == 0u) { return h; }
  let t = dot(unpack2x16float(g), d * d) * 0.5 * CHORD[k]; let T = exp(-t);
  return vec4f(h.rgb * select((1.0 - T) / t, 1.0 - 0.5 * t, t < 0.001), h.a * T);
}
// How much of its light the pixel sends along d (1: evenly).
fn aimed(x: i32, r: i32, d: vec2f) -> f32 {
  if (r == N) { return 1.0; }
  let v = unpack2x16float(aims[x * N + r].x); let b = min(length(v), 1.0);
  if (b < 0.01) { return 1.0; }
  return 1.0 - b + b * P.norm * pow(max(dot(v, d) / length(v), 0.0), P.focus);
}
// The ray across one column: the half pixel it leaves, the half it enters.
fn leafRay(x: i32, a: i32, r: i32, slope: f32) -> Ray {
  let k = abs(a); let q = wrap(r + a); let d = normalize(vec2f(1.0, slope));
  let p = halfTo(k, x, r, d); let o = halfTo(k, x, q, d);
  return Ray(o.rgb * aimed(x, q, d) + o.a * p.rgb * aimed(x, r, d),
             p.rgb * aimed(x, r, -d) + p.a * o.rgb * aimed(x, q, -d), p.a * o.a);
}
`;

const LEAF = (N) => /* wgsl */`
${common(N).replace(/@group\(0\) @binding\([12]\).*\n/g, "").replace(/fn half[\s\S]*$/, "")}
@group(0) @binding(3) var sceneE: texture_2d<f32>;
@group(0) @binding(4) var sceneD: texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> leavesOut: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> aimsOut: array<vec2u>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = i32(id.x); if (i >= N * N) { return; }
  let x = i / N; let r = i % N; let at = select(vec2i(x, r), vec2i(r, x), P.turned == 1);
  let s = textureLoad(sceneE, at, 0);
  for (var k = 0; k < 2; k++) {
    let l = 0.5 * CHORD[k]; let t = max(s.a, 0.0) * l; let T = exp(-t);
    leavesOut[k * N * N + i] = pack(vec4f(s.rgb * l * select((1.0 - T) / t, 1.0 - 0.5 * t, t < 0.001), T));
  }
  let lum = max(s.r, max(s.g, s.b)); let D = textureLoad(sceneD, at, 0); let v = D.xy / max(lum, 1e-6);
  aimsOut[i] = vec2u(pack2x16float(select(v, v.yx, P.turned == 1) * select(0.0, 1.0, lum > 1e-6)), pack2x16float(max(select(D.zw, D.wz, P.turned == 1), vec2f(0.0))));
}`;

// An even block keeps F and T, an odd one B and T: what its sibling will ask
// for on the way down. The other half is needed only by the next length up.
const UP = (N) => /* wgsl */`
${common(N)}
@group(0) @binding(3) var<storage, read> keptIn: array<vec2u>;
@group(0) @binding(4) var<storage, read> otherIn: array<vec2u>;
@group(0) @binding(5) var<storage, read_write> keptOut: array<vec2u>;
@group(0) @binding(6) var<storage, read_write> otherOut: array<vec2u>;
fn child(L: i32, block: i32, a: i32, r: i32, slope: f32) -> Ray {
  if (L == 1) { return leafRay(block, a, r, slope); }
  let i = slot(L, block, a, r); let k = unpack(keptIn[i]); let o = unpack(otherIn[i]).rgb;
  if ((block & 1) == 0) { return Ray(k.rgb, o, k.a); }
  return Ray(o, k.rgb, k.a);
}
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.count) { return; }
  let i = i32(id.x); let L = P.len; let h = L / 2;
  let row = i % R; let rest = i / R; let rise = rest % (2 * L + 1) - L; let block = rest / (2 * L + 1);
  let odd = rise & 1; let slope = f32(rise) / f32(L);
  var F = vec3f(0.0); var B = vec3f(0.0); var T = 0.0;
  for (var a = (rise - odd) / 2; a <= (rise + odd) / 2; a++) {
    let p = child(h, 2 * block, a, row, slope); let q = child(h, 2 * block + 1, rise - a, wrap(row + a), slope);
    F += q.F + q.T * p.F; B += p.B + p.T * q.B; T += p.T * q.T;
  }
  let w = select(1.0, 0.5, odd == 1);
  let first = (block & 1) == 0;
  keptOut[i] = pack(w * vec4f(select(B, F, first), T));
  if (P.top == 0) { otherOut[i] = pack(w * vec4f(select(F, B, first), 0.0)); }
}`;

const adjoint = (out) => /* wgsl */`
struct Adj { g: vec3f, h: vec3f };
@group(0) @binding(3) var<storage, read> adjIn: array<u32>;
fn adj(i: i32) -> Adj {
  let a = unpack2x16float(adjIn[3 * i]); let b = unpack2x16float(adjIn[3 * i + 1]); let c = unpack2x16float(adjIn[3 * i + 2]);
  return Adj(vec3f(a, b.x), vec3f(b.y, c));
}
@group(0) @binding(4) var<storage, read> cones: array<f32>;
${out ? `@group(0) @binding(5) var<storage, read_write> adjOut: array<u32>;` : ""}`;

// P.len: the children's length. Their parents are twice as long, and P.cone
// is where the parents' weights start.
const DOWN = (N) => /* wgsl */`
${common(N)}${adjoint(true)}
@group(0) @binding(6) var<storage, read> kept: array<vec2u>;
fn sibling(L: i32, block: i32, a: i32, r: i32, slope: f32) -> vec4f {
  if (L > 1) { return unpack(kept[slot(L, block, a, r)]); }
  let y = leafRay(block, a, r, slope);
  return vec4f(select(y.B, y.F, (block & 1) == 0), y.T);
}
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= P.count) { return; }
  let i = i32(id.x); let L = P.len; let M = 2 * L;
  let row = i % R; let rest = i / R; let a = rest % (2 * L + 1) - L; let block = rest / (2 * L + 1);
  var g = vec3f(0.0); var h = vec3f(0.0);
  for (var bend = -1; bend <= 1; bend++) {
    let rise = 2 * a + bend; if (abs(rise) > M) { continue; }
    let w = select(0.5, 1.0, bend == 0); let c = cones[P.cone + rise + M]; let slope = f32(rise) / f32(M);
    let near = (block & 1) == 0;
    let start = select(wrap(row - (rise - a)), row, near);     // the row the parent starts at
    var m = Adj(c * P.sky.rgb, c * P.sky.rgb);
    if (P.top == 0) { m = adj(slot(M, block / 2, rise, start)); }
    if (near) {
      let q = sibling(L, block + 1, rise - a, wrap(row + a), slope);
      g += w * (c * q.rgb + q.a * m.g); h += w * m.h;
    } else {
      let p = sibling(L, block - 1, rise - a, start, slope);
      g += w * m.g; h += w * (c * p.rgb + p.a * m.h);
    }
  }
  adjOut[3 * i] = pack2x16float(g.xy); adjOut[3 * i + 1] = pack2x16float(vec2f(g.z, h.x)); adjOut[3 * i + 2] = pack2x16float(h.yz);
}`;

// The shortest rays' light at their pixels: its sum over all directions, and
// its net flow (which way it is going), by brightness.
const PIXELS = (N) => /* wgsl */`
${common(N)}${adjoint(false)}
@group(0) @binding(5) var<storage, read_write> sums: array<vec4f>;
@group(0) @binding(6) var light: texture_storage_2d<rgba16float, write>;
@group(0) @binding(7) var flow: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(${WG}) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = i32(id.x); if (i >= N * N) { return; }
  let x = i / N; let r = i % N;
  var A = vec3f(0.0); var J = vec2f(0.0);
  for (var a = -1; a <= 1; a++) {
    let k = abs(a); let c = cones[a + 1]; let d = normalize(vec2f(1.0, f32(a)));
    let q = wrap(r + a); let s = wrap(r - a);
    let m = adj(slot(1, x, a, r)); let n = adj(slot(1, x, a, s));
    let o = halfTo(k, x, q, d); let p = halfTo(k, x, s, d);
    // Coming back along the ray, and going forward: as the ray's near half, then as its far half.
    let back = c * o.rgb * aimed(x, q, -d) + o.a * m.g + n.g;
    let fore = m.h + c * p.rgb * aimed(x, s, d) + p.a * n.h;
    let l = 0.25 * CHORD[k];
    A += l * (fore + back);
    J += l * dot(fore - back, vec3f(0.3, 0.5, 0.2)) * d;
  }
  let at = select(vec2i(x, r), vec2i(r, x), P.turned == 1); let j = 2 * (at.x * N + at.y);
  if (P.turned == 0) { sums[j] = vec4f(A, 0.0); sums[j + 1] = vec4f(J, 0.0, 0.0); return; }
  textureStore(light, at, vec4f(A + sums[j].rgb, 1.0));
  textureStore(flow, at, vec4f(J.yx + sums[j + 1].xy, 0.0, 1.0));
}`;

export class HRC {
  // `sceneE` (rgb: light given off per pixel crossed, a: how fast it is
  // stopped, per pixel) and `sceneD` (xy: the aim, times the brightest of
  // sceneE's rgb; zw: how fast light going along x, and along y, is stopped) are the input; texel (x, y) is the plane's (x, y), y up.
  // `light` (rgb, summed over angle) and `flow` (xy) are the output.
  constructor(device, N) {
    if (N < 8 || N & (N - 1)) throw new Error("HRC: N is a power of two");
    this.device = device; this.N = N; this.bytes = 0; this.owned = [];
    const buf = (size, usage = GPUBufferUsage.STORAGE) => {
      const b = device.createBuffer({ size: Math.max(16, Math.ceil(size / 4) * 4), usage: usage | GPUBufferUsage.COPY_DST });
      this.owned.push(b); this.bytes += b.size; return b;
    };
    const tex = (usage) => {
      const t = device.createTexture({ size: [N, N], format: "rgba16float", usage: usage | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST });
      this.owned.push(t); this.bytes += N * N * 8; return t;
    };
    this.sceneE = tex(GPUTextureUsage.RENDER_ATTACHMENT); this.sceneD = tex(GPUTextureUsage.RENDER_ATTACHMENT);
    this.light = tex(GPUTextureUsage.STORAGE_BINDING); this.flow = tex(GPUTextureUsage.STORAGE_BINDING);
    const { offset, table } = coneTable(N);
    const cones = buf(table.byteLength); device.queue.writeBuffer(cones, 0, table);
    const leaves = buf(2 * N * N * 8), aims = buf(N * N * 8), sums = buf(N * N * 32), none = buf(16), none2 = buf(16);
    const kept = {};
    for (let L = 2; L < N; L *= 2) kept[L] = buf(rayCount(N, L) * 8);
    const other = [0, 1].map(k => buf(rayCount(N, 2 << k) * 8)), adjs = [0, 1].map(k => buf(rayCount(N, 1 << k) * 12));
    const odd = (L) => Math.log2(L) & 1;

    const pipe = (label, code) => device.createComputePipeline({ label: `hrc ${label}`, layout: "auto", compute: { module: device.createShaderModule({ label: `hrc ${label}`, code: code(N) }), entryPoint: "main" } });
    const pipes = { leaf: pipe("leaf", LEAF), up: pipe("up", UP), down: pipe("down", DOWN), pixels: pipe("pixels", PIXELS) };
    this.steps = [];
    this.data = new ArrayBuffer((4 * Math.log2(N) + 2) * STRIDE);
    this.params = buf(this.data.byteLength, GPUBufferUsage.UNIFORM);
    const add = (kind, L, turned, top, cone, count, res) => {
      const at = this.steps.length * STRIDE;
      new Int32Array(this.data, at, 5).set([L, count, turned, top, cone]);
      const entries = [{ binding: 0, resource: { buffer: this.params, offset: at, size: 48 } }];
      if (kind !== "leaf") entries.push({ binding: 1, resource: { buffer: leaves } }, { binding: 2, resource: { buffer: aims } });
      for (const [b, r] of Object.entries(res)) entries.push({ binding: +b, resource: r instanceof GPUBuffer ? { buffer: r } : r.createView() });
      this.steps.push({ pipe: pipes[kind], group: device.createBindGroup({ layout: pipes[kind].getBindGroupLayout(0), entries }), groups: Math.ceil(count / WG) });
    };
    for (const turned of [0, 1]) {
      add("leaf", 1, turned, 0, 0, N * N, { 3: this.sceneE, 4: this.sceneD, 5: leaves, 6: aims });
      for (let L = 2; L < N; L *= 2) {
        const top = 2 * L === N;
        add("up", L, turned, +top, 0, rayCount(N, L), { 3: L === 2 ? none : kept[L / 2], 4: L === 2 ? none2 : other[odd(L)], 5: kept[L], 6: other[1 - odd(L)] });
      }
      for (let L = N / 2; L >= 1; L /= 2) {
        add("down", L, turned, +(2 * L === N), offset[2 * L], rayCount(N, L), { 3: adjs[1 - odd(L)], 4: cones, 5: adjs[odd(L)], 6: L === 1 ? none : kept[L] });
      }
      add("pixels", 1, turned, 0, 0, N * N, { 3: adjs[0], 4: cones, 5: sums, 6: this.light, 7: this.flow });
    }
  }

  // Solve what is in the scene textures. `sky`: rgb. `focus`: how tight an
  // aimed lamp is (cos^focus).
  encode(encoder, { sky = [0, 0, 0], focus = 4 } = {}) {
    const norm = lobeNorm(focus);
    this.steps.forEach((s, k) => {
      new Float32Array(this.data, k * STRIDE + 20, 7).set([focus, norm, 0, ...sky, 0]);
    });
    this.device.queue.writeBuffer(this.params, 0, this.data);
    const pass = encoder.beginComputePass({ label: "hrc" });
    for (const s of this.steps) { pass.setPipeline(s.pipe); pass.setBindGroup(0, s.group); pass.dispatchWorkgroups(s.groups); }
    pass.end();
  }

  destroy() { for (const r of this.owned) r.destroy(); this.owned = []; }
}

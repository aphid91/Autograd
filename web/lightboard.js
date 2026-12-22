// View > light: the board lit by what is on it. Imported the first time it
// is switched on (main.js lightHook()); the dials are in lightparams.js, the
// solver in hrc.js. WebGPU only.
//
//   Stage       the board as lamps and walls, drawn into the solver's input:
//               per light-map pixel, how much light it gives off, how fast
//               it stops light, and where it is aimed.
//   LightBoard  a Stage solved, then laid over the picture render.js drew:
//               that picture is what the light falls on. So whatever the
//               board looks like (GL or Canvas, layers, glyphs) is lit.
//
// The microphone (mic.js) uses a Stage too: with no lamps but one, at the
// listener.
import { HRC } from "./hrc.js";
import { lightPlan, lightMost } from "./lightparams.js";

const STEP = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const BODY = 0, PORT = 1, BELT = 2, ITEM = 3, TILE = 4, POINT = 5;
const WORDS = 12;                 // floats an instance
export const BASE_FORMAT = "rgba16float";
const lin = (hex) => [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);

const SCENE = /* wgsl */`
struct U {
  x0: f32, y0: f32, ppc: f32, N: f32,
  since: f32, fade: f32, slug: f32, aim: f32,
  gate: vec4f, pos: vec4f, neg: vec4f, belt: vec4f,       // rgb, strength
  gateStop: f32, far: f32, beltStop: f32, layers: f32,    // the stops are shares of the light, but bare: 10 x its square a cell
  itemStop: f32, itemR: f32, stalled: f32, pad2: f32,
  hole: vec2f, bare: f32, pad: f32,               // the machine at hole stops nothing; bare: walls and lamps alone
};
struct Inst { at: vec4f, kind: vec4f, more: vec4f };
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> insts: array<Inst>;
@group(0) @binding(2) var<storage, read> gates: array<vec4f>;    // by row: state, last fired, truth
@group(0) @binding(3) var<storage, read> runs: array<vec4f>;     // by run: state, last acted, how full (below 0: falsy), length
@group(0) @binding(4) var<storage, read> layers: array<vec4f>;   // by layer: (tint rgb, amount), (hsv, active)
struct V {
  @builtin(position) pos: vec4f,
  @location(0) p: vec2f,                       // from the middle, in cells
  @location(1) @interpolate(flat) half: vec2f,
  @location(2) @interpolate(flat) kind: f32,
  @location(3) @interpolate(flat) lamp: vec4f,  // light given off a pixel crossed; how fast light is stopped
  @location(4) @interpolate(flat) aim: vec4f,   // where it is aimed; a belt's two ways: in, out
  @location(5) @interpolate(flat) face: vec4f,  // what it looks like itself; how fast a belt stops what crosses it
};
// How fast something w cells wide must stop light to stop that share of it.
fn stopOf(share: f32, w: f32, most: f32) -> f32 { return min(-log(max(1.0 - share, 1e-9)) / w, most); }
// What it must give off to look the same however fast it stops its own light.
fn giveOf(k: f32, w: f32) -> f32 { return select(k / (1.0 - exp(-k * w)), 1.0 / w, k * w < 1e-3); }
const HOLD = 2.0;
// The afterglow's rule (glboard.js), squared: light fades by eye, not by number.
fn heat(end: f32, fade: f32) -> f32 {
  let since = u.since - end;
  if (since < HOLD) { return 1.0; }
  if (fade <= 0.0) { return 0.0; }
  let h = max(0.0, 1.0 - (since - HOLD) / fade); return h * h;
}
fn gateHeat(row: i32) -> f32 {
  if (row < 0 || row >= i32(arrayLength(&gates))) { return 0.0; }
  let s = gates[row]; if (s.x < 0.0) { return 0.0; }
  return select(heat(s.y, u.fade), 1.0, s.x < 0.5);
}
fn runHeat(id: i32) -> f32 {
  if (id <= 0 || id >= i32(arrayLength(&runs))) { return 0.0; }
  let s = runs[id]; if (s.x < 0.0) { return 0.0; }
  return heat(s.y, select(u.fade * pow(max(s.w, 1.0) / 10.0, u.slug), u.fade, u.slug == 0.0));
}
fn step(d: f32) -> vec2f {
  let k = i32(d); if (k < 0) { return vec2f(0.0); }
  return vec2f(select(select(0.0, -1.0, k == 2), 1.0, k == 0), select(select(0.0, -1.0, k == 3), 1.0, k == 1));
}
@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> V {
  let q = insts[i]; let kind = i32(q.kind.x); var o: V;
  let id = i32(q.kind.y); let layer = i32(q.kind.z);
  var half = q.at.zw; var S = vec3f(0.0); var give = 0.0; var stop = 0.0; var cross = 0.0; var look = 1.0;
  var aim = vec2f(0.0); var ways = vec2f(0.0);
  if (kind == ${ITEM}) { half = vec2f(u.itemR); }
  var tint = vec4f(0.0); var on = 1.0;
  if (u.layers > 0.5 && layer >= 0 && 2 * layer + 1 < i32(arrayLength(&layers))) {
    tint = layers[2 * layer]; on = select(0.08, 1.0, layers[2 * layer + 1].w > 0.5);
  }
  let tintLin = pow(max(tint.rgb, vec3f(0.0)), vec3f(2.2));
  let round = kind == ${ITEM} || kind == ${PORT} || kind == ${POINT};
  let wide = min(half.x, half.y) * select(2.0, 1.6, round);     // a disc's mean width is less than its widest
  // Too small for the map: drawn a pixel across, and as much fainter.
  var small = 1.0;
  if (round) { let r = max(half.x, 0.7 / u.ppc); small = half.x / r; small *= small; half = vec2f(r); }
  if (kind == ${BODY}) {
    let share = select(0.0, 0.9 * u.aim, q.more.x > 0.5);     // with outputs to shine from, the body dims
    S = mix(u.gate.rgb, tintLin, tint.a) * u.gate.w * gateHeat(id) * on * (1.0 - share);
    stop = stopOf(u.gateStop, wide, 10.0); give = giveOf(stop, wide);
    if (u.bare > 0.5) { S = vec3f(0.0); stop = select(10.0 * u.gateStop * u.gateStop, 0.0, all(abs(u.hole - q.at.xy) < half + 0.04)); }
  } else if (kind == ${PORT}) {
    aim = step(q.kind.w) * min(1.0, 1.2 * u.aim); look = 0.5;
    S = mix(u.gate.rgb, tintLin, tint.a) * u.gate.w * gateHeat(id) * on * u.aim * 3.0;
    if (u.aim > 0.0) { stop = stopOf(u.gateStop, wide, 6.0); }
    give = 0.85 * giveOf(stop, wide);
  } else if (kind == ${ITEM}) {
    let c = select(u.neg, u.pos, q.more.x > 0.5);
    S = mix(c.rgb, tintLin, 0.6 * tint.a) * c.w * on * select(1.0, mix(u.stalled, 1.0, runHeat(id)), id > 0) * mix(1.0, 1.4, u.aim);
    aim = q.more.yz * u.aim; stop = stopOf(u.itemStop, wide, 20.0); give = 0.78 * giveOf(stop, wide);
  } else if (kind == ${BELT}) {
    let h = runHeat(id) * on; let run = runs[clamp(id, 0, i32(arrayLength(&runs)) - 1)];
    // Too far out to place its items, a run shines for them.
    let c = select(u.neg, u.pos, run.z > 0.0);
    S = (mix(u.belt.rgb, tintLin, 0.6 * tint.a) * u.belt.w * 0.5 * min(1.0, 0.34 * u.ppc) + c.rgb * c.w * u.far * abs(run.z)) * h;
    look = 3.2;
    let w = min(1.0, 2.0 * max(0.17, 0.5 / u.ppc)); cross = stopOf(u.beltStop, w, 20.0);
    give = 0.5 * mix(1.0, w * giveOf(cross, w), 0.5);         // half made up for what it stops of its own
    ways = vec2f(q.more.x, q.more.y); aim = vec2f(u.aim, 0.0);
  } else if (kind == ${TILE}) { S = q.more.rgb; stop = stopOf(u.gateStop, wide, 10.0); give = giveOf(stop, wide); }
  else { S = q.more.rgb; stop = q.more.w; give = stop; }
  if (u.bare > 0.5 && (kind == ${PORT} || kind == ${BELT})) { S = vec3f(0.0); stop = 0.0; cross = 0.0; }
  o.half = half; o.kind = q.kind.x;
  o.lamp = vec4f(S * give, stop) / u.ppc * small; o.aim = vec4f(aim, ways); o.face = vec4f(S * look * small, cross / u.ppc);
  let c = vec2f(f32(v & 1u), f32((v >> 1u) & 1u)) * 2.0 - 1.0;
  o.p = c * (half + 1.0 / u.ppc);
  let px = (q.at.xy + o.p - vec2f(u.x0, u.y0)) * u.ppc / u.N * 2.0 - 1.0;
  o.pos = vec4f(px.x, -px.y, 0.0, 1.0);        // row 0 of the map is the bottom of the board
  return o;
}
struct O {
  @location(0) e: vec4f, @location(1) d: vec4f,
  @location(2) face: vec4f,       // what is seen of a lamp itself; a machine
  @location(3) low: vec4f,        // a belt; an item or a port lamp
};
fn seg(p: vec2f, a: vec2f) -> f32 { return length(p - a * clamp(dot(p, a) / max(dot(a, a), 1e-6), 0.0, 1.0)); }
@fragment fn fs(v: V) -> O {
  var d = 0.0; var aim = v.aim.xy; var grain = vec2f(0.0); let kind = i32(v.kind);
  let round = kind == ${ITEM} || kind == ${PORT} || kind == ${POINT};
  if (round) { d = length(v.p) - v.half.x; }
  else if (kind == ${BELT}) {
    let a = step(v.aim.z) * 0.5; let b = step(v.aim.w) * 0.5; let x = seg(v.p, a); let y = seg(v.p, b);
    d = max(min(x, y) - max(0.17, 0.5 / u.ppc), max(abs(v.p.x), abs(v.p.y)) - 0.5);
    let run = normalize(select(-a, b, y < x)); aim = run * v.aim.x; grain = abs(run.yx) * v.face.w;
  } else { let q = abs(v.p) - v.half + 0.06; d = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - 0.06; }
  let cover = clamp(0.5 - d * u.ppc, 0.0, 1.0);
  let e = v.lamp * cover;
  return O(e, vec4f(aim * max(e.r, max(e.g, e.b)), grain * cover), vec4f(v.face.rgb, select(0.0, 1.0, kind == ${BODY})) * cover,
    vec4f(select(0.0, cover, kind == ${BELT}), select(0.0, cover, round && v.lamp.a > 0.0), 0.0, 0.0));
}`;

// A device for the light and the microphone to share, or a thrown reason.
let shared = null;
export function lightDevice() {
  if (!shared) shared = (async () => {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("needs WebGPU");
    const l = adapter.limits, want = (k, v) => Math.min(l[k], v);
    const device = await adapter.requestDevice({ requiredLimits: {
      maxStorageBufferBindingSize: want("maxStorageBufferBindingSize", 2 ** 28), maxBufferSize: want("maxBufferSize", 2 ** 28) } });
    device.addEventListener("uncapturederror", (e) => console.warn("light:", e.error.message));
    device.lost.then((i) => { device.gone = i.reason || "lost"; shared = null; });
    return device;
  })().catch((e) => { shared = null; throw e; });
  return shared;
}

export class Stage {
  constructor(device, N) {
    this.device = device; this.N = N; this.hrc = new HRC(device, N);
    const module = device.createShaderModule({ label: "light scene", code: SCENE });
    const blend = { color: { srcFactor: "one", dstFactor: "one" }, alpha: { srcFactor: "one", dstFactor: "one" } };
    this.pipe = device.createRenderPipeline({ label: "light scene", layout: "auto", vertex: { module, entryPoint: "vs" },
      fragment: { module, entryPoint: "fs", targets: [{ format: BASE_FORMAT, blend }, { format: BASE_FORMAT, blend }, { format: BASE_FORMAT, blend }, { format: "rg8unorm", blend }] }, primitive: { topology: "triangle-strip" } });
    const tex = (format) => device.createTexture({ size: [N, N], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.face = tex(BASE_FORMAT); this.low = tex("rg8unorm");
    this.uni = device.createBuffer({ size: 144, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bufs = {}; this.counts = { still: 0, moving: 0 }; this.geomKey = null; this.statusKey = null; this.layerKey = undefined;
  }
  upload(name, data) {
    let b = this.bufs[name];
    if (!b || b.size < data.byteLength) {
      b?.destroy();
      b = this.bufs[name] = this.device.createBuffer({ label: `light ${name}`, size: Math.max(256, Math.ceil(data.byteLength * 1.25 / 16) * 16), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.groups = {};
    }
    if (data.byteLength) this.device.queue.writeBuffer(b, 0, data);
  }
  // The machines, ports and belts: uploaded again only when `key` moves.
  geometry(key, board, lists, sim) {
    if (key === this.geomKey) return false;
    this.geomKey = key;
    const segAt = sim?.segAt, W = board.width, out = [];
    const layer = (row) => (row === undefined ? 0 : board.layerOf(row));
    const ways = this.ways = new Int8Array(board.width * board.height).fill(-1);
    for (const s of lists.structs) {
      out.push(s.x + s.w / 2, s.y + s.h / 2, s.w / 2 - 0.04, s.h / 2 - 0.04, BODY, s.row, layer(s.row), 0, s.o.outputs.length ? 1 : 0, 0, 0, 0);
      for (const [lx, ly, f] of s.o.outputs) out.push(s.x + lx + 0.5 + STEP[f][0] * 0.48, s.y + ly + 0.5 + STEP[f][1] * 0.48, 0.2, 0.2, PORT, s.row, layer(s.row), f, 0, 0, 0, 0);
    }
    const belt = (b, from, to) => {
      const k = b.y * W + b.x; ways[k] = from * 4 + to;
      out.push(b.x + 0.5, b.y + 0.5, 0.5, 0.5, BELT, segAt ? segAt[k] || 0 : 0, layer(b.row), 0, from, to, 0, 0);
    };
    // `from`, `to`: the sides a belt is entered and left by.
    for (const b of lists.belts) belt(b, b.inDir >= 0 ? b.inDir : (b.dir + 2) % 4, b.dir);
    for (const b of lists.unders) belt(b, (b.dir + 2) % 4, b.dir);
    this.upload("still", new Float32Array(out)); this.counts.still = out.length / WORDS;
    return true;
  }
  // `st`: main.js glStatus()'s record (with both kinds on), or null.
  status(st, rows) {
    const key = st ? `${st.key}|${rows}|${this.geomKey}` : `none|${rows}`;
    if (key === this.statusKey) return false;
    this.statusKey = key;
    const g = new Float32Array(rows * 4).fill(-1), s = st?.sim;
    if (s) for (const [row, state] of st.gateStates()) {
      g[row * 4] = state; g[row * 4 + 1] = Math.max(-1e7, Math.min(1e7, s.fired[row] - st.base)); g[row * 4 + 2] = s.truth[row];
    }
    this.upload("gates", g); let runs = new Float32Array([-1, 0, 0, 0]);
    if (s) {
      // A run's truth bit, times how full it is: zoomed out, that is what it shines with.
      runs = Float32Array.from(st.segData().data);
      for (const q of s.segments.values()) runs[q.sid * 4 + 2] = (q.truth ? 1 : -1) * Math.min(1, (q.tail - q.head) / Math.max(1, q.length));
    }
    this.upload("runs", runs);
    return true;
  }
  layers(table) {
    if ((table?.key ?? null) === this.layerKey) return false;
    this.layerKey = table?.key ?? null; this.upload("layers", table?.data || new Float32Array(8)); return true;
  }
  // What moves: items as (x, y, value) triples, lit tiles as { x, y, w, h,
  // rgb }, and lone lamps as { x, y, r, rgb, stop }.
  moving(pts, tiles = [], lamps = [], sim = null, board = null) {
    const n = pts.length / 3 + tiles.length + lamps.length;
    if (!this.scratch || this.scratch.length < n * WORDS) this.scratch = new Float32Array(Math.max(1024, n * 2) * WORDS);
    const a = this.scratch, W = board?.width || 1; let o = 0;
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i], y = pts[i + 1], cx = Math.floor(x), cy = Math.floor(y), k = cy * W + cx, way = this.ways?.[k] ?? -1;
      let dx = 0, dy = 0, run = 0;
      if (way >= 0) {
        // Ahead along the belt; round a corner, turning with it.
        const f = STEP[way >> 2], t = STEP[way & 3];
        const u = Math.min(1, Math.max(0, 0.5 + (x - cx - 0.5) * (t[0] - f[0]) + (y - cy - 0.5) * (t[1] - f[1])));
        dx = -f[0] * (1 - u) + t[0] * u; dy = -f[1] * (1 - u) + t[1] * u; const l = Math.hypot(dx, dy) || 1; dx /= l; dy /= l;
        run = sim?.segAt[k] || 0;
      }
      a[o] = x; a[o + 1] = y; a[o + 2] = a[o + 3] = 0.24; a[o + 4] = ITEM; a[o + 5] = run; a[o + 6] = -1; a[o + 7] = 0;
      a[o + 8] = pts[i + 2] > 0 ? 1 : 0; a[o + 9] = dx; a[o + 10] = dy; a[o + 11] = 0; o += WORDS;
    }
    for (const t of tiles) { a.set([t.x + t.w / 2, t.y + t.h / 2, t.w / 2, t.h / 2, TILE, -1, -1, 0, ...t.rgb, 0], o); o += WORDS; }
    for (const l of lamps) { a.set([l.x, l.y, l.r, l.r, POINT, -1, -1, 0, ...l.rgb, l.stop], o); o += WORDS; }
    this.counts.moving = n; this.upload("moving", a.subarray(0, o));
  }
  // `look`: { gate, pos, neg, belt } as [r, g, b, strength], aim, the
  // stops, far, haze (a pixel's), sky, focus. `st` for the time.
  encode(enc, frame, look, st) {
    const u = new Float32Array(36), none = [0, 0, 0, 0];
    u.set([frame.x0, frame.y0, frame.ppc, this.N, st ? st.at - st.base : 0, st ? st.fade * (look.fade ?? 1) : 0, st ? st.slug : 0, look.aim || 0]);
    u.set(look.gate || none, 8); u.set(look.pos || none, 12); u.set(look.neg || none, 16); u.set(look.belt || none, 20);
    u.set([look.gateStop || 0, look.far || 0, look.beltStop || 0, this.layerKey ? 1 : 0, look.itemStop || 0, look.itemR || 0.24, look.stalled || 0, 0, ...(look.hole || [0, 0]), look.bare ? 1 : 0, 0], 24);
    this.device.queue.writeBuffer(this.uni, 0, u);
    const haze = look.haze / frame.ppc;
    const pass = enc.beginRenderPass({ label: "light scene", colorAttachments: [
      { view: this.hrc.sceneE.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, haze] },
      ...[this.hrc.sceneD, this.face, this.low].map(t => ({ view: t.createView(), loadOp: "clear", storeOp: "store", clearValue: [0, 0, 0, 0] }))] });
    pass.setPipeline(this.pipe);
    for (const k of ["still", "moving"]) {
      if (!this.counts[k]) continue;
      this.groups[k] ||= this.device.createBindGroup({ layout: this.pipe.getBindGroupLayout(0), entries: [this.uni, this.bufs[k], this.bufs.gates, this.bufs.runs, this.bufs.layers].map((b, i) => ({ binding: i, resource: { buffer: b } })) });
      pass.setBindGroup(0, this.groups[k]); pass.draw(4, this.counts[k]);
    }
    pass.end();
    this.hrc.encode(enc, { sky: look.sky || [0, 0, 0], focus: look.focus || 1 });
  }
  destroy() { this.hrc.destroy(); this.face.destroy(); this.low.destroy(); this.uni.destroy(); for (const b of Object.values(this.bufs)) b.destroy(); }
}

const FULL = /* wgsl */`
@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0); }`;
// The light in the open, for the tops of things: weighted by how open each
// pixel is, then halved again and again.
const OPEN = FULL + /* wgsl */`
@group(0) @binding(0) var light: texture_2d<f32>;
@group(0) @binding(1) var face: texture_2d<f32>;
@group(0) @binding(2) var low: texture_2d<f32>;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let q = vec2i(p.xy); let w = exp(-7.0 * (textureLoad(face, q, 0).a + 0.45 * textureLoad(low, q, 0).g)) + 1e-4;
  return vec4f(textureLoad(light, q, 0).rgb * w, w);
}`;
const HALVE = FULL + /* wgsl */`
@group(0) @binding(0) var big: texture_2d<f32>;
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let q = 2 * vec2i(p.xy);
  return 0.25 * (textureLoad(big, q, 0) + textureLoad(big, q + vec2i(1, 0), 0) + textureLoad(big, q + vec2i(0, 1), 0) + textureLoad(big, q + vec2i(1, 1), 0));
}`;
const LAY = FULL + /* wgsl */`
struct C { x0: f32, y0: f32, ppc: f32, N: f32, cx: f32, cy: f32, zoom: f32, w: f32, h: f32, exposure: f32, relief: f32, glow: f32, fill: vec3f, beltRelief: f32, sat: f32 };
@group(0) @binding(0) var<uniform> c: C;
@group(0) @binding(1) var pic: texture_2d<f32>;
@group(0) @binding(2) var light: texture_2d<f32>;
@group(0) @binding(3) var flow: texture_2d<f32>;
@group(0) @binding(4) var face: texture_2d<f32>;
@group(0) @binding(7) var low: texture_2d<f32>;
@group(0) @binding(5) var open: texture_2d<f32>;
@group(0) @binding(6) var smp: sampler;
fn height(uv: vec2f) -> f32 {
  let g = textureSampleLevel(face, smp, uv, 0.0).a; let l = textureSampleLevel(low, smp, uv, 0.0).rg;
  return max(g, 0.85 * l.g) + 0.35 * c.beltRelief * l.r * (1.0 - g);
}
fn aces(x: vec3f) -> vec3f { return clamp(x * (2.51 * x + 0.03) / (x * (2.43 * x + 0.59) + 0.14), vec3f(0.0), vec3f(1.0)); }
@fragment fn fs(@builtin(position) p: vec4f) -> @location(0) vec4f {
  let s = textureLoad(pic, vec2i(p.xy), 0);
  let world = vec2f((p.x - 0.5 * c.w) / c.zoom + c.cx, (0.5 * c.h - p.y) / c.zoom + c.cy);
  let uv = (world - vec2f(c.x0, c.y0)) * c.ppc / c.N; let t = 1.0 / c.N;
  let here = textureSampleLevel(face, smp, uv, 0.0);
  var L = textureSampleLevel(light, smp, uv, 0.0).rgb;
  let J = textureSampleLevel(flow, smp, uv, 0.0).xy;
  // A machine's top is lit from round about it.
  let lod = max(0.0, log2(c.ppc * 0.8)); let r = 0.5 * exp2(lod) * t; var top = vec4f(0.0);
  for (var i = 0; i < 4; i++) { top += textureSampleLevel(open, smp, uv + r * vec2f(f32(i & 1) * 2.0 - 1.0, f32(i >> 1) * 2.0 - 1.0), lod); }
  let inside = smoothstep(0.15, 0.6, here.a + 0.4 * textureSampleLevel(low, smp, uv, 0.0).g);
  L = mix(L, 0.8 * top.rgb / max(top.a, 1e-4), inside);
  L += c.fill;      // a little everywhere, so nothing is quite lost
  // Slopes facing the light are brighter: light going J, on what rises that way.
  let e = max(t, 0.06 * c.ppc * t);
  let slope = vec2f(height(uv + vec2f(e, 0.0)) - height(uv - vec2f(e, 0.0)), height(uv + vec2f(0.0, e)) - height(uv - vec2f(0.0, e)));
  let lum = dot(textureSampleLevel(light, smp, uv, 0.0).rgb, vec3f(0.3, 0.5, 0.2)) + 1e-4;
  L *= clamp(1.0 + c.relief * dot(slope, J) / lum, 0.2, 2.5);
  let base = pow(s.rgb, vec3f(2.2));
  var x = c.exposure * (base * L * 0.55 + c.glow * (base * 0.8 + 0.03) * min(here.rgb, vec3f(8.0)));
  x = max(mix(vec3f(dot(x, vec3f(0.3, 0.5, 0.2))), x, c.sat), vec3f(0.0));
  // Tone mapped by channel and by brightness, halfway: the first alone turns
  // amber yellow, the second never lets a bright lamp whiten.
  let l = dot(x, vec3f(0.3, 0.5, 0.2)) + 1e-5; let y = 0.45 * aces(x) + 0.55 * min(x * aces(vec3f(l)).x / l, vec3f(1.0));
  return vec4f(pow(y, vec3f(1.0 / 2.2)) * s.a, s.a);
}`;

export class LightBoard {
  // `onPicture`: called when a picture that had to be read back is in.
  constructor(device, { readback = false, onPicture = null } = {}) {
    this.device = device; this.onPicture = onPicture; this.readback = readback;
    const d = device, mk = (code, format, label) => { const m = d.createShaderModule({ label, code }); return d.createRenderPipeline({ label, layout: "auto", vertex: { module: m, entryPoint: "vs" }, fragment: { module: m, entryPoint: "fs", targets: [{ format }] } }); };
    this.format = readback ? "rgba8unorm" : navigator.gpu.getPreferredCanvasFormat();
    this.pOpen = mk(OPEN, BASE_FORMAT, "light open"); this.pHalve = mk(HALVE, BASE_FORMAT, "light halve"); this.pLay = mk(LAY, this.format, "light lay");
    this.uni = d.createBuffer({ size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.smp = d.createSampler({ magFilter: "linear", minFilter: "linear", mipmapFilter: "linear" });
    this.solves = 0; this.frames = 0; this.most = lightMost(d.limits);
  }
  size(N) {
    if (this.stage?.N === N) return;
    this.stage?.destroy(); this.open?.destroy();
    const levels = 6, d = this.device;
    d.pushErrorScope("out-of-memory");
    this.stage = new Stage(d, N); this.solveKey = null;
    this.open = d.createTexture({ size: [N, N], mipLevelCount: levels, format: BASE_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT });
    this.openViews = [...Array(levels)].map((_, i) => this.open.createView({ baseMipLevel: i, mipLevelCount: 1 }));
    const { light } = this.stage.hrc, { face, low } = this.stage;
    this.openGroups = this.openViews.map((_, i) => d.createBindGroup({ layout: (i ? this.pHalve : this.pOpen).getBindGroupLayout(0),
      entries: i ? [{ binding: 0, resource: this.openViews[i - 1] }] : [{ binding: 0, resource: light.createView() }, { binding: 1, resource: face.createView() }, { binding: 2, resource: low.createView() }] }));
    this.layGroup = null;
    // No room for it: from now on, no map this wide.
    const st = this.stage;
    this.sized = d.popErrorScope().then((e) => {
      if (!e || N <= 256) return;
      this.most = Math.min(this.most, N / 2); console.warn(`light: no memory for a map of ${N}`);
      if (this.stage === st) { st.destroy(); this.open.destroy(); this.stage = this.open = null; this.onPicture?.(); }
    }, () => {});
  }
  plan(cam, res) { return lightPlan(cam, res, { have: this.stage?.N, most: this.most }); }
  // Make the map these cameras need before the first frame that uses it.
  async prepare(cams, res) {
    for (;;) {
      const most = this.most;
      this.size(Math.max(...cams.map(c => this.plan(c, res).N)));
      await this.sized;
      if (this.most === most) return;
    }
  }
  target(w, h) {
    if (this.w === w && this.h === h) return;
    this.w = w; this.h = h; const d = this.device; this.pic?.destroy(); this.layGroup = null; this.shown = null;
    this.pic = d.createTexture({ size: [w, h], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    if (this.readback) { this.out?.destroy(); this.out = d.createTexture({ size: [w, h], format: this.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC }); return; }
    if (!this.canvas) { this.canvas = new OffscreenCanvas(w, h); this.gpu = this.canvas.getContext("webgpu"); }
    this.canvas.width = w; this.canvas.height = h;
    this.gpu.configure({ device: d, format: this.format, alphaMode: "premultiplied" });
  }
  // Light the picture in ctx's canvas, in place. `f`: { board, lists,
  // geomKey, sim, status, layers, cam, look (cleanLight()), items(frame) ->
  // (x, y, value) triples, tiles, res (a lightRes) }. Solves again only if something moved.
  apply(ctx, f) {
    const { width: w, height: h } = ctx.canvas, look = f.look, d = this.device;
    if (d.gone) return false;
    const { N, frame, items: near } = this.plan(f.cam, f.res);
    this.size(N); this.target(w, h); this.shows = { N, ppc: frame.ppc };
    const st = this.stage, status = f.status;
    const key = JSON.stringify([N, frame, f.geomKey, status && [status.key, status.at, status.fade, status.slug], f.layers?.key, f.tilesKey, look]);
    const enc = d.createCommandEncoder();
    if (key !== this.solveKey) {
      this.solveKey = key; this.solves++;
      st.geometry(f.geomKey, f.board, f.lists, f.sim);
      st.status(status, f.rows); st.layers(f.layers);
      st.moving(near && f.items ? f.items(frame) : [], look.lightTilesOn && look.lightTiles > 0 ? (f.tiles || []).map(t => ({ ...t, rgb: t.rgb.map(v => v * look.lightTiles) })) : [], [], f.sim, f.board);
      const lamp = (hex, k) => [...lin(hex), k];
      const k = look.lightShadow;
      st.encode(enc, frame, { gate: lamp(look.lightGateCol, look.lightGatesOn ? 3 * look.lightGates : 0),
        pos: lamp(look.lightTrueCol, look.lightItemsOn ? 2.6 * look.lightItems : 0), neg: lamp(look.lightFalseCol, look.lightItemsOn ? 2.6 * look.lightItems : 0),
        belt: lamp(look.lightBeltCol, look.lightBeltsOn ? look.lightBelts : 0), aim: look.lightAim, focus: look.lightFocus, fade: look.lightFade, stalled: look.lightStalled, itemR: look.lightItemSize,
        gateStop: k * look.lightSolid, beltStop: k * look.lightBeltStop, itemStop: k * look.lightItemStop, far: near ? 0 : 0.8,
        haze: 0.12 * look.lightHaze ** 2, sky: lin(look.lightSkyCol).map(v => v * look.lightSky * 0.69) }, status);
      this.openViews.forEach((view, i) => {
        const p = enc.beginRenderPass({ colorAttachments: [{ view, loadOp: "clear", storeOp: "store" }] });
        p.setPipeline(i ? this.pHalve : this.pOpen); p.setBindGroup(0, this.openGroups[i]); p.draw(3); p.end();
      });
    }
    d.queue.copyExternalImageToTexture({ source: ctx.canvas }, { texture: this.pic, premultipliedAlpha: true }, [w, h]);
    const k = w / f.cam.w;
    d.queue.writeBuffer(this.uni, 0, new Float32Array([frame.x0, frame.y0, frame.ppc, st.N, f.cam.cx, f.cam.cy, f.cam.zoom * k, w, h, look.lightExposure, look.lightRelief, look.lightGlow, ...lin(look.lightSkyCol).map(v => v * look.lightFill * 1.15), look.lightBeltRelief, look.lightSat, 0, 0, 0]));
    this.layGroup ||= d.createBindGroup({ layout: this.pLay.getBindGroupLayout(0), entries: [{ buffer: this.uni }, this.pic.createView(), st.hrc.light.createView(), st.hrc.flow.createView(), st.face.createView(), this.open.createView(), this.smp, st.low.createView()].map((resource, binding) => ({ binding, resource })) });
    const out = this.readback ? this.out : this.gpu.getCurrentTexture();
    const p = enc.beginRenderPass({ colorAttachments: [{ view: out.createView(), loadOp: "clear", storeOp: "store" }] });
    p.setPipeline(this.pLay); p.setBindGroup(0, this.layGroup); p.draw(3); p.end();
    if (this.readback) this.read(enc, w, h, `${key}|${f.cam.cx}|${f.cam.cy}|${f.cam.zoom}|${f.picKey ?? ""}`);
    else d.queue.submit([enc.finish()]);
    this.frames++;
    const from = this.readback ? this.shown : this.canvas;
    if (!from) return false;
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.globalCompositeOperation = "copy"; ctx.globalAlpha = 1; ctx.drawImage(from, 0, 0); ctx.restore();
    return true;
  }
  // Where a WebGPU canvas cannot be shown (headless Chromium), the picture
  // is read back instead, and shown by the frame after it is in.
  read(enc, w, h, key) {
    if (this.reading || key === this.shownKey) { this.device.queue.submit([enc.finish()]); this.stale = key !== this.shownKey; return; }
    const row = Math.ceil(w * 4 / 256) * 256;
    const b = this.device.createBuffer({ size: row * h, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    enc.copyTextureToBuffer({ texture: this.out }, { buffer: b, bytesPerRow: row }, [w, h]);
    this.device.queue.submit([enc.finish()]); this.reading = true;
    b.mapAsync(GPUMapMode.READ).then(() => {
      const from = new Uint8Array(b.getMappedRange()), to = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) to.set(from.subarray(y * row, y * row + w * 4), y * w * 4);
      b.destroy();
      if (this.w === w && this.h === h) { this.shown ||= new OffscreenCanvas(w, h); this.shown.getContext("2d").putImageData(new ImageData(to, w, h), 0, 0); this.shownKey = key; this.stale = false; }
      this.reading = false; this.onPicture?.();
    }, () => { this.reading = false; });
  }
  destroy() { this.stage?.destroy(); this.open?.destroy(); this.pic?.destroy(); this.out?.destroy(); this.uni.destroy(); this.gpu?.unconfigure(); }
}

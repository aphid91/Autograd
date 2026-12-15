// Graph3D's page (web/graph3d.html): load a board, tick it with the game's
// own simulation, and drive the spring physics and the renderer each frame.
// See web/graph3d.md.

import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { installWebTypes } from "../webtypes.js";
import { openSaves, listSaves, getSave } from "../saves.js";
import { buildGraph, scatterPositions, fillTokens, setLength } from "./graph.js";
import { Rewriter, REWRITE_DEFAULTS, resizeRun } from "./rewrite.js";
import { Physics, DEFAULTS } from "./physics.js";
import { Renderer, orbit } from "./render.js";

const $ = (id) => document.getElementById(id);
const canvas = $("c");
const msg = (text) => { $("msg").textContent = text; $("msg").classList.toggle("show", !!text); };

const state = {
  T: null, device: null, context: null, format: null,
  sim: null, fast: null, graph: null, phys: null, ren: null,
  playing: false, rate: 30, acc: 0,
  inflight: false, gpuDt: 0, gpuFrames: 0,
  cam: { target: [0, 0, 0], yaw: 0, pitch: 0, dist: 50 },
  heat: null, gateHeat: null,
  fps: 0, tps: 0, frames: 0, ticks: 0, statT: 0, lastFrame: 0,
  name: "",
};
// Debug and tests reach in through here.
window.graph3d = state;

// --- the controls ---------------------------------------------------------------------
// Sliders map 0..1 onto a curve where a range spans decades.
const logMap = (lo, hi) => ({ to: (s) => lo * (hi / lo) ** s, from: (v) => Math.log(v / lo) / Math.log(hi / lo) });
const fmt2 = (v) => v.toFixed(2);

// The sizes: a slider sets a TARGET, and each frame the live value moves
// toward it by at most `slew` doublings a second, in log space (so growing
// and shrinking take the same time, and no frame jumps). A size jumped in
// one frame -- a gate doubled with its ports' noodles at rest length -- is
// a huge constraint violation all at once, which is what explodes.
const SIZES = {
  gateScale: { ...logMap(0.25, 4), fmt: fmt2 },
  restScale: { ...logMap(0.25, 4), fmt: fmt2 },
  tokenR: { ...logMap(0.05, 2), fmt: fmt2 },
  noodleR: { ...logMap(0.03, 1), fmt: fmt2 },
};
const target = { gateScale: 1, restScale: 1, tokenR: 0.3, noodleR: DEFAULTS.noodleR };
const sizes = { ...target };
let slew = 1;   // doublings per second
for (const [key, m] of Object.entries(SIZES)) {
  const el = $(key), out = el.parentElement.querySelector("output");
  el.value = m.from(target[key]);
  out.textContent = m.fmt(target[key]);
  el.addEventListener("input", () => { target[key] = m.to(Number(el.value)); out.textContent = m.fmt(target[key]); });
}
{
  const m = logMap(0.1, 8), el = $("slew"), out = el.parentElement.querySelector("output");
  el.value = m.from(slew); out.textContent = fmt2(slew);
  el.addEventListener("input", () => { slew = m.to(Number(el.value)); out.textContent = fmt2(slew); });
}
function slewSizes(dt) {
  const f = 2 ** (slew * dt);
  for (const k of Object.keys(sizes)) {
    const c = sizes[k], t = target[k];
    sizes[k] = c < t ? Math.min(t, c * f) : Math.max(t, c / f);
  }
  if (state.phys) Object.assign(state.phys.p, { gateScale: sizes.gateScale, restScale: sizes.restScale, noodleR: sizes.noodleR });
  if (state.ren) Object.assign(state.ren.sizes, sizes);
}
state.sizes = sizes; state.target = target;

const SLIDERS = {
  temp: { key: "temperature", to: (s) => 20 * s ** 3, from: (v) => Math.cbrt(v / 20), fmt: (v) => v.toFixed(v < 1 ? 3 : 2) },
  damp: { key: "damping", to: (s) => 0.1 * 300 ** s, from: (v) => Math.log(v / 0.1) / Math.log(300), fmt: (v) => v.toFixed(v < 1 ? 2 : 1) },
  bend: { key: "bend", to: Number, from: Number, fmt: (v) => v.toFixed(2) },
  align: { key: "align", to: Number, from: Number, fmt: (v) => v.toFixed(2) },
  speed: { key: "speed", to: Number, from: Number, fmt: (v) => v.toFixed(2) },
  substeps: { key: "substeps", to: Number, from: Number, fmt: String },
  iters: { key: "iterations", to: Number, from: Number, fmt: String },
  relax: { key: "relax", to: Number, from: Number, fmt: (v) => (v > 0 ? v.toFixed(2) : "avg") },
};
// The solver's settings, less the sizes: those come from slewSizes() alone,
// or a physics slider (which copies all of these across) would snap them.
const params = { ...DEFAULTS };
for (const k of ["gateScale", "restScale", "noodleR"]) delete params[k];
// The rewriting rules' settings (slice 2), read by newRewriter().
const rwOpts = { ...REWRITE_DEFAULTS };
for (const [id, s] of Object.entries(SLIDERS)) {
  const el = $(id), out = el.parentElement.querySelector("output");
  el.value = s.from(params[s.key]);
  out.textContent = s.fmt(params[s.key]);
  el.addEventListener("input", () => {
    params[s.key] = s.to(Number(el.value));
    out.textContent = s.fmt(params[s.key]);
    if (state.phys) Object.assign(state.phys.p, params);
  });
}
// Rewriting (slice 2): the rules' switches and dials. A change starts a
// fresh Rewriter (its hysteresis counts restart), lengths as they stand.
{
  const tog = (id, key) => {
    const el = $(id);
    el.classList.toggle("on", !!rwOpts[key]);
    el.onclick = () => { rwOpts[key] = !rwOpts[key]; el.classList.toggle("on", rwOpts[key]); if (state.graph) newRewriter(); };
  };
  tog("parks", "parks"); tog("shrink", "shrink");
  const dial = (id, key, m, fmt) => {
    const el = $(id), out = el.parentElement.querySelector("output");
    el.value = m.from(rwOpts[key]); out.textContent = fmt(rwOpts[key]);
    el.addEventListener("input", () => { rwOpts[key] = m.to(Number(el.value)); out.textContent = fmt(rwOpts[key]); if (state.graph) newRewriter(); });
  };
  const ilog = (lo, hi) => { const m = logMap(lo, hi); return { to: (x) => Math.round(m.to(x)), from: m.from }; };
  dial("window", "windowTicks", ilog(100, 50000), String);
  dial("shrinkAfter", "shrinkWindows", { to: Number, from: Number }, String);
  dial("slackFrac", "slackFrac", { to: Number, from: Number }, fmt2);
}
$("ptitle").onclick = () => $("panel").classList.toggle("closed");
const toggle = (id, fn) => { $(id).onclick = () => { const on = !$(id).classList.contains("on"); $(id).classList.toggle("on", on); fn(on); }; };
toggle("collide", (on) => { params.collide = on; if (state.phys) state.phys.p.collide = on; });
toggle("ports", (on) => { if (state.ren) state.ren.showPorts = on; });
toggle("snake", (on) => { if (state.ren) state.ren.snakeMode = on; });
// The readout at the top, and whether it shows, kept across visits.
const STATS_KEY = "gates.graph3d.stats.v1";
const showStats = (on) => { $("stats").classList.toggle("hidden", !on); $("statsBtn").classList.toggle("on", on); try { localStorage.setItem(STATS_KEY, on ? "1" : "0"); } catch { /* private mode */ } };
showStats(localStorage.getItem(STATS_KEY) !== "0");
$("statsBtn").onclick = () => showStats($("stats").classList.contains("hidden"));
$("layout").onclick = () => state.phys?.layoutBoard();
$("scatter").onclick = () => {
  if (!state.phys) return;
  const { beadXYZ, gateXYZ } = scatterPositions(state.graph);
  state.phys.setLayout(beadXYZ, gateXYZ);
};
$("frame").onclick = () => frameLive();
$("play").onclick = () => setPlaying(!state.playing);
$("rate").onchange = () => { state.rate = Math.max(0, Number($("rate").value) || 0); };
$("reset").onclick = () => resetSim();
$("open").onclick = () => $("file").click();
$("file").onchange = async () => {
  const f = $("file").files[0];
  if (f) await loadBytes(new Uint8Array(await f.arrayBuffer()), f.name);
};
$("board").onchange = () => loadChoice($("board").value);
function setPlaying(on) {
  state.playing = on;
  $("play").textContent = on ? "Pause" : "Play";
  $("play").classList.toggle("on", on);
}
addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
  if (e.key === " ") { setPlaying(!state.playing); e.preventDefault(); }
  if (e.key === "f") frameLive();
});

// --- the camera: drag orbits, right-drag / two fingers pan, wheel / pinch zoom ------------
const pointers = new Map();
let gesture = null;
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, shift: e.shiftKey });
  gesture = null;
});
canvas.addEventListener("pointermove", (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const cam = state.cam;
  if (pointers.size === 1) {
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    if (p.button === 2 || p.shift) pan(dx, dy);
    else {
      cam.yaw -= dx * 0.006;
      cam.pitch = Math.max(-1.55, Math.min(1.55, cam.pitch + dy * 0.006));
    }
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const before = { mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
    const q = { ...p, x: e.clientX, y: e.clientY };
    const [a2, b2] = [...pointers.entries()].map(([id, v]) => (id === e.pointerId ? q : v));
    const after = { mx: (a2.x + b2.x) / 2, my: (a2.y + b2.y) / 2, d: Math.hypot(a2.x - b2.x, a2.y - b2.y) };
    pan(after.mx - before.mx, after.my - before.my);
    if (before.d > 10 && after.d > 10) cam.dist = Math.max(1, cam.dist * before.d / after.d);
  }
  p.x = e.clientX; p.y = e.clientY;
});
const lift = (e) => { pointers.delete(e.pointerId); };
canvas.addEventListener("pointerup", lift);
canvas.addEventListener("pointercancel", lift);
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  state.cam.dist = Math.max(1, state.cam.dist * Math.exp(e.deltaY * 0.0015));
}, { passive: false });
function pan(dx, dy) {
  const cam = state.cam, o = orbit(cam, canvas.width / canvas.height);
  const k = cam.dist * 2 * Math.tan(0.4) / canvas.clientHeight;
  for (let i = 0; i < 3; i++) cam.target[i] += (-dx * o.right[i] + dy * o.up[i]) * k;
}
// Fit the view. On a load, to the board's extent, looking down at it; from
// the Frame button, to where everything is now (one readback), keeping the
// angle.
function frame() {
  const g = state.graph;
  if (!g) return;
  state.cam.target = [0, 0, 0];
  state.cam.yaw = 0; state.cam.pitch = 0;
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  const ext = Math.max(g.extent[0] / aspect, g.extent[1], 8);
  state.cam.dist = ext * 0.6 / Math.tan(0.4);
}
async function frameLive() {
  if (!state.phys) return;
  const { beads, gates } = await state.phys.read();
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const add = (a, i) => { for (let d = 0; d < 3; d++) { const v = a[i + d]; if (Number.isFinite(v)) { lo[d] = Math.min(lo[d], v); hi[d] = Math.max(hi[d], v); } } };
  for (let i = 0; i < state.phys.nB; i++) add(beads, i * 4);
  for (let i = 0; i < state.phys.nG; i++) add(gates, i * 8);
  if (!(lo[0] <= hi[0])) return;
  state.cam.target = lo.map((l, d) => (l + hi[d]) / 2);
  const r = Math.max(4, Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2);
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  state.cam.dist = r / Math.tan(0.4) / Math.min(1, aspect);
}

// --- loading --------------------------------------------------------------------------
async function populateBoards() {
  const sel = $("board");
  sel.innerHTML = "";
  const group = (label, items) => {
    if (!items.length) return;
    const g = document.createElement("optgroup");
    g.label = label;
    for (const [value, text] of items) { const o = document.createElement("option"); o.value = value; o.textContent = text; g.appendChild(o); }
    sel.appendChild(g);
  };
  try {
    await openSaves();
    group("Browser saves", listSaves().map(e => [`browser:${e.name}`, e.name]));
  } catch (e) { console.warn("graph3d: browser saves unavailable:", e); }
  const list = async (url) => { try { const r = await fetch(url); return r.ok ? await r.json() : []; } catch { return []; } };
  group("Bundled", (await list("saves/index.json")).map(n => [`bundled:${n}`, n.replace(/\.npz$/, "")]));
  group("Presentations", (await list("presentations/index.json")).map(n => [`pres:${n}`, `${n} (presentation)`]));
}

async function loadChoice(choice) {
  const [kind, ...rest] = choice.split(":");
  const name = rest.join(":");
  let bytes = null;
  if (kind === "browser") bytes = await getSave(name);
  else {
    const url = kind === "bundled" ? `saves/${encodeURIComponent(name)}` : `presentations/${encodeURIComponent(name)}.npz`;
    const r = await fetch(url);
    if (r.ok) bytes = new Uint8Array(await r.arrayBuffer());
  }
  if (!bytes) { msg(`Could not load ${name}.`); return; }
  await loadBytes(bytes, name);
}

async function loadBytes(bytes, name) {
  msg("");
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  let board;
  try { board = await Board.fromNpz(state.T, buf); } catch (e) { msg(`${name}: ${e.message || e}`); return; }
  state.sim = new Sim(state.T, board);
  compileFast();
  rebuildView();
  state.name = name;
  state.acc = 0;
  setPlaying(false);
  frame();
}

function rebuildView() {
  state.ren?.destroy(); state.phys?.destroy();
  state.graph = buildGraph(state.sim);
  state.phys = new Physics(state.device, state.graph);
  Object.assign(state.phys.p, params);
  state.ren = new Renderer(state.device, state.context, state.format, state.phys);
  state.ren.showPorts = $("ports").classList.contains("on");
  state.ren.snakeMode = $("snake").classList.contains("on");
  slewSizes(0);
  state.heat = new Float32Array(Math.max(4, state.graph.chains.length * 2));
  state.flash = new Float32Array(Math.max(1, state.graph.chains.length));
  state.gateHeat = new Float32Array(Math.max(1, state.graph.gates.length));
  newRewriter();
}

// --- slice 2: windows and rewrites ---------------------------------------------------
function newRewriter() {
  const g = state.graph;
  // A run may grow only into its chain's reserved bead slots.
  state.rw = new Rewriter(g, { ...rwOpts, capOf: (run) => g.chains[g.runChain[run]].cap });
  state.rwLog = { grown: 0, shrunk: 0, refused: 0, last: "" };
}

// A window's rewrites, applied: the fast tick's state back into the Sim,
// each run resized there (resizeRun(): exact, entry ticks kept), a fresh
// FastSim compiled, and the graph and the GPU told which beads came alive.
function applyRewrites(changes) {
  const f = state.fast, sim = state.sim, g = state.graph;
  f.writeTo(sim);
  const born = [];
  for (const ch of changes) {
    const seg = sim.order[ch.run], ci = g.runChain[ch.run], c = g.chains[ci];
    const from = c.L;
    if (ch.L > c.cap || !resizeRun(sim, seg, ch.L)) { state.rwLog.refused++; continue; }
    const got = setLength(g, ci, ch.L);
    if (!got) { resizeRun(sim, seg, from); state.rwLog.refused++; continue; }
    // Born beads spread from the old last bead toward the destination port.
    got.forEach((bead, j) => born.push({ bead, from: c.beadStart + from - 1, to: g.beadNext[c.beadStart + ch.L - 1], j, n: got.length }));
    state.flash[ci] = ch.L > from ? 1 : -1;
    if (ch.L > from) state.rwLog.grown++; else state.rwLog.shrunk++;
    state.rwLog.last = `${ch.why}: run ${ch.run} ${from} -> ${ch.L}`;
  }
  state.fast = new FastSim(sim);
  state.phys.relinked(born);
  state.ren.relinked();
}

// Reset: a fresh Sim on the same board (a rebuild flushes every item and
// every gate channel, and the seeds go back on). A fresh Sim numbers its
// runs exactly as the first one did, so the graph's run -> chain map holds;
// checked, and the whole view rebuilt if it ever does not.
function resetSim() {
  if (!state.sim) return;
  const sim = new Sim(state.T, state.sim.board);
  const same = sim.order.length === state.sim.order.length && sim.order.every((s, i) => s.sid === state.sim.order[i].sid && s.length === state.sim.order[i].length);
  state.sim = sim;
  compileFast();
  state.acc = 0;
  // A fresh Sim has the board's own lengths, so a view whose runs were
  // rewritten is rebuilt to match: Reset restores the substrate too.
  const rewritten = state.graph.chains.some(c => c.L !== c.L0);
  if (!same || rewritten) rebuildView();
  else newRewriter();
}

// The tick engine: a FastSim compiled from the Sim when the board allows,
// else the Sim itself.
function compileFast() {
  const sim = state.sim;
  state.fast = FastSim.supports(sim) ? new FastSim(sim) : null;
}

// --- per frame ------------------------------------------------------------------------
const GLOW_TICKS = 15;

function tickWindow(dt) {
  if (!state.playing || !state.sim) return 0;
  state.acc += dt * state.rate;
  let n = Math.floor(state.acc);
  state.acc -= n;
  const eng = state.fast || state.sim, t0 = performance.now();
  let done = 0;
  // A budget, so a rate the board cannot sustain runs as fast as it can.
  while (done < n) {
    const chunk = Math.min(n - done, 64);
    for (let i = 0; i < chunk; i++) eng.step();
    done += chunk;
    if (performance.now() - t0 > 10) { state.acc = 0; break; }
  }
  return done;
}

function heatAndTokens() {
  const g = state.graph, ren = state.ren, sim = state.sim, f = state.fast;
  const t = f ? f.tick : sim.tick;
  const glow = Math.max(GLOW_TICKS, state.rate * 0.4);
  const h = (last) => Math.max(0, Math.min(1, 1 - (t - last) / glow));
  const gateFired = (gi) => (f ? f.firedAt(gi) : sim.fired[g.gates[gi].row]);
  for (let gi = 0; gi < g.gates.length; gi++) state.gateHeat[gi] = h(gateFired(gi));
  g.chains.forEach((c, ci) => {
    if (c.run >= 0) {
      const lp = f ? Math.max(f.lastPush[c.run], f.lastPop[c.run]) : Math.max(sim.order[c.run].lastPush, sim.order[c.run].lastPop);
      state.heat[ci * 2] = h(lp);
    } else {
      state.heat[ci * 2] = state.gateHeat[g.ports[c.src].gate];
    }
    state.heat[ci * 2 + 1] = state.flash[ci];
  });
  const alpha = state.playing && state.rate > 0 ? state.acc : 0;
  const n = fillTokens(f || sim, g, alpha, ren.tokenData);
  ren.upload(state.heat, state.gateHeat, n);
  return n;
}

function loop(now) {
  requestAnimationFrame(loop);
  if (!state.ren) return;
  const dt = Math.min(0.1, state.lastFrame ? (now - state.lastFrame) / 1000 : 1 / 60);
  state.lastFrame = now;
  state.frames++;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), hgt = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }

  const ticked = tickWindow(dt);
  state.ticks += ticked;
  // Slice 2: the window closes on the fast tick (the rewrite needs its
  // arrays; a board the fast tick cannot run is never rewritten).
  if (ticked && state.fast && (rwOpts.parks || rwOpts.shrink)) {
    const changes = state.rw.observe(state.fast);
    if (changes.length) applyRewrites(changes);
  }
  if (state.flash) { const k = Math.exp(-1.2 * dt); for (let i = 0; i < state.flash.length; i++) state.flash[i] *= k; }
  slewSizes(dt);
  // One frame in flight at most. Nothing else waits for the GPU, so on a
  // slow one (a phone, or SwiftShader in tests) frames would queue faster
  // than they ran, and anything reading back -- or the next input -- would
  // wait behind the whole backlog. The tick goes on regardless.
  if (state.inflight) { state.gpuDt = Math.min(1 / 30, state.gpuDt + dt); return; }
  const nTok = heatAndTokens();
  const enc = state.device.createCommandEncoder();
  state.phys.step(enc, Math.min(state.gpuDt + dt, 1 / 30));
  state.gpuDt = 0;
  state.ren.draw(enc, drawTarget(w, hgt), w, hgt, orbit(state.cam, w / hgt));
  state.device.queue.submit([enc.finish()]);
  state.inflight = true;
  state.gpuFrames++; state.gpuTotal = (state.gpuTotal || 0) + 1;
  state.device.queue.onSubmittedWorkDone().then(() => { state.inflight = false; });

  if (now - state.statT > 500) {
    const s = (now - state.statT) / 1000;
    state.fps = state.gpuFrames / s; state.tps = state.ticks / s;
    state.frames = 0; state.gpuFrames = 0; state.ticks = 0; state.statT = now;
    const g = state.graph, tick = state.fast ? state.fast.tick : state.sim.tick;
    const live = g.beadLive.reduce((n, v) => n + v, 0), rw = state.rw, log = state.rwLog;
    const dl = rw?.last || [];
    $("stats").textContent =
      `${state.name}\n${g.gates.length} gates  ${g.chains.length} chains  ${live}/${g.nBeads} beads  ${g.springs.length} springs\n` +
      `tick ${tick}  ${Math.round(state.tps)} tps  ${nTok} tokens  ${state.fps.toFixed(0)} fps${state.fast ? "" : "  (Sim: no rewriting)"}\n` +
      `rewrites +${log.grown} -${log.shrunk}${log.refused ? ` (${log.refused} refused)` : ""}  window ${rw.stats.windows}: ${dl.filter(d => d.full.length).length} artificial / ${dl.length} deadlocks` +
      (log.last ? `\nlast: ${log.last}` : "");
  }
}

// Where a frame is drawn: the canvas, or (?offscreen) a texture of its size.
function drawTarget(w, h) {
  if (!state.offscreen) return state.context.getCurrentTexture().createView();
  if (!state.tex || state.tex.width !== w || state.tex.height !== h) {
    state.tex?.destroy();
    state.tex = state.device.createTexture({ size: [w, h], format: state.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  }
  return state.tex.createView();
}

// The last offscreen frame as a PNG data URL (tests).
state.frameLive = frameLive;
state.applyRewrites = (ch) => applyRewrites(ch);
state.rwOpts = rwOpts;
state.newRewriter = () => newRewriter();
state.scatter = (rnd) => scatterPositions(state.graph, rnd);
state.snapshot = async () => {
  const tex = state.tex, d = state.device;
  if (!tex) return null;
  const w = tex.width, h = tex.height, row = Math.ceil(w * 4 / 256) * 256;
  const buf = d.createBuffer({ size: row * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  const enc = d.createCommandEncoder();
  enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: row }, [w, h]);
  d.queue.submit([enc.finish()]);
  await buf.mapAsync(GPUMapMode.READ);
  const src = new Uint8Array(buf.getMappedRange()), img = new ImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(src.subarray(y * row, y * row + w * 4), y * w * 4);
  buf.unmap(); buf.destroy();
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  c.getContext("2d").putImageData(img, 0, 0);
  return c.toDataURL("image/png");
};

// --- start ----------------------------------------------------------------------------
async function start() {
  if (!navigator.gpu) { msg("This view needs WebGPU, which this browser does not offer."); return; }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) { msg("No WebGPU adapter."); return; }
  state.device = await adapter.requestDevice();
  state.device.lost.then((info) => msg(`The GPU device was lost: ${info.message}`));
  state.device.addEventListener?.("uncapturederror", (e) => { console.error("graph3d: WebGPU error:", e.error.message); state.lastError = e.error.message; });
  // ?offscreen: draw into a texture rather than the canvas, for headless
  // tests -- headless Chromium destroys the device the moment a WebGPU
  // canvas is configured (seen with every launch flag tried), so the canvas
  // path cannot be exercised there. snapshot() reads the picture back.
  state.offscreen = new URLSearchParams(location.search).has("offscreen");
  if (state.offscreen) state.format = "rgba8unorm";
  else {
    state.context = canvas.getContext("webgpu");
    state.format = navigator.gpu.getPreferredCanvasFormat();
    state.context.configure({ device: state.device, format: state.format, alphaMode: "opaque" });
  }
  state.T = installWebTypes(await (await fetch("types.json")).json());
  await populateBoards();
  const want = new URLSearchParams(location.search).get("board");
  const sel = $("board");
  const opts = [...sel.options].map(o => o.value);
  const pick = (want && opts.find(v => v.endsWith(`:${want}`) || v.endsWith(`:${want}.npz`))) || opts.find(v => v === "bundled:Default.npz") || opts[0];
  if (pick) { sel.value = pick; await loadChoice(pick); }
  else msg("No boards to show. Open an .npz file.");
  requestAnimationFrame(loop);
}
start().catch((e) => { console.error(e); msg(`graph3d: ${e.message || e}`); });

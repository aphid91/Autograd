// Graph3D's page (web/graph3d.html): load a board, tick it with the game's
// own simulation, and drive the spring physics and the renderer each frame.
// See web/graph3d.md.

import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { installWebTypes } from "../webtypes.js";
import { openSaves, listSaves, getSave } from "../saves.js";
import { buildGraph, scatterPositions, fillTokens, setLength, beginFuse, cancelFuse, endFuse } from "./graph.js";
import { Rewriter, REWRITE_DEFAULTS, RW_STATUS, resizeFast, presizeRings } from "./rewrite.js";
import { Physics, DEFAULTS } from "./physics.js";
import { Renderer, orbit } from "./render.js";
import { Panel } from "./panel.js";
import { mountEditorPanel } from "./editorpanel.js";
import { StatusColours, readEditorPrefs, EDITOR_PREFS_KEY } from "./status.js";
import { pick as pickAt, rayAt } from "./pick.js";
import { presetNames, getPreset, putPreset, deletePreset, presetFile, parsePresetFile, recordOf, builtinNames, VIEW_KEYS } from "./presets.js";

const $ = (id) => document.getElementById(id);
const canvas = $("c");
const msg = (text) => { $("msg").textContent = text; $("msg").classList.toggle("show", !!text); };

// --- the frame profiler (View > readout) ----------------------------------------------
// CPU milliseconds per part of the frame, summed over the readout's half
// second and shown per drawn frame; GPU milliseconds for the physics and
// the draw from timestamp queries, where the browser offers them
// (gpuTimes()). For finding what limits the frame rate on a big board.
const prof = { ms: {}, frames: 0, loops: 0, gpu: { physics: 0, draw: 0, n: 0 } };
const lap = (k, t0) => { const t = performance.now(); prof.ms[k] = (prof.ms[k] || 0) + t - t0; return t; };

// Frames the GPU may be behind by (see loop()).
const MAX_INFLIGHT = 2;

// A stretch as a percentage, for the readout.
const pct = (x) => `${(x * 100).toFixed(1)}%`;

const state = {
  T: null, device: null, context: null, format: null,
  sim: null, fast: null, graph: null, phys: null, ren: null,
  playing: false, acc: 0,
  splices: new Map(),   // chain -> a splice under way (applyRewrites())
  inflight: 0, gpuDt: 0, gpuFrames: 0,
  cam: { target: [0, 0, 0], yaw: 0, pitch: 0, dist: 50 },
  heat: null,
  fps: 0, tps: 0, frames: 0, ticks: 0, statT: 0, lastFrame: 0,
  name: "",
};
// Debug and tests reach in through here.
window.graph3d = state;

// --- the settings, and the panel -------------------------------------------------------
// Every setting lives in plain objects the panel binds (graph3d/panel.js)
// and is kept across visits under one localStorage key, read here and
// written on each change. Only known keys are taken back, so a stored key
// this build lacks -- or a stale one -- is ignored rather than trusted.
const SETTINGS_KEY = "gates.graph3d.v1";
// Assigned below; a `let` so the functions before it may test it (optional
// chaining does not get a `const` out of its temporal dead zone).
let panel = null;
const stored = (() => { try { return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null") || {}; } catch { return {}; } })();
const pick = (defaults, from) => {
  const out = { ...defaults };
  for (const k of Object.keys(defaults)) if (from && typeof from[k] === typeof defaults[k] && (typeof from[k] !== "number" || Number.isFinite(from[k]))) out[k] = from[k];
  return out;
};

// The sizes: a slider sets a TARGET, and each frame the live value moves
// toward it by at most `slew` doublings a second, in log space (so growing
// and shrinking take the same time, and no frame jumps). A size jumped in
// one frame -- a gate doubled with its ports' noodles at rest length -- is
// a huge constraint violation all at once, which is what explodes.
const TARGET_DEFAULTS = { gateScale: 1, restScale: 1, tokenR: 0.3, noodleR: DEFAULTS.noodleR };
const target = pick(TARGET_DEFAULTS, stored.target);
const sizes = { ...target };
const slew = pick({ v: 1 }, stored.slew);   // doublings per second
function slewSizes(dt) {
  const f = 2 ** (slew.v * dt);
  for (const k of Object.keys(sizes)) {
    const c = sizes[k], t = target[k];
    sizes[k] = c < t ? Math.min(t, c * f) : Math.max(t, c / f);
  }
  if (state.phys) Object.assign(state.phys.p, { gateScale: sizes.gateScale, restScale: sizes.restScale, noodleR: sizes.noodleR });
  if (state.ren) Object.assign(state.ren.sizes, sizes);
}
state.sizes = sizes; state.target = target;

// The solver's settings, less the sizes: those come from slewSizes() alone,
// or a physics change (which copies all of these across) would snap them.
const solverDefaults = { ...DEFAULTS };
for (const k of ["gateScale", "restScale", "noodleR"]) delete solverDefaults[k];
const params = pick(solverDefaults, stored.params);
// The rewriting rules' settings (slice 2), read by newRewriter().
const rwOpts = pick(REWRITE_DEFAULTS, stored.rw);
// The light's defaults are the old fixed direction, (0.35, 0.55, 0.75).
// Activity sizes: each gate and noodle sized by how recently it acted,
// smoothed over activityTau seconds, from activityCold (idle) to
// activityHot (busy).
const VIEW_DEFAULTS = { stats: true, ports: true, snake: false, editorColours: true, rewriteDebug: false, lightAz: 25, lightEl: 34,
  activity: false, activityHot: 1.6, activityCold: 0.7, activityTau: 2,
  // The look (render.js): tube pieces per spring, a snake bulge's half
  // length in positions, gate shape (0 box, 1 rounded, 2 oval), roundness.
  tubeDetail: 6, bulge: 0.8, gateShape: 0, roundness: 0.5,
  // Lighting (render.js shade()): colours, the light's and the ambient's
  // strength, the material, depth fog (start and end in orbit distances),
  // filmic tone mapping, and crowding (Physics.occlusion()) with its reach.
  background: "#131418", lightColour: "#ffffff", lightStrength: 0.72, sky: "#4a4f5c", ground: "#2e2b29", ambient: 1,
  gloss: 40, highlight: 0.25, rim: 0.15, fog: 0.5, fogStart: 0.8, fogEnd: 3, filmic: false, crowding: 1, crowdRadius: 2 };
const view = pick(VIEW_DEFAULTS, stored.view);
// Sound (audio3d.js): the switch is not kept (a browser starts audio only
// inside a gesture), the volume is; `info` is the panel's readout.
const sound = { on: false, info: "off" };
state.rate = pick({ rate: 30 }, stored).rate;

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      params, rw: pick(REWRITE_DEFAULTS, rwOpts), target, slew, view, rate: state.rate, expanded: panel?.expanded ?? true,
    }));
  } catch { /* private mode: not kept */ }
}
function applyView() {
  $("stats").classList.toggle("hidden", !view.stats);
  if (state.ren) {
    state.ren.showPorts = view.ports; state.ren.snakeMode = view.snake;
    Object.assign(state.ren.look, { tubeDetail: view.tubeDetail, bulge: view.bulge, gateShape: view.gateShape, roundness: view.roundness });
    Object.assign(state.ren.lighting, {
      background: view.background, light: view.lightColour, lightStrength: view.lightStrength, sky: view.sky, ground: view.ground,
      ambient: view.ambient, gloss: view.gloss, highlight: view.highlight, rim: view.rim, fog: view.fog, fogStart: view.fogStart,
      fogEnd: view.fogEnd, filmic: view.filmic, crowding: view.crowding,
    });
    state.phys.aoRadius = view.crowdRadius;
    document.body.style.background = view.background;
    const az = view.lightAz * Math.PI / 180, el = view.lightEl * Math.PI / 180;
    state.ren.light = [Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)];
  }
}
function setPlaying(on) {
  state.playing = on;
  panel?.setPlaying(on);
}
function scatter() {
  if (!state.phys) return;
  const { beadXYZ, gateXYZ } = scatterPositions(state.graph);
  state.phys.setLayout(beadXYZ, gateXYZ);
}

panel = new Panel($("own-pane"), { params, target, slew, rw: rwOpts, view, sim: state, sound }, {
  onBoard: (choice) => loadChoice(choice),
  onOpen: () => $("file").click(),
  // Back to the board this view was opened on: the editor reads #from3d
  // (its open3D()) and reopens the hand-off save instead of resuming.
  onEditor: () => { location.href = "./#from3d"; },
  onPlay: () => setPlaying(!state.playing),
  onReset: () => resetSim(),
  onLayout: () => state.phys?.layoutBoard(),
  onScatter: () => scatter(),
  onFrame: () => frameLive(),
  onParams: () => { if (state.phys) Object.assign(state.phys.p, params); },
  // A change starts a fresh Rewriter (its hysteresis counts restart), the
  // lengths as they stand.
  // Options apply to the live rewriter: a new one would forget every run's
  // slack count and the shrink queue on each slider move.
  onRewrite: () => { if (state.rw) Object.assign(state.rw.o, rwOpts); },
  onView: () => { applyView(); applyTruth(); },
  onSave: () => saveSettings(),
  onSound: (on) => setSound(on),
}, { expanded: stored.expanded !== false });
applyView();
// The editor's view settings and colours (status.js), read at load and
// again whenever another tab -- the editor -- changes them. Read-only. With
// truthiness on, the fast tick records truth bits (on the Sim too, so a
// recompile after a rewrite keeps them).
let editorPrefs = readEditorPrefs();
function applyTruth() {
  // Truth bits for the editor colours' truthiness, or for the sound's.
  const on = !!(view.editorColours && editorPrefs.view.truthiness) || !!(state.audio && state.audio.dials.truthAudio);
  if (state.sim) state.sim.truthOn = on;
  if (state.fast) state.fast.truthOn = on;
}
addEventListener("storage", (e) => {
  if (e.key !== EDITOR_PREFS_KEY && e.key !== null) return;
  editorPrefs = readEditorPrefs();
  applyTruth();
});
// --- sound (audio3d.js) ---------------------------------------------------------------
// The editor's dials for this board (its own record, else the editor's last
// ones, else the defaults), with the 3D panel's volume.
let audioMod = null;
// The editor's own Audio dials, as its panel (below) shows them: the
// board's record when one was loaded, else the editor's last.
function soundDials() { return editorPanel.audio; }
// Called inside the panel's change event -- a gesture -- so the context is
// made before any await, or the browser keeps it suspended.
function setSound(on) {
  if (!on) {
    const a = state.audio;
    state.audio = null;
    a?.close();
    sound.info = "off";
    applyTruth();
    return;
  }
  const ctx = new AudioContext();
  (async () => {
    try {
      audioMod ||= await import("./audio3d.js");
      if (!sound.on || !state.sim) { ctx.close(); return; }
      state.audio = await audioMod.Audio3D.start(ctx, state.sim, state.fast, Math.max(1, state.rate), soundDials());
      applyTruth();
    } catch (e) {
      console.error("graph3d: sound:", e);
      sound.on = false; sound.info = `could not start: ${e.message || e}`;
      panel.refresh();
    }
  })();
}
state.setSound = setSound;

// --- presets (presets.js) --------------------------------------------------------------
// Everything a preset holds, at its defaults: what a key a preset lacks goes
// back to.
const PRESET_DEFAULTS = {
  params: solverDefaults, target: TARGET_DEFAULTS, slew: { v: 1 }, rw: REWRITE_DEFAULTS,
  view: Object.fromEntries(VIEW_KEYS.map(k => [k, VIEW_DEFAULTS[k]])), rate: 30,
};
const presetStore = () => { try { return localStorage; } catch { return null; } };
function refreshPresets(selected) {
  const st = presetStore();
  panel.setPresets(st ? presetNames(st, PRESET_DEFAULTS) : builtinNames(), selected, builtinNames());
}
// Loading sets the whole record, then everything that reads it is told.
function applyPreset(r) {
  Object.assign(params, r.params); Object.assign(target, r.target); Object.assign(slew, r.slew);
  Object.assign(rwOpts, r.rw); Object.assign(view, r.view);
  state.rate = r.rate;
  if (state.phys) Object.assign(state.phys.p, params);
  if (state.graph) newRewriter();
  applyView(); applyTruth();
  panel.refresh();
  saveSettings();
}
const liveRecord = () => recordOf({ params, target, slew, rw: rwOpts, view, rate: state.rate });
const presetCb = {
  onSavePreset: (name) => {
    try {
      const st = presetStore();
      if (!st) throw new Error("this browser keeps nothing");
      if (presetNames(st, PRESET_DEFAULTS).includes(name) && !confirm(`Replace the preset "${name}"?`)) return;
      refreshPresets(putPreset(st, name, liveRecord(), PRESET_DEFAULTS));
    } catch (e) { alert(`Could not save the preset: ${e.message}`); }
  },
  onLoadPreset: (name) => { const r = getPreset(presetStore(), name, PRESET_DEFAULTS); if (r) applyPreset(r); },
  onExportPreset: (name) => {
    const r = getPreset(presetStore(), name, PRESET_DEFAULTS);
    if (!r) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([presetFile(name, r)], { type: "application/json" }));
    a.download = `${name.replace(/[^\w .-]+/g, "_")}.3d.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  },
  onDeletePreset: (name) => {
    if (!confirm(`Delete the preset "${name}"?`)) return;
    deletePreset(presetStore(), name, PRESET_DEFAULTS);
    refreshPresets();
  },
  onImportPreset: () => $("presetFile").click(),
};
for (const [k, fn] of Object.entries(presetCb)) panel.cb[k] = fn;
$("presetFile").onchange = async () => {
  const f = $("presetFile").files[0];
  $("presetFile").value = "";
  if (!f) return;
  try {
    const { name, record } = parsePresetFile(await f.text(), PRESET_DEFAULTS, f.name.replace(/(\.3d)?\.json$/i, ""));
    refreshPresets(putPreset(presetStore(), name, record, PRESET_DEFAULTS));
  } catch (e) { alert(`Could not import ${f.name}: ${e.message}`); }
};
refreshPresets();

// The editor's own View and Audio folders (editorpanel.js), below this
// pane: its settings and presets, shared with the editor.
const editorPanel = mountEditorPanel($("editor-pane"), () => state.sim?.board, {
  view: () => { editorPrefs = readEditorPrefs(); applyTruth(); },
  audio: (dials) => { state.audio?.setDials(dials); applyTruth(); },
});
state.editorPanel = editorPanel;

// Tests and scripts drive the page through these, not the panel's DOM.
state.ui = { play: () => setPlaying(!state.playing), scatter, view, params, rw: rwOpts, panel, applyView, presets: presetCb,
  editorPrefs: () => editorPrefs, setEditorPrefs: (p) => { editorPrefs = p; applyTruth(); } };

$("file").onchange = async () => {
  const f = $("file").files[0];
  if (f) await loadBytes(new Uint8Array(await f.arrayBuffer()), f.name);
};
addEventListener("keydown", (e) => {
  if (e.target.closest?.(".tp-dfwv") || e.target.tagName === "INPUT") return;
  if (e.key === " ") { setPlaying(!state.playing); e.preventDefault(); }
  if (e.key === "f") frameLive();
});

// --- the camera: drag orbits, right-drag / two fingers pan, wheel / pinch zoom ------------
const pointers = new Map();
let gesture = null;
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
// A tap -- one finger or the left button, down and up within TAP_MS and
// TAP_PX -- picks what is under it and makes its position the orbit
// centre (pick.js), eased there over CENTRE_S. A second finger, a drag or
// a long hold is a camera gesture and picks nothing.
const TAP_PX = 6, TAP_MS = 450, CENTRE_S = 0.35;
let tap = null;
canvas.addEventListener("pointerdown", (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button, shift: e.shiftKey });
  gesture = null;
  tap = pointers.size === 1 && e.button === 0 && !e.shiftKey ? { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now() } : null;
});
async function centreOn(cx, cy) {
  if (!state.phys) return;
  const rect = canvas.getBoundingClientRect();
  const x = ((cx - rect.left) / rect.width) * 2 - 1, y = 1 - ((cy - rect.top) / rect.height) * 2;
  const ray = rayAt(state.cam, x, y, rect.width / Math.max(1, rect.height));
  const phys = state.phys, graph = state.graph;
  const { beads, gates } = await phys.read();
  if (phys !== state.phys) return;
  const px = 2 * Math.tan(0.4) / Math.max(1, rect.height);
  const hit = pickAt(graph, beads, gates, ray, {
    noodleR: sizes.noodleR, gateScale: sizes.gateScale, scale: (g) => state.gScale?.[g] ?? 1, slop: 10, pxAt: (t) => t * px,
  });
  if (!hit) return;
  // The angle and distance are kept: the view slides until the entity is
  // in the middle, and orbiting then turns round it.
  state.camGo = { from: [...state.cam.target], to: hit.point, t: 0 };
  state.lastPick = hit;
}
function stepCamGo(dt) {
  const g = state.camGo;
  if (!g) return;
  g.t = Math.min(1, g.t + dt / CENTRE_S);
  const k = g.t * g.t * (3 - 2 * g.t);
  state.cam.target = g.from.map((v, i) => v + (g.to[i] - v) * k);
  if (g.t >= 1) state.camGo = null;
}
canvas.addEventListener("pointermove", (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  if (tap && (pointers.size > 1 || Math.hypot(e.clientX - tap.x, e.clientY - tap.y) >= TAP_PX)) tap = null;
  const cam = state.cam;
  state.camGo = null;   // a camera gesture takes over from an easing centre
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
const lift = (e) => {
  pointers.delete(e.pointerId);
  if (e.type === "pointerup" && tap && tap.id === e.pointerId && performance.now() - tap.t < TAP_MS
    && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) < TAP_PX) centreOn(e.clientX, e.clientY).catch(() => {});
  tap = null;
};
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
// The boards on offer, as the panel's list: [{ text, value }]. A list
// blade has no groups, so where a board comes from is in its text.
async function boardOptions() {
  const out = [];
  const group = (label, items) => { for (const [value, text] of items) out.push({ text: label ? `${text} · ${label}` : text, value }); };
  try {
    await openSaves();
    group("browser", listSaves().map(e => [`browser:${e.name}`, e.name]));
  } catch (e) { console.warn("graph3d: browser saves unavailable:", e); }
  const list = async (url) => { try { const r = await fetch(url); return r.ok ? await r.json() : []; } catch { return []; } };
  group("", (await list("saves/index.json")).map(n => [`bundled:${n}`, n.replace(/\.npz$/, "")]));
  group("presentation", (await list("presentations/index.json")).map(n => [`pres:${n}`, n]));
  return out;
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
  editorPanel.boardLoaded(board);   // the board's audio record over the dials, as the editor does
  if (state.audio) { state.audio.setDials(soundDials()); state.audio.attach(state.sim, state.fast, Math.max(1, state.rate)); }
  rebuildView();
  state.name = name;
  state.acc = 0;
  setPlaying(false);
  frame();
}

function rebuildView() {
  state.ren?.destroy(); state.phys?.destroy();
  state.splices = new Map();
  state.graph = buildGraph(state.sim);
  // Every run's ring big enough for its chain's reservation, so a resize
  // never needs a bigger one (resizeFast() refuses then): a FastSim takes
  // its ring sizes from the Sim, so it is recompiled if any grew.
  const g0 = state.graph;
  if (presizeRings(state.sim, (run) => g0.chains[g0.runChain[run]].cap) && state.fast) {
    state.fast.writeTo(state.sim);
    compileFast();
    state.audio?.setFast(state.fast);
  }
  state.phys = new Physics(state.device, state.graph);
  Object.assign(state.phys.p, params);
  state.ren = new Renderer(state.device, state.context, state.format, state.phys);
  applyView();
  slewSizes(0);
  state.heat = new Float32Array(Math.max(4, state.graph.chains.length * 4));
  state.gScale = null; state.gHeat = null; state.cHeat = null; state.thick = null;
  state.flash = new Float32Array(Math.max(1, state.graph.chains.length));
  state.gateCol = new Float32Array(Math.max(1, state.graph.gates.length) * 4);
  state.status = new StatusColours(state.graph, state.sim.board);
  newRewriter();
}

// --- tension, measured on the GPU for the rewriter -------------------------------------
// Physics.tension() measures every run's stretch after the frame's physics
// and copies it out; readTension() maps it once submitted. At most `reads`
// times a second (Rewriting), and only while something wants it: the
// tension rules, or the rewrite debug colours. One float a run comes back.
// The reading is stamped with the frame it was taken on: a run is judged
// only on a reading taken after its last splice ended (Rewriter.want()).
function wantTension(now) {
  return (rwOpts.tension || view.rewriteDebug) && now - (state.tensionAt || 0) >= 1000 / Math.max(0.1, rwOpts.reads);
}
function takeTension(now) {
  state.tensionAt = now;
  const phys = state.phys, rw = state.rw;
  phys.readTension().then((t) => { if (phys === state.phys && rw === state.rw) rw.setTension(t, now); }).catch(() => {});
}

// --- activity sizes -----------------------------------------------------------------------
// How recently each gate fired and each run moved, as exp(-age / tau) in
// ticks, smoothed over activityTau seconds of real time (so a burst does
// not flicker the sizes); then a size between the cold and hot ones. A
// gate's reaches the physics (its ports and collision spheres move with
// its box); a noodle's is drawn only.
function activitySizes(dt) {
  const g = state.graph, f = state.fast, G = g.gates.length;
  if (!view.activity || !f) {
    if (state.gScale) { state.gScale = null; state.phys.setGateScales(new Float32Array(G).fill(1)); state.thick = null; state.thickOff = true; }
    return;
  }
  state.gHeat ||= new Float32Array(G); state.cHeat ||= new Float32Array(g.chains.length);
  state.gScale ||= new Float32Array(G).fill(1); state.thick ||= new Float32Array(Math.max(4, g.chains.length)).fill(1);
  const tauT = Math.max(1, view.activityTau * Math.max(1, state.rate)), k = 1 - Math.exp(-dt / Math.max(0.05, view.activityTau));
  const lo = view.activityCold, hi = view.activityHot, t = f.tick;
  for (let i = 0; i < G; i++) {
    state.gHeat[i] += (Math.exp(-(t - f.firedAt(i)) / tauT) - state.gHeat[i]) * k;
    state.gScale[i] = lo + (hi - lo) * state.gHeat[i];
  }
  g.chains.forEach((c, ci) => {
    const r = c.run >= 0 ? Math.exp(-(t - Math.max(f.lastPush[c.run], f.lastPop[c.run])) / tauT) : state.gHeat[g.ports[c.src].gate];
    state.cHeat[ci] += (r - state.cHeat[ci]) * k;
    state.thick[ci] = lo + (hi - lo) * state.cHeat[ci];
  });
  state.phys.setGateScales(state.gScale);
}

// --- slice 2: windows and rewrites ---------------------------------------------------
function newRewriter() {
  const g = state.graph;
  // A run may grow only into its chain's reserved bead slots.
  state.rw = new Rewriter(g, { ...rwOpts, capOf: (run) => g.chains[g.runChain[run]].cap });
  // Splices already under way stay off limits until they end.
  for (const sp of state.splices.values()) state.rw.busy(sp.run);
  state.rwLog = { grown: 0, shrunk: 0, refused: 0, last: "" };
}

// Rewrites, applied in place: each run resized on the fast tick's own
// arrays (resizeFast(): exact, entry ticks kept, no recompile) at once, and
// its noodle SPLICED to the new length over params.restEase seconds (see
// web/graph3d.md, "Splices"):
//
//   grow    new beads split the link from the last bead to the destination
//           port, on the GPU (Physics SPLICE), their links easing open from
//           rests that keep the pull the link had;
//   shrink  a tile at a time: the link into the last bead eases shut
//           (beginFuse(): the tick's length is one less at once, the bead
//           stays live), and when it has, the bead is merged into the one
//           before it (finishSplices(), endFuse()).
//
// A grow arriving while a shrink is still closing reopens that link
// instead (cancelFuse()). Only the chains touched are written to the GPU.
const FUSE_REST = 0.05;   // what a closing link eases to: never 0 (no direction)
function applyRewrites(changes) {
  const f = state.fast, sim = state.sim, g = state.graph, phys = state.phys;
  const recs = [], touched = [], runs = [];
  const tau = Math.max(0, phys.p.restEase || 0);
  for (const ch of changes) {
    const ci = g.runChain[ch.run], c = g.chains[ci];
    const from = c.L;
    const refuse = () => { state.rwLog.refused++; };
    if (!c.rewritable || ch.L > c.cap || ch.L === from) { refuse(); continue; }
    // A shrink is one tile, and never while one is still closing.
    if (ch.L < from && (ch.L !== from - 1 || c.n !== c.L || from < 2)) { refuse(); continue; }
    if (!resizeFast(f, ch.run, ch.L)) { refuse(); continue; }
    if (ch.L > from) {
      let gain = ch.L - from;
      if (c.n === c.L + 1) {
        // Reopen the closing link: the bead it was taking is the tile back.
        cancelFuse(g, ci);
        const y = c.beadStart + c.n - 2;
        phys.setRamp(y, g.beadRest[y * 2 + 1]);
        gain--;
      }
      if (gain > 0) {
        const n0 = c.n;
        setLength(g, ci, c.L + gain);
        const to = g.beadNext[c.beadStart + c.n - 1];
        for (let k = n0; k < c.n; k++) recs.push({ bead: c.beadStart + k, from: c.beadStart + n0 - 1, to, j: k - n0, n: c.n - n0 });
      }
      state.splices.set(ci, { run: ch.run, fuse: false, t1: phys.time + tau });
      state.flash[ci] = 1;
      state.rwLog.grown++;
    } else {
      beginFuse(g, ci);
      phys.setRamp(c.beadStart + c.n - 2, FUSE_REST);
      state.splices.set(ci, { run: ch.run, fuse: true, t1: phys.time + tau });
      state.flash[ci] = -1;
      state.rwLog.shrunk++;
    }
    state.rw.busy(ch.run);
    touched.push(ci); runs.push(ch.run);
    state.rwLog.last = `${ch.why}: run ${ch.run} ${from} -> ${ch.L}`;
  }
  if (!touched.length) return;
  state.audio?.rewritten(sim, f, runs);
  phys.relinked(recs, touched);
  state.ren.relinked(touched);
}

// Splices whose time is up: a shrink's last bead merged into the one
// before it (on the GPU, keeping the pull of its link to the port), and
// the run handed back to the rewriter, to be judged on later readings.
// Before the frame's physics step, which runs the merges.
function finishSplices(now) {
  if (!state.splices?.size) return;
  const g = state.graph, phys = state.phys, recs = [], touched = [];
  for (const [ci, sp] of state.splices) {
    if (phys.time < sp.t1) continue;
    state.splices.delete(ci);
    const c = g.chains[ci];
    if (sp.fuse && c.n === c.L + 1) {
      const z = c.beadStart + c.n - 1, y = z - 1;
      endFuse(g, ci);
      recs.push({ merge: true, z, y, to: g.beadNext[y] });
      touched.push(ci);
      state.rwLog.merged = (state.rwLog.merged || 0) + 1;
    }
    state.rw?.settled(sp.run, now);
  }
  if (!touched.length) return;
  phys.relinked(recs, touched);
  state.ren.relinked(touched);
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
  state.audio?.attach(sim, state.fast, Math.max(1, state.rate));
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
  const sim = state.sim, g = state.graph;
  // Rings sized for the reservations (see rebuildView()), when the graph
  // in hand is this board's: a Reset keeps it.
  if (g && g.runChain.length === sim.order.length) presizeRings(sim, (run) => g.chains[g.runChain[run]].cap);
  applyTruth();
  state.fast = FastSim.supports(sim) ? new FastSim(sim) : null;
}

// --- per frame ------------------------------------------------------------------------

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
  const alpha = state.playing && state.rate > 0 ? state.acc : 0;
  const t = (f ? f.tick : sim.tick) + alpha;
  let t0 = performance.now();
  if (f) {
    // The editor's colours (status.js), or the 3D view's own look.
    state.status.fill(f, t, state.rate, editorPrefs, state.gateCol, state.heat, !view.editorColours);
  } else {
    // A board the fast tick cannot run: type colours and grey noodles.
    g.gates.forEach((G, i) => state.gateCol.set([...G.colour, 0], i * 4));
    for (let ci = 0; ci < g.chains.length; ci++) state.heat.set([0.42, 0.44, 0.48], ci * 4);
  }
  for (let ci = 0; ci < g.chains.length; ci++) state.heat[ci * 4 + 3] = state.flash[ci];
  if (view.rewriteDebug && f && state.rw) rewriteColours(f);
  t0 = lap("colours", t0);
  const n = fillTokens(f || sim, g, alpha, ren.tokenData);
  t0 = lap("tokens", t0);
  const thick = state.thick || (state.thickOff ? new Float32Array(Math.max(4, g.chains.length)).fill(1) : null);
  state.thickOff = false;
  ren.upload(state.heat, state.gateCol, n, thick);
  lap("upload", t0);
  return n;
}

// View > rewrite debug: each noodle in the colour of what the rewriter
// makes of it (Rewriter.status(); the legend is the checkbox's
// explanation), no flash. Counts for the readout.
const RW_COLOURS = [
  [0.32, 0.33, 0.36],   // none: not rewritable, or no reading yet
  [0.25, 0.8, 0.35],    // hold: between the set points
  [0.25, 0.6, 1.0],     // shrink: slack, waiting to shrink
  [1.0, 0.55, 0.12],    // grow: taut, waiting to grow
  [0.78, 0.35, 0.95],   // parks: slack, at a Parks floor
  [1.0, 0.86, 0.2],     // tokens: slack, held long by what it carries
  [0.6, 0.62, 0.78],    // min: slack, at the shortest a run may be
  [1.0, 0.18, 0.18],    // capped: taut, at its reservation
  [1.0, 1.0, 1.0],      // splicing: changing length now
];
const RW_NAMES = Object.keys(RW_STATUS);
function rewriteColours(f) {
  const g = state.graph, rw = state.rw, heat = state.heat;
  const n = state.rwCounts = new Int32Array(RW_COLOURS.length);
  for (let ci = 0; ci < g.chains.length; ci++) {
    const run = g.chains[ci].run;
    const k = run >= 0 ? rw.status(f, run, state.playing) : RW_STATUS.none;
    n[k]++;
    heat.set(RW_COLOURS[k], ci * 4); heat[ci * 4 + 3] = 0;
  }
}

// Leaving the page (back to the editor, in this same tab): stop drawing.
// A frame submitted while the page tears down raised "A valid external
// Instance reference no longer exists" as the navigation began.
addEventListener("pagehide", () => { state.gone = true; });
addEventListener("pageshow", (e) => { if (e.persisted && state.gone) { state.gone = false; requestAnimationFrame(loop); } });

function loop(now) {
  if (state.gone) return;
  requestAnimationFrame(loop);
  if (!state.ren) return;
  const dt = Math.min(0.1, state.lastFrame ? (now - state.lastFrame) / 1000 : 1 / 60);
  state.lastFrame = now;
  state.frames++;
  const dpr = Math.min(2, devicePixelRatio || 1);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), hgt = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }

  let t0 = performance.now();
  prof.loops++;
  const ticked = tickWindow(dt);
  state.ticks += ticked;
  t0 = lap("tick", t0);
  // Slice 2: the window closes on the fast tick (the rewrite needs its
  // arrays; a board the fast tick cannot run is never rewritten).
  if (ticked && state.fast && (rwOpts.parks || rwOpts.tension)) {
    const changes = state.rw.observe(state.fast);
    if (changes.length) applyRewrites(changes);
  }
  // Tension rewrites stream out of the queue at `rate` a second, in random
  // order, a few a frame -- ticking or paused: they follow the physics.
  if (state.fast && rwOpts.tension && state.rw.tense) {
    state.rwAcc = Math.min((state.rwAcc || 0) + dt * rwOpts.rate, Math.max(1, rwOpts.rate * 0.1));
    const n = Math.floor(state.rwAcc);
    if (n > 0) { state.rwAcc -= n; const ch = state.rw.drain(state.fast, n, { playing: state.playing }); if (ch.length) applyRewrites(ch); }
  } else state.rwAcc = 0;
  t0 = lap("rewrite", t0);
  if (state.audio) {
    state.audio.frame(Math.max(1, state.rate), state.playing);
    const st = state.audio.stats;
    const m = state.audio.meter;
    sound.info = `${state.audio.rec.cands.length} runs${m ? ` · ${m.active} sounding · peak ${m.peak.toFixed(2)}` : ""}\nretuned ${st.retunes}${st.reconfigs ? ` · reconfigured ${st.reconfigs}` : ""}`;
    if (now - (state.meterAt || 0) > 250) { state.meterAt = now; editorPanel.setMeter(m ? `voices ${m.voices}/${m.limit} · sounding ${m.active}\npeak ${m.peak.toFixed(2)} · lag ${Math.round(m.lagMs)} ms\n${sound.info}` : sound.info); }
  }
  // The spacing search's bucket room follows the busiest cell (Physics.checkSpacing()).
  if (params.repel > 0 && state.phys && now - (state.spacingAt || 0) > 1000) { state.spacingAt = now; state.phys.checkSpacing().catch(() => {}); }
  if (state.flash) { const k = Math.exp(-1.2 * dt); for (let i = 0; i < state.flash.length; i++) state.flash[i] *= k; }
  slewSizes(dt);
  stepCamGo(dt);
  t0 = lap("other", t0);
  // At most MAX_INFLIGHT frames in flight. Nothing else waits for the
  // GPU, so on a slow one (a phone, or SwiftShader in tests) frames would
  // queue faster than they ran, and anything reading back -- or the next
  // input -- would wait behind the whole backlog. Two, not one: with one,
  // a frame was encoded only once the GPU had reported the last one done,
  // so CPU and GPU never overlapped and the report's own delay came on
  // top. The tick goes on regardless.
  if (state.inflight >= MAX_INFLIGHT) { state.gpuDt = Math.min(1 / 30, state.gpuDt + dt); return; }
  activitySizes(Math.min(state.gpuDt + dt, 0.1));
  finishSplices(now);
  t0 = lap("sizes", t0);
  const nTok = heatAndTokens();
  t0 = performance.now();
  const enc = state.device.createCommandEncoder();
  const ts = gpuTimer.begin();
  state.phys.step(enc, state.gpuDt + dt, ts?.physics);
  if (view.crowding > 0) state.phys.occlusion(enc);
  const measured = wantTension(now) && state.phys.tension(enc);
  state.ren.orbitDist = state.cam.dist;
  state.gpuDt = 0;
  state.ren.draw(enc, drawTarget(w, hgt), w, hgt, orbit(state.cam, w / hgt), ts?.draw);
  gpuTimer.resolve(enc);
  state.device.queue.submit([enc.finish()]);
  gpuTimer.read();
  if (measured) takeTension(now);
  state.inflight++;
  state.gpuFrames++; state.gpuTotal = (state.gpuTotal || 0) + 1;
  state.device.queue.onSubmittedWorkDone().then(() => { state.inflight--; });
  lap("encode", t0);
  prof.frames++;

  if (now - state.statT > 500) {
    const s = (now - state.statT) / 1000;
    state.fps = state.gpuFrames / s; state.tps = state.ticks / s;
    state.frames = 0; state.gpuFrames = 0; state.ticks = 0; state.statT = now;
    const g = state.graph, tick = state.fast ? state.fast.tick : state.sim.tick;
    const live = g.beadLive.reduce((n, v) => n + v, 0), rw = state.rw, log = state.rwLog;
    const dl = rw?.last || [];
    $("stats").textContent =
      `${state.name}\n${g.gates.length} gates  ${g.chains.length} chains  ${live}/${g.nBeads} beads  ${g.nSprings} springs\n` +
      `tick ${tick}  ${Math.round(state.tps)} tps  ${nTok} tokens  ${state.fps.toFixed(0)} fps${state.fast ? "" : "  (Sim: no rewriting)"}\n` +
      `rewrites +${log.grown} -${log.shrunk}${log.refused ? ` (${log.refused} refused)` : ""}  (Parks ${rw.stats.grown}, taut ${rw.stats.tenseGrown}, slack ${rw.stats.shrunk}${rw.queue.length ? `, ${rw.queue.length} queued` : ""}${state.splices.size ? `, ${state.splices.size} splicing` : ""})\n` +
      (view.rewriteDebug && state.rwCounts ? `debug: ${RW_NAMES.map((k, i) => state.rwCounts[i] ? `${k} ${state.rwCounts[i]}` : "").filter(Boolean).join(", ")}\n` : "") +
      ((rwOpts.tension || view.rewriteDebug) && rw.tenseStats ? `tension p10 ${pct(rw.tenseStats.p10)}  median ${pct(rw.tenseStats.p50)}  p90 ${pct(rw.tenseStats.p90)}  (${rw.tenseStats.below} slack, ${rw.tenseStats.above} taut of ${rw.tenseStats.n})\n` : "") +
      `window ${rw.stats.windows}: ${dl.filter(d => d.full.length).length} artificial / ${dl.length} deadlocks` +
      (params.repel > 0 && state.phys.spacingPeak !== undefined ? `\nspacing: busiest cell ${state.phys.spacingPeak} gates, room ${state.phys.gSlots}${state.phys.spacingPeak > state.phys.gSlots ? " (OVERFLOW: pairs missed; shorten the range)" : ""}` : "") +
      (log.last ? `\nlast: ${log.last}` : "") + profLine(s);
  }
}

// The profiler's lines for the readout, then reset. `s`: seconds covered.
// Per animation frame: the tick, the rewriter and the rest run on every one;
// the GPU work only on frames drawn (a frame is skipped while two are in
// flight), and is shown per drawn frame.
function profLine(s) {
  const EVERY = new Set(["tick", "rewrite", "other"]);
  const ms = (k) => (prof.ms[k] || 0) / Math.max(1, EVERY.has(k) ? prof.loops : prof.frames);
  const keys = ["tick", "rewrite", "other", "sizes", "colours", "tokens", "upload", "encode"];
  const cpu = keys.reduce((a, k) => a + ms(k), 0);
  const ph = state.phys, sim = ph.simulated || 0;
  let out = `\nframe cpu ${cpu.toFixed(1)} ms: ` + keys.map(k => `${k} ${ms(k).toFixed(1)}`).join(", ");
  out += `\nphysics ${Math.round(100 * (sim - (prof.sim0 ?? sim)) / s)}% of real time`;
  out += prof.gpu.n ? `  gpu: physics ${(prof.gpu.physics / prof.gpu.n).toFixed(1)} ms, draw ${(prof.gpu.draw / prof.gpu.n).toFixed(1)} ms` : gpuTimer.on ? "" : "  (no GPU timestamps in this browser)";
  prof.ms = {}; prof.frames = 0; prof.loops = 0; prof.gpu = { physics: 0, draw: 0, n: 0 }; prof.sim0 = sim;
  return out;
}

// GPU timestamps for the physics pass and the draw pass ("timestamp-query",
// where the adapter offers it). One reading at a time: begin() hands out
// the passes' timestampWrites only while none is being read back.
const gpuTimer = {
  on: false, busy: false,
  init(device) {
    if (!device.features.has("timestamp-query")) return;
    this.on = true;
    this.set = device.createQuerySet({ type: "timestamp", count: 4 });
    this.res = device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.stage = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
  },
  begin() {
    if (!this.on || this.busy || !state.ui?.view?.stats) return (this.cur = null);
    return (this.cur = {
      physics: { querySet: this.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 },
      draw: { querySet: this.set, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
    });
  },
  resolve(enc) {
    if (!this.cur) return;
    enc.resolveQuerySet(this.set, 0, 4, this.res, 0);
    enc.copyBufferToBuffer(this.res, 0, this.stage, 0, 32);
  },
  read() {
    if (!this.cur) return;
    this.busy = true;
    const physicsRan = state.phys.lastSteps > 0;
    this.stage.mapAsync(GPUMapMode.READ).then(() => {
      const t = new BigInt64Array(this.stage.getMappedRange().slice(0));
      this.stage.unmap();
      const d = (a, b) => Number(t[b] - t[a]) / 1e6;
      if (t[3] > t[2]) {
        prof.gpu.draw += d(2, 3);
        prof.gpu.physics += physicsRan && t[1] > t[0] ? d(0, 1) : 0;
        prof.gpu.n++;
      }
    }).catch(() => {}).finally(() => { this.busy = false; });
  },
};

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
state.finishSplices = (now) => finishSplices(now);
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
  state.device = await adapter.requestDevice({ requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [] });
  gpuTimer.init(state.device);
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
  const options = await boardOptions();
  const want = new URLSearchParams(location.search).get("board");
  const opts = options.map(o => o.value);
  const choice = (want && opts.find(v => v.endsWith(`:${want}`) || v.endsWith(`:${want}.npz`))) || opts.find(v => v === "bundled:Default.npz") || opts[0];
  panel.setBoards(options, choice);
  if (choice) await loadChoice(choice);
  else msg("No boards to show. Open an .npz file.");
  requestAnimationFrame(loop);
}
start().catch((e) => { console.error(e); msg(`graph3d: ${e.message || e}`); });

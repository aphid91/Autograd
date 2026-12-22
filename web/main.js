// Wiring: the board, the camera, the phone shell (ui.js) and the Tweakpane
// panel. The shell and the panel only report intents; this file is the one
// place that applies them to the board -- the same split the desktop keeps
// between its panel and its orchestrator.
//
// Rendering is on demand while the simulation is paused: input calls
// redraw(), which coalesces into one frame. While it plays, each frame asks
// for the next, banks real time on the clock and spends it in whole ticks.

import { orientFor, sizeOrDefault, isButtonType, authoredSize } from "./orient.js";
import { clampSide } from "./button.js";
import { Board } from "./board.js";
import { Camera, attachGestures } from "./camera.js";
import { render, BASE_COLOURS } from "./render.js";
import { LayerPanel } from "./layerpanel.js";
import { SCALE_PRESETS, SCALE_NAMES, compileScale, parseLut, scaleTable, scaleHz, noteName } from "./scale.js";
import { BACKGROUND, byId, addLayer, removeLayer, renameLayer, setCurrent, isVisible, isActive,
         setForActive, layerStats, mix, parseCss, rgbCss, rgbToHsv, hueLock, liftValue, fadeLevel, isolate, tagLayers, resolveLayers, layerKey, mutedIds } from "./layers.js";
import { Shell } from "./ui.js";
import { Panel, STATUS_COLOUR_DEFAULTS } from "./panel.js";
import { ROUTE_NAMES, ROUTE_H_FIRST, ROUTE_V_FIRST, chooseRoute, planRun, routeWorks, turnTip } from "./planner.js";
import { originFor } from "./placer.js";
import { VALUE_CHOICES, hasValue, toolValue, toolWait } from "./tools.js";
import { copyStamp, makeStamp, mirrored, noteTouches, reversedGate, rotated, shiftNote, stampCells, subset } from "./stamp.js";
import { emitMask, emitsWith, stampGhost } from "./ghost.js";
import { traceRun } from "./segtrace.js";
import { TUNE, setTune } from "./tune.js";
import { GLBoard } from "./glboard.js";
import { Sim, Clock, RATE_MIN, RATE_MAX } from "./sim.js";
import { History } from "./history.js";
import { icon } from "./icons.js";
import { DEFAULT, naturalOrder, tableValues, finalValues } from "./indexer.js";
import { END_OF_STREAM } from "./hack.js";
import { isAscii, nameOf } from "./ascii.js";
import { openAssembler, isAssemblerOpen } from "./assembler.js";
import { openCompiler, isCompilerOpen } from "./compiler/editor.js";
import { toast } from "./toast.js";
import { cleanDie } from "./dieparams.js";
import { cleanLight, lightMB } from "./lightparams.js";
import { entrySize, typeByName } from "./stamp.js";
import { Screen, pixelTiles } from "./pixel.js";
import { itemPoints } from "./flow.js";
import { installWebTypes } from "./webtypes.js";
import { KEY_QUEUE_MAX } from "./keyboard.js";
import { BUTTON_MODE_NAMES, BUTTON_DEFAULT_VALUE, nextMode } from "./button.js";
import { KeyCapture } from "./keycapture.js";
import { cropBox, evenDim, fitBox, frameBox, frameCount, viewBox } from "./video-params.js";
import { cleanScript, Replay, InputCursor, applyInput, inputsOf, scriptSummary, CAM_SAMPLE_MS } from "./script.js";
import { presentationName, editName, startPresentation, fetchPresentation, presentationRecord, safeName } from "./present.js";
import * as P from "./prof.js";
import { applyDelta, exportFull, boardMessage } from "./simhost.js";
import { Accumulator } from "./blur.js";
import { gridSpacing, gridSampleTimes, lerpCam, camMoved } from "./mblur.js";
import { freezePersist, unfreezePersist, persistEnabled } from "./persist.js";
import { presetNames, readPresets, putPreset, deletePreset, presetFile, parsePresetFile } from "./audiopresets.js";
import { readDiePresets, putDiePreset, deleteDiePreset, diePresetFile, parseDiePresetFile,
         allDiePresets, allDiePresetNames, builtinDiePresetNames, isBuiltinDiePreset } from "./diepresets.js";
import { readViewPresets, putViewPreset, deleteViewPreset, viewPresetFile, parseViewPresetFile,
         allViewPresets, allViewPresetNames, builtinViewPresetNames, isBuiltinViewPreset } from "./viewpresets.js";
import { BUILTIN_VIEW_PRESETS } from "./viewpresets-builtin.js";
import { writeZip } from "./npz.js";
import { spaceWeights, spaceKey, fringeOf } from "./space.js";
import { noteAt, gripAt, isText, newRect, MIN_W, MIN_H } from "./notes.js";
import { Claims, followChain, offsets, layCopies, isZero, rotateVec, flipVec, moreCount, lessCount } from "./vector.js";
import { deleteSave, getSave, listSaves, openSaves, putSave, storageInfo } from "./saves.js";
import { bakeKey, audioRecord, eligibleRuns, BAKE_DEFAULT_SECONDS, BAKE_MAX_SECONDS } from "./audio-params.js";
import { loadWasm } from "./wasmsim.js";

const DEFAULT_SAVE = "Default.npz";

const canvas = document.getElementById("board");
const ctx = canvas.getContext("2d", { alpha: false });
const fileInput = document.getElementById("save-file");

const cam = new Camera();
let T = null;
let board = null;
let dpr = 1;
let shell = null;
let panel = null;
let layerPanel = null;
let view = {};
let statusColours = { ...STATUS_COLOUR_DEFAULTS };   // View > status colours
let inspectRow = -1;   // a row, not a description: re-read it every time
// The simulation of the loaded board, and the clock that paces it. A new
// Sim per board, as a fresh desktop session per load: segment ids come from
// an allocator that outlives rebuilds, and the tick visits runs by id.
let sim = null;
const clock = new Clock();

// The belt run being planned, or null. Plain data; planner.js turns it into
// cells against the live board on every redraw, so the ghost can never show
// a plan computed against a board that has since changed.
//   start, end   cells; the end starts ON the start
//   route        H-first or V-first (persisted on the tool slot). The planner
//                still knows the staircase line; the phone does not offer it
//   tipTurn      the last belt's turn off the travel direction: 0/1/3
//   singleDir    a one-cell run's facing; `defaultDir` is what it resets to
//   over         the row of the placed belt the run starts on, or 0. That
//                belt is turned to follow the run when it is built, rather
//                than blocking it
//   v0           the vector when the run began (vectored), or null. The
//                copies' STARTS stay at k * v0 whatever the vector does
//                after; their ENDS follow the current vector
let run = null;
// During a one-finger drag, what it is moving:
//   { cell0, world0 }         a run's tip
//   { p0, world0 }            a placement ghost
//   { sel: true, p0, world0 } the selection
//   { box: world0 }           a box selection being dragged out
let grab = null;
let boxRect = null;    // the box being dragged out, in cells, for drawing
const ROUTES = [ROUTE_H_FIRST, ROUTE_V_FIRST];
const ROUTE_ICONS = { [ROUTE_H_FIRST]: "routeHV", [ROUTE_V_FIRST]: "routeVH" };

// A machine, raw belt or stamp being placed, or null: the ghost's centre as
// a continuous world point. Everything else -- type, facing, flip, number,
// the stamp's shape -- is read from the held tool on every redraw, so
// turning the tool turns the ghost with no second copy to keep in step.
let place = null;
// A tap within TUNE.tapMarginPx (20 by default) of a ghost counts as on it.

// The SELECTION: entities lifted off the board, held as a stamp at a pose,
// or null. Selecting an entity deletes it from the board and adds it here;
// deselecting places it back, wherever the selection now is. Its pose is a
// continuous centre point, like a placement ghost, so turning the selection
// four times comes back exactly where it started.
//   { stamp, px, py }
let sel = null;

// Undo, redo and the checkpoint (history.js). A state is a board snapshot,
// and only STABLE states are recorded: nothing lifted. A selection is a
// change in progress -- its entities are off the board -- so lifting,
// moving and putting down is one step, committed when the selection ends,
// and Undo while something is lifted throws that change away. `committed`
// is the board revision the history's current state was taken at; any
// other revision with nothing lifted is a new step.
const history = new History();
let committed = -1;

// THE VECTOR (vector.js). While `on`, what is built repeats at k * v for
// k = 0 .. count-1, each copy laid in sequence and dropped if it does not fit.
//   picking   null, or which picker is open: "build" (tap Build while in
//             Build) or "select" (the selection's Vector swatch)
//   v         the offset, in cells. Starts at (0, 0): no copies
//   anchor    the cell the picker's highlights start from -- wherever the
//             first drag after opening the picker began
//   sv        the selection picker's own offset, so picking one never
//             disturbs the building vector
let vec = { on: false, picking: null, v: [0, 0], count: 2, anchor: null, sv: [0, 0] };

// The offset the open picker edits.
const pickV = () => (vec.picking === "select" ? vec.sv : vec.v);
function setPickV(v) { if (vec.picking === "select") vec.sv = v; else vec.v = v; }

// Presentation mode (present.js): `#b=<name>` in the URL. Decided once, at
// load; a change of hash reloads the page.
// The editor's own preview (Presentation > Preview) sets it too, in the
// page, and clears it on the way back (enterPreview()).
let presenting = presentationName();
let presenter = null;
// A presentation's solo (soloLayer(), below): { board, id, current, active: Map(id -> bool) }.
let presentSolo = null;

// A handle for the console and for headless tests. Not an API.
const debug = window.gates = {
  cam, redraw, renderMs: 0,
  get board() { return board; },
  get sim() { return sim; },
  clock,
  get shell() { return shell; },
  get panel() { return panel; },
  get inspectRow() { return inspectRow; },
  get run() { return run; },
  get place() { return place; },
  get force() { return forceOn; },
  audioCells: () => audioCells(),
  get sel() { return sel; },
  selEntries: () => (sel ? selAbs() : []),
  lift: (rows) => { lift(rows); redraw(); },
  dropAll: () => { dropAll(); redraw(); },
  get soundSel() { return soundSel; },
  get audio() { return audio; },
  get presenter() { return presenter; },
  get follow() { return follow; },
  scriptRecordStart: () => scriptRecordStart(),
  scriptRecordStop: () => scriptRecordStop(),
  presentAction: (k) => presentAction(k),
  captureViewState: () => captureViewState(),
  placement: () => currentPlacement(),
  plan: () => currentPlan(),
  prof: P.prof,
  setProfiling: (on, gpuSync) => setProfiling(on, gpuSync),
  profText: () => P.formatReport(P.prof.last),
  get worker() { return W; },
  get glBoard() { return glScreen; },
  get dieShot() { return dieShot; },
  get light() { return LT; },
  get mic() { return MIC; },
  get space() { return currentSpace(); },
  exportDie: () => exportDie(),
  setWorker: (on) => { workerWanted = on; redraw(); },
  setFast: (on) => { fastWanted = on; redraw(); },
  setWasm: (on) => { wasmWanted = on; redraw(); },
  get mblur() { return MB; },
  videoBlur: () => videoBlur(),
  drawVideoFrame: (...a) => drawVideoFrame(...a),
};

// --- the pixel overlay --------------------------------------------------------
//
// View > pixel overlay above 0 hands the sim the Screen, and each Pixel's
// fire records its colour on it (pixel.js); at 0 the sim has none and a
// fire records nothing. Switching on starts blank, as does every edit and
// Reset (the sim clears it on a rebuild).
const screen = new Screen();
function syncScreen() {
  if (!sim) return;
  const on = view.pixelAlpha > 0;
  if (on && sim.screen !== screen) { screen.clear(); sim.screen = screen; }
  else if (!on && sim.screen) { sim.screen = null; screen.clear(); }
}

// --- audio -------------------------------------------------------------------
//
// Off by default and loaded on demand: with it off, audio.js and the worklet
// are never fetched and the tick's only cost is Sim.audio's null check.
let audio = null;          // the running engine (audio.js startAudio), or null
let audioStarting = false;
let audioCtx = null;       // its context, from the tap that switched it on
let soundWanted = false;   // the sound button's state (top-left of the board)
// The player's choice, kept across sessions; on until they turn it off.
const SOUND_KEY = "gates.web.sound.v1";
function soundStored() {
  try { return localStorage.getItem(SOUND_KEY) !== "off"; } catch { return true; }
}
function storeSound(on) {
  try { localStorage.setItem(SOUND_KEY, on ? "on" : "off"); } catch { /* not kept */ }
}
// A browser starts audio only from a gesture, so a launch with sound on
// shows the button on and starts it on the first tap or key anywhere --
// pointerup / touchend / keydown, the events that count as activation on
// a touch screen. A context made before then would only be suspended.
// Until it runs, each gesture tries again (a resume can be refused).
function armSound() {
  const evs = ["pointerup", "touchend", "keydown"];
  const go = (e) => {
    if (!soundWanted) return done();
    if (e.target?.closest?.("#sound-btn")) return;   // the button's own click decides
    if (!audio && !audioStarting) setAudio(true);
    else audioCtx?.resume?.();
    if (audioCtx?.state === "running") done();
  };
  const done = () => { for (const ev of evs) document.removeEventListener(ev, go, true); };
  for (const ev of evs) document.addEventListener(ev, go, true);
}
// The sound button: a speaker, crossed out while sound is off.
function setSoundBtn(on) {
  const b = document.getElementById("sound-btn");
  if (!b) return;
  b.innerHTML = icon(on ? "soundOn" : "soundOff");
  b.setAttribute("aria-pressed", String(on));
  b.title = on ? "Sound on (tap for off)" : "Sound off (tap for on)";
}
function setAudio(on) {
  soundWanted = on;
  setSoundBtn(on);
  if (!on) {
    bakedPlay = null;
    if (audio) { audio.close(); audio = null; }
    audioCtx = null;
    panel.setAudioMeter("off");
    return;
  }
  if (audio || audioStarting) return;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx || !window.AudioWorkletNode) { soundWanted = false; setSoundBtn(false); panel.setAudioMeter("no Web Audio here"); return; }
  // Made and resumed here, inside the tap: iOS will not start a context
  // created after an await.
  const ctx = audioCtx = new Ctx({ latencyHint: "interactive" });
  ctx.resume();
  audioStarting = true;
  panel.setAudioMeter("starting…");
  import("./audio.js")
    .then(m => m.startAudio(ctx, { ...panel.audio }, sim, (mm) => {
      if (!audio) return;
      if (mm.type === "error") { console.warn("audio:", mm.message); return; }   // the worklet recovered; say so in the console
      panel.setAudioMeter(meterText(mm));
    }))
    .then(a => {
      audioStarting = false;
      if (!soundWanted) { a.close(); return; }   // switched off while starting
      audio = a;
      a.rec.setSelection(audioCells());
      a.rec.setSpace(currentSpace());
      redraw();
    })
    .catch(e => {
      audioStarting = false;
      ctx.close().catch(() => {});
      soundWanted = false;
      setSoundBtn(false);
      panel.setAudioMeter(`failed: ${e.message}`);
    });
}
function meterText(m) {
  const db = m.peak > 0 ? (20 * Math.log10(m.peak)).toFixed(1) : "-inf";
  return `voices ${m.voices} / ${m.limit}` + (m.refused ? `  (${m.refused} refused)` : "") + "\n" +
    (m.beltsMuted ? `belts muted (gain 0): no voices\n` : `runs active ${m.active} of ${m.candidates}\n`) +
    `peak ${m.peak.toFixed(2)} (${db} dB)` + (m.clipped ? `  clipped ${m.clipped}` : "") + "\n" +
    `lag ${Math.round(m.lagMs)} ms · speed ${m.speed.toFixed(2)}` +
    (m.underruns || m.skips ? `\nran dry ${m.underruns || 0} · skipped ${m.skips || 0}` : "") +
    (bakedPlay ? "  (baked)" : "") + "\n" + bakeStatus() +
    (audioNote && performance.now() < audioNote.until ? `\n${audioNote.text}` : "") +
    (audio?.rec.selInfo ? `\n${MIC.heard && panel.audio.micOn ? "in earshot of the microphone" : panel.audio.camAudio ? "in earshot of the screen" : soundSel?.region ? "in earshot of the region" : soundSel ? "sound selection" : "unmuted layers"}: ` +
      `${audio.rec.selInfo.runs} runs, ${audio.rec.selInfo.gates} gates` : "");
}

// --- audio settings in the save ------------------------------------------------
//
// Every save carries the dials and the bake dialog's seconds and rate
// (board.audio; audio-params.js has the format). Loading a save that has
// them applies them; one without leaves the dials as they are. Either way
// board.audio is then the dials in front of the player, so the next save
// writes them. A dial change is a change for the autosaves, like a label
// edit, but it does not restart the simulation and is not an undo step.
let bakeOpts = null;        // { seconds, rate } last used in the Bake dialog
let audioNote = null;       // { text, until }: a line for the meter
function loadAudioSettings() {
  const saved = board.audio;
  if (saved) {
    panel.applyAudio(saved.dials);
    if (saved.bake) bakeOpts = saved.bake;
    if (audio) audio.setParams({ ...panel.audio });
    audioNote = { text: "audio settings loaded from this save", until: performance.now() + 6000 };
    if (!audio) panel.setAudioMeter(`off\n${audioNote.text}`);
  } else if (!audio) panel.setAudioMeter("off");
  board.audio = audioRecord(panel.audio, bakeOpts);
}
// The dials (or the bake options) moved: the board's record follows, and
// the autosaves will write it.
function touchAudio() {
  if (!board) return;
  board.audio = audioRecord(panel.audio, bakeOpts);
  board.audioRev++;
  edited = true;
  prepareSave();
}

// Audio presets (audiopresets.js): the dials and bake options under a name,
// in this browser or a .json file, to carry a sound between saves. Loading
// one is a dial change like any other -- it lands in the board's own audio
// record and wakes the autosaves -- and sets every dial, not just the ones
// it differs in.
const presetStore = () => (persistEnabled() ? localStorage : null);
function refreshPresets(selected) {
  const st = presetStore();
  panel.setAudioPresets(st ? presetNames(st) : [], selected);
}
function applyPreset(record) {
  panel.applyAudio(record.dials);
  if (record.bake) bakeOpts = record.bake;
  if (audio) audio.setParams({ ...panel.audio });
  touchAudio();
  redraw();
}
const presetActions = {
  onSavePreset: (name) => {
    const st = presetStore();
    if (!st) return;
    if (!name) { alert("Give the preset a name first."); return; }
    if (name in readPresets(st) && !confirm(`Replace the preset "${name}"?`)) return;
    try { refreshPresets(putPreset(st, name, panel.audio, bakeOpts)); toast(`Saved audio preset "${name}".`); }
    catch (err) { alert(`Could not save the preset: ${err.message}`); }
  },
  onLoadPreset: (name) => {
    const st = presetStore();
    const r = st && readPresets(st)[name];
    if (!r) { refreshPresets(); return; }
    applyPreset(r);
    toast(`Loaded audio preset "${name}".`);
  },
  onDeletePreset: (name) => {
    const st = presetStore();
    if (!st || !confirm(`Delete the audio preset "${name}"?`)) return;
    deletePreset(st, name);
    refreshPresets();
  },
  onExportPreset: (name) => {
    const st = presetStore();
    const r = st && readPresets(st)[name];
    if (!r) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([presetFile(name, r)], { type: "application/json" }));
    a.download = `${name.replace(/[^\w.-]+/g, "_")}.audio.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },
  // An imported preset is applied at once and kept in the list under its
  // own name (asking before replacing one of that name).
  onImportPreset: () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      let got;
      try { got = parsePresetFile(await f.text(), f.name.replace(/(\.audio)?\.json$/i, "")); }
      catch (err) { alert(`Could not import "${f.name}": ${err.message}`); return; }
      applyPreset(got.record);
      const st = presetStore();
      if (st && (!(got.name in readPresets(st)) || confirm(`Replace the preset "${got.name}" with the imported one?`))) {
        try { putPreset(st, got.name, got.record.dials, got.record.bake); } catch (err) { alert(`Could not keep the preset: ${err.message}`); }
      }
      refreshPresets(got.name);
      toast(`Imported audio preset "${got.name}".`);
    };
    input.click();
  },
};

// Die shot presets (diepresets.js): every View > die shot dial but the
// switch, under a name; the processes in dieparams.js are built in. Loading
// one sets every dial (a record is complete), through the panel's
// applyView like any view change.
const diePresetStore = () => (persistEnabled() ? localStorage : null);
function refreshDiePresets(selected) {
  panel.setDiePresets(allDiePresetNames(diePresetStore()), selected, builtinDiePresetNames());
}
const diePresetActions = {
  onSaveDiePreset: (name) => {
    const st = diePresetStore();
    if (!st) return;
    if (!name) { alert("Give the preset a name first."); return; }
    if (isBuiltinDiePreset(name)) { alert(`"${name}" is a built-in preset; save under another name.`); return; }
    if (name in readDiePresets(st) && !confirm(`Replace the die shot preset "${name}"?`)) return;
    try { refreshDiePresets(putDiePreset(st, name, panel.view)); toast(`Saved die shot preset "${name}".`); }
    catch (err) { alert(`Could not save the preset: ${err.message}`); }
  },
  onLoadDiePreset: (name) => {
    const r = allDiePresets(diePresetStore())[name];
    if (!r) { refreshDiePresets(); return; }
    panel.applyView({ view: r });
    toast(`Loaded die shot preset "${name}".`);
  },
  onDeleteDiePreset: (name) => {
    const st = diePresetStore();
    if (isBuiltinDiePreset(name)) { toast(`"${name}" is built in and can't be deleted.`); return; }
    if (!st || !confirm(`Delete the die shot preset "${name}"?`)) return;
    deleteDiePreset(st, name);
    refreshDiePresets();
  },
  onExportDiePreset: (name) => {
    const r = allDiePresets(diePresetStore())[name];
    if (!r) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([diePresetFile(name, r)], { type: "application/json" }));
    a.download = `${name.replace(/[^\w.-]+/g, "_")}.die.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },
  // Applied at once and kept in the list under its own name, as the other
  // presets' imports are.
  onImportDiePreset: () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      let got;
      try { got = parseDiePresetFile(await f.text(), f.name.replace(/(\.die)?\.json$/i, "")); }
      catch (err) { alert(`Could not import "${f.name}": ${err.message}`); return; }
      panel.applyView({ view: got.record });
      if (isBuiltinDiePreset(got.name)) got.name = `${got.name} (imported)`;
      const st = diePresetStore();
      if (st && (!(got.name in readDiePresets(st)) || confirm(`Replace the die shot preset "${got.name}" with the imported one?`))) {
        try { putDiePreset(st, got.name, got.record); } catch (err) { alert(`Could not keep the preset: ${err.message}`); }
      }
      refreshDiePresets(got.name);
      toast(`Imported die shot preset "${got.name}".`);
    };
    input.click();
  },
};

// View presets (viewpresets.js): everything a presentation view holds -- the
// panel's View, status colours and Dev dials, each layer's view and the
// labels' switch -- under a name, in this browser or a .json file. Loading
// one sets the view in front of the player (applyViewState(), layers matched
// by id), from where Set standard / detail view captures it. The bundled
// ones (viewpresets-builtin.js: Base, Sisyphus, Pale) are always listed
// first and cannot be overwritten or deleted.
const viewPresetStore = () => (persistEnabled() ? localStorage : null);
function refreshViewPresets(selected) {
  panel.setViewPresets(allViewPresetNames(viewPresetStore()), selected, builtinViewPresetNames());
}
function applyViewPreset(record) {
  applyViewState(record);
  redraw();
}
const viewPresetActions = {
  onSaveViewPreset: (name) => {
    const st = viewPresetStore();
    if (!st || !board) return;
    if (!name) { alert("Give the preset a name first."); return; }
    if (isBuiltinViewPreset(name)) { alert(`"${name}" is a built-in preset; save under another name.`); return; }
    if (name in readViewPresets(st) && !confirm(`Replace the view preset "${name}"?`)) return;
    try { refreshViewPresets(putViewPreset(st, name, captureViewState())); toast(`Saved view preset "${name}".`); }
    catch (err) { alert(`Could not save the preset: ${err.message}`); }
  },
  onLoadViewPreset: (name) => {
    const r = allViewPresets(viewPresetStore())[name];
    if (!r) { refreshViewPresets(); return; }
    applyViewPreset(r);
    toast(`Loaded view preset "${name}".`);
  },
  onDeleteViewPreset: (name) => {
    const st = viewPresetStore();
    if (isBuiltinViewPreset(name)) { toast(`"${name}" is built in and can't be deleted.`); return; }
    if (!st || !confirm(`Delete the view preset "${name}"?`)) return;
    deleteViewPreset(st, name);
    refreshViewPresets();
  },
  onExportViewPreset: (name) => {
    const r = allViewPresets(viewPresetStore())[name];
    if (!r) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([viewPresetFile(name, r)], { type: "application/json" }));
    a.download = `${name.replace(/[^\w.-]+/g, "_")}.view.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  },
  // Applied at once and kept in the list under its own name, as an audio
  // preset's import is.
  onImportViewPreset: () => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".json,application/json";
    input.onchange = async () => {
      const f = input.files?.[0];
      if (!f) return;
      let got;
      try { got = parseViewPresetFile(await f.text(), f.name.replace(/(\.view)?\.json$/i, "")); }
      catch (err) { alert(`Could not import "${f.name}": ${err.message}`); return; }
      applyViewPreset(got.record);
      // A file named like a built-in is kept beside it, never over it.
      if (isBuiltinViewPreset(got.name)) got.name = `${got.name} (imported)`;
      const st = viewPresetStore();
      if (st && (!(got.name in readViewPresets(st)) || confirm(`Replace the view preset "${got.name}" with the imported one?`))) {
        try { putViewPreset(st, got.name, got.record); } catch (err) { alert(`Could not keep the preset: ${err.message}`); }
      }
      refreshViewPresets(got.name);
      toast(`Imported view preset "${got.name}".`);
    };
    input.click();
  },
};

// --- video export ---------------------------------------------------------------
//
// Video (panel) renders a stretch of the simulation offline into an MP4
// (video.js, after Fluoddity's recorder). It starts from the current tick,
// on a copy of the sim, so the live board is not touched -- it is paused
// while the render runs, and any edit stops it, keeping what was encoded.
// With sound on, the same ticks are baked into its audio track.
//
// The camera moves from where it is when Record is pressed to the end state
// captured by "Select end camera state" (if any), over the lerp window.
let endCam = null;          // { cx, cy, zoom, w, h }, or null: a still camera
let videoOpen = false;      // the Video folder is open: show the frame on the board
let recording = null;       // { cancel } while a video renders
const camState = () => ({ cx: cam.cx, cy: cam.cy, zoom: cam.zoom, w: cam.w, h: cam.h });

// What the video frame covers, for the preview: the crop box now, and the
// end camera's (dashed), in the video's aspect. Shown while the Video folder
// is open, **even with the pane collapsed**: collapsing the pane is how the
// player gets it out of the way to frame the shot. (Audio's camera box, by
// contrast, does hide with the pane.)
function videoBoxes() {
  if (!videoOpen) return null;
  const v = panel.video, aspect = v.width / v.height;
  const boxes = [{ ...cropBox(camState(), aspect), dashed: false }];
  if (endCam) boxes.push({ ...cropBox(endCam, aspect), dashed: true });
  return boxes;
}

// One video frame: the board as View draws it, never the editing marks.
// Layers too, as the board shows them: the view taken when Record was
// pressed (`recLayers`), since the copy shares the live board's grid, table
// and lists and an edit stops the recording anyway.
let recLayers = null;
let videoRate = null;    // a script's rate at the frame being drawn, or null: the video's ticks/s
function drawVideoFrame(ctx, s, vcam, alpha, extra = {}) {
  const rate = videoRate ?? panel.video.tps;
  const plain = litPlain(), light = extra.part ? undefined : videoLight(s, vcam, alpha, rate);
  render(ctx, s.board, vcam, 1, {
    ...view, ...lightLook(lightReady()), light, sim: s, alpha, ghosts: [],
    // The afterglow at the video's own time.
    ...layerOpts(recLayers, view.gateStatus && !plain ? gateStatus(s, s.tick + alpha, rate) : null,
                 view.beltStatus && !plain ? beltStatus(s, s.tick + alpha, rate) : null, true,
                 { s, at: s.tick + alpha, rate }),
    pixels: s.screen ? { screen: s.screen, alpha: view.pixelAlpha, max: view.pixelMax, textBg: view.pixelTextBg } : null,
    onWorld: bloomHook("video"),
    ...extra,
  });
}

const videoLight = (s, vcam, alpha, rate) => lightHook("video", s, vcam, s.tick + alpha, rate, recLayers);

// Motion blur for a video (video.js `blur`): the samples are board parts
// into the "video" sum, the frame their mean, bloomed, with the sharp marks
// (Source values, notes, layer labels) over it from the frame's own state.
function videoBlur() {
  const k = blurSetting(), acc = k > 1 ? accFor("video") : null;
  if (!acc) return null;
  return {
    k,
    begin: (c) => acc.begin(c.canvas.width, c.canvas.height),
    sample: (c, s, vcam, alpha) => {
      const b = bloomHook("video");
      drawVideoFrame(c, s, vcam, alpha, { part: "board", onCapture: b ? (cc) => acc.addSample(cc.canvas, 0) : null });
      acc.addSample(c.canvas, 1);
    },
    finish: (c, s, vcam, alpha) => {
      blurComposite(c, acc, bloomHook("video"), videoLight(s, vcam, alpha, videoRate ?? panel.video.tps));
      drawVideoFrame(c, s, vcam, alpha, { part: "overlay" });
    },
  };
}

// Camera-aware audio in a video hears the VIDEO's frame, which moves with
// the end camera: tick t is frame (t - t0) * 60 / tps (as video.js draws
// it), and the frame's crop box, scaled by the screen scale dial, is the
// box. Null when camera-aware audio is off (the static space is used).
function videoSpaceAt(settings, startCam, endCam, t0) {
  const p = panel.audio;
  if (!p.camAudio || micSpace()) return null;   // a microphone keeps still
  const frames = frameCount(settings), fringe = p.spaceFringe, lp = p.spaceLp, k = p.camScale;
  const layer = layerGains();   // the inactive layer gain at the press
  return (tick) => {
    const f = Math.min(frames - 1, Math.max(0, (tick - t0) * 60 / settings.tps));
    const b = frameBox(startCam, endCam, settings, f, frames);
    return { rect: { x: b.cx - b.hw * k, y: b.cy - b.hh * k, w: 2 * b.hw * k, h: 2 * b.hh * k }, fringe, lp, layer };
  };
}

// Fluoddity's saveFile.ts: the picker must be raised before any other await
// in the click, or it loses the gesture. Three outcomes: a file to stream
// into, no picker here (buffer and download), or the player said no.
async function chooseVideoFile(name) {
  if (typeof window.showSaveFilePicker !== "function") return { kind: "unavailable" };
  try {
    const handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: "MP4 video", accept: { "video/mp4": [".mp4"] } }] });
    return { kind: "file", writable: await handle.createWritable() };
  } catch (e) {
    return e?.name === "AbortError" ? { kind: "cancelled" } : { kind: "unavailable" };
  }
}

async function recordVideoNow() {
  if (recording) { recording.cancel = true; return; }
  if (!sim || !board) return;
  const settings = { ...panel.video };
  // A short timestamp in the name, so takes of one scene do not collide:
  // "CPU experiments 11-20 12_07_33.mp4" (underscores: no dots in a name).
  const base = (panel.local.name || "gates").replace(/[^\w .-]+/g, "_").trim() || "gates";
  const d = new Date(), two = (n) => String(n).padStart(2, "0");
  const fileName = `${base} ${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}_${two(d.getMinutes())}_${two(d.getSeconds())}.mp4`;
  endDryRun();       // a recording starts from the view play took over from
  const choice = await chooseVideoFile(fileName);       // first await: keeps the gesture
  if (choice.kind === "cancelled") return;
  const own = { cancel: false };
  recording = own;
  panel.setVideoRecording(true);
  shell.setPaused(true);
  clock.paused = true;
  // Following a script: from its tick-0 state, the script driving the
  // frames, the camera, the layers and the presses (video.js `script`).
  const replay = settings.followScript && script && !scriptRec ? scriptReplay() : null;
  let scripted = null, savedLayers = null;
  if (replay) {
    endFollow(false);
    resetSim();
    endFollow(false);
  }
  const copy = sim.clone();
  if (view.pixelAlpha > 0) copy.screen = new Screen();
  const startCam = camState(), rev = board.revision, live = sim;
  recLayers = layerView();
  if (replay) {
    const inputs = inputsOf(script, scriptRowOf);
    // Each clone (the frames', the soundtrack's) its own cursor over the presses.
    const arm = (c) => {
      const cur = new InputCursor(inputs, c.tick);
      c.beforeStep = (x) => cur.due(x.tick, (kind, row, v) => applyInput(x, kind, row, v, KEY_QUEUE_MAX));
    };
    arm(copy);
    savedLayers = layerState();
    let lastL = null;
    scripted = {
      tickAt: (sec) => replay.timeline.tickAt(sec),
      boxAt: (t) => replay.camAt(t),
      onFrame: (t) => {
        const L = replay.layersAt(t);
        if (L && L !== lastL) { applyLayerState(L); recLayers = layerView(); lastL = L; }
        videoRate = replay.rateAt(t);
      },
      arm,
    };
  }
  const withSound = !!audio;
  panel.setVideoProgress("starting…");
  try {
    const [{ recordVideo }, bakeMod] = await Promise.all([import("./video.js"), withSound ? import("./audio-bake.js") : null]);
    const sAt = replay ? scriptSpaceAt(replay, settings) : null;
    const seen = [startCam, endCam].filter(Boolean).map(c => cropBox(c, settings.width / settings.height));
    await videoLightReady(seen.map(b => ({ w: settings.width, h: settings.height, zoom: settings.width / (2 * b.hw) })));
    const res = await recordVideo({
      sim: copy, settings, startCam, endCam, draw: drawVideoFrame, blur: videoBlur(), script: scripted,
      audio: !withSound ? null : replay
        // A script's soundtrack: the sound selection alone, with the mutes
        // and the inactive layers as gains that follow the script's layers.
        ? { params: { ...panel.audio }, bake: bakeMod.bakeAudio, selection: soundSel?.cells ?? null,
            space: sAt(0), spaceAt: sAt, timeline: replay.timeline, prepare: scripted.arm }
        : { params: { ...panel.audio }, bake: bakeMod.bakeAudio, selection: audioCells(),
            space: currentSpace(), spaceAt: videoSpaceAt(settings, startCam, endCam, copy.tick) },
      writable: choice.kind === "file" ? choice.writable : null,
      onProgress: (p) => panel.setVideoProgress(p.phase === "audio"
        ? `baking audio ${Math.round(p.fraction * 100)}%`
        : `frame ${p.frame} of ${p.frames} (${Math.round(p.fraction * 100)}%)`),
      shouldStop: () => own.cancel || sim !== live || board.revision !== rev,
    });
    if (res.kind === "buffered") {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(res.blob);
      a.download = fileName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
    panel.setVideoProgress(res.kind === "empty" ? "nothing recorded"
      : `saved ${res.frames} frames${res.frames < frameCount(settings) ? " (stopped early)" : ""}`);
  } catch (e) {
    console.error(e);
    panel.setVideoProgress(`failed: ${e.message}`);
  } finally {
    recording = null;
    videoLightDone();
    recLayers = null;
    videoRate = null;
    if (savedLayers && board) applyLayerState(savedLayers);
    panel.setVideoRecording(false);
  }
}

// A script's soundtrack hears, tick by tick: camera-aware, the video's own
// frame from the script's camera (scaled), else the audio region; and the
// script's layers as gains -- a muted layer 0 (with layer muting on), an
// inactive or hidden one the inactive layer gain (with View > layers on) --
// rather than the filter live muting is, so a mute mid-video glides. Null
// for a tick where nothing applies.
function scriptSpaceAt(replay, settings) {
  const p = panel.audio, aspect = settings.width / settings.height, k = p.camScale;
  const cache = new Map();   // layer state -> its gains
  const gainsOf = (st) => {
    if (!st || !board) return null;
    if (cache.has(st)) return cache.get(st);
    const g = new Map();
    for (const l of st.list) {
      let v = 1;
      if (p.layerMute && l.muted) v = 0;
      else if (layersOn() && (p.layerEmph ?? 1) < 1 && !(l.id === st.current || (l.visible && l.active))) v = p.layerEmph;
      if (v !== 1) g.set(l.id, v);
    }
    const b = board;
    const row = (r) => g.get(b.layerOf(r)) ?? 1;
    const out = g.size ? { key: [...g].map(([i, v]) => `${i}:${v}`).join(","), row,
                           cell: (x, y) => { const r = b.entityAt(x, y); return r < 0 ? 1 : row(r); } } : null;
    cache.set(st, out);
    return out;
  };
  const mic = micSpace();
  return (tick) => {
    let rect = null;
    if (p.camAudio && !mic) {
      const box = replay.camAt(tick), c = cropBox({ cx: box.cx, cy: box.cy, zoom: 1, w: 2 * box.hw, h: 2 * box.hh }, aspect);
      rect = { x: c.cx - c.hw * k, y: c.cy - c.hh * k, w: 2 * c.hw * k, h: 2 * c.hh * k };
    } else if (soundSel?.region) rect = soundSel.region;
    const layer = gainsOf(replay.layersAt(tick));
    return rect || layer || mic ? { rect, fringe: p.spaceFringe, lp: p.spaceLp, layer, mic } : null;
  };
}

// --- the sound selection ------------------------------------------------------------
//
// Audio > Set audio selection: with entities selected, only they sound (a
// run if any of its cells is selected, a gate if any of its cells is); with
// nothing selected, everything does again. The cells are taken where the
// selection sits at the press, and kept after deselecting.
//
// It is reset by any change to the board -- and selecting is itself an edit
// here (the selection is lifted off the board), so "a change" is a change of
// CONTENT: Board.contentHash(), which ignores row ids and per-tick channel
// values. The reference is the first stable board after the press (nothing
// lifted), so deselecting in place keeps it and moving the selection, any
// other edit, an undo or a load resets it. Normalisation then counts only
// what is selected (audio.js), so an isolated part fills the mix.
//
// Audio > Set audio region instead takes a BOX of the board: the next
// one-finger drag draws it, and every run and gate touching it sounds --
// whatever is built there, as it changes, since the recorder re-asks the
// region on every rebuild. Its `cells` is not a Set but an object with
// has(y*W+x), the one call everything reading a selection makes (the
// recorder, eligibleRuns(), a bake, a video), so nothing downstream knows
// which kind it has. A region is not reset by edits, only by choosing again,
// a tap while armed, a box touching nothing, or a new board. The two kinds
// replace each other.
let soundSel = null;      // { cells: Set<y*W+x> | { has }, ref: hash | null, rev, id, region?: {x,y,w,h} }
let regionArmed = false;  // Set audio region pressed: the next drag draws the box
let soundSelN = 0;
const soundSelId = () => soundSel?.id ?? 0;
function setSoundSelection() {
  if (!sel || !sel.stamp.entries.length) { clearSoundSel(); return; }
  const [ox, oy] = selOrigin(), W = board.width;
  const cells = new Set(stampCells(T, sel.stamp, ox, oy).map(([x, y]) => y * W + x));
  soundSel = { cells, ref: null, rev: -1, id: ++soundSelN };
  audio?.rec.setSelection(cells);
  panel.setAudioSelection(true);
  panel.setAudioRegion(null);
}

// The space the audio hears (space.js), or null: with camera-aware audio
// on, the screen -- the whole board view, scaled about its centre by the
// screen scale dial -- else the audio region, else none. The soft edge and
// the distance low-pass apply to either.
function currentSpace(camera = camState()) {
  const p = panel.audio, mic = micSpace();
  let rect = null;
  if (p.camAudio && !mic) {
    const hw = camera.w / 2 / camera.zoom * p.camScale, hh = camera.h / 2 / camera.zoom * p.camScale;
    rect = { x: camera.cx - hw, y: camera.cy - hh, w: 2 * hw, h: 2 * hh };
  } else if (soundSel?.region) rect = soundSel.region;
  const layer = layerGains();
  return rect || layer || mic ? { rect, fringe: p.spaceFringe, lp: p.spaceLp, layer, mic } : null;
}

// Audio > microphone (mic.js): the board heard from one point, walls and
// all. It takes the screen box's place; an audio region still holds. It is
// at the pointer -- where a finger last was -- or where it was pinned, and
// with neither yet, mid-screen. Leaving the board (for a dial, say) leaves
// it where it was. Null while it is off, loading or impossible.
const MIC = { mic: null, loading: false, failed: false, mouse: null, at: null, pin: null, arming: false, heard: null };
function micAt() {
  if (MIC.pin) return MIC.pin;
  if (MIC.mouse) MIC.at = cam.screenToWorld(...MIC.mouse);   // still, over a moving board
  return MIC.at || [cam.cx, cam.cy];
}
function trackMic(canvas) {
  const here = (e) => { const r = canvas.getBoundingClientRect(), p = [e.clientX - r.left, e.clientY - r.top]; MIC.at = cam.screenToWorld(...p); MIC.mouse = e.pointerType === "mouse" ? p : null; };
  for (const ev of ["pointerdown", "pointermove"]) canvas.addEventListener(ev, here);
  canvas.addEventListener("pointerleave", () => { MIC.mouse = null; });
}
function micSpace() {
  const p = panel?.audio;
  if (!p?.micOn || !MIC.mic?.field || !board) return null;
  const f = MIC.mic.field, h = MIC.heard;
  if (h && h.field === f && h.reach === p.micReach && h.muffle === p.micMuffle) return h.ear;
  const ear = MIC.mod.earshot(f, { reach: p.micReach, muffle: p.micMuffle });
  MIC.heard = { field: f, reach: p.micReach, muffle: p.micMuffle, ear };
  return ear;
}
// Each frame that sounds: ask what is heard from where it is now.
function driveMic() {
  if (!panel.audio.micOn || !audio || !board || !sim || MIC.failed) return;
  if (!MIC.mic) {
    if (MIC.loading) return;
    MIC.loading = true;
    import("./mic.js").then((m) => {
      MIC.mod = m;
      MIC.mic = new m.Mic((e) => {
        if (e) { MIC.failed = true; MIC.mic.field = null; toast(e.message === "needs WebGPU" ? "The microphone needs WebGPU, which this browser does not have." : "Microphone unavailable."); }
        redraw();
      });
      redraw();
    }, (e) => { MIC.failed = true; console.warn("microphone", e); toast("Microphone unavailable."); });
    return;
  }
  // Walls are walls whatever View or the layers hide.
  MIC.mic.listen(lightScene(sim, null, {}), micAt(), panel.audio.micWalls);
}
function armMicPin() {
  if (MIC.pin || MIC.arming) { MIC.pin = null; MIC.arming = false; } else MIC.arming = true;
  panel.setMicPin(MIC.arming ? "armed" : null);
  redraw();
}
function pinMic(at) { MIC.arming = false; MIC.pin = at; panel.setMicPin("set"); redraw(); }
// Its mark on the board: always when pinned, else while the Audio folder is
// open, as the audio's box is.
function micMark() {
  if (!panel.audio.micOn || !(MIC.pin || panel.audioVisible)) return null;
  const [x, y] = micAt();
  return { x, y, reach: panel.audio.micReach, pinned: !!MIC.pin };
}

// Audio > inactive layer gain: while View > layers is on and some layer is
// inactive (hidden ones included), whatever is on them sounds at the dial's
// gain relative to the active layers. A factor on the space's weights
// (space.js), so it glides in and out, takes no voice at 0, and leaves the
// stored mutes alone -- independent of Audio > layer muting. Null when it
// changes nothing (dial at 1, layers off, everything active), so every path
// is then exactly as before.
function layerGains() {
  const k = panel?.audio.layerEmph ?? 1;
  if (!(k < 1) || !board || !layersOn()) return null;
  const t = board.layers, off = new Set(t.list.filter(l => !isActive(t, l.id)).map(l => l.id));
  if (!off.size) return null;
  const b = board;
  const row = (r) => (off.has(b.layerOf(r)) ? k : 1);
  return { key: `${k}|${[...off].sort((x, y) => x - y).join(",")}|${b.layersRev}`,
           row, cell: (x, y) => { const r = b.entityAt(x, y); return r < 0 ? 1 : row(r); } };
}
// Each frame: the recorder hears where the camera is now. It sends weights
// only when the box (to a hundredth of a cell) or a dial actually moved.
// And what may sound: audioCells() is the same object until the selection
// or the mutes change, so this reconfigures only then.
function syncSpace() { driveMic(); if (audio) { audio.rec.setSelection(audioCells()); audio.rec.setSpace(currentSpace()); } }

// --- layer muting ---------------------------------------------------------------
//
// A layer's mute toggle (layers panel) takes its entities out of the sound:
// they are not eligible, exactly as if a sound selection left them out --
// a run sounds if any of its cells is on an unmuted layer, a gate clicks in
// the silent group, and normalisation counts only what is left. It ignores
// View > layers (a hidden or inactive layer's mute still holds); Audio >
// layer muting switches the whole thing off.
//
// The recorder asks `cells.has(y * W + x)` when it configures, on this
// thread (the worker's tap is handed the result), so muting is a filter on
// the sound selection, read off the board as it stands. The object is kept
// while nothing it depends on changes -- the selection, the muted ids, the
// layer table's revision (a deleted layer retags its rows without a
// rebuild) and the board -- since a new one reconfigures the recorder.
let audioSel = null;   // { board, key, cells }
function audioSelKey() {
  const ids = board && panel?.audio.layerMute ? [...mutedIds(board.layers)].sort((a, b) => a - b) : [];
  return `${soundSelId()}|${ids.join(",")}|${ids.length ? board.layersRev : 0}`;
}
function audioCells() {
  const base = soundSel?.cells ?? null;
  if (!board) return base;
  const key = audioSelKey();
  if (audioSel?.board === board && audioSel.key === key) return audioSel.cells;
  const muted = panel.audio.layerMute ? mutedIds(board.layers) : new Set();
  let cells = base;
  if (muted.size) {
    const b = board, W = b.width;
    cells = { has: (i) => {
      if (base && !base.has(i)) return false;
      const row = b.entityAt(i % W, (i / W) | 0);
      return row < 0 || !muted.has(b.layerOf(row));
    } };
  }
  audioSel = { board, key, cells };
  return cells;
}

// The audio's box on the board: the core dashed, the fringe's outer edge
// fainter and rounded (distance is Euclidean, so the fade's limit has round
// corners). The region always shows; the camera's box only while the Audio
// folder is open in an expanded pane, as the video frame does -- it is the
// screen, and would otherwise frame every view.
function spaceMarks() {
  const sp = currentSpace();
  if (!sp?.rect) return null;   // a layer gain alone has no box to draw
  if (sp.mic ? false : panel.audio.camAudio && !panel.audioVisible) return null;
  return { rect: sp.rect, fringe: fringeOf(sp), camera: !!panel.audio.camAudio && !sp.mic };
}

// Arm (or disarm) the region box: the next one-finger drag on the board
// draws it; a tap instead cancels, and clears any audio selection.
function armSoundRegion() {
  regionArmed = !regionArmed;
  panel.setAudioRegion(regionArmed ? "armed" : soundSel?.region ? "set" : null);
  redraw();
}

// The box `r` (cells, {x, y, w, h}) as the sound selection -- or, if it
// touches no entity, back to everything.
function setSoundRegion(r) {
  regionArmed = false;
  let touched = false;
  for (let y = r.y; y < r.y + r.h && !touched; y++) {
    for (let x = r.x; x < r.x + r.w; x++) if (board.entityAt(x, y) >= 0) { touched = true; break; }
  }
  if (!touched) { clearSoundSel(); return; }
  // Not a cell filter but a SPACE (space.js): with a soft edge, entities
  // past the box are heard too, quieter. With a hard edge (the default)
  // that is exactly "touching the box", as before.
  soundSel = { cells: null, ref: null, rev: -1, id: ++soundSelN, region: { ...r } };
  audio?.rec.setSelection(null);
  panel.setAudioSelection(false);
  panel.setAudioRegion("set");
  redraw();
}
function clearSoundSel() {
  regionArmed = false;
  panel.setAudioRegion(null);
  if (!soundSel) return;
  soundSel = null;
  audio?.rec.setSelection(null);
  panel.setAudioSelection(false);
  redraw();
}
// Each frame: once nothing is lifted, any change of content since the
// reference resets it.
function checkSoundSel() {
  // A region is about a place, not its contents: edits never reset it.
  if (!soundSel || soundSel.region || sel || !board || board.revision === soundSel.rev) return;
  soundSel.rev = board.revision;
  const h = board.contentHash();
  if (soundSel.ref === null) soundSel.ref = h;
  else if (h !== soundSel.ref) clearSoundSel();
}

// --- the camera's dry run -----------------------------------------------------------
//
// With an end camera set, pressing play flies the view along the path a
// recording started now would take: the view at the press is the start, and
// the tick on screen decides the frame (frame f is tick t0 + f * tps / 60,
// as in video.js), so the camera always matches the content, at any play
// rate. The view is set so the crop box IS that frame. It holds the end
// view once the path is done. The video and camera dials apply live, so the
// fades can be tuned while watching.
//
// Any disturbance -- pause, a pan or zoom of any kind, an edit (undo
// included), Reset, a load, unsetting the end camera, starting a real
// recording -- puts the view back where it was when play was pressed. A
// manual camera move is detected by the camera no longer being where the
// dry run last put it, which catches drag, pinch, wheel, the pan glide and
// Fit board alike without touching camera.js.
let dry = null;   // { start, t0, sim, rev, set }: set = the view last applied
function startDryRun() {
  // Not presenting: a presentation has no video. The editor's end camera
  // survived into Preview, and the dry run moving the camera every frame
  // read as the viewer panning -- it ended the script with nobody touching.
  if (presenting || !endCam || !sim || recording) { dry = null; return; }
  dry = { start: camState(), t0: sim.tick, sim, rev: board.revision, set: null };
}
function endDryRun() {
  if (!dry) return;
  const st = dry.start;
  dry = null;
  cam.cx = st.cx; cam.cy = st.cy; cam.zoom = st.zoom;
  redraw();
}
function driveDryRun() {
  if (!dry) return;
  const moved = dry.set && (cam.cx !== dry.set.cx || cam.cy !== dry.set.cy || cam.zoom !== dry.set.zoom);
  if (moved || !endCam || clock.paused || sim !== dry.sim || board.revision !== dry.rev) { endDryRun(); return; }
  const v = panel.video, frames = frameCount(v);
  const f = Math.min(frames - 1, Math.max(0, (sim.tick + clock.alpha - dry.t0) * 60 / v.tps));
  const box = frameBox(dry.start, endCam, v, f, frames);
  // The view whose crop box is `box`: the crop is the largest box of the
  // video's aspect in the view, so its half-width is min(w/2, h/2 * aspect) / zoom.
  const aspect = v.width / v.height;
  cam.cx = box.cx; cam.cy = box.cy;
  cam.zoom = Math.min(cam.w / 2, (cam.h / 2) * aspect) / box.hw;
  dry.set = { cx: cam.cx, cy: cam.cy, zoom: cam.zoom };
}

// --- interaction scripts ------------------------------------------------------------
//
// Video > script (script.js): Record script resets to tick 0 and from then
// on stamps, by tick, what the player does that is not an edit -- the
// camera (sampled), button presses and typed keys (at the tick they
// really landed on: the worker reports it), the layers' view and mutes,
// and the tick rate. An edit, Reset, undo or a load ends the recording.
//
// With **follow script** on, Reset arms a preview: the script drives the
// camera, the rate, the layers and the presses from the tick on screen, so
// pressing play shows the interaction as a video would record it. Any
// interaction -- a pan or zoom, a rate pick, a layer toggle, a press, a key
// -- cuts it, until the next Reset. Pause does not: the camera follows the
// tick, so a pause holds it.
//
// Reset returns to the recording's own tick-0 state while the board and its
// run numbering are unchanged (`scriptSnap`), as a bake's Reset does, so a
// preview replays exactly the ticks that were recorded.
let script = null;        // the current script (cleanScript()), or null; also board.script, so it saves
let scriptRec = null;     // recording: { raw, revision, sim, lastCamMs, cam, layers, rate, tick }
let scriptSnap = null;    // { snap, sim, revision, rebuilds }: the recording's tick-0 state
let follow = null;        // following: { replay, sim, rev, set, rate, layers, cursor }
let replayCache = null;   // { key, replay }
let followWas = false;    // Video > follow script as last seen, so only ticking it arms

const scriptSnapLive = () => !!(scriptSnap && sim === scriptSnap.sim && board.revision === scriptSnap.revision &&
                                sim.stats.rebuilds === scriptSnap.rebuilds);

// The layers' view and mutes, as a script records them.
function layerState() {
  const t = board.layers;
  return { current: t.current, showLabels: t.showLabels !== false,
           list: t.list.map(l => ({ id: l.id, visible: l.visible !== false, active: l.active !== false, muted: l.muted === true, tint: l.tint || 0 })) };
}
function applyLayerState(st) {
  if (!board || !st) return;
  const t = board.layers;
  for (const e of st.list) {
    const l = byId(t, e.id);
    if (!l) continue;
    l.visible = e.visible; l.active = e.active; l.muted = e.muted;
    if (l.id !== BACKGROUND) l.tint = e.tint;
  }
  if (byId(t, st.current)) t.current = st.current;
  t.showLabels = st.showLabels;
  layersChanged(false);
}

// A presentation's own script and dials (present.js, through
// presentApi.followScript), which take over from the editor's while shown.
let scriptOverride = null;   // { script, camSmooth, rateGlide }, or null
// What is followed: the presentation's script, or with Video > follow
// script ticked the editor's -- with the dials that go with it.
function followSource() {
  if (scriptOverride) return scriptOverride;
  const v = panel.video;
  return v.followScript && script ? { script, camSmooth: v.camSmooth, rateGlide: v.rateGlide } : null;
}

// The replay for a script and dials, built once per change.
function scriptReplay(s = script, dials = panel.video) {
  if (!s) return null;
  const key = `${dials.camSmooth}|${dials.rateGlide}`;
  if (replayCache?.script === s && replayCache.key === key) return replayCache.replay;
  const replay = new Replay(s, { cameraSmoothS: dials.camSmooth, rateGlideS: dials.rateGlide });
  replayCache = { script: s, key, replay };
  return replay;
}

// A press or key names its machine by its origin cell too (script.js): the
// row to use on this board, or -1 when that machine is not there.
function scriptRowOf(e) {
  const r = board?.entityAt(e.x ?? -1, e.y ?? -1) ?? -1;
  const ok = r >= 0 && (e.k === "press" ? isButtonRow(r) : isKeyboard(r));
  return ok ? r : (e.x === undefined && board?.field(e.row, T.entity.F_ALIVE) ? e.row : -1);
}
function rowOrigin(row) {
  const E = T.entity;
  return { x: board.field(row, E.F_ORIGIN_X), y: board.field(row, E.F_ORIGIN_Y) };
}

function scriptRecordStart() {
  if (!board || !sim) return;
  if (scriptRec) { scriptRecordStop(); return; }
  endFollow(false);
  endDryRun();
  resetSim();
  endFollow(false);    // Reset arms a preview; recording is not following
  sim.sync();
  scriptSnap = { snap: sim.clone(), sim, revision: board.revision, rebuilds: sim.stats.rebuilds };
  scriptRec = {
    raw: { start: { cam: viewBox(cam), rate: clock.rate, layers: layerState() }, events: [], hash: board.contentHash() },
    revision: board.revision, sim, lastCamMs: performance.now(), cam: camState(), layers: JSON.stringify(layerState()),
    rate: clock.rate, tick: sim.tick,
  };
  toast("Recording a script from tick 0: pan, zoom, press, type, change layers or the rate. An edit or Reset ends it.", 4000);
  syncScriptPanel();
}
function scriptRecordStop(why = null) {
  const r = scriptRec;
  if (!r) return;
  scriptRec = null;
  if (sim === r.sim) scriptSample(r, true);
  r.raw.end = Math.max(r.tick, sim === r.sim ? sim.tick + clock.alpha : r.tick);
  const s = cleanScript(r.raw);
  setScript(s);
  toast(`Script recorded${why ? ` (${why})` : ""}: ${scriptSummary(s, scriptReplay(s))}.`, 3500);
}
function setScript(s) {
  script = s;
  replayCache = null;
  // Saved with the board, like the audio dials: not an undo step, but the
  // autosaves write it.
  if (board) { board.script = s; board.scriptRev = (board.scriptRev || 0) + 1; edited = true; prepareSave(); }
  syncScriptPanel();
}

// While recording: the camera at most every CAM_SAMPLE_MS when it moved, and
// the layers and rate whenever they change. `force`: the camera now, if it
// moved at all (the end of a recording).
function scriptSample(r, force = false) {
  const now = performance.now(), t = sim.tick + clock.alpha;
  r.whole = Math.max(r.whole ?? 0, sim.tick);
  r.tick = Math.max(r.tick, t);
  const c = camState();
  if ((force || now - r.lastCamMs >= CAM_SAMPLE_MS) && (c.cx !== r.cam.cx || c.cy !== r.cam.cy || c.zoom !== r.cam.zoom || c.w !== r.cam.w || c.h !== r.cam.h)) {
    r.raw.events.push({ t, k: "cam", ...viewBox(cam) });
    r.cam = c; r.lastCamMs = now;
  }
  const L = JSON.stringify(layerState());
  if (L !== r.layers) { r.raw.events.push({ t: sim.tick, k: "layers", layers: layerState() }); r.layers = L; }
  if (clock.rate !== r.rate) { r.raw.events.push({ t, k: "rate", rate: clock.rate }); r.rate = clock.rate; }
}
// A press or key, at the tick it landed on.
function scriptInput(t, kind, row, v) {
  if (!scriptRec || !board?.field(row, T.entity.F_ALIVE)) return;
  const o = rowOrigin(row);
  scriptRec.raw.events.push(kind === 0 ? { t, k: "press", row, ...o, d: v } : { t, k: "key", row, ...o, code: v });
}
function recordFrame() {
  const r = scriptRec;
  if (!r) return;
  if (!sim || sim !== r.sim || board.revision !== r.revision) { scriptRecordStop("the board changed"); return; }
  // Whole ticks only: the sub-tick estimate can step back a little when a
  // worker delta lands, which is not a Reset.
  if (sim.tick < (r.whole ?? 0)) { scriptRecordStop("Reset"); return; }
  scriptSample(r);
}

// Following: armed by Reset (and by ticking the box), with the start state
// put in front of the player, then driven every frame from the tick on
// screen.
function armFollow() {
  endFollow(false);
  const src = followSource();
  if (!src || !sim || !board || scriptRec || (presenting && !scriptOverride)) return;
  const replay = scriptReplay(src.script, src);
  sim.sync();
  const inputs = inputsOf(src.script, scriptRowOf);
  const cursor = new InputCursor(inputs, sim.tick);
  follow = { replay, sim, rev: board.revision, set: null, rate: null, layers: null, inputs,
             key: `${src.camSmooth}|${src.rateGlide}` };
  // The main thread's own steps (worker off, a bake's playback, a takeover).
  sim.beforeStep = (s) => cursor.due(s.tick, (kind, row, v) => applyInput(s, kind, row, v, KEY_QUEUE_MAX));
  if (W.ready && !W.failed) wpost({ type: "script", inputs, revision: board.revision, from: sim.tick });
  driveFollow();
}
function endFollow(say = true) {
  if (!follow) return;
  const f = follow;
  follow = null;
  if (f.sim) f.sim.beforeStep = null;
  if (W.ready && !W.failed) wpost({ type: "script", inputs: [], revision: board?.revision ?? 0 });
  if (say) notify("Script cancelled. Reset to replay it.");
}
// A toast in the style of the page on screen: a presentation's own, or the
// editor's.
function notify(text) { if (presenting && presenter) presenter.say(text); else toast(text, 2000); }
// Any interaction the player makes while a script is followed ends it.
function scriptCut() { if (follow) endFollow(true); }
function driveFollow() {
  const f = follow;
  if (!f) return;
  const moved = f.set && (cam.cx !== f.set.cx || cam.cy !== f.set.cy || cam.zoom !== f.set.zoom);
  const rated = f.rate !== null && clock.rate !== f.rate;
  // Presenting, the viewer taking the camera (a pan, a pinch) takes only
  // the camera: the script's presses, keys, layers and rate play on. A
  // speed button or a press cancels the whole script, but by saying so
  // (present.js, pressButton(), typeKey()) -- a rate that merely differs
  // here is put back, not read as the viewer, so nothing ends a show
  // unasked. Reset re-arms it all. In the editor either is the player
  // taking over.
  if (presenting) {
    if (moved && !f.camFree) { f.camFree = true; notify("Camera no longer scripted. Reset to follow it again."); }
  } else if (moved || rated) { endFollow(true); return; }
  if (sim !== f.sim || board.revision !== f.rev) { endFollow(false); return; }
  const at = sim.tick + clock.alpha;
  if (!f.camFree) {
    const box = f.replay.camAt(at), fit = fitBox(box, cam.w, cam.h);
    cam.cx = fit.cx; cam.cy = fit.cy; cam.zoom = fit.zoom;
    f.set = { cx: cam.cx, cy: cam.cy, zoom: cam.zoom };
  }
  const r = f.replay.rateAt(at);
  if (Math.abs(r - clock.rate) > 1e-9 * r) clock.setRate(r);
  f.rate = clock.rate;
  const L = f.replay.layersAt(sim.tick);
  if (L && L !== f.layers) { applyLayerState(L); f.layers = L; }
}

let scriptPanelSig = null;
function syncScriptPanel() {
  const text = scriptRec ? `recording: ${Math.round(scriptRec.tick)} ticks, ${scriptRec.raw.events.length} events`
             : `${scriptSummary(script, script ? scriptReplay() : null)}${follow ? " · following" : ""}`;
  const sig = `${text}|${!!scriptRec}`;
  if (sig === scriptPanelSig) return;
  scriptPanelSig = sig;
  panel.setScript(text, !!scriptRec);
}

// --- baked audio ------------------------------------------------------------------
//
// A stretch of ticks rendered ahead of time (audio-bake.js), played back
// from a buffer while the live sim is on exactly that stretch. It starts
// with a Reset and keeps that tick-0 state (`snap`): while the bake is
// valid, Reset restores it rather than rebuilding, since a rebuild renumbers
// the runs and the numbering decides the belt phase's order -- only the
// same state is sure to replay the same ticks.
//
// While it plays, the audio is the clock: each frame steps the sim to the
// tick being heard, with a bigger step budget, so frames drop rather than
// the board drifting from the sound.
let bake = null;           // { snap, sim, revision, rebuilds, rate, key, t0, end, samples, sampleRate, buf }
let bakedPlay = null;      // { t0Time }: context time at which tick bake.t0 is heard
let baking = null;         // { cancel } while a bake runs
const BAKED_BUDGET_MS = 100;

// Same board, same run numbering, same sim: Reset can return to the bake's start.
const bakeLive = () => !!(bake && sim === bake.sim && board.revision === bake.revision &&
                          sim.stats.rebuilds === bake.rebuilds);
function bakeStale() {
  if (!bake) return null;
  if (!bakeLive()) return "the board changed";
  if (bake.key !== bakeKey(panel.audio)) return "the dials changed";
  if (bake.sel !== audioSelKey()) return "the sound selection or the muted layers changed";
  if (clock.rate !== bake.rate) return `the rate is not ${bake.rate}`;
  return null;
}
// The live sim is inside the baked stretch and the bake still says what it would play.
const bakePlayable = () => !!(audio && bake && !bakeStale() && sim.tick < bake.end);
function bakeStatus() {
  if (baking) return "bake: baking…";
  if (!bake) return "bake: none";
  const why = bakeStale(), secs = ((bake.end - bake.t0) / bake.rate).toFixed(1);
  return `bake: ${secs} s @ ${bake.rate} tps, ticks ${bake.t0}–${bake.end}` + (why ? ` -- stale: ${why}` : "");
}

function startBakedPlay() {
  audio.rec.stop();
  audio.rec.detach();                // nothing to record: the buffer is the sound
  if (!bake.buf) bake.buf = audio.buffer(bake.samples, bake.sampleRate);
  const ac = audio.ctx, lead = 0.03;
  const at = sim.tick + clock.alpha;
  // Tick `at` starts sounding `lead` from now (out of the speakers a
  // further outputLatency on, which the clock below takes off again).
  const t0Time = ac.currentTime + lead - (at - bake.t0) / bake.rate;
  audio.playBaked(bake.buf, Math.max(ac.currentTime + lead, t0Time), Math.max(0, (at - bake.t0) / bake.rate));
  bakedPlay = { t0Time };
}
function stopBakedPlay() {
  if (!bakedPlay) return;
  bakedPlay = null;
  if (audio) { audio.stopBaked(); audio.rec.attach(sim); }
}
// The fractional tick being heard now.
function bakedTick() {
  const ac = audio.ctx, out = ac.outputLatency || ac.baseLatency || 0;
  return bake.t0 + (ac.currentTime - out - bakedPlay.t0Time) * bake.rate;
}

// The Bake dialog's Play / Pause: the baked buffer on its own, from where it
// was paused (from the start once it has played through), with the
// simulation left alone. On the sound's context if sound is on, else on one
// made in this tap. Stopped by closing the dialog, a new bake, or Play on
// the board.
let preview = null;       // { src, ctx, t0, from } while playing
let previewAt = 0;        // seconds into the bake to resume from
let previewCtx = null;    // our own context, when sound is off
function stopPreview(keepPlace = true) {
  if (!preview) { if (!keepPlace) previewAt = 0; return; }
  const p = preview;
  preview = null;
  previewAt = keepPlace ? p.from + (p.ctx.currentTime - p.t0) : 0;
  p.src.onended = null;
  try { p.src.stop(); } catch { /* ended */ }
  p.src.disconnect();
  syncPreviewBtn();
}
function syncPreviewBtn() {
  const b = document.getElementById("bake-play");
  if (b) { b.textContent = preview ? "Pause" : "Play"; b.disabled = !bake || !!baking; }
}
function togglePreview() {
  if (preview) { stopPreview(); return; }
  if (!bake) return;
  let ctx = audio?.ctx;
  if (!ctx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    ctx = previewCtx ||= new Ctx();
  }
  ctx.resume();
  const buf = ctx.createBuffer(1, bake.samples.length, bake.sampleRate);
  buf.copyToChannel(bake.samples, 0);
  if (previewAt >= buf.duration - 0.01) previewAt = 0;
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start(0, previewAt);
  src.onended = () => { if (preview?.src === src) { preview = null; previewAt = 0; syncPreviewBtn(); } };
  preview = { src, ctx, t0: ctx.currentTime, from: previewAt };
  syncPreviewBtn();
}

// --- the belt scale -----------------------------------------------------------------
//
// Audio > Customize scale… (scale.js): presets, a formula for the wavelength
// f(n), or a table file. Every change that parses is applied at once -- the
// dials change and the synth re-pitches its voices on its next tick, so the
// scale can be tuned while the board plays. A formula that does not parse
// (half typed) is shown in red and the last good one keeps playing. It is
// a dial change like any other: saved with the board and in the panel's
// preferences, and a bake made under another scale goes stale.

function setScale(changes) {
  const p = panel.audio;
  if (Object.keys(changes).every(k => p[k] === changes[k])) return;
  panel.applyAudio(changes);
  if (audio) audio.setParams({ ...panel.audio });
  touchAudio();
}

// The min-length Hz slider is logarithmic: 50..8000 Hz is too wide a range
// for a linear one to tune the low end. Snapped to the panel dial's step.
const HZ_LO = 50, HZ_HI = 8000;
const hzOf = (pos) => Math.min(HZ_HI, Math.max(HZ_LO, Math.round(HZ_LO * (HZ_HI / HZ_LO) ** (pos / 1000) / 10) * 10));
const posOf = (hz) => Math.round(1000 * Math.log(Math.max(HZ_LO, hz) / HZ_LO) / Math.log(HZ_HI / HZ_LO));

let scaleView = "notes";   // the dialog's lower half: "notes" or "lengths"

function openScaleDialog() {
  const m = document.getElementById("scalemenu");
  const list = m.querySelector("#scale-presets"), expr = m.querySelector("#scale-expr");
  const preview = m.querySelector("#scale-preview"), help = m.querySelector("#scale-help");
  const fileInput = m.querySelector("#scale-file-input");
  const hz = m.querySelector("#scale-hz"), hzVal = m.querySelector("#scale-hz-val");
  const minL = m.querySelector("#scale-min"), minVal = m.querySelector("#scale-min-val");
  const histBox = m.querySelector("#scale-hist"), canvas = m.querySelector("#scale-hist-canvas");
  const histInfo = m.querySelector("#scale-hist-info");
  const viewNotes = m.querySelector("#scale-view-notes"), viewLengths = m.querySelector("#scale-view-lengths");
  let lutName = m.dataset.lutName || "";
  let formulaError = null;
  let hist = null;   // { lo, hi, counts, f, total } for the histogram's taps

  const show = () => {
    const p = panel.audio;
    for (const b of list.children) {
      b.dataset.selected = String(b.dataset.kind === "lut" ? p.scaleMode === "lut"
        : p.scaleMode === "formula" && b.dataset.expr === p.scaleExpr.trim());
    }
    expr.setAttribute("aria-invalid", String(!!formulaError));
    if (document.activeElement !== hz) hz.value = String(posOf(p.beltMaxHz));
    if (document.activeElement !== minL) minL.value = String(p.beltMinLen);
    hzVal.textContent = `${p.beltMaxHz}`;
    minVal.textContent = `${p.beltMinLen}`;
    viewNotes.dataset.selected = String(scaleView === "notes");
    viewLengths.dataset.selected = String(scaleView === "lengths");
    const { f, bad, error: tableError } = scaleTable(p);
    // Messages first, in either view.
    const lines = [];
    if (formulaError) lines.push(`✗ ${formulaError} -- still playing the last good scale.`);
    if (p.scaleMode === "lut") lines.push(`Playing a table${lutName ? ` (${lutName})` : ""}: ${parseLutCount(p.scaleLut)} numbers, f(1) onwards.`);
    if (tableError && !formulaError) lines.push(`✗ ${tableError}`);
    if (bad) lines.push(`${bad} length${bad === 1 ? "" : "s"} gave no positive wavelength; those play the standard pitch.`);
    if (scaleView === "notes") {
      histBox.hidden = true;
      preview.hidden = false;
      if (lines.length) lines.push("");
      const lo = Math.max(1, p.beltMinLen), hiL = Math.min(p.beltCutoff, lo + 23);
      for (let n = lo; n <= hiL; n++) {
        const h = Math.min(scaleHz(f, n, p.beltMaxHz, p.beltMinLen), 24000);
        lines.push(`${String(n).padStart(4)}  ${h.toFixed(h < 100 ? 2 : 1).padStart(8)} Hz  ${noteName(h)}`);
      }
      if (hiL < p.beltCutoff) lines.push(`  …to length ${p.beltCutoff} (the max length dial)`);
      preview.textContent = lines.join("\n");
      preview.dataset.error = String(!!(formulaError || tableError));
    } else {
      preview.hidden = !lines.length;
      preview.textContent = lines.join("\n");
      preview.dataset.error = String(!!(formulaError || tableError));
      histBox.hidden = false;
      drawHist(f);
    }
  };

  // The lengths of every run that may sound -- within the min and max length
  // dials and, with a sound selection, touching it (eligibleRuns(), the
  // recorder's own rule) -- one bar per length, coloured by the note it
  // plays (hue = pitch class), so a scale's shape shows in the bars.
  const drawHist = (f) => {
    const p = panel.audio;
    if (sim) sim.sync();
    let runs = sim ? eligibleRuns(sim, p.beltMinLen, p.beltCutoff, audioCells()) : [];
    // With a space, the runs it leaves audible at all (a hard edge: those
    // touching the box).
    const sp = currentSpace();
    if (sim && sp) { const w = spaceWeights(sim, runs, [], sp); runs = runs.filter((_, i) => w.gain[i] > 0); }
    const lo = Math.max(1, p.beltMinLen);
    const hi = Math.max(lo, Math.min(p.beltCutoff, runs.reduce((a, s) => Math.max(a, s.length), lo)));
    const counts = new Int32Array(hi - lo + 1);
    for (const s of runs) counts[s.length - lo]++;
    hist = { lo, hi, counts, f, total: runs.length };
    const dpr = window.devicePixelRatio || 1, r = canvas.getBoundingClientRect();
    canvas.width = Math.max(1, Math.round(r.width * dpr));
    canvas.height = Math.max(1, Math.round(r.height * dpr));
    const c = canvas.getContext("2d");
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, r.width, r.height);
    const pad = { l: 8, r: 8, t: 16, b: 18 }, w = r.width - pad.l - pad.r, h = r.height - pad.t - pad.b;
    const max = Math.max(1, ...counts), bw = w / counts.length;
    for (let i = 0; i < counts.length; i++) {
      if (!counts[i]) continue;
      const hzN = scaleHz(f, lo + i, p.beltMaxHz, p.beltMinLen);
      const pc = ((12 * Math.log2(hzN / 440) % 12) + 12) % 12;
      c.fillStyle = `hsl(${Math.round(pc * 30)}, 70%, 60%)`;
      // Square-root heights: one length usually dwarfs the rest, and on a
      // linear axis a lone run at another length is a pixel tall.
      const bh = Math.max(2, h * Math.sqrt(counts[i] / max));
      c.fillRect(pad.l + i * bw + (bw > 3 ? 0.5 : 0), pad.t + h - bh, Math.max(1, bw - (bw > 3 ? 1 : 0)), bh);
    }
    c.fillStyle = "#767c8a";
    c.font = "10px system-ui, sans-serif";
    c.textBaseline = "top";
    c.textAlign = "left"; c.fillText(String(lo), pad.l, pad.t + h + 4);
    c.textAlign = "right"; c.fillText(String(hi), pad.l + w, pad.t + h + 4);
    c.textAlign = "left"; c.textBaseline = "alphabetic"; c.fillText(`${max} run${max === 1 ? "" : "s"} (√ scale)`, pad.l, 11);
    c.textAlign = "right"; c.fillText("length", pad.l + w, 11);
    if (!histInfo.dataset.pinned) {
      histInfo.textContent = `${runs.length} run${runs.length === 1 ? "" : "s"} may sound` +
        (panel.audio.camAudio ? " (on screen)" : soundSel?.region ? " (the audio region)" : soundSel ? " (the audio selection)" : "") + " -- tap a bar for its pitch";
    }
  };
  const histAt = (e) => {
    if (!hist) return;
    const r = canvas.getBoundingClientRect(), w = r.width - 16;
    const i = Math.max(0, Math.min(hist.counts.length - 1, Math.floor((e.clientX - r.left - 8) / (w / hist.counts.length))));
    const n = hist.lo + i, p = panel.audio, h = scaleHz(hist.f, n, p.beltMaxHz, p.beltMinLen);
    histInfo.dataset.pinned = "1";
    histInfo.textContent = `length ${n}: ${hist.counts[i]} run${hist.counts[i] === 1 ? "" : "s"} · ${h.toFixed(1)} Hz ${noteName(h)}`;
  };
  canvas.onpointerdown = (e) => { canvas.setPointerCapture(e.pointerId); histAt(e); };
  canvas.onpointermove = (e) => { if (e.buttons || e.pointerType === "mouse") histAt(e); };

  const row = (name, detail, onTap, data) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = "pick";
    b.innerHTML = `<span></span><span class="scale-f"></span>`;
    b.firstChild.textContent = name; b.lastChild.textContent = detail;
    Object.assign(b.dataset, data);
    b.onclick = onTap;
    return b;
  };
  list.replaceChildren(
    ...SCALE_PRESETS.map(([name, formula]) => row(name, formula, () => {
      expr.value = formula; formulaError = null;
      setScale({ scaleMode: "formula", scaleExpr: formula }); show();
    }, { expr: formula })),
    // Table…: with a table already loaded and a formula playing, back to the
    // table; otherwise (none yet, or it is the one playing) a file to load.
    row("Table…", lutName || (panel.audio.scaleLut ? `${parseLutCount(panel.audio.scaleLut)} numbers` : "a file of f(1), f(2)…"), () => {
      const p = panel.audio;
      if (p.scaleLut && p.scaleMode !== "lut") { formulaError = null; setScale({ scaleMode: "lut" }); show(); }
      else fileInput.click();
    }, { kind: "lut" }));
  expr.value = panel.audio.scaleExpr;
  expr.oninput = () => {
    const text = expr.value;
    try { compileScale(text); formulaError = null; } catch (e) { formulaError = e.message; show(); return; }
    setScale({ scaleMode: "formula", scaleExpr: text.trim() });
    show();
  };
  fileInput.onchange = async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const nums = parseLut(await file.text());
      lutName = m.dataset.lutName = file.name;
      list.lastChild.lastChild.textContent = file.name;
      formulaError = null;
      setScale({ scaleMode: "lut", scaleLut: nums.join(" ") });
    } catch (e) { formulaError = `${file.name}: ${e.message}`; }
    show();
  };
  hz.oninput = () => { setScale({ beltMaxHz: hzOf(Number(hz.value)) }); show(); };
  minL.oninput = () => { setScale({ beltMinLen: Number(minL.value) }); show(); };
  viewNotes.onclick = () => { scaleView = "notes"; show(); };
  viewLengths.onclick = () => { scaleView = "lengths"; delete histInfo.dataset.pinned; show(); };
  help.innerHTML = "Wavelength of a run of length <code>n</code>; <code>m</code> is the min length, " +
    "which keeps the min-length Hz dial. <code>+ - * / % ** ( )</code>, " +
    `<code>${SCALE_NAMES.funcs.join(" ")}</code>, <code>pi e</code>. ` +
    "Scale functions give the semitones of degree k. A table file: f(1), f(2)… separated by spaces, commas or lines.";
  const close = () => { m.dataset.open = "false"; expr.blur(); };
  m.querySelector("#scale-close").onclick = close;
  let down = false;
  m.onpointerdown = (e) => { down = e.target === m; };
  m.onclick = (e) => { if (e.target === m && down) close(); down = false; };
  delete histInfo.dataset.pinned;
  m.dataset.open = "true";
  show();   // after opening: the histogram measures its canvas
}

const parseLutCount = (text) => { try { return parseLut(text).length; } catch { return 0; } };

function openBakeDialog() {
  const m = document.getElementById("bakemenu");
  const secs = m.querySelector("#bake-seconds"), rate = m.querySelector("#bake-rate");
  const status = m.querySelector("#bake-status"), go = m.querySelector("#bake-go");
  const cancel = m.querySelector("#bake-cancel"), wav = m.querySelector("#bake-wav");
  secs.value = String(bakeOpts?.seconds ?? (Number(secs.value) || BAKE_DEFAULT_SECONDS));
  rate.value = String(bakeOpts?.rate ?? clock.rate);
  const show = (text) => {
    status.textContent = text ?? (`Starts with a Reset. Audio from tick ${panel.audio.startTick}` +
      (panel.audio.fadeMs ? `, fading in over ${panel.audio.fadeMs} ms` : "") + ".\n" + bakeStatus());
    go.disabled = !!baking; cancel.disabled = !baking; wav.disabled = !bake || !!baking;
    syncPreviewBtn();
  };
  const close = () => { stopPreview(); m.dataset.open = "false"; };
  m.querySelector("#bake-play").onclick = () => togglePreview();
  m.querySelector("#bake-close").onclick = close;
  let down = false;
  m.onpointerdown = (e) => { down = e.target === m; };
  m.onclick = (e) => { if (e.target === m && down) close(); down = false; };
  cancel.onclick = () => { if (baking) baking.cancel = true; };
  wav.onclick = () => bake && downloadWav();
  go.onclick = () => {
    const sv = Number(secs.value), rv = Number(rate.value);
    if (!(sv > 0 && sv <= BAKE_MAX_SECONDS)) { show(`Duration must be between 0 and ${BAKE_MAX_SECONDS} s.`); return; }
    if (!(rv >= RATE_MIN && rv <= RATE_MAX)) { show(`Tick rate must be ${RATE_MIN} to ${RATE_MAX}.`); return; }
    if (bakeOpts?.seconds !== sv || bakeOpts?.rate !== rv) { bakeOpts = { seconds: sv, rate: rv }; touchAudio(); }
    // Playing it back needs sound on; this tap is the gesture that may start it.
    if (!audio && !audioStarting) { setAudio(true); storeSound(true); }
    runBake(sv, rv, show);
  };
  show();
  m.dataset.open = "true";
}

async function runBake(seconds, rate, show) {
  if (!sim || baking) return;
  shell.setPaused(true);
  clock.paused = true;
  stopBakedPlay();
  stopPreview(false);
  bake = null;
  sim.reset();
  clock.reset();
  redraw();
  const snap = sim.clone();
  const own = { cancel: false };
  baking = own;
  const startSim = sim, revision = board.revision, rebuilds = sim.stats.rebuilds;
  const params = { ...panel.audio }, key = bakeKey(params), sel = audioSelKey();
  const t = performance.now();
  const { bakeAudio } = await import("./audio-bake.js");
  let res = null;
  try {
    res = await bakeAudio({
      start: snap, params, rate, seconds, sampleRate: audioCtx?.sampleRate || 48000, selection: audioCells(),
      space: currentSpace(),
      onProgress: (f, tick, end) => show(`Baking… ${Math.round(f * 100)}%  (tick ${tick} of ${end})`),
      shouldStop: () => own.cancel || sim !== startSim || board.revision !== revision,
    });
  } catch (e) {
    show(`Bake failed: ${e.message}`);
  }
  baking = null;
  if (!res) { show(res === null ? "Bake cancelled (or the board changed)." : undefined); return; }
  bake = { snap, sim: startSim, revision, rebuilds, rate, key, sel, ...res, buf: null };
  shell.setRate(rate, true);   // play it at the rate it was baked at
  show(`Baked ${seconds} s at ${rate} tps in ${((performance.now() - t) / 1000).toFixed(1)} s. Press play.\n` + bakeStatus());
  redraw();
}

function downloadWav() {
  import("./audio-bake.js").then(({ wavBytes }) => {
    const blob = new Blob([wavBytes(bake.samples, bake.sampleRate)], { type: "audio/wav" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(panel.local.name || "gates").replace(/[^\w.-]+/g, "_")}-${bake.rate}tps-t${bake.t0}.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  });
}

let queued = false;
let lastNow = null;    // the previous playing frame's time, or null
// Stepping stops after this many ms of a frame and drops the rest of the
// ticks due, so a rate the board cannot sustain slows the sim instead of
// starving the frame (and every later frame, as the backlog grows).
const STEP_BUDGET_MS = 12;

// View > fps counter: frames and ticks counted over a half-second window.
const fpsEl = document.getElementById("fps");
// Ticks due but dropped -- by the worker's loop (its clock's running total,
// in every delta) or this thread's step budget -- shown beside the tps
// while there are any, so a rate falling short says whether it was the
// tick that could not keep up.
const fpsWin = { t0: null, frames: 0, ticks: 0, dropped: 0 };
let frameDropped = 0;
function countFrame(now, ticks) {
  if (!view.fps) { fpsEl.hidden = true; fpsWin.t0 = null; return; }
  fpsEl.hidden = false;
  // Paused, frames are drawn only on demand, so a rate would mean nothing.
  if (!sim || clock.paused) { fpsEl.textContent = "paused"; fpsWin.t0 = null; return; }
  if (fpsWin.t0 === null) { Object.assign(fpsWin, { t0: now, frames: 0, ticks: 0, dropped: 0 }); return; }
  fpsWin.frames++; fpsWin.ticks += ticks; fpsWin.dropped += frameDropped;
  const dt = now - fpsWin.t0;
  if (dt >= 500) {
    const dropped = Math.round(fpsWin.dropped * 1000 / dt);
    fpsEl.textContent = `${Math.round(fpsWin.frames * 1000 / dt)} fps · ${Math.round(fpsWin.ticks * 1000 / dt)} tps` +
      (dropped > 0 ? ` · ${dropped} dropped/s` : "");
    Object.assign(fpsWin, { t0: now, frames: 0, ticks: 0, dropped: 0 });
  }
}
// View > look > bloom (bloom.js): imported the first time the intensity is
// raised, so a player who never blooms loads no WebGL. One instance for the
// screen and one for video frames, which are another size. If WebGL2 is
// missing the bloom is simply off.
let bloomMod = null, bloomLoading = false, bloomFailed = false;
const blooms = new Map();
function bloomHook(key) {
  if (!(view.bloom > 0) || bloomFailed) return undefined;
  if (!bloomMod) {
    if (!bloomLoading) {
      bloomLoading = true;
      import("./bloom.js").then(m => { bloomMod = m; redraw(); }, e => { bloomFailed = true; console.warn("bloom", e); });
    }
    return undefined;
  }
  // `src`: the picture to take the glow from, when it is not c's own canvas
  // (motion blur's averaged board).
  return (c, src) => {
    try {
      if (!blooms.has(key)) blooms.set(key, new bloomMod.Bloom());
      blooms.get(key).apply(c, { intensity: view.bloom, cutoff: view.bloomCutoff, radius: view.bloomRadius }, src);
    } catch (e) { bloomFailed = true; console.warn("bloom", e); }
  };
}

// View > die shot (dieshot.js): imported the first time the mode is
// switched on, so off it loads and costs nothing. One instance, for the
// screen and for exports. If WebGL2 is missing or a shader fails, the mode
// says so once and the board draws as usual.
let dieMod = null, dieLoading = false, dieFailed = false, dieShot = null;
function dieHook() {
  if (!view.dieShot || dieFailed) return null;
  if (!dieMod) {
    if (!dieLoading) {
      dieLoading = true;
      import("./dieshot.js").then(m => { dieMod = m; redraw(); },
        e => { dieFailed = true; console.warn("die shot", e); toast("Die shot unavailable."); });
    }
    return null;
  }
  if (!dieShot) {
    try { dieShot = new dieMod.DieShot(); }
    catch (e) { dieFailed = true; console.warn("die shot", e); toast("Die shot unavailable: needs WebGL2."); return null; }
  }
  return dieShot;
}
const dieDials = () => cleanDie(view);

// View > light (lightboard.js): imported the first time it is switched on.
// One instance for the screen, one for video frames. Without WebGPU it says
// so once and the board draws as usual. A WebGPU canvas that takes its
// device down at once (headless Chromium) is given up for reading back.
const LT = { mod: null, state: "off", readback: false, boards: new Map(), ids: new WeakMap(), nextId: 1, lost: 0 };
async function loadLight() {
  LT.state = "loading";
  try {
    LT.mod ||= await import("./lightboard.js");
    const device = await LT.mod.lightDevice(), t0 = performance.now();
    for (const b of LT.boards.values()) b.destroy();
    LT.boards.clear();
    LT.device = device; LT.state = "on";
    device.lost.then((i) => {
      if (i.reason === "destroyed" && performance.now() - t0 < 5000) LT.readback = true;
      LT.state = ++LT.lost > 4 ? "failed" : "off";
      if (LT.state === "failed") toast("Light off: the GPU keeps dropping out.");
      redraw();
    });
  } catch (e) {
    LT.state = "failed"; console.warn("light", e);
    toast(e.message === "needs WebGPU" ? "Light needs WebGPU, which this browser does not have." : "Light unavailable.");
  }
  redraw();
}
const lightReady = () => {
  if (!view.lightOn || view.dieShot) return false;
  if (LT.state === "off") loadLight();
  return LT.state === "on";
};
// A name for an object, to put in a key.
const idOf = (o) => { if (!o) return 0; let i = LT.ids.get(o); if (!i) LT.ids.set(o, i = LT.nextId++); return i; };
// The board as the light sees it: what stands on it and what is lit.
function lightScene(s, lv, on = view) {
  const b = s?.board || board, L = lv?.lists || b, none = [];
  const lists = { structs: on.gates === false ? none : on.sources === false ? L.structs.filter(q => b.T.types[q.type].name !== "source") : L.structs,
                  belts: on.belts === false ? none : L.belts, unders: on.belts === false ? none : L.unders };
  return { board: b, sim: s, lists, rows: Math.max(1, b.rows),
           geomKey: [idOf(b), b.revision, b.styleRev, b.layersRev, idOf(s), s?.rebuilds, idOf(L.structs), idOf(L.belts), on.gates, on.sources, on.belts].join() };
}
// `at`: the time on screen, in ticks; `vcam` the camera; -> a function that
// lights the picture in a canvas, or undefined.
function lightBoard(key) {
  if (!LT.boards.has(key)) LT.boards.set(key, new LT.mod.LightBoard(LT.device, { readback: LT.readback, onPicture: redraw }));
  return LT.boards.get(key);
}
const lightRes = (key) => { const l = cleanLight(view); return key === "video" && l.lightVideoRes !== "same" ? l.lightVideoRes : l.lightRes; };
// A video's map is made before its first frame, and dropped after its last:
// the finest is over a gigabyte.
async function videoLightReady(cams) { if (lightReady()) await lightBoard("video").prepare(cams, lightRes("video")); }
function videoLightDone() { LT.boards.get("video")?.destroy(); LT.boards.delete("video"); }
function lightHook(key, s, vcam, at, rate, lv, still = false) {
  if (!lightReady()) return undefined;
  lightBoard(key);
  const scene = lightScene(s, lv), W = scene.board.width, hidden = lv?.hidden;
  const px = s?.screen && view.pixelAlpha > 0 ? s.screen : null;
  const f = { ...scene, cam: vcam, look: cleanLight(view), res: lightRes(key), status: s ? glStatus(s, at, rate, true) : null, layers: lv?.glTable || null,
    tilesKey: px ? `${px.rev}|${view.pixelMax}|${view.pixelAlpha}` : "",
    tiles: px ? pixelTiles(scene.board, px, view.pixelMax, view.pixelAlpha) : [],
    items: s && view.items !== false ? (fr) => {
      const { pts } = itemPoints(s, Math.min(1, Math.max(0, at - s.tick)), { reach: 0.72, still,
        visible: (x0, y0, x1, y1) => x1 > fr.x0 && y1 > fr.y0 && x0 < fr.x0 + fr.cells && y0 < fr.y0 + fr.cells });
      if (!hidden) return pts;
      const out = [];
      for (let i = 0; i < pts.length; i += 3) if (!hidden[Math.floor(pts[i + 1]) * W + Math.floor(pts[i])]) out.push(pts[i], pts[i + 1], pts[i + 2]);
      return out;
    } : null };
  return (c) => {
    try {
      const b = LT.boards.get(key); b?.apply(c, f);
      if (key === "screen" && b?.shows) panel.setLightInfo(`${b.shows.N} px map, ${b.shows.ppc} px a cell, ${lightMB(b.shows.N)} MB`);
    }
    catch (e) { LT.state = "failed"; console.warn("light", e); toast("Light unavailable."); }
  };
}
// What the board wears while it is lit: a pale floor for light to show on,
// and its own colours rather than the status colours the lamps stand for.
const lightLook = (on) => (on ? { bg: view.lightFloor } : {});
const litPlain = () => lightReady() && !view.lightStatus;

// Export PNG: the view on screen at View > die shot > export scale times
// the screen's resolution, rendered in tiles.
async function exportDie() {
  const die = dieHook();
  if (!die || !board) { toast(view.dieShot ? "The die shot is still loading." : "Switch the die shot on first."); return; }
  const c = ctx.canvas, d = dieDials();
  toast("Rendering the die shot…");
  try {
    const r = await die.exportPng(board, { w: c.width, h: c.height, cw: cam.w, ch: cam.h, cx: cam.cx, cy: cam.cy, zoom: cam.zoom, dpr, die: d }, d.dieExportScale);
    const a = document.createElement("a");
    a.href = URL.createObjectURL(r.blob);
    a.download = `${(panel.local.name || "gates").replace(/[^\w.-]+/g, "_")}-die-${r.w}x${r.h}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    toast(r.scale < d.dieExportScale ? `Exported ${r.w}×${r.h} (scale cut to ${r.scale} to fit).` : `Exported ${r.w}×${r.h}.`);
  } catch (e) { console.warn("die export", e); toast(`Die shot export failed: ${e.message}`); }
  redraw();
}

// --- motion blur -----------------------------------------------------------
//
// View > look > motion blur: k renders a frame, averaged, then bloomed once
// (mblur.js has the timing, blur.js the averaging). At 1 nothing here runs and
// paint() takes its ordinary path. Each sample is the board at its own tick
// and its own camera -- realtime samples on a grid of ticks the worker slices
// its deltas at, the camera interpolated from the last frame's to this one's;
// a video's k samples ending on each frame's tick. Item numbers are in the
// samples (they move); ghosts, selections, boxes, Source values, notes and
// layer labels draw once, sharp, over the mean (render.js `part`).
const MB = {
  accs: new Map(),   // "screen" / "video" -> blur.js Accumulator (each its own size)
  failed: false,
  S: null,           // the sim time the last frame showed
  cam: null,         // the camera it showed, { cx, cy, zoom }
  frameSec: 1 / 60,  // frame interval, smoothed: sets the grid's spacing
  lastFrame: null,
  scam: new Camera(),
  drawn: false,      // this frame's samples are in the "screen" sum
  held: null,        // what the sum holds: { revision, w, h, cam } -- for a frame with no samples
};
const blurSetting = () => Math.max(1, Math.min(64, Math.round(+view.motionBlur || 1)));
function accFor(key) {
  if (MB.failed) return null;
  let a = MB.accs.get(key);
  if (!a) {
    try { a = new Accumulator(); } catch (e) { console.warn("motion blur", e); a = { ok: false }; }
    if (!a.ok) { MB.failed = true; console.warn("motion blur off: needs WebGL2 with EXT_color_buffer_float"); return null; }
    MB.accs.set(key, a);
  }
  return a;
}
// The k this frame renders with: 1 (off) unless the setting is above 1 and
// the accumulator works.
const blurK = () => (blurSetting() > 1 && !view.dieShot && accFor("screen") ? blurSetting() : 1);
// The worker's grid spacing for k, at the clock's rate and the frame rate
// seen lately; 0 when motion blur is off.
const blurGrid = (k) => (k > 1 ? gridSpacing(clock.rate, MB.frameSec, k) : 0);

// One blur sample of the live board, into the "screen" sum: the board part
// of a render at the sample's camera, the sim as it stands, at `at`.
function screenSample(acc, at, sc, lv) {
  const b = bloomHook("screen");
  const plain = litPlain();
  const gT = view.gateStatus && !plain ? gateStatus(sim, at, clock.rate) : null;
  const bT = view.beltStatus && !plain ? beltStatus(sim, at, clock.rate) : null;
  render(ctx, board, sc, dpr, {
    ...view, ...lightLook(lightReady()), part: "board", sim, alpha: Math.min(1, Math.max(0, at - sim.tick)), asciiChars: asciiChars(),
    hide: run ? runCopies().copies.filter(c => c.over).map(c => c.start) : null,
    pixels: sim?.screen ? { screen, alpha: view.pixelAlpha, max: view.pixelMax, textBg: view.pixelTextBg } : null,
    ...layerOpts(lv, gT, bT, false, { s: sim, at, rate: clock.rate }),
    onCapture: b ? (c) => acc.addSample(c.canvas, 0) : null,
  });
  acc.addSample(ctx.canvas, 1);
}

// The mean of a sum into ctx's canvas, then the glow taken from the sum
// without the item numbers (layer 0), if bloom is on.
function blurComposite(c, acc, bloomFn, light) {
  c.save();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalCompositeOperation = "copy";
  c.globalAlpha = 1;
  c.drawImage(acc.resolve(1), 0, 0, c.canvas.width, c.canvas.height);
  c.restore();
  if (light) { light(c); if (bloomFn) bloomFn(c); return; }   // the glow of the lit picture
  if (bloomFn && acc.layers[0].n) bloomFn(c, acc.resolve(0));
}

// A frame's samples. `E` is the sim time the frame shows; `advance(t)`
// brings the sim up to floor(t) (applying the worker's slices, or stepping)
// and `finish()` brings it the rest of the way. Renders into the "screen"
// sum and returns true, or returns false when there is nothing to blur
// (paused with a still camera: an ordinary frame is the same picture).
function blurFrame(k, E, advance, finish) {
  const acc = accFor("screen");
  const cur = { cx: cam.cx, cy: cam.cy, zoom: cam.zoom };
  const S = MB.S, prev = MB.cam || cur;
  // Times and their camera fractions. A frame after a pause, a Reset or a
  // load starts a fresh span (S is only trusted if it is a little behind E).
  let samples = [];
  const g = W.blurG > 0 && workerUsable() ? W.blurG : blurGrid(k);
  if (S !== null && E > S && E - S < 8 * k * g + 4) {
    samples = gridSampleTimes(S, E, g, 2 * k).map(t => ({ t, u: (t - S) / (E - S) }));
  }
  if (!samples.length && camMoved(prev, cur)) {
    for (let i = 0; i < k; i++) samples.push({ t: E, u: (i + 1) / k });
  }
  if (!samples.length) {
    finish();
    // Playing, but no grid point fell in this frame (the worker's next
    // delta had not come): show the last frame's mean again rather than a
    // sharp frame, which between blurred ones reads as flicker. Only for
    // the same board, size and camera, so nothing stale is ever shown.
    const h = MB.held;
    return !clock.paused && !!h && h.revision === board.revision && h.w === ctx.canvas.width && h.h === ctx.canvas.height && !camMoved(h.cam, cur);
  }
  const lv = layerView();
  acc.begin(ctx.canvas.width, ctx.canvas.height);
  MB.scam.resize(cam.w, cam.h);
  P.begin("blur samples");
  for (const { t, u } of samples) {
    advance(t);
    Object.assign(MB.scam, lerpCam(prev, cur, Math.min(1, Math.max(0, u))));
    screenSample(acc, t, MB.scam, lv);
  }
  P.end();
  finish();
  MB.held = { revision: board.revision, w: ctx.canvas.width, h: ctx.canvas.height, cam: cur };
  return true;
}

// Debug > GPU sync: wait for `canvas` to finish rasterising, by copying
// one pixel of it into a 1x1 canvas of its own and reading that back.
// Never getImageData() on the board's canvas itself: Chrome counts
// readbacks and, past a few, moves that canvas to CPU (software) drawing
// for good -- so ticking GPU sync once left the whole board slow until a
// reload, unticked or not.
let syncCanvas = null;
function gpuSync(canvas) {
  if (!syncCanvas) syncCanvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (syncCanvas.canvas.width !== 1) { syncCanvas.canvas.width = 1; syncCanvas.canvas.height = 1; }
  syncCanvas.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
  return syncCanvas.getImageData(0, 0, 1, 1);
}

// Debug > profile frames (prof.js): the timing tree over the board, a
// report a second. Paused, nothing paints on its own, so a report needs
// the sim playing or the board being moved.
const profEl = document.getElementById("prof");
// Debug > wake list (sim.js): kept across board loads, not across sessions.
let wakeList = true;
P.prof.onReport = (r) => { profEl.textContent = P.formatReport(r); };
function setProfiling(on, gpuSync = false) {
  P.prof.on = on;
  P.prof.gpuSync = gpuSync;
  profEl.hidden = !on;
  profEl.textContent = P.formatReport(null);
  redraw();
}

// --- the simulation's worker (simhost.js, simworker.js) ----------------------
//
// While the sim plays, the ticking happens on a worker thread, so the tick
// rate is not capped by how long a frame takes to draw, and `sim` here is
// its MIRROR: each frame applies the worker's delta to it, and everything
// that reads the sim -- the renderer, the forecast, status colours, Status,
// bakes, video -- reads the mirror. simhost.js has the protocol and why it
// is exact; tests/worker.test.mjs holds the mirror to a reference timeline.
//
// The main thread still steps the mirror itself while a baked soundtrack
// plays (the audio clock decides the tick, frame by frame), and whenever the
// worker is off (Debug > sim worker) or failed to start. Taking over drops
// anything the worker sent since (a new epoch); handing back sends the
// mirror's whole state first (`ahead`).
const W = {
  worker: null, ready: false, failed: false,
  epoch: 0,          // bumped by every board or state message; a delta from another is dropped
  running: false,    // told to play
  pulling: false,    // a delta asked for and not yet back
  delta: null,       // the latest delta, applied at the top of the next paint
  ahead: false,      // the mirror moved on without the worker: send it the state before it runs
  rate: 0, pixels: null, sleeping: null, fast: null, wasm: null, audioGen: null, gainGen: null,
  audioLink: null,   // the audio engine whose synth the worker sends ticks to directly
  blurG: 0,          // motion blur's grid spacing as last sent (0: off)
  dropped: null,     // the worker's dropped-tick total in its last delta (the fps counter's dropped/s)
  queue: null,       // this frame's deltas, held for motion blur to step through
};
let workerWanted = true;   // Debug > sim worker
// Debug > fast tick: the worker ticks with fastsim.js's FastSim when it can
// (see simhost.js refresh()), the same ticks as Sim's at several times the
// speed. Off, it ticks Sim, for comparing.
let fastWanted = true;
// Debug > wasm tick: that FastSim in WebAssembly (wasmsim.js), when the
// module loaded; off, in JS, for comparing. The module is compiled once, at
// start, here (bakes and videos) and in the worker.
let wasmWanted = true;
loadWasm();
function startWorker() {
  if (W.worker || W.failed || typeof Worker === "undefined") return;
  try {
    W.worker = new Worker("simworker.js", { type: "module" });
  } catch (e) { workerFailed(e); return; }
  W.worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "ready") { W.ready = true; if (sim) workerBoard(true); redraw(); }
    else if (m.type === "error") workerFailed(new Error(m.message));
    else if (m.type === "delta") { W.pulling = false; if (m.epoch === W.epoch) { W.delta = m; redraw(); } }
  };
  W.worker.onerror = (e) => workerFailed(e);
}
function workerFailed(e) {
  console.warn("sim worker off:", e?.message || e);
  W.failed = true; W.ready = false; W.running = false; W.delta = null;
  W.worker?.terminate();
  W.worker = null;
}
const workerUsable = () => W.ready && !W.failed && workerWanted;
function wpost(m) {
  const { transfer, ...rest } = m;
  W.worker.postMessage(rest, transfer || []);
}
// The board, after a rebuild here: the worker rebuilds the same way. A new
// board (or a worker just started) also gets the mirror's whole state and
// every setting afresh.
function workerBoard(fresh, alloc = sim.lastAlloc) {
  if (!W.ready || W.failed) return;
  // Paused here but not yet told (a Bake pauses and resets in one go): it
  // stops before the board, or it would tick the new one past where the
  // mirror stands. Its reply carries the old epoch and is dropped.
  if (fresh || (W.running && clock.paused)) { wpost({ type: "pause" }); W.running = false; }
  wpost({ ...boardMessage(sim, alloc, fresh), epoch: ++W.epoch });
  if (fresh) wpost({ ...exportFull(sim), epoch: W.epoch });
  W.delta = null; W.pulling = false; W.ahead = false;
  if (fresh) { W.pixels = W.sleeping = W.fast = W.wasm = W.truth = W.audioGen = W.gainGen = null; W.blurG = 0; }
}
// The main thread changed the sim's state itself (stepped it, restored a
// bake's state): anything the worker sends from before is stale, and it
// needs this state before it next runs.
function mirrorMoved() {
  if (!W.ready) return;
  W.epoch++;
  W.delta = null;
  W.ahead = true;
  // The new state reaches the worker only when it is next told to play
  // (workerFrame()), so a worker still ticking must stop: otherwise every
  // delta it sends carries the old epoch and is dropped, and the mirror
  // sits on the restored tick for good. Reset while playing did exactly
  // that whenever it restored a snapshot (a script's tick 0, a bake's)
  // rather than rebuilding -- the presentation preview froze a second in,
  // once the glide between deltas ran out.
  if (W.running && !W.failed) { wpost({ type: "pause" }); W.running = false; }
}
// The worker's view of the settings the tick depends on: the Pixel screen,
// the wake list, the audio recorder's configuration.
function workerSettings() {
  const px = !!sim.screen;
  if (W.pixels !== px) { wpost({ type: "pixels", on: px }); W.pixels = px; }
  if (W.sleeping !== wakeList) { wpost({ type: "sleeping", on: wakeList }); W.sleeping = wakeList; }
  if (W.fast !== fastWanted) { wpost({ type: "fast", on: fastWanted }); W.fast = fastWanted; }
  if (W.wasm !== wasmWanted) { wpost({ type: "wasm", on: wasmWanted }); W.wasm = wasmWanted; }
  if (W.truth !== sim.truthOn) { wpost({ type: "truth", on: sim.truthOn }); W.truth = sim.truthOn; }
  // A line from the worker straight into the synth (audio.js tickPort()),
  // so ticks reach it every few ms rather than once a frame through here.
  if ((audio || null) !== W.audioLink) {
    if (audio) {
      const port = audio.tickPort();
      W.worker.postMessage({ type: "audioport", port }, [port]);
    } else wpost({ type: "audioport", port: null });
    W.audioLink = audio || null;
  }
  const rec = audio && !bakedPlay ? audio.rec : null;
  if (rec) {
    rec.ensure(sim);
    if (rec.cfgGen !== W.audioGen || rec.gainGen !== W.gainGen) {
      wpost({ type: "audio", cfg: rec.tapConfig(sim) });
      W.audioGen = rec.cfgGen; W.gainGen = rec.gainGen;
    }
  } else if (W.audioGen !== null) {
    wpost({ type: "audio", cfg: null });
    W.audioGen = W.gainGen = null;
  }
}
// One frame with the worker: apply what it sent, keep it playing at the
// clock's rate (or paused), ask for the next delta. Returns the ticks the
// mirror moved on by. With `hold` (motion blur), the deltas -- its slices,
// then the delta itself -- are left in W.queue for blurFrame() to step the
// mirror through, sample by sample.
function workerFrame(hold = false, k = 1) {
  let ran = 0;
  workerSettings();
  // Motion blur's grid: resent only when it moves by a tenth, since every
  // change shifts the grid the worker slices on.
  const g = blurGrid(k);
  if ((g > 0) !== (W.blurG > 0) || (g > 0 && Math.abs(g - W.blurG) > 0.1 * W.blurG)) {
    wpost({ type: "blur", g });
    W.blurG = g;
  }
  const d = W.delta;
  W.queue = null;
  if (d) {
    W.delta = null;
    const t0 = sim.tick;
    const list = d.chunks?.length ? [...d.chunks, d] : [d];
    if (hold) W.queue = list;
    else for (const x of list) applyDelta(sim, x, sim.screen);
    // Presses and keys the worker applied, at the ticks they landed on.
    if (d.inputs && scriptRec) for (const [t, kind, row, v] of d.inputs) scriptInput(t, kind, row, v);
    if (audio && !bakedPlay) audio.rec.ingest(d.audio);
    ran = Math.max(0, d.tick - t0);
    W.at = d.at; W.frac = d.frac;
    if (W.dropped !== null && d.dropped >= W.dropped) frameDropped += d.dropped - W.dropped;
    W.dropped = d.dropped ?? null;
  }
  if (!clock.paused) {
    if (!W.running) {
      if (W.ahead) { wpost({ ...exportFull(sim), epoch: ++W.epoch }); W.ahead = false; }
      wpost({ type: "play", rate: clock.rate, frac: clock.frac });
      W.running = true; W.rate = clock.rate; W.at = null;
    } else if (W.rate !== clock.rate) {
      wpost({ type: "rate", rate: clock.rate });
      W.rate = clock.rate;
    }
    if (!W.pulling) { wpost({ type: "pull" }); W.pulling = true; }
    // Alpha: how far into the next tick the worker had banked when it
    // answered, plus the time since -- so items glide between deltas rather
    // than stepping by a frame's worth -- and never past that next tick,
    // which the mirror does not have yet.
    if (W.at) clock.frac = Math.min(1, W.frac + Math.max(0, performance.timeOrigin + performance.now() - W.at) / 1000 * clock.rate);
  } else if (W.running) {
    wpost({ type: "pause" });    // its last delta comes back and is applied
    W.running = false;
  }
  return ran;
}

function redraw() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(paint);
}

function paint(now) {
  queued = false;
  P.frameStart(now);
  P.begin("paint");
  let ran = 0;
  frameDropped = 0;
  // The frame interval, smoothed (motion blur's grid follows it).
  if (MB.lastFrame !== null) {
    const dt = Math.min(0.1, Math.max(1 / 240, (now - MB.lastFrame) / 1000));
    MB.frameSec += (dt - MB.frameSec) * 0.1;
  }
  MB.lastFrame = now;
  MB.drawn = false;
  const k = sim ? blurK() : 1;
  if (sim) {
    // An edit since the last frame re-derives the runs and starts fresh --
    // here rather than at each edit site, so no edit path can forget it.
    P.span("sync", () => sim.sync());
    // Truthiness is recorded only while something reads it: View's colours
    // or Audio's split (Sim.truthOn).
    sim.truthOn = !!view.truthiness || !!view.lightOn || !!(audio && panel.audio.truthAudio);
    P.begin("step");
    const viaWorker = workerUsable() && !(!clock.paused && bakePlayable());
    if (!viaWorker && W.running) {
      // The main thread takes over: the worker pauses, and whatever it had
      // done since its last delta is dropped.
      wpost({ type: "pause" });
      W.running = false;
      mirrorMoved();
    }
    // Motion blur steps the sim through the frame's ticks itself, drawing a
    // sample at each grid point on the way (blurFrame()); off, each path
    // below is exactly what it was.
    const tick0 = sim.tick;
    if (viaWorker) {
      ran = workerFrame(k > 1, k);
      if (bakedPlay) stopBakedPlay();
      if (k > 1) {
        const q = W.queue || [];
        const end = q.length ? q[q.length - 1].tick : sim.tick;
        const applyUpTo = (t) => { while (q.length && q[0].tick <= Math.floor(t)) applyDelta(sim, q.shift(), sim.screen); };
        MB.drawn = blurFrame(k, end + clock.frac, applyUpTo, () => applyUpTo(Infinity));
        W.queue = null;
      }
    } else if (!clock.paused && bakePlayable()) {
      // Baked: step to the tick being heard. The buffer runs on its own
      // clock, so falling behind costs frames, never sync.
      if (!bakedPlay) startBakedPlay();
      const target = Math.min(bakedTick(), bake.end);
      const t0 = performance.now();
      const stepTo = (t) => { while (sim.tick < Math.floor(t) && performance.now() - t0 < BAKED_BUDGET_MS) sim.step(); };
      if (k > 1) MB.drawn = blurFrame(k, target, stepTo, () => stepTo(target));
      else stepTo(target);
      ran = sim.tick - tick0;
      clock.frac = Math.min(1, Math.max(0, target - sim.tick));
      if (ran) mirrorMoved();
    } else if (!clock.paused) {
      if (bakedPlay) stopBakedPlay();   // out of the baked stretch: realtime from here
      // A stalled frame (a backgrounded tab) is clamped, and the clock caps
      // the backlog too, so coming back never freezes to catch up.
      const dt = lastNow === null ? 0 : Math.min(0.25, (now - lastNow) / 1000);
      const n = clock.advance(dt);
      const t0 = performance.now(), last = tick0 + n;
      // Stepping within the frame's budget; what does not fit is dropped.
      const stepTo = (t) => {
        const want = Math.min(last, Math.floor(t));
        while (sim.tick < want) {
          if (sim.tick > tick0 && performance.now() - t0 > STEP_BUDGET_MS) return;
          sim.step();
        }
      };
      if (k > 1) MB.drawn = blurFrame(k, last + clock.frac, stepTo, () => stepTo(last));
      else stepTo(last);
      ran = sim.tick - tick0;
      if (ran < n) { clock.dropped += n - ran; frameDropped += n - ran; }
      if (ran) mirrorMoved();
    } else if (k > 1) {
      // Paused: still a blur while the camera moves.
      MB.drawn = blurFrame(k, sim.tick + clock.alpha, () => {}, () => {});
    }
    P.end();
    shell.setTick(sim.tick);
    if (inspectRow >= 0) P.span("liveText", () => panel.setLive(liveText(inspectRow)));
    // A keyboard's waiting count moves as the worker's deltas land.
    if (isKeyboard(inspectRow)) {
      const iv = shell.state.inspectValue;
      if (iv?.kind === "keyboard" && iv.waiting !== sim.keysWaiting(inspectRow)) shell.setInspectValue(handValueOf(inspectRow));
    }
  }
  P.begin("misc");
  driveDryRun();
  recordFrame();
  driveFollow();
  syncScriptPanel();
  presenter?.frame();
  checkSoundSel();
  // Ship this frame's ticks to the audio thread; paused, let it fall silent.
  if (audio) {
    if (clock.paused) stopBakedPlay();
    if (bakedPlay) { /* the buffer is playing */ }
    else if (sim && !clock.paused) audio.rec.flush(clock.rate);
    else audio.rec.stop();
  }
  lastNow = sim && !clock.paused ? now : null;
  countFrame(now, ran);
  P.end();
  P.span("recordStep", recordStep);
  P.span("syncSpace", syncSpace);
  const t0 = performance.now();
  P.begin("prep");
  const info = board ? board.describe(inspectRow) : null;
  const ghosts = [
    selGhost(),
    // The run's own start and tip are ringed; its copies are not.
    ...(run ? runCopies().copies.map((c, k) => ({ ...ghostOf(c.plan, c.over), force: forceOn, ...(k === 0 ? { start: c.start, end: c.end } : {}) }))
        : placements().map(pl => { const g = placeGhost(pl); return g && { ...g, force: forceOn }; })),
    boxRect ? { rect: boxRect } : null,
  ];
  // The belt a run starts on draws only as the run's ghost, at its new facing.
  const hide = run ? runCopies().copies.filter(c => c.over).map(c => c.start) : null;
  P.end();
  const lv = P.span("layerView", layerView);
  // With the GL renderer the board's status colours are worked out in its
  // shaders from per-tick data (glStatus()), so the per-frame colour maps
  // are not built: the machines' only Canvas reader left is the keys on
  // top, which ask lazily, and no placed belt is drawn by Canvas.
  // A die shot draws the board itself, so none of the board pass's colours
  // are worked out; null while dieshot.js loads (the board draws as usual).
  const die = dieHook();
  const gl = die ? null : screenGL();
  const plain = !die && litPlain();   // lit: the lamps say what the status colours would
  const lightFn = die ? undefined : lightHook("screen", sim, cam, sim ? sim.tick + clock.alpha : 0, clock.rate, lv, !clock.paused && clock.rate * MB.frameSec > 2);
  const gTint = die || plain ? null : !view.gateStatus ? null : gl ? lazyGateStatus() : P.span("gateStatus", () => gateStatus());
  const bTint = view.beltStatus && !gl && !die && !plain ? P.span("beltStatus", () => beltStatus()) : null;
  P.begin("render");
  // Motion blur drew this frame's samples already: their mean, bloomed, then
  // the sharp marks over it. Otherwise the ordinary whole render.
  if (MB.drawn) P.span("blur composite", () => blurComposite(ctx, MB.accs.get("screen"), bloomHook("screen"), lightFn));
  // What render() is handed, in its own span: building it calls helpers
  // that walk the board (the layer labels' activity, the audio box...),
  // which otherwise read as unexplained time inside `render`.
  const S = (name, fn) => P.span(name, fn);
  const opts = S("args", () => ({ ...view, ...lightLook(lightFn), gl, light: lightFn, selected: info,
                                glStatus: gl && sim && !plain ? S("glStatus", () => glStatus(sim, sim.tick + clock.alpha, clock.rate)) : null,
                                glLayers: gl ? lv?.glTable || null : null, ghosts, sim, alpha: clock.alpha, hide,
                                // More than two ticks a frame: items drawn as the state has them,
                                // with no forecast (flow.js `still`) -- animating one tick of
                                // hundreds is invisible, and the forecast is a whole extra step.
                                itemsStill: !clock.paused && clock.rate * MB.frameSec > 2,
                                vector: S("vectorMarks", vectorMarks), asciiChars: asciiChars(),
                                indexLabels: S("indexLabels", indexLabels), noteSel: noteEdit, noteGrips: labelHeld(),
                                buttonGrips: shell?.state.mode === "build" ? S("buttonBoxes", buttonBoxes) : null,
                                ghostNotes: S("ghostNotes", ghostNotes),
                                pixels: sim?.screen ? { screen, alpha: view.pixelAlpha, max: view.pixelMax, textBg: view.pixelTextBg } : null,
                                frameBoxes: S("videoBoxes", videoBoxes),
                                soundSpace: S("spaceMarks", spaceMarks), micMark: micMark(),
                                ...S("layerOpts", () => layerOpts(lv, gTint, bTint)),
                                layerLabelHits: labelHits = [], layerLabelSel: labelSel,
                                part: MB.drawn ? "overlay" : null,
                                onWorld: bloomHook("screen"),
                                ...(die ? { die, dieDials: dieDials(), labels: false, onWorld: undefined,
                                            itemText: view.dieItems && view.itemText !== false } : { die: null }) }));
  render(ctx, board, cam, dpr, opts);
  // What this frame showed, for the next one's span (kept with blur off
  // too, so switching it on mid-play starts from here).
  MB.S = sim ? sim.tick + clock.alpha : null;
  MB.cam = { cx: cam.cx, cy: cam.cy, zoom: cam.zoom };
  // Debug > GPU sync: wait for the canvas to finish rasterising, so the
  // pixel cost shows up as a number (prof.js).
  if (P.prof.on && P.prof.gpuSync) P.span("gpu sync", () => gpuSync(ctx.canvas));
  P.end();
  P.span("layerPanel", () => syncLayerPanel(lv));
  debug.renderMs = performance.now() - t0;
  P.end();
  if (sim && !clock.paused) redraw();
}

// --- undo ------------------------------------------------------------------

// Commit the board as a new step if it changed since the last one and is
// stable. Called every frame, so all the edits one gesture makes in one go
// (clearing the way, then building) are one step.
// The board's edit key: entities and labels both. A label edit is an undo
// step but not a board edit -- it must not restart the simulation.
const editKey = () => `${board.revision}/${board.notesRev}/${board.layersRev}/${board.styleRev}`;

function recordStep() {
  if (!board || sel || editKey() === committed) return;
  // A label being dragged or typed into is a change in progress too: one
  // step when the drag ends or the editor closes, not one per frame.
  if (grab?.note || grab?.layerLabel || noteEdit >= 0) return;
  history.commit(board.snapshot());
  committed = editKey();
  edited = true;   // the autosaves may write from now on
  syncHistory();
  prepareSave();
}

function syncHistory() {
  // Something lifted is an uncommitted change Undo can throw away.
  shell.setHistory(!!sel || (!!board && editKey() !== committed) || history.canUndo, history.canRedo);
}

// Put a history state back. Whatever was in progress -- a run, a ghost, a
// lifted selection -- is dropped: it belonged to the board being replaced.
function restoreState(state) {
  run = null;
  place = null;
  grab = null;
  boxRect = null;
  sel = null;
  shell.setSelection(0);
  if (shell.state.pasteStamp !== null) shell.setPasting(null);
  board.restore(state);
  noteEdit = -1;
  committed = editKey();
  if (inspectRow >= 0 && !board.describe(inspectRow)) inspect(-1);
  else syncInspect();
  syncBar();
  syncHistory();
}

function undo() {
  if (!board) return;
  // An uncommitted change (something lifted, or an edit not yet recorded)
  // is undone first, back to the current state.
  if (sel || editKey() !== committed) { restoreState(history.current); return; }
  const s = history.undo();
  if (s) restoreState(s);
}

function redo() {
  if (!board) return;
  if (sel || editKey() !== committed) return;
  const s = history.redo();
  if (s) restoreState(s);
}

// The checkpoint is the board as it stands. Something lifted is put down
// first, so the checkpoint is a whole board.
function checkpoint() {
  if (!board) return;
  dropAll();
  recordStep();
  history.setCheckpoint(history.current);
  syncHistory();
}

// --- the GL renderer ------------------------------------------------------------
//
// Dev > GL renderer: the screen's board pass in WebGL2 (glboard.js). Made on
// first use; if WebGL2 is missing or a shader fails, it stays off for the
// session and says so once, and the Canvas pass draws as before.
let glScreen = null, glFailed = false;
function screenGL() {
  if (!TUNE.glRender || glFailed) return null;
  if (!glScreen) {
    try { glScreen = new GLBoard(); }
    catch (e) { glFailed = true; console.warn("GL renderer unavailable:", e); toast("GL renderer unavailable: drawing with Canvas."); return null; }
  }
  return glScreen;
}

// --- layers -------------------------------------------------------------------
//
// layers.js is the model; the table lives on the board (board.layers) so it
// rides in snapshots and saves, and each entity's tag in its row. While
// View > layers is off, layers change nothing: everything is drawn and
// everything can be touched (new entities still go on the current layer).
//
// Every interaction that finds an entity under a cell goes through
// pickAt() -- an inactive layer's entities are not there to select, run
// over, force-build through or match -- and the Hand's inspect through
// seeAt(), which also skips hidden layers but lets an inactive entity be
// inspected, read only, so its layer can be made current.

const layersOn = () => !!board && view.layers === true;

function pickable(row) {
  return row >= 0 && (!layersOn() || isActive(board.layers, board.layerOf(row)));
}
function pickAt(x, y) { const r = board.entityAt(x, y); return pickable(r) ? r : -1; }
function seeAt(x, y) {
  const r = board.entityAt(x, y);
  return r >= 0 && (!layersOn() || isVisible(board.layers, board.layerOf(r))) ? r : -1;
}

// What the layers mean for drawing, rebuilt only when the board, the table
// or its view changed -- not per frame: the visible lists (only while
// something is hidden), the hidden-cell mask for items, each layer's label
// at its centre of mass, and the tints. A tint blends the layer's colour
// over whatever the entity would otherwise wear (its own colour, or a
// status colour), by that layer's own amount.
let lvCache = null;
function layerView() {
  if (!layersOn()) return null;
  const t = board.layers;
  // View > layer status > layer override: a status colour fades toward
  // itself in the layer's hue, by the layer's tint, instead of toward the
  // layer's colour.
  const hueOn = !!view.layerHue;
  // View > layer status > min brightness on solo: while some layer is
  // inactive, a status colour on an active layer is at least this bright
  // (its value lifted, hue and saturation kept), so even the idle parts of
  // what is soloed stand out from the washed-out rest.
  // Presenting, it is the tap's solo alone (soloLayer()): off with nothing
  // soloed, whatever the view leaves inactive or hidden, and then only the
  // soloed layer -- the one active layer -- is lifted.
  const soloOn = presenting ? !!soloedLayer() : t.list.some(l => !isActive(t, l.id));
  const solo = view.layerSoloMin > 0 && soloOn ? Math.min(1, view.layerSoloMin) : 0;
  const key = `${board.revision}/${board.layersRev}/${hueOn}/${solo}/${JSON.stringify(t)}`;
  if (lvCache?.board === board && lvCache.key === key) return lvCache.lv;
  const stats = layerStats(board, t);
  const vis = (row) => isVisible(t, board.layerOf(row));
  const lists = stats.hidden ? {
    belts: board.belts.filter(b => vis(b.row)),
    unders: board.unders.filter(u => vis(u.row)),
    structs: board.structs.filter(st => vis(st.row)),
  } : null;
  const tints = new Map();
  for (const l of t.list) if (l.colour && l.tint > 0 && isVisible(t, l.id)) tints.set(l.id, { rgb: hexRgb(l.colour), hsv: rgbToHsv(hexRgb(l.colour)), k: l.tint });
  // What a tint does to one colour: with the override on, a status colour
  // goes toward its own hue-locked self; anything else (no status colour:
  // a machine's own, a keyboard, status colours off) toward the layer's.
  const tinted = (tt, base, isStatus) =>
    mix(base, hueOn && isStatus ? hueLock(base, tt.hsv) : tt.rgb, tt.k);
  // A status colour as drawn: tinted, then lifted to the solo floor.
  // `null` when it would be drawn as it is.
  const touched = (id) => tints.has(id) || (solo > 0 && isActive(t, id));
  const shade = (id, base, isStatus) => {
    const tt = tints.get(id);
    let c = tt ? tinted(tt, base, isStatus) : base;
    if (isStatus && solo > 0 && isActive(t, id)) c = liftValue(c, solo);
    return c;
  };
  // Each label at its layer's centre of mass plus the offset the player
  // dragged it to -- unless labels are switched off as a whole.
  const labels = [];
  for (const l of t.showLabels === false ? [] : t.list) {
    if (l.id === BACKGROUND || !(l.label > 0) || !isVisible(t, l.id)) continue;
    const c = stats.centres.get(l.id);
    if (c) labels.push({ id: l.id, x: c[0] + (l.labelDx || 0), y: c[1] + (l.labelDy || 0), text: l.name, colour: l.colour, size: l.label });
  }
  // Blended colours, memoised per layer: [status?][layer id] -> Map(base ->
  // blended). Keyed on what the caller already holds -- a css string for a
  // belt, the palette's own rgb array for a machine -- so a lookup per frame
  // builds nothing: no key string per belt, and a machine gets back the same
  // array every frame, which render.js's cssOf() memo (by identity) then
  // turns into a string once rather than once a frame.
  const memo = [new Map(), new Map()];
  // Each belt or underground cell's layer, built on first use and kept with
  // this view: a belt's tint then reads one array instead of the grid word,
  // its row and the row's layer slot, per belt per frame.
  let beltLayerArr = null;
  const beltLayers = () => {
    if (beltLayerArr) return beltLayerArr;
    const W = board.width, a = new Int32Array(W * board.height);
    for (const list of [board.belts, board.unders]) for (const b of list) a[b.y * W + b.x] = board.layerOf(b.row);
    return (beltLayerArr = a);
  };
  const memoFor = (id, isStatus) => {
    const m = memo[isStatus ? 1 : 0];
    let byBase = m.get(id);
    if (!byBase) m.set(id, byBase = new Map());
    return byBase;
  };
  const blend = (id, base, isStatus) => {
    const byBase = memoFor(id, isStatus);
    let c = byBase.get(base);
    if (!c) byBase.set(base, c = rgbCss(shade(id, parseCss(base) || [0.46, 0.47, 0.52], isStatus)));
    return c;
  };
  const shadeRgb = (id, base, isStatus) => {
    const byBase = memoFor(id, isStatus);
    let c = byBase.get(base);
    if (!c) byBase.set(base, c = shade(id, base, isStatus));
    return c;
  };
  // Visible but inactive: what cannot be touched, washed out so it reads as
  // such. Cell rects for the one batched pass, plus the rows and cells the
  // renderer's screen-space text (Source values, item numbers) fades by.
  let dim = null;
  if (t.list.some(l => isVisible(t, l.id) && !isActive(t, l.id))) {
    const W = board.width, cells = new Uint8Array(W * board.height), rows = new Set(), rects = [];
    const dimmed = (row) => { const id = board.layerOf(row); return isVisible(t, id) && !isActive(t, id); };
    const add = (row, x, y, w, h) => {
      if (!dimmed(row)) return;
      rows.add(row);
      rects.push([x, y, w, h]);
      for (let dy = 0; dy < h; dy++) cells.fill(1, (y + dy) * W + x, (y + dy) * W + x + w);
    };
    for (const b of board.belts) add(b.row, b.x, b.y, 1, 1);
    for (const u of board.unders) add(u.row, u.x, u.y, 1, 1);
    for (const st of board.structs) add(st.row, st.x, st.y, st.w, st.h);
    dim = { rects, rows, cells };
  }
  // The tints as a table for the GL renderer's shade() (glboard.js): per
  // layer id, the tint (rgb, amount -- 0 when it does not tint) and the
  // layer colour's hsv with its active flag.
  const top = t.list.reduce((m, l) => Math.max(m, l.id), 0);
  const table = new Float32Array((top + 1) * 8);
  for (const l of t.list) {
    const tt = tints.get(l.id), o = l.id * 8;
    if (tt) table.set([tt.rgb[0], tt.rgb[1], tt.rgb[2], tt.k], o);
    const hsv = l.colour ? rgbToHsv(hexRgb(l.colour)) : [0, 0, 0];
    table.set([hsv[0], hsv[1], hsv[2], isActive(t, l.id) ? 1 : 0], o + 4);
  }
  const glTable = { data: table, key, hueOn, solo };
  const lv = {
    lists, labels, stats, dim, hidden: stats.hidden, glTable,
    // `status`: View > gate status colours' row -> rgb map, or null.
    // Returns a lookup (`get(row)`, all render.js asks of it), answered
    // lazily: only the machines actually drawn -- culled -- are asked about,
    // and the status map being a new object every frame while playing costs
    // nothing, since the tinted colours are memoised by layer and colour.
    gateTint(status) {
      if (!tints.size && !(solo > 0 && status)) return status;
      return {
        get(row) {
          const id = board.layerOf(row), sc = status?.get(row);
          if (!tints.has(id) && !(sc && solo > 0 && isActive(t, id))) return sc;
          return shadeRgb(id, sc || T.types[board.field(row, T.entity.F_TYPE) | 0]?.colour || [0.5, 0.5, 0.5], !!sc);
        },
      };
    },
    // `status`: View > belt status colours' (x, y) -> css, or null.
    // `base`: the belt's (or underground end's) own colour.
    beltTint(status, base) {
      if (!tints.size && !(solo > 0 && status)) return status;
      const W = board.width, at = beltLayers();
      return (x, y) => {
        const s0 = status?.(x, y) || null;
        const id = at[y * W + x];
        return tints.has(id) || (s0 && touched(id)) ? blend(id, s0 || base, !!s0) : s0;
      };
    },
  };
  lvCache = { board, key, lv };
  return lv;
}

// --- layer labels in the Hand ------------------------------------------------
//
// A tap on a layer label picks it up (outlined); a drag from it then moves
// it, as an offset in cells from its layer's centre of mass, which it keeps
// as the layer's membership changes. Any other tap, leaving the Hand, or
// switching labels or layers off puts it down. Hit-tested against the boxes
// the last render drew (`labelHits`), since only drawing knows the text's
// measured size; the topmost (last drawn) wins.
let labelSel = null;     // the picked-up label's layer id, or null
let labelHits = [];

function layerLabelHit(sx, sy) {
  if (!layersOn()) return null;
  for (let i = labelHits.length - 1; i >= 0; i--) {
    const h = labelHits[i];
    if (sx >= h.x0 && sx <= h.x1 && sy >= h.y0 && sy <= h.y1) return h.id;
  }
  return null;
}

function selectLayerLabel(id) {
  labelSel = id;
  redraw();
}

// What a layer view adds to a render: tints over the status colours (or in
// their place), the visible lists, the hidden-cell mask and the labels.
// One place, so the screen and a video frame cannot draw layers differently.
// `forVideo`: the inactive washout is left out -- what can be touched is an
// editing matter, like the selection and the ghosts.
// `time`: the sim the labels' activity is read from, the time on screen in
// ticks and its ticks a second (a video's own).
function layerOpts(lv, gTint, bTint, forVideo = false,
                   time = { s: sim, at: sim ? sim.tick + clock.alpha : 0, rate: clock.rate }) {
  return {
    dim: !forVideo && lv?.dim || null,
    gateTint: lv ? lv.gateTint(gTint) : gTint,
    beltTint: lv ? lv.beltTint(bTint, BASE_COLOURS.belt) : bTint,
    underTint: lv ? lv.beltTint(bTint, BASE_COLOURS.under) : null,
    lists: lv?.lists || null, hiddenCells: lv?.hidden || null,
    layerLabels: layerLabelLook(lv, time.s, time.at, time.rate, forVideo),
    layerTitle: forVideo ? null : soloTitle(),
  };
}

// The panel's model, pushed every frame (the panel redraws only on change).
// Counts include what is lifted in the selection, so Adopt shows at once.
function syncLayerPanel(lv = layerView()) {
  if (!layerPanel) return;
  // View > layers menu hides the box alone; the tints and labels stay.
  layerPanel.show(layersOn() && view.layersMenu !== false);
  shell.setInspectLayer(inspectLayerOf(inspectRow));
  if (!lv) return;
  const t = board.layers;
  const counts = new Map(lv.stats.counts);
  if (sel) {
    for (const e of sel.stamp.entries) {
      const id = byId(t, e.layer) ? e.layer : BACKGROUND;
      counts.set(id, (counts.get(id) || 0) + 1);
    }
  }
  // The sliders show the current layer's values -- or, with Background
  // current, the first active layer's, since that is what they would move.
  const cur = byId(t, t.current);
  const ref = cur && cur.id !== BACKGROUND ? cur : t.list.find(l => l.id !== BACKGROUND && isActive(t, l.id));
  layerPanel.update({
    rows: t.list.map(l => ({ id: l.id, name: l.name, colour: l.colour, visible: isVisible(t, l.id),
                             active: isActive(t, l.id), muted: l.muted === true, current: l.id === t.current,
                             count: counts.get(l.id) || 0 })),
    muting: !!panel.audio.layerMute,
    tint: ref?.tint ?? 0, labelsOn: t.showLabels !== false,
    // The label slider shows and sets the current layer only.
    label: cur && cur.id !== BACKGROUND ? cur.label : 0, labelEditable: !!cur && cur.id !== BACKGROUND,
    selCount: sel ? sel.stamp.entries.length : 0,
    canEdit: t.current !== BACKGROUND,
  });
}

// The Hand bar's layer chip for a row, or null.
function inspectLayerOf(row) {
  if (!layersOn() || !board.describe(row)) return null;
  const t = board.layers;
  const l = byId(t, board.layerOf(row)) || t.list[0];
  return { name: l.name, colour: l.colour, current: l.id === t.current };
}

// After any layer change. `edit`: an undo step (membership, names,
// colours) rather than view (visibility, current, sliders).
function layersChanged(edit) {
  if (!board) return;
  if (edit) board.layersRev++;
  if (labelSel !== null && !layersOn()) labelSel = null;
  if (inspectRow >= 0 && seeAtRow(inspectRow) < 0) inspect(-1);
  shell.setInspectValue(handValueOf(inspectRow));
  syncHistory();
  redraw();
}
const seeAtRow = (row) => (!layersOn() || isVisible(board.layers, board.layerOf(row)) ? row : -1);

const layerActions = {
  onSelect: (id) => { setCurrent(board.layers, id); layersChanged(false); },
  onIsolate: (id) => { if (isolate(board.layers, id)) layersChanged(false); },
  // Double tap: every entity on the layer joins the selection (the first
  // tap already made it current, so all of it is active and visible).
  // Selecting is a state of Build, so the shell goes there; a run, a
  // placement or a paste in progress is dropped first, as a tap on an
  // entity would not reach them otherwise.
  onSelectAll: (id) => {
    setCurrent(board.layers, id);
    if (shell.state.mode !== "build") shell.setMode("build");
    if (run) cancelRun();
    if (shell.activeStamp) exitPaste();
    else if (place) endPlace();
    const E = T.entity, rows = [];
    for (let r = 1; r < board.rows; r++) if (board.field(r, E.F_ALIVE) && board.layerOf(r) === id) rows.push(r);
    lift(rows);
    layersChanged(false);
  },
  onAdd: () => { addLayer(board.layers); layersChanged(true); },
  onRename: () => {
    const t = board.layers, l = byId(t, t.current);
    if (!l || l.id === BACKGROUND) return;
    const name = prompt("Rename layer", l.name);
    if (name !== null && renameLayer(t, l.id, name)) layersChanged(true);
  },
  // Deleting a layer moves its entities -- on the board and lifted -- to
  // Background, after asking.
  onDelete: () => {
    const t = board.layers, l = byId(t, t.current);
    if (!l || l.id === BACKGROUND) return;
    const n = (layerView()?.stats.counts.get(l.id) || 0) + (sel ? sel.stamp.entries.filter(e => e.layer === l.id).length : 0);
    const what = n ? ` Its ${n} ${n === 1 ? "entity moves" : "entities move"} to Background.` : "";
    if (!confirm(`Delete layer "${l.name}"?${what}`)) return;
    board.retag(l.id, BACKGROUND);
    if (sel) for (const e of sel.stamp.entries) if (e.layer === l.id) e.layer = BACKGROUND;
    removeLayer(t, l.id);
    layersChanged(true);
  },
  // The selection's entities join the current layer. They are lifted, so
  // the change lands -- one undo step -- when the selection goes down.
  onAdopt: () => {
    if (!sel) return;
    for (const e of sel.stamp.entries) e.layer = board.layers.current;
    layersChanged(false);
  },
  onVisible: (id, v) => { const l = byId(board.layers, id); if (l) l.visible = v; layersChanged(false); },
  onActive: (id, v) => { const l = byId(board.layers, id); if (l) l.active = v; layersChanged(false); },
  // Saved with the table (like the eye), never an undo step; the recorder
  // picks it up next frame (syncSpace()).
  onMute: (id, v) => { const l = byId(board.layers, id); if (l) l.muted = v; layersChanged(false); },
  onColour: (id, hex) => { const l = byId(board.layers, id); if (l && l.colour !== hex) { l.colour = hex; layersChanged(true); } },
  onTint: (v) => { setForActive(board.layers, "tint", v); redraw(); },
  // The label slider is the current layer's alone (Background has none);
  // the tint slider still sets every active layer.
  onLabel: (v) => {
    const l = byId(board.layers, board.layers.current);
    if (l && l.id !== BACKGROUND) { l.label = v; redraw(); }
  },
  // A long press on the Label slider's name: every layer label off or on,
  // each keeping its own size. View, like visibility.
  onLabelsToggle: () => {
    board.layers.showLabels = board.layers.showLabels === false;
    if (board.layers.showLabels === false) selectLayerLabel(null);
    layersChanged(false);
  },
};

// View > gate and belt status colours: each machine and run coloured by
// what it is doing, plus an AFTERGLOW (View > status colours > afterglow):
// it lights up the moment it acts and cools back to its resting colour
// over that many TICKS -- ticks, not seconds, so the share of the time a
// machine spends lit, and so how bright a busy board looks, is the same at
// every tick rate. Glow sluggishness stretches a run's glow by its length
// (as Audio's sluggishness does a drone's envelope).
//
// Machines rest at BLOCKED (an output with somewhere to go holds a result
// it could not hand on -- that wins, since the gate made something that
// cannot leave), STARVED (it does not have what its own firing rule needs:
// a Merge its control and the selected lane, a Sink any one lane; a Source
// never starves) or RUNNING (neither: it fires on the coming tick).
// Dangling outputs discard and never block. Runs rest at EMPTY or STALLED
// (holding items, none moving). The hot colour is RUNNING for machines and
// MOVING for runs. The colours are the player's (panel.js).
//
// Activity is read back, not predicted: the sim stamps the tick a gate
// last fired and a run last pushed or popped (sim.js flush()), and an item
// still travelling down a run, which makes no event, is covered by
// Sim.restTick() -- when the run's newest item comes to rest if nothing
// more happens, a constant between events. So a colour is a function of the
// state on screen and the time, whatever frames were or were not drawn
// between: at 5000 tps a gate that fired once between two frames still
// lights, and a video's copy of the sim colours the same as the screen.
//
// Anything that acted in the last AFTERGLOW_HOLD ticks reads fully hot,
// at any fade: a run a gate takes from every other tick would otherwise
// flicker between stalled and moving. (Before the afterglow this was a
// look-ahead -- "will the head pop on the coming tick?" -- from the
// forecast; looking back two ticks does the same job.)
//
// Heat is rounded to HEAT_LEVELS steps, so a whole board fading still
// draws as a few dozen colours (render.js batches by colour).
const hexRgb = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
const AFTERGLOW_HOLD = 2;
const HEAT_LEVELS = 16;
const GATE_RUNNING = 0, GATE_STARVED = 1, GATE_BLOCKED = 2;
const BELT_EMPTY = 0, BELT_STALLED = 1;

// How hot something is, 0..HEAT_LEVELS, from the tick it last acted
// (`end`; still acting if in the future), the time on screen and the fade
// in ticks.
function heatLevel(end, at, fadeTicks) {   // fadeTicks: glowTicks()
  const since = at - end;
  if (since < AFTERGLOW_HOLD) return HEAT_LEVELS;
  if (!(fadeTicks > 0)) return 0;
  return Math.max(0, Math.round(HEAT_LEVELS * (1 - (since - AFTERGLOW_HOLD) / fadeTicks)));
}

// The afterglow's length in ticks at `rate` ticks a second: the dial
// itself, or with View > status colours > "afterglow by time" its seconds
// at that rate -- the same fade on screen whatever the rate, where ticks
// keep the share of the time something is lit, and so a busy board's
// brightness. Either way it is a span of sim time, so it freezes while
// paused; by time, a rate change rescales a glow already under way.
function glowTicks(rate) {
  return view.statusGlowTime ? (view.statusGlowS || 0) * rate : (view.statusGlow || 0);
}

// The colours for every resting state at every heat level, rebuilt only
// when the player changes a colour: the same array (gates) or string
// (belts) object for the same colour, frame after frame.
let palette = null;
function statusPalette() {
  const key = JSON.stringify(statusColours);
  if (palette?.key === key) return palette;
  const c = statusColours;
  const ramp = (cool, hot) => Array.from({ length: HEAT_LEVELS + 1 }, (_, l) => mix(cool, hot, l / HEAT_LEVELS));
  // The hot colour is the running / moving one; with View > truthiness
  // colours a falsy fire or push glows from its own (gateF, beltF).
  const gateOf = (run) => [ramp(run, run), ramp(hexRgb(c.gateStarved), run), ramp(hexRgb(c.gateBlocked), run)];
  const beltOf = (moving) => [ramp(hexRgb(c.beltEmpty), moving), ramp(hexRgb(c.beltStalled), moving)].map(r => r.map(rgbCss));
  palette = { key, gate: gateOf(hexRgb(c.gateRunning)), belt: beltOf(hexRgb(c.beltMoving)),
              gateF: gateOf(hexRgb(c.gateRunningF)), beltF: beltOf(hexRgb(c.beltMovingF)) };
  return palette;
}

// Each machine's resting state is a function of the sim's state alone, so
// it is worked out once per tick at most (Sim.version moves on every step
// and rebuild) -- in practice at most once per frame, for the state on
// screen, since nothing asks in between. The heat is per frame.
const statusCache = new WeakMap();   // sim -> { gateState: [version, Map], gate: [key, Map], belt: [key, fn] }
function cacheOf(s) {
  let c = statusCache.get(s);
  if (!c) statusCache.set(s, c = {});
  return c;
}

// `s` is the sim to read (the live one, or a video's copy), `at` the time
// on screen in ticks, `rate` its ticks a second (a video's own).
function gateStatus(s = sim, at = s ? s.tick + clock.alpha : 0, rate = clock.rate) {
  if (!s) return new Map();
  s.sync();   // may rebuild, which moves the version
  const pal = statusPalette(), fade = glowTicks(rate), c = cacheOf(s);
  const truth = !!view.truthiness;
  const keys = !!view.keysStatus;
  const key = `${s.version}|${at}|${fade}|${pal.key}|${truth}|${keys}`;
  if (c.gate?.[0] === key) return c.gate[1];
  const states = gateStates(s, keys);
  const out = new Map();
  if (truth) {
    const T = s.truth;
    for (const [row, st] of states) {
      out.set(row, (T[row] ? pal.gate : pal.gateF)[st][st === GATE_RUNNING ? HEAT_LEVELS : heatLevel(s.fired[row], at, fade)]);
    }
  } else for (const [row, st] of states) {
    out.set(row, pal.gate[st][st === GATE_RUNNING ? HEAT_LEVELS : heatLevel(s.fired[row], at, fade)]);
  }
  c.gate = [key, out];
  return out;
}
// Keyboards and buttons are left out: they are what the player talks to,
// and keep their own colour (a layer tint still applies) so their legends
// stay readable however the rest is coloured -- gate status colours,
// truthiness or not. Dev > View > keys obey status colours (`keys`) puts
// them back in, and render.js then inks their legends white.
const INTERACTIVE = new Set(["Keyboard", "Button"]);
// Each machine's resting state, once per sim version (and keys setting).
function gateStates(s, keys = !!view.keysStatus) {
  const c = cacheOf(s);
  if (c.gateState?.[0] !== `${s.version}|${keys}`) c.gateState = [`${s.version}|${keys}`, gateStateOf(s, keys)];
  return c.gateState[1];
}
function gateStateOf(s, keys = false) {
  const out = new Map();
  for (const g of s.gates) {
    if (!keys && INTERACTIVE.has(g.td.class)) continue;
    const blocked = g.drains.some(ch => s.outHeld(g.row, ch));
    const starved = (g.sim.n_in > 0 || g.sim.keyboard) && !s.inputsReady(g);
    out.set(g.row, blocked ? GATE_BLOCKED : starved ? GATE_STARVED : GATE_RUNNING);
  }
  return out;
}

// Per run: hot while anything on it moves or it pushed or popped lately.
// With View > "stalled but moving: green" off, only the head counts: a run
// is stalled once its head reaches the end and sits there, whatever is
// still closing up behind it, and pushes do not warm it. Returns
// (x, y) -> css.
//
// Glow sluggishness s scales a run's fade by (length / 10)^s -- the sim's
// length, buried tiles included, the same law and reference length as
// Audio's sluggishness -- so at 1 a 20-tile run glows twice as long as a
// 10-tile one. One multiply per run per frame: the factor is looked up per
// length, and lengths repeat.
const GLOW_REF_LENGTH = 10;
function beltStatus(s = sim, at = s ? s.tick + clock.alpha : 0, rate = clock.rate) {
  if (!s) return null;
  s.sync();
  const pal = statusPalette(), fade = glowTicks(rate), slug = view.statusSluggish || 0, c = cacheOf(s);
  const whole = view.beltActive !== false;
  const truth = !!view.truthiness;
  const key = `${s.version}|${at}|${fade}|${slug}|${pal.key}|${whole}|${truth}`;
  if (c.belt?.[0] === key) return c.belt[1];
  const byLength = new Map();   // length -> its fade, in ticks
  const fadeFor = (n) => {
    let f = byLength.get(n);
    if (f === undefined) byLength.set(n, f = slug ? fade * (n / GLOW_REF_LENGTH) ** slug : fade);
    return f;
  };
  const bySid = new Map();
  for (const seg of s.segments.values()) {
    const empty = seg.head === seg.tail;
    const end = runEnd(s, seg, whole);
    bySid.set(seg.sid, (truth && !seg.truth ? pal.beltF : pal.belt)[empty ? BELT_EMPTY : BELT_STALLED][heatLevel(end, at, fadeFor(seg.length))]);
  }
  const W = s.board.width;
  const fn = (x, y) => bySid.get(s.segAt[y * W + x]) || null;
  c.belt = [key, fn];
  return fn;
}

// --- status colours for the GL renderer ------------------------------------
//
// glboard.js works the colours out in its shaders, by the rules above:
// what it needs is the state they read, filled once per sim version (so
// per tick at most), not a colour per entity per frame. Ticks are relative
// to `base` (the sim's tick: constant within a version) so float32 holds
// them exactly. `key` names everything the fill depends on.
let glPal = null;
function glPalette() {
  const key = JSON.stringify(statusColours);
  if (glPal?.key === key) return glPal;
  const c = statusColours;
  return (glPal = { key,
    gateStarved: hexRgb(c.gateStarved), gateBlocked: hexRgb(c.gateBlocked),
    gateRun: hexRgb(c.gateRunning), gateRunF: hexRgb(c.gateRunningF),
    beltEmpty: hexRgb(c.beltEmpty), beltStalled: hexRgb(c.beltStalled),
    beltMove: hexRgb(c.beltMoving), beltMoveF: hexRgb(c.beltMovingF) });
}
// `all`: both kinds whatever View says (the light, lightboard.js).
function glStatus(s, at, rate, all = false) {
  const gateOn = all || !!view.gateStatus, beltOn = all || !!view.beltStatus;
  if (!gateOn && !beltOn) return null;
  s.sync();
  const keys = !!view.keysStatus, whole = view.beltActive !== false, truth = !!view.truthiness;
  return {
    sim: s, at, base: s.tick, fade: glowTicks(rate), slug: view.statusSluggish || 0,
    gateOn, beltOn, truthOn: truth,
    key: `${s.version}|${s.tick}|${keys}|${whole}|${gateOn}|${beltOn}`,
    palette: glPalette(),
    gateStates: () => gateStates(s, keys),
    segData: () => glSegData(s, whole),
  };
}
// Per run id: its resting state (0 empty, 1 stalled; -1 no run), the tick
// it last acted (runEnd()) less the sim's tick, its truth bit, its length.
function glSegData(s, whole) {
  const c = cacheOf(s), key = `${s.version}|${s.tick}|${whole}`;
  if (c.glSeg?.[0] === key) return c.glSeg[1];
  let top = 0;
  for (const seg of s.segments.values()) if (seg.sid > top) top = seg.sid;
  const count = top + 1, data = new Float32Array(Math.ceil(count / 1024) * 1024 * 4);
  for (let i = 0; i < count; i++) data[i * 4] = -1;
  for (const seg of s.segments.values()) {
    const o = seg.sid * 4;
    data[o] = seg.head === seg.tail ? BELT_EMPTY : BELT_STALLED;
    data[o + 1] = Math.max(-1e7, Math.min(1e7, runEnd(s, seg, whole) - s.tick));
    data[o + 2] = seg.truth;
    data[o + 3] = seg.length;
  }
  c.glSeg = [key, { data, count }];
  return c.glSeg[1];
}
// gateStatus() as a lookup that builds the map only if something asks: with
// the GL renderer only the keys on top do, and only when they are drawn.
function lazyGateStatus() {
  let m = null;
  return { get: (row) => (m ||= gateStatus()).get(row) };
}

// The tick a run last acted: a push or a pop, or an item still closing
// up -- with "stalled but moving: green" off (`whole` false), only a pop
// or the head still on its way to the end.
function runEnd(s, seg, whole) {
  let end = whole ? Math.max(seg.lastPush, seg.lastPop) : seg.lastPop;
  if (seg.head !== seg.tail) end = Math.max(end, s.restTick(seg, whole ? seg.tail - 1 : seg.head));
  return end;
}

// --- layer label status -------------------------------------------------------
//
// View > layer status > label status fade: a layer's label is lit while
// anything on the layer acts, by exactly the afterglow's measure (a machine
// running, or a run moving -- runEnd()), and fades over the dial's seconds
// after the last of it stops. Seconds of sim time, so it freezes while
// paused, like the afterglow by time.

// Which layer each run is on: its first cell's. The player's side of the
// bargain is that a run is all on one layer, so no run is split.
function segLayers(s) {
  const c = cacheOf(s);
  if (c.segLayer?.[0] === s.version) return c.segLayer[1];
  const B = s.board, W = B.width, out = new Map();
  for (const list of [B.belts, B.unders]) for (const b of list) {
    const sid = s.segAt[b.y * W + b.x];
    if (sid && !out.has(sid)) out.set(sid, B.layerOf(b.row));
  }
  c.segLayer = [s.version, out];
  return out;
}

// layer id -> the tick it last acted (Infinity while acting), per version.
function layerActivity(s) {
  s.sync();
  const c = cacheOf(s), whole = view.beltActive !== false, keys = !!view.keysStatus;
  const key = `${s.version}|${whole}|${keys}`;
  if (c.act?.[0] === key) return c.act[1];
  // The screen's labels take a new reading at most every ACT_EVERY_MS of
  // real time: a walk over every machine and run once per sim version is
  // every frame at high tick rates (~10 ms of a frame on a phone), and the
  // fade it drives runs over seconds. Only the settings must match; a stale
  // version is fine. A video's copy of the sim is read exactly, every frame.
  const settings = `|${whole}|${keys}`, now = performance.now();
  if (s === sim && c.act && c.act[0].endsWith(settings) && now - c.act[2] < ACT_EVERY_MS) return c.act[1];
  const out = new Map(), B = s.board;
  const bump = (id, end) => {
    const e = end > -Infinity ? end : -Infinity;   // never acted (or NaN): long ago
    if (!(out.get(id) >= e)) out.set(id, e);
  };
  for (const [row, st] of gateStates(s, keys)) bump(B.layerOf(row), st === GATE_RUNNING ? Infinity : s.fired[row]);
  const lay = segLayers(s);
  for (const seg of s.segments.values()) {
    const id = lay.get(seg.sid);
    if (id !== undefined) bump(id, runEnd(s, seg, whole));
  }
  c.act = [key, out, now];
  return out;
}
const ACT_EVERY_MS = 100;

// The labels as this frame draws them: each with the box's opacity and,
// with the fade on, its own opacity (down to the min visibility) or -- with
// "fade to belt colours" -- its text going from belt moving to belt empty,
// in the layer's hue, fully opaque.
// A presentation's soloed layer: its name at the top of the screen, at a
// fixed size (render.js), whatever its label size or the labels' switch.
function soloTitle() {
  const l = soloedLayer();
  return l ? { text: l.name, colour: l.colour || "#e8e8e8", box: view.layerLabelBox ?? 0.82 } : null;
}

// `forVideo`: a video frame keeps every label; on screen, the soloed layer's
// label is the title instead (soloTitle()).
function layerLabelLook(lv, s, at, rate, forVideo = false) {
  const solo = forVideo ? null : soloedLayer();
  const labels = solo ? lv?.labels?.filter(l => l.id !== solo.id) : lv?.labels;
  if (!labels?.length) return null;
  const box = view.layerLabelBox ?? 0.82, fadeS = view.layerLabelFade || 0;
  if (!(fadeS > 0) || !s) return labels.map(l => ({ ...l, box }));
  const act = layerActivity(s), fade = fadeS * rate, minA = Math.min(1, Math.max(0, view.layerLabelMin || 0));
  const belt = view.layerLabelBelt ? [hexRgb(statusColours.beltEmpty), hexRgb(statusColours.beltMoving)] : null;
  return labels.map(l => {
    const f = fadeLevel(act.get(l.id) ?? -Infinity, at, fade);
    if (belt) return { ...l, box, colour: rgbCss(hueLock(mix(belt[0], belt[1], f), rgbToHsv(hexRgb(l.colour)))) };
    return { ...l, box, alpha: minA + (1 - minA) * f };
  });
}

// What the Status pane's live readout says about a row: a gate's channels,
// or the run a belt is on and what it carries. Recomputed every frame; the
// panel touches the DOM only when the text changes.
function liveText(row) {
  const info = board?.describe(row);
  if (!info || !sim) return null;
  const fmt = (v) => (Number.isInteger(v) ? String(v) : String(parseFloat(v.toPrecision(4))));
  if (info.td.kind === "structure") {
    const g = sim.gateOf.get(row);
    if (!g) return null;
    const lines = [];
    if (g.sim.n_in) {
      const ins = [];
      for (let c = 0; c < g.sim.n_in; c++) ins.push(`${c}: ${sim.inHeld(row, c) ? fmt(sim.inValue(row, c)) : "–"}`);
      lines.push(`in   ${ins.join("   ")}`);
    }
    if (g.sim.n_out) {
      const outs = [];
      for (let c = 0; c < g.sim.n_out; c++) {
        const dangling = !g.drains.includes(c);
        outs.push(`${c}: ${sim.outHeld(row, c) ? fmt(sim.outValue(row, c)) : dangling ? "×" : "–"}`);
      }
      lines.push(`out  ${outs.join("   ")}`);
    }
    if (g.sim.keyboard) lines.push(`typed, waiting  ${sim.keysWaiting(row)}${info.wait ? "   waits" : "   polled"}`);
    if (g.sim.button) lines.push(`mode  ${BUTTON_MODE_NAMES[info.mode] ?? "?"}${info.wait ? " + wait" : ""}   ${sim.buttonOn(row) ? "on" : "off"}`);
    lines.push(`tick ${sim.tick}`);
    return lines.join("\n");
  }
  const seg = sim.segmentAt(info.x, info.y);
  if (!seg) return null;
  const items = sim.items(seg);
  const shown = items.slice(0, 12).map(it => fmt(it.value)).join(" ");
  const ends = `${seg.srcPort ? "fed" : "unfed"} → ${seg.dstPort ? "drains" : "dangles"}`;
  return [
    `run ${seg.sid}: ${seg.length} long, ${items.length} item${items.length === 1 ? "" : "s"}`,
    ends,
    items.length ? `head→ ${shown}${items.length > 12 ? " …" : ""}` : "empty",
  ].join("\n");
}

function resize() {
  dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.round(r.width * dpr);
  canvas.height = Math.round(r.height * dpr);
  cam.resize(r.width, r.height);
  // A first video size: the board's own size on screen, in device pixels --
  // here, once the canvas has a real size (before, it is the default 300x150).
  if (panel && (!panel.video.width || !panel.video.height) && r.width > 0 && r.height > 0) {
    panel.setVideoSize(evenDim(canvas.width), evenDim(canvas.height));
  }
  redraw();
}

// What the bar should show while something is planned, kept in step with
// the run / placement / paste state from one place.
// Block / Force, the bar's toggle while placing a machine, raw belt or
// stamp, or planning a run. Force deletes whatever is in the way of what is
// being built -- the original and every copy the vector makes -- except on
// inactive layers; Block builds only what fits. It starts at Block each
// time the bar appears, or at Force while Dev > force build is on (the same
// feature, reached from the panel, and remembered).
let forceOn = false;

function syncBar() {
  if (!shell.state.planning && (run || place || shell.activeStamp)) forceOn = !!TUNE.forceBuild;
  let p = null;
  if (run) {
    // The button names the route in use; dimmed when the other one was
    // forced because only it gets through. A press still flips the
    // player's preference, which shows again once both routes work.
    const { route, forced } = runCopies();
    p = { kind: "belt", routeName: ROUTE_NAMES[route], routeIcon: ROUTE_ICONS[route], forced, force: forceOn };
  }
  else if (place || shell.activeStamp) p = { kind: "place", values: hasValue(placer()) ? VALUE_CHOICES : null, force: forceOn };
  const cur = shell.state.planning;
  if (JSON.stringify(cur) !== JSON.stringify(p)) shell.setPlanning(p);
  redraw();
}

// --- inspecting (the Hand) ------------------------------------------------

function inspect(row) {
  inspectRow = row;
  // A keyboard in the Hand takes the keys: the hidden field gets the focus
  // (inside this tap, or a phone would not raise its keyboard).
  if (isKeyboard(row) && pickable(row)) keycap().start();
  else if (capture?.active) capture.stop();
  syncInspect();
}

// --- the keyboard (keyboard.js) ---------------------------------------------
//
// The first thing on the board the player talks to while it runs. A press
// is not an edit -- an edit restarts the simulation -- but a token queued on
// the keyboard in the simulation itself (Sim.inject()): on the worker while
// it ticks (the mirror learns the queue from its deltas), or on the mirror
// when this thread ticks or the clock is paused (and the worker is handed
// the whole state before it runs again). Each key carries the board's
// revision, so one sent just before an edit is dropped by the worker
// rather than landing on the new board.

let capture = null;
const keycap = () => (capture ||= new KeyCapture((code) => typeKey(code), () => {
  if (isKeyboard(inspectRow)) shell.setInspectValue(handValueOf(inspectRow));
}));
let lastKey = null;    // the last code typed, for the Hand's bar
// Presenting: the keyboard a tap gave the keys to (there is no Hand), or -1.
let presentKeyRow = -1;

function isKeyboard(row) {
  return !!board && row >= 0 && board.describe(row)?.td.class === "Keyboard";
}

function typeKey(code) {
  const row = presenting ? presentKeyRow : inspectRow;
  if (!sim || !isKeyboard(row) || !(presenting || pickable(row))) return;
  scriptCut();
  sim.sync();
  if (W.ready && !W.failed && W.running) {
    wpost({ type: "key", row, code, revision: board.revision });
  } else {
    if (!sim.inject(row, code, KEY_QUEUE_MAX)) { toast("The keyboard's queue is full.", 2000); return; }
    mirrorMoved();
    scriptInput(sim.tick, 1, row, code);
  }
  lastKey = code;
  if (!presenting) shell.setInspectValue(handValueOf(row));
  redraw();
}

// The Status pane and the Hand's number swatches both show the inspected
// row; either can change its number, so both are refreshed after any edit.
// The Status pane's own fields are not rebuilt on an edit made there: a
// number field reports per keystroke and rebuilding would steal its focus.
function syncInspect() {
  panel.showStatus(board ? board.describe(inspectRow) : null);
  shell.setInspectValue(handValueOf(inspectRow));
  shell.setInspectLayer(inspectLayerOf(inspectRow));
  redraw();
}

// What the Hand's number swatches show for a row: a Source's emit value or
// a belt's seed (null when unseeded), or nothing for anything else.
function handValueOf(row) {
  const info = board?.describe(row);
  // An inactive layer's entities can be inspected but not edited.
  if (!info || !pickable(row)) return null;
  if (info.emit !== null) return { kind: "emit", ascii: info.ascii, values: VALUE_CHOICES, current: info.emit, mode: info.mode, wait: info.wait };
  if (info.td.class === "Keyboard") return { kind: "keyboard", ascii: info.ascii, wait: info.wait, waiting: sim?.keysWaiting(row) ?? 0, last: lastKey, typing: !!capture?.active };
  if (info.seedOn !== null) return { kind: "seed", values: VALUE_CHOICES, current: info.seedOn ? info.seedValue : null };
  return null;
}

function setInspectValue(v) {
  const info = board?.describe(inspectRow);
  if (!info || !pickable(inspectRow)) return;
  // Setting the value already held is not a change: an edit restarts the
  // simulation, and re-tapping the lit swatch should not.
  if (info.emit !== null) { if (Math.fround(v) !== info.emit) board.setEmit(inspectRow, v); }
  else if (info.seedOn !== null) {
    // Tapping the lit number again unseeds the belt, as on the raw belt tool.
    const off = info.seedOn && info.seedValue === v;
    board.setSeed(inspectRow, !off, off ? info.seedValue : v);
  }
  syncInspect();
}

// The Hand's mode button on a button (button.js): the next mode. An edit,
// like its value.
function cycleButtonMode() {
  const info = board?.describe(inspectRow);
  if (!info || info.mode === null || !pickable(inspectRow)) return;
  board.setButtonMode(inspectRow, nextMode(info.mode));
  syncInspect();
}

// The Hand's Wait box on a button or a keyboard (button.js WAIT_BIT): an
// edit, like the mode.
function toggleWait() {
  const info = board?.describe(inspectRow);
  if (!info || info.wait === null || !pickable(inspectRow)) return;
  board.setWait(inspectRow, !info.wait);
  syncInspect();
}

// --- pressing buttons (button.js) -------------------------------------------
//
// With a button inspected in the Hand, a finger that lands on any button is
// a press rather than a tap: it never pans, pinches or changes what the
// Hand holds (camera.js `hooks.press`), so pressing a row of buttons leaves
// the inspected one where it was. Each finger is followed while it is down:
// arriving on a button presses it (+1), leaving lets it go (-1), so a drag
// across a row presses each in turn and Hold sees exactly the buttons under
// a finger. Like a key press, not an edit: into the worker's sim while it
// ticks, else into the mirror. A finger that lands anywhere else is the
// Hand's as always -- a tap on bare board or another machine still moves
// the selection.

const fingers = new Map();   // pointerId -> the button row under it, or -1

function isButtonRow(row) {
  return !!board && row >= 0 && board.describe(row)?.td.name === "button";
}
function buttonAt(sx, sy) {
  const [wx, wy] = cam.screenToWorld(sx, sy);
  const r = seeAt(Math.floor(wx), Math.floor(wy));
  return isButtonRow(r) ? r : -1;
}
function pressingButtons() {
  // Presenting: buttons answer taps only (onTap(), tapButton()), so no
  // finger is claimed and a drag or a pinch that starts on a key pans or
  // zooms rather than pressing every key it crosses.
  if (presenting) return false;
  return !!board && !!sim && !regionArmed && shell.state.mode === "hand" &&
    labelSel === null && isButtonRow(inspectRow);
}
function pressButton(row, delta) {
  if (!sim) return;
  // A press is the player (or a presentation's viewer) taking over: the
  // script ends, presses, layers, camera and rate alike.
  scriptCut();
  sim.sync();
  if (W.ready && !W.failed && W.running) wpost({ type: "press", row, delta, revision: board.revision });
  else if (sim.press(row, delta)) { mirrorMoved(); scriptInput(sim.tick, 0, row, delta); }
  // The click of a key going down, or coming back up (audio-keys.js):
  // straight to the synth, with sound on. Paused or playing alike.
  audio?.keyClick?.(delta > 0);
  redraw();
}
// A tap on a button (presenting): down now, up a moment later -- held long
// enough for the sim to tick over it (1.5 ticks, 100 ms to 1 s), so a Hold
// button sees the finger and every mode draws lit while it is down.
function tapButton(row) {
  pressButton(row, 1);
  const ms = Math.min(1000, Math.max(100, 1500 / Math.max(clock.rate, 1e-3)));
  const s0 = sim;
  setTimeout(() => { if (sim === s0 && board?.field(row, T.entity.F_ALIVE)) pressButton(row, -1); }, ms);
}
const pressHooks = {
  claims(sx, sy) {
    if (!pressingButtons()) return false;
    // A label draws over the board and keeps its taps.
    if (layerLabelHit(sx, sy) !== null || noteHit(sx, sy) >= 0) return false;
    return buttonAt(sx, sy) >= 0;
  },
  begin(id, sx, sy) { fingers.set(id, -1); pressHooks.move(id, sx, sy); },
  move(id, sx, sy) {
    if (!fingers.has(id)) return;
    const was = fingers.get(id), now = buttonAt(sx, sy);
    if (now === was) return;
    if (was >= 0) pressButton(was, -1);
    if (now >= 0) pressButton(now, 1);
    fingers.set(id, now);
  },
  end(id) {
    const was = fingers.get(id);
    fingers.delete(id);
    if (was >= 0) pressButton(was, -1);
  },
};

// The Hand's convert button: a Source becomes an ASCII source and back (a
// button or a keyboard: how its values show). The engine never reads the
// flag, so this is not an edit -- the simulation runs on -- but it is an
// undo step (board.styleRev).
function convertSource() {
  const info = board?.describe(inspectRow);
  if (!info || info.ascii === null || !pickable(inspectRow)) return;
  board.setAscii(inspectRow, !info.ascii);
  syncInspect();
}

// While the Hand has an ASCII source (or button, or keyboard with its ASCII
// flag) inspected, every value on the board
// that is a printable character shows as that character (render.js
// view.asciiChars): the items and the other Sources alike.
function asciiChars() {
  if (shell?.state.mode !== "hand" || inspectRow < 0 || !board) return false;
  const info = board.describe(inspectRow);
  return !!info?.ascii;
}

// --- the vector picker ------------------------------------------------------
//
// Tap Build while in Build to open it; the bar becomes Cancel / Reset /
// Less / More and the thumb pads turn the vector (rotate a quarter, flip
// negates x) and count (-, +). The first drag after opening sets the ANCHOR
// where it starts; every drag moves the offset by the finger's motion.
// Tapping Build again -- or tapping the board -- confirms: the picker
// closes and vectored building stays on (Build stays tinted). Cancel closes
// it and turns vectored building off. Whatever is being planned (a ghost,
// a run) keeps showing, copies and all, while the vector changes.

function syncVector() {
  shell.setVector({ on: vec.on, picking: vec.picking, count: vec.count });
  syncBar();
}

function openBuildPicker() {
  vec.picking = "build";
  vec.on = true;
  vec.anchor = null;
  grab = null;
  syncVector();
}

// Close the picker. Building: confirmed keeps vectored building on; not
// confirmed (Cancel) turns it off.
function closePicker(confirmed) {
  const which = vec.picking;
  vec.picking = null;
  vec.anchor = null;
  grab = null;
  if (which === "build" && !confirmed) vec.on = false;
  syncVector();
}

function vectorTurn(cw) { setPickV(rotateVec(pickV(), cw)); syncVector(); }
function vectorFlip() { setPickV(flipVec(pickV())); syncVector(); }
function vectorReset() { setPickV([0, 0]); syncVector(); }
function vectorCount(more) { vec.count = more ? moreCount(vec.count) : lessCount(vec.count); syncVector(); }

// The picker's highlights: the anchor and each copy's cell along v.
function vectorMarks() {
  if (!vec.picking || !vec.anchor) return null;
  const n = vec.picking === "build" ? vec.count : 2;
  const cells = offsets(pickV(), n).map(([dx, dy]) => [vec.anchor[0] + dx, vec.anchor[1] + dy]);
  return { cells };
}

// --- labels -----------------------------------------------------------------------
//
// The desktop's text-box annotations (notes.js). With the Label tool held:
// a tap on empty board (or over machines -- labelling them is the point)
// makes a label there and opens its editor; a tap on a label edits it; a
// drag from a label moves it. In the Hand, a tap on a label edits it too,
// before the entity under it is inspected: labels draw over the board, so
// they win the tap, as on the desktop. A label's box is fitted to its text
// on every edit (the desktop wraps at the box width, so it reads the same
// there). Hidden labels (View > labels) take no taps.
//
// A new label gets a default-sized box (it is not fitted to its text: the
// player sizes it). With the Label tool held every label wears a grip at
// its bottom-right corner; a drag from the grip resizes, the top-left
// staying put, and a drag from anywhere else on the box moves it.

let noteEdit = -1;    // the label being edited, by index, or -1
let lastNote = { size: 1, colour: 0 };   // what a new label starts as

const labelHeld = () => shell?.state.mode === "build" && shell.heldTool?.kind === "label" && !vec.picking;
const notesOn = () => view.notes !== false;

function noteHit(sx, sy) {
  if (!board || !notesOn()) return -1;
  const [wx, wy] = cam.screenToWorld(sx, sy);
  return noteAt(board.notes, wx, wy);
}

// Is screen point (sx, sy) on a label's resize grip? The grip is sized and
// hit in screen pixels, so it is the same size at every zoom.
function gripHit(sx, sy) {
  if (!board || !notesOn()) return -1;
  return gripAt(board.notes, (x, y) => cam.worldToScreen(x, y), sx, sy, GRIP_PX);
}
const GRIP_PX = 22;

function touchNotes() { board.notesRev++; redraw(); }

// --- resizing buttons (resizable_buttons.md) --------------------------------
//
// With a selection of buttons and nothing else (no other machine, belt or
// label), every selected button wears a resize grip at its bottom-right
// corner, sized and hit in screen pixels like a label's. Dragging one
// resizes THAT button by the finger's motion -- its top-left corner fixed,
// whole cells, 1 to BUTTON_MAX_SIDE a side -- and every other selected
// button snaps to the same placed width and height, each keeping its own
// top-left. The selection stays lifted, so clashes tint red and putting it
// down is the usual deselect: an edit, one undo step. The grip is checked
// before the selection's body, so grabbing a corner never moves the lot.

// The selection's buttons' boxes, absolute, or null when the selection is
// not buttons alone.
function buttonBoxes() {
  if (!sel || !sel.stamp.entries.length || (sel.stamp.notes || []).length) return null;
  const abs = selAbs();
  if (!abs.every(e => isButtonType(typeByName(T, e.type)?.td))) return null;
  return abs.map(e => { const { w, h } = entrySize(T, e); return { x: e.dx, y: e.dy, w, h }; });
}

// The selected button whose grip holds screen point (sx, sy), or -1. The
// topmost (last) wins where grips overlap.
function buttonGripHit(sx, sy) {
  const boxes = buttonBoxes();
  if (!boxes) return -1;
  for (let i = boxes.length - 1; i >= 0; i--) {
    const b = boxes[i];
    const [cx, cy] = cam.worldToScreen(b.x + b.w, b.y);
    if (sx >= cx - GRIP_PX && sx <= cx + GRIP_PX * 0.4 && sy >= cy - GRIP_PX && sy <= cy + GRIP_PX * 0.4) return i;
  }
  return -1;
}

// Every selected button at the placed size w x h, each keeping its own
// top-left corner. `abs0` is the selection as it was at the press.
function resizeButtons(abs0, w, h) {
  return abs0.map(e => {
    const old = entrySize(T, e);
    const top = e.dy + old.h;                  // world +Y is up: the top edge
    return { ...e, dy: top - h, size: authoredSize(w, h, e.dir) };
  });
}

function createNote(wx, wy) {
  const n = { kind: "text", colour: lastNote.colour, size: lastNote.size, text: "", rect: newRect(wx, wy, lastNote.size) };
  board.notes.push(n);
  editNote(board.notes.length - 1, true);
}

// Open the editor on label i. A label left empty when the editor closes is
// removed: an empty label nobody can read is litter.
function editNote(i, fresh = false) {
  noteEdit = i;
  touchNotes();
  const n = board.notes[i];
  shell.openNoteEditor({ text: n.text, size: n.size, colour: n.colour }, {
    onChange: (c) => {
      Object.assign(n, c);
      if (c.size !== undefined || c.colour !== undefined) lastNote = { size: n.size, colour: n.colour };
      touchNotes();
    },
    onDelete: () => { removeNote(n); },
    onClose: () => {
      noteEdit = -1;
      if (!String(n.text).trim()) removeNote(n);
      else touchNotes();
    },
  });
  void fresh;
}

function removeNote(n) {
  const i = board.notes.indexOf(n);
  if (i >= 0) board.notes.splice(i, 1);
  noteEdit = -1;
  touchNotes();
}

// --- indexing -------------------------------------------------------------------
//
// The selection's Index swatch numbers its Sources and belts -- in the order
// they were selected, or by position (left to right, rows from the bottom
// up) -- and the numbers are drawn on them while selecting goes on as
// normal: tap one off and back on and it goes to the end. Values… then
// writes each one the table's value for its number, a * x + b (a default,
// D, is 0 for a Source and no seed for a belt), into the lifted entries,
// and puts the selection down: one edit, one undo step. Indexing is one-shot:
// the order is not kept anywhere once applied.

// What indexing writes a value into: a Source's emit value or a button's
// (button.js), each with its ASCII flag; a belt's seed is the other kind.
// A table's D (DEFAULT) gives each its type's own default.
const emits = (e) => e.type === "source" || e.type === "button";
const emitDefault = (e) => (e.type === "button" ? BUTTON_DEFAULT_VALUE : 0);

// The indexed entries: { i (index into the selection), e (absolute entry) },
// in index order.
function indexed() {
  if (!sel || !shell.state.indexing) return [];
  const abs = selAbs();
  const items = abs.map((e, i) => ({ i, e })).filter(({ e }) => e.type === "source" || e.type === "button" || e.type === "belt");
  if (shell.state.indexing === "natural") {
    return naturalOrder(items.map(({ e }) => ({ x: e.dx, y: e.dy })), shell.state.indexOrder).map(k => items[k]);
  }
  return items;
}

// Each indexed entity's number, at the middle of its footprint.
function indexLabels() {
  return indexed().map(({ e }, n) => {
    const { w, h } = entrySize(T, e);
    return { x: e.dx + w / 2, y: e.dy + h / 2, n };
  });
}

// A Hack program's words are machine code, written as they are: no a*x+b.
// With ASCII they are its text's character codes, padded with -1 (end of
// stream) rather than 0. `cut` is how many words did not fit.
function indexValues(o) {
  const list = indexed();
  const pad = o.kind === "hack" && o.ascii ? END_OF_STREAM : 0;
  const table = tableValues(o.kind, list.length, { file: o.file, seed: o.seed, limit: T.sim.VALUE_LIMIT, pad });
  if (o.kind === "hack") return { list, values: table, cut: Math.max(0, (o.file?.length || 0) - list.length) };
  return { list, values: finalValues(table, o.a, o.b, T.sim.VALUE_LIMIT), cut: 0 };
}

function indexPreview(o) {
  const { list, values, cut } = indexValues(o);
  if (!list.length) return { n: 0, error: "Nothing indexed: select some Sources, buttons or belts." };
  const fmt = (v) => (v === DEFAULT ? "default" : String(parseFloat(v.toPrecision(6))));
  // The Sources and buttons: how many, and whether they all draw as
  // characters now -- what the sheet's ASCII box starts from.
  const srcs = list.filter(({ e }) => emits(e));
  const sources = { n: srcs.length, ascii: srcs.length > 0 && srcs.every(({ e }) => e.ascii),
                    mixed: srcs.some(({ e }) => e.ascii) && srcs.some(({ e }) => !e.ascii),
                    sources: srcs.filter(({ e }) => e.type === "source").length,
                    buttons: srcs.filter(({ e }) => e.type === "button").length };
  // The buttons: how many, and their mode if they all share one (null:
  // mixed) -- what the sheet's mode cycle starts from.
  const btns = list.filter(({ e }) => e.type === "button");
  const modes = new Set(btns.map(({ e }) => e.mode ?? 0));
  const waits = new Set(btns.map(({ e }) => !!e.wait));
  const buttons = { n: btns.length, mode: modes.size === 1 ? [...modes][0] : null,
                    wait: waits.size === 1 ? [...waits][0] : null };
  const asciiOut = o.asciiSources ?? (sources.ascii && !sources.mixed);
  // ASCII: each code with the character it is, so the stream can be read.
  const stream = o.kind === "hack" && o.ascii;
  const name = (v) => nameOf(v) ?? (v < 0 && nameOf(-v) ? `-${nameOf(-v)}` : null);
  const chr = (v, src) => (v === DEFAULT ? "" : stream && v === END_OF_STREAM ? "  end"
    : (stream || (asciiOut && src)) && name(v) ? `  ${name(v)}` : "");
  const kind = { source: "Source", button: "Button", belt: "belt  " };
  const lines = list.slice(0, 12).map(({ e }, n) => `#${n}  ${kind[e.type]}  ${fmt(values[n])}${chr(values[n], emits(e))}`);
  if (list.length > 12) lines.push(`… and ${list.length - 12} more`);
  if (o.kind === "hack" && o.ascii) {
    // The stream is complete once its last character and one -1 are in:
    // len + 1 entities.
    const len = o.file.length, need = len + 1;
    lines.unshift(`"${o.hackName}": ${len} character${len === 1 ? "" : "s"} -- index ${need} for the whole file and its end-of-stream −1`,
      cut ? `only the first ${list.length} fit -- ${cut} cut, and no end-of-stream`
        : list.length < need ? `${list.length} indexed: every character, but no end-of-stream −1`
        : `${list.length} indexed: every character, then ${list.length - len} × −1`, "");
  } else if (o.kind === "hack") {
    const len = o.file.length;
    lines.unshift(cut ? `"${o.hackName}": ${len} instructions, only the first ${list.length} fit -- the rest are cut`
      : `"${o.hackName}": ${len} instructions${list.length > len ? `, then ${list.length - len} zeros` : ""}`, "");
  }
  // Turning them into ASCII sources with values that are not characters
  // (whole part outside 0..127) is allowed -- they show the null glyph --
  // but said. The stream's end-of-stream -1s are deliberate, so exempt.
  const bad = asciiOut ? nonAscii(list, values, stream) : 0;
  return { n: list.length, text: lines.join("\n"), sources, buttons,
           warning: bad ? `${bad} Source${bad === 1 ? "" : "s"} or button${bad === 1 ? "" : "s"} would get a value that is not an ASCII character (0..127) or a negated one: ${bad === 1 ? "it shows" : "they show"} a hollow box.` : null };
}

// How many indexed Sources get a value whose whole part is outside 0..127,
// the stream's -1s aside.
function nonAscii(list, values, stream) {
  let n = 0;
  list.forEach(({ e }, k) => {
    const v = values[k];
    if (!emits(e)) return;
    const x = v === DEFAULT ? emitDefault(e) : v;
    if (stream && x === END_OF_STREAM) return;
    // A negated character shows as "-F": no hollow box, no warning.
    if (!isAscii(x) && !isAscii(-x)) n++;
  });
  return n;
}

function indexApply(o) {
  const { list, values, cut } = indexValues(o);
  if (!list.length) return;
  if (cut && o.ascii) toast(`The text did not fit: ${cut} character${cut === 1 ? "" : "s"} cut (${list.length} indexed, ${o.file.length + 1} needed with the end-of-stream −1).`, 5000);
  else if (cut) toast(`The program did not fit: ${cut} instruction${cut === 1 ? "" : "s"} cut (${list.length} indexed, ${o.file.length} needed).`, 5000);
  else if (o.ascii && list.length === o.file.length) toast(`Every character is in, but there was no room for the end-of-stream −1 (${o.file.length + 1} needed).`, 5000);
  // The ASCII sources box: every indexed Source becomes the kind it says
  // (null: each keeps its own).
  if (o.asciiSources === true) {
    const bad = nonAscii(list, values, o.kind === "hack" && o.ascii);
    if (bad) toast(`${bad} ASCII source${bad === 1 ? "" : "s"} got a value that is not a character: shown as a hollow box.`, 5000);
  }
  list.forEach(({ i, e }, n) => {
    const entry = sel.stamp.entries[i];
    const v = values[n];
    if (emits(e)) {
      entry.emit = v === DEFAULT ? emitDefault(e) : v;
      if (o.asciiSources === true) entry.ascii = true;
      else if (o.asciiSources === false) delete entry.ascii;
      // The mode cycle: every indexed button set to it (null: each keeps).
      if (e.type === "button" && o.buttonMode !== null && o.buttonMode !== undefined) entry.mode = o.buttonMode;
      // The Wait box: every indexed button set to it (null: each keeps).
      if (e.type === "button" && o.buttonWait !== null && o.buttonWait !== undefined) entry.wait = o.buttonWait;
    }
    else entry.seed = v;                 // null: no seed
  });
  shell.setIndexing(null);
  dropAll();
  redraw();
}

// --- vectored selection ------------------------------------------------------
//
// The selection's Vector swatch opens the picker in its "select" form: the
// anchor is a cell of one of the selected entities (the first), the offset
// starts on it, and the bar is Cancel / Reset / Confirm. On Confirm (or a
// tap on the board) the selection, as it now sits, is the PATTERN: if the
// board holds the whole pattern again at 1 * v -- every entity of the same
// type, facing and flip at the same place, settings (a Source's value, a
// seed, underground pairing) ignored -- those are added, then at 2 * v, and
// so on until the pattern breaks. Added in order, chain step by chain step
// and the pattern's own order within a step, so it is a selection ORDER too.

function openSelectPicker() {
  if (!sel) return;
  // A selection of labels alone has no entity to anchor on: its box's corner.
  const first = selAbs()[0];
  vec.picking = "select";
  vec.sv = [0, 0];
  vec.anchor = first ? [first.dx, first.dy] : selOrigin();
  grab = null;
  syncVector();
}

function confirmSelectVector() {
  const v = vec.sv;
  closePicker(true);
  if (!sel || isZero(v)) return;
  const pattern = selAbs();
  if (!pattern.length) return;   // labels are not followed: no pattern to match
  const rows = [];
  for (const off of followChain(v, (o) => {
    const found = pattern.map(e => matchRow(e, e.dx + o[0], e.dy + o[1]));
    if (found.some(r => r < 0)) return false;
    rows.push(...found);
    return true;
  })) void off;
  if (rows.length) lift(rows);
}

// The board row matching entry `e` with its origin at (x, y): same type,
// facing, flip and underground role -- or -1. Settings are not compared.
function matchRow(e, x, y) {
  const row = pickAt(x, y);
  if (row < 0) return -1;
  const E = T.entity;
  if ((board.field(row, E.F_ORIGIN_X) | 0) !== x || (board.field(row, E.F_ORIGIN_Y) | 0) !== y) return -1;
  const type = board.field(row, E.F_TYPE) | 0;
  if (T.types[type].name !== e.type) return -1;
  if ((board.field(row, E.F_DIR) | 0) !== e.dir) return -1;
  if (!!board.field(row, E.F_FLIPPED) !== !!e.flip) return -1;
  if (type === T.cell.TYPE_UNDER && !!board.field(row, E.F_UNDER_IS_EXIT) !== !!e.exit) return -1;
  // A button's size is part of the pattern: a 5 x 2 at the same origin is
  // not a repeat of a 3 x 3.
  const size = board.sizeOf(row), want = sizeOrDefault(T.types[type], e.size);
  if (size && (want[0] !== size[0] || want[1] !== size[1])) return -1;
  return row;
}

// --- taps -------------------------------------------------------------------

function onTap(sx, sy) {
  if (!board) return;
  // Presenting: a tap on an entity solos its layer, a tap on bare board
  // goes back to the view; nothing else answers.
  if (presenting) {
    const [wx, wy] = cam.screenToWorld(sx, sy);
    const any = seeAt(Math.floor(wx), Math.floor(wy));
    // A button is pressed by a tap, and only by one.
    if (isButtonRow(any)) { tapButton(any); return; }
    // A keyboard is a key too: it takes the device's keys, as in the Hand.
    if (isKeyboard(any)) {
      presentKeyRow = any;
      keycap().start();
      return;
    }
    presentKeyRow = -1;
    if (capture?.active) capture.stop();
    const row = layersOn() ? any : -1;
    presenter?.tap(row >= 0 ? board.layerOf(row) : null);
    return;
  }
  // Set audio region armed: a tap instead of a drag cancels it, and the
  // audio goes back to everything.
  if (regionArmed) { clearSoundSel(); return; }
  if (MIC.arming) { pinMic(cam.screenToWorld(sx, sy)); return; }
  const [wx, wy] = cam.screenToWorld(sx, sy);
  const x = Math.floor(wx), y = Math.floor(wy);
  const mode = shell.state.mode;
  if (mode === "hand") {
    // A layer label draws over everything, so it wins the tap: it is picked
    // up, to be dragged. With one picked up, any other tap only puts it down.
    const li = layerLabelHit(sx, sy);
    if (li !== null) { selectLayerLabel(li); return; }
    if (labelSel !== null) { selectLayerLabel(null); return; }
    // A note wins the tap: it draws over the board.
    const ni = noteHit(sx, sy);
    if (ni >= 0) { editNote(ni); return; }
    // A tap on bare board closes the window, as on the desktop. A hidden
    // layer's entities are not there to tap; an inactive one's can be
    // inspected (read only), which is how its layer is made current.
    inspect(seeAt(x, y));
    return;
  }
  if (mode !== "build") return;
  // A tap while the picker is open confirms it, as Build does.
  if (vec.picking) { if (vec.picking === "build") closePicker(true); else confirmSelectVector(); return; }
  // The Label tool takes every tap: one on a label edits it, anywhere else
  // makes a new one there -- over machines too.
  if (labelHeld()) {
    if (!notesOn()) return;
    const ni = noteHit(sx, sy);
    if (ni >= 0) editNote(ni); else createNote(wx, wy);
    return;
  }
  const tool = placer();
  // Something already planned keeps the tap, even over an entity.
  if (place || shell.activeStamp) {
    if (!place) startPlace(wx, wy);
    else if (onGhost(sx, sy)) placeOnce();
    else {
      placeOnce();
      // A paste ends the way placing does: a tap elsewhere places and
      // leaves -- and with nothing selected, that is back to the tool.
      if (tool?.pasting) exitPaste();
      else endPlace();
    }
    return;
  }
  if (run) {
    // A tap on the tip turns it (straight, right, left). Any other second
    // tap places the run exactly as shown; it does not move the tip to
    // where the finger landed.
    if (onCells(sx, sy, run.end[0], run.end[1], 1, 1)) {
      // A one-cell run started on a placed belt: the tap means "that belt",
      // so the run is dropped and the belt selected. Its rotate buttons
      // still re-aim it, and a tap elsewhere still builds.
      const one = run.start[0] === run.end[0] && run.start[1] === run.end[1];
      if (one && run.over && overStart(run.start[0], run.start[1])) {
        const row = run.over;
        cancelRun();
        lift([row]);
        return;
      }
      turnTip(run, true);
      redraw();
    } else commitRun();
    return;
  }
  if (sel) { selectTap(x, y, wx, wy); return; }
  // Idle: a tap on an entity selects it, whatever the hand holds; a tap on
  // empty board is the held tool's. An inactive layer's entity is not
  // there to select.
  const row = pickAt(x, y);
  // With the belt planner held, a tap on a placed belt starts a run FROM it:
  // that belt is turned to follow the run on Build. Machines and underground
  // ends still select; a long press still selects a belt's whole run.
  if (row >= 0 && !tool && beltHeld() && isBeltRow(row)) startRun(x, y, row);
  else if (row >= 0) lift([row]);
  else if (tool) startPlace(wx, wy);
  else if (beltHeld() && x >= 0 && y >= 0 && x < board.width && y < board.height) startRun(x, y);
}

// --- planning a belt run --------------------------------------------------
//
// Tap starts a run on the tapped cell, a drag moves its tip, a tap on the
// tip turns it, and any other tap -- or Build -- places it. Two fingers stay
// the camera throughout.

const STEPS = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const dirToward = (from, to) => STEPS.findIndex(s => s[0] === to.x - from.x && s[1] === to.y - from.y);

function beltHeld() {
  const t = shell?.heldTool;
  return !!t && t.kind === "belt";
}

function isBeltRow(row) {
  return (board.field(row, T.entity.F_TYPE) | 0) === T.cell.TYPE_BELT;
}

// The run's start cell, when it is a placed belt the run will turn, counts
// as free: the plan may claim it.
function overStart(x, y) {
  return !!run?.over && x === run.start[0] && y === run.start[1] && board.entityAt(x, y) === run.over;
}

// The route actually taken, and its plan: see chooseRoute() in planner.js.
// `free` counts the start cell when the run turns the belt it starts on.
function routeChoice() {
  return chooseRoute(run, (x, y) => overStart(x, y) || board.isFree(x, y), T.under.MAX_GAP);
}

function currentPlan() {
  if (!run || !board) return null;
  return routeChoice().plan;
}

// Every run a Build would lay: the run, and with the vector on, a copy per
// k whose start is start + k * v0 (the vector the run began with) and whose
// end is end + k * v (the vector now). So once a run has begun, picking a
// new vector swings the copies' ENDS about their fixed starts: a bus laid
// east and re-vectored north fans its tips up a column.
//
// Copies are planned in sequence over the claims of the ones before -- their
// belts and underground ends; a tunnel's buried tiles stay free -- so a copy
// may tunnel under an earlier one, and a copy that does not get through
// (routeWorks: a blocked last cell excused) is dropped. Copy 0 always shows,
// red where blocked. A copy whose start lands on a placed belt turns it, as
// the run itself does.
//
// ONE ROUTE FOR THE WHOLE BUS, so it stays parallel -- and it is chosen for
// the bus, not for copy 0 alone: the player's route, unless the other gets
// strictly more of the copies through. (A bus whose starts sit in a row
// can never go H-first along that row: every copy's start lies on copy 0's
// first leg. Copy 0's own route would doom all the others.)
// Returns { route, forced, copies: [{ plan, over, start, end }] }.
function runCopies() {
  if (!run || !board) return { route: run?.route, forced: false, copies: [] };
  if (!vectoring()) {
    const { route, forced, plan } = routeChoice();
    return { route, forced, copies: [{ plan, over: run.over && overStart(run.start[0], run.start[1]) ? run.over : 0, start: run.start, end: run.end }] };
  }
  const key = `${board.revision}|${JSON.stringify(run)}|${vec.v}|${vec.count}|${forceOn}`;
  if (busCache?.key === key) return busCache.bus;
  const mine = busFor(run.route);
  const otherRoute = run.route === ROUTE_H_FIRST ? ROUTE_V_FIRST : ROUTE_H_FIRST;
  const other = busFor(otherRoute);
  const bus = other.through > mine.through
    ? { route: otherRoute, forced: true, copies: other.copies }
    : { route: run.route, forced: false, copies: mine.copies };
  busCache = { key, bus };
  return bus;
}
let busCache = null;

// The bus laid on one route: its kept copies, and how many get through.
function busFor(route) {
  const v0 = run.v0 && !isZero(run.v0) ? run.v0 : vec.v;
  const claims = new Claims((x, y) => board.isFree(x, y));
  const copies = [];
  let through = 0;
  for (let k = 0; k < vec.count; k++) {
    const start = [run.start[0] + k * v0[0], run.start[1] + k * v0[1]];
    const end = [run.end[0] + k * vec.v[0], run.end[1] + k * vec.v[1]];
    if (!inBoard(start) || !inBoard(end)) continue;
    const row = pickAt(start[0], start[1]);
    const over = k === 0 ? (run.over && overStart(start[0], start[1]) ? run.over : 0)
                         : row >= 0 && isBeltRow(row) ? row : 0;
    const free = (x, y) => (over && x === start[0] && y === start[1]) || claims.free(x, y);
    const plan = planRun({ ...run, route, start, end, over }, free, T.under.MAX_GAP);
    // Under Force, a cell blocked by something on the board (not by an
    // earlier copy) is no obstacle: Build deletes what is there.
    const clearable = (c) => forceOn && !claims.taken.has(`${c.x},${c.y}`) && pickAt(c.x, c.y) >= 0;
    const ok = routeWorks(plan) || plan.cells.every(c => c.kind !== "blocked" || clearable(c));
    if (ok) through++;
    if (k > 0 && !ok) continue;
    claims.claim(plan.cells.filter(p => p.kind !== "buried" && (p.kind !== "blocked" || clearable(p))).map(p => [p.x, p.y]));
    copies.push({ plan, over, start, end });
  }
  return { copies, through };
}

const inBoard = ([x, y]) => x >= 0 && y >= 0 && x < board.width && y < board.height;

// The plan in the renderer's own shapes, so ghosts draw with the same code
// as the real thing.
function ghostOf(plan, over = run?.over && overStart(run.start[0], run.start[1]) ? run.over : 0) {
  if (!plan) return null;
  const belts = [], unders = [], blocked = [];
  plan.cells.forEach((c, i) => {
    if (c.kind === "blocked") { blocked.push(c); return; }
    if (c.kind === "buried") return;
    if (c.kind === "entry" || c.kind === "exit") {
      const pair = plan.pairs.find(([a]) => a === i);
      const mate = pair ? plan.cells[pair[1]] : null;
      unders.push({ x: c.x, y: c.y, dir: c.dir, exit: c.kind === "exit", span: mate ? [mate.x, mate.y] : null });
      return;
    }
    // A belt's incoming arm: from the cell before it, if that one will exist
    // and feed it; the first belt asks the board who feeds it now.
    const prev = plan.cells[i - 1];
    let inDir = -1;
    if (!prev) inDir = board.incoming(c.x, c.y, c.dir);
    else if (prev.kind !== "blocked" && prev.kind !== "buried" && prev.kind !== "entry") inDir = dirToward(c, prev);
    // The placed belt a run starts on keeps its seed, so its ghost shows it.
    let seed = 0;
    if (i === 0 && over && board.field(over, T.entity.F_SEED_ON)) {
      seed = board.field(over, T.entity.F_SEED_VALUE) > 0 ? 1 : -1;
    }
    belts.push({ x: c.x, y: c.y, dir: c.dir, inDir, seed });
  });
  return { belts, unders, blocked };
}

function startRun(x, y, over = 0) {
  const tool = shell.heldTool;
  // Starting on a placed belt, a one-cell run keeps that belt's facing until
  // turned, so Build with nothing changed changes nothing.
  const dir = over ? board.field(over, T.entity.F_DIR) | 0 : tool.dir | 0;
  // A slot saved while the line route existed may still say 2.
  const route = ROUTES.includes(tool.route) ? tool.route : ROUTE_H_FIRST;
  run = { start: [x, y], end: [x, y], route, tipTurn: 0, singleDir: dir, defaultDir: dir, over,
          v0: vectoring() ? vec.v.slice() : null };
  syncBar();
}

function cancelRun() {
  run = null;
  grab = null;
  syncBar();
}

function commitRun() {
  const { copies } = runCopies();
  // Force: what blocks the run and its copies is deleted, all of it before
  // anything is built (so a copy never deletes one laid a moment before),
  // and the runs go down over it. Only the cells a run could not have --
  // not the ones it tunnels under, which it never wanted. A cell blocked by
  // an inactive layer stays blocked.
  if (forceOn) clearCells(copies.flatMap(({ plan }) => plan.cells.filter(c => c.kind === "blocked" && pickAt(c.x, c.y) >= 0)));
  copies.forEach(({ plan, over }) => {
    if (forceOn) plan = { ...plan, cells: plan.cells.map(c => (c.kind === "blocked" && board.isFree(c.x, c.y) ? { ...c, kind: "belt" } : c)) };
    if (over && board.entityAt(plan.cells[0].x, plan.cells[0].y) === over) {
      // The belt a run starts on: turned in place to its planned facing, so
      // its row and seed survive. If the planner made it an underground
      // entrance instead (an obstacle right after the start), it is replaced.
      const c = plan.cells[0];
      if (c.kind === "belt") board.turnBelt(over, c.dir);
      else board.eraseRows([over]);
    }
    board.buildPlan(plan, { derive: false });
  });
  if (copies.length) board.derive();
  cancelRun();
}

// Delete whatever occupies these cells (whole entities: one cell of a
// machine takes the machine, as erasing does on the desktop).
function clearCells(cells) {
  const rows = new Set();
  // Force build never deletes what an inactive layer holds.
  for (const c of cells) { const r = pickAt(c.x, c.y); if (r >= 0) rows.add(r); }
  if (!rows.size) return;
  if (rows.has(inspectRow)) inspect(-1);
  board.eraseRows([...rows]);
}

// --- placing a machine, a raw belt or a stamp -----------------------------
//
// A tap starts placing: a ghost centred on the tap. A drag moves it. Then:
//   tap ON the ghost (or within the tap margin of it)  place it, and keep the
//                       ghost where it is -- so a row of machines is a row
//                       of taps on the ghost, nudging it between them;
//   tap anywhere else   place it, and stop placing.
// A machine places only if every cell is free, as the desktop does. A stamp
// places PARTIALLY -- whatever fits, the desktop's shift-click paste. The
// tap elsewhere leaves placing even when nothing was placed.

function placeable(tool) {
  return !!tool && (tool.kind === "structure" || tool.kind === "rawbelt" || tool.kind === "under" || tool.kind === "stamp");
}

// What a tap would place: the held Build tool, or the stamp Select is
// pasting (`pasting: true`). Null when taps do not place.
function placer() {
  if (!shell) return null;
  if (shell.state.mode === "build" && placeable(shell.heldTool)) return shell.heldTool;
  const st = shell.activeStamp;
  return st ? { kind: "stamp", stamp: st.stamp, pasting: true } : null;
}

function typeIdOf(name) {
  return typeByName(T, name)?.id ?? NaN;
}

// The tool at the ghost's position: what would be built, and where it is
// blocked. Null when not placing.
function currentPlacement() {
  const tool = placer();
  if (!place || !board || !tool) return null;
  const one = tool.kind === "rawbelt" || tool.kind === "under";
  const w = tool.kind === "stamp" ? tool.stamp.w : one ? 1 : orientOf(tool).w;
  const h = tool.kind === "stamp" ? tool.stamp.h : one ? 1 : orientOf(tool).h;
  return placementAt(tool, originFor(w, h, place.px, place.py));
}

// A tool places a fresh machine, so its type's own orientation (a button
// tool places a 3 x 3: a resized one is placed by copying it).
function orientOf(tool) {
  return orientFor(T.types[typeIdOf(tool.type)], tool.dir | 0, tool.flip);
}

// The cells a placement would occupy, as [x, y].
function placementCells(pl) {
  if (pl.kind === "stamp") return stampCells(T, pl.tool.stamp, pl.origin[0], pl.origin[1]).map(([x, y]) => [x, y]);
  const out = [];
  for (let dx = 0; dx < pl.w; dx++) for (let dy = 0; dy < pl.h; dy++) out.push([pl.origin[0] + dx, pl.origin[1] + dy]);
  return out;
}

// Is the vector making copies right now?
const vectoring = () => vec.on && !isZero(vec.v);

// Every placement a tap would make: the ghost, and with the vector on, its
// copies at k * v -- each laid in sequence and dropped unless it fits whole
// on the board as the earlier copies leave it. The original is always kept,
// red where it is blocked, as without a vector.
function placements() {
  const base = currentPlacement();
  if (!base) return [];
  if (!vectoring()) return [base];
  // Under Force, what is on the board does not stop a copy (it is deleted
  // when placed); an inactive layer's entity, and an earlier copy, do.
  const free = forceOn ? (x, y) => board.isFree(x, y) || pickAt(x, y) >= 0 : (x, y) => board.isFree(x, y);
  return layCopies(offsets(vec.v, vec.count), free, (off, claims) => {
    const pl = off[0] || off[1] ? placementAt(base.tool, [base.origin[0] + off[0], base.origin[1] + off[1]]) : base;
    const cells = placementCells(pl);
    const ok = claims.fits(cells);
    // A partly blocked original stamp still builds what fits.
    const claim = ok ? cells : pl.kind === "stamp" ? cells.filter(([x, y]) => claims.free(x, y)) : [];
    return { pl, cells, ok, claim };
  }).map(c => c.pl);
}

// The placement of `tool` with its footprint's corner at `origin`.
function placementAt(tool, origin) {
  if (tool.kind === "stamp") {
    const st = tool.stamp;
    const at = st.entries.map(e => [origin[0] + e.dx, origin[1] + e.dy]);
    const ghost = stampGhost(board, st.entries, at);
    const notes = (st.notes || []).map(n => shiftNote(n, origin[0], origin[1]));
    return { tool, kind: "stamp", origin, w: st.w, h: st.h, entries: st.entries, at, ghost, blocked: ghost.blocked, notes };
  }
  const dir = tool.dir | 0, flip = !!tool.flip;
  if (tool.kind === "rawbelt") {
    const free = board.isFree(origin[0], origin[1]);
    return { tool, kind: "rawbelt", origin, dir, w: 1, h: 1, value: toolValue(tool),
             blocked: free ? [] : [{ x: origin[0], y: origin[1] }] };
  }
  if (tool.kind === "under") {
    // One end: an entrance, or (flip set) an exit -- the tool's polarity,
    // which each placement toggles so the next tap lays the other half.
    const free = board.isFree(origin[0], origin[1]);
    return { tool, kind: "under", origin, dir, exit: flip, w: 1, h: 1,
             blocked: free ? [] : [{ x: origin[0], y: origin[1] }] };
  }
  const type = typeIdOf(tool.type);
  const o = orientFor(T.types[type], dir, flip);
  const { blocked } = board.footprint(type, origin, dir, flip);
  return { tool, kind: "structure", type, origin, dir, flip, w: o.w, h: o.h, o,
           value: toolValue(tool), ascii: tool.ascii ?? null, mode: tool.mode ?? null, wait: toolWait(tool), blocked };
}

function placeGhost(pl) {
  if (!pl) return null;
  const [x, y] = pl.origin;
  const box = { x, y, w: pl.w, h: pl.h };
  if (pl.kind === "stamp") return { ...pl.ghost, box };
  if (pl.kind === "rawbelt") {
    const seed = pl.value === null ? 0 : pl.value > 0 ? 1 : -1;
    return { belts: [{ x, y, dir: pl.dir, inDir: board.incoming(x, y, pl.dir), seed }],
             blocked: pl.blocked, box };
  }
  if (pl.kind === "under") {
    // The span to the end it would pair with, as the placed pair draws it.
    const mate = pl.blocked.length ? -1 : board.findUnderPartner(x, y, pl.dir, pl.exit);
    const span = mate > 0 ? [board.field(mate, T.entity.F_ORIGIN_X) | 0, board.field(mate, T.entity.F_ORIGIN_Y) | 0] : null;
    return { unders: [{ x, y, dir: pl.dir, exit: pl.exit, span }], blocked: pl.blocked, box };
  }
  const isButton = T.types[pl.type].name === "button";
  const emit = T.types[pl.type].name === "source" || isButton ? pl.value : null;
  return { structs: [{ type: pl.type, x, y, dir: pl.dir, flip: pl.flip, w: pl.w, h: pl.h, o: pl.o, emit, ascii: pl.ascii, button: isButton }],
           blocked: pl.blocked, box };
}

function startPlace(wx, wy) {
  place = { px: wx, py: wy };
  syncBar();
}

function endPlace() {
  place = null;
  grab = null;
  syncBar();
}

// Build what the ghosts show: the original and every copy the vector kept,
// in order, with one re-derive for the lot. A machine or raw belt only if
// every cell is free; a stamp, whatever of it fits. Returns whether
// anything was placed.
function placeOnce() {
  const pls = placements();
  let any = false;
  pasteLayers = { created: 0, hidden: 0, locked: 0 };
  // Force: everything in the way of the original and its copies goes, all
  // before anything is placed -- so a copy never deletes one placed a moment
  // before. Inactive layers are spared (clearCells()), and what they block
  // simply does not go down.
  if (forceOn) {
    const hit = pls.flatMap(pl => placementCells(pl).filter(([x, y]) => !board.isFree(x, y)).map(([x, y]) => ({ x, y })));
    clearCells(hit);
  }
  pls.forEach((pl, k) => { if (placeOne(pl, k === 0)) any = true; });
  // An underground end placed: the tool's polarity switches, so the next
  // tap lays the other half of the pair (entrance, exit, entrance, ...).
  const held = pls[0]?.tool;
  if (any && held?.kind === "under" && !held.pasting) { held.flip = !held.flip; shell.changed(); }
  // Only the cut's first placement is the move; pasting it again copies.
  if (any && place) place.keepLayers = false;
  if (pasteLayers.created) layersChanged(true);
  if (any) board.derive();
  if (layersOn() && (pasteLayers.hidden || pasteLayers.locked)) {
    const n = (k, what) => `${k} ${k === 1 ? "entity" : "entities"} on ${what} layers`;
    const parts = [pasteLayers.hidden && n(pasteLayers.hidden, "hidden"), pasteLayers.locked && n(pasteLayers.locked, "inactive")].filter(Boolean);
    toast(`Pasted ${parts.join(" and ")}.`, 4000);
  }
  redraw();
  return any;
}
// What the last placeOnce() did to layers: new layers made by a paste, and
// how many pasted entities landed where they cannot be seen or touched.
let pasteLayers = { created: 0, hidden: 0, locked: 0 };

// One placement, without re-deriving. Each is checked against the board as
// the ones before it left it. Force has already cleared the way (placeOnce()).
function placeOne(pl, original) {
  if (pl.kind === "stamp") {
    // A cut being put down is a move: its entities keep their layers. Any
    // other paste makes copies, which go on the current layer.
    // Every other paste keeps them too, by NAME (layers.js resolveLayers): a
    // name this save has merges into its layer, whose colour stands; a name
    // it lacks becomes a new layer with the stamp's name and colour. That is
    // what carries a stamp's layers into another save. A stamp from before
    // layers were recorded goes on the current layer.
    const keep = original && place?.keepLayers;
    let entries = pl.entries;
    if (!keep) {
      // Only for entries that will go down: a blocked entity makes no layer.
      const fits = pl.entries.map((e, i) => !board.entryBlocked(e, pl.at[i][0], pl.at[i][1]).length);
      const r = resolveLayers(board.layers, pl.entries.map((e, i) => (fits[i] ? e : { ...e, layerRef: undefined })));
      entries = r.entries;
      pasteLayers.created += r.created.length;
    }
    // Labels always fit. A label edit is not a board edit (it must not
    // restart the simulation), so only placed entities count for the derive.
    if (pl.notes.length) { board.notes.push(...pl.notes.map(n => ({ ...n, rect: n.rect.slice() }))); board.notesRev++; }
    const placed = board.placeEntries(entries, pl.at, { derive: false });
    for (const i of placed) {
      const id = entries[i].layer ?? board.layers.current;
      if (!isVisible(board.layers, id)) pasteLayers.hidden++;
      else if (!isActive(board.layers, id)) pasteLayers.locked++;
    }
    return placed.size > 0;
  }
  if (placementCells(pl).some(([x, y]) => !board.isFree(x, y))) return false;
  const [x, y] = pl.origin;
  if (pl.kind === "rawbelt") board.spawnBelt(x, y, pl.dir, pl.value);
  else if (pl.kind === "under") {
    // Pairs with the nearest unpaired end of the other role facing the same
    // way (Engine.find_under_partner), so an entrance then an exit joins.
    const row = board.spawn1(T.cell.TYPE_UNDER, x, y, pl.dir, { isExit: pl.exit });
    const mate = board.findUnderPartner(x, y, pl.dir, pl.exit);
    if (mate > 0) board.pairUnder(row, mate);
  }
  else board.spawnStructure(pl.type, pl.origin, pl.dir, pl.flip, { emit: pl.value, ascii: pl.ascii, mode: pl.mode, wait: pl.wait, derive: false });
  return true;
}

// Is screen point (sx, sy) on the w x h cell box at (x, y), or within
// TUNE.tapMarginPx of it?
function onCells(sx, sy, x, y, w, h) {
  const [x0, y1] = cam.worldToScreen(x, y + h);
  const [x1, y0] = cam.worldToScreen(x + w, y);
  const m = TUNE.tapMarginPx;
  return sx >= x0 - m && sx <= x1 + m && sy >= y1 - m && sy <= y0 + m;
}

// On the ghost, or on any of its copies.
function onGhost(sx, sy) {
  return placements().some(pl => onCells(sx, sy, pl.origin[0], pl.origin[1], pl.w, pl.h));
}

// --- the selection ----------------------------------------------------------
//
// Not a mode: tapping an entity in Build starts it, and it ends -- handing
// the taps back to the held tool -- whenever nothing is selected.
//
//   tap a board entity        select it: lifted off the board into `sel`
//   tap a selected entity     deselect it: placed back where it now is,
//                             if it fits -- otherwise it stays selected
//   tap empty board           deselect everything that fits
//   drag from a selected one  move the whole selection
//   drag with Box armed       a rectangle that adds what it touches
//   Turn buttons              turn / mirror the selection as one stamp
//
// Labels join it too: a box picks up every (visible) label it touches, and
// they are lifted off board.notes into the stamp's `notes`, so they move,
// turn, delete, cut, copy and paste with the rest (stamp.js keeps them
// upright). A label always fits, so it goes back down whenever the whole
// selection does; a tap on a selected label puts that one back.

const selOrigin = () => originFor(sel.stamp.w, sel.stamp.h, sel.px, sel.py);

// The selection's entries with absolute origins in dx/dy.
function selAbs() {
  const [ox, oy] = selOrigin();
  return sel.stamp.entries.map(e => ({ ...e, dx: ox + e.dx, dy: oy + e.dy }));
}

// The selection's labels with absolute rects.
function selNotes() {
  if (!sel) return [];
  const [ox, oy] = selOrigin();
  return (sel.stamp.notes || []).map(n => shiftNote(n, ox, oy));
}

// The selected label at world point (wx, wy), or -1.
const selNoteAt = (wx, wy) => (sel && notesOn() ? noteAt(selNotes(), wx, wy) : -1);

// Replace the selection with these absolute entries and labels (by default
// the labels it already holds). The pose is re-centred on their box, so a
// turn after a membership change pivots on what is actually selected.
function setSel(abs, notes = selNotes()) {
  if (!abs.length && !notes.length) sel = null;
  else {
    const { stamp, origin } = makeStamp(T, abs, notes);
    sel = { stamp, px: origin[0] + stamp.w / 2, py: origin[1] + stamp.h / 2 };
  }
  shell.setSelection(sel ? sel.stamp.entries.length + sel.stamp.notes.length : 0);
  // Nothing left selected: the selection's picker has nothing to repeat,
  // and there is nothing left to index.
  if (!sel && vec.picking === "select") closePicker(false);
  if (!sel) shell.setIndexing(null);
  syncHistory();
  redraw();
}

// The selected entry covering cell (x, y), or -1.
function selIndexAt(x, y) {
  if (!sel) return -1;
  const [ox, oy] = selOrigin();
  const hit = stampCells(T, sel.stamp, ox, oy).find(([cx, cy]) => cx === x && cy === y);
  return hit ? hit[2] : -1;
}

// Lift entity rows, and labels (the board.notes records themselves), into
// the selection.
function lift(rows, notes = []) {
  rows = [...new Set(rows)].filter(r => r > 0);
  notes = [...new Set(notes)].filter(n => board.notes.includes(n));
  if (!rows.length && !notes.length) return;
  const abs = sel ? selAbs() : [];
  const held = selNotes();
  let caught = [];
  if (rows.length) {
    caught = board.capture(rows).map(e => ({ ...e, partner: e.partner === null ? null : e.partner + abs.length }));
    board.eraseRows(rows);
    if (rows.includes(inspectRow)) inspect(-1);
  }
  if (notes.length) {
    for (const n of notes) board.notes.splice(board.notes.indexOf(n), 1);
    noteEdit = -1;   // indices moved; no editor is open during a selection anyway
    board.notesRev++;
  }
  setSel([...abs, ...caught], [...held, ...notes]);
}

// Put the selection's labels `which` (indices into selNotes()) back on the
// board where the selection now has them. A label always fits.
function dropNotes(which) {
  if (!sel || !which.length) return;
  const all = selNotes();
  const want = new Set(which);
  for (const k of which) board.notes.push(all[k]);
  board.notesRev++;
  setSel(selAbs(), all.filter((_, k) => !want.has(k)));
}

// Place the selected entries `which` (indices) back on the board where the
// selection now has them. Each goes back only if it fits; the rest stay.
function drop(which) {
  if (!sel) return;
  const abs = selAbs();
  const want = new Set(which);
  const order = abs.map((_, i) => i).filter(i => want.has(i));
  const sub = subset(abs, i => want.has(i));
  const placed = board.placeEntries(sub, sub.map(e => [e.dx, e.dy]));
  const placedOrig = new Set([...placed].map(k => order[k]));
  setSel(subset(abs, i => !placedOrig.has(i)));
}

// Everything that fits goes down, and every label.
function dropAll() {
  if (!sel) return;
  dropNotes(sel.stamp.notes.map((_, k) => k));
  if (sel) drop(sel.stamp.entries.map((_, i) => i));
}

function selectTap(x, y, wx, wy) {
  // A selected label draws over the rest, so it wins the tap: it goes back.
  const k = selNoteAt(wx, wy);
  if (k >= 0) { dropNotes([k]); return; }
  const i = selIndexAt(x, y);
  if (i >= 0) { drop([i]); return; }
  const row = pickAt(x, y);
  if (row >= 0) lift([row]);
  else dropAll();
}

// Add every board entity the box touches to the selection, and every label
// whose box it touches (if labels are showing: hidden ones take no taps,
// so they take no boxes either). It only adds: what is already selected
// stays selected.
function boxAdd(r) {
  const rows = new Set();
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const row = pickAt(x, y);
      if (row >= 0) rows.add(row);
    }
  }
  const notes = notesOn() ? board.notes.filter(n => isText(n) && noteTouches(n, r)) : [];
  lift([...rows], notes);
}

// Labels off the board that still draw: the selection's (outlined, as a
// lifted entity is) and those a paste would place, ghosted.
function ghostNotes() {
  if (!board || !notesOn()) return null;
  const out = [];
  const held = selNotes();
  if (held.length) out.push({ notes: held, lifted: true });
  for (const pl of placements()) if (pl.kind === "stamp" && pl.notes.length) out.push({ notes: pl.notes, lifted: false });
  return out.length ? out : null;
}

function selGhost() {
  if (!sel || !board) return null;
  const abs = selAbs();
  const g = stampGhost(board, abs, abs.map(e => [e.dx, e.dy]));
  return { ...g, outlines: g.boxes };
}

function selectTurn(cw) {
  if (!sel) return;
  sel.stamp = rotated(T, sel.stamp, cw);
  redraw();
}

// Reverse the selection's belts and undergrounds, in place: items run the
// other way along the same cells. A belt turns to face WHAT FED IT -- at a
// corner that is the side it came in by, not the reverse of where it was
// pointing (a corner fed from the west and facing north must face west,
// not south, or the reversed run breaks at every turn). A belt whose feeder
// is not in the selection (a run's tail) simply turns round. Feeders are
// read from the selection as it was, all at once, before any is changed --
// through the same emit mask the run tracer uses, since the selection is
// lifted off the board. An underground end swaps entrance for exit AND
// reverses, as the desktop's empty-hand R does to a placed pair. The machines
// with a natural inverse turn into it (reversedGate(): Swap and Reciprocal
// half-turn, Merge and Route trade places and half-turn), so a copied tree of
// them, reversed, undoes what the original did; other machines are not
// touched. The change lands when the selection goes down.
function selectReverse() {
  if (!sel) return;
  const abs = selAbs();
  const at = abs.map(e => [e.dx, e.dy]);
  const mine = emitMask(board, abs, at);
  const W = board.width;
  // Only the selection's own entries count as feeders.
  const emits = (nx, ny, d) => { const k = ny * W + nx; return mine.has(k) && !!(mine.get(k) & (1 << d)); };
  const dirs = abs.map(e => {
    if (e.type === "under") return (e.dir + 2) % 4;
    if (e.type !== "belt") return e.dir;
    const from = board.incoming(e.dx, e.dy, e.dir, emits);
    return from >= 0 ? from : (e.dir + 2) % 4;
  });
  sel.stamp.entries = sel.stamp.entries.map((e, i) => {
    if (e.type === "belt") return { ...e, dir: dirs[i] };
    if (e.type === "under") return { ...e, dir: dirs[i], exit: !e.exit };
    return reversedGate(e);
  });
  redraw();
}

function selectFlip() {
  if (!sel) return;
  sel.stamp = mirrored(T, sel.stamp);
  redraw();
}

// Delete, Cut and Copy act on the selection; none of them is a mode. Cut
// and Copy start pasting with the ghost exactly where the selection was --
// the selection's own pose, so the stamp lands cell for cell on it. A cut
// is therefore a selection turned into a stamp you can carry off or
// cancel; a copy's ghost sits over the originals.
function selectCommand(c) {
  if (!sel) return;
  if (c === "delete") { setSel([], []); return; }
  const pose = [sel.px, sel.py];
  // The stamp records each entity's layer by name and colour, so pasting it
  // -- here or into another save -- lands on layers of the same names.
  const id = shell.addStamp({ ...sel.stamp, entries: tagLayers(board.layers, sel.stamp.entries) });
  if (c === "cut") { setSel([], []); enterPaste(id, pose); if (place) place.keepLayers = true; return; }
  // Copy: the selection goes back down. If all of it fit, there is nothing
  // left selected and the copy is ready to paste; anything that could not go
  // back stays selected for the player to deal with.
  dropAll();
  if (!sel) enterPaste(id, pose);
}

// Entering paste puts the selection down first, and deletes whatever of it
// could not go down: a paste never coexists with a selection. `pose`, if
// given, puts the ghost up straight away at that centre point.
function enterPaste(id, pose = null) {
  dropAll();
  if (sel) setSel([], []);
  place = pose ? { px: pose[0], py: pose[1] } : null;
  shell.setPasting(id);
  syncBar();
}

// --- long press: a whole belt run ------------------------------------------
//
// In Build with nothing planned, or while selecting, a long press on a belt
// or underground selects the whole run through it (core/segments.py's
// segment). If every cell of that run is already selected, it deselects
// them instead. The run is traced over the board AND the selection
// together, so a run that is partly lifted is still one run.
function onLongPress(sx, sy) {
  if (presenting) return false;
  // Set audio region armed: a hold starts the box at the finger, in either
  // mode, rather than a selection.
  if (board && regionArmed) { dragHooks.begin(sx, sy); return "drag"; }
  if (!board || shell.state.mode !== "build" || vec.picking) return false;
  if (run || place || shell.activeStamp) return false;
  const [x, y] = cellUnder(sx, sy);
  const abs = sel ? selAbs() : [];
  const at = abs.map(e => [e.dx, e.dy]);
  const W = board.width;
  const lifted = new Map();   // cell key -> selection index, belts and undergrounds only
  abs.forEach((e, i) => { if (e.type === "belt" || e.type === "under") lifted.set(e.dy * W + e.dx, i); });
  const node = (cx, cy) => {
    const i = lifted.get(cy * W + cx);
    if (i !== undefined) {
      const e = abs[i];
      return { kind: e.type, dir: e.dir, exit: !!e.exit, key: `s${i}`, sel: i,
               partner: e.partner !== null && e.partner !== undefined ? at[e.partner] : null };
    }
    return board.beltNode(cx, cy);
  };
  const emits = emitsWith(board, emitMask(board, abs, at));
  // A hold on an inactive layer's belt is a hold on nothing: it arms a box.
  const lockedHere = board.entityAt(x, y) >= 0 && pickAt(x, y) < 0 && selIndexAt(x, y) < 0;
  const cells = lockedHere ? [] : traceRun(node, (cx, cy, d) => board.incoming(cx, cy, d, emits), x, y);
  if (!cells.length) {
    // A hold on a selected entity stays a press: a slow drag from it still
    // moves the selection, as it always did.
    if (sel && (selIndexAt(x, y) >= 0 || selNoteAt(...cam.screenToWorld(sx, sy)) >= 0)) return false;
    // Anywhere else but a belt, the hold arms a box selection at the press,
    // drawn at once so the hold reads as having taken. The finger now drags
    // the box out; lifting it without moving does nothing.
    const world0 = cam.screenToWorld(sx, sy);
    grab = { box: world0, held: [sx, sy] };
    boxRect = rectOf(world0, world0);
    redraw();
    return "drag";
  }
  // The run is traced whole, but only its active cells are lifted.
  const rows = cells.filter(c => c.row !== undefined && pickable(c.row)).map(c => c.row);
  if (rows.length) lift(rows);
  else drop(cells.map(c => c.sel));
  return true;
}

function exitPaste() {
  place = null;
  grab = null;
  shell.setPasting(null);
  syncBar();
}

// --- one-finger drags -----------------------------------------------------
// Whatever is dragged follows the finger's MOTION, not its position: it
// never jumps under the thumb, so the thumb never hides it.

// How far a held finger must move before its box counts as dragged (CSS px).
const HELD_SLOP = 8;

function cellUnder(sx, sy) {
  const [wx, wy] = cam.screenToWorld(sx, sy);
  return [Math.floor(wx), Math.floor(wy)];
}

const dragHooks = {
  // (sx, sy): where the press was. Called with no point after a pinch drops
  // back to one finger, which never starts a selection drag of its own.
  wants(sx, sy) {
    if (presenting) return false;
    // Set audio region armed: any one-finger drag draws the box.
    if (regionArmed) return sx !== undefined;
    // The Hand's picked-up layer label, dragged from anywhere on it.
    if (shell.state.mode === "hand") return sx !== undefined && labelSel !== null && layerLabelHit(sx, sy) === labelSel;
    if (vec.picking) return sx !== undefined;
    if (labelHeld()) return sx !== undefined && (gripHit(sx, sy) >= 0 || noteHit(sx, sy) >= 0);
    if (run || place) return true;
    if (!shell.selecting) return false;
    if (sx === undefined) return false;
    if (buttonGripHit(sx, sy) >= 0) return true;
    return selIndexAt(...cellUnder(sx, sy)) >= 0 || selNoteAt(...cam.screenToWorld(sx, sy)) >= 0;
  },
  begin(sx, sy) {
    const world0 = cam.screenToWorld(sx, sy);
    if (regionArmed) { grab = { region: true, box: world0 }; boxRect = rectOf(world0, world0); redraw(); return; }
    if (shell.state.mode === "hand") {
      const l = labelSel !== null && byId(board.layers, labelSel);
      if (l) grab = { layerLabel: l, off0: [l.labelDx || 0, l.labelDy || 0], world0 };
      return;
    }
    if (labelHeld()) {
      // The grip first: grabbing the corner must never read as grabbing the box.
      const g = gripHit(sx, sy);
      const i = g >= 0 ? g : noteHit(sx, sy);
      if (i >= 0) grab = { note: board.notes[i], r0: board.notes[i].rect.slice(), world0, resize: g >= 0 };
      return;
    }
    if (vec.picking) {
      // The first drag after opening the picker sets the anchor where it starts.
      if (!vec.anchor) vec.anchor = [Math.floor(world0[0]), Math.floor(world0[1])];
      grab = { vec: true, v0: pickV().slice(), world0 };
      redraw();
      return;
    }
    // A run's drag always moves its TIP. Moving the start too was tried and
    // read as confusing in practice: Cancel and re-tap is the way to move it.
    if (run) grab = { cell0: run.end.slice(), world0 };
    else if (place) grab = { p0: [place.px, place.py], world0 };
    else if (sel) {
      // A button's grip first: grabbing its corner must never move the lot.
      const g = buttonGripHit(sx, sy);
      if (g >= 0) {
        const abs0 = selAbs(), { w, h } = entrySize(T, abs0[g]);
        grab = { btnResize: true, abs0, w0: w, h0: h, world0, size: null };
      } else grab = { sel: true, p0: [sel.px, sel.py], world0 };
    }
  },
  move(sx, sy) {
    if (!grab) return;
    const [wx, wy] = cam.screenToWorld(sx, sy);
    if (grab.box) {
      if (grab.held && Math.hypot(sx - grab.held[0], sy - grab.held[1]) > HELD_SLOP) grab.held = null;
      boxRect = rectOf(grab.box, [wx, wy]);
      redraw();
      return;
    }
    const dx = wx - grab.world0[0], dy = wy - grab.world0[1];
    if (grab.layerLabel) {
      // The offset from the centre of mass, by the finger's motion: the
      // label keeps its grab point rather than jumping under the finger.
      const r = (v) => Math.round(v * 1000) / 1000;
      grab.layerLabel.labelDx = r(grab.off0[0] + dx);
      grab.layerLabel.labelDy = r(grab.off0[1] + dy);
      redraw();
      return;
    }
    if (grab.note) {
      // A label moves with the finger, kept to a thousandth of a cell as the
      // desktop saves it.
      const r = (v) => Math.round(v * 1000) / 1000;
      const [x0, y0, w0, h0] = grab.r0;
      // Resizing: the top-left stays put; world +Y is up and the box hangs
      // down from it, so dragging the grip down (dy < 0) makes it taller.
      grab.note.rect = grab.resize
        ? [x0, y0, r(Math.max(MIN_W, w0 + dx)), r(Math.max(MIN_H, h0 - dy))]
        : [r(x0 + dx), r(y0 + dy), w0, h0];
      touchNotes();
      return;
    }
    if (grab.vec) {
      const v = [grab.v0[0] + Math.round(dx), grab.v0[1] + Math.round(dy)];
      const cur = pickV();
      if (v[0] !== cur[0] || v[1] !== cur[1]) { setPickV(v); syncVector(); }
      return;
    }
    if (grab.btnResize) {
      // Width grows to the right; height grows DOWN (world +Y is up and the
      // grip is at the bottom), the top edge staying put.
      const w = clampSide(grab.w0 + Math.round(dx)), h = clampSide(grab.h0 - Math.round(dy));
      if (grab.size && grab.size[0] === w && grab.size[1] === h) return;
      grab.size = [w, h];
      setSel(resizeButtons(grab.abs0, w, h));
      return;
    }
    if (grab.sel) {
      if (!sel) return;
      sel.px = grab.p0[0] + dx;
      sel.py = grab.p0[1] + dy;
      redraw();
      return;
    }
    if (place && grab.p0) {
      place.px = grab.p0[0] + dx;
      place.py = grab.p0[1] + dy;
      redraw();
      return;
    }
    if (!run || !grab.cell0) return;
    const clamp = (v, hi) => Math.max(0, Math.min(hi - 1, v));
    const nx = clamp(Math.floor(grab.cell0[0] + 0.5 + dx), board.width);
    const ny = clamp(Math.floor(grab.cell0[1] + 0.5 + dy), board.height);
    if (run.end[0] === nx && run.end[1] === ny) return;
    run.end = [nx, ny];
    // A tip on a new cell goes back to straight on.
    run.tipTurn = 0;
    run.singleDir = run.defaultDir;
    syncBar();
  },
  end() {
    if (grab?.region) {
      const r = boxRect;
      boxRect = null;
      grab = null;
      if (r) setSoundRegion(r); else clearSoundSel();
      return;
    }
    // A moved layer label is one undo step, when the drag ends.
    if (grab?.layerLabel) board.layersRev++;
    // A held box the finger never dragged out selects nothing.
    if (grab?.box && grab.held) boxRect = null;
    if (grab?.box && boxRect) {
      const r = boxRect;
      boxRect = null;
      boxAdd(r);
    }
    grab = null;
    redraw();
  },
};

// The cells a box from world point a to b touches, as {x, y, w, h}.
function rectOf(a, b) {
  const x0 = Math.floor(Math.min(a[0], b[0])), x1 = Math.floor(Math.max(a[0], b[0]));
  const y0 = Math.floor(Math.min(a[1], b[1])), y1 = Math.floor(Math.max(a[1], b[1]));
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// --- saves ------------------------------------------------------------------

async function show(name, bytes) {
  try {
    endDryRun();      // before the new board's framing, which then stands
    clearSoundSel();  // a new board: everything sounds again
    MIC.pin = MIC.at = null; MIC.arming = false; panel.setMicPin(null);
    if (scriptRec) scriptRecordStop("a new board");
    endFollow(false);
    scriptSnap = null;
    board = await Board.fromNpz(T, bytes);
    script = board.script;   // the save's own interaction script, if any
    replayCache = null;
    panel.setBoardName(name.replace(/\.npz$/i, ""));
    loadAudioSettings();
    sim = new Sim(T, board);
    if (!wakeList) sim.setSleeping(false);
    // Every later rebuild (an edit, a Reset) is the worker's too.
    // Every rebuild -- an edit or a Reset -- starts the sim at tick 0, so the
    // clock's fraction and the audio start over with it, exactly as Reset
    // does: the recorder is stopped, and the synth's start tick and fade-in
    // apply again to the first ticks of the fresh start.
    sim.onRebuild = (alloc) => {
      clock.reset();
      if (audio) audio.rec.stop();
      workerBoard(false, alloc);
    };
    workerBoard(true);
    syncScreen();
    stopBakedPlay();
    if (audio) audio.rec.attach(sim);
    clock.reset();
    shell.setPaused(true);   // a freshly loaded board waits to be started
    run = null;
    place = null;
    sel = null;
    shell.setSelection(0);
    if (shell.state.pasteStamp !== null) shell.setPasting(null);
    // A loaded board is a fresh history, and its own checkpoint.
    history.reset(board.snapshot());
    noteEdit = -1;
    committed = editKey();
    boardName = name.replace(/\.npz$/i, "");
    loadGen++;
    prepareSave();
    syncHistory();
    syncBar();
    cam.frame(board.bounds);
    inspect(-1);
  } catch (err) {
    console.error(err);
    alert(`${name}: ${err.message}`);
  }
  redraw();
}

// --- autosave and the save on close -------------------------------------------
//
// Browser saves the app keeps by itself, listed with the others:
//   "auto save"  every 30 s, when the board changed since that slot's last
//   "autosave5"  every 5 min, likewise -- an older copy to fall back on
//   "autosave15" every 15 min, likewise
//   "exitsave"   whenever the app is hidden -- closed, switched away from,
//                the screen locked. On a phone that is the only warning a
//                close gives, and nothing asynchronous can be relied on to
//                finish in it, so the save's bytes are PREPARED ahead of time
//                (compressed after every committed step) and the hide only
//                writes them, synchronously, to localStorage.
// Both write the history's current state -- the last stable board -- so a
// selection half-lifted off the board is saved where it was picked up. On
// opening, the exitsave is loaded, unless the auto save is newer; each
// remembers the name of the board it holds. The two slower tiers are
// backups loaded by hand; resuming never picks them.
//
// NOTHING is written -- no tier, no exitsave -- until the player has edited
// the board this session. Opening the app must not clobber the saves it was
// opened to choose between: an old autosave could otherwise be overwritten
// by whatever the app resumed before the player got round to loading it.
// Loading a board is not an edit.
const AUTO_NAME = "auto save", EXIT_NAME = "exitsave";
const AUTOSAVES = [
  { name: AUTO_NAME, ms: 30 * 1000 },
  { name: "autosave5", ms: 5 * 60 * 1000 },
  { name: "autosave15", ms: 15 * 60 * 1000 },
];
let edited = false;       // has the player changed the board this session?
let boardName = "";
let loadGen = 0;          // which load the prepared bytes belong to
let ready = null;         // { key, bytes }: the current state, compressed
let preparing = false;
const saveKey = () => `${loadGen}:${committed}:${board?.audioRev ?? 0}:${board?.scriptRev ?? 0}`;

async function prepareSave() {
  if (!board || preparing) return;
  const key = saveKey();
  if (ready?.key === key) return;
  preparing = true;
  try {
    ready = { key, bytes: new Uint8Array(await board.toNpz(history.current)), name: boardName };
  } catch (e) {
    console.warn("could not prepare the autosave:", e);
  } finally {
    preparing = false;
  }
  if (saveKey() !== key) prepareSave();   // it moved on while compressing
}

// `sync`: the exitsave, written to localStorage before this returns (see
// saves.js); the tiers go to IndexedDB, asynchronously. Resolves to whether
// it was written.
async function writeAuto(name, sync = false) {
  if (!ready || !edited) return false;
  try {
    const p = putSave(name, ready.bytes, { board: ready.name }, { sync });
    await p;
    return true;
  } catch (e) {
    console.warn(`${name} failed:`, e);
    return false;
  }
}

// One tier's tick: write if the board moved on since this tier last wrote.
// `tier.writing` keeps a slow write from overlapping the next tick's.
async function autosave(tier) {
  if (!ready || ready.key === tier.key || tier.writing) return;
  const key = ready.key;
  tier.writing = true;
  try {
    if (await writeAuto(tier.name)) {
      tier.key = key;
      refreshLocalSaves();
    }
  } finally { tier.writing = false; }
}

// The saves list, and what the site stores, in the panel.
function refreshLocalSaves(selected) {
  panel.setLocalSaves(listSaves(), selected);
  storageInfo().then(info => panel.setStorageInfo(info));
}

function exitSave() {
  // Commit whatever was edited this very frame, if the board is stable; its
  // bytes may not be ready (compressing is asynchronous), in which case the
  // state one step back is written -- the price of saving with no warning.
  recordStep();
  writeAuto(EXIT_NAME, true);
}

// The save to open with: the exitsave, unless the auto save is newer.
function resumeSave() {
  const saves = listSaves();
  const exit = saves.find(e => e.name === EXIT_NAME), auto = saves.find(e => e.name === AUTO_NAME);
  if (auto && (!exit || (auto.savedAt || 0) > (exit.savedAt || 0))) return auto;
  return exit || null;
}

// --- browser saves ----------------------------------------------------------

// Save the board as it stands under `name`. A selection is lifted OFF the
// board, so it is put down first (what fits goes back, as leaving Build
// does); anything that still does not fit would be missing from the save,
// so that is asked about rather than lost quietly.
// Board > Open in 3D view: the board as it stands goes to the browser under
// VIEW3D_SAVE (with the board's own name beside it), and graph3d.html opens
// on it IN THIS TAB. A lifted selection is not on the board, so it is not
// in the view.
//
// Coming back has to find the same board. On opening, the app resumes its
// exitsave or auto save -- and those are written only once the player has
// edited this session, so after an unedited look at the 3D view a plain
// return would resume an OLDER board. So this entry in the tab's history is
// marked FROM3D first: both the 3D page's "Back to the editor" and the
// browser's own back button land on it, and startup then opens
// VIEW3D_SAVE, under its board's name, instead of resuming. Undo history
// and a running simulation do not survive the trip (the page reloads).
const VIEW3D_SAVE = "(3D view)";
const FROM3D = "#from3d";
async function open3D() {
  if (!board) return;
  if (!persistEnabled()) { toast("The 3D view is not available in a presentation"); return; }
  try {
    await putSave(VIEW3D_SAVE, await board.toNpz(), { board: boardName || VIEW3D_SAVE });
  } catch (err) {
    toast(`Could not hand the board to the 3D view: ${err.message}`);
    return;
  }
  window.history.replaceState(null, "", location.pathname + location.search + FROM3D);
  location.href = `graph3d.html?board=${encodeURIComponent(VIEW3D_SAVE)}`;
}

// Board > Send to 3D viewer: the board to the desktop viewer, if it is
// running. Nothing here changes: not the board, not the history, not the sim.
// A lifted selection is not on the board, so it is not sent.
let sending = false;
async function sendBoardToViewer() {
  if (!board || sending) return;
  sending = true;
  try {
    const { sendToViewer } = await import("./viewerlink.js");
    await sendToViewer(await board.toNpz(), boardName || "", { view: { ...view }, colours: { ...statusColours } });
    toast("Sent to the 3D viewer");
  } catch (err) {
    toast(err.message, 7000);
  } finally {
    sending = false;
  }
}

async function saveLocal(name) {
  if (!board) return;
  name = name || "board";
  dropAll();
  const lifted = sel ? sel.stamp.entries.length : 0;
  if (lifted && !confirm(`${lifted} selected ${lifted === 1 ? "entity does" : "entities do"} not fit back on the board and will not be in the save. Save anyway?`)) return;
  if (listSaves().some(e => e.name === name) && !confirm(`Replace the saved board "${name}"?`)) return;
  try {
    await putSave(name, await board.toNpz());
  } catch (err) {
    alert(`Could not save "${name}": ${err.message}`);
    return;
  }
  panel.setBoardName(name);
  boardName = name;
  refreshLocalSaves(name);
}

async function loadLocal(name) {
  const bytes = await getSave(name);
  if (!bytes) { alert(`"${name}" is not in this browser's storage any more.`); refreshLocalSaves(); return; }
  // An autosave opens under the name of the board it holds, so saving it
  // again does not write over the autosave itself.
  const entry = listSaves().find(e => e.name === name);
  await show(entry?.board || name, bytes.buffer);
}

// Download a browser save as an .npz the desktop app can load.
async function exportLocal(name) {
  const bytes = await getSave(name);
  if (!bytes) { alert(`"${name}" is not in this browser's storage any more.`); return; }
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = /\.npz$/i.test(name) ? name : `${name}.npz`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function deleteLocal(name) {
  if (!confirm(`Delete the saved board "${name}" from this browser?`)) return;
  await deleteSave(name);
  refreshLocalSaves();
}

// A bundled save is a file in saves/, or a presentation's board, named
// `presentations/<name>.npz` (the picker lists both; see init()).
async function loadBundled(name) {
  const pres = /^presentations\/(.+)$/.exec(name);
  const url = pres ? `presentations/${encodeURIComponent(pres[1])}` : `saves/${encodeURIComponent(name)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  await show(pres ? pres[1] : name, await res.arrayBuffer());
}

function resetSim() {
  endDryRun();
  if (sim) {
    stopBakedPlay();
    if (bakeLive()) { sim.restoreFrom(bake.snap); mirrorMoved(); }
    // The script's own tick-0 state, so a preview replays the recorded ticks.
    else if (scriptSnapLive()) { sim.restoreFrom(scriptSnap.snap); mirrorMoved(); }
    else sim.reset();   // a reset rebuilds: onRebuild tells the worker
    clock.reset();
    if (audio) audio.rec.stop();
    armFollow();
  }
  redraw();
}

// --- view state: everything a presentation's "i" button switches between --
//
// The panel's View, status colours and Dev dials, plus each layer's view
// (visible, active, tint, label size) and the labels' master switch.
function captureViewState(name = "default") {
  const t = board.layers;
  return {
    name, ...panel.captureView(),
    layers: t.list.map(l => ({ id: l.id, name: l.name, visible: l.visible, active: l.active, tint: l.tint, label: l.label })),
    showLabels: t.showLabels !== false,
  };
}
function applyLayerView(l, s) {
  if (typeof s.visible === "boolean") l.visible = s.visible;
  if (typeof s.active === "boolean") l.active = s.active;
  if (l.id !== BACKGROUND && Number.isFinite(s.tint)) l.tint = s.tint;
  if (l.id !== BACKGROUND && Number.isFinite(s.label)) l.label = s.label;
}
function applyViewState(v) {
  panel.applyView(v);
  if (board && Array.isArray(v.layers)) {
    const t = board.layers;
    // Matched by name (case and end spaces ignored, as a paste's layers
    // are), so a view carries to another board; a layer the view does not
    // name, or a name the board lacks, is left alone. Every layer of that
    // name takes it. A view from before names were recorded matches by id.
    const byName = new Map();
    for (const l of t.list) {
      const k = layerKey(l.name);
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(l);
    }
    for (const s of v.layers) {
      const ls = typeof s.name === "string" ? byName.get(layerKey(s.name)) || [] : [byId(t, s.id)].filter(Boolean);
      for (const l of ls) applyLayerView(l, s);
    }
    if (typeof v.showLabels === "boolean") t.showLabels = v.showLabels;

    // The current layer is always visible and active; a view hiding it moves
    // "current" to the first layer it leaves showing.
    const cur = byId(t, t.current);
    if (cur && (!cur.visible || !cur.active)) {
      const ok = t.list.find(l => l.visible && l.active);
      if (ok) t.current = ok.id; else { cur.visible = true; cur.active = true; }
    }
  }
  layersChanged(false);
}

// --- the editor's Presentation folder ---------------------------------------

async function presentAction(kind) {
  if (!board) return;
  const box = () => viewBox(cam);
  if (kind === "start") panel.setPresent({ startCamera: box() });
  else if (kind === "end") panel.setPresent({ endCamera: box() });
  else if (kind === "clearEnd") panel.setPresent({ endCamera: null });
  else if (kind === "standard") { panel.setPresent({ standard: captureViewState("default") }); toast("Standard view set."); }
  else if (kind === "clearStandard") panel.setPresent({ standard: null });
  else if (kind === "loadStandard") { if (panel.present.standard) { applyViewState(panel.present.standard); toast("Standard view loaded."); } }
  else if (kind === "detail") { panel.setPresent({ detail: captureViewState("detail") }); toast("Detail view set."); }
  else if (kind === "clearDetail") panel.setPresent({ detail: null });
  else if (kind === "loadDetail") { if (panel.present.detail) { applyViewState(panel.present.detail); toast("Detail view loaded."); } }
  else if (kind === "export") await exportPresentation();
  else if (kind === "preview") { await enterPreview(); return; }
  redraw();
}

// The presentation the editor's settings describe: the view in front of the
// player as "default", the captured detail view, and the draft's rates and
// camera schedule. Puts a selection down first (null if the player then
// declines to go on without what does not fit).
function presentationNow(verb) {
  const d = panel.present;
  const name = safeName(d.name) || "presentation";
  dropAll();
  const lifted = sel ? sel.stamp.entries.length : 0;
  if (lifted && !confirm(`${lifted} selected ${lifted === 1 ? "entity does" : "entities do"} not fit back on the board and will not be in the presentation. ${verb} anyway?`)) return null;
  const b = board.bounds;
  const fit = b ? { cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2,
                    hw: Math.max(1, b.maxX - b.minX) * 0.575, hh: Math.max(1, b.maxY - b.minY) * 0.575 }
                : viewBox(cam);
  // The stored standard view if one is set, else the view in front of the player.
  const views = [d.standard ? { ...d.standard, name: "default" } : captureViewState("default")];
  if (d.detail) views.push({ ...d.detail, name: "detail" });
  const rec = presentationRecord(name, {
    ...d, rates: [d.rate1, d.rate2, d.rate3, d.rate4],
    startCamera: d.startCamera || fit,
    // With Video > follow script ticked, the show follows the script.
    script: panel.video.followScript && script ? script : null,
    scriptSmooth: { camera: panel.video.camSmooth, rate: panel.video.rateGlide },
  }, views);
  return { name, rec };
}

// The board as it stands (audio settings and labels ride in the save) and
// the record, zipped as <name>.json + <name>.npz.
async function exportPresentation() {
  const p = presentationNow("Export");
  if (!p) return;
  const { name, rec } = p;
  try {
    const npz = new Uint8Array(await board.toNpz());
    const json = new TextEncoder().encode(JSON.stringify(rec, null, 1));
    const zip = await writeZip({ [`${name}.json`]: json, [`${name}.npz`]: npz });
    const url = URL.createObjectURL(new Blob([zip], { type: "application/zip" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}.zip`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    panel.updatePresentText(`exported ${name}.zip: unzip into web/presentations/, open #b=${name}`);
  } catch (err) {
    alert(`Could not export: ${err.message}`);
  }
}

// --- previewing a presentation in the editor -------------------------------
//
// Presentation > Preview shows the presentation the folder describes -- the
// same record Export would write -- on the board in front of the player,
// in this page, and the hammer (bottom right) or Esc comes back. Nothing is
// reloaded, so the undo history, the stamps and the tool bar are all still
// there after. What the preview changes is put back on the way out: the
// view (View, status colours, Dev dials, layer visibility -- applied by the
// presentation's views), the camera, the tick rate and play state. The
// stores are frozen meanwhile (persist.js), as in presentation mode, so
// none of that reaches the player's preferences. The simulation starts
// from Reset, as a viewer's would, and is left where the preview got it.
let previewSaved = null;
async function enterPreview() {
  if (!board || presenting) return;
  const p = presentationNow("Preview");
  if (!p) return;
  // Whatever was in progress belongs to editing, not to the show.
  run = null; place = null; grab = null; boxRect = null;
  if (shell.state.pasteStamp !== null) exitPaste();
  if (vec.picking) closePicker(true);
  inspect(-1);
  endDryRun();
  previewSaved = { view: captureViewState("editor"), cam: { cx: cam.cx, cy: cam.cy, zoom: cam.zoom },
                   rate: shell.state.rate, rateScale: shell.state.rateScale, paused: clock.paused };
  freezePersist();
  document.body.classList.add("presenting");
  presenting = p.name;
  resize();
  resetSim();
  presenter = await startPresentation(p.name, presentApi, { rec: p.rec, onEdit: exitPreview });
}

function exitPreview() {
  if (!previewSaved) return;
  const s = previewSaved;
  previewSaved = null;
  presenter?.close();
  presenter = null;
  presenting = null;
  presentKeyRow = -1;
  if (capture?.active) capture.stop();
  document.body.classList.remove("presenting");
  // All of it put back while still frozen: the preferences were never
  // touched, so the restored state needs no writing either.
  applyViewState(s.view);
  shell.state.rateScale = s.rateScale;
  shell.setRate(s.rate);
  shell.setPaused(s.paused);
  unfreezePersist();
  resize();
  cam.cx = s.cam.cx; cam.cy = s.cam.cy; cam.zoom = s.cam.zoom;
  syncBar();
  redraw();
}

// A deployed presentation's hammer leads here (`#edit=<name>`): its board,
// its default view, and its settings in the Presentation folder, ready to
// change and preview or export again. Not an edit, so no save is written
// until the player changes something.
async function openForEditing(name) {
  const { rec, bytes } = await fetchPresentation(name);
  await show(name, bytes);
  applyViewState(rec.views[0]);
  const rates = rec.rates || [];
  const sch = rec.schedule || {};
  panel.setPresent({
    name, rate: String(rec.rate ?? 30),
    rate1: String(rates[0] ?? ""), rate2: String(rates[1] ?? ""), rate3: String(rates[2] ?? ""), rate4: String(rates[3] ?? ""),
    ticks: sch.ticks ?? 0, lerpStart: sch.lerpStart ?? 0, lerpEnd: sch.lerpEnd ?? 1, fadeIn: sch.fadeIn ?? 0.25, fadeOut: sch.fadeOut ?? 0.25,
    startCamera: rec.startCamera || null, endCamera: rec.endCamera || null,
    standard: { ...rec.views[0], name: "default" },
    detail: rec.views[1] ? { ...rec.views[1], name: "detail" } : null,
  });
  if (Number(rec.rate) > 0) shell.setRate(Math.min(RATE_MAX, Math.max(RATE_MIN, Number(rec.rate))));
  if (rec.startCamera) {
    const f = fitBox(rec.startCamera, cam.w, cam.h);
    cam.cx = f.cx; cam.cy = f.cy; cam.zoom = f.zoom;
  }
  redraw();
}

// A presentation's solo: a tap on an entity makes its layer the only
// active one (and current, which is always active), and its name the title
// at the top of the screen instead of a label on the board; a tap on bare
// board puts every layer's active flag and the current layer back as they
// were. Tapping another entity solos its layer instead, from the same saved
// state. A view, never an edit: nothing here is an undo step or saved.
function soloLayer(id) {
  if (!board) return;
  const t = board.layers;
  if (presentSolo && presentSolo.board !== board) presentSolo = null;
  if (id == null || !byId(t, id)) {
    if (!presentSolo) return;
    for (const l of t.list) if (presentSolo.active.has(l.id)) l.active = presentSolo.active.get(l.id);
    if (byId(t, presentSolo.current)) t.current = presentSolo.current;
    presentSolo = null;
    layersChanged(false);
    return;
  }
  if (presentSolo?.id === id) return;
  if (!presentSolo) presentSolo = { board, current: t.current, active: new Map(t.list.map(l => [l.id, l.active])) };
  presentSolo.id = id;
  setCurrent(t, id);
  for (const l of t.list) l.active = l.id === id;
  layersChanged(false);
}
// The soloed layer, if a presentation has one on this board.
const soloedLayer = () => (presentSolo && presentSolo.board === board ? byId(board.layers, presentSolo.id) : null);

// The presentation page's handle on the app: everything present.js needs,
// and nothing else.
const presentApi = {
  cam,
  loadBoard: (name, bytes) => show(name, bytes),
  // A view's layers start from the view, not from a solo on top of it.
  applyView: (v) => { soloLayer(null); applyViewState(v); },
  solo: (id) => soloLayer(id),
  setRate: (r) => shell.setRate(Math.min(RATE_MAX, Math.max(RATE_MIN, r))),
  rate: () => clock.rate,
  setPlaying: (on) => shell.setPaused(!on),
  isPlaying: () => !clock.paused,
  reset: () => resetSim(),
  // A speed button: the viewer taking over, so the script ends (and says so).
  cancelScript: () => scriptCut(),
  // A presentation's interaction script (its record's `script`, with its
  // smoothing dials), followed from now and re-armed by every Reset; null
  // stops it. A presentation without one follows nothing, whatever the
  // editor's own follow box says.
  followScript: (rec) => {
    const sc = rec ? cleanScript(rec.script) : null;
    scriptOverride = sc ? { script: sc, camSmooth: rec.scriptSmooth?.camera ?? 0.5, rateGlide: rec.scriptSmooth?.rate ?? 0.5 } : null;
    replayCache = null;
    if (scriptOverride) armFollow(); else endFollow(false);
  },
  tick: () => (sim ? sim.tick + clock.alpha : 0),
  redraw: () => redraw(),
};

async function init() {
  // Presenting writes nothing to the browser's storage: frozen before the
  // shell and the panel read (and would otherwise rewrite) their stores.
  if (presenting) { freezePersist(); document.body.classList.add("presenting"); }
  T = installWebTypes(await (await fetch("types.json")).json());
  startWorker();
  // The browser saves' store, opened now and awaited before the saves are
  // listed for real (just before resuming, below) -- not here, where the
  // wait would let a frame paint before the panel exists. The exitsave is
  // the one kept in localStorage (written synchronously as the app hides).
  const savesOpen = presenting ? null : openSaves({ keep: (n) => n === EXIT_NAME });

  let lastMode = null;
  shell = new Shell(T, {
    controls: document.getElementById("controls"),
    bar: document.getElementById("bar"),
    swrow: document.getElementById("swrow"),
    swatches: document.getElementById("swatches"),
    left: document.getElementById("sw-left"),
    right: document.getElementById("sw-right"),
    picker: document.getElementById("picker"),
  }, {
    onChange: (s) => {
      // Leaving the Hand puts the Status window away; leaving the belt tool
      // abandons a run, as switching tools does on the desktop.
      if (s.mode !== "hand" && inspectRow >= 0) inspect(-1);
      if (s.mode !== "hand" && labelSel !== null) selectLayerLabel(null);
      if (run && !(s.mode === "build" && beltHeld())) { run = null; grab = null; }
      if (place && !placer()) { place = null; grab = null; }
      // Leaving Build closes a picker, keeping the vector as it stands.
      if (s.mode !== "build" && vec.picking) closePicker(true);
      // Leaving Build puts the selection down. Anything that does not fit
      // stays lifted, and is still there on coming back.
      const left = lastMode === "build" && s.mode !== "build";
      lastMode = s.mode;
      if (left) dropAll();
      if (board) syncBar();   // the ghost reads the tool: a turn or a number shows at once
    },
    onPlanCancel: () => cancelRun(),
    onPlanBuild: () => commitRun(),
    onPlaceCancel: () => { if (shell.activeStamp) exitPaste(); else endPlace(); },
    onForceToggle: () => { forceOn = !forceOn; syncBar(); },
    onInspectValue: (v) => setInspectValue(v),
    onConvertSource: () => convertSource(),
    onButtonMode: () => cycleButtonMode(),
    onWait: () => toggleWait(),
    onKeyboardFocus: () => { if (isKeyboard(inspectRow)) { keycap().start(); syncInspect(); } },
    onPlanRoute: () => {
      run.route = ROUTES[(ROUTES.indexOf(run.route) + 1) % ROUTES.length];
      shell.heldTool.route = run.route;   // the tool remembers its route
      shell.changed();
      syncBar();
    },
    onPlanTurn: (cw) => { turnTip(run, cw); redraw(); },
    onSelectTurn: (cw) => selectTurn(cw),
    onSelectFlip: () => selectFlip(),
    onSelectReverse: () => selectReverse(),
    onSelectCommand: (c) => selectCommand(c),
    // Tapping the stamp being pasted puts it away; any other starts pasting it.
    onPasteStamp: (id) => { if (shell.state.pasteStamp === id) exitPaste(); else enterPaste(id); },
    // A stamp made a module (compiler/modsheet.js): loaded on first use.
    onMakeModule: (st) => import("./compiler/modsheet.js").then(m => m.openModuleMaker(T, st.stamp, st.name)),
    // ctrl+R: tick 0, every item gone, seeds back on; the factory stays.
    // With a live bake, back to the bake's own tick-0 state, so playing
    // replays exactly what was baked.
    onReset: () => resetSim(),
    onPause: (paused) => {
      clock.paused = paused;
      if (paused) endDryRun(); else { startDryRun(); stopPreview(); }
      redraw();
    },
    // The shell's rate, scaled by its slider -- except in a presentation,
    // whose rates are its own.
    onRate: (rate) => { clock.setRate(presenting ? shell.state.rate : rate); redraw(); },
    onBuildTap: () => {
      if (vec.picking === "build") closePicker(true);
      else if (!vec.picking) openBuildPicker();
    },
    onVectorCancel: () => closePicker(false),
    onVectorReset: () => vectorReset(),
    onVectorCount: (more) => vectorCount(more),
    onVectorTurn: (cw) => vectorTurn(cw),
    onVectorFlip: () => vectorFlip(),
    onVectorConfirm: () => confirmSelectVector(),
    onSelectVector: () => { if (vec.picking === "select") closePicker(false); else if (!vec.picking) openSelectPicker(); },
    onIndexPreview: (o) => indexPreview(o),
    onIndexApply: (o) => indexApply(o),
    onMakeLayerCurrent: () => {
      if (inspectRow < 0) return;
      setCurrent(board.layers, board.layerOf(inspectRow));
      layersChanged(false);
    },
    onUndo: () => undo(),
    onRedo: () => redo(),
    onCheckpoint: () => checkpoint(),
  });
  lastMode = shell.state.mode;
  clock.setRate(presenting ? shell.state.rate : shell.effectiveRate());
  clock.paused = shell.state.paused;

  panel = new Panel(document.getElementById("pane-host"), {
    onLoadSave: (name) => loadBundled(name).catch(e => alert(e.message)),
    onOpenFile: () => fileInput.click(),
    onFit: () => { if (board) cam.frame(board.bounds); redraw(); },
    onProfile: ({ profile, gpuSync }) => setProfiling(profile, gpuSync),
    onWakeList: (on) => { wakeList = on; sim?.setSleeping(on); redraw(); },
    onWorker: (on) => { workerWanted = on; redraw(); },
    onFast: (on) => { fastWanted = on; redraw(); },
    onWasm: (on) => { wasmWanted = on; redraw(); },
    onView: (v) => { view = v; syncScreen(); layersChanged(false); },
    onDieExport: () => exportDie(),
    onColours: (c) => { statusColours = c; redraw(); },
    onAudioEnable: (on) => setAudio(on),
    onBake: () => openBakeDialog(),
    onScale: () => openScaleDialog(),
    onAudioRegion: () => armSoundRegion(),
    onMicPin: () => armMicPin(),
    onAudioSelection: () => { setSoundSelection(); redraw(); },
    onVideoRecord: () => recordVideoNow(),
    onVideoEndCamera: (set) => { endDryRun(); endCam = set ? camState() : null; panel.setVideoEndCamera(!!endCam); redraw(); },
    onVideoOpen: (open) => { videoOpen = open; redraw(); },
    onPaneFold: () => redraw(),
    onVideo: (v) => {
      // Follow script ticked: armed from where the board stands (Reset for
      // the whole of it); unticked, or the dials moved, re-armed or ended.
      if (!v.followScript) endFollow(false);
      else if (!followWas || (follow && follow.key !== `${v.camSmooth}|${v.rateGlide}`)) armFollow();
      followWas = !!v.followScript;
      redraw();
    },
    onScriptRecord: () => scriptRecordStart(),
    onScriptClear: () => {
      if (scriptRec) scriptRecordStop();
      if (script && !confirm("Clear the interaction script?")) return;
      endFollow(false);
      scriptSnap = null;
      setScript(null);
    },
    // The video's duration to the script's length in seconds of script
    // time (its rates and glide as the dials now have them), so a tail can
    // be added or the script cut short from there.
    onScriptDuration: () => {
      const r = scriptReplay();
      if (!r) { toast("No script to measure.", 1500); return; }
      panel.setVideo("duration", Math.max(1, Math.round(r.seconds * 10) / 10));
    },
    onAudio: (p) => { if (audio) audio.setParams(p); touchAudio(); redraw(); },
    onAudioOpen: () => redraw(),
    // Dev > force build is the bar's Block / Force by another route: turning
    // it sets the toggle too, and it is what the toggle starts at.
    onTune: (t) => {
      const was = TUNE.forceBuild;
      setTune(t);
      if (TUNE.forceBuild !== was) { forceOn = !!TUNE.forceBuild; if (board) syncBar(); }
      redraw();
    },
    onClearStamps: () => shell.clearStamps(),
    ...presetActions,
    ...viewPresetActions,
    ...diePresetActions,
    onCloseStatus: () => inspect(-1),
    // An inactive layer's entity is read only: the edit is refused and the
    // pane shows the value it still holds.
    onEmit: (row, v) => { if (!pickable(row)) { syncInspect(); return; } board.setEmit(row, v); shell.setInspectValue(handValueOf(row)); redraw(); },
    onSeed: (row, on, v) => { if (!pickable(row)) { syncInspect(); return; } board.setSeed(row, on, v); shell.setInspectValue(handValueOf(row)); redraw(); },
    onSaveLocal: (name) => saveLocal(name),
    onOpen3D: () => open3D(),
    onSendToViewer: () => sendBoardToViewer(),
    onLoadLocal: (name) => loadLocal(name),
    onExportLocal: (name) => exportLocal(name),
    onDeleteLocal: (name) => deleteLocal(name),
    onAssembler: () => openAsm(),
    onCompiler: () => openCc(),
    onPresent: (kind) => presentAction(kind),
  });
  refreshLocalSaves();
  refreshPresets();
  refreshViewPresets();
  refreshDiePresets();
  view = { ...panel.view };
  syncScreen();

  statusColours = { ...panel.colours };
  followWas = !!panel.video.followScript;
  // Any layer action ends a script being followed (the player took over).
  layerPanel = new LayerPanel(document.getElementById("stage"),
    Object.fromEntries(Object.entries(layerActions).map(([k, fn]) => [k, (...a) => { scriptCut(); return fn(...a); }])));
  setTune(panel.dev);

  resize();
  new ResizeObserver(resize).observe(canvas);
  const soundBtn = document.getElementById("sound-btn");
  soundWanted = soundStored();
  setSoundBtn(soundWanted);
  if (soundWanted) { panel.setAudioMeter("starts on your first tap"); armSound(); }
  soundBtn.addEventListener("click", () => { setAudio(!soundWanted); storeSound(soundWanted); soundBtn.blur(); });
  trackMic(canvas);
  attachGestures(canvas, cam, redraw, { onTap, onLongPress, drag: dragHooks, press: pressHooks, momentum: () => view.momentum !== false });

  fileInput.addEventListener("change", async () => {
    const f = fileInput.files[0];
    if (f) await show(f.name, await f.arrayBuffer());
    fileInput.value = "";
  });

  // Space toggles pause, as on the desktop -- through the shell's button so
  // the icon cannot disagree with the state.
  document.addEventListener("keydown", (e) => {
    if (isAssemblerOpen() || isCompilerOpen()) return;
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
    if (presenting) {
      if (e.code === "Space") { e.preventDefault(); presenter?.togglePlay(); }
      if (e.code === "Escape" && previewSaved) { e.preventDefault(); exitPreview(); }
      return;
    }
    if (e.code === "Space") { e.preventDefault(); document.getElementById("btn-play").click(); }
    // ctrl+Z / ctrl+shift+Z (or ctrl+Y) for a keyboard.
    if ((e.ctrlKey || e.metaKey) && e.code === "KeyZ") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    if ((e.ctrlKey || e.metaKey) && e.code === "KeyY") { e.preventDefault(); redo(); }
  });

  if (presenting) {
    window.addEventListener("hashchange", () => location.reload());
    // The hammer opens this presentation in the editor (openForEditing()).
    presenter = await startPresentation(presenting, presentApi,
      { onEdit: () => { location.hash = `#edit=${encodeURIComponent(presenting)}`; } });
    return;
  }

  // The bundled saves are listed by web/build.sh. Served from the bare web/
  // folder there is no list, and Open still works.
  let saves = [];
  try {
    const res = await fetch("saves/index.json");
    if (res.ok) saves = await res.json();
  } catch { /* no bundled saves */ }
  const first = saves.includes(DEFAULT_SAVE) ? DEFAULT_SAVE : saves[0];
  // Presentations' boards too (web/presentations/, listed by build.sh), as
  // plain boards to edit: the board only, none of the show's views.
  let shows = [];
  try {
    const res = await fetch("presentations/index.json");
    if (res.ok) shows = await res.json();
  } catch { /* none */ }
  panel.setSaves([...saves.map(n => ({ label: n, value: n })),
                  ...shows.map(n => ({ label: `${n} (presentation)`, value: `presentations/${n}.npz` }))], first);
  // `#edit=<name>` (a presentation's hammer) opens that presentation;
  // otherwise pick up where the last session left off, if it saved anything.
  // The hash is dropped once read, so a reload does not open it again over
  // the player's edits.
  const editing = editName();
  // Back from the 3D view (open3D()): reopen the board it was shown,
  // rather than resuming an older one. Dropped once read, like #edit.
  const back3d = location.hash === FROM3D;
  if (editing || back3d) window.history.replaceState(null, "", location.pathname + location.search);
  await savesOpen;
  refreshLocalSaves();
  const resume = resumeSave();
  const from3d = back3d && listSaves().some(e => e.name === VIEW3D_SAVE);
  if (editing) await openForEditing(editing).catch(e => { alert(`Could not open “${editing}”: ${e.message}`); });
  else if (from3d) await loadLocal(VIEW3D_SAVE);
  else if (resume) await loadLocal(resume.name);
  else if (first) await loadBundled(first).catch(e => alert(e.message));
  // A first visit to the editor opens the help sheet once (ui.js openHelp()).
  // Presentations never show it: their stores are frozen, so they could
  // never record that it was seen.
  if (!presenting && !shell.state.helpSeen) shell.openHelp();
  // ...and starts from the Base view preset rather than the panel's shipped
  // dials (panel.fresh: no panel preferences stored yet). Applying it stores
  // them, so it happens once; a returning player keeps their own.
  if (!presenting && panel.fresh) applyViewPreset(BUILTIN_VIEW_PRESETS.Base);

  for (const tier of AUTOSAVES) setInterval(() => autosave(tier), tier.ms);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") exitSave(); });
  window.addEventListener("pagehide", exitSave);
}

// The assembler covers the app while it is open: the simulation is paused
// (through the Play button, so its icon agrees) and resumes on close if it
// was running.
function openAsm() {
  const wasPlaying = !clock.paused;
  if (wasPlaying) document.getElementById("btn-play").click();
  openAssembler({ onClose: () => { if (wasPlaying && clock.paused) document.getElementById("btn-play").click(); redraw(); } });
}

// The compiler (compiler/editor.js) covers the app the same way. Compile
// hands back a stamp: it goes into the paste history under the program's
// name, and pasting starts, as a Copy would.
function openCc() {
  const wasPlaying = !clock.paused;
  if (wasPlaying) document.getElementById("btn-play").click();
  openCompiler(T, {
    onClose: () => { if (wasPlaying && clock.paused) document.getElementById("btn-play").click(); redraw(); },
    getSelection: () => (sel ? copyStamp(sel.stamp) : null),
    onCompile: ({ stamp, name, census, w, h, hint }) => {
      if (!board) return;
      const id = shell.addStamp(stamp);
      const st = shell.state.stamps.find(t => t.id === id);
      if (st) { st.name = name; shell.changed(); }
      if (shell.state.mode !== "build") shell.setMode("build");
      if (run) cancelRun();
      if (place) endPlace();
      enterPaste(id);
      toast(`"${name}": ${census.machines} machines, ${w} x ${h} cells. Tap the board to place it.${hint ? ` ${hint}` : ""}`);
    },
  });
}

init();

// Offline: the service worker caches the whole site on first load (sw.js).
// Registration failing (a file:// page, a browser without workers) only
// costs the offline copy.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(e => console.warn("no offline copy:", e));
}

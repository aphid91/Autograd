// The phone shell's controls: the mode buttons, the sim and turn buttons, the
// scrolling swatch bar and the slot picker. Layout and sizes follow
// Fluoddity's sand mode (portrait "band" plan); see style.css.
//
// This file owns UI STATE ONLY. It does not touch the board: it reports
// intents through callbacks, the same way the desktop's panel only requests.
// Reset, Play/Pause and the tick rate report to main.js, which owns the
// simulation; the turn buttons change the held tool's orientation.

import { icon } from "./icons.js";
import { RATE_MAX, RATE_MIN, RATE_PRESETS } from "./sim.js";
import { sliderToScale, scaleToSlider } from "./rate.js";
import { CW, CCW, canFlip, catalog, isKnown, labelFor, sameTool, stampArt, toolArt, toolValue, hasWaitTool, toolWait } from "./tools.js";
import { copyStamp, mirrored, rotated } from "./stamp.js";
import { TABLES, TABLE_NAMES, parseTable, loadRecentFiles, saveRecentFiles, pushRecentFile } from "./indexer.js";
import { assemble, asciiCodes } from "./hack.js";
import { listPrograms, getProgram } from "./hackstore.js";
import { PALETTE, SIZE_NAMES, css as noteCss } from "./notes.js";
import { persistEnabled } from "./persist.js";
import { toast } from "./toast.js";
import { loadRecent, saveRecent, pushRecent, parseValue, valueText, nameOf } from "./ascii.js";
import { BUTTON_MODE_NAMES, modeOf, nextMode } from "./button.js";

const STORE_KEY = "gates.web.shell.v1";
const LONG_PRESS_MS = 500;   // as sand mode
const LONG_PRESS_SLOP = 10;  // px a held finger may wander
const STAMP_HISTORY = 12;

export const MODES = ["build", "hand"];
// Select mode's bar: COMMANDS on the current selection, not modes. A box
// select is a long press off a belt, then a drag (main.js).
export const COMMANDS = ["delete", "cut", "copy"];
const COMMAND_ICON = { delete: "trash", cut: "cut", copy: "copy" };
const COMMAND_LABEL = { delete: "Delete", cut: "Cut", copy: "Copy" };

const DEFAULT_SLOTS = [
  { kind: "belt" },
  { kind: "structure", type: "shear" }, { kind: "structure", type: "source" },
  { kind: "structure", type: "swap" }, { kind: "structure", type: "merge" },
  { kind: "structure", type: "route" }, { kind: "structure", type: "mac" },
  { kind: "structure", type: "max" }, { kind: "label" },
].map(s => ({ dir: 0, flip: false, ...s }));

// Earlier defaults, by kind and type. A stored bar that is still exactly
// one of these was never arranged by the player, so it takes the current
// default; one they changed in any way is theirs and is kept.
const OLD_DEFAULTS = [
  "belt,under,structure:shear,structure:source,structure:swap,structure:merge,structure:route",
];
const slotKey = (slots) => slots.map(s => (!s ? "" : s.kind === "structure" ? `structure:${s.type}${s.ascii ? "+ascii" : ""}` : s.kind)).join(",");

// A Source tool starts every session at 0 (Source.EMIT_VALUE). Its number
// carries from one placement to the next within a session, which is what
// makes a row of same-valued Sources quick to lay, but it is not restored
// from storage: a value picked days ago and silently stamped onto every new
// Source read as "the default is 1".
function freshValue(slot) {
  if (slot.kind === "structure" && slot.type === "source") delete slot.value;
  return slot;
}

// A custom rate as the Custom button shows it: short, and never "0.30000004".
// Three significant figures, with k/M/G/T past a thousand: a rate can run to
// RATE_MAX, and a bare 1000000000 in the slider's readout is unreadable.
function fmtRate(r) {
  for (const [v, u] of [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"]]) {
    if (r >= v) return `${parseFloat((r / v).toPrecision(3))}${u}`;
  }
  return String(parseFloat(r.toPrecision(3)));
}

// localStorage can be absent or throw (private windows, blocked storage); the
// shell must work without it, so every access is guarded.
function loadStored() {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || "null"); } catch { return null; }
}
function store(data) {
  if (!persistEnabled()) return;
  try { localStorage.setItem(STORE_KEY, JSON.stringify(data)); } catch { /* not persisted */ }
}

// Close a sheet on a tap on its dimmed backdrop -- but only when the press
// also began there. A tap on the board that OPENS a sheet is followed, on a
// phone, by the browser's own click a moment later, by which time the sheet
// is up: that click lands on the backdrop, and closing on it shut every
// sheet the instant it opened (a new label vanished as it appeared).
function closeOnBackdrop(m, close) {
  let down = false;
  m.onpointerdown = (e) => { down = e.target === m; };
  m.onclick = (e) => { if (e.target === m && down) close(); down = false; };
}

export class Shell {
  constructor(T, els, callbacks) {
    this.T = T;
    this.els = els;          // { controls, bar, swatches, swrow, left, right, picker }
    this.cb = callbacks;     // { onChange(state), onReset(), onPause(paused), onRate(tps) }
    // A long press is followed by its finger's release, which the browser
    // turns into a click. That one click is swallowed -- and only that one:
    // the next press anywhere clears the flag, so a quick tap after closing
    // the picker is never eaten. (A timeout alone did eat it.)
    this.swallowClick = false;
    document.addEventListener("pointerdown", () => { this.swallowClick = false; }, true);
    this.nextStampId = 1;

    const saved = loadStored() || {};
    // A bad entry costs one slot, never the bar; an unreadable file costs
    // nothing but the defaults.
    const fresh = !Array.isArray(saved.slots) || OLD_DEFAULTS.includes(slotKey(saved.slots));
    const slots = !fresh
      ? saved.slots.map(s => (isKnown(T, s) ? freshValue({ dir: s.dir | 0, flip: !!s.flip, ...s }) : null))
      : DEFAULT_SLOTS.map(s => ({ ...s }));
    this.state = {
      mode: MODES.includes(saved.mode) ? saved.mode : "build",
      slots,
      selected: Number.isInteger(saved.selected) && saved.selected < slots.length ? saved.selected : -1,
      selCount: 0,         // how many entities are selected (main.js says)
      pasteStamp: null,    // select mode: the stamp being pasted, by id
      stamps: [],          // most recent first; in-session, like the desktop
      // The simulation starts paused, so loading a save never sets it going.
      paused: true,
      // Ticks per second. Persisted; a stored value out of range is dropped.
      rate: Number.isFinite(saved.rate) && saved.rate >= RATE_MIN && saved.rate <= RATE_MAX ? saved.rate : 30,
      // The rate panel above the Sim buttons, toggled by a long press on
      // Play/Pause. Persisted, and open on a first visit, so it is found.
      simPanel: typeof saved.simPanel === "boolean" ? saved.simPanel : true,
      // Whether the "long press" hint has been shown (on the first close).
      simHinted: saved.simHinted === true,
      // Whether the help sheet has been seen (main.js opens it on a first
      // visit to the editor, never in a presentation).
      helpSeen: saved.helpSeen === true,
      customOpen: false,   // the Custom entry row is showing
      // With a custom rate, the slider on the board's right edge scales it:
      // the clock runs at rate x rateScale (0..1, the custom value its
      // maximum). Persisted, and kept when the slider hides.
      rateScale: Number.isFinite(saved.rateScale) && saved.rateScale >= 0 && saved.rateScale <= 1 ? saved.rateScale : 1,
      // While main.js is planning something, what the bar should show:
      //   { kind: "belt", routeName, routeIcon }   a belt run
      //   { kind: "place", values }                a machine or raw belt;
      //                                            `values` null, or the
      //                                            number swatches to offer
      planning: null,
      // Hand: { values, current } while Status shows a Source or a belt.
      inspectValue: null,
      // The inspected entity's layer, while View > layers is on:
      // { name, colour, current } or null.
      inspectLayer: null,
      // The vector (main.js owns it; see vector.js):
      //   on       vectored building is on: what is built repeats along v
      //   picking  the vector picker has the bar and the drags: "build"
      //            (tap the Build button) or "select" (the Vector swatch)
      //   count    how many copies, the original included
      vector: { on: false, picking: null, count: 2 },
      // Indexing the selection: null, or the order its numbers follow --
      // "selection" (the order things were selected) or "natural" (left to
      // right, rows from the bottom up). main.js draws the numbers.
      indexing: null,
      // The Position order's switches (indexer.js naturalOrder): read
      // columns first, right to left, top to bottom. Kept for the session.
      indexOrder: { transpose: false, revX: false, revY: false },
    };

    this.buildControls();
    this.buildThumbs();
    // The Hand bar's ? (index.html, beside its hint): the help sheet again.
    document.getElementById("hand-help")?.addEventListener("click", () => this.openHelp());
    this.wireScroll();
    this.wirePicker();
    // An ASCII source's number swatches: the six most recent distinct
    // values picked in the picker (ascii.js), most recent first.
    this.asciiRecent = loadRecent();
    this.render();
  }

  // A value picked in the picker for an ASCII source joins the recents.
  // Picks only: indexing writes values too, and does not count.
  pickedAscii(v) {
    this.asciiRecent = pushRecent(this.asciiRecent, v);
    saveRecent(this.asciiRecent);
  }

  // --- persistence and notification -------------------------------------

  changed() {
    const s = this.state;
    store({ mode: s.mode, slots: s.slots, selected: s.selected, rate: s.rate, rateScale: s.rateScale, simPanel: s.simPanel, simHinted: s.simHinted, helpSeen: s.helpSeen });
    this.render();
    this.cb.onChange?.(s);
  }

  // The Build tool that taps use. Null while selecting or pasting: the
  // selection takes the bar and the taps, and the tool comes back the
  // moment nothing is selected or pasted.
  get heldTool() {
    const s = this.state;
    if (this.selectActive) return null;
    return s.mode === "build" && s.selected >= 0 ? s.slots[s.selected] : null;
  }

  // Selection is a state of Build, not a mode: entered by tapping an entity,
  // left when nothing is selected and nothing is being pasted.
  get selectActive() {
    const s = this.state;
    return s.mode === "build" && (s.selCount > 0 || s.pasteStamp !== null);
  }

  // The stamp being pasted in Select, or null. `.stamp` is its geometry.
  get activeStamp() {
    const s = this.state;
    if (s.mode !== "build" || s.pasteStamp === null) return null;
    return s.stamps.find(t => t.id === s.pasteStamp) || null;
  }

  get selecting() {
    return this.state.mode === "build" && this.state.pasteStamp === null && this.state.selCount > 0;
  }

  // --- the controls row ---------------------------------------------------

  buildControls() {
    const c = this.els.controls;
    c.innerHTML = `
      <section class="sec" id="modesec">
        <div class="lbl">Mode</div>
        <div class="grid" id="modes"></div>
      </section>
      <section class="sec" id="simsec">
        <div class="lbl">Sim</div>
        <div class="simrow">
          <button type="button" class="b round reset" id="btn-reset" aria-label="Reset simulation" title="Reset (ctrl+R)">${icon("reset")}</button>
          <button type="button" class="b round" id="btn-play" aria-label="Pause"></button>
        </div>
        <div class="simpanel" id="simpanel" data-open="false" role="dialog" aria-label="Simulation speed">
          <div class="simpanel-head">
            <span class="lbl">Ticks / sec</span>
            <span class="simpanel-tick" id="sim-tick"></span>
            <button type="button" class="b simpanel-x" id="sim-close" aria-label="Close">${icon("x")}</button>
          </div>
          <div class="simpanel-rates" id="sim-rates"></div>
          <form class="simpanel-custom" id="sim-custom" data-open="false">
            <input id="sim-custom-in" type="text" inputmode="decimal" autocomplete="off" spellcheck="false"
                   aria-label="Custom ticks per second" placeholder="${RATE_MIN}–${RATE_MAX.toExponential()}">
            <button type="submit" class="b simpanel-set">Set</button>
          </form>
        </div>
      </section>
      <section class="sec" id="turnsec">
        <div class="lbl">Edit</div>
        <div class="turnrow">
          <button type="button" class="b round small" id="btn-undo" aria-label="Undo" title="Undo">${icon("undo")}</button>
          <button type="button" class="b round small" id="btn-redo" aria-label="Redo" title="Redo">${icon("redo")}</button>
          <button type="button" class="b round small" id="btn-checkpoint" aria-label="Checkpoint" title="Checkpoint: undo from the oldest step comes back here">${icon("checkpoint")}</button>
        </div>
      </section>`;

    const modes = c.querySelector("#modes");
    const names = { build: "Build", hand: "Hand", select: "Select" };
    for (const m of MODES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "b tool";
      b.dataset.mode = m;
      b.innerHTML = `${icon(m)}<span>${names[m]}</span>`;
      // Tapping Build while already in Build toggles the vector picker.
      b.addEventListener("click", () => {
        if (m === "build" && this.state.mode === "build") this.cb.onBuildTap?.();
        else this.setMode(m);
      });
      modes.append(b);
    }
    c.querySelector("#btn-reset").addEventListener("click", () => this.cb.onReset?.());
    const play = c.querySelector("#btn-play");
    play.addEventListener("click", () => {
      if (this.swallowClick) { this.swallowClick = false; return; }
      this.setPaused(!this.state.paused);
    });
    // A long press (right-click on a mouse) toggles the rate panel.
    this.wireHold(play, () => this.toggleSimPanel());
    this.buildSimPanel();
    c.querySelector("#btn-undo").addEventListener("click", () => this.cb.onUndo?.());
    c.querySelector("#btn-redo").addEventListener("click", () => this.cb.onRedo?.());
    const cp = c.querySelector("#btn-checkpoint");
    cp.addEventListener("click", () => {
      this.cb.onCheckpoint?.();
      // The press changes nothing visible on the board, so the button says so.
      cp.dataset.flash = "true";
      setTimeout(() => { cp.dataset.flash = "false"; }, 450);
    });
  }

  // What Undo and Redo can do now (main.js owns the history).
  setHistory(canUndo, canRedo) {
    const c = this.els.controls;
    c.querySelector("#btn-undo").disabled = !canUndo;
    c.querySelector("#btn-redo").disabled = !canRedo;
  }

  // The thumb pads: Turn's three buttons in the board's bottom corners while
  // something is planned. Flip on a belt run toggles the route instead,
  // since a run has nothing to mirror.
  buildThumbs() {
    this.thumbs = ["thumb-left", "thumb-right"].map(id => document.getElementById(id)).filter(Boolean);
    for (const pad of this.thumbs) {
      pad.innerHTML = `
        <button type="button" class="b tp-flip" aria-label="Flip">${icon("flip")}</button>
        <button type="button" class="b tp-ccw" aria-label="Rotate counter-clockwise">${icon("rotCcw")}</button>
        <button type="button" class="b tp-cw" aria-label="Rotate clockwise">${icon("rotCw")}</button>
        <button type="button" class="b tp-less" aria-label="Fewer copies">${icon("minus")}</button>
        <button type="button" class="b tp-more" aria-label="More copies">${icon("plus")}</button>`;
      pad.querySelector(".tp-ccw").addEventListener("click", () => this.turn(CCW));
      pad.querySelector(".tp-cw").addEventListener("click", () => this.turn(CW));
      pad.querySelector(".tp-flip").addEventListener("click", () => {
        if (this.state.vector.picking) this.cb.onVectorFlip?.();
        else if (this.state.planning?.kind === "belt") this.cb.onPlanRoute?.();
        else this.flip();
      });
      pad.querySelector(".tp-less").addEventListener("click", () => this.cb.onVectorCount?.(false));
      pad.querySelector(".tp-more").addEventListener("click", () => this.cb.onVectorCount?.(true));
    }
  }

  renderThumbs() {
    const p = this.state.planning;
    // Also while a selection is held, or a tool is held to turn before
    // placing: the pads are the only Turn buttons now (the row's became
    // Undo, Redo and Checkpoint).
    const picking = this.state.vector.picking;
    const turnable = !!this.heldTool && this.heldTool.kind !== "label";   // a label has nothing to turn
    const show = !!picking || !!p || this.selecting || (this.state.mode === "build" && turnable);
    const flippable = !!picking || p?.kind === "belt" || (this.heldTool ? canFlip(this.T, this.heldTool) : !!this.activeStamp || this.selecting);
    for (const pad of this.thumbs) {
      pad.dataset.show = String(show);
      // The vector picker for building adds a count row: fewer, more.
      pad.dataset.count = String(picking === "build");
      pad.querySelector(".tp-flip").disabled = !flippable;
    }
  }

  setMode(m) {
    if (this.state.mode === m) return;
    this.state.mode = m;
    // Leaving Build ends a paste or a Box; the stamp history survives.
    if (m !== "build") this.state.pasteStamp = null;
    this.changed();
  }

  // R and F act on whatever the hand holds: a tool in Build (a stamp tool
  // turns its stamp), the stamp being pasted, or the selection -- which
  // main.js owns, so that one is a request.
  turn(fn) {
    // While the vector picker is open, the buttons turn the vector.
    if (this.state.vector.picking) { this.cb.onVectorTurn?.(fn === CW); return; }
    // While a belt run is planned the buttons turn its tip, not the tool.
    // While placing, they turn the tool -- the ghost follows it.
    if (this.state.planning?.kind === "belt") { this.cb.onPlanTurn?.(fn === CW); return; }
    const cw = fn === CW;
    const tool = this.heldTool;
    if (tool?.kind === "stamp") { tool.stamp = rotated(this.T, tool.stamp, cw); this.changed(); return; }
    if (tool) { tool.dir = fn(tool.dir | 0); this.changed(); return; }
    const st = this.activeStamp;
    if (st) { st.stamp = rotated(this.T, st.stamp, cw); this.changed(); return; }
    if (this.selecting) this.cb.onSelectTurn?.(cw);
  }

  flip() {
    if (this.state.vector.picking) { this.cb.onVectorFlip?.(); return; }
    if (this.state.planning?.kind === "belt") return;   // nothing to mirror on a run
    const tool = this.heldTool;
    if (tool?.kind === "stamp") { tool.stamp = mirrored(this.T, tool.stamp); this.changed(); return; }
    if (tool) {
      if (!canFlip(this.T, tool)) return;
      tool.flip = !tool.flip;
      this.changed();
      return;
    }
    const st = this.activeStamp;
    if (st) { st.stamp = mirrored(this.T, st.stamp); this.changed(); return; }
    if (this.selecting) this.cb.onSelectFlip?.();
  }

  // --- the simulation controls ---------------------------------------------

  setPaused(paused) {
    if (this.state.paused === paused) return;
    this.state.paused = paused;
    this.cb.onPause?.(paused);
    this.render();
  }

  // `exact`: run at exactly this rate (a bake's playback, a preview's
  // restore), so the slider goes back to 1 if the rate is custom.
  setRate(rate, exact = false) {
    this.state.rate = rate;
    if (exact) this.state.rateScale = 1;
    this.changed();
    this.cb.onRate?.(this.effectiveRate());
  }

  // A custom rate (not one of the presets) is scaled by the slider.
  get customRate() { return !RATE_PRESETS.includes(this.state.rate); }
  effectiveRate() {
    const s = this.state;
    return this.customRate ? Math.min(RATE_MAX, Math.max(RATE_MIN, s.rate * s.rateScale)) : s.rate;
  }
  setRateScale(v) {
    this.state.rateScale = Math.min(1, Math.max(0, v));
    this.changed();
    this.cb.onRate?.(this.effectiveRate());
  }

  // The slider: on the board's right edge while the rate panel is open on a
  // custom rate. Its position is the scale on a log axis (rate.js
  // sliderToScale()), so the slow end gets as much travel as the fast; the
  // readout is the rate it gives.
  buildRateSlider() {
    const stage = document.getElementById("stage");
    if (!stage) return;
    const wrap = document.createElement("div");
    wrap.className = "rate-slider";
    wrap.dataset.show = "false";
    wrap.innerHTML = `<div class="rate-slider-val"></div>
      <input type="range" min="0" max="1" step="0.0001" aria-label="Tick rate, as a share of the custom rate">`;
    const input = wrap.querySelector("input");
    input.addEventListener("input", () => this.setRateScale(sliderToScale(Number(input.value), this.state.rate)));
    // The board must not see the slider's gestures.
    for (const ev of ["pointerdown", "pointermove", "pointerup", "wheel", "touchstart", "touchmove"]) {
      wrap.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    }
    stage.append(wrap);
    this.rateSlider = wrap;
  }
  renderRateSlider() {
    const w = this.rateSlider;
    if (!w) return;
    const s = this.state, show = s.simPanel && this.customRate;
    w.dataset.show = String(show);
    if (!show) return;
    const input = w.querySelector("input");
    // Not while dragging: the position is what the hand set, and a round
    // trip through the scale could nudge it under the pointer.
    const pos = scaleToSlider(s.rateScale, s.rate);
    if (document.activeElement !== input || Math.abs(Number(input.value) - pos) > 1e-4) input.value = String(pos);
    w.querySelector(".rate-slider-val").textContent = `${fmtRate(this.effectiveRate())}/s`;
  }

  toggleSimPanel(open = !this.state.simPanel) {
    const s = this.state;
    s.simPanel = open;
    if (!open) s.customOpen = false;
    // The first close ever says how to get it back.
    if (!open && !s.simHinted) {
      s.simHinted = true;
      this.hint("long press play/pause for tick controls");
    }
    this.changed();
  }

  // A message over the Sim section for a few seconds.
  hint(text, ms = 2500) {
    const sec = this.els.controls.querySelector("#simsec");
    let h = sec.querySelector(".sim-hint");
    if (!h) { h = document.createElement("div"); h.className = "sim-hint"; h.setAttribute("role", "status"); sec.append(h); }
    h.textContent = text;
    h.dataset.open = "true";
    clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => { h.dataset.open = "false"; }, ms);
  }

  // The panel's buttons: a preset per rate, then Custom, which opens a text
  // entry. The panel stays open until the next long press or its close
  // button, so rates can be compared without reopening it.
  buildSimPanel() {
    const c = this.els.controls;
    const rates = c.querySelector("#sim-rates");
    for (const r of RATE_PRESETS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "b simpanel-rate";
      b.dataset.rate = String(r);
      b.textContent = String(r);
      b.addEventListener("click", () => { this.state.customOpen = false; this.setRate(r); });
      rates.append(b);
    }
    const custom = document.createElement("button");
    custom.type = "button";
    custom.className = "b simpanel-rate";
    custom.id = "sim-custom-btn";
    custom.textContent = "Custom";
    custom.addEventListener("click", () => {
      this.state.customOpen = !this.state.customOpen;
      this.render();
      if (this.state.customOpen) {
        const input = c.querySelector("#sim-custom-in");
        input.value = RATE_PRESETS.includes(this.state.rate) ? "" : String(this.state.rate);
        input.removeAttribute("aria-invalid");
        input.focus();
      }
    });
    rates.append(custom);

    const form = c.querySelector("#sim-custom");
    const input = c.querySelector("#sim-custom-in");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = Number(input.value.trim().replace(",", "."));
      if (!input.value.trim() || !Number.isFinite(v) || v < RATE_MIN || v > RATE_MAX) {
        input.setAttribute("aria-invalid", "true");
        return;
      }
      input.removeAttribute("aria-invalid");
      input.blur();
      this.setRate(v);
    });
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
    c.querySelector("#sim-close").addEventListener("click", () => this.toggleSimPanel(false));
    this.buildRateSlider();
  }

  // The tick counter in the panel's header. Cheap enough to call every frame:
  // it touches the DOM only when the number changes.
  setTick(tick) {
    if (tick === this.shownTick) return;
    this.shownTick = tick;
    this.els.controls.querySelector("#sim-tick").textContent = `tick ${tick}`;
  }

  // --- the swatch bar -------------------------------------------------------

  render() {
    const s = this.state;
    const c = this.els.controls;
    for (const b of c.querySelectorAll("[data-mode]")) {
      b.dataset.selected = String(b.dataset.mode === s.mode);
    }
    // Build wears the vector: tinted while vectored building is on, and an
    // arrow across the hammer while its picker is open.
    const bb = c.querySelector('[data-mode="build"]');
    const picking = s.vector.picking === "build";
    bb.dataset.vector = String(s.vector.on || picking);
    if (bb.dataset.picking !== String(picking)) {
      bb.dataset.picking = String(picking);
      bb.innerHTML = `${picking ? icon("buildVector") : icon("build")}<span>Build</span>`;
    }
    const play = c.querySelector("#btn-play");
    play.innerHTML = icon(s.paused ? "play" : "pause");
    play.setAttribute("aria-label", s.paused ? "Play" : "Pause");
    play.title = s.paused ? "Play (space) -- hold for speed" : "Pause (space) -- hold for speed";

    const panel = c.querySelector("#simpanel");
    panel.dataset.open = String(s.simPanel);
    const preset = RATE_PRESETS.includes(s.rate);
    for (const b of panel.querySelectorAll("[data-rate]")) {
      b.dataset.selected = String(Number(b.dataset.rate) === s.rate);
    }
    const customBtn = panel.querySelector("#sim-custom-btn");
    customBtn.dataset.selected = String(!preset || s.customOpen);
    customBtn.textContent = preset ? "Custom" : `${fmtRate(s.rate)}`;
    panel.querySelector("#sim-custom").dataset.open = String(s.customOpen);
    this.renderRateSlider();

    const planning = !!s.planning;
    const beltRun = s.planning?.kind === "belt";

    const rowMode = s.vector.picking ? "vector" : planning ? s.planning.kind
      : s.mode === "hand" && (s.inspectValue || s.inspectLayer) ? "inspect"
      : this.selectActive ? "select" : s.mode;
    this.els.bar.dataset.mode = rowMode;
    const row = this.els.swatches;
    const keep = row.scrollLeft;
    const sameRow = row.dataset.mode === rowMode;
    row.replaceChildren();
    row.dataset.mode = rowMode;
    if (s.vector.picking) this.renderVector(row);
    else if (beltRun) this.renderPlanning(row);
    else if (planning) this.renderPlacing(row);
    else if (this.selectActive) this.renderSelect(row);
    else if (s.mode === "build") this.renderBuild(row);
    else if (s.mode === "hand") this.renderHand(row);
    // Re-rendering the same row must not throw away the player's scroll.
    if (sameRow) row.scrollLeft = keep;
    this.updateArrows();
    this.renderThumbs();
  }

  swatch({ art, name, selected = false, secondary = false, empty = false, onTap, onHold, cls = "" }) {
    const item = document.createElement("div");
    item.className = `sw ${cls}`;
    item.dataset.selected = String(selected);
    if (secondary) item.dataset.secondary = "true";
    if (empty) item.dataset.empty = "true";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "swb";
    b.setAttribute("aria-label", name);
    b.innerHTML = art;
    const label = document.createElement("span");
    label.className = "sw-name";
    label.textContent = name;
    b.addEventListener("click", () => {
      if (this.swallowClick) { this.swallowClick = false; return; }
      onTap?.();
    });
    if (onHold) this.wireHold(b, onHold);
    else b.addEventListener("contextmenu", (e) => e.preventDefault());
    item.append(b, label);
    return item;
  }

  renderBuild(row) {
    const s = this.state;
    s.slots.forEach((slot, i) => {
      const empty = !slot;
      row.append(this.swatch({
        art: empty ? "" : toolArt(this.T, slot),
        name: empty ? "Empty" : labelFor(this.T, slot),
        selected: s.selected === i,
        empty,
        // Tap selects; tapping the held slot again puts it down.
        onTap: () => { s.selected = s.selected === i ? -1 : i; this.changed(); },
        onHold: () => this.openPicker(i),
      }));
    });
    row.append(this.swatch({
      art: icon("plus"), name: "Add", cls: "addsw",
      onTap: () => this.openPicker(null),
    }));
  }

  // While a belt run is planned the bar is its controls. The row keeps its
  // height, so the board does not jump when planning starts or ends.
  renderPlanning(row) {
    const p = this.state.planning;
    const btn = (id, cls, html, label, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `b planbtn ${cls}`;
      b.id = id;
      b.innerHTML = `${html}<span>${label}</span>`;
      b.addEventListener("click", fn);
      row.append(b);
    };
    btn("plan-cancel", "cancel", icon("x"), "Cancel", () => this.cb.onPlanCancel?.());
    btn("plan-route", `route${p.forced ? " forced" : ""}`, icon(p.routeIcon), p.routeName, () => this.cb.onPlanRoute?.());
    row.append(this.forceButton(p.force, false));
    btn("plan-build", "build", icon("check"), "Build", () => this.cb.onPlanBuild?.());
  }

  // The vector picker's bar. Building: Cancel (vectored building off),
  // Reset (the offset back on the anchor), Less and More (halve or double
  // the copies). Selecting: Cancel, Reset and Confirm -- that vector runs
  // until the pattern stops repeating, so it has no count.
  renderVector(row) {
    const v = this.state.vector;
    const btn = (id, cls, html, label, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `b planbtn compact ${cls}`;
      b.id = id;
      b.innerHTML = `${html}<span>${label}</span>`;
      b.addEventListener("click", fn);
      row.append(b);
    };
    btn("vec-cancel", "cancel", icon("x"), "Cancel", () => this.cb.onVectorCancel?.());
    btn("vec-reset", "", icon("reset"), "Reset", () => this.cb.onVectorReset?.());
    if (v.picking === "build") {
      btn("vec-less", "", icon("minus"), "Less", () => this.cb.onVectorCount?.(false));
      btn("vec-more", "", icon("plus"), `More · ${v.count}`, () => this.cb.onVectorCount?.(true));
    } else {
      btn("vec-confirm", "build", icon("check"), "Confirm", () => this.cb.onVectorConfirm?.());
    }
  }

  // While indexing, the bar is Done (stop, change nothing), the two orders,
  // and Values -- the sheet that writes them. Selecting goes on as normal:
  // taps add and remove, and the numbers follow.
  renderIndexing(row) {
    const s = this.state;
    row.append(this.swatch({ art: icon("x"), name: "Done", cls: "actsw",
      onTap: () => { s.indexing = null; this.changed(); } }));
    row.append(this.swatch({ art: `<span class="swnum">1·2</span>`, name: "Tap order", cls: "actsw",
      selected: s.indexing === "selection", onTap: () => { s.indexing = "selection"; this.changed(); } }));
    row.append(this.swatch({ art: icon("box"), name: "Position", cls: "actsw",
      selected: s.indexing === "natural", onTap: () => { s.indexing = "natural"; this.changed(); } }));
    if (s.indexing === "natural") {
      const o = s.indexOrder;
      const toggle = (key, art, name) => row.append(this.swatch({ art: `<span class="swnum">${art}</span>`, name, cls: "actsw",
        selected: o[key], onTap: () => { o[key] = !o[key]; this.changed(); } }));
      toggle("transpose", "x⇄y", "Transpose");
      toggle("revX", "←x", "Reverse X");
      toggle("revY", "↓y", "Reverse Y");
    }
    row.append(this.swatch({ art: icon("table"), name: "Values…", cls: "actsw",
      onTap: () => this.openIndexSheet() }));
  }

  setIndexing(mode) {
    if (this.state.indexing === mode) return;
    this.state.indexing = mode;
    this.render();
  }

  // The values sheet. The choice of table, a and b live here; main.js
  // previews (onIndexPreview -> { n, text, error }) and applies.
  openIndexSheet() {
    const m = document.getElementById("indexsheet");
    if (!m) return;
    const st = this.indexSheet || (this.indexSheet = { kind: "ascending", file: null, fileName: "", seed: 1, hack: "", ascii: false });
    // The ASCII sources box: null until touched, meaning every Source keeps
    // its own kind; true or false turns them all into that kind. Fresh on
    // each opening, so it starts from the Sources as they are.
    st.asciiSources = null;
    // The buttons' mode cycle (button.js): null until touched, meaning each
    // keeps its own; else every indexed button is set to that mode.
    st.buttonMode = null;
    // ... and their Wait box: null (each keeps its own) until touched.
    st.buttonWait = null;
    const srcRow = m.querySelector("#index-src");
    const tables = m.querySelector("#index-tables"), extra = m.querySelector("#index-extra");
    const ain = m.querySelector("#index-a"), bin = m.querySelector("#index-b");
    const preview = m.querySelector("#index-preview"), apply = m.querySelector("#index-apply");
    const fileIn = document.getElementById("index-file");
    const num = (el, dflt) => { const v = Number(el.value.trim()); return el.value.trim() === "" ? dflt : v; };
    // A Hack program is re-read and re-assembled on every refresh, so an
    // edit saved in the assembler shows here at once. With ASCII ticked its
    // text is the stream instead, character codes, and assembly errors do
    // not matter: it need not be a program at all.
    const hackWords = () => {
      const text = st.hack ? getProgram(st.hack) : null;
      if (text === null) return { error: st.hack ? `"${st.hack}" is not saved any more.` : "No saved Hack programs: write one in the panel's Assembler." };
      if (st.ascii) return { words: asciiCodes(text) };
      const res = assemble(text);
      if (res.errors.length) return { error: `"${st.hack}" has ${res.errors.length} error${res.errors.length === 1 ? "" : "s"} (line ${res.errors[0].line}: ${res.errors[0].msg}). Fix it in the Assembler.` };
      return { words: res.words };
    };
    const opts = () => {
      if (st.kind === "hack") {
        const h = hackWords();
        return { kind: "hack", ascii: st.ascii, file: h.words || null, hackError: h.error || null, hackName: st.hack, a: 1, b: 0, asciiSources: st.asciiSources, buttonMode: st.buttonMode, buttonWait: st.buttonWait };
      }
      return { kind: st.kind, file: st.file, seed: st.seed, a: num(ain, 1), b: num(bin, 0), asciiSources: st.asciiSources, buttonMode: st.buttonMode, buttonWait: st.buttonWait };
    };
    const refresh = () => {
      tables.replaceChildren(...TABLES.map(k => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "pick"; b.textContent = TABLE_NAMES[k];
        b.dataset.current = String(k === st.kind);
        b.onclick = () => {
          // File…: straight to the browser's picker when nothing has been
          // loaded before; otherwise the most recent file, with the rest
          // (and Browse…) in a drop-down below.
          if (k === "file") {
            const recent = loadRecentFiles();
            if (!recent.length) { fileIn.click(); return; }
            if (!st.file) { st.file = recent[0].values; st.fileName = recent[0].name; }
            st.kind = "file";
            refresh();
          } else {
            if (k === "hack" && !listPrograms().some(p => p.name === st.hack)) st.hack = listPrograms()[0]?.name || "";
            st.kind = k;
            refresh();
          }
        };
        return b;
      }));
      extra.replaceChildren();
      if (st.kind === "random") {
        const r = document.createElement("button");
        r.type = "button"; r.className = "b sheet-btn"; r.textContent = "Re-roll";
        r.onclick = () => { st.seed = (st.seed * 1664525 + 1013904223) >>> 0; refresh(); };
        extra.append(r);
      } else if (st.kind === "file") {
        // The recent files, newest first, and Browse… for the picker.
        const recent = loadRecentFiles();
        const pick = document.createElement("select");
        pick.className = "idx-hack";
        pick.setAttribute("aria-label", "Table file");
        if (!recent.some(e => e.name === st.fileName)) recent.unshift({ name: st.fileName, values: st.file });
        for (const e of recent) {
          const o = document.createElement("option");
          o.value = e.name; o.textContent = e.name; o.selected = e.name === st.fileName;
          pick.append(o);
        }
        const browse = document.createElement("option");
        browse.value = "\u0000browse"; browse.textContent = "Browse…";
        pick.append(browse);
        pick.onchange = () => {
          if (pick.value === browse.value) { pick.value = st.fileName; fileIn.click(); return; }
          const e = recent.find(r => r.name === pick.value);
          if (!e) return;
          st.file = e.values; st.fileName = e.name;
          // Picking one is using it: it moves to the front.
          saveRecentFiles(pushRecentFile(loadRecentFiles(), e));
          refresh();
        };
        const note = document.createElement("span");
        note.className = "idx-note";
        note.textContent = `${st.file.length} value${st.file.length === 1 ? "" : "s"}, repeated to fill`;
        extra.append(pick, note);
      } else if (st.kind === "hack") {
        const progs = listPrograms();
        if (progs.length) {
          const sel = document.createElement("select");
          sel.className = "idx-hack";
          sel.setAttribute("aria-label", "Hack program");
          for (const p of progs) {
            const o = document.createElement("option");
            o.value = p.name; o.textContent = p.name; o.selected = p.name === st.hack;
            sel.append(o);
          }
          sel.onchange = () => { st.hack = sel.value; refresh(); };
          // ASCII: the file's characters, not its machine code.
          const lab = document.createElement("label");
          lab.className = "idx-check";
          const box = document.createElement("input");
          box.type = "checkbox"; box.checked = st.ascii;
          // Streaming text usually means ASCII sources: tick that box too
          // (it can be unticked).
          box.onchange = () => { st.ascii = box.checked; if (st.ascii) st.asciiSources = true; refresh(); };
          lab.append(box, " ASCII");
          const note = document.createElement("span");
          note.className = "idx-note";
          const text = getProgram(st.hack);
          const chars = text === null ? 0 : asciiCodes(text).length;
          note.textContent = st.ascii
            ? `${chars} char${chars === 1 ? "" : "s"}, then −1`
            : `machine code, 0 after the end · ${chars} char${chars === 1 ? "" : "s"}`;
          extra.append(sel, lab, note);
        }
      }
      // a and b do not apply to machine code.
      ain.disabled = bin.disabled = st.kind === "hack";
      const o = opts();
      const bad = !Number.isFinite(o.a) || !Number.isFinite(o.b);
      const res = o.hackError ? { n: 0, error: o.hackError }
        : bad ? { n: 0, error: "a and b must be numbers" } : this.cb.onIndexPreview?.(o) || { n: 0 };
      preview.dataset.error = String(!!res.error);
      preview.dataset.warn = String(!res.error && !!res.warning);
      preview.textContent = res.error || ((res.warning ? `⚠ ${res.warning}\n\n` : "") + (res.text || ""));
      // ASCII sources: every indexed Source made one kind or the other.
      // Mixed Sources start indeterminate, each keeping its own.
      srcRow.replaceChildren();
      const src = res.sources;
      if (src && src.n) {
        const lab = document.createElement("label");
        lab.className = "idx-check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = st.asciiSources ?? (src.ascii && !src.mixed);
        box.indeterminate = st.asciiSources === null && src.mixed;
        box.onchange = () => { st.asciiSources = box.checked; refresh(); };
        // Named for what is indexed: Sources, buttons, or both.
        const what = src.buttons && src.sources ? "Sources and buttons" : src.buttons ? `button${src.n === 1 ? "" : "s"}` : `Source${src.n === 1 ? "" : "s"}`;
        lab.append(box, src.buttons && !src.sources ? " ASCII buttons" : src.buttons ? " ASCII" : " ASCII sources");
        const note = document.createElement("span");
        note.className = "idx-note";
        note.textContent = st.asciiSources === null && src.mixed ? `${src.n} ${what}, mixed: each keeps its kind`
          : `${src.n} ${what} ${box.checked ? "drawn as characters" : "drawn as numbers"}`;
        const line = document.createElement("div");
        line.className = "idx-line";
        line.append(lab, note);
        srcRow.append(line);
      }
      // The buttons' mode, all at once: a button that cycles Event, Hold,
      // Toggle. Starts at their shared mode, or "mixed" (each keeps its own)
      // until tapped.
      const btn = res.buttons;
      if (btn && btn.n) {
        const cur = st.buttonMode ?? btn.mode;
        const b = this.modeButton(cur ?? 0, () => {
          st.buttonMode = cur === null ? 0 : nextMode(cur);
          refresh();
        });
        b.classList.add("idx-mode");
        if (cur === null) { b.querySelector(".conv-art").textContent = "±"; b.querySelector("span:last-child").textContent = "Mixed"; }
        const note = document.createElement("span");
        note.className = "idx-note";
        note.textContent = cur === null ? `${btn.n} button${btn.n === 1 ? "" : "s"}, mixed: each keeps its mode`
          : `${btn.n} button${btn.n === 1 ? "" : "s"} set to ${BUTTON_MODE_NAMES[cur]}`;
        const line = document.createElement("div");
        line.className = "idx-line";
        line.append(b, note);
        srcRow.append(line);
        // Wait, all at once: a checkbox, indeterminate while they differ.
        const wlab = document.createElement("label");
        wlab.className = "idx-check";
        const wbox = document.createElement("input");
        wbox.type = "checkbox";
        const w = st.buttonWait ?? btn.wait;
        wbox.checked = !!w;
        wbox.indeterminate = w === null;
        wbox.onchange = () => { st.buttonWait = wbox.checked; refresh(); };
        wlab.append(wbox, " Wait");
        const wnote = document.createElement("span");
        wnote.className = "idx-note";
        wnote.textContent = w === null ? `${btn.n} button${btn.n === 1 ? "" : "s"}, mixed: each keeps its own`
          : w ? "fire only when pressed" : "answer every poll (0 when off)";
        const wline = document.createElement("div");
        wline.className = "idx-line";
        wline.append(wlab, wnote);
        srcRow.append(wline);
      }
      apply.disabled = !!res.error || !res.n;
      apply.textContent = res.n ? `Apply to ${res.n}` : "Apply";
    };
    fileIn.onchange = async () => {
      const f = fileIn.files[0];
      fileIn.value = "";
      if (!f) return;
      try {
        st.file = parseTable(await f.text());
        st.fileName = f.name;
        st.kind = "file";
        saveRecentFiles(pushRecentFile(loadRecentFiles(), { name: f.name, values: st.file }));
      } catch (e) {
        alert(`${f.name}: ${e.message}`);
      }
      refresh();
    };
    ain.oninput = refresh;
    bin.oninput = refresh;
    const close = () => { m.dataset.open = "false"; ain.blur(); bin.blur(); };
    m.querySelector("#index-cancel").onclick = close;
    closeOnBackdrop(m, close);
    apply.onclick = () => {
      const o = opts();
      close();
      this.cb.onIndexApply?.(o);
    };
    refresh();
    m.dataset.open = "true";
  }

  // The label editor. `note` is { text, size, colour }; every change is
  // reported at once through onChange (main.js re-fits the box and redraws,
  // so the label updates under the sheet), Delete through onDelete, and the
  // sheet closing through onClose.
  openNoteEditor(note, { onChange, onDelete, onClose }) {
    const m = document.getElementById("notesheet");
    if (!m) return;
    const text = m.querySelector("#note-text");
    const sizes = m.querySelector("#note-sizes"), colours = m.querySelector("#note-colours");
    const cur = { ...note };
    const opts = () => {
      sizes.replaceChildren(...SIZE_NAMES.map((name, i) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "pick"; b.textContent = name;
        b.dataset.current = String(cur.size === i);
        b.onclick = () => { cur.size = i; onChange({ size: i }); opts(); };
        return b;
      }));
      colours.replaceChildren(...PALETTE.map(([name], i) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "pick"; b.title = name;
        b.innerHTML = `<span class="dot" style="background:${noteCss(i)}"></span>`;
        b.dataset.current = String(cur.colour === i);
        b.onclick = () => { cur.colour = i; onChange({ colour: i }); opts(); };
        return b;
      }));
    };
    text.value = cur.text || "";
    text.oninput = () => onChange({ text: text.value });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      m.dataset.open = "false";
      text.blur();
      onClose?.();
    };
    m.querySelector("#note-done").onclick = close;
    closeOnBackdrop(m, close);
    m.querySelector("#note-delete").onclick = () => { closed = true; m.dataset.open = "false"; text.blur(); onDelete?.(); };
    opts();
    m.dataset.open = "true";
    // Focus after the sheet is shown, so a phone raises its keyboard.
    setTimeout(() => text.focus(), 50);
  }

  setVector(v) {
    this.state.vector = { ...this.state.vector, ...v };
    this.render();
  }

  // Placing a machine or a raw belt: Cancel, the two rotations, and -- for
  // the two tools with a number to choose -- the number swatches. The
  // rotations duplicate the Turn row on purpose: they sit under the thumb
  // that is already in the bar.
  renderPlacing(row) {
    const btn = (id, cls, html, label, fn) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `b planbtn compact ${cls}`;
      b.id = id;
      b.innerHTML = `${html}<span>${label}</span>`;
      b.addEventListener("click", fn);
      row.append(b);
    };
    btn("place-cancel", "cancel", icon("x"), "Cancel", () => this.cb.onPlaceCancel?.());
    btn("place-ccw", "", icon("rotCcw"), "Left", () => this.turn(CCW));
    btn("place-cw", "", icon("rotCw"), "Right", () => this.turn(CW));
    row.append(this.forceButton(this.state.planning.force));
    const tool = this.heldTool;
    // The underground: which end the next tap lays. Each placement switches
    // it; a tap here switches it by hand (the thumb pads' Flip does too).
    if (tool?.kind === "under") row.append(this.polarityButton(!!tool.flip, () => this.flip()));
    const flipWait = () => { tool.wait = !toolWait(tool); this.changed(); };
    // A keyboard has no number to pick: only its Wait box.
    if (hasWaitTool(tool) && tool.type === "keyboard") row.append(this.waitButton(toolWait(tool), flipWait, "keyboard"));
    const ascii = !!tool?.ascii;
    const values = ascii ? this.asciiRecent : this.state.planning.values;
    if (!this.state.planning.values || !tool) return;
    const pick = (v) => { if (ascii) this.pickedAscii(v); this.setValue(v); };
    row.append(this.numberGrid(values, toolValue(tool), pick, ascii));
    // A Source can emit anything: a box for a number the swatches lack.
    if (tool.kind === "structure") {
      row.append(this.customValue(values, toolValue(tool), pick, ascii));
      // Swap the tool between the two kinds of Source.
      const isButton = tool.type === "button";
      row.append(this.convertButton(ascii, () => { if (ascii) delete tool.ascii; else tool.ascii = true; this.changed(); }, isButton));
      if (isButton) row.append(this.modeButton(modeOf(tool.mode), () => { tool.mode = nextMode(tool.mode); this.changed(); }));
      if (isButton) row.append(this.waitButton(toolWait(tool), flipWait));
    }
  }

  // Block / Force (main.js forceOn): it names the mode in force, and a tap
  // switches. Force deletes whatever is in the way of what is being built.
  forceButton(force, compact = true) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `b planbtn${compact ? " compact" : ""} forcebtn${force ? " on" : ""}`;
    b.id = "plan-force";
    b.innerHTML = `${icon(force ? "force" : "block")}<span>${force ? "Force" : "Block"}</span>`;
    b.title = force ? "Force: delete what is in the way (tap for Block)" : "Block: build only what fits (tap for Force)";
    b.addEventListener("click", () => this.cb.onForceToggle?.());
    return b;
  }

  // The underground tool's polarity: it names the end the next tap lays,
  // an arrow going down or coming up, and a tap switches to the other.
  polarityButton(exit, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "b planbtn compact underpol";
    b.id = "place-polarity";
    b.innerHTML = `<span class="conv-art">${exit ? "↑" : "↓"}</span><span>${exit ? "From under" : "To under"}</span>`;
    b.title = exit ? "Exit: the next tap lays the end that comes up (tap for an entrance)"
                   : "Entrance: the next tap lays the end that goes down (tap for an exit)";
    b.addEventListener("click", fn);
    return b;
  }

  // The button that turns a Source into an ASCII source and back: it names
  // what it turns it into.
  // `what`: true (or "button") for a button, "keyboard" for a keyboard.
  convertButton(ascii, fn, what = false) {
    const button = what === true || what === "button";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "b planbtn compact convsrc";
    b.innerHTML = ascii ? `<span class="conv-art">12</span><span>Number</span>` : `<span class="conv-art">Ab</span><span>ASCII</span>`;
    b.title = what === "keyboard" ? (ascii ? "Show values as numbers while this keyboard is inspected" : "Show values as characters while this keyboard is inspected")
      : button ? (ascii ? "Show this button's value as a number" : "Show this button's value as a character")
      : ascii ? "Make this a plain Source" : "Make this an ASCII source";
    b.addEventListener("click", fn);
    return b;
  }

  // A button's interaction mode (button.js), naming the current one; a tap
  // moves to the next: Event, Hold, Toggle.
  modeButton(mode, fn) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "b planbtn compact btnmode";
    const art = ["•", "▁", "⏻"][mode] ?? "•";
    b.innerHTML = `<span class="conv-art">${art}</span><span>${BUTTON_MODE_NAMES[mode] ?? "Event"}</span>`;
    b.title = "Interaction mode: Event (each press queues one value), Hold (the value while touched), Toggle (each press switches it on or off). Tap for the next.";
    b.addEventListener("click", fn);
    return b;
  }

  // Wait (button.js WAIT_BIT), a checkbox on the bar: on, a poll waits for
  // a press (a button) or a key (a keyboard) instead of being answered
  // with 0. Names the state it is in; a tap switches.
  waitButton(on, fn, what = "button") {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `b planbtn compact waitbtn${on ? " on" : ""}`;
    b.setAttribute("role", "checkbox");
    b.setAttribute("aria-checked", String(!!on));
    b.innerHTML = `<span class="conv-art">${on ? "☑" : "☐"}</span><span>Wait</span>`;
    b.title = what === "keyboard"
      ? (on ? "Wait: a poll waits for a key (tap: answer every poll, 0 with nothing typed)" : "Polled: every poll is answered, 0 with nothing typed (tap: wait for a key)")
      : (on ? "Wait: a poll waits until the button is on (tap: answer every poll, 0 when off)" : "Every poll is answered, 0 when off (tap: wait until the button is on)");
    b.addEventListener("click", fn);
    return b;
  }

  // A text box beside the number swatches, for a Source value they do not
  // offer. It shows the current value when that value is a custom one (and
  // is lit, as a swatch would be), and is empty otherwise. It applies on
  // Enter or when it loses focus, never per keystroke -- the bar re-renders
  // on a change and would take the field away mid-number.
  //
  // On an ASCII source a single character is that character ("5" is 53,
  // "=" is 61) and longer text a number; elsewhere a number is a number and
  // a lone non-number character its code (ascii.js parseValue()).
  customValue(presets, current, onPick, ascii = false) {
    const custom = current !== null && !presets.includes(current);
    const wrap = document.createElement("form");
    wrap.className = "numcustom";
    wrap.dataset.selected = String(custom);
    const input = document.createElement("input");
    input.type = "text";
    // The plain keyboard: iOS's decimal pad has no minus sign.
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = ascii ? "char" : "other";
    input.setAttribute("aria-label", "Custom value");
    input.value = custom ? valueText(current, ascii) : "";
    if (ascii) input.autocapitalize = "off";
    const apply = () => {
      if (!input.value.trim() && input.value !== " ") return;
      const v = parseValue(input.value, ascii);
      if (v === null || !Number.isFinite(v)) { input.setAttribute("aria-invalid", "true"); return; }
      input.removeAttribute("aria-invalid");
      // Stored as the float32 the entity row will hold, so the box and the
      // board show the same number.
      const f = Math.fround(v);
      if (f !== current) onPick(f);
    };
    wrap.addEventListener("submit", (e) => { e.preventDefault(); input.blur(); });
    input.addEventListener("change", apply);
    input.addEventListener("input", () => input.removeAttribute("aria-invalid"));
    wrap.append(input);
    return wrap;
  }

  // Two rows of three number swatches, so they fit beside a few buttons
  // without the row scrolling them out of reach. `current` is the lit one,
  // or null for none.
  numberGrid(values, current, onPick, ascii = false) {
    const grid = document.createElement("div");
    grid.className = "numgrid";
    for (const v of values) {
      // An ASCII source's swatches show characters.
      const shown = ascii ? valueText(v, true) : String(v);
      const esc = shown.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      const sw = this.swatch({
        art: `<span class="num${ascii ? " chr" : ""}">${esc}</span>`, name: shown, cls: `numsw ${v > 0 ? "pos" : "neg"}`,
        selected: current === v,
        onTap: () => onPick(v),
      });
      sw.dataset.value = String(v);
      grid.append(sw);
    }
    return grid;
  }

  // The Hand: while Status is open on a Source or a belt, the bar offers
  // its number -- the emit value, or the seed (tap the lit one to unseed).
  renderHand(row) {
    // The layer first: its colour and name, and under them a small Make
    // current button (an icon only) unless it already is current.
    const il = this.state.inspectLayer;
    if (il) {
      const chip = document.createElement("div");
      chip.className = "laychip";
      const top = document.createElement("div");
      top.className = "laychip-top";
      const sw = document.createElement("span");
      sw.className = "ly-swatch";
      if (il.colour) sw.style.background = il.colour; else sw.dataset.none = "true";
      const name = document.createElement("span");
      name.className = "laychip-name";
      name.textContent = il.name;
      top.append(sw, name);
      chip.append(top);
      if (!il.current) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "laycur";
        b.innerHTML = icon("layers");
        b.setAttribute("aria-label", "Make current");
        b.title = "Make this layer current";
        b.addEventListener("click", () => this.cb.onMakeLayerCurrent?.());
        chip.append(b);
      }
      row.append(chip);
    }
    const iv = this.state.inspectValue;
    if (!iv) return;
    if (iv.kind === "keyboard") { this.renderKeyboard(row, iv); return; }
    const label = document.createElement("span");
    label.className = "rowlabel";
    label.textContent = iv.kind === "emit" ? "Emits" : "Seed";
    const ascii = !!iv.ascii;
    const values = ascii ? this.asciiRecent : iv.values;
    const pick = (v) => { if (ascii) this.pickedAscii(v); this.cb.onInspectValue?.(v); };
    row.append(label, this.numberGrid(values, iv.current, pick, ascii));
    // A box for any other number: a Source's emit value or a belt's seed.
    // (Typing the seed it already has is no change, so it never unseeds.)
    row.append(this.customValue(values, iv.current, pick, ascii));
    if (iv.kind === "emit") row.append(this.convertButton(ascii, () => this.cb.onConvertSource?.(), iv.mode !== null && iv.mode !== undefined));
    // A button (button.js): its mode, cycled.
    if (iv.mode !== null && iv.mode !== undefined) row.append(this.modeButton(iv.mode, () => this.cb.onButtonMode?.()));
    if (iv.wait !== null && iv.wait !== undefined) row.append(this.waitButton(iv.wait, () => this.cb.onWait?.()));
  }

  // The help sheet (index.html #helpsheet). Closing it, by its button or
  // the backdrop, marks it seen and says where to find it again.
  openHelp() {
    const m = document.getElementById("helpsheet");
    if (!m) return;
    const close = () => {
      if (m.dataset.open !== "true") return;
      m.dataset.open = "false";
      if (!this.state.helpSeen) { this.state.helpSeen = true; this.changed(); }
      toast("Press ? in the Hand tool's bar to show this again.", 3500);
    };
    m.querySelector("#help-close").onclick = close;
    closeOnBackdrop(m, close);
    m.querySelector(".help-body").scrollTop = 0;
    m.dataset.open = "true";
  }

  // A keyboard in the Hand: whether it has the keys, a button to raise the
  // phone's keyboard again (closing it on the phone does not end typing
  // here), and what is waiting to go out.
  renderKeyboard(row, iv) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "b planbtn compact kbdtype";
    b.dataset.on = String(!!iv.typing);
    b.innerHTML = `<span class="conv-art">⌨</span><span>${iv.typing ? "Typing" : "Type"}</span>`;
    b.title = "Type into this keyboard";
    b.addEventListener("click", () => this.cb.onKeyboardFocus?.());
    const info = document.createElement("span");
    info.className = "rowlabel kbdinfo";
    const last = iv.last === null || iv.last === undefined ? "" : `last ${nameOf(iv.last) ?? iv.last} · `;
    info.textContent = `${last}${iv.waiting} waiting`;
    // Number / ASCII: how the board shows values while this keyboard is
    // inspected (main.js asciiChars()); the keys are unchanged.
    row.append(b, info, this.convertButton(!!iv.ascii, () => this.cb.onConvertSource?.(), "keyboard"),
      this.waitButton(!!iv.wait, () => this.cb.onWait?.(), "keyboard"));
  }

  setInspectValue(iv) {
    this.state.inspectValue = iv;
    this.render();
  }

  setInspectLayer(il) {
    if (JSON.stringify(il) === JSON.stringify(this.state.inspectLayer)) return;
    this.state.inspectLayer = il;
    this.render();
  }

  // The held tool's number: a Source's emit value, or a raw belt's seed.
  // A Source always has one; a raw belt may have none (no seed), so tapping
  // its selected number again clears it.
  setValue(v) {
    const tool = this.heldTool;
    if (!tool) return;
    tool.value = tool.kind === "rawbelt" && toolValue(tool) === v ? null : v;
    this.changed();
  }

  setPlanning(p) {
    this.state.planning = p;
    this.render();
  }

  renderSelect(row) {
    const s = this.state;
    if (s.indexing) { this.renderIndexing(row); return; }
    for (const c of COMMANDS) {
      const sw = this.swatch({
        art: icon(COMMAND_ICON[c]), name: COMMAND_LABEL[c], cls: `actsw act-${c}`,
        onTap: () => { if (s.selCount) this.cb.onSelectCommand?.(c); },
      });
      if (!s.selCount) sw.dataset.disabled = "true";
      row.append(sw);
    }
    // Vector: repeat the selection along a vector for as long as the board
    // repeats it (main.js's vector picker, in its "select" form).
    const vsw = this.swatch({
      art: icon("vector"), name: "Vector", cls: "actsw act-vector",
      selected: s.vector.picking === "select",
      onTap: () => { if (s.selCount) this.cb.onSelectVector?.(); },
    });
    if (!s.selCount) vsw.dataset.disabled = "true";
    row.append(vsw);
    // Index: number the selected Sources and belts, then give them values.
    const isw = this.swatch({
      art: icon("index"), name: "Index", cls: "actsw act-index",
      onTap: () => { if (s.selCount && !s.pasteStamp) { s.indexing = "selection"; this.changed(); } },
    });
    if (!s.selCount || s.pasteStamp !== null) isw.dataset.disabled = "true";
    row.append(isw);
    // Reverse: every selected belt and underground faces the other way, in
    // place; machines are left alone.
    const rsw = this.swatch({
      art: icon("reverse"), name: "Reverse", cls: "actsw act-reverse",
      onTap: () => { if (s.selCount) this.cb.onSelectReverse?.(); },
    });
    if (!s.selCount) rsw.dataset.disabled = "true";
    row.append(rsw);
    // The history, most recent first. Tapping one pastes it.
    for (const st of s.stamps) {
      row.append(this.swatch({
        art: stampArt(this.T, st.stamp), name: st.name, cls: "stampsw",
        selected: s.pasteStamp === st.id,
        onTap: () => this.cb.onPasteStamp?.(st.id),
        onHold: () => this.openStampMenu(st.id),
      }));
    }
  }

  // A cut or copy lands at the front of the history. Returns its id.
  addStamp(stamp) {
    const s = this.state;
    const id = this.nextStampId++;
    s.stamps.unshift({ id, name: `Stamp ${id}`, stamp: copyStamp(stamp) });
    s.stamps.length = Math.min(s.stamps.length, STAMP_HISTORY);
    this.changed();
    return id;
  }

  // Long press on a stamp: rename it, or delete it from the history. A
  // stamp baked into a toolbar slot is a copy, so deleting the history's
  // one leaves the slot alone.
  openStampMenu(id) {
    const m = document.getElementById("stampmenu");
    const s = this.state;
    const st = s.stamps.find(t => t.id === id);
    if (!m || !st) return;
    const name = m.querySelector("#stampmenu-name");
    name.value = st.name;
    const close = () => { m.dataset.open = "false"; name.blur(); };
    const rename = () => {
      const v = name.value.trim();
      if (v) st.name = v;
      close();
      this.changed();
    };
    m.querySelector("#stampmenu-rename").onclick = rename;
    name.onkeydown = (e) => { if (e.key === "Enter") rename(); if (e.key === "Escape") close(); };
    m.querySelector("#stampmenu-cancel").onclick = close;
    closeOnBackdrop(m, close);
    const mod = m.querySelector("#stampmenu-module");
    if (mod) mod.onclick = () => { close(); this.cb.onMakeModule?.(st); };
    m.querySelector("#stampmenu-delete").onclick = () => {
      close();
      s.stamps = s.stamps.filter(t => t.id !== id);
      if (s.pasteStamp === id) this.cb.onPasteStamp?.(id);   // stops the paste
      this.changed();
    };
    m.dataset.open = "true";
  }

  setPasting(id) {
    this.state.pasteStamp = id;
    this.changed();
  }

  setSelection(n) {
    const s = this.state;
    if (s.selCount === n) return;
    s.selCount = n;
    this.render();
  }

  clearStamps() {
    const s = this.state;
    s.stamps = [];
    s.pasteStamp = null;
    this.changed();
  }

  // --- long press -------------------------------------------------------------
  // Right-click on a mouse; on touch, holding still for LONG_PRESS_MS. The
  // release that follows a long press must not also count as a tap.
  //
  // A touch long press ALSO fires the browser's own contextmenu (Android
  // Chrome, at about the same moment as our timer), so contextmenu acts only
  // for a mouse. Acting on both ran onHold twice -- harmless for the
  // picker, but the rate panel is a toggle, so it opened and shut at once
  // unless the hold happened to land between the two.
  wireHold(b, onHold) {
    let touch = false;
    b.addEventListener("contextmenu", (e) => { e.preventDefault(); if (!touch) onHold(); });
    let timer = null, x0 = 0, y0 = 0;
    const cancel = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    b.addEventListener("pointerdown", (e) => {
      touch = e.pointerType !== "mouse";
      if (!touch) return;
      x0 = e.clientX; y0 = e.clientY;
      cancel();
      timer = setTimeout(() => {
        timer = null;
        this.swallowClick = true;
        onHold();
      }, LONG_PRESS_MS);
    });
    b.addEventListener("pointermove", (e) => {
      if (timer !== null && Math.hypot(e.clientX - x0, e.clientY - y0) > LONG_PRESS_SLOP) cancel();
    });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, cancel);
  }

  // --- scrolling ----------------------------------------------------------------
  // A finger scrolls the row natively; the arrows page it for everyone else.

  wireScroll() {
    const row = this.els.swatches;
    row.addEventListener("scroll", () => this.updateArrows(), { passive: true });
    new ResizeObserver(() => this.updateArrows()).observe(row);
    const page = (dir) => row.scrollBy({ left: dir * Math.max(60, row.clientWidth - 60), behavior: "smooth" });
    this.els.left.innerHTML = icon("left");
    this.els.right.innerHTML = icon("right");
    this.els.left.addEventListener("click", () => page(-1));
    this.els.right.addEventListener("click", () => page(1));
  }

  updateArrows() {
    const row = this.els.swatches;
    const max = row.scrollWidth - row.clientWidth;
    this.els.bar.dataset.overflowing = String(max > 1);
    this.els.swrow.dataset.left = String(row.scrollLeft > 1);
    this.els.swrow.dataset.right = String(row.scrollLeft < max - 1);
  }

  // --- the picker -----------------------------------------------------------------
  // `slot` null appends; an index replaces that slot (or removes it).

  wirePicker() {
    const p = this.els.picker;
    p.addEventListener("click", (e) => { if (e.target === p) this.closePicker(); });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && p.dataset.open === "true") this.closePicker();
    });
  }

  openPicker(slot) {
    const p = this.els.picker;
    const s = this.state;
    const current = slot === null ? null : s.slots[slot];
    p.querySelector("#picker-title").textContent =
      slot === null ? "Add a tool" : `Slot ${slot + 1}`;
    const list = p.querySelector("#picker-list");
    list.replaceChildren();
    // The machines, then the stamp history: baking a stamp into a slot is
    // how one from deep in the history is kept to hand.
    const entries = [
      ...catalog(this.T),
      ...s.stamps.map(st => ({ kind: "stamp", label: st.name, stamp: st.stamp, name: st.name })),
    ];
    for (const entry of entries) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pick";
      if (current && sameTool(current, entry)) b.dataset.current = "true";
      b.innerHTML = `<span class="pick-art">${toolArt(this.T, { ...entry, dir: 0, flip: false })}</span>` +
                    `<span>${entry.label}</span>`;
      b.addEventListener("click", () => {
        const tool = entry.kind === "stamp"
          ? { kind: "stamp", name: entry.name, stamp: copyStamp(entry.stamp), dir: 0, flip: false }
          : { kind: entry.kind, ...(entry.type ? { type: entry.type } : {}), ...(entry.ascii ? { ascii: true } : {}), dir: 0, flip: false };
        if (slot === null) { s.slots.push(tool); s.selected = s.slots.length - 1; }
        else { s.slots[slot] = tool; s.selected = slot; }
        this.closePicker();
        this.changed();
        if (slot === null) this.els.swatches.scrollLeft = this.els.swatches.scrollWidth;
      });
      list.append(b);
    }
    const remove = p.querySelector("#picker-remove");
    remove.hidden = slot === null;
    remove.onclick = () => {
      s.slots.splice(slot, 1);
      if (s.selected === slot) s.selected = -1;
      else if (s.selected > slot) s.selected--;
      this.closePicker();
      this.changed();
    };
    p.querySelector("#picker-cancel").onclick = () => this.closePicker();
    p.dataset.open = "true";
  }

  closePicker() { this.els.picker.dataset.open = "false"; }
}

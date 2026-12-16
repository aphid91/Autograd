// Graph3D's controls: one Tweakpane, themed like the editor's (graph3d.html
// copies its palette and --tp-* variables from style.css). It holds no
// state of its own: it binds the page's settings objects and reports
// actions through callbacks, so main.js stays the one writer -- the split
// the editor's panel.js keeps.
//
// Tweakpane has no log scale, so a decade-spanning slider binds a proxy
// holding the slider POSITION (0..1) and shows the real value through the
// binding's `format`; moving it writes the mapped value back.
//
// Its text box would then read a typed number as a POSITION -- type a
// temperature of 2 and the slider pins to its end -- so a capture-phase
// listener on the binding rewrites the typed text from the real value to
// its position before Tweakpane's own change handler parses it.

import { Pane } from "../vendor/tweakpane-4.0.5.min.js";

export const logMap = (lo, hi) => ({ to: (s) => lo * (hi / lo) ** s, from: (v) => Math.log(v / lo) / Math.log(hi / lo) });
const lin = { to: Number, from: Number };
const fmt2 = (v) => v.toFixed(2);

// `s`: the settings objects -- params (the solver), target and slew (the
// sizes), rw (the rewriting rules), view (ports, snake, stats, collide) and
// sim (rate).
// `cb`: onBoard(choice), onOpen(), onEditor(), onPlay(), onReset(),
// onLayout(), onScatter(), onFrame(), onParams(), onRewrite(), onView(),
// onSave() -- each after its setting changed.
export class Panel {
  constructor(host, s, cb, { expanded = true } = {}) {
    this.s = s; this.cb = cb;
    const pane = this.pane = new Pane({ container: host, title: "3D graph", expanded });
    pane.on("fold", () => cb.onSave?.());
    const changed = (fn) => () => { fn?.(); cb.onSave?.(); };

    // A slider over `obj[key]` through mapping `m` (logMap or lin).
    const slider = (folder, obj, key, label, m, opts = {}) => {
      const fmt = opts.fmt || fmt2;
      const proxy = { v: m.from(obj[key]) };
      const b = folder.addBinding(proxy, "v", {
        // A log slider's step is in POSITION, and Tweakpane snaps to it on
        // every read: 0.001 of five decades is a 1.15% step (a typed 500
        // ticks/s showed as 498), so the log ones step much finer.
        label, min: opts.min ?? 0, max: opts.max ?? 1, step: opts.step ?? (m === lin ? 0.001 : 1e-6),
        format: (x) => fmt(m.to(x)),
      });
      // A typed value, kept exactly: the position it becomes is snapped to
      // the slider's step, which would turn a typed 500 ticks/s into 498.
      let typed = null;
      b.on("change", (ev) => {
        // A refresh() showing a value set from outside (a preset, a load)
        // fires this too; writing back would put the slider's snapped
        // position in place of the exact value (2.5 came back 2.4999998).
        if (this.refreshing) return;
        const wasTyped = typed !== null;
        const v = typed ?? m.to(ev.value);
        typed = null;
        obj[key] = opts.round ? Math.round(v) : v;
        (opts.on || (() => {}))(); cb.onSave?.();
        // ...and the box then shows it rather than the snapped position.
        // Deferred: a refresh inside the handler would re-enter it.
        if (wasTyped) queueMicrotask(() => { const keep = obj[key]; proxy.v = m.from(keep); b.refresh(); obj[key] = keep; });
      });
      if (m !== lin) {
        const input = b.element.querySelector("input");
        const lo = opts.min ?? 0, hi = opts.max ?? 1;
        b.element.addEventListener("change", (e) => {
          if (e.target !== input) return;
          const real = parseFloat(input.value);
          if (!Number.isFinite(real)) return;
          const pos = m.from(real);
          if (!Number.isFinite(pos)) return;
          const clamped = Math.min(hi, Math.max(lo, pos));
          if (clamped === pos) typed = real;   // out of range: the slider's end, as Tweakpane would
          input.value = String(clamped);
        }, true);
      }
      this.refreshers.push(() => { proxy.v = m.from(obj[key]); b.refresh(); });
      return b;
    };
    this.refreshers = [];

    // --- board -----------------------------------------------------------------------
    const board = pane.addFolder({ title: "Board", expanded: true });
    this.boardHost = board;
    this.boardList = null;
    board.addButton({ title: "Open .npz…" }).on("click", () => cb.onOpen());
    board.addButton({ title: "Back to the editor" }).on("click", () => cb.onEditor());

    // --- presets (presets.js): every setting below under a name -----------------------
    // As the editor's audio and view presets: the panel only requests;
    // picking a saved one does nothing until Load.
    const pre = this.presetFolder = pane.addFolder({ title: "Presets", expanded: false });
    this.preset = { name: "", saved: "" };
    pre.addBinding(this.preset, "name", { label: "name" });
    this.presetSaveBtn = pre.addButton({ title: "Save current as preset" });
    this.presetSaveBtn.on("click", () => cb.onSavePreset(this.preset.name.trim()));
    this.presetBinding = null;
    this.presetActions = [
      pre.addButton({ title: "Load preset" }).on("click", () => this.preset.saved && cb.onLoadPreset(this.preset.saved)),
      pre.addButton({ title: "Export preset .json" }).on("click", () => this.preset.saved && cb.onExportPreset(this.preset.saved)),
      pre.addButton({ title: "Delete preset" }).on("click", () => this.preset.saved && cb.onDeletePreset(this.preset.saved)),
    ];
    pre.addButton({ title: "Import preset .json…" }).on("click", () => cb.onImportPreset());

    // --- sim -------------------------------------------------------------------------
    const sim = pane.addFolder({ title: "Sim", expanded: true });
    this.playBtn = sim.addButton({ title: "Play" });
    this.playBtn.on("click", () => cb.onPlay());
    slider(sim, s.sim, "rate", "ticks/s", logMap(1, 100000), { fmt: (v) => String(Math.round(v)), round: true });
    sim.addButton({ title: "Reset" }).on("click", () => cb.onReset());
    sim.addButton({ title: "Board layout" }).on("click", () => cb.onLayout());
    sim.addButton({ title: "Scatter" }).on("click", () => cb.onScatter());

    // --- sound (audio3d.js): the editor's synth, hearing this tick ----------------------
    // The dials are the editor's own Audio folder, below (editorpanel.js).
    const au = pane.addFolder({ title: "Sound", expanded: false });
    au.addBinding(s.sound, "on", { label: "sound" }).on("change", (ev) => cb.onSound(ev.value));
    // How many runs sound, how many retunes.
    au.addBinding(s.sound, "info", { label: "", readonly: true, multiline: true, rows: 2 });

    // --- view ------------------------------------------------------------------------
    const view = pane.addFolder({ title: "View", expanded: false });
    view.addBinding(s.view, "stats", { label: "readout" }).on("change", changed(cb.onView));
    view.addBinding(s.view, "ports").on("change", changed(cb.onView));
    view.addBinding(s.view, "snake", { label: "snake tokens" }).on("change", changed(cb.onView));
    // The editor's status colours, afterglow, truthiness and layer tints
    // (shared, read from its preferences); off, gates wear their type's
    // colour and noodles warm with activity.
    view.addBinding(s.view, "editorColours", { label: "editor colours" }).on("change", changed(cb.onView));
    // The light: its bearing round the vertical, and its height above the
    // horizon, in degrees.
    slider(view, s.view, "lightAz", "light angle", lin, { min: 0, max: 360, step: 1, fmt: (v) => `${Math.round(v)}°`, on: cb.onView });
    slider(view, s.view, "lightEl", "light height", lin, { min: -90, max: 90, step: 1, fmt: (v) => `${Math.round(v)}°`, on: cb.onView });
    view.addButton({ title: "Frame" }).on("click", () => cb.onFrame());

    // --- physics ---------------------------------------------------------------------
    const ph = pane.addFolder({ title: "Physics", expanded: false });
    const P = s.params, onP = () => cb.onParams();
    slider(ph, P, "temperature", "temperature", { to: (x) => 20 * x ** 3, from: (v) => Math.cbrt(v / 20) }, { fmt: (v) => v.toFixed(v < 1 ? 3 : 2), on: onP });
    slider(ph, P, "damping", "damping", logMap(0.1, 30), { fmt: (v) => v.toFixed(v < 1 ? 2 : 1), on: onP });
    slider(ph, P, "bend", "bending", lin, { max: 0.6, step: 0.01, on: onP });
    slider(ph, P, "align", "port align", lin, { step: 0.01, on: onP });
    slider(ph, P, "speed", "time scale", lin, { max: 4, step: 0.05, on: onP });
    slider(ph, P, "substeps", "substeps", lin, { min: 1, max: 32, step: 1, fmt: String, on: onP });
    slider(ph, P, "iterations", "iterations", lin, { min: 1, max: 6, step: 1, fmt: String, on: onP });
    // 0 is "avg": each body averages its corrections (see graph3d.md, "Bending, and momentum").
    slider(ph, P, "relax", "relaxation", lin, { step: 0.01, fmt: (v) => (v > 0 ? v.toFixed(2) : "avg"), on: onP });
    // Spacing between gates (physics.js SPACING): the push at contact, and
    // how far it reaches, in tiles.
    slider(ph, P, "repel", "spacing", { to: (x) => (x <= 0 ? 0 : 0.1 * 1000 ** x), from: (v) => (v <= 0 ? 0 : Math.log(v / 0.1) / Math.log(1000)) }, { fmt: (v) => (v > 0 ? v.toFixed(v < 10 ? 2 : 0) : "off"), on: onP });
    slider(ph, P, "repelRange", "spacing range", lin, { min: 1, max: 16, step: 0.5, on: onP });
    slider(ph, P, "restEase", "rest easing (s)", lin, { max: 10, step: 0.1, fmt: (v) => (v > 0 ? v.toFixed(1) : "off"), on: onP });
    ph.addBinding(P, "collide").on("change", changed(onP));

    // --- sizes: a slider sets a target; the view eases there --------------------------
    const sz = pane.addFolder({ title: "Sizes", expanded: false });
    const T = s.target;
    slider(sz, T, "gateScale", "gate scale", logMap(0.25, 4));
    slider(sz, T, "restScale", "segment length", logMap(0.25, 4));
    slider(sz, T, "tokenR", "token size", logMap(0.05, 2));
    slider(sz, T, "noodleR", "noodle width", logMap(0.03, 1));
    // Doublings a second.
    slider(sz, s.slew, "v", "resize speed", logMap(0.1, 8));
    // Activity sizes: busy gates and noodles swell, idle ones shrink.
    sz.addBinding(s.view, "activity", { label: "activity sizes" }).on("change", changed(cb.onView));
    slider(sz, s.view, "activityHot", "hot size", lin, { min: 1, max: 3, step: 0.05 });
    slider(sz, s.view, "activityCold", "cold size", lin, { min: 0.2, max: 1, step: 0.05 });
    slider(sz, s.view, "activityTau", "activity memory (s)", logMap(0.2, 20), { fmt: (v) => v.toFixed(1) });

    // --- rewriting (slice 2) -----------------------------------------------------------
    const rw = pane.addFolder({ title: "Rewriting", expanded: false });
    const R = s.rw, onR = () => cb.onRewrite();
    rw.addBinding(R, "parks", { label: "Parks (grow)" }).on("change", changed(onR));
    rw.addBinding(R, "shrink", { label: "shrink slack" }).on("change", changed(onR));
    slider(rw, R, "windowTicks", "window (ticks)", logMap(100, 50000), { fmt: (v) => String(Math.round(v)), round: true, on: onR });
    slider(rw, R, "shrinkWindows", "shrink after", lin, { min: 1, max: 20, step: 1, fmt: String, on: onR });
    slider(rw, R, "slackFrac", "slack below", lin, { min: 0.05, max: 0.95, step: 0.05, on: onR });
    // Runs that qualify queue up; this many a second leave the queue, in
    // random order -- a gradual tightening, never a wave.
    slider(rw, R, "shrinkRate", "shrinks / s", logMap(0.2, 500), { fmt: (v) => (v < 10 ? v.toFixed(1) : String(Math.round(v))), on: onR });
    rw.addBinding(R, "busy", { label: "grow when busy" }).on("change", changed(onR));
    slider(rw, R, "busyFrac", "busy above", lin, { min: 0.3, max: 1, step: 0.05, on: onR });
    rw.addBinding(R, "tension", { label: "grow when taut" }).on("change", changed(onR));
    slider(rw, R, "tensionAbove", "taut above", logMap(0.02, 2), { fmt: (v) => `${Math.round(v * 100)}%`, on: onR });
  }

  // The boards on offer: [{ text, value }], and the one chosen. Rebuilt
  // whole, since a list blade's options are fixed when it is made.
  setBoards(options, value) {
    this.boardList?.dispose();
    if (!options.length) { this.boardList = null; return; }
    this.boardList = this.boardHost.addBlade({ view: "list", label: "board", options, value, index: 0 });
    this.boardList.on("change", (ev) => this.cb.onBoard(ev.value));
  }

  setPlaying(on) { this.playBtn.title = on ? "Pause" : "Play"; }

  // The presets on offer, built-ins (`fixed`: Delete disabled) first;
  // `selected` is kept while it is still there.
  setPresets(names, selected = this.preset.saved, fixed = []) {
    this.presetBinding?.dispose();
    this.preset.saved = names.includes(selected) ? selected : (names[0] ?? "");
    const options = names.length ? Object.fromEntries(names.map(n => [n, n])) : { "(none yet)": "" };
    const at = this.presetFolder.children.indexOf(this.presetSaveBtn) + 1;
    this.presetBinding = this.presetFolder.addBinding(this.preset, "saved", { label: "saved", options, index: at });
    const sync = () => {
      for (const b of this.presetActions) b.disabled = !names.length;
      this.presetActions[2].disabled ||= fixed.includes(this.preset.saved);
    };
    this.presetBinding.on("change", sync);
    sync();
  }

  // After the settings were changed from outside (a load from storage).
  refresh() {
    this.refreshing = true;
    try { for (const r of this.refreshers) r(); this.pane.refresh(); } finally { this.refreshing = false; }
  }

  get expanded() { return this.pane.expanded; }
}

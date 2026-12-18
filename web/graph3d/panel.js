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

    // Explanations: a control's text is its label's hover tooltip, and a
    // line under it while "explain controls" (top of the pane) is ticked --
    // hidden by default; touch screens have no hover. The switch is kept
    // in localStorage, apart from presets: it is about the reader.
    const HELP_KEY = "gates.graph3d.explain.v1";
    this.ui = { explain: localStorage.getItem(HELP_KEY) === "1" };
    const showHelp = () => pane.element.classList.toggle("g3-explain", this.ui.explain);
    pane.addBinding(this.ui, "explain", { label: "explain controls" }).on("change", () => { localStorage.setItem(HELP_KEY, this.ui.explain ? "1" : "0"); showHelp(); });
    showHelp();
    const help = (b, text) => {
      if (!text) return b;
      const lab = b.element.querySelector(".tp-lblv_l");
      (lab || b.element).title = text;
      const d = document.createElement("div");
      d.className = "g3-help"; d.textContent = text;
      // Inside the control's own row, not after it: Tweakpane inserts each
      // new row by child index, which counted a sibling and put every
      // explanation at the folder's end, backwards.
      b.element.appendChild(d);
      return b;
    };
    this.help = help;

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
      b.sync = () => { proxy.v = m.from(obj[key]); b.refresh(); };
      this.refreshers.push(b.sync);
      return help(b, opts.help);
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
    slider(sim, s.sim, "rate", "ticks/s", logMap(1, 100000), { fmt: (v) => String(Math.round(v)), round: true,
      help: "Simulation ticks a second: how fast tokens move. The physics runs in real time whatever this is." });
    help(sim.addButton({ title: "Reset" }).on("click", () => cb.onReset()), "Tick 0, every token gone, seeds back on. Also puts every run back to its length on the board.");
    // The same switch as Rewriting's, here beside Reset: off, Reset for the
    // board's own lengths, run a while, then on to watch the noodles adapt.
    this.tensionToggles = [];
    const tensionToggle = (folder) => {
      const b = folder.addBinding(s.rw, "tension", { label: "tension rewrites" });
      b.on("change", () => {
        if (this.refreshing) return;
        this.refreshing = true;
        try { for (const o of this.tensionToggles) if (o !== b) o.refresh(); } finally { this.refreshing = false; }
        cb.onRewrite(); cb.onSave?.();
      });
      this.tensionToggles.push(b);
      return help(b, "Grow a noodle pulled tighter than 'taut above', shrink one slacker than 'slack below', a tile at a time -- ticking or paused: it follows the physics. Needs spacing (Physics) to push gates apart, or every noodle reads slack and shrinks to its floor. The same switch is in Rewriting.");
    };
    tensionToggle(sim);
    help(sim.addButton({ title: "Board layout" }).on("click", () => cb.onLayout()), "Put every gate and bead back where it sits on the 2D board.");
    help(sim.addButton({ title: "Scatter" }).on("click", () => cb.onScatter()), "Throw everything to random places and let the springs pull it back together.");

    // --- sound (audio3d.js): the editor's synth, hearing this tick ----------------------
    // The dials are the editor's own Audio folder, below (editorpanel.js).
    const au = pane.addFolder({ title: "Sound", expanded: false });
    au.addBinding(s.sound, "on", { label: "sound" }).on("change", (ev) => cb.onSound(ev.value));
    // How many runs sound, how many retunes.
    au.addBinding(s.sound, "info", { label: "", readonly: true, multiline: true, rows: 2 });

    // --- view ------------------------------------------------------------------------
    const view = pane.addFolder({ title: "View", expanded: false });
    help(view.addBinding(s.view, "stats", { label: "readout" }).on("change", changed(cb.onView)), "The text in the top left: counts, rates and what the rewriter last did.");
    help(view.addBinding(s.view, "ports").on("change", changed(cb.onView)), "Draw each gate's ports: blue in, red out.");
    help(view.addBinding(s.view, "rewriteDebug", { label: "rewrite debug" }).on("change", changed(cb.onView)),
      "Colour each noodle by what the rewriter makes of it, from the latest tension reading (taken while this is on, rewriting or not): green holding (between the set points); blue slack, waiting to shrink; orange taut, waiting to grow; purple slack but at a Parks floor; yellow slack but held long by its tokens (keep spare, max fill, or one past the new end); grey-violet slack at the shortest a run may be; red taut but at its reservation; white changing length now; dark grey not rewritable. The readout counts each.");
    help(view.addBinding(s.view, "snake", { label: "snake tokens" }).on("change", changed(cb.onView)), "Draw tokens as a swelling of the noodle rather than as balls on it.");
    slider(view, s.view, "bulge", "bulge length", logMap(0.2, 4), { fmt: fmt2, on: cb.onView,
      help: "Snake tokens: how far along the noodle a token's swelling reaches each way, in tiles. Tokens closer than this merge into one long lump." });
    slider(view, s.view, "tubeDetail", "tube detail", lin, { min: 1, max: 8, step: 1, fmt: String, on: cb.onView,
      help: "Pieces each tile of noodle is drawn in, along a smooth curve through the beads. 1 is straight segments; more is smoother bends and bulges, for more GPU time." });
    help(view.addBinding(s.view, "gateShape", { label: "gate shape", options: { box: 0, rounded: 1, oval: 2 } }).on("change", changed(cb.onView)),
      "How gates are drawn. Ovals are a little bigger than the box so every port sits inside them. Drawing only: collisions are unchanged.");
    slider(view, s.view, "roundness", "roundness", lin, { step: 0.01, on: cb.onView, help: "Rounded gates: how round the corners are, from a box (0) to fully rounded (1)." });
    // The editor's status colours, afterglow, truthiness and layer tints
    // (shared, read from its preferences); off, gates wear their type's
    // colour and noodles warm with activity.
    help(view.addBinding(s.view, "editorColours", { label: "editor colours" }).on("change", changed(cb.onView)), "The editor's status colours, afterglow, truthiness and layer tints. Off: gates wear their type's colour and noodles warm with activity.");
    help(view.addButton({ title: "Frame" }).on("click", () => cb.onFrame()), "Fit everything in view. A tap on a gate or noodle makes it the centre the camera orbits.");

    // --- lighting (render.js shade()) ---------------------------------------------------
    const li = pane.addFolder({ title: "Lighting", expanded: false });
    const V = s.view, onV = changed(cb.onView);
    const colour = (key, label, text) => help(li.addBinding(V, key, { label, view: "color" }).on("change", onV), text);
    colour("background", "background", "The colour behind everything; fog fades toward it.");
    colour("lightColour", "light colour", "The colour of the one directional light and its highlights.");
    slider(li, V, "lightStrength", "light strength", lin, { max: 2, step: 0.01, on: cb.onView, help: "How bright the directional light is." });
    // The light: its bearing round the vertical, and its height above the
    // horizon, in degrees.
    slider(li, V, "lightAz", "light angle", lin, { min: 0, max: 360, step: 1, fmt: (v) => `${Math.round(v)}°`, on: cb.onView, help: "Where the light comes from, round the vertical." });
    slider(li, V, "lightEl", "light height", lin, { min: -90, max: 90, step: 1, fmt: (v) => `${Math.round(v)}°`, on: cb.onView, help: "How high the light is above the horizon." });
    colour("sky", "sky", "Ambient light on surfaces facing up (the light's vertical): what shadowed sides show instead of black.");
    colour("ground", "ground", "Ambient light on surfaces facing down.");
    slider(li, V, "ambient", "ambient", lin, { max: 3, step: 0.01, on: cb.onView, help: "How strong the sky and ground light is." });
    slider(li, V, "gloss", "gloss", logMap(2, 400), { fmt: (v) => String(Math.round(v)), on: cb.onView, help: "How tight the highlight is: low is a broad sheen, high a small sharp spot." });
    slider(li, V, "highlight", "highlight", lin, { max: 1.5, step: 0.01, on: cb.onView, help: "How bright the highlight is." });
    slider(li, V, "rim", "rim", lin, { max: 1, step: 0.01, on: cb.onView, help: "A glow at silhouette edges, which separates shapes from the background." });
    slider(li, V, "fog", "fog", lin, { max: 1, step: 0.01, fmt: (v) => (v > 0 ? v.toFixed(2) : "off"), on: cb.onView,
      help: "Fade distant things toward the background, which shows depth in a tangle." });
    slider(li, V, "fogStart", "fog from", lin, { max: 4, step: 0.05, fmt: (v) => `${v.toFixed(2)}×`, on: cb.onView,
      help: "Where the fog starts, in multiples of the camera's distance to its orbit centre, so it looks the same at any zoom." });
    slider(li, V, "fogEnd", "fog to", lin, { min: 0.2, max: 10, step: 0.05, fmt: (v) => `${v.toFixed(2)}×`, on: cb.onView, help: "Where the fog is full, in the same multiples." });
    help(li.addBinding(V, "filmic", { label: "filmic" }).on("change", onV), "Light in linear colour and tone-map (ACES): richer highlights and softer falloff. Shifts colours a little from the 2D view's.");
    slider(li, V, "crowding", "crowding", lin, { max: 4, step: 0.05, fmt: (v) => (v > 0 ? v.toFixed(2) : "off"), on: cb.onView,
      help: "Cheap occlusion: things with much around them are darker, so a dense core reads dark and outer strands bright. One GPU pass a frame; off costs nothing." });
    slider(li, V, "crowdRadius", "crowding reach", logMap(0.5, 8), { fmt: (v) => v.toFixed(1), on: cb.onView, help: "How far, in tiles, crowding looks for neighbours." });

    // --- physics ---------------------------------------------------------------------
    const ph = pane.addFolder({ title: "Physics", expanded: false });
    const P = s.params, onP = () => cb.onParams();
    slider(ph, P, "temperature", "temperature", { to: (x) => 20 * x ** 3, from: (v) => Math.cbrt(v / 20) }, { fmt: (v) => v.toFixed(v < 1 ? 3 : 2), on: onP,
      help: "Random thermal kicks. Some keeps the tangle loose and exploring; a lot makes it boil." });
    slider(ph, P, "damping", "damping", logMap(0.1, 30), { fmt: (v) => v.toFixed(v < 1 ? 2 : 1), on: onP,
      help: "How fast motion dies away. High is syrupy and settles fast; low swings and overshoots." });
    slider(ph, P, "bend", "bending", lin, { max: 0.6, step: 0.01, on: onP, help: "How hard a noodle tries to be straight. 0 is a limp chain." });
    slider(ph, P, "align", "port align", lin, { step: 0.01, on: onP, help: "How hard a noodle leaves a port square to its face, rather than at any angle." });
    slider(ph, P, "speed", "time scale", lin, { max: 4, step: 0.05, on: onP, help: "Physics seconds per real second. Faster settles sooner, at some cost in stability." });
    slider(ph, P, "substeps", "substeps", lin, { min: 1, max: 32, step: 1, fmt: String, on: onP,
      help: "Solver steps per 1/60 s of physics, each the same length whatever the frame rate. More is stiffer and steadier, and costs GPU time in proportion. If the GPU cannot keep up, the physics runs slower (the readout shows how fast) rather than taking bigger steps." });
    slider(ph, P, "iterations", "iterations", lin, { min: 1, max: 6, step: 1, fmt: String, on: onP,
      help: "Constraint passes per substep. More holds lengths more exactly; substeps usually buy more for the same cost." });
    // 0 is "avg": each body averages its corrections (see graph3d.md, "Bending, and momentum").
    slider(ph, P, "relax", "relaxation", lin, { step: 0.01, fmt: (v) => (v > 0 ? v.toFixed(2) : "avg"), on: onP,
      help: "How much of each correction is applied per pass. Above 0 momentum is kept exactly; \"avg\" (0) is steadier in dense tangles but lets them drift." });
    // Spacing between gates (physics.js SPACING): the push at contact, and
    // how far it reaches, in tiles.
    slider(ph, P, "repel", "spacing", { to: (x) => (x <= 0 ? 0 : 0.1 * 1e4 ** x), from: (v) => (v <= 0 ? 0 : Math.log(v / 0.1) / Math.log(1e4)) }, { fmt: (v) => (v > 0 ? v.toFixed(v < 10 ? 2 : 0) : "off"), on: onP,
      help: "A soft push between gates, strongest when they touch, gone at the range. Gives the tangle volume as runs shrink and pull it together." });
    slider(ph, P, "repelRange", "spacing range", lin, { min: 1, max: 32, step: 0.5, on: onP,
      help: "How far the spacing push reaches, in tiles (times gate scale). Long ranges cost more: each gate looks at every gate within it." });
    slider(ph, P, "repelEvery", "spacing every", lin, { min: 1, max: 32, step: 1, fmt: (v) => `${Math.round(v)} substep${Math.round(v) === 1 ? "" : "s"}`, on: onP,
      help: "How often the spacing push is worked out, in substeps (8 a frame by default); it is applied every substep in between. The push is slow to change, so once a frame (8) looks the same as every substep (1) for an eighth of the cost; a very strong push may want it more often. Compare by watching for jitter in tight clumps." });
    slider(ph, P, "sizeExp", "size exponent", lin, { max: 4, step: 0.1, fmt: (v) => v.toFixed(1), on: onP,
      help: "How a gate's size sets its mass and its spacing push: both scale as size to this power, size being the side of its box times its activity size. 0 is the old physics: mass by footprint, every gate pushing alike. 3 is solid bodies: twice the size, eight times the mass and the push. Big busy gates then shove the rest apart and strain their noodles." });
    slider(ph, P, "restEase", "splice time (s)", lin, { max: 5, step: 0.05, fmt: (v) => (v > 0 ? v.toFixed(2) : "instant"), on: onP,
      help: "How long a rewrite takes to grow or shrink a noodle by a tile. The links it makes keep the pull they had, then ease to their own length, so nothing jerks. Instant snaps." });
    help(ph.addBinding(P, "collide").on("change", changed(onP)), "Beads and gates bump into each other instead of passing through.");

    // --- sizes: a slider sets a target; the view eases there --------------------------
    const sz = pane.addFolder({ title: "Sizes", expanded: false });
    const T = s.target;
    slider(sz, T, "gateScale", "gate scale", logMap(0.25, 4), { help: "The gates' size, with their ports and collision spheres." });
    slider(sz, T, "restScale", "segment length", logMap(0.25, 4), { help: "The rest length between beads: one tile at 1. Longer noodles, a bigger tangle." });
    slider(sz, T, "tokenR", "token size", logMap(0.05, 2), { help: "How big a token is drawn." });
    slider(sz, T, "noodleR", "noodle width", logMap(0.03, 1), { help: "How thick a noodle is drawn; beads collide at a little more than this." });
    // Doublings a second.
    slider(sz, s.slew, "v", "resize speed", logMap(0.1, 8), { help: "How fast the sizes above ease to a new setting, in doublings a second." });
    // Activity sizes: busy gates and noodles swell, idle ones shrink.
    help(sz.addBinding(s.view, "activity", { label: "activity sizes" }).on("change", changed(cb.onView)), "Busy gates and noodles swell, idle ones shrink. A gate's size is physical (it pushes neighbours); a noodle's is drawn only.");
    slider(sz, s.view, "activityHot", "hot size", lin, { min: 1, max: 3, step: 0.05, help: "Size factor of something acting right now." });
    slider(sz, s.view, "activityCold", "cold size", lin, { min: 0.2, max: 1, step: 0.05, help: "Size factor of something long idle." });
    slider(sz, s.view, "activityTau", "activity memory (s)", logMap(0.2, 20), { fmt: (v) => v.toFixed(1), help: "How long after acting something stays hot, in seconds at the current tick rate." });

    // --- rewriting (slice 2) -----------------------------------------------------------
    const rw = pane.addFolder({ title: "Rewriting", expanded: false });
    const R = s.rw, onR = () => cb.onRewrite();
    help(rw.addBinding(R, "parks", { label: "Parks (grow)" }).on("change", changed(onR)), "While ticking: when a loop of gates is stuck only because a run is full, grow the smallest full run (Parks' algorithm). Every full run of it is then never shrunk below its length.");
    slider(rw, R, "windowTicks", "window (ticks)", logMap(10, 50000), { fmt: (v) => String(Math.round(v)), round: true, on: onR,
      help: "Ticks Parks watches before deciding: a gate that has not fired within one counts as stuck. Also the span 'max fill' looks back over. At most one window closes a frame." });
    tensionToggle(rw);
    // The hold window: two set points that keep their order. Raising
    // `slack below` past `taut above` carries it up, and lowering `taut
    // above` below `slack below` carries that down.
    const pct = (v) => `${(v * 100).toFixed(1)}%`;
    const sync = (b) => { this.refreshing = true; try { b.sync(); } finally { this.refreshing = false; } };
    const tension = { min: -0.2, max: 1, step: 0.005, fmt: pct };
    const lowB = slider(rw, R, "tensionLow", "slack below", lin, { ...tension,
      on: () => { if (R.tensionLow > R.tensionHigh) { R.tensionHigh = R.tensionLow; sync(highB); } onR(); },
      help: "A noodle stretched less than this shrinks by a tile. Stretch is length over rest length, less 1: it measures the pull, so a slack noodle reads about 0 however much spare length it has. The readout shows the spread." });
    const highB = slider(rw, R, "tensionHigh", "taut above", lin, { ...tension,
      on: () => { if (R.tensionHigh < R.tensionLow) { R.tensionLow = R.tensionHigh; sync(lowB); } onR(); },
      help: "A noodle stretched more than this grows by a tile. Between the two it holds: drag both up, then 'slack below' down, to open a window where noodles stay put." });
    // Runs that qualify queue up; this many a second leave the queue, in
    // random order -- a gradual change, never a wave.
    slider(rw, R, "rate", "rewrites / s", logMap(0.2, 5000), { fmt: (v) => (v < 10 ? v.toFixed(1) : String(Math.round(v))), on: onR,
      help: "Noodles the tension rule wants changed queue up and are changed this many a second, in random order. The readout shows how many are queued." });
    slider(rw, R, "reads", "tension reads / s", logMap(0.5, 60), { fmt: (v) => v.toFixed(v < 10 ? 1 : 0), on: onR,
      help: "How often each noodle's tension is measured (on the GPU; one number a run comes back). A run changes at most once a reading, and only on one taken after its last splice ended: so one noodle changes at most about once every splice time + 1/this. Up to every frame." });
    slider(rw, R, "spare", "keep spare", lin, { min: 0, max: 32, step: 1, fmt: String, on: onR,
      help: "A shrink must leave room for the tokens the run holds now plus this many, so a run full of seeds never shrinks, ticking or not. 1: an empty run shrinks to a single tile." });
    slider(rw, R, "maxFill", "max fill", lin, { min: 0.1, max: 1, step: 0.05, fmt: (v) => (v >= 1 ? "off" : `${Math.round(v * 100)}%`), on: onR,
      help: "While ticking, a shrink may not leave a run fuller than this, counting the most it held over the last window or two -- so it is not shrunk into a deadlock that Parks then has to undo. Off: only keep spare limits it." });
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

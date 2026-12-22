// The Tweakpane panel in the board's top-right corner: everything niche
// enough not to earn a button -- saves, view toggles, debug -- plus the Status
// folder a Hand tap opens.
//
// Like ui.js it only requests: every change goes out through a callback and
// main.js applies it to the board.

import { Pane } from "./vendor/tweakpane-4.0.5.min.js";
import { TUNE_DEFAULTS, TUNE_SPEC } from "./tune.js";
import { AUDIO_DEFAULTS, AUDIO_SPEC } from "./audio-params.js";
import { VIDEO_SPEC, CAMERA_SPEC, SCRIPT_SPEC, VIDEO_FPS, cleanVideo, frameCount } from "./video-params.js";
import { persistEnabled } from "./persist.js";
import { DIE_DEFAULTS, DIE_SPEC, cleanDie } from "./dieparams.js";
import { LIGHT_DEFAULTS, LIGHT_SPEC, cleanLight, fromOldLight } from "./lightparams.js";

const PANE_KEY = "gates.web.pane.v1";
const DIR_NAMES = ["+X east", "+Y north", "-X west", "-Y south"];

// View > look: the shipped values, and the panel's dials in order.
// motionBlur: samples per render (mblur.js); 1 is off.
export const LOOK_DEFAULTS = { bg: "#1f1f24", corner: 0, chevronAlpha: 1, bloom: 0, bloomCutoff: 0.7, bloomRadius: 5, motionBlur: 1 };
const LOOK_SPEC = [
  ["bg", "background", { view: "color" }],
  ["corner", "corner radius", { min: 0, max: 0.5, step: 0.01 }],
  ["chevronAlpha", "chevron opacity", { min: 0, max: 1, step: 0.01 }],
  ["bloom", "bloom intensity", { min: 0, max: 4, step: 0.01 }],
  ["bloomCutoff", "bloom cutoff", { min: 0, max: 1, step: 0.01 }],
  ["bloomRadius", "bloom radius", { min: 1, max: 8, step: 0.05 }],
  ["motionBlur", "motion blur", { min: 1, max: 64, step: 1 }],
];

// The status colours' shipped values (View > status colours), as hex so
// Tweakpane's picker -- a saturation/value square and a hue strip -- edits
// them directly. main.js reads the live ones; a stored key this build does
// not know is ignored.
export const STATUS_COLOUR_DEFAULTS = {
  gateRunning: "#45a854", gateStarved: "#c7423d", gateBlocked: "#dbb82e",
  beltMoving: "#50a05c", beltEmpty: "#b04842", beltStalled: "#d6b43a",
  // View > truthiness colours: what a falsy fire or push glows instead.
  gateRunningF: "#4a7fd4", beltMovingF: "#4f86c9",
};
// View > layer status. layerHue: status colours take each layer's hue
// (keeping their own saturation and value), by the layer's tint amount.
// layerLabelFade: seconds (sim time) a layer label takes to fade after
// anything on its layer last acted, 0 off; layerLabelBelt fades it from
// belt moving to belt empty (in the layer's hue) instead of to invisible;
// layerLabelMin is the least a fading label shows; layerLabelBox the
// opacity of the box behind every layer label; layerSoloMin, while some
// layer is inactive, the least value (HSV) of an active layer's status
// colours, 0 off.
export const LAYER_STATUS_DEFAULTS = { layerHue: false, layerLabelFade: 0, layerLabelBelt: false, layerLabelMin: 0, layerLabelBox: 0.82, layerSoloMin: 0 };
const LAYER_STATUS_SPEC = [
  ["layerHue", "layer override", {}],
  ["layerLabelFade", "label status fade (s)", { min: 0, max: 10, step: 0.05 }],
  ["layerLabelBelt", "fade to belt colours", {}],
  ["layerLabelMin", "label min visibility", { min: 0, max: 1, step: 0.01 }],
  ["layerLabelBox", "label box opacity", { min: 0, max: 1, step: 0.01 }],
  ["layerSoloMin", "min brightness on solo", { min: 0, max: 1, step: 0.01 }],
];
const STATUS_COLOUR_LABELS = [
  ["gateRunning", "gate running"], ["gateStarved", "gate starved"], ["gateBlocked", "gate blocked"],
  ["beltMoving", "belt moving"], ["beltEmpty", "belt empty"], ["beltStalled", "belt stalled"],
  ["gateRunningF", "gate running (falsy)"], ["beltMovingF", "belt moving (falsy)"],
];

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PANE_KEY) || "null") || {}; } catch { return {}; }
}
function savePrefs(p) {
  if (!persistEnabled()) return;
  try { localStorage.setItem(PANE_KEY, JSON.stringify(p)); } catch { /* not persisted */ }
}

// The presentation draft as the panel stores it: text boxes for the rates
// (blank or 0: unused), the schedule's dials, and the captured cameras and
// detail view (plain data, or null).
export const PRESENT_DEFAULTS = {
  name: "presentation", rate: "30", rate1: "", rate2: "", rate3: "", rate4: "",
  ticks: 0, lerpStart: 0, lerpEnd: 1, fadeIn: 0.25, fadeOut: 0.25,
  startCamera: null, endCamera: null, standard: null, detail: null,
};
function cleanPresent(p) {
  const out = { ...PRESENT_DEFAULTS };
  if (!p || typeof p !== "object") return out;
  for (const k of Object.keys(PRESENT_DEFAULTS)) {
    const def = PRESENT_DEFAULTS[k], v = p[k];
    if (def === null) { if (v && typeof v === "object") out[k] = v; }
    else if (typeof v === typeof def && (typeof v !== "number" || Number.isFinite(v))) out[k] = v;
  }
  return out;
}

export class Panel {
  constructor(host, cb) {
    this.cb = cb;
    // A first visit: nothing stored yet. main.js gives it the Base view.
    this.fresh = persistEnabled() && (() => { try { return localStorage.getItem(PANE_KEY) === null; } catch { return false; } })();
    this.prefs = { expanded: false, view: {}, ...loadPrefs() };
    this.pane = new Pane({ container: host, title: "Gates", expanded: !!this.prefs.expanded });
    // A folder's fold bubbles up to the pane: only the pane's own counts.
    this.paneOpen = !!this.prefs.expanded;
    this.pane.on("fold", (ev) => {
      if (ev.target && ev.target !== this.pane) return;
      this.paneOpen = ev.expanded;
      this.prefs.expanded = ev.expanded; savePrefs(this.prefs);
      cb.onPaneFold?.();
    });

    // Status first, so an inspected entity is the top of the panel.
    this.status = this.pane.addFolder({ title: "Status", expanded: true });
    this.status.hidden = true;
    this.statusRow = -1;

    const board = this.pane.addFolder({ title: "Board", expanded: false });
    this.saveState = { save: "" };
    this.saveFolder = board;
    this.saveBinding = null;
    board.addButton({ title: "Open .npz…" }).on("click", () => cb.onOpenFile());
    board.addButton({ title: "Fit board" }).on("click", () => cb.onFit());
    // Graph3D (graph3d.md): this board as a tangle of springs, in a new tab.
    board.addButton({ title: "Open in 3D view" }).on("click", () => cb.onOpen3D?.());
    // The same on the desktop viewer, a program on this computer (viewerlink.js).
    board.addButton({ title: "Send to 3D viewer" }).on("click", () => cb.onSendToViewer?.());

    // Browser saves: the board as it stands, kept in this browser under a
    // name. The list below picks one to load, download as an .npz, or
    // delete; picking alone does nothing, so choosing what to export never
    // replaces the board in front of you.
    board.addBlade({ view: "separator" });
    this.local = { name: "", saved: "" };
    this.nameBinding = board.addBinding(this.local, "name", { label: "name" });
    this.localSaveBtn = board.addButton({ title: "Save to browser" });
    this.localSaveBtn.on("click", () => cb.onSaveLocal(this.local.name.trim()));
    this.localBinding = null;
    this.localActions = [
      board.addButton({ title: "Load saved" }).on("click", () => this.local.saved && cb.onLoadLocal(this.local.saved)),
      board.addButton({ title: "Export .npz" }).on("click", () => this.local.saved && cb.onExportLocal(this.local.saved)),
      board.addButton({ title: "Delete saved" }).on("click", () => this.local.saved && cb.onDeleteLocal(this.local.saved)),
    ];
    // What the site stores (every save, the presets, the preferences)
    // against the browser's quota, and whether the browser has promised to
    // keep it (saves.js requestPersist()).
    this.storageText = { text: "" };
    this.storageBinding = board.addBinding(this.storageText, "text", { label: "storage", readonly: true });

    this.view = { grid: false, ports: true, labels: true, seedTint: true, notes: true, momentum: true, items: true, belts: true, gates: true, gateStatus: true, sources: true, beltStatus: true, beltActive: true, statusGlow: 15, statusGlowTime: false, statusGlowS: 0.5, statusSluggish: 0, fps: false, itemText: true, pixelAlpha: 0, pixelMax: 64, pixelTextBg: true, layers: false, layersMenu: true, keysStatus: false, simpleView: false, truthiness: false, ...LAYER_STATUS_DEFAULTS, ...LOOK_DEFAULTS, ...DIE_DEFAULTS, ...LIGHT_DEFAULTS, ...fromOldLight(this.prefs.view) };
    if (!/^#[0-9a-f]{6}$/i.test(this.view.bg)) this.view.bg = LOOK_DEFAULTS.bg;
    Object.assign(this.view, cleanDie(this.view), cleanLight(this.view));
    const view = this.pane.addFolder({ title: "View", expanded: false });
    this.viewBindings = [];
    const pushView = () => {
      if (this.applyingView) return;
      this.prefs.view = { ...this.view };
      savePrefs(this.prefs);
      cb.onView({ ...this.view });
    };
    // Rarely changed, so they live in Dev > View instead (added there, below,
    // in this order). Same keys and the same handler: only where they show.
    const DEV_VIEW = new Set(["grid", "ports", "labels", "momentum", "beltActive", "pixelMax", "keysStatus"]);
    const devView = [];
    for (const [key, label] of [["grid", "grid lines"], ["ports", "ports"], ["labels", "source values"], ["seedTint", "seed tint"], ["notes", "labels (notes)"], ["momentum", "pan momentum"], ["items", "items"], ["itemText", "item numbers"], ["belts", "belts"], ["gates", "gates"], ["gateStatus", "gate status colours"], ["beltStatus", "belt status colours"], ["beltActive", "stalled but moving: green"], ["truthiness", "truthiness colours"], ["sources", "sources"], ["fps", "fps counter"], ["layers", "layers"], ["layersMenu", "layers menu"], ["simpleView", "simple view"], ["keysStatus", "keys obey status colours"]]) {
      if (DEV_VIEW.has(key)) { devView.push([key, label, {}]); continue; }
      this.viewBindings.push(view.addBinding(this.view, key, { label }).on("change", pushView));
    }
    // The pixel overlay (pixel.js): how opaque the Pixels' screen is (0 is
    // off, and a Pixel's fire then records nothing), and the largest square
    // a Pixel's Z may ask for, in cells each side of its centre (64 by
    // default: in practice a Pixel's own Z picks the size).
    for (const [key, label, opts] of [["pixelAlpha", "pixel overlay", { min: 0, max: 1, step: 0.01 }],
                                      ["pixelMax", "pixel max size", { min: 1, max: 64, step: 1 }]]) {
      if (DEV_VIEW.has(key)) { devView.push([key, label, opts]); continue; }
      this.viewBindings.push(view.addBinding(this.view, key, { label, ...opts }).on("change", pushView));
    }
    // A character pixel (V above 1) over a black square, or over the board.
    this.viewBindings.push(view.addBinding(this.view, "pixelTextBg", { label: "pixel text on black" }).on("change", () => {
      if (this.applyingView) return;
      this.prefs.view = { ...this.view };
      savePrefs(this.prefs);
      cb.onView({ ...this.view });
    }));

    // View > presets (viewpresets.js): the whole view -- View, status
    // colours, Dev dials, layers -- under a name, in this browser and as
    // .json files. Loading one sets the view in front of the player, so
    // "load preset, then Presentation > Set standard view" makes it that.
    const vpre = view.addFolder({ title: "presets", expanded: false });
    this.viewPresetFolder = vpre;
    this.viewPreset = { name: "", saved: "" };
    vpre.addBinding(this.viewPreset, "name", { label: "name" });
    this.viewPresetSaveBtn = vpre.addButton({ title: "Save current view as preset" });
    this.viewPresetSaveBtn.on("click", () => cb.onSaveViewPreset?.(this.viewPreset.name.trim()));
    this.viewPresetBinding = null;
    this.viewPresetActions = [
      vpre.addButton({ title: "Load preset" }).on("click", () => this.viewPreset.saved && cb.onLoadViewPreset?.(this.viewPreset.saved)),
      vpre.addButton({ title: "Export preset .json" }).on("click", () => this.viewPreset.saved && cb.onExportViewPreset?.(this.viewPreset.saved)),
      vpre.addButton({ title: "Delete preset" }).on("click", () => this.viewPreset.saved && cb.onDeleteViewPreset?.(this.viewPreset.saved)),
    ];
    vpre.addButton({ title: "Import preset .json…" }).on("click", () => cb.onImportViewPreset?.());

    // View > look: the board's colour, rounded machine corners, chevron
    // opacity, and the bloom (bloom.js). Per player, with the panel's
    // preferences, and in a presentation's views like the rest of View.
    const look = view.addFolder({ title: "look", expanded: false });
    for (const [key, label, opts] of LOOK_SPEC) {
      this.viewBindings.push(look.addBinding(this.view, key, { label, ...opts }).on("change", () => {
        if (this.applyingView) return;
        this.prefs.view = { ...this.view };
        savePrefs(this.prefs);
        cb.onView({ ...this.view });
      }));
    }
    look.addButton({ title: "Reset look" }).on("click", () => this.applyView({ view: { ...LOOK_DEFAULTS } }));

    // View > light (lightparams.js, lightboard.js): the board in the dark,
    // lit by its machines and items. Loaded only once it is on. View keys,
    // like the die shot's.
    const light = view.addFolder({ title: "light", expanded: false });
    let lightF = light;
    for (const [key, label, opts] of LIGHT_SPEC) {
      if (key === "---") { lightF = light.addFolder({ title: label, expanded: false }); continue; }
      this.viewBindings.push(lightF.addBinding(this.view, key, { label, ...opts }).on("change", pushView));
    }
    // The last folder is the resolution's: what it comes to, on screen.
    this.lightText = { text: "" };
    this.lightInfo = lightF.addBinding(this.lightText, "text", { label: "on screen", readonly: true, interval: 0 });
    light.addButton({ title: "Reset light" }).on("click", () => {
      if (!confirm("Reset every light setting to its default?")) return;
      this.applyView({ view: { ...LIGHT_DEFAULTS, lightOn: this.view.lightOn } });
    });

    // View > die shot (dieparams.js, dieshot.js): the board as a photograph
    // of a silicon die. The renderer is loaded only once the mode is on;
    // the dials are View keys like the rest, so they ride presets and
    // presentations. Sub-folders from DIE_SPEC's "---" rows.
    const die = view.addFolder({ title: "die shot", expanded: false });
    let dieF = die;
    for (const [key, label, opts] of DIE_SPEC) {
      if (key === "---") { dieF = die.addFolder({ title: label, expanded: false }); continue; }
      this.viewBindings.push(dieF.addBinding(this.view, key, { label, ...opts }).on("change", pushView));
      if (key === "dieShot") {
        die.addButton({ title: "Export PNG" }).on("click", () => cb.onDieExport?.());
        // Presets (diepresets.js): every dial under a name, the processes
        // built in. Like audio and view presets, the panel only requests.
        const dpre = die.addFolder({ title: "presets", expanded: false });
        this.diePresetFolder = dpre;
        this.diePreset = { name: "", saved: "" };
        dpre.addBinding(this.diePreset, "name", { label: "name" });
        this.diePresetSaveBtn = dpre.addButton({ title: "Save current die shot as preset" });
        this.diePresetSaveBtn.on("click", () => cb.onSaveDiePreset?.(this.diePreset.name.trim()));
        this.diePresetBinding = null;
        this.diePresetActions = [
          dpre.addButton({ title: "Load preset" }).on("click", () => this.diePreset.saved && cb.onLoadDiePreset?.(this.diePreset.saved)),
          dpre.addButton({ title: "Export preset .json" }).on("click", () => this.diePreset.saved && cb.onExportDiePreset?.(this.diePreset.saved)),
          dpre.addButton({ title: "Delete preset" }).on("click", () => this.diePreset.saved && cb.onDeleteDiePreset?.(this.diePreset.saved)),
        ];
        dpre.addButton({ title: "Import preset .json…" }).on("click", () => cb.onImportDiePreset?.());
      }
    }
    die.addButton({ title: "Reset die shot" }).on("click", () => {
      if (!confirm("Reset every die shot setting to its default?")) return;
      this.applyView({ view: { ...DIE_DEFAULTS, dieShot: this.view.dieShot } });
    });

    // View > layer status (main.js layerView(), layerLabelLook()): status
    // colours in each layer's hue, and layer labels that light up while
    // their layer is busy. View keys, so they ride presets and
    // presentations with the rest.
    const lstat = view.addFolder({ title: "layer status", expanded: false });
    for (const [key, label, opts] of LAYER_STATUS_SPEC) {
      this.viewBindings.push(lstat.addBinding(this.view, key, { label, ...opts }).on("change", () => {
        if (this.applyingView) return;
        this.prefs.view = { ...this.view };
        savePrefs(this.prefs);
        cb.onView({ ...this.view });
      }));
    }

    // The status colours, each with a picker. Persisted with the panel.
    const known = Object.keys(STATUS_COLOUR_DEFAULTS);
    const stored = Object.fromEntries(Object.entries(this.prefs.colours || {}).filter(([k, v]) => known.includes(k) && /^#[0-9a-f]{6}$/i.test(v)));
    this.colours = { ...STATUS_COLOUR_DEFAULTS, ...stored };
    const colours = view.addFolder({ title: "status colours", expanded: false });
    // The afterglow (main.js gateStatus()): how long a machine or run takes
    // to cool back to its resting colour after it last acted (0 is none) --
    // in ticks, so a busy board is as bright at any rate, or with "afterglow
    // by time" in seconds, so it fades at the same pace at any rate -- and
    // glow sluggishness, which stretches a long run's glow and shortens a
    // short one's, by (length / 10)^s. View, not colours: they ride
    // presentations' views with the rest. Only the dial in use shows.
    const glowDials = {};
    const syncGlow = () => {
      glowDials.statusGlow.hidden = !!this.view.statusGlowTime;
      glowDials.statusGlowS.hidden = !this.view.statusGlowTime;
    };
    for (const [key, label, opts] of [["statusGlowTime", "afterglow by time", {}],
                                      ["statusGlow", "afterglow (ticks)", { min: 0, max: 250, step: 1 }],
                                      ["statusGlowS", "afterglow (s)", { min: 0, max: 5, step: 0.05 }],
                                      ["statusSluggish", "glow sluggishness", { min: -2, max: 2, step: 0.05 }]]) {
      const b = glowDials[key] = colours.addBinding(this.view, key, { label, ...opts }).on("change", () => {
        if (key === "statusGlowTime") syncGlow();
        if (this.applyingView) return;
        this.prefs.view = { ...this.view };
        savePrefs(this.prefs);
        cb.onView({ ...this.view });
      });
      this.viewBindings.push(b);
    }
    syncGlow();
    const pushColours = () => {
      if (this.applyingView) return;
      this.prefs.colours = { ...this.colours };
      savePrefs(this.prefs);
      cb.onColours({ ...this.colours });
    };
    const colourBindings = this.colourBindings = STATUS_COLOUR_LABELS.map(([key, label]) =>
      colours.addBinding(this.colours, key, { label, view: "color" }).on("change", pushColours));
    colours.addButton({ title: "Reset colours" }).on("click", () => {
      if (!confirm("Reset all six status colours to their defaults?")) return;
      Object.assign(this.colours, STATUS_COLOUR_DEFAULTS);
      for (const b of colourBindings) b.refresh();
      pushColours();
    });

    // Audio: sound from the ticks (audio.js). The switch is off at every
    // launch -- a browser only starts audio from a tap -- and is not
    // persisted; the dials are. Turning it on is the only thing that loads
    // any audio code.
    this.audio = { ...AUDIO_DEFAULTS };
    for (let [k, v] of Object.entries(this.prefs.audio || {})) {
      // Steady loudness was a switch before it was a dial (cleanDials()).
      if (k === "gateSteady" && typeof v === "boolean") v = v ? 1 : 0;
      if (k in AUDIO_DEFAULTS && typeof v === typeof AUDIO_DEFAULTS[k]) this.audio[k] = v;
    }
    this.audioMeter = { text: "off" };
    const audio = this.pane.addFolder({ title: "Audio", expanded: false });
    // Open (in an expanded pane), the board shows camera-aware audio's box.
    this.audioOpen = false;
    audio.on("fold", (ev) => { if (ev.target && ev.target !== audio) return; this.audioOpen = ev.expanded; cb.onAudioOpen?.(); });
    audio.addBinding(this.audioMeter, "text", { label: "meter", readonly: true, multiline: true, rows: 5, interval: 250 });
    const pushAudio = () => {
      this.prefs.audio = { ...this.audio };
      savePrefs(this.prefs);
      // A refresh from applyAudio() fires change too (Tweakpane re-snaps
      // to the step): a load, not the player, so not reported.
      if (this.advFolder) this.advFolder.hidden = !this.audio.advAudio;
      if (!this.applyingAudio) cb.onAudio({ ...this.audio });
    };
    const audioBindings = this.audioBindings = [];
    // Rarely changed: shown in Dev > Audio > <their group> instead.
    const DEV_AUDIO = new Set(["beltTrack", "trackRef"]);
    const devAudio = [];   // [group title, key, label, opts]
    let agroup = audio, agroupTitle = "";
    for (const [key, label, opts] of AUDIO_SPEC) {
      if (DEV_AUDIO.has(key)) { devAudio.push([agroupTitle, key, label, opts]); continue; }
      if (key === "---") {
        agroupTitle = label;
        agroup = audio.addFolder({ title: label, expanded: false });
        // Audio > advanced shows only while its switch is on.
        if (label === "microphone") this.micFolder = agroup;
        if (opts?.adv) { this.advFolder = agroup; agroup.hidden = !this.audio.advAudio; }
        continue;
      }
      audioBindings.push(agroup.addBinding(this.audio, key, { label, ...(opts || {}) }).on("change", pushAudio));
    }
    // The microphone's pin: the next tap on the board holds it there, rather
    // than at the pointer.
    this.micPinBtn = this.micFolder.addButton({ title: "Pin microphone" });
    this.micPinBtn.on("click", () => cb.onMicPin?.());
    // The sound selection: the selected entities are the only ones heard
    // (nothing selected: everything). Kept after deselecting; reset by any
    // change to the board (main.js).
    this.audioSelBtn = audio.addButton({ title: "Set audio selection" });
    this.audioSelBtn.on("click", () => cb.onAudioSelection());
    // Or a region: the next drag on the board draws a box, and whatever
    // touches it sounds, as it is built and rebuilt.
    this.audioRegionBtn = audio.addButton({ title: "Set audio region" });
    this.audioRegionBtn.on("click", () => cb.onAudioRegion());
    audio.addButton({ title: "Customize scale…" }).on("click", () => cb.onScale());
    audio.addButton({ title: "Bake audio…" }).on("click", () => cb.onBake());
    audio.addButton({ title: "Reset audio dials" }).on("click", () => {
      Object.assign(this.audio, AUDIO_DEFAULTS);
      for (const b of audioBindings) b.refresh();
      pushAudio();
    });

    // Presets (audiopresets.js): the dials under a name, kept in this
    // browser and as .json files, to carry a sound from one save to
    // another. The panel only requests; main.js reads and writes them.
    const pre = audio.addFolder({ title: "presets", expanded: false });
    this.presetFolder = pre;
    this.preset = { name: "", saved: "" };
    pre.addBinding(this.preset, "name", { label: "name" });
    this.presetSaveBtn = pre.addButton({ title: "Save preset" });
    this.presetSaveBtn.on("click", () => cb.onSavePreset?.(this.preset.name.trim()));
    this.presetBinding = null;
    this.presetActions = [
      pre.addButton({ title: "Load preset" }).on("click", () => this.preset.saved && cb.onLoadPreset?.(this.preset.saved)),
      pre.addButton({ title: "Export preset .json" }).on("click", () => this.preset.saved && cb.onExportPreset?.(this.preset.saved)),
      pre.addButton({ title: "Delete preset" }).on("click", () => this.preset.saved && cb.onDeletePreset?.(this.preset.saved)),
    ];
    pre.addButton({ title: "Import preset .json…" }).on("click", () => cb.onImportPreset?.());

    // Video: render a stretch of the simulation offline into an MP4
    // (video.js; main.js runs it). After Fluoddity's Recording tab. The
    // settings persist with the panel; the end camera is per session.
    this.video = cleanVideo(this.prefs.video);
    const vid = this.pane.addFolder({ title: "Video", expanded: false });
    // Open, the board shows the frame the video will cover.
    vid.on("fold", (ev) => { if (ev.target && ev.target !== vid) return; cb.onVideoOpen(ev.expanded); });
    const pushVideo = () => {
      this.prefs.video = { ...this.video };
      savePrefs(this.prefs);
      this.updateVideoText();
      cb.onVideo({ ...this.video });
    };
    this.videoBindings = [];
    for (const [key, label, opts] of VIDEO_SPEC) {
      this.videoBindings.push(vid.addBinding(this.video, key, { label, ...opts }).on("change", pushVideo));
    }
    const camF = vid.addFolder({ title: "camera", expanded: false });
    this.endCamBtn = camF.addButton({ title: "Select end camera state" });
    this.endCamBtn.on("click", () => cb.onVideoEndCamera(true));
    camF.addButton({ title: "Unset end camera" }).on("click", () => cb.onVideoEndCamera(false));
    for (const [key, label, opts] of CAMERA_SPEC) {
      this.videoBindings.push(camF.addBinding(this.video, key, { label, ...opts }).on("change", pushVideo));
    }
    // Video > script (script.js; main.js "interaction scripts"): record
    // what the player does from a Reset, then a video -- its preview, and a
    // presentation -- follows it.
    const scF = vid.addFolder({ title: "script", expanded: false });
    this.scriptRecBtn = scF.addButton({ title: "Record script" });
    this.scriptRecBtn.on("click", () => cb.onScriptRecord?.());
    scF.addButton({ title: "Clear script" }).on("click", () => cb.onScriptClear?.());
    for (const [key, label, opts] of SCRIPT_SPEC) {
      if (opts.curve) this.videoBindings.push(this.curvedBinding(scF, this.video, key, label, opts.curve, pushVideo));
      else this.videoBindings.push(scF.addBinding(this.video, key, { label, ...opts }).on("change", pushVideo));
    }
    scF.addButton({ title: "Set duration to script length" }).on("click", () => cb.onScriptDuration?.());
    this.scriptText = { text: "no script" };
    scF.addBinding(this.scriptText, "text", { label: "", readonly: true, multiline: true, rows: 2, interval: 250 });
    this.videoText = { text: "" };
    this.videoStatus = "";
    vid.addBinding(this.videoText, "text", { label: "", readonly: true, multiline: true, rows: 2, interval: 250 });
    this.recordBtn = vid.addButton({ title: "Begin recording" });
    this.recordBtn.on("click", () => cb.onVideoRecord());
    this.updateVideoText();

    // Presentation: what a `#b=<name>` page shows (present.js). The draft --
    // the dials and the captured cameras and detail view -- persists with the
    // panel; Export bundles it with the board as it stands (main.js).
    this.present = cleanPresent(this.prefs.present);
    const pres = this.pane.addFolder({ title: "Presentation", expanded: false });
    const pushPresent = () => { this.prefs.present = { ...this.present }; savePrefs(this.prefs); this.updatePresentText(); };
    this.presentBindings = [];
    const pb = (folder, key, opts) => this.presentBindings.push(folder.addBinding(this.present, key, opts).on("change", pushPresent));
    pb(pres, "name", { label: "name" });
    pb(pres, "rate", { label: "start rate" });
    for (let i = 1; i <= 4; i++) pb(pres, `rate${i}`, { label: `rate ${i}` });
    const pcam = pres.addFolder({ title: "camera", expanded: false });
    pcam.addButton({ title: "Set start camera" }).on("click", () => cb.onPresent("start"));
    pcam.addButton({ title: "Set end camera" }).on("click", () => cb.onPresent("end"));
    pcam.addButton({ title: "Clear end camera" }).on("click", () => cb.onPresent("clearEnd"));
    pb(pcam, "ticks", { label: "ticks", min: 0, max: 1000000, step: 1 });
    for (const [key, label, opts] of CAMERA_SPEC) pb(pcam, key, { label, ...opts });
    // The two views the "i" button cycles. Set captures the view in front of
    // the player (View, status colours, Dev dials, layers); Load puts a
    // captured one back in front of the player, to change and Set again.
    // With no standard view set, Export and Preview take the live view.
    const pviews = pres.addFolder({ title: "views", expanded: true });
    pviews.addButton({ title: "Set standard view" }).on("click", () => cb.onPresent("standard"));
    this.loadStandardBtn = pviews.addButton({ title: "Load standard view" }).on("click", () => cb.onPresent("loadStandard"));
    this.clearStandardBtn = pviews.addButton({ title: "Clear standard view" }).on("click", () => cb.onPresent("clearStandard"));
    pviews.addButton({ title: "Set detail view" }).on("click", () => cb.onPresent("detail"));
    this.loadDetailBtn = pviews.addButton({ title: "Load detail view" }).on("click", () => cb.onPresent("loadDetail"));
    this.clearDetailBtn = pviews.addButton({ title: "Clear detail view" }).on("click", () => cb.onPresent("clearDetail"));

    this.presentText = { text: "" };
    pres.addBinding(this.presentText, "text", { label: "", readonly: true, multiline: true, rows: 3, interval: 250 });
    // The presentation these settings describe, on this board, in this page;
    // the hammer (or Esc) comes back with nothing lost (main.js enterPreview()).
    pres.addButton({ title: "Preview presentation" }).on("click", () => cb.onPresent("preview"));
    pres.addButton({ title: "Export presentation (.zip)" }).on("click", () => cb.onPresent("export"));
    this.updatePresentText();

    // The Hack assembler: a full-screen editor (assembler.js). Its programs
    // reach the board only through indexing's Hack… table.
    const asm = this.pane.addFolder({ title: "Assembler", expanded: false });
    asm.addButton({ title: "Open Hack editor" }).on("click", () => cb.onAssembler?.());

    // The compiler (compiler/editor.js): C-like source in, a stamp of
    // machines and belts out, into the paste history.
    const cc = this.pane.addFolder({ title: "Compiler", expanded: false });
    cc.addButton({ title: "Open compiler" }).on("click", () => cb.onCompiler?.());

    // Dev: the tuned-by-eye numbers and the force-build switch. Persisted
    // with the rest of the panel's preferences.
    this.dev = { ...TUNE_DEFAULTS, ...(this.prefs.dev || {}) };
    const dev = this.pane.addFolder({ title: "Dev", expanded: false });
    const pushDev = () => {
      if (this.applyingView) return;
      this.prefs.dev = { ...this.dev };
      savePrefs(this.prefs);
      cb.onTune({ ...this.dev });
    };
    const devBindings = this.devBindings = [];
    // A "---" entry is a divider with a heading.
    let group = dev;
    for (const [key, label, opts] of TUNE_SPEC) {
      if (key === "---") {
        dev.addBlade({ view: "separator" });
        group = dev.addFolder({ title: label, expanded: false });
        continue;
      }
      devBindings.push(group.addBinding(this.dev, key, { label, ...(opts || {}) }).on("change", pushDev));
    }
    // Controls moved here from other folders, kept under those folders'
    // names. They are still View / Audio settings (presets, presentation
    // views, Reset audio dials and saves treat them so); only the place
    // they show is Dev's. Reset dials leaves them alone.
    dev.addBlade({ view: "separator" });
    const dview = dev.addFolder({ title: "View", expanded: false });
    for (const [key, label, opts] of devView) {
      this.viewBindings.push(dview.addBinding(this.view, key, { label, ...opts }).on("change", pushView));
    }
    const daudio = dev.addFolder({ title: "Audio", expanded: false });
    const dgroups = {};
    for (const [title, key, label, opts] of devAudio) {
      const g = title ? (dgroups[title] ||= daudio.addFolder({ title, expanded: false })) : daudio;
      audioBindings.push(g.addBinding(this.audio, key, { label, ...(opts || {}) }).on("change", pushAudio));
    }
    dev.addButton({ title: "Reset dials" }).on("click", () => {
      Object.assign(this.dev, TUNE_DEFAULTS);
      for (const b of devBindings) b.refresh();
      pushDev();
    });

    const dbg = this.pane.addFolder({ title: "Debug", expanded: false });
    dbg.addButton({ title: "Clear stamps" }).on("click", () => cb.onClearStamps());
    // Frame profiling (prof.js): a per-part timing tree over the board.
    // Not a preference -- off on every load.
    this.profState = { profile: false, gpuSync: false };
    // The simulation's wake list (sim.js), on unless switched off here to
    // compare: the same ticks either way, only the cost differs.
    this.wakeState = { wakeList: true };
    dbg.addBinding(this.wakeState, "wakeList", { label: "wake list" }).on("change", () => cb.onWakeList?.(this.wakeState.wakeList));
    // The tick on its own thread (simworker.js), on unless switched off here
    // to compare: off, the main thread ticks within its frame budget.
    this.wakeState.worker = true;
    dbg.addBinding(this.wakeState, "worker", { label: "sim worker" }).on("change", () => cb.onWorker?.(this.wakeState.worker));
    // The worker's fast tick (fastsim.js), on unless switched off here to
    // compare: the same ticks either way, only the cost differs.
    this.wakeState.fast = true;
    dbg.addBinding(this.wakeState, "fast", { label: "fast tick" }).on("change", () => cb.onFast?.(this.wakeState.fast));
    // ...in WebAssembly (wasmsim.js), on unless switched off here to compare.
    this.wakeState.wasm = true;
    dbg.addBinding(this.wakeState, "wasm", { label: "wasm tick" }).on("change", () => cb.onWasm?.(this.wakeState.wasm));
    dbg.addBinding(this.profState, "profile", { label: "profile frames" }).on("change", () => cb.onProfile?.(this.profState));
    dbg.addBinding(this.profState, "gpuSync", { label: "GPU sync" }).on("change", () => cb.onProfile?.(this.profState));
  }

  // --- view settings as one value -----------------------------------------------
  //
  // What a presentation's views hold: every View toggle and dial (the pixel
  // overlay included), the status colours and the Dev dials. Captured as
  // plain data; applied in one go, the bindings refreshed under a guard
  // (Tweakpane's refresh() fires change) and each callback told once.
  // Unknown keys are dropped and missing ones left as they are, so a view
  // written by an older or newer build applies what it can.
  captureView() {
    return { view: { ...this.view }, colours: { ...this.colours }, dev: { ...this.dev } };
  }

  setLightInfo(text) { if (this.lightText.text !== text) { this.lightText.text = text; this.lightInfo.refresh(); } }
  applyView(s) {
    const take = (into, from) => {
      if (!from || typeof from !== "object") return;
      for (const [k, v] of Object.entries(from)) if (k in into && typeof v === typeof into[k]) into[k] = v;
    };
    take(this.view, fromOldLight(s.view));
    take(this.colours, s.colours);
    take(this.dev, s.dev);
    this.applyingView = true;
    try { for (const b of [...this.viewBindings, ...this.colourBindings, ...this.devBindings]) b.refresh(); }
    finally { this.applyingView = false; }
    this.prefs.view = { ...this.view }; this.prefs.colours = { ...this.colours }; this.prefs.dev = { ...this.dev };
    savePrefs(this.prefs);   // a no-op in presentation mode (persist.js)
    this.cb.onView({ ...this.view });
    this.cb.onColours({ ...this.colours });
    this.cb.onTune({ ...this.dev });
  }

  // A save's dials (already cleaned: audio-params.js cleanDials) over the
  // ones in front of the player. Loading is not a change the player made, so
  // this does not call onAudio; main.js passes them on to the synth itself.
  applyAudio(dials) {
    Object.assign(this.audio, dials);
    this.applyingAudio = true;
    try { for (const b of this.audioBindings) b.refresh(); } finally { this.applyingAudio = false; }
    if (this.advFolder) this.advFolder.hidden = !this.audio.advAudio;
    this.prefs.audio = { ...this.audio };
    savePrefs(this.prefs);
  }

  get audioVisible() { return this.paneOpen && this.audioOpen; }

  setAudioSelection(on) { this.audioSelBtn.title = on ? "Set audio selection ✓" : "Set audio selection"; }
  // null, "armed" (the next drag draws the box) or "set".
  setAudioRegion(state) {
    this.audioRegionBtn.title = state === "armed" ? "Set audio region: drag a box…"
      : state === "set" ? "Set audio region ✓" : "Set audio region";
  }

  // null, "armed" (the next tap pins it) or "set".
  setMicPin(state) {
    this.micPinBtn.title = state === "armed" ? "Pin microphone: tap the board…" : state === "set" ? "Unpin microphone ✓" : "Pin microphone";
  }

  // --- video ---------------------------------------------------------------

  updateVideoText() {
    const v = this.video, tpf = v.tps / VIDEO_FPS;
    this.videoText.text = `${frameCount(v)} frames · ${v.width}×${v.height} · ` +
      `${tpf >= 10 ? Math.round(tpf) : +tpf.toFixed(2)} ticks/frame` + (this.videoStatus ? `\n${this.videoStatus}` : "");
  }
  // The presentation draft changed from main.js (a camera or view captured).
  setPresent(patch) {
    Object.assign(this.present, patch);
    this.prefs.present = { ...this.present };
    savePrefs(this.prefs);
    for (const b of this.presentBindings) b.refresh();
    this.updatePresentText();
  }
  updatePresentText(extra = "") {
    const p = this.present;
    const box = (b) => (b ? `${b.cx.toFixed(1)},${b.cy.toFixed(1)} ±${b.hw.toFixed(1)}` : "–");
    this.presentText.text = `start ${p.startCamera ? box(p.startCamera) : "fit board"} · end ${box(p.endCamera)}\n` +
      `standard view: ${p.standard ? "set" : "live"} · detail view: ${p.detail ? "set" : "–"}` + (extra ? `\n${extra}` : "");
    if (this.loadStandardBtn) {
      this.loadStandardBtn.disabled = this.clearStandardBtn.disabled = !p.standard;
      this.loadDetailBtn.disabled = this.clearDetailBtn.disabled = !p.detail;
    }
  }
  setVideoProgress(text) { this.videoStatus = text; this.updateVideoText(); }
  setVideoRecording(on) { this.recordBtn.title = on ? "Cancel recording" : "Begin recording"; }
  // The script's readout, and the record button's label.
  setScript(text, recording) {
    this.scriptText.text = text;
    const t = recording ? "Stop recording script" : "Record script";
    if (this.scriptRecBtn.title !== t) this.scriptRecBtn.title = t;
  }
  // A curved slider (the smoothing dials; video-params.js): the slider runs
  // over a position 0..1 that `curve.from` maps to the value stored at
  // obj[key] and `curve.to` maps back. The box shows the value, and a value
  // typed into it is read as the value, not as a position.
  curvedBinding(folder, obj, key, label, curve, onChange) {
    const proxy = {};
    Object.defineProperty(proxy, "p", {
      get: () => curve.to(obj[key]),
      set: (p) => { obj[key] = curve.from(p); },
    });
    const fmt = (v) => (v < 10 ? v.toFixed(2) : v.toFixed(1));
    const b = folder.addBinding(proxy, "p", { label, min: 0, max: 1, step: 0.001, format: (p) => fmt(curve.from(p)) })
      .on("change", onChange);
    const box = b.element.querySelector("input");
    box?.addEventListener("change", () => {
      const v = Number(box.value);
      if (Number.isFinite(v)) box.value = String(curve.to(v));
    }, { capture: true });
    return b;
  }
  // A video setting changed from outside the panel (Set duration to script length).
  setVideo(key, value) {
    this.video[key] = value;
    for (const b of this.videoBindings) b.refresh();
    this.prefs.video = { ...this.video };
    savePrefs(this.prefs);
    this.updateVideoText();
    this.cb.onVideo?.({ ...this.video });
  }
  setVideoEndCamera(set) { this.endCamBtn.title = set ? "Select end camera state ✓" : "Select end camera state"; }
  setVideoSize(w, h) {
    this.video.width = w; this.video.height = h;
    for (const b of this.videoBindings) b.refresh();
    this.prefs.video = { ...this.video };
    savePrefs(this.prefs);
    this.updateVideoText();
  }

  // The audio switch, when main.js could not honour it.

  // Read by the meter's monitor binding on its own interval.
  setAudioMeter(text) { this.audioMeter.text = text; }

  // The bundled saves, as a dropdown at the top of the Board folder:
  // `entries` are { label, value } (value is what onLoadSave gets).
  setSaves(entries, current) {
    if (this.saveBinding) this.saveBinding.dispose();
    this.saveBinding = null;
    if (!entries.length) return;
    this.saveState.save = current || entries[0].value;
    const options = Object.fromEntries(entries.map(e => [e.label, e.value]));
    this.saveBinding = this.saveFolder.addBinding(this.saveState, "save", { label: "save", options, index: 0 });
    this.saveBinding.on("change", (ev) => this.cb.onLoadSave(ev.value));
  }

  // The live readout's text, from main.js. A gate shows each channel's value
  // ("–" empty, "×" an output with nothing to take it, so it discards);
  // a belt shows its run and the items on it, head first.
  setLive(text) {
    if (!this.liveBinding || text === null || text === this.live.text) return;
    this.live.text = text;
    this.liveBinding.refresh();
  }

  // The name a browser save will take: the loaded board's, until edited.
  setBoardName(name) {
    this.local.name = name;
    this.nameBinding.refresh();
  }

  // The browser saves, as a dropdown just under "Save to browser". Rebuilt
  // whenever the list changes; `selected` stays picked if it still exists.
  setLocalSaves(saves, selected = this.local.saved) {
    if (this.localBinding) this.localBinding.dispose();
    const names = saves.map(e => e.name);
    this.local.saved = names.includes(selected) ? selected : (names[0] ?? "");
    const options = names.length
      ? Object.fromEntries(saves.map(e => [`${e.name}  (${Math.ceil(e.bytes / 1024)} KB)`, e.name]))
      : { "(none yet)": "" };
    const at = this.saveFolder.children.indexOf(this.localSaveBtn) + 1;
    this.localBinding = this.saveFolder.addBinding(this.local, "saved", { label: "saved", options, index: at });
    for (const b of this.localActions) b.disabled = !names.length;
  }

  // `info`: saves.js storageInfo(), or null where the browser does not say.
  setStorageInfo(info) {
    const mb = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${(b / 1e6).toFixed(1)} MB`);
    this.storageText.text = info ? `${mb(info.usage)} of ${mb(info.quota)}${info.persisted ? " · kept" : ""}` : "unknown";
    this.storageBinding.refresh();
  }

  // The saved audio presets, by name; `selected` is kept if it is still
  // there. Picking alone does nothing (Load does), as with browser saves.
  setAudioPresets(names, selected = this.preset.saved) {
    if (this.presetBinding) this.presetBinding.dispose();
    this.preset.saved = names.includes(selected) ? selected : (names[0] ?? "");
    const options = names.length ? Object.fromEntries(names.map(n => [n, n])) : { "(none yet)": "" };
    const at = this.presetFolder.children.indexOf(this.presetSaveBtn) + 1;
    this.presetBinding = this.presetFolder.addBinding(this.preset, "saved", { label: "saved", options, index: at });
    for (const b of this.presetActions) b.disabled = !names.length;
  }

  // `fixed`: the built-in names, whose Delete is disabled.
  setViewPresets(names, selected = this.viewPreset.saved, fixed = []) {
    if (this.viewPresetBinding) this.viewPresetBinding.dispose();
    this.viewPreset.saved = names.includes(selected) ? selected : (names[0] ?? "");
    const options = names.length ? Object.fromEntries(names.map(n => [n, n])) : { "(none yet)": "" };
    const at = this.viewPresetFolder.children.indexOf(this.viewPresetSaveBtn) + 1;
    this.viewPresetBinding = this.viewPresetFolder.addBinding(this.viewPreset, "saved", { label: "saved", options, index: at });
    const sync = () => {
      for (const b of this.viewPresetActions) b.disabled = !names.length;
      this.viewPresetActions[2].disabled ||= fixed.includes(this.viewPreset.saved);
    };
    this.viewPresetBinding.on("change", sync);
    sync();
  }

  // The die shot presets, built-ins (`fixed`, whose Delete is disabled)
  // first, as setViewPresets.
  setDiePresets(names, selected = this.diePreset.saved, fixed = []) {
    if (this.diePresetBinding) this.diePresetBinding.dispose();
    this.diePreset.saved = names.includes(selected) ? selected : (names[0] ?? "");
    const options = names.length ? Object.fromEntries(names.map(n => [n, n])) : { "(none yet)": "" };
    const at = this.diePresetFolder.children.indexOf(this.diePresetSaveBtn) + 1;
    this.diePresetBinding = this.diePresetFolder.addBinding(this.diePreset, "saved", { label: "saved", options, index: at });
    const sync = () => {
      for (const b of this.diePresetActions) b.disabled = !names.length;
      this.diePresetActions[2].disabled ||= fixed.includes(this.diePreset.saved);
    };
    this.diePresetBinding.on("change", sync);
    sync();
  }

  // Show `info` (from Board.describe) in the Status folder, or hide it.
  showStatus(info) {
    for (const child of [...this.status.children]) child.dispose();
    this.live = null;
    this.liveBinding = null;
    this.statusRow = info ? info.row : -1;
    this.status.hidden = !info;
    if (!info) return;

    const ro = {
      type: info.td.class,
      at: `${info.x}, ${info.y}`,
      facing: DIR_NAMES[info.dir],
      size: `${info.w} × ${info.h}`,
    };
    for (const k of Object.keys(ro)) this.status.addBinding(ro, k, { disabled: true });
    if (info.td.kind === "structure" && info.chiral) {
      this.status.addBinding({ flipped: info.flip }, "flipped", { disabled: true });
    }

    // The two per-instance settings. Setting the value already held is not
    // a change: a number field reports per keystroke.
    if (info.emit !== null) {
      const o = { emit: info.emit };
      this.status.addBinding(o, "emit", { label: "emits" }).on("change", (ev) => {
        if (ev.value !== info.emit) { info.emit = ev.value; this.cb.onEmit(info.row, ev.value); }
      });
    }
    if (info.seedOn !== null) {
      const o = { seed: info.seedOn, value: info.seedValue };
      const push = () => {
        if (o.seed === info.seedOn && o.value === info.seedValue) return;
        info.seedOn = o.seed; info.seedValue = o.value;
        this.cb.onSeed(info.row, o.seed, o.value);
      };
      this.status.addBinding(o, "seed", { label: "seed" }).on("change", push);
      this.status.addBinding(o, "value", { label: "seed value" }).on("change", push);
    }
    // The live readout: a gate's channels or a belt's run, rewritten by
    // main.js every frame while the simulation runs (see setLive). A manual
    // monitor (interval 0), refreshed only when the text actually changes.
    if (info.td.kind === "structure" || info.td.kind === "belt" || info.td.kind === "under") {
      this.live = { text: "" };
      this.liveBinding = this.status.addBinding(this.live, "text", {
        label: info.td.kind === "structure" ? "channels" : "run",
        readonly: true, multiline: true, rows: 3, interval: 0,
      });
    } else {
      this.live = null;
      this.liveBinding = null;
    }
    this.status.addButton({ title: "Close" }).on("click", () => this.cb.onCloseStatus());

    // The panel is NOT opened for the player: a Hand tap is often just to
    // reach the number swatches, and the player opens Status when wanted.
  }
}

// View > light: the board in the dark, lit by its own machines and items
// (lightboard.js, solved by hrc.js). The dials and their panel layout: tiny
// and loaded always, while the renderer is imported only once View > light
// is switched on.
//
// Every key is a View key (prefix `light`), so the look rides view presets
// and presentation views with the rest of View.

export const LIGHT_DEFAULTS = {
  lightOn: false,
  lightAim: 0.75,          // 0 lamplight (every lamp shines all round) .. 1 headlights
  lightFocus: 8,           // a headlight's beam: cos^focus
  lightExposure: 0.6,
  // lamps: what gives light, and how much
  lightItemsOn: true, lightItems: 1, lightItemSize: 0.24,
  lightStalled: 0.2,       // an item's light while its run is still
  lightGatesOn: true, lightGates: 1,
  lightBeltsOn: true, lightBelts: 0.25,
  lightTilesOn: true, lightTiles: 1,   // lit Pixels
  lightFade: 1,            // how long a lamp takes to go out: times the status colours' afterglow
  // shadows: how much of the light each stops, 0 none .. 1 all of it
  lightShadow: 1,          // times each of the three below
  lightSolid: 1,           // a machine
  lightBeltStop: 0.1,      // a belt, of what crosses it: along it nothing is stopped
  lightItemStop: 0.78,     // an item
  lightFill: 0.18,         // light added evenly everywhere, shadows included
  lightSky: 0.06,          // light from beyond the edges, the same all round
  lightHaze: 0.35,         // how much the air stops
  // surfaces
  lightRelief: 1,          // the shading that makes machines stand up
  lightBeltRelief: 1,      // ...and belts, times it
  lightGlow: 1,            // how bright a lit machine or item is itself
  lightSat: 1,             // colour: 0 grey
  lightStatus: false,      // keep View's status colours in the picture being lit
  // colours
  lightGateCol: "#ff9a3c", lightTrueCol: "#5cf0b0", lightFalseCol: "#ff5a8c", lightBeltCol: "#5fa8ff",
  lightSkyCol: "#e1f3ff",  // the ambient's and the fill's: the colour of shadows
  lightFloor: "#6c6f78",
  lightRes: "auto",        // how fine the light is: RES, or pixels a cell
  lightVideoRes: "same",   // ...in videos
};

// "auto (...)": a map of this many pixels a side, spread over what is on
// screen. The two fine ones waste less of it: lightFrame().
const RES = { low: 256, auto: 512, high: 1024, max: 2048 };
const FINE = { high: true, max: true };
const RES_OPTIONS = { "auto (low)": "low", "auto": "auto", "auto (high)": "high", "auto (max)": "max",
  "2 px a cell": "2", "4 px a cell": "4", "8 px a cell": "8", "12 px a cell": "12", "16 px a cell": "16", "24 px a cell": "24" };

const SHARE = { min: 0, max: 1, step: 0.01 }, GAIN = { min: 0, max: 4, step: 0.05 };
export const LIGHT_SPEC = [
  ["lightOn", "light"],
  ["lightAim", "headlights", SHARE],
  ["lightFocus", "beam tightness", { min: 1, max: 24, step: 0.5 }],
  ["lightExposure", "exposure", { min: 0.1, max: 6, step: 0.05 }],
  ["---", "lamps"],
  ["lightItemsOn", "items"],
  ["lightItems", "item light", GAIN],
  ["lightItemSize", "item lamp size", { min: 0.08, max: 0.5, step: 0.01 }],
  ["lightStalled", "stalled item light", SHARE],
  ["lightGatesOn", "machines"],
  ["lightGates", "machine light", GAIN],
  ["lightBeltsOn", "belts"],
  ["lightBelts", "belt light", GAIN],
  ["lightTilesOn", "Pixels"],
  ["lightTiles", "Pixel light", GAIN],
  ["lightFade", "afterglow x", { min: 0, max: 10, step: 0.1 }],
  ["---", "shadows"],
  ["lightShadow", "shadow intensity", SHARE],
  ["lightSolid", "machine shadows", SHARE],
  ["lightBeltStop", "belt shadows", SHARE],
  ["lightItemStop", "item shadows", SHARE],
  ["lightFill", "shadow fill", { min: 0, max: 3, step: 0.01 }],
  ["lightSky", "ambient", SHARE],
  ["lightHaze", "haze", SHARE],
  ["---", "surfaces"],
  ["lightRelief", "relief", { min: 0, max: 3, step: 0.05 }],
  ["lightBeltRelief", "belt relief x", { min: 0, max: 3, step: 0.05 }],
  ["lightGlow", "lamp brightness", GAIN],
  ["lightSat", "saturation", { min: 0, max: 2, step: 0.05 }],
  ["lightStatus", "keep status colours"],
  ["---", "colours"],
  ["lightGateCol", "machines", { view: "color" }],
  ["lightTrueCol", "items above 0", { view: "color" }],
  ["lightFalseCol", "items 0 or less", { view: "color" }],
  ["lightBeltCol", "belts", { view: "color" }],
  ["lightSkyCol", "fill and ambient", { view: "color" }],
  ["lightFloor", "floor", { view: "color" }],
  ["---", "resolution"],
  ["lightRes", "resolution", { options: RES_OPTIONS }],
  ["lightVideoRes", "in videos", { options: { "as on screen": "same", ...RES_OPTIONS } }],
];

// Every light key of `v`, of the right type and in the dial's range; a bad
// or missing one is the default.
export function cleanLight(v) {
  const out = {};
  for (const [k, , o = {}] of LIGHT_SPEC) {
    if (k === "---") continue;
    const d = LIGHT_DEFAULTS[k], x = v?.[k];
    if (typeof x !== typeof d) out[k] = d;
    else if (o.options) out[k] = Object.values(o.options).includes(x) ? x : d;
    else if (o.view === "color") out[k] = /^#[0-9a-f]{6}$/i.test(x) ? x : d;
    else if (typeof d === "number") out[k] = Number.isFinite(x) ? Math.min(o.max, Math.max(o.min, x)) : d;
    else out[k] = x;
  }
  return out;
}

// The part of the board a light map N pixels wide covers: whole pixels to a
// cell (or whole cells to a pixel, far out), and its corner on a cell (or
// pixel), so a pan never makes the light crawl. It reaches past the screen
// by about a third, so lamps just off it still light what is on it. `fine`:
// quarter pixels to a cell, the corner on every fourth, so less is lost to
// rounding down (up to half the detail: 3.9 -> 3, 0.9 -> 0.5). `ppc`: this
// many pixels a cell and no other.
export const LIGHT_PPC_MAX = 12, LIGHT_PPC_FINE = 24;
const spanOf = (cam) => Math.max(cam.w, cam.h) / cam.zoom * 1.35 + 4;
export function lightFrame(cam, N, { fine = false, ppc = 0 } = {}) {
  const raw = N / spanOf(cam), k = fine ? 4 : 1;
  ppc ||= raw * k >= 1 ? Math.min(fine ? LIGHT_PPC_FINE : LIGHT_PPC_MAX, Math.floor(raw * k) / k) : 2 ** Math.floor(Math.log2(raw));
  const step = Number.isInteger(ppc) ? 1 : Math.max(fine ? 4 : 1, 1 / ppc), half = N / ppc / 2;
  return { ppc, cells: N / ppc, x0: Math.round((cam.cx - half) / step) * step, y0: Math.round((cam.cy - half) / step) * step };
}

// The map for a `lightRes`: { N, frame, items: whether items are placed one
// by one }. A number of pixels a cell gets the map that holds it, or past
// the largest (`most`) the finest that fits. `have`: the map there is, kept
// while it is not over four times too wide, as a new one takes a moment.
export function lightPlan(cam, res, { have = 0, most = 2048 } = {}) {
  let N = Math.min(most, RES[res] || 0), fine = !!FINE[res], ppc = 0;
  if (!N) {
    const need = (ppc = +res) * spanOf(cam);
    N = 256; while (N < need && N < most) N *= 2;
    if (N < need) { ppc = 0; fine = true; }
    else if (have > N && have <= 4 * N && have <= most) N = have;
  }
  const frame = lightFrame(cam, N, { fine, ppc });
  return { N, frame, items: frame.cells <= (fine || ppc ? 2048 : 256) };
}
// The GPU memory a map this wide takes, MB, and the widest a device's limits
// allow: the largest buffers (hrc.js) are 36 bytes a pixel.
export const lightMB = (N) => Math.round(N * N * 356 / 2 ** 20);
export const lightMost = (limits) => { let N = 2048; while (N > 256 && 36 * N * (N + 1) > Math.min(limits.maxStorageBufferBindingSize, limits.maxBufferSize)) N /= 2; return N; };

// Settings from before `lightRes` had the map's width, `lightSize`.
export const fromOldLight = (v) => (v && !("lightRes" in v) && v.lightSize ? { ...v, lightRes: { 256: "low", 1024: "high" }[v.lightSize] || "auto" } : v);

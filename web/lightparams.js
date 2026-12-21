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
  lightSize: 512,          // the solver's plane, pixels a side
};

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
  ["---", "quality"],
  ["lightSize", "light map", { options: { "256 (20 MB)": 256, "512 (85 MB)": 512, "1024 (356 MB)": 1024 } }],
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

// The part of the board the light map covers: whole pixels to a cell (or
// whole cells to a pixel, far out), and its corner on a cell (or pixel), so
// a pan never makes the light crawl. It reaches past the screen by about a
// third, so lamps just off it still light what is on it.
export const LIGHT_PPC_MAX = 12;
export function lightFrame(cam, N) {
  const span = Math.max(cam.w, cam.h) / cam.zoom, raw = N / (span * 1.35 + 4);
  const ppc = raw >= 1 ? Math.min(LIGHT_PPC_MAX, Math.floor(raw)) : 2 ** Math.floor(Math.log2(raw));
  const step = Math.max(1, 1 / ppc), half = N / ppc / 2;
  return { ppc, cells: N / ppc, x0: Math.round((cam.cx - half) / step) * step, y0: Math.round((cam.cy - half) / step) * step };
}

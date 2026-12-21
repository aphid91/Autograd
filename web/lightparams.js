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
  lightItems: 1, lightGates: 1, lightBelts: 0.25,
  lightExposure: 0.6,
  lightSky: 0.06,          // light from beyond the edges, the same all round, and a little of it everywhere
  // surfaces
  lightSolid: 1,           // how much of the light a machine stops
  lightHaze: 0.35,         // how much the air stops
  lightRelief: 1,          // the shading that makes machines and belts stand up
  lightGlow: 1,            // how bright a lit machine or item is itself
  lightStatus: false,      // keep View's status colours in the picture being lit
  // colours
  lightGateCol: "#ff9a3c", lightTrueCol: "#5cf0b0", lightFalseCol: "#ff5a8c", lightBeltCol: "#5fa8ff",
  lightFloor: "#6c6f78",
  lightSize: 512,          // the solver's plane, pixels a side
};

export const LIGHT_SPEC = [
  ["lightOn", "light"],
  ["lightAim", "headlights", { min: 0, max: 1, step: 0.01 }],
  ["lightFocus", "beam tightness", { min: 1, max: 24, step: 0.5 }],
  ["lightItems", "item lamps", { min: 0, max: 4, step: 0.05 }],
  ["lightGates", "machine lamps", { min: 0, max: 4, step: 0.05 }],
  ["lightBelts", "belt lamps", { min: 0, max: 4, step: 0.05 }],
  ["lightExposure", "exposure", { min: 0.1, max: 6, step: 0.05 }],
  ["lightSky", "ambient", { min: 0, max: 1, step: 0.01 }],
  ["---", "surfaces"],
  ["lightSolid", "solid machines", { min: 0, max: 1, step: 0.01 }],
  ["lightHaze", "haze", { min: 0, max: 1, step: 0.01 }],
  ["lightRelief", "relief", { min: 0, max: 3, step: 0.05 }],
  ["lightGlow", "lamp brightness", { min: 0, max: 4, step: 0.05 }],
  ["lightStatus", "keep status colours"],
  ["---", "colours"],
  ["lightGateCol", "machines", { view: "color" }],
  ["lightTrueCol", "items above 0", { view: "color" }],
  ["lightFalseCol", "items 0 or less", { view: "color" }],
  ["lightBeltCol", "belts", { view: "color" }],
  ["lightFloor", "floor", { view: "color" }],
  ["---", "quality"],
  ["lightSize", "light map", { options: { "256 (19 MB)": 256, "512 (81 MB)": 512, "1024 (340 MB)": 1024 } }],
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

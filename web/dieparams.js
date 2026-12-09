// View > die shot: the board drawn as a photograph of a silicon die under a
// metallurgical microscope (dieshot.js; the optics in dieoptics.js). The
// dials, their panel layout and the process presets. Tiny and loaded
// always, so the panel can show the dials without loading the renderer --
// which is imported only once View > die shot is switched on.
//
// Every key is a View key (prefix `die`), so the look rides view presets
// and presentation views with the rest of View.

// Film thicknesses are nm of oxide above each reflector (dieoptics.js
// ROWS): the field (bare substrate), active (diffusion), polysilicon, metal
// 1 and metal 2 (the top metal). `dieNitride` is the passivation over all
// of them, `dieArc` how far a metal line's TiN cap dulls it -- the reason a
// line can show the oxide's colour at all (a bare aluminium line reflects
// ~92% and any film over it reads pale).
export const DIE_PRESETS = {
  // A 2000s analog/mixed-signal die (the TI/Burr-Brown photo): lavender
  // field, green-khaki top metal, peach lower metal, white pads.
  "Analog 2001": {
    dieLampK: 3200, dieWbK: 3300, dieNa: 0.15, dieExposure: 0.75, dieMetal: "al", dieArc: 0.85, dieNitride: 0,
    dieTField: 80, dieTAct: 120, dieTPoly: 300, dieTM1: 640, dieTM2: 360,
    dieByAxis: true, dieFill: false, diePlanar: 0.35, dieCracks: 0, dieGrain: 0.3,
    dieContrast: 1.1, dieSaturation: 1.15,
  },
  // A modern SoC's top layers (the MediaTek photo): pink fill under a
  // mauve field, pale lavender top metal, dense dummy fill, cracked pads.
  "Modern": {
    dieLampK: 3200, dieWbK: 2700, dieNa: 0.15, dieExposure: 1.05, dieMetal: "al", dieArc: 0.85, dieNitride: 600,
    dieTField: 10, dieTAct: 40, dieTPoly: 150, dieTM1: 230, dieTM2: 110,
    dieByAxis: true, dieFill: true, diePlanar: 0.85, dieCracks: 0.6, dieGrain: 0.2,
    dieContrast: 1.05, dieSaturation: 1.2,
  },
  // A late-70s NMOS part (the 8086-era photo): one metal layer, no
  // planarisation, warm tungsten light, sepia.
  "Vintage NMOS": {
    dieLampK: 2800, dieWbK: 4300, dieNa: 0.2, dieExposure: 1.2, dieMetal: "al", dieArc: 0, dieNitride: 0,
    dieTField: 690, dieTAct: 160, dieTPoly: 90, dieTM1: 20, dieTM2: 20,
    dieByAxis: false, dieFill: false, diePlanar: 0, dieCracks: 0, dieGrain: 0.5,
    dieContrast: 1.15, dieSaturation: 0.9,
  },
};

export const DIE_DEFAULTS = {
  dieShot: false,
  ...DIE_PRESETS["Analog 2001"],
  // illumination
  dieMode: "bright field",
  dieScatter: 0.12,        // light a steep slope still sends back (0 black edges)
  dieDicAngle: 45,         // DIC / oblique: the shear's direction, degrees
  dieDicGain: 1.5,
  // stack
  dieTVar: 25,             // nm of thickness drift across the die (wafer non-uniformity)
  dieTVarScale: 40,        // cells per drift feature
  // topography
  dieRound: 0.015,         // sidewall width, cells
  dieEdgePx: 1.25,         // ...but at least this many pixels
  dieCellUm: 12,           // microns per cell (sets how steep a sidewall is)
  // layout
  dieWire: 0.15,           // a belt's wire half width, cells
  // How a machine is drawn (DIE_GATE_STYLES), and the scale of every wire,
  // contact and finger inside it, per group: logic (everything else),
  // control (Merge, Route, Swap), sources (Source, Pixel).
  dieGateStyle: "CMOS cell",
  dieGateWire: 1,
  dieGateStyleCtl: "fingers",
  dieGateWireCtl: 1.5,
  dieGateStyleSrc: "gold block",
  dieGateWireSrc: 1,
  dieRoundGate: 0.015,     // a machine's sidewall width, cells (dieRound is the wires')
  dieGlyphs: false,        // each machine's glyph as die art in top metal (over the cell)
  // edges: etched, not ruled
  dieRough: 0,             // how far an edge wanders, cells
  dieRoughScale: 0.12,     // cells per wander
  dieFuzz: 0,              // how much the sidewall's width varies along it
  dieCellVar: 0,           // nm of oxide each machine differs by
  // surface
  dieCrackScale: 0.18,     // cells per crack cell
  dieDust: 0.15,
  dieStain: 0,
  // camera
  dieVignette: 0.25,
  dieTiles: 0,             // stitched tiles, cells a side; 0 off
  dieTileVar: 0.08,
  dieNoise: 0.25,
  // optics
  dieBlur: 0,              // soft focus, render px
  dieFieldBlur: 0,         // more softness toward the picture's rim
  dieChroma: 0,            // lateral chromatic aberration at the rim, render px
  dieRing: 0,              // bright and dark fringes at each step
  dieGlow: 0,              // halation: bright areas bleed into dark
  dieHaloPx: 12,           // how far ringing and halation reach, screen px
  dieRes: 1,               // render scale: <1 faster, >1 supersampled
  dieItems: false,
  dieExportScale: 2,
};

export const DIE_MODES = ["bright field", "dark field", "DIC", "oblique"];
// How a machine is drawn: a NAND-like CMOS cell (one gate per input), a
// power transistor of interdigitated fingers filling the footprint, a
// plain plated gold block, a metal plate on a via array, a serpentine poly
// resistor, or rows of metal loops over stippled diffusion. The order is
// the shader's style index.
export const DIE_GATE_STYLES = ["CMOS cell", "fingers", "gold block", "via array", "serpentine", "loops"];
export const DIE_METALS = { aluminium: "al", copper: "cu" };

// The panel: [key, label, opts] per row; ["---", title] starts a sub-folder.
export const DIE_SPEC = [
  ["dieShot", "die shot", {}],
  ["---", "illumination"],
  ["dieMode", "mode", { options: Object.fromEntries(DIE_MODES.map(m => [m, m])) }],
  ["dieLampK", "lamp (K)", { min: 2000, max: 9000, step: 50 }],
  ["dieWbK", "white balance (K)", { min: 2000, max: 9000, step: 50 }],
  ["dieNa", "aperture (NA)", { min: 0.02, max: 0.9, step: 0.01 }],
  ["dieScatter", "edge scatter", { min: 0, max: 1, step: 0.01 }],
  ["dieDicAngle", "shear angle", { min: 0, max: 360, step: 1 }],
  ["dieDicGain", "relief", { min: 0, max: 6, step: 0.05 }],
  ["dieExposure", "exposure", { min: 0.1, max: 4, step: 0.01 }],
  ["dieContrast", "contrast", { min: 0.5, max: 2, step: 0.01 }],
  ["dieSaturation", "saturation", { min: 0, max: 2.5, step: 0.01 }],
  ["---", "stack"],
  ["dieTField", "field oxide (nm)", { min: 0, max: 3000, step: 5 }],
  ["dieTAct", "over active (nm)", { min: 0, max: 3000, step: 5 }],
  ["dieTPoly", "over poly (nm)", { min: 0, max: 3000, step: 5 }],
  ["dieTM1", "over metal 1 (nm)", { min: 0, max: 3000, step: 5 }],
  ["dieTM2", "over metal 2 (nm)", { min: 0, max: 3000, step: 5 }],
  ["dieNitride", "passivation (nm)", { min: 0, max: 1500, step: 5 }],
  ["dieTVar", "thickness drift (nm)", { min: 0, max: 300, step: 1 }],
  ["dieTVarScale", "drift scale (cells)", { min: 2, max: 400, step: 1 }],
  ["---", "metal"],
  ["dieMetal", "metal", { options: DIE_METALS }],
  ["dieArc", "anti-reflective cap", { min: 0, max: 1, step: 0.01 }],
  ["dieGrain", "grain", { min: 0, max: 1, step: 0.01 }],
  ["dieCracks", "cracks", { min: 0, max: 1, step: 0.01 }],
  ["dieCrackScale", "crack size (cells)", { min: 0.03, max: 1, step: 0.01 }],
  ["---", "topography"],
  ["diePlanar", "planarisation", { min: 0, max: 1, step: 0.01 }],
  ["dieRound", "wire sidewall (cells)", { min: 0.005, max: 0.2, step: 0.005 }],
  ["dieEdgePx", "min edge (px)", { min: 0, max: 4, step: 0.05 }],
  ["dieCellUm", "cell size (µm)", { min: 1, max: 50, step: 0.5 }],
  ["---", "layout"],
  ["dieByAxis", "layer per direction", {}],
  ["dieFill", "dummy fill", {}],
  ["dieWire", "wire width", { min: 0.04, max: 0.3, step: 0.005 }],
  ["---", "machines"],
  ["dieGateStyle", "logic style", { options: Object.fromEntries(DIE_GATE_STYLES.map(m => [m, m])) }],
  ["dieGateWire", "logic wire", { min: 0.5, max: 3, step: 0.05 }],
  ["dieGateStyleCtl", "merge/route/swap", { options: Object.fromEntries(DIE_GATE_STYLES.map(m => [m, m])) }],
  ["dieGateWireCtl", "control wire", { min: 0.5, max: 3, step: 0.05 }],
  ["dieGateStyleSrc", "source/pixel", { options: Object.fromEntries(DIE_GATE_STYLES.map(m => [m, m])) }],
  ["dieGateWireSrc", "source wire", { min: 0.5, max: 3, step: 0.05 }],
  ["dieRoundGate", "gate sidewall (cells)", { min: 0.005, max: 0.2, step: 0.005 }],
  ["dieGlyphs", "glyph die art", {}],
  ["---", "edges"],
  ["dieRough", "roughness (cells)", { min: 0, max: 0.06, step: 0.001 }],
  ["dieRoughScale", "roughness scale", { min: 0.02, max: 1, step: 0.01 }],
  ["dieFuzz", "sidewall fuzz", { min: 0, max: 2, step: 0.01 }],
  ["dieCellVar", "cell oxide variety (nm)", { min: 0, max: 200, step: 1 }],
  ["---", "wear & camera"],
  ["dieDust", "dust", { min: 0, max: 1, step: 0.01 }],
  ["dieStain", "stains", { min: 0, max: 1, step: 0.01 }],
  ["dieVignette", "vignette", { min: 0, max: 1, step: 0.01 }],
  ["dieTiles", "stitch tiles (cells)", { min: 0, max: 200, step: 1 }],
  ["dieTileVar", "tile exposure var", { min: 0, max: 0.5, step: 0.01 }],
  ["dieNoise", "sensor noise", { min: 0, max: 2, step: 0.01 }],
  ["---", "optics"],
  ["dieBlur", "soft focus (px)", { min: 0, max: 8, step: 0.05 }],
  ["dieFieldBlur", "field curvature", { min: 0, max: 1, step: 0.01 }],
  ["dieChroma", "chromatic fringe (px)", { min: 0, max: 4, step: 0.05 }],
  ["dieRing", "edge ringing", { min: 0, max: 1, step: 0.01 }],
  ["dieGlow", "halation", { min: 0, max: 1, step: 0.01 }],
  ["dieHaloPx", "halo reach (px)", { min: 2, max: 60, step: 0.5 }],
  ["---", "quality & overlays"],
  ["dieRes", "render scale", { min: 0.5, max: 3, step: 0.5 }],
  ["dieItems", "items overlay", {}],
  ["dieExportScale", "export scale", { min: 1, max: 8, step: 1 }],
];

// The keys the optics table depends on: changing one rebuilds it (~70 ms).
export const DIE_LUT_KEYS = ["dieLampK", "dieWbK", "dieNa", "dieMetal", "dieArc", "dieNitride"];

// A stored or loaded view's die keys, cleaned: a key this build does not
// know is dropped, a wrong type takes the default.
export function cleanDie(v) {
  const out = {};
  for (const [k, d] of Object.entries(DIE_DEFAULTS)) {
    const x = v?.[k];
    if (typeof x === typeof d && (typeof x !== "number" || Number.isFinite(x))) out[k] = x;
    else out[k] = d;
  }
  if (!DIE_MODES.includes(out.dieMode)) out.dieMode = DIE_DEFAULTS.dieMode;
  for (const k of ["dieGateStyle", "dieGateStyleCtl", "dieGateStyleSrc"])
    if (!DIE_GATE_STYLES.includes(out[k])) out[k] = DIE_DEFAULTS[k];
  if (!Object.values(DIE_METALS).includes(out.dieMetal)) out.dieMetal = DIE_DEFAULTS.dieMetal;
  return out;
}

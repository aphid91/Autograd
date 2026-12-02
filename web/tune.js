// The Dev dials: numbers that have been tuned by eye, and one behaviour
// switch, gathered so they can be changed from the panel without an edit.
// Read live by render.js, tools.js and main.js; written only by panel.js
// (through main.js), and persisted with the panel's preferences.
//
// Scales multiply the built-in value, so 1 is always "as shipped".

export const TUNE_DEFAULTS = {
  forceBuild: false,     // a blocked machine, raw belt or run deletes what blocks it
  glRender: true,        // the board drawn in WebGL2 (glboard.js) instead of Canvas 2D; off: Canvas 2D
  beltWidth: 1,          // belt spine width (0.34 cells)
  chevronSize: 1,        // the direction chevrons on belts and overlays
  overlayWidth: 1,       // the control overlay through a machine (0.28 cells)
  overlayEdge: 1,        // its dark edge
  portScale: 1,          // the port arrows
  portEdge: 1,           // their outline
  glyphScale: 1,         // the machine glyph's reach
  glyphWeight: 1,        // its stroke weight
  emitSize: 1,           // a Source's value
  gridOpacity: 1,        // the grid lines
  ghostAlpha: 0.6,       // planned and selected ghosts
  tapMarginPx: 20,       // how near a ghost or a run's tip a tap counts as on it
  // Zoom thresholds, in CSS px per cell: below each, that detail is not
  // drawn (render.js's LOD reads these live).
  lodZoom: 0,            // 0: the zoom thresholds test the real zoom; above 0, this value instead
  lodBeltSolid: 0,       // belts become solid squares (0: never)
  lodGrid: 6,            // grid lines
  lodMarks: 5,           // machine glyphs and Source values
  keysFollowZoom: false, // keyboards' and buttons' glyphs and values drop out with the rest (off: drawn at every zoom)
  keysOnTop: true,       // keyboards and buttons drawn last: over items, and never bloomed
  lodPorts: 8,           // port arrows
  lodPortEdge: 14,       // the ports' outline
  lodChevrons: 10,       // belt chevrons
  lodItemDots: 6,        // items are ringed discs from here; below, plain squares
  lodItems: 3,           // items at all: below this none is placed or drawn
  // Text fades, in px of text height rather than zoom (legibility is what
  // they are about): item numbers fade in between min and good; a label's
  // text is hidden below its min.
  itemTextMin: 6,
  itemTextGood: 10,
  noteTextMin: 6,
};

// What the panel shows, in order: [key, label, { min, max, step }] for a
// number, [key, label] for a switch.
export const TUNE_SPEC = [
  ["forceBuild", "force build"],
  ["glRender", "GL renderer"],
  ["beltWidth", "belt width", { min: 0.3, max: 2, step: 0.05 }],
  ["chevronSize", "chevrons", { min: 0, max: 2, step: 0.05 }],
  ["overlayWidth", "overlay width", { min: 0.3, max: 2, step: 0.05 }],
  ["overlayEdge", "overlay edge", { min: 0, max: 4, step: 0.1 }],
  ["portScale", "port size", { min: 0.3, max: 2.5, step: 0.05 }],
  ["portEdge", "port edge", { min: 0, max: 4, step: 0.1 }],
  ["glyphScale", "glyph size", { min: 0.3, max: 2, step: 0.05 }],
  ["glyphWeight", "glyph weight", { min: 0.3, max: 3, step: 0.05 }],
  ["emitSize", "source value", { min: 0.3, max: 2, step: 0.05 }],
  ["gridOpacity", "grid", { min: 0, max: 1, step: 0.05 }],
  ["ghostAlpha", "ghost opacity", { min: 0.1, max: 1, step: 0.05 }],
  ["tapMarginPx", "tap margin px", { min: 0, max: 60, step: 1 }],
  // A divider, then the zoom thresholds.
  ["---", "zoom thresholds (px/cell)"],
  ["lodZoom", "override zoom", { min: 0, max: 60, step: 0.5 }],
  ["lodBeltSolid", "solid belts below", { min: 0, max: 40, step: 0.5 }],
  ["lodGrid", "grid from", { min: 0, max: 40, step: 0.5 }],
  ["lodMarks", "glyphs, values from", { min: 0, max: 40, step: 0.5 }],
  ["keysFollowZoom", "keys follow zoom"],
  ["keysOnTop", "keys on top"],
  ["lodPorts", "ports from", { min: 0, max: 40, step: 0.5 }],
  ["lodPortEdge", "port edges from", { min: 0, max: 60, step: 0.5 }],
  ["lodChevrons", "chevrons from", { min: 0, max: 60, step: 0.5 }],
  ["lodItems", "items from", { min: 0, max: 40, step: 0.5 }],
  ["lodItemDots", "item rings from", { min: 0, max: 40, step: 0.5 }],
  ["---", "text fades (px of text)"],
  ["itemTextMin", "item numbers start", { min: 0, max: 30, step: 0.5 }],
  ["itemTextGood", "item numbers full", { min: 0.5, max: 40, step: 0.5 }],
  ["noteTextMin", "label text from", { min: 0, max: 30, step: 0.5 }],
];

export const TUNE = { ...TUNE_DEFAULTS };

// Take whatever of `values` names a known dial; ignore the rest, so a stale
// stored preference cannot break anything.
export function setTune(values) {
  for (const k of Object.keys(TUNE_DEFAULTS)) {
    if (values && typeof values[k] === typeof TUNE_DEFAULTS[k]) TUNE[k] = values[k];
  }
}

// Layers: named, nameable groups that partition the board's entities, in the
// spirit of AutoCAD LT's layer system. They are NOT separate grids -- every
// layer shares the one board, so a hidden entity still occupies its cells --
// they are a tag on each entity plus a small table describing the tags.
//
// The tag lives in the entity row, slot F_LAYER (27): the one slot the row
// has spare at the desktop's stride (24..25 are a belt's seed, 26 the
// desktop's sleep flag). In the row it travels with everything a row already
// travels with -- snapshots, undo, saves -- for free, and a freshly spawned
// row is zeroed, so anything placed by a tool that knows nothing of layers
// (the desktop, an old save) is on layer 0, Background.
//
// The table ships inside the save as a JSON string under the key "layers",
// like the annotations blob. The desktop ignores the key.
//
// Pure: no DOM, no board. main.js owns the table and applies it.

export const F_LAYER = 27;
export const BACKGROUND = 0;

// What a new layer's colour is drawn from, in turn.
export const PALETTE = [
  "#e8a33d", "#4cc7b6", "#e0524a", "#7d8cf0", "#8fd14f", "#d36bd6",
  "#f0d24a", "#4fa3e0", "#f08a5d", "#5dd39e", "#b48cf0", "#e05a8f",
];

// The largest a label may be, in cells of text height.
export const LABEL_MAX = 18;

// The label slider is curved: its position p (0..1) gives LABEL_MAX * p^2,
// so the small sizes, where a step is a large relative change, get most of
// the travel (half way is 4.5, a third is 2). The value is rounded to a
// step that grows with it -- 0.05 below 2, 0.1 below 6, 0.5 above -- so the
// readout stays short. `labelToSlider` is the inverse, for showing a value.
export const LABEL_CURVE = 2;
export function labelFromSlider(p) {
  const v = LABEL_MAX * Math.pow(Math.min(1, Math.max(0, Number(p) || 0)), LABEL_CURVE);
  const step = v < 2 ? 0.05 : v < 6 ? 0.1 : 0.5;
  return Math.min(LABEL_MAX, Math.round(v / step) * step);
}
export function labelToSlider(v) {
  return Math.pow(Math.min(1, Math.max(0, (Number(v) || 0) / LABEL_MAX)), 1 / LABEL_CURVE);
}

function background() {
  return { id: BACKGROUND, name: "Background", colour: null, visible: true, active: true, muted: false, tint: 0, label: 0 };
}

// `showLabels`: the layer labels' master switch (a long press on the Label
// slider's name), separate from each layer's own size so turning labels off
// and on again keeps every size.
export function defaultLayers() {
  return { list: [background()], current: BACKGROUND, next: 1, showLabels: true };
}

const isHex = (c) => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);
const finite = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 1000) / 1000 : 0);
const clamp01 = (v) => Math.min(1, Math.max(0, Number(v) || 0));

// The table from a save's JSON (or anything else): whatever is malformed is
// dropped or defaulted rather than refusing the board -- a layer table is
// never worth losing a factory over.
export function parseLayers(text) {
  const t = defaultLayers();
  let raw;
  try { raw = typeof text === "string" ? JSON.parse(text) : text; } catch { return t; }
  if (!raw || !Array.isArray(raw.list)) return t;
  const seen = new Set([BACKGROUND]);
  for (const l of raw.list) {
    if (!l || !Number.isInteger(l.id) || l.id <= 0 || seen.has(l.id)) {
      // Background keeps its fixed name and has no colour; only its view
      // flags are read back.
      if (l && l.id === BACKGROUND) {
        const bg = t.list[0];
        bg.visible = l.visible !== false;
        bg.active = l.active !== false;
        bg.muted = l.muted === true;
      }
      continue;
    }
    seen.add(l.id);
    t.list.push({
      id: l.id,
      name: String(l.name ?? `Layer ${l.id}`).slice(0, 40) || `Layer ${l.id}`,
      colour: isHex(l.colour) ? l.colour.toLowerCase() : PALETTE[(l.id - 1) % PALETTE.length],
      visible: l.visible !== false,
      active: l.active !== false,
      // Muted: none of its entities sound (main.js audioCells()), while
      // Audio > layer muting is on. Independent of visible and active.
      muted: l.muted === true,
      tint: clamp01(l.tint),
      label: Math.min(LABEL_MAX, Math.max(0, Number(l.label) || 0)),
      // Where the player dragged the label to, as an offset in cells from the
      // centre of mass, so it follows the layer as its members change.
      labelDx: finite(l.labelDx), labelDy: finite(l.labelDy),
    });
  }
  const maxId = Math.max(...t.list.map(l => l.id));
  t.next = Math.max(Number.isInteger(raw.next) ? raw.next : 1, maxId + 1);
  t.current = byId(t, raw.current) ? raw.current : BACKGROUND;
  t.showLabels = raw.showLabels !== false;
  forceCurrent(t);
  return t;
}

export function serialiseLayers(t) {
  return JSON.stringify({ list: t.list, current: t.current, next: t.next, showLabels: t.showLabels !== false });
}

export const byId = (t, id) => t.list.find(l => l.id === id) || null;

// The ids of the muted layers (an empty set when none is).
export function mutedIds(t) {
  return new Set(t.list.filter(l => l.muted === true).map(l => l.id));
}

// A layer the rows name but the table does not (a table lost to an editor
// that dropped the key, say) gets an entry rather than being folded into
// Background, so the grouping survives even when its name did not.
export function adoptOrphans(t, ids) {
  for (const id of ids) {
    if (!Number.isInteger(id) || id <= 0 || byId(t, id)) continue;
    t.list.push({ id, name: `Layer ${id}`, colour: PALETTE[(id - 1) % PALETTE.length],
                  visible: true, active: true, muted: false, tint: 0, label: 0, labelDx: 0, labelDy: 0 });
    t.next = Math.max(t.next, id + 1);
  }
}

// A new layer at the bottom of the list, named "Layer n" with the lowest n
// no other layer is called. Ids are handles and never reused: deleting a
// layer never renumbers another.
export function addLayer(t) {
  const names = new Set(t.list.map(l => l.name));
  let n = 1;
  while (names.has(`Layer ${n}`)) n++;
  const id = t.next++;
  t.list.push({ id, name: `Layer ${n}`, colour: PALETTE[(t.list.length - 1) % PALETTE.length],
                visible: true, active: true, muted: false, tint: 0, label: 0, labelDx: 0, labelDy: 0 });
  return id;
}

// --- layers in a stamp ----------------------------------------------------
//
// A stamp's entries carry their layer by NAME, so a stamp pasted into
// another save lands on that save's layers. An entry's `layerRef` is:
//   undefined   untagged (a stamp from before this): the current layer
//   null        Background
//   { name, colour }   a named layer
// Copied with the entry through every transform ({ ...e }), and plain JSON,
// so a stamp baked into a toolbar slot keeps it.

// Names match ignoring case and the spaces at either end: "RAM" and "ram "
// are one layer.
export const layerKey = (name) => String(name ?? "").trim().toLowerCase();

// `entries` with each one's layer, by id in `t`, recorded by name and colour.
// An id the table does not know reads as Background, as everywhere else.
export function tagLayers(t, entries) {
  return entries.map(e => {
    const l = byId(t, e.layer);
    return { ...e, layerRef: !l || l.id === BACKGROUND ? null : { name: l.name, colour: l.colour } };
  });
}

// `entries` with `layer` set from each one's `layerRef` against table `t`:
// a name already in the table merges into that layer (its colour stands); a
// name it lacks becomes a new layer with the stamp's name and colour.
// Untagged entries get no layer (placeEntries puts them on the current one).
// Mutates `t` for the layers it creates; returns { entries, created }, the
// created layers' ids.
export function resolveLayers(t, entries) {
  const byKey = new Map();
  for (const l of t.list) if (l.id !== BACKGROUND && !byKey.has(layerKey(l.name))) byKey.set(layerKey(l.name), l.id);
  const created = [];
  const out = entries.map(e => {
    if (e.layerRef === undefined) return { ...e, layer: undefined };
    if (e.layerRef === null) return { ...e, layer: BACKGROUND };
    const key = layerKey(e.layerRef.name);
    if (!key || key === layerKey(t.list[0].name)) return { ...e, layer: BACKGROUND };
    let id = byKey.get(key);
    if (id === undefined) {
      const name = String(e.layerRef.name).trim().slice(0, 40);
      id = t.next++;
      t.list.push({ id, name, colour: isHex(e.layerRef.colour) ? e.layerRef.colour.toLowerCase() : PALETTE[(t.list.length - 1) % PALETTE.length],
                    visible: true, active: true, muted: false, tint: 0, label: 0, labelDx: 0, labelDy: 0 });
      byKey.set(key, id);
      created.push(id);
    }
    return { ...e, layer: id };
  });
  return { entries: out, created };
}

// Remove a layer from the table. Background cannot go. The caller moves its
// entities to Background. If it was current, Background becomes current.
export function removeLayer(t, id) {
  if (id === BACKGROUND) return false;
  const i = t.list.findIndex(l => l.id === id);
  if (i < 0) return false;
  t.list.splice(i, 1);
  if (t.current === id) t.current = BACKGROUND;
  return true;
}

export function renameLayer(t, id, name) {
  const l = byId(t, id);
  name = String(name ?? "").trim().slice(0, 40);
  if (!l || id === BACKGROUND || !name) return false;
  l.name = name;
  return true;
}

// The current layer is always visible and active: making a layer current
// turns both on.
export function setCurrent(t, id) {
  if (!byId(t, id)) return false;
  t.current = id;
  forceCurrent(t);
  return true;
}

function forceCurrent(t) {
  const l = byId(t, t.current);
  if (l) { l.visible = true; l.active = true; }
}

// Is layer `id` drawn? An id the table does not know reads as Background.
export function isVisible(t, id) {
  const l = byId(t, id) || t.list[0];
  return l.id === t.current || l.visible;
}

// Can entities on layer `id` be touched -- selected, inspected for editing,
// built over by force? Hidden implies inactive; the current layer always is.
export function isActive(t, id) {
  const l = byId(t, id) || t.list[0];
  return l.id === t.current || (l.visible && l.active);
}

// Isolate (a long press on a layer): make it current -- the current layer
// is always active -- and every other layer inactive, Background included.
// Pressed on a layer that already is the only active one, it undoes that:
// every visible layer becomes active again. Returns which it did.
export function isOnlyActive(t, id) {
  return t.list.every(l => (l.id === id) === isActive(t, l.id));
}

export function isolate(t, id) {
  if (!byId(t, id)) return null;
  if (isOnlyActive(t, id)) {
    for (const l of t.list) if (l.visible) l.active = true;
    return "all";
  }
  setCurrent(t, id);
  for (const l of t.list) if (l.id !== id) l.active = false;
  return "isolated";
}

// A layer label's lines. A short name is one line; a long one -- "Calculate
// bottom 13 digits in sequence" -- wraps into a block about ASPECT times as
// wide as it is tall, the line count chosen so, then the narrowest width
// that still fits in that many lines (so the lines come out even, not one
// long line and a short tail). Words are never split. `measure(text)` is any
// width in the units of `lineH`: wrapping is the same at every size, so the
// renderer measures once at a reference size and caches the result. A
// "//" in the name forces the breaks instead (see LABEL_BREAK).
export const LABEL_ASPECT = 4;
export const LABEL_BREAK = "//";
export function wrapLabel(text, measure, lineH, aspect = LABEL_ASPECT) {
  // "//" is a forced break (a single slash is ordinary text): the player's
  // lines are used exactly, each trimmed, empty ones dropped, and nothing is
  // wrapped automatically -- a name with breaks in it is laid out by hand.
  if (String(text).includes(LABEL_BREAK)) {
    const lines = String(text).split(LABEL_BREAK).map(l => l.trim().replace(/\s+/g, " ")).filter(Boolean);
    return lines.length ? lines : [""];
  }
  const words = String(text).split(/\s+/).filter(Boolean);
  if (words.length < 2) return [words.join(" ")];
  const total = measure(words.join(" "));
  const n = Math.round(Math.sqrt(total / (aspect * lineH)));
  if (n <= 1) return [words.join(" ")];
  const ws = words.map(w => measure(w)), space = measure(" ");
  const lay = (width) => {
    const lines = [];
    let cur = [], w = 0;
    words.forEach((word, i) => {
      const add = cur.length ? space + ws[i] : ws[i];
      if (cur.length && w + add > width) { lines.push(cur.join(" ")); cur = [word]; w = ws[i]; }
      else { cur.push(word); w += add; }
    });
    lines.push(cur.join(" "));
    return lines;
  };
  // The narrowest width that keeps to n lines: a bisection, since the line
  // count only falls as the width grows.
  let lo = Math.max(...ws), hi = total;
  if (lay(lo).length <= n) return lay(lo);
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (lay(mid).length <= n) hi = mid; else lo = mid;
  }
  return lay(hi);
}

// The sliders set every active layer at once, each layer keeping its own
// value from then on. Background takes neither a tint nor a label.
export function setForActive(t, key, value) {
  for (const l of t.list) if (l.id !== BACKGROUND && isActive(t, l.id)) l[key] = value;
}

// "#rrggbb" -> [r, g, b] in 0..1.
export function hexRgb(h) {
  const n = parseInt(h.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

// Mix `base` toward `over` by k, both [r, g, b] in 0..1.
export const mix = (base, over, k) => base.map((v, i) => v + (over[i] - v) * k);

// "#rrggbb" or "rgb(r,g,b)" -> [r, g, b] in 0..1, or null.
export function parseCss(c) {
  if (isHex(c)) return hexRgb(c);
  const m = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(c || "");
  return m ? [m[1] / 255, m[2] / 255, m[3] / 255] : null;
}

export const rgbCss = (c) => `rgb(${(c[0] * 255) | 0},${(c[1] * 255) | 0},${(c[2] * 255) | 0})`;

// View > layer status > layer override: a status colour keeps its own
// saturation and value and takes the hue of the layer's colour. A layer
// colour with no hue to speak of (grey, black, white) gives saturation 0,
// so that layer's states read as shades of grey rather than as red.
const GREY_S = 0.02;
export function rgbToHsv([r, g, b]) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d > 0) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = ((h / 6) % 1 + 1) % 1;
  }
  return [h, mx > 0 ? d / mx : 0, mx];
}
export function hsvRgb(h, s, v) {
  const i = Math.floor(h * 6) % 6, f = h * 6 - Math.floor(h * 6);
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i];
}
// `layer` is the layer colour's [h, s, v] (rgbToHsv), worked out once.
export function hueLock(rgb, layer) {
  const [, s, v] = rgbToHsv(rgb);
  return layer[1] < GREY_S ? [v, v, v] : hsvRgb(layer[0], s, v);
}

// View > layer status > min brightness on solo: `rgb` with its value
// raised to at least `v`, hue and saturation kept.
export function liftValue(rgb, v) {
  const [h, s, val] = rgbToHsv(rgb);
  return val >= v ? rgb : hsvRgb(h, s, v);
}

// View > layer status > label status fade: how lit a layer's label is, 1
// down to 0, from the tick its layer last acted (`end`, Infinity while
// something on it is still acting), the time on screen and the fade in
// ticks. The same two-tick hold as the afterglow, then linear, unstepped.
export function fadeLevel(end, at, fadeTicks, hold = 2) {
  const since = at - end;
  if (!(since >= hold)) return 1;
  if (!(fadeTicks > 0)) return 0;
  return Math.max(0, 1 - (since - hold) / fadeTicks);
}

// One pass over the entity table: each layer's member count and the centre
// of mass of its cells (each footprint's centre, weighted by its area), and
// -- when a layer is hidden -- a mask of the cells hidden entities cover,
// so items on hidden belts can be left undrawn.
export function layerStats(board, t) {
  const E = board.T.entity, S = E.STRIDE, ent = board.entities;
  const stats = new Map(t.list.map(l => [l.id, { n: 0, sx: 0, sy: 0, w: 0 }]));
  const anyHidden = t.list.some(l => !isVisible(t, l.id));
  const hidden = anyHidden ? new Uint8Array(board.width * board.height) : null;
  const orphans = new Set();
  const bg = stats.get(BACKGROUND);
  for (let r = 1; r < board.rows; r++) {
    const o = r * S;
    if (!ent[o + E.F_ALIVE]) continue;
    const id = ent[o + F_LAYER] | 0;
    let st = stats.get(id);
    if (!st) { orphans.add(id); st = stats.get(BACKGROUND); }
    const x = ent[o + E.F_ORIGIN_X], y = ent[o + E.F_ORIGIN_Y];
    const w = ent[o + E.F_W] || 1, h = ent[o + E.F_H] || 1;
    st.n++;
    // Background is counted but has no centre: it never has a label, and
    // the sum would be over most of the board for nothing.
    if (st !== bg) {
      st.sx += (x + w / 2) * w * h;
      st.sy += (y + h / 2) * w * h;
      st.w += w * h;
    }
    if (hidden && !isVisible(t, stats.has(id) ? id : BACKGROUND)) {
      for (let dy = 0; dy < h; dy++) hidden.fill(1, (y + dy) * board.width + x, (y + dy) * board.width + x + w);
    }
  }
  const centres = new Map();
  for (const [id, st] of stats) if (st.w) centres.set(id, [st.sx / st.w, st.sy / st.w]);
  return { counts: new Map([...stats].map(([id, st]) => [id, st.n])), centres, hidden, orphans };
}

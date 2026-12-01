// The board: the save's own arrays, plus render lists derived from them.
//
// The grid (H*W*4 int32) and the entity table (rows*STRIDE float32) are held
// exactly as the save stores them, so writing a save back later is a dump
// rather than a translation, and the Python app and this one read each
// other's files. Everything else here is *derived* and rebuilt by derive().

import { readNpz, writeNpz } from "./npz.js";
import { parseNotes } from "./notes.js";
import { F_LAYER, BACKGROUND, parseLayers, serialiseLayers, adoptOrphans, byId } from "./layers.js";
import { cleanScript } from "./script.js";
import { parseAudio } from "./audio-params.js";
import { F_BTN_VALUE, F_BTN_MODE, BUTTON_DEFAULT_VALUE, rawMode, rawWait, packMode } from "./button.js";
import { orientFor, isButtonType, authoredSize, chiralFor } from "./orient.js";

export const FORMAT_VERSION = 1;


// A Source's ASCII flag lives in the row slot a belt keeps its seed's
// on-flag in (Belt.F_SEED_ON, 24): nothing reads that slot on a Source --
// not this app's sim, not the desktop -- and it is outside the gate block
// (F_IN_VALUE + 4 * MAX_CHANNELS), which the worker's deltas copy whole
// into the screen's rows on every fire. A spare INPUT slot would have been
// overwritten by the worker's stale copy the first time the Source fired.
// In the row, it rides saves, snapshots, undo and copies for free; the
// desktop loads the save as a plain Source.
export const F_ASCII = 24;
function checkAsciiSlot(T) {
  const E = T.entity, gateEnd = T.sim.F_IN_VALUE + 4 * T.sim.MAX_CHANNELS;
  const src = Object.values(T.types).find(t => t.name === "source");
  if (E.F_SEED_ON !== F_ASCII || F_ASCII < gateEnd || F_ASCII >= E.STRIDE || (src && src.sim.n_in !== 0)) {
    throw new Error(`entity slot ${F_ASCII} is not free for a Source's ASCII flag`);
  }
}

// Where a machine keeps the value it emits: a Source in F_EMIT, a button
// (button.js) in F_BTN_VALUE; null for anything else. Both carry the ASCII
// flag (F_ASCII), and a button its mode (F_BTN_MODE).
export function emitSlot(T, td) {
  return td?.name === "source" ? T.entity.F_EMIT : td?.name === "button" ? F_BTN_VALUE : null;
}

// Which machines carry the ASCII flag (F_ASCII): those with a value (Source,
// Button) and the keyboard, whose flag says only how the board shows values
// while it is inspected (main.js asciiChars()). A keyboard emits character
// codes, so a fresh one starts with it on; everything else starts off.
export function hasAsciiFlag(T, td) {
  return emitSlot(T, td) !== null || td?.name === "keyboard";
}
export function asciiDefault(td) { return td?.name === "keyboard"; }

// Which machines carry the WAIT flag (button.js WAIT_BIT, in F_BTN_MODE):
// the button and the keyboard. A fresh keyboard waits (it emits what is
// typed, and nothing else); a fresh button does not (it answers every poll).
export function hasWait(td) { return td?.name === "button" || td?.name === "keyboard"; }
export function waitDefault(td) { return td?.name === "keyboard"; }

export class Board {
  constructor(T, arrays) {
    this.T = T;            // types.json
    this.arrays = arrays;  // every array from the save, kept for writing back
    const [w, h] = arrays.size.data;
    this.width = w;
    this.height = h;
    this.grid = arrays.grid.data;
    this.entities = arrays.entities.data;
    this.rows = arrays.entities.shape[0];
    // The row allocator, exactly as core/gameboard.py keeps it: rows come
    // off the free list first (popped from the end), then from next_row.
    // Row 0 is never handed out -- it means "none" in cells and partners.
    this.nextRow = arrays.next_row ? arrays.next_row.data[0] : 1;
    this.freeRows = arrays.free_rows ? Array.from(arrays.free_rows.data) : [];
    this.liveCount = arrays.live_count ? arrays.live_count.data[0] : 0;
    // The desktop's annotations (notes.js): text boxes this app draws and
    // edits, and anything else (strokes) carried through untouched. Their
    // own revision, because a label edit is not a board edit: it must not
    // restart the simulation, but it is an undo step.
    this.notes = parseNotes(arrays.annotations?.data);
    this.notesRev = 0;
    // Layers (layers.js): the table from the save, and each row's tag in
    // slot F_LAYER. Their own revision, like the labels': regrouping
    // entities is an undo step but not a board edit, so it does not restart
    // the simulation. `layersRev` moves only for what undo should record
    // (membership, names, colours); visibility and the sliders are view.
    if (T.entity.STRIDE <= F_LAYER || Object.entries(T.entity).some(([k, v]) => k !== "STRIDE" && v === F_LAYER)) {
      throw new Error(`entity slot ${F_LAYER} is not free for the layer tag`);
    }
    this.layers = parseLayers(arrays.layers?.data);
    adoptOrphans(this.layers, this.rowLayers());
    this.layersRev = 0;
    // A Source's ASCII flag (see F_ASCII): cosmetic, so its own revision --
    // an undo step and an autosave, never a restart of the simulation.
    checkAsciiSlot(T);
    this.styleRev = 0;
    // The save's audio settings (audio-params.js), or null if it has none.
    // main.js keeps this the dials in front of the player, so every save
    // writes them; not part of a snapshot, so undo never touches them.
    this.audio = parseAudio(arrays.audio?.data);
    this.audioRev = 0;
    // The save's interaction script (script.js), cleaned, or null. Not part
    // of a snapshot: undo never touches it. A malformed one is dropped.
    let sc = null;
    try { sc = arrays.script?.data ? cleanScript(JSON.parse(arrays.script.data)) : null; } catch { sc = null; }
    this.script = sc;
    this.derive();
  }

  static async fromNpz(T, arrayBuffer) {
    const a = await readNpz(arrayBuffer);
    for (const k of ["version", "size", "grid", "entities"]) {
      if (!a[k]) throw new Error(`save is missing '${k}'`);
    }
    const version = a.version.data[0];
    if (version !== FORMAT_VERSION) {
      throw new Error(`save is format ${version}, this viewer reads ${FORMAT_VERSION}`);
    }
    const stride = a.entities.shape[1];
    if (stride !== T.entity.STRIDE) {
      throw new Error(`entity rows are ${stride} wide, expected ${T.entity.STRIDE}`);
    }
    const [w, h] = a.size.data;
    const gs = a.grid.shape;
    if (gs[0] !== h || gs[1] !== w || gs[2] !== 4) {
      throw new Error(`grid shape ${gs} does not match size ${w}x${h}`);
    }
    return new Board(T, a);
  }

  // The board as a save file, laid out as core/persistence.py save() writes
  // it, so the desktop loads it and it loads here. Segment membership (.w)
  // is derived and saved as zero, as the desktop does. The annotations blob
  // is carried through untouched: this app does not draw notes, but a save
  // that went through it must not lose them.
  // `snap`, if given, is a Board.snapshot() to write instead of the board as
  // it stands -- the autosave writes the last stable state, never a
  // selection half-lifted off the board.
  async toNpz(snap = null) {
    const E = this.T.entity;
    const src = snap || this;
    const grid = snap ? expandGrid(snap, this.grid.length) : this.grid.slice();
    for (let i = 3; i < grid.length; i += 4) grid[i] = 0;
    const notes = snap ? snap.notes : JSON.stringify(this.notes);
    return writeNpz({
      version: { descr: "<i4", shape: [1], data: new Int32Array([FORMAT_VERSION]) },
      size: { descr: "<i4", shape: [2], data: new Int32Array([this.width, this.height]) },
      grid: { descr: "<i4", shape: [this.height, this.width, 4], data: grid },
      entities: { descr: "<f4", shape: [src.rows, E.STRIDE], data: snap ? expandEntities(snap, E.STRIDE) : src.entities },
      annotations: { descr: "<U", shape: [], data: notes },
      // The live table, even when writing a snapshot: its view flags are
      // not undo state, and a layer named only by a snapshot's rows comes
      // back as an orphan rather than being lost.
      layers: { descr: "<U", shape: [], data: serialiseLayers(this.layers) },
      next_row: { descr: "<i4", shape: [1], data: new Int32Array([src.nextRow]) },
      free_rows: { descr: "<i4", shape: [src.freeRows.length], data: new Int32Array(src.freeRows) },
      live_count: { descr: "<i4", shape: [1], data: new Int32Array([src.liveCount]) },
      ...(this.audio ? { audio: { descr: "<U", shape: [], data: JSON.stringify(this.audio) } } : {}),
      // An interaction script (script.js), when the board has one; the
      // desktop ignores the key, and a save without it has none.
      ...(this.script ? { script: { descr: "<U", shape: [], data: JSON.stringify(this.script) } } : {}),
    });
  }

  // What the board IS, as a hash: every occupied cell's position, type,
  // facing, footprint offset and flags, and a Source's value and a belt's
  // seed value. Not the row ids -- putting a selection back where it was can
  // take different rows, and that is no change -- and not gate channels,
  // which the simulation rewrites every tick. The audio selection resets
  // when this moves (main.js).
  contentHash() {
    const g = this.grid, E = this.T.entity, C = this.T.cell;
    const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
    let h = 2166136261 >>> 0;
    const mix = (v) => { h = Math.imul(h ^ (v | 0), 16777619) >>> 0; };
    for (let i = 0; i < g.length; i += 4) {
      const x = g[i];
      if (!x) continue;
      mix(i); mix(x & ((1 << C.ID_SHIFT) - 1)); mix(g[i + 1]); mix(g[i + 2] & ~C.GHOST_MASK);
      const row = this.cellId(x);
      const es = emitSlot(this.T, this.T.types[(x >> C.TYPE_SHIFT) & C.TYPE_MASK]);
      if (es !== null) { f32[0] = this.field(row, es); mix(u32[0]); }
      if (hasWait(this.T.types[(x >> C.TYPE_SHIFT) & C.TYPE_MASK])) mix(this.field(row, F_BTN_MODE));
      if (g[i + 2] & C.SEED_BIT) { f32[0] = this.field(row, E.F_SEED_VALUE); mix(u32[0]); }
    }
    return h;
  }

  // --- raw access -------------------------------------------------------

  cellX(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return this.grid[(y * this.width + x) * 4];
  }
  cellZ(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return 0;
    return this.grid[(y * this.width + x) * 4 + 2];
  }
  cellType(word) { return (word >> this.T.cell.TYPE_SHIFT) & this.T.cell.TYPE_MASK; }
  cellDir(word) { return (word >> this.T.cell.DIR_SHIFT) & this.T.cell.DIR_MASK; }
  cellId(word) { return (word >> this.T.cell.ID_SHIFT) & this.T.cell.ID_MASK; }
  field(row, f) { return this.entities[row * this.T.entity.STRIDE + f]; }
  // A Source's or a button's value (emitSlot()), else null.
  emitOf(row, td) { const es = emitSlot(this.T, td); return es === null ? null : this.field(row, es); }
  // A button's mode (button.js), else null.
  modeOf(row, td) { return td?.name === "button" ? rawMode(this.field(row, F_BTN_MODE)) : null; }
  // A button's authored size [aw, ah] (orient.js), else null. Its row's
  // F_W / F_H are the placed extent, the one source of truth.
  sizeOf(row, td = this.T.types[this.field(row, this.T.entity.F_TYPE) | 0]) {
    if (!isButtonType(td)) return null;
    const E = this.T.entity;
    return authoredSize(this.field(row, E.F_W) | 0, this.field(row, E.F_H) | 0, this.field(row, E.F_DIR) | 0);
  }
  // A row's placed orientation: its type's, or a button's at its own size.
  orientOfRow(row) {
    const E = this.T.entity, td = this.T.types[this.field(row, E.F_TYPE) | 0];
    return orientFor(td, this.field(row, E.F_DIR) | 0, !!this.field(row, E.F_FLIPPED), this.sizeOf(row, td));
  }
  // A button's or a keyboard's wait flag, else null.
  waitOf(row, td) { return hasWait(td) ? rawWait(this.field(row, F_BTN_MODE)) : null; }
  setField(row, f, v) { this.entities[row * this.T.entity.STRIDE + f] = v; }

  // The entity row covering cell (x, y), or -1. Every cell of a multi-cell
  // entity carries its row id, so this is one grid read.
  entityAt(x, y) {
    const w = this.cellX(x, y);
    if (this.cellType(w) === this.T.cell.TYPE_EMPTY) return -1;
    const row = this.cellId(w);
    return this.field(row, this.T.entity.F_ALIVE) ? row : -1;
  }

  // What the Status panel shows about a row. A fresh object each call:
  // like the desktop's views, never hold one across an edit.
  describe(row) {
    const E = this.T.entity;
    if (row < 0 || row >= this.rows || !this.field(row, E.F_ALIVE)) return null;
    const td = this.T.types[this.field(row, E.F_TYPE) | 0];
    if (!td) return null;
    return {
      row, td,
      x: this.field(row, E.F_ORIGIN_X) | 0,
      y: this.field(row, E.F_ORIGIN_Y) | 0,
      w: this.field(row, E.F_W) | 0,
      h: this.field(row, E.F_H) | 0,
      dir: this.field(row, E.F_DIR) | 0,
      flip: !!this.field(row, E.F_FLIPPED),
      emit: this.emitOf(row, td),
      ascii: hasAsciiFlag(this.T, td) ? !!this.field(row, F_ASCII) : null,
      mode: this.modeOf(row, td),
      wait: this.waitOf(row, td),
      size: this.sizeOf(row, td),
      chiral: td.kind === "structure" ? chiralFor(td, this.sizeOf(row, td)) : false,
      seedOn: td.kind === "belt" ? !!this.field(row, E.F_SEED_ON) : null,
      seedValue: td.kind === "belt" ? this.field(row, E.F_SEED_VALUE) : null,
    };
  }

  // --- placing things ----------------------------------------------------
  // Ports of Gameboard._claim_row / spawn / _stamp_footprint and
  // Engine.pair_under, so a board built here is the board the desktop would
  // have built. Callers check isFree() first, as the desktop's do.

  isFree(x, y) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return false;
    return this.cellType(this.cellX(x, y)) === this.T.cell.TYPE_EMPTY;
  }

  claimRow() {
    if (this.freeRows.length) return this.freeRows.pop();
    if (this.nextRow >= this.rows) this.grow();
    return this.nextRow++;
  }

  // Doubling, as the desktop's _grow(). Ids are row indices, so nothing moves.
  grow() {
    const S = this.T.entity.STRIDE;
    const next = new Float32Array(this.rows * 2 * S);
    next.set(this.entities);
    this.entities = next;
    this.rows *= 2;
    this.arrays.entities = { ...this.arrays.entities, shape: [this.rows, S], data: next };
  }

  // --- undo -------------------------------------------------------------
  // The whole editable state, copied: the grid, the entity table and the
  // row allocator. Everything else on a Board is derived from these. The
  // grid is kept SPARSE -- the occupied cells' indices and their four words
  // -- since a 512x512 grid is 4 MB and nearly all of it zero; a dense copy
  // made each snapshot about 6 MB, and 16 of them (history.js) too much for
  // a phone. Sparse, and with the entity table's zero tail trimmed,
  // cpu.npz's is about 0.6 MB.
  snapshot() {
    const g = this.grid, n = g.length >> 2;
    let count = 0;
    for (let c = 0; c < n; c++) {
      const i = c << 2;
      if (g[i] | g[i + 1] | g[i + 2] | g[i + 3]) count++;
    }
    const cells = new Int32Array(count), words = new Int32Array(count * 4);
    for (let c = 0, k = 0; c < n; c++) {
      const i = c << 2;
      if (g[i] | g[i + 1] | g[i + 2] | g[i + 3]) {
        cells[k] = c;
        words.set(g.subarray(i, i + 4), k * 4);
        k++;
      }
    }
    return {
      cells, words, entities: this.entities.slice(0, usedLength(this.entities)), rows: this.rows,
      nextRow: this.nextRow, freeRows: this.freeRows.slice(), liveCount: this.liveCount,
      notes: JSON.stringify(this.notes),
      layers: serialiseLayers(this.layers),
    };
  }

  // Put a snapshot back (copied again, so the snapshot stays reusable for a
  // later redo) and re-derive -- an edit like any other.
  restore(s) {
    const S = this.T.entity.STRIDE;
    this.grid.fill(0);
    scatterGrid(s, this.grid);
    this.entities = new Float32Array(s.rows * S);
    this.entities.set(s.entities);
    this.rows = s.rows;
    this.arrays.entities = { ...this.arrays.entities, shape: [this.rows, S], data: this.entities };
    this.nextRow = s.nextRow;
    this.freeRows = s.freeRows.slice();
    this.liveCount = s.liveCount;
    this.notes = JSON.parse(s.notes);
    this.notesRev++;
    // The snapshot's layers -- membership, names, colours -- but the view
    // as it stands: undo is not meant to re-hide a layer the player showed.
    const was = this.layers;
    this.layers = parseLayers(s.layers);
    for (const l of this.layers.list) {
      const w = byId(was, l.id);
      if (w) Object.assign(l, { visible: w.visible, active: w.active, tint: w.tint, label: w.label });
    }
    if (byId(this.layers, was.current)) this.layers.current = was.current;
    this.layers.showLabels = was.showLabels;
    adoptOrphans(this.layers, this.rowLayers());
    this.layersRev++;
    this.derive();
  }

  // A 1x1 entity (belt or underground end). Returns its row.
  spawn1(type, x, y, dir, { isExit = false, layer } = {}) {
    const E = this.T.entity, C = this.T.cell, S = E.STRIDE;
    const row = this.claimRow();
    this.entities.fill(0, row * S, (row + 1) * S);
    this.setField(row, E.F_ALIVE, 1);
    this.setField(row, E.F_TYPE, type);
    this.setField(row, E.F_ORIGIN_X, x);
    this.setField(row, E.F_ORIGIN_Y, y);
    this.setField(row, E.F_DIR, dir);
    this.setField(row, E.F_W, 1);
    this.setField(row, E.F_H, 1);
    if (type === C.TYPE_UNDER) this.setField(row, E.F_UNDER_IS_EXIT, isExit ? 1 : 0);
    this.tagLayer(row, layer);
    this.liveCount++;
    const i = (y * this.width + x) * 4;
    this.grid[i] = (dir << C.DIR_SHIFT) | (type << C.TYPE_SHIFT) | (row << C.ID_SHIFT);
    this.grid[i + 1] = 0;   // local offset (0, 0)
    this.grid[i + 2] = type === C.TYPE_UNDER && isExit ? C.UNDER_EXIT_BIT : 0;
    this.grid[i + 3] = 0;   // segment membership: derived by the desktop
    return row;
  }

  // A raw belt with an optional seed. `seed` null means no seed; a number
  // turns it on with that value, mirrored into .z as setSeed() does.
  spawnBelt(x, y, dir, seed = null, layer) {
    const E = this.T.entity, C = this.T.cell;
    const row = this.spawn1(C.TYPE_BELT, x, y, dir, { layer });
    if (seed !== null) {
      this.setField(row, E.F_SEED_ON, 1);
      this.setField(row, E.F_SEED_VALUE, seed);
      this.grid[(y * this.width + x) * 4 + 2] |= C.SEED_BIT | (seed > 0 ? C.SEED_POS_BIT : 0);
    }
    return row;
  }

  // The cells a machine of `type` would cover at `origin`, facing `dir`,
  // and which of them are not free. The footprint fills its bounding box,
  // so the box is the cell set (core/entity.py cells_for()).
  // `size`: a button's authored size (orient.js), null for the fresh one.
  footprint(type, [ox, oy], dir, flip, size = null) {
    const o = orientFor(this.T.types[type], dir, flip, size);
    const cells = [], blocked = [];
    for (let lx = 0; lx < o.w; lx++) {
      for (let ly = 0; ly < o.h; ly++) {
        const c = { x: ox + lx, y: oy + ly };
        cells.push(c);
        if (!this.isFree(c.x, c.y)) blocked.push(c);
      }
    }
    return { o, cells, blocked };
  }

  // Place a machine, all or nothing: one blocked cell and nothing is built,
  // as the desktop's StructureBuilder. Returns the row, or -1.
  //
  // Each cell's .y holds its offset within the PLACED footprint, which is
  // what Gameboard._stamp_footprint() writes and what the desktop renderer
  // un-places to find a port.
  // `wait` null: the type's default (waitDefault()). `size`: a button's
  // authored size, null for the fresh one; written as its placed F_W/F_H.
  spawnStructure(type, origin, dir, flip, { emit = null, ascii = null, mode = null, wait = null, size = null, derive = true, layer } = {}) {
    const E = this.T.entity, C = this.T.cell, S = E.STRIDE;
    const { o, blocked } = this.footprint(type, origin, dir, flip, size);
    if (blocked.length) return -1;
    const [ox, oy] = origin;
    const row = this.claimRow();
    this.entities.fill(0, row * S, (row + 1) * S);
    this.setField(row, E.F_ALIVE, 1);
    this.setField(row, E.F_TYPE, type);
    this.setField(row, E.F_ORIGIN_X, ox);
    this.setField(row, E.F_ORIGIN_Y, oy);
    this.setField(row, E.F_DIR, dir);
    this.setField(row, E.F_W, o.w);
    this.setField(row, E.F_H, o.h);
    this.setField(row, E.F_FLIPPED, flip ? 1 : 0);
    const es = emitSlot(this.T, this.T.types[type]);
    // `ascii` null: the type's default (asciiDefault()).
    if (hasAsciiFlag(this.T, this.T.types[type]) && (ascii ?? asciiDefault(this.T.types[type]))) this.setField(row, F_ASCII, 1);
    if (es !== null) {
      this.setField(row, es, emit ?? (es === F_BTN_VALUE ? BUTTON_DEFAULT_VALUE : 0));
    }
    const td = this.T.types[type];
    if (hasWait(td)) this.setField(row, F_BTN_MODE, packMode(td.name === "button" ? mode : 0, wait ?? waitDefault(td)));
    this.tagLayer(row, layer);
    this.liveCount++;
    const wordX = (dir << C.DIR_SHIFT) | (type << C.TYPE_SHIFT) | (row << C.ID_SHIFT);
    const wordZ = flip ? C.FLIP_BIT : 0;
    for (let lx = 0; lx < o.w; lx++) {
      for (let ly = 0; ly < o.h; ly++) {
        const i = ((oy + ly) * this.width + (ox + lx)) * 4;
        this.grid[i] = wordX;
        this.grid[i + 1] = (lx << C.LOCAL_SHIFT) | ly;
        this.grid[i + 2] = wordZ;
        this.grid[i + 3] = 0;
      }
    }
    if (derive) this.derive();
    return row;
  }

  // Link two underground ends, and mirror the pairing into both cells' .z.
  pairUnder(a, b) {
    const E = this.T.entity, C = this.T.cell;
    this.setField(a, E.F_UNDER_PARTNER, b);
    this.setField(b, E.F_UNDER_PARTNER, a);
    for (const r of [a, b]) {
      const x = this.field(r, E.F_ORIGIN_X) | 0, y = this.field(r, E.F_ORIGIN_Y) | 0;
      this.grid[(y * this.width + x) * 4 + 2] |= C.UNDER_PAIRED_BIT;
    }
  }

  // Drop the link from whatever was paired with `row` (Engine.unpair_under):
  // a surviving end left pointing at a freed row would draw a span to
  // nothing, and could re-pair wrongly once the row is reused.
  unpairUnder(row) {
    const E = this.T.entity, C = this.T.cell;
    if (!this.alive(row) || (this.field(row, E.F_TYPE) | 0) !== C.TYPE_UNDER) return;
    const other = this.field(row, E.F_UNDER_PARTNER) | 0;
    if (!other || !this.alive(other)) return;
    if ((this.field(other, E.F_UNDER_PARTNER) | 0) !== row) return;
    this.setField(other, E.F_UNDER_PARTNER, 0);
    const x = this.field(other, E.F_ORIGIN_X) | 0, y = this.field(other, E.F_ORIGIN_Y) | 0;
    this.grid[(y * this.width + x) * 4 + 2] &= ~C.UNDER_PAIRED_BIT;
  }

  // Every layer id the rows name.
  rowLayers() {
    const ids = new Set();
    for (let r = 1; r < this.rows; r++) if (this.field(r, this.T.entity.F_ALIVE)) ids.add(this.field(r, F_LAYER) | 0);
    return ids;
  }

  layerOf(row) { return this.field(row, F_LAYER) | 0; }

  // The layer a new entity goes on: `layer` if given (a selection going back
  // down keeps its own), else the current layer -- what a builder tool
  // places on.
  tagLayer(row, layer) {
    const id = Number.isInteger(layer) && byId(this.layers, layer) ? layer : this.layers.current;
    this.setField(row, F_LAYER, id);
  }

  // Move every entity on layer `from` to `to` (deleting a layer: its
  // entities go to Background). Not a board edit: no derive.
  retag(from, to = BACKGROUND) {
    let n = 0;
    for (let r = 1; r < this.rows; r++) {
      if (this.field(r, this.T.entity.F_ALIVE) && (this.field(r, F_LAYER) | 0) === from) { this.setField(r, F_LAYER, to); n++; }
    }
    return n;
  }

  alive(row) { return row > 0 && row < this.rows && !!this.field(row, this.T.entity.F_ALIVE); }

  // Gameboard.despawn(): clear every cell, zero the row, free it.
  despawn(row) {
    const E = this.T.entity, S = E.STRIDE;
    if (!this.alive(row)) return;
    const x = this.field(row, E.F_ORIGIN_X) | 0, y = this.field(row, E.F_ORIGIN_Y) | 0;
    const w = this.field(row, E.F_W) | 0, h = this.field(row, E.F_H) | 0;
    for (let lx = 0; lx < w; lx++) {
      for (let ly = 0; ly < h; ly++) this.grid.fill(0, ((y + ly) * this.width + x + lx) * 4, ((y + ly) * this.width + x + lx + 1) * 4);
    }
    this.entities.fill(0, row * S, (row + 1) * S);
    this.freeRows.push(row);
    this.liveCount--;
  }

  // Engine.erase() for a set of rows: unpair, despawn, derive once.
  eraseRows(rows) {
    for (const r of rows) { this.unpairUnder(r); this.despawn(r); }
    this.derive();
  }

  // Rows as stamp entries in ABSOLUTE coordinates (dx, dy = the origin).
  // An underground's partner becomes an index into the result when the
  // partner is among `rows`, else null -- core/clipboard.py capture().
  capture(rows) {
    const E = this.T.entity, C = this.T.cell;
    const index = new Map(rows.map((r, i) => [r, i]));
    return rows.map((r) => {
      const type = this.field(r, E.F_TYPE) | 0;
      const td = this.T.types[type];
      const partner = type === C.TYPE_UNDER ? this.field(r, E.F_UNDER_PARTNER) | 0 : 0;
      return {
        type: td.name,
        dx: this.field(r, E.F_ORIGIN_X) | 0, dy: this.field(r, E.F_ORIGIN_Y) | 0,
        dir: this.field(r, E.F_DIR) | 0, flip: !!this.field(r, E.F_FLIPPED),
        exit: type === C.TYPE_UNDER && !!this.field(r, E.F_UNDER_IS_EXIT),
        partner: partner && index.has(partner) ? index.get(partner) : null,
        emit: this.emitOf(r, td),
        ascii: hasAsciiFlag(this.T, td) && !!this.field(r, F_ASCII),
        mode: this.modeOf(r, td),
        wait: this.waitOf(r, td),
        size: this.sizeOf(r, td),
        seed: td.kind === "belt" && this.field(r, E.F_SEED_ON) ? this.field(r, E.F_SEED_VALUE) : null,
        layer: this.field(r, F_LAYER) | 0,
      };
    });
  }

  // Can entry `e` (a stamp entry) go at origin (x, y)? Returns its blocked
  // cells; empty means yes.
  entryBlocked(e, x, y) {
    const t = this.typeId(e.type);
    const o = orientFor(this.T.types[t], e.dir, e.flip, e.size);
    const out = [];
    for (let lx = 0; lx < o.w; lx++) {
      for (let ly = 0; ly < o.h; ly++) if (!this.isFree(x + lx, y + ly)) out.push({ x: x + lx, y: y + ly });
    }
    return out;
  }

  typeId(name) {
    if (!this._typeIds) {
      this._typeIds = new Map(Object.entries(this.T.types).map(([id, td]) => [td.name, Number(id)]));
    }
    return this._typeIds.get(name);
  }

  // Place stamp entries, each at its own absolute origin `at[i]`, PARTIALLY:
  // every entry that fits is placed and any that clashes is skipped -- the
  // desktop's shift-click paste. Then pairs: first the stamp's own (both
  // ends placed), then each remaining unpaired end with its nearest
  // candidate, the order Engine.commit_ghosts() uses so a pasted exit cannot
  // be grabbed by an unrelated entrance at the paste site. Returns the set
  // of indices placed.
  placeEntries(entries, at, { derive = true } = {}) {
    const C = this.T.cell;
    const rows = new Map();
    entries.forEach((e, i) => {
      const [x, y] = at[i];
      if (this.entryBlocked(e, x, y).length) return;
      const t = this.typeId(e.type);
      let row;
      // An entry's own layer if it has one (a selection going back down);
      // none (a copy being pasted) puts it on the current layer.
      if (t === C.TYPE_BELT) row = this.spawnBelt(x, y, e.dir, e.seed ?? null, e.layer);
      else if (t === C.TYPE_UNDER) row = this.spawn1(t, x, y, e.dir, { isExit: e.exit, layer: e.layer });
      else row = this.spawnStructure(t, [x, y], e.dir, e.flip, { emit: e.emit, ascii: !!e.ascii, mode: e.mode ?? null, wait: e.wait ?? null, size: e.size ?? null, derive: false, layer: e.layer });
      rows.set(i, row);
    });
    const E = this.T.entity;
    for (const [i, row] of rows) {
      const p = entries[i].partner;
      if (p !== null && p !== undefined && rows.has(p) && !this.field(row, E.F_UNDER_PARTNER)) {
        this.pairUnder(row, rows.get(p));
      }
    }
    for (const [i, row] of rows) {
      if (this.typeId(entries[i].type) !== C.TYPE_UNDER || this.field(row, E.F_UNDER_PARTNER)) continue;
      const mate = this.findUnderPartner(at[i][0], at[i][1], entries[i].dir, entries[i].exit);
      if (mate > 0) this.pairUnder(row, mate);
    }
    if (derive) this.derive();
    return new Set(rows.keys());
  }

  // A belt-like cell as segtrace.js's node(): belt or underground end, or
  // null. An underground's partner is its row's partner, if alive.
  beltNode(x, y) {
    const E = this.T.entity, C = this.T.cell;
    const w = this.cellX(x, y), t = this.cellType(w);
    if (t !== C.TYPE_BELT && t !== C.TYPE_UNDER) return null;
    const row = this.cellId(w);
    if (!this.alive(row)) return null;
    const dir = this.cellDir(w);
    if (t === C.TYPE_BELT) return { kind: "belt", dir, exit: false, partner: null, key: row, row };
    const p = this.field(row, E.F_UNDER_PARTNER) | 0;
    const partner = p && this.alive(p) && (this.field(p, E.F_UNDER_PARTNER) | 0) === row
      ? [this.field(p, E.F_ORIGIN_X) | 0, this.field(p, E.F_ORIGIN_Y) | 0] : null;
    return { kind: "under", dir, exit: !!this.field(row, E.F_UNDER_IS_EXIT), partner, key: row, row };
  }

  // Engine.find_under_partner(): the nearest unpaired end of the opposite
  // role with the same facing, looking upstream from a new exit and
  // downstream from a new entrance. Nothing in between blocks.
  findUnderPartner(x, y, dir, isExit) {
    const E = this.T.entity, C = this.T.cell;
    const [sx, sy] = C.DIR_STEPS[dir];
    const sign = isExit ? -1 : 1;
    for (let d = 1; d <= this.T.under.MAX_SPAN; d++) {
      const cx = x + sx * sign * d, cy = y + sy * sign * d;
      if (cx < 0 || cy < 0 || cx >= this.width || cy >= this.height) break;
      const row = this.entityAt(cx, cy);
      if (row < 0 || (this.field(row, E.F_TYPE) | 0) !== C.TYPE_UNDER) continue;
      if (!!this.field(row, E.F_UNDER_IS_EXIT) === isExit) continue;
      if ((this.field(row, E.F_DIR) | 0) !== dir || this.field(row, E.F_UNDER_PARTNER)) continue;
      return row;
    }
    return -1;
  }

  // Build a planner.js plan: belts, then each underground pair. Blocked and
  // buried cells place nothing. Returns how many entities were placed.
  buildPlan(plan, { derive = true } = {}) {
    const C = this.T.cell;
    const rows = new Map();   // path index -> row
    plan.cells.forEach((c, i) => {
      if (c.kind === "blocked" || c.kind === "buried") return;
      if (!this.isFree(c.x, c.y)) return;   // the plan is stale; never overwrite
      rows.set(i, c.kind === "belt"
        ? this.spawn1(C.TYPE_BELT, c.x, c.y, c.dir)
        : this.spawn1(C.TYPE_UNDER, c.x, c.y, c.dir, { isExit: c.kind === "exit" }));
    });
    // Only pair ends that both got built: a survivor pointing at a row that
    // was never created is the dangling state the desktop guards against.
    for (const [a, e] of plan.pairs) {
      if (rows.has(a) && rows.has(e)) this.pairUnder(rows.get(a), rows.get(e));
    }
    if (derive) this.derive();
    return rows.size;
  }

  // Turn a placed belt to face `dir`, in place: the row is kept, so its seed
  // travels with the turn, as the desktop's empty-hand R does
  // (Engine._restamp_turned). The facing lives in the row and in the cell's
  // .x, and both are written. Does not derive(): the caller's edit does.
  turnBelt(row, dir) {
    const E = this.T.entity, C = this.T.cell;
    this.setField(row, E.F_DIR, dir);
    const x = this.field(row, E.F_ORIGIN_X) | 0, y = this.field(row, E.F_ORIGIN_Y) | 0;
    const i = (y * this.width + x) * 4;
    this.grid[i] = (this.grid[i] & ~(C.DIR_MASK << C.DIR_SHIFT)) | (dir << C.DIR_SHIFT);
  }

  // --- per-instance settings ---------------------------------------------
  // Same fields the desktop's Status window writes, so a save made here
  // loads there with the setting intact.

  setEmit(row, value) {
    const es = emitSlot(this.T, this.T.types[this.field(row, this.T.entity.F_TYPE) | 0]);
    if (es === null) return;
    this.setField(row, es, value);
    this.derive();
  }

  // A button's mode (button.js). An edit, like its value: the sim reads it,
  // and a fresh start is what tells the worker.
  setButtonMode(row, mode) {
    if (this.T.types[this.field(row, this.T.entity.F_TYPE) | 0]?.name !== "button") return;
    this.setField(row, F_BTN_MODE, packMode(mode, rawWait(this.field(row, F_BTN_MODE))));
    this.derive();
  }

  // A button's or a keyboard's wait flag (button.js WAIT_BIT). An edit, like
  // the mode beside it: the sim reads it. Setting what it already has is no
  // change and does not restart the simulation.
  setWait(row, on) {
    const td = this.T.types[this.field(row, this.T.entity.F_TYPE) | 0];
    if (!hasWait(td)) return false;
    const raw = this.field(row, F_BTN_MODE);
    if (rawWait(raw) === !!on) return false;
    this.setField(row, F_BTN_MODE, packMode(td.name === "button" ? rawMode(raw) : 0, !!on));
    this.derive();
    return true;
  }

  // An ASCII source is an ordinary Source that draws its value as a
  // character. The engine never reads the flag, so turning it on or off is
  // not a board edit: no derive(), no restart -- the render list is patched
  // in place and `styleRev` makes it an undo step and an autosave.
  isAscii(row) { return !!this.field(row, F_ASCII); }
  setAscii(row, on) {
    if (this.isAscii(row) === !!on) return false;
    this.setField(row, F_ASCII, on ? 1 : 0);
    const s = this.structs?.find(x => x.row === row);
    if (s) s.ascii = !!on;
    this.styleRev++;
    return true;
  }

  // The seed's on-flag and sign are mirrored into the cell's .z, because
  // the desktop renderer reads them from the grid with no row lookup. A
  // row-only write would leave the desktop drawing a stale tint.
  setSeed(row, on, value) {
    const E = this.T.entity, C = this.T.cell;
    this.setField(row, E.F_SEED_ON, on ? 1 : 0);
    this.setField(row, E.F_SEED_VALUE, value);
    const x = this.field(row, E.F_ORIGIN_X) | 0, y = this.field(row, E.F_ORIGIN_Y) | 0;
    const i = (y * this.width + x) * 4 + 2;
    let z = this.grid[i] & ~(C.SEED_BIT | C.SEED_POS_BIT);
    if (on) z |= C.SEED_BIT | (value > 0 ? C.SEED_POS_BIT : 0);
    this.grid[i] = z;
    this.derive();
  }

  // --- derived render lists --------------------------------------------

  // Every edit ends here, so this is also where the simulation learns the
  // board changed: sim.js rebuilds (and starts fresh) when `revision` moves.
  derive() {
    this.revision = (this.revision || 0) + 1;
    const { T } = this;
    const E = T.entity, C = T.cell;
    const belts = [], unders = [], structs = [];
    const W = this.width;
    // Per cell: bitmask of world directions a structure output port emits
    // toward from that cell. Lets a belt see a machine feeding it.
    this.portOut = new Map();
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

    for (let r = 0; r < this.rows; r++) {
      if (!this.field(r, E.F_ALIVE)) continue;
      const type = this.field(r, E.F_TYPE) | 0;
      const td = T.types[type];
      if (!td) continue;
      const x = this.field(r, E.F_ORIGIN_X) | 0;
      const y = this.field(r, E.F_ORIGIN_Y) | 0;
      const dir = this.field(r, E.F_DIR) | 0;
      const flip = this.field(r, E.F_FLIPPED) ? 1 : 0;
      const o = td.kind === "structure" ? orientFor(td, dir, flip, this.sizeOf(r, td)) : td.orient[`${dir}${flip}`];
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + o.w); maxY = Math.max(maxY, y + o.h);

      if (td.kind === "belt") {
        const z = this.cellZ(x, y);
        belts.push({ row: r, x, y, dir, inDir: -1,
          seed: (z & C.SEED_BIT) ? ((z & C.SEED_POS_BIT) ? 1 : -1) : 0 });
      } else if (td.kind === "under") {
        unders.push({ row: r, x, y, dir,
          exit: !!this.field(r, E.F_UNDER_IS_EXIT),
          partner: this.field(r, E.F_UNDER_PARTNER) | 0, span: null });
      } else {
        structs.push({ row: r, type, x, y, dir, flip, w: o.w, h: o.h, o, size: this.sizeOf(r, td),
          emit: this.emitOf(r, td),
          ascii: hasAsciiFlag(this.T, td) && !!this.field(r, F_ASCII),
          button: td.name === "button" });
        for (const [lx, ly, f] of o.outputs) {
          const k = (y + ly) * W + (x + lx);
          this.portOut.set(k, (this.portOut.get(k) || 0) | (1 << f));
        }
      }
    }

    for (const b of belts) b.inDir = this.incoming(b.x, b.y, b.dir);
    for (const u of unders) {
      // A paired entrance owns the span; the exit is found through the row.
      if (u.exit || !u.partner) continue;
      if (!this.field(u.partner, E.F_ALIVE)) continue;
      u.span = [this.field(u.partner, E.F_ORIGIN_X) | 0,
                this.field(u.partner, E.F_ORIGIN_Y) | 0];
    }

    this.belts = belts;
    this.unders = unders;
    this.structs = structs;
    this.bounds = isFinite(minX) ? { minX, minY, maxX, maxY } : null;
    this.count = belts.length + unders.length + structs.length;
  }

  // Does the cell at (nx, ny) emit toward direction `d` (i.e. at us)?
  emitsToward(nx, ny, d) {
    const C = this.T.cell;
    const w = this.cellX(nx, ny);
    const t = this.cellType(w);
    if (t === C.TYPE_EMPTY) return false;
    if (t === C.TYPE_BELT) return this.cellDir(w) === d;
    if (t === C.TYPE_UNDER) {
      // Only an exit surfaces; an entrance is diving.
      return !!(this.cellZ(nx, ny) & C.UNDER_EXIT_BIT) && this.cellDir(w) === d;
    }
    const m = this.portOut.get(ny * this.width + nx) || 0;
    return !!(m & (1 << d));
  }

  // Which side a belt takes from: core/segments.py take_dir(). Straight
  // through first, then counter-clockwise from the facing. The cell we
  // output into is never a source.
  incoming(x, y, facing, emits = (nx, ny, d) => this.emitsToward(nx, ny, d)) {
    const S = this.T.cell.DIR_STEPS;
    let mask = 0;
    for (let d = 0; d < 4; d++) {
      if (d === facing) continue;
      const nx = x + S[d][0], ny = y + S[d][1];
      if (emits(nx, ny, (d + 2) % 4)) mask |= 1 << d;
    }
    if (!mask) return -1;
    const behind = (facing + 2) % 4;
    if (mask & (1 << behind)) return behind;
    for (let i = 0; i < 4; i++) {
      const d = (facing + i) % 4;
      if (mask & (1 << d)) return d;
    }
    return -1;
  }
}

// The entity table grows by doubling, so its tail is mostly zero rows: a
// snapshot keeps it only up to the last non-zero value.
// Compared as bits, so a -0 is kept.
function usedLength(a) {
  const bits = new Uint32Array(a.buffer, a.byteOffset, a.length);
  let n = a.length;
  while (n > 0 && bits[n - 1] === 0) n--;
  return n;
}

function expandEntities(s, stride) {
  const out = new Float32Array(s.rows * stride);
  out.set(s.entities);
  return out;
}

// A snapshot's sparse grid (Board.snapshot()) written into `grid`, which
// must already be zero.
function scatterGrid(s, grid) {
  const { cells, words } = s;
  for (let k = 0; k < cells.length; k++) grid.set(words.subarray(k * 4, k * 4 + 4), cells[k] * 4);
}

function expandGrid(s, length) {
  const grid = new Int32Array(length);
  scatterGrid(s, grid);
  return grid;
}

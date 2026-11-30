// Resizable buttons (resizable_buttons.md): a button's ports come from its
// own size, through orient.js, everywhere -- the board, the sim, stamps.
// These hold the port rule at every size, facing and flip; that the sim and
// the board agree about a resized button's ports (the refactor's failure
// mode: one of them reading the type's 3 x 3 table); that a resized button
// actually connects where its ports are, by driving a poll through it; and
// that the size travels through a capture, a paste, turns and mirrors.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { installWebTypes } from "../webtypes.js";
import { BUTTON_TYPE, BTN_TOGGLE, BUTTON_SIZE, buttonOrient, buttonChiral, clampSide, BUTTON_MAX_SIDE } from "../button.js";
import { orientFor, authoredSize, chiralFor, shapeKey } from "../orient.js";
import { rotated, mirrored, makeStamp, entrySize } from "../stamp.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const BTN = T.types[BUTTON_TYPE];
const STEP = [[1, 0], [0, 1], [-1, 0], [0, -1]];

function blank(W = 48, H = 48, rows = 256) {
  return new Board(T, {
    version: { data: new Int32Array([1]), shape: [1] },
    size: { data: new Int32Array([W, H]), shape: [2] },
    grid: { data: new Int32Array(W * H * 4), shape: [H, W, 4] },
    entities: { data: new Float32Array(rows * T.entity.STRIDE), shape: [rows, T.entity.STRIDE] },
  });
}

const SIZES = [];
for (let aw = 1; aw <= 6; aw++) for (let ah = 1; ah <= 6; ah++) SIZES.push([aw, ah]);

test("the port rule at every size, facing and flip", () => {
  for (const [aw, ah] of SIZES) {
    for (let d = 0; d < 4; d++) {
      for (const fl of [false, true]) {
        const o = buttonOrient(aw, ah, d, fl);
        assert.deepEqual([o.w, o.h], d % 2 ? [ah, aw] : [aw, ah], `${aw}x${ah} d${d}: the placed extent`);
        assert.equal(o.inputs.length, 1); assert.equal(o.outputs.length, 1);
        assert.deepEqual(o.pass, []);
        const [ix, iy, fi] = o.inputs[0], [ox, oy, fo] = o.outputs[0];
        assert.equal(fo, d, "out along the facing");
        assert.equal(fi, (d + 2) % 4, "in against it");
        // A port always faces OUT of the footprint (the desktop's invariant).
        for (const [x, y, f] of [o.inputs[0], o.outputs[0]]) {
          assert.ok(x >= 0 && y >= 0 && x < o.w && y < o.h, "the port's cell is in the footprint");
          const nx = x + STEP[f][0], ny = y + STEP[f][1];
          assert.ok(nx < 0 || ny < 0 || nx >= o.w || ny >= o.h, `${aw}x${ah} d${d} f${fl}: faces out`);
        }
        // Straight across: the same row (along the facing) at opposite ends.
        if (d % 2 === 0) { assert.equal(iy, oy); assert.equal(Math.abs(ix - ox), aw - 1); }
        else { assert.equal(ix, ox); assert.equal(Math.abs(iy - oy), aw - 1); }
      }
      // Authored (facing +X, unflipped) the ports sit on the middle row --
      // for an even height the LOWER middle row, so a flip has the upper.
      if (d === 0) {
        assert.equal(buttonOrient(aw, ah, 0, false).inputs[0][1], Math.floor((ah - 1) / 2), `${aw}x${ah}: the lower middle row`);
        assert.equal(buttonOrient(aw, ah, 0, true).inputs[0][1], Math.ceil((ah - 1) / 2), `${aw}x${ah}: flipped, the upper`);
      }
      // Flip is the identity exactly when the authored height is odd.
      const a = buttonOrient(aw, ah, d, false), b = buttonOrient(aw, ah, d, true);
      assert.equal(JSON.stringify(a) === JSON.stringify(b), ah % 2 === 1, `${aw}x${ah} d${d}: flip`);
      assert.equal(buttonChiral([aw, ah]), ah % 2 === 0);
      assert.equal(chiralFor(BTN, [aw, ah]), ah % 2 === 0);
    }
  }
  // The type's own table is the fresh 3 x 3, so a button with no size and
  // one sized 3 x 3 are the same machine.
  for (let d = 0; d < 4; d++) for (const fl of [0, 1]) {
    assert.deepEqual(orientFor(BTN, d, fl), orientFor(BTN, d, fl, [3, 3]));
  }
  assert.deepEqual(BUTTON_SIZE, [3, 3]);
  assert.equal(clampSide(0), 1); assert.equal(clampSide(999), BUTTON_MAX_SIDE); assert.equal(BUTTON_MAX_SIDE, 64);
  // A geometry key tells sizes apart, and a size-less one is the type's own.
  assert.notEqual(shapeKey(0, 0, [3, 3]), shapeKey(0, 0, [5, 2]));
  assert.equal(shapeKey(1, 1, null), "11");
});

test("the row holds the size: placed extent, authored by its facing", () => {
  const b = blank();
  for (let d = 0; d < 4; d++) {
    const row = b.spawnStructure(BUTTON_TYPE, [4 + d * 10, 4], d, false, { size: [5, 2] });
    assert.ok(row > 0);
    const i = b.describe(row);
    assert.deepEqual([i.w, i.h], d % 2 ? [2, 5] : [5, 2]);
    assert.deepEqual(i.size, [5, 2], "the authored size is the same at every facing");
    assert.deepEqual(authoredSize(i.w, i.h, d), [5, 2]);
    assert.equal(i.chiral, true, "an even height mirrors");
    // Every cell of the footprint is the button's.
    for (let x = 0; x < i.w; x++) for (let y = 0; y < i.h; y++) assert.equal(b.entityAt(i.x + x, i.y + y), row);
  }
  const fresh = b.spawnStructure(BUTTON_TYPE, [4, 30], 0, false, {});
  assert.deepEqual(b.describe(fresh).size, [3, 3]);
  assert.equal(b.describe(fresh).chiral, false);
  assert.equal(b.sizeOf(b.spawnStructure(Number(Object.keys(T.types).find(k => T.types[k].name === "shear")), [20, 30], 0, false, {})), null);
});

test("the sim and the board agree about a resized button's ports", () => {
  const b = blank(96, 96, 512);
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const rows = [];
  for (let k = 0; k < 40; k++) {
    const size = [1 + rnd(8), 1 + rnd(8)], d = rnd(4), fl = !!rnd(2);
    const row = b.spawnStructure(BUTTON_TYPE, [(k % 8) * 11 + 1, Math.floor(k / 8) * 11 + 1], d, fl, { size, derive: false });
    assert.ok(row > 0);
    rows.push({ row, size, d, fl });
  }
  b.derive();
  const sim = new Sim(T, b);
  for (const { row, size, d, fl } of rows) {
    const want = buttonOrient(size[0], size[1], d, fl);
    assert.deepEqual(b.orientOfRow(row), want, "the board");
    assert.deepEqual(sim.orientOf(row), want, "the sim");
    // And the gate the sim built has its port faces there.
    const g = sim.gates.find(x => x.row === row);
    const [ox, oy] = sim.originOf(row);
    assert.deepEqual(g.inFaces.map(p => [p.x - ox, p.y - oy, p.face]), want.inputs);
    assert.deepEqual(g.outFaces.map(p => [p.x - ox, p.y - oy, p.face]), want.outputs);
  }
});

// A seeded belt against the input and a belt leading off the output: the
// seed's item pops into the input, the (toggled-on) button answers with its
// value, and the answer lands on the output belt. Proves the button is
// wired at its real ports -- a 3 x 3 reading would miss both belts.
test("a resized button connects where its ports are, at every facing and flip", () => {
  for (const size of [[5, 2], [1, 1], [2, 3], [4, 4], [7, 1], [1, 6]]) {
    for (let d = 0; d < 4; d++) {
      for (const fl of [false, true]) {
        const b = blank();
        const row = b.spawnStructure(BUTTON_TYPE, [20, 20], d, fl, { size, emit: 7, mode: BTN_TOGGLE, derive: false });
        const o = b.orientOfRow(row);
        const [ix, iy, fi] = o.inputs[0], [ox, oy, fo] = o.outputs[0];
        const inCell = [20 + ix + STEP[fi][0], 20 + iy + STEP[fi][1]];
        const outCell = [20 + ox + STEP[fo][0], 20 + oy + STEP[fo][1]];
        assert.ok(b.spawnBelt(inCell[0], inCell[1], (fi + 2) % 4, 3) > 0, "the feeding belt");
        assert.ok(b.spawnBelt(outCell[0], outCell[1], fo) > 0, "the taking belt");
        b.spawnBelt(outCell[0] + STEP[fo][0], outCell[1] + STEP[fo][1], fo);
        b.derive();
        const sim = new Sim(T, b);
        sim.press(row, 1);
        for (let t = 0; t < 12; t++) sim.step();
        const seg = sim.order.find(s => s.cells.some(([x, y]) => x === outCell[0] && y === outCell[1]));
        const items = [];
        for (let k = seg.head; k < seg.tail; k++) items.push(seg.payload[k % seg.cap]);
        assert.deepEqual(items, [7], `${size} d${d} flip ${fl}: the answer came out`);
      }
    }
  }
});

test("the size travels: capture, paste, turns and mirrors", () => {
  const b = blank();
  const row = b.spawnStructure(BUTTON_TYPE, [10, 10], 1, false, { size: [5, 2] });
  const [e] = b.capture([row]);
  assert.deepEqual(e.size, [5, 2]);
  assert.deepEqual(entrySize(T, e), { w: 2, h: 5 }, "placed at facing +Y");
  // Pasted elsewhere, it is the same size.
  const placed = b.placeEntries([e], [[30, 30]]);
  assert.equal(placed.size, 1);
  const r2 = b.entityAt(30, 30);
  assert.deepEqual(b.describe(r2).size, [5, 2]);
  assert.deepEqual([b.describe(r2).w, b.describe(r2).h], [2, 5]);
  // A stamp of it: four quarter turns come home; each keeps the size.
  let s = makeStamp(T, [{ ...e, dx: 0, dy: 0 }]).stamp;
  const s0 = JSON.stringify(s);
  for (let i = 0; i < 4; i++) {
    s = rotated(T, s, true);
    assert.deepEqual(s.entries[0].size, [5, 2]);
    const { w, h } = entrySize(T, s.entries[0]);
    assert.deepEqual([s.w, s.h], [w, h], "the stamp's box is the button's");
  }
  assert.equal(JSON.stringify(s), s0);
  // A mirror toggles the flip only when the height is even.
  const even = mirrored(T, makeStamp(T, [{ ...e, dx: 0, dy: 0 }]).stamp).entries[0];
  assert.equal(even.flip, !e.flip);
  const odd = { ...e, size: [4, 3] };
  assert.equal(mirrored(T, makeStamp(T, [{ ...odd, dx: 0, dy: 0 }]).stamp).entries[0].flip, odd.flip);
  // A stamp entry from before sizes (none) is a fresh 3 x 3.
  const old = { ...e, size: undefined, dir: 0 };
  assert.deepEqual(entrySize(T, old), { w: 3, h: 3 });
  assert.equal(b.placeEntries([old], [[2, 40]]).size, 1);
  assert.deepEqual(b.describe(b.entityAt(2, 40)).size, [3, 3]);
});

test("a resize is part of the board's content", () => {
  const b = blank();
  const row = b.spawnStructure(BUTTON_TYPE, [10, 10], 0, false, {});
  const h0 = b.contentHash();
  const [e] = b.capture([row]);
  b.eraseRows([row]);
  b.placeEntries([{ ...e, size: [4, 3] }], [[10, 10]]);
  assert.notEqual(b.contentHash(), h0, "a resized button is a different board");
});

// The die shot's optics (dieoptics.js) and its cell encoding (dieshot.js
// buildCells()): the thin-film reflectance against its reference, the
// physical limits, the white balance, the oxide colour chart, and what a
// cell carries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { reflectance, reflect2, index, buildLut, lutAt, ROWS, LUT_W, toSrgb, N_OXIDE, N_NITRIDE } from "../dieoptics.js";
import { DIE_DEFAULTS, DIE_PRESETS, DIE_SPEC, cleanDie } from "../dieparams.js";

test("the fast two-film path agrees with the transfer matrix", () => {
  for (const mat of ["si", "al", "poly", "cu"]) {
    for (const l of [400, 550, 700]) {
      for (const [t1, t2] of [[0, 0], [0, 120], [80, 640], [600, 1500]]) {
        for (const s0 of [0, 0.3]) {
          const [n, k] = index(mat, l);
          const ref = reflectance([[[N_NITRIDE, 0], t1], [[N_OXIDE, 0], t2]], [n, k], l, s0);
          const fast = reflect2(N_NITRIDE, t1, N_OXIDE, t2, n, k, l, s0);
          assert.ok(Math.abs(ref - fast) < 1e-9, `${mat} ${l} ${t1} ${t2} ${s0}: ${ref} vs ${fast}`);
        }
      }
    }
  }
});

test("reflectance is physical: in 0..1, a film of zero thickness changes nothing", () => {
  for (const mat of ["si", "al", "au", "tin"]) {
    for (let l = 380; l <= 780; l += 40) {
      const [n, k] = index(mat, l);
      const bare = reflectance([], [n, k], l, 0);
      assert.ok(Math.abs(reflectance([[[N_OXIDE, 0], 0]], [n, k], l, 0) - bare) < 1e-12);
      for (let t = 0; t < 3000; t += 137) {
        const r = reflectance([[[N_OXIDE, 0], t]], [n, k], l, 0);
        assert.ok(r >= 0 && r <= 1, `${mat} ${l} ${t}: ${r}`);
      }
    }
  }
  // Aluminium is a good mirror, silicon a poor one.
  const al = reflectance([], index("al", 550), 550, 0), si = reflectance([], index("si", 550), 550, 0);
  assert.ok(al > 0.88 && al < 0.95, `aluminium ${al}`);
  assert.ok(si > 0.3 && si < 0.42, `silicon ${si}`);
});

test("white balance: bare aluminium under its own light reads neutral", () => {
  const opts = { lampK: 3200, wbK: 3200, na: 0.15 };
  const lut = buildLut(opts);
  assert.equal(lut.length, ROWS.length * LUT_W * 4);
  const [r, g, b] = lutAt(lut, opts, "bare", 0);
  assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 0.03, `${r} ${g} ${b}`);
  // A warmer lamp than the camera's balance reads warm.
  const warm = buildLut({ lampK: 2600, wbK: 4000, na: 0.15 });
  const [wr, , wb] = lutAt(warm, { }, "bare", 0);
  assert.ok(wr > wb * 1.2, `${wr} ${wb}`);
});

test("oxide on silicon walks the standard colour chart", () => {
  const opts = { lampK: 5500, wbK: 5500, na: 0.1 };
  const lut = buildLut(opts);
  const hue = (t) => {
    const [r, g, b] = lutAt(lut, opts, "si", t).map(toSrgb);
    return { r, g, b };
  };
  // ~100 nm: blue; ~200 nm: pale khaki/green; ~300 nm: blue again.
  let c = hue(100); assert.ok(c.b > c.r && c.b > c.g, JSON.stringify(c));
  c = hue(200); assert.ok(c.g > c.b, JSON.stringify(c));
  c = hue(300); assert.ok(c.b > c.r && c.b > c.g, JSON.stringify(c));
});

test("the dials: every spec row is a default, every preset key is a dial, cleaning repairs", () => {
  for (const [k] of DIE_SPEC) if (k !== "---") assert.ok(k in DIE_DEFAULTS, k);
  for (const p of Object.values(DIE_PRESETS)) for (const k of Object.keys(p)) assert.ok(k in DIE_DEFAULTS, k);
  const c = cleanDie({ dieTM1: "x", dieMode: "nonsense", dieMetal: "gold", dieNa: NaN, other: 1 });
  assert.equal(c.dieTM1, DIE_DEFAULTS.dieTM1);
  assert.equal(c.dieMode, DIE_DEFAULTS.dieMode);
  assert.equal(c.dieMetal, DIE_DEFAULTS.dieMetal);
  assert.equal(c.dieNa, DIE_DEFAULTS.dieNa);
  assert.ok(!("other" in c));
  assert.equal(c.dieShot, false);
});

// dieshot.js is browser code (WebGL), but buildCells() is pure and its
// module touches no DOM at import.
test("the cell texture carries each entity's kind, facing, ports and footprint", async () => {
  const { buildCells, KIND } = await import("../dieshot.js");
  const T = JSON.parse(readFileSync(new URL("../types.json", import.meta.url)));
  const shearId = Number(Object.keys(T.types).find(k => T.types[k].name === "shear"));
  const o = T.types[shearId].orient["00"];
  const lists = {
    belts: [{ row: 1, x: 2, y: 3, dir: 1, inDir: 2 }],
    unders: [{ row: 2, x: 5, y: 5, dir: 0, exit: false, partner: 3, span: [9, 5] },
             { row: 3, x: 9, y: 5, dir: 0, exit: true, partner: 2, span: null }],
    structs: [{ row: 4, type: shearId, x: 10, y: 10, dir: 0, flip: 0, w: o.w, h: o.h, o }],
  };
  const W = 16, H = 16, cells = buildCells(W, H, T, lists, () => 3);
  const at = (x, y) => cells.subarray((y * W + x) * 4, (y * W + x) * 4 + 4);
  // A belt: kind, facing, the side it is fed from.
  let c = at(2, 3);
  assert.equal(c[0] & 7, KIND.belt);
  assert.equal((c[0] >> 3) & 3, 1);
  assert.equal(((c[0] >> 5) & 7) - 1, 2);
  // An entrance: paired, not an exit, fed from the side incoming() says.
  c = at(5, 5);
  assert.equal(c[0] & 7, KIND.under);
  assert.equal((c[0] >> 8) & 1, 0);
  assert.equal((c[0] >> 9) & 1, 1);
  assert.equal(((c[0] >> 5) & 7) - 1, 3);
  assert.equal((at(9, 5)[0] >> 8) & 1, 1);
  // The buried span: horizontal, strictly between the ends.
  for (let x = 6; x < 9; x++) assert.equal(at(x, 5)[0], 1 << 10, `x ${x}`);
  assert.equal(at(5, 5)[0] & (1 << 10), 0);
  // The machine: every cell, its own offset, its own ports.
  for (let ly = 0; ly < o.h; ly++) for (let lx = 0; lx < o.w; lx++) {
    c = at(10 + lx, 10 + ly);
    assert.equal(c[0] & 7, KIND.machine);
    assert.equal((c[0] >> 22) & 255, shearId);
    assert.deepEqual([c[1] & 255, (c[1] >> 8) & 255, (c[1] >> 16) & 255, c[1] >>> 24], [lx, ly, o.w, o.h]);
    let ins = 0, outs = 0;
    for (const [px, py, f] of o.inputs) if (px === lx && py === ly) ins |= 1 << f;
    for (const [px, py, f] of o.outputs) if (px === lx && py === ly) outs |= 1 << f;
    assert.equal((c[0] >> 12) & 15, ins);
    assert.equal((c[0] >> 16) & 15, outs);
    assert.equal(c[2] & 15, 1);   // the plus
  }
  // Nothing else.
  assert.equal(at(0, 0)[0], 0);
});

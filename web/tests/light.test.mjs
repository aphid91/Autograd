// The light's pure parts: the ray shares of the solver (hrc.js), the dials
// and the map's placing (lightparams.js), and the microphone's reading of a
// solved field (mic.js) through the audio's weights (space.js). The solver
// itself needs a GPU: tests/hrc_gpu.mjs, by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { coneTable, lobeNorm, rayCount, CHORD } from "../hrc.js";
import { LIGHT_DEFAULTS, LIGHT_SPEC, cleanLight, fromOldLight, lightFrame, lightPlan, lightMost, LIGHT_PPC_MAX, LIGHT_PPC_FINE } from "../lightparams.js";
import { earshot, micFrame, fromHalf, MIC_N, MIC_PPC, MIC_SILENT } from "../mic.js";
import { spaceWeights, spaceKey, LP_TOP } from "../space.js";
import { AUDIO_DEFAULTS, AUDIO_SPEC, cleanDials } from "../audio-params.js";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { Screen, pixelTiles } from "../pixel.js";

test("the ray shares of every length add up to half the circle", () => {
  for (const N of [16, 64]) {
    const { offset, table } = coneTable(N);
    for (let L = 1; L <= N; L *= 2) {
      let s = 0;
      for (let a = -L; a <= L; a++) s += table[offset[L] + a + L] * (CHORD[0] + (CHORD[1] - CHORD[0]) * Math.abs(a) / L);
      assert.ok(Math.abs(s / Math.PI - 1) < 1e-4, `N ${N}, length ${L}: ${s / Math.PI}`);
      assert.equal(table[offset[L]], table[offset[L] + 2 * L], "the same up as down");
    }
  }
  assert.equal(rayCount(8, 4), 2 * 9 * 9);
});

test("the blended path length is within 4.1% of the true one", () => {
  for (let s = 0; s <= 1; s += 0.01) assert.ok(Math.abs((CHORD[0] * (1 - s) + CHORD[1] * s) / Math.hypot(1, s) - 1) < 0.041);
});

test("a tighter beam is a brighter one", () => {
  assert.ok(lobeNorm(1) > 2.9 && lobeNorm(1) < 3.4);   // pi, over a full circle
  assert.ok(lobeNorm(12) > lobeNorm(4) && lobeNorm(4) > lobeNorm(1));
});

test("the dials: every one has a default, and bad values are put right", () => {
  const keys = LIGHT_SPEC.filter(s => s[0] !== "---").map(s => s[0]);
  assert.deepEqual([...keys].sort(), Object.keys(LIGHT_DEFAULTS).sort());
  assert.deepEqual(cleanLight({}), LIGHT_DEFAULTS); assert.deepEqual(cleanLight(null), LIGHT_DEFAULTS);
  const c = cleanLight({ lightAim: 7, lightFocus: NaN, lightFloor: "red", lightRes: "3", lightOn: 1, lightSky: 0.5 });
  assert.equal(c.lightAim, 1); assert.equal(c.lightFocus, LIGHT_DEFAULTS.lightFocus); assert.equal(c.lightFloor, LIGHT_DEFAULTS.lightFloor);
  assert.equal(c.lightRes, "auto"); assert.equal(c.lightOn, false); assert.equal(c.lightSky, 0.5);
});

test("the light map covers the screen, on whole pixels, and holds still under a small pan", () => {
  for (const zoom of [0.5, 1, 2, 3, 5, 9, 14, 30, 80, 200]) for (const N of [256, 512, 1024]) {
    const cam = { cx: 100.3, cy: 57.8, zoom, w: 1100, h: 700 }, f = lightFrame(cam, N);
    assert.ok(f.ppc <= LIGHT_PPC_MAX && (Number.isInteger(f.ppc) || Number.isInteger(1 / f.ppc)));
    assert.ok(f.x0 <= cam.cx - cam.w / 2 / zoom && f.x0 + f.cells >= cam.cx + cam.w / 2 / zoom, `zoom ${zoom} N ${N}`);
    assert.ok(Number.isInteger(f.x0 / Math.max(1, 1 / f.ppc)));
  }
  const at = (cx) => lightFrame({ cx, cy: 0, zoom: 20, w: 800, h: 600 }, 512).x0;
  assert.equal(at(10.6), at(10.9)); assert.equal(at(11.6), at(10.6) + 1);
});

test("resolution: auto as it was, finer ones lose less, and a number is kept to", () => {
  const cam = (zoom, cx = 100.3) => ({ cx, cy: 57.8, zoom, w: 1920, h: 1080 });
  for (const zoom of [2, 3, 5, 9, 14, 17, 30, 80]) {
    const c = cam(zoom), plan = (r, o) => lightPlan(c, r, o), auto = plan("auto"), high = plan("high"), max = plan("max");
    assert.deepEqual(auto.frame, lightFrame(c, 512)); assert.equal(auto.items, auto.frame.cells <= 256);
    assert.ok(high.frame.ppc >= Math.min(LIGHT_PPC_FINE, 2 * auto.frame.ppc) && max.frame.ppc >= Math.min(LIGHT_PPC_FINE, 2 * high.frame.ppc), `zoom ${zoom}`);
    for (const r of ["high", "max", "2", "8", "24"]) {
      const { N, frame: f } = plan(r);
      assert.ok(f.x0 <= c.cx - c.w / 2 / zoom && f.x0 + f.cells >= c.cx + c.w / 2 / zoom, `${r} covers, zoom ${zoom}`);
      assert.ok(Number.isInteger(f.x0 * f.ppc) && Number.isInteger(f.y0 * f.ppc), "the corner is on a pixel");
      assert.ok(N <= 2048 && f.ppc <= LIGHT_PPC_FINE);
      // Panned, the map moves by whole pixels.
      assert.ok(Number.isInteger((lightPlan(cam(zoom, 107.9), r).frame.x0 - f.x0) * f.ppc));
    }
  }
  assert.equal(lightPlan(cam(17), "8").frame.ppc, 8); assert.equal(lightPlan(cam(17), "8").N, 2048);
  assert.ok(lightPlan(cam(5), "8").frame.ppc < 8);                       // more than the largest map holds
  assert.equal(lightPlan(cam(80), "8").N, 512); assert.equal(lightPlan(cam(80), "8", { have: 2048 }).N, 2048);
  assert.equal(lightPlan(cam(80), "8", { have: 2048, most: 1024 }).N, 512);
  assert.equal(lightPlan(cam(17), "max", { most: 1024 }).N, 1024);
  assert.equal(lightMost({ maxStorageBufferBindingSize: 2 ** 27, maxBufferSize: 2 ** 28 }), 1024);
  assert.equal(lightMost({ maxStorageBufferBindingSize: 2 ** 28, maxBufferSize: 2 ** 28 }), 2048);
});

test("settings from before keep their map", () => {
  assert.equal(fromOldLight({ lightSize: 1024 }).lightRes, "high"); assert.equal(fromOldLight({ lightSize: 512 }).lightRes, "auto");
  assert.equal(fromOldLight({ lightSize: 256, lightRes: "8" }).lightRes, "8"); assert.equal(fromOldLight(undefined), undefined);
});

test("16-bit floats", () => {
  assert.equal(fromHalf(0x3c00), 1); assert.equal(fromHalf(0x3800), 0.5); assert.equal(fromHalf(0), 0);
  assert.equal(fromHalf(0x4248), 3.140625); assert.equal(fromHalf(1), 2 ** -24); assert.equal(fromHalf(0xbc00), 0);
});

// What the solver gives in the open, with everything right of x = wall dimmed by `through`.
const field = (at, wall = Infinity, through = 0) => {
  const f = micFrame(at), light = new Float32Array(MIC_N * MIC_N);
  for (let j = 0; j < MIC_N; j++) for (let i = 0; i < MIC_N; i++) {
    const x = (i + 0.5) / MIC_PPC + f.x0, y = (j + 0.5) / MIC_PPC + f.y0;
    light[j * MIC_N + i] = (x > wall ? through : 1) / Math.max(0.5, Math.hypot(x - at[0], y - at[1]));
  }
  return { at, ...f, N: MIC_N, light, key: `${at}|${wall}|${through}` };
};

test("earshot: full volume within reach, 1 / distance beyond, nothing past the plane", () => {
  const e = earshot(field([200, 100]), { reach: 4 });
  assert.equal(e.box(199, 99, 201, 101).gain, 1);
  const at = (d) => e.cells([[200 + d, 100]]);
  assert.ok(Math.abs(at(10).gain - 0.4) < 0.02 && Math.abs(at(20).gain - 0.2) < 0.01);
  assert.ok(Math.abs(at(20).clear - 1) < 1e-3 && at(20).open === at(20).gain);
  assert.equal(at(70).gain, 0); assert.equal(at(500).gain, 0); assert.equal(at(-500).open, 0);
  assert.equal(e.cells([[230, 100], [205, 100], [240, 100]]).gain, at(5).gain, "a run is heard from its nearest");
});

test("earshot: a wall takes its share, and the open figure does not know of it", () => {
  const e = earshot(field([200, 100], 205, 0.25), { reach: 4 }), o = earshot(field([200, 100]), { reach: 4 });
  const w = e.cells([[212, 100]]), c = o.cells([[212, 100]]);
  assert.ok(Math.abs(w.gain / c.gain - 0.25) < 1e-3 && Math.abs(w.clear - 0.25) < 1e-3); assert.equal(w.open, c.open);
  assert.equal(earshot(field([200, 100], 205, 0), {}).cells([[212, 100]]).gain, 0);
});

test("the weights of a real board: walls quieten and muffle, and turn nothing else up", async () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const T = JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")), b = readFileSync(join(here, "..", "..", "cpu.npz"));
  const board = await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)), sim = new Sim(T, board);
  sim.sync();
  const runs = sim.order, gates = sim.gates, at = [430, 115];
  const mic = (f) => ({ rect: null, fringe: 0, lp: 0, layer: null, mic: earshot(f, { reach: 6, muffle: 1 }) });
  const open = spaceWeights(sim, runs, gates, mic(field(at))), shut = spaceWeights(sim, runs, gates, mic(field(at, 440, 0.25)));
  assert.equal(open.runSum, shut.runSum, "normalised by what the open board would be");
  assert.deepEqual(open.gateNorm, shut.gateNorm);
  open.gateGain.forEach((g, i) => assert.ok(Math.abs(g - open.gateNorm[i]) < 1e-6 || (g === 0 && open.gateNorm[i] < MIC_SILENT)));
  let less = 0;
  for (let i = 0; i < runs.length; i++) {
    assert.ok(shut.gain[i] <= open.gain[i]); assert.equal(open.lp[i], 0);
    // Three quarters of it stopped: three quarters of the way closed.
    if (shut.gain[i] > 0 && shut.gain[i] < 0.26 * open.gain[i]) { less++; assert.ok(Math.abs(shut.lp[i] / (LP_TOP * 2 ** -5.25) - 1) < 1e-3); }
  }
  assert.ok(less > 5, `${less} runs behind the wall`);
  assert.ok(open.gain.some(g => g === 0) && open.gain.some(g => g === 1), "some near, some out of earshot");
  assert.equal(spaceWeights(sim, runs, gates, { rect: null }).gateNorm, null, "no microphone: as it was");
  assert.notEqual(spaceKey(mic(field(at))), spaceKey(mic(field([431, 115])))); assert.equal(spaceKey({ rect: null }), "-");
});

test("the microphone's dials are in the panel, and off by default", () => {
  const keys = AUDIO_SPEC.map(s => s[0]);
  for (const k of ["micOn", "micReach", "micWalls", "micMuffle"]) assert.ok(keys.includes(k) && k in AUDIO_DEFAULTS, k);
  assert.equal(AUDIO_DEFAULTS.micOn, false); assert.equal(cleanDials({ micReach: 99 }).micReach, 32);
});

test("a lit Pixel is a tile of its colour; one showing a character is not", () => {
  const E = { F_ORIGIN_X: 0, F_ORIGIN_Y: 1, F_W: 2, F_H: 3 };
  const board = { T: { entity: E }, alive: (r) => r !== 3, field: (r, f) => [10 * r, 20, 2, 2][f] };
  const px = new Map([[1, { h: 0, s: 1, v: 1, z: 1, ch: null }], [2, { h: 0, s: 1, v: 1, z: 1, ch: "a" }], [3, { h: 0, s: 1, v: 1, z: 1, ch: null }], [4, { h: 0, s: 1, v: 1, z: 0, ch: null }]]);
  const t = pixelTiles(board, Object.assign(new Screen(), { px }), 64);
  assert.equal(t.length, 1); assert.deepEqual([t[0].x, t[0].y, t[0].w, t[0].h], [10, 20, 2, 2]);
  assert.ok(t[0].rgb[0] > 1 && t[0].rgb[1] === 0 && t[0].rgb[2] === 0);
});

// Graph3D in a real browser: WebGPU on headless Chromium (SwiftShader).
// Not part of the suite (it needs a built site, a browser and a few minutes
// of CPU rasterising); run by hand:
//
//   bash web/build.sh /tmp/g3site && node web/tests/graph3d_gpu.mjs /tmp/g3site [BOARD] [OUT_DIR]
//
// Loads graph3d.html on BOARD (a bundled save's name, "CPU experiments" by
// default), fails on any page error or WebGPU validation error, and checks
// the physics:
//   - at temperature 0 with bending off, the board layout is exactly at
//     rest: every spring at its rest length, so nothing moves;
//   - heated and played, every bead and gate stays finite and bounded, and
//     the chains keep their rest lengths to within a stretch tolerance;
//   - tokens are drawn while the tick runs.
// Writes screenshots (top view, then orbited) to OUT_DIR.

import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium } from "/opt/node22/lib/node_modules/playwright/index.mjs";

const [site, boardName = "CPU experiments", outDir = site] = process.argv.slice(2);
if (!site) { console.error("usage: graph3d_gpu.mjs SITE_DIR [BOARD] [OUT_DIR]"); process.exit(2); }
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".wasm": "application/wasm", ".css": "text/css" };
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const data = await readFile(join(site, path === "/" ? "index.html" : path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] || "application/octet-stream" });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const port = server.address().port;

const browser = await chromium.launch({ args: ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"] });
const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(`${m.type()}: ${m.text()}`); });
// The picture, read back from the offscreen target (a headless browser
// cannot present a WebGPU canvas).
const shot = async (path) => {
  const url = await page.evaluate(() => window.graph3d.snapshot());
  if (!url) throw new Error("no frame to snapshot");
  await writeFile(path, Buffer.from(url.split(",")[1], "base64"));
};
const fail = async (why) => { console.error("FAIL:", why); console.error(errors.join("\n")); await browser.close(); server.close(); process.exit(1); };

await page.goto(`http://localhost:${port}/graph3d.html?offscreen&board=${encodeURIComponent(boardName)}`);
await page.waitForFunction(() => window.graph3d?.ren && window.graph3d.tex || window.graph3d?.lastError, null, { timeout: 120000 });
const stats = await page.evaluate(() => { const g = window.graph3d.graph; return { gates: g.gates.length, beads: g.nBeads, springs: g.springs.length, err: window.graph3d.lastError }; });
console.log("loaded", boardName, stats);
if (stats.err) await fail(stats.err);

// Wait for n more GPU frames (SwiftShader manages a few a second).
const frames = async (n) => {
  const at = await page.evaluate(() => window.graph3d.gpuTotal || 0);
  await page.waitForFunction((f) => (window.graph3d.gpuTotal || 0) >= f, at + n, { timeout: 600000, polling: 250 });
};

// The physics, read back: bead positions and gate states.
const readBack = () => page.evaluate(async () => {
  const s = window.graph3d, r = await s.phys.read(), g = s.graph, rs = s.phys.p.restScale;
  const bead = (i) => [r.beads[i * 4], r.beads[i * 4 + 1], r.beads[i * 4 + 2]];
  let maxAbs = 0, finite = true, worst = 0, sum = 0, n = 0;
  for (let i = 0; i < g.nBeads * 4; i++) { if (!Number.isFinite(r.beads[i])) finite = false; else maxAbs = Math.max(maxAbs, Math.abs(r.beads[i])); }
  for (let i = 0; i < g.gates.length * 8; i++) if (!Number.isFinite(r.gates[i])) finite = false;
  for (const [a, b] of g.springs) {
    if (a < 0 || b < 0) continue;
    const p = bead(a), q = bead(b), d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    const buried = g.beadXYZ[a * 3 + 2] !== 0 || g.beadXYZ[b * 3 + 2] !== 0;   // a buried tile starts below the board
    const e = Math.abs(d / rs - 1);   // relative to the (slewed) rest length
    sum += e; n++;
    if (!buried) worst = Math.max(worst, e);
  }
  return { finite, maxAbs, worstStretch: worst, meanStretch: sum / Math.max(1, n), beads: Array.from(r.beads.slice(0, 4 * Math.min(g.nBeads, 2000))) };
});

// Each GPU frame advances at most 1/30 s of physics; a few more substeps'
// worth per frame keeps the run short.
await page.evaluate(() => { window.graph3d.phys.p.speed = 3; });

// 1. Cold: temperature 0, no bending: the board layout does not move.
// Bending is off for this part: its rest shape is straight, so with it on
// every corner of the board relaxes (that is the noodle physics, not a
// fault). Without it the board layout must be an exact rest state.
await page.evaluate(() => { const s = window.graph3d; s.phys.p.temperature = 0; s.phys.p.bend = 0; s.phys.layoutBoard(); });
const before = await readBack();
await frames(15);
const cold = await readBack();
let drift = 0;
for (let i = 0; i < before.beads.length; i += 4) drift = Math.max(drift, Math.hypot(cold.beads[i] - before.beads[i], cold.beads[i + 1] - before.beads[i + 1], cold.beads[i + 2] - before.beads[i + 2]));
console.log("cold:", { drift: drift.toFixed(3), worstStretch: cold.worstStretch.toFixed(3), meanStretch: cold.meanStretch.toFixed(3) });
if (!cold.finite) await fail("cold: a non-finite position");
if (drift > 0.05) await fail(`cold: the board layout is not at rest (a bead moved ${drift})`);
await page.evaluate(() => { window.graph3d.phys.p.bend = 0.15; });
await shot(join(outDir, "graph3d_top.png"));

// 2. Hot and playing.
await page.evaluate(() => { const s = window.graph3d; s.phys.p.temperature = 1.5; s.rate = 240; s.ui.play(); });
await frames(40);
const hot = await readBack();
const tok = await page.evaluate(() => ({ tokens: window.graph3d.ren.nTokens, tick: (window.graph3d.fast || window.graph3d.sim).tick, fps: window.graph3d.fps }));
console.log("hot:", { finite: hot.finite, maxAbs: hot.maxAbs.toFixed(1), worstStretch: hot.worstStretch.toFixed(3), meanStretch: hot.meanStretch.toFixed(3), ...tok });
if (!hot.finite) await fail("hot: a non-finite position");
if (hot.maxAbs > 5000) await fail(`hot: something flew off (${hot.maxAbs})`);
if (hot.meanStretch > 0.5) await fail(`hot: the chains do not hold their length (mean ${hot.meanStretch})`);
if (!(tok.tick > 0)) await fail("the tick did not run");
await page.evaluate(() => { const c = window.graph3d.cam; c.yaw = 0.7; c.pitch = 0.5; });
await frames(2);
await shot(join(outDir, "graph3d_orbit.png"));
// Close up on the gate with the most ports, to see noodles meet their ports.
await page.evaluate(async () => {
  const s = window.graph3d, r = await s.phys.read(), g = s.graph;
  let best = 0;
  g.gates.forEach((G, i) => { if (G.ports.length > g.gates[best].ports.length) best = i; });
  s.cam.target = [r.gates[best * 8], r.gates[best * 8 + 1], r.gates[best * 8 + 2]];
  s.cam.dist = 14; s.cam.yaw = 0.5; s.cam.pitch = 0.6;
});
await frames(2);
await shot(join(outDir, "graph3d_close.png"));

// 3. Scatter, then settle.
await page.evaluate(() => { window.graph3d.ui.scatter(); window.graph3d.phys.p.temperature = 0.05; });
await frames(80);
const sc = await readBack();
console.log("scattered:", { finite: sc.finite, maxAbs: sc.maxAbs.toFixed(1), meanStretch: sc.meanStretch.toFixed(3) });
if (!sc.finite) await fail("scatter: a non-finite position");
await page.evaluate(() => window.graph3d.frameLive());
await page.evaluate(() => { const c = window.graph3d.cam; c.yaw = 0.5; c.pitch = 0.35; });
await frames(2);
await shot(join(outDir, "graph3d_scatter.png"));

// 4. Sizes: big jumps in every slider at once must ease in without an
// explosion -- the slew is what stops it -- and reach their targets.
await page.evaluate(() => {
  const s = window.graph3d;
  s.phys.p.temperature = 0.3;
  Object.assign(s.target, { gateScale: 3, restScale: 2, tokenR: 0.8, noodleR: 0.45 });
  // Snake bulges on oval gates (render.js TUBES, GATES).
  s.ui.view.snake = true; s.ui.view.gateShape = 2; s.ui.applyView();
});
await frames(60);
const big = await readBack();
const reached = await page.evaluate(() => JSON.stringify(window.graph3d.sizes));
console.log("sized up:", { finite: big.finite, maxAbs: big.maxAbs.toFixed(1), meanStretch: big.meanStretch.toFixed(3), sizes: reached });
if (!big.finite) await fail("sizes: a non-finite position");
if (big.maxAbs > 5000) await fail(`sizes: something flew off (${big.maxAbs})`);
await page.evaluate(() => window.graph3d.frameLive());
await frames(2);
// Aim at a token, or the picture is of a quiet patch with nothing to show.
await page.evaluate(async () => {
  const s = window.graph3d, r = await s.phys.read(), g = s.graph, t = s.ren.tokenData;
  for (let i = 0; i < s.ren.nTokens; i++) {
    const c = g.chains[t[i * 4]];
    if (c.L <= 0) continue;
    const b = c.beadStart + Math.min(c.L - 1, Math.floor(t[i * 4 + 1]));
    s.cam.target = [r.beads[b * 4], r.beads[b * 4 + 1], r.beads[b * 4 + 2]];
    break;
  }
  s.cam.dist = 25; s.cam.yaw = 0.4; s.cam.pitch = 0.5;
});
await frames(2);
await shot(join(outDir, "graph3d_snake.png"));

// 5. Rewriting (slice 2), back at ordinary sizes. Shrink on, a short
// window: slack runs shrink, the GPU retires their last beads, and the
// physics stays sound.
await page.evaluate(() => {
  const s = window.graph3d;
  Object.assign(s.target, { gateScale: 1, restScale: 1, tokenR: 0.3, noodleR: 0.2 });
  s.ui.view.gateShape = 1; s.ui.applyView();   // rounded boxes, sphere-traced
  Object.assign(s.rwOpts, { shrink: true, windowTicks: 300, shrinkWindows: 2, shrinkRate: 200 });
  s.newRewriter();
  s.rate = 3000;
});
await frames(60);
const rw = await page.evaluate(() => { const s = window.graph3d; return { ...s.rwLog, live: s.graph.beadLive.reduce((n, v) => n + v, 0), windows: s.rw.stats.windows }; });
const shrunk = await readBack();
console.log("rewriting:", { ...rw, finite: shrunk.finite, meanStretch: shrunk.meanStretch.toFixed(3) });
if (!(rw.shrunk > 0)) await fail(`no run shrank over ${rw.windows} windows`);
// The rewrites wrote only the chains they touched (bead links, port links,
// spring slots, chain records, easing): every byte of those buffers must be
// what a full rebuild from the graph writes now, and the fast tick's length
// for every run the graph's.
const links = await page.evaluate(async () => {
  const s = window.graph3d, g = s.graph, ph = s.phys, rn = s.ren;
  // Paused first: a frame drawn while the readback is awaited may rewrite.
  const was = s.playing;
  if (was) s.ui.play();
  const info = new Int32Array(await ph.readBuffer(ph.b.info));
  const stat = new Int32Array(await ph.readBuffer(ph.b.stat));
  const rest = new Float32Array(await ph.readBuffer(ph.b.rest));
  const springs = new Int32Array(await rn.phys.readBuffer(rn.r.springs));
  const chains = new Int32Array(await rn.phys.readBuffer(rn.r.chains));
  const bad = [];
  const want = ph.buildInfo().slice();
  for (let i = 0; i < want.length; i++) if (info[i] !== want[i]) { bad.push(`info ${i}`); break; }
  g.ports.forEach((P, pi) => { if (stat[(ph.portBase + pi * 3) * 4 + 7] !== P.link) bad.push(`port ${pi} link`); });
  for (let i = 0; i < g.springCap * 4; i++) if (springs[i] !== g.springSlot[i]) { bad.push(`spring slot ${i >> 2}`); break; }
  g.chains.forEach((c, i) => { if (chains[i * 4] !== c.beadStart || chains[i * 4 + 1] !== c.L || chains[i * 4 + 2] !== c.src || chains[i * 4 + 3] !== c.dst) bad.push(`chain ${i}`); });
  for (let i = 0; i < ph.restData.length; i++) if (rest[i] !== ph.restData[i]) { bad.push(`rest ${i}`); break; }
  let lens = 0; g.runChain.forEach((ci, run) => { if (s.fast.L[run] / s.fast.sim.UNIT !== g.chains[ci].L) lens++; });
  if (was) s.ui.play();
  return { bad: bad.slice(0, 5), nBad: bad.length, lens, eased: ph.ease.size };
});
console.log("partial writes:", links);
// Crowding (Physics.occlusion()): finite everywhere, a retired bead 0, and
// some live bead actually crowded -- or the shading has nothing to show.
// Paused and two frames on: a shrink can land on a frame that skips the GPU
// work (one frame in flight), leaving a just-retired bead last frame's sum.
const wasPlaying = await page.evaluate(() => { const s = window.graph3d; const w = s.playing; if (w) s.ui.play(); return w; });
await frames(2);
const crowd = await page.evaluate(async () => {
  const s = window.graph3d, ph = s.phys, a = new Float32Array(await ph.readBuffer(ph.b.ao));
  let finite = true, deadNonZero = 0, crowded = 0;
  for (let i = 0; i < ph.nB + ph.nG; i++) {
    if (!Number.isFinite(a[i])) finite = false;
    if (i < ph.nB && !s.graph.beadLive[i] && a[i] !== 0) deadNonZero++;
    if (a[i] > 0.5) crowded++;
  }
  return { finite, deadNonZero, crowded, on: s.ui.view.crowding };
});
console.log("crowding:", crowd);
if (!crowd.finite || crowd.deadNonZero) await fail(`crowding: bad values ${JSON.stringify(crowd)}`);
if (crowd.on > 0 && !(crowd.crowded > 0)) await fail("crowding: nothing is crowded");
if (wasPlaying) await page.evaluate(() => window.graph3d.ui.play());
if (links.nBad) await fail(`a per-chain write left the GPU disagreeing with the graph: ${links.bad.join(", ")}`);
if (links.lens) await fail(`${links.lens} runs' lengths differ between the fast tick and the graph`);
if (!(links.eased > 0)) await fail("no chain is easing after the shrinks");
if (!shrunk.finite) await fail("rewriting: a non-finite position");
if (shrunk.meanStretch > 0.5) await fail(`rewriting: chains do not hold their length (${shrunk.meanStretch})`);
// A forced grow: born beads must land between the old last bead and the
// destination port (the spawn kernel), not at the origin or on each other.
const grow = await page.evaluate(async () => {
  const s = window.graph3d, g = s.graph;
  const ci = g.chains.findIndex(c => c.rewritable && c.cap - c.L >= 3 && c.L >= 2);
  const c = g.chains[ci], last = c.beadStart + c.L - 1;
  const r0 = await s.phys.read();
  const before = [r0.beads[last * 4], r0.beads[last * 4 + 1], r0.beads[last * 4 + 2]];
  s.applyRewrites([{ run: c.run, L: c.L + 3, why: "test" }]);
  return { ci, last, before, L: c.L };
});
await frames(1);
const placed = await page.evaluate(async ({ ci, last, before }) => {
  const s = window.graph3d, r = await s.phys.read(), c = s.graph.chains[ci];
  const out = [];
  for (let b = last + 1; b < c.beadStart + c.L; b++) out.push(Math.hypot(r.beads[b * 4] - before[0], r.beads[b * 4 + 1] - before[1], r.beads[b * 4 + 2] - before[2]));
  return out;
}, grow);
console.log("forced grow:", { chainL: grow.L, born: placed.map(d => d.toFixed(2)) });
if (placed.length !== 3) await fail(`expected 3 born beads, got ${placed.length}`);
if (!placed.every(d => Number.isFinite(d) && d < 4)) await fail(`born beads not near the chain's end: ${placed}`);

// 6. Spacing (the gate repulsion) conserves momentum. Measured from a
// SETTLED state: by now chains have grown (their extra beads stack near the
// tip when laid out again) and sizes are still slewing back, and the speed
// clamp -- a safety valve that does not conserve momentum, and should not
// -- would swamp the measurement (0.41 cells, with or without spacing).
// So: settle with spacing off, take a baseline drift, then switch spacing
// on and take the same window again. With 16 slots a gate bucket overflowed
// in a clump and pairs were seen from one end only: 0.034 cells in 20
// frames at this strength, from rest.
await page.evaluate(() => { const s = window.graph3d; s.ui.play(); Object.assign(s.phys.p, { temperature: 0, repel: 0, repelRange: 4, speed: 3 }); s.phys.layoutBoard(); });
const com = () => page.evaluate(async () => {
  const s = window.graph3d, r = await s.phys.read(), g = s.graph;
  let x = 0, y = 0, z = 0, m = 0;
  g.gates.forEach((G, i) => { const M = 1 / G.invMass; x += M * r.gates[i * 8]; y += M * r.gates[i * 8 + 1]; z += M * r.gates[i * 8 + 2]; m += M; });
  for (let i = 0; i < g.nBeads; i++) if (g.beadLive[i]) { x += r.beads[i * 4]; y += r.beads[i * 4 + 1]; z += r.beads[i * 4 + 2]; m += 1; }
  return [x / m, y / m, z / m];
});
const comMove = async (n) => { const a = await com(); await frames(n); const b = await com(); return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]); };
await frames(40);                       // settle
const base = await comMove(20);
await page.evaluate(() => { window.graph3d.phys.p.repel = 400; });
const withSpacing = await comMove(20);
console.log("spacing:", { baseline: base.toFixed(4), withSpacing: withSpacing.toFixed(4) });
if (!(withSpacing < base + 0.01)) await fail(`spacing: the centre of mass drifted ${withSpacing} (baseline ${base})`);

const bad = errors.filter(e => !/GPU stall due to ReadPixels|powerPreference|Unrecognized feature/.test(e));
if (bad.length) await fail(`browser errors:\n${bad.join("\n")}`);
console.log("ok");
await browser.close();
server.close();

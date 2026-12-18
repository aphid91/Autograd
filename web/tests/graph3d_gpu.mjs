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

// 5. Rewriting, back at ordinary sizes. Tension rewrites on, spacing on to
// give noodles a pull to read: first with the tick PAUSED (the tension
// rules follow the physics, not the tick), then playing.
await page.evaluate(() => {
  const s = window.graph3d;
  Object.assign(s.target, { gateScale: 1, restScale: 1, tokenR: 0.3, noodleR: 0.2 });
  s.ui.view.gateShape = 1; s.ui.applyView();   // rounded boxes, sphere-traced
  if (s.playing) s.ui.play();
  Object.assign(s.phys.p, { repel: 20, restEase: 0.4 });
});
await frames(40);   // the sizes slew back and the board settles: no rewriting on a transient
await page.evaluate(() => {
  const s = window.graph3d;
  Object.assign(s.rwOpts, { tension: true, tensionLow: 0.05, tensionHigh: 0.3, rate: 200, windowTicks: 300 });
  s.newRewriter();
  s.rate = 3000;
});
await frames(30);
const paused = await page.evaluate(() => { const s = window.graph3d; return { ...s.rwLog, tick: s.fast.tick, stats: s.rw.tenseStats }; });
console.log("rewriting, paused:", paused);
if (!(paused.shrunk > 0)) await fail("no noodle shrank with the tick paused");
await page.evaluate(() => window.graph3d.ui.play());
await frames(40);
const rw = await page.evaluate(() => { const s = window.graph3d; return { ...s.rwLog, live: s.graph.beadLive.reduce((n, v) => n + v, 0), windows: s.rw.stats.windows, splicing: s.splices.size }; });
const shrunk = await readBack();
console.log("rewriting:", { ...rw, finite: shrunk.finite, meanStretch: shrunk.meanStretch.toFixed(3) });
if (!(rw.merged > 0)) await fail("no shrink finished (no bead merged)");
// Quiet first: the rules off (tension rewrites carry on with the tick
// paused) and every splice ended, or the graph changes under the readbacks.
await page.evaluate(() => { const s = window.graph3d; if (s.playing) s.ui.play(); s.rwOpts.tension = false; s.rwOpts.parks = false; });
for (let k = 0; k < 40 && await page.evaluate(() => window.graph3d.splices.size); k++) await frames(1);
// The rewrites wrote only the chains they touched (bead links, port links,
// spring slots, chain records, link rests): every byte of those buffers
// must be what a full rebuild from the graph writes now -- for the rests,
// every link's target -- and the fast tick's length for every run the
// graph's.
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
  // Live links: the GPU's target is the host's, and a settled one is the
  // link's own rest (a port's, a bead's) -- or the closing link of a
  // shrink still under way.
  let ramping = 0;
  for (let i = 0; i < g.nBeads; i++) {
    if (!g.beadLive[i]) continue;
    for (const side of [0, 1]) {
      const o = (i * 2 + side) * 4;
      if (rest[o] !== ph.restData[o]) { bad.push(`rest target ${i}/${side}`); break; }
      if (ph.ramping(i, side)) { ramping++; continue; }
      const own = ph.baseRest(i, side), closing = Math.abs(rest[o] - 0.05) < 1e-6;
      if (Math.abs(rest[o] - own) > 1e-6 && !closing) bad.push(`rest ${i}/${side}: ${rest[o]} not ${own}`);
    }
  }
  let lens = 0; g.runChain.forEach((ci, run) => { if (s.fast.L[run] / s.fast.sim.UNIT !== g.chains[ci].L) lens++; });
  let fusing = 0; g.chains.forEach(c => { if (c.n === c.L + 1) fusing++; else if (c.n !== c.L) bad.push(`chain n ${c.n} L ${c.L}`); });
  if (was) s.ui.play();
  return { bad: bad.slice(0, 5), nBad: bad.length, lens, ramping, fusing };
});
console.log("partial writes:", links);
// The tension pass (Physics TENSION, what the rewriter reads) against
// tension.js over a full readback, on the same positions: every run whose
// links are not mid-ramp (the host knows a GPU-started ramp only by its
// target). Paused, quiet and with the physics frozen (time scale 0: two
// frames may be in flight, and a frame between the two readings moves
// everything).
const speedWas = await page.evaluate(() => { const ph = window.graph3d.phys, v = ph.p.speed; ph.p.speed = 0; return v; });
await frames(3);
const tens = await page.evaluate(async () => {
  const s = window.graph3d, ph = s.phys, g = s.graph;
  const { tensions } = await import("./graph3d/tension.js");
  const enc = s.device.createCommandEncoder();
  // Wait out a reading main.js has in flight.
  for (let k = 0; k < 50 && ph.tensionBusy; k++) await new Promise(r => setTimeout(r, 100));
  ph.tension(enc);
  s.device.queue.submit([enc.finish()]);
  const gpu = await ph.readTension();
  const r = await ph.read();
  const cpu = tensions(g, r.beads, r.gates, { restScale: ph.p.restScale, scale: (i) => ph.p.gateScale * (ph.gScale?.[i] ?? 1), restAt: (i, side) => ph.restAt(i, side) });
  let n = 0, worst = 0;
  g.runChain.forEach((ci, run) => {
    const c = g.chains[ci];
    for (let k = 0; k < c.n; k++) if (ph.ramping(c.beadStart + k, 0) || ph.ramping(c.beadStart + k, 1)) return;
    n++; worst = Math.max(worst, Math.abs(gpu[run] - cpu[run]));
  });
  return { n, worst };
});
console.log("tension pass vs tension.js:", tens);
await page.evaluate((v) => { window.graph3d.phys.p.speed = v; }, speedWas);
if (!(tens.n > 100) || !(tens.worst < 1e-3)) await fail(`the tension pass disagrees with tension.js: ${JSON.stringify(tens)}`);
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
if (!shrunk.finite) await fail("rewriting: a non-finite position");
if (shrunk.meanStretch > 0.5) await fail(`rewriting: chains do not hold their length (${shrunk.meanStretch})`);
// Splices are smooth: a shrink and a grow on one quiet chain, at the splice
// time and at 0 (instant, the old snap), watching the fastest bead on the
// chain each frame. Cold and paused, so only the splice moves anything.
const splicePeak = async (tau, grow) => {
  const ci = await page.evaluate(({ tau }) => {
    const s = window.graph3d, g = s.graph;
    if (s.playing) s.ui.play();
    Object.assign(s.phys.p, { temperature: 0, repel: 0, restEase: tau });
    s.rwOpts.tension = false; s.rwOpts.parks = false;
    const f = s.fast;
    return g.chains.findIndex(c => c.rewritable && c.n === c.L && c.L >= 6 && c.cap - c.L >= 2 && !s.splices.has(g.chains.indexOf(c)) && f.head[c.run] === f.tail[c.run]);
  }, { tau });
  await frames(30);   // settle
  const speed = () => page.evaluate(async (ci) => {
    const s = window.graph3d, c = s.graph.chains[ci], v = new Float32Array(await s.phys.readBuffer(s.phys.b.vel));
    let m = 0;
    for (let k = 0; k < c.n; k++) { const b = (c.beadStart + k) * 4; m = Math.max(m, Math.hypot(v[b], v[b + 1], v[b + 2])); }
    return m;
  }, ci);
  const base = await speed();
  await page.evaluate(({ ci, grow }) => { const s = window.graph3d, c = s.graph.chains[ci]; s.applyRewrites([{ run: c.run, L: c.L + (grow ? 1 : -1), why: "test" }]); }, { ci, grow });
  let peak = 0;
  for (let k = 0; k < 14; k++) { await frames(1); peak = Math.max(peak, await speed()); }
  return { base, peak };
};
const smooth = { shrink: await splicePeak(0.4, false), shrinkSnap: await splicePeak(0, false), grow: await splicePeak(0.4, true), growSnap: await splicePeak(0, true) };
console.log("splice peak bead speed:", Object.fromEntries(Object.entries(smooth).map(([k, v]) => [k, `${v.base.toFixed(2)} -> ${v.peak.toFixed(2)}`])));
if (!(smooth.shrink.peak < smooth.shrinkSnap.peak / 3)) await fail("a spliced shrink is not much smoother than a snap");
if (!(smooth.grow.peak < smooth.growSnap.peak / 3)) await fail("a spliced grow is not much smoother than a snap");
await page.evaluate(() => { const s = window.graph3d; s.phys.p.restEase = 0.4; s.phys.p.temperature = 1.5; });

// A forced grow: born beads must land between the old last bead and the
// destination port (the spawn kernel), not at the origin or on each other.
const grow = await page.evaluate(async () => {
  const s = window.graph3d, g = s.graph;
  const ci = g.chains.findIndex(c => c.rewritable && c.cap - c.L >= 3 && c.L >= 2 && c.n === c.L);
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
  // A gate's mass: by footprint, times its size factor to the size exponent.
  const k = (i) => (s.phys.gScale ? s.phys.gScale[i] : 1) ** (s.phys.p.sizeExp || 0);
  g.gates.forEach((G, i) => { const M = k(i) / G.invMass; x += M * r.gates[i * 8]; y += M * r.gates[i * 8 + 1]; z += M * r.gates[i * 8 + 2]; m += M; });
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
// ...and with mass and charge by size (size exponent 3, every gate its own
// size factor): the push between two gates is the product of their charges,
// the same from both ends, so momentum is still kept.
await page.evaluate(() => {
  const s = window.graph3d, ph = s.phys;
  ph.p.repel = 0;
  let q = 9;
  ph.setGateScales(Float32Array.from({ length: ph.nG }, () => 0.7 + 0.9 * ((q = (q * 1664525 + 1013904223) >>> 0) / 2 ** 32)));
  ph.p.sizeExp = 3;
});
await frames(40);                       // settle at the new sizes
const baseSized = await comMove(20);
await page.evaluate(() => { window.graph3d.phys.p.repel = 40; });
const sized = await comMove(20);
console.log("spacing, sized:", { baseline: baseSized.toFixed(4), withSpacing: sized.toFixed(4) });
if (!(sized < baseSized + 0.01)) await fail(`spacing with size exponent 3: the centre of mass drifted ${sized} (baseline ${baseSized})`);
// The sorted grid finds exactly the pairs a brute-force sum does: the
// force it works out (Physics.spacingNow(), an acceleration per gate)
// against every pair on the host, on the same frozen positions, at a long
// range (cells hold many gates) with every gate its own size.
await page.evaluate(() => { const p = window.graph3d.phys.p; p.repelRange = 12; });
await frames(3);   // the params carry the range
await page.evaluate(() => { window.graph3d.phys.p.speed = 0; });
await frames(3);
const grid = await page.evaluate(async () => {
  const s = window.graph3d, ph = s.phys, g = s.graph, p = ph.p;
  const gpu = await ph.spacingNow(), rd = await ph.read();
  const R = Math.max(0.5, p.repelRange * p.gateScale), e = p.sizeExp || 0, nG = ph.nG;
  const sc = (i) => Math.fround(ph.gScale ? ph.gScale[i] : 1);
  const q = (i) => Math.pow(Math.max(sc(i), 1e-3) * Math.sqrt(Math.max(g.gates[i].w * g.gates[i].h, 1)), e);
  let worst = 0, pairs = 0;
  for (let i = 0; i < nG; i++) {
    let fx = 0, fy = 0, fz = 0;
    for (let j = 0; j < nG; j++) {
      if (j === i) continue;
      const dx = rd.gates[i * 8] - rd.gates[j * 8], dy = rd.gates[i * 8 + 1] - rd.gates[j * 8 + 1], dz = rd.gates[i * 8 + 2] - rd.gates[j * 8 + 2], d = Math.hypot(dx, dy, dz);
      if (d >= R || d < 1e-6) continue;
      pairs++;
      const t = 1 - d / R, k = t * t * q(j) / d;
      fx += dx * k; fy += dy * k; fz += dz * k;
    }
    const w = rd.gates[i * 8 + 3], m = w === 0 ? 0 : p.repel * q(i) * w / Math.pow(Math.max(sc(i), 1e-3), e);
    const a = [fx * m, fy * m, fz * m];
    worst = Math.max(worst, Math.hypot(a[0] - gpu[i * 4], a[1] - gpu[i * 4 + 1], a[2] - gpu[i * 4 + 2]) / Math.max(1, Math.hypot(...a)));
  }
  return { pairs, worst };
});
console.log("spacing grid vs brute force:", grid);
if (!(grid.pairs > 1000) || !(grid.worst < 1e-4)) await fail(`the spacing grid disagrees with a brute-force sum: ${JSON.stringify(grid)}`);

const bad = errors.filter(e => !/GPU stall due to ReadPixels|powerPreference|Unrecognized feature/.test(e));
if (bad.length) await fail(`browser errors:\n${bad.join("\n")}`);
console.log("ok");
await browser.close();
server.close();

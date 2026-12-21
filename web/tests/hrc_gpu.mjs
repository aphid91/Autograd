// The light solver (hrc.js) in a real browser, against brute force. Not part
// of the suite (it needs a browser); run by hand after a change to hrc.js:
//
//   node web/tests/hrc_gpu.mjs
//
// Solves small scenes on WebGPU (SwiftShader, headless) and compares the
// light at scattered pixels with rays marched through the same pixels, 2048
// a point; then checks that light from p to q is light from q to p, that an
// aimed lamp shines where it is aimed and gives off as much as an even one,
// that a wall with a grain stops what crosses it and not what runs down it,
// and that an open sky is 2 pi everywhere.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "/opt/node22/lib/node_modules/playwright/index.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const server = createServer(async (req, res) => {
  if (req.url === "/") { res.writeHead(200, { "content-type": "text/html" }); res.end("<p>hrc"); return; }
  try { const d = await readFile(root + req.url.slice(1)); res.writeHead(200, { "content-type": "text/javascript" }); res.end(d); }
  catch { res.writeHead(404); res.end(); }
}).listen(0);
const browser = await chromium.launch({ args: ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"] });
const page = await browser.newPage();
page.on("pageerror", (e) => console.log("page error:", e.message));
page.on("console", (m) => console.log("console:", m.text()));
await page.goto(`http://localhost:${server.address().port}/`);
const out = await page.evaluate(async () => {
  const { HRC } = await import("/hrc.js");
  const adapter = await navigator.gpu.requestAdapter(), device = await adapter.requestDevice();
  const errors = []; device.addEventListener("uncapturederror", (e) => errors.push(e.error.message));
  const N = 128, hrc = new HRC(device, N);
  // S: what a pixel would shine with if opaque; k: how fast it stops light.
  const solve = async (scene, opts) => {
    const e = new Float16Array(4 * N * N), d = new Float16Array(4 * N * N);
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      const [s, k, ax = 0, ay = 0, gx = 0, gy = 0] = scene(x, y), i = 4 * (y * N + x);
      e[i] = e[i + 1] = e[i + 2] = s * k; e[i + 3] = k; d[i] = ax * s * k; d[i + 1] = ay * s * k; d[i + 2] = gx; d[i + 3] = gy;
    }
    for (const [t, a] of [[hrc.sceneE, e], [hrc.sceneD, d]]) device.queue.writeTexture({ texture: t }, a, { bytesPerRow: 8 * N }, [N, N]);
    const enc = device.createCommandEncoder(); hrc.encode(enc, opts);
    const b = device.createBuffer({ size: 8 * N * N, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const row = 8 * N; enc.copyTextureToBuffer({ texture: hrc.light }, { buffer: b, bytesPerRow: row }, [N, N]);
    device.queue.submit([enc.finish()]); await b.mapAsync(GPUMapMode.READ);
    const f = new Float16Array(b.getMappedRange().slice(0)); b.destroy();
    return (x, y) => f[4 * (y * N + x)];
  };
  const trace = (scene, px, py) => {
    let sum = 0; const n = 2048, ds = 0.25;
    for (let i = 0; i < n; i++) {
      const th = (i + 0.5) / n * 2 * Math.PI, c = Math.cos(th), s = Math.sin(th); let T = 1;
      for (let t = ds / 2; T > 1e-3; t += ds) {
        const x = Math.floor(px + 0.5 + c * t), y = Math.floor(py + 0.5 + s * t);
        if (x < 0 || y < 0 || x >= N || y >= N) break;
        if (x === px && y === py) continue;
        const [S, k] = scene(x, y), a = 1 - Math.exp(-k * ds); sum += T * a * S; T *= 1 - a;
      }
    }
    return sum * 2 * Math.PI / n;
  };
  const res = {};
  const wall = (x, y) => Math.abs(x - 70) < 2 && Math.abs(y - 60) < 18, fog = (x, y) => (x - 30) ** 2 + (y - 90) ** 2 < 400;
  const scene = (x, y) => (x - 40) ** 2 + (y - 50) ** 2 < 25 ? [1, 12] : (x - 100) ** 2 + (y - 100) ** 2 < 9 ? [2, 12] : wall(x, y) ? [0, 12] : fog(x, y) ? [0.02, 0.04] : [0, 0.001];
  const L = await solve(scene); let e2 = 0, m = 0, n = 0;
  for (let i = 0; i < 160; i++) {
    const x = 4 + (i * 73) % 119, y = 4 + (i * 41) % 117; if (scene(x, y)[1] > 1) continue;
    const a = trace(scene, x, y), b = L(x, y); e2 += (a - b) ** 2; m += a; n++;
  }
  res.traced = { points: n, mean: m / n, rmsOverMean: Math.sqrt(e2 / n) / (m / n) };
  const p = [20, 33], q = [101, 77];
  const one = (at) => (x, y) => (x === at[0] && y === at[1] ? [100, 0.05] : (x === p[0] && y === p[1]) || (x === q[0] && y === q[1]) ? [0, 0.05] : wall(x, y) ? [0, 0.3] : [0, 0.001]);
  res.reciprocity = [(await solve(one(p)))(...q), (await solve(one(q)))(...p)];
  const lamp = (ax, ay) => (x, y) => ((x - 64) ** 2 + (y - 64) ** 2 < 9 ? [1, 0.5, ax, ay] : [0, 0]);
  const ring = (f) => { let s = 0; const at = {}; for (let i = 0; i < 360; i++) { const t = i * Math.PI / 180, v = f(Math.round(64 + 40 * Math.cos(t)), Math.round(64 + 40 * Math.sin(t))); s += v; at[i] = v; } return { sum: s / 360, at }; };
  const even = ring(await solve(lamp(0, 0)));
  res.aimed = [];
  for (const deg of [0, 45, 90, 200]) {
    const r = ring(await solve(lamp(Math.cos(deg * Math.PI / 180), Math.sin(deg * Math.PI / 180)), { focus: 6 }));
    const avg = (c, w) => { let s = 0; for (let i = -w; i <= w; i++) s += r.at[((c + i) % 360 + 360) % 360]; return s / (2 * w + 1); };
    res.aimed.push({ deg, total: r.sum / even.sum, ahead: avg(deg, 5) / even.sum, at45: (avg(deg + 45, 5) + avg(deg - 45, 5)) / 2 / even.sum, behind: avg(deg + 180, 5) / even.sum });
  }
  const sky = await solve(() => [0, 0], { sky: [1, 1, 1] });
  res.sky = [sky(5, 5), sky(64, 64), sky(100, 20)].map(v => v / (2 * Math.PI));
  // A wall with a grain: a band stopping only what goes along x (so: what crosses it), between a lamp and x = 90, and a lamp in the band itself.
  const band = (lx, gx, gy) => (x, y) => { const l = (x - lx) ** 2 + (y - 64) ** 2 < 9; return [l ? 1 : 0, l ? 0.5 : 0, 0, 0, Math.abs(x - 64) < 4 ? gx : 0, Math.abs(x - 64) < 4 ? gy : 0]; };
  const clear = await solve(band(40, 0, 0)), across = await solve(band(40, 0.2, 0)), down = await solve(band(64, 0.2, 0)), free = await solve(band(64, 0, 0));
  res.grain = { across: across(90, 64) / clear(90, 64), want: Math.exp(-7 * 0.2), down: down(64, 100) / free(64, 100), aside: down(100, 64) / free(100, 64) };
  const g1 = await solve((x, y) => [x === 30 && y === 40 ? 100 : 0, x === 30 && y === 40 || x === 95 && y === 70 ? 0.05 : 0, 0, 0, ...band(-99, 0.2, 0.05)(x, y).slice(4)]);
  const g2 = await solve((x, y) => [x === 95 && y === 70 ? 100 : 0, x === 30 && y === 40 || x === 95 && y === 70 ? 0.05 : 0, 0, 0, ...band(-99, 0.2, 0.05)(x, y).slice(4)]);
  res.grainBothWays = g1(95, 70) / g2(30, 40);
  res.errors = errors.slice(0, 3); res.MB = hrc.bytes / 2 ** 20;
  return res;
});
console.log(JSON.stringify(out, null, 1));
await browser.close(); server.close();
const bad = [];
if (out.errors.length) bad.push("WebGPU errors");
if (!(out.traced.rmsOverMean < 0.08)) bad.push("off the traced light");
if (!(Math.abs(out.reciprocity[0] / out.reciprocity[1] - 1) < 0.01)) bad.push("not reciprocal");
for (const a of out.aimed) if (!(Math.abs(a.total - 1) < 0.12 && a.ahead > 3 * a.at45 && a.behind < 0.05)) bad.push(`aim ${a.deg}`);
if (!out.sky.every(v => Math.abs(v - 1) < 0.05)) bad.push("sky");
if (!(Math.abs(out.grain.across / out.grain.want - 1) < 0.12 && out.grain.down > 0.85 && out.grain.aside < 0.75)) bad.push("grain");
if (!(Math.abs(out.grainBothWays - 1) < 0.01)) bad.push("grain, both ways");
console.log(bad.length ? `FAIL: ${bad.join("; ")}` : "ok");
process.exit(bad.length ? 1 : 0);

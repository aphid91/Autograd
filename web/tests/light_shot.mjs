// View > light in a real browser: pictures, and a check that it lights
// anything at all. Not part of the suite (it needs a browser); by hand:
//
//   bash web/build.sh /tmp/site && node web/tests/light_shot.mjs /tmp/site cpu.npz out-dir [views.json]
//
// SCALE=2 for pictures to show. views.json: [{ name, zoom, at: [x, y], view: { ...View keys }, size: [w, h], ticks }].
// Headless Chromium cannot present a WebGPU canvas, so what is drawn here
// came by the read-back path (lightboard.js `readback`); the canvas path is
// only exercised in a real browser.
import { createServer } from "node:http";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { extname, join } from "node:path";
import { chromium } from "/opt/node22/lib/node_modules/playwright/index.mjs";
const [site, save, out, viewsFile] = process.argv.slice(2);
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const data = await readFile(join(site, path === "/" ? "index.html" : path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] || "application/octet-stream" }); res.end(data);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const views = viewsFile ? JSON.parse(await readFile(viewsFile, "utf8")) : [{ name: "light", zoom: 14 }];
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ args: ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: +(process.env.SCALE || 1), serviceWorkers: "block" });
page.on("pageerror", (e) => console.log("page error:", e.message));
page.on("console", (m) => { if (["error", "warning"].includes(m.type()) && !/ReadPixels/.test(m.text())) console.log("console:", m.text().slice(0, 600)); });
page.on("dialog", (d) => d.dismiss());
await page.goto(`http://localhost:${server.address().port}/index.html`);
await page.waitForFunction(() => window.gates?.board, null, { timeout: 60000 });
const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.evaluate(() => { [...document.querySelectorAll("button")].find(b => /Open \.npz/.test(b.textContent)).click(); })]);
await chooser.setFiles(save);
await page.waitForTimeout(800);
await page.evaluate(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Got it")?.click());
let bad = 0;
for (const v of views) {
  await page.setViewportSize({ width: v.size?.[0] || 1100, height: v.size?.[1] || 720 });
  const t = Date.now();
  await page.evaluate(({ v }) => {
    // Read back from the start: a device lost to a canvas takes WebGL (the GL board) down with it here.
    const g = window.gates; g.light.readback = true; g.panel.applyView({ view: { lightOn: true, gateStatus: true, beltStatus: true, ...v.view } });
    g.sim.sync(); g.sim.truthOn = true; for (let i = g.sim.tick; i < (v.ticks || 400); i++) g.sim.step();
    // Unless told where to look: the machines that fired lately.
    const b = g.board, hot = b.structs.filter(s => g.sim.tick - g.sim.fired[s.row] < 12), ss = hot.length ? hot : b.structs, mx = ss.reduce((a, s) => a + s.x, 0) / ss.length, my = ss.reduce((a, s) => a + s.y, 0) / ss.length;
    g.cam.zoom = v.zoom; g.cam.cx = v.at?.[0] ?? mx; g.cam.cy = v.at?.[1] ?? my; g.redraw();
  }, { v });
  await page.waitForTimeout(300);
  await page.waitForFunction(() => { const b = window.gates.light.boards.get("screen"); return b && b.shownKey && !b.reading && b.stale === false; }, null, { timeout: 240000,   // a software GPU takes 45 s over a map of 1024
     polling: 200 });
  await page.evaluate(() => window.gates.redraw()); await page.waitForTimeout(250);
  // The board alone, or with "page": true the whole page.
  if (v.page) await page.screenshot({ path: join(out, `${v.name}.png`) });
  else await writeFile(join(out, `${v.name}.png`), Buffer.from((await page.evaluate(() => document.querySelector("canvas").toDataURL())).split(",")[1], "base64"));
  const s = await page.evaluate(() => {
    const c = document.querySelector("canvas"), k = document.createElement("canvas"); k.width = 110; k.height = 72; const x = k.getContext("2d", { willReadFrequently: true }); x.drawImage(c, 0, 0, 110, 72);
    const d = x.getImageData(0, 0, 110, 72).data; let s = 0, hi = 0; for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; s += l; hi = Math.max(hi, l); }
    const L = window.gates.light.boards.get("screen"); return { mean: +(s / 7920).toFixed(1), max: Math.round(hi), solves: L.solves, state: window.gates.light.state, tick: window.gates.sim.tick, cam: [window.gates.cam.cx, window.gates.cam.cy].map(Math.round) };
  });
  if (!(s.max > 60 && s.mean > 3)) bad++;
  console.log(v.name, JSON.stringify(s), `${Date.now() - t} ms`);
}
await browser.close(); server.close();
console.log(bad ? `FAIL: ${bad} dark` : "ok"); process.exit(bad ? 1 : 0);

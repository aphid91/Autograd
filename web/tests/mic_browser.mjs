// The microphone in the real page: sound on, playing, and what is heard from
// either side of a machine. Not part of the suite (it needs a browser):
//
//   bash web/build.sh /tmp/site && node web/tests/mic_browser.mjs /tmp/site [picture.png]
//
// On cpu.npz: the pointer moves it, a pin holds it, what it hears falls with
// distance and with walls, the synth is sent the weights, and off is off.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "/opt/node22/lib/node_modules/playwright/index.mjs";
const site = process.argv[2], pic = process.argv[3], save = fileURLToPath(new URL("../../cpu.npz", import.meta.url));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm" };
const server = createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, "http://x").pathname), data = await readFile(join(site, path === "/" ? "index.html" : path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] || "application/octet-stream" }); res.end(data);
  } catch { res.writeHead(404); res.end(); }
}).listen(0);
const browser = await chromium.launch({ args: ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader", "--autoplay-policy=no-user-gesture-required"] });
const page = await browser.newPage({ viewport: { width: 900, height: 700 }, serviceWorkers: "block" });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (m.type() === "error" || /light|microphone/.test(m.text())) errors.push(m.text().slice(0, 300)); });
page.on("dialog", (d) => d.dismiss());
await page.goto(`http://localhost:${server.address().port}/index.html`);
await page.waitForFunction(() => window.gates?.board, null, { timeout: 30000 });
const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.evaluate(() => { [...document.querySelectorAll("button")].find(b => /Open \.npz/.test(b.textContent)).click(); })]);
await chooser.setFiles(save); await page.waitForTimeout(800);
await page.evaluate(() => [...document.querySelectorAll("button")].find(b => b.textContent === "Got it")?.click());
const bad = [], check = (ok, what) => { console.log(ok ? "  ok  " : "  FAIL", what); if (!ok) bad.push(what); };
await page.mouse.click(300, 300);     // a gesture, for the sound
await page.waitForFunction(() => window.gates.audio, null, { timeout: 15000 });
check(await page.evaluate(() => window.gates.space === null && !window.gates.mic.mic), "off: no space, nothing loaded");
await page.evaluate(() => { const g = window.gates; g.cam.zoom = 14; g.cam.cx = 430; g.cam.cy = 115; g.panel.applyAudio({ micOn: true, micReach: 4, micWalls: 0.6 }); document.getElementById("btn-play").click(); });
// An answer for where the pointer is now, and what each thing weighs in it.
const heard = async () => {
  await page.waitForFunction(() => { const g = window.gates, m = g.mic, f = m.mic?.field; if (!f || m.mic.busy) return false; const a = m.pin || g.cam.screenToWorld(...(m.mouse || [-1e9, 0])); return Math.hypot(a[0] - f.at[0], a[1] - f.at[1]) < 0.1; }, null, { timeout: 15000, polling: 100 }).catch(async (e) => { console.log(await page.evaluate(() => { const m = window.gates.mic; return { on: window.gates.panel.audio.micOn, loading: m.loading, failed: m.failed, mouse: m.mouse, at: m.at, busy: m.mic?.busy, asked: m.mic?.asked?.slice(0, 60), field: m.mic?.field?.at, n: m.mic?.n, why: String(m.mic?.failed || ""), paused: window.gates.clock.paused, audio: !!window.gates.audio }; }), errors); throw e; });
  return page.evaluate(async () => {
    const g = window.gates, { spaceWeights } = await import("./space.js"), sp = g.space, w = spaceWeights(g.sim, g.sim.order, g.sim.gates, sp);
    const all = g.sim.gates.map((q, i) => { const [x, y] = g.sim.originOf(q.row), o = g.sim.orientOf(q.row); return { d: Math.hypot(x + o.w / 2 - sp.mic.at[0], y + o.h / 2 - sp.mic.at[1]), gain: w.gateGain[i], open: w.gateNorm[i] }; });
    const mean = (a, b, k) => { const s = all.filter(q => q.d >= a && q.d < b); return s.reduce((t, q) => t + q[k], 0) / Math.max(1, s.length); };
    return { at: sp.mic.at, near: mean(0, 8, "gain"), mid: mean(15, 25, "gain"), midOpen: mean(15, 25, "open"), far: mean(66, 999, "gain"), lp: [...w.lp].filter(v => v > 0).length, sent: g.audio.rec.spaceKey.includes("mic"), key: sp.mic.key };
  });
};
const to = (x, y) => page.evaluate(([x, y]) => { const g = window.gates, r = document.getElementById("board").getBoundingClientRect(), p = g.cam.worldToScreen(x, y); return [p[0] + r.left, p[1] + r.top]; }, [x, y]).then(p => page.mouse.move(...p));
await to(445, 112); const a = await heard(); console.log("    ", JSON.stringify(a));
check(Math.hypot(a.at[0] - 445, a.at[1] - 112) < 0.2, "it is at the pointer");
check(a.near > 3 * a.mid && a.near > 0.4, "what is near is loud"); check(a.far === 0, "what is far is not heard");
check(a.mid < 0.8 * a.midOpen, "walls take their share"); check(a.lp > 0, "and muffle"); check(a.sent, "the synth was told");
await to(425, 130); const b = await heard();
check(Math.hypot(b.at[0] - 425, b.at[1] - 130) < 0.2 && b.key !== a.key, "it follows the pointer");
await page.evaluate(() => { const g = window.gates; g.panel.applyAudio({ micWalls: 0 }); });
await page.waitForFunction((k) => { const s = window.gates.space; return s?.mic && s.mic.key !== k && s.mic.key.includes("|0|"); }, b.key, { timeout: 20000 });
const c = await heard(); check(Math.abs(c.mid - c.midOpen) < 0.06 * c.midOpen + 0.004, `without walls nothing is in the way (${c.mid.toFixed(3)} of ${c.midOpen.toFixed(3)})`);
await page.evaluate(() => { window.gates.panel.applyAudio({ micWalls: 0.6 }); window.gates.panel.micPinBtn.element.querySelector("button").click(); });
const p = await page.evaluate(() => { const g = window.gates, r = document.getElementById("board").getBoundingClientRect(), q = g.cam.worldToScreen(445, 112); return [q[0] + r.left, q[1] + r.top]; });
const before = await page.evaluate(() => window.gates.board.revision);
await page.mouse.click(...p); await to(420, 125); const d = await heard();
check(Math.hypot(d.at[0] - 445, d.at[1] - 112) < 0.2, "pinned, the pointer leaves it be");
check(await page.evaluate((r) => window.gates.board.revision === r, before), "and the pinning tap built nothing");
if (pic) await page.screenshot({ path: pic });
await page.evaluate(() => { window.gates.panel.applyAudio({ micOn: false }); }); await page.waitForTimeout(200);
check(await page.evaluate(() => window.gates.space === null && window.gates.audio.rec.space === null), "off again: no space");
if (errors.length) { console.log(errors); bad.push("errors"); }
await browser.close(); server.close(); console.log(bad.length ? "FAIL" : "ok"); process.exit(bad.length ? 1 : 0);

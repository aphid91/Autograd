// The GL renderer against the Canvas one, by eye and by number. Not part of
// `node --test` (it needs a browser and a server): run it by hand after a
// change to glboard.js or to anything render.js hands it.
//
//   bash web/build.sh && python3 -m http.server -d _site 8000 &
//   node web/tests/gl_compare.mjs [http://localhost:8000] [out-dir]
//
// Loads the `test` presentation's board, runs it 45 ticks, then for each
// view draws the screen with Dev > GL renderer off and on and compares the
// main canvas pixel for pixel: the mean absolute difference per channel,
// the share of pixels differing by more than 30 (summed over RGB), and the
// mean brightness of each -- the last is what caught sub-pixel shapes
// drawn too bright and a washout that never fired. Writes each pair as
// PNGs into out-dir. Headless Chromium draws WebGL with SwiftShader, a CPU
// rasteriser: a GL frame there takes ~0.5 s, which says nothing about a
// phone's GPU.
//
// Measured when written (phase one): every view under 3 mean, brightness
// within half a level; 1-4% of pixels past 30, 9% with the grid on (its
// one-pixel lines antialias differently) -- edges, not colours or shapes.
import { createRequire } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
const require = createRequire(import.meta.url);
let pw;
try { pw = require("playwright"); } catch { pw = require("/opt/node-tools/node_modules/playwright/index.js"); }

const BASE = process.argv[2] || "http://localhost:8000";
const OUT = process.argv[3] || "gl_compare_out";
mkdirSync(OUT, { recursive: true });

// [name, zoom (0: the whole board), the machine to centre on, layer set-up,
// View keys]. The status colours (on in the test board's view) are worked
// out in GL's shaders and in main.js's gateStatus()/beltStatus() for
// Canvas, so the views below cover each rule they apply: a long afterglow
// caught mid-fade, glow sluggishness, truthiness, the layer override and
// the solo floor.
const VIEWS = [
  ["whole", 0, 0, null, {}],
  ["far", 3, 1500, null, {}],
  ["mid", 12, 1500, null, {}],
  ["close", 40, 1500, null, {}],
  ["closer", 60, 800, null, {}],
  ["grid+tint", 14, 1500, "tint", { grid: true }],
  ["washout", 14, 1500, "inactive", { grid: true }],
  ["afterglow", 14, "active", null, { statusGlow: 40, statusGlowTime: false }, "active14"],
  ["sluggish", 14, "active", null, { statusGlow: 40, statusGlowTime: false, statusSluggish: 2 }, "afterglow"],
  ["truthiness", 14, "active", null, { truthiness: true, statusGlow: 40, statusGlowTime: false }, "afterglow"],
  ["override+solo", 14, 1500, "inactive", { layerHue: true, layerSoloMin: 0.7 }, "washout"],
];
// Each check view names the view it varies (`vs`); the Canvas pictures of
// the two must differ, or the check proved nothing (a fade nobody is in the
// middle of, truth bits never written). "active" centres on a machine
// that fired 3-30 ticks ago with a falsy truth bit (most of the board is
// either always busy or never fires), and "active14" is the plain view
// there, drawn only for this.
VIEWS.splice(5, 0, ["active14", 14, "active", null, {}]);

const browser = await pw.chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
page.on("pageerror", (e) => console.log("page error:", e.message));
page.on("dialog", (d) => d.dismiss());
await page.goto(`${BASE}/index.html#edit=test`);
await page.waitForFunction(() => window.gates?.board?.structs?.length > 1000, null, { timeout: 60000 });
await page.waitForTimeout(1000);
// What each view changes, put back before the next. Truthiness is on for
// the warm-up run, so the truth bits are recorded (they are only written
// while something reads them) and the truthiness view has some falsy ones.
const restore = await page.evaluate(() => ({ ...window.gates.panel.view }));
await page.evaluate(() => window.gates.panel.applyView({ view: { truthiness: true } }));
await page.evaluate(() => document.getElementById("btn-play").click());
await page.waitForTimeout(4000);
await page.evaluate(() => document.getElementById("btn-play").click());

let worst = 0;
const canvasOf = new Map();
let vacuous = 0;
for (const [name, zoom, at, setup, keys, vs] of VIEWS) {
  const shots = [];
  for (const gl of [false, true]) {
    await page.evaluate(([zoom, at, setup, gl, keys, restore]) => {
      const g = window.gates, b = g.board, t = b.layers, sim = g.sim;
      g.cam.frame(b.bounds);
      let row = typeof at === "number" ? b.structs[at].row : -1;
      if (at === "active") {
        const fresh = sim.gates.filter(x => sim.tick - sim.fired[x.row] >= 3 && sim.tick - sim.fired[x.row] <= 30);
        row = (fresh.find(x => !sim.truth[x.row]) || fresh[0]).row;
      }
      const st = b.structs.find(x => x.row === row);
      if (zoom) { g.cam.zoom = zoom; g.cam.cx = st.x; g.cam.cy = st.y; }
      const id = b.layerOf(row);
      for (const l of t.list) { l.active = true; if (setup && l.id) l.tint = 0.6; }
      if (setup === "inactive") { const l = t.list.find(l => l.id === id); if (l) l.active = false; if (t.current === id) t.current = 0; }
      b.layersRev++;
      g.panel.applyView({ view: { ...restore, layers: !!setup, ...keys }, dev: { glRender: gl } });
      g.redraw();
    }, [zoom, at, setup, gl, keys, restore]);
    await page.waitForTimeout(600);
    shots.push(await page.evaluate(() => {
      const c = document.querySelector("canvas");
      const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
      return { w: c.width, h: c.height, px: Array.from(d), url: c.toDataURL() };
    }));
  }
  const [a, b] = shots;
  canvasOf.set(name, a.px);
  if (vs) {
    const r = canvasOf.get(vs);
    let d = 0;
    for (let i = 0; i < r.length; i++) d += Math.abs(r[i] - a.px[i]);
    d /= r.length;
    console.log(`${name.padEnd(13)} differs from ${vs} by ${d.toFixed(2)}${d < 0.05 ? "  -- VACUOUS: the setting changed nothing here" : ""}`);
    if (d < 0.05) vacuous++;
  }
  let sum = 0, big = 0, la = 0, lb = 0;
  const n = a.w * a.h;
  for (let i = 0; i < a.px.length; i += 4) {
    let d = 0;
    for (let c = 0; c < 3; c++) { d += Math.abs(a.px[i + c] - b.px[i + c]); la += a.px[i + c]; lb += b.px[i + c]; }
    sum += d; if (d > 30) big++;
  }
  const mean = sum / (n * 3);
  worst = Math.max(worst, mean);
  console.log(`${name.padEnd(13)} mean|d| ${mean.toFixed(2).padStart(5)}  >30: ${(100 * big / n).toFixed(2).padStart(5)}%  brightness canvas ${(la / n / 3).toFixed(1)} gl ${(lb / n / 3).toFixed(1)}`);
  for (const [s, tag] of [[a, "canvas"], [b, "gl"]]) writeFileSync(`${OUT}/${name}-${tag}.png`, Buffer.from(s.url.split(",")[1], "base64"));
}
await browser.close();
console.log(worst < 3 && !vacuous ? "ok" : worst >= 3 ? "LARGE DIFFERENCES: look at the PNGs" : "a check view was vacuous");

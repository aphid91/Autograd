// Bakes on the fast tick (audio-bake.js bakeAudio(), FastBake) against the
// per-tick bake (`engine: "sim"`: Sim and the recorder, every tick), which
// is the reference.
//
// The claim is the chunked audio's (tests/chunk.test.mjs), carried through a
// bake: at one tick a chunk the two bakes are the same to the bit -- the tap's
// counts are the recorder's bits, and the synth renders a chunk of one tick
// as it renders a tick -- and above it they sound alike: the clicks as loud,
// the drones the averaged envelope of the same activity.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { bakeAudio } from "../audio-bake.js";
import { AUDIO_DEFAULTS } from "../audio-params.js";
import { installWebTypes } from "../webtypes.js";
import { CHUNK_HZ } from "../chunktap.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const SR = 48000;

async function simOf(name) {
  return new Sim(T, await Board.fromNpz(T, buf(readFileSync(join(root, name)))));
}
// Both bakes of the same stretch, from the same start.
async function both(name, opts) {
  const start = await simOf(name);
  for (let i = 0; i < (opts.ahead ?? 0); i++) start.step();
  const base = { ...opts, start, params: { ...AUDIO_DEFAULTS, softClip: false, ...opts.params }, sampleRate: SR };
  const t = [performance.now()];
  const ref = await bakeAudio({ ...base, engine: "sim" });
  t.push(performance.now());
  const fast = await bakeAudio(base);
  t.push(performance.now());
  return { ref, fast, simMs: t[1] - t[0], fastMs: t[2] - t[1] };
}
const power = (x, from = 0) => { let s = 0; for (let i = from; i < x.length; i++) s += x[i] * x[i]; return s; };
const dB = (x) => 10 * Math.log10(x + 1e-30);
// Where two renders first differ, or -1. (Not assert.deepEqual: its diff of
// two long arrays that differ ran the test out of memory.)
const firstDiff = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return i; return a.length === b.length ? -1 : a.length; };

test("at one tick a chunk the fast bake is the per-tick bake, to the bit", async () => {
  for (const [name, rate, params, extra] of [
    ["cpu.npz", 240, {}, {}],
    ["web/presentations/BottomFeeder.npz", 1500, { truthAudio: true, clickDetune: 3 }, {}],
    ["cpu.npz", 3000, { startTick: 900, fadeMs: 40, voiceLimit: 32 }, { ahead: 700 }],
  ]) {
    const { ref, fast } = await both(name, { rate, seconds: 1, params, ...extra });
    assert.equal(fast.samples.length, ref.samples.length);
    assert.ok(power(ref.samples) > 1, `${name} at ${rate}: something sounded`);
    const first = firstDiff(ref.samples, fast.samples);
    assert.equal(first, -1, `${name} at ${rate} tps: differs from sample ${first}`);
    assert.deepEqual([fast.t0, fast.end, fast.rate], [ref.t0, ref.end, ref.rate]);
  }
});

// A soundtrack's weighting follows the camera, asked once a chunk -- once a
// tick at one tick a chunk, as the recorder asked it.
test("a moving spatial weighting bakes the same, at one tick a chunk", async () => {
  const start = await simOf("cpu.npz");
  const spaceAt = (t) => ({ rect: { x: 150 + (t % 400) / 4, y: 40, w: 120, h: 90 }, fringe: 0.3, lp: 0.5 });
  const base = { start, params: { ...AUDIO_DEFAULTS, softClip: false }, rate: 600, seconds: 1, sampleRate: SR, space: spaceAt(0), spaceAt };
  const ref = await bakeAudio({ ...base, engine: "sim" }), fast = await bakeAudio(base);
  assert.ok(power(ref.samples) > 1);
  assert.equal(firstDiff(ref.samples, fast.samples), -1);
});

test("at high rates the fast bake sounds as the per-tick one, and takes a fraction of the time", async (t) => {
  for (const [name, rate] of [["cpu.npz", 100000], ["web/presentations/BottomFeeder.npz", 300000]]) {
    // The clicks alone: as loud (chunk.test.mjs: within a few hundredths of
    // a dB live). The whole mix: the drones are the averaged envelope where
    // the per-tick renderer aliases (see "Chunked audio"), so a little apart.
    const clicks = await both(name, { rate, seconds: 0.5, params: { beltGain: 0 } });
    const dc = dB(power(clicks.fast.samples)) - dB(power(clicks.ref.samples));
    const all = await both(name, { rate, seconds: 0.5, params: {} });
    const da = dB(power(all.fast.samples)) - dB(power(all.ref.samples));
    t.diagnostic(`${name} at ${rate}: clicks ${dc.toFixed(2)} dB, all ${da.toFixed(2)} dB; per-tick ${all.simMs.toFixed(0)} ms, fast ${all.fastMs.toFixed(0)} ms`);
    assert.ok(power(clicks.ref.samples) > 1 && power(all.ref.samples) > 1);
    assert.ok(Math.abs(dc) < 0.3, `${name}: clicks ${dc.toFixed(2)} dB apart`);
    assert.ok(Math.abs(da) < 3, `${name}: the mix ${da.toFixed(2)} dB apart`);
    assert.ok(all.fastMs * 2 < all.simMs, `${name}: the fast bake took ${all.fastMs.toFixed(0)} ms against ${all.simMs.toFixed(0)}`);
  }
});

// A script's timeline: the rate glides, so the chunks close at each change
// and are placed through their own first ticks.
test("a bake under a timeline: the right length, and as loud as the per-tick one", async (t) => {
  // A rate gliding from 2k to 40k ticks a second over a second, then held:
  // rate(s) = 2000 + 38000 s, ticks = 2000 s + 19000 s^2.
  const tickAt = (s) => (s < 1 ? 2000 * s + 19000 * s * s : 21000 + 40000 * (s - 1));
  const secAt = (k) => {
    if (k >= 21000) return 1 + (k - 21000) / 40000;
    return (-2000 + Math.sqrt(2000 * 2000 + 4 * 19000 * k)) / (2 * 19000);
  };
  const rateAt = (k) => 2000 + 38000 * Math.min(1, secAt(k));
  const timeline = { tickAt, secAt, rateAt };
  const { ref, fast } = await both("cpu.npz", { rate: 2000, seconds: 1.5, timeline, params: { beltGain: 0 } });
  assert.equal(fast.samples.length, ref.samples.length);
  assert.equal(fast.samples.length, Math.round(1.5 * SR));
  // Second by second: the glide (one tick a chunk at first), then 40k.
  for (const [a, b] of [[0.1, 0.5], [0.5, 1], [1, 1.5]]) {
    const x = (s) => s.subarray(Math.round(a * SR), Math.round(b * SR));
    const d = dB(power(x(fast.samples))) - dB(power(x(ref.samples)));
    t.diagnostic(`${a}-${b} s: ${d.toFixed(2)} dB`);
    assert.ok(power(x(ref.samples)) > 0.1 && Math.abs(d) < 0.5, `${a}-${b} s: ${d.toFixed(2)} dB`);
  }
  assert.ok(CHUNK_HZ * 2 > 2000, "the glide starts at one tick a chunk");
});

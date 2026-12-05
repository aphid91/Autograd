// Chunked audio (chunktap.js): the fast tick's audio tap against the
// recorder's per-tick bits (audio.js), and the synth playing chunks
// (audio-dsp.js).
//
// The tap's claim is exact: at one tick a chunk its counts ARE the
// recorder's bits, tick for tick, and at any chunk size each count is the
// number of its chunk's ticks the recorder set that run's bit on -- the
// recorder heard every tick, the tap only the pushes and pops. Same for the
// fires (summed) and the truthiness flips.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { FastSim } from "../fastsim.js";
import { ChunkTap, chunkFor, CHUNK_HZ } from "../chunktap.js";
import { Recorder } from "../audio.js";
import { AUDIO_DEFAULTS } from "../audio-params.js";
import { GatesSynth } from "../audio-dsp.js";
import { installWebTypes } from "../webtypes.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const withBelts = (v, d) => ({ ...T, sim: { ...T.sim, SPEED: v * T.sim.UNIT, SPACING: d * T.sim.UNIT } });

// A reference Sim with a recorder hearing it, and a FastSim (on its own
// board) with a ChunkTap on the recorder's configuration, at `rate`.
async function rig(name, rate, { types = T, truth = false, cutoff = 512, warm = 0 } = {}) {
  const path = join(root, name);
  const ref = new Sim(types, await Board.fromNpz(types, buf(readFileSync(path))));
  const other = new Sim(types, await Board.fromNpz(types, buf(readFileSync(path))));
  ref.truthOn = other.truthOn = truth;
  // Started mid-run: the runs already moving then are heard from the start.
  for (let i = 0; i < warm; i++) { ref.step(); other.step(); }
  const log = [];
  const rec = new Recorder({ postMessage: (m) => log.push(m) },
                           { ...AUDIO_DEFAULTS, beltCutoff: cutoff, truthAudio: truth });
  rec.attach(ref);
  rec.ensure(ref);
  const fast = (globalThis.FAST_ENGINE?.make ?? ((x) => new FastSim(x)))(other);
  fast.truthOn = truth;
  fast.audio = new ChunkTap(rec.tapConfig(ref), fast, rate);
  return { ref, rec, log, fast };
}

// The recorder's ticks, flattened: per tick the set of candidates on, the
// two fire sums (and the falsy ones), and the flips by tick.
function ticksOf(log) {
  const out = [];
  for (const b of log) {
    if (b.type !== "ticks") continue;
    for (let k = 0; k < b.n; k++) {
      const on = [];
      for (let w = 0; w < b.words; w++) {
        let x = b.bits[k * b.words + w];
        while (x) { const i = 31 - Math.clz32(x); x &= ~(1 << i); on.push(w * 32 + i); }
      }
      const flips = b.tf ? Array.from(b.tf.subarray(k ? b.to[k - 1] : 0, b.to[k])) : [];
      out.push({ on: on.sort((a, c) => a - c), f0: b.f0[k], f1: b.f1[k], f0F: b.f0F?.[k] ?? 0, f1F: b.f1F?.[k] ?? 0, flips });
    }
  }
  return out;
}

// The tap's chunks, flattened: per chunk candidate -> count, and the rest.
function chunksOf(batches) {
  const out = [];
  for (const b of batches) {
    for (let k = 0; k < b.n; k++) {
      const counts = new Map();
      for (let e = b.doff[k]; e < b.doff[k + 1]; e++) counts.set(b.di[e], b.dv[e]);
      const flips = b.tf ? Array.from(b.tf.subarray(k ? b.to[k - 1] : 0, b.to[k])) : [];
      const bins = (s) => s ? Array.from(s.subarray(k * b.B, (k + 1) * b.B)) : null;
      out.push({ per: b.per, tick: b.tick0 + k * b.per, counts, f0: b.f0[k], f1: b.f1[k], f0F: b.f0F?.[k] ?? 0, f1F: b.f1F?.[k] ?? 0, flips,
                 B: b.B, s0: bins(b.s0), s1: bins(b.s1), s0F: bins(b.s0F), s1F: bins(b.s1F) });
    }
  }
  return out;
}

function run(r, N) {
  const batches = [];
  for (let t = 0; t < N; t++) {
    r.ref.step(); r.fast.step();
    if (t % 50 === 49) { r.rec.flush(30); const b = r.fast.audio.take(); if (b) batches.push(...b); }
  }
  r.rec.flush(30);
  const b = r.fast.audio.take(); if (b) batches.push(...b);
  return { ticks: ticksOf(r.log), chunks: chunksOf(batches) };
}

// Each chunk against the sum of its ticks.
function compare(ticks, chunks, what, t0 = 0) {
  let checked = 0, active = 0;
  for (const c of chunks) {
    if (c.tick - t0 + c.per > ticks.length) break;
    const want = new Map();
    let f0 = 0, f1 = 0, f0F = 0, f1F = 0;
    const flips = [];
    for (let t = c.tick - t0; t < c.tick - t0 + c.per; t++) {
      for (const i of ticks[t].on) want.set(i, (want.get(i) || 0) + 1);
      f0 += ticks[t].f0; f1 += ticks[t].f1; f0F += ticks[t].f0F; f1F += ticks[t].f1F;
      flips.push(...ticks[t].flips);
    }
    const got = [...c.counts].sort((a, b) => a[0] - b[0]), exp = [...want].sort((a, b) => a[0] - b[0]);
    if (JSON.stringify(got) !== JSON.stringify(exp)) {
      const miss = exp.filter(([i, n]) => c.counts.get(i) !== n).slice(0, 5), extra = got.filter(([i]) => !want.has(i)).slice(0, 5);
      assert.fail(`${what}: chunk at tick ${c.tick} (${c.per} ticks): want ${JSON.stringify(miss)} got ${JSON.stringify(miss.map(([i]) => [i, c.counts.get(i)]))}, extra ${JSON.stringify(extra)}`);
    }
    for (const [k, a, b] of [["f0", c.f0, f0], ["f1", c.f1, f1], ["f0F", c.f0F, f0F], ["f1F", c.f1F, f1F]]) {
      assert.ok(Math.abs(a - b) <= 1e-4 * Math.max(1, b), `${what}: chunk at tick ${c.tick}: ${k} ${a} vs ${b}`);
    }
    assert.deepEqual(c.flips, flips, `${what}: chunk at tick ${c.tick}: truthiness flips`);
    // The fire bins: bin j holds the ticks [j * per / B, (j + 1) * per / B)
    // of the chunk -- one tick a bin while the chunk is at most BINS ticks.
    for (const [k, key] of [["s0", "f0"], ["s1", "f1"], ["s0F", "f0F"], ["s1F", "f1F"]]) {
      if (!c[k]) continue;
      const want = new Array(c.B).fill(0);
      for (let t = 0; t < c.per; t++) want[Math.floor(t * c.B / c.per)] += ticks[c.tick - t0 + t][key];
      c[k].forEach((v, j) => assert.ok(Math.abs(v - want[j]) <= 1e-4 * Math.max(1, want[j]), `${what}: chunk at tick ${c.tick}: ${k} bin ${j} ${v} vs ${want[j]}`));
    }
    checked++;
    active += c.counts.size;
  }
  assert.ok(checked > 20 && active > 0, `${what}: ${checked} chunks, ${active} active entries -- nothing heard?`);
  return checked;
}

for (const [name, types, note] of [
  ["cpu.npz", T, ""], ["Ram2.npz", T, ""], ["web/presentations/BottomFeeder.npz", T, ""],
  ["web/saves/GameOfLife_SLOW.npz", T, ""], ["web/presentations/test.npz", T, ""],
  ["cpu.npz", withBelts(1, 2), " (spacing 2, speed 1)"], ["Ram2.npz", withBelts(3, 1), " (spacing 1, speed 3)"],
]) {
  test(`one tick a chunk: the tap's counts are the recorder's bits, every tick: ${name}${note}`, async () => {
    const r = await rig(name, CHUNK_HZ, { types, truth: true });
    assert.equal(r.fast.audio.C, 1);
    const { ticks, chunks } = run(r, 400);
    assert.equal(compare(ticks, chunks, name), 400);
  });
}

test("a chunk of many ticks counts each run's active ticks within it, exactly", async () => {
  for (const [name, rate] of [["cpu.npz", 7 * CHUNK_HZ], ["web/presentations/BottomFeeder.npz", 600000], ["Ram2.npz", 33 * CHUNK_HZ]]) {
    const r = await rig(name, rate, { truth: true });
    assert.equal(r.fast.audio.C, chunkFor(rate));
    const { ticks, chunks } = run(r, 40 * chunkFor(rate));
    compare(ticks, chunks, `${name} at ${rate} tps`);
  }
});

test("a rate change closes the partial chunk as a batch of its own", async () => {
  const r = await rig("cpu.npz", 10 * CHUNK_HZ, { truth: true });
  const batches = [];
  for (let t = 0; t < 1200; t++) {
    if (t === 335) r.fast.audio.setRate(3 * CHUNK_HZ);
    if (t === 777) r.fast.audio.setRate(CHUNK_HZ);
    r.ref.step(); r.fast.step();
  }
  r.rec.flush(30);
  batches.push(...r.fast.audio.take());
  const pers = batches.map(b => `${b.per}x${b.n}@${b.tick0}`);
  // 33 chunks of 10, the partial [330, 335), 147 chunks of 3 from 335, the
  // partial [776, 777), then chunks of 1.
  assert.deepEqual(batches.map(b => b.per), [10, 5, 3, 1, 1], pers.join(" "));
  assert.equal(batches[1].tick0, 330, "the partial chunk starts where the last whole one ended");
  assert.equal(batches[2].tick0, 335, "the new segment starts at the change");
  compare(ticksOf(r.log), chunksOf(batches), "rate changes");
});

test("a tap started mid-run hears the runs already moving", async () => {
  for (const [name, rate] of [["cpu.npz", CHUNK_HZ], ["web/presentations/BottomFeeder.npz", CHUNK_HZ], ["cpu.npz", 9 * CHUNK_HZ]]) {
    const r = await rig(name, rate, { truth: true, warm: 777 });
    const { ticks, chunks } = run(r, 600);
    compare(ticks, chunks, `${name} from tick 777 at ${rate}`, 777);
  }
});

// --- the synth ----------------------------------------------------------------

const SR = 48000;

// A real save played two ways through the realtime synth, a frame at a
// time as the page does: A from the recorder's per-tick bits, B from the
// chunk tap. Returns both outputs.
async function playBoth(name, rate, secs, params = {}, truth = false, offline = false) {
  const r = await rig(name, rate, { truth, cutoff: params.beltCutoff ?? 64 });
  const p = { ...AUDIO_DEFAULTS, softClip: false, truthAudio: truth, ...params };
  // Offline, every tick (chunk) plays at its own exact sample: no playback
  // speed of each synth's own to drift the two apart.
  const A = new GatesSynth(SR, { offline }), B = new GatesSynth(SR, { offline });
  for (const s of [A, B]) s.message({ type: "params", p });
  r.rec.flush(rate);
  for (const m of r.log.splice(0)) { A.message(structuredClone(m)); B.message(structuredClone(m)); }
  const oa = new Float32Array(SR * secs), ob = new Float32Array(SR * secs);
  if (offline) {
    // Offline takes every tick before rendering any (a bake's contract).
    for (let i = 0; i < rate * secs; i++) { r.ref.step(); r.fast.step(); }
    r.rec.flush(rate);
    for (const m of r.log.splice(0)) A.message(m);
    for (const c of r.fast.audio.take() || []) B.message({ type: "ticks", ...c });
    A.render(oa, oa.length); B.render(ob, ob.length);
    return { oa, ob };
  }
  let bank = 0, blocks = 0;
  for (let f = 0; f < secs * 60; f++) {
    bank += rate / 60;
    const n = Math.floor(bank); bank -= n;
    for (let i = 0; i < n; i++) { r.ref.step(); r.fast.step(); }
    r.rec.flush(rate);
    for (const m of r.log.splice(0)) A.message(m);
    for (const c of r.fast.audio.take() || []) B.message({ type: "ticks", ...c });
    for (; blocks < Math.round((f + 1) * SR / 60 / 128); blocks++) {
      A.render(oa.subarray(blocks * 128), 128); B.render(ob.subarray(blocks * 128), 128);
    }
  }
  return { oa, ob };
}
const dB = (x) => 10 * Math.log10(x + 1e-30);
const power = (o, from) => { let s = 0; for (let i = from; i < o.length; i++) s += o[i] * o[i]; return s; };

test("at one tick a chunk the synth renders chunks to the bit as it renders ticks", async () => {
  for (const [name, rate, params, truth] of [
    ["cpu.npz", 300, {}, false], ["cpu.npz", 3000, { clickDetune: 3, voiceLimit: 48 }, true],
    ["web/presentations/BottomFeeder.npz", 1500, { clickJitter: 0 }, true], ["Ram2.npz", 3999, { clickJitter: 2, beltCutoff: 200 }, false],
  ]) {
    const { oa, ob } = await playBoth(name, rate, 1, params, truth);
    let first = -1, sig = 0;
    for (let i = 0; i < oa.length; i++) { sig += oa[i] * oa[i]; if (first < 0 && oa[i] !== ob[i]) first = i; }
    assert.ok(sig > 1, `${name} at ${rate}: something sounded (${sig})`);
    assert.equal(first, -1, `${name} at ${rate} tps: differs from sample ${first}`);
  }
});

// Above one tick a chunk the click bins are a tick each (to BINS ticks a
// chunk) or a few ticks each, so the clicks are what the ticks made.
test("the clicks of chunks are as loud as the ticks', from 10k to 400k ticks a second", async (t) => {
  for (const [rate, extra] of [[10000, {}], [100000, { gateSteady: true }], [400000, {}], [150000, { clickJitter: 0 }]]) {
    const { oa, ob } = await playBoth("cpu.npz", rate, 1, { beltGain: 0, ...extra });
    assert.ok(power(oa, SR / 4) > 1, `${rate} tps: the clicks sounded`);
    const d = dB(power(ob, SR / 4)) - dB(power(oa, SR / 4));
    t.diagnostic(`${rate} tps: ${d.toFixed(3)} dB`);
    assert.ok(Math.abs(d) < 0.25, `${rate} tps: chunks ${d.toFixed(2)} dB from ticks`);
  }
});

// A run's drone at a fraction of a chunk's ticks: the envelope is the one
// the true on/off signal drives, averaged. Measured against that signal
// stepped 64 times a sample -- which the per-tick renderer, sampling a
// tick's state at sample boundaries, misses on a periodic pattern (and
// gets right on a random one).
test("a chunk's drone follows the envelope the run's real activity drives", () => {
  const ideal = (rate, on, atk, rel) => {
    const sub = 64, a = 1 - Math.exp(-1 / (SR * sub * atk / 1000)), r = 1 - Math.exp(-1 / (SR * sub * rel / 1000));
    let e = 0, acc = 0, n = 0;
    for (let q = 0; q < SR * sub; q++) {
      const o = on(Math.floor(q / sub / SR * rate), rate);
      e += ((o ? 1 : 0) - e) * (o ? a : r);
      if (q > SR * sub / 4) { acc += e; n++; }
    }
    return acc / n;
  };
  const env = (rate, per, on, p) => {
    const s = new GatesSynth(SR, { offline: true });
    s.message({ type: "params", p: { ...AUDIO_DEFAULTS, ...p } });
    s.message({ type: "config", gen: 1, lengths: Float64Array.of(10), groups: [0, 0] });
    const nc = rate / per, di = [], dv = [], doff = [0];
    for (let c = 0; c < nc; c++) {
      let k = 0;
      for (let t = c * per; t < (c + 1) * per; t++) k += on(t, rate) ? 1 : 0;
      if (k) { di.push(0); dv.push(k); }
      doff.push(di.length);
    }
    const z = new Float32Array(nc);
    s.message({ type: "ticks", gen: 1, n: nc, tick0: 0, words: 1, rate: rate / per, tickRate: rate, per, B: 1, s0: z, s1: z, f0: z, f1: z,
                di: Int32Array.from(di), dv: Uint16Array.from(dv), doff: Uint32Array.from(doff) });
    let acc = 0, n = 0;
    const out = new Float32Array(1);
    for (let q = 0; q < SR; q++) { s.render(out, 1); if (q > SR / 4) { acc += s.nv ? s.vEnv[0] : 0; n++; } }
    return acc / n;
  };
  const pats = {
    "1 in 10": (t) => t % 10 === 0,
    "bursts": (t) => t % 300 < 40,
    "random 30%": (t) => ((Math.imul(t, 2654435761) >>> 0) / 2 ** 32) < 0.3,
    // On in every chunk, at 90% and then at 10%: the voice never turns off,
    // so only a change of fraction can bring the drone down.
    "90% then 10%": (t, rate) => t < rate / 2 ? t % 10 < 9 : t % 10 === 0,
  };
  for (const [rate, per] of [[20000, 10], [400000, 200]]) {
    for (const [k, on] of Object.entries(pats)) {
      for (const [atk, rel] of [[5, 40], [40, 5]]) {
        const I = ideal(rate, on, atk, rel), E = env(rate, per, on, { attackMs: atk, releaseMs: rel });
        assert.ok(Math.abs(E - I) < 0.01 * I + 1e-3, `${k} at ${rate} (attack ${atk}, release ${rel}): ${E.toFixed(4)} vs ${I.toFixed(4)}`);
      }
    }
  }
});

test("the worker hears the fast tick in chunks when it has a line to the synth", async () => {
  const { SimHost, boardMessage, exportFull } = await import("../simhost.js");
  const board = await Board.fromNpz(T, buf(readFileSync(join(root, "cpu.npz"))));
  const mirror = new Sim(T, board);
  const posted = [];
  const host = new SimHost(T, () => {});
  const send = (m) => { const { transfer, ...rest } = m; host.message(structuredClone(rest)); };
  send({ ...boardMessage(mirror, mirror.lastAlloc, true), epoch: 1 });
  const rec = new Recorder({ postMessage: () => {} }, { ...AUDIO_DEFAULTS });
  rec.attach(mirror); rec.ensure(mirror);
  host.message({ type: "audioport", port: { postMessage: (m) => posted.push(m) } });
  send({ type: "audio", cfg: rec.tapConfig(mirror) });
  send({ type: "rate", rate: 200000 });
  assert.ok(host.fast && host.tap instanceof ChunkTap, "a FastSim and a chunk tap");
  for (let i = 0; i < 5000; i++) host.ticker().step();
  host.sendAudio();
  const ticks = posted.filter(m => m.type === "ticks");
  assert.ok(ticks.length && ticks.every(m => m.per === chunkFor(200000) && m.di), "chunks, at the rate's size");
  // Without the line the Recorder takes the ticks, so Sim ticks with the
  // per-tick tap.
  host.message({ type: "audioport", port: null });
  assert.equal(host.fast, null);
  assert.ok(host.tap && !(host.tap instanceof ChunkTap));
  // Audio off: the FastSim again.
  send({ type: "audio", cfg: null });
  assert.ok(host.fast && host.tap === null);
});

// Up to BINS ticks a chunk a bin is a tick, with that tick's own hash: the
// clicks land where the per-tick renderer put them, give or take the
// rounding of a chunk's clock against a tick's -- so the two click tracks
// are the same signal, not merely as loud.
test("at a tick a bin the chunks' clicks are the ticks' clicks", async () => {
  for (const [rate, extra] of [[10000, {}], [40000, { clickDetune: 4 }]]) {
    const { oa, ob } = await playBoth("cpu.npz", rate, 1, { beltGain: 0, ...extra }, false, true);
    let ab = 0, aa = 0, bb = 0;
    for (let i = SR / 4; i < oa.length; i++) { ab += oa[i] * ob[i]; aa += oa[i] * oa[i]; bb += ob[i] * ob[i]; }
    const r = ab / Math.sqrt(aa * bb);
    assert.ok(aa > 1 && r > 0.999, `${rate} tps: correlation ${r.toFixed(4)}`);
  }
});

// What follows the tick rate follows the sim's, not the chunks': pitch
// tracking (beltTrack) and steady gates.
test("a chunk's drone is pitched by the ticks' rate, not the chunks'", () => {
  // A gentle tracking, so neither pitch reaches the synth's ceiling.
  const p = { ...AUDIO_DEFAULTS, beltTrack: 0.1, trackRef: 30 };
  const voiceInc = (msg) => {
    const s = new GatesSynth(SR, { offline: true });
    s.message({ type: "params", p });
    s.message({ type: "config", gen: 1, lengths: Float64Array.of(4), groups: [0, 0] });
    s.message(msg);
    s.render(new Float32Array(64), 64);
    assert.ok(s.nv === 1);
    return s.vInc[0];
  };
  const z = new Float32Array(1);
  const tick = voiceInc({ type: "ticks", gen: 1, n: 1, tick0: 0, words: 1, rate: 100000, bits: Uint32Array.of(1), f0: z, f1: z });
  const chunk = voiceInc({ type: "ticks", gen: 1, n: 1, tick0: 0, words: 1, rate: 2000, tickRate: 100000, per: 50, B: 1, s0: z, s1: z, f0: z, f1: z,
                           di: Int32Array.of(0), dv: Uint16Array.of(50), doff: Uint32Array.of(0, 1) });
  assert.equal(chunk, tick);
});

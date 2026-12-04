// Baking: the sound of a stretch of ticks rendered ahead of time, with no
// frame budget and no deadline -- every tick lands exactly once, evenly
// spaced, through the same synth (offline) and the same recorder realtime
// uses. Main-thread, in chunks, so the page stays responsive and the bake
// can be cancelled.
//
// It runs on a clone of the sim, so the live board is never touched. The
// caller hands it a sim at the bake's first tick (main.js resets first and
// keeps that state, so Reset can return to it exactly).

import { GatesSynth } from "./audio-dsp.js";
import { Recorder } from "./audio.js";
import { FastSim } from "./fastsim.js";
import { WasmSim, wasmModule } from "./wasmsim.js";
import { ChunkTap } from "./chunktap.js";
import { spaceKey } from "./space.js";

const CHUNK_MS = 25;   // work between yields

// Render the ticks [t0, t0 + seconds * rate) of `start` (a Sim, not
// modified) at `rate`. Resolves to { samples, sampleRate, t0, end, rate } --
// samples[0] is the start of tick t0 -- or null if `shouldStop()` turned
// true. t0 defaults to the start tick (the Bake dialog: audio from there);
// a video passes its own first tick, so the soundtrack starts and ends with
// the picture, silent before the start tick if that comes later.
//
// `timeline`, if given ({ rateAt(tick), secAt(tick), tickAt(sec) }, ticks
// from t0; a script's, script.js), replaces the fixed rate: tick k starts
// at sample round((secAt(k) - secAt(from)) * sampleRate) -- handed to the
// synth as `tickSample` -- and each batch carries its ticks' rate, so pitch
// tracking and steady gate loudness follow it. `prepare(sim)` is called on
// the bake's own clone before it steps (a script's presses: beforeStep).
//
// It runs the fast tick and hears it in chunks (FastBake, below): the path
// live playback takes, so a bake sounds as live does. `engine: "sim"` is
// the old path -- Sim and the per-tick recorder -- kept as the reference
// tests/bake.test.mjs holds the fast one to, and taken for a board the fast
// tick cannot run (FastSim.supports()).
export async function bakeAudio(opts) {
  if (opts.engine === "sim" || !FastSim.supports(opts.start)) return bakeAudioSim(opts);
  const { start, params, rate, seconds, sampleRate, onProgress, shouldStop, t0: from0, selection = null,
          space = null, spaceAt = null, timeline = null, prepare = null } = opts;
  const sim = start.clone();
  prepare?.(sim);
  const fast = await fastOf(sim);
  fast.beforeStep = sim.beforeStep;
  const t0 = from0 ?? Math.max(params.startTick, sim.tick);
  const end = timeline ? t0 + Math.max(1, Math.ceil(timeline.tickAt(seconds)))
                       : t0 + Math.max(1, Math.round(seconds * rate));
  const warm = Math.ceil(Math.max(0.5, (params.attackMs + params.releaseMs) / 1000 + 0.05) * (timeline ? timeline.rateAt(0) : rate));
  const from = Math.max(sim.tick, t0 - warm);
  const yieldNow = () => new Promise(r => setTimeout(r, 0));
  const progress = () => onProgress?.((fast.tick - start.tick) / Math.max(1, end - start.tick), fast.tick, end);
  // Silent run-up to the warm-up: ticks only, nothing heard.
  let last = performance.now();
  while (fast.tick < from) {
    fast.step();
    if (performance.now() - last > CHUNK_MS) {
      progress(); await yieldNow(); last = performance.now();
      if (shouldStop?.()) return null;
    }
  }
  const bake = new FastBake({ fast, sim, params, rate, sampleRate, selection, space, spaceAt, timeline, t0, end });
  while (fast.tick < end) {
    bake.step();
    if (performance.now() - last > CHUNK_MS) {
      bake.pump();
      progress(); await yieldNow(); last = performance.now();
      if (shouldStop?.()) return null;
    }
  }
  return bake.finish(seconds);
}

// The fast tick for a bake or a video: in WebAssembly when the module is
// loaded (async: this is the main thread), else in JS.
export async function fastOf(sim) {
  if (wasmModule()) {
    try { return await WasmSim.create(sim); } catch (e) { console.warn?.("WasmSim refused:", e?.message || e); }
  }
  return new FastSim(sim);
}

// A bake in progress on the fast tick, stepped by its owner: the audio bake
// above, straight to its end, or a video (video.js), frame by frame, its
// pictures drawn from the same FastSim. `fast` is at the tick the sound
// starts (`from`, at most t0: earlier is the warm-up, rendered and cut);
// `sim` is the Sim it was compiled from, which the recorder configures from
// (the candidates, the gates' groups, the spatial weights) and is otherwise
// never stepped. The synth renders offline, every chunk fed before its
// samples, exactly as the per-tick bake did with ticks.
export class FastBake {
  constructor({ fast, sim, params, rate, sampleRate, selection = null, space = null, spaceAt = null, timeline = null, t0, end }) {
    this.fast = fast; this.sim = sim; this.timeline = timeline; this.t0 = t0; this.end = end;
    this.rate = rate; this.sampleRate = sampleRate; this.spaceAt = spaceAt;
    const from = this.from = fast.tick;
    const synth = this.synth = new GatesSynth(sampleRate, { offline: true });
    synth.message({ type: "params", p: { ...params } });
    // The recorder configures, never records: the candidates and groups and
    // weights go to the synth, and the FastSim's tap hears the ticks.
    fast.writeTo(sim);
    const rec = this.rec = new Recorder({ postMessage: (m) => synth.message(m) }, params, selection, space);
    rec.attach(sim);
    rec.ensure(sim);
    fast.truthOn = fast.truthOn || rec.truth;
    this.r = timeline ? timeline.rateAt(Math.max(0, from - t0)) : rate;
    this.tap = new ChunkTap(rec.tapConfig(sim), fast, this.r);
    this.gains();
    fast.audio = this.tap;
    this.nextSpace = spaceAt ? from : Infinity;
    // Where tick `from + k` starts, in samples from `from`'s start (k may be
    // fractional): exactly the per-tick bake's sums.
    const spt = sampleRate / rate;
    const s0 = timeline ? timeline.secAt(Math.max(0, from - t0)) : 0;
    this.sampleOf = timeline ? (k) => (timeline.secAt(Math.max(0, from + k - t0)) - s0) * sampleRate : (k) => k * spt;
    // ...and where chunk x starts, for the synth: at a fixed rate x chunks
    // of C ticks (the per-tick bake's own sum, x * sr / rate, at one tick a
    // chunk); under a timeline through each chunk's first tick, kept as the
    // chunks are fed, fractions within it linear in its ticks.
    this.cStart = []; this.cPer = [];
    synth.tickSample = timeline
      ? (x) => {
          const i = Math.min(Math.floor(x), this.cStart.length - 1), f = x - i;
          return i < 0 ? 0 : this.sampleOf(this.cStart[i] - from + f * this.cPer[i]);
        }
      : (x) => x * this.tap.C * sampleRate / rate;
    this.total = Math.round(this.sampleOf(end - from));
    this.out = new Float32Array(this.total);
    this.rendered = 0;
    this.fedTo = from;       // the first tick of the last chunk fed
  }

  // One tick. Under a timeline a change of rate of more than a tenth of a
  // percent closes what is heard at the old one (a batch plays at one
  // rate); a spatial weighting is asked again once a chunk.
  step() {
    const fast = this.fast;
    if (this.timeline) {
      const r1 = this.timeline.rateAt(Math.max(0, fast.tick - this.t0));
      if (Math.abs(r1 - this.r) > 1e-3 * this.r) { this.r = r1; this.tap.setRate(r1); }
    }
    if (fast.tick >= this.nextSpace) {
      this.nextSpace = fast.tick + this.tap.C;
      const sp = this.spaceAt(fast.tick);
      if (spaceKey(sp) !== this.rec.spaceKey) {
        // What was heard under the old weights, fed and rendered: the synth
        // applies new weights the moment they arrive, so sending them ahead
        // of the samples they do not belong to made a bake depend on how
        // far it had rendered -- on how fast the machine was.
        this.send();
        this.renderTo(Math.floor(this.sampleOf(this.tap.cs - this.from)));
        this.rec.setSpace(sp);
        this.gains();
      }
    }
    fast.step();
  }

  // The gates' spatial gains, as the recorder set them on the Sim's gates:
  // doubles, as the per-tick bake sums them (a worker's tap takes float32s,
  // through a message). Not load-bearing: the difference is below the
  // float32 output's last bit (mutation-tested).
  gains() { this.tap.again = Float64Array.from(this.sim.gates, g => g.again ?? 1); }

  // The chunks closed so far to the synth.
  send() {
    const bs = this.tap.take();
    if (!bs) return;
    for (const b of bs) {
      this.synth.message({ type: "ticks", ...b });
      for (let k = 0; k < b.n; k++) { this.cStart.push(b.tick0 + k * b.per); this.cPer.push(b.per); }
      this.fedTo = b.tick0 + (b.n - 1) * b.per;
    }
  }

  // Feed what is closed and render up to the start of the last chunk fed:
  // never into a chunk that has not been fed.
  pump() {
    this.send();
    this.renderTo(Math.floor(this.sampleOf(this.fedTo - this.from)));
  }

  renderTo(upto) {
    upto = Math.min(this.total, upto);
    while (this.rendered < upto) {
      const n = Math.min(128, upto - this.rendered);
      this.synth.render(this.out.subarray(this.rendered, this.rendered + n), n);
      this.rendered += n;
    }
  }

  // Samples from t0's start, rendered so far (a video feeds them as it goes).
  get skip() { return Math.round(this.sampleOf(this.t0 - this.from)); }
  ready() { return this.out.subarray(this.skip, Math.max(this.skip, this.rendered)); }

  // Every tick to the end heard and rendered: the bake's result.
  finish(seconds) {
    while (this.fast.tick < this.end) this.step();
    this.tap.flush();
    this.send();
    this.renderTo(this.total);
    this.fast.audio = null;
    this.rec.detach();
    const skip = this.skip;
    const len = this.timeline ? Math.min(this.out.length - skip, Math.round(seconds * this.sampleRate)) : this.out.length - skip;
    return { samples: this.out.slice(skip, skip + len), sampleRate: this.sampleRate, t0: this.t0, end: this.end, rate: this.rate };
  }
}

// The per-tick bake: Sim and the recorder, every tick (see bakeAudio()).
export async function bakeAudioSim({ start, params, rate, seconds, sampleRate, onProgress, shouldStop, t0: from0, selection = null,
                                     space = null, spaceAt = null, timeline = null, prepare = null }) {
  const sim = start.clone();
  prepare?.(sim);
  const t0 = from0 ?? Math.max(params.startTick, sim.tick);
  const end = timeline ? t0 + Math.max(1, Math.ceil(timeline.tickAt(seconds)))
                       : t0 + Math.max(1, Math.round(seconds * rate));
  // The synth runs from a little before t0, silent, so a drone already
  // sounding at t0 fades in rather than starting cold.
  const warm = Math.ceil(Math.max(0.5, (params.attackMs + params.releaseMs) / 1000 + 0.05) * (timeline ? timeline.rateAt(0) : rate));
  const from = Math.max(sim.tick, t0 - warm);

  const synth = new GatesSynth(sampleRate, { offline: true });
  synth.message({ type: "params", p: { ...params } });
  const rec = new Recorder({ postMessage: (m) => synth.message(m) }, params, selection, space, spaceAt);
  const spt = sampleRate / rate;                     // samples per tick, at a fixed rate
  // Where tick `from + k` starts, in samples from `from`'s start (k may be fractional).
  const s0 = timeline ? timeline.secAt(Math.max(0, from - t0)) : 0;
  const sampleOf = timeline ? (k) => (timeline.secAt(Math.max(0, from + k - t0)) - s0) * sampleRate : (k) => k * spt;
  if (timeline) synth.tickSample = sampleOf;
  const total = Math.round(sampleOf(end - from));
  const out = new Float32Array(total);
  let rendered = 0;
  const renderTo = (upto) => {
    upto = Math.min(total, upto);
    while (rendered < upto) {
      const n = Math.min(128, upto - rendered);
      synth.render(out.subarray(rendered, rendered + n), n);
      rendered += n;
    }
  };
  const yieldNow = () => new Promise(r => setTimeout(r, 0));
  const progress = () => onProgress?.((sim.tick - start.tick) / Math.max(1, end - start.tick), sim.tick, end);

  // Silent run-up to the warm-up: ticks only.
  let last = performance.now();
  while (sim.tick < from) {
    sim.step();
    if (performance.now() - last > CHUNK_MS) {
      progress(); await yieldNow(); last = performance.now();
      if (shouldStop?.()) return null;
    }
  }
  rec.attach(sim);
  // New weights (spaceAt) reach the synth at once, so the samples before
  // them are rendered first: the recorder has just flushed the ticks before
  // this one (Recorder.setSpace()).
  rec.beforeSpace = () => renderTo(Math.floor(sampleOf(sim.tick - from)));
  // A batch is played at one rate: under a timeline, a change of rate of
  // more than a tenth of a percent flushes what is recorded at the old one.
  let r = timeline ? timeline.rateAt(Math.max(0, sim.tick - t0)) : rate;
  // ...and new weights flush what is recorded too (Recorder.setSpace()), at
  // the rate it last flushed at -- 1 tps before any flush, which played a
  // soundtrack's first ticks under a moving camera a second each.
  rec.lastRate = r;
  while (sim.tick < end) {
    if (timeline) {
      const r1 = timeline.rateAt(Math.max(0, sim.tick - t0));
      if (Math.abs(r1 - r) > 1e-3 * r) { rec.flush(r); r = r1; rec.lastRate = r; }
    }
    sim.step();
    if (performance.now() - last > CHUNK_MS || sim.tick === end) {
      rec.flush(r);
      // Never render into a tick that has not been fed: stop one short of
      // the boundary of the first unfed one.
      renderTo(sim.tick === end ? total : Math.floor(sampleOf(sim.tick - from - 1)));
      progress(); await yieldNow(); last = performance.now();
      if (shouldStop?.()) return null;
    }
  }
  rec.detach();
  const skip = Math.round(sampleOf(t0 - from));
  // Under a timeline the last tick is rounded up: trim to the seconds asked for.
  const len = timeline ? Math.min(out.length - skip, Math.round(seconds * sampleRate)) : out.length - skip;
  return { samples: out.slice(skip, skip + len), sampleRate, t0, end, rate };
}

// 16-bit PCM mono WAV.
export function wavBytes(samples, sampleRate) {
  const n = samples.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); str(8, "WAVE");
  str(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return buf;
}

// Audio from the fast tick (fastsim.js), in CHUNKS of ticks rather than
// ticks. The worker's other tap (simhost.js AudioTap) writes a row of bits a
// tick, one per candidate run, which at 600k ticks a second was a hundred
// words of zeroes a tick, written, shipped and walked, for a synth that
// plays one sample every ten ticks. Here a chunk is CHUNK_HZ's worth of
// playback (C = rate / CHUNK_HZ ticks, at least 1), and per chunk it sends:
//
//   - for each candidate run active in the chunk, on how many of its ticks
//     (`di`, `dv`, `doff`: the candidate, the count, each chunk's first
//     entry) -- the synth plays the drone at that fraction (audio-dsp.js);
//   - per group, the fires (their spatial gains, summed), truthy and falsy,
//     in B bins through the chunk (`s0`, `s1`, `s0F`, `s1F`, B per chunk):
//     one per tick while a chunk is at most BINS ticks, else BINS of them.
//     The per-tick renderer played a tick's fires at its own sample, so a
//     loop in the machine that fires every 0.5 ms rang as a 2 kHz tone;
//     scattered at random through the chunk the same fires were noise, and
//     several dB off besides. Binned, the synth plays each bin as it played
//     a tick (audio-dsp.js clicks());
//   - the truthiness flips and a script's button presses, by chunk.
//
// The synth takes a chunk as one of its ticks at the chunk rate, so its
// clock, latency, queue and skipping need nothing new.
//
// WHICH TICKS A RUN IS ACTIVE ON is the recorder's rule (audio.js: it
// pushed or popped, or its newest item moved), but worked out from events
// rather than asked every tick. Between events a run's newest item moves on
// every step until it comes to rest and never after (both terms of the
// closed form only grow, and the position is their min), so a run is active
// on [t, until) from an event at step t, `until` the first step that leaves
// it still (FastSim.restStep()). A run's activity is a union of those
// intervals; a chunk's count is their overlap with it. O(1) per push or
// pop, O(runs active) per chunk, nothing per tick but one comparison.
//
// At one tick a chunk (C = 1, below 2 x CHUNK_HZ ticks a second) the counts
// are 0 or 1, and are exactly the recorder's bits: tests/chunk.test.mjs
// holds them to it, and every chunk at any C to the sum of its ticks' bits.

export const CHUNK_HZ = 2000;      // chunks per second of playback, about
export const CHUNK_MAX = 4096;     // ticks in a chunk, at most (counts are Uint16)
export const BINS = 32;            // fire bins in a chunk, at most: finer than a sample at CHUNK_HZ

// Ticks per chunk at `rate` ticks a second.
export const chunkFor = (rate) => Math.max(1, Math.min(CHUNK_MAX, Math.floor(rate / CHUNK_HZ)));

const grow = (a, n) => { if (a.length >= n) return a; const b = new a.constructor(Math.max(n, a.length * 2, 64)); b.set(a); return b; };

export class ChunkTap {
  // `cfg`: the main thread's Recorder.tapConfig() -- each run's candidate
  // index (-1: silent), each gate's click group and gain, the generation,
  // the bit words (passed through: the synth checks them against its
  // config), and whether truthiness is heard. `fast`: the FastSim it hears,
  // at `rate` ticks a second.
  constructor(cfg, fast, rate) {
    this.gen = cfg.gen;
    this.words = cfg.words;
    this.truth = !!cfg.truth;
    this.fast = fast;
    this.aIdx = Int32Array.from(cfg.aIdx);
    this.agroup = Int8Array.from(cfg.agroup);
    this.again = Float32Array.from(cfg.again);
    const N = this.aIdx.length;
    this.from = new Float64Array(N); this.until = new Float64Array(N);
    this.acc = new Int32Array(N);              // active ticks in the open chunk, from intervals already closed
    this.live = new Uint8Array(N); this.liveList = new Int32Array(N); this.liveN = 0;
    this.fires = new Float64Array(6);          // the open tick's: groups 0, 1, (2 silent), then falsy 0, 1
    this.cf = new Float64Array(6);             // ...summed over the open chunk
    this.kp = [];                              // a script's presses before the coming tick
    this.done = [];                            // whole batches, closed by a rate change
    this.setRate(rate, true);
    // Runs already moving when it starts: active from now until they rest.
    const t = fast.tick;
    for (let i = 0; i < N; i++) {
      if (this.aIdx[i] < 0) continue;
      const u = fast.restStep(i);
      if (u > t) this.event(i, t, u);
    }
  }

  // A new rate: what is open closes -- the whole chunks as a batch, the
  // partial one as a batch of its own -- since a batch is played at one
  // rate, and the next segment chunks at the new one.
  setRate(rate, first = false) {
    if (!first && rate === this.rate) return;
    if (!first) this.flush();
    this.rate = rate;
    this.C = chunkFor(rate);
    this.start(this.fast.tick);
  }

  // Close everything heard so far -- the whole chunks, then the partial one
  // as a batch of its own -- and carry on with a fresh segment from now. A
  // bake's end (audio-bake.js), and a rate change.
  flush() {
    this.close();
    if (this.fast.tick > this.cs) this.closeChunk(this.fast.tick);
    this.close();
    this.start(this.fast.tick);
  }

  // A new segment from tick t: empty buffers, the open chunk [t, t + C).
  start(t) {
    this.tick0 = t; this.n = 0;
    this.cs = t; this.ce = t + this.C;
    this.di = new Int32Array(64); this.dv = new Uint16Array(64); this.dn = 0;
    this.doff = new Uint32Array(64); this.doff[0] = 0;
    this.f0 = new Float32Array(16); this.f1 = new Float32Array(16);
    this.f0F = new Float32Array(16); this.f1F = new Float32Array(16); this.to = new Uint32Array(16);
    this.B = Math.min(this.C, BINS);
    for (const k of ["s0", "s1", "s0F", "s1F"]) this[k] = new Float32Array(16 * this.B);
    this.tf = []; this.ke = [];
  }

  // Called by FastSim.step() before tick t's step: dates a script's
  // presses to the chunk tick t is in.
  pre(t) {
    while (t >= this.ce) this.closeChunk(this.ce);
    if (this.kp.length) { for (const d of this.kp) this.ke.push(this.n, d); this.kp.length = 0; }
  }

  // ...and after it, with the tick counter at t: a chunk ends as soon as its
  // last tick has run, so a batch taken then carries every tick run so far
  // when a chunk is one tick (as the recorder's does).
  // A tick's fires go into its bin.
  post(t) {
    const f = this.fires;
    if (f[0] || f[1] || f[3] || f[4]) {
      // Tick t - 1's bin in the open chunk.
      const B = this.B, at = this.n * B + (((t - 1 - this.cs) * B / this.C) | 0);
      if (at >= this.s0.length) for (const k of ["s0", "s1", "s0F", "s1F"]) this[k] = grow(this[k], at + 1);
      this.s0[at] += f[0]; this.s1[at] += f[1]; this.s0F[at] += f[3]; this.s1F[at] += f[4];
      const cf = this.cf;
      cf[0] += f[0]; cf[1] += f[1]; cf[3] += f[3]; cf[4] += f[4];
      f[0] = f[1] = f[3] = f[4] = 0;
    }
    while (t >= this.ce) this.closeChunk(this.ce);
  }

  // Run i active on [t, until): merged with its open interval when they
  // touch, else the open one is counted (it lies inside the open chunk:
  // anything older was counted when its chunk closed) and replaced.
  event(i, t, until) {
    if (!this.live[i]) {
      this.live[i] = 1; this.liveList[this.liveN++] = i;
      this.from[i] = t; this.until[i] = until;
      return;
    }
    if (t <= this.until[i]) { if (until > this.until[i]) this.until[i] = until; return; }
    this.acc[i] += this.until[i] - this.from[i];
    this.from[i] = t; this.until[i] = until;
  }

  flip(c, bit) { this.tf.push(c * 2 + bit); }
  key(down) { this.kp.push(down ? 1 : 0); }

  // Close the open chunk at tick `end` (its end, or earlier for a partial
  // one): each live run's count over [cs, end), the fires, the flips.
  closeChunk(end) {
    const k = this.n, cs = this.cs;
    let m = 0;
    for (let j = 0; j < this.liveN; j++) {
      const i = this.liveList[j];
      const lo = this.from[i] > cs ? this.from[i] : cs, hi = this.until[i] < end ? this.until[i] : end;
      const c = this.acc[i] + (hi > lo ? hi - lo : 0);
      this.acc[i] = 0;
      if (c > 0) {
        if (this.dn >= this.di.length) { this.di = grow(this.di, this.dn + 1); this.dv = grow(this.dv, this.dn + 1); }
        this.di[this.dn] = this.aIdx[i]; this.dv[this.dn] = c; this.dn++;
      }
      // Still active past the chunk: carried, clipped to its end.
      if (this.until[i] > end) { this.from[i] = end; this.liveList[m++] = i; }
      else this.live[i] = 0;
    }
    this.liveN = m;
    if (k + 2 > this.doff.length) this.doff = grow(this.doff, k + 2);
    if (k + 1 > this.f0.length) for (const f of ["f0", "f1", "f0F", "f1F", "to"]) this[f] = grow(this[f], k + 1);
    if ((k + 1) * this.B > this.s0.length) for (const f of ["s0", "s1", "s0F", "s1F"]) this[f] = grow(this[f], (k + 1) * this.B);
    this.doff[k + 1] = this.dn;
    // A partial chunk closes mid-tick-stream, after post(): nothing of the
    // open tick is left in `fires` then.
    const cf = this.cf;
    this.f0[k] = cf[0]; this.f1[k] = cf[1]; this.f0F[k] = cf[3]; this.f1F[k] = cf[4];
    this.to[k] = this.tf.length;
    cf.fill(0);
    this.n = k + 1;
    this.lastPer = end - cs;
    this.cs = end; this.ce = end + this.C;
  }

  // The closed chunks of the open segment, as a batch, into `done`; a
  // partial chunk (closed by setRate()) goes as a batch of its own, its
  // ticks per chunk its own length.
  close() {
    if (!this.n) return;
    const n = this.n, per = this.n === 1 && this.lastPer !== this.C ? this.lastPer : this.C;
    // A partial chunk of `per` ticks: its bins re-laid for its own length,
    // each old bin's fires into the new bin its first tick falls in (exact
    // while a bin is a tick).
    if (per !== this.C) {
      const B = this.B, B2 = Math.min(per, BINS);
      for (const k of ["s0", "s1", "s0F", "s1F"]) {
        const old = this[k].slice(0, B), a = new Float32Array(Math.max(B2, this[k].length));
        for (let j = 0; j < B; j++) {
          const t = Math.floor(j * this.C / B);
          if (t < per && old[j]) a[Math.floor(t * B2 / per)] += old[j];
        }
        this[k] = a;
      }
      this.B = B2;
    }
    const b = {
      gen: this.gen, words: this.words, n, tick0: this.tick0, per,
      tickRate: this.rate, rate: this.rate / per,
      di: this.di.slice(0, this.dn), dv: this.dv.slice(0, this.dn), doff: this.doff.slice(0, n + 1),
      f0: this.f0.slice(0, n), f1: this.f1.slice(0, n),
      B: this.B, s0: this.s0.slice(0, n * this.B), s1: this.s1.slice(0, n * this.B),
    };
    if (this.truth) {
      Object.assign(b, { f0F: this.f0F.slice(0, n), f1F: this.f1F.slice(0, n), to: this.to.slice(0, n), tf: Int32Array.from(this.tf),
                         s0F: this.s0F.slice(0, n * this.B), s1F: this.s1F.slice(0, n * this.B) });
    }
    const ke = [];
    for (let q = 0; q < this.ke.length; q += 2) if (this.ke[q] < n) ke.push(this.ke[q], this.ke[q + 1]);
    if (ke.length) b.ke = Int32Array.from(ke);
    this.done.push(b);
    // What belongs to the open chunk stays: its presses, renumbered, and its
    // truthiness flips.
    const keep = [];
    for (let q = 0; q < this.ke.length; q += 2) if (this.ke[q] >= n) keep.push(this.ke[q] - n, this.ke[q + 1]);
    const tfKeep = this.tf.slice(this.to[n - 1]);
    const B = this.B, open = ["s0", "s1", "s0F", "s1F"].map(k => this[k].slice(n * B, (n + 1) * B));
    const t = this.cs, ce = this.ce;
    this.start(t);
    ["s0", "s1", "s0F", "s1F"].forEach((k, j) => this[k].set(open[j]));
    this.ce = ce;
    this.ke = keep;
    this.tf = tfKeep;
  }

  // Every chunk closed since the last take, as batches, oldest first; null
  // for none. The open chunk stays open.
  take() {
    this.close();
    if (!this.done.length) return null;
    const out = this.done;
    this.done = [];
    return out;
  }

  // New gains for the same configuration (the camera moved): only the
  // gates' click weights depend on them; the runs' are the synth's.
  setGains(cfg) { this.again = Float32Array.from(cfg.again); }
}

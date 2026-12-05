// The simulation on its own thread (simworker.js), and the main thread's
// copy of it.
//
// The worker owns ticking: a Sim of its own, run on its own clock at the
// chosen rate, so the tick rate is no longer capped by how long a frame
// takes to draw. The main thread keeps its Sim as an exact MIRROR, and once
// a frame asks the worker what changed since it last asked (a delta), so
// everything that reads the simulation there -- the renderer, the forecast,
// the status colours, Status, bakes, video -- reads the mirror and works
// unchanged.
//
// A delta is small because a tick changes little (see the wake list in
// sim.js): the runs ticked (head, tail, anchor and the two activity stamps),
// the ring slots pushed into, the gate rows whose channels were written
// (their 16 channel slots and their fire stamp), the Pixel fires in order,
// and the audio recorder's bits. `Tracker` collects them as the worker ticks
// -- the Sim calls it from the same places the wake list hears of a change.
//
// Edits stay on the main thread, which owns the Board. After the mirror
// rebuilds (Sim.onRebuild), the board's arrays and the run-id allocator's
// state from just BEFORE that rebuild go to the worker, which rebuilds the
// same way and so numbers every run the same: deltas are keyed by a run's
// index in `order` and a gate's row. If the main thread changes the
// simulation's state itself -- a bake's restore, stepping while a baked
// soundtrack plays -- it sends the whole dynamic state back before the
// worker runs again (`exportFull` / `applyFull`).
//
// Every board or state message bumps an EPOCH, and a delta carries the epoch
// of the state it grew from; the main thread drops any other. So a delta in
// flight when an edit lands, or when the main thread takes over, can never
// be applied to the wrong state.
//
// Pure: no DOM, no Worker. tests/worker.test.mjs drives both ends in one
// process and holds the mirror to a reference timeline, tick for tick.

import { Sim, Clock } from "./sim.js";
import { FastSim } from "./fastsim.js";
import { WasmSim, wasmModule } from "./wasmsim.js";
import { ChunkTap } from "./chunktap.js";
import { Board } from "./board.js";
import { isCut } from "./mblur.js";
import { InputCursor, applyInput } from "./script.js";

// The gate block of an entity row: input values, input held, output values,
// output held -- MAX_CHANNELS slots each, from F_IN_VALUE.
const gateSlots = (T) => 4 * T.sim.MAX_CHANNELS;

// What changed since the last delta, gathered by the worker's Sim (`track`).
export class Tracker {
  constructor(rows, runs) {
    this.rowFlag = new Uint8Array(rows); this.rows = [];
    this.runFlag = new Uint8Array(runs); this.runs = [];
    this.pushes = [];                // (run index, slot) pairs, in order
    this.pixels = [];                // row, then its four input values, per fire, in order
    this.keys = false;               // a keyboard's queue changed (Sim.inject(), a fire)
  }
  row(r) { if (!this.rowFlag[r]) { this.rowFlag[r] = 1; this.rows.push(r); } }
  run(oi) { if (!this.runFlag[oi]) { this.runFlag[oi] = 1; this.runs.push(oi); } }
  push(oi, slot) { this.pushes.push(oi, slot); }
  clear() {
    for (const r of this.rows) this.rowFlag[r] = 0;
    for (const i of this.runs) this.runFlag[i] = 0;
    this.rows.length = 0; this.runs.length = 0; this.pushes.length = 0; this.pixels.length = 0;
    this.keys = false;
  }
}

// The worker's stand-in for the Pixel screen: it only records each fire, in
// order, for the mirror's real Screen to replay.
class PixelLog {
  constructor(tr) { this.tr = tr; }
  fire(row, values) { this.tr.pixels.push(row, values[0], values[1], values[2], values[3]); }
  clear() {}
}

// The worker's stand-in for the audio recorder (audio.js Recorder), with the
// same pre / hit / post the Sim calls, filling the same bit rows the main
// thread's Recorder would. Which bit a run sets, and each gate's click group
// and gain, come from the main thread's Recorder (`AudioTap.config`), which
// still decides what sounds.
class AudioTap {
  constructor(cfg) {
    this.gen = cfg.gen;
    this.words = cfg.words;
    this.truth = !!cfg.truth;        // Audio > truthiness: falsy fires and run flips too
    this.fires = new Float64Array(6);
    this.f0F = new Float32Array(0); this.f1F = new Float32Array(0);
    this.tf = []; this.to = new Uint32Array(0);
    this.kp = []; this.ke = [];      // a script's presses: pending, then [tick index, down] pairs (Recorder)
    this.n = 0; this.cap = 0; this.tick0 = 0; this.off = 0;
    this.bits = new Uint32Array(0); this.f0 = new Float32Array(0); this.f1 = new Float32Array(0);
  }
  // Each run's bit and each gate's group and gain, onto the worker's Sim
  // (whose runs and gates are numbered as the mirror's).
  static config(sim, cfg) {
    sim.order.forEach((seg, i) => { seg.aIdx = i < cfg.aIdx.length ? cfg.aIdx[i] : -1; });
    sim.gates.forEach((g, i) => {
      g.agroup = i < cfg.agroup.length ? cfg.agroup[i] : 2;
      g.again = i < cfg.again.length ? cfg.again[i] : 1;
    });
  }
  pre(sim) {
    if (!this.n) this.tick0 = sim.tick;
    if (this.n >= this.cap) {
      const cap = Math.max(256, this.cap * 2), W = this.words;
      const bits = new Uint32Array(cap * W), f0 = new Float32Array(cap), f1 = new Float32Array(cap);
      bits.set(this.bits.subarray(0, this.n * W)); f0.set(this.f0.subarray(0, this.n)); f1.set(this.f1.subarray(0, this.n));
      this.bits = bits; this.f0 = f0; this.f1 = f1; this.cap = cap;
      if (this.truth) {
        const a = new Float32Array(cap), b = new Float32Array(cap), t = new Uint32Array(cap);
        a.set(this.f0F.subarray(0, this.n)); b.set(this.f1F.subarray(0, this.n)); t.set(this.to.subarray(0, this.n));
        this.f0F = a; this.f1F = b; this.to = t;
      }
    }
    this.off = this.n * this.words;
    this.bits.fill(0, this.off, this.off + this.words);
    this.fires.fill(0);
    if (this.kp.length) { for (const d of this.kp) this.ke.push(this.n, d); this.kp.length = 0; }
  }
  key(down) { this.kp.push(down ? 1 : 0); }
  flip(i, bit) { this.tf.push(i * 2 + bit); }
  hit(seg) {
    const i = seg.aIdx;
    if (i >= 0) this.bits[this.off + (i >>> 5)] |= 1 << (i & 31);
  }
  post() {
    this.f0[this.n] = this.fires[0];
    this.f1[this.n] = this.fires[1];
    if (this.truth) { this.f0F[this.n] = this.fires[3]; this.f1F[this.n] = this.fires[4]; this.to[this.n] = this.tf.length; }
    this.n++;
  }
  take() {
    if (!this.n) return null;
    const n = this.n, W = this.words;
    const out = { gen: this.gen, words: W, n, tick0: this.tick0,
                  bits: this.bits.slice(0, n * W), f0: this.f0.slice(0, n), f1: this.f1.slice(0, n) };
    if (this.truth) {
      Object.assign(out, { f0F: this.f0F.slice(0, n), f1F: this.f1F.slice(0, n), to: this.to.slice(0, n), tf: Int32Array.from(this.tf) });
      this.tf.length = 0;
    }
    if (this.ke.length) { out.ke = Int32Array.from(this.ke); this.ke.length = 0; }
    this.n = 0;
    return out;
  }
}

// The buffers an audio batch (a tap's take(), or Recorder.flush()) can carry.
export const audioBuffers = (a) => [a.bits, a.f0, a.f1, a.f0F, a.f1F, a.to, a.tf, a.ke, a.di, a.dv, a.doff, a.s0, a.s1, a.s0F, a.s1F].filter(Boolean).map(x => x.buffer);

// --- the dynamic state, as messages -------------------------------------------

const RUN_FIELDS = 5;   // head, tail, anchor, lastPush, lastPop

// Everything a tick can change, but not the stats' rebuild count: each side
// counts its own rebuilds, and the audio recorder reconfigures on it.
function statsOf(sim) {
  const { rebuilds, ...rest } = sim.stats;
  return rest;
}

// The worker's changes since the last delta; clears the tracker.
export function takeDelta(sim, tr, extra = {}) {
  const T = sim.T, G = gateSlots(T), ST = sim.ST, base = sim.F_IN_VALUE, E = sim.board.entities;
  const runs = Int32Array.from(tr.runs), runVals = new Float64Array(runs.length * RUN_FIELDS);
  runs.forEach((oi, j) => {
    const s = sim.order[oi], o = j * RUN_FIELDS;
    runVals[o] = s.head; runVals[o + 1] = s.tail; runVals[o + 2] = s.anchor;
    runVals[o + 3] = s.lastPush; runVals[o + 4] = s.lastPop;
  });
  const pushes = Int32Array.from(tr.pushes), n = pushes.length / 2;
  const enter = new Float64Array(n), payload = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const s = sim.order[pushes[2 * j]], slot = pushes[2 * j + 1];
    enter[j] = s.enter[slot]; payload[j] = s.payload[slot];
  }
  const rows = Int32Array.from(tr.rows), chans = new Float32Array(rows.length * G), fired = new Int32Array(rows.length);
  rows.forEach((r, j) => {
    chans.set(E.subarray(r * ST + base, r * ST + base + G), j * G);
    fired[j] = sim.fired[r];
  });
  const pixels = Float64Array.from(tr.pixels);
  // The keyboards' queues, whole, whenever one changed: a few codes, and the
  // mirror's Status shows how many are waiting.
  const keys = tr.keys ? [...sim.keys].map(([r, q]) => [r, q.slice()]) : null;
  // The buttons' states ride with them (button.js): the same flag.
  const buttons = tr.keys ? [...sim.buttons].map(([r, b]) => [r, b.ev, b.on ? 1 : 0, b.held]) : null;
  tr.clear();
  const d = { type: "delta", tick: sim.tick, stats: statsOf(sim), runs, runVals, pushes, enter, payload,
              rows, chans, fired, pixels, ...(keys ? { keys, buttons } : {}), ...extra };
  d.transfer = [runs.buffer, runVals.buffer, pushes.buffer, enter.buffer, payload.buffer,
                rows.buffer, chans.buffer, fired.buffer, pixels.buffer];
  // Truthiness, only while it is on (Sim.truthOn): each run's and row's bit.
  if (sim.truthOn) {
    d.runTruth = Uint8Array.from(runs, oi => sim.order[oi].truth);
    d.rowTruth = Uint8Array.from(rows, r => sim.truth[r]);
    d.transfer.push(d.runTruth.buffer, d.rowTruth.buffer);
  }
  return d;
}

// takeDelta() for a FastSim (fastsim.js): the same message, read from its
// arrays. A folded Source's row is in the tracker when a zone of it emptied
// (FastSim.emptied()); its refill makes no event, so a row sent while a
// zone was empty is carried into the next delta too, which then shows it
// full again.
export function fastDelta(fast, tr, extra = {}) {
  const T = fast.T, G = gateSlots(T);
  fast.takeChanges(tr);
  const runs = Int32Array.from(tr.runs), runVals = new Float64Array(runs.length * RUN_FIELDS);
  runs.forEach((oi, j) => {
    const o = j * RUN_FIELDS;
    runVals[o] = fast.head[oi]; runVals[o + 1] = fast.tail[oi]; runVals[o + 2] = fast.anchor[oi];
    runVals[o + 3] = fast.lastPush[oi]; runVals[o + 4] = fast.lastPop[oi];
  });
  const pushes = Int32Array.from(tr.pushes), n = pushes.length / 2;
  const enter = new Float64Array(n), payload = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    const at = fast.base[pushes[2 * j]] + pushes[2 * j + 1];
    enter[j] = fast.enter[at]; payload[j] = fast.payload[at];
  }
  const rows = Int32Array.from(tr.rows), chans = new Float32Array(rows.length * G), fired = new Int32Array(rows.length);
  const carry = [];
  rows.forEach((r, j) => {
    const g = fast.gateAt(r);
    fast.rowState(g, chans, j * G);
    fired[j] = fast.firedAt(g);
    if (fast.refilling(g)) carry.push(r);
  });
  const pixels = Float64Array.from(tr.pixels);
  const keys = tr.keys ? [...fast.keys].map(([r, q]) => [r, q.slice()]) : null;
  const buttons = tr.keys ? [...fast.buttons].map(([r, b]) => [r, b.ev, b.on ? 1 : 0, b.held]) : null;
  tr.clear();
  for (const r of carry) tr.row(r);
  const d = { type: "delta", tick: fast.tick, stats: { ...fast.stats }, runs, runVals, pushes, enter, payload,
              rows, chans, fired, pixels, ...(keys ? { keys, buttons } : {}), ...extra };
  d.transfer = [runs.buffer, runVals.buffer, pushes.buffer, enter.buffer, payload.buffer,
                rows.buffer, chans.buffer, fired.buffer, pixels.buffer];
  if (fast.truthOn) {
    d.runTruth = Uint8Array.from(runs, oi => fast.runTruth[oi]);
    d.rowTruth = Uint8Array.from(rows, r => fast.truthAt(fast.gateAt(r)));
    d.transfer.push(d.runTruth.buffer, d.rowTruth.buffer);
  }
  return d;
}

// A delta onto the mirror. Its wake list is stale after (the mirror did not
// tick these), so it is dropped, and rebuilt -- everything awake -- if the
// mirror is ever stepped itself (Sim.step()).
export function applyDelta(sim, d, screen = null) {
  const T = sim.T, G = gateSlots(T), ST = sim.ST, base = sim.F_IN_VALUE, E = sim.board.entities;
  for (let j = 0; j < d.runs.length; j++) {
    const s = sim.order[d.runs[j]], o = j * RUN_FIELDS;
    if (!s) continue;
    s.head = d.runVals[o]; s.tail = d.runVals[o + 1]; s.anchor = d.runVals[o + 2];
    s.lastPush = d.runVals[o + 3]; s.lastPop = d.runVals[o + 4];
    if (d.runTruth) s.truth = d.runTruth[j];
  }
  for (let j = 0; j < d.enter.length; j++) {
    const s = sim.order[d.pushes[2 * j]], slot = d.pushes[2 * j + 1];
    if (!s) continue;
    s.enter[slot] = d.enter[j]; s.payload[slot] = d.payload[j];
  }
  for (let j = 0; j < d.rows.length; j++) {
    const r = d.rows[j];
    E.set(d.chans.subarray(j * G, (j + 1) * G), r * ST + base);
    sim.fired[r] = d.fired[j];
    if (d.rowTruth) sim.truth[r] = d.rowTruth[j];
  }
  if (screen) {
    const p = d.pixels;
    for (let j = 0; j + 4 < p.length; j += 5) screen.fire(p[j], [p[j + 1], p[j + 2], p[j + 3], p[j + 4]]);
  }
  if (d.keys) { sim.keys = new Map(d.keys.map(([r, q]) => [r, q.slice()])); sim.keysVersion = (sim.keysVersion || 0) + 1; }
  if (d.buttons) sim.buttons = new Map(d.buttons.map(([r, ev, on, held]) => [r, { ev, on: !!on, held }]));
  sim.tick = d.tick;
  Object.assign(sim.stats, d.stats);
  sim.version++;
  sim.fc = null;
  sim.sched = null;
}

// The whole dynamic state: every run, every ring, every gate row.
export function exportFull(sim) {
  const tr = { runs: sim.order.map((_, i) => i), rows: sim.gates.map(g => g.row), pushes: [], pixels: [], keys: true, clear() {} };
  const d = takeDelta(sim, tr, { type: "state" });
  // The rings whole, run by run.
  const caps = Int32Array.from(sim.order, s => s.cap);
  const total = caps.reduce((a, b) => a + b, 0);
  const enter = new Float64Array(total), payload = new Float32Array(total);
  let at = 0;
  for (const s of sim.order) { enter.set(s.enter, at); payload.set(s.payload, at); at += s.cap; }
  Object.assign(d, { caps, ringEnter: enter, ringPayload: payload });
  d.transfer.push(caps.buffer, enter.buffer, payload.buffer);
  return d;
}

export function applyFull(sim, d) {
  applyDelta(sim, d);
  let at = 0;
  sim.order.forEach((s, i) => {
    const cap = d.caps[i];
    if (cap === s.cap) { s.enter.set(d.ringEnter.subarray(at, at + cap)); s.payload.set(d.ringPayload.subarray(at, at + cap)); }
    at += cap;
  });
}

// The board as the worker needs it: the arrays, the run-id allocator as the
// mirror's rebuild found it once the old runs were released (Sim.lastAlloc),
// and the tick (seeds are dated from it). Copies, so the main thread's board stays its own.
export function boardMessage(sim, alloc, fresh) {
  const b = sim.board;
  const grid = b.grid.slice(), entities = b.entities.slice();
  return {
    type: "board", fresh, width: b.width, height: b.height, rows: b.rows, revision: b.revision,
    grid, entities, free: alloc.free, next: alloc.next, tick: alloc.tick,
    transfer: [grid.buffer, entities.buffer],
  };
}

// --- the worker's side -----------------------------------------------------------

// A Board with only what the Sim reads: the arrays and the cell and row
// helpers (Board.prototype's own methods).
function bareBoard(T, m) {
  const b = Object.create(Board.prototype);
  Object.assign(b, { T, width: m.width, height: m.height, grid: m.grid, entities: m.entities, rows: m.rows, revision: m.revision });
  return b;
}

// Ticks per run of the loop, at most: one run of the loop (`slice()`)
// steps for up to SLICE_MS and then yields, so a delta request or a pause is
// never kept waiting long.
export const SLICE_MS = 6;
// Ticking stops when the main thread has not asked for a delta for this
// long -- a background tab, whose frames have stopped -- and starts again,
// without catching up, at its next request. As on the main thread, where a
// hidden tab's frames, and so its ticks, simply stop; ticking on unseen
// would pile up a delta (and its audio) without bound.
export const IDLE_MS = 500;
// With a direct line to the synth (`audioport`), the audio tap's ticks go
// down it at least this often while playing, not once a frame: the synth
// keeps 60 ms queued, and a frame's gap (50 ms and more on a phone) plus
// the audio thread's own bursts was enough to run it dry.
export const AUDIO_POST_MS = 5;
// Motion blur's slices (mblur.js): at most this many held between requests.
// Past it the worker stops cutting and the rest of the changes ride the next
// slice -- merging is safe, dropping a slice would not be (a delta is only
// what changed since the last one).
export const MAX_CHUNKS = 256;
// How often a slice reads the clock, in ticks (a power of two, less one).
const CHECK_MASK = 31;
// The most a slice that runs out of time carries over to the next, in ms of
// ticks at the rate; past it they are dropped. A slice that overruns near
// capacity is usually not overload -- a delta was built, a timer came late --
// and dropping its unrun ticks every time held a board that keeps up on
// average far below its rate (see slice()).
export const BACKLOG_MS = 50;

export class SimHost {
  // `post(message, transfer)` sends to the main thread; `now()` is the clock.
  constructor(T, post, now = () => performance.now()) {
    this.T = T;
    this.post = post;
    this.now = now;
    this.sim = null;
    // The fast tick (fastsim.js), compiled from `sim`, while it can be used:
    // then IT is the state, and `sim` is stale until settle() writes it back.
    // Not while audio records (the tap hears Sim's ticks) or the wake list
    // is switched off (a comparison of the full scan), nor on a board with
    // two feeders on one lane (FastSim.supports()).
    this.fast = null;
    this.fastWanted = true;
    this.wasmWanted = true;      // Debug > wasm tick: the FastSim in WebAssembly, when it is loaded
    this.tr = null;
    this.clock = new Clock(30);
    this.applied = [];           // presses and keys applied, [tick, kind, row, value], for the next delta
    this.script = null;          // a script's inputs still to apply (InputCursor), or null
    this.scriptInputs = null;    // ...and all of them, to re-aim on a new state
    this.epoch = 0;
    this.playing = false;
    this.last = null;            // the loop's last look at the clock
    this.pulled = 0;             // when the main thread last asked for a delta
    this.pixelsOn = false;
    this.sleeping = true;
    this.tapCfg = null;          // the audio recorder's configuration, or null: no audio
    this.tap = null;
    this.audioPort = null;       // a MessagePort into the synth, or null: audio rides the deltas
    this.audioSent = 0;
    // Motion blur: the sample grid's spacing in ticks (0: off), and the
    // slices cut at its ticks since the last reply, oldest first. Each is a
    // delta of its own, so the mirror can be stepped through them and drawn
    // at every grid point.
    this.blurG = 0;
    this.chunks = [];
  }

  message(m) {
    switch (m.type) {
      case "board": return this.board(m);
      case "state":
        // The main thread's state wins: anything ticked here since is dropped,
        // and the next tick starts with everything awake.
        this.epoch = m.epoch;
        this.fast = null;            // its state is the one being replaced
        if (this.tap instanceof ChunkTap) this.tap = null;   // ...and its tap's chunks with it
        if (this.sim) { applyFull(this.sim, m); this.sim.wakeAll(); this.tr?.clear(); this.tap?.take(); this.refresh(); }
        // A script being followed carries on from the new state's tick.
        this.script = this.scriptInputs && this.sim ? new InputCursor(this.scriptInputs, this.sim.tick) : null;
        this.chunks = [];
        return;
      case "play": this.clock.setRate(m.rate); this.tapRate(); this.clock.frac = m.frac ?? this.clock.frac; this.clock.paused = false; this.playing = true; this.last = null; this.pulled = this.now(); return;
      case "pause":
        this.playing = false; this.clock.paused = true; this.reply();
        // The synth's last ticks, then its stop, down the same line, so
        // nothing of ours can arrive after the stop.
        this.audioPort?.postMessage({ type: "stop" });
        return;
      case "rate":
        // The ticks run so far go to the synth first, labelled with the
        // rate they ran at: the synth plays (and, with gate steady loudness,
        // scales) a batch by its label, so one posted after the change made
        // a loud or quiet blip of the ticks just before it.
        if (m.rate !== this.clock.rate) this.sendAudio();
        this.clock.setRate(m.rate);
        this.tapRate();
        return;
      case "pull": this.pulled = this.now(); this.reply(); return;
      case "pixels": this.pixelsOn = m.on; this.wire(); return;
      case "sleeping": this.settle(); this.sleeping = m.on; this.sim?.setSleeping(m.on); this.refresh(); return;
      case "truth": this.truthOn = m.on; if (this.sim) this.sim.truthOn = m.on; if (this.fast) this.fast.truthOn = m.on; return;
      case "fast": this.settle(); this.fastWanted = !!m.on; this.refresh(); return;
      case "wasm": this.settle(); this.wasmWanted = !!m.on; this.refresh(); return;
      case "audio": this.tapCfg = m.cfg; this.wire(); return;
      case "audioport": this.audioPort?.close?.(); this.audioPort = m.port || null; this.wire(); return;
      case "blur": this.blurG = m.g > 0 ? m.g : 0; return;
      // A key typed on a keyboard (keyboard.js), while this side ticks. Only
      // onto the board it was typed at: one sent just before an edit or a
      // load arrives after the new board and is dropped.
      //
      // Each one applied is logged with the tick it landed on (`applied`,
      // sent with the next delta), so a script being recorded stamps it
      // where it really happened.
      case "key":
        if (this.sim && m.revision === this.sim.board.revision) {
          const s = this.ticker();
          s.inject(m.row, m.code);
          this.applied.push([s.tick, 1, m.row, m.code]);
        }
        return;
      // A finger arriving on (+1) or leaving (-1) a button (button.js), the
      // same way: only onto the board it was pressed on.
      case "press":
        if (this.sim && m.revision === this.sim.board.revision) {
          const s = this.ticker();
          s.press(m.row, m.delta);
          this.applied.push([s.tick, 0, m.row, m.delta]);
        }
        return;
      // A script's presses and keys (script.js inputsOf()), applied each at
      // its own tick, before the step that makes the next one -- so a
      // preview presses exactly where the recording did. Empty to stop. An
      // edit or a new state drops it (the main thread sends it again).
      // `from` is the tick the main thread armed it at: this side may be
      // ahead (ticking a state about to be replaced) and must not skip by
      // its own. A new state re-aims it (`state`, above).
      case "script":
        this.scriptInputs = this.sim && m.revision === this.sim.board.revision && m.inputs?.length ? m.inputs : null;
        this.script = this.scriptInputs ? new InputCursor(this.scriptInputs, m.from ?? this.ticker().tick) : null;
        return;
    }
  }

  board(m) {
    this.epoch = m.epoch;
    this.script = this.scriptInputs = null;
    const T = this.T;
    // Whatever was gathered belongs to the old runs: dropped, and nothing is
    // gathered while the rebuild seeds the new ones (the mirror seeds the
    // same).
    this.tr?.clear();
    this.chunks = [];
    this.tap = null;
    this.fast = null;            // compiled from the old board: dropped, never written back
    if (this.sim) { this.sim.track = null; this.sim.audio = null; this.sim.screen = null; }
    // A new board gets a new Sim; an edit keeps this one. Either way it then
    // rebuilds exactly as the mirror's last rebuild did: from the allocator
    // as it stood before that rebuild (so every run gets the same id, which
    // a fresh Sim's own history would not give a worker started after
    // edits), the board's new arrays, and the tick it dated its seeds from.
    if (m.fresh || !this.sim) {
      this.sim = new Sim(T, bareBoard(T, m));
    } else {
      Object.assign(this.sim.board, { width: m.width, height: m.height, grid: m.grid, entities: m.entities, rows: m.rows, revision: m.revision });
    }
    this.sim.allocOverride = { free: m.free, next: m.next };
    this.sim.tick = m.tick;
    this.sim.seen = -1;
    this.sim.sync();
    this.sim.tick = m.tick;
    this.sim.setSleeping(this.sleeping);
    this.sim.truthOn = !!this.truthOn;
    this.wire();
  }

  // Whichever is ticking: the FastSim, or the Sim.
  ticker() { return this.fast || this.sim; }

  // A FastSim of `sim`: in WebAssembly (wasmsim.js) when the module is
  // loaded and Debug > wasm tick is on, else in JS. The same tick either way.
  compile(sim) {
    if (this.wasmWanted && wasmModule()) {
      try { return WasmSim.createSync(sim); } catch (e) { console.warn?.("WasmSim refused:", e?.message || e); }
    }
    return new FastSim(sim);
  }

  // The Sim, holding the current state: written from the FastSim when one
  // is ticking (which carries on ticking). For reading it, as a test does.
  current() {
    if (this.fast) this.fast.writeTo(this.sim);
    return this.sim;
  }

  // The FastSim's state back into the Sim, and the Sim ticking again.
  settle() {
    if (!this.fast) return;
    // What it changed since the last delta goes to the tracker, which the
    // Sim's own changes then join.
    if (this.tr) this.fast.takeChanges(this.tr);
    this.fast.writeTo(this.sim);
    this.fast = null;
  }

  // Tick with a FastSim if one can be used now, else with the Sim; and the
  // audio tap to match. With audio, the FastSim needs the direct line into
  // the synth (`audioPort`): its tap sends chunks (chunktap.js), which only
  // the synth reads -- the main thread's Recorder, which takes the per-tick
  // tap's ticks when there is no line, does not.
  refresh() {
    const sim = this.sim;
    if (!sim) return;
    const cfg = this.audioCfg;
    const want = this.fastWanted && this.sleeping && (!cfg || !!this.audioPort) && FastSim.supports(sim);
    if (!want) {
      if (this.tap instanceof ChunkTap) { this.sendAudio(); this.tap = null; }
      this.settle();
      if (cfg) {
        AudioTap.config(sim, cfg);
        if (!this.tap || this.tap.gen !== cfg.gen) {
          this.tap = new AudioTap(cfg);
          // As Recorder.configure() does: the wake list hears a sleeping run
          // still sliding into place only if it was told of it, so a new
          // recorder starts with everything awake. Without it, runs asleep
          // when the configuration arrived went unheard while they slid.
          sim.wakeAll();
        }
        sim.audio = this.tap;
      } else { sim.audio = null; this.tap = null; }
      return;
    }
    if (this.tap instanceof AudioTap) { this.sendAudio(); this.tap = null; }
    sim.audio = null;
    if (!this.fast) {
      try { this.fast = this.compile(sim); } catch (e) { this.fast = null; this.fastWanted = false; this.refresh(); return; }
      // A folded Source compiled with a zone empty refills on the next tick
      // with no event to say so (see fastDelta()): its row goes in the next
      // delta regardless.
      if (this.tr) for (const g of this.fast.srcs) if (this.fast.refilling(g)) this.tr.row(this.fast.gRow[g]);
    }
    const fast = this.fast;
    fast.tracking = true;
    fast.screen = sim.screen;
    fast.truthOn = sim.truthOn;
    if (cfg) {
      // A new configuration (an edit, a new sound selection) or a new FastSim
      // is a new tap; new gains alone (the camera moved) are not, or every
      // pan would restart the chunk.
      if (!(this.tap instanceof ChunkTap) || this.tap.gen !== cfg.gen || this.tap.fast !== fast) {
        if (this.tap) this.sendAudio();
        this.tap = new ChunkTap(cfg, fast, this.clock.rate);
      } else this.tap.setGains(cfg);
    } else this.tap = null;
    fast.audio = this.tap;
  }

  // The tracker, the Pixel log and the audio configuration, onto the current
  // Sim (and its FastSim, refresh()).
  wire() {
    const sim = this.sim;
    if (!sim) return;
    if (!this.tr || this.tr.runFlag.length !== sim.order.length || this.tr.rowFlag.length !== sim.board.rows) {
      this.settle();
      this.tr = new Tracker(sim.board.rows, sim.order.length);
    }
    sim.track = this.tr;
    sim.screen = this.pixelsOn ? new PixelLog(this.tr) : null;
    this.audioCfg = this.tapCfg && this.tapCfg.runs === sim.order.length && this.tapCfg.gates === sim.gates.length ? this.tapCfg : null;
    this.refresh();
  }

  // The script's inputs due at the current tick, onto the sim.
  scriptDue() {
    const sim = this.sim;
    const s = this.ticker();
    this.script.due(s.tick, (kind, row, v) => applyInput(s, kind, row, v));

  }

  reply() {
    if (!this.sim) return;
    const inputs = this.applied.length ? this.applied.splice(0) : null;
    const d = this.delta({ inputs,
      epoch: this.epoch, frac: this.clock.frac, at: performance.timeOrigin + this.now(),
      dropped: this.clock.dropped, playing: this.playing, audio: this.audioPort ? null : this.tap?.take() ?? null,
    });
    this.sendAudio();
    const transfer = d.transfer;
    delete d.transfer;
    if (d.audio) transfer.push(...audioBuffers(d.audio));
    // Motion blur's slices go ahead of it: the mirror applies them in order,
    // then this delta.
    if (this.chunks.length) {
      for (const c of this.chunks) { transfer.push(...c.transfer); delete c.transfer; }
      d.chunks = this.chunks;
      this.chunks = [];
    }
    this.post(d, transfer);
  }

  // What changed since the last delta, from whichever is ticking.
  delta(extra = {}) {
    return this.fast ? fastDelta(this.fast, this.tr, extra) : takeDelta(this.sim, this.tr, extra);
  }

  // The audio tap's ticks so far, straight to the synth: the message the
  // main thread's Recorder.flush() would post, at the worker's own rate.
  sendAudio() {
    this.audioSent = this.now();
    if (!this.audioPort || !this.tap) return;
    const a = this.tap.take();
    if (!a) return;
    // A chunk tap's batches carry their own rates (chunks a second, and the
    // ticks' own): a rate change closes its chunk rather than relabelling it.
    if (Array.isArray(a)) for (const b of a) this.audioPort.postMessage({ type: "ticks", ...b }, audioBuffers(b));
    else this.audioPort.postMessage({ type: "ticks", ...a, rate: this.clock.rate }, audioBuffers(a));
  }

  // The chunk tap follows the clock's rate (chunktap.js setRate()).
  tapRate() {
    if (this.tap instanceof ChunkTap) this.tap.setRate(this.clock.rate);
  }

  // One run of the loop: the ticks the clock says are due, for at most
  // SLICE_MS. What it does not reach is owed to the next slice, up to
  // BACKLOG_MS of ticks; past that they are dropped, so a rate the board
  // cannot keep up slows rather than falling ever further behind. Dropping
  // at every overrun, as this once did, lost ticks below capacity too: near
  // it, anything else taking the thread for a moment (building a delta, a
  // late timer) made a slice overrun, its loss made the next one as long,
  // and the loop settled at a steady fraction of the rate -- on a phone,
  // 150k reached at 250k and 210k at 300k, on a board that manages 275k.
  // Returns how long until it should run again.
  slice() {
    if (!this.playing || !this.sim) return null;
    const now = this.now();
    if (now - this.pulled > IDLE_MS) { this.last = null; return null; }   // a pull restarts the loop
    const dt = this.last === null ? 0 : Math.min(0.25, (now - this.last) / 1000);
    this.last = now;
    const n = this.clock.advance(dt);
    const t0 = this.now(), s = this.ticker();
    // The clock is read every CHECK_EVERY ticks, not every tick: at a
    // microsecond or two a tick, reading it was a real share of the slice.
    // With nothing to do between ticks (no script, no blur slices), a run
    // of them at a time: one call into the WebAssembly step rather than one
    // a tick (WasmSim.run(); a FastSim or a Sim just steps).
    const batch = !this.script && !(this.blurG > 0) && s.run;
    for (let i = 0; i < n;) {
      if (i > 0 && this.now() - t0 > SLICE_MS) {
        const left = n - i, keep = Math.min(left, Math.ceil(this.clock.rate * BACKLOG_MS / 1000));
        this.clock.frac += keep;
        this.clock.dropped += left - keep;
        break;
      }
      if (batch) {
        const k = Math.min(CHECK_MASK + 1, n - i);
        s.run(k);
        i += k;
        continue;
      }
      const end = Math.min(n, i + CHECK_MASK + 1);
      for (; i < end; i++) {
        if (this.script) this.scriptDue();
        s.step();
        if (this.blurG > 0 && this.chunks.length < MAX_CHUNKS && isCut(s.tick, this.blurG)) {
          this.chunks.push(this.delta());
        }
      }
    }
    if (this.audioPort && this.now() - this.audioSent >= AUDIO_POST_MS) this.sendAudio();
    // The next tick's due time; run again at once when there is work.
    return n > 0 ? 0 : Math.max(1, ((1 - this.clock.frac) / this.clock.rate) * 1000);
  }
}

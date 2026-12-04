// The simulation on a worker (simhost.js), driven in one process: a main
// side holding the mirror, a worker side (SimHost) holding the Sim that
// ticks, and every message between them passed through structuredClone --
// so anything that would not survive the trip to a real worker fails here
// too. The mirror is held to a REFERENCE timeline (an ordinary Sim on its
// own copy of the board, stepped directly) after every delta: every ring,
// counter, anchor and channel, the activity stamps, the Pixel screen in
// paint order, and what an audio recorder hears.
//
// The cases are the ones the protocol exists for: deltas of 1 to 60 ticks;
// an edit mid-run (the worker rebuilds as the mirror did, numbering every
// run the same, or nothing after it lines up); a Reset; the main thread
// taking over -- stepping the mirror itself, then handing the whole state
// back -- with a stale delta still in flight, which the epoch must drop.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { installPixel, Screen } from "../pixel.js";
import { Recorder } from "../audio.js";
import { AUDIO_DEFAULTS } from "../audio-params.js";
import { SimHost, applyDelta, exportFull, boardMessage, IDLE_MS } from "../simhost.js";
import { stateLine } from "./sim_state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const T = installPixel(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));

async function loadBoard(path) {
  const bytes = readFileSync(path);
  return Board.fromNpz(T, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

const stamps = (sim) => sim.order.map(s => `${s.lastPush},${s.lastPop}`).join(" ") + " | " + sim.gates.map(g => sim.fired[g.row]).join(" ");
const screenLine = (sim) => [...sim.screen.px].map(([r, p]) => `${r}:${p.css}:${p.z}`).join(" ");

// Every tick a recorder has posted, as one list per field. A chunk tap's
// batches (chunktap.js: the worker ticking a FastSim with a direct line) at
// one tick a chunk read as the same bit rows: a run is on in a tick iff it
// is listed in its chunk.
function heard(log) {
  const bits = [], f0 = [], f1 = [];
  for (const b of log) {
    if (b.type !== "ticks") continue;
    const W = b.words;
    if (b.di) {
      assert.equal(b.per, 1, "a chunk of one tick");
      for (let k = 0; k < b.n; k++) {
        const row = new Uint32Array(W);
        for (let e = b.doff[k]; e < b.doff[k + 1]; e++) row[b.di[e] >>> 5] |= 1 << (b.di[e] & 31);
        bits.push(Array.from(row).join(","));
        f0.push(b.f0[k]); f1.push(b.f1[k]);
      }
      continue;
    }
    for (let k = 0; k < b.n; k++) {
      bits.push(Array.from(b.bits.subarray(k * W, (k + 1) * W)).join(","));
      f0.push(b.f0[k]); f1.push(b.f1[k]);
    }
  }
  return { bits, f0, f1 };
}

// The main thread and the worker, in one process. `mirror` is an existing
// Sim to attach a (late-starting) worker to; by default a fresh one.
class Pair {
  constructor(board, mirror = null, direct = false) {
    this.epoch = 0;
    this.inbox = [];
    this.mirror = mirror || new Sim(T, board);
    this.mirror.screen ||= new Screen();
    this.host = new SimHost(T, (m) => this.inbox.push(structuredClone(m)));
    this.mirror.onRebuild = (alloc) => this.send({ ...boardMessage(this.mirror, alloc, false), epoch: ++this.epoch });
    this.send({ ...boardMessage(this.mirror, this.mirror.lastAlloc, true), epoch: ++this.epoch });
    // A mirror that has already ticked hands over its state too.
    if (mirror) this.send({ ...exportFull(this.mirror), epoch: this.epoch });
    this.send({ type: "pixels", on: true });
    this.log = [];
    // A direct line into the synth (audio.js tickPort()): the worker's ticks
    // land in the same log the recorder's own posts would.
    this.direct = direct;
    if (direct) this.host.message({ type: "audioport", port: { postMessage: (m) => this.log.push(structuredClone(m)) } });
    this.rec = new Recorder({ postMessage: (m) => { if (m.type === "ticks") this.log.push(m); } }, { ...AUDIO_DEFAULTS, beltCutoff: 512 });
    this.rec.attach(this.mirror);
    this.sentGen = -1;
    this.applied = 0;
    this.dropped = 0;
  }
  send(m) { const { transfer, ...rest } = m; this.host.message(structuredClone(rest)); }
  // What paint() does each frame with the worker running: sync (an edit
  // rebuilds here, and onRebuild tells the worker), keep the worker's audio
  // tap configured, ask for a delta, apply what comes back.
  frame() {
    this.mirror.sync();
    this.rec.ensure(this.mirror);
    if (this.rec.cfgGen !== this.sentGen) { this.send({ type: "audio", cfg: this.rec.tapConfig(this.mirror) }); this.sentGen = this.rec.cfgGen; }
    this.send({ type: "pull" });
    this.drain();
  }
  drain() {
    for (const d of this.inbox.splice(0)) {
      if (d.epoch !== this.epoch) { this.dropped++; continue; }
      applyDelta(this.mirror, d, this.mirror.screen);
      if (this.direct) assert.equal(d.audio, null, "with a direct line, deltas carry no audio");
      this.rec.ingest(d.audio);
      this.applied++;
    }
    this.rec.flush(30);
  }
  // The main thread takes over: its own steps, then the whole state back.
  takeOver(n) {
    for (let i = 0; i < n; i++) this.mirror.step();
    this.send({ ...exportFull(this.mirror), epoch: ++this.epoch });
  }
}

function reference(board) {
  const sim = new Sim(T, board);
  sim.screen = new Screen();
  const log = [];
  const rec = new Recorder({ postMessage: (m) => { if (m.type === "ticks") log.push(m); } }, { ...AUDIO_DEFAULTS, beltCutoff: 512 });
  rec.attach(sim);
  return { sim, log, rec };
}

function same(pair, ref, at) {
  const a = stateLine(pair.mirror), b = stateLine(ref.sim);
  if (a !== b) {
    const pa = a.split(" ; "), pb = b.split(" ; ");
    const i = pa.findIndex((x, j) => x !== pb[j]);
    assert.fail(`${at}: the mirror differs, first at ${pa[i]?.slice(0, 140)} vs ${pb[i]?.slice(0, 140)}`);
  }
  assert.equal(stamps(pair.mirror), stamps(ref.sim), `${at}: activity stamps`);
  assert.equal(screenLine(pair.mirror), screenLine(ref.sim), `${at}: the Pixel screen`);
}

const SAVES = ["cpu.npz", "web/presentations/test.npz", "web/saves/GameOfLife_SLOW.npz"];
for (const name of SAVES) {
  const path = join(root, name);
  test(`the mirror follows the worker exactly: ${name}`, { skip: !existsSync(path) }, async () => {
    const pair = new Pair(await loadBoard(path));
    const ref = reference(await loadBoard(path));
    const chunks = [1, 7, 60, 3, 25, 1, 40];
    let t = 0, frames = 0;
    const run = (n) => { for (let i = 0; i < n; i++) { pair.host.ticker().step(); ref.sim.step(); } t += n; };
    const frame = (label) => { pair.frame(); ref.sim.sync(); same(pair, ref, `${label}, tick ${t}`); frames++; };

    for (let i = 0; i < 14; i++) { run(chunks[i % chunks.length]); frame("running"); }

    // The worker ticks on past the last delta, unseen -- Pixels firing among
    // it -- and then an edit lands: those ticks are the old board's, and
    // nothing of them (a Pixel fire included) may reach the mirror.
    for (let i = 0; i < 9; i++) pair.host.ticker().step();
    // An edit on both boards: a Source's value (a rebuild on each side).
    const src = pair.mirror.gates.find(g => g.td.name === "source");
    pair.mirror.board.setEmit(src.row, 3.5);
    ref.sim.board.setEmit(src.row, 3.5);
    frame("after an edit");
    for (let i = 0; i < 6; i++) { run(chunks[i]); frame("after an edit"); }

    // A Reset on both (tick 0, a rebuild), with the worker ahead again.
    for (let i = 0; i < 9; i++) pair.host.ticker().step();
    pair.mirror.reset(); ref.sim.reset(); t = 0;
    frame("after a Reset");
    for (let i = 0; i < 6; i++) { run(chunks[i + 1]); frame("after a Reset"); }

    // The main thread takes over with a delta in flight: the worker ticks
    // on unseen, then the mirror steps itself and sends its state back.
    for (let i = 0; i < 9; i++) pair.host.ticker().step();
    pair.send({ type: "pull" });                  // a reply the takeover makes stale
    pair.takeOver(12);
    for (let i = 0; i < 12; i++) ref.sim.step();
    t += 12;
    pair.drain();
    assert.ok(pair.dropped > 0, "the stale delta was dropped by its epoch");
    same(pair, ref, `after the takeover, tick ${t}`);
    for (let i = 0; i < 6; i++) { run(chunks[i]); frame("after the takeover"); }

    // What the two recorders heard, tick for tick. The mirror's recorder
    // missed the ticks between a rebuild and its new configuration reaching
    // the worker, and heard the takeover's own steps itself; so compare the
    // reference over the ticks the mirror's recorder has, matched by count.
    ref.rec.flush(30);
    const a = heard(pair.log), b = heard(ref.log);
    assert.ok(a.bits.length > 100, `the mirror's recorder heard ${a.bits.length} ticks`);
    assert.ok(a.bits.some(x => /[1-9]/.test(x)), "some runs were heard");
    assert.ok(a.f0.concat(a.f1).some(v => v > 0), "some gates were heard");
    // The last stretch, after the takeover, is configured on both and unbroken.
    const tail = 6 * 25;
    assert.deepEqual(a.bits.slice(-tail), b.bits.slice(-tail), "run bits over the last ticks");
    assert.deepEqual(a.f0.slice(-tail), b.f0.slice(-tail), "group 0 clicks over the last ticks");
    assert.deepEqual(a.f1.slice(-tail), b.f1.slice(-tail), "group 1 clicks over the last ticks");
    assert.ok(pair.applied >= frames, "every frame applied a delta");
  });
}

// A worker that starts after the board has been edited, reset and run: its
// fresh Sim must still number every run as the mirror does, and carry on
// from the mirror's state.
test("a worker started late, after edits, lines up with the mirror", { skip: !existsSync(join(root, "cpu.npz")) }, async () => {
  const path = join(root, "cpu.npz");
  const mirror = new Sim(T, await loadBoard(path)), ref = reference(await loadBoard(path));
  mirror.screen = new Screen();
  const src = mirror.gates.find(g => g.td.name === "source");
  for (const sim of [mirror, ref.sim]) {
    for (let i = 0; i < 40; i++) sim.step();
    sim.board.setEmit(src.row, 2);
    for (let i = 0; i < 30; i++) sim.step();
    sim.reset();
    for (let i = 0; i < 25; i++) sim.step();
  }
  same({ mirror }, ref, "before the worker");
  const pair = new Pair(null, mirror);
  for (let f = 0; f < 10; f++) {
    for (let i = 0; i < 11; i++) { pair.host.ticker().step(); ref.sim.step(); }
    pair.frame();
    same(pair, ref, `frame ${f}`);
  }
});

// The loop itself: a slice steps what the clock says is due and no more
// than SLICE_MS of it, and a paused host does nothing.
test("the worker's loop ticks at its rate and stops when paused", { skip: !existsSync(join(root, "cpu.npz")) }, async () => {
  let now = 0;
  const posted = [];
  const host = new SimHost(T, (m) => posted.push(m), () => now);
  const board = await loadBoard(join(root, "cpu.npz"));
  const mirror = new Sim(T, board);
  host.message(structuredClone({ ...boardMessage(mirror, { free: [], next: 1, tick: 0 }, true), transfer: undefined, epoch: 1 }));
  assert.equal(host.slice(), null, "paused: no slice");
  host.message({ type: "play", rate: 600, frac: 0 });
  host.slice();                                  // the first look only starts the clock
  for (let f = 0; f < 60; f++) { now += 1000 / 60; host.message({ type: "pull" }); host.slice(); }
  const ticked = host.ticker().tick;
  assert.ok(ticked >= 599 && ticked <= 600, `one second at 600 tps is 600 ticks, give or take float residue: ${ticked}`);
  host.message({ type: "pause" });
  const d = posted.at(-1);
  assert.equal(d.type, "delta");
  assert.equal(d.tick, ticked);
  assert.equal(d.playing, false);
  now += 1000;
  assert.equal(host.slice(), null);
  assert.equal(host.ticker().tick, ticked, "nothing ticks while paused");

  // Playing, but nobody asking: a background tab. It idles after IDLE_MS
  // and the next request starts it again without catching up.
  host.message({ type: "play", rate: 600, frac: 0 });
  host.slice();
  for (let f = 0; f < 120; f++) { now += 1000 / 60; host.slice(); }
  const idle = host.ticker().tick - ticked;
  assert.ok(idle > 0 && idle <= 600 * IDLE_MS / 1000 + 1, `ticked ${idle} unasked, then stopped`);
  assert.equal(host.slice(), null, "idle: the loop stops");
  host.message({ type: "pull" });
  host.slice();
  now += 1000 / 60;
  host.slice();
  assert.ok(host.ticker().tick - ticked - idle <= 11, "a pull restarts it without catching up");
  assert.ok(host.ticker().tick - ticked - idle >= 9, "...and it ticks again");
});

// A slice runs past SLICE_MS whenever something else had the thread for a
// while -- building a delta, a late timer, a garbage collection, a phone's
// scheduler moving the thread -- and the ticks it did not reach are owed,
// not surplus. The loop once dropped them at every overrun, which loses
// ticks on a board that keeps up on average. Each tick here costs 4 µs of
// the fake clock (a 250k board), every frame's delta 2 ms, and every 100 ms
// the thread stalls for 20: at 150k it is 92% busy and must reach the rate;
// at 500k it is overloaded, runs at what it can, and its backlog stays
// bounded.
test("near capacity the loop keeps its rate; past it the backlog stays bounded", { skip: !existsSync(join(root, "cpu.npz")) }, async () => {
  let now = 0;
  const host = new SimHost(T, () => {}, () => now);
  const board = await loadBoard(join(root, "cpu.npz"));
  const mirror = new Sim(T, board);
  host.message(structuredClone({ ...boardMessage(mirror, { free: [], next: 1, tick: 0 }, true), transfer: undefined, epoch: 1 }));
  const COST = 0.004, DELTA_MS = 2, GAP = 0.01, FRAME = 1000 / 60, STALL_MS = 20, STALL_EVERY = 100;
  const slow = new WeakSet();
  const ticker = host.ticker.bind(host);
  host.ticker = () => {
    const s = ticker();
    if (s && !slow.has(s)) {
      slow.add(s);
      // Every tick is charged once, in step(): a batch is run as steps.
      const step = s.step.bind(s);
      s.step = () => { step(); now += COST; };
      s.run = (n) => { for (let i = 0; i < n; i++) s.step(); };
    }
    return s;
  };
  const play = (rate, ms) => {
    host.message({ type: "play", rate, frac: 0 });
    const t0 = host.ticker().tick, end = now + ms;
    let frame = now + FRAME, stall = now + STALL_EVERY, most = 0;
    while (now < end) {
      const w = host.slice();
      now += (w > 0 ? w : 0) + GAP;
      most = Math.max(most, host.clock.frac);
      if (now >= frame) { host.message({ type: "pull" }); now += DELTA_MS; frame += FRAME; }
      if (now >= stall) { now += STALL_MS; stall += STALL_EVERY; }
    }
    host.message({ type: "pause" });
    return { tps: (host.ticker().tick - t0) * 1000 / ms, most };
  };
  const below = play(150000, 600);
  assert.ok(below.tps > 0.98 * 150000, `150k on a 250k board with stalls reached ${Math.round(below.tps)} tps`);
  const over = play(500000, 300);
  assert.ok(over.tps > 0.6 * 250000 && over.tps < 250000, `500k on a 250k board ran at ${Math.round(over.tps)} tps`);
  assert.ok(over.most <= 500000 * 0.05 + 1, `overloaded, the backlog stays bounded: ${Math.round(over.most)} ticks`);
});

// The recorder reconfigures without a rebuild when the sound selection
// changes, so a delta already in flight carries bits numbered for the old
// candidates under the same epoch: its generation is what drops them.
test("audio recorded under an old configuration is dropped", { skip: !existsSync(join(root, "cpu.npz")) }, async () => {
  const pair = new Pair(await loadBoard(join(root, "cpu.npz")));
  for (let f = 0; f < 4; f++) { for (let i = 0; i < 10; i++) pair.host.ticker().step(); pair.frame(); }
  const heardBefore = heard(pair.log).bits.length;
  assert.ok(heardBefore >= 30, `heard ${heardBefore} ticks before the change`);
  // Ticks the worker records under the current configuration, in flight...
  for (let i = 0; i < 10; i++) pair.host.ticker().step();
  pair.host.message({ type: "pull" });
  // ...when the selection changes: half the board.
  const W = pair.mirror.board.width, sel = new Set();
  for (const seg of pair.mirror.order) for (const [x, y] of seg.cells) if (x < W / 2) sel.add(y * W + x);
  pair.rec.setSelection(sel);
  const before = heard(pair.log).bits.length;
  pair.drain();
  assert.equal(heard(pair.log).bits.length, before, "the stale batch reached the synth");
  // The next frame sends the new configuration -- what the worker ticked
  // before it arrived is under the old one, and dropped too -- and
  // recording carries on.
  for (let f = 0; f < 3; f++) { for (let i = 0; i < 10; i++) pair.host.ticker().step(); pair.frame(); }
  assert.equal(heard(pair.log).bits.length, before + 20, "recording resumes under the new configuration");
});

// With a direct line into the synth, the worker's ticks go down it -- on
// every delta request and every few ms of its loop -- and the deltas carry
// none: the main thread's frames no longer pace the sound. The same ticks
// are heard as by a recorder on the reference timeline, and a pause sends
// the last of them and then the synth's stop, on the same line.
test("audio straight from the worker: the reference's ticks, and a pause ends with stop", { skip: !existsSync(join(root, "cpu.npz")) }, async () => {
  const path = join(root, "cpu.npz");
  const pair = new Pair(await loadBoard(path), null, true), ref = reference(await loadBoard(path));
  for (let f = 0; f < 12; f++) {
    for (let i = 0; i < 25; i++) { pair.host.ticker().step(); ref.sim.step(); }
    pair.frame();
    same(pair, ref, `frame ${f}`);
  }
  ref.rec.flush(30);
  const a = heard(pair.log), b = heard(ref.log);
  assert.ok(a.bits.length >= 250, `heard ${a.bits.length} ticks down the line`);
  assert.ok(a.bits.some(x => /[1-9]/.test(x)), "some runs were heard");
  assert.deepEqual(a.bits.slice(-250), b.bits.slice(-250), "run bits");
  assert.deepEqual(a.f1.slice(-250), b.f1.slice(-250), "group 1 clicks");
  assert.ok(pair.log.every(m => m.type !== "ticks" || m.gen === pair.rec.cfgGen), "every batch carries the recorder's generation");
  // Ticks the worker runs between requests, then a pause.
  for (let i = 0; i < 7; i++) pair.host.ticker().step();
  const before = heard(pair.log).bits.length;
  pair.host.message({ type: "pause" });
  assert.equal(pair.log.at(-1).type, "stop", "the stop comes last");
  assert.equal(heard(pair.log).bits.length, before + 7, "the last ticks went first");
});

// Every batch down the direct line is played at the rate it is labelled
// with, and that label must be the rate its ticks ran at. The worker posts
// its tap every few ms with its clock's rate *at the post*, so ticks run
// just before a rate change used to go out under the new rate: with gate
// steady loudness on, a burst of 10000-tps ticks labelled 30 was played
// sqrt(10000/30) times too loud (and stretched out to a second and a half),
// and 30-tps ticks labelled 10000 too quiet -- a blip at every change.
test("a rate change does not relabel the ticks already run", { skip: !existsSync(join(root, "cpu.npz")) }, async () => {
  const pair = new Pair(await loadBoard(join(root, "cpu.npz")), null, true);
  pair.frame();
  const ranAt = [];   // the rate each tick ran at, by tick number
  const run = (n) => { for (let i = 0; i < n; i++) { ranAt[pair.host.ticker().tick] = pair.host.clock.rate; pair.host.ticker().step(); } };
  pair.host.message({ type: "rate", rate: 30 });
  run(5);
  pair.host.message({ type: "rate", rate: 10000 });
  run(40);
  pair.host.message({ type: "rate", rate: 30 });
  run(3);
  pair.frame();
  let checked = 0;
  for (const b of pair.log) {
    if (b.type !== "ticks") continue;
    // A chunk tap's batch: chunks of `per` ticks, labelled with the ticks'
    // own rate (tickRate) beside the chunks' (rate).
    const per = b.per || 1, label = b.tickRate ?? b.rate;
    if (b.per) assert.equal(b.rate * b.per, b.tickRate, "a chunk batch plays its chunks at the ticks' rate over its size");
    for (let t = b.tick0; t < b.tick0 + b.n * per; t++) {
      if (ranAt[t] === undefined) continue;
      assert.equal(label, ranAt[t], `tick ${t} ran at ${ranAt[t]} tps but was sent as ${label}`);
      checked++;
    }
  }
  assert.equal(checked, 48, "every tick run was sent");
});

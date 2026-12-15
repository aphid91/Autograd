// Graph3D's sound: the editor's synth, hearing the fast tick the 3D page
// runs (see web/graph3d.md, "Audio"). Loaded only when the sound is
// switched on.
//
// The pieces are the editor's, wired as its sim worker wires them
// (simhost.js): startAudio() makes the synth's worklet and a Recorder, and
// the Recorder chooses which runs sound and sends the synth its config. The
// 3D page ticks a FastSim on its own thread, so a ChunkTap on
// `FastSim.audio` does the hearing, and its batches go to the synth once a
// frame. A board the fast tick cannot run keeps the Recorder on the Sim
// instead, flushed once a frame -- the editor's main-thread path.
//
// CHANGING GEOMETRY. A run's drone pitch follows its length (min-length Hz x
// min length / L), so a run Parks grows drops in pitch, and one that shrinks
// rises: the rewriting is heard. A rewrite RETUNES the runs it resized --
// the same voice, at the new pitch, gain and envelope, its phase running on
// (audio-dsp.js retune()) -- rather than sending a new config, which
// releases every voice and re-attacks the whole drone. Only a rewrite that
// moves a run into or out of the lengths that sound changes the
// candidates, and that one reconfigures.
//
// THE DIALS are the editor's, by its own rule: the board's saved audio
// record if it has one, else the editor's last dials (its preferences),
// else the defaults. The 3D panel sets only the volume.

import { startAudio } from "../audio.js";
import { ChunkTap } from "../chunktap.js";
import { AUDIO_DEFAULTS, cleanDials, eligibleRuns } from "../audio-params.js";
import { EDITOR_PREFS_KEY } from "./status.js";

// simhost.js audioBuffers(), copied rather than imported: simhost.js pulls
// in the worker's whole engine.
const buffers = (a) => [a.bits, a.f0, a.f1, a.f0F, a.f1F, a.to, a.tf, a.ke, a.di, a.dv, a.doff, a.s0, a.s1, a.s0F, a.s1F].filter(Boolean).map(x => x.buffer);

// The dials the editor would use for `board`, and where they came from.
export function editorDials(board, storage = globalThis.localStorage) {
  if (board?.audio?.dials) return { dials: { ...AUDIO_DEFAULTS, ...cleanDials(board.audio.dials) }, from: "this board's" };
  try {
    const p = JSON.parse(storage?.getItem(EDITOR_PREFS_KEY) || "null");
    if (p?.audio) return { dials: { ...AUDIO_DEFAULTS, ...cleanDials(p.audio) }, from: "the editor's" };
  } catch { /* fall through */ }
  return { dials: { ...AUDIO_DEFAULTS }, from: "the default" };
}

export class Audio3D {
  // `ctx`: an AudioContext made inside the player's gesture (a browser
  // starts one only there). `fast` may be null: the Sim is then heard.
  static async start(ctx, sim, fast, rate, dials) {
    // The worklet's meter (audio-dsp.js meter()): voices, peak, ticks
    // played, lag -- kept for the panel's readout.
    let a = null;
    const engine = await startAudio(ctx, dials, sim, (m) => { if (a && m?.type === "meter") a.meter = m; else if (m?.type === "error") console.error("graph3d: synth:", m.message); });
    a = new Audio3D(engine, dials);
    a.attach(sim, fast, rate);
    return a;
  }

  constructor(engine, dials) {
    this.engine = engine;
    this.rec = engine.rec;
    this.port = engine.node.port;
    this.dials = dials;
    this.tap = null;
    this.stopped = true;
    this.stats = { retunes: 0, reconfigs: 0, batches: 0 };
  }

  // A (new) Sim and its FastSim: a load, a Reset. Reconfigures.
  attach(sim, fast, rate) {
    this.sim = sim;
    this.rate = rate;
    if (fast) {
      this.rec.detach();
      this.rec.configure(sim);
      this.setFast(fast);
    } else {
      this.tap = null;
      this.rec.attach(sim);   // the Recorder hears the Sim's own steps
    }
  }

  // The FastSim was replaced (a rewrite recompiles it): what the old tap
  // heard goes first, then a tap on the new one, same configuration.
  setFast(fast) {
    if (this.tap) { this.tap.flush(); this.send(this.tap.take()); }
    this.fast = fast;
    this.tap = new ChunkTap(this.rec.tapConfig(this.sim), fast, this.rate);
    fast.audio = this.tap;
  }

  // After a rewrite resized runs on the Sim and a new FastSim was compiled:
  // retune them, or reconfigure if the runs that sound are not the same set.
  rewritten(sim, fast, runs) {
    const want = eligibleRuns(sim, this.dials.beltMinLen, this.dials.beltCutoff);
    const same = !this.rec.beltsMuted && want.length === this.rec.cands.length && want.every((s, i) => s === this.rec.cands[i]);
    if (this.tap) { this.tap.flush(); this.send(this.tap.take()); this.tap = null; }
    if (same || this.rec.beltsMuted) {
      const idx = [], lengths = [];
      for (const i of runs) { const seg = sim.order[i]; if (seg.aIdx >= 0) { idx.push(seg.aIdx); lengths.push(seg.length); } }
      if (idx.length) {
        this.port.postMessage({ type: "retune", gen: this.rec.cfgGen, idx: Int32Array.from(idx), lengths: Float64Array.from(lengths) });
        this.stats.retunes += idx.length;
      }
    } else {
      this.rec.configure(sim);
      this.stats.reconfigs++;
    }
    this.setFast(fast);
  }

  // Once a frame, after the ticks: what was heard, to the synth; paused,
  // the synth is told to stop (it drops its queue and releases).
  frame(rate, playing) {
    if (!playing) {
      if (!this.stopped) { this.stopped = true; this.rec.stop(); this.port.postMessage({ type: "stop" }); }
      return;
    }
    this.stopped = false;
    this.rate = rate;
    if (this.tap) {
      this.tap.setRate(rate);
      this.send(this.tap.take());
    } else this.rec.flush(rate);
  }

  send(batches) {
    if (!batches) return;
    for (const b of batches) { this.port.postMessage({ type: "ticks", ...b }, buffers(b)); this.stats.batches++; }
  }

  // New dials (the volume): to the synth, and the Recorder's own settings.
  // A dial that changes WHICH runs sound -- the lengths, muting the belts,
  // truthiness -- reconfigures: the Recorder marks only its own Sim path
  // for that (setParams()), and a tap must be rebuilt on the new config.
  setDials(dials) {
    const was = this.dials;
    this.dials = dials;
    this.engine.setParams({ ...dials });
    const key = (d) => `${d.beltMinLen}|${d.beltCutoff}|${d.truthAudio}|${d.beltGain > 0}|${d.beltGainF > 0}`;
    if (this.tap && this.sim && key(was) !== key(dials)) {
      this.tap.flush(); this.send(this.tap.take()); this.tap = null;
      this.rec.configure(this.sim);
      this.stats.reconfigs++;
      this.setFast(this.fast);
    }
  }

  async close() {
    if (this.fast) this.fast.audio = null;
    this.tap = null;
    await this.engine.close();
  }
}

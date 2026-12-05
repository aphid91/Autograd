// The fast tick: sim.js's step, compiled from a synced Sim into flat typed
// arrays, with the Sources folded away. The same tick -- tick for tick,
// ring for ring, channel for channel -- which tests/fastsim.test.mjs holds
// it to against Sim on every save. Sim stays the authority on everything
// derived from the board (the segment index, the gate table, the edges, run
// ids); this only ticks it. Build one per rebuild: an edit is a fresh
// start, and a FastSim knows nothing of edits.
//
// What it does differently from Sim, and why each is the same tick:
//
// - THE LAYOUT. Every run's counters in typed arrays indexed by its place in
//   `sim.order`, every ring in one arena, every gate's channels in four
//   typed arrays indexed `gate * 4 + channel` (a gate is its index in
//   `sim.gates`, which is row order), the wake list's sets as flag arrays
//   plus stacks, timed wakes in a wheel rather than a Map, and the opcodes
//   as an Int32Array. Nothing is allocated per tick but a Pixel's fire.
//
// - SOURCES ARE FOLDED. A Source fills each connected output on its own
//   (fire() takes every free drain independently), so each output channel
//   is a constant stream of its own, and one feeding a gate's input lane is
//   exactly "that lane is held, from the end of tick 0, for ever":
//     tick 0: the Source fires, and the hand-off at the end of the tick
//             fills the lane -- so the lane is empty for tick 0's fire;
//     after:  if the gate consumes the lane in tick t, the Source's zone is
//             full again (it refilled the tick after its last hand-off, in
//             the same structure phase), so the hand-off at the end of tick
//             t refills the lane. It is never empty at a structure phase.
//   One feeding a belt is a producer that offers on every belt phase from
//   tick 0: after a push in tick t the Source refills in tick t + 1's
//   structure phase, before that tick's belt phase. So a folded Source is
//   never asked, never fires and owns no edge; its consumers' lanes are
//   never cleared, and a constant-fed run pushes whenever it has room.
//   (The desktop's fold holds the lane from tick 0, which is why its
//   timeline runs a tick ahead of the unfolded one for ever. Holding it
//   from the end of tick 0 is what makes this one the same tick.)
//
//   The folded Source's own state is still the tick's output -- its output
//   zones and fire stamp draw (status colours, items on its edges) -- so it
//   is reconstructed when the state is written back (writeTo()): a zone is
//   empty after tick t exactly when its consumer took from it in tick t
//   (`emp`), and the Source fires on the tick after any zone empties
//   (`fireAt`, and the fire before it in `prevFire` for one still pending).
//   Only stats.fired and stats.direct differ from Sim's: the folded
//   Sources' fires and hand-offs are not counted.
//
//   A Source is folded only if every lane it feeds has no other feeder. A
//   lane with two (two edges into one Sink lane, a desktop-only case) makes
//   the whole board unsupported: FastSim.supports() says no and the caller
//   ticks Sim, whose order of applying those hand-offs this does not copy.
//
// Not here (Sim still does them, on the main thread's mirror): the audio
// recorder, the forecast, the worker's per-tick deltas. A Pixel's fire goes
// to `screen.fire(row, values)` as Sim's does.

import { F_BTN_VALUE, F_BTN_MODE, BTN_EVENT, BTN_TOGGLE, BTN_HOLD, BUTTON_EVENT_MAX, rawMode, rawWait, freshButton, copyButtons } from "./button.js";
import { copyKeys } from "./sim.js";

const NEVER = -(2 ** 30);   // Sim's activity stamp for "never"
const NONE = -1;            // no fire yet (fireAt / prevFire)

// Gate kinds: what a fire's constant comes from.
const K_PLAIN = 0, K_GEN = 1, K_BUTTON = 2, K_KEYBOARD = 3;

export class FastSim {
  // Whether `sim`'s board can be ticked here: no input lane with more than
  // one feeder (a run's head or a direct hand-off).
  static supports(sim) {
    sim.sync();
    const seen = new Set();
    const feed = (row, ch) => {
      const k = row * 8 + ch;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    };
    for (const seg of sim.order) if (seg.dstRow && !feed(seg.dstRow, seg.dstCh)) return false;
    for (const e of sim.edges) if (!feed(e[2], e[3])) return false;
    return true;
  }

  // Compile `sim` as it stands -- its board, its runs and gates, and its
  // whole dynamic state, at whatever tick -- into a FastSim. `fold: false`
  // keeps every Source as an ordinary gate (for comparing the two).
  constructor(sim, { fold = true } = {}) {
    sim.sync();
    if (!FastSim.supports(sim)) throw new Error("FastSim: an input lane has two feeders");
    const T = sim.T, S = T.sim, O = S.OPS;
    this.T = T;
    this.sim = sim;
    this.v = sim.speed; this.d = sim.spacing;
    this.tick = sim.tick;
    this.screen = null;
    // While a worker ticks this (simhost.js), what changed since the worker
    // last sent a delta (`tracking`, see takeChanges()): the runs whose
    // counters or anchor moved, the gates whose channels or stamp changed (a
    // folded Source's when a zone of it empties), and whether a keyboard's
    // or button's state did. Flags and stacks of its own rather than calls
    // into simhost.js's Tracker on every event, which cost a third of the
    // tick; the ring slots pushed into are worked out from each run's tail
    // when the changes are taken (`tailSent`), not recorded per push.
    this.tracking = false;
    this.keysChanged = false;
    // chunktap.js's ChunkTap while audio is heard (simhost.js), else null:
    // told of every push and pop of a candidate run (with when its newest
    // item will rest), every fire, every truthiness flip and a script's
    // presses (`key()`, through script.js applyInput()).
    this.audio = null;
    this.truthOn = sim.truthOn;
    const st = sim.stats;
    this.stats = { fired: st.fired, pushed: st.pushed, popped: st.popped, direct: st.direct, destroyed: st.destroyed };
    this.keys = copyKeys(sim.keys);
    this.buttons = copyButtons(sim.buttons);
    this.revision = sim.board.revision;
    this.rebuilds = sim.rebuilds;
    this.OP = O;
    this.LIMIT = S.VALUE_LIMIT;

    // --- gates -----------------------------------------------------------------
    const gates = sim.gates, G = gates.length, ST = sim.ST, E = sim.board.entities;
    this.G = G;
    const gOf = new Map();
    gates.forEach((g, i) => gOf.set(g.row, i));
    this.gRow = Int32Array.from(gates, g => g.row);
    this.nIn = new Uint8Array(G); this.nOps = new Uint8Array(G);
    this.rule = new Uint8Array(G); this.kind = new Uint8Array(G);
    this.sel = new Int8Array(G * 3).fill(-1);
    this.drains = new Uint8Array(G);           // a bit per connected output channel
    this.ops = new Int32Array(G * 16);         // per output channel: op, a0, a1, a2
    this.konst = new Float64Array(G);          // a Source's emit value, a button's value
    this.pixel = new Uint8Array(G);
    this.waits = new Uint8Array(G);
    this.mode = new Uint8Array(G);
    this.tKind = new Uint8Array(G); this.tCh = new Uint8Array(G);
    const R = sim.T.sim;
    gates.forEach((g, i) => {
      const s = g.sim;
      this.nIn[i] = s.n_in;
      this.nOps[i] = s.ops.length;
      this.rule[i] = s.fire_rule === R.FIRE_ALL ? 0 : s.fire_rule === R.FIRE_ANY ? 1 : 2;
      if (s.select) { this.sel[i * 3] = s.select[0]; this.sel[i * 3 + 1] = s.select[1]; this.sel[i * 3 + 2] = s.select[2]; }
      for (const c of g.drains) this.drains[i] |= 1 << c;
      s.ops.forEach(([op, a0 = 0, a1 = 0, a2 = 0], c) => {
        const o = i * 16 + c * 4;
        this.ops[o] = op; this.ops[o + 1] = a0; this.ops[o + 2] = a1; this.ops[o + 3] = a2;
      });
      const row = g.row;
      this.kind[i] = s.button ? K_BUTTON : s.keyboard ? K_KEYBOARD : s.n_in === 0 ? K_GEN : K_PLAIN;
      if (this.kind[i] === K_GEN) this.konst[i] = E[row * ST + T.entity.F_EMIT];
      if (this.kind[i] === K_BUTTON) this.konst[i] = E[row * ST + F_BTN_VALUE];
      if (this.kind[i] === K_BUTTON || this.kind[i] === K_KEYBOARD) {
        this.waits[i] = rawWait(E[row * ST + F_BTN_MODE]) ? 1 : 0;
        this.mode[i] = rawMode(E[row * ST + F_BTN_MODE]);
      }
      this.pixel[i] = g.pixel ? 1 : 0;
      this.tKind[i] = g.tKind; this.tCh[i] = g.tCh;
    });

    // Channel state, and the stamps.
    const IV = sim.F_IN_VALUE, IH = sim.F_IN_HELD, OV = sim.F_OUT_VALUE, OH = sim.F_OUT_HELD;
    // rowState() and the worker's deltas read the block as one run of 16.
    if (IH !== IV + 4 || OV !== IV + 8 || OH !== IV + 12 || S.MAX_CHANNELS !== 4) throw new Error("FastSim: unexpected gate block layout");
    this.inV = new Float32Array(G * 4); this.inH = new Uint8Array(G * 4);
    this.outV = new Float32Array(G * 4); this.outH = new Uint8Array(G * 4);
    for (let i = 0; i < G; i++) {
      const b = this.gRow[i] * ST;
      for (let c = 0; c < 4; c++) {
        this.inV[i * 4 + c] = E[b + IV + c]; this.inH[i * 4 + c] = E[b + IH + c] > 0 ? 1 : 0;
        this.outV[i * 4 + c] = E[b + OV + c]; this.outH[i * 4 + c] = E[b + OH + c] > 0 ? 1 : 0;
      }
    }
    this.fired = Int32Array.from(gates, g => sim.fired[g.row]);
    this.truth = Uint8Array.from(gates, g => sim.truth[g.row]);

    // --- runs ------------------------------------------------------------------
    const runs = sim.order, N = runs.length;
    this.N = N;
    this.L = new Int32Array(N); this.head = new Int32Array(N); this.tail = new Int32Array(N);
    this.anchor = new Float64Array(N); this.lim = new Float64Array(N);
    this.ceilL = new Int32Array(N); this.base = new Int32Array(N); this.mask = new Int32Array(N);
    this.lastPush = new Float64Array(N); this.lastPop = new Float64Array(N);
    this.runTruth = new Uint8Array(N);
    this.srcLane = new Int32Array(N).fill(-1); this.dstLane = new Int32Array(N).fill(-1);
    this.srcFold = new Int32Array(N).fill(-1);   // a folded Source's channel (k * 4 + c), or -1
    this.constVal = new Float32Array(N);
    let total = 0;
    runs.forEach((seg, i) => { this.base[i] = total; total += seg.cap; });
    this.enter = new Float64Array(total); this.payload = new Float32Array(total);
    let maxDelay = Math.ceil(this.d / this.v);
    runs.forEach((seg, i) => {
      const L = seg.length * sim.UNIT;
      this.L[i] = L;
      this.lim[i] = L / this.v + 1;
      this.ceilL[i] = Math.ceil(L / this.v);
      maxDelay = Math.max(maxDelay, this.ceilL[i]);
      this.mask[i] = seg.cap - 1;
      this.head[i] = seg.head; this.tail[i] = seg.tail; this.anchor[i] = seg.anchor;
      this.lastPush[i] = seg.lastPush; this.lastPop[i] = seg.lastPop;
      this.runTruth[i] = seg.truth;
      this.enter.set(seg.enter, this.base[i]); this.payload.set(seg.payload, this.base[i]);
      if (seg.srcRow) this.srcLane[i] = gOf.get(seg.srcRow) * 4 + seg.srcCh;
      if (seg.dstRow) this.dstLane[i] = gOf.get(seg.dstRow) * 4 + seg.dstCh;
    });
    this.ceilD = Math.ceil(this.d / this.v);
    // Lane -> the run on it (the wake list's runOut / runIn).
    this.runOut = new Int32Array(G * 4).fill(-1); this.runIn = new Int32Array(G * 4).fill(-1);
    for (let i = 0; i < N; i++) {
      if (this.srcLane[i] >= 0) this.runOut[this.srcLane[i]] = i;
      if (this.dstLane[i] >= 0) this.runIn[this.dstLane[i]] = i;
    }

    // --- direct edges, and the fold ----------------------------------------------
    const edges = sim.edges.map(e => [gOf.get(e[0]) * 4 + e[1], gOf.get(e[2]) * 4 + e[3]]);
    this.folded = new Uint8Array(G);
    this.laneFold = new Int32Array(G * 4).fill(-1);   // a held-for-ever lane -> its Source's channel
    const srcs = [];                                  // folded Sources: gate index
    if (fold) this.fold(sim, gates, edges, srcs);
    this.srcs = Int32Array.from(srcs);
    const K = srcs.length;
    this.srcK = new Int32Array(G).fill(-1);           // gate -> its index among the folded Sources
    srcs.forEach((g, k) => { this.srcK[g] = k; });
    this.emp = new Float64Array(K * 4).fill(-2);      // the tick each channel's zone last emptied
    this.fireAt = new Float64Array(K).fill(NONE);     // the Source's latest fire (maybe still to come)
    this.prevFire = new Float64Array(K).fill(NONE);   // ...and the one before it
    this.foldDirect = [];                             // [lane, k * 4 + c] per folded hand-off
    for (let k = 0; k < K; k++) {
      const gi = srcs[k];
      for (const [fc, lane] of this.foldPlan.get(gi)) {
        if (lane >= 0) this.foldDirect.push(lane, k * 4 + fc);
      }
    }
    this.restoreFolds(sim);
    const kept = edges.filter(([s]) => !this.folded[s >> 2]);
    this.eSrc = Int32Array.from(kept, e => e[0]); this.eDst = Int32Array.from(kept, e => e[1]);
    // Per gate, its edges (both ends), as CSR.
    const per = Array.from({ length: G }, () => []);
    kept.forEach(([s, t], i) => { per[s >> 2].push(i); if ((t >> 2) !== (s >> 2)) per[t >> 2].push(i); });
    this.eOff = new Int32Array(G + 1);
    for (let i = 0; i < G; i++) this.eOff[i + 1] = this.eOff[i] + per[i].length;
    this.eIdx = Int32Array.from(per.flat());
    this.eMark = new Uint8Array(kept.length);
    this.eBuf = new Int32Array(kept.length);
    this.eVal = new Float32Array(kept.length);

    // --- the wake list, everything awake ---------------------------------------------
    this.gDirty = new Uint8Array(G); this.gList = new Int32Array(G); this.gLen = 0;
    this.gAsk = new Int32Array(G);
    this.dDirty = new Uint8Array(G); this.dList = new Int32Array(G); this.dLen = 0;
    this.awake = new Uint8Array(N); this.aList = new Int32Array(N); this.aLen = 0; this.aBuf = new Int32Array(N);
    let W = 1;
    while (W < maxDelay + 2) W *= 2;
    this.wheel = Array.from({ length: W }, () => []);
    this.WM = W - 1;
    this.wakeAll();

    this.rSeen = new Uint8Array(N); this.rTrack = new Int32Array(N); this.rtLen = 0;
    this.gSeen = new Uint8Array(G); this.gTrack = new Int32Array(G); this.gtLen = 0;
    this.tailSent = Int32Array.from(this.tail);
    this.vals = new Float64Array(4); this.has = new Uint8Array(4);
    this.res = new Float64Array(4); this.resHas = new Uint8Array(4);
  }

  // Which Sources fold, and onto what. Each connected output channel of a
  // generator either feeds a run (folded to a constant producer) or a gate's
  // input lane by a direct edge (folded to a held lane); a Source folds only
  // if every one of them does.
  fold(sim, gates, edges, srcs) {
    this.foldPlan = new Map();
    const byLane = new Map();
    edges.forEach(([s, t]) => { if (!byLane.has(s)) byLane.set(s, []); byLane.get(s).push(t); });
    for (let i = 0; i < gates.length; i++) {
      if (this.kind[i] !== K_GEN || !this.drains[i]) continue;
      const plan = [];
      let ok = true;
      for (let c = 0; c < 4; c++) {
        if (!(this.drains[i] >> c & 1)) continue;
        const lane = i * 4 + c, run = this.runOut[lane], to = byLane.get(lane) || [];
        if (run >= 0 && to.length === 0) plan.push([c, -1, run]);
        else if (run < 0 && to.length === 1) plan.push([c, to[0], -1]);
        else ok = false;
      }
      if (!ok || !plan.length) continue;
      const k = srcs.length;
      srcs.push(i);
      this.folded[i] = 1;
      this.foldPlan.set(i, plan.map(([c, lane]) => [c, lane]));
      for (const [c, lane, run] of plan) {
        if (lane >= 0) this.laneFold[lane] = k * 4 + c;
        else { this.srcFold[run] = k * 4 + c; this.constVal[run] = this.konst[i]; this.srcLane[run] = -1; this.runOut[i * 4 + c] = -1; }
      }
    }
  }

  // The fold's bookkeeping from the Sim state it was compiled from. At tick 0
  // (a fresh start) the held lanes are still empty, and fill at the end of
  // the first step. Later, the lanes are held (that is the fold's claim
  // about every tick boundary but the first) and each zone's state says
  // whether it emptied on the last step.
  restoreFolds(sim) {
    const t = this.tick, E = sim.board.entities, ST = sim.ST;
    this.fillPending = false;
    for (let k = 0; k < this.srcs.length; k++) {
      const gi = this.srcs[k], row = this.gRow[gi];
      // Fresh: every zone is empty, so it fires on tick 0 whatever happens.
      if (t === 0) { this.fillPending = true; this.fireAt[k] = 0; continue; }
      let anyEmpty = false;
      for (const [c, lane] of this.foldPlan.get(gi)) {
        const held = E[row * ST + sim.F_OUT_HELD + c] > 0;
        if (!held) { this.emp[k * 4 + c] = t - 1; anyEmpty = true; }
        if (lane >= 0 && !this.inH[lane]) throw new Error("FastSim: a folded lane is empty past tick 0");
      }
      const last = sim.fired[row] === NEVER ? NONE : sim.fired[row] - 1;
      if (anyEmpty) { this.fireAt[k] = t; this.prevFire[k] = last; }
      else this.fireAt[k] = last;
    }
  }

  // --- the wake list ---------------------------------------------------------------

  wakeAll() {
    this.gLen = 0; this.dLen = 0; this.aLen = 0;
    for (let i = 0; i < this.G; i++) {
      this.gDirty[i] = 0; this.dDirty[i] = 0;
      if (this.folded[i]) continue;
      this.gDirty[i] = 1; this.gList[this.gLen++] = i;
      this.dDirty[i] = 1; this.dList[this.dLen++] = i;
    }
    for (let i = 0; i < this.N; i++) { this.awake[i] = 1; this.aList[this.aLen++] = i; }
    for (const b of this.wheel) b.length = 0;
  }

  mark(g) {
    if (this.tracking && !this.gSeen[g]) { this.gSeen[g] = 1; this.gTrack[this.gtLen++] = g; }
    if (!this.gDirty[g]) { this.gDirty[g] = 1; this.gList[this.gLen++] = g; }
    if (!this.dDirty[g]) { this.dDirty[g] = 1; this.dList[this.dLen++] = g; }
  }

  wake(oi) {
    if (oi >= 0 && !this.awake[oi]) { this.awake[oi] = 1; this.aList[this.aLen++] = oi; }
  }

  // --- channels (Sim's four setters) ---------------------------------------------------

  setIn(lane, v) { this.inV[lane] = v; this.inH[lane] = 1; this.mark(lane >> 2); }
  clearIn(lane) {
    const f = this.laneFold[lane];
    if (f >= 0) { this.emptied(f); return; }   // refilled by the hand-off at the end of this tick
    this.inV[lane] = 0; this.inH[lane] = 0;
    this.mark(lane >> 2);
    this.wake(this.runIn[lane]);
  }
  setOut(lane, v) { this.outV[lane] = v; this.outH[lane] = 1; this.mark(lane >> 2); this.wake(this.runOut[lane]); }
  clearOut(lane) { this.outV[lane] = 0; this.outH[lane] = 0; this.mark(lane >> 2); }

  // A folded Source's channel `f` (k * 4 + c) emptied on this tick: its
  // Source fires on the next.
  emptied(f) {
    const t = this.tick, k = f >> 2;
    this.emp[f] = t;
    if (this.tracking) { const g = this.srcs[k]; if (!this.gSeen[g]) { this.gSeen[g] = 1; this.gTrack[this.gtLen++] = g; } }
    if (this.fireAt[k] !== t + 1) { this.prevFire[k] = this.fireAt[k]; this.fireAt[k] = t + 1; }
  }

  // --- the closed form ------------------------------------------------------------------

  // Sim.positionOf() at alpha 0, with the run's head and anchor passed in.
  pos(i, k, t, head, anchor) {
    let age = t - this.enter[this.base[i] + (k & this.mask[i])];
    if (age > this.lim[i]) age = this.lim[i];
    const unblocked = age * this.v, packed = anchor - (k - head) * this.d;
    return unblocked < packed ? unblocked : packed;
  }

  // --- the tick ---------------------------------------------------------------------------

  step() {
    const t = this.tick;
    // A script's presses first, then the tap: a press's click belongs to
    // the tick it was made before (Sim.step()'s order).
    if (this.beforeStep) this.beforeStep(this);
    if (this.audio) this.audio.pre(t);

    // Structure: the gates whose channels changed, in row order.
    const n = this.gLen, ask = this.gAsk;
    for (let i = 0; i < n; i++) ask[i] = this.gList[i];
    this.gLen = 0;
    if (n > 1) {
      if (n < 24) {
        for (let i = 1; i < n; i++) {
          const x = ask[i];
          let j = i - 1;
          while (j >= 0 && ask[j] > x) { ask[j + 1] = ask[j]; j--; }
          ask[j + 1] = x;
        }
      } else ask.subarray(0, n).sort();
    }
    for (let i = 0; i < n; i++) this.gDirty[ask[i]] = 0;
    for (let i = 0; i < n; i++) this.ask(ask[i]);

    // Belt: woken by the clock, then every awake run, in any order.
    const bucket = this.wheel[t & this.WM];
    if (bucket.length) {
      for (let i = 0; i < bucket.length; i++) this.wake(bucket[i]);
      bucket.length = 0;
    }
    const al = this.aList, m = this.aLen;
    this.aList = this.aBuf; this.aBuf = al; this.aLen = 0;
    for (let i = 0; i < m; i++) this.awake[al[i]] = 0;
    for (let i = 0; i < m; i++) this.tickRun(al[i], t);

    // Direct hand-offs: every edge of a changed row, all decided, then applied.
    const dn = this.dLen;
    if (dn) {
      const eb = this.eBuf, mark = this.eMark;
      let ne = 0;
      for (let i = 0; i < dn; i++) {
        const g = this.dList[i];
        this.dDirty[g] = 0;
        for (let j = this.eOff[g], end = this.eOff[g + 1]; j < end; j++) {
          const e = this.eIdx[j];
          if (!mark[e]) { mark[e] = 1; eb[ne++] = e; }
        }
      }
      this.dLen = 0;
      let live = 0;
      for (let j = 0; j < ne; j++) {
        const e = eb[j];
        mark[e] = 0;
        const s = this.eSrc[e];
        if (this.outH[s] && !this.inH[this.eDst[e]]) { this.eVal[live] = this.outV[s]; eb[live++] = e; }
      }
      for (let j = 0; j < live; j++) this.setIn(this.eDst[eb[j]], this.eVal[j]);
      for (let j = 0; j < live; j++) this.clearOut(this.eSrc[eb[j]]);
      this.stats.direct += live;
    }
    // The first step's hand-off from every folded Source. Every one of them
    // fired on this step, filling its zones with no emptying before it to
    // tell the tracker: so it is told here.
    if (this.fillPending) {
      this.fillPending = false;
      if (this.tracking) for (const g of this.srcs) if (!this.gSeen[g]) { this.gSeen[g] = 1; this.gTrack[this.gtLen++] = g; }
      const fd = this.foldDirect;
      for (let j = 0; j < fd.length; j += 2) {
        const lane = fd[j], f = fd[j + 1];
        this.inV[lane] = this.konst[this.srcs[f >> 2]]; this.inH[lane] = 1;
        this.mark(lane >> 2);
        this.emptied(f);
      }
    }
    this.tick = t + 1;
    if (this.audio) this.audio.post(t + 1);
  }

  // `n` steps (WasmSim's in one call).
  run(n) { for (let i = 0; i < n; i++) this.step(); }

  // One awake run's tick (Sim.tickSegment()), and whether it may sleep
  // (Sim.tickAwake()).
  tickRun(i, t) {
    const L = this.L[i], v = this.v, d = this.d, a0 = this.anchor[i];
    let a = a0 + v;
    if (a > L) a = L;
    let h = this.head[i];
    const tl = this.tail[i], h0 = h;
    if (h !== tl && this.pos(i, h, t, h, a) === L) {
      const dl = this.dstLane[i];
      if (dl >= 0 && !this.inH[dl]) {
        this.setIn(dl, this.payload[this.base[i] + (h & this.mask[i])]);
        h++;
        this.head[i] = h;
        a = L - d > 0 ? L - d : 0;
        this.stats.popped++;
        this.lastPop[i] = t + 1;
      }
    }
    this.anchor[i] = a;
    let pushed = false;
    if (h === tl || this.pos(i, tl - 1, t, h, a) >= d) {
      const f = this.srcFold[i];
      let val = 0, have = false;
      if (f >= 0) { val = this.constVal[i]; have = true; }
      else {
        const sl = this.srcLane[i];
        if (sl >= 0 && this.outH[sl]) { val = this.outV[sl]; have = true; }
      }
      if (have) {
        const slot = this.base[i] + (tl & this.mask[i]);
        this.enter[slot] = t; this.payload[slot] = val;
        this.tail[i] = tl + 1;
        if (this.truthOn) {
          const tb = val > 0 ? 1 : 0;
          if (tb !== this.runTruth[i]) {
            this.runTruth[i] = tb;
            const A = this.audio;
            if (A && A.truth && A.aIdx[i] >= 0) A.flip(A.aIdx[i], tb);
          }
        }
        this.stats.pushed++;
        if (f >= 0) this.emptied(f);
        else this.clearOut(this.srcLane[i]);
        this.lastPush[i] = t + 1;
        pushed = true;
      }
    }
    if (this.audio && (pushed || h !== h0) && this.audio.aIdx[i] >= 0) {
      const u = this.restStep(i);
      this.audio.event(i, t, u > t + 1 ? u : t + 1);
    }
    if (this.tracking && (pushed || h !== h0 || a !== a0) && !this.rSeen[i]) { this.rSeen[i] = 1; this.rTrack[this.rtLen++] = i; }
    if (pushed || h !== h0 || a < L) { this.wake(i); return; }
    if (h === tl) return;                     // empty: only a push can change it
    // Asleep; when could the closed form alone make it act?
    const n = tl - 1, base = this.base[i], mk = this.mask[i];
    let w = Infinity;
    if (this.pos(i, h, t, h, a) < L) w = this.enter[base + (h & mk)] + this.ceilL[i];
    if (!(this.pos(i, n, t, h, a) >= d) && L - (n - h) * d >= d) {
      const r = this.enter[base + (n & mk)] + this.ceilD;
      if (r < w) w = r;
    }
    if (w !== Infinity) {
      if (w <= t) w = t + 1;
      this.wheel[w & this.WM].push(i);
    }
  }

  // One gate asked (Sim.structurePhase()'s prefilter, then fire()).
  ask(g) {
    const b = g * 4, drains = this.drains[g], nIn = this.nIn[g];
    const inH = this.inH, outH = this.outH;
    if (nIn === 0) {
      let free = false;
      for (let c = 0; c < 4; c++) if ((drains >> c & 1) && !outH[b + c]) { free = true; break; }
      if (!free) return;
      if (this.kind[g] !== K_GEN) return;   // not a shape any machine has
      const k = this.konst[g], nOps = this.nOps[g];
      let produced = false;
      for (let c = 0; c < 4; c++) {
        if (!(drains >> c & 1) || outH[b + c] || c >= nOps || this.ops[g * 16 + c * 4] === this.OP.OP_NONE) continue;
        this.setOut(b + c, k);
        produced = true;
      }
      if (!produced) return;
      if (this.truthOn) this.truth[g] = this.truthOfGen(g, k);
      this.didFire(g);
      return;
    }
    let fed = 0;
    for (let c = 0; c < nIn; c++) if (inH[b + c]) fed++;
    const rule = this.rule[g];
    if (rule === 0 ? fed !== nIn : fed === 0) return;
    for (let c = 0; c < 4; c++) if ((drains >> c & 1) && outH[b + c]) return;
    // inputsReady(): a waiting button or keyboard only once armed.
    const kind = this.kind[g];
    if (kind >= K_BUTTON && this.waits[g]) {
      if (kind === K_KEYBOARD ? !(this.keys.get(this.gRow[g])?.length > 0) : !this.buttonOn(g)) return;
    }
    if (rule === 2) {
      const ctl = this.sel[g * 3];
      if (!inH[b + ctl]) return;
      if (!inH[b + (this.inV[b + ctl] > 0 ? this.sel[g * 3 + 1] : this.sel[g * 3 + 2])]) return;
    }
    // The inputs, and the constant (a button's value while on, else 0; a
    // keyboard's queue head, else 0), taking an event or a key as the poll
    // that answers it.
    const vals = this.vals, has = this.has;
    for (let c = 0; c < 4; c++) {
      if (c < nIn && inH[b + c]) { vals[c] = this.inV[b + c]; has[c] = 1; } else { vals[c] = 0; has[c] = 0; }
    }
    let konst = 0;
    if (kind === K_BUTTON) {
      if (this.buttonOn(g)) {
        konst = this.konst[g];
        if (this.mode[g] === BTN_EVENT) {
          this.buttons.get(this.gRow[g]).ev--;
          this.keysVersion = (this.keysVersion || 0) + 1;
          this.keysChanged = true;
        }
      }
    } else if (kind === K_KEYBOARD) {
      const q = this.keys.get(this.gRow[g]);
      if (q && q.length) {
        konst = q.shift();
        this.keysVersion = (this.keysVersion || 0) + 1;
        this.keysChanged = true;
      }
    }
    const nOps = this.nOps[g], res = this.res, rh = this.resHas;
    for (let c = 0; c < nOps; c++) this.evalOp(g, c, konst);
    if (this.pixel[g] && this.screen) {
      const values = [];
      for (let c = 0; c < nIn; c++) values.push(has[c] ? vals[c] : null);
      this.screen.fire(this.gRow[g], values);
    }
    // Consumed: under a select rule the control and the lane it named, else
    // every fed lane.
    if (rule === 2) {
      const ctl = this.sel[g * 3], pick = vals[ctl] > 0 ? this.sel[g * 3 + 1] : this.sel[g * 3 + 2];
      if (inH[b + ctl]) this.clearIn(b + ctl);
      if (pick !== ctl && inH[b + pick]) this.clearIn(b + pick);
    } else {
      for (let c = 0; c < nIn; c++) if (has[c]) this.clearIn(b + c);
    }
    for (let c = 0; c < nOps; c++) {
      if (!rh[c]) continue;                        // declined: Route's other path
      if (!(drains >> c & 1)) { this.stats.destroyed++; continue; }   // a dangling output is a sink
      this.setOut(b + c, res[c]);
    }
    if (this.truthOn) {
      const tk = this.tKind[g], tc = this.tCh[g];
      this.truth[g] = tk === 1 ? (has[tc] && vals[tc] > 0 ? 1 : 0) : tk === 2 ? (rh[tc] && res[tc] > 0 ? 1 : 0) : 1;
    }
    this.didFire(g);
  }

  didFire(g) {
    const A = this.audio;
    if (A) {
      const gr = A.agroup[g];
      if (gr < 2) A.fires[A.truth && this.truthOn && !this.truth[g] ? gr + 3 : gr] += A.again[g];
    }
    this.stats.fired++;
    this.fired[g] = this.tick + 1;
    this.mark(g);
  }

  truthOfGen(g, k) {
    const tk = this.tKind[g], tc = this.tCh[g];
    return tk === 2 ? (tc < this.nOps[g] && this.ops[g * 16 + tc * 4] !== this.OP.OP_NONE && k > 0 ? 1 : 0) : 1;
  }

  // Sim's evalOps(), for output channel c: into res[c], resHas[c] (0: emit
  // nothing). Every intermediate a double, rounded to float32 only where
  // Sim's are -- at the store.
  evalOp(g, c, konst) {
    const o = g * 16 + c * 4, op = this.ops[o], a0 = this.ops[o + 1], a1 = this.ops[o + 2], a2 = this.ops[o + 3];
    const v = this.vals, O = this.OP, L = this.LIMIT;
    let r = 0, ok = 1;
    switch (op) {
      case O.OP_NONE: ok = 0; break;
      case O.OP_IN: r = v[a0]; break;
      case O.OP_ADD: r = v[a0] + v[a1]; break;
      case O.OP_MAC: r = v[a2] + v[a0] * v[a1]; break;
      case O.OP_RECIP: {
        const x = v[a0];
        r = x === 0 ? (Object.is(x, -0) ? -L : L) : clampValue(1 / x, L);
        break;
      }
      case O.OP_MAX: {
        const x = v[a0], y = v[a1];
        r = x !== x || y !== y ? NaN : clampValue(x > y ? x : y, L);
        break;
      }
      case O.OP_FLOOR: { const x = v[a0]; r = x !== x ? x : Math.floor(clampValue(x, L)); break; }
      case O.OP_SEL: r = v[a0] > 0 ? v[a1] : v[a2]; break;
      case O.OP_GATED: if ((v[a0] > 0) === !!a2) r = v[a1]; else ok = 0; break;
      case O.OP_CONST: r = konst; break;
      default: throw new Error(`unknown opcode ${op}`);
    }
    this.res[c] = r; this.resHas[c] = ok;
  }

  // The first step from which run i's newest item stays where it is, if
  // nothing more is pushed or popped: the step that brings it to its packed
  // place (entry + P / speed) or the anchor back to the end after the last
  // pop (that pop's step + 1 + spacing / speed), whichever is later. Every
  // step before it moves the item (both terms of the closed form grow until
  // they stop). 0 for an empty run. (Sim.restTick() is the afterglow's
  // version, in its stamps' units.)
  restStep(i) {
    const h = this.head[i], n = this.tail[i] - 1;
    if (n < h) return 0;
    const L = this.L[i], v = this.v, d = this.d;
    const P = Math.max(0, L - (n - h) * d);
    const a = this.enter[this.base[i] + (n & this.mask[i])] + Math.ceil(P / v);
    const b = this.lastPop[i] + Math.ceil(Math.min(d, L) / v);
    return a > b ? a : b;
  }

  // --- buttons and keyboards (Sim.press(), Sim.inject()) -----------------------------

  gateAt(row) {
    if (!this.gOfRow) { this.gOfRow = new Map(); this.gRow.forEach((r, i) => this.gOfRow.set(r, i)); }
    const g = this.gOfRow.get(row);
    return g === undefined ? -1 : g;
  }

  buttonOn(g) {
    const b = this.buttons.get(this.gRow[g]);
    if (!b) return false;
    const mode = this.mode[g];
    return mode === BTN_EVENT ? b.ev > 0 : mode === BTN_HOLD ? b.held > 0 : b.on;
  }

  press(row, delta, max = BUTTON_EVENT_MAX) {
    const g = this.gateAt(row);
    if (g < 0 || this.kind[g] !== K_BUTTON || (delta !== 1 && delta !== -1)) return false;
    let b = this.buttons.get(row);
    if (!b) this.buttons.set(row, b = freshButton());
    if (delta > 0) {
      const mode = this.mode[g];
      if (mode === BTN_EVENT) b.ev = Math.min(max, b.ev + 1);
      else if (mode === BTN_TOGGLE) b.on = !b.on;
      b.held++;
      if (this.waits[g]) this.mark(g);
    } else b.held = Math.max(0, b.held - 1);
    this.keysVersion = (this.keysVersion || 0) + 1;
    this.keysChanged = true;
    return true;
  }

  inject(row, code, max = 256) {
    const g = this.gateAt(row);
    if (g < 0 || this.kind[g] !== K_KEYBOARD || !Number.isFinite(code)) return false;
    let q = this.keys.get(row);
    if (!q) this.keys.set(row, q = []);
    if (q.length >= max) return false;
    q.push(Math.fround(code));
    this.keysVersion = (this.keysVersion || 0) + 1;
    this.keysChanged = true;
    this.mark(g);
    return true;
  }

  // What changed since the last call, into simhost.js's Tracker `tr` (whose
  // run and row flags dedupe against anything already there): the runs that
  // moved, with every ring slot pushed into since their last report (at
  // most a ring's worth, oldest first), the rows that changed, and whether
  // a keyboard's or button's state did.
  takeChanges(tr) {
    for (let j = 0; j < this.rtLen; j++) {
      const i = this.rTrack[j], tl = this.tail[i];
      this.rSeen[i] = 0;
      tr.run(i);
      for (let k = Math.max(this.tailSent[i], tl - this.mask[i] - 1); k < tl; k++) tr.push(i, k & this.mask[i]);
      this.tailSent[i] = tl;
    }
    this.rtLen = 0;
    for (let j = 0; j < this.gtLen; j++) { const g = this.gTrack[j]; this.gSeen[g] = 0; tr.row(this.gRow[g]); }
    this.gtLen = 0;
    if (this.keysChanged) { tr.keys = true; this.keysChanged = false; }
  }

  // How many codes keyboard `row` has waiting (Sim.keysWaiting()).
  keysWaiting(row) { return this.keys.get(row)?.length || 0; }

  // --- the state, back into a Sim ----------------------------------------------------

  // Write the whole dynamic state into `sim` -- the Sim this was compiled
  // from, or one rebuilt from the same board the same way (same runs, same
  // gates). Afterwards it reads exactly as if it had ticked itself (but for
  // stats.fired and stats.direct, see the top), and its wake list starts
  // with everything awake the next time it steps.
  writeTo(sim) {
    if (sim.order.length !== this.N || sim.gates.length !== this.G) throw new Error("FastSim.writeTo: not the same board");
    const t = this.tick;
    for (let i = 0; i < this.N; i++) {
      const seg = sim.order[i], b = this.base[i];
      seg.head = this.head[i]; seg.tail = this.tail[i]; seg.anchor = this.anchor[i];
      seg.lastPush = this.lastPush[i]; seg.lastPop = this.lastPop[i];
      seg.truth = this.runTruth[i];
      seg.enter.set(this.enter.subarray(b, b + seg.cap));
      seg.payload.set(this.payload.subarray(b, b + seg.cap));
    }
    const E = sim.board.entities, ST = sim.ST, IV = sim.F_IN_VALUE;
    for (let g = 0; g < this.G; g++) {
      const row = this.gRow[g];
      this.rowState(g, E, row * ST + IV);
      sim.fired[row] = this.firedAt(g);
      sim.truth[row] = this.truthAt(g);
    }
    sim.tick = t;
    Object.assign(sim.stats, this.stats);
    sim.keys = copyKeys(this.keys);
    sim.buttons = copyButtons(this.buttons);
    sim.keysVersion = (sim.keysVersion || 0) + 1;
    sim.version++;
    sim.fc = null;
    // Its wake list is stale: dropped, as a worker's delta drops the
    // mirror's, and rebuilt with everything awake if it is ever stepped
    // itself (Sim.step()). Building one here cost a video a few ms a frame.
    sim.sched = null;
  }

  // Gate g's channel block, as the entity row holds it from F_IN_VALUE:
  // input values, input held, output values, output held, four each --
  // into `out` at `off`. A folded Source's zones are reconstructed: after
  // tick t a zone is empty exactly when it emptied on tick t.
  rowState(g, out, off) {
    const k = this.srcK[g], b = g * 4;
    for (let c = 0; c < 4; c++) {
      out[off + c] = this.inV[b + c]; out[off + 4 + c] = this.inH[b + c];
      if (k < 0) { out[off + 8 + c] = this.outV[b + c]; out[off + 12 + c] = this.outH[b + c]; continue; }
      const held = (this.drains[g] >> c & 1) && this.tick >= 1 && this.emp[k * 4 + c] !== this.tick - 1;
      out[off + 8 + c] = held ? this.konst[g] : 0; out[off + 12 + c] = held ? 1 : 0;
    }
  }

  // Gate g's fire stamp. A folded Source's latest fire may still be to come
  // (a zone emptied on the last tick): then the one before it.
  firedAt(g) {
    const k = this.srcK[g];
    if (k < 0) return this.fired[g];
    const f = this.fireAt[k] <= this.tick - 1 ? this.fireAt[k] : this.prevFire[k];
    return f >= 0 ? f + 1 : NEVER;
  }

  // Gate g's truthiness bit; a folded Source's is its value's, once fired.
  truthAt(g) {
    const k = this.srcK[g];
    if (k < 0 || !this.truthOn || this.firedAt(g) === NEVER) return this.truth[g];
    return this.truthOfGen(g, this.konst[g]);
  }

  // Whether g is a folded Source with a zone empty now -- full again after
  // the next tick, with no event to say so.
  refilling(g) {
    const k = this.srcK[g];
    if (k < 0 || this.tick < 1) return false;
    for (let c = 0; c < 4; c++) if ((this.drains[g] >> c & 1) && this.emp[k * 4 + c] === this.tick - 1) return true;
    return false;
  }

  liveItems() {
    let n = 0;
    for (let i = 0; i < this.N; i++) n += this.tail[i] - this.head[i];
    return n;
  }
}

// sim.js's clampValue(): only a result infinite as float32 clamps.
function clampValue(v, L) {
  const f = Math.fround(v);
  return f === Infinity ? L : f === -Infinity ? -L : v;
}

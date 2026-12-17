// Graph3D slice 2: runs that grow and shrink (see web/graph3d.md, "Slice 2").
// Pure: no DOM, no GPU, so Node tests it.
//
//   resizeRun(sim, seg, L)        change a run's length between ticks, exactly
//   new Rewriter(graph, opts)     windows of ticks -> statistics -> rewrites
//
// The tick stays the game's own. A rewrite writes the FastSim's state back
// into its Sim (writeTo), changes run lengths there, and compiles a fresh
// FastSim -- 2.7 ms on cpu.npz, 6 ms on `test`, 28 ms on GameOfLife_SLOW,
// paid only on a window that rewrites.

// --- resizing a run ---------------------------------------------------------------
//
// An item's position is a closed form over the tick, the min of two terms:
//
//   unblocked = (t - enter_k) * v           where it would be, never blocked
//   packed    = anchor - (k - head) * d     its place packed behind the head
//
// Only the anchor and an age cap (L/v + 1) involve the length, and the cap
// never decides the min (it sits past the end, beyond every packed place).
// So a resize KEEPS every entry tick -- the unblocked term must survive: a
// packed item's unblocked term is usually ahead of its position, "pressed"
// against the anchor, and that is what lets it follow the instant the
// anchor moves and pop on time. The first version re-encoded entry ticks so
// that unblocked equalled position, which reproduced every position exactly
// and still popped a tick late (the exactness test caught it on every save
// within 3 ticks).
//
//   grow   the length only. The anchor is <= the old end < the new end, so
//          every position is unchanged; from here the anchor saturates at
//          the new end instead.
//   shrink the length, and the anchor pulled in to the new end if it was
//          past it. Refused while an item sits past the new end. Positions
//          are unchanged: the head is then free or packed short of the new
//          end, and every item behind it is at least d behind.
//
// The change is at the HEAD end (the destination): positions count from the
// tail, so in 3D a bead is appended or dropped next to the destination port
// and no bead moves.

export function itemPositions(sim, seg) {
  const out = [];
  for (let k = seg.head; k < seg.tail; k++) out.push(sim.positionOf(seg, k, sim.tick, 0));
  return out;
}

// Whether `seg` can become `L` long now.
export function canResize(sim, seg, L) {
  if (!(L >= 1) || L !== Math.floor(L)) return false;
  if (seg.head === seg.tail) return true;
  return sim.positionOf(seg, seg.head, sim.tick, 0) <= L * sim.UNIT;
}

export function resizeRun(sim, seg, L) {
  if (!canResize(sim, seg, L)) return false;
  // The ring must hold the most items the run can: the sim sizes it from
  // the length (makeSegment()), so grow it the same way, keeping k % cap.
  let cap = seg.cap;
  const need = Math.max(sim.T.sim.MIN_RING_CAP, L + 1);
  if (cap < need) {
    while (cap < need) cap *= 2;
    const enter = new Float64Array(cap), payload = new Float32Array(cap);
    for (let k = seg.head; k < seg.tail; k++) { enter[k % cap] = seg.enter[k % seg.cap]; payload[k % cap] = seg.payload[k % seg.cap]; }
    seg.cap = cap; seg.enter = enter; seg.payload = payload;
  }
  // Pulling the anchor in is equivalent rather than load-bearing: the
  // tick clamps it to the end before anything reads it (tickSegment()), and
  // so does positionOf() at alpha. Mutation-tested: dropping it changes no
  // tick. Kept so the stored state is the canonical one.
  seg.anchor = Math.min(seg.anchor, L * sim.UNIT);
  seg.length = L;
  sim.version++;
  // The Sim's wake list timed this run's next wake from the old length, so
  // drop it: the next step() rebuilds it with everything awake. (A FastSim
  // compiled afterwards starts awake anyway.)
  sim.sched = null;
  return true;
}

// --- resizing in place, on the fast tick -------------------------------------------
//
// resizeRun() changes a Sim's run, and the FastSim then has to be written
// back and recompiled: 7 ms a rewrite on cpu5_3, whatever its size. This is
// the same change made to the FastSim's own arrays -- the length, the two
// numbers derived from it (the age cap `lim` and `ceilL`, a timed wake's
// horizon), the anchor pulled in -- and a wake, so the run is ticked and
// re-schedules itself from the new length. O(1). A stale timed wake from
// the old length only wakes it early, which is always safe.
//
// It needs the run's ring to hold the new length's items already, as
// presizeRings() arranges for every rewritable run before the FastSim is
// compiled: the ring's size is the FastSim's modulus, and growing it in
// place would move every item. The Sim's own length follows, so a later
// writeTo() and recompile (a Reset, audio's eligibility) agree.
// tests/graph3d_rewrite.test.mjs holds it to resizeRun() plus a recompile,
// tick for tick.

export function canResizeFast(f, i, L) {
  if (!(L >= 1) || L !== Math.floor(L) || f.mask[i] + 1 < L + 1) return false;
  if (f.head[i] === f.tail[i]) return true;
  return f.pos(i, f.head[i], f.tick, f.head[i], f.anchor[i]) <= L * f.sim.UNIT;
}

export function resizeFast(f, i, L) {
  if (!canResizeFast(f, i, L)) return false;
  const Lu = L * f.sim.UNIT;
  f.L[i] = Lu;
  f.lim[i] = Lu / f.v + 1;
  f.ceilL[i] = Math.ceil(Lu / f.v);
  f.anchor[i] = Math.min(f.anchor[i], Lu);
  // The timed-wake wheel must reach the longest run's horizon.
  if (f.ceilL[i] + 2 > f.WM + 1) {
    let W = f.WM + 1;
    while (W < f.ceilL[i] + 2) W *= 2;
    f.wheel = Array.from({ length: W }, () => []);
    f.WM = W - 1;
    f.wakeAll();
  }
  f.wake(i);
  f.sim.order[i].length = L;
  return true;
}

// Every rewritable run's ring sized for its reservation (`capOf(run)`
// beads), before a FastSim is compiled from the Sim -- so resizeFast()
// never needs a bigger one. A ring's size is only a modulus to the closed
// form; the items keep their k % cap places.
export function presizeRings(sim, capOf) {
  let grown = 0;
  sim.order.forEach((seg, i) => {
    const want = capOf(i);
    if (!(want > 0)) return;
    const need = Math.max(sim.T.sim.MIN_RING_CAP, want + 1);
    if (seg.cap >= need) return;
    let cap = seg.cap;
    while (cap < need) cap *= 2;
    const enter = new Float64Array(cap), payload = new Float32Array(cap);
    for (let k = seg.head; k < seg.tail; k++) { enter[k % cap] = seg.enter[k % seg.cap]; payload[k % cap] = seg.payload[k % seg.cap]; }
    seg.cap = cap; seg.enter = enter; seg.payload = payload;
    grown++;
  });
  return grown;
}

// Whether a run has room for another item now (Sim.hasRoom over a FastSim).
function roomIn(f, i) {
  if (f.head[i] === f.tail[i]) return true;
  return f.pos(i, f.tail[i] - 1, f.tick, f.head[i], f.anchor[i]) >= f.d;
}

// --- windows, deadlock and the rules ------------------------------------------------

export const REWRITE_DEFAULTS = {
  // --- on the tick: Parks ------------------------------------------------------
  windowTicks: 2000,   // ticks per window
  parks: true,         // grow the smallest full run of an artificial deadlock
  growStep: 1,         // beads a Parks grow adds (at least)
  growFrac: 0.25,      // ...or this fraction of the run, if more
  // --- on the physics: tension, ticking or paused ------------------------------
  // A run's tension is its noodle's stretch, (length / rest length) - 1,
  // read back from the physics (tension.js, setTension()). It measures the
  // pull, not the slack: a slack noodle reads about 0 however much spare
  // length it has. Above tensionHigh a run grows a tile; below tensionLow it
  // shrinks one; between, it holds.
  tension: false,
  tensionLow: 0.05,
  tensionHigh: 0.3,
  rate: 20,            // tension rewrites a second (the whole board), from a queue in random order
  // Tension readings a second (main.js; measured on the GPU). A run changes
  // at most once a reading, and only on a reading taken after its last
  // splice ended: with splice time s, a run changes at most about once
  // every s + 1/reads seconds.
  reads: 10,
  // A shrink must leave room for the items the run holds now plus `spare`
  // more -- a run full of seeds never shrinks, ticked or not -- and, while
  // the tick runs, may not leave it fuller than maxFill (the most it held
  // in this window or the last, over the new capacity). 1: off.
  spare: 1,
  maxFill: 0.7,
  minL: 1,
  maxL: 512,
  seed: 1,             // the queue's random order
};

// A run's rewrite status (Rewriter.status()), for the debug colours:
//   none      not rewritable (dangling, a ring), or no reading yet
//   hold      between the set points
//   shrink    slack, and may shrink: waiting its turn in the queue
//   grow      taut, and may grow: waiting its turn
//   parks     slack, at the floor a Parks grow set
//   tokens    slack, but what it holds forbids a shrink (keep spare, max
//             fill while ticking, or an item past the new end)
//   min       slack, at the shortest a run may be (minL)
//   capped    taut, at its reservation: cannot grow
//   splicing  changing length now
export const RW_STATUS = { none: 0, hold: 1, shrink: 2, grow: 3, parks: 4, tokens: 5, min: 6, capped: 7, splicing: 8 };

// The rewriter. Parks' rule watches a FastSim over windows of ticks
// (observe()); the tension rules read the physics, whenever it is read
// back (setTension()), and leave a queue at `rate` (drain()) -- so they work
// with the tick paused. It holds no reference to the engine between calls:
// main.js hands it the live one each frame, since a rewrite replaces it.
//
// A run being spliced (main.js: its noodle easing to a new length) is left
// alone until it settles, and judged again only on a reading taken after
// that: busy(run) and settled(run, time).
export class Rewriter {
  constructor(graph, opts = {}) {
    this.graph = graph;
    this.o = { ...REWRITE_DEFAULTS, ...opts };
    const N = graph.runChain.length;
    this.peak = new Int32Array(N);       // most items held, this window
    this.lastPeak = new Int32Array(N);   // ...and the window before
    this.floor = new Int32Array(N);      // never shrink below: set for every full run of a deadlock
    this.tense = null;                   // the physics' stretch per run (setTension()), or null
    this.tenseAt = -Infinity;            // when it was read (the caller's clock)
    this.fresh = false;                  // a reading not yet turned into a queue
    this.changedAt = new Float64Array(N);   // when a run last settled; Infinity while it is spliced
    this.start = null;                   // the tick this window began
    this.queue = [];                     // runs waiting to grow or shrink (drain())
    this.queued = new Uint8Array(N);
    this.rnd = (this.o.seed >>> 0) || 1;
    this.stats = { windows: 0, deadlocks: 0, artificial: 0, stuckDirect: 0, grown: 0, tenseGrown: 0, shrunk: 0, refused: 0, dropped: 0 };
    this.last = null;                    // the last window's findings, for the panel and tests
    this.tenseStats = null;              // the last reading's spread, for the panel
  }

  // Per frame, after its ticks: the peaks, and Parks when a window closes.
  // Returns the rewrites to make ([{ run, L, why }]), usually none.
  observe(f) {
    if (this.start === null) this.start = f.tick;
    for (let i = 0; i < f.N; i++) {
      const n = f.tail[i] - f.head[i];
      if (n > this.peak[i]) this.peak[i] = n;
    }
    if (f.tick - this.start < this.o.windowTicks) return [];
    const out = this.close(f);
    this.start = f.tick;
    this.lastPeak.set(this.peak);
    for (let i = 0; i < f.N; i++) this.peak[i] = f.tail[i] - f.head[i];
    return out;
  }

  // The physics' stretch per run (tension.js), read at `at` on the caller's
  // clock -- compared with settled() times, so a run is judged only on a
  // reading taken after its last splice ended.
  setTension(t, at = 0) {
    this.tense = t; this.tenseAt = at; this.fresh = true;
    // The spread over the runs that could be rewritten, for the readout.
    const v = [];
    for (let i = 0; i < t.length; i++) if (this.joined(i)) v.push(t[i]);
    v.sort((a, b) => a - b);
    const q = (x) => v.length ? v[Math.min(v.length - 1, Math.floor(x * v.length))] : 0;
    this.tenseStats = { n: v.length, p10: q(0.1), p50: q(0.5), p90: q(0.9),
      below: v.filter(x => x < this.o.tensionLow).length, above: v.filter(x => x > this.o.tensionHigh).length };
  }

  // A run joining two gates, whose chain may change length: the only kind
  // the tension rules touch (a dangling run has no pull to measure).
  joined(i) {
    const c = this.graph.chains[this.graph.runChain[i]];
    return !!c && c.rewritable;
  }

  // The splice bookkeeping (main.js): a run being spliced is left alone, and
  // after it settles, judged on a reading taken later.
  busy(i) { this.changedAt[i] = Infinity; this.unqueue(i); }
  settled(i, at) { this.changedAt[i] = at; }

  // Parks, at a window's close.
  close(f) {
    const o = this.o, out = [], L = (i) => f.L[i] / f.sim.UNIT;
    const growTo = (i) => Math.min(this.capOf(i), L(i) + Math.max(o.growStep, Math.round(L(i) * o.growFrac)));
    this.stats.windows++;
    const grown = new Set();
    // --- Parks: an artificial deadlock grows its smallest full run ------------
    const dl = findDeadlocks(f, this.start);
    this.last = dl;
    for (const d of dl) {
      this.stats.deadlocks++;
      if (!d.full.length) { this.stats.stuckDirect++; continue; }
      this.stats.artificial++;
      // EVERY full run of the deadlock keeps at least its length from now
      // on, not just the one grown. Flooring only the grown run let a shrink
      // take the others back the moment flow resumed, recreating the very
      // deadlock: on cpu5_3 two runs ratcheted, one gaining a bead and the
      // other losing one per cycle, until the growing one ran out of slots.
      for (const i of d.full) this.floor[i] = Math.max(this.floor[i], L(i));
      if (!o.parks) continue;
      // The smallest full run that CAN grow. Giving up when the smallest is
      // at its reservation left that cpu5_3 deadlock in place for good, with
      // the other full run free to grow.
      const order = [...d.full].sort((a, b) => L(a) - L(b) || a - b);
      let done = false;
      for (const i of order) {
        const to = growTo(i);
        if (to <= L(i) || grown.has(i)) continue;
        grown.add(i);
        out.push({ run: i, L: to, why: "parks" });
        this.floor[i] = Math.max(this.floor[i], to);
        this.stats.grown++;
        done = true;
        break;
      }
      if (!done) this.stats.refused++;
    }
    return out;
  }

  // The most beads run i may have: its chain's reservation, and maxL.
  capOf(i) { return Math.min(this.o.maxL, this.o.capOf ? this.o.capOf(i) : Infinity); }

  // What the tension rules want of run i now: +1 grow, -1 shrink, 0 hold.
  // Only on a reading taken after the run last settled.
  want(i) {
    const o = this.o;
    if (!this.tense || !this.joined(i) || !(this.changedAt[i] < this.tenseAt)) return 0;
    const t = this.tense[i];
    return t > o.tensionHigh ? 1 : t < o.tensionLow ? -1 : 0;
  }

  // Why run i may not lose a tile now, or null if it may. `playing`: the
  // tick is running, so maxFill applies too.
  shrinkRefusal(f, i, playing = false) {
    const o = this.o, U = f.sim.UNIT, to = f.L[i] / U - 1;
    // Never below minL, or Parks' floor.
    if (to < o.minL) return "min";
    if (to < this.floor[i]) return "parks";
    // Room for what it holds now, and `spare` more: a run full of seeds stays.
    const held = f.tail[i] - f.head[i], room = Math.floor(to * U / f.d) + 1;
    if (room < held + Math.max(0, o.spare)) return "full";
    // Ticking: not fuller than maxFill at its busiest lately.
    if (playing && o.maxFill < 1 && Math.max(held, this.peak[i], this.lastPeak[i]) > o.maxFill * room) return "fill";
    // No item past the new end (resizeRun() and resizeFast() refuse it).
    if (held && f.pos(i, f.head[i], f.tick, f.head[i], f.anchor[i]) > to * U) return "head";
    return null;
  }
  mayShrink(f, i, playing = false) { return this.shrinkRefusal(f, i, playing) === null; }

  // What the rules make of run i now, for the rewrite debug colours
  // (RW_STATUS): from the latest reading, whatever its age, and whether or
  // not the rules are on -- so a board can be looked at before they are.
  status(f, i, playing = false) {
    if (!this.joined(i)) return RW_STATUS.none;
    if (this.changedAt[i] === Infinity) return RW_STATUS.splicing;
    if (!this.tense) return RW_STATUS.none;
    const t = this.tense[i], o = this.o;
    if (t > o.tensionHigh) return this.mayGrow(f, i) ? RW_STATUS.grow : RW_STATUS.capped;
    if (t >= o.tensionLow) return RW_STATUS.hold;
    const why = this.shrinkRefusal(f, i, playing);
    return why === null ? RW_STATUS.shrink : why === "parks" ? RW_STATUS.parks : why === "min" ? RW_STATUS.min : RW_STATUS.tokens;
  }

  mayGrow(f, i) { return f.L[i] / f.sim.UNIT + 1 <= this.capOf(i); }

  unqueue(i) {
    if (!this.queued[i]) return;
    this.queued[i] = 0;
    const k = this.queue.indexOf(i);
    this.queue[k] = this.queue[this.queue.length - 1]; this.queue.pop();
  }

  // Up to n tension rewrites ([{ run, L, why }]), in random order, from
  // the runs the latest reading wants changed. A queued run asked again
  // that no longer may (mayShrink(), mayGrow(), want()) leaves the queue --
  // the next reading puts it back if it still qualifies -- except one whose
  // head is only passing the new end, which stays for a later drain.
  drain(f, n, { playing = false } = {}) {
    const out = [];
    if (!this.o.tension) {
      if (this.queue.length) { for (const i of this.queue) this.queued[i] = 0; this.queue.length = 0; }
      return out;
    }
    if (this.fresh) {
      this.fresh = false;
      for (const i of this.queue) this.queued[i] = 0;
      this.queue.length = 0;
      for (let i = 0; i < f.N; i++) if (this.want(i)) { this.queued[i] = 1; this.queue.push(i); }
    }
    let tries = this.queue.length;
    while (out.length < n && this.queue.length && tries-- > 0) {
      this.rnd = (Math.imul(this.rnd, 1664525) + 1013904223) >>> 0;
      const k = Math.floor((this.rnd / 2 ** 32) * this.queue.length), i = this.queue[k];
      const take = () => { this.queue[k] = this.queue[this.queue.length - 1]; this.queue.pop(); this.queued[i] = 0; };
      const w = this.want(i), L = f.L[i] / f.sim.UNIT;
      if (w > 0 && this.mayGrow(f, i)) {
        take();
        out.push({ run: i, L: L + 1, why: "taut" });
        this.stats.tenseGrown++;
        continue;
      }
      const why = w < 0 ? this.shrinkRefusal(f, i, playing) : "hold";
      if (why === null) {
        take();
        out.push({ run: i, L: L - 1, why: "slack" });
        this.stats.shrunk++;
        continue;
      }
      // Only the head passing the new end: try again later.
      if (why === "head") continue;
      take();
      this.stats.dropped++;
    }
    return out;
  }
}

// Local deadlock detection over a window (Geilen & Basten's refinement of
// Parks: a deadlock among some processes, while the rest run on). A gate is
// STUCK if it did not fire since `since`. A stuck gate WAITS FOR:
//   - blocked on an output: the gate that must take it -- across a full
//     run (the run's consumer; that edge is "full"), or a direct hand-off
//     (the gate whose lane is held);
//   - starved on an input: the gate that must feed it -- across an empty
//     run, or a direct hand-off.
// Every edge points at the gate whose progress this one needs. A cycle of
// stuck gates is deadlocked: each needs the next to move first. It is
// ARTIFICIAL -- more buffering would break it -- if some edge on it waits on
// a full run; Parks grows the smallest such run. A cycle of direct
// hand-offs only cannot be grown (a hand-off has no length in slice 2).
// Waits that no gate can satisfy end the walk: an input with no feeder, a
// dangling output, a button or keyboard waiting on the player.
//
// Returns [{ gates: [g...], full: [run...] }] per deadlocked set (a strongly
// connected component with a cycle), the full runs being those on edges
// inside it.
export function findDeadlocks(f, since) {
  const G = f.G;
  const stuck = new Uint8Array(G);
  for (let g = 0; g < G; g++) stuck[g] = f.folded[g] ? 0 : (f.firedAt(g) < since ? 1 : 0);
  // Lane -> its direct hand-off's other end (-1: none).
  const eOut = new Map(), eIn = new Map();
  for (let e = 0; e < f.eSrc.length; e++) { eOut.set(f.eSrc[e], f.eDst[e]); eIn.set(f.eDst[e], f.eSrc[e]); }
  const held = (lane) => f.inH[lane] || f.laneFold[lane] >= 0;
  // Adjacency: per stuck gate, [target gate, run or -1, full?].
  const adj = Array.from({ length: G }, () => []);
  const feederOf = (g, lane) => {
    const i = f.runIn[lane];
    if (i >= 0) {
      if (f.head[i] !== f.tail[i]) return;            // items still to arrive: not stuck on it
      if (f.srcLane[i] >= 0) adj[g].push([f.srcLane[i] >> 2, i, false]);
      return;
    }
    if (eIn.has(lane)) adj[g].push([eIn.get(lane) >> 2, -1, false]);
  };
  for (let g = 0; g < G; g++) {
    if (!stuck[g]) continue;
    const b = g * 4, drains = f.drains[g], nIn = f.nIn[g];
    // Blocked: an output with somewhere to go, holding a result.
    let blocked = false;
    for (let c = 0; c < 4; c++) {
      if (!(drains >> c & 1) || !f.outH[b + c]) continue;
      blocked = true;
      const i = f.runOut[b + c];
      if (i >= 0) {
        if (!roomIn(f, i)) { if (f.dstLane[i] >= 0) adj[g].push([f.dstLane[i] >> 2, i, true]); }
        continue;
      }
      if (eOut.has(b + c)) adj[g].push([eOut.get(b + c) >> 2, -1, false]);
    }
    if (blocked || nIn === 0) continue;
    // Starved: what its rule still needs.
    const rule = f.rule[g];
    if (rule === 0) {
      for (let c = 0; c < nIn; c++) if (!held(b + c)) feederOf(g, b + c);
    } else if (rule === 2) {
      const ctl = f.sel[g * 3];
      if (!held(b + ctl)) feederOf(g, b + ctl);
      else { const want = f.inV[b + ctl] > 0 ? f.sel[g * 3 + 1] : f.sel[g * 3 + 2]; if (!held(b + want)) feederOf(g, b + want); }
    } else {
      // Any lane will do: it is waiting on a single gate only if a single
      // lane has a feeder at all.
      const lanes = [];
      for (let c = 0; c < nIn; c++) if (f.runIn[b + c] >= 0 || eIn.has(b + c)) lanes.push(b + c);
      if (lanes.length === 1) feederOf(g, lanes[0]);
    }
  }
  // Tarjan's strongly connected components, iterative, over stuck gates.
  const index = new Int32Array(G).fill(-1), low = new Int32Array(G), on = new Uint8Array(G);
  const stack = [], out = [];
  let next = 0;
  for (let s = 0; s < G; s++) {
    if (!stuck[s] || index[s] >= 0) continue;
    const work = [[s, 0]];
    index[s] = low[s] = next++; stack.push(s); on[s] = 1;
    while (work.length) {
      const top = work[work.length - 1], [v] = top;
      if (top[1] < adj[v].length) {
        const [w] = adj[v][top[1]++];
        if (!stuck[w]) continue;
        if (index[w] < 0) { index[w] = low[w] = next++; stack.push(w); on[w] = 1; work.push([w, 0]); }
        else if (on[w]) low[v] = Math.min(low[v], index[w]);
        continue;
      }
      work.pop();
      if (work.length) { const u = work[work.length - 1][0]; low[u] = Math.min(low[u], low[v]); }
      if (low[v] !== index[v]) continue;
      const comp = [];
      let w;
      do { w = stack.pop(); on[w] = 0; comp.push(w); } while (w !== v);
      const inC = new Set(comp);
      const cyclic = comp.length > 1 || adj[v].some(([t]) => t === v);
      if (!cyclic) continue;
      const full = [];
      for (const g of comp) for (const [t, i, isFull] of adj[g]) if (inC.has(t) && isFull) full.push(i);
      out.push({ gates: comp.sort((a, b) => a - b), full: [...new Set(full)] });
    }
  }
  return out;
}

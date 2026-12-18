// The fast tick in WebAssembly: FastSim (fastsim.js) with its step() run by
// fastsim.wasm, built from wasm/fastsim.c by tools/build_wasm.sh.
//
// A WasmSim IS a FastSim. It compiles the same way, in JS, and then moves
// every array the step touches into the module's memory, keeping each one
// as a typed-array view there -- so everything off the hot path, which reads
// and writes those arrays (writeTo(), the worker's deltas, the fold's
// reconstruction, presses, keys, a ChunkTap's start), is FastSim's own JS
// and needed no port. The counters the two sides share (the wake list's
// lengths, the tick, the stats, the flags) live in a small header in the
// same memory, behind accessors.
//
// The step itself is C: gates, timed wakes, runs, hand-offs, the fold. A
// button, a keyboard or a Pixel is asked in JS (`ask_js`), and the audio
// tap hears its events through imports. The same tick, tick for tick:
// tests/wasmsim.test.mjs holds it to Sim, as fastsim.test.mjs holds FastSim.
//
// The module is compiled once (loadWasm()) and instantiated per WasmSim.
// Main-thread instantiation must be async (a browser refuses a large sync
// one there): WasmSim.create(); the worker and Node may use createSync().

import { FastSim } from "./fastsim.js";

let compiled = null;        // a WebAssembly.Module, once loaded
let loading = null;

// Compile the module: from `bytes` if given (Node), else fetched beside this
// file. Resolves to the module, or null if this browser cannot (callers then
// keep the JS FastSim). Once is enough.
export function loadWasm(bytes = null) {
  if (compiled) return Promise.resolve(compiled);
  if (!loading) {
    loading = (async () => {
      try {
        if (typeof WebAssembly === "undefined") return null;
        const src = bytes ?? await (await fetch(new URL("./fastsim.wasm", import.meta.url))).arrayBuffer();
        compiled = await WebAssembly.compile(src);
        return compiled;
      } catch (e) {
        console.warn?.("fastsim.wasm not loaded:", e?.message || e);
        return null;
      }
    })();
  }
  return loading;
}

// The module, if loaded (null until loadWasm() has resolved).
export const wasmModule = () => compiled;

// Hand over a module compiled elsewhere (the worker gets it in a message).
export function setWasmModule(m) { compiled = m; }

// The opcodes the C has as constants (wasm/fastsim.c): a types.json that
// numbers them otherwise is refused, and the JS FastSim ticks instead.
const C_OPS = { OP_NONE: 0, OP_IN: 1, OP_ADD: 2, OP_MAC: 3, OP_RECIP: 4, OP_MAX: 5, OP_FLOOR: 6, OP_SEL: 7, OP_GATED: 8, OP_CONST: 9 };

export function checkOps(T) {
  for (const [k, v] of Object.entries(C_OPS)) {
    if (T.sim.OPS[k] !== v) throw new Error(`fastsim.c: opcode ${k} is ${T.sim.OPS[k]}, the C has ${v}`);
  }
}

// The header: wasm/fastsim.c's H_* (i32) and HD_* (f64) indices.
const H_FIELDS = ["gLen", "dLen", "aLen", "gtLen", "rtLen"];
const H_TRACKING = 5, H_TRUTHON = 6, H_AUDIO = 7, H_FILL = 8, H_N = 9;
const HD_TICK = 0, STAT_FIELDS = ["fired", "pushed", "popped", "direct", "destroyed"], HD_N = 6;

// The arrays, in the order init() reads them (after the header, the
// scalars and the counts): name and type.
const F64 = ["konst", "anchor", "lim", "lastPush", "lastPop", "enter", "emp", "fireAt", "prevFire"];
const I32 = ["ops", "fired", "L", "head", "tail", "ceilL", "base", "mask", "srcLane", "dstLane", "srcFold",
             "runOut", "runIn", "laneFold", "srcs", "foldDirect", "eSrc", "eDst", "eOff", "eIdx", "eBuf",
             "gList", "gAsk", "dList", "aList", "aBuf", "rTrack", "gTrack", "wHead", "wTail", "wNext", "wItem"];
const F32 = ["inV", "outV", "payload", "constVal", "eVal"];
const U8A = ["nIn", "nOps", "rule", "kind", "drains", "pixel", "tKind", "tCh", "truth", "folded"];
const I8 = ["sel"];
const U8B = ["inH", "outH", "runTruth", "eMark", "gDirty", "dDirty", "awake", "rSeen", "gSeen"];
// The same list for simbundle.js: [type, name, the wheel's own].
const OWN = new Set(["wHead", "wTail", "wNext", "wItem"]);
export const INIT_ARRAYS = [["f8", F64], ["i4", I32], ["f4", F32], ["u1", U8A], ["i1", I8], ["u1", U8B]]
  .flatMap(([type, names]) => names.map((name) => [type, name, OWN.has(name)]));
const INIT_SLOTS = 3 + 7 + F64.length + I32.length + F32.length + U8A.length + I8.length + U8B.length + 2;
// wasm/fastsim.c's packed read-only records (GS, RS), filled by init().
const GS_BYTES = 32, RS_BYTES = 40;

// The fields both sides touch, as accessors on the PROTOTYPE: until attach()
// they are plain fields (FastSim's constructor assigns them, and an
// inherited setter takes the assignment), after it they read the header.
// Per-instance accessors were the first version, and they cost every step
// ~0.4 us: an object given its own accessors by defineProperty drops to V8's
// slow dictionary mode, every property read on it included.
function headerField(proto, k, get, set) {
  Object.defineProperty(proto, k, {
    get() { return this.H ? get(this) : this["_" + k]; },
    set(v) { if (this.H) set(this, v); else this["_" + k] = v; },
    configurable: true,
  });
}

export class WasmSim extends FastSim {
  // A FastSim of `sim`, then moved into the module: async, for the main
  // thread. Rejects if the module is not loaded or refuses the board.
  static async create(sim, opts = {}) {
    const m = opts.module ?? compiled;
    if (!m) throw new Error("fastsim.wasm is not loaded");
    const w = new WasmSim(sim, opts);
    w.attach(await WebAssembly.instantiate(m, w.imports()));
    return w;
  }

  // The same, synchronously: a worker or Node.
  static createSync(sim, opts = {}) {
    const m = opts.module ?? compiled;
    if (!m) throw new Error("fastsim.wasm is not loaded");
    const w = new WasmSim(sim, opts);
    w.attach(new WebAssembly.Instance(m, w.imports()));
    return w;
  }

  constructor(sim, opts = {}) {
    super(sim, opts);
    checkOps(sim.T);
    this.memory = new WebAssembly.Memory({ initial: 2 });
    this.ex = null;
  }

  imports() {
    return {
      env: {
        memory: this.memory,
        ask_js: (g) => this.ask(g),
        audio_event: (i, t, u) => { const A = this.audio; if (A.aIdx[i] >= 0) A.event(i, t, u); },
        audio_fire: (g) => {
          const A = this.audio, gr = A.agroup[g];
          if (gr < 2) A.fires[A.truth && this.truthOn && !this.truth[g] ? gr + 3 : gr] += A.again[g];
        },
        audio_flip: (i, tb) => { const A = this.audio; if (A.truth && A.aIdx[i] >= 0) A.flip(A.aIdx[i], tb); },
      },
    };
  }

  // Move every array into the instance's memory, the counters into its
  // header, and hand the layout to init().
  attach(instance) {
    const ex = instance.exports;
    const W = this.WM + 1, POOL = 4 * this.N + 4096;
    this.foldDirect = Int32Array.from(this.foldDirect);
    const own = {
      wHead: new Int32Array(W), wTail: new Int32Array(W), wNext: new Int32Array(POOL), wItem: new Int32Array(POOL),
    };
    const src = (name) => own[name] ?? this[name];
    // Lay out: the header, the scalars, the init block, then every array.
    let off = (ex.__heap_base.value + 7) & ~7;
    const at = (bytes) => { const o = off; off = (off + bytes + 7) & ~7; return o; };
    const hI = at(4 * H_N), hD = at(8 * HD_N), sc = at(8 * 4), pInit = at(4 * INIT_SLOTS);
    const plan = [];
    for (const [names, T] of [[F64, Float64Array], [I32, Int32Array], [F32, Float32Array], [U8A, Uint8Array], [I8, Int8Array], [U8B, Uint8Array]]) {
      for (const name of names) {
        const a = src(name);
        plan.push({ name, T, len: Math.max(1, a.length), o: at(Math.max(1, a.length) * T.BYTES_PER_ELEMENT), a });
      }
    }
    const gsAt = at(this.G * GS_BYTES), rsAt = at(Math.max(1, this.N) * RS_BYTES);
    const need = Math.ceil(off / 65536);
    const have = this.memory.buffer.byteLength / 65536;
    if (need > have) this.memory.grow(need - have);
    const buf = this.memory.buffer;
    // The arrays, copied in and replaced by their views.
    for (const { name, T, len, o, a } of plan) {
      const v = new T(buf, o, len);
      v.set(a.subarray ? a.subarray(0, len) : a);
      this[name] = a.length ? v : v.subarray(0, 0);
      if (!a.length) this[`${name}$`] = v;   // a zero-length array still needs an address
    }
    // The header: the counters move in, and the prototype's accessors
    // (below) read them from here on.
    const H = new Int32Array(buf, hI, H_N), HD = new Float64Array(buf, hD, HD_N);
    H_FIELDS.forEach((k, i) => { H[i] = this["_" + k] | 0; });
    H[H_TRACKING] = this._tracking ? 1 : 0; H[H_TRUTHON] = this._truthOn ? 1 : 0;
    H[H_FILL] = this._fillPending ? 1 : 0; H[H_AUDIO] = this._audio ? 1 : 0;
    HD[HD_TICK] = this._tick;
    const stats = {};
    STAT_FIELDS.forEach((k, i) => {
      HD[1 + i] = this._stats[k];
      Object.defineProperty(stats, k, { get: () => HD[1 + i], set: (v) => { HD[1 + i] = v; }, enumerable: true });
    });
    this._stats = stats;
    this.H = H; this.HD = HD;
    new Float64Array(buf, sc, 4).set([this.v, this.d, this.ceilD, this.LIMIT]);
    // The init block: header, scalars, counts, then each array's address.
    const P = new Int32Array(buf, pInit, INIT_SLOTS);
    const counts = [this.G, this.N, this.srcs.length, this.eSrc.length, this.foldDirect.length, this.WM, POOL];
    P.set([hI, hD, sc, ...counts, ...plan.map(p => p.o), gsAt, rsAt]);
    const read = ex.init(pInit);
    if (read !== INIT_SLOTS) throw new Error(`WasmSim: init read ${read} slots of ${INIT_SLOTS}`);
    ex.wheel_clear();
    this.ex = ex;
    // The JS wheel is the C's now; nothing JS should touch it.
    this.wheel = null;
  }

  wakeAll() {
    if (!this.ex) { super.wakeAll(); return; }
    this.gLen = 0; this.dLen = 0; this.aLen = 0;
    for (let i = 0; i < this.G; i++) {
      this.gDirty[i] = 0; this.dDirty[i] = 0;
      if (this.folded[i]) continue;
      this.gDirty[i] = 1; this.gList[this.gLen++] = i;
      this.dDirty[i] = 1; this.dList[this.dLen++] = i;
    }
    for (let i = 0; i < this.N; i++) { this.awake[i] = 1; this.aList[this.aLen++] = i; }
    this.ex.wheel_clear();
  }

  step() {
    if (!this.ex) { super.step(); return; }
    if (this.beforeStep) this.beforeStep(this);
    const A = this._audio, HD = this.HD;
    if (A) A.pre(HD[HD_TICK]);
    this.ex.step();
    if (A) A.post(HD[HD_TICK]);
  }

  // `n` steps; in one call across the boundary when nothing needs a word
  // between them (no script, no audio tap).
  run(n) {
    if (!this.ex || this.beforeStep || this._audio) { for (let i = 0; i < n; i++) this.step(); return; }
    this.ex.run(n);
  }
}

H_FIELDS.forEach((k, i) => headerField(WasmSim.prototype, k, (o) => o.H[i], (o, v) => { o.H[i] = v; }));
headerField(WasmSim.prototype, "tracking", (o) => !!o.H[H_TRACKING], (o, v) => { o.H[H_TRACKING] = v ? 1 : 0; });
headerField(WasmSim.prototype, "truthOn", (o) => !!o.H[H_TRUTHON], (o, v) => { o.H[H_TRUTHON] = v ? 1 : 0; });
headerField(WasmSim.prototype, "fillPending", (o) => !!o.H[H_FILL], (o, v) => { o.H[H_FILL] = v ? 1 : 0; });
headerField(WasmSim.prototype, "tick", (o) => o.HD[HD_TICK], (o, v) => { o.HD[HD_TICK] = v; });
// Not the header: the stats object is replaced at attach (its fields read
// the header), and the audio tap is a JS object whose presence the C asks.
Object.defineProperty(WasmSim.prototype, "stats", {
  get() { return this._stats; }, set(v) { this._stats = v; }, configurable: true,
});
Object.defineProperty(WasmSim.prototype, "audio", {
  get() { return this._audio; },
  set(a) { this._audio = a; if (this.H) this.H[H_AUDIO] = a ? 1 : 0; },
  configurable: true,
});

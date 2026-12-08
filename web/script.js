// Interaction scripts: what the player did while a script was recording --
// the camera, button presses and typed keys, the layers' view and mutes,
// the tick rate -- each stamped with the tick it happened on, replayed by
// tick in a preview, a video and a presentation. Pure: no DOM, no sim, so
// node tests it (tests/script.test.mjs).
//
// A script always starts at tick 0 (recording begins with a Reset), from a
// recorded start state: the camera, the rate and the layers. Events:
//
//   { t, k: "cam",    cx, cy, hw, hh }   the view, as a world box (viewBox())
//   { t, k: "press",  row, x, y, d }     a finger arriving on (+1) or leaving (-1) a button
//   { t, k: "key",    row, x, y, code }  a code typed at a keyboard
//
// A press or key names its machine by row AND by its origin cell (x, y):
// a row can change with no change to the board's content (a selection
// lifted and put back takes new rows), so a replay finds the machine at
// its cell (`resolve` in inputsOf()) and drops an input whose machine is
// no longer there.
//   { t, k: "layers", layers }           the layers' view (layerState shape, below)
//   { t, k: "rate",   rate }             the tick rate
//
// `t` is the tick an event takes effect at: a press or key is applied when
// the sim's tick is t, before the step that makes t + 1 (exactly where the
// worker applied it while recording); a camera sample is the tick on screen
// (fractional). Several events may share a tick -- everything done while
// paused does.
//
// Time. Camera smoothing and the rate's glide are both in SECONDS, and the
// rate changes, so ticks and seconds are tied by the rate as the script
// plays it: `Timeline` integrates the (glided) rate over script time once,
// and everything maps through it. Pauses are not in it: a script is ticks.

export const SCRIPT_VERSION = 1;
export const CAM_SAMPLE_MS = 125;     // while recording, the camera at most this often
const STEP_S = 1 / 240;               // the timeline's resolution
const GRID_S = 1 / 60;                // the smoothed camera's
const MAX_STEPS = 2_000_000;          // ~2.3 hours of script time
const RATE_MIN = 0.01;

const num = (v) => typeof v === "number" && Number.isFinite(v);
const cell = (e) => (Number.isInteger(e.x) && Number.isInteger(e.y) ? { x: e.x, y: e.y } : {});
const box = (b) => b && num(b.cx) && num(b.cy) && num(b.hw) && num(b.hh) && b.hw > 0 && b.hh > 0;

// The layers' view: { current, showLabels, list: [{ id, visible, active, muted, tint }] }.
export function cleanLayers(s) {
  if (!s || !Array.isArray(s.list)) return null;
  return {
    current: Number.isInteger(s.current) ? s.current : 0,
    showLabels: s.showLabels !== false,
    list: s.list.filter(l => l && Number.isInteger(l.id)).map(l => ({
      id: l.id, visible: l.visible !== false, active: l.active !== false, muted: l.muted === true,
      tint: num(l.tint) ? Math.min(1, Math.max(0, l.tint)) : 0,
    })),
  };
}

// A script read from a save or a presentation: anything malformed is
// dropped, not refused, and events are put in tick order (stable).
export function cleanScript(s) {
  if (!s || typeof s !== "object" || !s.start || !box(s.start.cam)) return null;
  const start = {
    cam: { cx: s.start.cam.cx, cy: s.start.cam.cy, hw: s.start.cam.hw, hh: s.start.cam.hh },
    rate: num(s.start.rate) && s.start.rate > 0 ? s.start.rate : 30,
    layers: cleanLayers(s.start.layers),
  };
  const events = [];
  for (const e of Array.isArray(s.events) ? s.events : []) {
    if (!e || !num(e.t) || e.t < 0) continue;
    if (e.k === "cam" && box(e)) events.push({ t: e.t, k: "cam", cx: e.cx, cy: e.cy, hw: e.hw, hh: e.hh });
    else if (e.k === "press" && Number.isInteger(e.row) && (e.d === 1 || e.d === -1)) events.push({ t: Math.floor(e.t), k: "press", row: e.row, ...cell(e), d: e.d });
    else if (e.k === "key" && Number.isInteger(e.row) && Number.isInteger(e.code)) events.push({ t: Math.floor(e.t), k: "key", row: e.row, ...cell(e), code: e.code });
    else if (e.k === "layers" && cleanLayers(e.layers)) events.push({ t: e.t, k: "layers", layers: cleanLayers(e.layers) });
    else if (e.k === "rate" && num(e.rate) && e.rate > 0) events.push({ t: e.t, k: "rate", rate: e.rate });
  }
  events.sort((a, b) => a.t - b.t);
  const last = events.length ? events[events.length - 1].t : 0;
  return {
    v: SCRIPT_VERSION, start, events,
    end: num(s.end) && s.end >= last ? s.end : last,
    hash: typeof s.hash === "string" ? s.hash : null,
  };
}

// The rate a script plays at, as a function of script time. Each rate
// event is a change the scripter made at tick t, and with glide G > 0 the
// rate eases there over G seconds (smoothstep in log space, so octaves
// move slowly, then quickly, then slowly), always in the slower of the
// two rates' stretch of the script:
//
//   - an INCREASE begins at its tick: the scripter sat through every tick
//     before it at the old, slower rate, so those ticks keep it;
//   - a DECREASE ends at its tick: it begins early enough to be done by
//     then, so the ticks the scripter watched slowly play slowly. Glided
//     after its tick instead, a slow-down would rush through the very
//     ticks the scripter slowed down to watch (and someone recording at
//     the slow rate waits a long wall-clock time for a few seconds of
//     script to pass).
//
// A decrease starts no earlier than the change before it (it then eases
// over less than G, still ending at its tick), and one whose ease would
// begin before that starts at once from wherever the rate is. Glide 0
// jumps at each tick. Integrated once at STEP_S: secAt(tick),
// tickAt(sec) and rateAt(tick) are lookups after that.
const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
// Ticks per second of ease, on average: an ease from r0 to r1 over D seconds covers D * easeTicks(r0, r1) ticks.
export function easeTicks(r0, r1) {
  const l0 = Math.log(r0), dl = Math.log(r1) - l0, N = 64;
  let sum = 0;
  for (let i = 0; i < N; i++) sum += Math.exp(l0 + dl * ease((i + 0.5) / N));
  return sum / N;
}

// Rate events as changes: one per tick (the last wins), each a different
// rate from the one before.
export function rateChanges(script) {
  const out = [];
  let prev = Math.max(RATE_MIN, script.start.rate);
  for (const e of script.events) {
    if (e.k !== "rate") continue;
    const r = Math.max(RATE_MIN, e.rate);
    if (out.length && out[out.length - 1].t === e.t) out.pop();
    const before = out.length ? out[out.length - 1].rate : prev;
    if (r !== before) out.push({ t: e.t, rate: r, up: r > before });
  }
  return out;
}

export class Timeline {
  constructor(script, glideS = 0) {
    const changes = rateChanges(script);
    const until = Math.max(script.end, 1), G = Math.max(0, glideS);
    const sec = [0], tick = [0], rate = [Math.max(RATE_MIN, script.start.rate)];
    let r = rate[0], t = 0, s = 0, i = 0, n = 0;
    let ease0 = null;                 // the running ease: { s0, D, l0, dl }
    const begin = (to, D) => {
      if (D <= 0) { r = to; ease0 = null; return; }
      ease0 = { s0: s, D, l0: Math.log(r), dl: Math.log(to) - Math.log(r) };
    };
    while ((t < until || ease0) && n++ < MAX_STEPS) {
      // Changes due: an increase at its tick; a decrease once easing from
      // here would take it to its tick (or past it).
      while (i < changes.length) {
        const c = changes[i];
        if (c.up || G === 0) {
          if (c.t > t) break;
          begin(c.rate, G); i++; continue;
        }
        const left = c.t - t;
        if (left > G * Math.max(r, c.rate)) break;          // cheap bound: not yet
        const need = G * easeTicks(r, c.rate);
        if (left > need) break;
        begin(c.rate, left > 0 ? left / easeTicks(r, c.rate) : 0); i++;
      }
      let r1 = r;
      if (ease0) {
        const u = (s + STEP_S - ease0.s0) / ease0.D;
        r1 = Math.exp(ease0.l0 + ease0.dl * ease(u));
        if (u >= 1) ease0 = null;
      }
      t += (r + r1) / 2 * STEP_S;
      s = sec.length * STEP_S;
      r = r1;
      sec.push(s); tick.push(t); rate.push(r);
    }
    this.sec = Float64Array.from(sec); this.tick = Float64Array.from(tick); this.rate = Float64Array.from(rate);
  }
  get endSec() { return this.sec[this.sec.length - 1]; }
  // Index of the last sample with arr[i] <= x.
  static find(arr, x) {
    let lo = 0, hi = arr.length - 1;
    if (x <= arr[0]) return 0;
    if (x >= arr[hi]) return hi;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (arr[m] <= x) lo = m; else hi = m; }
    return lo;
  }
  tickAt(s) {
    const n = this.sec.length - 1;
    if (s >= this.sec[n]) return this.tick[n] + (s - this.sec[n]) * this.rate[n];
    if (s <= 0) return 0;
    const i = Timeline.find(this.sec, s), f = (s - this.sec[i]) / STEP_S;
    return this.tick[i] + (this.tick[i + 1] - this.tick[i]) * f;
  }
  secAt(t) {
    const n = this.tick.length - 1;
    if (t >= this.tick[n]) return this.sec[n] + (t - this.tick[n]) / this.rate[n];
    if (t <= 0) return 0;
    const i = Timeline.find(this.tick, t), d = this.tick[i + 1] - this.tick[i];
    return this.sec[i] + (d > 0 ? (t - this.tick[i]) / d : 0) * STEP_S;
  }
  rateAt(t) {
    const n = this.tick.length - 1;
    if (t >= this.tick[n]) return this.rate[n];
    const i = Timeline.find(this.tick, Math.max(0, t));
    return this.rate[i];
  }
}

// The camera as a function of script SECONDS: the start view, then each
// sample, joined straight (centre linear, size geometric), a later sample
// at the same time winning -- so a jump made while paused is a step. With
// smoothing S > 0 that path is filtered forward and back (a zero-lag
// smooth: each pass a one-pole with time constant S / 3), so a step
// becomes a glide over about S seconds centred on it, and the camera still
// passes where it was recorded.
export class CameraPath {
  constructor(script, timeline, smoothS = 0) {
    const keys = [{ s: 0, ...script.start.cam }];
    for (const e of script.events) if (e.k === "cam") keys.push({ s: timeline.secAt(e.t), cx: e.cx, cy: e.cy, hw: e.hw, hh: e.hh });
    this.s = keys.map(k => k.s);
    this.v = keys.map(k => [k.cx, k.cy, Math.log(k.hw), Math.log(k.hh)]);
    this.smooth = Math.max(0, smoothS);
    this.grid = null;
    if (this.smooth > 0) {
      const end = this.s[this.s.length - 1] + 3 * this.smooth + 1;
      const n = Math.ceil(end / GRID_S) + 1, g = new Float64Array(n * 4);
      for (let i = 0; i < n; i++) g.set(this.raw(i * GRID_S), i * 4);
      const a = 1 - Math.exp(-GRID_S / (this.smooth / 3));
      for (const dir of [1, -1]) {
        const from = dir > 0 ? 1 : n - 2, to = dir > 0 ? n : -1;
        for (let i = from; i !== to; i += dir) {
          // y[i] = y[i-1] + a * (x[i] - y[i-1]), in place: g[i] is x[i] until written.
          for (let c = 0; c < 4; c++) g[i * 4 + c] = g[(i - dir) * 4 + c] + (g[i * 4 + c] - g[(i - dir) * 4 + c]) * a;
        }
      }
      this.grid = g; this.n = n;
    }
  }
  // [cx, cy, log hw, log hh] at s, unsmoothed.
  raw(s) {
    const S = this.s;
    let i = 0;
    for (let lo = 0, hi = S.length - 1; lo <= hi;) {      // last key with s_i <= s
      const m = (lo + hi) >> 1;
      if (S[m] <= s) { i = m; lo = m + 1; } else hi = m - 1;
    }
    const v = this.v[i];
    if (i + 1 >= S.length || S[i + 1] <= S[i]) return v.slice();
    const f = (s - S[i]) / (S[i + 1] - S[i]), w = this.v[i + 1];
    return v.map((x, c) => x + (w[c] - x) * f);
  }
  // The view at s seconds, as a box.
  at(s) {
    let v;
    if (!this.grid) v = this.raw(s);
    else {
      const x = Math.max(0, s / GRID_S), i = Math.floor(x);
      if (i >= this.n - 1) v = this.raw(s);
      else {
        const f = x - i, g = this.grid;
        v = [0, 1, 2, 3].map(c => g[i * 4 + c] + (g[(i + 1) * 4 + c] - g[i * 4 + c]) * f);
      }
    }
    return { cx: v[0], cy: v[1], hw: Math.exp(v[2]), hh: Math.exp(v[3]) };
  }
}

// The layers' view at tick t: the last layers event at or before t, or the start's.
export function layersAt(script, t) {
  let s = script.start.layers;
  for (const e of script.events) {
    if (e.t > t) break;
    if (e.k === "layers") s = e.layers;
  }
  return s;
}

// The presses and keys, in order, as [t, kind, row, value] for the worker
// and the video's clone: kind 0 a press (value +-1), 1 a key (value the
// code). `resolve(e)`, if given, is the row to use for an event now (its
// machine found at its cell), or -1 to drop it.
export function inputsOf(script, resolve = null) {
  const out = [];
  for (const e of script.events) {
    if (e.k !== "press" && e.k !== "key") continue;
    const row = resolve ? resolve(e) : e.row;
    if (row < 0) continue;
    out.push(e.k === "press" ? [e.t, 0, row, e.d] : [e.t, 1, row, e.code]);
  }
  return out;
}

// Applies due inputs to a sim as it steps: call before each step. An input
// is applied only AT its tick: one already past is skipped, never applied
// late -- so a cursor that missed ticks (the worker ran them, then the main
// thread took over; a preview armed mid-script) never replays them.
export class InputCursor {
  constructor(inputs, fromTick = 0) {
    this.inputs = inputs;
    this.i = 0;
    while (this.i < inputs.length && inputs[this.i][0] < fromTick) this.i++;
  }
  // The inputs for exactly `tick`, through `apply(kind, row, value)`.
  due(tick, apply) {
    const I = this.inputs;
    while (this.i < I.length && I[this.i][0] < tick) this.i++;
    while (this.i < I.length && I[this.i][0] === tick) {
      const [, kind, row, v] = I[this.i++];
      apply(kind, row, v);
    }
  }
  get done() { return this.i >= this.inputs.length; }
}

// Apply one input from a script: a press (kind 0) or a key (kind 1). A press
// a button took is also told to the sim's audio recorder, if it has one
// (Recorder / simhost.js AudioTap `key()`), which files it under the tick
// it lands on: a script's presses click in step with the ticks, live, in a
// presentation and in a video's soundtrack. A finger's press does not come
// through here -- it clicks at once (main.js pressButton()).
export function applyInput(sim, kind, row, v, keyMax) {
  if (kind !== 0) return void (keyMax === undefined ? sim.inject(row, v) : sim.inject(row, v, keyMax));
  if (sim.press(row, v)) sim.audio?.key?.(v > 0);
}

// Everything a replay needs, worked out once per script and pair of dials.
export class Replay {
  constructor(script, { cameraSmoothS = 0, rateGlideS = 0 } = {}) {
    this.script = script;
    this.timeline = new Timeline(script, rateGlideS);
    this.camera = new CameraPath(script, this.timeline, cameraSmoothS);
    this.inputs = inputsOf(script);
  }
  // Script length in seconds: up to its last tick.
  get seconds() { return this.timeline.secAt(this.script.end); }
  camAt(tick) { return this.camera.at(this.timeline.secAt(tick)); }
  rateAt(tick) { return this.timeline.rateAt(tick); }
  layersAt(tick) { return layersAt(this.script, tick); }
}

// A short readout for the panel.
export function scriptSummary(script, replay = null) {
  if (!script) return "no script";
  const c = { cam: 0, press: 0, key: 0, layers: 0, rate: 0 };
  for (const e of script.events) c[e.k]++;
  const secs = replay ? replay.seconds : null;
  return `${Math.round(script.end)} ticks${secs !== null ? ` (${secs.toFixed(1)} s)` : ""} · ${c.cam} camera, ` +
    `${c.press} presses, ${c.key} keys, ${c.layers} layer, ${c.rate} rate`;
}

// The fast tick's step (fastsim.js FastSim.step()), in C for WebAssembly.
//
// A port, line for line, of the JS step and everything it calls on the hot
// path -- the structure phase's gates, the timed wakes, the belt phase's
// runs, the direct hand-offs, the fold's bookkeeping -- over the FastSim's
// own arrays, which wasmsim.js lays out in this module's memory and hands
// over by offset (init()). Nothing is owned here but the timed-wake wheel:
// the JS side reads and writes the same arrays through typed-array views,
// so writeTo(), the deltas, presses and keys need no port.
//
// What stays in JS, called through imports: a gate that is a button, a
// keyboard or a Pixel (ask_js: queues, a Screen), and the audio tap's
// events (a push or pop of a run, a fire, a truthiness flip).
//
// Arithmetic is the JS step's: doubles throughout, rounded to float32 only
// at the stores into float32 arrays (as Float32Array stores round), and a
// clamp asks whether the float32 rounding is infinite (Math.fround). Built
// by tools/build_wasm.sh; tests/wasmsim.test.mjs holds the result to Sim
// and to FastSim, tick for tick.
//
// The desktop viewer compiles this same file natively (FS_NATIVE): see
// viewer/native/fastsim_native.cpp, which includes it inside a struct, so
// every top-level name here is LOCAL rather than static. There a button, a
// keyboard and a Pixel are answered in C (host_*()) instead of ask_js().

typedef unsigned char u8;
typedef signed char i8;
typedef int i32;
typedef unsigned int u32;
typedef float f32;
typedef double f64;

#ifndef FS_NATIVE
#define LOCAL static
#define ADDR(o) ((long)(o))

// --- the imports -------------------------------------------------------------

__attribute__((import_module("env"), import_name("ask_js"))) void ask_js(i32 g);
__attribute__((import_module("env"), import_name("audio_event"))) void audio_event(i32 run, f64 t, f64 until);
__attribute__((import_module("env"), import_name("audio_fire"))) void audio_fire(i32 g);
__attribute__((import_module("env"), import_name("audio_flip"))) void audio_flip(i32 run, i32 bit);
#endif

// --- the opcodes (types.json's T.sim.OPS; wasmsim.js checks them) ------------

enum { OP_NONE = 0, OP_IN = 1, OP_ADD = 2, OP_MAC = 3, OP_RECIP = 4, OP_MAX = 5, OP_FLOOR = 6, OP_SEL = 7, OP_GATED = 8, OP_CONST = 9 };
enum { K_PLAIN = 0, K_GEN = 1, K_BUTTON = 2, K_KEYBOARD = 3 };

// --- the header: the counters and flags both sides read and write ------------
// Indices into H (i32) and HD (f64); wasmsim.js mirrors them.

enum { H_GLEN, H_DLEN, H_ALEN, H_GTLEN, H_RTLEN, H_TRACKING, H_TRUTHON, H_AUDIO, H_FILL, H_N_I32 };
enum { HD_TICK, HD_FIRED, HD_PUSHED, HD_POPPED, HD_DIRECT, HD_DESTROYED, HD_N_F64 };

LOCAL i32 *H;
LOCAL f64 *HD;

// --- the arrays ---------------------------------------------------------------

LOCAL i32 G, N, K, NE, NFD, WM, POOL;
LOCAL f64 V, D, CEILD, LIMIT;

// gates
LOCAL u8 *nIn, *nOps, *rule, *kind, *drains, *pixel, *tKind, *tCh, *truth, *folded;
LOCAL i8 *sel;
LOCAL i32 *ops, *fired;
LOCAL f64 *konst;
LOCAL f32 *inV, *outV;
LOCAL u8 *inH, *outH;
// runs
LOCAL i32 *L, *head, *tail, *ceilL, *base, *mask, *srcLane, *dstLane, *srcFold;
LOCAL f64 *anchor, *lim, *lastPush, *lastPop, *enter;
LOCAL f32 *payload, *constVal;
LOCAL u8 *runTruth;
// lanes
LOCAL i32 *runOut, *runIn, *laneFold;
// the fold
LOCAL i32 *srcs, *foldDirect;
LOCAL f64 *emp, *fireAt, *prevFire;
// direct edges
LOCAL i32 *eSrc, *eDst, *eOff, *eIdx, *eBuf;
LOCAL u8 *eMark;
LOCAL f32 *eVal;
// the wake list
LOCAL u8 *gDirty, *dDirty, *awake;
LOCAL i32 *gList, *gAsk, *dList, *aList, *aBuf;
// tracking
LOCAL u8 *rSeen, *gSeen;
LOCAL i32 *rTrack, *gTrack;
// The read-only fields, packed per gate and per run (pack()): a gate's or a
// run's visit then reads one or two cache lines of them, not one per array.
typedef struct { u8 kind, pixel, rule, nIn, nOps, drains, tKind, tCh; i8 sel0, sel1, sel2, pad0; i32 pad1; f64 konst; } GS;
typedef struct { i32 L, base, mask, srcLane, dstLane, srcFold, ceilL; f32 constVal; f64 lim; } RS;
LOCAL GS *gs;
LOCAL RS *rs;

// the timed-wake wheel: W buckets, each a list through a pool of entries,
// first in first out -- the JS wheel's arrays push and are walked forward,
// and the runs a bucket wakes tick in that order (which shows only in the
// order of the audio tap's events, but it is the same tick)
LOCAL i32 *wHead, *wTail, *wNext, *wItem;
LOCAL i32 wFree;

// The layout, as offsets into memory, in the order wasmsim.js writes them
// (LAYOUT there). Returns how many it read, which wasmsim.js checks.
i32 init(i32 *p) {
  i32 i = 0;
#define P(T, x) x = (T)ADDR(p[i++])
  f64 *SC;
  P(i32 *, H); P(f64 *, HD); P(f64 *, SC);
  V = SC[0]; D = SC[1]; CEILD = SC[2]; LIMIT = SC[3];
  G = p[i++]; N = p[i++]; K = p[i++]; NE = p[i++]; NFD = p[i++]; WM = p[i++]; POOL = p[i++];
  P(f64 *, konst); P(f64 *, anchor); P(f64 *, lim); P(f64 *, lastPush); P(f64 *, lastPop); P(f64 *, enter);
  P(f64 *, emp); P(f64 *, fireAt); P(f64 *, prevFire);
  P(i32 *, ops); P(i32 *, fired);
  P(i32 *, L); P(i32 *, head); P(i32 *, tail); P(i32 *, ceilL); P(i32 *, base); P(i32 *, mask);
  P(i32 *, srcLane); P(i32 *, dstLane); P(i32 *, srcFold);
  P(i32 *, runOut); P(i32 *, runIn); P(i32 *, laneFold);
  P(i32 *, srcs); P(i32 *, foldDirect);
  P(i32 *, eSrc); P(i32 *, eDst); P(i32 *, eOff); P(i32 *, eIdx); P(i32 *, eBuf);
  P(i32 *, gList); P(i32 *, gAsk); P(i32 *, dList); P(i32 *, aList); P(i32 *, aBuf);
  P(i32 *, rTrack); P(i32 *, gTrack);
  P(i32 *, wHead); P(i32 *, wTail); P(i32 *, wNext); P(i32 *, wItem);
  P(f32 *, inV); P(f32 *, outV); P(f32 *, payload); P(f32 *, constVal); P(f32 *, eVal);
  P(u8 *, nIn); P(u8 *, nOps); P(u8 *, rule); P(u8 *, kind); P(u8 *, drains); P(u8 *, pixel);
  P(u8 *, tKind); P(u8 *, tCh); P(u8 *, truth); P(u8 *, folded);
  P(i8 *, sel);
  P(u8 *, inH); P(u8 *, outH); P(u8 *, runTruth);
  P(u8 *, eMark); P(u8 *, gDirty); P(u8 *, dDirty); P(u8 *, awake);
  P(u8 *, rSeen); P(u8 *, gSeen);
  P(GS *, gs); P(RS *, rs);
#undef P
  for (i32 g = 0; g < G; g++) {
    GS *x = &gs[g];
    x->kind = kind[g]; x->pixel = pixel[g]; x->rule = rule[g]; x->nIn = nIn[g]; x->nOps = nOps[g];
    x->drains = drains[g]; x->tKind = tKind[g]; x->tCh = tCh[g];
    x->sel0 = sel[g * 3]; x->sel1 = sel[g * 3 + 1]; x->sel2 = sel[g * 3 + 2]; x->konst = konst[g];
  }
  for (i32 r = 0; r < N; r++) {
    RS *x = &rs[r];
    x->L = L[r]; x->base = base[r]; x->mask = mask[r]; x->srcLane = srcLane[r]; x->dstLane = dstLane[r];
    x->srcFold = srcFold[r]; x->ceilL = ceilL[r]; x->constVal = constVal[r]; x->lim = lim[r];
  }
  return i;
}

// --- the wake list ---------------------------------------------------------------

void wheel_clear(void) {
  for (i32 w = 0; w <= WM; w++) { wHead[w] = -1; wTail[w] = -1; }
  // The pool's entries chained into the free list.
  for (i32 e = 0; e < POOL; e++) wNext[e] = e + 1 < POOL ? e + 1 : -1;
  wFree = POOL ? 0 : -1;
}

LOCAL inline void mark(i32 g) {
  if (H[H_TRACKING] && !gSeen[g]) { gSeen[g] = 1; gTrack[H[H_GTLEN]++] = g; }
  if (!gDirty[g]) { gDirty[g] = 1; gList[H[H_GLEN]++] = g; }
  if (!dDirty[g]) { dDirty[g] = 1; dList[H[H_DLEN]++] = g; }
}

LOCAL inline void wake(i32 oi) {
  if (oi >= 0 && !awake[oi]) { awake[oi] = 1; aList[H[H_ALEN]++] = oi; }
}

// Run i woken at tick w. A full pool wakes it now instead: waking too much
// is always safe (a run with nothing to do ticks and sleeps again).
LOCAL inline void wheel_add(f64 w, i32 i) {
  if (wFree < 0) { wake(i); return; }
  const i32 e = wFree;
  wFree = wNext[e];
  const i32 b = ((i32)w) & WM;
  wItem[e] = i; wNext[e] = -1;
  if (wTail[b] >= 0) wNext[wTail[b]] = e; else wHead[b] = e;
  wTail[b] = e;
}

// --- channels ----------------------------------------------------------------------

LOCAL void emptied(i32 f) {
  const f64 t = HD[HD_TICK];
  const i32 k = f >> 2;
  emp[f] = t;
  if (H[H_TRACKING]) { const i32 g = srcs[k]; if (!gSeen[g]) { gSeen[g] = 1; gTrack[H[H_GTLEN]++] = g; } }
  if (fireAt[k] != t + 1) { prevFire[k] = fireAt[k]; fireAt[k] = t + 1; }
}

LOCAL inline void setIn(i32 lane, f32 v) { inV[lane] = v; inH[lane] = 1; mark(lane >> 2); }
LOCAL inline void clearIn(i32 lane) {
  const i32 f = laneFold[lane];
  if (f >= 0) { emptied(f); return; }
  inV[lane] = 0; inH[lane] = 0;
  mark(lane >> 2);
  wake(runIn[lane]);
}
LOCAL inline void setOut(i32 lane, f32 v) { outV[lane] = v; outH[lane] = 1; mark(lane >> 2); wake(runOut[lane]); }
LOCAL inline void clearOut(i32 lane) { outV[lane] = 0; outH[lane] = 0; mark(lane >> 2); }

// --- the closed form -----------------------------------------------------------------

LOCAL inline f64 pos(const RS *r, i32 k, f64 t, i32 h, f64 a) {
  f64 age = t - enter[r->base + (k & r->mask)];
  if (age > r->lim) age = r->lim;
  const f64 unblocked = age * V, packed = a - (f64)(k - h) * D;
  return unblocked < packed ? unblocked : packed;
}

LOCAL f64 restStep(i32 i) {
  const i32 h = head[i], n = tail[i] - 1;
  if (n < h) return 0;
  const f64 Li = L[i];
  f64 P = Li - (f64)(n - h) * D;
  if (P < 0) P = 0;
  const f64 a = enter[base[i] + (n & mask[i])] + __builtin_ceil(P / V);
  const f64 b = lastPop[i] + __builtin_ceil((D < Li ? D : Li) / V);
  return a > b ? a : b;
}

// --- a run ---------------------------------------------------------------------------

LOCAL void tickRun(i32 i, f64 t) {
  const RS *r = &rs[i];
  const f64 Li = r->L, a0 = anchor[i];
  f64 a = a0 + V;
  if (a > Li) a = Li;
  i32 h = head[i];
  const i32 tl = tail[i], h0 = h;
  if (h != tl && pos(r, h, t, h, a) == Li) {
    const i32 dl = r->dstLane;
    if (dl >= 0 && !inH[dl]) {
      setIn(dl, payload[r->base + (h & r->mask)]);
      h++;
      head[i] = h;
      a = Li - D > 0 ? Li - D : 0;
      HD[HD_POPPED] += 1;
      lastPop[i] = t + 1;
    }
  }
  anchor[i] = a;
  i32 pushed = 0;
  if (h == tl || pos(r, tl - 1, t, h, a) >= D) {
    const i32 f = r->srcFold;
    f32 val = 0;
    i32 have = 0;
    if (f >= 0) { val = r->constVal; have = 1; }
    else {
      const i32 sl = r->srcLane;
      if (sl >= 0 && outH[sl]) { val = outV[sl]; have = 1; }
    }
    if (have) {
      const i32 slot = r->base + (tl & r->mask);
      enter[slot] = t; payload[slot] = val;
      tail[i] = tl + 1;
      if (H[H_TRUTHON]) {
        const u8 tb = val > 0 ? 1 : 0;
        if (tb != runTruth[i]) {
          runTruth[i] = tb;
          if (H[H_AUDIO]) audio_flip(i, tb);
        }
      }
      HD[HD_PUSHED] += 1;
      if (f >= 0) emptied(f);
      else clearOut(r->srcLane);
      lastPush[i] = t + 1;
      pushed = 1;
    }
  }
  if (H[H_AUDIO] && (pushed || h != h0)) {
    const f64 u = restStep(i);
    audio_event(i, t, u > t + 1 ? u : t + 1);
  }
  if (H[H_TRACKING] && (pushed || h != h0 || a != a0) && !rSeen[i]) { rSeen[i] = 1; rTrack[H[H_RTLEN]++] = i; }
  if (pushed || h != h0 || a < Li) { wake(i); return; }
  if (h == tl) return;
  const i32 n = tl - 1, b = r->base, mk = r->mask;
  f64 w = 0;
  i32 any = 0;
  if (pos(r, h, t, h, a) < Li) { w = enter[b + (h & mk)] + r->ceilL; any = 1; }
  if (!(pos(r, n, t, h, a) >= D) && Li - (f64)(n - h) * D >= D) {
    const f64 rr = enter[b + (n & mk)] + CEILD;
    if (!any || rr < w) { w = rr; any = 1; }
  }
  if (any) {
    if (w <= t) w = t + 1;
    wheel_add(w, i);
  }
}

// --- a gate --------------------------------------------------------------------------

LOCAL f64 vals[4], res[4];
LOCAL u8 has[4], resHas[4];

LOCAL inline f64 clampValue(f64 v) {
  const f32 f = (f32)v;
  if (f == __builtin_inff()) return LIMIT;
  if (f == -__builtin_inff()) return -LIMIT;
  return v;
}

LOCAL void evalOp(i32 g, i32 c, f64 k) {
  const i32 o = g * 16 + c * 4, op = ops[o], a0 = ops[o + 1], a1 = ops[o + 2], a2 = ops[o + 3];
  f64 r = 0;
  u8 ok = 1;
  switch (op) {
    case OP_NONE: ok = 0; break;
    case OP_IN: r = vals[a0]; break;
    case OP_ADD: r = vals[a0] + vals[a1]; break;
    case OP_MAC: r = vals[a2] + vals[a0] * vals[a1]; break;
    case OP_RECIP: {
      const f64 x = vals[a0];
      r = x == 0 ? (__builtin_signbit(x) ? -LIMIT : LIMIT) : clampValue(1 / x);
      break;
    }
    case OP_MAX: {
      const f64 x = vals[a0], y = vals[a1];
      r = (x != x || y != y) ? __builtin_nan("") : clampValue(x > y ? x : y);
      break;
    }
    case OP_FLOOR: { const f64 x = vals[a0]; r = x != x ? x : __builtin_floor(clampValue(x)); break; }
    case OP_SEL: r = vals[a0] > 0 ? vals[a1] : vals[a2]; break;
    case OP_GATED: if ((vals[a0] > 0) == (a2 != 0)) r = vals[a1]; else ok = 0; break;
    case OP_CONST: r = k; break;
    default: ok = 0; break;
  }
  res[c] = r; resHas[c] = ok;
}

LOCAL u8 truthOfGen(i32 g, f64 k) {
  const i32 tk = tKind[g], tc = tCh[g];
  return tk == 2 ? (tc < nOps[g] && ops[g * 16 + tc * 4] != OP_NONE && k > 0 ? 1 : 0) : 1;
}

LOCAL void didFire(i32 g) {
  if (H[H_AUDIO]) audio_fire(g);
  HD[HD_FIRED] += 1;
  fired[g] = (i32)(HD[HD_TICK] + 1);
  mark(g);
}

LOCAL void ask(i32 g) {
  const GS *x = &gs[g];
  const u8 k_ = x->kind;
#ifndef FS_NATIVE
  if (k_ >= K_BUTTON || x->pixel) { ask_js(g); return; }
#endif
  const i32 b = g * 4, dr = x->drains, ni = x->nIn;
  if (ni == 0) {
    i32 free = 0;
    for (i32 c = 0; c < 4; c++) if (((dr >> c) & 1) && !outH[b + c]) { free = 1; break; }
    if (!free) return;
    if (k_ != K_GEN) return;
    const f64 k = x->konst;
    const i32 no = x->nOps;
    i32 produced = 0;
    for (i32 c = 0; c < 4; c++) {
      if (!((dr >> c) & 1) || outH[b + c] || c >= no || ops[g * 16 + c * 4] == OP_NONE) continue;
      setOut(b + c, (f32)k);
      produced = 1;
    }
    if (!produced) return;
    if (H[H_TRUTHON]) truth[g] = truthOfGen(g, k);
    didFire(g);
    return;
  }
  i32 fed = 0;
  for (i32 c = 0; c < ni; c++) if (inH[b + c]) fed++;
  const u8 ru = x->rule;
  if (ru == 0 ? fed != ni : fed == 0) return;
  for (i32 c = 0; c < 4; c++) if (((dr >> c) & 1) && outH[b + c]) return;
#ifdef FS_NATIVE
  if (k_ >= K_BUTTON && !host_ready(g)) return;
#endif
  if (ru == 2) {
    const i32 ctl = x->sel0;
    if (!inH[b + ctl]) return;
    if (!inH[b + (inV[b + ctl] > 0 ? x->sel1 : x->sel2)]) return;
  }
  for (i32 c = 0; c < 4; c++) {
    if (c < ni && inH[b + c]) { vals[c] = inV[b + c]; has[c] = 1; } else { vals[c] = 0; has[c] = 0; }
  }
  const i32 no = x->nOps;
  f64 polled = 0;                     // what a button or keyboard answers
#ifdef FS_NATIVE
  if (k_ >= K_BUTTON) polled = host_const(g);
  if (x->pixel) host_pixel(g);
#endif
  for (i32 c = 0; c < no; c++) evalOp(g, c, polled);
  if (ru == 2) {
    const i32 ctl = x->sel0, pick = vals[ctl] > 0 ? x->sel1 : x->sel2;
    if (inH[b + ctl]) clearIn(b + ctl);
    if (pick != ctl && inH[b + pick]) clearIn(b + pick);
  } else {
    for (i32 c = 0; c < ni; c++) if (has[c]) clearIn(b + c);
  }
  for (i32 c = 0; c < no; c++) {
    if (!resHas[c]) continue;
    if (!((dr >> c) & 1)) { HD[HD_DESTROYED] += 1; continue; }
    setOut(b + c, (f32)res[c]);
  }
  if (H[H_TRUTHON]) {
    const i32 tk = x->tKind, tc = x->tCh;
    truth[g] = tk == 1 ? (has[tc] && vals[tc] > 0 ? 1 : 0) : tk == 2 ? (resHas[tc] && res[tc] > 0 ? 1 : 0) : 1;
  }
  didFire(g);
}

// --- sorting the gates to ask (row order) ----------------------------------------------

LOCAL void sort_i32(i32 *a, i32 n) {
  if (n < 24) {
    for (i32 i = 1; i < n; i++) {
      const i32 x = a[i];
      i32 j = i - 1;
      while (j >= 0 && a[j] > x) { a[j + 1] = a[j]; j--; }
      a[j + 1] = x;
    }
    return;
  }
  // Heapsort: no allocation, no recursion.
  for (i32 s = n / 2 - 1; s >= 0; s--) {
    i32 r = s;
    for (;;) {
      i32 c = 2 * r + 1;
      if (c >= n) break;
      if (c + 1 < n && a[c + 1] > a[c]) c++;
      if (a[r] >= a[c]) break;
      const i32 x = a[r]; a[r] = a[c]; a[c] = x;
      r = c;
    }
  }
  for (i32 e = n - 1; e > 0; e--) {
    const i32 x = a[0]; a[0] = a[e]; a[e] = x;
    i32 r = 0;
    for (;;) {
      i32 c = 2 * r + 1;
      if (c >= e) break;
      if (c + 1 < e && a[c + 1] > a[c]) c++;
      if (a[r] >= a[c]) break;
      const i32 y = a[r]; a[r] = a[c]; a[c] = y;
      r = c;
    }
  }
}

// --- the tick ------------------------------------------------------------------------

void step(void) {
  const f64 t = HD[HD_TICK];

  // Structure: the gates whose channels changed, in row order.
  const i32 n = H[H_GLEN];
  for (i32 i = 0; i < n; i++) gAsk[i] = gList[i];
  H[H_GLEN] = 0;
  if (n > 1) sort_i32(gAsk, n);
  for (i32 i = 0; i < n; i++) gDirty[gAsk[i]] = 0;
  for (i32 i = 0; i < n; i++) ask(gAsk[i]);

  // Belt: woken by the clock, then every awake run, in any order.
  const i32 b = ((i32)t) & WM;
  for (i32 e = wHead[b]; e >= 0;) {
    const i32 nx = wNext[e];
    wake(wItem[e]);
    wNext[e] = wFree; wFree = e;
    e = nx;
  }
  wHead[b] = -1; wTail[b] = -1;
  const i32 m = H[H_ALEN];
  for (i32 i = 0; i < m; i++) aBuf[i] = aList[i];
  H[H_ALEN] = 0;
  for (i32 i = 0; i < m; i++) awake[aBuf[i]] = 0;
  for (i32 i = 0; i < m; i++) tickRun(aBuf[i], t);

  // Direct hand-offs: every edge of a changed row, all decided, then applied.
  const i32 dn = H[H_DLEN];
  if (dn) {
    i32 ne = 0;
    for (i32 i = 0; i < dn; i++) {
      const i32 g = dList[i];
      dDirty[g] = 0;
      for (i32 j = eOff[g], end = eOff[g + 1]; j < end; j++) {
        const i32 e = eIdx[j];
        if (!eMark[e]) { eMark[e] = 1; eBuf[ne++] = e; }
      }
    }
    H[H_DLEN] = 0;
    i32 live = 0;
    for (i32 j = 0; j < ne; j++) {
      const i32 e = eBuf[j];
      eMark[e] = 0;
      const i32 s = eSrc[e];
      if (outH[s] && !inH[eDst[e]]) { eVal[live] = outV[s]; eBuf[live++] = e; }
    }
    for (i32 j = 0; j < live; j++) setIn(eDst[eBuf[j]], eVal[j]);
    for (i32 j = 0; j < live; j++) clearOut(eSrc[eBuf[j]]);
    HD[HD_DIRECT] += live;
  }
  // The first step's hand-off from every folded Source.
  if (H[H_FILL]) {
    H[H_FILL] = 0;
    if (H[H_TRACKING]) for (i32 k = 0; k < K; k++) { const i32 g = srcs[k]; if (!gSeen[g]) { gSeen[g] = 1; gTrack[H[H_GTLEN]++] = g; } }
    for (i32 j = 0; j < NFD; j += 2) {
      const i32 lane = foldDirect[j], f = foldDirect[j + 1];
      inV[lane] = (f32)konst[srcs[f >> 2]]; inH[lane] = 1;
      mark(lane >> 2);
      emptied(f);
    }
  }
  HD[HD_TICK] = t + 1;
}

// `count` steps, for a caller with nothing to do between them (no script,
// no audio tap): one call across the boundary rather than one a tick.
void run(i32 count) {
  for (i32 i = 0; i < count; i++) step();
}

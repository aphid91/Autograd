// The web app's C tick (web/wasm/fastsim.c) as a native library, for Python.
//
// The C keeps its whole state in file-level variables, which is right for a
// WebAssembly instance (each has its own memory) and wrong for a library:
// two sims would share them. So the file is included INSIDE a struct. Its
// variables become members and its functions methods, every Sim has its own,
// and the source stays the one copy the web compiles too.
//
// The caller owns the memory: one block holding every array, addressed by
// 32-bit offsets exactly as in WebAssembly (viewer/sim.py lays it out).
//
// Nothing here locks. A Sim may be run on any thread, but by one at a time,
// presses and keys included.

#include <math.h>
#include <string.h>
#include <algorithm>
#include <vector>

#define FS_NATIVE 1
#define LOCAL
#define ADDR(o) (BASE + (unsigned)(o))
#if defined(_MSC_VER) && !defined(__clang__)
#define __builtin_ceil ceil
#define __builtin_floor floor
#define __builtin_signbit(x) (signbit(x) ? 1 : 0)
#define __builtin_inff() INFINITY
#define __builtin_nan(s) ((double)NAN)
#endif
#ifdef _WIN32
#define API extern "C" __declspec(dllexport)
#else
#define API extern "C" __attribute__((visibility("default")))
#endif

enum { KEY_MAX = 256, EVENT_MAX = 16 };             // keyboard.js, button.js
enum { BTN_EVENT = 0, BTN_HOLD = 1, BTN_TOGGLE = 2 };

struct Sim {
  unsigned char *BASE = nullptr;

  // No audio yet: H_AUDIO stays 0, so these are never reached.
  void audio_event(int, double, double) {}
  void audio_fire(int) {}
  void audio_flip(int, int) {}

#include "../../web/wasm/fastsim.c"

  // --- buttons, keyboards and Pixels (fastsim.js ask(), press(), inject()) ---
  // Per gate, but the key queues, which are per keyboard (keyOf).
  u8 *waits, *mode, *btnOn;
  i32 *btnEv, *btnHeld, *keyOf, *keyHead, *keyLen;
  f32 *keyBuf, *pixV;
  f64 *pixSeq;             // the order a Pixel last fired in; 0 never
  f64 pixCount = 0;

  i32 init_host(i32 *p) {
    i32 i = 0;
#define P(T, x) x = (T)ADDR(p[i++])
    P(u8 *, waits); P(u8 *, mode); P(u8 *, btnOn);
    P(i32 *, btnEv); P(i32 *, btnHeld); P(i32 *, keyOf); P(i32 *, keyHead); P(i32 *, keyLen);
    P(f32 *, keyBuf); P(f32 *, pixV); P(f64 *, pixSeq);
#undef P
    return i;
  }

  bool button_on(i32 g) {
    return mode[g] == BTN_EVENT ? btnEv[g] > 0 : mode[g] == BTN_HOLD ? btnHeld[g] > 0 : btnOn[g] != 0;
  }
  // Whether a polled machine may answer: one that waits, only once armed.
  bool host_ready(i32 g) {
    if (!waits[g]) return true;
    return gs[g].kind == K_KEYBOARD ? keyLen[keyOf[g]] > 0 : button_on(g);
  }
  // What it answers, taking the event or the key that does.
  f64 host_const(i32 g) {
    if (gs[g].kind == K_BUTTON) {
      if (!button_on(g)) return 0;
      if (mode[g] == BTN_EVENT) btnEv[g]--;
      return gs[g].konst;
    }
    const i32 k = keyOf[g];
    if (!keyLen[k]) return 0;
    const f64 v = keyBuf[k * KEY_MAX + keyHead[k]];
    keyHead[k] = (keyHead[k] + 1) % KEY_MAX;
    keyLen[k]--;
    return v;
  }
  void host_pixel(i32 g) {
    for (i32 c = 0; c < 4; c++) pixV[g * 4 + c] = (f32)vals[c];
    pixSeq[g] = ++pixCount;
  }

  bool press(i32 g, i32 delta) {
    if (g < 0 || g >= G || gs[g].kind != K_BUTTON || (delta != 1 && delta != -1)) return false;
    if (delta > 0) {
      if (mode[g] == BTN_EVENT) { if (btnEv[g] < EVENT_MAX) btnEv[g]++; }
      else if (mode[g] == BTN_TOGGLE) btnOn[g] = !btnOn[g];
      btnHeld[g]++;
      if (waits[g]) mark(g);
    } else if (btnHeld[g] > 0) btnHeld[g]--;
    return true;
  }
  bool inject(i32 g, f64 code) {
    if (g < 0 || g >= G || gs[g].kind != K_KEYBOARD || !isfinite(code)) return false;
    const i32 k = keyOf[g];
    if (keyLen[k] >= KEY_MAX) return false;
    keyBuf[k * KEY_MAX + (keyHead[k] + keyLen[k]++) % KEY_MAX] = (f32)code;
    mark(g);
    return true;
  }

  // --- a run longer or shorter, between ticks (rewrite.js resizeFast()) ---
  // `cells` long, `Lu` in the tick's units. Entry ticks are kept, which is
  // what makes it exact. Refused past its ring, the wheel's reach, or an item.
  bool resize(i32 i, i32 cells, i32 Lu) {
    if (i < 0 || i >= N || cells < 1 || mask[i] + 1 < cells + 1 || ceil(Lu / V) + 2 > WM + 1) return false;
    if (head[i] != tail[i] && pos(&rs[i], head[i], HD[HD_TICK], head[i], anchor[i]) > Lu) return false;
    RS &r = rs[i];
    r.L = L[i] = Lu;
    r.lim = lim[i] = Lu / V + 1;
    r.ceilL = ceilL[i] = (i32)ceil(Lu / V);
    if (anchor[i] > Lu) anchor[i] = Lu;
    wake(i);
    return true;
  }

  // --- local deadlocks (rewrite.js findDeadlocks(), where the why is) ---
  // Gates that have not fired since `since`, each waiting on the next round
  // a loop, as (gates, full runs, then both lists) a set, into `out`.
  // Returns how many numbers that takes, written or not.
  struct Wait { i32 gate, run; bool full; };
  i32 deadlocks(f64 since, i32 *out, i32 room) {
    std::vector<i32> edgeOut(G * 4, -1), edgeIn(G * 4, -1);
    for (i32 e = 0; e < NE; e++) { edgeOut[eSrc[e]] = eDst[e]; edgeIn[eDst[e]] = eSrc[e]; }
    std::vector<u8> stuck(G);
    for (i32 g = 0; g < G; g++) stuck[g] = !folded[g] && fired[g] < since;
    const f64 t = HD[HD_TICK];
    auto held = [&](i32 lane) { return inH[lane] || laneFold[lane] >= 0; };
    std::vector<std::vector<Wait>> adj(G);
    auto feeder = [&](i32 g, i32 lane) {
      const i32 i = runIn[lane];
      if (i >= 0) {
        if (head[i] == tail[i] && srcLane[i] >= 0) adj[g].push_back({ srcLane[i] >> 2, i, false });
      } else if (edgeIn[lane] >= 0) adj[g].push_back({ edgeIn[lane] >> 2, -1, false });
    };
    for (i32 g = 0; g < G; g++) {
      if (!stuck[g]) continue;
      const i32 b = g * 4, ni = nIn[g];
      bool blocked = false;
      for (i32 c = 0; c < 4; c++) {
        if (!(drains[g] >> c & 1) || !outH[b + c]) continue;
        blocked = true;
        const i32 i = runOut[b + c];
        if (i >= 0) {
          const bool open = head[i] == tail[i] || pos(&rs[i], tail[i] - 1, t, head[i], anchor[i]) >= D;
          if (!open && dstLane[i] >= 0) adj[g].push_back({ dstLane[i] >> 2, i, true });
        } else if (edgeOut[b + c] >= 0) adj[g].push_back({ edgeOut[b + c] >> 2, -1, false });
      }
      if (blocked || ni == 0) continue;
      if (rule[g] == 0) {
        for (i32 c = 0; c < ni; c++) if (!held(b + c)) feeder(g, b + c);
      } else if (rule[g] == 2) {
        const i32 ctl = sel[g * 3];
        if (!held(b + ctl)) feeder(g, b + ctl);
        else {
          const i32 want = inV[b + ctl] > 0 ? sel[g * 3 + 1] : sel[g * 3 + 2];
          if (!held(b + want)) feeder(g, b + want);
        }
      } else {
        i32 lane = -1, n = 0;
        for (i32 c = 0; c < ni; c++) if (runIn[b + c] >= 0 || edgeIn[b + c] >= 0) { lane = b + c; n++; }
        if (n == 1) feeder(g, lane);
      }
    }
    // Tarjan's strongly connected components, with a stack of its own.
    std::vector<i32> index(G, -1), low(G), stack, in(G, -1);
    std::vector<u8> on(G);
    std::vector<std::pair<i32, size_t>> work;
    i32 next = 0, size = 0, sets = 0;
    auto put = [&](i32 v) { if (size < room) out[size] = v; size++; };
    auto open = [&](i32 v) { index[v] = low[v] = next++; stack.push_back(v); on[v] = 1; work.push_back({ v, 0 }); };
    for (i32 s = 0; s < G; s++) {
      if (!stuck[s] || index[s] >= 0) continue;
      open(s);
      while (!work.empty()) {
        const i32 v = work.back().first;
        if (work.back().second < adj[v].size()) {
          const i32 w = adj[v][work.back().second++].gate;
          if (!stuck[w]) continue;
          if (index[w] < 0) open(w);
          else if (on[w]) low[v] = std::min(low[v], index[w]);
          continue;
        }
        work.pop_back();
        if (!work.empty()) { const i32 u = work.back().first; low[u] = std::min(low[u], low[v]); }
        if (low[v] != index[v]) continue;
        std::vector<i32> set, full;
        i32 w;
        do { w = stack.back(); stack.pop_back(); on[w] = 0; in[w] = sets; set.push_back(w); } while (w != v);
        bool loop = set.size() > 1;
        for (const Wait &x : adj[v]) loop |= x.gate == v;
        for (i32 g : set) for (const Wait &x : adj[g])
          if (in[x.gate] == sets && x.full && std::find(full.begin(), full.end(), x.run) == full.end()) full.push_back(x.run);
        sets++;
        if (!loop) continue;
        std::sort(set.begin(), set.end());
        put((i32)set.size()); put((i32)full.size());
        for (i32 g : set) put(g);
        for (i32 r : full) put(r);
      }
    }
    return size;
  }
};

API Sim *fs_new() { return new Sim(); }
API void fs_free(Sim *s) { delete s; }
// The packed records' sizes, for the caller to make room for.
API void fs_sizes(int *gs, int *rs) { *gs = (int)sizeof(Sim::GS); *rs = (int)sizeof(Sim::RS); }
// `at`, `host`: offsets of the two layout tables. Returns how many slots each
// read, for the caller to check against what it wrote.
API void fs_init(Sim *s, unsigned char *base, int at, int host, int *n, int *nHost) {
  s->BASE = base;
  *n = s->init((int *)(base + at));
  *nHost = s->init_host((int *)(base + host));
  s->wheel_clear();
}
API void fs_run(Sim *s, int n) { s->run(n); }
API int fs_press(Sim *s, int g, int delta) { return s->press(g, delta); }
API int fs_inject(Sim *s, int g, double code) { return s->inject(g, code); }
API int fs_resize(Sim *s, int i, int cells, int units) { return s->resize(i, cells, units); }
API int fs_deadlocks(Sim *s, double since, int *out, int room) { return s->deadlocks(since, out, room); }

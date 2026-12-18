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

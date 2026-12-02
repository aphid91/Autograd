// The board in WebGL2: what render.js's Canvas 2D board pass draws -- the
// background and grid, belts and their seeds, underground ends and spans,
// machine bodies, control overlays, glyphs, ports, items, and the inactive
// layers' washout -- as instanced quads shaded by distance fields. One draw
// per family, whatever the entity count: the CPU's per-frame work is
// filling a colour per instance, not building a path per shape.
//
// The shader renderer (see web/CLAUDE.md, "The GL renderer").
// Behind Dev > GL renderer, off by default. render.js calls draw() where it
// would have drawn the board and copies the result into its 2D canvas
// (drawImage), so everything after that point -- ghosts, the pixel
// overlay, bloom, keys on top, text, editing marks -- is still Canvas 2D,
// exactly as before.
//
import { span, prof } from "./prof.js";

// Geometry is uploaded once per board revision (or when the drawn lists
// change). Colours are worked out in the vertex shaders (statusColour(),
// shade()) from per-tick data -- each machine's resting state and the tick
// it last fired, each run's state and the tick it last acted -- and a
// table of layer tints, so a frame uploads only uniforms. Items are
// uploaded per frame (flow.js still places them).

const DIRS = "const vec2 DIRS[4] = vec2[4](vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(-1.0, 0.0), vec2(0.0, -1.0));";

// Shared by every vertex shader: an instance's world rect -> clip space.
// The quad is grown by half a device pixel each side so a shape narrower
// than a pixel still reaches a pixel centre and fades by its distance
// field rather than flickering in and out.
const VS_HEAD = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_corner;
uniform vec2 u_center;   // the camera's centre, in cells
uniform vec2 u_scale;    // 2 * zoom / size in CSS px: cells -> clip
uniform float u_px;      // one device pixel, in cells
${DIRS}
vec4 toClip(vec2 w) { return vec4((w - u_center) * u_scale, 0.0, 1.0); }

// --- status colours and the afterglow: main.js's gateStatus() and
// beltStatus(), per instance. Ticks are relative to the tick the data was
// filled at, so float32 keeps them exact.
uniform float u_at;         // the time on screen, in ticks past that
uniform float u_fade;       // glowTicks()
uniform float u_slug;       // glow sluggishness: a run's fade * (length / 10)^s
uniform float u_gateOn, u_beltOn, u_truthOn;
uniform vec3 u_gateStarved, u_gateBlocked, u_gateRun, u_gateRunF;
uniform vec3 u_beltEmpty, u_beltStalled, u_beltMove, u_beltMoveF;
uniform highp sampler2D u_segs;   // per run: state, last acted, truth, length
// --- layer tints: layerView() in main.js, per instance.
uniform highp sampler2D u_layers; // per layer id, two texels: tint rgb + k; colour hsv + active
uniform float u_layersOn, u_hueOn, u_solo;
const float HOLD = 2.0, LEVELS = 16.0;
float heat(float end, float fade) {
  float since = u_at - end;
  if (since < HOLD) return 1.0;
  if (!(fade > 0.0)) return 0.0;
  return max(0.0, floor(LEVELS * (1.0 - (since - HOLD) / fade) + 0.5)) / LEVELS;
}
vec3 rgb2hsv(vec3 c) {
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b)), d = mx - mn, h = 0.0;
  if (d > 0.0) {
    if (mx == c.r) h = mod((c.g - c.b) / d, 6.0);
    else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
    h = fract(h / 6.0);
  }
  return vec3(h, mx > 0.0 ? d / mx : 0.0, mx);
}
vec3 hsv2rgb(float h, float s, float v) {
  float i = mod(floor(h * 6.0), 6.0), f = h * 6.0 - floor(h * 6.0);
  float p = v * (1.0 - s), q = v * (1.0 - f * s), t = v * (1.0 - (1.0 - f) * s);
  if (i < 0.5) return vec3(v, t, p);
  if (i < 1.5) return vec3(q, v, p);
  if (i < 2.5) return vec3(p, v, t);
  if (i < 3.5) return vec3(p, q, v);
  if (i < 4.5) return vec3(t, p, v);
  return vec3(v, p, q);
}
// The layer's tint over c (a status colour or not), then the solo floor.
vec3 shade(float layer, vec3 c, bool isStatus) {
  if (u_layersOn < 0.5) return c;
  ivec2 at = ivec2(int(layer) * 2, 0);
  vec4 tint = texelFetch(u_layers, at, 0);
  vec4 hsva = texelFetch(u_layers, at + ivec2(1, 0), 0);
  if (tint.a > 0.0) {
    vec3 target = tint.rgb;
    if (u_hueOn > 0.5 && isStatus) {
      vec3 own = rgb2hsv(c);
      target = hsva.y < 0.02 ? vec3(own.z) : hsv2rgb(hsva.x, own.y, own.z);
    }
    c = mix(c, target, tint.a);
  }
  if (isStatus && u_solo > 0.0 && hsva.a > 0.5) {
    vec3 own = rgb2hsv(c);
    if (own.z < u_solo) c = hsv2rgb(own.x, own.y, u_solo);
  }
  return c;
}
// A run's colour: sid its run (0: none), base its own colour. tinted
// is whether anything recoloured it (a span's dots then wash to 0.7).
vec3 runColour(float sid, float layer, vec3 base, out bool tinted) {
  bool st = false;
  vec3 c = base;
  if (u_beltOn > 0.5 && sid > 0.0) {
    int i = int(sid);
    vec4 d = texelFetch(u_segs, ivec2(i % 1024, i / 1024), 0);
    if (d.x >= 0.0) {
      float fade = u_slug != 0.0 ? u_fade * pow(d.w / 10.0, u_slug) : u_fade;
      vec3 hot = u_truthOn > 0.5 && d.z < 0.5 ? u_beltMoveF : u_beltMove;
      c = mix(d.x < 0.5 ? u_beltEmpty : u_beltStalled, hot, heat(d.y, fade));
      st = true;
    }
  }
  tinted = st;
  if (u_layersOn > 0.5) {
    vec4 tint = texelFetch(u_layers, ivec2(int(layer) * 2, 0), 0);
    vec4 hsva = texelFetch(u_layers, ivec2(int(layer) * 2 + 1, 0), 0);
    tinted = tinted || tint.a > 0.0 || (st && u_solo > 0.0 && hsva.a > 0.5);
  }
  return shade(layer, c, st);
}
// A machine's: st.x its resting state (-1: no status colour), st.y the
// tick it last fired, st.z its truth bit.
vec3 gateColour(vec4 st, float layer, vec3 base) {
  bool on = u_gateOn > 0.5 && st.x >= 0.0;
  vec3 c = base;
  if (on) {
    vec3 hot = u_truthOn > 0.5 && st.z < 0.5 ? u_gateRunF : u_gateRun;
    c = st.x < 0.5 ? hot : mix(st.x < 1.5 ? u_gateStarved : u_gateBlocked, hot, heat(st.y, u_fade));
  }
  return shade(layer, c, on);
}
`;

const FS_HEAD = `#version 300 es
precision highp float;
uniform float u_px;
out vec4 o;
${DIRS}
float cover(float d) { return clamp(0.5 - d / u_px, 0.0, 1.0); }
// Coverage by a one-pixel box filter, which is what keeps a shape smaller
// than a pixel as faint as Canvas's coverage draws it (cover() alone gives
// anything under a pixel about half the pixel).
// A band of half width w, the pixel's centre at distance t from its middle:
float band(float t, float w) {
  float h = 0.5 * u_px;
  return clamp((min(t + h, w) - max(t - h, -w)) / u_px, 0.0, 1.0);
}
// An axis-aligned box, centre c, half size hw: exact under the box filter.
float boxCover(vec2 p, vec2 c, vec2 hw) { vec2 q = abs(p - c); return band(q.x, hw.x) * band(q.y, hw.y); }
// A filled shape of distance d whose narrowest half extent is r.
float area(float d, float r) { return cover(d) * min(1.0, 2.0 * r / u_px); }
float segd(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-9), 0.0, 1.0);
  return length(pa - ba * h);
}
float boxd(vec2 p, vec2 c, vec2 hw) {
  vec2 q = abs(p - c) - hw;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}
float rboxd(vec2 p, vec2 c, vec2 hw, float r) {
  vec2 q = abs(p - c) - hw + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
// Paint colour c with coverage a over o (premultiplied blending is set up
// by the caller: one, one-minus-src-alpha).
void over(inout vec4 acc, vec3 c, float a) { acc = vec4(c * a, a) + acc * (1.0 - a); }
// A ">" along f at centre c, half size s, stroke half-width w: the
// Canvas chevron()'s three points.
float chevd(vec2 p, vec2 c, vec2 f, float s) {
  vec2 sd = vec2(-f.y, f.x);
  vec2 a = c - f * s + sd * s, b = c + f * s * 0.6, e = c - f * s - sd * s;
  return min(segd(p, a, b), segd(p, b, e));
}
`;

// --- background: the void, the board, the grid; and, in mode 1, the border.
const BG_VS = `${VS_HEAD}
out vec2 v_w;
uniform vec2 u_half;     // half the screen, in cells
void main() {
  vec2 w = u_center + (a_corner * 2.0 - 1.0) * u_half;
  v_w = w;
  gl_Position = vec4(a_corner * 2.0 - 1.0, 0.0, 1.0);
}`;
const BG_FS = `${FS_HEAD}
in vec2 v_w;
uniform vec2 u_board;    // width, height in cells
uniform vec3 u_void, u_bg, u_grid, u_gridMajor, u_border;
uniform float u_gridA;   // 0: no grid
uniform float u_cssPx;   // one CSS pixel, in cells
uniform int u_mode;      // 0 background, 1 border
void main() {
  vec2 p = v_w;
  if (u_mode == 1) {
    // strokeRect(0, 0, W, H), 2 CSS px wide, centred on the edge.
    float a = band(abs(boxd(p, u_board * 0.5, u_board * 0.5)), u_cssPx);
    if (a <= 0.0) discard;
    o = vec4(u_border * a, a);
    return;
  }
  bool inside = p.x >= 0.0 && p.y >= 0.0 && p.x <= u_board.x && p.y <= u_board.y;
  vec4 acc = vec4(inside ? u_bg : u_void, 1.0);
  if (inside && u_gridA > 0.0) {
    // One-CSS-pixel lines on every cell edge, the major ones every 8.
    vec2 n = floor(p + 0.5);
    vec2 f = abs(p - n);
    float lx = band(f.x, 0.5 * u_cssPx), ly = band(f.y, 0.5 * u_cssPx);
    bool mx = mod(n.x, 8.0) == 0.0, my = mod(n.y, 8.0) == 0.0;
    float minor = max(mx ? 0.0 : lx, my ? 0.0 : ly);
    float major = max(mx ? lx : 0.0, my ? ly : 0.0);
    over(acc, u_grid, minor * u_gridA);
    over(acc, u_gridMajor, major * u_gridA);
  }
  o = acc;
}`;

// --- belts: one instance per belt cell.
// a_i0: x, y, dir, inDir (-1: none); a_i1: seed sign; a_col: its colour.
const BELT_VS = `${VS_HEAD}
layout(location = 1) in vec4 a_i0;
layout(location = 2) in float a_i1;
layout(location = 4) in vec2 a_run;      // run id, layer id
uniform vec3 u_base;
out vec2 v_p;
flat out vec4 v_i0;
flat out float v_seed;
flat out vec4 v_col;
void main() {
  vec2 c = a_corner * (1.0 + u_px) - 0.5 * u_px;
  v_p = c;
  bool tinted;
  v_i0 = a_i0; v_seed = a_i1; v_col = vec4(runColour(a_run.x, a_run.y, u_base, tinted), 1.0);
  gl_Position = toClip(a_i0.xy + c);
}`;
const BELT_FS = `${FS_HEAD}
in vec2 v_p;
flat in vec4 v_i0;
flat in float v_seed;
flat in vec4 v_col;
uniform float u_width;      // the spine's half width
uniform float u_solid;      // 1: a solid square (solid belts below)
uniform float u_chev;       // chevron half size, 0 for none
uniform float u_chevA;      // their opacity
uniform vec3 u_chevCol;
uniform vec4 u_seedPos, u_seedNeg;   // 0 alpha: seed tint off
void main() {
  vec2 p = v_p;
  vec4 acc = vec4(0.0);
  if (v_seed != 0.0) {
    vec4 s = v_seed > 0.0 ? u_seedPos : u_seedNeg;
    over(acc, s.rgb, s.a * boxCover(p, vec2(0.5), vec2(0.5)));
  }
  vec2 c = vec2(0.5);
  vec2 f = DIRS[int(v_i0.z)];
  if (u_solid > 0.5) {
    over(acc, v_col.rgb, boxCover(p, c, vec2(0.3)));
  } else {
    vec2 i = v_i0.w >= 0.0 ? DIRS[int(v_i0.w)] : -f;
    float t = min(segd(p, c + i * 0.5, c), segd(p, c, c + f * 0.5));
    over(acc, v_col.rgb, band(t, u_width));
    if (u_chev > 0.0) over(acc, u_chevCol, u_chevA * band(chevd(p, c, f, u_chev), 0.03));
  }
  if (acc.a <= 0.0) discard;
  o = acc;
}`;

// --- underground ends: a funnel, narrowing toward the buried side, a dark
// bar across its mouth and a chevron. a_i0: x, y, dir, exit; a_col.
const UNDER_VS = BELT_VS.replace("layout(location = 2) in float a_i1;", "").replace("v_seed = a_i1;", "v_seed = 0.0;");
const UNDER_FS = `${FS_HEAD}
in vec2 v_p;
flat in vec4 v_i0;
flat in float v_seed;
flat in vec4 v_col;
uniform vec3 u_dark, u_chevCol;
uniform float u_chev, u_chevA;
// FUNNEL in render.js.
const float HALF = 0.38, WIDE = 0.38, NARROW = 0.2, BAR = 0.08;
float trap(vec2 q, float a0, float a1, float w0, float w1) {
  // q: (along, across). Half widths w0 at along a0, w1 at a1.
  float t = clamp((q.x - a0) / (a1 - a0), 0.0, 1.0);
  float w = mix(w0, w1, t);
  float slope = (w1 - w0) / (a1 - a0);
  float dAcross = (abs(q.y) - w) / sqrt(1.0 + slope * slope);
  float dAlong = max(a0 - q.x, q.x - a1);
  return max(dAcross, dAlong);
}
void main() {
  vec2 p = v_p;
  vec2 f = DIRS[int(v_i0.z)];
  float s = v_i0.w > 0.5 ? -1.0 : 1.0;
  vec2 ax = f * s, sx = vec2(-ax.y, ax.x);
  vec2 d = p - 0.5;
  vec2 q = vec2(dot(d, ax), dot(d, sx));
  vec4 acc = vec4(0.0);
  over(acc, v_col.rgb, area(trap(q, -HALF, HALF, WIDE, NARROW), 0.3));
  over(acc, u_dark, area(trap(q, HALF - 2.0 * BAR, HALF, NARROW + 0.03, NARROW), BAR));
  if (u_chev > 0.0) over(acc, u_chevCol, u_chevA * band(chevd(p, vec2(0.5), f, u_chev), 0.035));
  if (acc.a <= 0.0) discard;
  o = acc;
}`;

// --- dots: the buried tiles of a paired span, and the items.
// a_i0: x, y (the centre), kind/sign, radius; a_col.
const DOT_VS = `${VS_HEAD}
layout(location = 1) in vec4 a_i0;
layout(location = 3) in vec4 a_col;
layout(location = 4) in vec2 a_run;
uniform int u_span;         // 1: a span's dot, coloured by its run
uniform vec3 u_base, u_dot; // the underground's own colour; the dots' own
out vec2 v_p;
flat out vec4 v_i0;
flat out vec4 v_col;
void main() {
  float r = a_i0.w + u_px;
  vec2 c = (a_corner * 2.0 - 1.0) * r;
  v_p = c;
  v_i0 = a_i0; v_col = a_col;
  if (u_span == 1) {
    bool tinted;
    vec3 rc = runColour(a_run.x, a_run.y, u_base, tinted);
    v_col = tinted ? vec4(rc, 0.7) : vec4(u_dot, 1.0);
  }
  gl_Position = toClip(a_i0.xy + c);
}`;
const DOT_FS = `${FS_HEAD}
in vec2 v_p;
flat in vec4 v_i0;
flat in vec4 v_col;
uniform int u_mode;        // 0 span dots, 1 item discs, 2 item squares
uniform float u_ring;      // the ring's width
uniform vec3 u_fill;       // an item's interior
void main() {
  float r = v_i0.w;
  vec4 acc = vec4(0.0);
  if (u_mode == 2) {
    over(acc, v_col.rgb, boxCover(v_p, vec2(0.0), vec2(r)));
  } else {
    float l = length(v_p);
    over(acc, v_col.rgb, v_col.a * band(l, r) * min(1.0, 2.0 * r / u_px));
    float ri = r - u_ring;
    if (u_mode == 1) over(acc, u_fill, band(l, ri) * min(1.0, 2.0 * ri / u_px));
  }
  if (acc.a <= 0.0) discard;
  o = acc;
}`;

// --- machines: one instance per machine, drawn twice -- the body (mode 0)
// and, after the overlays, the glyph (mode 1).
// a_i0: x, y, w, h; a_i1: glyph id, flags, 0, 0; a_col: its colour, alpha 0
// when pressed (a button sunk under a finger).
const STRUCT_VS = `${VS_HEAD}
layout(location = 1) in vec4 a_i0;
layout(location = 2) in vec4 a_i1;
layout(location = 3) in vec4 a_col;      // its own colour
layout(location = 5) in vec4 a_st;       // resting state (-1 none), last fired, truth, pressed
out vec2 v_p;
flat out vec4 v_i0;
flat out vec4 v_i1;
flat out vec4 v_col;
void main() {
  vec2 c = a_corner * (a_i0.zw + u_px) - 0.5 * u_px;
  v_p = c;
  v_i0 = a_i0; v_i1 = a_i1;
  v_col = vec4(gateColour(a_st, a_i1.z, a_col.rgb), a_st.w > 0.5 ? 0.0 : 1.0);
  gl_Position = toClip(a_i0.xy + c);
}`;
const STRUCT_FS = `${FS_HEAD}
in vec2 v_p;
flat in vec4 v_i0;
flat in vec4 v_i1;
flat in vec4 v_col;
uniform int u_mode;
uniform float u_corner;     // View > corner radius
uniform float u_edge;       // the body edge's half width
uniform vec4 u_pressed;
uniform vec3 u_mark, u_buttonMark;
uniform float u_full;       // glyphs at this zoom
uniform float u_keysFree;   // keys' glyphs at every zoom
uniform float u_labels;     // Source values shown
uniform float u_keyInk;     // keys take status colours: light ink
uniform float u_gScale, u_gWeight;
// glyphs.js: MARK_RADIUS, MARK_THICK.
const float MR = 0.26, MT = 0.045;
float glyph(int id, vec2 p, float r, float t, out float fill) {
  float s = 1e9, fl = 1e9;
  if (id == 1) { s = min(segd(p, vec2(-r, 0), vec2(r, 0)), segd(p, vec2(0, -r), vec2(0, r))); }
  else if (id == 2) { float a = r * 0.70710678; s = min(segd(p, vec2(-a, -a), vec2(a, a)), segd(p, vec2(-a, a), vec2(a, -a))); }
  else if (id == 3) { s = min(min(segd(p, vec2(-r, r), vec2(r, r)), segd(p, vec2(r, r), vec2(-r, -r))), segd(p, vec2(-r, -r), vec2(r, -r))); }
  else if (id == 4) { fl = length(p) - max(t * 2.0, r * 0.35); }
  else if (id == 5) { float g = r * 0.55; s = segd(p, vec2(-r, 0), vec2(r, 0));
                      fl = min(length(p - vec2(0, g)), length(p + vec2(0, g))) - t * 1.5; }
  else if (id == 6) { float k = r * 0.55;
                      for (int j = 0; j < 2; j++) { float ox = (j == 0 ? -k : k) * 0.9;
                        s = min(s, min(segd(p, vec2(ox - k, k), vec2(ox + k, 0)), segd(p, vec2(ox + k, 0), vec2(ox - k, -k)))); } }
  else if (id == 7) { s = min(min(segd(p, vec2(0, r), vec2(0, -r)), segd(p, vec2(0, -r), vec2(r * 0.6, -r * 0.4))), segd(p, vec2(0, -r), vec2(-r * 0.6, -r * 0.4))); }
  else if (id == 8 || id == 9) { float k = id == 9 ? -1.0 : 1.0;
                      s = min(min(segd(p, vec2(-r, k * r), vec2(0)), segd(p, vec2(r, k * r), vec2(0))), segd(p, vec2(0), vec2(0, -k * r))); }
  else if (id == 10) { float k = r * 0.36, g = r * 0.14, x0 = -(5.0 * k + 4.0 * g) * 0.5;
                      for (int row = 0; row < 2; row++) { float y = r * 0.5 - float(row) * (k + g);
                        for (int c = 0; c < 5; c++) fl = min(fl, boxd(p, vec2(x0 + float(c) * (k + g) + k * 0.5, y), vec2(k * 0.5))); }
                      float w = 3.0 * k + 2.0 * g;
                      fl = min(fl, boxd(p, vec2(x0 + (k + g) + w * 0.5, r * 0.5 - 2.0 * (k + g)), vec2(w * 0.5, k * 0.5))); }
  else if (id == 11) { float k = r * 0.9; s = abs(boxd(p, vec2(0), vec2(k))); fl = length(p) - r * 0.5; }
  fill = fl;
  return s;
}
void main() {
  vec2 p = v_p, wh = v_i0.zw;
  if (p.x < -u_px || p.y < -u_px || p.x > wh.x + u_px || p.y > wh.y + u_px) discard;
  vec4 acc = vec4(0.0);
  int flags = int(v_i1.y);
  bool button = (flags & 1) != 0, hasEmit = (flags & 2) != 0, isKey = (flags & 4) != 0;
  if (u_mode == 0) {
    const float inset = 0.05;
    vec2 hw = wh * 0.5 - inset;
    float r = min(u_corner, min(hw.x, hw.y));
    float d = rboxd(p, wh * 0.5, hw, r);
    float a = min(cover(d), boxCover(p, wh * 0.5, hw));
    over(acc, v_col.rgb, a);
    if (v_col.a < 0.5) over(acc, u_pressed.rgb, u_pressed.a * a);
    over(acc, v_col.rgb * 0.6, band(abs(d), u_edge) * min(1.0, 2.0 * min(hw.x, hw.y) / u_px));
  } else {
    bool keyFree = isKey && u_keysFree > 0.5;
    bool shown = (u_full > 0.5 || keyFree) && !(hasEmit && (keyFree || (u_labels > 0.5 && u_full > 0.5)));
    int id = int(v_i1.x);
    if (!shown || id == 0) discard;
    float s = min(wh.x, wh.y);
    float fl, t = MT * s * u_gWeight;
    float st = glyph(id, p - wh * 0.5, MR * s * u_gScale, t, fl);
    float a = max(band(st, t), area(fl, 1.5 * t));
    over(acc, button && u_keyInk < 0.5 ? u_buttonMark : u_mark, a);
  }
  if (acc.a <= 0.0) discard;
  o = acc;
}`;

// --- control overlays: a belt-wide strip straight through a machine's cell.
// a_i0: x, y, axis dir, 0.
const PASS_VS = `${VS_HEAD}
layout(location = 1) in vec4 a_i0;
out vec2 v_p;
flat out vec4 v_i0;
void main() {
  vec2 c = a_corner * (1.0 + u_px) - 0.5 * u_px;
  v_p = c;
  v_i0 = a_i0;
  gl_Position = toClip(a_i0.xy + c);
}`;
const PASS_FS = `${FS_HEAD}
in vec2 v_p;
flat in vec4 v_i0;
uniform float u_w, u_edgeW;
uniform vec3 u_col, u_edgeCol, u_chevCol;
uniform float u_chev, u_chevA;
void main() {
  vec2 p = v_p;
  if (p.x < 0.0 || p.y < 0.0 || p.x > 1.0 || p.y > 1.0) discard;
  vec2 f = DIRS[int(v_i0.z)];
  // Butt-ended along the axis (the cell's own edges clip it).
  float d = abs(dot(p - 0.5, vec2(-f.y, f.x)));
  vec4 acc = vec4(0.0);
  if (u_edgeW > 0.0) over(acc, u_edgeCol, band(d, u_w + u_edgeW));
  over(acc, u_col, band(d, u_w));
  if (u_chev > 0.0) over(acc, u_chevCol, u_chevA * band(chevd(p, vec2(0.5), f, u_chev), 0.03));
  if (acc.a <= 0.0) discard;
  o = acc;
}`;

// --- ports: a small triangle on a face, in or out. a_i0: x, y, face, inward.
const PORT_FS = `${FS_HEAD}
in vec2 v_p;
flat in vec4 v_i0;
uniform vec3 u_in, u_out;
uniform vec4 u_edgeCol;
uniform float u_edgeW;     // half width, 0 for none
uniform float u_k;         // Dev > port size
float tri(vec2 p, vec2 a, vec2 b, vec2 c) {
  // Signed distance to a triangle (Inigo Quilez).
  vec2 e0 = b - a, e1 = c - b, e2 = a - c;
  vec2 v0 = p - a, v1 = p - b, v2 = p - c;
  vec2 pq0 = v0 - e0 * clamp(dot(v0, e0) / dot(e0, e0), 0.0, 1.0);
  vec2 pq1 = v1 - e1 * clamp(dot(v1, e1) / dot(e1, e1), 0.0, 1.0);
  vec2 pq2 = v2 - e2 * clamp(dot(v2, e2) / dot(e2, e2), 0.0, 1.0);
  float s = sign(e0.x * e2.y - e0.y * e2.x);
  vec2 d = min(min(vec2(dot(pq0, pq0), s * (v0.x * e0.y - v0.y * e0.x)),
                   vec2(dot(pq1, pq1), s * (v1.x * e1.y - v1.y * e1.x))),
                   vec2(dot(pq2, pq2), s * (v2.x * e2.y - v2.y * e2.x)));
  return -sqrt(d.x) * sign(d.y);
}
void main() {
  vec2 p = v_p;
  vec2 f = DIRS[int(v_i0.z)];
  bool inward = v_i0.w > 0.5;
  vec2 e = vec2(0.5) + f * 0.45;
  vec2 side = vec2(-f.y, f.x) * 0.11 * u_k;
  float dd = 0.135 * u_k;
  vec2 tip = inward ? e - f * dd : e;
  vec2 base = inward ? e : e - f * dd;
  float d = tri(p, base + side, tip, base - side);
  vec4 acc = vec4(0.0);
  over(acc, inward ? u_in : u_out, area(d, 0.06 * u_k));
  if (u_edgeW > 0.0) over(acc, u_edgeCol.rgb, u_edgeCol.a * band(abs(d), u_edgeW));
  if (acc.a <= 0.0) discard;
  o = acc;
}`;

// --- the washout, over everything drawn so far: an inactive layer's cells
// drained of colour (Canvas's "saturation" composite with grey, at 0.9) and
// then darkened (rgba(24, 24, 29, 0.6)). A full-screen pass reading the
// board's picture and a cell mask.
const DIM_VS = BG_VS;
const DIM_FS = `${FS_HEAD}
in vec2 v_w;
uniform sampler2D u_src;
uniform sampler2D u_cells;   // R8: the mask holds 1, which reads back as 1/255
uniform vec2 u_board;
uniform vec2 u_size;         // the target, in device px
uniform vec4 u_dark;
uniform float u_desat;
void main() {
  vec4 c = texelFetch(u_src, ivec2(gl_FragCoord.xy), 0);
  vec2 p = floor(v_w);
  if (p.x >= 0.0 && p.y >= 0.0 && p.x < u_board.x && p.y < u_board.y &&
      texelFetch(u_cells, ivec2(p), 0).r > 0.0) {
    float l = dot(c.rgb, vec3(0.3, 0.59, 0.11));
    c.rgb = mix(c.rgb, vec3(l), u_desat);
    c.rgb = mix(c.rgb, u_dark.rgb, u_dark.a);
  }
  o = c;
}`;

const GLYPH_IDS = { plus: 1, cross: 2, zed: 3, dot: 4, divide: 5, chevrons: 6, arrow_down: 7, wye: 8, wye_down: 9, keys: 10, button: 11 };

// "#rrggbb", "rgb(r,g,b)" or "rgba(r,g,b,a)" -> [r, g, b, a] in 0..1.
const cssCache = new Map();
export function cssRgba(s) {
  let c = cssCache.get(s);
  if (c) return c;
  c = [0.5, 0.5, 0.5, 1];
  if (s[0] === "#") {
    const n = parseInt(s.slice(1, 7), 16);
    c = [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255, 1];
  } else {
    const m = s.match(/rgba?\(([^)]*)\)/);
    if (m) {
      const v = m[1].split(",").map(Number);
      c = [v[0] / 255, v[1] / 255, v[2] / 255, v.length > 3 ? v[3] : 1];
    }
  }
  if (cssCache.size > 4096) cssCache.clear();
  cssCache.set(s, c);
  return c;
}

function compile(gl, vs, fs) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`glboard: ${gl.getShaderInfoLog(s)}\n${src.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n")}`);
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`glboard: ${gl.getProgramInfoLog(p)}`);
  const u = new Proxy({}, { get: (o, k) => (k in o ? o[k] : (o[k] = gl.getUniformLocation(p, k))) });
  return { p, u };
}

// One instanced family: a static attribute buffer (or two) and a dynamic
// colour buffer, in a VAO over the shared unit quad.
class Family {
  constructor(gl, quad, layout) {
    this.gl = gl;
    this.n = 0;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.bufs = {};
    for (const [loc, size, type] of layout) {
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.enableVertexAttribArray(loc);
      if (type === "u8") gl.vertexAttribPointer(loc, size, gl.UNSIGNED_BYTE, true, 0, 0);
      else gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(loc, 1);
      this.bufs[loc] = b;
    }
    gl.bindVertexArray(null);
  }
  upload(loc, data, dynamic = false) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bufs[loc]);
    gl.bufferData(gl.ARRAY_BUFFER, data, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
  }
  draw(prog) {
    if (!this.n) return;
    const gl = this.gl;
    gl.useProgram(prog.p);
    gl.bindVertexArray(this.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
  }
}

const rgb = (c) => [c[0], c[1], c[2]];

export class GLBoard {
  // Throws if WebGL2 is not there; the caller then stays on Canvas 2D.
  constructor() {
    const canvas = this.canvas = document.createElement("canvas");
    const gl = this.gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: true, preserveDrawingBuffer: false });
    if (!gl) throw new Error("no WebGL2");
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener("webglcontextrestored", () => { this.lost = false; this.init(); });
    this.init();
  }

  init() {
    const gl = this.gl;
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.prog = {
      bg: compile(gl, BG_VS, BG_FS),
      belt: compile(gl, BELT_VS, BELT_FS),
      under: compile(gl, UNDER_VS, UNDER_FS),
      dot: compile(gl, DOT_VS, DOT_FS),
      struct: compile(gl, STRUCT_VS, STRUCT_FS),
      pass: compile(gl, PASS_VS, PASS_FS),
      port: compile(gl, PASS_VS, PORT_FS),
      dim: compile(gl, DIM_VS, DIM_FS),
    };
    const F = (layout) => new Family(gl, this.quad, layout);
    this.fam = {
      bg: F([]),
      belts: F([[1, 4, "f"], [2, 1, "f"], [4, 2, "f"]]),
      unders: F([[1, 4, "f"], [4, 2, "f"]]),
      spans: F([[1, 4, "f"], [4, 2, "f"]]),
      structs: F([[1, 4, "f"], [2, 4, "f"], [3, 4, "u8"], [5, 4, "f"]]),
      pass: F([[1, 4, "f"]]),
      ports: F([[1, 4, "f"]]),
      items: F([[1, 4, "f"], [3, 4, "u8"]]),
    };
    this.fam.bg.n = 1;
    // Per-run data (RGBA32F, 1024 wide, indexed by run id) and the layer
    // table (two texels per layer id), sampled in the vertex shaders.
    const tex = () => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1, 1, 0, gl.RGBA, gl.FLOAT, new Float32Array(4));
      return t;
    };
    this.segTex = tex();
    this.layerTex = tex();
    this.statusKey = null;
    this.layerKey = null;
    this.geomKey = null;
    this.fbo = null;
    this.cellTex = null;
    this.cellSrc = null;
  }

  // Geometry, rebuilt only when what is drawn changed.
  build(board, lists, opts) {
    const { belts, unders, structs } = lists;
    const T = board.T;
    const fam = this.fam;
    // Each cell's run (0: none) and each entity's layer: per instance, fixed
    // until the next rebuild (the board's revision, the sim, layersRev).
    const segAt = opts.sim?.segAt, W = board.width;
    const sidAt = (x, y) => (segAt ? segAt[y * W + x] || 0 : 0);
    const layerOf = (row) => (row === undefined ? 0 : board.layerOf(row));
    // Belts.
    {
      const n = belts.length, i0 = new Float32Array(n * 4), i1 = new Float32Array(n), run = new Float32Array(n * 2);
      for (let k = 0; k < n; k++) {
        const b = belts[k];
        i0.set([b.x, b.y, b.dir, b.inDir >= 0 ? b.inDir : -1], k * 4);
        i1[k] = b.seed || 0;
        run[k * 2] = sidAt(b.x, b.y); run[k * 2 + 1] = layerOf(b.row);
      }
      fam.belts.upload(1, i0); fam.belts.upload(2, i1); fam.belts.upload(4, run);
      this.beltRuns = run;   // (run id, layer) per belt: kept for tests to check against the sim
      fam.belts.n = n;
    }
    // Underground ends, and the dots over each paired span.
    {
      const n = unders.length, i0 = new Float32Array(n * 4), run = new Float32Array(n * 2);
      const dots = [], dotRun = [];
      const S = T.cell.DIR_STEPS;
      for (let k = 0; k < n; k++) {
        const u = unders[k];
        i0.set([u.x, u.y, u.dir, u.exit ? 1 : 0], k * 4);
        const sid = sidAt(u.x, u.y), layer = layerOf(u.row);
        run[k * 2] = sid; run[k * 2 + 1] = layer;
        if (!u.span) continue;
        const [ex, ey] = u.span, f = S[u.dir];
        const m = Math.abs(ex - u.x) + Math.abs(ey - u.y);
        for (let j = 1; j < m; j++) { dots.push(u.x + f[0] * j + 0.5, u.y + f[1] * j + 0.5, 0, 0.07); dotRun.push(sid, layer); }
      }
      fam.unders.upload(1, i0); fam.unders.upload(4, run); fam.unders.n = n;
      fam.spans.upload(1, new Float32Array(dots)); fam.spans.upload(4, new Float32Array(dotRun)); fam.spans.n = dotRun.length / 2;
    }
    // Machines, their overlays and their ports.
    {
      const n = structs.length, i0 = new Float32Array(n * 4), i1 = new Float32Array(n * 4), col = new Uint8Array(n * 4);
      const pass = [], ports = [];
      const buttons = [];
      for (let k = 0; k < n; k++) {
        const s = structs[k], td = T.types[s.type];
        i0.set([s.x, s.y, s.w, s.h], k * 4);
        const isKey = !!opts.keyTypes?.has(s.type);
        const flags = (s.button ? 1 : 0) | (s.emit !== null && s.emit !== undefined ? 2 : 0) | (isKey ? 4 : 0);
        i1.set([GLYPH_IDS[td.glyph] || 0, flags, layerOf(s.row), 0], k * 4);
        // Its own colour. (Canvas tints an ASCII source from the Source's
        // blue; here from its lime, which is what it is wearing.)
        const c = (s.ascii && td.name === "source" ? opts.ASCII_COLOUR : td.colour) || [0.5, 0.5, 0.5];
        col.set([c[0] * 255, c[1] * 255, c[2] * 255, 255], k * 4);
        if (s.button && s.row !== undefined) buttons.push(k);
        for (const [lx, ly, a] of s.o.pass) pass.push(s.x + lx, s.y + ly, a, 0);
        for (const [lx, ly, f] of s.o.inputs) ports.push(s.x + lx, s.y + ly, f, 1);
        for (const [lx, ly, f] of s.o.outputs) ports.push(s.x + lx, s.y + ly, f, 0);
      }
      fam.structs.upload(1, i0); fam.structs.upload(2, i1); fam.structs.upload(3, col); fam.structs.n = n;
      fam.pass.upload(1, new Float32Array(pass)); fam.pass.n = pass.length / 4;
      fam.ports.upload(1, new Float32Array(ports)); fam.ports.n = ports.length / 4;
      this.stArr = new Float32Array(n * 4);
      this.buttons = buttons;
    }
    this.lists = lists;
    this.statusKey = null;   // the per-instance status is laid out by instance
  }

  // The per-tick status: each machine's resting state, the tick it last
  // fired and its truth bit (per instance), and each run's (per run id) --
  // refilled only when the sim's state or the settings that read it move
  // (`st.key`), never per frame. Ticks are stored relative to `base`, the
  // tick it was filled at, so float32 holds them exactly.
  status(st) {
    const gl = this.gl, structs = this.lists.structs;
    const pressed = this.pressedNow();
    const pkey = pressed ? pressed.join(",") : "";
    if (st && st.key === this.statusKey && pkey === this.pressedKey) return;
    const arr = this.stArr, n = structs.length;
    if (st && st.key !== this.statusKey) {
      const s = st.sim, base = st.base, states = st.gateOn ? st.gateStates() : null;
      const rel = (t) => Math.max(-1e7, Math.min(1e7, t - base));
      for (let k = 0; k < n; k++) {
        const row = structs[k].row;
        const state = row === undefined || !states ? undefined : states.get(row);
        arr[k * 4] = state === undefined ? -1 : state;
        arr[k * 4 + 1] = row === undefined ? -1e7 : rel(s.fired[row]);
        arr[k * 4 + 2] = row === undefined ? 1 : s.truth[row];
      }
      if (st.beltOn) {
        const { data, count } = st.segData();
        const rows = Math.max(1, Math.ceil(count / 1024));
        const padded = data.length === rows * 1024 * 4 ? data : (() => { const p = new Float32Array(rows * 1024 * 4); p.set(data); return p; })();
        gl.bindTexture(gl.TEXTURE_2D, this.segTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1024, rows, 0, gl.RGBA, gl.FLOAT, padded);
      }
      this.statusKey = st.key;
    } else if (!st && this.statusKey !== "none") {
      for (let k = 0; k < n; k++) { arr[k * 4] = -1; arr[k * 4 + 1] = -1e7; arr[k * 4 + 2] = 1; }
      this.statusKey = "none";
    }
    for (const k of this.buttons) arr[k * 4 + 3] = 0;
    if (pressed) for (const k of pressed) arr[k * 4 + 3] = 1;
    this.pressedKey = pkey;
    this.fam.structs.upload(5, arr, true);
  }

  // The buttons sunk under a finger (instance indices), or null.
  pressedNow() {
    const lit = this.litSim;
    if (!lit || !this.buttons.length) return null;
    const structs = this.lists.structs, out = [];
    for (const k of this.buttons) if (lit.buttonLit(structs[k].row)) out.push(k);
    return out.length ? out : null;
  }

  // The layer table: per layer id, its tint (rgb, amount; amount 0 when it
  // does not tint) and its colour's hsv with whether it is active.
  layers(lt) {
    if (!lt || lt.key === this.layerKey) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.layerTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, Math.max(1, lt.data.length / 4), 1, 0, gl.RGBA, gl.FLOAT, lt.data);
    this.layerKey = lt.key;
  }

  // `items`: Float32Array of x, y, sign (+1 / -1) triples, or null.
  setItems(pts, n) {
    const f = this.fam.items;
    const i0 = this.itemI0 && this.itemI0.length >= n * 4 ? this.itemI0 : (this.itemI0 = new Float32Array(Math.max(1024, n * 8)));
    const col = this.itemCol && this.itemCol.length >= n * 4 ? this.itemCol : (this.itemCol = new Uint8Array(Math.max(1024, n * 8)));
    const pos = this.itemColours[0], neg = this.itemColours[1];
    for (let k = 0; k < n; k++) {
      i0[k * 4] = pts[k * 3]; i0[k * 4 + 1] = pts[k * 3 + 1]; i0[k * 4 + 2] = pts[k * 3 + 2]; i0[k * 4 + 3] = this.itemR;
      const c = pts[k * 3 + 2] > 0 ? pos : neg;
      col[k * 4] = c[0] * 255; col[k * 4 + 1] = c[1] * 255; col[k * 4 + 2] = c[2] * 255; col[k * 4 + 3] = 255;
    }
    f.upload(1, i0.subarray(0, n * 4), true);
    f.upload(3, col.subarray(0, n * 4), true);
    f.n = n;
  }

  // Draw the board into this.canvas at `w` x `h` device px. `p` carries
  // everything render.js knows: the camera, the lists, the tints, LOD
  // decisions and the look.
  draw(board, p) {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return false;
    const { w, h } = p;
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }

    const key = p.geomKey;
    if (!this.geomKey || key.some((v, i) => v !== this.geomKey[i])) {
      this.build(board, p.getLists(), p);
      this.geomKey = key;
    }
    this.litSim = p.litSim;
    span("status", () => this.status(p.status));
    this.layers(p.layerTable);
    this.itemColours = [cssRgba(p.COL.itemPos), cssRgba(p.COL.itemNeg)];
    this.itemR = p.itemDots ? p.ITEM.r * 0.8 : p.ITEM.r;
    if (p.items) this.setItems(p.items, p.itemCount); else this.fam.items.n = 0;

    // Render into an offscreen target when the washout needs to read it back.
    const dim = p.dimCells;
    if (dim) this.ensureTarget(w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dim ? this.fbo : null);
    gl.viewport(0, 0, w, h);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    const z = p.zoom, dpr = p.dpr, px = 1 / (z * dpr), cssPx = 1 / z;
    const COL = p.COL;
    // The status and tint uniforms (statusColour() and shade()); a program
    // that does not use them has no such uniform and the calls do nothing.
    const st = p.status, lt = p.layerTable, pal = st?.palette;
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.segTex);
    gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.layerTex);
    gl.activeTexture(gl.TEXTURE0);
    const common = (prog) => {
      const u = prog.u;
      gl.useProgram(prog.p);
      gl.uniform2f(u.u_center, p.cx, p.cy);
      gl.uniform2f(u.u_scale, 2 * z / p.cw, 2 * z / p.ch);
      gl.uniform1f(u.u_px, px);
      // Set for every program: a uniform a shader does not use was compiled
      // out and its location is null, which WebGL ignores. (Guarding on
      // u_segs skipped the machines, whose shader never reads it.)
      {
        gl.uniform1i(u.u_segs, 2);
        gl.uniform1i(u.u_layers, 3);
        gl.uniform1f(u.u_at, st ? st.at - st.base : 0);
        gl.uniform1f(u.u_fade, st ? st.fade : 0);
        gl.uniform1f(u.u_slug, st ? st.slug : 0);
        gl.uniform1f(u.u_gateOn, st?.gateOn ? 1 : 0);
        gl.uniform1f(u.u_beltOn, st?.beltOn ? 1 : 0);
        gl.uniform1f(u.u_truthOn, st?.truthOn ? 1 : 0);
        if (pal) {
          gl.uniform3fv(u.u_gateStarved, pal.gateStarved); gl.uniform3fv(u.u_gateBlocked, pal.gateBlocked);
          gl.uniform3fv(u.u_gateRun, pal.gateRun); gl.uniform3fv(u.u_gateRunF, pal.gateRunF);
          gl.uniform3fv(u.u_beltEmpty, pal.beltEmpty); gl.uniform3fv(u.u_beltStalled, pal.beltStalled);
          gl.uniform3fv(u.u_beltMove, pal.beltMove); gl.uniform3fv(u.u_beltMoveF, pal.beltMoveF);
        }
        gl.uniform1f(u.u_layersOn, lt ? 1 : 0);
        gl.uniform1f(u.u_hueOn, lt?.hueOn ? 1 : 0);
        gl.uniform1f(u.u_solo, lt?.solo || 0);
      }
      return u;
    };
    const v3 = (loc, css) => gl.uniform3fv(loc, rgb(cssRgba(css)));
    const v4 = (loc, css) => gl.uniform4fv(loc, cssRgba(css));

    // Background, grid.
    let u = common(this.prog.bg);
    gl.uniform2f(u.u_half, p.cw / (2 * z), p.ch / (2 * z));
    gl.uniform2f(u.u_board, board.width, board.height);
    v3(u.u_void, COL.void); v3(u.u_bg, p.bg); v3(u.u_grid, COL.grid); v3(u.u_gridMajor, COL.gridMajor); v3(u.u_border, COL.border);
    gl.uniform1f(u.u_gridA, p.grid ? p.gridOpacity : 0);
    gl.uniform1f(u.u_cssPx, cssPx);
    gl.uniform1i(u.u_mode, 0);
    this.fam.bg.draw(this.prog.bg);

    const chevA = p.chevronAlpha;
    if (p.belts) {
      // Belts.
      u = common(this.prog.belt);
      v3(u.u_base, COL.belt);
      gl.uniform1f(u.u_width, 0.17 * p.beltWidth);
      gl.uniform1f(u.u_solid, z < p.lod.beltSolid ? 1 : 0);
      gl.uniform1f(u.u_chev, z >= p.lod.chevrons ? 0.1 * p.chevronSize : 0);
      gl.uniform1f(u.u_chevA, chevA);
      v3(u.u_chevCol, COL.chevron);
      if (p.seedTint) { v4(u.u_seedPos, COL.seedPos); v4(u.u_seedNeg, COL.seedNeg); }
      else { gl.uniform4f(u.u_seedPos, 0, 0, 0, 0); gl.uniform4f(u.u_seedNeg, 0, 0, 0, 0); }
      this.fam.belts.draw(this.prog.belt);
      // Underground spans' dots, then the ends.
      u = common(this.prog.dot);
      gl.uniform1i(u.u_mode, 0);
      gl.uniform1i(u.u_span, 1);
      v3(u.u_base, COL.under); v3(u.u_dot, COL.underDot);
      this.fam.spans.draw(this.prog.dot);
      u = common(this.prog.under);
      v3(u.u_base, COL.under);
      v3(u.u_dark, COL.underDark); v3(u.u_chevCol, COL.chevron);
      gl.uniform1f(u.u_chev, z >= p.lod.chevrons ? 0.12 : 0);
      gl.uniform1f(u.u_chevA, chevA);
      this.fam.unders.draw(this.prog.under);
    }

    // Machines: bodies, overlays, glyphs, ports.
    const full = z >= p.lod.marks;
    u = common(this.prog.struct);
    const setStruct = (mode) => {
      gl.uniform1i(u.u_mode, mode);
      gl.uniform1f(u.u_corner, p.corner);
      gl.uniform1f(u.u_edge, Math.max(cssPx, 0.04) / 2);
      v4(u.u_pressed, p.PRESSED);
      v3(u.u_mark, COL.mark); v3(u.u_buttonMark, COL.buttonMark);
      gl.uniform1f(u.u_full, full ? 1 : 0);
      gl.uniform1f(u.u_keysFree, p.keysFollowZoom ? 0 : 1);
      gl.uniform1f(u.u_labels, p.labels ? 1 : 0);
      gl.uniform1f(u.u_keyInk, p.keyInk ? 1 : 0);
      gl.uniform1f(u.u_gScale, p.glyphScale);
      gl.uniform1f(u.u_gWeight, p.glyphWeight);
    };
    setStruct(0);
    this.fam.structs.draw(this.prog.struct);
    if (full) {
      u = common(this.prog.pass);
      const ow = p.overlayWidth;
      gl.uniform1f(u.u_w, ow / 2);
      gl.uniform1f(u.u_edgeW, p.overlayEdge > 0 ? p.overlayEdge * Math.max(0.5 * cssPx, 0.03) : 0);
      v3(u.u_col, COL.pass); v3(u.u_edgeCol, COL.passEdge); v3(u.u_chevCol, COL.passChevron);
      gl.uniform1f(u.u_chev, z >= p.lod.chevrons ? 0.1 * p.chevronSize : 0);
      gl.uniform1f(u.u_chevA, chevA);
      this.fam.pass.draw(this.prog.pass);
    }
    u = common(this.prog.struct);
    setStruct(1);
    this.fam.structs.draw(this.prog.struct);
    if (p.ports && full && z >= p.lod.ports) {
      u = common(this.prog.port);
      v3(u.u_in, COL.in); v3(u.u_out, COL.out); v4(u.u_edgeCol, COL.portEdge);
      gl.uniform1f(u.u_edgeW, z >= p.lod.portEdge && p.portEdge > 0 ? 0.375 * cssPx * p.portEdge : 0);
      gl.uniform1f(u.u_k, p.portScale);
      this.fam.ports.draw(this.prog.port);
    }

    // The border, over the machines (as Canvas strokes it after them).
    u = common(this.prog.bg);
    gl.uniform2f(u.u_half, p.cw / (2 * z), p.ch / (2 * z));
    gl.uniform2f(u.u_board, board.width, board.height);
    v3(u.u_border, COL.border);
    gl.uniform1f(u.u_cssPx, cssPx);
    gl.uniform1i(u.u_mode, 1);
    this.fam.bg.draw(this.prog.bg);

    // Items.
    if (this.fam.items.n) {
      u = common(this.prog.dot);
      gl.uniform1i(u.u_mode, p.itemDots ? 2 : 1);
      gl.uniform1i(u.u_span, 0);
      gl.uniform1f(u.u_ring, p.ITEM.ring);
      v3(u.u_fill, COL.itemFill);
      this.fam.items.draw(this.prog.dot);
    }

    if (dim) this.washout(board, p, dim, w, h);
    gl.bindVertexArray(null);
    // Debug > GPU sync: this pass's own GPU time, as its own span, rather
    // than charged to whatever next waits on it (the copy, or the bloom).
    if (prof.on && prof.gpuSync) span("gpu", () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.px || (this.px = new Uint8Array(4))));
    return true;
  }

  ensureTarget(w, h) {
    const gl = this.gl;
    if (this.fbo && this.fboW === w && this.fboH === h) return;
    if (this.fboTex) gl.deleteTexture(this.fboTex);
    if (this.fbo) gl.deleteFramebuffer(this.fbo);
    this.fboTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.fboTex, 0);
    this.fboW = w; this.fboH = h;
  }

  washout(board, p, cells, w, h) {
    const gl = this.gl;
    if (this.cellSrc !== cells) {
      if (!this.cellTex) this.cellTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, board.width, board.height, 0, gl.RED, gl.UNSIGNED_BYTE, cells);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      this.cellSrc = cells;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.disable(gl.BLEND);
    const prog = this.prog.dim, u = prog.u;
    gl.useProgram(prog.p);
    gl.uniform2f(u.u_center, p.cx, p.cy);
    gl.uniform2f(u.u_scale, 2 * p.zoom / p.cw, 2 * p.zoom / p.ch);
    gl.uniform2f(u.u_half, p.cw / (2 * p.zoom), p.ch / (2 * p.zoom));
    gl.uniform1f(u.u_px, 1 / (p.zoom * p.dpr));
    gl.uniform2f(u.u_board, board.width, board.height);
    gl.uniform2f(u.u_size, w, h);
    gl.uniform4fv(u.u_dark, cssRgba(p.DIM.dark));
    gl.uniform1f(u.u_desat, p.DIM.desat);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboTex);
    gl.uniform1i(u.u_src, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
    gl.uniform1i(u.u_cells, 1);
    this.fam.bg.draw(prog);
    gl.activeTexture(gl.TEXTURE0);
  }
}

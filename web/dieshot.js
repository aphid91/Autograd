// View > die shot: the board drawn as a photograph of a silicon die under a
// reflected-light (metallurgical) microscope. Loaded only once the mode is
// switched on (main.js dieHook()), so off it costs nothing.
//
// Two passes over the screen, in WebGL2, on a canvas of its own:
//
// 1. LAYOUT -> G-buffer. Every pixel works out, from its cell alone (a
//    per-cell RGBA32UI texture built from the board's lists), which layers
//    of a chip lie under it -- active diffusion, polysilicon, metal 1,
//    metal 2, a passivation opening -- as smooth coverages, then their
//    colour (dieoptics.js's thin-film table: reflector x oxide thickness)
//    and the surface height in microns.
// 2. SHADING. The height's gradient against the objective's aperture: a
//    slope steeper than about half the aperture angle sends the light
//    outside it, so edges read dark in bright field (bright in dark field;
//    relief in DIC and oblique). Then the camera: exposure, contrast,
//    saturation, vignette, stitched tiles, sensor noise.
//
// The wiring is static, like a real chip's: belts are metal lines (a layer
// per direction, a via at each corner), undergrounds dive to polysilicon
// through via stacks, machines are standard cells with their ports as
// metal stubs, keyboards and buttons are bond pads. Nothing animates; the
// picture is redrawn only when the board, the camera or a dial changes.

import { buildLut, ROWS, ROW, LUT_W } from "./dieoptics.js";
import { DIE_LUT_KEYS } from "./dieparams.js";

// --- the cell texture -------------------------------------------------------
//
// One RGBA32UI texel per cell:
//   x  bits 0-2  kind: 0 empty, 1 belt, 2 underground end, 3 machine, 4 pad
//      bits 3-4  facing
//      bits 5-7  a belt's (or an entrance's) incoming side + 1, 0 for none
//      bit  8    an underground end is an exit
//      bit  9    an underground end is paired
//      bit 10/11 a buried span runs through, horizontally / vertically
//      bits 12-15  input-port faces of this cell (a machine)
//      bits 16-19  output-port faces
//      bits 20-21  pass-through axes: horizontal, vertical
//   y  lx | ly << 8 | w << 16 | h << 24: the placed footprint
//   z  glyph id (bits 0-3) | a hash of the row (bits 4-31)
export const KIND = { empty: 0, belt: 1, under: 2, machine: 3, pad: 4 };
const GLYPHS = { plus: 1, cross: 2, zed: 3, dot: 4, divide: 5, chevrons: 6, arrow_down: 7, wye: 8, wye_down: 9, keys: 10, button: 11 };
const PADS = new Set(["Keyboard", "Button"]);

function rowHash(r) {
  let h = (r * 2654435761) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 2246822519) >>> 0; h ^= h >>> 13;
  return h >>> 4;
}

// `lists`: { belts, unders, structs } (board.js derive()'s shapes).
// `incoming(x, y, dir)`: the side an underground entrance takes from.
export function buildCells(W, H, T, lists, incoming = null) {
  const cells = new Uint32Array(W * H * 4);
  const at = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? (y * W + x) * 4 : -1);
  const S = T.cell.DIR_STEPS;
  for (const b of lists.belts) {
    const k = at(b.x, b.y);
    if (k < 0) continue;
    cells[k] = KIND.belt | (b.dir << 3) | ((b.inDir >= 0 ? b.inDir + 1 : 0) << 5);
  }
  for (const u of lists.unders) {
    const k = at(u.x, u.y);
    if (k < 0) continue;
    let inD = -1;
    if (!u.exit && incoming) inD = incoming(u.x, u.y, u.dir);
    const paired = !!u.partner;
    cells[k] = (cells[k] & 0xc00) | KIND.under | (u.dir << 3) | ((inD >= 0 ? inD + 1 : 0) << 5)
      | (u.exit ? 1 << 8 : 0) | (paired ? 1 << 9 : 0);
    cells[k + 2] = rowHash(u.row) << 4;
  }
  // Buried spans: the cells strictly between a paired entrance and its exit.
  for (const u of lists.unders) {
    if (!u.span) continue;
    const [ex, ey] = u.span, f = S[u.dir];
    const m = Math.abs(ex - u.x) + Math.abs(ey - u.y);
    const bit = u.dir % 2 ? 1 << 11 : 1 << 10;
    for (let j = 1; j < m; j++) {
      const k = at(u.x + f[0] * j, u.y + f[1] * j);
      if (k >= 0) cells[k] |= bit;
    }
  }
  for (const s of lists.structs) {
    const td = T.types[s.type];
    if (!td) continue;
    const kind = PADS.has(td.class) ? KIND.pad : KIND.machine;
    const glyph = GLYPHS[td.glyph] || 0;
    const hz = rowHash(s.row) << 4 | glyph;
    const o = s.o;
    for (let ly = 0; ly < s.h; ly++) for (let lx = 0; lx < s.w; lx++) {
      const k = at(s.x + lx, s.y + ly);
      if (k < 0) continue;
      let ins = 0, outs = 0, pass = 0;
      for (const [px, py, f] of o.inputs) if (px === lx && py === ly) ins |= 1 << f;
      for (const [px, py, f] of o.outputs) if (px === lx && py === ly) outs |= 1 << f;
      for (const [px, py, a] of o.pass || []) if (px === lx && py === ly) pass |= a % 2 ? 2 : 1;
      cells[k] = (cells[k] & 0xc00) | kind | (s.dir << 3) | (ins << 12) | (outs << 16) | (pass << 20) | ((s.type & 255) << 22);
      cells[k + 1] = lx | (ly << 8) | (s.w << 16) | (s.h << 24);
      cells[k + 2] = hz;
    }
  }
  return cells;
}

// --- shaders ----------------------------------------------------------------

const VS = `#version 300 es
layout(location = 0) in vec2 a_p;
void main() { gl_Position = vec4(a_p * 2.0 - 1.0, 0.0, 1.0); }`;

const COMMON = `
const vec2 DIRS[4] = vec2[4](vec2(1.0, 0.0), vec2(0.0, 1.0), vec2(-1.0, 0.0), vec2(0.0, -1.0));
uniform vec2 u_origin;   // world point at the render target's pixel (0, 0) corner
uniform float u_cpp;     // cells per render pixel
uint pcg(uint v) { uint s = v * 747796405u + 2891336453u; uint w = ((s >> ((s >> 28u) + 4u)) ^ s) * 277803737u; return (w >> 22u) ^ w; }
float hash2(ivec2 c, uint salt) { return float(pcg(uint(c.x) * 1597334677u ^ pcg(uint(c.y) + salt * 3266489917u))) / 4294967295.0; }
float vnoise(vec2 p, uint salt) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  ivec2 c = ivec2(i);
  float a = hash2(c, salt), b = hash2(c + ivec2(1, 0), salt), d = hash2(c + ivec2(0, 1), salt), e = hash2(c + ivec2(1, 1), salt);
  return mix(mix(a, b, f.x), mix(d, e, f.x), f.y);
}
float fbm(vec2 p, uint salt) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { s += a * vnoise(p, salt + uint(i)); p = p * 2.03 + 17.1; a *= 0.5; }
  return s / 0.9375;
}
`;

// Pass 1: the layout, its films, its height.
const LAYOUT_FS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
${COMMON}
uniform highp usampler2D u_cells;
uniform sampler2D u_lut;
uniform vec2 u_board;       // W, H
uniform vec4 u_die;         // the die's rectangle, cells: x0, y0, x1, y1
uniform float u_ramp;       // sidewall width, cells
uniform float u_wire, u_planar, u_byAxis, u_fill, u_glyphs, u_grain, u_cracks, u_crackScale, u_dust, u_stain;
uniform float u_tField, u_tAct, u_tPoly, u_tM1, u_tM2, u_tVar, u_tVarScale, u_tMax;
uniform float u_enc;        // 1: an 8-bit target, height packed into 0..1
out vec4 o;

const float R_SI = ${ROW.si}.0, R_POLY = ${ROW.poly}.0, R_METAL = ${ROW.metal}.0, R_BARE = ${ROW.bare}.0, R_GOLD = ${ROW.gold}.0, R_ROWS = ${ROWS.length}.0;
const float LW = ${LUT_W}.0;
vec3 lut(float row, float t) {
  float u = (clamp(t, 0.0, u_tMax) / u_tMax * (LW - 1.0) + 0.5) / LW;
  return texture(u_lut, vec2(u, (row + 0.5) / R_ROWS)).rgb;
}

// Coverage of a shape at signed distance d, over the sidewall.
// Smoothstep across it: a rounded profile, steep only in its middle, so
// the dark edge is narrower than the sidewall.
float cv(float d) { return smoothstep(0.0, 1.0, 0.5 - d / u_ramp); }
// Coverage of a band of half width w, the point t from its middle (a box
// filter the sidewall wide: exact for a line thinner than the sidewall).
float bandc(float t, float w) {
  float h = 0.5 * u_ramp;
  return clamp((min(t + h, w) - max(t - h, -w)) / u_ramp, 0.0, 1.0);
}
float boxd(vec2 p, vec2 c, vec2 hw) { vec2 q = abs(p - c) - hw; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0); }
float rboxd(vec2 p, vec2 c, vec2 hw, float r) { vec2 q = abs(p - c) - hw + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
float segd(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a, ba = b - a;
  float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-9), 0.0, 1.0);
  return length(pa - ba * h);
}
// A periodic feature of this pitch, in cells, fades to its average as it
// nears the pixel size, so a zoomed-out die shows a tone, not moire.
float lodk(float pitch) { return smoothstep(3.0, 6.5, pitch / u_cpp); }

// The machines' glyphs (glboard.js glyph(), the shader's sd_* marks): a
// stroke distance, and a fill distance.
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
  fill = fl;
  return s;
}

// The layers, as coverages 0..1.
float act, poly, m1, m2, padOpen, via, ball, crackDip;

// A wire from the cell's centre (from 'a' along the facing) to past face d.
float armc(vec2 f, int d, float a, float hw) {
  vec2 D = DIRS[d];
  vec2 p0 = vec2(0.5) + D * a, p1 = vec2(0.5) + D * 0.6;
  vec2 c = (p0 + p1) * 0.5;
  vec2 hv = abs(D) * (abs(0.6 - a) * 0.5) + abs(D.yx) * hw;
  return cv(boxd(f, c, hv));
}
// A wire on the layer for its axis: horizontal runs on metal 2, vertical
// on metal 1 (one layer for both when not by axis).
void wire(int d, float c) {
  if (u_byAxis > 0.5 && (d & 1) == 1) m1 = max(m1, c); else m2 = max(m2, c);
}
void landing(vec2 f, vec2 at, float hw) {
  float pd = boxd(f, at, vec2(hw));
  m1 = max(m1, cv(pd)); m2 = max(m2, cv(pd));
  via = max(via, cv(boxd(f, at, vec2(hw * 0.45))));
}

void belt(vec2 f, int dir, int inD) {
  float hw = u_wire;
  int back = inD >= 0 ? inD : (dir + 2) & 3;
  wire(dir, armc(f, dir, -hw, hw));
  wire(back, armc(f, back, -hw, hw));
  if (u_byAxis > 0.5 && (dir & 1) != (back & 1)) landing(f, vec2(0.5), hw * 1.3);
}

void under(vec2 f, int dir, int inD, bool exit, bool paired) {
  float hw = u_wire;
  int surf = exit ? dir : (inD >= 0 ? inD : (dir + 2) & 3);
  int buried = exit ? (dir + 2) & 3 : dir;
  wire(surf, armc(f, surf, 0.0, hw));
  landing(f, vec2(0.5), hw * 1.8);
  via = max(via, cv(boxd(f, vec2(0.5), vec2(hw * 1.1))) * 0.7);
  if (paired) poly = max(poly, armc(f, buried, 0.0, hw * 0.9));
}

void tunnels(vec2 f, uint x) {
  float hw = u_wire * 0.9;
  if ((x & (1u << 10)) != 0u) poly = max(poly, bandc(f.y - 0.5, hw));
  if ((x & (1u << 11)) != 0u) poly = max(poly, bandc(f.x - 0.5, hw));
}

void ports(vec2 f, uint x) {
  uint faces = ((x >> 12) | (x >> 16)) & 15u;
  float hw = u_wire;
  for (int d = 0; d < 4; d++) {
    if ((faces & (1u << uint(d))) == 0u) continue;
    float a = 0.3;
    wire(d, armc(f, d, a, hw));
    landing(f, vec2(0.5) + DIRS[d] * a, hw * 1.1);
  }
  uint pass = (x >> 20) & 3u;
  if ((pass & 1u) != 0u) wire(0, bandc(f.y - 0.5, hw));
  if ((pass & 2u) != 0u) wire(1, bandc(f.x - 0.5, hw));
}

// A standard cell: two diffusion rows (P above, N below) under a regular
// grating of polysilicon gates, contacts between the gates, metal 1 power
// rails along both edges and straps from some contacts to them. Laid out
// along the footprint's long axis; which gates and contacts are there is
// the row's own (its hash), in groups, so a cell reads as a cell.
void stdcell(vec2 q, vec2 wh, uint rh) {
  bool tr = wh.y > wh.x;
  vec2 Q = tr ? q.yx : q, WH = tr ? wh.yx : wh;
  float L = WH.x, S = WH.y, e = 0.1;
  float inBody = cv(boxd(Q, WH * 0.5, WH * 0.5 - e));
  // Power rails, metal 1.
  float railY0 = e + 0.06, railY1 = S - e - 0.06;
  m1 = max(m1, inBody * max(bandc(Q.y - railY0, 0.045), bandc(Q.y - railY1, 0.045)));
  // The gate grating.
  float pitch = 0.125, x0 = e + 0.07;
  float n = floor((L - 2.0 * x0) / pitch);
  float span = n * pitch, xs = (L - span) * 0.5;
  float gi = floor((Q.x - xs) / pitch), gx = Q.x - xs - (gi + 0.5) * pitch;
  bool inGrid = gi >= 0.0 && gi < n;
  int grp = int(floor(gi / 4.0));
  float kf = lodk(pitch);
  float pY = S * 0.7, nY = S * 0.3, dh = S * 0.12;
  // Diffusion, broken where a group ends with a gap.
  float rowX = bandc(Q.x - L * 0.5, span * 0.5 + 0.02);
  float strips = max(bandc(Q.y - pY, dh), bandc(Q.y - nY, dh));
  float brk = 1.0;
  if (inGrid && mod(gi, 4.0) == 3.0 && hash2(ivec2(grp, 1), rh) > 0.5) brk = 1.0 - bandc(gx, 0.03);
  act = max(act, inBody * rowX * strips * brk);
  float pg = 0.0, ct = 0.0, st = 0.0;
  if (inGrid) {
    bool gate = hash2(ivec2(int(gi), 2), rh) > 0.12;
    if (gate) pg = bandc(gx, 0.018) * bandc(Q.y - S * 0.5, S * 0.34);
    // A contact either side of the gate, on each row; and a gate contact
    // at the row's middle now and then.
    for (int r = 0; r < 2; r++) {
      float cy = r == 0 ? pY : nY;
      float hh = hash2(ivec2(int(gi), 10 + r), rh);
      if (hh < 0.3) continue;
      float cd = boxd(vec2(abs(gx), Q.y), vec2(pitch * 0.5, cy), vec2(0.022));
      ct = max(ct, cv(cd));
      if (hh > 0.72) {
        float ry = r == 0 ? railY1 : railY0;
        st = max(st, bandc(abs(gx) - pitch * 0.5, 0.022) * bandc(Q.y - (cy + ry) * 0.5, abs(ry - cy) * 0.5));
      }
    }
    if (gate && hash2(ivec2(int(gi), 20), rh) > 0.7) pg = max(pg, cv(boxd(vec2(gx, Q.y), vec2(0.0, S * 0.5), vec2(0.035))));
  }
  pg *= inBody; ct *= inBody; st *= inBody;
  float tone = inBody * rowX * bandc(Q.y - S * 0.5, S * 0.34);
  poly = max(poly, mix(0.3 * tone, pg, kf));
  m1 = max(m1, mix(0.12 * tone, max(ct, st), kf));
  via = max(via, ct * kf);
}

void machine(vec2 f, uint x, uvec4 cell) {
  vec2 q = vec2(float(cell.y & 255u), float((cell.y >> 8) & 255u)) + f;
  vec2 wh = vec2(float((cell.y >> 16) & 255u), float(cell.y >> 24));
  uint rh = cell.z >> 4;
  stdcell(q, wh, rh);
  ports(f, x);
  int gid = int(cell.z & 15u);
  if (u_glyphs > 0.5 && gid > 0) {
    float s = min(wh.x, wh.y), t = 0.03 * s, fl;
    float st = glyph(gid, q - wh * 0.5, 0.2 * s, t, fl);
    float c = max(bandc(st, t), cv(fl));
    m2 = max(m2, c);
  }
}

// Voronoi edge distance, for cracks in a pad's metal.
float voronoiEdge(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  float d1 = 9.0, d2 = 9.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(x, y);
    ivec2 c = ivec2(i + g);
    vec2 o = vec2(hash2(c, 31u), hash2(c, 37u));
    float d = length(g + o - f);
    if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
  }
  return d2 - d1;
}

void pad(vec2 f, uint x, uvec4 cell, vec2 w) {
  vec2 q = vec2(float(cell.y & 255u), float((cell.y >> 8) & 255u)) + f;
  vec2 wh = vec2(float((cell.y >> 16) & 255u), float(cell.y >> 24));
  vec2 c = wh * 0.5;
  m2 = max(m2, cv(rboxd(q, c, c - 0.1, 0.06)));
  m1 = max(m1, cv(rboxd(q, c, c - 0.1, 0.06)));
  float open = cv(rboxd(q, c, c - 0.26, 0.03));
  padOpen = max(padOpen, open);
  if (u_cracks > 0.0) {
    float e = voronoiEdge(w / u_crackScale);
    float k = lodk(u_crackScale * 0.15);
    crackDip = max(crackDip, open * u_cracks * k * (1.0 - smoothstep(0.0, 0.06 * max(1.0, u_cpp / (u_crackScale * 0.05)), e)));
  }
  // A ball bond where there is room for one.
  float s = min(wh.x, wh.y);
  if (s >= 2.0) ball = max(ball, cv(length(q - c) - 0.22 * s));
  ports(f, x);
}

void main() {
  vec2 w = u_origin + gl_FragCoord.xy * u_cpp;
  act = 0.0; poly = 0.0; m1 = 0.0; m2 = 0.0; padOpen = 0.0; via = 0.0; ball = 0.0; crackDip = 0.0;
  float drift = (fbm(w / u_tVarScale, 3u) - 0.5) * 2.0 * u_tVar;
  vec2 dc = (u_die.xy + u_die.zw) * 0.5, dh = (u_die.zw - u_die.xy) * 0.5;
  float dout = boxd(w, dc, dh);
  vec3 col;
  float h = 0.0;
  if (dout > 0.0) {
    // Off the die: seal rings, the scribe lane's film thinning to the saw
    // cut (the rainbow at a die's edge), then nothing.
    m2 = bandc(dout - 0.22, 0.08) + bandc(dout - 0.62, 0.05);
    m1 = bandc(dout - 0.42, 0.07);
    act = bandc(dout - 0.42, 0.13);
    float cut = 2.3 + (vnoise(w * 0.6, 41u) - 0.5) * 0.5 + (vnoise(w * 5.0, 43u) - 0.5) * 0.12;
    float tS = u_tField * clamp(1.0 - (dout - 0.85) / 1.3, 0.0, 1.0);
    col = lut(R_SI, (dout > 0.85 ? tS : u_tField) + drift);
    col = mix(col, lut(R_SI, u_tAct + drift), act);
    col = mix(col, lut(R_METAL, u_tM1 + drift), m1);
    col = mix(col, lut(R_METAL, u_tM2 + drift), m2);
    h = (1.0 - u_planar) * (0.12 * act + 0.5 * m1) + 0.8 * m2 - 0.2 * smoothstep(0.85, 1.6, dout);
    float gone = cv(dout - cut);
    col = mix(vec3(0.012, 0.013, 0.016), col, gone);
    h = mix(-2.5, h, gone);
  } else {
    ivec2 c = ivec2(floor(w));
    vec2 f = w - vec2(c);
    uvec4 cell = (c.x >= 0 && c.y >= 0 && float(c.x) < u_board.x && float(c.y) < u_board.y) ? texelFetch(u_cells, c, 0) : uvec4(0u);
    uint x = cell.x, kind = x & 7u;
    int dir = int((x >> 3) & 3u), inD = int((x >> 5) & 7u) - 1;
    tunnels(f, x);
    if (kind == 1u) belt(f, dir, inD);
    else if (kind == 2u) under(f, dir, inD, (x & (1u << 8)) != 0u, (x & (1u << 9)) != 0u);
    else if (kind == 3u) machine(f, x, cell);
    else if (kind == 4u) pad(f, x, cell, w);
    else if (u_fill > 0.5 && (x & 0xc00u) == 0u) {
      // Dummy fill: metal 2 squares, metal 1 between them.
      // Kept clear of anything in a neighbouring cell: the moat round
      // real routing.
      float keep = 1.0;
      for (int d = 0; d < 4; d++) {
        ivec2 n = c + ivec2(DIRS[d]);
        bool inB = n.x >= 0 && n.y >= 0 && float(n.x) < u_board.x && float(n.y) < u_board.y;
        if (inB && (texelFetch(u_cells, n, 0).x & 0xc07u) != 0u) keep *= cv(dot(f - 0.5, DIRS[d]) - 0.1);
      }
      float p = 1.0 / 3.0, k = lodk(p);
      vec2 g2 = fract(w / p) - 0.5, g1 = fract(w / p + 0.5) - 0.5;
      m2 = max(m2, keep * mix(0.29, cv(boxd(g2 * p, vec2(0), vec2(p * 0.27))), k));
      m1 = max(m1, keep * mix(0.29, cv(boxd(g1 * p, vec2(0), vec2(p * 0.27))), k));
    }
    col = lut(R_SI, u_tField + drift);
    col = mix(col, lut(R_SI, u_tAct + drift), act);
    col = mix(col, lut(R_POLY, u_tPoly + drift), poly);
    col = mix(col, lut(R_METAL, u_tM1 + drift), m1);
    vec3 top = lut(R_METAL, u_tM2 + drift);
    // Grain: the top metal's hillocks and grain boundaries.
    float gk = lodk(0.06) * u_grain;
    float gn = vnoise(w * 28.0, 11u) - 0.5;
    top *= 1.0 + gn * 0.18 * gk;
    col = mix(col, top, m2);
    col = mix(col, lut(R_BARE, 0.0) * (0.96 + gn * 0.1 * gk), padOpen);
    col *= 1.0 - 0.7 * crackDip;
    col = mix(col, lut(R_GOLD, 0.0) * (0.85 + 0.15 * vnoise(w * 9.0, 13u)), ball);
    col *= 1.0 - 0.28 * via;
    h = (1.0 - u_planar) * (0.12 * act + 0.35 * poly + 0.5 * m1) + 0.8 * m2
      + gn * 0.05 * gk * m2 - 0.6 * padOpen - 0.25 * via - 0.3 * crackDip
      + ball * (0.5 + 0.25 * sin(length(fract(w) - 0.5) * 60.0));
  }
  // Wear: dust specks, stains.
  if (u_dust > 0.0) {
    vec2 dp = w / 1.7;
    ivec2 dc2 = ivec2(floor(dp));
    if (dout < 0.85 && hash2(dc2, 51u) < 0.02 * u_dust) {
      vec2 o2 = vec2(hash2(dc2, 52u), hash2(dc2, 53u)) * 0.8 + 0.1;
      float r = 0.02 + 0.05 * hash2(dc2, 54u);
      float sp = cv((length(fract(dp) - o2) * 1.7 - r));
      col *= 1.0 - 0.75 * sp;
      h += 0.6 * sp;
    }
  }
  if (u_stain > 0.0) {
    float s = smoothstep(0.55, 0.85, fbm(w / 23.0, 61u));
    col = mix(col, col * vec3(0.78, 0.66, 0.5), s * u_stain);
  }
  o = u_enc > 0.5 ? vec4(clamp(col, 0.0, 1.0), clamp((h + 3.0) / 5.0, 0.0, 1.0)) : vec4(col, h);
}
`;

// Pass 2: the microscope and the camera.
const SHADE_FS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
uniform sampler2D u_g;
uniform ivec2 u_size;
uniform float u_enc;
uniform float u_cellUm, u_k, u_mode, u_na, u_scatter, u_dicAngle, u_dicGain;
uniform float u_exposure, u_contrast, u_saturation, u_vignette, u_tiles, u_tileVar, u_noise;
uniform vec2 u_off, u_full;   // this tile's offset in the whole image, and its size (render px)
out vec4 o;
float hAt(ivec2 p) {
  vec4 g = texelFetch(u_g, clamp(p, ivec2(0), u_size - 1), 0);
  return u_enc > 0.5 ? g.a * 5.0 - 3.0 : g.a;
}
float srgb(float v) { v = clamp(v, 0.0, 1.0); return v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1.0 / 2.4) - 0.055; }
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec3 R = texelFetch(u_g, p, 0).rgb;
  float pxUm = u_cpp * u_cellUm;
  vec2 grad = vec2(hAt(p + ivec2(1, 0)) - hAt(p - ivec2(1, 0)), hAt(p + ivec2(0, 1)) - hAt(p - ivec2(0, 1))) / (2.0 * pxUm) * u_k;
  float s = length(grad);
  // Bright field: a facet tilted by th returns the light at 2 th; past the
  // objective's half angle it is lost.
  float ret = 2.0 * atan(s), a = asin(min(u_na, 0.99));
  // A widened sidewall (u_k > 1) is only partly a real one: the light
  // lost is weighted by how much of it is, softened so edges stay visible.
  float bf = 1.0 - smoothstep(a * 0.5, a * 1.05, ret) ;
  bf = 1.0 - (1.0 - bf) * min(1.0, pow(1.0 / max(u_k, 1.0), 0.5));
  float ang = radians(u_dicAngle);
  vec2 sd = vec2(cos(ang), sin(ang));
  vec3 I;
  if (u_mode < 0.5) I = R * mix(u_scatter, 1.0, bf);
  else if (u_mode < 1.5) I = R * ((1.0 - bf) * 1.4 + 0.025);
  else if (u_mode < 2.5) {
    float rel = tanh(dot(grad, sd) * u_dicGain * 0.35);
    I = R * mix(u_scatter, 1.0, bf) * (0.7 + 0.45 * rel) + vec3(0.05, 0.0, -0.05) * rel;
  } else {
    float rel = tanh(dot(grad, sd) * u_dicGain * 0.35);
    I = R * mix(u_scatter, 1.0, bf) * max(0.0, 0.8 + 0.6 * rel);
  }
  I *= u_exposure;
  vec2 fp = gl_FragCoord.xy + u_off;
  // Vignette over the whole picture.
  vec2 uv = fp / u_full - 0.5;
  I *= 1.0 - u_vignette * dot(uv, uv) * 1.6;
  // Stitched tiles: each a slightly different exposure, darker at its rim.
  if (u_tiles > 0.0) {
    vec2 w = u_origin + gl_FragCoord.xy * u_cpp;
    vec2 tw = w / u_tiles;
    float tv = (hash2(ivec2(floor(tw)), 71u) - 0.5) * 2.0 * u_tileVar;
    vec2 tl = fract(tw) - 0.5;
    I *= (1.0 + tv) * (1.0 - u_tileVar * 1.2 * dot(tl, tl));
  }
  vec3 c = vec3(srgb(I.r), srgb(I.g), srgb(I.b));
  c = (c - 0.5) * u_contrast + 0.5;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, u_saturation);
  if (u_noise > 0.0) {
    ivec2 ip = ivec2(fp);
    vec3 n = vec3(hash2(ip, 81u), hash2(ip, 82u), hash2(ip, 83u)) - 0.5;
    c += (n * 0.6 + (n.x + n.y + n.z) * 0.15) * 0.05 * u_noise;
  }
  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}
`;

function compile(gl, vs, fs) {
  const sh = (type, src) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`dieshot: ${gl.getShaderInfoLog(s)}`);
    return s;
  };
  const p = gl.createProgram();
  gl.attachShader(p, sh(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs));
  gl.bindAttribLocation(p, 0, "a_p");
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`dieshot: ${gl.getProgramInfoLog(p)}`);
  const u = new Proxy({}, { get: (o, k) => (k in o ? o[k] : (o[k] = gl.getUniformLocation(p, k))) });
  return { p, u };
}

const MODE = { "bright field": 0, "dark field": 1, "DIC": 2, "oblique": 3 };
// The largest tile rendered at once, apron included: an export is cut into
// these. And the largest picture an export makes.
const TILE = 2048, APRON = 4, EXPORT_MAX_SIDE = 16384, EXPORT_MAX_PX = 120e6;

export class DieShot {
  // Throws if WebGL2 is not there.
  constructor() {
    const canvas = this.canvas = document.createElement("canvas");
    // preserveDrawingBuffer: the picture is kept and copied again while
    // nothing changes, rather than redrawn every frame.
    const gl = this.gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: true });
    if (!gl) throw new Error("no WebGL2");
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener("webglcontextrestored", () => { this.lost = false; this.init(); });
    this.init();
  }

  init() {
    const gl = this.gl;
    this.float = !!gl.getExtension("EXT_color_buffer_float");
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    this.layout = compile(gl, VS, LAYOUT_FS);
    this.shade = compile(gl, VS, SHADE_FS);
    const tex = () => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.cellTex = tex();
    this.lutTex = tex();
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this.gTex = tex();
    this.fbo = gl.createFramebuffer();
    this.gW = this.gH = 0;
    this.geomKey = null;
    this.lutKey = null;
    this.drawKey = null;
  }

  // The optics table, rebuilt when a dial it depends on changes (~70 ms).
  lutFor(d) {
    const key = DIE_LUT_KEYS.map(k => d[k]).join("|");
    if (key === this.lutKey) return;
    const lut = buildLut({ tMax: 3000, nitride: d.dieNitride, metal: d.dieMetal, arc: d.dieArc, lampK: d.dieLampK, wbK: d.dieWbK, na: d.dieNa });
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.lutTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, LUT_W, ROWS.length, 0, gl.RGBA, gl.FLOAT, lut);
    this.lutKey = key;
  }

  cellsFor(board, p) {
    const key = p.geomKey;
    if (this.geomKey && key.length === this.geomKey.length && key.every((v, i) => v === this.geomKey[i])) return;
    const W = board.width, H = board.height;
    const lists = p.getLists();
    const cells = buildCells(W, H, board.T, lists, (x, y, d) => board.incoming(x, y, d));
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.cellTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, W, H, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, cells);
    // The die: the board's contents and a margin, clamped to the board.
    const b = board.bounds, m = 3;
    this.die = b ? [Math.max(0, b.minX - m), Math.max(0, b.minY - m), Math.min(W, b.maxX + m), Math.min(H, b.maxY + m)] : [0, 0, W, H];
    this.geomKey = key;
  }

  gbuffer(w, h) {
    if (this.gW === w && this.gH === h) return;
    const gl = this.gl;
    gl.deleteTexture(this.gTex);
    this.gTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.gTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texStorage2D(gl.TEXTURE_2D, 1, this.float ? gl.RGBA16F : gl.RGBA8, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.gTex, 0);
    if (this.float && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.float = false; this.gW = 0;
      return this.gbuffer(w, h);
    }
    this.gW = w; this.gH = h;
  }

  // One render into the canvas's drawing buffer: `t` is the target --
  // { w, h } render px, origin (the world point at its bottom-left), cpp
  // (cells per render px), ramp (cells), off and full (this tile within the
  // whole picture, render px).
  pass(board, d, t) {
    const gl = this.gl;
    if (this.canvas.width !== t.w || this.canvas.height !== t.h) { this.canvas.width = t.w; this.canvas.height = t.h; }
    this.gbuffer(t.w, t.h);
    const enc = this.float ? 0 : 1;
    gl.disable(gl.BLEND);
    gl.bindVertexArray(this.vao);
    // Pass 1.
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, t.w, t.h);
    let u = this.layout.u;
    gl.useProgram(this.layout.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.cellTex); gl.uniform1i(u.u_cells, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.lutTex); gl.uniform1i(u.u_lut, 1);
    gl.uniform2f(u.u_origin, t.origin[0], t.origin[1]);
    gl.uniform1f(u.u_cpp, t.cpp);
    gl.uniform2f(u.u_board, board.width, board.height);
    gl.uniform4f(u.u_die, ...this.die);
    gl.uniform1f(u.u_ramp, t.ramp);
    gl.uniform1f(u.u_wire, d.dieWire);
    gl.uniform1f(u.u_planar, d.diePlanar);
    gl.uniform1f(u.u_byAxis, d.dieByAxis ? 1 : 0);
    gl.uniform1f(u.u_fill, d.dieFill ? 1 : 0);
    gl.uniform1f(u.u_glyphs, d.dieGlyphs ? 1 : 0);
    gl.uniform1f(u.u_grain, d.dieGrain);
    gl.uniform1f(u.u_cracks, d.dieCracks);
    gl.uniform1f(u.u_crackScale, d.dieCrackScale);
    gl.uniform1f(u.u_dust, d.dieDust);
    gl.uniform1f(u.u_stain, d.dieStain);
    gl.uniform1f(u.u_tField, d.dieTField);
    gl.uniform1f(u.u_tAct, d.dieTAct);
    gl.uniform1f(u.u_tPoly, d.dieTPoly);
    gl.uniform1f(u.u_tM1, d.dieTM1);
    gl.uniform1f(u.u_tM2, d.dieTM2);
    gl.uniform1f(u.u_tVar, d.dieTVar);
    gl.uniform1f(u.u_tVarScale, Math.max(0.5, d.dieTVarScale));
    gl.uniform1f(u.u_tMax, 3000);
    gl.uniform1f(u.u_enc, enc);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // Pass 2.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, t.w, t.h);
    u = this.shade.u;
    gl.useProgram(this.shade.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.gTex); gl.uniform1i(u.u_g, 0);
    gl.uniform2i(u.u_size, t.w, t.h);
    gl.uniform1f(u.u_enc, enc);
    gl.uniform2f(u.u_origin, t.origin[0], t.origin[1]);
    gl.uniform1f(u.u_cpp, t.cpp);
    gl.uniform1f(u.u_cellUm, d.dieCellUm);
    gl.uniform1f(u.u_k, t.ramp / Math.max(1e-4, d.dieRound));
    gl.uniform1f(u.u_mode, MODE[d.dieMode] ?? 0);
    gl.uniform1f(u.u_na, d.dieNa);
    gl.uniform1f(u.u_scatter, d.dieScatter);
    gl.uniform1f(u.u_dicAngle, d.dieDicAngle);
    gl.uniform1f(u.u_dicGain, d.dieDicGain);
    gl.uniform1f(u.u_exposure, d.dieExposure);
    gl.uniform1f(u.u_contrast, d.dieContrast);
    gl.uniform1f(u.u_saturation, d.dieSaturation);
    gl.uniform1f(u.u_vignette, d.dieVignette);
    gl.uniform1f(u.u_tiles, d.dieTiles);
    gl.uniform1f(u.u_tileVar, d.dieTileVar);
    gl.uniform1f(u.u_noise, d.dieNoise);
    gl.uniform2f(u.u_off, t.off[0], t.off[1]);
    gl.uniform2f(u.u_full, t.full[0], t.full[1]);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  // The view on screen. `p`: { w, h } the target in device px, the camera
  // (cx, cy, zoom in CSS px per cell, cw, ch in CSS px), dpr, geomKey and
  // getLists() (as glboard.js takes them), and `die`, the View's die keys.
  // Returns false if it could not draw (a lost context).
  draw(board, p) {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) return false;
    const d = p.die;
    this.lutFor(d);
    this.cellsFor(board, p);
    const res = Math.max(0.25, Math.min(4, d.dieRes || 1));
    const w = Math.max(1, Math.round(p.w * res)), h = Math.max(1, Math.round(p.h * res));
    const devPerCell = p.zoom * p.dpr;
    const key = [this.geomKey, this.lutKey, w, h, p.cx, p.cy, p.zoom, p.dpr, ...Object.values(d)].join("|");
    if (key === this.drawKey && this.canvas.width === w && this.canvas.height === h) return true;
    this.pass(board, d, {
      w, h,
      origin: [p.cx - p.cw / (2 * p.zoom), p.cy - p.ch / (2 * p.zoom)],
      cpp: 1 / (devPerCell * res),
      ramp: Math.max(d.dieRound, d.dieEdgePx / devPerCell),
      off: [0, 0], full: [w, h],
    });
    this.drawKey = key;
    return true;
  }

  // The view on screen at `scale` times its device resolution, as a PNG
  // blob, rendered in tiles. Resolves { blob, w, h, scale } (the scale may
  // be cut to fit the export's limits).
  async exportPng(board, p, scale) {
    const gl = this.gl;
    if (this.lost || gl.isContextLost()) throw new Error("the GL context was lost");
    const d = p.die;
    this.lutFor(d);
    this.cellsFor(board, p);
    let s = Math.max(1, scale);
    const fit = Math.min(EXPORT_MAX_SIDE / p.w, EXPORT_MAX_SIDE / p.h, Math.sqrt(EXPORT_MAX_PX / (p.w * p.h)));
    if (s > fit) s = Math.max(1, Math.floor(fit * 100) / 100);
    const W = Math.round(p.w * s), H = Math.round(p.h * s);
    const devPerCell = p.zoom * p.dpr * s;
    const cpp = 1 / devPerCell;
    const origin = [p.cx - p.cw / (2 * p.zoom), p.cy - p.ch / (2 * p.zoom)];
    const ramp = Math.max(d.dieRound, d.dieEdgePx / devPerCell);
    const out = document.createElement("canvas");
    out.width = W; out.height = H;
    const octx = out.getContext("2d");
    const step = TILE - 2 * APRON;
    let buf = null;
    for (let ty = 0; ty < H; ty += step) for (let tx = 0; tx < W; tx += step) {
      // A tile and its apron: the gradient reads a pixel's neighbours, so
      // the copied middle never sees the tile's edge.
      const x0 = tx - APRON, y0 = ty - APRON;   // y from the bottom
      const tw = Math.min(step, W - tx) + 2 * APRON, th = Math.min(step, H - ty) + 2 * APRON;
      this.pass(board, d, {
        w: tw, h: th, cpp, ramp,
        origin: [origin[0] + x0 * cpp, origin[1] + y0 * cpp],
        off: [x0, y0], full: [W, H],
      });
      const n = tw * th * 4;
      if (!buf || buf.length < n) buf = new Uint8Array(n);
      gl.readPixels(0, 0, tw, th, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      const cw = tw - 2 * APRON, ch = th - 2 * APRON;
      const img = octx.createImageData(cw, ch);
      for (let r = 0; r < ch; r++) {
        const src = ((th - 1 - APRON - r) * tw + APRON) * 4;   // flip: GL rows go up
        img.data.set(buf.subarray(src, src + cw * 4), r * cw * 4);
      }
      octx.putImageData(img, tx, H - ty - ch);
      await new Promise(r => setTimeout(r, 0));   // let the page breathe
    }
    this.drawKey = null;   // the canvas holds a tile now
    const blob = await new Promise((res, rej) => out.toBlob(b => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"));
    return { blob, w: W, h: H, scale: s };
  }
}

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
import { DIE_LUT_KEYS, DIE_GATE_STYLES } from "./dieparams.js";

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
// Which of the three gate-style groups a machine is in (cell .x bits 30-31):
// 0 logic (everything else), 1 control, 2 sources.
const GATE_GROUP = { Merge: 1, Route: 1, Swap: 1, Source: 2, Pixel: 2, Sink: 2 };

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
      cells[k] = ((cells[k] & 0xc00) | kind | (s.dir << 3) | (ins << 12) | (outs << 16) | (pass << 20) | ((s.type & 255) << 22)
        | ((GATE_GROUP[td.class] || 0) << 30)) >>> 0;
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
uniform vec3 u_gateStyles, u_gateWs;  // per group (logic, control, sources): style index, wire scale
uniform float u_rampG;      // a machine's sidewall width, cells
uniform float u_rough, u_roughScale, u_fuzz, u_cellVar;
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
// RAMP is the sidewall in force (a wire's, or inside a machine a gate's);
// ROUGH erodes or dilates every edge by a noise field, the same at a pixel
// for every shape, so edges wander like etched ones.
float RAMP, ROUGH;
float gStyle, gWire;   // the machine being drawn: its group's style and wire scale
float cv(float d) { return smoothstep(0.0, 1.0, 0.5 - (d + ROUGH) / RAMP); }
// Coverage of a band of half width w, the point t from its middle (a box
// filter the sidewall wide: exact for a line thinner than the sidewall).
float bandc(float t, float w) {
  float h = 0.5 * RAMP;
  w -= ROUGH;
  return clamp((min(t + h, w) - max(t - h, -w)) / RAMP, 0.0, 1.0);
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
float act, poly, m1, m2, padOpen, via, ball, crackDip, gold;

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

// A machine's ports: a metal 2 stub from the face in to where the cell's
// own routing picks it up (gatecell()), with a via at the face for the
// belt arriving there on either metal. No pass-through strap: that
// signal's input and output are ports like any other, routed into the cell.
void machinePorts(vec2 f, uint x) {
  uint faces = ((x >> 12) | (x >> 16)) & 15u;
  // A gold block takes its belts at their own width, right up to the gold.
  float g = gWire, hw = int(gStyle + 0.5) == 2 ? u_wire * 0.9 : min(0.035 * g, 0.12);
  for (int d = 0; d < 4; d++) {
    if ((faces & (1u << uint(d))) == 0u) continue;
    m2 = max(m2, armc(f, d, 0.3 - hw, hw));
    vec2 at = vec2(0.5) + DIRS[d] * 0.44;
    float pd = boxd(f, at, vec2(min(0.06 * g, 0.14)));
    m1 = max(m1, cv(pd)); m2 = max(m2, cv(pd));
    via = max(via, cv(boxd(f, at, vec2(min(0.03 * g, 0.08)))));
  }
}

// A machine is drawn as one static CMOS gate, NAND-like: about the
// complexity a machine has. One polysilicon gate per input port (1 to 4),
// each crossing two diffusion strips, so 2 transistors per input. P on
// top, in parallel between VDD and the output (its contacts alternate
// VDD, OUT, VDD...); N below, in series from GND to the output (contacts
// only at its two ends). Metal 1 carries the rails, the straps to them and
// the output node; metal 2 routes the machine's own ports to it: each
// input to its gate's contact, each output to the output node. Laid out
// along the footprint's long axis (Q space: x along it, length L; y
// across, S).

// Segments of an L-shaped route, on metal 2: from a to b, first along
// first (0 x, 1 y), then the other axis.
float route(vec2 Q, vec2 a, vec2 b, int first, float hw) {
  vec2 k = first == 0 ? vec2(b.x, a.y) : vec2(a.x, b.y);
  float d = min(boxd(Q, (a + k) * 0.5, abs(k - a) * 0.5 + hw), boxd(Q, (k + b) * 0.5, abs(b - k) * 0.5 + hw));
  return cv(d);
}

// The machine's ports, every cell of its footprint (at most 4 x 4): their
// landings in Q space, and the axis each faces out along (0 x, 1 y).
vec2 inL[4]; int inF[4]; int nIn;
vec2 outL[4]; int outF[4]; int nOut;
void collectPorts(vec2 wh, ivec2 org, bool tr) {
  nIn = 0; nOut = 0;
  int fw = min(int(wh.x), 4), fh = min(int(wh.y), 4);
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    if (i >= fw || j >= fh) continue;
    uint px = texelFetch(u_cells, org + ivec2(i, j), 0).x;
    for (int d = 0; d < 4; d++) {
      vec2 at = vec2(float(i), float(j)) + 0.5 + DIRS[d] * 0.3;
      at = tr ? at.yx : at;
      vec2 D = tr ? DIRS[d].yx : DIRS[d];
      int fax = abs(D.y) > 0.5 ? 1 : 0;
      if ((px & (1u << uint(12 + d))) != 0u && nIn < 4) { inL[nIn] = at; inF[nIn] = fax; nIn++; }
      if ((px & (1u << uint(16 + d))) != 0u && nOut < 4) { outL[nOut] = at; outF[nOut] = fax; nOut++; }
    }
  }
}

// Gate wire (gWire) scales every width in the cell, capped where a
// feature would swallow its neighbours; past that they merge, which is
// the dense look it is for. The gates spread along the cell with it.
float gw(float b) { return b * min(gWire, 3.0); }

void gatecell(vec2 q, vec2 wh, ivec2 org, bool tr) {
  vec2 Q = tr ? q.yx : q, WH = tr ? wh.yx : wh;
  float L = WH.x, S = WH.y, e = 0.07;
  float inBody = cv(boxd(Q, WH * 0.5, WH * 0.5 - e));
  collectPorts(wh, org, tr);
  // Inputs in order along the cell, so the routes to the gates do not cross.
  for (int i = 0; i < 3; i++) for (int j = 0; j < 3 - i; j++) {
    if (j + 1 < nIn && inL[j + 1].x < inL[j].x) {
      vec2 t = inL[j]; inL[j] = inL[j + 1]; inL[j + 1] = t;
      int u = inF[j]; inF[j] = inF[j + 1]; inF[j + 1] = u;
    }
  }
  int n = max(nIn, 1);
  float fn = float(n);
  float pitch = min(0.34 * max(gWire, 1.0), (L - 2.0 * e - 0.5) / fn);
  float xm = L * 0.5;
  // The rows, across the cell: GND rail, N strip, the gate contacts, the
  // output bus, P strip, VDD rail. Centred for a cell taller than one.
  float o = (S - 1.0) * 0.5;
  float yG = e + 0.045, yV = S - e - 0.045;
  float yN = o + 0.27, hN = 0.065, yC = o + 0.39, yB = o + 0.48, yP = o + 0.66, hP = 0.1;
  float x0 = xm - fn * 0.5 * pitch, x1 = xm + fn * 0.5 * pitch;   // first and last contact
  // Rails.
  float rails = bandc(Q.y - yG, gw(0.04)) + bandc(Q.y - yV, gw(0.04));
  float k = lodk(0.12);
  float tone = inBody * bandc(Q.x - xm, (x1 - x0) * 0.5 + 0.08) * bandc(Q.y - (yN + yP) * 0.5, (yP - yN) * 0.5 + 0.1);
  float A = 0.0, P = 0.0, M1 = min(rails, 1.0), M2 = 0.0, C = 0.0;
  // Diffusion.
  A = max(cv(boxd(Q, vec2(xm, yP), vec2((x1 - x0) * 0.5 + 0.07, hP))), cv(boxd(Q, vec2(xm, yN), vec2((x1 - x0) * 0.5 + 0.07, hN))));
  for (int g = 0; g < 4; g++) {
    if (g >= n) break;
    float gx = x0 + (float(g) + 0.5) * pitch;
    // The gate: poly across both strips, a pad and contact between them.
    P = max(P, cv(boxd(Q, vec2(gx, (yN - hN - 0.05 + yP + hP + 0.05) * 0.5), vec2(min(gw(0.022), 0.3 * pitch), (yP + hP - yN + hN) * 0.5 + 0.05))));
    P = max(P, cv(boxd(Q, vec2(gx, yC), vec2(gw(0.045)))));
    M1 = max(M1, cv(boxd(Q, vec2(gx, yC), vec2(gw(0.04)))));
    C = max(C, cv(boxd(Q, vec2(gx, yC), vec2(gw(0.022)))));
    // Its input, on metal 2: along the port's own axis first, to the
    // gate's line, then down (or up) it to the contact.
    if (g < nIn) M2 = max(M2, route(Q, inL[g], vec2(gx, yC), inF[g] == 1 ? 0 : 1, gw(0.035)));
  }
  for (int c = 0; c < 5; c++) {
    if (c > n) break;
    float cx = x0 + float(c) * pitch;
    bool vdd = (c & 1) == 0;
    // P row: every contact, VDD and OUT alternating.
    C = max(C, cv(boxd(Q, vec2(cx, yP), vec2(gw(0.022)))));
    M1 = max(M1, cv(boxd(Q, vec2(cx, yP), vec2(gw(0.04)))));
    if (vdd) M1 = max(M1, cv(boxd(Q, vec2(cx, (yP + yV) * 0.5), vec2(gw(0.03), (yV - yP) * 0.5))));
    else M1 = max(M1, cv(boxd(Q, vec2(cx, (yP + yB) * 0.5), vec2(gw(0.03), (yP - yB) * 0.5))));
    // N row: only its two ends, GND and OUT.
    if (c == 0 || c == n) {
      C = max(C, cv(boxd(Q, vec2(cx, yN), vec2(gw(0.022)))));
      M1 = max(M1, cv(boxd(Q, vec2(cx, yN), vec2(gw(0.04)))));
      if (c == 0) M1 = max(M1, cv(boxd(Q, vec2(cx, (yN + yG) * 0.5), vec2(gw(0.03), (yN - yG) * 0.5))));
    }
  }
  // The output node: a bus from the first P output contact to the last
  // contact, and down to the N row's output end.
  float xo = n == 1 ? x1 : x0 + pitch;
  M1 = max(M1, cv(boxd(Q, vec2((xo + x1) * 0.5, yB), vec2((x1 - xo) * 0.5 + gw(0.03), gw(0.03)))));
  M1 = max(M1, cv(boxd(Q, vec2(x1, (yN + yB) * 0.5), vec2(gw(0.03), (yB - yN) * 0.5))));
  // Outputs, on metal 2, to a via on the bus at the last contact.
  float vo = cv(boxd(Q, vec2(x1, yB), vec2(gw(0.03))));
  for (int i = 0; i < 4; i++) {
    if (i >= nOut) break;
    M2 = max(M2, route(Q, outL[i], vec2(x1, yB), outF[i] == 1 ? 0 : 1, gw(0.035)));
  }
  if (nOut > 0) { M2 = max(M2, cv(boxd(Q, vec2(x1, yB), vec2(gw(0.045))))); C = max(C, vo); }
  float inner = inBody * k;
  act = max(act, mix(0.25 * tone, A * inBody, k));
  poly = max(poly, mix(0.3 * tone, P * inBody, k));
  m1 = max(m1, max(min(rails, 1.0) * inBody, mix(0.15 * tone, M1 * inBody, k)));
  m2 = max(m2, M2 * inner);
  via = max(via, C * inner);
}

// A power transistor: one wide device filling the footprint, its source
// and drain interdigitated as metal 2 fingers off two buses, a poly gate
// in each gap tied to a gate bus along the bottom. The inputs reach the
// gate bus and the outputs the drain bus, on metal 1. Gate wire sets the
// finger pitch and width.
void fingers(vec2 q, vec2 wh, ivec2 org, bool tr) {
  vec2 Q = tr ? q.yx : q, WH = tr ? wh.yx : wh;
  float L = WH.x, S = WH.y, e = 0.07, g = min(gWire, 3.0);
  collectPorts(wh, org, tr);
  float inBody = cv(boxd(Q, WH * 0.5, WH * 0.5 - e));
  float xa = e + 0.12, xb = L - e - 0.12;
  float yG = e + 0.06, yD = e + 0.2, yS = S - e - 0.1, hb = 0.045 * g;
  float p = max(0.1, 0.11 * g), fw = 0.3 * p;
  int nf = max(int((xb - xa) / p), 1);
  float x0 = (xa + xb) * 0.5 - float(nf) * 0.5 * p;
  float k = lodk(p);
  // Active, under the whole array.
  float A = cv(boxd(Q, vec2((xa + xb) * 0.5, (yD + yS) * 0.5), vec2((xb - xa) * 0.5, (yS - yD) * 0.5)));
  // This pixel's finger, and the poly gate in the gap at its left edge.
  float i = clamp(floor((Q.x - x0) / p), 0.0, float(nf - 1));
  float cx = x0 + (i + 0.5) * p;
  bool src = mod(i, 2.0) < 0.5;
  float gap = 0.06 + hb;
  float fy0 = src ? yD + gap : yD, fy1 = src ? yS : yS - gap;
  float M2 = cv(boxd(Q, vec2(cx, (fy0 + fy1) * 0.5), vec2(fw, (fy1 - fy0) * 0.5)));
  float gxl = x0 + floor((Q.x - x0) / p + 0.5) * p;
  float P = 0.0;
  if (gxl > x0 + 0.5 * p && gxl < x0 + (float(nf) - 0.5) * p)
    P = cv(boxd(Q, vec2(gxl, (yG + yS) * 0.5), vec2(0.08 * p, (yS - yG) * 0.5 + 0.03)));
  // Buses: gate (poly under metal 1), drain and source (metal 2).
  float bl = (xb - xa) * 0.5 + 0.02, xm = (xa + xb) * 0.5;
  float gb = cv(boxd(Q, vec2(xm, yG), vec2(bl, hb * 0.8)));
  P = max(P, gb);
  float M1 = gb;
  M2 = max(M2, cv(boxd(Q, vec2(xm, yD), vec2(bl, hb))));
  M2 = max(M2, cv(boxd(Q, vec2(xm, yS), vec2(bl, hb))));
  float C = cv(boxd(Q, vec2(cx, src ? yS : yD), vec2(fw * 0.6, hb * 0.6)));
  for (int j = 0; j < 4; j++) {
    if (j >= nIn) break;
    vec2 to = vec2(clamp(inL[j].x, xa, xb), yG);
    M1 = max(M1, route(Q, inL[j], to, inF[j] == 1 ? 0 : 1, 0.035 * g));
    C = max(C, cv(boxd(Q, to, vec2(0.03 * g))));
  }
  for (int j = 0; j < 4; j++) {
    if (j >= nOut) break;
    vec2 to = vec2(clamp(outL[j].x, xa, xb), yD);
    M1 = max(M1, route(Q, outL[j], to, outF[j] == 1 ? 0 : 1, 0.035 * g));
    C = max(C, cv(boxd(Q, to, vec2(0.03 * g))));
  }
  float tone = inBody * A;
  act = max(act, A * inBody);
  poly = max(poly, mix(0.15 * tone, P * inBody, k));
  m1 = max(m1, M1 * inBody);
  m2 = max(m2, mix(0.6 * tone, M2 * inBody, k));
  via = max(via, C * inBody);
}

// The simplest: a plated gold block over most of the footprint, on a
// metal 2 pad a little larger, so a rim of the top metal shows round it.
void goldblock(vec2 q, vec2 wh) {
  vec2 c = wh * 0.5;
  m2 = max(m2, cv(rboxd(q, c, c - 0.06, 0.1)));
  m1 = max(m1, cv(rboxd(q, c, c - 0.06, 0.1)));
  gold = max(gold, cv(rboxd(q, c, c - 0.11, 0.12)));
}

// The port routes most styles share: every input on metal 2 to a point on
// the line y = yIn, every output to y = yOut, x clamped into [xa, xb].
float portRoutes(vec2 Q, float yIn, float yOut, float xa, float xb, float hw, inout float C) {
  float M = 0.0;
  for (int j = 0; j < 4; j++) {
    if (j >= nIn) break;
    vec2 to = vec2(clamp(inL[j].x, xa, xb), yIn);
    M = max(M, route(Q, inL[j], to, inF[j] == 1 ? 0 : 1, hw));
    C = max(C, cv(boxd(Q, to, vec2(hw * 0.8))));
  }
  for (int j = 0; j < 4; j++) {
    if (j >= nOut) break;
    vec2 to = vec2(clamp(outL[j].x, xa, xb), yOut);
    M = max(M, route(Q, outL[j], to, outF[j] == 1 ? 0 : 1, hw));
    C = max(C, cv(boxd(Q, to, vec2(hw * 0.8))));
  }
  return M;
}

// A metal plate stitched to the one below by a dense array of vias: a
// capacitor, or a power strap's landing. Gate wire sets the via pitch.
void viaArray(vec2 q, vec2 wh) {
  vec2 c = wh * 0.5;
  float g = min(gWire, 3.0);
  float plate = cv(rboxd(q, c, c - 0.1, 0.04));
  m1 = max(m1, cv(rboxd(q, c, c - 0.08, 0.04)));
  poly = max(poly, cv(rboxd(q, c, c - 0.05, 0.03)) * (1.0 - plate));
  m2 = max(m2, plate);
  float p = 0.07 * g, k = lodk(p);
  vec2 gq = (fract((q - c) / p + 0.5) - 0.5) * p;
  float vv = cv(boxd(gq, vec2(0), vec2(p * 0.22))) * cv(rboxd(q, c, c - 0.16, 0.02));
  via = max(via, mix(0.18 * plate, vv, k));
}

// A serpentine resistor: a poly meander filling the cell, metal at its two
// ends, the inputs routed to one end and the outputs to the other.
void serpentine(vec2 q, vec2 wh, ivec2 org, bool tr) {
  vec2 Q = tr ? q.yx : q, WH = tr ? wh.yx : wh;
  float L = WH.x, S = WH.y, g = min(gWire, 3.0);
  collectPorts(wh, org, tr);
  float xa = 0.18, xb = L - 0.18, ya = 0.2, yb = S - 0.2;
  float p = max(0.06, 0.08 * g), hw = 0.28 * p, k = lodk(p);
  int n = max(int((xb - xa) / p), 2);
  float x0 = (xa + xb) * 0.5 - float(n) * 0.5 * p;
  float i = clamp(floor((Q.x - x0) / p), 0.0, float(n - 1));
  float cx = x0 + (i + 0.5) * p;
  float P = cv(boxd(Q, vec2(cx, (ya + yb) * 0.5), vec2(hw, (yb - ya) * 0.5)));
  // The bends: strip i joins i + 1 at the top when i is even, else the bottom.
  for (int j = -1; j <= 0; j++) {
    float b = i + float(j);
    if (b < 0.0 || b > float(n - 2)) continue;
    float by = mod(b, 2.0) < 0.5 ? yb : ya;
    P = max(P, cv(boxd(Q, vec2(x0 + (b + 1.0) * p, by), vec2(0.5 * p + hw, hw))));
  }
  float tone = cv(boxd(Q, WH * 0.5, vec2((xb - xa) * 0.5, (yb - ya) * 0.5)));
  poly = max(poly, mix(0.55 * tone, P, k));
  // The ends: a contact on each, metal 1 out to the edge's middle.
  float C = 0.0;
  vec2 e0 = vec2(x0 + 0.5 * p, ya), e1 = vec2(x0 + (float(n) - 0.5) * p, mod(float(n - 1), 2.0) < 0.5 ? ya : yb);
  if (n % 2 == 0) e1.y = ya;
  float M1 = max(cv(boxd(Q, e0, vec2(0.05 * g))), cv(boxd(Q, e1, vec2(0.05 * g))));
  C = max(cv(boxd(Q, e0, vec2(0.025 * g))), cv(boxd(Q, e1, vec2(0.025 * g))));
  float M2 = 0.0;
  for (int j = 0; j < 4; j++) {
    if (j >= nIn) break;
    M2 = max(M2, route(Q, inL[j], e0, inF[j] == 1 ? 0 : 1, 0.03 * g));
  }
  for (int j = 0; j < 4; j++) {
    if (j >= nOut) break;
    M2 = max(M2, route(Q, outL[j], e1, outF[j] == 1 ? 0 : 1, 0.03 * g));
  }
  m1 = max(m1, M1);
  m2 = max(m2, M2);
  via = max(via, C);
}

// Rows of looped metal over stippled diffusion: the omega-shaped cells of
// an old standard-cell row, bussed along the top. Not a real circuit.
void loops(vec2 q, vec2 wh, ivec2 org, bool tr, vec2 w) {
  vec2 Q = tr ? q.yx : q, WH = tr ? wh.yx : wh;
  float L = WH.x, S = WH.y, g = min(gWire, 3.0);
  collectPorts(wh, org, tr);
  float xa = 0.12, xb = L - 0.12;
  float body = cv(rboxd(Q, WH * 0.5, vec2((xb - xa) * 0.5, S * 0.5 - 0.12), 0.04));
  // Diffusion with a stipple of contacts.
  float sp = 0.045, sk = lodk(sp);
  vec2 sq = (fract(w / sp) - 0.5) * sp;
  act = max(act, body);
  via = max(via, body * mix(0.12, cv(length(sq) - sp * 0.18), sk) * 0.6);
  // Two rows of loops (one for a short cell), each a rounded outline.
  float p = max(0.12, 0.16 * g), k = lodk(p);
  int n = max(int((xb - xa) / p), 1);
  float x0 = (xa + xb) * 0.5 - float(n) * 0.5 * p;
  float i = clamp(floor((Q.x - x0) / p), 0.0, float(n - 1));
  float cx = x0 + (i + 0.5) * p;
  float t = 0.018 * g;
  float M1 = 0.0, C = 0.0;
  float rows = S >= 1.5 ? 2.0 * floor(S) : 2.0;
  float rh = (S - 0.3) / rows;
  float r = clamp(floor((Q.y - 0.15) / rh), 0.0, rows - 1.0);
  float cy = 0.15 + (r + 0.5) * rh;
  vec2 lh = vec2(0.32 * p, 0.3 * rh);
  float ring = abs(rboxd(Q, vec2(cx, cy), lh, min(lh.x, lh.y) * 0.9)) - t;
  M1 = cv(ring);
  C = cv(length(Q - vec2(cx, cy + lh.y)) - t * 1.6);
  // The bus along each row's top, through the loops' crowns.
  float M2 = cv(boxd(Q, vec2((xa + xb) * 0.5, cy + lh.y), vec2((xb - xa) * 0.5 - 0.02, t * 1.2)));
  M2 = max(M2, portRoutes(Q, 0.15 + rh * 0.5 + 0.3 * rh, 0.15 + rh * 0.5 + 0.3 * rh, xa + 0.05, xb - 0.05, 0.03 * g, C));
  float tone = body;
  m1 = max(m1, mix(0.35 * tone, M1 * body, k));
  m2 = max(m2, M2);
  via = max(via, C * k);
}

void machine(vec2 f, uint x, uvec4 cell, ivec2 c) {
  ivec2 l = ivec2(int(cell.y & 255u), int((cell.y >> 8) & 255u));
  vec2 q = vec2(l) + f;
  vec2 wh = vec2(float((cell.y >> 16) & 255u), float(cell.y >> 24));
  int grp = int(x >> 30);
  gStyle = grp == 0 ? u_gateStyles.x : grp == 1 ? u_gateStyles.y : u_gateStyles.z;
  gWire = grp == 0 ? u_gateWs.x : grp == 1 ? u_gateWs.y : u_gateWs.z;
  int sty = int(gStyle + 0.5);
  RAMP = u_rampG * RAMP / u_ramp;   // keeps the fuzz
  bool tr = wh.y > wh.x;
  if (sty == 2) goldblock(q, wh);
  else if (sty == 1) fingers(q, wh, c - l, tr);
  else if (sty == 3) viaArray(q, wh);
  else if (sty == 4) serpentine(q, wh, c - l, tr);
  else if (sty == 5) loops(q, wh, c - l, tr, vec2(c) + f);
  else gatecell(q, wh, c - l, tr);
  machinePorts(f, x);
  int gid = int(cell.z & 15u);
  if (u_glyphs > 0.5 && gid > 0) {
    float s = min(wh.x, wh.y), t = 0.03 * s, fl;
    float st = glyph(gid, q - wh * 0.5, 0.2 * s, t, fl);
    float cg = max(bandc(st, t), cv(fl));
    // On a gold block the glyph is etched through the gold to the metal.
    if (sty == 2) gold = min(gold, 1.0 - cg);
    else m2 = max(m2, cg);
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
  act = 0.0; poly = 0.0; m1 = 0.0; m2 = 0.0; padOpen = 0.0; via = 0.0; ball = 0.0; crackDip = 0.0; gold = 0.0;
  RAMP = u_ramp; ROUGH = 0.0; gStyle = 0.0; gWire = 1.0;
  float drift = (fbm(w / u_tVarScale, 3u) - 0.5) * 2.0 * u_tVar, cdrift = 0.0;
  // Etched edges: a noise field nudges every edge in or out, and (fuzz)
  // widens and narrows the sidewall itself.
  if (u_rough > 0.0) ROUGH = (fbm(w / u_roughScale, 5u) - 0.5) * 2.0 * u_rough;
  if (u_fuzz > 0.0) RAMP *= 1.0 + u_fuzz * 2.0 * vnoise(w / (u_roughScale * 1.7), 7u);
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
    else if (kind == 3u) {
      machine(f, x, cell, c);
      // Cell variety: each machine's own films a little thicker or thinner
      // (not the field round it, or the cell's square would show).
      cdrift = (float((cell.z >> 4) & 1023u) / 1023.0 - 0.5) * 2.0 * u_cellVar;
    }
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
    col = mix(col, lut(R_SI, u_tAct + drift + cdrift), act);
    col = mix(col, lut(R_POLY, u_tPoly + drift + cdrift), poly);
    col = mix(col, lut(R_METAL, u_tM1 + drift + cdrift), m1);
    vec3 top = lut(R_METAL, u_tM2 + drift + cdrift);
    // Grain: the top metal's hillocks and grain boundaries.
    float gk = lodk(0.06) * u_grain;
    float gn = vnoise(w * 28.0, 11u) - 0.5;
    top *= 1.0 + gn * 0.18 * gk;
    col = mix(col, top, m2);
    col = mix(col, lut(R_BARE, 0.0) * (0.96 + gn * 0.1 * gk), padOpen);
    col *= 1.0 - 0.7 * crackDip;
    col = mix(col, lut(R_GOLD, 0.0) * (0.85 + 0.15 * vnoise(w * 9.0, 13u)), ball);
    col *= 1.0 - 0.28 * via;
    // Plated gold: over everything, never planarised, an orange-peel
    // surface. Its tall sidewall is what outlines it.
    float gp = vnoise(w * 6.0, 17u) - 0.5;
    col = mix(col, lut(R_GOLD, 0.0) * (0.92 + 0.1 * gp * lodk(0.15)), gold);
    h = 1.2 * gold + 0.006 * gp * gold * lodk(0.15) + (1.0 - u_planar) * (0.12 * act + 0.35 * poly + 0.5 * m1) + 0.8 * m2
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
// Linear light in a post texture: as is in half float, or square-rooted
// into 8 bits (darks keep their steps), scaled so 4 fits.
const POST_COMMON = `
uniform float u_post8;
vec3 encL(vec3 I) { return u_post8 > 0.5 ? sqrt(clamp(I * 0.25, 0.0, 1.0)) : I; }
vec3 decL(vec3 e) { return u_post8 > 0.5 ? e * e * 4.0 : e; }
`;

// Pass 2: the microscope. Linear light out, no blur: everything optical
// past the specimen is pass 3 and 4's.
const SHADE_FS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
${POST_COMMON}
uniform sampler2D u_g;
uniform ivec2 u_size;
uniform float u_enc;
uniform float u_cellUm, u_k, u_mode, u_na, u_scatter, u_dicAngle, u_dicGain, u_exposure;
out vec4 o;
float hAt(ivec2 p) {
  vec4 g = texelFetch(u_g, clamp(p, ivec2(0), u_size - 1), 0);
  return u_enc > 0.5 ? g.a * 5.0 - 3.0 : g.a;
}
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
  o = vec4(encL(max(I * u_exposure, 0.0)), 1.0);
}
`;

// Pass 3: one direction of a separable Gaussian, two at once (MRT): the
// focus blur of src0, and the wide halo of src1 that ringing and halation
// read. Radii in render px; the focus one grows toward the rim (field
// curvature). Run across, then down. Taps are bilinear, so a radius too
// big for the tap budget samples at a wider step and stays smooth.
const BLUR_FS = `#version 300 es
precision highp float;
precision highp int;
${POST_COMMON}
uniform sampler2D u_src0, u_src1;
uniform vec2 u_dir;            // (1, 0) or (0, 1)
uniform vec2 u_off, u_full;    // this tile in the whole picture
uniform float u_sigF, u_field, u_sigW;
layout(location = 0) out vec4 o0;
layout(location = 1) out vec4 o1;
vec3 gauss(sampler2D t, vec2 uv, vec2 px, float sig) {
  if (sig < 0.3) return decL(texture(t, uv).rgb);
  float st = max(1.0, sig * 3.0 / 24.0);
  int n = int(ceil(sig * 3.0 / st));
  vec3 acc = vec3(0.0); float wsum = 0.0;
  for (int i = -24; i <= 24; i++) {
    if (i < -n || i > n) continue;
    float x = float(i) * st, w = exp(-0.5 * x * x / (sig * sig));
    acc += decL(texture(t, uv + u_dir * px * x).rgb) * w;
    wsum += w;
  }
  return acc / wsum;
}
void main() {
  vec2 size = vec2(textureSize(u_src0, 0)), px = 1.0 / size;
  vec2 uv = gl_FragCoord.xy * px;
  vec2 r = (gl_FragCoord.xy + u_off) / u_full - 0.5;
  float sf = u_sigF + u_field * dot(r, r) * 4.0;
  o0 = vec4(encL(gauss(u_src0, uv, px, sf)), 1.0);
  o1 = vec4(encL(u_sigW > 0.0 ? gauss(u_src1, uv, px, u_sigW) : decL(texture(u_src1, uv).rgb)), 1.0);
}
`;

// Pass 4: the camera. Ringing (a difference of Gaussians: an edge's bright
// side brighter, its dark side darker), halation (light from bright areas
// spilling into dark), lateral chromatic aberration (red and blue sampled
// a little apart, more at the rim, bilinear so it is smooth), then the
// vignette, stitched tiles, the sRGB curve, contrast, saturation and noise.
const FINAL_FS = `#version 300 es
precision highp float;
precision highp int;
${COMMON}
${POST_COMMON}
uniform sampler2D u_F, u_W;
uniform vec2 u_off, u_full;
uniform float u_ring, u_glow, u_chroma;
uniform float u_contrast, u_saturation, u_vignette, u_tiles, u_tileVar, u_noise;
out vec4 o;
float srgb(float v) { v = clamp(v, 0.0, 1.0); return v <= 0.0031308 ? 12.92 * v : 1.055 * pow(v, 1.0 / 2.4) - 0.055; }
void main() {
  vec2 size = vec2(textureSize(u_F, 0)), px = 1.0 / size;
  vec2 uv = gl_FragCoord.xy * px;
  vec2 fp = gl_FragCoord.xy + u_off;
  vec2 r = fp / u_full - 0.5;
  vec3 A = decL(texture(u_F, uv).rgb);
  if (u_chroma > 0.0) {
    vec2 sh = r * 2.0 * u_chroma * px * (u_full / max(u_full.x, u_full.y));
    A.r = decL(texture(u_F, uv + sh).rgb).r;
    A.b = decL(texture(u_F, uv - sh).rgb).b;
  }
  vec3 W = decL(texture(u_W, uv).rgb);
  vec3 I = A + u_ring * 1.5 * (A - W);
  I += u_glow * max(W - A, 0.0) + u_glow * 0.25 * W;
  I = max(I, 0.0);
  I *= 1.0 - u_vignette * dot(r, r) * 1.6;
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
// The post blurs' radii in render px, for a target at `ps` render px per
// screen device px. The focus radius grows by field * |r|^2 * 4 toward the
// rim (|r| = 0.71 at a corner, so a corner gains twice the field term).
export function postSigmas(d, ps) {
  const f = (d.dieBlur || 0) * ps, field = (d.dieFieldBlur || 0) * 3 * ps;
  const w = (d.dieRing > 0 || d.dieGlow > 0) ? Math.max(1, (d.dieHaloPx || 12) * ps) : 0;
  return { f, field, w, any: f >= 0.3 || field > 0 || w > 0 };
}

// An export tile's apron: as far as anything reads, so a tile's copied
// middle never sees its edge. Three sigmas of the widest blur, plus the
// gradient's and the chroma's reach.
export function apronFor(d, s) {
  const sp = postSigmas(d, s);
  return Math.ceil(3 * Math.max(sp.f + sp.field * 2, sp.w) + (d.dieChroma || 0) * s + 4);
}

const TILE = 2048, EXPORT_MAX_SIDE = 16384, EXPORT_MAX_PX = 120e6;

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
    this.blur = compile(gl, VS, BLUR_FS);
    this.final = compile(gl, VS, FINAL_FS);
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
    this.post = [tex(), tex(), tex()];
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

  // `p.geomKey` says when the board's lists changed. An export passes none:
  // it renders what is on screen, and the screen's draw has built the cells.
  cellsFor(board, p) {
    const key = p.geomKey;
    if (!key) {
      if (this.geomKey) return;
      throw new Error("nothing drawn yet to export");
    }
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

  // The G-buffer and three post textures, all one format (the blur's MRT
  // pass writes two at once): half float, or 8 bits without float targets.
  // All LINEAR: texelFetch ignores it, and the post passes sample between
  // texels.
  gbuffer(w, h) {
    if (this.gW === w && this.gH === h) return;
    const gl = this.gl;
    const fmt = this.float ? gl.RGBA16F : gl.RGBA8;
    const make = (old) => {
      gl.deleteTexture(old);
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texStorage2D(gl.TEXTURE_2D, 1, fmt, w, h);
      return t;
    };
    this.gTex = make(this.gTex);
    this.post = this.post.map(make);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, this.post[0], 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.gTex, 0);
    if (this.float && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.float = false; this.gW = 0;
      return this.gbuffer(w, h);
    }
    this.gW = w; this.gH = h;
  }

  // Bind `texs` as the fbo's colour attachments 0.. and draw into them.
  target(texs) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    for (let i = 0; i < 2; i++) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + i, gl.TEXTURE_2D, texs[i] || null, 0);
    gl.drawBuffers(texs.length === 2 ? [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1] : [gl.COLOR_ATTACHMENT0]);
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
    this.target([this.gTex]);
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
    const sty = k => Math.max(0, DIE_GATE_STYLES.indexOf(d[k]));
    gl.uniform3f(u.u_gateStyles, sty("dieGateStyle"), sty("dieGateStyleCtl"), sty("dieGateStyleSrc"));
    gl.uniform3f(u.u_gateWs, d.dieGateWire, d.dieGateWireCtl, d.dieGateWireSrc);
    gl.uniform1f(u.u_rampG, t.rampG);
    gl.uniform1f(u.u_rough, d.dieRough);
    gl.uniform1f(u.u_roughScale, Math.max(0.005, d.dieRoughScale));
    gl.uniform1f(u.u_fuzz, d.dieFuzz);
    gl.uniform1f(u.u_cellVar, d.dieCellVar);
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
    // Pass 2: the shading, into S.
    const [S, T1, T2] = this.post;
    this.target([S]);
    u = this.shade.u;
    gl.useProgram(this.shade.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.gTex); gl.uniform1i(u.u_g, 0);
    gl.uniform2i(u.u_size, t.w, t.h);
    gl.uniform1f(u.u_enc, enc);
    gl.uniform1f(u.u_post8, enc);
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
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // Pass 3: the blurs, S -> (T1, T2) across, then (T1, T2) -> (G, S)
    // down: the G-buffer is free once shaded. F is the focused picture, W
    // the wide halo. Skipped when nothing reads them.
    const sp = postSigmas(d, t.ps);
    let F = S, Wt = S;
    if (sp.any) {
      u = this.blur.u;
      gl.useProgram(this.blur.p);
      gl.uniform1f(u.u_post8, enc);
      gl.uniform2f(u.u_off, t.off[0], t.off[1]);
      gl.uniform2f(u.u_full, t.full[0], t.full[1]);
      gl.uniform1f(u.u_sigF, sp.f);
      gl.uniform1f(u.u_field, sp.field);
      gl.uniform1f(u.u_sigW, sp.w);
      gl.uniform1i(u.u_src0, 0); gl.uniform1i(u.u_src1, 1);
      const run = (a, b, outs, dir) => {
        this.target(outs);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, a);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, b);
        gl.uniform2f(u.u_dir, dir[0], dir[1]);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      };
      run(S, S, [T1, T2], [1, 0]);
      run(T1, T2, [this.gTex, S], [0, 1]);
      F = this.gTex; Wt = S;
    }
    // Pass 4: the camera, into the canvas.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    u = this.final.u;
    gl.useProgram(this.final.p);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, F); gl.uniform1i(u.u_F, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, Wt); gl.uniform1i(u.u_W, 1);
    gl.uniform1f(u.u_post8, enc);
    gl.uniform2f(u.u_origin, t.origin[0], t.origin[1]);
    gl.uniform1f(u.u_cpp, t.cpp);
    gl.uniform2f(u.u_off, t.off[0], t.off[1]);
    gl.uniform2f(u.u_full, t.full[0], t.full[1]);
    gl.uniform1f(u.u_ring, sp.w > 0 ? d.dieRing : 0);
    gl.uniform1f(u.u_glow, sp.w > 0 ? d.dieGlow : 0);
    gl.uniform1f(u.u_chroma, d.dieChroma * t.ps);
    gl.uniform1f(u.u_contrast, d.dieContrast);
    gl.uniform1f(u.u_saturation, d.dieSaturation);
    gl.uniform1f(u.u_vignette, d.dieVignette);
    gl.uniform1f(u.u_tiles, d.dieTiles);
    gl.uniform1f(u.u_tileVar, d.dieTileVar);
    gl.uniform1f(u.u_noise, d.dieNoise);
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
      rampG: Math.max(d.dieRoundGate, d.dieEdgePx / devPerCell),
      off: [0, 0], full: [w, h], ps: res,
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
    const rampG = Math.max(d.dieRoundGate, d.dieEdgePx / devPerCell);
    const out = document.createElement("canvas");
    out.width = W; out.height = H;
    const octx = out.getContext("2d");
    const APRON = Math.min(TILE / 4, apronFor(d, s));
    const step = TILE - 2 * APRON;
    let buf = null;
    for (let ty = 0; ty < H; ty += step) for (let tx = 0; tx < W; tx += step) {
      // A tile and its apron: the gradient reads a pixel's neighbours, so
      // the copied middle never sees the tile's edge.
      const x0 = tx - APRON, y0 = ty - APRON;   // y from the bottom
      const tw = Math.min(step, W - tx) + 2 * APRON, th = Math.min(step, H - ty) + 2 * APRON;
      this.pass(board, d, {
        w: tw, h: th, cpp, ramp, rampG,
        origin: [origin[0] + x0 * cpp, origin[1] + y0 * cpp],
        off: [x0, y0], full: [W, H], ps: s,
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

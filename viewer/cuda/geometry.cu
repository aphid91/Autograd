// From the physics to things to draw, with no trip through the CPU.
//
// Noodles, ports and tokens all come out as CURVES: tapered round segments
// in optix_curves' vertex format (two vec4 a point: position and radius;
// linear colour), a ball being a segment of no length. The rasteriser
// (raster.py) draws the same buffer, so both renderers see one picture.
// Which points make a segment never changes (geometry.py); a slot with
// nothing in it has radius 0.
//
// Gates come out as boxes: four vec4 each, centre, rotation, half extents
// and linear colour.
//
// A gate's or a chain's colour carries in w how its layer shows: hidden, or
// washed out as the editor does what cannot be touched. Ports go with their
// gate and tokens with their chain; a direct hand-off, which is on no layer,
// with its gates (status.py sees to that).
//
// The light a thing gives off goes in the fourth number of its colour, as
// geometry.py's pack_glow() has it.
//
// The curve is the web's (web/graph3d/render.js CURVE, CHAIN): each spring a
// cubic Hermite segment, Catmull-Rom at its beads, square on at its ports.

struct Geo {
  u32 nSprings, pieces, nPorts, nTokens;
  u32 tokenSlots, portBase, portVerts, tokenVerts;   // ...Verts: the first point of each kind
  float gateScale, noodleR, tokenR, portR;
  u32 nGates, spare0, spare1, spare2;
};

struct Scene { const float4 *pos, *gs, *stat; const int4 *info; float gateScale; u32 portBase; };

FN float3 anchorAt(const Scene &S, u32 p) {
  const float4 e = S.stat[S.portBase + p * 3];
  const u32 g = (u32)asInt(e.w);
  return v3(S.gs[g * 2]) + qrot(S.gs[g * 2 + 1], v3(e) * (S.gateScale * S.stat[g * 2].z));
}
FN float3 normalOf(const Scene &S, u32 p) {
  const u32 g = (u32)asInt(S.stat[S.portBase + p * 3].w);
  return qrot(S.gs[g * 2 + 1], v3(S.stat[S.portBase + p * 3 + 1]));
}
FN float3 endAt(const Scene &S, int link) { return link >= 0 ? v3(S.pos[link]) : anchorAt(S, (u32)(-2 - link)); }

struct Seg { float3 p1, p2, m1, m2; };
FN Seg segOf(const Scene &S, int a, int b) {
  Seg s;
  s.p1 = endAt(S, a); s.p2 = endAt(S, b);
  const float3 d = s.p2 - s.p1;
  const float len = length(d);
  s.m1 = d; s.m2 = d;
  if (a >= 0) { if (S.info[a].x != NONE) s.m1 = (s.p2 - endAt(S, S.info[a].x)) * 0.5f; }
  else s.m1 = normalOf(S, (u32)(-2 - a)) * len;
  if (b >= 0) { if (S.info[b].y != NONE) s.m2 = (endAt(S, S.info[b].y) - s.p1) * 0.5f; }
  else s.m2 = -normalOf(S, (u32)(-2 - b)) * len;
  return s;
}
FN float3 hermite(const Seg &s, float t) {
  const float t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * s.p1 + (t3 - 2 * t2 + t) * s.m1 + (3 * t2 - 2 * t3) * s.p2 + (t3 - t2) * s.m2;
}
// Display colours to linear.
FN float3 linear(float3 c) { return v3(powf(fmaxf(c.x, 0.0f), 2.2f), powf(fmaxf(c.y, 0.0f), 2.2f), powf(fmaxf(c.z, 0.0f), 2.2f)); }
#define SHOWN 0.0f
#define HIDDEN 1.0f
#define WASHED 2.0f
// render.js drawDim(): drained of nine tenths of its colour, then most of
// the way to the board's background.
FN float3 worn(float3 c, float state) {
  if (state != WASHED) return linear(c);
  const float grey = 0.3f * c.x + 0.59f * c.y + 0.11f * c.z;
  c = c + (v3(grey, grey, grey) - c) * 0.9f;
  return linear(c + (v3(24.0f / 255, 24.0f / 255, 29.0f / 255) - c) * 0.6f);
}
FN void point(float4 *verts, u32 i, float3 p, float r, float3 colour, float glow = 0.0f) {
  verts[i * 2] = v4(p, r);
  verts[i * 2 + 1] = v4(colour, glow);
}
FN void ball(float4 *verts, u32 i, float3 p, float r, float3 colour) { point(verts, i, p, r, colour); point(verts, i + 1, p, r, colour); }

KERNEL tubes(Geo G, const float4 *pos, const float4 *gs, const float4 *stat, const int4 *info, const int4 *springs,
             const float4 *chainColour, const float *chainGlow, float4 *verts) {
  const u32 j = ID;
  if (j >= G.nSprings) return;
  const Scene S = { pos, gs, stat, info, G.gateScale, G.portBase };
  const int4 sp = springs[j];              // a, b, chain, live
  const u32 at = j * (G.pieces + 1);
  if (!sp.w || chainColour[sp.z].w == HIDDEN) {
    for (u32 k = 0; k <= G.pieces; k++) point(verts, at + k, v3(0, 0, 0), 0.0f, v3(0, 0, 0));
    return;
  }
  const Seg s = segOf(S, sp.x, sp.y);
  const float3 c = worn(v3(chainColour[sp.z]), chainColour[sp.z].w);
  for (u32 k = 0; k <= G.pieces; k++) point(verts, at + k, hermite(s, (float)k / (float)G.pieces), G.noodleR, c, chainGlow[sp.z]);
}

KERNEL ports(Geo G, const float4 *gs, const float4 *stat, const float4 *gateColour, float4 *verts) {
  const u32 p = ID;
  if (p >= G.nPorts) return;
  const Scene S = { 0, gs, stat, 0, G.gateScale, G.portBase };
  const bool out = stat[G.portBase + p * 3 + 2].y > 0.5f;
  const u32 g = (u32)asInt(stat[G.portBase + p * 3].w);
  ball(verts, G.portVerts + p * 2, anchorAt(S, p), gateColour[g].w == HIDDEN ? 0.0f : G.portR * G.gateScale * stat[g * 2].z,
       worn(out ? v3(1.0f, 0.4f, 0.35f) : v3(0.35f, 0.55f, 1.0f), gateColour[g].w));
}

// Tokens: (chain, position along it in cells, value, 0). Bead k is at
// position k; the ports are one step past either end.
KERNEL tokens(Geo G, const float4 *pos, const float4 *gs, const float4 *stat, const int4 *info, const int4 *chains,
              const float4 *items, const float4 *chainColour, float4 *verts) {
  const u32 i = ID;
  if (i >= G.tokenSlots) return;
  const u32 at = G.tokenVerts + i * 2;
  const float state = i < G.nTokens ? chainColour[(int)items[i].x].w : HIDDEN;
  if (state == HIDDEN) { ball(verts, at, v3(0, 0, 0), 0.0f, v3(0, 0, 0)); return; }
  const Scene S = { pos, gs, stat, info, G.gateScale, G.portBase };
  const float4 it = items[i];
  const int4 c = chains[(int)it.x];        // first bead, length, source port, destination port
  const int first = c.x, L = c.y;
  const float u = fminf(it.y, (float)L);
  float3 p = v3(0, 0, 0);
  if (L > 0) {
    if (u <= (float)(L - 1)) {
      const int k = min((int)floorf(u), L - 2);
      p = L == 1 ? v3(pos[first]) : hermite(segOf(S, first + k, first + k + 1), u - (float)k);
    } else if (c.w < 0) p = v3(pos[first + L - 1]);
    else p = hermite(segOf(S, first + L - 1, -2 - c.w), u - (float)(L - 1));
  }
  ball(verts, at, p, G.tokenR, worn(it.z > 0.0f ? v3(0.35f, 0.9f, 0.42f) : v3(0.92f, 0.3f, 0.28f), state));
}

KERNEL boxes(Geo G, const float4 *gs, const float4 *stat, const float4 *gateColour, const float *gateGlow, float4 *out) {
  const u32 g = ID;
  if (g >= G.nGates) return;
  const float k = gateColour[g].w == HIDDEN ? 0.0f : G.gateScale * stat[g * 2].z;
  out[g * 4] = gs[g * 2];
  out[g * 4 + 1] = gs[g * 2 + 1];
  // A little inside its footprint, so docked gates show a seam.
  out[g * 4 + 2] = make_float4((stat[g * 2].x - 0.06f) * k, (stat[g * 2].y - 0.06f) * k, 0.4f * k, 0.0f);
  out[g * 4 + 3] = v4(worn(v3(gateColour[g]), gateColour[g].w), gateGlow[g]);
}

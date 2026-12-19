"""The plain renderer: geometry.py's buffers drawn with moderngl, quick enough
to look around in. Lit as web/graph3d/render.js's default look.

Every curve segment is an impostor: a square facing the camera round a round
cone, whose fragments cast their ray at the real shape and write its depth.
"""

import moderngl
import numpy as np

from .look import Lighting

HEAD = """#version 430
layout(std140, binding = 0) uniform Camera {
  mat4 view_proj;
  vec4 eye, right, up, light;
  vec4 background;      // as displayed; w: fog strength
  vec4 fog;             // where it starts and ends, from the eye
};
"""

SHADE = """
const vec3 SKY = vec3(0.290, 0.310, 0.361), GROUND = vec3(0.180, 0.169, 0.161);
// A sky and ground ambient, one light with a highlight, a rim, then fog.
vec3 shade(vec3 n, vec3 linear_colour, vec3 p) {
  vec3 base = pow(max(linear_colour, 0.0), vec3(1.0 / 2.2));
  vec3 l = normalize(light.xyz), v = normalize(eye.xyz - p), h = normalize(l + v);
  vec3 c = base * (mix(GROUND, SKY, n.y * 0.5 + 0.5) + 0.72 * max(dot(n, l), 0.0));
  c += 0.25 * pow(max(dot(n, h), 0.0), 40.0) + 0.15 * pow(1.0 - max(dot(n, v), 0.0), 3.0);
  return mix(c, background.rgb, background.w * smoothstep(fog.x, fog.y, length(p - eye.xyz)));
}
// With what it gives off (geometry.py pack_glow()), as displayed.
vec3 lit_up(vec3 c, float glow) {
  uint g = uint(glow + 0.5);
  return max(c, 0.45 * c + pow(vec3(g >> 16, (g >> 8) & 255u, g & 255u) / 255.0, vec3(2.0 / 2.2)));
}
float depth_of(vec3 p) { vec4 c = view_proj * vec4(p, 1.0); return c.z / c.w * 0.5 + 0.5; }
"""

CURVE_VS = HEAD + """
struct Point { vec4 at, colour; };
layout(std430, binding = 0) readonly buffer Verts { Point verts[]; };
layout(std430, binding = 1) readonly buffer Segments { uint segments[]; };
flat out vec3 a, b, colour_a, colour_b;
flat out vec2 r;
flat out float glow;
out vec3 world;
const vec2 CORNERS[6] = vec2[](vec2(-1, -1), vec2(1, -1), vec2(1, 1), vec2(-1, -1), vec2(1, 1), vec2(-1, 1));
void main() {
  uint i = segments[gl_InstanceID];
  Point p = verts[i], q = verts[i + 1];
  a = p.at.xyz; b = q.at.xyz; r = vec2(p.at.w, q.at.w);
  glow = p.colour.w; colour_a = p.colour.rgb; colour_b = q.colour.rgb;
  if (max(r.x, r.y) <= 0.0) { world = vec3(0); gl_Position = vec4(2, 2, 2, 1); return; }   // an empty slot
  float reach = (length(b - a) * 0.5 + max(r.x, r.y)) * 1.35;
  vec2 k = CORNERS[gl_VertexID] * reach;
  world = (a + b) * 0.5 + right.xyz * k.x + up.xyz * k.y;
  gl_Position = view_proj * vec4(world, 1.0);
}
"""

CURVE_FS = HEAD + SHADE + """
flat in vec3 a, b, colour_a, colour_b;
flat in vec2 r;
flat in float glow;
in vec3 world;
out vec4 result;
// A ray against a round cone (iq's intersector): distance and normal, or
// a distance of 0 or less for a miss.
vec4 round_cone(vec3 ro, vec3 rd) {
  vec3 ba = b - a, oa = ro - a, ob = ro - b;
  float rr = r.x - r.y, m0 = dot(ba, ba), m1 = dot(ba, oa), m2 = dot(ba, rd);
  float m3 = dot(rd, oa), m5 = dot(oa, oa), m6 = dot(ob, rd), m7 = dot(ob, ob), d2 = m0 - rr * rr;
  if (d2 > 1e-8) {
    float k2 = d2 - m2 * m2, k1 = d2 * m3 - m1 * m2 + m2 * rr * r.x;
    float k0 = d2 * m5 - m1 * m1 + m1 * rr * r.x * 2.0 - m0 * r.x * r.x, h = k1 * k1 - k0 * k2;
    if (h >= 0.0 && abs(k2) > 1e-10) {
      float t = (-sqrt(h) - k1) / k2, y = m1 - r.x * rr + t * m2;
      if (y > 0.0 && y < d2) return vec4(t, normalize(d2 * (oa + t * rd) - ba * y));
    }
  }
  vec4 best = vec4(-1.0);
  float h1 = m3 * m3 - m5 + r.x * r.x;
  if (h1 > 0.0) { float t = -m3 - sqrt(h1); best = vec4(t, (oa + t * rd) / r.x); }
  float h2 = m6 * m6 - m7 + r.y * r.y;
  if (h2 > 0.0) { float t = -m6 - sqrt(h2); if (best.x <= 0.0 || t < best.x) best = vec4(t, (ob + t * rd) / r.y); }
  return best;
}
void main() {
  vec3 rd = normalize(world - eye.xyz);
  vec4 hit = round_cone(eye.xyz, rd);
  if (hit.x <= 0.0) discard;
  vec3 p = eye.xyz + rd * hit.x, ab = b - a;
  float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-12), 0.0, 1.0);
  result = vec4(lit_up(shade(normalize(hit.yzw), mix(colour_a, colour_b, t), p), glow), 1.0);
  gl_FragDepth = depth_of(p);
}
"""

BOX_VS = HEAD + """
struct Box { vec4 at, turn, half_size, colour; };
layout(std430, binding = 0) readonly buffer Boxes { Box boxes[]; };
out vec3 normal, world;
flat out vec4 colour;
vec3 turned(vec4 q, vec3 v) { vec3 t = 2.0 * cross(q.xyz, v); return v + q.w * t + cross(q.xyz, t); }
const vec2 CORNERS[6] = vec2[](vec2(-1, -1), vec2(1, -1), vec2(1, 1), vec2(-1, -1), vec2(1, 1), vec2(-1, 1));
void main() {
  Box box = boxes[gl_InstanceID];
  int face = gl_VertexID / 6, axis = face / 2;
  float s = (face & 1) == 1 ? 1.0 : -1.0;
  vec2 uv = CORNERS[gl_VertexID % 6];
  vec3 n = vec3(0), p;
  n[axis] = s;
  p[axis] = s; p[(axis + 1) % 3] = uv.x; p[(axis + 2) % 3] = uv.y;
  normal = turned(box.turn, n);
  world = box.at.xyz + turned(box.turn, p * box.half_size.xyz);
  colour = box.colour;
  gl_Position = view_proj * vec4(world, 1.0);
}
"""

BOX_FS = HEAD + SHADE + """
in vec3 normal, world;
flat in vec4 colour;
out vec4 result;
void main() { result = vec4(lit_up(shade(normalize(normal), colour.rgb, world), colour.w), 1.0); }
"""

class Raster:
    def __init__(self, ctx):
        self.ctx = ctx
        self.curves = ctx.program(vertex_shader=CURVE_VS, fragment_shader=CURVE_FS)
        self.boxes = ctx.program(vertex_shader=BOX_VS, fragment_shader=BOX_FS)
        # Nothing comes in as attributes: the shaders read the buffers.
        self.curve_vao = ctx.vertex_array(self.curves, [])
        self.box_vao = ctx.vertex_array(self.boxes, [])
        self.camera = ctx.buffer(reserve=160)

    def draw(self, target, size, view, geometry, lighting=Lighting()):
        """`view`: camera.Orbit.view(). `target`: a framebuffer."""
        ctx = self.ctx
        target.use()
        ctx.viewport = (0, 0, *size)
        ctx.clear(*lighting.background, 1.0, depth=1.0)
        ctx.enable_only(moderngl.DEPTH_TEST)
        self.camera.write(np.concatenate([
            view.view_proj.T.ravel(), view.eye, [1], view.right, [0], view.up, [0], lighting.sun_direction, [0],
            lighting.background, [0.5], [0.8 * view.distance, 3 * view.distance, 0, 0]]).astype("f4").tobytes())
        self.camera.bind_to_uniform_block(0)
        if geometry.graph.n_gates:
            geometry.boxes.gl.bind_to_storage_buffer(0)
            self.box_vao.render(moderngl.TRIANGLES, vertices=36, instances=geometry.graph.n_gates)
        if geometry.n_segments:
            geometry.verts.gl.bind_to_storage_buffer(0)
            geometry.segments.bind_to_storage_buffer(1)
            self.curve_vao.render(moderngl.TRIANGLES, vertices=6, instances=geometry.n_segments)
        ctx.disable(moderngl.DEPTH_TEST)

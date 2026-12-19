"""The path tracer: the same buffers as raster.py, through optix_curves.

It asks nothing of the rest but to be told when the scene changes
(geometry.version). While nothing does, neither the board nor the view nor a
dial, each frame adds to the last picture, and it refines.

Tracing is quick and denoising is not: its time goes by the pixel, 5 ms at
960x600 and 23 ms at 1080p on an RTX 5060. So a picture that is changing is
traced small enough to keep up and scaled to fit, and one that has stopped is
done over at full size.
"""

import math
import time

import moderngl
import numpy as np

from .geometry import NOODLE, PORT, TOKEN
from .optix_curves import BRDF_GLOSSY, CurveRenderer, RenderSettings, pack_material
from .raster import BACKGROUND, LIGHT

SETTLED = 0.15                # seconds without a change that count as still

BLIT_VS = """#version 430
out vec2 uv;
void main() { uv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0; gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0); }
"""
# The renderer's light is linear and without limit: Narkowicz's fit of the
# ACES film curve, then the display's gamma.
A, B, C, D, E = 2.51, 0.03, 2.43, 0.59, 0.14
BLIT_FS = f"""#version 430
uniform sampler2D image;
uniform float exposure;
in vec2 uv;
out vec4 result;
void main() {{
  vec3 x = texture(image, uv).rgb * exposure;
  x = clamp((x * ({A} * x + {B})) / (x * ({C} * x + {D}) + {E}), 0.0, 1.0);
  result = vec4(pow(x, vec3(1.0 / 2.2)), 1.0);
}}
"""


def before_film(displayed):
    """The light that the film curve and gamma show as this colour."""
    y = np.asarray(displayed, float) ** 2.2
    a, b, c = y * C - A, y * D - B, y * E
    return (-b - np.sqrt(b * b - 4 * a * c)) / (2 * a)


class Eye:
    """A camera.View as the renderer asks for one."""

    def __init__(self, view):
        self.view = view

    def basis(self, aspect, fov):
        v, k = self.view, math.tan(math.radians(fov) / 2)
        return v.eye, v.right * k * aspect, v.up * k, v.forward

    def lens_basis(self):
        return self.view.right, self.view.up


class Tracer:
    def __init__(self, ctx):
        """Raises if OptiX is not here to use."""
        self.ctx = ctx
        self.renderer = CurveRenderer(ctx, boxes=True)
        self.settings = RenderSettings(
            sun_direction=LIGHT, sun_color=(1.0, 0.95, 0.88), sun_intensity=12.0,
            sky_color_top=(0.5, 0.6, 0.8), sky_color_bottom=(0.1, 0.09, 0.09),
            default_brdf=BRDF_GLOSSY, box_brdf=BRDF_GLOSSY, box_rounding=0.08, ray_epsilon=1e-3,
            max_bounces=4, samples_per_frame=2, accumulate=True, denoise=True, emission_scale=3.0)
        self.exposure = 1.0
        self.blur = 0.0                   # the lens's radius, as a share of the distance to the target
        self.glow = False                 # tokens as lights
        self.moving_pixels = 0.65         # millions, at most, while the picture changes
        self.enough = 4096                # samples a pixel, then rest
        self.blit = ctx.program(vertex_shader=BLIT_VS, fragment_shader=BLIT_FS)
        self.vao = ctx.vertex_array(self.blit, [])
        self.geometry = self.strands = None
        self.materials = ctx.buffer(reserve=12)
        self.texture = self.shown = None
        self.changed = 0.0                # when it last did

    @property
    def samples(self):
        return self.renderer.sample_count

    def bind(self, geometry):
        self.forget()
        kinds = geometry.kinds.astype("u4")
        self.strands = self.ctx.buffer(kinds.tobytes() or bytes(4))
        self.renderer.set_geometry(geometry.verts.gl, geometry.segments, self.strands, self.materials,
                                   geometry.n_segments, geometry.n_verts)
        self.renderer.set_boxes(geometry.boxes.gl, geometry.graph.n_gates)
        self.geometry = geometry

    def forget(self):
        """Let go of the geometry. Before its buffers are released."""
        if self.geometry is not None:
            self.renderer.release_geometry()
            self.strands.release()
            self.geometry = self.shown = None

    def draw(self, target, size, view, geometry, still=False):
        """`view`: camera.Orbit.view(). `target`: a framebuffer. `still`: at
        full size, whether or not it is changing."""
        s = self.settings
        s.fov = math.degrees(view.fov)
        s.aperture, s.focal_plane_depth = self.blur * view.distance, view.distance
        s.backdrop = tuple(before_film(BACKGROUND) / self.exposure)
        if geometry is not self.geometry:
            self.bind(geometry)
        # The exposure only matters to the backdrop, but that is in the picture.
        shows = (geometry.version, size, view.eye.tobytes(), view.forward.tobytes(), view.right.tobytes(),
                 self.glow, repr(s.copy(samples_per_frame=1)))
        if shows != self.shown:
            if self.shown is None or shows[0] != self.shown[0]:
                self.renderer.mark_geometry_dirty()
            self.materials.write(self.material_table().tobytes())
            self.renderer.reset_accumulation()
            self.shown, self.changed = shows, time.perf_counter()
        traced = size
        if s.denoise and not still and time.perf_counter() - self.changed < SETTLED:
            scale = min(1.0, math.sqrt(self.moving_pixels * 1e6 / (size[0] * size[1])))
            traced = tuple(max(1, round(n * scale)) for n in size)
        if self.texture is not None and traced != self.texture.size:
            self.renderer.reset_accumulation()
        if self.texture is None or self.samples < self.enough:
            self.texture = self.renderer.render(*traced, Eye(view), s, flip_y=False)
        target.use()
        self.ctx.viewport = (0, 0, *size)
        self.ctx.disable(moderngl.DEPTH_TEST)
        self.texture.use(0)
        self.blit["exposure"] = self.exposure
        self.vao.render(moderngl.TRIANGLES, vertices=3)

    def material_table(self):
        out = np.zeros(3, "u4")
        out[NOODLE] = out[PORT] = pack_material(BRDF_GLOSSY, ior=1.5)
        out[TOKEN] = pack_material(BRDF_GLOSSY, emissive=self.glow, ior=1.5)
        return out

    def release(self):
        self.forget()
        self.renderer.cleanup()

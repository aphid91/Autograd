"""Curve geometry buffer format — the module's public data contract.

A scene is three ModernGL buffers. The renderer never copies them to the host;
they are registered with CUDA and read in place by OptiX.

**Vertex buffer** — ``VERTEX_STRIDE`` (8) floats per control point:

===========  =====================================================
 offset       meaning
===========  =====================================================
 0, 1, 2      position xyz (world space)
 3            radius (world units; 0 collapses the point)
 4, 5, 6      color rgb (linear, not sRGB)
 7            reserved — currently unused, keeps the stride at 8
===========  =====================================================

Color and radius are interpolated **along** each segment using OptiX's curve
parameter, so a taper or a color ramp needs no extra data: just author
different values at the two ends.

**Segment buffer** — one ``uint32`` per segment, holding the index of that
segment's *first* control point. This is passed to OptiX as its index buffer
verbatim. Because each segment names its own start, strands may have any
number of segments, and strands of different lengths can share one buffer.

A strand of ``n`` control points contributes ``n - 1`` segments::

    vertices  v0   v1   v2   v3
    segments  [0,  1,   2]          -> v0-v1, v1-v2, v2-v3

**Strand buffer** (optional) — one ``uint32`` per segment giving the strand it
belongs to. Only needed for per-strand materials; pass ``None`` to give every
segment the renderer's default BRDF.

**Strand material buffer** (optional) — one packed ``uint32`` per *strand*
(indexed by the strand id above). See :func:`pack_material`.

A sphere is a degenerate curve: a single segment whose two control points
share a position. The radius still applies, so it renders as a ball.
"""

from __future__ import annotations

import numpy as np

#: Floats per control point in the vertex buffer.
VERTEX_STRIDE = 8

# Curve basis. Linear segments span two control points and meet at hard
# corners; quadratic B-splines span three and join with C1 continuity, so a
# polyline authored for one reads as a smooth thread under the other.
#
# The B-spline is an *approximating* basis: the curve passes through the
# midpoints of the control polygon's edges rather than the control points
# themselves, which is why a spline strand looks slightly shrunken beside its
# linear twin. It is the cheapest of OptiX's three spline types.
CURVE_LINEAR = 0
CURVE_QUADRATIC_BSPLINE = 1

CURVE_TYPE_NAMES = ("Linear", "Quadratic B-spline")

#: Control points a single segment of each basis consumes.
CURVE_POINTS_PER_SEGMENT = (2, 3)


def segments_per_strand(point_count, curve_type=CURVE_LINEAR):
    """Segments a strand of ``point_count`` control points yields.

    A strand of n points gives n-1 linear segments but only n-2 quadratic
    ones, because each spline segment needs a third point. Strands too short
    for the basis yield nothing rather than a negative count.
    """
    span = CURVE_POINTS_PER_SEGMENT[int(curve_type)]
    return max(0, int(point_count) - span + 1)

# Vertex buffer column offsets.
V_POSITION = 0
V_RADIUS = 3
V_COLOR = 4
V_RESERVED = 7

# BRDF identifiers. These must match the MAT_* defines in cuda_src.py.
BRDF_DIFFUSE = 0
BRDF_GLOSSY = 1
BRDF_MIRROR = 2

BRDF_NAMES = ("Diffuse", "Glossy", "Mirror")

# Packed per-strand material bit layout (uint32):
#
#   bits  0-1   BRDF id (0 diffuse, 1 glossy, 2 mirror)
#   bit   2     emissive flag — the vertex color is radiance, not albedo
#   bits  8-15  IOR, quantized: ior = 1 + q/16  (q=8 -> 1.5)
#
# Bits 3-7 and 16-31 are unassigned and read as zero, leaving room to add
# roughness or a light-group id later without changing the buffer format.
_BRDF_MASK = 0x3
_EMISSIVE_BIT = 1 << 2
_IOR_SHIFT = 8
_IOR_MASK = 0xFF
_IOR_SCALE = 16.0


def pack_material(brdf=BRDF_DIFFUSE, emissive=False, ior=1.5):
    """Pack a per-strand material into the ``uint32`` the shader unpacks.

    Args:
        brdf: One of ``BRDF_DIFFUSE`` / ``BRDF_GLOSSY`` / ``BRDF_MIRROR``.
        emissive: If True the strand emits its vertex color as radiance
            (scaled by the renderer's ``emission_scale``) instead of
            reflecting light.
        ior: Index of refraction for the glossy Fresnel term. Quantized to
            1/16 steps over the range 1.0 - 16.9; ignored by the other BRDFs.

    Returns:
        ``numpy.uint32`` suitable for the strand-material buffer.
    """
    q = int(round((float(ior) - 1.0) * _IOR_SCALE))
    q = max(0, min(_IOR_MASK, q))
    bits = (int(brdf) & _BRDF_MASK) | (q << _IOR_SHIFT)
    if emissive:
        bits |= _EMISSIVE_BIT
    return np.uint32(bits)


def unpack_material(bits):
    """Inverse of :func:`pack_material`, for tests and debugging.

    Returns:
        ``(brdf, emissive, ior)``.
    """
    bits = int(bits)
    return (
        bits & _BRDF_MASK,
        bool(bits & _EMISSIVE_BIT),
        1.0 + ((bits >> _IOR_SHIFT) & _IOR_MASK) / _IOR_SCALE,
    )


class CurveScene:
    """Host-side builder that assembles strands into the three GPU buffers.

    Convenience only — the renderer accepts any ModernGL buffers matching the
    format above, so a project generating geometry on the GPU can skip this
    entirely and hand over its own compute-shader output.

    Usage::

        scene = CurveScene()
        scene.add_strand(points, radii=0.01, color=(0.9, 0.2, 0.2))
        vbuf, sbuf, strand_buf, mat_buf = scene.upload(ctx)
    """

    def __init__(self):
        self._vertices = []      # list of (n, 8) float32 blocks
        self._segments = []      # list of (m,) uint32 blocks
        self._strand_ids = []    # list of (m,) uint32 blocks
        self._materials = []     # one packed uint32 per strand
        self._vertex_total = 0

    # -- construction ---------------------------------------------------

    def add_strand(self, positions, radii, color, material=None):
        """Append one strand (a polyline of control points).

        Args:
            positions: ``(n, 3)`` array of control-point positions, n >= 2.
            radii: Scalar, or ``(n,)`` array for a per-point taper.
            color: ``(3,)`` RGB, or ``(n, 3)`` for a gradient along the strand.
            material: Packed material from :func:`pack_material`. ``None``
                uses the renderer's default BRDF.

        Returns:
            The strand's index, matching its slot in the material buffer.
        """
        pos = np.asarray(positions, dtype=np.float32).reshape(-1, 3)
        n = len(pos)
        if n < 2:
            raise ValueError(f"a strand needs >= 2 control points, got {n}")

        block = np.zeros((n, VERTEX_STRIDE), dtype=np.float32)
        block[:, V_POSITION:V_POSITION + 3] = pos
        block[:, V_RADIUS] = np.broadcast_to(
            np.asarray(radii, dtype=np.float32), (n,))
        block[:, V_COLOR:V_COLOR + 3] = np.broadcast_to(
            np.asarray(color, dtype=np.float32).reshape(-1, 3), (n, 3))

        # Segment i spans control points (base + i, base + i + 1).
        base = self._vertex_total
        strand_id = len(self._materials)
        seg = np.arange(base, base + n - 1, dtype=np.uint32)

        self._vertices.append(block)
        self._segments.append(seg)
        self._strand_ids.append(np.full(n - 1, strand_id, dtype=np.uint32))
        self._materials.append(
            pack_material() if material is None else np.uint32(material))
        self._vertex_total += n
        return strand_id

    def add_sphere(self, center, radius, color, material=None):
        """Append a sphere as a degenerate (zero-length) segment."""
        c = np.asarray(center, dtype=np.float32).reshape(3)
        return self.add_strand(np.stack([c, c]), radius, color, material)

    # -- output ---------------------------------------------------------

    @property
    def segment_count(self):
        return sum(len(s) for s in self._segments)

    @property
    def vertex_count(self):
        return self._vertex_total

    def arrays(self):
        """Return the four host arrays ``(vertices, segments, strands, materials)``."""
        if not self._vertices:
            raise ValueError("scene is empty")
        return (
            np.concatenate(self._vertices).ravel(),
            np.concatenate(self._segments),
            np.concatenate(self._strand_ids),
            np.asarray(self._materials, dtype=np.uint32),
        )

    def upload(self, ctx):
        """Upload to ModernGL buffers.

        Returns:
            ``(vertex_buffer, segment_buffer, strand_buffer, material_buffer)``
            ready to pass to :meth:`CurveRenderer.set_geometry`.
        """
        vertices, segments, strands, materials = self.arrays()
        return (
            ctx.buffer(vertices.tobytes()),
            ctx.buffer(segments.tobytes()),
            ctx.buffer(strands.tobytes()),
            ctx.buffer(materials.tobytes()),
        )

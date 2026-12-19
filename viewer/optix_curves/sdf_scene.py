"""Optional SDF scene: a sphere-traced backdrop rendered alongside the curves.

Curves alone can be hard to read — a ground plane gives shadows something to
land on and anchors the composition. This module supplies that as an *opt-in*
extra: pass an :class:`SDFScene` to the renderer and it builds a second GAS,
combining it with the curve GAS via an instance acceleration structure (OptiX
forbids mixing curve and custom-primitive geometry in one GAS). Pass nothing
and the renderer uses a bare curve GAS — the SDF costs literally zero.

The scene is CUDA source compiled into the same module as the path tracer, so
it can be anything expressible as a signed distance function. It must define:

- ``sdf_scene(float3 p) -> float2`` — ``(signed_distance, material_id)``.
  The material id's integer part selects the BRDF (0 diffuse, 1 glossy,
  2 mirror); its fractional part is free for per-object variation.
- ``sdf_get_albedo(float2 mat, float3 p) -> float3``
- ``sdf_get_ior(float2 mat) -> float``

:data:`GROUND_PLANE_SCENE` is a ready-made example. Float3 helpers (``mk3``,
``dot3``, ``normalize3``, ``mix_f``, ``clamp_f``) are already in scope.
"""

from __future__ import annotations


# Shared sphere-tracing machinery appended to every non-empty scene. Kept
# separate so a user scene only has to define its geometry and materials.
_SDF_TRACER = r"""
// ---- sphere tracing ----

#define SDF_MAX_STEPS   256
#define SDF_SURFACE_EPS 1e-4f

// Tetrahedral 4-tap gradient: two fewer scene evaluations than central
// differences for the same normal.
static __forceinline__ __device__ float3 sdf_normal(float3 p)
{
    const float h = 1e-4f;
    return normalize3(mk3(
        sdf_scene(mk3(p.x + h, p.y - h, p.z - h)).x
      - sdf_scene(mk3(p.x - h, p.y + h, p.z - h)).x
      + sdf_scene(mk3(p.x + h, p.y + h, p.z + h)).x
      - sdf_scene(mk3(p.x - h, p.y - h, p.z + h)).x,

        sdf_scene(mk3(p.x - h, p.y + h, p.z - h)).x
      - sdf_scene(mk3(p.x + h, p.y - h, p.z - h)).x
      + sdf_scene(mk3(p.x + h, p.y + h, p.z + h)).x
      - sdf_scene(mk3(p.x - h, p.y - h, p.z + h)).x,

        sdf_scene(mk3(p.x - h, p.y - h, p.z + h)).x
      - sdf_scene(mk3(p.x + h, p.y - h, p.z - h)).x
      + sdf_scene(mk3(p.x + h, p.y + h, p.z + h)).x
      - sdf_scene(mk3(p.x - h, p.y + h, p.z - h)).x
    ));
}

static __forceinline__ __device__ bool trace_sdf(
    float3 origin, float3 dir, float t_min, float t_max,
    float& out_t, float2& out_mat)
{
    float t = t_min;
    for (int i = 0; i < SDF_MAX_STEPS; i++) {
        float3 p = origin + t * dir;
        float2 d = sdf_scene(p);
        if (d.x < SDF_SURFACE_EPS) {
            out_t = t;
            out_mat = d;
            return true;
        }
        t += d.x;
        if (t > t_max)
            return false;
    }
    return false;
}
"""


# The default: no SDF geometry. The renderer never builds an SDF GAS in this
# case, but the intersection/closest-hit programs still reference these symbols,
# so they must exist. Everything here folds away at compile time.
EMPTY_SDF_SCENE = r"""
// ---- empty SDF scene (no geometry) ----
#define SDF_SURFACE_EPS 1e-4f

static __forceinline__ __device__ float2 sdf_scene(float3 p)
{ return make_float2(1e16f, 0.0f); }

static __forceinline__ __device__ float3 sdf_normal(float3 p)
{ return mk3(0.0f, 1.0f, 0.0f); }

static __forceinline__ __device__ float3 sdf_get_albedo(float2 mat, float3 p)
{ return mk3(0.5f, 0.5f, 0.5f); }

static __forceinline__ __device__ float sdf_get_ior(float2 mat)
{ return 1.5f; }

static __forceinline__ __device__ bool trace_sdf(
    float3 origin, float3 dir, float t_min, float t_max,
    float& out_t, float2& out_mat)
{ return false; }
"""


# ---- example scenes ----

_GROUND_PLANE_GEOMETRY = r"""
// ---- ground plane with a soft checker ----

static __forceinline__ __device__ float2 sdf_scene(float3 p)
{
    // A plane at y = SDF_GROUND_Y. Distance to a plane is just the height.
    return make_float2(p.y - (SDF_GROUND_Y), (float)MAT_DIFFUSE);
}

static __forceinline__ __device__ float3 sdf_get_albedo(float2 mat, float3 p)
{
    float checker = fmodf(fabsf(floorf(p.x * 0.5f) + floorf(p.z * 0.5f)), 2.0f);
    float grey = .12;//mix_f(0.18f, 0.32f, checker);
    return mk3(grey,grey,grey);//.25*mk3(.83,.42,.15);//mk3(grey, grey, grey);
}

static __forceinline__ __device__ float sdf_get_ior(float2 mat)
{ return 1.5f; }
"""


class SDFScene:
    """An SDF backdrop: CUDA source plus the bounding box it lives in.

    The AABB is what OptiX builds its acceleration structure around; rays only
    enter the sphere tracer inside it, so keep it snug but large enough to
    contain the visible geometry.

    Args:
        source: CUDA source defining ``sdf_scene``, ``sdf_get_albedo`` and
            ``sdf_get_ior``. The sphere tracer and normal function are appended
            automatically.
        aabb_min: Lower corner of the traced region.
        aabb_max: Upper corner.
    """

    def __init__(self, source, aabb_min, aabb_max):
        self.source = source
        self.aabb_min = tuple(float(v) for v in aabb_min)
        self.aabb_max = tuple(float(v) for v in aabb_max)

    def cuda_source(self):
        """Full SDF source, with the shared tracer appended."""
        return self.source + "\n" + _SDF_TRACER


def ground_plane(y=0.0, extent=40.0, height=20.0):
    """A checkered ground plane — the usual "give the shadows somewhere to land".

    Args:
        y: Height of the plane.
        extent: Half-width of the traced region in x and z.
        height: How far above the plane to keep tracing.

    Returns:
        An :class:`SDFScene`.
    """
    source = f"#define SDF_GROUND_Y {y:.6f}f\n" + _GROUND_PLANE_GEOMETRY
    # The box must extend a little below the plane so rays arriving from
    # underneath still find a surface rather than passing through.
    return SDFScene(
        source,
        (-extent, y - 1.0, -extent),
        (extent, y + height, extent),
    )

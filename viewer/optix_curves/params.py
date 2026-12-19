"""Launch-params layout: the single source of truth for the Params struct.

The OptiX launch params must have *identical* memory layout on both sides of
the CPU/GPU boundary: a numpy structured dtype fills the bytes on the host, and
a CUDA ``struct Params`` reads them on the device. In the original Fluoddity
path tracer these were two hand-maintained lists of byte offsets, and every
field added or removed risked silently shifting everything after it (a mismatch
does not raise — it feeds garbage to the GPU).

Here both artifacts are generated from ``PARAM_FIELDS`` below, so they cannot
disagree. Add a field in one place; the dtype, the struct, and the offset
comments all follow.

Layout rules implemented by :func:`_layout` (these match the C/C++ ABI that
NVRTC uses for ``__constant__`` structs):

- Every scalar is aligned to its own size (4-byte floats/ints, 8-byte pointers).
- ``float3`` is *not* 16-byte aligned in CUDA — it is three consecutive floats
  with 4-byte alignment. It is stored here as three scalar components so the
  numpy side can address them individually.
- The whole struct is padded to its strictest member alignment (8).
"""

from __future__ import annotations

import numpy as np


# Scalar kinds: (numpy format, C type, size/alignment in bytes)
_KINDS = {
    "f32": ("f4", "float", 4),
    "i32": ("i4", "int", 4),
    "u32": ("u4", "unsigned int", 4),
    "u64": ("u8", "unsigned long long", 8),
    "ptr": ("u8", None, 8),          # C type supplied per-field (e.g. "float4*")
}


class F:
    """One field in the launch-params struct.

    Args:
        name: Base field name. ``vec3`` fields expand to ``name_x/_y/_z``.
        kind: One of ``_KINDS``, or ``"vec3"`` for a CUDA ``float3``.
        ctype: Overrides the generated C type (required for ``ptr``).
        comment: Trailing comment emitted into the generated CUDA struct.
    """

    __slots__ = ("name", "kind", "ctype", "comment")

    def __init__(self, name, kind, ctype=None, comment=""):
        self.name = name
        self.kind = kind
        self.ctype = ctype
        self.comment = comment


# ---------------------------------------------------------------------------
# The struct definition. Order here *is* the memory order.
# ---------------------------------------------------------------------------
PARAM_FIELDS = [
    # --- geometry ---------------------------------------------------------
    F("segments", "ptr", "const unsigned int*",
      "device ptr: first control-point index per segment"),
    F("vertices", "ptr", "const float*",
      "device ptr: control points, vertex_stride floats each"),
    F("strands", "ptr", "const unsigned int*",
      "device ptr: per-segment strand id (0 = none)"),
    F("strand_materials", "ptr", "const unsigned int*",
      "device ptr: packed per-strand material (0 = none)"),
    F("vertex_stride", "u32", None, "floats per control point (8)"),
    F("segment_count", "u32", None, "number of curve segments"),
    F("curve_type", "u32", None, "0 = linear (2 points), 1 = quadratic B-spline (3)"),
    F("handle", "u64", None, "traversable handle (GAS or IAS)"),

    # --- framebuffer ------------------------------------------------------
    F("width", "u32"),
    F("height", "u32"),

    # --- camera (pinhole basis) -------------------------------------------
    F("eye", "vec3"),
    F("U", "vec3", None, "horizontal extent at unit distance"),
    F("V", "vec3", None, "vertical extent at unit distance"),
    F("W", "vec3", None, "unit forward direction"),

    # --- depth of field (thin lens) ---------------------------------------
    F("aperture", "f32", None, "lens radius; 0 = pinhole"),
    F("focal_plane_depth", "f32"),
    F("cam_right", "vec3", None, "normalized right, for lens sampling"),
    F("cam_up", "vec3", None, "normalized up, for lens sampling"),

    # --- sun / sky --------------------------------------------------------
    F("sun_direction", "vec3", None, "unit vector TOWARD the sun"),
    F("sun_color", "vec3"),
    F("sun_intensity", "f32"),
    F("sun_exp", "f32", None, "cosine-power lobe exponent (sun sharpness)"),
    F("sun_sampling", "i32", None, "bool: NEE shadow rays"),
    F("env_sky_nee", "i32", None, "bool: cosine-lobe env sky model"),
    F("sky_color_top", "vec3"),
    F("sky_color_bottom", "vec3"),

    # --- photosphere ------------------------------------------------------
    F("photosphere_enabled", "i32", None, "bool: equirect env map"),
    F("photosphere_tex", "u64", None, "cudaTextureObject_t"),
    F("photosphere_avg", "vec3", None, "pre-computed mean color, for NEE"),

    # --- accumulation -----------------------------------------------------
    F("accum_buffer", "ptr", "float4*", "HDR accumulation (additive)"),
    F("albedo_buffer", "ptr", "float4*", "denoiser guide; null = skip"),
    F("normal_buffer", "ptr", "float4*", "denoiser guide; null = skip"),
    F("sample_index", "u32", None, "current sample, seeds the RNG"),
    F("frame_seed", "u32", None, "monotonic counter, never resets"),

    # --- path tracing controls -------------------------------------------
    F("max_bounces", "i32", None, "0 = unbounded (Russian roulette only)"),
    F("rr_start_depth", "i32"),
    F("firefly_clamp", "i32", None, "bool"),
    F("firefly_clamp_max", "f32"),
    F("default_brdf", "i32", None, "fallback BRDF when strand has no material"),
    F("default_ior", "f32"),
    F("emission_scale", "f32", None, "multiplier on emissive strand radiance"),
    F("glow_scale", "f32", None, "multiplier on packed glow"),

    # --- rasterize preset (single-hit direct lighting + AO) ---------------
    F("rasterize", "i32", None, "bool: single-hit mode"),
    F("ao_enabled", "i32", None, "bool"),
    F("ao_num_rays", "i32"),
    F("ao_radius", "f32"),
    F("ao_frame_index", "u32", None, "decorrelates AO jitter"),
    F("ambient_color", "vec3", None, "ambient tint, modulated by AO"),

    # --- participating medium (analytic, no extra rays) -------------------
    F("medium_enabled", "i32", None, "bool: apply extinction + inscattering"),
    F("medium_absorption", "vec3", None, "sigma_a per channel, pre-scaled by density"),
    F("medium_scattering", "vec3", None, "sigma_s per channel, pre-scaled by density"),
    F("medium_light_distance", "f32", None,
      "optical path length assumed for light arriving from the environment"),
    F("medium_light_color", "vec3", None,
      "host-side sun*intensity already attenuated by the light distance; "
      "the radiance that illuminates the medium itself"),

    # --- SDF scene (optional; disabled when no scene source is supplied) ---
    F("sdf_enabled", "i32", None, "bool"),
    F("sdf_prim_index", "u32", None, "primitive index of the SDF AABB"),
    F("sdf_aabb_min", "vec3"),
    F("sdf_aabb_max", "vec3"),

    # --- rounded boxes (optional; see boxes.py) ---------------------------
    F("boxes", "ptr", "const float4*", "device ptr: four vec4 a box"),
    F("box_brdf", "i32"),
    F("box_ior", "f32"),
    F("box_rounding", "f32", None, "radius of the edges, world units"),

    # --- scale and backdrop -----------------------------------------------
    F("ray_epsilon", "f32", None, "how far off a surface the next ray starts"),
    F("backdrop_enabled", "i32", None, "bool: camera rays that miss see backdrop"),
    F("backdrop", "vec3"),
]


def _layout(fields):
    """Assign C-ABI offsets, expanding vec3 into three scalar components.

    Returns:
        (entries, itemsize) where entries is a list of
        ``(numpy_name, numpy_format, offset)`` and itemsize is the padded
        struct size.
    """
    entries = []       # (name, fmt, offset)
    placement = []     # (field, offset) for the CUDA emitter
    off = 0
    max_align = 1

    for f in fields:
        if f.kind == "vec3":
            fmt, size, align = "f4", 4, 4
            count = 3
            suffixes = ("_x", "_y", "_z")
        else:
            if f.kind not in _KINDS:
                raise ValueError(f"{f.name}: unknown kind {f.kind!r}")
            fmt, _, size = _KINDS[f.kind]
            align = size
            count = 1
            suffixes = ("",)

        # Pad to this field's alignment.
        off = (off + align - 1) // align * align
        max_align = max(max_align, align)
        placement.append((f, off))

        for i in range(count):
            entries.append((f.name + suffixes[i], fmt, off + i * size))
        off += size * count

    itemsize = (off + max_align - 1) // max_align * max_align
    return entries, placement, itemsize


_ENTRIES, _PLACEMENT, PARAMS_SIZE = _layout(PARAM_FIELDS)

#: Structured dtype for filling launch params on the host. Field names match
#: the CUDA struct, with ``vec3`` split into ``name_x`` / ``name_y`` / ``name_z``.
PARAMS_DTYPE = np.dtype({
    "names": [e[0] for e in _ENTRIES],
    "formats": [e[1] for e in _ENTRIES],
    "offsets": [e[2] for e in _ENTRIES],
    "itemsize": PARAMS_SIZE,
})


def generate_cuda_struct():
    """Emit the CUDA ``struct Params`` matching :data:`PARAMS_DTYPE` byte for byte.

    Explicit padding members are inserted wherever the C ABI would introduce
    implicit padding, so the emitted struct is self-documenting and any future
    ABI surprise shows up as a compile-time size assertion rather than as
    corrupted uniforms at runtime.
    """
    lines = [
        "struct Params",
        "{",
    ]
    cursor = 0
    pad_index = 0

    for field, offset in _PLACEMENT:
        if offset > cursor:
            gap = offset - cursor
            lines.append(
                f"    unsigned char _pad{pad_index}[{gap}];"
                f"{'':<18}// offset {cursor}"
            )
            pad_index += 1
            cursor = offset

        if field.kind == "vec3":
            ctype, width = "float3", 12
        else:
            _, default_ctype, width = _KINDS[field.kind]
            ctype = field.ctype or default_ctype
            if ctype is None:
                raise ValueError(f"{field.name}: 'ptr' kind requires ctype")

        decl = f"    {ctype} {field.name};"
        comment = f"// offset {offset}"
        if field.comment:
            comment += f": {field.comment}"
        lines.append(f"{decl:<44}{comment}")
        cursor = offset + width

    if PARAMS_SIZE > cursor:
        lines.append(
            f"    unsigned char _pad{pad_index}[{PARAMS_SIZE - cursor}];"
            f"{'':<18}// tail padding"
        )

    lines.append("};")
    # Compile-time guard: if the C ABI ever lays this out differently than the
    # Python model, fail loudly at PTX compile time instead of rendering noise.
    lines.append(
        f"static_assert(sizeof(Params) == {PARAMS_SIZE}, "
        f'"Params layout disagrees with optix_curves/params.py");'
    )
    return "\n".join(lines)


def describe_layout():
    """Return a human-readable offset table (handy when debugging a mismatch)."""
    rows = [f"{'offset':>6}  {'size':>4}  name", f"{'-'*6}  {'-'*4}  {'-'*30}"]
    for name, fmt, offset in _ENTRIES:
        rows.append(f"{offset:>6}  {np.dtype(fmt).itemsize:>4}  {name}")
    rows.append(f"{'':>6}  {'':>4}  total = {PARAMS_SIZE} bytes")
    return "\n".join(rows)


if __name__ == "__main__":  # pragma: no cover - debugging aid
    print(describe_layout())
    print()
    print(generate_cuda_struct())

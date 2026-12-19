"""Render settings — every knob the renderer exposes, in one place.

Passed to :meth:`CurveRenderer.render` as a single object rather than three
dozen keyword arguments. Being a plain dataclass it is trivially serializable,
diffable, and interpolatable for animation.

The defaults render a reasonable image with no configuration at all.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace

from .geometry import BRDF_DIFFUSE, CURVE_LINEAR


#: Rendering modes for :attr:`RenderSettings.mode`.
MODE_RASTERIZE = 0   # single hit: direct light + AO ambient. Fastest.
MODE_PATH_TRACE = 1  # full multi-bounce global illumination.

MODE_NAMES = ("Rasterize", "Path Trace")


@dataclass
class RenderSettings:
    """All per-frame render parameters."""

    # -- lighting model ---------------------------------------------------
    mode: int = MODE_PATH_TRACE

    # -- geometry basis ---------------------------------------------------
    #: CURVE_LINEAR or CURVE_QUADRATIC_BSPLINE. Unlike every other field here
    #: this one is not merely a per-frame uniform: it selects the built-in
    #: intersector, so changing it rebuilds the pipeline and the acceleration
    #: structure. The renderer does that itself when it notices the change.
    curve_type: int = CURVE_LINEAR

    # -- sun --------------------------------------------------------------
    sun_direction: tuple = (0.577, 0.577, 0.577)
    sun_color: tuple = (1.0, 1.0, 1.0)
    sun_intensity: float = 3.0
    #: Next event estimation: trace a shadow ray toward the light at each hit.
    #: With this off in rasterize mode only the ambient + AO term remains.
    sun_sampling: bool = True
    #: Use the cosine-lobe environment model instead of a bare directional sun.
    env_sky_nee: bool = False
    #: Exponent of the sun's cosine-power lobe. Higher = tighter, sharper disk.
    sun_exp: float = 15.0

    # -- sky --------------------------------------------------------------
    sky_color_top: tuple = (0.45, 0.62, 0.85)
    sky_color_bottom: tuple = (0.08, 0.08, 0.10)
    #: What the camera sees where there is nothing, in place of the sky, which
    #: still lights the scene. None: the sky itself.
    backdrop: tuple | None = None
    #: Replace the gradient sky with an equirectangular environment map.
    #: Requires :meth:`CurveRenderer.set_photosphere`.
    photosphere: bool = False

    # -- camera -----------------------------------------------------------
    fov: float = 50.0
    #: Lens radius. 0 = pinhole (no depth of field).
    aperture: float = 0.0
    focal_plane_depth: float = 5.0
    #: Allow depth of field in rasterize mode (nearly free with the denoiser).
    rasterize_depth_of_field: bool = False

    # -- material defaults ------------------------------------------------
    #: BRDF for segments with no per-strand material.
    default_brdf: int = BRDF_DIFFUSE
    default_ior: float = 1.5
    #: Multiplier on the radiance of emissive strands.
    emission_scale: float = 5.0
    #: The same for the glow packed into a vertex's or a box's colour w.
    glow_scale: float = 3.0

    # -- boxes (CurveRenderer(boxes=True)) ---------------------------------
    box_brdf: int = BRDF_DIFFUSE
    box_ior: float = 1.5
    #: Radius of their edges, in world units.
    box_rounding: float = 0.05

    #: How far off a surface the next ray starts, in world units. Raise it for
    #: scenes hundreds of units across, where float positions are coarser.
    ray_epsilon: float = 1e-4

    # -- path tracing -----------------------------------------------------
    max_bounces: int = 8          # 0 = unbounded (Russian roulette only)
    rr_start_depth: int = 3
    #: Samples traced per frame in path-trace mode.
    samples_per_frame: int = 1
    #: Keep accumulating across frames instead of restarting each frame.
    #: Call reset_accumulation() when the camera or geometry changes.
    accumulate: bool = False

    # -- rasterize preset -------------------------------------------------
    rasterize_samples: int = 1
    ambient: float = 0.15
    ambient_color: tuple = (1.0, 1.0, 1.0)
    ao_enabled: bool = True
    ao_num_rays: int = 2
    ao_radius: float = 0.5

    # -- participating medium ---------------------------------------------
    #: Fill the scene with a homogeneous medium. Off by default: the whole
    #: feature is a no-op until asked for, and costs nothing when disabled.
    medium_enabled: bool = False
    #: Per-channel absorption tint. Light is removed, not redirected — this is
    #: what turns distance warm or cold. Scaled by :attr:`medium_density`.
    medium_absorption: tuple = (0.30, 0.15, 0.10)
    #: Per-channel scattering tint. The fraction of extinguished light that
    #: comes back as glow rather than being lost. Scaled by density.
    medium_scattering: tuple = (0.04, 0.04, 0.04)
    #: Overall thickness, multiplying both coefficients. One slider to reach
    #: for once the tints are dialled in.
    medium_density: float = 0.5
    #: How deep in the medium the sun and sky are assumed to sit. The sky is
    #: infinitely far away, so its true optical depth is unbounded and would
    #: black the scene out; this stands in for it, and sets how strongly
    #: incoming light is tinted before it ever reaches the scene.
    medium_light_distance: float = 10.0

    # -- post ------------------------------------------------------------
    firefly_clamp: bool = True
    firefly_clamp_max: float = 50.0
    #: OptiX AI denoiser. Costs a few ms; worth it at low sample counts.
    denoise: bool = False

    # -- derived helpers --------------------------------------------------

    @property
    def rasterize(self) -> bool:
        return self.mode == MODE_RASTERIZE

    def effective_aperture(self) -> float:
        """Aperture for this frame.

        Rasterize mode is pinhole unless its own depth-of-field toggle is on;
        path-trace mode always honours the camera aperture.
        """
        if self.rasterize and not self.rasterize_depth_of_field:
            return 0.0
        return self.aperture

    def effective_ambient_color(self) -> tuple:
        """Ambient tint with the scalar strength folded in."""
        return (
            self.ambient_color[0] * self.ambient,
            self.ambient_color[1] * self.ambient,
            self.ambient_color[2] * self.ambient,
        )

    def effective_medium_coefficients(self) -> tuple:
        """``(absorption, scattering)`` with density folded in.

        Density multiplies both, so it scales optical depth without changing
        the single-scattering albedo — the medium gets thicker but keeps its
        colour and its balance of glow to gloom.
        """
        d = max(0.0, self.medium_density)
        return (tuple(c * d for c in self.medium_absorption),
                tuple(c * d for c in self.medium_scattering))

    def samples_this_frame(self) -> int:
        """How many samples the active mode traces per frame."""
        if self.rasterize:
            return max(1, self.rasterize_samples)
        return max(1, self.samples_per_frame)

    def resets_each_frame(self) -> bool:
        """Whether accumulation restarts every frame in the active mode."""
        return self.rasterize or not self.accumulate

    def copy(self, **changes) -> "RenderSettings":
        """Return a copy with the given fields replaced."""
        return replace(self, **changes)


@dataclass
class OfflineSettings:
    """Parameters for an offline (motion-blurred) render.

    An offline render splits one output frame into ``substeps`` time slices.
    The caller advances its animation between slices and the renderer keeps
    accumulating into the same buffer, so movement integrates into true motion
    blur rather than being composited after the fact.

    Total samples per pixel = ``substeps * spp_per_substep``.
    """

    width: int = 1920
    height: int = 1080
    #: Temporal slices per frame. 1 = no motion blur.
    substeps: int = 16
    spp_per_substep: int = 8
    denoise: bool = True
    #: Fraction of the frame interval the shutter stays open (0-1).
    #: Used by the caller to decide how far to advance between substeps.
    shutter: float = 0.5

    @property
    def total_spp(self) -> int:
        return self.substeps * self.spp_per_substep

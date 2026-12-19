"""ImGui panel for the render settings.

Optional — the renderer never imports this, and :mod:`imgui_bundle` is only
imported when the panel is actually used. A host application with its own UI
can ignore this module entirely and mutate
:class:`~optix_curves.settings.RenderSettings` directly.

Usage inside an existing ImGui frame::

    panel = RenderSettingsPanel()
    if panel.draw(settings, camera=cam, orbit=orbit, renderer=renderer):
        renderer.reset_accumulation()   # something changed; restart the image

Every widget reports whether it changed something that invalidates accumulated
samples, so progressive rendering restarts exactly when it must.
"""

from __future__ import annotations

from .settings import MODE_NAMES, MODE_RASTERIZE, MODE_PATH_TRACE
from .geometry import BRDF_NAMES, CURVE_LINEAR, CURVE_QUADRATIC_BSPLINE


class RenderSettingsPanel:
    """Draws render settings and reports whether the image must restart.

    Args:
        section_state: Optional dict of ``{header_label: is_open}``, letting
            the host persist which sections are expanded across sessions.
    """

    def __init__(self, section_state=None):
        self.sections = section_state if section_state is not None else {
            "Camera": True,
            "Lighting": True,
            "Sky": True,
            "Material": True,
            "Quality": True,
            "Post": False,
        }

    def _header(self, imgui, label):
        """A collapsing header whose open/closed state the host can persist."""
        imgui.set_next_item_open(self.sections.get(label, True))
        opened = imgui.collapsing_header(label)
        self.sections[label] = bool(opened)
        return opened

    def draw(self, settings, camera=None, orbit=None, renderer=None,
             splines_available=True, splines_disabled_reason=None):
        """Draw the panel.

        Args:
            settings: The :class:`RenderSettings` to edit in place.
            camera: Optional camera, for the reset button.
            orbit: Optional :class:`OrbitController`, for orbit-center editing.
            renderer: Optional renderer, for timing and sample-count readout.
            splines_available: Whether the host's geometry can form spline
                segments. False greys out the Splines checkbox — a host whose
                strands are only two control points long cannot build a
                quadratic segment at all.
            splines_disabled_reason: Tooltip explaining the greyed-out state.

        Returns:
            True if a change invalidated the accumulated image.
        """
        from imgui_bundle import imgui

        dirty = False

        # -- geometry basis -----------------------------------------------
        # Above the mode combo because it changes what the geometry *is*,
        # not merely how it is lit.
        if not splines_available:
            imgui.begin_disabled()
        use_splines = settings.curve_type == CURVE_QUADRATIC_BSPLINE
        changed, use_splines = imgui.checkbox("Splines", use_splines)
        if changed:
            settings.curve_type = (CURVE_QUADRATIC_BSPLINE if use_splines
                                   else CURVE_LINEAR)
            dirty = True
        if not splines_available:
            imgui.end_disabled()
        if imgui.is_item_hovered(imgui.HoveredFlags_.allow_when_disabled):
            if not splines_available and splines_disabled_reason:
                imgui.set_tooltip(splines_disabled_reason)
            else:
                imgui.set_tooltip(
                    "Round quadratic B-splines instead of straight segments.\n"
                    "Joins become smooth instead of faceted, at the cost of a\n"
                    "slower intersector and one fewer segment per strand.\n\n"
                    "The spline passes near its control points rather than\n"
                    "through them, so threads read slightly thinner and\n"
                    "shorter than the linear version of the same points.")

        # -- mode ---------------------------------------------------------
        changed, settings.mode = imgui.combo(
            "Mode", settings.mode, list(MODE_NAMES))
        dirty |= changed
        if imgui.is_item_hovered():
            imgui.set_tooltip(
                "Rasterize: one hit per ray, direct light + ambient occlusion.\n"
                "Path Trace: full multi-bounce global illumination.")

        if settings.rasterize:
            changed, settings.rasterize_samples = imgui.slider_int(
                "Samples", settings.rasterize_samples, 1, 16)
            dirty |= changed
        else:
            changed, settings.accumulate = imgui.checkbox(
                "Accumulate", settings.accumulate)
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Keep refining one image across frames instead of\n"
                    "restarting each frame. Resets when the view changes.")
            if not settings.accumulate:
                changed, settings.samples_per_frame = imgui.slider_int(
                    "Samples/Frame", settings.samples_per_frame, 1, 64)
                dirty |= changed

        if renderer is not None and settings.accumulate and not settings.rasterize:
            imgui.same_line()
            imgui.text_disabled(f"[{renderer.sample_count} spp]")

        imgui.separator()

        # -- camera -------------------------------------------------------
        if self._header(imgui, "Camera"):
            changed, settings.fov = imgui.slider_float(
                "FOV", settings.fov, 10.0, 95.0, format="%.0f deg")
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Vertical field of view. Depth of field reads more\n"
                    "strongly at narrow angles (around 25 degrees).")

            changed, settings.aperture = imgui.slider_float(
                "Aperture", settings.aperture, 0.0, 0.5, format="%.3f")
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip("Lens radius. 0 is a pinhole: everything in focus.")

            changed, settings.focal_plane_depth = imgui.slider_float(
                "Focal Depth", settings.focal_plane_depth, 0.1, 100.0,
                format="%.2f")
            dirty |= changed

            if settings.rasterize:
                changed, settings.rasterize_depth_of_field = imgui.checkbox(
                    "Depth of Field", settings.rasterize_depth_of_field)
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Use the thin-lens camera in rasterize mode.\n"
                        "Nearly free with the denoiser on.")

            if orbit is not None:
                # Orbit Center lives in the animator's Lazy Susan section: it
                # is the point the turntable turns about, so it belongs next to
                # the control that turns. Only the navigation speed is left
                # here, which is purely an input-feel setting.
                changed, orbit.rotate_speed = imgui.slider_float(
                    "Orbit Speed", orbit.rotate_speed, 0.1, 5.0, format="%.1f")

            if camera is not None and imgui.button("Reset Camera"):
                camera.reset()
                if orbit is not None:
                    orbit.sync_from_camera(camera)
                dirty = True

        # -- lighting -----------------------------------------------------
        if self._header(imgui, "Lighting"):
            changed, values = imgui.drag_float3(
                "Sun Dir", list(settings.sun_direction), 0.01, -1.0, 1.0)
            if changed:
                settings.sun_direction = tuple(values)
                dirty = True

            changed, settings.sun_color = imgui.color_edit3(
                "Sun Color", list(settings.sun_color))
            dirty |= changed
            changed, settings.sun_intensity = imgui.slider_float(
                "Intensity", settings.sun_intensity, 0.0, 20.0)
            dirty |= changed

            changed, settings.sun_sampling = imgui.checkbox(
                "Direct Lighting (NEE)", settings.sun_sampling)
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Next event estimation: trace a shadow ray toward the light\n"
                    "at every hit. Turning this off in rasterize mode leaves\n"
                    "only the ambient + AO term.")

            changed, settings.env_sky_nee = imgui.checkbox(
                "Cos-lobe Sky", settings.env_sky_nee)
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Replace the directional sun and gradient sky with a\n"
                    "cosine-lobe environment model. Sky color becomes the\n"
                    "hemisphere glow; sun direction and color the disk.")
            if settings.env_sky_nee:
                changed, settings.sun_exp = imgui.slider_float(
                    "Sun Sharpness", settings.sun_exp, 1.0, 256.0, format="%.0f")
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Exponent of the sun's cosine-power lobe.\n"
                        "Higher is a tighter, sharper disk with crisper shadows.")

        # -- sky ----------------------------------------------------------
        if self._header(imgui, "Sky"):
            changed, settings.sky_color_top = imgui.color_edit3(
                "Sky Top", list(settings.sky_color_top))
            dirty |= changed
            changed, settings.sky_color_bottom = imgui.color_edit3(
                "Sky Bottom", list(settings.sky_color_bottom))
            dirty |= changed

            changed, settings.photosphere = imgui.checkbox(
                "Photosphere", settings.photosphere)
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Use the environment map supplied via\n"
                    "renderer.set_photosphere() instead of the gradient.")

        # -- medium -------------------------------------------------------
        if self._header(imgui, "Medium"):
            changed, settings.medium_enabled = imgui.checkbox(
                "Enable Medium", settings.medium_enabled)
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Fill the scene with fog, haze or water.\n\n"
                    "Integrated analytically along each ray, so it costs\n"
                    "no extra rays - only a few operations per bounce.")

            if settings.medium_enabled:
                changed, settings.medium_absorption = imgui.color_edit3(
                    "Absorption", list(settings.medium_absorption))
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Which light the medium REMOVES, per channel.\n\n"
                        "This is the colour that gets taken away, so the\n"
                        "image shifts toward its opposite with distance:\n"
                        "a reddish absorption makes distance go teal.")

                changed, settings.medium_scattering = imgui.color_edit3(
                    "Scattering", list(settings.medium_scattering))
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Which light the medium BOUNCES BACK, per channel.\n\n"
                        "This is the colour of the haze itself. Set it to\n"
                        "zero for pure absorption: the scene darkens with\n"
                        "depth but never glows.")

                changed, settings.medium_density = imgui.slider_float(
                    "Density", settings.medium_density, 0.0, 4.0,
                    format="%.3f", flags=imgui.SliderFlags_.logarithmic)
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Overall thickness. Scales both coefficients at\n"
                        "once, so the medium gets denser without changing\n"
                        "its colour or its balance of glow to gloom.")

                changed, settings.medium_light_distance = imgui.slider_float(
                    "Light Distance", settings.medium_light_distance,
                    0.0, 200.0, format="%.1f")
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "How far away the sun and sky sit, through the\n"
                        "medium.\n\n"
                        "They are infinitely distant, so their true optical\n"
                        "depth is unbounded and would black the scene out.\n"
                        "This stands in for it, and sets how strongly the\n"
                        "light is tinted before it ever reaches the scene.\n\n"
                        "It also sets the haze on rays that miss the\n"
                        "geometry entirely, so raising it thickens the\n"
                        "background as well as warming the key light.")

                if not settings.rasterize:
                    imgui.text_disabled("Optical depth accumulates per bounce")
                    if imgui.is_item_hovered():
                        imgui.set_tooltip(
                            "Each bounce segment crosses the medium, which is\n"
                            "physically right but means raising Max Bounces\n"
                            "also deepens the haze. If the fog thickens when\n"
                            "you raise quality, lower Density to match.")

        # -- material -----------------------------------------------------
        if self._header(imgui, "Material"):
            changed, settings.default_brdf = imgui.combo(
                "Default BRDF", settings.default_brdf, list(BRDF_NAMES))
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "Applies to strands with no material of their own.\n"
                    "Per-strand materials always take precedence.")

            if settings.default_brdf == 1:  # glossy
                changed, settings.default_ior = imgui.slider_float(
                    "Default IOR", settings.default_ior, 1.0, 10.0, format="%.2f")
                dirty |= changed

            changed, settings.emission_scale = imgui.slider_float(
                "Emission", settings.emission_scale, 0.0, 100.0, format="%.1f")
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip("Radiance multiplier for emissive strands.")

        # -- quality ------------------------------------------------------
        if self._header(imgui, "Quality"):
            if settings.rasterize:
                changed, settings.ambient = imgui.slider_float(
                    "Ambient", settings.ambient, 0.0, 1.0)
                dirty |= changed
                changed, settings.ambient_color = imgui.color_edit3(
                    "Ambient Color", list(settings.ambient_color))
                dirty |= changed

                changed, settings.ao_enabled = imgui.checkbox(
                    "Ambient Occlusion", settings.ao_enabled)
                dirty |= changed
                if settings.ao_enabled:
                    changed, settings.ao_num_rays = imgui.slider_int(
                        "AO Rays", settings.ao_num_rays, 1, 16)
                    dirty |= changed
                    changed, settings.ao_radius = imgui.slider_float(
                        "AO Radius", settings.ao_radius, 0.01, 5.0, format="%.2f")
                    dirty |= changed
                    if imgui.is_item_hovered():
                        imgui.set_tooltip(
                            "How far AO rays reach before counting as unoccluded.")
            else:
                changed, settings.max_bounces = imgui.drag_int(
                    "Max Bounces", settings.max_bounces, 0.1, 0, 64)
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip("0 = unbounded (Russian roulette only)")

                changed, settings.rr_start_depth = imgui.slider_int(
                    "RR Start Depth", settings.rr_start_depth, 1, 16)
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Bounces guaranteed before Russian roulette can\n"
                        "terminate a path early.")

        # -- post ---------------------------------------------------------
        if self._header(imgui, "Post"):
            changed, settings.denoise = imgui.checkbox(
                "Denoise", settings.denoise)
            dirty |= changed
            if imgui.is_item_hovered():
                imgui.set_tooltip(
                    "OptiX AI denoiser. A few milliseconds, and a large win\n"
                    "at low sample counts.")

            changed, settings.firefly_clamp = imgui.checkbox(
                "Firefly Clamp", settings.firefly_clamp)
            dirty |= changed
            if settings.firefly_clamp:
                changed, settings.firefly_clamp_max = imgui.slider_float(
                    "Clamp Max", settings.firefly_clamp_max,
                    1.0, 500.0, format="%.0f")
                dirty |= changed
                if imgui.is_item_hovered():
                    imgui.set_tooltip(
                        "Cap per-sample brightness to suppress stray bright\n"
                        "pixels. Slightly darkens genuine highlights.")

        # -- timing -------------------------------------------------------
        if renderer is not None:
            imgui.separator()
            imgui.text_disabled(
                f"BVH {renderer.last_gas_ms:.1f} ms   "
                f"Render {renderer.last_render_ms:.1f} ms")

        return dirty

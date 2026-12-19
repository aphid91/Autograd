"""The viewer's panel: the dials over a look.Look, and its presets.

Laid out after Fluoddity's path tracer window. What it changes is read by
whoever uses it, every frame; nothing here tells anyone.
"""

import sys

import glfw
from imgui_bundle import imgui

from .look import BRDFS, GLOSSY, Look, kept, load_preset, preset_names, save_preset
from .rewrite import COLOURS, NAMES
from .status import rgb

RATES = (1, 5, 30, 240, 10_000, 1_000_000)
LOG = imgui.SliderFlags_.logarithmic
WIDTH = 210                   # of a dial


def slider(part, key, label, lo, hi, fmt="%.3g", flags=0, tip=""):
    """One dial. `part`: a dict, or anything with attributes. A `fmt` of "%d"
    is for whole numbers."""
    of = part if isinstance(part, dict) else vars(part)
    draw, kind = (imgui.slider_int, int) if fmt == "%d" else (imgui.slider_float, float)
    changed, value = draw(label, kind(of[key]), lo, hi, fmt, flags)
    if changed:
        of[key] = value
    hint(tip)


def check(part, key, label, tip=""):
    of = part if isinstance(part, dict) else vars(part)
    changed, value = imgui.checkbox(label, bool(of[key]))
    if changed:
        of[key] = value
    hint(tip)


def colour(part, key, label, tip=""):
    changed, value = imgui.color_edit3(label, list(getattr(part, key)), imgui.ColorEditFlags_.float)
    if changed:
        setattr(part, key, tuple(value[:3]))
    hint(tip)


def hint(text):
    if text and imgui.is_item_hovered():
        imgui.set_tooltip(text)


class Panel:
    def __init__(self, app):
        self.app, self.look = app, app.look
        self.names = dict(self.look.presets)     # what the save boxes say
        self.base = {}                           # family: (preset, what is in it)

    def draw(self, dt):
        app, look, s = self.app, self.look, self.app.scene
        imgui.set_next_window_pos((12, 12), imgui.Cond_.first_use_ever)
        tall = max(100, glfw.get_window_size(app.window)[1] - 24)
        imgui.set_next_window_size_constraints((0, 0), (10_000, tall))
        imgui.begin("Gates 3D", None, imgui.WindowFlags_.always_auto_resize)
        if app.message:
            imgui.text_colored((1, 0.6, 0.4, 1), app.message)
        if s is None:
            imgui.text("Waiting for a board.\nIn the web editor: Board > Send to 3D viewer.")
        else:
            self.transport(s, dt)
        imgui.push_item_width(WIDTH)
        if s:
            slider(look.session, "rate", "ticks / s", 0.1, 1e7, "%.6g", LOG)
            for i, r in enumerate(RATES):
                if i:
                    imgui.same_line()
                if imgui.small_button(f"{r:,}"):
                    s.rate = float(r)
        for name, part in (("Camera", self.camera), ("Lighting", self.lighting), ("Materials", self.materials),
                           ("Physics", self.physics), ("Colours", self.colours), ("Layers", self.layers),
                           ("Quality", self.quality)):
            if name == "Layers" and not (s and len(s.status.layers) > 1) or name == "Quality" and not app.tracing:
                continue
            imgui.set_next_item_open(look.sections.get(name, name in ("Lighting", "Physics")))
            look.sections[name] = bool(imgui.collapsing_header(name))
            if look.sections[name]:
                imgui.push_id(name)
                part()
                imgui.pop_id()
        imgui.pop_item_width()
        imgui.end()

    def transport(self, s, dt):
        app, g = self.app, s.graph
        imgui.text(f"{s.name or 'board'}: {g.n_gates} machines, {len(g.chains)} noodles")
        imgui.text(f"tick {s.sim.tick:,}   {s.tps:,.0f} a second   {1 / max(dt, 1e-6):.0f} fps")
        for i, (label, key) in enumerate((("Pause" if s.playing else "Play", glfw.KEY_SPACE), ("Reset", glfw.KEY_R),
                                          ("Frame", glfw.KEY_F), ("Lay flat", glfw.KEY_B))):
            if i:
                imgui.same_line()
            if imgui.button(label):
                app.key(key)
        clicked, on = imgui.checkbox("path tracing", app.tracing)
        if clicked:
            app.trace(on)
        imgui.same_line()
        _, app.held = imgui.checkbox("hold still", app.held)
        if app.tracing:
            t = app.tracer
            imgui.text_disabled(f"{t.samples} samples a pixel   build {t.renderer.last_gas_ms:.1f} ms   "
                                f"trace {t.renderer.last_render_ms:.1f} ms")

    # --- presets -----------------------------------------------------------------

    def presets(self, family):
        look = self.look
        name = look.presets.get(family, "")
        if self.base.get(family, (None,))[0] != name:
            fresh = Look()
            load_preset(fresh, family, name)
            self.base[family] = name, kept(fresh, family)
        edited = "" if kept(look, family) == self.base[family][1] else " (edited)"
        if imgui.begin_combo("preset", (name or "default") + edited):
            for other in ["", *preset_names(family)]:
                if imgui.selectable(other or "default", other == name)[0]:
                    load_preset(look, family, other)
                    self.names[family] = other
            imgui.end_combo()
        hint(f"Kept as files in viewer/presets/{family}")
        _, self.names[family] = imgui.input_text("##name", self.names.get(family, ""))
        imgui.same_line()
        imgui.begin_disabled(not self.names[family].strip())
        if imgui.button("Save"):
            try:
                save_preset(look, family, self.names[family])
                self.names[family] = look.presets[family]
                self.base.pop(family, None)
            except OSError as e:
                self.app.message = f"Not saved: {e}"
                print(self.app.message, file=sys.stderr)
        imgui.end_disabled()
        hint("As a preset of this name, over any there is")
        imgui.separator()

    # --- the sections ----------------------------------------------------------------

    def camera(self):
        lens, view = self.look.lens, self.app.camera
        slider(lens, "focal_length", "focal length", 8, 400, "%.0f mm", LOG, "As on a 35 mm camera: short is wide")
        if self.app.tracing:
            slider(lens, "aperture", "aperture", 0, 5, "%.3f", LOG,
                   "The lens's radius, in cells. At 0 everything is sharp;\nthe wider it is, the less is.")
            check(lens, "focus_on_target", "focus on what it turns about")
            if lens.focus_on_target:
                imgui.text_disabled(f"focal plane {view.distance:.1f} cells off")
                lens.focal_depth = float(view.distance)      # where the dial starts from
            else:
                slider(lens, "focal_depth", "focal plane", 0.5, 1000, "%.1f", LOG, "How far off it is sharp, in cells")
        slider(lens, "fly_speed", "fly speed", 0.02, 5, "%.2f", LOG,
               "Of the controller: of the distance to what the camera\nturns about, a second. Zoom in to fly slower.")
        slider(lens, "turn_speed", "turn speed", 0.2, 6, "%.1f")
        if self.app.pad.joystick_id is None:
            imgui.text_disabled("no controller")
        else:
            imgui.text_disabled("controller: left stick flies, right stick turns,\ntriggers down and up, right bumper faster,\n"
                                "Start frames the board, A plays,\nX holds still, Y path traces")

    def lighting(self):
        light, tracing = self.look.lighting, self.app.tracing
        self.presets("lighting")
        if not tracing:
            imgui.text_disabled("the rest shows when path tracing")
        changed, v = imgui.drag_float3("sun direction", list(light.sun_direction), 0.01, -1, 1)
        if changed and any(v):
            light.sun_direction = tuple(v)
        if tracing:
            colour(light, "sun_color", "sun colour")
            slider(light, "sun_intensity", "sun", 0, 60, "%.3g", LOG)
            check(light, "env_sky_nee", "soft sun", "A broad glow in the sky, with soft shadows")
            if light.env_sky_nee:
                imgui.same_line()
                imgui.set_next_item_width(110)
                slider(light, "sun_exp", "sharpness", 1, 256, "%.0f", LOG)
            colour(light, "sky_color_top", "sky above")
            colour(light, "sky_color_bottom", "sky below")
            check(light, "show_sky", "see the sky")
        if not (tracing and light.show_sky):
            colour(light, "background", "background")
        if tracing:
            slider(light, "exposure", "exposure", 0.05, 10, "%.3g", LOG)
            imgui.separator()
        check(light, "glow", "afterglow gives light", "What just acted glows, in its layer's colour with layers on.\n"
              "How long for: Colours > afterglow")
        if tracing:
            if light.glow:
                slider(light, "glow_scale", "afterglow", 0.1, 100, "%.3g", LOG)
            check(light, "glow_tokens", "glowing tokens")
            if light.glow_tokens:
                slider(light, "emission_scale", "tokens", 0.1, 100, "%.3g", LOG)
            imgui.separator()
            check(light, "medium_enabled", "haze")
            if light.medium_enabled:
                slider(light, "medium_density", "density", 1e-4, 1, "%.4f", LOG)
                colour(light, "medium_scattering", "haze colour", "The light it sends back")
                colour(light, "medium_absorption", "absorbs", "The light it takes away: what is far goes\nthe opposite colour")
                slider(light, "medium_light_distance", "light's distance", 0, 500, "%.0f", LOG, "How much haze the sun and sky shine through")

    def materials(self):
        m = self.look.materials
        self.presets("materials")
        if self.app.tracing:
            for what in ("gate", "noodle", "token"):
                key = what + "_brdf"
                _, value = imgui.combo(what + "s", getattr(m, key), list(BRDFS))
                setattr(m, key, value)
                if value == GLOSSY:
                    slider(m, what + "_ior", f"{what} shine", 1, 10, "%.2f", LOG, "Index of refraction: the higher, the more it mirrors")
            slider(m, "box_rounding", "rounded edges", 0, 0.4)
        slider(m, "noodle_r", "noodle size", 0.05, 0.45)
        slider(m, "token_r", "token size", 0.05, 0.6)
        check(m, "show_ports", "ports")

    def physics(self):
        p = self.look.physics
        check(self.look.session, "moving", "moving")
        self.presets("physics")
        slider(p, "temperature", "temperature", 0, 20, flags=LOG)
        slider(p, "damping", "damping", 0.1, 20)
        slider(p, "bend", "stiffness", 0, 1)
        slider(p, "align", "square at ports", 0, 1)
        slider(p, "repel", "spacing", 0, 400)
        slider(p, "repelRange", "spacing reach", 1, 12)
        check(p, "collide", "collisions")
        if imgui.tree_node_ex("rewriting", imgui.TreeNodeFlags_.default_open):
            self.rewriting()
            imgui.tree_pop()

    def rewriting(self):
        r, scene = self.look.rewriting, self.app.scene
        check(r, "tension", "follow the tension", "A noodle pulled tight grows a tile, a slack one loses one. It never\n"
              "changes what the board computes, only how long things take.\nNeeds spacing above 0, or everything is slack.")
        if r.tension:
            slider(r, "slack", "slack below", -0.2, 1, "%.3f", tip="Stretched less than this, it shrinks: length over\nrest length, less 1")
            r.taut = max(r.taut, r.slack)
            slider(r, "taut", "taut above", -0.2, 1, "%.3f", tip="Stretched more than this, it grows")
            r.slack = min(r.slack, r.taut)
            slider(r, "rate", "changes / s", 0.2, 5000, "%.3g", LOG, "The whole board's, at random among those that qualify")
            slider(r, "reads", "readings / s", 0.5, 60, "%.3g", LOG, "A noodle changes at most once a reading, and not\nagain until it has settled")
            slider(r, "spare", "keep spare", 0, 32, "%d", tip="Places a shrink leaves beyond what the run holds")
            slider(r, "max_fill", "max fill", 0.1, 1, "%.2f", tip="While ticking, a shrink leaves no run fuller than this.\n1 is off.")
        slider(self.look.physics, "restEase", "change time (s)", 0, 5, "%.2f", tip="How long a noodle takes over it. 0 snaps.")
        check(r, "parks", "grow out of deadlocks", "Where a loop of machines is stuck only because a run is full,\ngrow that run (Parks' algorithm)")
        if r.parks:
            slider(r, "window_ticks", "stuck after (ticks)", 10, 50_000, "%d", LOG)
        check(r, "show", "show why", "Each noodle in the colour of what the rules make of it")
        if r.show:
            for name, c in zip(NAMES, COLOURS):
                imgui.text_colored((*c, 1), name)
        if scene:
            for line in scene.rewrites.summary():
                imgui.text_disabled(line)

    def quality(self):
        q = self.look.quality
        slider(q, "samples_per_frame", "samples a frame", 1, 32, "%d")
        slider(q, "max_bounces", "bounces", 1, 16, "%d")
        check(q, "denoise", "denoise")
        if q.denoise:
            slider(q, "moving_pixels", "megapixels moving", 0.1, 4, flags=LOG,
                   tip="While the picture changes it is traced no bigger\nthan this: denoising takes its time by the pixel")
        check(q, "firefly_clamp", "clamp fireflies", "Caps stray bright samples, and real highlights a little")
        if q.firefly_clamp:
            slider(q, "firefly_clamp_max", "to", 1, 500, "%.0f", LOG)

    def colours(self):
        view, session = self.look.view, self.look.session
        _, editor = imgui.checkbox("the editor's colours", not session.own)
        session.own = not editor
        if session.own:
            return
        check(view, "gateStatus", "machine status")
        imgui.same_line()
        check(view, "beltStatus", "belt status")
        check(view, "truthiness", "truthiness")
        if view["statusGlowTime"]:
            slider(view, "statusGlowS", "afterglow (s)", 0, 5, "%.2f")
        else:
            slider(view, "statusGlow", "afterglow (ticks)", 0, 1000, "%.0f", LOG)
        check(view, "statusGlowTime", "afterglow by time")

    def layers(self):
        st, view = self.app.scene.status, self.look.view
        check(view, "layers", "layers on")
        imgui.same_line()
        _, st.show_labels = imgui.checkbox("labels", st.show_labels)
        if not view["layers"]:
            return
        check(view, "layerHue", "layer override", "Status colours keep their light and dark, in the layer's hue.\n"
              "Off, a tint covers them with the layer's colour.")
        tints = [x["tint"] for x in st.layers[1:]]
        changed, tint = imgui.slider_float("tint, all", sum(tints) / len(tints), 0, 1, "%.2f")
        if changed:
            for x in st.layers[1:]:
                x["tint"] = tint
        imgui.text_disabled("shown, active; click a name for that one alone")
        imgui.begin_child("layers", (330, min(len(st.layers) * 25 + 8, 320)))
        for i, x in enumerate(st.layers):
            imgui.push_id(i)
            _, x["visible"] = imgui.checkbox("##shown", x["visible"])
            imgui.same_line()
            imgui.begin_disabled(not x["visible"])
            _, x["active"] = imgui.checkbox("##active", x["active"])
            imgui.end_disabled()
            imgui.same_line()
            c = rgb(x["colour"]) if x["colour"] else (0.5, 0.5, 0.5)
            imgui.color_button("##colour", (*c, 1), imgui.ColorEditFlags_.no_tooltip)
            imgui.same_line()
            if imgui.selectable(x["name"], False)[0]:
                st.only(i)
            imgui.pop_id()
        imgui.end_child()

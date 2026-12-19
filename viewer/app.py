"""The desktop 3D viewer's window.

    python -m viewer                  # wait for the editor to send a board
    python -m viewer cpu.npz          # or open a save

In the web editor, Board > "Send to 3D viewer" sends the board here. Edit,
send again, and the tangle stays as it was but for what changed.

    drag  turn      right-drag or shift-drag  pan      wheel  zoom
    Space play      R  reset the tick         F  frame everything
    B     lay it back out as the board        Esc  back to the editor
    T     path tracing                        H  hold still, and refine
"""

import argparse
import math
import struct
import sys
import textwrap
import time
import zlib

import glfw
import moderngl
import numpy as np
from imgui_bundle import imgui
from imgui_bundle.python_backends.glfw_backend import GlfwRenderer

from .bundle import make_bundle
from .camera import Orbit
from .link import Link
from .raster import Raster
from .scene import Scene
from .status import rgb

TITLE = "Gates 3D"
LABEL_BREAK = "//"            # web/layers.js: a forced line break in a layer's name
RATES = (1, 5, 30, 240, 10_000, 1_000_000)


def write_png(path, size, rgb):
    """`rgb`: rows bottom first, as GL reads them."""
    w, h = size
    rows = b"".join(b"\0" + rgb[y * w * 3:(y + 1) * w * 3] for y in reversed(range(h)))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    with open(path, "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def label_lines(name):
    """A layer's name as its label has it: about four times as wide as tall
    (web/layers.js wrapLabel(), near enough)."""
    if LABEL_BREAK in name:
        return [" ".join(s.split()) for s in name.split(LABEL_BREAK) if s.strip()] or [""]
    lines = round(math.sqrt(len(name) / 2 / 4))
    if lines < 2:
        return [name]
    width = math.ceil(len(name) / lines)
    while len(out := textwrap.wrap(name, width, break_long_words=False)) > lines and width < len(name):
        width += 1
    return out


def open_window(size, visible=True):
    if not glfw.init():
        raise RuntimeError("GLFW did not start")
    glfw.window_hint(glfw.CONTEXT_VERSION_MAJOR, 4)
    glfw.window_hint(glfw.CONTEXT_VERSION_MINOR, 3)
    glfw.window_hint(glfw.OPENGL_PROFILE, glfw.OPENGL_CORE_PROFILE)
    glfw.window_hint(glfw.VISIBLE, visible)
    window = glfw.create_window(*size, TITLE, None, None)
    if not window:
        raise RuntimeError("no OpenGL 4.3 window")
    glfw.make_context_current(window)
    return window, moderngl.create_context()


def shot(path, data, seconds, size, samples=0):
    """The board after `seconds` of play, as a picture: path traced, if
    `samples` a pixel are asked for. No window shows."""
    _, ctx = open_window((64, 64), visible=False)
    scene, camera = Scene(ctx, data), Orbit()
    scene.playing = True
    for _ in range(round(seconds * 60)):
        scene.tick(1 / 60)
        scene.phys.advance(1 / 60)
    scene.update()
    camera.yaw, camera.pitch = 0.5, 0.45
    camera.frame_points(scene.points(), size[0] / size[1])
    target = ctx.simple_framebuffer(size)
    view = camera.view(size[0] / size[1])
    if samples:
        from .trace import Tracer
        tracer = Tracer(ctx)
        tracer.settings.samples_per_frame = samples
        tracer.draw(target, size, view, scene.geometry, still=True)
        tracer.release()
    else:
        Raster(ctx).draw(target, size, view, scene.geometry)
    write_png(path, size, target.read(components=3, alignment=1))
    scene.release()
    glfw.terminate()


class App:
    def __init__(self, data=None):
        self.window, self.ctx = open_window((1280, 800))
        glfw.swap_interval(1)
        imgui.create_context()
        imgui.get_io().set_ini_filename("")
        self.gui = GlfwRenderer(self.window)
        self.raster, self.camera = Raster(self.ctx), Orbit()
        self.scene = None
        self.physics = True
        self.tracer, self.tracing, self.held = None, False, False
        self.message = ""
        self.mouse = None
        self.scroll = 0.0
        self.pressed = []
        self.gui_scroll = glfw.set_scroll_callback(self.window, self.on_scroll)
        self.gui_key = glfw.set_key_callback(self.window, self.on_key)
        try:
            self.link = Link()
        except OSError:
            self.link = None
            self.message = "Another viewer is already listening for the editor."
        if data:
            self.show(data)

    # --- boards --------------------------------------------------------------

    def aspect(self):
        w, h = glfw.get_framebuffer_size(self.window)
        return max(1, w) / max(1, h)

    def show(self, data):
        old = self.scene
        try:
            scene = Scene(self.ctx, data, old)
        except Exception as e:  # noqa: BLE001 - one bad board must not close the window
            self.message = f"Could not show that board: {e}"
            print(self.message, file=sys.stderr)
            return
        self.scene, self.message = scene, ""
        self.held = False                 # a new board is there to be seen moving
        if self.tracer:
            self.tracer.forget()
        if old:
            old.release()
        # The same board edited keeps the view; another gets its own.
        if not scene.kept:
            self.camera.frame_board(scene.graph.extent, self.aspect())
        glfw.set_window_title(self.window, f"{scene.name or 'board'} - {TITLE}")

    def come_forward(self):
        if glfw.get_window_attrib(self.window, glfw.ICONIFIED):
            glfw.restore_window(self.window)
        glfw.focus_window(self.window)
        if not glfw.get_window_attrib(self.window, glfw.FOCUSED):
            glfw.request_window_attention(self.window)   # Windows may refuse the focus

    # --- input ------------------------------------------------------------------

    def on_scroll(self, window, dx, dy):
        self.gui_scroll(window, dx, dy)
        if not imgui.get_io().want_capture_mouse:
            self.scroll += dy

    def on_key(self, window, key, code, action, mods):
        self.gui_key(window, key, code, action, mods)
        if action == glfw.PRESS and not imgui.get_io().want_capture_keyboard:
            self.pressed.append(key)

    def input(self):
        x, y = glfw.get_cursor_pos(self.window)
        left = glfw.get_mouse_button(self.window, glfw.MOUSE_BUTTON_LEFT)
        right = glfw.get_mouse_button(self.window, glfw.MOUSE_BUTTON_RIGHT)
        if not (left or right):
            self.mouse = None
        elif self.mouse is None:
            # A drag belongs to whatever it started on.
            self.mouse = (x, y, not imgui.get_io().want_capture_mouse)
        else:
            dx, dy, ours = x - self.mouse[0], y - self.mouse[1], self.mouse[2]
            self.mouse = (x, y, ours)
            shift = glfw.get_key(self.window, glfw.KEY_LEFT_SHIFT) or glfw.get_key(self.window, glfw.KEY_RIGHT_SHIFT)
            if ours and (right or shift):
                self.camera.pan(dx, dy, glfw.get_window_size(self.window)[1])
            elif ours:
                self.camera.turn(dx, dy)
        if self.scroll:
            self.camera.zoom(self.scroll)
            self.scroll = 0.0
        keys, self.pressed = self.pressed, []
        for key in keys:
            if key == glfw.KEY_ESCAPE:
                glfw.iconify_window(self.window)
            elif self.scene:
                self.key(key)

    def key(self, key):
        scene = self.scene
        if key == glfw.KEY_SPACE:
            scene.playing = not scene.playing
        elif key == glfw.KEY_R:
            scene.reset()
        elif key == glfw.KEY_F:
            self.camera.frame_points(scene.points(), self.aspect())
        elif key == glfw.KEY_B:
            scene.phys.layout_board()
            self.camera.frame_board(scene.graph.extent, self.aspect())
        elif key == glfw.KEY_T:
            self.trace(not self.tracing)
        elif key == glfw.KEY_H:
            self.held = not self.held

    def trace(self, on):
        if on and self.tracer is None:
            try:
                from .trace import Tracer
                self.tracer = Tracer(self.ctx)
            except Exception as e:  # noqa: BLE001 - the plain renderer still works
                self.message = f"No path tracing: {e}"
                print(self.message, file=sys.stderr)
                on = False
        self.tracing = on

    # --- the panel ----------------------------------------------------------------

    def panel(self, dt):
        imgui.set_next_window_pos((12, 12), imgui.Cond_.first_use_ever)
        imgui.begin("Gates 3D", None, imgui.WindowFlags_.always_auto_resize)
        if self.message:
            imgui.text_colored((1, 0.6, 0.4, 1), self.message)
        s = self.scene
        if s is None:
            imgui.text("Waiting for a board.\nIn the web editor: Board > Send to 3D viewer.")
            imgui.end()
            return
        g, p = s.graph, s.phys.p
        imgui.text(f"{s.name or 'board'}: {g.n_gates} machines, {len(g.chains)} noodles")
        imgui.text(f"tick {s.sim.tick:,}   {s.tps:,.0f} a second   {1 / max(dt, 1e-6):.0f} fps")
        if imgui.button("Pause" if s.playing else "Play"):
            s.playing = not s.playing
        imgui.same_line()
        if imgui.button("Reset"):
            s.reset()
        imgui.same_line()
        if imgui.button("Frame"):
            self.key(glfw.KEY_F)
        imgui.same_line()
        if imgui.button("Lay flat"):
            self.key(glfw.KEY_B)
        clicked, on = imgui.checkbox("path tracing", self.tracing)
        if clicked:
            self.trace(on)
        imgui.same_line()
        _, self.held = imgui.checkbox("hold still", self.held)
        if self.tracing:
            self.trace_panel()
        _, s.rate = imgui.slider_float("ticks / s", s.rate, 0.1, 1e7, "%.6g", imgui.SliderFlags_.logarithmic)
        for i, r in enumerate(RATES):
            if i:
                imgui.same_line()
            if imgui.small_button(f"{r:,}"):
                s.rate = float(r)
        if imgui.collapsing_header("Physics", imgui.TreeNodeFlags_.default_open):
            _, self.physics = imgui.checkbox("moving", self.physics)

            def dial(label, key, lo, hi, flags=0):
                _, p[key] = imgui.slider_float(label, p[key], lo, hi, "%.3g", flags)
            dial("temperature", "temperature", 0, 20, imgui.SliderFlags_.logarithmic)
            dial("damping", "damping", 0.1, 20)
            dial("stiffness", "bend", 0, 1)
            dial("square at ports", "align", 0, 1)
            dial("spacing", "repel", 0, 400)
            dial("spacing reach", "repelRange", 1, 12)
            _, p["collide"] = imgui.checkbox("collisions", p["collide"])
        if imgui.collapsing_header("Colours"):
            self.colour_panel(s.status)
        if len(s.status.layers) > 1 and imgui.collapsing_header("Layers"):
            self.layer_panel(s.status)
        if imgui.collapsing_header("Look"):
            _, s.noodle_r = imgui.slider_float("noodle", s.noodle_r, 0.05, 0.45)
            _, s.token_r = imgui.slider_float("token", s.token_r, 0.05, 0.6)
            _, s.show_ports = imgui.checkbox("ports", s.show_ports)
        imgui.end()

    def colour_panel(self, st):
        view = st.view
        _, editor = imgui.checkbox("the editor's colours", not st.own)
        st.own = not editor
        if st.own:
            return

        def check(label, key):
            _, view[key] = imgui.checkbox(label, bool(view[key]))
        check("machine status", "gateStatus")
        imgui.same_line()
        check("belt status", "beltStatus")
        check("truthiness", "truthiness")
        if view["statusGlowTime"]:
            _, view["statusGlowS"] = imgui.slider_float("afterglow (s)", view["statusGlowS"], 0, 5, "%.2f")
        else:
            _, view["statusGlow"] = imgui.slider_float("afterglow (ticks)", view["statusGlow"], 0, 1000, "%.0f",
                                                       imgui.SliderFlags_.logarithmic)
        check("afterglow in seconds", "statusGlowTime")

    def layer_panel(self, st):
        _, st.view["layers"] = imgui.checkbox("layers on", bool(st.view["layers"]))
        imgui.same_line()
        _, st.show_labels = imgui.checkbox("labels", st.show_labels)
        if not st.view["layers"]:
            return
        _, st.view["layerHue"] = imgui.checkbox("layer hue on status colours", bool(st.view["layerHue"]))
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

    def labels(self):
        """The layers' names, at the middle of wherever each has got to."""
        st, v = self.scene.status, self.camera.view(self.aspect())
        if not (st.view["layers"] and st.show_labels):
            return
        shown = [i for i, x in enumerate(st.layers) if i and x["visible"] and x["label"] > 0]
        if not shown:
            return
        w, h = glfw.get_window_size(self.window)
        draw, font = imgui.get_background_draw_list(), imgui.get_font()
        middles, reach = self.scene.layer_middles(), h / 2 / math.tan(v.fov / 2)
        for i in sorted(shown, key=lambda i: -(middles[i] - v.eye) @ v.forward if np.isfinite(middles[i]).all() else 0):
            x = st.layers[i]
            d = middles[i] + v.right * x["labelDx"] + v.up * x["labelDy"] - v.eye
            depth = d @ v.forward
            if not depth > 0.1:              # behind, or a layer with nothing on it
                continue
            px = x["label"] * reach / depth
            if px < 4:
                continue
            px = min(px, 200)                # close up; the font is made at each size
            at = (w / 2 + (d @ v.right) * reach / depth, h / 2 - (d @ v.up) * reach / depth)
            lines = label_lines(x["name"])
            widths = [imgui.calc_text_size(line).x * px / imgui.get_font_size() for line in lines]
            half, tall, line_h = max(widths) / 2 + px * 0.35, len(lines) * px * 1.15 / 2 + px * 0.2, px * 1.15
            draw.add_rect_filled((at[0] - half, at[1] - tall), (at[0] + half, at[1] + tall), imgui.IM_COL32(0, 0, 0, 209))
            ink = imgui.get_color_u32((*rgb(x["colour"]), 1))
            for n, (line, width) in enumerate(zip(lines, widths)):
                draw.add_text(font, px, (at[0] - width / 2, at[1] + (n - len(lines) / 2) * line_h), ink, line)

    def trace_panel(self):
        t = self.tracer
        s, r = t.settings, t.renderer
        imgui.text(f"{t.samples} samples a pixel   build {r.last_gas_ms:.1f} ms   trace {r.last_render_ms:.1f} ms")
        if not imgui.collapsing_header("Path tracing", imgui.TreeNodeFlags_.default_open):
            return

        def dial(label, of, key, lo, hi, flags=0):
            changed, v = imgui.slider_float(label, getattr(of, key), lo, hi, "%.3g", flags)
            if changed:
                setattr(of, key, v)
        log = imgui.SliderFlags_.logarithmic
        _, s.samples_per_frame = imgui.slider_int("samples a frame", s.samples_per_frame, 1, 32)
        _, s.max_bounces = imgui.slider_int("bounces", s.max_bounces, 1, 16)
        _, s.denoise = imgui.checkbox("denoise", s.denoise)
        imgui.same_line()
        _, t.glow = imgui.checkbox("glowing tokens", t.glow)
        if t.glow:
            dial("glow", s, "emission_scale", 0.1, 100, log)
        dial("megapixels moving", t, "moving_pixels", 0.1, 4, log)
        dial("exposure", t, "exposure", 0.05, 10, log)
        dial("sun", s, "sun_intensity", 0, 30)
        _, sky = imgui.color_edit3("sky above", list(s.sky_color_top), imgui.ColorEditFlags_.float)
        _, ground = imgui.color_edit3("sky below", list(s.sky_color_bottom), imgui.ColorEditFlags_.float)
        s.sky_color_top, s.sky_color_bottom = tuple(sky), tuple(ground)
        dial("rounding", s, "box_rounding", 0, 0.4)
        dial("lens blur", t, "blur", 0, 0.1)
        dial("field of view", self.camera, "fov", 0.1, 2)

    # --- the loop -------------------------------------------------------------------

    def run(self):
        last = time.perf_counter()
        while not glfw.window_should_close(self.window):
            glfw.poll_events()
            data = self.link and self.link.latest()
            if data:
                self.show(data)
                self.come_forward()
            now = time.perf_counter()
            dt, last = min(now - last, 0.1), now
            if glfw.get_window_attrib(self.window, glfw.ICONIFIED):
                time.sleep(0.05)          # out of sight: listen, and nothing else
                continue
            self.gui.process_inputs()
            imgui.new_frame()
            self.input()
            self.panel(dt)
            size = glfw.get_framebuffer_size(self.window)
            if self.scene and min(size) > 0:
                if self.held:
                    self.scene.advance(0.0, False)
                else:
                    self.scene.advance(dt, self.physics)
                renderer = self.tracer if self.tracing else self.raster
                self.labels()
                renderer.draw(self.ctx.screen, size, self.camera.view(size[0] / size[1]), self.scene.geometry)
            else:
                self.ctx.clear(0.075, 0.078, 0.094)
            imgui.render()
            self.gui.render(imgui.get_draw_data())
            glfw.swap_buffers(self.window)
        if self.tracer:
            self.tracer.release()
        if self.scene:
            self.scene.release()
        if self.link:
            self.link.close()
        self.gui.shutdown()
        glfw.terminate()


def main():
    p = argparse.ArgumentParser(prog="python -m viewer", description="The Gates 3D viewer")
    p.add_argument("save", nargs="?", help="an .npz save to open (needs Node)")
    p.add_argument("--shot", metavar="PNG", help="write a picture instead of opening a window")
    p.add_argument("--seconds", type=float, default=3, help="how long to play before --shot")
    p.add_argument("--samples", type=int, default=0, metavar="N", help="path trace the --shot, with N samples a pixel")
    args = p.parse_args()
    if args.shot and not args.save:
        p.error("--shot needs a save")
    data = make_bundle(args.save) if args.save else None
    if args.shot:
        shot(args.shot, data, args.seconds, (1280, 800), args.samples)
    else:
        App(data).run()

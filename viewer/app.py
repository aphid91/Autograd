"""The desktop 3D viewer's window.

    python -m viewer                  # wait for the editor to send a board
    python -m viewer cpu.npz          # or open a save

In the web editor, Board > "Send to 3D viewer" sends the board here. Edit,
send again, and the tangle stays as it was but for what changed.

    drag  turn      right-drag or shift-drag  pan      wheel  zoom
    Space play      R  reset the tick         F  frame everything
    B     lay it back out as the board        Esc  back to the editor
    T     path tracing                        H  hold still, and refine
    WASD  turn      Q E  zoom

A controller flies it: left stick moves, right stick turns, triggers down and
up, right bumper faster, Start frames the board, A plays, X holds still, Y path
traces. The panel's settings are remembered (look.py).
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
from .look import SETTINGS, Look, Memory, remembered
from .optix_curves import GamepadController
from .panel import Panel
from .raster import Raster
from .scene import Scene
from .status import rgb

TITLE = "Gates 3D"
LABEL_BREAK = "//"            # web/layers.js: a forced line break in a layer's name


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


def shot(path, data, seconds, size, samples=0, look=None):
    """The board after `seconds` of play, as a picture: path traced, if
    `samples` a pixel are asked for. No window shows."""
    look = look or Look()
    _, ctx = open_window((64, 64), visible=False)
    scene, camera = Scene(ctx, data, look=look), Orbit(look.lens)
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
        look.quality.samples_per_frame = samples
        tracer = Tracer(ctx, look)
        tracer.draw(target, size, view, scene.geometry, still=True)
        tracer.release()
    else:
        Raster(ctx).draw(target, size, view, scene.geometry, look.lighting)
    write_png(path, size, target.read(components=3, alignment=1))
    scene.release()
    glfw.terminate()


class App:
    def __init__(self, data=None, settings=SETTINGS):
        """`settings`: the file that remembers them."""
        self.look = remembered(settings)
        self.memory = Memory(self.look, settings)
        self.window, self.ctx = open_window((1280, 800))
        glfw.swap_interval(1)
        imgui.create_context()
        imgui.get_io().set_ini_filename("")
        self.gui = GlfwRenderer(self.window)
        self.raster, self.camera = Raster(self.ctx), Orbit(self.look.lens)
        self.pad = GamepadController()
        self.scene = None
        self.tracer, self.held = None, False
        self.message = ""
        self.panel = Panel(self)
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
        self.trace(self.look.session.tracing)

    @property
    def tracing(self):
        return self.look.session.tracing and self.tracer is not None

    # --- boards --------------------------------------------------------------

    def aspect(self):
        w, h = glfw.get_framebuffer_size(self.window)
        return max(1, w) / max(1, h)

    def show(self, data):
        old = self.scene
        try:
            scene = Scene(self.ctx, data, old, self.look)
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

    def input(self, dt):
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
        if not imgui.get_io().want_capture_keyboard:
            def held(key):
                return glfw.get_key(self.window, key) == glfw.PRESS
            step = self.look.lens.turn_speed * dt
            right, up = held(glfw.KEY_D) - held(glfw.KEY_A), held(glfw.KEY_W) - held(glfw.KEY_S)
            self.camera.yaw += right * step
            self.camera.pitch = max(-1.55, min(1.55, self.camera.pitch + up * step))
            if closer := held(glfw.KEY_E) - held(glfw.KEY_Q):
                self.camera.zoom(closer * dt * 17)
        # Only for the window in front: the sticks may be someone else's.
        if glfw.get_window_attrib(self.window, glfw.FOCUSED):
            self.pad.move_speed = self.look.lens.fly_speed * self.camera.distance
            self.pad.rotate_speed = self.look.lens.turn_speed
            self.pad.update(self.camera, dt)
            for button, key in (("a", glfw.KEY_SPACE), ("x", glfw.KEY_H), ("y", glfw.KEY_T)):
                if self.pad.pressed.get(button):
                    self.pressed.append(key)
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
                self.tracer = Tracer(self.ctx, self.look)
            except Exception as e:  # noqa: BLE001 - the plain renderer still works
                self.message = f"No path tracing: {e}"
                print(self.message, file=sys.stderr)
                on = False
        self.look.session.tracing = on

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

    def remember(self, dt=math.inf):
        try:
            self.memory.keep(dt)
        except OSError as e:
            self.message = f"The settings could not be saved: {e}"
            print(self.message, file=sys.stderr)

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
            self.remember(dt)
            if glfw.get_window_attrib(self.window, glfw.ICONIFIED):
                time.sleep(0.05)          # out of sight: listen, and nothing else
                continue
            self.gui.process_inputs()
            imgui.new_frame()
            self.input(dt)
            self.panel.draw(dt)
            size = glfw.get_framebuffer_size(self.window)
            if self.scene and min(size) > 0:
                if self.held:
                    self.scene.advance(0.0, False)
                else:
                    self.scene.advance(dt, self.look.session.moving)
                self.labels()
                what = self.ctx.screen, size, self.camera.view(size[0] / size[1]), self.scene.geometry
                if self.tracing:
                    self.tracer.draw(*what)
                else:
                    self.raster.draw(*what, self.look.lighting)
            else:
                self.ctx.clear(0.075, 0.078, 0.094)
            imgui.render()
            self.gui.render(imgui.get_draw_data())
            glfw.swap_buffers(self.window)
        self.remember()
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
        shot(args.shot, data, args.seconds, (1280, 800), args.samples, remembered())
    else:
        App(data).run()

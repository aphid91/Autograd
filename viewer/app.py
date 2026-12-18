"""The desktop 3D viewer's window.

    python -m viewer                  # wait for the editor to send a board
    python -m viewer cpu.npz          # or open a save

In the web editor, Board > "Send to 3D viewer" sends the board here. Edit,
send again, and the tangle stays as it was but for what changed.

    drag  turn      right-drag or shift-drag  pan      wheel  zoom
    Space play      R  reset the tick         F  frame everything
    B     lay it back out as the board        Esc  back to the editor
"""

import argparse
import struct
import sys
import time
import zlib

import glfw
import moderngl
from imgui_bundle import imgui
from imgui_bundle.python_backends.glfw_backend import GlfwRenderer

from .bundle import make_bundle
from .camera import Orbit
from .link import Link
from .raster import Raster
from .scene import Scene

TITLE = "Gates 3D"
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


def shot(path, data, seconds, size):
    """The board after `seconds` of play, as a picture. No window shows."""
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
    Raster(ctx).draw(target, size, camera.view(size[0] / size[1]), scene.geometry)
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
        if imgui.collapsing_header("Look"):
            _, s.noodle_r = imgui.slider_float("noodle", s.noodle_r, 0.05, 0.45)
            _, s.token_r = imgui.slider_float("token", s.token_r, 0.05, 0.6)
            _, s.show_ports = imgui.checkbox("ports", s.show_ports)
        imgui.end()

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
                self.scene.advance(dt, self.physics)
                self.raster.draw(self.ctx.screen, size, self.camera.view(size[0] / size[1]), self.scene.geometry)
            else:
                self.ctx.clear(0.075, 0.078, 0.094)
            imgui.render()
            self.gui.render(imgui.get_draw_data())
            glfw.swap_buffers(self.window)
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
    args = p.parse_args()
    if args.shot and not args.save:
        p.error("--shot needs a save")
    data = make_bundle(args.save) if args.save else None
    if args.shot:
        shot(args.shot, data, args.seconds, (1280, 800))
    else:
        App(data).run()

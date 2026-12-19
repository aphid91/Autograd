"""The path tracer: that it shows what the plain renderer shows, lights it
right, and refines while nothing moves.

    python -m viewer.tests.test_trace          # no window shows; needs OptiX
"""

import sys
import time
import traceback
from pathlib import Path

import numpy as np

from viewer import app, trace
from viewer.bundle import make_bundle
from viewer.camera import Orbit
from viewer.carry import rotate
from viewer.optix_curves import BRDF_DIFFUSE, BRDF_GLOSSY, CurveRenderer, RenderSettings
from viewer.geometry import pack_glow
from viewer.look import Lighting
from viewer.raster import Raster
from viewer.scene import Scene
from viewer.trace import Eye, Tracer

ROOT = Path(__file__).resolve().parents[2]
SAVES = [ROOT / "cpu.npz", ROOT / "web/presentations/BottomFeeder.npz"]
BACKGROUND = Lighting().background
CTX = None
SIZE = (640, 400)


def pixels(target):
    w, h = SIZE
    return np.frombuffer(target.read(components=3, alignment=1), "u1").reshape(h, w, 3).astype(int)


def played(path, frames=40):
    scene = Scene(CTX, make_bundle(path))
    scene.playing, scene.rate = True, 200
    for _ in range(frames):
        scene.advance(1 / 60)
    return scene


def views(scene):
    """All of it, then a few close looks from different sides."""
    camera = Orbit()
    camera.yaw, camera.pitch = 0.5, 0.45
    camera.frame_points(scene.points(), 1.6)
    yield camera.view(1.6)
    gates = scene.phys.read()[1][:, :3]
    for i in range(4):
        camera.target, camera.distance = gates[i * len(gates) // 4], 15 + 10 * i
        camera.yaw, camera.pitch = 1.7 * i, 0.5 * i - 0.7
        yield camera.view(1.6)


def spread(mask):
    """Whether a pixel or any of its neighbours is set."""
    m = np.pad(mask, 1)
    return np.any([m[1 + y:m.shape[0] - 1 + y, 1 + x:m.shape[1] - 1 + x] for y in (-1, 0, 1) for x in (-1, 0, 1)], 0)


def test_it_shows_what_the_plain_renderer_shows():
    """Both renderers find the same things at the same pixels, but for the
    edges, where one point a pixel is not its average."""
    tracer, raster, target = Tracer(CTX), Raster(CTX), CTX.simple_framebuffer(SIZE)
    q, light = tracer.look.quality, tracer.look.lighting
    q.denoise, q.samples_per_frame, tracer.look.materials.box_rounding = False, 16, 0.0
    # Light from all round, or what is in shadow passes for background.
    light.sky_color_top = light.sky_color_bottom = (3.0, 3.0, 3.0)
    q.max_bounces = 12
    background = np.array(BACKGROUND) * 255
    for path in SAVES:
        scene, checked, hues = played(path), 0, 0
        for view in views(scene):
            raster.draw(target, SIZE, view, scene.geometry)
            plain = pixels(target)
            depth = np.frombuffer(target.read(components=1, attachment=-1, dtype="f4", alignment=1), "f4")
            tracer.draw(target, SIZE, view, scene.geometry, still=True)
            traced = pixels(target)
            a, b = depth.reshape(traced.shape[:2]) < 1, np.abs(traced - background).max(-1) > 4
            inside, outside = ~spread(~a), ~spread(a)
            wrong = (inside & ~b) | (outside & b)
            # Outside may hold something thinner than a pixel, that the plain
            # renderer's one point a pixel went past.
            assert (inside & ~b).sum() <= 2, f"{path.name}: {(inside & ~b).sum()} pixels are missing"
            assert wrong.sum() < 0.002 * wrong.size, f"{path.name}: {wrong.sum()} pixels differ"
            checked += inside.sum()
            # And the colours: green where it is green, and so on.
            vivid = inside & (np.ptp(plain, -1) > 80)
            hues += (plain[vivid].argmax(-1) == traced[vivid].argmax(-1)).sum() / max(1, vivid.sum()) / 5
        assert checked > 20_000 and hues > 0.9, (checked, hues)
        print(f"       {path.name}: {checked} pixels of things agree, {hues:.0%} in hue")
        tracer.forget()
        scene.release()
    tracer.release()


def lone_boxes(boxes, sizes=(0.0,), **settings):
    """One picture of nothing but these boxes, for each rounding."""
    renderer = CurveRenderer(CTX, boxes=True)
    nothing, buffer = CTX.buffer(reserve=64), CTX.buffer(np.asarray(boxes, "f4").tobytes())
    renderer.set_geometry(nothing, nothing, segment_count=0, vertex_count=0)
    renderer.set_boxes(buffer)
    camera = Orbit()
    camera.yaw, camera.pitch, camera.distance = 0.6, 0.5, 6.0
    camera.target = np.asarray(boxes[0][:3], float)
    for r in sizes:
        s = RenderSettings(fov=45, ray_epsilon=1e-3, box_rounding=r, **settings)
        renderer.render(*SIZE, Eye(camera.view(1.6)), s, flip_y=False)
        yield renderer.read_pixels(flipped=False)[:, :, :3], camera.view(1.6)
    renderer.cleanup()
    nothing.release()
    buffer.release()


def box(at, half, turn=(0, 0, 0, 1), colour=(1, 1, 1)):
    turn = np.asarray(turn, float)
    return [*at, 0, *(turn / np.linalg.norm(turn)), *half, 0, *colour, 0]


def test_a_white_box_vanishes_in_white_light():
    """With as much light from everywhere, a matt white thing sends back just
    what reaches it. Normals, samples or shadows that were off would show.
    Far from the origin too, where positions are coarse."""
    light = dict(sky_color_top=(1, 1, 1), sky_color_bottom=(1, 1, 1), sun_intensity=0.0, sun_sampling=False,
                 default_brdf=BRDF_DIFFUSE, samples_per_frame=16, max_bounces=0, rr_start_depth=64)
    for at in ((0, 0, 0), (700, -400, 90)):
        shape = [box(at, (1.4, 0.9, 0.4), (0.3, 0.5, -0.2, 0.8))]
        for image, _ in lone_boxes(shape, (0.0, 0.1, 0.39), **light):
            assert np.abs(image - 1).max() < 1e-2, (at, image.min(), image.max())
    # A glossy one too, on average: what it does not mirror it scatters.
    for sky_nee in (False, True):
        for image, _ in lone_boxes([box((0, 0, 0), (1.4, 0.9, 0.4), (0.3, 0.5, -0.2, 0.8))], box_brdf=BRDF_GLOSSY, box_ior=2.5,
                                   **{**light, "samples_per_frame": 128, "sun_sampling": sky_nee, "env_sky_nee": sky_nee}):
            hit = np.abs(image - 1).max(-1) > 1e-6
            assert hit.sum() > 5000 and abs(image[hit].mean() - 1) < 5e-3, (sky_nee, image[hit].mean())


def test_the_sun_counts_once():
    """A matt white box under a sun and no sky: what one shadow ray brings,
    and nothing more from rays that scatter up into the sun."""
    sun, power = np.array([0.0, 0.0, 1.0]), 7.0
    shape = box((0, 0, 0), (3, 3, 0.4))
    for image, _ in lone_boxes([shape], sun_direction=tuple(sun), sun_intensity=power, sky_color_top=(0, 0, 0),
                               sky_color_bottom=(0, 0, 0), samples_per_frame=64, max_bounces=4):
        middle = image[190:210, 310:330]
        assert np.allclose(middle, power / 3.5 / np.pi, rtol=1e-3), (middle.min(), middle.max(), power / 3.5 / np.pi)


def test_a_glow_gives_light():
    """In the dark, a glowing box shows its glow and lights the one beside it,
    which gives back its own colour of it."""
    pack = pack_glow(np.array([[1.0, 0.25, 0.0], [0, 0, 0]]), 2).get()
    lamp, wall = box((0, 0, 0), (0.6, 0.6, 0.6)), box((0, 0, -2), (3, 3, 0.4), colour=(1, 0, 1))
    lamp[12:15] = 0, 0, 0
    lamp[15], wall[15] = pack
    for image, _ in lone_boxes([lamp, wall], sun_intensity=0.0, sky_color_top=(0, 0, 0), sky_color_bottom=(0, 0, 0),
                               samples_per_frame=64, glow_scale=4.0):
        assert np.allclose(image[195:205, 315:325], [4, 1, 0], atol=0.02), image[200, 320]
        lit = image[(image[..., 0] > 0) & (image[..., 0] < 3.5)]
        assert len(lit) > 5000 and lit[:, 0].mean() > 0.05 and np.abs(lit[:, 1:]).mean() < 0.01


def test_noodles_glow_in_the_dark():
    scene = played(SAVES[0])
    tracer, target = Tracer(CTX, scene.look), CTX.simple_framebuffer(SIZE)
    light, camera = scene.look.lighting, Orbit()
    light.sun_intensity, light.sky_color_top, light.sky_color_bottom, light.background = 0.0, (0, 0, 0), (0, 0, 0), (0, 0, 0)
    camera.frame_points(scene.points(), 1.6)
    seen = {}
    for light.glow in (True, False):
        scene.advance(0.0, False)
        tracer.draw(target, SIZE, camera.view(1.6), scene.geometry)
        seen[light.glow] = pixels(target)
    assert seen[False].max() == 0 and (seen[True].max(-1) > 40).sum() > 2000, "only what acted, and only with the glow on"
    tracer.release()
    scene.release()


def test_a_box_is_where_it_should_be():
    """Its outline against one worked out here, ray by ray."""
    b = box((3, -2, 1), (1.4, 0.9, 0.4), (0.3, 0.5, -0.2, 0.8))
    for image, view in lone_boxes([b], backdrop=(0, 0, 0), samples_per_frame=8, sun_intensity=5.0):
        w, h = SIZE
        k = np.tan(np.radians(45) / 2)
        x, y = np.meshgrid((np.arange(w) + 0.5) / w * 2 - 1, (np.arange(h) + 0.5) / h * 2 - 1)
        rays = (view.forward + x[..., None] * k * 1.6 * view.right + y[..., None] * k * view.up).reshape(-1, 3)
        back = np.tile([-b[4], -b[5], -b[6], b[7]], (len(rays), 1))
        d = rotate(back, rays)
        o = rotate(back[:1], (view.eye - b[:3])[None])
        near, far = (-np.array(b[8:11]) - o) / d, (np.array(b[8:11]) - o) / d
        hit = (np.minimum(near, far).max(1) < np.maximum(near, far).min(1)).reshape(h, w)
        seen = image.max(-1) > 0
        assert hit.sum() > 5000
        assert not (~spread(~hit) & ~seen).any() and not (~spread(hit) & seen).any()


def test_it_refines_while_nothing_moves():
    scene, tracer, target = played(SAVES[0]), Tracer(CTX), CTX.simple_framebuffer(SIZE)
    look = tracer.look = scene.look
    look.quality.denoise = False
    camera = Orbit()
    camera.frame_points(scene.points(), 1.6)

    def frame(moving=False):
        scene.advance(1 / 60 if moving else 0.0, moving)
        tracer.draw(target, SIZE, camera.view(1.6), scene.geometry)
        return pixels(target)
    frame(True)
    assert tracer.samples == 2
    frame(True)
    assert tracer.samples == 2, "a moving scene starts over every frame"
    rough = frame()
    for _ in range(150):
        smooth = frame()
    assert tracer.samples > 250, tracer.samples
    for _ in range(300):
        best = frame()
    error = [np.abs(p - best).mean() for p in (rough, smooth)]
    assert error[1] < error[0] / 3, f"no better for waiting: {error}"

    changes = {"the view": lambda: camera.turn(5, 0), "a dial": lambda: setattr(look.lighting, "sun_intensity", 5),
               "the glow": lambda: setattr(look.lighting, "glow_tokens", True), "noodles' size": lambda: setattr(look.materials, "noodle_r", 0.3),
               "a material": lambda: setattr(look.materials, "noodle_brdf", 2), "the lens": lambda: setattr(look.lens, "aperture", 0.5),
               "laying it flat": scene.phys.layout_board, "a reset": scene.reset}
    for what, change in changes.items():
        frame()
        before = tracer.samples
        change()
        frame()
        assert tracer.samples == 2 < before, f"{what} should start it over"
    look.quality.enough = 10
    for _ in range(10):
        frame()
    assert tracer.samples == 10, "enough is enough"
    tracer.release()
    scene.release()


def test_moving_pictures_are_traced_small():
    scene, tracer = played(SAVES[0]), Tracer(CTX)
    size, camera = (1600, 900), Orbit()
    target = CTX.simple_framebuffer(size)
    camera.frame_points(scene.points(), 1.78)

    def traced():
        tracer.draw(target, size, camera.view(1.78), scene.geometry)
        return tracer.texture.size
    w, h = traced()
    assert w * h < 0.66e6 and abs(w / h - 16 / 9) < 0.01
    time.sleep(trace.SETTLED + 0.05)
    assert traced() == size and tracer.samples == 2, "still: at full size, from the start"
    camera.turn(5, 0)
    assert traced() == (w, h)
    tracer.look.quality.denoise = False
    assert traced() == size, "only the denoiser needs sparing"
    tracer.release()
    scene.release()


def test_one_board_after_another():
    """Boards come and go under one tracer, and one with nothing on it."""
    tracer, target, old = Tracer(CTX), CTX.simple_framebuffer(SIZE), None
    for path in (SAVES[0], SAVES[1], SAVES[0], SAVES[0]):
        scene = Scene(CTX, make_bundle(path), old)
        tracer.forget()
        if old:
            old.release()
        scene.advance(1 / 60)
        camera = Orbit()
        camera.frame_board(scene.graph.extent, 1.6)
        tracer.draw(target, SIZE, camera.view(1.6), scene.geometry)
        assert pixels(target).max() > 100
        old = scene
    geo = old.geometry
    tracer.forget()
    geo.n_segments = geo.graph.n_gates = 0
    tracer.draw(target, SIZE, camera.view(1.6), geo)
    assert np.abs(pixels(target) - np.array(BACKGROUND) * 255).max() < 2, "nothing there is the background"
    tracer.release()
    old.release()


def main():
    global CTX
    _, CTX = app.open_window((64, 64), visible=False)
    failed = 0
    tests = [(n, f) for n, f in globals().items() if n.startswith("test_")]
    for name, fn in tests:
        try:
            fn()
            print(f"ok   {name[5:].replace('_', ' ')}")
        except Exception:  # noqa: BLE001
            failed += 1
            print(f"FAIL {name[5:].replace('_', ' ')}\n{traceback.format_exc()}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()

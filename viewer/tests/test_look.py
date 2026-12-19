"""The settings the panel remembers, their presets, and flying the camera with a
controller.

    python -m viewer.tests.test_look           # no window, no GPU
"""

import json
import sys
import tempfile
import traceback
from pathlib import Path
from unittest import mock

import numpy as np

from viewer.camera import Orbit
from viewer.look import (FAMILIES, PRESETS, Look, Memory, kept, load_preset, preset_names, remembered, save_preset)
from viewer.optix_curves import GamepadController
from viewer.optix_curves import camera as pads


def changed():
    """A Look with every single setting off its default."""
    look = Look()
    for part in vars(look).values():
        values = part if isinstance(part, dict) else vars(part)
        for k, v in values.items():
            values[k] = (not v if isinstance(v, bool) else "#010203" if isinstance(v, str)
                         else tuple(x / 2 + 0.01 for x in v) if isinstance(v, tuple) else v + 1 if isinstance(v, int) else v / 2 + 0.01)
    look.sections["Lighting"], look.presets["lighting"] = False, "Night"
    return look


def test_everything_is_remembered():
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "deep" / "settings.json"
        assert remembered(path) == Look(), "nothing there yet"
        look = remembered(path)
        memory = Memory(look, path)
        memory.keep()
        assert not path.exists(), "nothing changed, nothing written"
        look.take(changed().data())
        memory.keep(0.5)
        assert not path.exists(), "not on every frame of a drag"
        memory.keep(0.6)
        assert remembered(path) == changed() != Look()
        stamp = path.stat().st_mtime_ns
        memory.keep()
        assert path.stat().st_mtime_ns == stamp
        assert [p.name for p in path.parent.iterdir()] == ["settings.json"]


def test_a_strange_file_does_no_harm():
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "settings.json"
        for text in ("", "{", "[1]", "null", '{"lighting": 3, "view": [], "presets": null}', b"\xff\xfe\x00"):
            path.write_bytes(text if isinstance(text, bytes) else text.encode())
            assert remembered(path) == Look(), text
        path.write_text(json.dumps(dict(
            lighting=dict(sun_intensity="bright", sun_color=[1, 2], sky_color_top=[0, 0.5, 1], exposure=float("nan"), gone=1, glow=1, sun_exp=20),
            quality=dict(max_bounces=6.0, samples_per_frame=True), colours=dict(beltEmpty="red", beltMoving="#ABCDEF"),
            sections=dict(Camera=True, Haze=3))))
        want = Look()
        want.lighting.sky_color_top, want.quality.max_bounces = (0, 0.5, 1), 6
        want.lighting.sun_exp = 20.0
        want.colours["beltMoving"], want.sections["Camera"] = "#ABCDEF", True
        got = remembered(path)
        assert got == want and type(got.quality.max_bounces) is int and type(got.lighting.sun_exp) is float


def test_presets_are_files_in_folders():
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / "presets"
        look = changed()
        for family in FAMILIES:
            assert preset_names(family, folder) == []
            save_preset(look, family, "Mine", folder)
            assert (folder / family / "Mine.json").exists()
            before = look.data()
            load_preset(look, family, "", folder)
            assert kept(look, family) == kept(Look(), family) and look.presets[family] == ""
            load_preset(look, family, "Mine", folder)
            assert {**look.data(), "physics": 0} == {**before, "physics": 0}, "one family, and nothing else"
            assert kept(look, family) == kept(changed(), family)
        # What a file leaves out is the default, not what was there before.
        (folder / "lighting" / "Dark.json").write_text('{"sun_intensity": 0}')
        load_preset(look, "lighting", "Dark", folder)
        dark = Look()
        dark.lighting.sun_intensity = 0
        assert look.lighting == dark.lighting and preset_names("lighting", folder) == ["Dark", "Mine"]
        save_preset(look, "lighting", " ../../a: b* ", folder)
        assert look.presets["lighting"] == "a b" and preset_names("lighting", folder) == ["a b", "Dark", "Mine"]
        assert not list(Path(tmp).glob("*.json"))
        for bad in ("", "  ", "../.."):
            try:
                save_preset(look, "lighting", bad, folder)
            except OSError:
                continue
            raise AssertionError(f"saved as {bad!r}")


def test_the_presets_that_come_along():
    for family in FAMILIES:
        for name in preset_names(family):
            data, look = json.loads((PRESETS / family / f"{name}.json").read_text()), Look()
            load_preset(look, family, name)
            now = kept(look, family)
            rewriting = data.pop("rewriting", {})
            assert {k: now[k] for k in data} == data and {k: now["rewriting"][k] for k in rewriting} == rewriting, f"{family}/{name} has something that is not used"


class FakePad:
    """GLFW with an Xbox controller in it."""
    JOYSTICK_1, JOYSTICK_LAST = 0, 15

    def __init__(self):
        self.axes, self.buttons, self.there = [0, 0, 0, 0, -1, -1], [0] * 14, True

    def joystick_present(self, jid):
        return self.there and jid == 2

    def get_joystick_name(self, jid):
        return None

    def get_joystick_axes(self, jid):
        return self.axes, len(self.axes)

    def get_joystick_buttons(self, jid):
        return self.buttons, len(self.buttons)


def test_the_controller_flies_the_camera():
    glfw = FakePad()
    with mock.patch.object(pads, "glfw", glfw):
        pad, dt = GamepadController(move_speed=10), 0.1

        def step(axes=(0, 0, 0, 0, -1, -1), yaw=0.0, pitch=0.0, **buttons):
            camera = Orbit()
            camera.yaw, camera.pitch, camera.target = yaw, pitch, np.array([3.0, 4, 5])
            before = camera.view(1)
            glfw.axes = list(axes)
            for name, at in (("rb", 5), ("start", 7), ("a", 0)):
                glfw.buttons[at] = buttons.get(name, 0)
            moved = pad.update(camera, dt)
            return before, camera.view(1), moved
        a, b, moved = step(axes=(0.1, -0.1, 0.14, 0, -1, -1), yaw=0.4)
        assert not moved and np.array_equal(a.eye, b.eye), "a stick at rest is never quite at 0"

        for yaw in (0, 0.7, 2.5, -2):
            for pitch in (0, 0.8, -1.5):
                def moved_by(axes, **buttons):
                    a, b, _ = step(axes, yaw, pitch, **buttons)
                    assert np.allclose(a.forward, b.forward) and np.isclose(a.distance, b.distance)
                    return b.eye - a.eye
                level = np.array([-np.sin(yaw), 0, -np.cos(yaw)])
                assert np.allclose(moved_by((0, -1, 0, 0, -1, -1)), level), "left stick up: on, on the level"
                assert np.allclose(moved_by((1, 0, 0, 0, -1, -1)), a_right(yaw)), "left stick right: to the right"
                assert np.allclose(moved_by((0, 0, 0, 0, -1, 1)), [0, 1, 0]), "right trigger: up"
                assert np.allclose(moved_by((0, 0, 0, 0, 1, -1)), [0, -1, 0]), "left trigger: down"
                assert np.allclose(moved_by((0, -1, 0, 0, -1, -1), rb=1), 3 * level), "right bumper: faster"

                a, b, _ = step((0, 0, 1, 0, -1, -1), yaw, pitch)
                assert np.allclose(a.eye, b.eye), "it turns where it stands"
                assert b.forward @ a.right > 0.01 and np.isclose(b.forward[1], a.forward[1]), "right stick right: looks right"
                a, b, _ = step((0, 0, 0, -1, -1, -1), yaw, pitch)
                assert np.allclose(a.eye, b.eye) and b.forward[1] > a.forward[1], "right stick up: looks up"
        a, b, _ = step((0, 0, 0, 0, -1, -1), 1.0, 0.5, start=1)
        assert np.allclose(b.forward, [0, 0, -1]), "Start: flat on again"
        step(a=1)
        assert pad.pressed["a"]
        step(a=1)
        assert not pad.pressed["a"], "once a press"
        glfw.there = False
        _, _, moved = step((1, 1, 1, 1, 1, 1))
        assert not moved and pad.joystick_id is None
        glfw.there = True
        assert step((1, 0, 0, 0, -1, -1))[2], "plugged in again"


def a_right(yaw):
    return np.array([np.cos(yaw), 0, -np.sin(yaw)])


def main():
    failed = 0
    for name, fn in [(n, f) for n, f in globals().items() if n.startswith("test_")]:
        try:
            fn()
            print(f"ok   {name[5:].replace('_', ' ')}")
        except Exception:  # noqa: BLE001
            failed += 1
            print(f"FAIL {name[5:].replace('_', ' ')}\n{traceback.format_exc()}")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()

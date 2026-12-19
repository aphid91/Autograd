"""Camera: FPS-style orientation, orbit controls, and gamepad navigation.

:class:`Camera` holds position and yaw/pitch and produces the pinhole basis the
renderer traces through. It has no dependency on the renderer, on ImGui, or on
any application state — it needs only a GLFW window for input polling, and even
that is optional if the host drives the camera itself.

Two control schemes are provided and may be mixed freely:

- :class:`OrbitController` — keyboard WASD/QE plus scroll wheel, orbiting a
  fixed center point. Good for inspecting an object.
- :class:`GamepadController` — Xbox-style twin-stick flying. Good for moving
  through a scene.
"""

from __future__ import annotations

import math

import numpy as np

try:
    import glfw
except ImportError:  # input controllers are optional
    glfw = None


class Camera:
    """A perspective camera positioned by yaw and pitch.

    Attributes:
        pos: World-space position, a mutable ``(3,)`` float array.
        yaw: Rotation about the Y axis, radians.
        pitch: Elevation, radians, clamped to just inside +/- pi/2.
        dir, right, up: Orthonormal basis, refreshed whenever the angles change.
    """

    def __init__(self, position=(0.0, 0.0, -3.0), yaw=0.0, pitch=0.0):
        self.pos = np.array(position, dtype=np.float64)
        self.yaw = float(yaw)
        self.pitch = float(pitch)
        self._update_vectors()

    def reset(self, position=(0.0, 0.0, -3.0), yaw=0.0, pitch=0.0):
        """Return the camera to a known position and orientation."""
        self.pos = np.array(position, dtype=np.float64)
        self.yaw = float(yaw)
        self.pitch = float(pitch)
        self._update_vectors()

    def _update_vectors(self):
        cp_ = math.cos(self.pitch)
        self.dir = np.array([
            cp_ * math.sin(self.yaw),
            math.sin(self.pitch),
            cp_ * math.cos(self.yaw),
        ])
        # Right stays level with the horizon: no roll.
        self.right = np.array([math.cos(self.yaw), 0.0, -math.sin(self.yaw)])
        up = np.cross(self.right, self.dir)
        self.up = up / max(np.linalg.norm(up), 1e-12)

    # -- movement -------------------------------------------------------

    def rotate(self, delta_yaw, delta_pitch):
        """Turn the camera, clamping pitch short of straight up or down."""
        self.yaw += delta_yaw
        limit = math.pi / 2 - 0.01
        self.pitch = float(np.clip(self.pitch + delta_pitch, -limit, limit))
        self._update_vectors()

    def move_xz(self, forward, right):
        """Move along the ground plane, relative to where the camera faces."""
        flat = np.array([self.dir[0], 0.0, self.dir[2]])
        length = np.linalg.norm(flat)
        flat = flat / length if length > 1e-3 else np.array([0.0, 0.0, 1.0])
        self.pos += flat * forward + self.right * right

    def move_y(self, amount):
        """Move straight up or down."""
        self.pos[1] += amount

    def look_at(self, target, distance=None):
        """Aim at a point, optionally repositioning to a given distance from it."""
        target = np.asarray(target, dtype=np.float64)
        if distance is not None:
            offset = self.pos - target
            length = np.linalg.norm(offset)
            offset = (offset / length if length > 1e-9
                      else np.array([0.0, 0.0, -1.0]))
            self.pos = target + offset * distance

        d = target - self.pos
        length = np.linalg.norm(d)
        if length < 1e-9:
            return
        d = d / length
        self.pitch = math.asin(float(np.clip(d[1], -1.0, 1.0)))
        self.yaw = math.atan2(float(d[0]), float(d[2]))
        self._update_vectors()

    # -- renderer interface ---------------------------------------------

    def basis(self, aspect, fov_deg):
        """Return the pinhole basis ``(eye, U, V, W)`` the raygen program uses.

        ``W`` is the unit forward direction; ``U`` and ``V`` span the image
        plane at unit distance, pre-scaled so that a normalized screen
        coordinate in [-1, 1] maps directly onto the frustum.
        """
        eye = self.pos.astype(np.float32)
        W = self.dir.astype(np.float32)

        U = np.cross(W, self.up)
        U = U / max(np.linalg.norm(U), 1e-8)
        V = np.cross(U, W)
        V = V / max(np.linalg.norm(V), 1e-8)

        half_height = math.tan(0.5 * math.radians(fov_deg))
        return (eye,
                (U * half_height * aspect).astype(np.float32),
                (V * half_height).astype(np.float32),
                W)

    def lens_basis(self):
        """Return ``(right, up)`` normalized, for thin-lens aperture sampling."""
        right = np.cross(self.dir, self.up)
        right = right / max(np.linalg.norm(right), 1e-8)
        up = np.cross(right, self.dir)
        up = up / max(np.linalg.norm(up), 1e-8)
        return right.astype(np.float32), up.astype(np.float32)

    def state(self):
        """Return a hashable snapshot, for detecting movement between frames."""
        return (tuple(self.pos), self.yaw, self.pitch)


class OrbitController:
    """Keyboard + scroll orbit controls around a fixed center.

    WASD swings the camera around ``center`` (A/D yaw, W/S elevation), Q/E and
    the scroll wheel change the distance. The camera always faces the center.

    Args:
        center: Point to orbit.
        distance: Initial distance from the center.
        rotate_speed: Radians per second at full deflection.
        zoom_speed: Fractional distance change per second.
        min_distance, max_distance: Zoom limits.
    """

    def __init__(self, center=(0.0, 0.0, 0.0), distance=5.0,
                 rotate_speed=2.0, zoom_speed=2.6,
                 min_distance=0.1, max_distance=1000.0):
        self.center = np.array(center, dtype=np.float64)
        self.distance = float(distance)
        self.rotate_speed = float(rotate_speed)
        self.zoom_speed = float(zoom_speed)
        self.min_distance = float(min_distance)
        self.max_distance = float(max_distance)
        self.angle = 0.0
        self.pitch = 0.0

    def sync_from_camera(self, camera):
        """Adopt the camera's current position as the orbit state.

        Call after moving ``center`` (or after driving the camera by other
        means) so control does not jump on the next input.
        """
        offset = camera.pos - self.center
        self.distance = max(float(np.linalg.norm(offset)), self.min_distance)
        dist_xz = math.hypot(offset[0], offset[2])
        self.angle = math.atan2(offset[0], -offset[2])
        self.pitch = (math.atan2(offset[1], dist_xz)
                      if dist_xz > 1e-6 else 0.0)

    def apply(self, camera):
        """Place the camera on the orbit sphere and aim it at the center."""
        cos_p = math.cos(self.pitch)
        camera.pos[0] = self.center[0] + self.distance * math.sin(self.angle) * cos_p
        camera.pos[1] = self.center[1] + self.distance * math.sin(self.pitch)
        camera.pos[2] = self.center[2] - self.distance * math.cos(self.angle) * cos_p
        # Position offset and look direction are opposite, hence the negation.
        camera.yaw = -self.angle
        camera.pitch = -self.pitch
        camera._update_vectors()

    def update(self, camera, window, dt, scroll_delta=0.0):
        """Poll the keyboard and apply one frame of orbit motion.

        Args:
            camera: The :class:`Camera` to drive.
            window: GLFW window handle to read keys from.
            dt: Frame time in seconds.
            scroll_delta: Accumulated scroll wheel movement this frame.

        Returns:
            True if the camera moved, so the caller can reset accumulation.
        """
        if glfw is None:
            return False

        rotate = self.rotate_speed * dt
        zoom = self.zoom_speed * dt
        moved = False

        def held(key):
            return glfw.get_key(window, key) == glfw.PRESS

        if held(glfw.KEY_A):
            self.angle -= rotate
            moved = True
        if held(glfw.KEY_D):
            self.angle += rotate
            moved = True
        if held(glfw.KEY_W):
            self.pitch += rotate
            moved = True
        if held(glfw.KEY_S):
            self.pitch -= rotate
            moved = True
        if held(glfw.KEY_E):
            self.distance *= (1.0 - zoom)
            moved = True
        if held(glfw.KEY_Q):
            self.distance *= (1.0 + zoom)
            moved = True

        if scroll_delta != 0.0:
            factor = float(np.clip(1.0 - scroll_delta * 0.1, 0.5, 2.0))
            self.distance *= factor
            moved = True

        limit = math.pi / 2 - 0.01
        self.pitch = float(np.clip(self.pitch, -limit, limit))
        self.distance = float(
            np.clip(self.distance, self.min_distance, self.max_distance))

        if moved:
            self.apply(camera)
        return moved


# Xbox-style gamepad mappings.
_AXIS_LEFT_X, _AXIS_LEFT_Y = 0, 1
_AXIS_RIGHT_X, _AXIS_RIGHT_Y = 2, 3
_AXIS_LT, _AXIS_RT = 4, 5
_BUTTON_A, _BUTTON_B, _BUTTON_X, _BUTTON_Y = 0, 1, 2, 3
_BUTTON_LB, _BUTTON_RB = 4, 5
_BUTTON_SELECT, _BUTTON_START = 6, 7


def find_gamepad():
    """Return the id of the first connected joystick, or None."""
    if glfw is None:
        return None
    for jid in range(glfw.JOYSTICK_1, glfw.JOYSTICK_LAST + 1):
        if glfw.joystick_present(jid):
            name = glfw.get_joystick_name(jid)
            if name:
                if isinstance(name, bytes):
                    name = name.decode()
                print(f"Gamepad {jid}: {name}")
            return jid
    return None


class GamepadController:
    """Twin-stick flying camera: left stick moves, right stick looks.

    Triggers move vertically, the right bumper is a speed boost, and Start
    resets the camera. Reconnects automatically if the pad is unplugged.

    Button presses are exposed as one-frame edges in :attr:`pressed` (keyed
    ``"a"``, ``"b"``, ``"x"``, ``"y"``, ``"select"``, ``"start"``), so the host
    can bind them without polling GLFW itself.
    """

    def __init__(self, move_speed=2.0, rotate_speed=2.0,
                 fast_multiplier=3.0, deadzone=0.15):
        self.move_speed = float(move_speed)
        self.rotate_speed = float(rotate_speed)
        self.fast_multiplier = float(fast_multiplier)
        self.deadzone = float(deadzone)
        self.joystick_id = find_gamepad()
        self.pressed = {}
        self._prev_buttons = []

    def _filter(self, value):
        """Apply the deadzone and rescale the remainder to full range."""
        if abs(value) < self.deadzone:
            return 0.0
        sign = 1.0 if value > 0 else -1.0
        return sign * (abs(value) - self.deadzone) / (1.0 - self.deadzone)

    def update(self, camera, dt):
        """Poll the gamepad and apply one frame of motion.

        Returns:
            True if the camera moved.
        """
        if glfw is None:
            return False

        jid = self.joystick_id
        if jid is None or not glfw.joystick_present(jid):
            jid = self.joystick_id = find_gamepad()
            if jid is None:
                return False

        axes_raw = glfw.get_joystick_axes(jid)
        buttons_raw = glfw.get_joystick_buttons(jid)
        if axes_raw is None or buttons_raw is None:
            return False

        axes_ptr, axes_count = axes_raw
        buttons_ptr, buttons_count = buttons_raw
        if axes_count == 0 or buttons_count == 0:
            return False

        axes = [axes_ptr[i] for i in range(axes_count)] + [0.0] * 6
        buttons = [buttons_ptr[i] for i in range(buttons_count)] + [0] * 16

        # Edge-detect the face buttons for the host to consume.
        prev = self._prev_buttons
        for name, idx in (("a", _BUTTON_A), ("b", _BUTTON_B),
                          ("x", _BUTTON_X), ("y", _BUTTON_Y),
                          ("select", _BUTTON_SELECT), ("start", _BUTTON_START)):
            self.pressed[name] = bool(
                len(prev) > idx and buttons[idx] and not prev[idx])
        self._prev_buttons = list(buttons)

        if self.pressed["start"]:
            camera.reset()
            return True

        boost = self.fast_multiplier if buttons[_BUTTON_RB] else 1.0
        moved = False

        lx = self._filter(axes[_AXIS_LEFT_X])
        ly = self._filter(axes[_AXIS_LEFT_Y])
        if lx or ly:
            speed = self.move_speed * boost * dt
            camera.move_xz(-ly * speed, lx * speed)  # stick Y is inverted
            moved = True

        rx = self._filter(axes[_AXIS_RIGHT_X])
        ry = self._filter(axes[_AXIS_RIGHT_Y])
        if rx or ry:
            speed = self.rotate_speed * dt
            camera.rotate(rx * speed, -ry * speed)
            moved = True

        # Triggers rest at -1 when released; remap to 0..1.
        lift = ((axes[_AXIS_RT] + 1.0) - (axes[_AXIS_LT] + 1.0)) * 0.5
        if abs(lift) > 0.01:
            camera.move_y(lift * self.move_speed * boost * dt)
            moved = True

        return moved

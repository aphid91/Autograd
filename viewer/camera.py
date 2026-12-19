"""The orbit camera (web/graph3d/camera.js): unturned, it looks straight down
at the board, the board's y up."""

import math
from dataclasses import dataclass

import numpy as np

from .look import Lens


@dataclass
class View:
    eye: np.ndarray
    right: np.ndarray
    up: np.ndarray
    forward: np.ndarray
    view_proj: np.ndarray     # row-major, GL's clip space
    distance: float
    fov: float


class Orbit:
    def __init__(self, lens=None):
        self.lens = lens or Lens()
        self.target = np.zeros(3)
        self.yaw = self.pitch = 0.0
        self.distance = 50.0
        self.home = (80, 50), 1.6         # frame_board()'s last

    @property
    def fov(self):
        return self.lens.fov

    def view(self, aspect):
        cp, sp = math.cos(self.pitch), math.sin(self.pitch)
        back = np.array([math.sin(self.yaw) * cp, sp, math.cos(self.yaw) * cp])
        eye, forward = self.target + back * self.distance, -back
        right = np.array([math.cos(self.yaw), 0.0, -math.sin(self.yaw)])
        up = np.cross(right, forward)
        look = np.eye(4)
        look[:3, :3] = right, up, back
        look[:3, 3] = -look[:3, :3] @ eye
        near, far = max(0.05, self.distance * 0.002), self.distance * 20 + 2000
        f = 1 / math.tan(self.fov / 2)
        proj = np.zeros((4, 4))
        proj[0, 0], proj[1, 1] = f / aspect, f
        proj[2, 2], proj[2, 3], proj[3, 2] = (far + near) / (near - far), 2 * far * near / (near - far), -1
        return View(eye, right, up, forward, proj @ look, self.distance, self.fov)

    def turn(self, dx, dy):
        self.yaw -= dx * 0.006
        self.pitch = max(-1.55, min(1.55, self.pitch + dy * 0.006))

    def pan(self, dx, dy, height):
        """By pixels, of a window `height` tall: what is under the cursor, at
        the target's distance, stays under it."""
        v = self.view(1)
        k = self.distance * 2 * math.tan(self.fov / 2) / max(1, height)
        self.target = self.target + (-dx * v.right + dy * v.up) * k

    def zoom(self, steps):
        self.distance = max(1.0, self.distance * math.exp(-0.15 * steps))

    # What optix_curves' GamepadController asks of a camera, to fly it. The
    # target stays as far ahead as it was.

    def rotate(self, right, up):
        """Turn on the spot, by radians."""
        eye = self.view(1).eye
        self.yaw -= right
        self.pitch = max(-1.55, min(1.55, self.pitch - up))
        self.target = eye + self.view(1).forward * self.distance

    def move_xz(self, forward, right):
        """Along the level, whichever way it looks."""
        s, c = math.sin(self.yaw), math.cos(self.yaw)
        self.target = self.target + np.array([right * c - forward * s, 0.0, -right * s - forward * c])

    def move_y(self, up):
        self.target = self.target + np.array([0.0, up, 0.0])

    def reset(self):
        self.frame_board(*self.home)

    def frame_board(self, extent, aspect):
        """Flat on, the whole board in view."""
        self.home = extent, aspect
        self.target = np.zeros(3)
        self.yaw = self.pitch = 0.0
        self.distance = max(extent[0] / aspect, extent[1], 8) * 0.6 / math.tan(self.fov / 2)

    def frame_points(self, points, aspect):
        """Everything in view, from the angle it has."""
        if len(points):
            lo, hi = points.min(0), points.max(0)
            self.target = (lo + hi) / 2
            self.distance = max(4.0, float(np.linalg.norm(hi - lo)) / 2) / math.tan(self.fov / 2) / min(1, aspect)

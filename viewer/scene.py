"""One board in 3D: its tick, its physics, and what they look like. No window
and no input, so a test or a video can drive it too."""

import time

import numpy as np

from .bundle import Bundle
from .carry import carry
from .geometry import Geometry
from .graph import DIRECT, RUN, SRC, Graph
from .physics import Physics
from .sim import NativeSim

TICK_BUDGET = 0.008           # seconds a frame may spend ticking
SAME_BOARD = 0.25             # the share of machines that must match to keep a tangle
GREY, AMBER = np.array([0.42, 0.44, 0.48], "f4"), np.array([0.95, 0.78, 0.38], "f4")


class Scene:
    def __init__(self, ctx, data, previous=None):
        """`data`: a bundle. `previous`: the Scene it replaces, whose tangle
        it takes over where the two boards agree."""
        self.ctx = ctx
        bundle = Bundle(data)
        self.name = bundle.header["name"]
        self.sim = NativeSim(bundle)
        self.graph = Graph(bundle)
        self.phys = Physics(self.graph)
        self.kept = 0.0                   # how much of the last tangle stayed
        self.playing = False
        self.rate = 30.0                  # ticks a second
        self.due = 0.0                    # ticks owed
        self.tps = 0.0
        self.noodle_r, self.token_r, self.show_ports = 0.2, 0.3, True
        if previous is not None:
            self.phys.p.update(previous.phys.p)
            for k in ("playing", "rate", "noodle_r", "token_r", "show_ports"):
                setattr(self, k, getattr(previous, k))
            held = carry(previous.graph, *previous.phys.read(), self.graph)
            # Two boards with nothing to do with each other can still have a
            # machine or two in the same place.
            if held and held[3] >= SAME_BOARD:
                beads, gates, turns, self.kept = held
                self.phys.set_layout(beads, gates, turns)
        self.geometry = Geometry(ctx, self.graph, self.phys)
        self.shown = None

    def release(self):
        self.geometry.release()

    def reset(self):
        self.sim.reset()
        self.due = 0.0

    def tick(self, dt):
        """The ticks `dt` seconds owe, or as many as the budget allows."""
        if not self.playing:
            self.tps = 0.0
            return
        self.due += dt * self.rate
        n, start, done, chunk = int(self.due), time.perf_counter(), 0, 64
        self.due -= n
        while done < n:
            k = min(n - done, chunk)
            self.sim.run(k)
            done += k
            spent = time.perf_counter() - start
            if spent > TICK_BUDGET:
                self.due = 0.0            # too fast for it: as fast as it goes
                break
            # Ever bigger calls while there is time left for them.
            chunk = max(64, min(1 << 20, int(done * 0.5 * (TICK_BUDGET - spent) / max(spent, 1e-7)) + 1))
        self.tps = done / dt if dt > 0 else 0.0

    def colours(self, at):
        """The 3D view's own look: gates in their type's colour, brighter as
        they fire; noodles grey, amber as something enters or leaves."""
        sim, g = self.sim, self.graph
        fade = max(15.0, self.rate * 0.4)

        def heat(last):
            return np.clip(1 - (at - last) / fade, 0, 1).astype("f4")
        fired = heat(sim.fired_at())
        gates = np.zeros((max(1, g.n_gates), 4), "f4")
        gates[:g.n_gates, :3] = np.minimum(1, g.gate_colour * (0.75 + 0.6 * fired[:, None]) + 0.12 * fired[:, None])
        chains = np.zeros((max(1, len(g.chains)), 4), "f4")
        if len(g.chains):
            run, direct = g.chains[:, RUN], g.chains[:, DIRECT] == 1
            hot = np.zeros(len(run), "f4")
            hot[~direct] = heat(np.maximum(sim.lastPush, sim.lastPop))[run[~direct]]
            hot[direct] = fired[g.port_gate[g.chains[direct, SRC]]]
            chains[:, :3] = GREY + (AMBER - GREY) * hot[:, None]
        return gates, chains

    def advance(self, dt, physics=True):
        """One frame: ticks, physics, and the buffers to draw."""
        self.tick(dt)
        if physics:
            self.phys.p["noodleR"] = self.noodle_r
            self.phys.advance(dt)
        # Left alone when nothing moved, so the path tracer can tell.
        look = (self.sim.tick, self.due, self.playing, self.phys.layouts, self.noodle_r, self.token_r, self.show_ports)
        if physics or look != self.shown:
            self.update()
            self.shown = look

    def update(self):
        alpha = self.due if self.playing else 0.0
        run, place, value = self.sim.tokens(alpha)
        tokens = np.zeros((len(run), 4), "f4")
        if len(run):
            tokens[:, 0], tokens[:, 1], tokens[:, 2] = self.graph.run_chain[run], place, value
        self.geometry.update(*self.colours(self.sim.tick + alpha), tokens, self.noodle_r, self.token_r, self.show_ports)

    def points(self):
        """Where everything is, for framing the camera."""
        beads, gates = self.phys.read()
        return np.concatenate([beads[self.graph.bead_live, :3], gates[:, :3]])

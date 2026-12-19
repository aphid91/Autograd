"""One board in 3D: its tick, its physics, and what they look like. No window
and no input, so a test or a video can drive it too."""

import time

import cupy as cp
import numpy as np

from .bundle import Bundle
from .carry import carry
from .geometry import Geometry
from .graph import Graph
from .look import Look
from .physics import Physics
from .rewrite import Rewrites
from .sim import NativeSim
from .status import Status

TICK_BUDGET = 0.008           # seconds a frame may spend ticking
SAME_BOARD = 0.25             # the share of machines that must match to keep a tangle


class Scene:
    def __init__(self, ctx, data, previous=None, look=None):
        """`data`: a bundle. `previous`: the Scene it replaces, whose tangle
        it takes over where the two boards agree. `look`: its settings, read
        every frame, if not `previous`'s."""
        self.ctx = ctx
        self.look = look or (previous.look if previous else Look())
        bundle = Bundle(data)
        self.name = bundle.header["name"]
        self.graph = Graph(bundle)
        self.sim = NativeSim(bundle, self.graph.run_caps())
        self.phys = Physics(self.graph, p=self.look.physics)
        self.status = Status(self.graph, self.sim, bundle.header, self.look)
        self.kept = 0.0                   # how much of the last tangle stayed
        self.playing = False
        self.due = 0.0                    # ticks owed
        self.tps = 0.0
        if previous is not None:
            self.playing = previous.playing
            held = carry(previous.graph, *previous.phys.read(), self.graph)
            # Two boards with nothing to do with each other can still have a
            # machine or two in the same place.
            if held and held[3] >= SAME_BOARD:
                beads, gates, turns, self.kept = held
                self.phys.set_layout(beads, gates, turns)
        self.geometry = Geometry(ctx, self.graph, self.phys)
        self.begin()

    def begin(self):
        self.rewrites = Rewrites(self.graph, self.sim, self.phys, self.geometry, self.look)
        self.shown = self.weights = None

    @property
    def rate(self):
        """Ticks a second."""
        return self.look.session.rate

    @rate.setter
    def rate(self, rate):
        self.look.session.rate = rate

    def release(self):
        self.geometry.release()

    def reset(self):
        """Back to tick 0, the tangle staying as it is; but noodles that were
        rewritten have the board's own lengths again."""
        self.sim.reset()
        self.due = 0.0
        if self.graph.revision or self.rewrites.under_way:
            fresh = Graph(self.sim.bundle)
            beads, gates, turns, _ = carry(self.graph, *self.phys.read(), fresh)
            vars(self.graph).update(vars(fresh))
            self.phys.rebuild()
            self.phys.set_layout(beads, gates, turns)
            self.geometry.relinked()
        self.begin()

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

    def advance(self, dt, physics=True):
        """One frame: ticks, physics, and the buffers to draw."""
        before = self.sim.tick
        self.tick(dt)
        if dt > 0:
            self.rewrites.before(dt, self.sim.tick != before, self.playing, physics)
        if physics:
            self.phys.p["noodleR"] = self.look.materials.noodle_r
            self.phys.advance(dt)
            self.rewrites.after()
        self.phys.splice()                # if no step was due to
        # Left alone when nothing moved, so the path tracer can tell.
        m = self.look.materials
        look = (self.sim.tick, self.due, self.playing, self.phys.layouts, self.status.key(), self.rate, self.look.session.own,
                self.look.lighting.glow, m.noodle_r, m.token_r, m.show_ports, self.phys.p["gateScale"],
                self.graph.revision, self.look.rewriting.show, float(np.abs(self.rewrites.flash).sum()))
        if physics or look != self.shown:
            self.update()
            self.shown = look

    def update(self):
        alpha = self.due if self.playing else 0.0
        run, place, value = self.sim.tokens(alpha)
        tokens = np.zeros((len(run), 4), "f4")
        if len(run):
            tokens[:, 0], tokens[:, 1], tokens[:, 2] = self.graph.run_chain[run], place, value
        now, m = (self.sim.tick + alpha, self.rate, self.look.session.own), self.look.materials
        glows = self.status.glows(*now) if self.look.lighting.glow else (None, None)
        gates, chains = self.status.fill(*now)
        self.rewrites.tint(chains, glows[1], self.playing)
        self.geometry.update(gates, chains, tokens, m.noodle_r, m.token_r, m.show_ports, *glows)

    def layer_middles(self):
        """(layers, 3): the middle of everything on each layer, a machine
        counting for its cells; NaN for a layer with nothing on it."""
        g, st = self.graph, self.status
        if self.weights is None or self.weights[3] != g.revision:
            bead = st.chain_layer[g.bead_chain] if g.n_beads else np.zeros(0, int)
            layer = np.concatenate([st.gate_layer, bead])
            weight = np.concatenate([g.gate_wh.prod(1), g.bead_live.astype("f4")])
            self.weights = cp.asarray(layer), cp.asarray(weight), np.bincount(layer, weight, len(st.layers)), g.revision
        layer, weight, total, _ = self.weights
        at = cp.concatenate([self.phys.gs[:2 * g.n_gates:2, :3], self.phys.pos[:g.n_beads, :3]])
        sums = cp.stack([cp.bincount(layer, weight * at[:, k], len(total)) for k in range(3)], 1).get()
        with np.errstate(invalid="ignore", divide="ignore"):
            return sums / total[:, None]

    def points(self):
        """Where everything is, for framing the camera."""
        beads, gates = self.phys.read()
        return np.concatenate([beads[self.graph.bead_live, :3], gates[:, :3]])

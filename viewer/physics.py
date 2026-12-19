"""Graph3D's spring physics on CUDA (cuda/physics.cu): a position-based
solver for chains of beads and rigid gates. The Python half of
web/graph3d/physics.js's Physics class.

Steps are a fixed length, 1 / (60 * substeps) seconds, whatever the frame
rate: a position solver's stiffness depends on its step. advance() runs the
whole steps that some real time owes; substep() is for a caller with a clock
of its own, such as a video.
"""

import math
from pathlib import Path

import cupy as cp
import numpy as np

from .graph import BEAD_START, CAP, DST, N, SRC
from .look import PHYSICS

HERE = Path(__file__).resolve().parent / "cuda"
NOODLE_TO_BEAD = 1.75         # a bead's collision radius over its drawn one
SPHERE_R = 0.45               # a gate's collision sphere per cell
GATE_MASS_PER_CELL = 4
SLOTS = 8                     # places in a bucket of the contact hash
MAX_SPEED = 60
BLOCK = 128                   # threads a block

PARAMS = np.dtype([(n, t) for t, names in [
    ("f4", "dt decay kick centre bend align beadR sphereR"),
    ("u4", "nBeads nGates nSpheres hashMask portBase sphereBase slots seed collide"),
    ("f4", "maxSpeed gateScale restScale relax cellSize"), ("u4", "spare0 spare1"),
    ("f4", "repel repelCell"), ("u4", "gHashMask spare2"),
    ("f4", "now easeTau sizeExp"), ("u4", "spare3")] for n in names.split()])


def module(name):
    """A compiled CUDA source from viewer/cuda (cupy keeps the binaries)."""
    return cp.RawModule(code=(HERE / "common.h").read_text() + (HERE / name).read_text(),
                        options=("-std=c++17",))


def launch(kernel, n, *args):
    if n > 0:
        kernel(((n + BLOCK - 1) // BLOCK,), (BLOCK,), args)


def power_of_two(at_least, lo, hi):
    n = lo
    while n < at_least and n < hi:
        n *= 2
    return n


class Physics:
    def __init__(self, graph, slots=SLOTS, p=None):
        self.graph = g = graph
        self.slots = slots
        self.time = 0.0             # seconds simulated
        self.p = dict(PHYSICS) if p is None else p      # look.py's
        self.nB, self.nG, self.nS, self.nP = g.n_beads, g.n_gates, len(g.sphere_gate), g.n_ports
        self.H = power_of_two(2 * (self.nB + self.nS), 4096, 1 << 20)
        self.GH = power_of_two(4 * self.nG, 1024, 1 << 18)
        self.port_base = self.nG * 2
        self.sphere_base = self.port_base + self.nP * 3
        mod = module("physics.cu")
        self.k = {n: mod.get_function(n) for n in (
            "predict_beads", "predict_gates", "hash_insert", "solve_beads", "solve_spheres", "solve_gates",
            "velocity_beads", "velocity_gates", "spacing_count", "spacing_scatter", "spacing_force", "spacing_apply",
            "splice", "splice_link", "tension")}

        self.stat = cp.asarray(self.build_stat())
        self.runs, self.run_of = cp.asarray(self.build_runs()), np.full(max(1, len(g.chains)), -1)
        self.run_of[g.run_chain] = np.arange(len(g.run_chain))
        self.stretch = cp.zeros(len(self.runs), "f4")
        self.stretch_read = np.frombuffer(cp.cuda.alloc_pinned_memory(self.stretch.nbytes), "f4", len(self.stretch))
        self.reading = None               # (when, the copy's event), on its way back
        self.rebuild()

        def f4(n):
            return cp.zeros((max(1, n), 4), "f4")
        self.pos, self.pos1, self.prev, self.vel = (f4(self.nB) for _ in range(4))
        self.gs, self.gs1, self.gprev, self.gvel = (f4(self.nG * 2) for _ in range(4))
        self.push = f4(self.nS * 2)
        self.grid = cp.zeros(self.H * (1 + slots), "u4")
        self.gcounts = cp.zeros(self.GH, "u4")
        self.gkeys = cp.zeros((max(1, self.nG), 2), "u4")
        self.gsorted, self.accel = f4(self.nG), f4(self.nG)
        self.owed = 0.0
        self.frame = 0
        self.space_tick = 0
        self.layouts = 0                  # times it has been put somewhere
        self.layout_board()

    # --- the tables (physics.js buildStat(), buildInfo(), restData) ------------

    def build_stat(self):
        g = self.graph
        stat = np.zeros((self.sphere_base + self.nS + 1, 4), "f4")
        ints = stat.view("i4")
        w, h = g.gate_wh.astype("f8").T
        mass = GATE_MASS_PER_CELL * w * h
        gates, rows = stat[:self.port_base].reshape(-1, 8), ints[:self.port_base].reshape(-1, 8)
        gates[:, 0], gates[:, 1], gates[:, 2] = w / 2, h / 2, 1
        gates[:, 3] = 12 / (mass * (w * w + h * h + 1))
        rows[:, 4:6] = g.gate_ports
        rows[:, 6], rows[:, 7] = g.sphere_start, w * h
        self.inv_mass = (1 / mass).astype("f4")
        ports = stat[self.port_base:self.sphere_base].reshape(-1, 12)
        rows = ints[self.port_base:self.sphere_base].reshape(-1, 12)
        ports[:, :2], rows[:, 3] = g.port_at, g.port_gate
        ports[:, 4:6], rows[:, 7] = g.port_normal, g.port_link
        ports[:, 8], ports[:, 9] = g.port_rest, g.port_out
        stat[self.sphere_base:-1, :2] = g.sphere_xy
        ints[self.sphere_base:-1, 3] = g.sphere_gate
        return stat

    def build_info(self):
        g = self.graph
        out = np.stack([g.bead_prev, g.bead_next, np.where(g.bead_live, g.bead_chain, -1), g.bead_index], 1)
        return out.astype("i4") if len(out) else np.zeros((1, 4), "i4")

    def build_rest(self):
        """Per bead, per link end: (target, from, t0, t1), none of them easing."""
        g = self.graph
        out = np.zeros((max(1, self.nB), 2, 4), "f4")
        for side, link in enumerate((g.bead_prev, g.bead_next)):
            to_port = link <= -2
            rest = g.bead_rest[:, side].copy()
            rest[to_port] = g.port_rest[-2 - link[to_port]]
            out[:self.nB, side, 0] = out[:self.nB, side, 1] = rest
        return out

    def build_runs(self):
        g = self.graph
        runs = np.ascontiguousarray(g.chains[g.run_chain][:, [BEAD_START, N, SRC, DST]], "i4")
        return runs if len(runs) else np.zeros((1, 4), "i4")

    def rebuild(self):
        """The links and their rests, as the graph has them."""
        g = self.graph
        self.info = cp.asarray(self.build_info())
        self.runs[:] = cp.asarray(self.build_runs())
        if self.nP:
            self.port_links(np.arange(self.nP))
        # What each link is easing to, kept here too: where a splice on the
        # GPU began from is the GPU's to know, and NaN here.
        self.rest_host = self.build_rest()
        self.rest = cp.asarray(self.rest_host)
        self.ramps = {}                   # rows of `rest` to write
        self.splices = []                 # records for the splice kernels
        self.reading = None

    # --- rewriting (rewrite.py): noodles longer and shorter ----------------------------

    def port_links(self, ports):
        self.stat.view("i4")[cp.asarray(self.port_base + ports * 3 + 1), 3] = cp.asarray(self.graph.port_link[ports])

    def ramp(self, bead, target):
        """Ease the link from a bead to its next from its rest now to
        `target`, over restEase seconds."""
        to, start, t0, t1 = self.rest_host[bead, 1].tolist()
        if self.time < t1 and not math.isnan(start):
            x = min(1.0, max(0.0, (self.time - t0) / (t1 - t0)))
            to = start + (to - start) * x * x * (3 - 2 * x)
        row = np.array([target, to, self.time, self.time + max(0.0, self.p["restEase"])], "f4")
        after = int(self.graph.bead_next[bead])
        for b, side in ((bead, 1), (after, 0)):
            if b >= 0:
                self.rest_host[b, side] = self.ramps[b, side] = row

    def relinked(self, chains, splices):
        """After the graph changed these chains: their links, and records for
        the splice kernels, which run before the next step."""
        g, c = self.graph, self.graph.chains[chains]
        beads = np.concatenate([np.arange(s, s + n) for s, n in c[:, [BEAD_START, CAP]].tolist()])
        info = np.stack([g.bead_prev[beads], g.bead_next[beads], np.where(g.bead_live[beads], g.bead_chain[beads], -1), g.bead_index[beads]], 1)
        self.info[cp.asarray(beads)] = cp.asarray(info.astype("i4"))
        self.port_links(np.unique(c[:, [SRC, DST]]))
        runs = self.run_of[chains]
        self.runs[cp.asarray(runs)] = cp.asarray(np.ascontiguousarray(c[:, [BEAD_START, N, SRC, DST]], "i4"))
        if self.ramps:
            at = np.array(list(self.ramps))
            self.rest[cp.asarray(at[:, 0]), cp.asarray(at[:, 1])] = cp.asarray(np.stack(list(self.ramps.values())))
            self.ramps = {}
        ends = {a: float(self.rest_host[a, 1, 0]) for _, a, _, how in splices if how >= 0}
        t0, t1 = self.time, self.time + max(0.0, self.p["restEase"])
        for i, a, _, how in splices:
            if how < 0:
                self.rest_host[a, 1] = self.rest_host[i, 1, 0], np.nan, t0, t1
                continue
            j, n = how & 0xffff, how >> 16
            self.rest_host[i, 0] = 1, np.nan, t0, t1
            self.rest_host[i, 1] = ends[a] if j == n - 1 else 1, np.nan, t0, t1
            if j == 0:
                self.rest_host[a, 1] = 1, np.nan, t0, t1
        self.splices += splices

    def splice(self, P=None):
        """Put new beads in place and join what a gone one joined, against the
        positions as they stand. substep() does, if there are any."""
        if not self.splices:
            return
        n = len(self.splices)
        rec = cp.asarray(np.array(self.splices, "i4"))
        self.splices = []
        launch(self.k["splice"], n, self.params() if P is None else P, rec, np.uint32(n), self.pos, self.pos1, self.prev, self.vel,
               self.gs, self.stat, self.rest)
        launch(self.k["splice_link"], n, rec, np.uint32(n), self.rest)

    def read_tension(self, at):
        """Start reading every run's stretch, with nothing waiting for it:
        tension_read() has it a frame or so later. False if one is still on
        its way."""
        if self.reading is not None:
            return False
        n = len(self.graph.run_chain)
        launch(self.k["tension"], n, self.params(), self.runs, np.uint32(n), self.pos, self.gs, self.stat, self.rest, self.stretch)
        stream = cp.cuda.get_current_stream()
        self.stretch.get(stream=stream, out=self.stretch_read, blocking=False)
        self.reading = at, stream.record()
        return True

    def tension_read(self, wait=False):
        """(the stretch of every run, when it was read), or None."""
        if self.reading is None:
            return None
        at, event = self.reading
        if wait:
            event.synchronize()
        elif not event.done:
            return None
        self.reading = None
        return self.stretch_read[:len(self.graph.run_chain)].copy(), at

    # --- positions ----------------------------------------------------------------

    def set_layout(self, beads, gates, turns=None):
        self.layouts += 1
        """Beads (nB, 3) and gates (nG, 3), at rest; gates turned by the
        quaternions `turns` (nG, 4), or not at all."""
        pos = np.zeros((max(1, self.nB), 4), "f4")
        pos[:self.nB, :3], pos[:self.nB, 3] = beads, 1
        gs = np.zeros((max(1, self.nG), 2, 4), "f4")
        gs[:self.nG, 0, :3], gs[:self.nG, 0, 3] = gates, self.inv_mass
        gs[:, 1, 3] = 1
        if turns is not None:
            gs[:self.nG, 1] = turns
        for a in (self.pos, self.pos1, self.prev):
            a[:] = cp.asarray(pos)
        for a in (self.gs, self.gs1, self.gprev):
            a[:] = cp.asarray(gs.reshape(-1, 4))
        self.vel[:] = 0
        self.gvel[:] = 0

    def layout_board(self):
        """As the board lies: flat, with tunnels dipping below it."""
        g = self.graph
        self.set_layout(g.bead_xyz, np.c_[g.gate_xy, np.zeros(self.nG)])

    def read(self):
        """Beads (nB, 4) and gates (nG, 8: position, inverse mass, turn)."""
        return self.pos[:self.nB].get(), self.gs[:self.nG * 2].get().reshape(-1, 8)

    # --- stepping -------------------------------------------------------------------

    @property
    def step_seconds(self):
        return 1 / (60 * max(1, int(self.p["substeps"])))

    def advance(self, seconds):
        """Run the steps `seconds` of real time owes, at most two frames'
        worth: a machine that cannot keep up runs slower, not in bigger steps."""
        h = self.step_seconds
        self.owed = min(self.owed + max(0.0, seconds), 2 / 60)
        n = int(self.owed / h + 1e-6)
        self.owed -= n * h
        if n and self.p["speed"] > 0:
            self.substep(n)
        return n

    def params(self):
        p, h = self.p, self.step_seconds
        dt = h * p["speed"]
        bead_r, sphere_r = p["noodleR"] * NOODLE_TO_BEAD, SPHERE_R * p["gateScale"]
        values = dict(
            dt=dt, decay=math.exp(-p["damping"] * dt),
            kick=math.sqrt(max(0.0, 2 * p["damping"] * p["temperature"] * dt)),
            centre=p["centre"], bend=p["bend"], align=p["align"], beadR=bead_r, sphereR=sphere_r,
            nBeads=self.nB, nGates=self.nG, nSpheres=self.nS, hashMask=self.H - 1,
            portBase=self.port_base, sphereBase=self.sphere_base, slots=self.slots,
            seed=(self.frame * 2654435761) & 0xffffffff, collide=bool(p["collide"]),
            maxSpeed=MAX_SPEED, gateScale=p["gateScale"], restScale=p["restScale"], relax=p["relax"],
            # A cell spans the widest contact, or the 27 searched miss it.
            cellSize=max(1.0, 2 * bead_r, bead_r + sphere_r, 2 * sphere_r),
            repel=p["repel"], repelCell=max(0.5, p["repelRange"] * p["gateScale"]), gHashMask=self.GH - 1,
            now=self.time, easeTau=p["restEase"], sizeExp=p["sizeExp"])
        out = np.zeros(1, PARAMS)
        for name, v in values.items():
            out[name] = v
        return out[0]

    def substep(self, n=1):
        """Run `n` steps, whatever the clock says."""
        p, k = self.p, self.k
        self.time += n * self.step_seconds
        P = self.params()
        self.frame += 1
        self.splice(P)
        if not p["repel"] > 0:
            self.space_tick = 0
        for _ in range(n):
            if p["repel"] > 0:
                if self.space_tick % max(1, int(p["repelEvery"])) == 0:
                    self.spacing(P)
                self.space_tick += 1
                launch(k["spacing_apply"], self.nG, P, self.gvel, self.accel)
            launch(k["predict_beads"], self.nB, P, self.pos, self.prev, self.vel, self.info)
            launch(k["predict_gates"], self.nG, P, self.gs, self.gprev, self.gvel, self.stat)
            if p["collide"]:
                self.grid[:self.H] = 0
                launch(k["hash_insert"], self.nB + self.nS, P, self.pos, self.gs, self.stat, self.grid, self.info)
            for _ in range(max(1, int(p["iterations"]))):
                for a, b, ga, gb in ((self.pos, self.pos1, self.gs, self.gs1), (self.pos1, self.pos, self.gs1, self.gs)):
                    launch(k["solve_beads"], self.nB, P, a, b, self.info, ga, self.stat, self.grid, self.rest)
                    if p["collide"]:
                        launch(k["solve_spheres"], self.nS, P, a, ga, self.push, self.stat, self.grid)
                    launch(k["solve_gates"], self.nG, P, a, ga, gb, self.stat, self.push, self.rest)
            launch(k["velocity_beads"], self.nB, P, self.pos, self.prev, self.vel)
            launch(k["velocity_gates"], self.nG, P, self.gs, self.gprev, self.gvel)

    def spacing(self, P):
        """Work out the gates' repulsion into `accel`."""
        k = self.k
        self.gcounts[:] = 0
        launch(k["spacing_count"], self.nG, P, self.gs, self.gcounts, self.gkeys)
        starts = (cp.cumsum(self.gcounts, dtype="u4") - self.gcounts).astype("u4")
        launch(k["spacing_scatter"], self.nG, P, self.gs, self.stat, starts, self.gkeys, self.gsorted)
        launch(k["spacing_force"], self.nG, P, self.gs, self.stat, starts, self.gkeys, self.gsorted, self.accel)

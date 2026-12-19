"""Rewriting runs: noodles that grow and shrink as the board plays, which never
changes what it computes. web/graph3d/rewrite.js has the rules and why they
are so, and web/graph3d.md, "Slice 2", the whole story.

    Rewriter    the rules: which runs to change. tests/test_rewrite.py holds
                it to the web's
    Rewrites    changes them: the tick at once, the noodle eased to its new
                length by the physics
"""

import math

import numpy as np

from .graph import BEAD_START, CAP, LENGTH, N, REWRITABLE

GROW_STEP, GROW_FRAC = 1, 0.25    # what a Parks grow adds: the more of so many beads and that share
MIN_L, MAX_L = 1, 512
FUSE_REST = 0.05              # what a closing link eases to: never 0, which has no direction
LCG = 1664525, 1013904223

NAMES = ("not rewritable", "holding", "to shrink", "to grow", "kept by Parks", "kept by its tokens", "shortest", "at its limit", "changing")
NONE, HOLD, SHRINK, GROW, PARKS, TOKENS, SHORTEST, CAPPED, SPLICING = range(9)
COLOURS = np.array([(0.32, 0.33, 0.36), (0.25, 0.8, 0.35), (0.25, 0.6, 1.0), (1.0, 0.55, 0.12), (0.78, 0.35, 0.95),
                    (1.0, 0.86, 0.2), (0.6, 0.62, 0.78), (1.0, 0.18, 0.18), (1.0, 1.0, 1.0)])
GREW, SHRANK = np.array([0.3, 0.9, 1.0]), np.array([0.95, 0.35, 0.85])

# Why a run may not lose a tile now; OK if it may.
OK, AT_MIN, AT_FLOOR, FULL, FILL, HEAD = range(6)


class Rewriter:
    def __init__(self, graph, sim, rules):
        """`rules`: a look.Rewriting, read as it stands."""
        self.sim, self.o = sim, rules
        runs = graph.chains[graph.run_chain]
        self.joined = runs[:, REWRITABLE] == 1
        self.cap = np.minimum(MAX_L, runs[:, CAP])
        n = len(runs)
        self.peak, self.last_peak = np.zeros(n, int), np.zeros(n, int)   # most items held, this window and the last
        self.floor = np.zeros(n, int)     # never shrink below: set for every full run of a deadlock
        self.changed_at = np.zeros(n)     # when a run last settled; inf while it changes
        self.tense, self.tense_at, self.fresh = None, -math.inf, False
        self.start = None                 # the tick this window began
        self.queue, self.rnd = [], 1
        self.deadlocks = []               # the last window's
        self.spread = None                # the last reading's
        self.stats = dict(windows=0, deadlocks=0, artificial=0, stuckDirect=0, grown=0, tenseGrown=0, shrunk=0, refused=0, dropped=0)

    def lengths(self):
        return self.sim.L // self.sim.bundle.header["unit"]

    # --- Parks, on the tick -----------------------------------------------------------

    def observe(self):
        """After a frame's ticks. The rewrites to make, as (run, length, why):
        usually none, but as a window closes."""
        f = self.sim
        if self.start is None:
            self.start = f.tick
        held = f.tail - f.head
        np.maximum(self.peak, held, out=self.peak)
        if f.tick - self.start < self.o.window_ticks:
            return []
        out = self.close()
        self.start = f.tick
        self.last_peak[:] = self.peak
        self.peak[:] = held
        return out

    def close(self):
        out, stats, length = [], self.stats, self.lengths()
        stats["windows"] += 1
        self.deadlocks = self.sim.deadlocks(self.start)
        for _, full in self.deadlocks:
            stats["deadlocks"] += 1
            if not full:
                stats["stuckDirect"] += 1
                continue
            stats["artificial"] += 1
            # Every full run of it, or a shrink of another brings it back.
            self.floor[full] = np.maximum(self.floor[full], length[full])
            if not self.o.parks:
                continue
            for i in sorted(full, key=lambda i: (length[i], i)):
                now = int(length[i])
                to = min(int(self.cap[i]), now + max(GROW_STEP, math.floor(now * GROW_FRAC + 0.5)))
                if to > now and all(i != c[0] for c in out):
                    out.append((i, to, "parks"))
                    self.floor[i] = max(self.floor[i], to)
                    stats["grown"] += 1
                    break
            else:
                stats["refused"] += 1
        return out

    # --- tension, on the physics ------------------------------------------------------

    def set_tension(self, tense, at):
        """Each run's stretch, as read at time `at`."""
        self.tense, self.tense_at, self.fresh = tense, at, True
        v = np.sort(tense[self.joined])
        self.spread = dict(n=len(v), below=int((v < self.o.slack).sum()), above=int((v > self.o.taut).sum()),
                           **{k: float(v[min(len(v) - 1, int(q * len(v)))]) if len(v) else 0.0 for k, q in (("p10", 0.1), ("p50", 0.5), ("p90", 0.9))})

    def busy(self, run):
        """It is changing: leave it alone until settled()."""
        self.changed_at[run] = math.inf
        if run in self.queue:
            self.take(self.queue.index(run))

    def settled(self, run, at):
        self.changed_at[run] = at

    def take(self, k):
        last = self.queue.pop()
        if k < len(self.queue):
            self.queue[k] = last

    def wants(self):
        """Each run: 1 to grow, -1 to shrink, 0 neither. Only by a reading
        from after it last settled."""
        if self.tense is None:
            return np.zeros(len(self.joined), int)
        t = self.tense
        return np.where(self.joined & (self.changed_at < self.tense_at), (t > self.o.taut) * 1 - (t < self.o.slack) * 1, 0)

    def refusals(self, playing):
        """Why each run may not lose a tile now."""
        f, h = self.sim, self.sim.bundle.header
        unit, to = h["unit"], self.lengths() - 1
        held = f.tail - f.head
        room = to * unit // h["spacing"] + 1
        i = np.flatnonzero(held)
        age = np.minimum(f.tick - f.enter[f.base[i] + (f.head[i] & f.mask[i])], f.lim[i])
        past = np.zeros(len(to), bool)
        past[i] = np.minimum(age * h["speed"], f.anchor[i]) > to[i] * unit
        busiest = np.maximum(held, np.maximum(self.peak, self.last_peak))
        fill = playing and self.o.max_fill < 1
        return np.select([to < MIN_L, to < self.floor, room < held + max(0, self.o.spare),
                          fill & (busiest > self.o.max_fill * room), past], [AT_MIN, AT_FLOOR, FULL, FILL, HEAD], OK)

    def drain(self, n, playing=False):
        """Up to `n` of the rewrites the latest reading asks for, at random."""
        out = []
        if not self.o.tension:
            self.queue.clear()
            return out
        if not self.fresh and not self.queue:
            return out
        wants = self.wants()
        if self.fresh:
            self.fresh = False
            self.queue = np.flatnonzero(wants).tolist()
        length, why = self.lengths(), self.refusals(playing)
        grows = length + 1 <= self.cap
        wants, why, grows = wants.tolist(), why.tolist(), grows.tolist()
        tries = len(self.queue)
        while len(out) < n and self.queue and tries > 0:
            tries -= 1
            self.rnd = (self.rnd * LCG[0] + LCG[1]) & 0xffffffff
            k = self.rnd * len(self.queue) >> 32
            i = self.queue[k]
            if wants[i] < 0 and why[i] == HEAD:
                continue                  # it will have gone by in a moment
            self.take(k)
            if wants[i] > 0 and grows[i]:
                out.append((i, int(length[i]) + 1, "taut"))
                self.stats["tenseGrown"] += 1
            elif wants[i] < 0 and why[i] == OK:
                out.append((i, int(length[i]) - 1, "slack"))
                self.stats["shrunk"] += 1
            else:
                self.stats["dropped"] += 1
        return out

    def status(self, playing=False):
        """What the rules make of each run now, whether or not they are on:
        an index into NAMES and COLOURS."""
        changing = self.joined & np.isinf(self.changed_at)
        if self.tense is None:
            return np.where(changing, SPLICING, NONE)
        t, why = self.tense, self.refusals(playing)
        slack = np.choose(why, [SHRINK, SHORTEST, PARKS, TOKENS, TOKENS, TOKENS])
        return np.select([~self.joined, changing, t > self.o.taut, t >= self.o.slack],
                         [NONE, SPLICING, np.where(self.lengths() + 1 <= self.cap, GROW, CAPPED), HOLD], slack)


class Rewrites:
    def __init__(self, graph, sim, phys, geometry, look):
        self.graph, self.sim, self.phys, self.geometry, self.look = graph, sim, phys, geometry, look
        self.rules = Rewriter(graph, sim, look.rewriting)
        self.under_way = {}               # chain: (run, whether it shrinks, when the physics has it done)
        self.flash = np.zeros(max(1, len(graph.chains)))     # 1 just grown, -1 just shrunk
        self.grown = self.shrunk = self.refused = 0
        self.clock = self.read_at = 0.0   # real seconds
        self.owed = 0.0                   # rewrites

    def before(self, dt, ticked, playing, moving):
        """Between a frame's ticks and its physics."""
        o = self.look.rewriting
        self.clock += dt
        if ticked and (o.parks or o.tension):
            self.apply(self.rules.observe())
        if o.tension and moving and self.rules.tense is not None:
            self.owed = min(self.owed + dt * o.rate, max(1.0, o.rate * 0.1))
            n = int(self.owed)
            if n:
                self.owed -= n
                self.apply(self.rules.drain(n, playing))
        else:
            self.owed = 0.0
        self.finish()
        self.flash *= math.exp(-1.2 * dt)
        self.flash[np.abs(self.flash) < 0.01] = 0

    def after(self):
        """Once the physics has moved: read the tension, every so often."""
        o = self.look.rewriting
        reading = self.phys.tension_read()
        if reading is not None:
            self.rules.set_tension(*reading)
        if (o.tension or o.show) and self.clock - self.read_at >= 1 / max(0.1, o.reads):
            if self.phys.read_tension(self.clock):
                self.read_at = self.clock

    def apply(self, changes):
        """Each run changed on the tick at once; its noodle, over the
        physics' restEase seconds. A longer one's new beads split its last
        link; a shorter one's last link closes, and then its last bead goes
        (finish()). A grow that finds a link still closing opens it again."""
        g, phys, touched, born = self.graph, self.phys, [], []
        done = phys.time + max(0.0, phys.p["restEase"])
        for run, to, _ in changes:
            ci = int(g.run_chain[run])
            c = g.chains[ci]
            now, n, first = int(c[LENGTH]), int(c[N]), int(c[BEAD_START])
            shrinks = to < now
            if (not c[REWRITABLE] or to > c[CAP] or to == now or shrinks and (to != now - 1 or n != now or now < 2)
                    or not self.sim.resize(run, to)):
                self.refused += 1
                continue
            if shrinks:
                g.begin_fuse(ci)
                phys.ramp(first + n - 2, FUSE_REST)
                self.shrunk += 1
            else:
                if n == now + 1:
                    g.cancel_fuse(ci)
                    phys.ramp(first + n - 2, float(g.bead_rest[first + n - 2, 1]))
                if to > n:
                    g.set_length(ci, to)
                    end = int(g.bead_next[first + to - 1])
                    born += [(first + k, first + n - 1, end, (k - n) | (to - n) << 16) for k in range(n, to)]
                self.grown += 1
            self.under_way[ci] = run, shrinks, done
            self.flash[ci] = -1 if shrinks else 1
            self.rules.busy(run)
            touched.append(ci)
        self.relink(touched, born)

    def finish(self):
        """The changes whose time is up."""
        g, touched, merges = self.graph, [], []
        for ci, (run, shrinks, done) in list(self.under_way.items()):
            if self.phys.time < done:
                continue
            del self.under_way[ci]
            _, length, n, _, first, *_ = g.chains[ci].tolist()
            if shrinks and n == length + 1:
                g.end_fuse(ci)
                last = first + n - 1
                merges.append((last, last - 1, int(g.bead_next[last - 1]), -1))
                touched.append(ci)
            self.rules.settled(run, self.clock)
        self.relink(touched, merges)

    def relink(self, chains, splices):
        if chains:
            self.phys.relinked(chains, splices)
            self.geometry.relinked(chains)

    def tint(self, colours, glow, playing):
        """What was just changed, flashing; or every noodle in the colour of
        what the rules make of it. In place, over `colours` (n, 4)."""
        if self.look.rewriting.show:
            codes = np.zeros(len(colours), int)
            codes[self.graph.run_chain] = self.rules.status(playing)
            colours[:, :3] = COLOURS[codes]
            if glow is not None:
                glow[:] = 0
        elif self.flash.any():
            k = np.abs(self.flash)[:, None]
            colours[:, :3] += (np.where(self.flash[:, None] > 0, GREW, SHRANK) - colours[:, :3]) * k

    def summary(self):
        """For the panel: lines of text."""
        s, v = self.rules.stats, self.rules.spread
        out = [f"grown {self.grown}, shrunk {self.shrunk}" + (f", refused {self.refused}" if self.refused else ""),
               f"{len(self.rules.queue)} waiting, {len(self.under_way)} changing",
               f"deadlocks {s['deadlocks']}, {s['artificial']} of them for want of room"]
        if v:
            out.append(f"stretch {v['p10']:.0%} / {v['p50']:.0%} / {v['p90']:.0%}; {v['below']} slack, {v['above']} taut of {v['n']}")
        return out

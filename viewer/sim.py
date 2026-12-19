"""The game's tick, native: web/wasm/fastsim.c over a board bundle.

    sim = NativeSim(make_bundle("cpu.npz"))
    sim.run(1000)

Every array the C ticks is a numpy view here under the web's own name
(`sim.head`, `sim.payload`, `sim.inV`; see web/fastsim.js for what each
holds), so reading state copies nothing. run() releases the GIL; nothing
locks, so only one thread may touch a sim at a time.
"""

import ctypes as C

import numpy as np

from . import build_native
from .bundle import Bundle

NEVER = -(2 ** 30)            # "has not fired" (fastsim.js)
KEY_MAX = 256                 # fastsim_native.cpp
K_BUTTON, K_KEYBOARD = 2, 3

# fastsim.c's header, in order.
_H = ["gLen", "dLen", "aLen", "gtLen", "rtLen", "tracking", "truthOn", "audio", "fill"]
_STATS = ["fired", "pushed", "popped", "direct", "destroyed"]

_lib = None


def _load():
    global _lib
    if _lib is None:
        lib = C.CDLL(str(build_native.ensure()))
        ptr, i = C.c_void_p, C.c_int
        for name, res, args in [
                ("fs_new", ptr, []), ("fs_free", None, [ptr]),
                ("fs_sizes", None, [C.POINTER(i)] * 2),
                ("fs_init", None, [ptr, ptr, i, i, C.POINTER(i), C.POINTER(i)]),
                ("fs_run", None, [ptr, i]),
                ("fs_press", i, [ptr, i, i]), ("fs_inject", i, [ptr, i, C.c_double]),
                ("fs_resize", i, [ptr, i, i, i]), ("fs_deadlocks", i, [ptr, C.c_double, ptr, i])]:
            fn = getattr(lib, name)
            fn.restype, fn.argtypes = res, args
        _lib = lib
    return _lib


def roomier(arrays, header, caps):
    """The rings big enough for each run to be `caps` cells long (0: as it
    is), and how many buckets the timed-wake wheel then needs (rewrite.js
    presizeRings(), resizeFast()). A ring's size is only a modulus."""
    a, old = dict(arrays), arrays["mask"] + 1
    cap = old.copy()
    while (short := cap < np.where(caps > 0, caps + 1, 0)).any():
        cap[short] *= 2
    base = np.cumsum(cap) - cap
    n = a["tail"] - a["head"]
    run = np.repeat(np.arange(len(cap)), n)
    k = a["head"][run] + np.arange(len(run)) - np.repeat(np.cumsum(n) - n, n)
    for name in ("enter", "payload"):
        ring = np.zeros(cap.sum(), arrays[name].dtype)
        ring[base[run] + k % cap[run]] = arrays[name][arrays["base"][run] + k % old[run]]
        a[name] = ring
    a["base"], a["mask"] = base.astype("i4"), (cap - 1).astype("i4")
    reach = int(np.ceil(caps.max(initial=0) * header["unit"] / header["speed"])) + 2
    wheel = header["WM"] + 1
    while wheel < reach:
        wheel *= 2
    return a, wheel


class NativeSim:
    def __init__(self, bundle, caps=None):
        """`caps`: how long each run may be made by resize(), in cells; 0 for
        one that stays as it is."""
        self.bundle = b = bundle if isinstance(bundle, Bundle) else Bundle(bundle)
        self._lib, self._sim = _load(), None
        h = b.header
        self._start, wheel = roomier(b.arrays, h, np.asarray(caps)) if caps is not None else (b.arrays, h["WM"] + 1)
        self.G, self.N, self.K = h["G"], h["N"], h["K"]
        self.opNone = h["opNone"]
        self._gate = {int(r): g for g, r in enumerate(b.arrays["gRow"])}
        keyboards = np.flatnonzero(b.arrays["kind"] == K_KEYBOARD)
        pool = 4 * self.N + 4096
        gs, rs = C.c_int(), C.c_int()
        self._lib.fs_sizes(C.byref(gs), C.byref(rs))

        # One block for everything: what each piece is, then where it goes.
        made = {"wHead": wheel, "wTail": wheel, "wNext": pool, "wItem": pool}
        G4 = self.G * 4
        host = [("u1", "waits", None), ("u1", "mode", None), ("u1", "btnOn", self.G),
                ("i4", "btnEv", self.G), ("i4", "btnHeld", self.G), ("i4", "keyOf", self.G),
                ("i4", "keyHead", len(keyboards)), ("i4", "keyLen", len(keyboards)),
                ("f4", "keyBuf", len(keyboards) * KEY_MAX), ("f4", "pixV", G4), ("f8", "pixSeq", self.G)]
        size = 0
        plan = {}

        def place(name, kind, count):
            nonlocal size
            plan[name] = (kind, size, count)
            # Never zero bytes: an empty array still needs an address of its own.
            size = (size + max(1, count) * np.dtype(kind).itemsize + 7) & ~7

        order = h["order"]
        n_slots = 3 + 7 + len(order) + 2
        place("_H", "i4", len(_H))
        place("_HD", "f8", 1 + len(_STATS))
        place("_SC", "f8", 4)
        place("_at", "i4", n_slots)
        place("_host", "i4", len(host))
        for kind, name in order:
            place(name, kind, made[name] if name in made else len(self._start[name]))
        for kind, name, count in host:
            place(name, kind, len(b.arrays[name]) if count is None else count)
        place("_gs", "u1", self.G * gs.value)
        place("_rs", "u1", self.N * rs.value)

        self._mem = np.zeros(size // 8 + 1, "f8")
        block = self._mem.view("u1")
        for name, (kind, at, count) in plan.items():
            setattr(self, name, block[at:at + count * np.dtype(kind).itemsize].view(kind))

        def at(name):
            return plan[name][1]
        counts = [self.G, self.N, self.K, h["NE"], h["NFD"], wheel - 1, pool]
        self._at[:] = ([at("_H"), at("_HD"), at("_SC")] + counts
                       + [at(name) for _, name in order] + [at("_gs"), at("_rs")])
        self._host[:] = [at(name) for _, name, _ in host]
        self._SC[:] = [h["speed"], h["spacing"], h["ceilD"], h["limit"]]
        self._keyboards = keyboards
        self.gRow, self.srcK = b.arrays["gRow"], b.arrays["srcK"]
        self._sim = self._lib.fs_new()
        self.reset()

    def __del__(self):
        if getattr(self, "_sim", None):
            self._lib.fs_free(self._sim)
            self._sim = None

    def reset(self):
        """Back to tick 0: no items but the seeds, nothing pressed or typed."""
        # A new C object too: the order Pixels fired in counts up inside it.
        self._lib.fs_free(self._sim)
        self._sim = self._lib.fs_new()
        for name, a in self._start.items():
            if name not in ("gRow", "srcK") and not name.startswith("g_"):
                getattr(self, name)[:] = a
        for a in (self.btnOn, self.btnEv, self.btnHeld, self.keyHead, self.keyLen, self.pixSeq, self._H, self._HD):
            a[:] = 0
        self.keyOf[:] = -1
        self.keyOf[self._keyboards] = np.arange(len(self._keyboards))
        h = self.bundle.header
        for name, v in (("gLen", h["gLen"]), ("dLen", h["dLen"]), ("aLen", h["aLen"]),
                        ("truthOn", h["truthOn"]), ("fill", h["fillPending"])):
            self._H[_H.index(name)] = v
        self._HD[1:] = [h["stats"][k] for k in _STATS]
        n, n_host = C.c_int(), C.c_int()
        base = self._mem.ctypes.data
        self._lib.fs_init(self._sim, base, self._at.ctypes.data - base, self._host.ctypes.data - base,
                          C.byref(n), C.byref(n_host))
        if (n.value, n_host.value) != (len(self._at), len(self._host)):
            raise RuntimeError(f"fastsim.c read {n.value}+{n_host.value} layout slots, "
                               f"given {len(self._at)}+{len(self._host)}")

    # --- ticking ---------------------------------------------------------------

    @property
    def tick(self):
        return int(self._HD[0])

    @property
    def stats(self):
        """Totals since tick 0. Folded Sources' fires and hand-offs are not
        counted, as in the web's fast tick."""
        return {k: int(v) for k, v in zip(_STATS, self._HD[1:])}

    def run(self, n=1):
        self._lib.fs_run(self._sim, n)

    def press(self, row, delta):
        """A finger arriving on the button at entity `row` (+1) or leaving (-1)."""
        return bool(self._lib.fs_press(self._sim, self._gate.get(row, -1), delta))

    def inject(self, row, code):
        """Type one character code into the keyboard at entity `row`."""
        return bool(self._lib.fs_inject(self._sim, self._gate.get(row, -1), code))

    # --- rewriting (rewrite.py) ---------------------------------------------------

    def resize(self, run, cells):
        """Make a run so many cells long, between ticks. No item moves; False
        if one is in the way, or it is longer than `caps` said."""
        return bool(self._lib.fs_resize(self._sim, run, cells, round(cells * self.bundle.header["unit"])))

    def deadlocks(self, since):
        """Loops of gates that have not fired since tick `since`, each waiting
        on the next: [(gates, the full runs among what they wait on)]."""
        room = 4096
        while True:
            out = np.zeros(room, "i4")
            n = self._lib.fs_deadlocks(self._sim, since, out.ctypes.data, room)
            if n <= room:
                break
            room = n
        found, at = [], 0
        while at < n:
            g, r = out[at:at + 2].tolist()
            found.append((out[at + 2:at + 2 + g].tolist(), out[at + 2 + g:at + 2 + g + r].tolist()))
            at += 2 + g + r
        return found

    # --- state a folded Source has only on paper (fastsim.js, same names) --------

    def _folded(self):
        g = np.flatnonzero(self.srcK >= 0)
        return g, self.srcK[g]

    def row_state(self):
        """(G, 16) float32: input values, input held, output values, output
        held, four channels each, as an entity row holds them."""
        out = np.concatenate([self.inV.reshape(-1, 4), self.inH.reshape(-1, 4),
                              self.outV.reshape(-1, 4), self.outH.reshape(-1, 4)], 1, dtype="f4")
        g, k = self._folded()
        drains = (self.drains[g, None] >> np.arange(4)) & 1 == 1
        held = drains & (self.tick >= 1) & (self.emp.reshape(-1, 4)[k] != self.tick - 1)
        out[g, 8:12] = np.where(held, self.konst[g, None], 0)
        out[g, 12:16] = held
        return out

    def fired_at(self):
        """Per gate, the tick after its latest fire, or NEVER."""
        out = self.fired.copy()
        g, k = self._folded()
        f = np.where(self.fireAt[k] <= self.tick - 1, self.fireAt[k], self.prevFire[k])
        out[g] = np.where(f >= 0, f + 1, NEVER)
        return out

    def truth_at(self):
        """Per gate, whether what it last fired was truthy."""
        out = self.truth.copy()
        if self._H[_H.index("truthOn")]:
            g, _ = self._folded()
            kind, ch = self.tKind[g], self.tCh[g].astype("i4")
            real = (ch < self.nOps[g]) & (self.ops[g * 16 + np.minimum(ch, 3) * 4] != self.opNone)
            t = np.where(kind == 2, real & (self.konst[g] > 0), True)
            out[g] = np.where(self.fired_at()[g] == NEVER, out[g], t)
        return out

    def tokens(self, alpha=0.0):
        """Every item on a belt, `alpha` of a tick on: its run, how far along
        it is in cells, and its value (web/graph3d/graph.js fillTokens())."""
        count = self.tail - self.head
        runs = np.flatnonzero(count)
        count = count[runs]
        run = np.repeat(runs, count)
        nth = np.arange(len(run)) - np.repeat(np.cumsum(count) - count, count)
        slot = self.base[run] + ((self.head[run] + nth) & self.mask[run])
        h = self.bundle.header
        v, d = h["speed"], h["spacing"]
        free = np.minimum(self.tick - self.enter[slot] + alpha, self.lim[run]) * v
        packed = np.minimum(self.anchor[run] + alpha * v, self.L[run]) - nth * d
        return run, (np.minimum(free, packed) / h["unit"]).astype("f4"), self.payload[slot]

    def screen(self):
        """What the Pixels show, the latest to fire last: their entity rows,
        and their (h, s, v, z) inputs."""
        on = np.flatnonzero(self.pixSeq)
        on = on[np.argsort(self.pixSeq[on])]
        return self.gRow[on], self.pixV.reshape(-1, 4)[on]

    def keys_waiting(self, row):
        k = self.keyOf[self._gate[row]]
        n, h = self.keyLen[k], self.keyHead[k]
        return self.keyBuf[k * KEY_MAX + (h + np.arange(n)) % KEY_MAX]

"""Rewriting runs: the rules and the resized tick against the web's, and a
board whose noodles grow and shrink staying in one piece.

    python -m viewer.tests.test_rewrite        # no window shows; needs Node
"""

import json
import subprocess
import sys
import tempfile
import traceback
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from zlib import crc32

import numpy as np

from viewer import app, build_native
from viewer.bundle import Bundle, make_bundle
from viewer.graph import BEAD_START, CAP, LENGTH, N, REWRITABLE, Graph
from viewer.look import Look, Rewriting
from viewer.rewrite import Rewriter
from viewer.scene import Scene
from viewer.sim import NativeSim

ROOT = Path(__file__).resolve().parents[2]
CPU, FEEDER, LISTS = "cpu.npz", "web/presentations/BottomFeeder.npz", "web/saves/List processing.npz"
CTX = None
# How the readings are spread: `slack` to `spread` - `slack`, about 0.05 to 0.3.
CASES = {
    "taut and slack": dict(save=CPU, rounds=150, ticks=7, spread=1, slack=0.4, drain=40, rules=dict(tension=True, windowTicks=50)),
    "a big board": dict(save=FEEDER, rounds=60, ticks=40, spread=1, slack=0.5, drain=300, rules=dict(tension=True, windowTicks=100)),
    "all slack": dict(save=LISTS, rounds=200, ticks=25, spread=0.1, slack=0.4, drain=500, rules=dict(tension=True, windowTicks=200, spare=0, maxFill=1)),
    "shrunk into knots": dict(save="Ram2.npz", rounds=150, ticks=40, spread=0.1, slack=0.4, drain=500, rules=dict(tension=True, windowTicks=200, spare=0, maxFill=1)),
    "paused": dict(save=CPU, rounds=60, ticks=0, spread=1, slack=0.4, drain=100, rules=dict(tension=True, spare=3)),
    "Parks alone": dict(save=LISTS, rounds=40, ticks=100, spread=1, slack=0.4, drain=40, rules=dict(windowTicks=200)),
    "a packed ring": dict(save="ring", rounds=30, ticks=60, spread=1, slack=0.4, drain=1, rules=dict(windowTicks=200)),
    "a packed ring, no Parks": dict(save="ring", rounds=12, ticks=60, spread=1, slack=0.4, drain=1, rules=dict(windowTicks=200, parks=False)),
}


def crc(*arrays):
    c = 0
    for a in arrays:
        a = np.array(a)
        if a.dtype.kind == "f":
            a[np.isnan(a)] = np.nan
        c = crc32(a, c)
    return c


def pack_ring(sim):
    """As rewrite_reference.mjs pack(), between ticks."""
    for i in range(2):
        sim.head[i], sim.tail[i] = 0, 6
        at = sim.base[i] + np.arange(6)
        sim.enter[at], sim.payload[at] = sim.tick - (5 - np.arange(6)), 6 * i + 1 + np.arange(6)
        sim.anchor[i] = sim.L[i]
    for g in (0, 1):
        sim.inV[g * 4], sim.outV[g * 4] = 100 + g, 200 + g
        sim.inH[g * 4] = sim.outH[g * 4] = 1


def against_the_web(name):
    spec = CASES[name]
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "board.gsim"
        r = subprocess.run(["node", str(Path(__file__).with_name("rewrite_reference.mjs")), json.dumps(spec), str(out)],
                           capture_output=True, text=True)
        assert not r.returncode, r.stderr
        bundle = Bundle(out.read_bytes())
    *lines, end = map(json.loads, r.stdout.split("\n"))
    names = dict(windowTicks="window_ticks", maxFill="max_fill")
    rules = replace(Rewriting(), **{names.get(k, k): v for k, v in spec["rules"].items()})
    graph = Graph(bundle)
    sim = NativeSim(bundle, graph.run_caps())
    if spec["save"] == "ring":
        pack_ring(sim)
    rw, seed, settling = Rewriter(graph, sim, rules), 11, []
    playing = spec["ticks"] > 0
    for n, line in enumerate(lines):
        sim.run(spec["ticks"])
        did = []

        def apply(changes):
            for run, to, why in changes:
                took = sim.resize(run, to)
                did.append([run, to, why, took])
                if took:
                    rw.busy(run)
                    settling.append((n + 2, run))
        if playing:
            apply(rw.observe())
        while settling and settling[0][0] <= n:
            rw.settled(settling.pop(0)[1], n)
        if n % 3 == 0:
            tense = np.zeros(sim.N, "f4")
            for i in range(sim.N):
                seed = (seed * 1664525 + 1013904223) & 0xffffffff
                tense[i] = seed / 2 ** 32 * spec["spread"] - spec["slack"]
            rw.set_tension(tense, n)
        apply(rw.drain(spec["drain"], playing))
        assert did == line["did"], (name, n, did[:5], line["did"][:5])
        if line["deadlocks"] is not None:
            assert [[g, r] for g, r in rw.deadlocks] == line["deadlocks"], (name, n)
        assert crc(rw.status(playing).astype("i4")) == line["status"], (name, n, "status")
        assert crc(sim.L, sim.head, sim.tail, sim.anchor, sim.lim, sim.ceilL, sim.lastPush, sim.lastPop, sim.enter, sim.payload,
                   sim.inV, sim.inH, sim.outV, sim.outH, sim.fired) == line["crc"], (name, n, "the tick's state")
    assert rw.stats == end["stats"], (rw.stats, end["stats"])
    assert all(abs(rw.spread[k] - v) < 1e-7 for k, v in end["spread"].items())
    s = rw.stats
    return f"{name}: {s['shrunk']} shrunk, {s['tenseGrown']} grown, {s['grown']} by Parks; {s['deadlocks']} deadlocks, {s['artificial']} artificial", s


def test_the_rules_and_the_tick_are_the_webs():
    build_native.ensure()
    with ThreadPoolExecutor(4) as pool:
        stats = {}
        for name, (line, stats[name]) in zip(CASES, pool.map(against_the_web, CASES)):
            print("      ", line)
    assert stats["taut and slack"]["shrunk"] > 100 and stats["taut and slack"]["tenseGrown"] > 100
    assert stats["a packed ring"]["grown"] == 1 and stats["a packed ring, no Parks"]["artificial"] > 1
    assert sum(s["deadlocks"] for s in stats.values()) > 100


def test_roomier_rings_change_nothing():
    b = Bundle(make_bundle(ROOT / CPU))
    plain, roomy = NativeSim(b), NativeSim(b, Graph(b).run_caps())
    assert len(roomy.enter) > len(plain.enter)
    for _ in range(50):
        for s in (plain, roomy):
            s.run(9)
        assert all(np.array_equal(x, y) for x, y in zip(plain.tokens(0.5), roomy.tokens(0.5)))
        assert np.array_equal(plain.row_state(), roomy.row_state(), equal_nan=True)


def in_one_piece(scene):
    """The graph, the tick, and both of the GPU's copies of it all agree."""
    g, sim, phys, geo = scene.graph, scene.sim, scene.phys, scene.geometry
    c = g.chains
    runs = c[g.run_chain]
    assert np.array_equal(runs[:, LENGTH] * sim.bundle.header["unit"], sim.L), "the tick and the noodles"
    assert ((c[:, N] == c[:, LENGTH]) | (c[:, N] == c[:, LENGTH] + 1)).all() and (c[:, N] <= c[:, CAP]).all()
    live = np.zeros(g.n_beads, bool)
    for ci in np.flatnonzero(c[:, REWRITABLE]):
        live[c[ci, BEAD_START]:c[ci, BEAD_START] + c[ci, N]] = True
    mine = np.isin(g.bead_chain, np.flatnonzero(c[:, REWRITABLE]))
    assert np.array_equal(g.bead_live[mine], live[mine])
    assert np.array_equal(phys.info.get(), phys.build_info()), "the links"
    assert np.array_equal(phys.stat.get().view("i4")[phys.port_base:phys.sphere_base].reshape(-1, 12)[:, 7], g.port_link)
    assert np.array_equal(phys.runs.get(), phys.build_runs())
    assert np.array_equal(geo.springs.get(), g.springs) and np.array_equal(geo.chains.get()[:, 1], c[:, LENGTH])
    beads, gates = phys.read()
    assert np.isfinite(beads).all() and np.isfinite(gates).all()
    # Every live link eases to its own length, or shut. Where a tunnel's
    # noodle went and came back, to a tile: the dip is gone with the bead.
    rest = phys.rest.get()[:g.n_beads]
    closing = {int(c[ci, BEAD_START] + c[ci, N] - 1) for ci in scene.rewrites.under_way if c[ci, N] > c[ci, LENGTH]}
    for side, link in enumerate((g.bead_prev, g.bead_next)):
        own = np.where(link <= -2, g.port_rest[np.maximum(-2 - link, 0)], g.bead_rest[:, side])
        shut = np.zeros(g.n_beads, bool)
        shut[[b - side for b in closing]] = True
        want = np.where(shut, 0.05, own)[g.bead_live]
        got = rest[g.bead_live, side, 0]
        assert (np.isclose(got, want) | (got == 1) & (want > 1)).all(), "what the links ease to"


def test_a_board_rewritten_stays_in_one_piece():
    look = Look()
    look.rewriting.tension, look.rewriting.rate, look.physics["repel"] = True, 400, 20
    look.rewriting.reads, look.physics["restEase"] = 30, 0.15
    look.rewriting.slack, look.rewriting.taut = 0.01, 0.04
    data = make_bundle(ROOT / CPU)
    scene = Scene(CTX, data, look=look)
    untouched = NativeSim(Bundle(data))
    scene.playing, scene.rate = True, 120
    start, longest = scene.graph.chains[:, LENGTH].sum(), 0.0
    fired = 0
    for i in range(400):
        before = scene.phys.pos.copy()
        live = scene.graph.bead_live.copy()
        scene.advance(1 / 60)
        # (The first second is the flat board springing into a tangle.)
        both = live & scene.graph.bead_live
        longest = max(longest, 0.0 if i < 60 else float((((scene.phys.pos - before)[:scene.graph.n_beads][both] ** 2).sum(1) ** 0.5).max()))
        if i % 80 == 79:
            in_one_piece(scene)
    r = scene.rewrites
    fired = scene.sim.stats["fired"]
    assert r.shrunk > 300 and r.grown > 10 and scene.graph.chains[:, LENGTH].sum() < start, (r.shrunk, r.grown)
    assert longest < 0.5, f"a bead jumped {longest} cells in a frame"
    untouched.run(scene.sim.tick)
    print(f"       {r.shrunk} shrunk, {r.grown} grown, {r.refused} refused; {fired} fires, {untouched.stats['fired']} untouched; "
          f"no bead moved more than {longest:.2f} cells a frame")

    # Reset: the board's own lengths and tick, on the tangle as it is.
    gates = scene.phys.read()[1][:, :3]
    scene.reset()
    fresh = NativeSim(Bundle(data))
    assert scene.graph.chains[:, LENGTH].sum() == start and scene.sim.tick == 0
    in_one_piece(scene)
    assert np.allclose(scene.phys.read()[1][:, :3], gates, atol=1e-4)
    look.rewriting.tension = look.rewriting.parks = False
    scene.look.physics["speed"] = 0
    for _ in range(100):
        scene.advance(1 / 60)
    fresh.run(scene.sim.tick)
    assert fresh.tick > 100 and all(np.array_equal(x, y) for x, y in zip(scene.sim.tokens(0), fresh.tokens(0)))

    # An edit sent meanwhile takes over the tangle, mid-change and all.
    look.rewriting.tension, look.physics["speed"] = True, 1
    for _ in range(40):
        scene.advance(1 / 60)
    assert scene.rewrites.under_way
    other = Scene(CTX, data, scene)
    assert other.kept == 1
    other.advance(1 / 60)
    in_one_piece(other)
    scene.release()
    other.release()


def test_it_waits_while_the_physics_does():
    """Parks may still grow a run: its new beads are put in place at once,
    and nothing is torn when it all moves again."""
    scene = Scene(CTX, make_bundle(ROOT / CPU))
    g = scene.graph
    runs = np.flatnonzero(scene.rewrites.rules.joined)[:20].tolist()
    lengths = scene.rewrites.rules.lengths()[runs].tolist()
    scene.rewrites.apply([(r, n + 3, "parks") for r, n in zip(runs, lengths)])
    scene.advance(1 / 60, physics=False)
    beads = scene.phys.read()[0]
    for r, n in zip(runs, lengths):
        first = g.chains[g.run_chain[r], BEAD_START]
        steps = np.linalg.norm(np.diff(beads[first + n - 1:first + n + 3, :3], axis=0), axis=1)
        assert (steps > 0.02).all() and (steps < 0.6).all(), steps
    for _ in range(60):
        scene.advance(1 / 60)
    assert not scene.rewrites.under_way
    in_one_piece(scene)
    scene.release()


def main():
    global CTX
    _, CTX = app.open_window((64, 64), visible=False)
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

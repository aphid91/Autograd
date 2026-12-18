"""What the viewer draws, what it keeps across an edit, and who may send to it.

    python -m viewer.tests.test_view           # no window shows
"""

import http.client
import json
import subprocess
import sys
import tempfile
import traceback
from pathlib import Path

import numpy as np

from viewer import app
from viewer.bundle import Bundle, make_bundle
from viewer.camera import Orbit
from viewer.carry import carry, rotate
from viewer.geometry import PIECES
from viewer.graph import BEAD_START, DIRECT, DST, LENGTH, SRC, Graph
from viewer.link import Link
from viewer.raster import Raster
from viewer.scene import Scene

ROOT = Path(__file__).resolve().parents[2]
SAVES = [ROOT / "cpu.npz", ROOT / "web/presentations/BottomFeeder.npz", ROOT / "testing.npz"]
CTX = None
BUNDLES = {}


def bundle(path):
    if path not in BUNDLES:
        BUNDLES[path] = make_bundle(path)
    return BUNDLES[path]


def played(path, frames=40):
    scene = Scene(CTX, bundle(path))
    scene.playing, scene.rate = True, 200
    for _ in range(frames):
        scene.advance(1 / 60)
    return scene


def test_geometry_is_where_the_physics_is():
    """Tokens on their beads, noodles unbroken from port to port, ports on
    their gates: worked out again here from the physics' own state."""
    for path in SAVES:
        scene = played(path)
        scene.due = 0.0                   # whole ticks: places fall on beads
        scene.update()
        g, geo = scene.graph, scene.geometry
        verts = np.frombuffer(geo.verts.gl.read(), "f4").reshape(-1, 8)
        assert np.isfinite(verts).all(), path.name
        beads, gates = scene.phys.read()
        anchor = gates[g.port_gate, :3] + rotate(gates[g.port_gate, 4:8], np.c_[g.port_at, np.zeros(g.n_ports)])
        ports = verts[geo.port_verts:geo.token_verts].reshape(-1, 2, 8)
        assert np.allclose(ports[:, 0, :3], anchor, atol=1e-3)
        assert np.array_equal(ports[:, 0], ports[:, 1]), "a port is a ball"

        def end(link):
            out = np.zeros((len(link), 3))
            bead = link >= 0
            out[bead], out[~bead] = beads[link[bead], :3], anchor[-2 - link[~bead]]
            return out
        tubes = verts[:geo.port_verts].reshape(-1, PIECES + 1, 8)
        live = g.springs[:, 3] == 1
        assert (tubes[~live, :, 3] == 0).all(), "an empty slot has no width"
        assert (tubes[live, :, 3] > 0).all()
        assert np.allclose(tubes[live, 0, :3], end(g.springs[live, 0]), atol=1e-3)
        assert np.allclose(tubes[live, -1, :3], end(g.springs[live, 1]), atol=1e-3)

        run, place, value = scene.sim.tokens(0)
        c = g.chains[g.run_chain[run]]
        assert np.array_equal(place, np.floor(place)) and (place <= c[:, LENGTH]).all()
        on_bead = place < c[:, LENGTH]
        want = np.where(on_bead[:, None], beads[np.minimum(c[:, BEAD_START] + place.astype(int), g.n_beads - 1), :3],
                        np.where((c[:, DST] >= 0)[:, None], anchor[c[:, DST]], beads[c[:, BEAD_START] + c[:, LENGTH] - 1, :3]))
        tokens = verts[geo.token_verts:].reshape(-1, 2, 8)
        assert len(run) and np.allclose(tokens[:len(run), 0, :3], want, atol=1e-3), f"{path.name}: tokens off their beads"
        assert (tokens[len(run):, :, 3] == 0).all()
        green = tokens[:len(run), 0, 5] > tokens[:len(run), 0, 4]
        assert np.array_equal(green, value > 0)
        scene.release()
        print(f"       {path.name}: {len(run)} tokens, {live.sum()} springs")


def test_the_picture_shows_it():
    """Look straight at a gate, a noodle and a token, and see each one's colour."""
    scene = played(SAVES[0])
    raster, camera, size = Raster(CTX), Orbit(), (200, 200)
    target = CTX.simple_framebuffer(size)
    camera.distance = 3.0
    g, verts = scene.graph, np.frombuffer(scene.geometry.verts.gl.read(), "f4").reshape(-1, 8)
    beads, gates = scene.phys.read()

    def centre(at, distance=3.0):
        camera.target, camera.distance = np.asarray(at, float), distance
        raster.draw(target, size, camera.view(1), scene.geometry)
        px = np.frombuffer(target.read(components=3), "u1").reshape(200, 200, 3).astype(int)
        return px[98:102, 98:102].reshape(-1, 3).mean(0)
    background = np.array([0.075, 0.078, 0.094]) * 255
    assert np.abs(centre(gates[:, :3].max(0) + 500) - background).max() < 3, "empty space is the background"
    seen = [centre(p) for p in gates[:40, :3]]
    assert all(np.abs(s - background).max() > 3 for s in seen), "a gate is not there"
    # A token in front of everything: its own hue, red or green.
    n = len(scene.sim.tokens(0)[0])
    tokens = verts[scene.geometry.token_verts:][:2 * n:2]
    right = 0
    for t in tokens[:40]:
        r, gr, _ = centre(t[:3], 1.0)
        right += (gr > r) == (t[5] > t[4])
    assert right >= 36, f"{right} of 40 tokens show their colour"
    scene.release()


def without(path, columns):
    """The bundle of a save with everything in its leftmost columns deleted."""
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "edited.gsim"
        subprocess.run(["node", str(Path(__file__).with_name("edited_bundle.mjs")), str(path), str(columns), str(out)],
                       check=True)
        return out.read_bytes()


def test_an_edit_keeps_the_tangle():
    path = SAVES[0]
    scene = played(path, 60)
    old, (beads, gates) = scene.graph, scene.phys.read()

    # The same board again: nothing moves.
    b2, at, turns, kept = carry(old, beads, gates, Graph(Bundle(bundle(path))))
    assert kept == 1 and np.allclose(at, gates[:, :3]) and np.allclose(turns, gates[:, 4:])
    tied = np.zeros(old.n_beads, bool)
    for c in old.chains:
        if not c[DIRECT] and (c[SRC] >= 0 or c[DST] >= 0):
            tied[c[BEAD_START]:c[BEAD_START] + c[LENGTH]] = True
    assert np.allclose(b2[tied], beads[tied, :3])

    # Everything gone from one side, which also moves the board's middle:
    # every machine left is where it was, and the next step does not jump.
    fresh = Scene(CTX, without(path, 40), scene)
    g = fresh.graph
    assert 0 < g.n_gates < old.n_gates and fresh.kept == 1
    assert not np.allclose(g.middle, old.middle), "the edit should move the middle"
    where = {tuple(xy): i for i, xy in enumerate((old.gate_xy + old.middle).tolist())}
    left = np.array([where[tuple(xy)] for xy in (g.gate_xy + g.middle).tolist()])
    print(f"       {old.n_gates - g.n_gates} machines deleted, {g.n_gates} kept")
    now = fresh.phys.read()
    assert np.allclose(now[1][:, :3], gates[left, :3], atol=1e-5)
    fresh.phys.p["temperature"] = 0
    fresh.phys.substep(1)
    moved = np.abs(fresh.phys.read()[1][:, :3] - now[1][:, :3]).max()
    assert moved < 0.2, f"a gate jumped {moved} cells"

    # And put back: they come in beside what stayed, not across the board.
    back = Scene(CTX, bundle(path), fresh)
    at = back.phys.read()[1][:, :3]
    assert 0 < back.kept < 1 and np.isfinite(at).all()
    assert np.abs(at - gates[:, :3]).max() < 40

    # Another board altogether starts as it lies, though a few of its
    # machines happen to sit where this one's do.
    other = Scene(CTX, bundle(SAVES[1]), back)
    assert other.kept == 0
    assert np.allclose(other.phys.read()[1][:, :2], other.graph.gate_xy)
    for s in (scene, fresh, back, other):
        s.release()


def ask(port, method, path, body=None, **headers):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c.request(method, path, body, headers)
    r = c.getresponse()
    out = r.status, dict(r.getheaders()), r.read()
    c.close()
    return out


def test_only_the_editor_may_send():
    link = Link(0)
    try:
        ours, board = {"Origin": "https://aphid91.github.io"}, bundle(SAVES[2])
        status, headers, body = ask(link.port, "GET", "/hello", **ours)
        assert status == 200 and json.loads(body)["app"] == "gates-viewer"
        assert headers["Access-Control-Allow-Origin"] == ours["Origin"]
        assert ask(link.port, "OPTIONS", "/board", **ours)[1]["Access-Control-Allow-Private-Network"] == "true"
        assert ask(link.port, "GET", "/hello", Origin="http://localhost:8000")[0] == 200
        for origin in ("https://evil.example", "https://aphid91.github.io.evil.example", "null",
                       "http://aphid91.github.io", "http://localhost.evil.example"):
            status, headers, _ = ask(link.port, "POST", "/board", board, Origin=origin)
            assert status == 403 and "Access-Control-Allow-Origin" not in headers, origin
        assert ask(link.port, "POST", "/board", board)[0] == 403, "no origin at all"
        assert ask(link.port, "POST", "/board", board, Host="evil.example", **ours)[0] == 403, "another name for us"
        assert ask(link.port, "POST", "/board", b"nonsense", **ours)[0] == 400
        assert link.latest() is None, "nothing refused got through"
        for _ in range(2):
            assert ask(link.port, "POST", "/board", board, **ours)[0] == 200
        assert link.latest() == board and link.latest() is None
    finally:
        link.close()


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

"""The viewer's colours against the web's (web/graph3d/status.js), and layers
that hide or wash out everything on them.

    python -m viewer.tests.test_status        # no window shows; needs Node
"""

import json
import subprocess
import sys
import tempfile
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from viewer import app
from viewer.bundle import Bundle, make_bundle
from viewer.geometry import PIECES
from viewer.graph import DST, SRC, Graph
from viewer.scene import Scene
from viewer.sim import NativeSim
from viewer.status import HIDDEN, SHOWN, STARVED, VIEW, WASHED, Status, rgb, to_hsv

ROOT = Path(__file__).resolve().parents[2]
BOARDS = ["cpu.npz", "web/saves/List processing.npz", "web/presentations/BottomFeeder.npz", "web/presentations/test.npz"]
VIEWS = [
    {},
    dict(truthiness=True, statusGlow=40, layers=True),
    dict(beltActive=False, statusSluggish=1.3, statusGlowTime=True, statusGlowS=0.25, layers=True, layerHue=True),
    dict(keysStatus=True, statusGlow=0, layers=True, layerHue=True, layerSoloMin=0.6),
    dict(gateStatus=False, layers=True, layerSoloMin=0.6),
    dict(beltStatus=False, truthiness=True, layers=True, layerHue=True),
]
CTX = None


def compare(save):
    spec = dict(save=save, views=VIEWS, steps=[0, 1, 2, 7, 20, 31, 64, 200], alpha=0.375, rate=240)
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(["node", str(Path(__file__).with_name("status_reference.mjs")), json.dumps(spec), tmp], check=True)
        bundle = Bundle((Path(tmp) / "board.gsim").read_bytes())
        want = np.frombuffer((Path(tmp) / "colours.f4").read_bytes(), "f4").reshape(-1, 4)
    graph, sim = Graph(bundle), NativeSim(bundle)
    status = Status(graph, sim, bundle.header)
    assert status.view == VIEW, "the two lists of defaults agree"
    assert status.colours["beltEmpty"] == "#123456", "the editor's own colours came with the board"
    at, seen = 0, np.zeros(3, int)
    for n in spec["steps"]:
        sim.run(n)
        seen += np.bincount(status.gate_states(), minlength=3)
        for i, view in enumerate(VIEWS):
            status.view = {**VIEW, **view}
            for own in (False, True):
                for what, got, count in zip(("gate", "noodle"), status.fill(sim.tick + spec["alpha"], spec["rate"], own),
                                            (graph.n_gates, len(graph.chains))):
                    off = np.abs(got[:count, :3] - want[at:at + count, :3]).max(1)
                    assert off.max() < 1e-4, (f"{save} tick {sim.tick} view {i} own {own}: {(off > 1e-4).sum()} {what}s differ, "
                                              f"{what} {off.argmax()}: {got[off.argmax()]} for {want[at + off.argmax()]}")
                    at += count
    assert at == len(want) and (seen > 0).all(), seen
    return f"{save}: {at} colours agree; {seen[0]} gates seen running, {seen[STARVED]} starved, {seen[2]} blocked"


def test_colours_are_the_webs():
    with ThreadPoolExecutor(4) as pool:
        for line in pool.map(compare, BOARDS):
            print("      ", line)


def test_a_layer_hides_and_washes_out_all_of_itself():
    """Its machines, their ports, its noodles and the tokens on them."""
    scene = Scene(CTX, make_bundle(ROOT / BOARDS[1]))
    scene.playing, scene.rate = True, 600
    for _ in range(40):
        scene.advance(1 / 60)
    st, g, geo = scene.status, scene.graph, scene.geometry
    assert len(st.layers) > 20 and not st.view["layers"]

    def drawn():
        scene.advance(0.0, False)
        boxes = np.frombuffer(geo.boxes.gl.read(), "f4").reshape(-1, 16)
        verts = np.frombuffer(geo.verts.gl.read(), "f4").reshape(-1, 8).copy()
        return boxes.copy(), verts[:geo.port_verts].reshape(-1, PIECES + 1, 8), verts[geo.port_verts:geo.token_verts:2], verts[geo.token_verts::2]
    busy = np.bincount(st.chain_layer[g.run_chain[scene.sim.tokens(0)[0]]], minlength=len(st.layers))
    i = 1 + int(busy[1:].argmax())
    layer = st.layers[i]
    layer["visible"] = False
    before = drawn()
    assert (before[0][:, 8] > 0).all(), "layers off: they change nothing"
    st.view["layers"] = True
    boxes, tubes, ports, tokens = drawn()
    live = g.springs[:, 3] == 1
    off = st.chain_layer == i
    for c in np.flatnonzero(st.direct):
        off[c] = any(st.gate_layer[g.port_gate[g.chains[c, k]]] == i for k in (SRC, DST))
    assert np.array_equal(boxes[:, 8] == 0, st.gate_layer == i)
    assert np.array_equal(ports[:, 3] == 0, st.gate_layer[g.port_gate] == i)
    assert np.array_equal(tubes[live][:, 0, 3] == 0, off[g.springs[live, 2]])
    shown = (before[3][:, 3] > 0).sum() - (tokens[:, 3] > 0).sum()
    assert shown == busy[i] > 0, (shown, busy[i])

    # Inactive: still there, but nearly grey, whatever it wears.
    layer.update(visible=True, active=False)
    washed = drawn()

    def colourful(a):
        return np.ptp(a ** (1 / 2.2), -1).max() if len(a) else 0
    on = st.gate_layer == i
    assert (washed[0][:, 8] > 0).all()
    assert colourful(washed[0][on, 12:15]) < 0.08 and colourful(washed[2][on[g.port_gate], 4:7]) < 0.08
    assert colourful(washed[0][~on, 12:15]) > 0.3
    assert colourful(washed[1][live][off[g.springs[live, 2]] & ~st.direct[g.springs[live, 2]]][:, 0, 4:7]) < 0.08

    # One alone, and back.
    st.only(i)
    assert [x["active"] for x in st.layers] == [k == i for k in range(len(st.layers))]
    st.only(i)
    assert all(x["active"] for x in st.layers)
    scene.release()


def test_the_afterglow_is_light():
    """Where the editor's colours warm, and in the layer's hue with layers on,
    however much that layer is tinted."""
    b = Bundle(make_bundle(ROOT / BOARDS[1]))
    g, sim = Graph(b), NativeSim(b)
    st = Status(g, sim, b.header)
    sim.run(20)
    now = sim.tick + 0.5, 30
    belt = ~st.direct
    fired = now[0] - sim.fired_at()
    gates, chains = st.glows(*now)
    want = np.where(fired < 2, 1, np.clip(1 - (fired - 2) / 15, 0, 1)) * ~st.interactive
    assert np.allclose(gates.max(1), want) and 0 < (want > 0).sum() < len(want), "by when it last fired"
    assert (gates[want > 0].argmax(1) == 1).all(), "green, as the running colour is"
    moving = st.fill(*now)[1][belt, :3]
    still = st.fill(now[0] + 1e6, 30)[1][belt, :3]
    assert ((chains[belt].max(1) > 0) >= (np.abs(moving - still).max(1) > 1e-3)).all() and (chains[belt].max(1) == 0).any()
    plain = gates, chains

    st.view["layers"] = True
    for tint in (0, 1):
        for x in st.layers:
            x["tint"] = tint
        gates, chains = st.glows(*now)
        for got, was, layer in ((gates, plain[0], st.gate_layer), (chains[belt], plain[1][belt], st.chain_layer[belt])):
            assert np.allclose(got.max(1), was.max(1)), "as bright as ever"
            for i in np.flatnonzero(got.max(1)):
                if c := st.layers[layer[i]]["colour"]:
                    (hue, was_hue), (s, was_s) = np.transpose([to_hsv(x / x.max())[:2] for x in (got[i], rgb(c) ** 2.2)]).tolist()
                    assert abs(hue - was_hue) < 1e-6 and s >= was_s - 1e-6 and (s > 0) == (was_s > 0), (got[i], c)
    i = int(st.gate_layer[(gates.max(1) > 0).argmax()])
    for how in ("visible", "active"):
        st.layers[i][how] = False
        dark = st.glows(*now)
        assert (dark[0][st.gate_layer == i] == 0).all() and dark[0].any() and not dark[1][belt & (st.chain_layer == i)].any()
        st.layers[i][how] = True

    # Nor more than the editor shows.
    st.view.update(gateStatus=False)
    gates, chains = st.glows(*now)
    assert not gates.any() and chains.any()
    st.view.update(gateStatus=True, beltStatus=False)
    gates, chains = st.glows(*now)
    assert gates.any() and not chains.any()


def test_a_direct_hand_off_goes_with_its_gates():
    b = Bundle(make_bundle(ROOT / BOARDS[2]))
    st = Status(Graph(b), NativeSim(b), b.header)
    st.view["layers"] = True
    a, z = (st.gate_layer[e] for e in st.ends)
    c = np.flatnonzero(st.direct & (a != z))[0]
    for (va, aa), (vz, az), want in [((1, 1), (1, 1), SHOWN), ((0, 1), (1, 1), HIDDEN), ((1, 1), (0, 0), HIDDEN),
                                     ((1, 0), (1, 1), SHOWN), ((1, 0), (1, 0), WASHED)]:
        st.layers[a[c]].update(visible=bool(va), active=bool(aa))
        st.layers[z[c]].update(visible=bool(vz), active=bool(az))
        assert st.layer_states()[1][c] == want


def test_an_editor_that_sends_no_layers():
    b = Bundle(make_bundle(ROOT / BOARDS[0]))
    for k in ("layers", "prefs"):
        b.header.pop(k)
    for k in ("g_gateLayer", "g_chainLayer"):
        b.arrays.pop(k)
    g = Graph(b)
    st = Status(g, NativeSim(b), b.header)
    st.view["layers"] = True
    gates, chains = st.fill(0, 30)
    assert len(st.layers) == 1 and (gates[:, 3] == SHOWN).all() and (chains[:, 3] == SHOWN).all()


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

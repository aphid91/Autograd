"""The native tick against the web's Sim, after every tick, on every save.

    python -m viewer.tests.test_sim            # every case
    python -m viewer.tests.test_sim cpu GameOf # only those whose name matches

Each case runs the web's reference simulation in Node (reference.mjs) and the
same board here, with the same presses and keys, and compares the whole
state each tick: every run's counters and ring, every gate's channels (the
folded Sources' reconstructed ones too), the fire stamps, truthiness bits,
buttons, key queues, the Pixels in paint order, and the totals.
"""

import json
import os
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from zlib import crc32

import numpy as np

from viewer import build_native
from viewer.bundle import Bundle
from viewer.sim import K_BUTTON, K_KEYBOARD, NativeSim

ROOT = Path(__file__).resolve().parents[2]
REFERENCE = Path(__file__).with_name("reference.mjs")


def cases():
    saves = [p for d in (".", "web/saves", "web/presentations") for p in sorted((ROOT / d).glob("*.npz"))]
    for p in saves:
        save = p.relative_to(ROOT).as_posix()
        yield save, {"save": save, "ticks": 240}
    # Belt constants other than the shipped ones reach wakes those cannot.
    for save, v, d in [("cpu.npz", 1, 2), ("cpu.npz", 2, 3), ("Ram2.npz", 3, 1),
                       ("web/presentations/BottomFeeder.npz", 1, 3)]:
        yield f"{save} speed {v} spacing {d}", {"save": save, "ticks": 200, "belts": [v, d]}
    for mode, name in enumerate(("event", "hold", "toggle")):
        for wait in (False, True):
            yield f"button {name}{' waiting' * wait}", {
                "save": "cpu.npz", "ticks": 200, "rig": {"name": "button", "mode": mode, "wait": wait}}
    for wait in (False, True):
        yield f"keyboard{' waiting' * wait}", {
            "save": "cpu.npz", "ticks": 400, "rig": {"name": "keyboard", "wait": wait}}
    for emit in (1e-39, "-0"):
        yield f"reciprocal of {emit}", {
            "save": "cpu.npz", "ticks": 30, "rig": {"name": "reciprocal", "emit": emit}}


def floats(a):
    a = np.array(a)
    a[np.isnan(a)] = np.nan
    return a


def digest(sim, buttons, keyboards):
    """As reference.mjs digest()."""
    def crc(*arrays):
        c = 0
        for a in arrays:
            c = crc32(np.ascontiguousarray(a), c)
        return c
    btn = np.stack([sim.btnEv[buttons], sim.btnOn[buttons], sim.btnHeld[buttons]], 1).astype("f8")
    keys = [np.r_[float(len(q)), q] for q in (sim.keys_waiting(sim.gRow[g]) for g in keyboards)]
    rows, values = sim.screen()
    run, place, value = sim.tokens(0.375)
    chain = sim.bundle.arrays["g_runChain"][run]
    s = sim.stats
    return {
        "runs": crc(np.stack([sim.head, sim.tail, sim.anchor, sim.lastPush, sim.lastPop, sim.runTruth], 1).astype("f8")),
        "rings": crc(sim.enter, floats(sim.payload)),
        "gates": crc(floats(sim.row_state())),
        "stamps": crc(np.stack([sim.fired_at(), sim.truth_at()], 1).astype("f8")),
        "inputs": crc(btn, np.concatenate([np.zeros(0), *keys])),
        "screen": crc(floats(np.c_[rows, values].astype("f8"))),
        "tokens": crc(floats(np.c_[chain, place, value, np.zeros(len(run))].astype("f4")) if len(run) else np.zeros(0)),
        "stats": crc(np.array([s["pushed"], s["popped"], s["destroyed"]], "f8")),
    }


def play(sim, lines, buttons, keyboards):
    """The reference's presses, ticks and checks. A fault, or None."""
    for t, line in enumerate(lines):
        for what, row, arg, took in line["poke"]:
            if getattr(sim, what)(row, arg) != took:
                return f"tick {t}: {what}({row}, {arg}) should return {took}"
        sim.run(1)
        got = digest(sim, buttons, keyboards)
        wrong = [k for k, v in line["crc"].items() if got[k] != v]
        if wrong:
            return f"tick {t}: {', '.join(wrong)} differ"
    return None


def check(name, spec):
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "board.gsim")
        r = subprocess.run(["node", str(REFERENCE), json.dumps(spec), out], capture_output=True, text=True)
        if r.returncode:
            return name, f"the reference failed:\n{r.stderr}", ""
        data = Path(out).read_bytes()
    *lines, end = map(json.loads, r.stdout.split("\n"))
    seen = end["seen"]
    sim = NativeSim(Bundle(data))
    buttons, keyboards = (np.flatnonzero(sim.kind == k) for k in (K_BUTTON, K_KEYBOARD))
    fault = play(sim, lines, buttons, keyboards)
    if not fault and (len(buttons), len(keyboards)) != (end["buttons"], end["keyboards"]):
        fault = "not the same buttons and keyboards"
    if not fault and "rig" in spec and spec["rig"]["name"] != "reciprocal" and not seen["answered"]:
        fault = "vacuous: nothing was ever answered"
    if not fault:
        # A reset is a fresh start, and one sim's state is not another's.
        other = NativeSim(Bundle(data))
        other.run(7)
        sim.reset()
        fault = play(sim, lines[:40], buttons, keyboards)
        fault = fault and f"after a reset, {fault}"
    if not fault:
        # Many ticks in one call are as many calls.
        a, b = NativeSim(Bundle(data)), NativeSim(Bundle(data))
        a.run(500)
        for _ in range(500):
            b.run(1)
        if digest(a, buttons, keyboards) != digest(b, buttons, keyboards):
            fault = "run(500) is not 500 x run(1)"
    s = sim.stats
    return name, fault, (f"{len(lines)} ticks, {sim.G} gates ({sim.K} folded), {sim.N} runs, "
                         f"{seen['answered']} polls answered, {seen['pixels']} pixels lit")


def main():
    want = sys.argv[1:]
    todo = [c for c in cases() if not want or any(w in c[0] for w in want)]
    build_native.ensure()
    # Each case is mostly its own Node process; a few at a time.
    workers = max(1, min(6, (os.cpu_count() or 2) // 2))
    with ThreadPoolExecutor(workers) as pool:
        results = list(pool.map(lambda c: check(*c), todo))
    for name, fault, about in results:
        print(f"FAIL {name}: {fault}" if fault else f"ok   {name}: {about}")
    failed = sum(1 for _, fault, _ in results if fault)
    print(f"{len(results) - failed} of {len(results)} cases identical")
    sys.exit(1 if failed or not results else 0)


if __name__ == "__main__":
    main()

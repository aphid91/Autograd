"""The CUDA physics against the web's WebGPU physics, a step at a time.

    npm install --prefix viewer/tests          # once: Dawn, for Node
    python -m viewer.tests.test_physics        # or with names, as test_sim

A tangle is chaotic, so two solvers that differ in the last bit part within
a second, and comparing long runs says nothing. Instead the web's solver
runs (physics_reference.mjs), and at several moments this loads its whole
state, takes ONE step, and compares with the step the web took: positions,
turns and velocities, thermal kicks included, since both draw the same
random numbers.

Contacts are summed in whatever order the hash filled, so the last bits
differ; the allowance is a ten-thousandth of a cell. Each case also says how
far things moved in that step, so agreement is not two things standing still.
"""

import json
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cupy as cp
import numpy as np

from viewer.bundle import Bundle
from viewer.graph import Graph
from viewer.physics import Physics

ROOT = Path(__file__).resolve().parents[2]
REFERENCE = Path(__file__).with_name("physics_reference.mjs")
TOLERANCE = 1e-4              # cells
SLOTS = 64                    # as physics_reference.mjs: room for every contact

CPU, FEEDER = "cpu.npz", "web/presentations/BottomFeeder.npz"
CASES = {
    "board": dict(save=CPU, at=[0, 5, 200]),
    "tangle": dict(save=CPU, at=[0, 5, 200], scatter=True),
    "big buttons": dict(save=FEEDER, at=[3, 100]),
    "big buttons, tangled": dict(save=FEEDER, at=[100], scatter=True),
    "hot and sized": dict(save=CPU, at=[3, 100], scatter=True, params=dict(
        temperature=5, gateScale=1.6, restScale=0.7, noodleR=0.35, sizeExp=0.8, centre=2)),
    "spacing": dict(save=CPU, at=[3, 100], scatter=True, params=dict(repel=100, repelRange=6, sizeExp=1)),
    "plain": dict(save=CPU, at=[3, 100], scatter=True, params=dict(
        collide=False, bend=0, align=0, relax=0, iterations=2, substeps=4)),
}


def run(spec, out):
    r = subprocess.run(["node", str(REFERENCE), json.dumps(spec), str(out)], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(f"the reference failed:\n{r.stderr}")
    return json.loads(r.stdout)["marks"]


def check(name, spec, out, marks):
    phys = Physics(Graph(Bundle((out / "board.gsim").read_bytes())), slots=SLOTS)
    phys.p.update(spec.get("params", {}))
    # The tables first: what every step reads.
    for table in ("stat", "info", "rest"):
        mine = getattr(phys, table).get()
        theirs = np.fromfile(out / table, mine.dtype)[:mine.size].reshape(mine.shape)
        if table == "stat":
            # Floats to the last bit or so; the ints in them exactly.
            same = np.allclose(mine, theirs, rtol=1e-6, atol=0, equal_nan=True) or np.array_equal(
                mine.view("i4"), theirs.view("i4"))
        else:
            same = np.array_equal(mine, theirs)
        if not same:
            return f"the {table} table differs"

    def load(which):
        return {k: np.fromfile(out / f"{which}.{k}", "f4")[:getattr(phys, k).size].reshape(-1, 4)
                for k in ("pos", "vel", "gs", "gvel")}
    live, worst, moved = phys.info.get()[:, 2] >= 0, 0.0, 0.0
    for i, mark in enumerate(marks):
        before, after = load(f"{i}.before"), load(f"{i}.after")
        for k, v in before.items():
            getattr(phys, k)[:] = cp.asarray(v)
        # The step the web took next: its random numbers and its clock.
        phys.frame, phys.time, phys.space_tick = mark["frame"], mark["time"], 0
        phys.substep(1)
        if int(phys.grid[:phys.H].max()) > SLOTS:
            return f"moment {i}: a hash bucket overflowed"
        dt = float(phys.params()["dt"])
        got = {k: getattr(phys, k).get() for k in after}
        for k, scale in (("pos", 1), ("vel", dt), ("gs", 1), ("gvel", dt)):
            a, b = got[k], after[k]
            if k in ("pos", "vel"):
                a, b = a[live], b[live]
            if not np.isfinite(b[:, :3]).all():
                return f"moment {i}: the web's own {k} is not finite"
            d = np.abs(a[:, :3] - b[:, :3]).max() * scale
            worst = max(worst, float(d))
            if not d < TOLERANCE:
                return f"moment {i}: {k} differs by {d:.2g} cells"
        moved = max(moved, float(np.abs(after["pos"] - before["pos"])[live].max()))
    if moved < 10 * TOLERANCE:
        return "vacuous: nothing moved"
    print(f"ok   {name}: {len(marks)} moments, {phys.nG} gates, {live.sum()} beads; "
          f"a step moves up to {moved:.2g} cells, and differs by {worst:.1g}")
    return None


def main():
    want = sys.argv[1:]
    todo = {n: s for n, s in CASES.items() if not want or any(w in n for w in want)}
    failed = 0
    with tempfile.TemporaryDirectory() as tmp, ThreadPoolExecutor(3) as pool:
        jobs = {}
        for i, (name, spec) in enumerate(todo.items()):
            out = Path(tmp) / str(i)
            out.mkdir()
            jobs[name] = (out, pool.submit(run, spec, out))
        for name, (out, job) in jobs.items():
            fault = check(name, todo[name], out, job.result())
            if fault:
                failed += 1
                print(f"FAIL {name}: {fault}")
    print(f"{len(todo) - failed} of {len(todo)} cases agree")
    sys.exit(1 if failed or not todo else 0)


if __name__ == "__main__":
    main()

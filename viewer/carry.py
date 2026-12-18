"""Keeping the tangle across an edit: where the gates and beads of a new
board should start, given where the old board's had got to.

A gate is the same gate if it is the same machine on the same cells of the
board. A noodle is the same one if it joins the same two ports (or leaves the
one it has). Those stay exactly where they are. What is new starts among its
neighbours: a gate by the nearest gate that stayed, as far off as on the
board; a noodle along a line between its ends.
"""

import numpy as np

from .graph import BEAD_START, CAP, DIRECT, DST, N, NONE, SRC


def rotate(q, v):
    t = 2 * np.cross(q[..., :3], v)
    return v + q[..., 3:] * t + np.cross(q[..., :3], t)


def _gate_keys(g):
    at = np.round((g.gate_xy + g.middle) * 2).astype(int)
    return [(c, *xy, *wh) for c, xy, wh in zip(g.gate_class, at.tolist(), g.gate_wh.astype(int).tolist())]


def _chain_keys(g, gate_keys):
    ends = np.round(np.c_[g.port_at, g.port_normal] * 2).astype(int).tolist()
    port = [(gate_keys[gate], *end, out) for gate, end, out in
            zip(g.port_gate.tolist(), ends, g.port_out.tolist())]
    return [(port[c[SRC]] if c[SRC] != NONE else None, port[c[DST]] if c[DST] != NONE else None)
            for c in g.chains.tolist()]


def carry(old, beads, gates, new):
    """`old`, `new`: Graphs. `beads` (n, 3+), `gates` (n, 8): the old one's
    state, as Physics.read(). Returns (beads, gates, turns, kept) for
    Physics.set_layout(), `kept` the share of the new gates that stayed;
    None if none did."""
    old_keys, new_keys = _gate_keys(old), _gate_keys(new)
    where = {k: i for i, k in enumerate(old_keys)}
    src = np.array([where.get(k, -1) for k in new_keys], int)
    stayed = np.flatnonzero(src >= 0)
    if not len(stayed) or not np.isfinite(gates).all() or not np.isfinite(beads).all():
        return None

    flat = np.c_[new.gate_xy, np.zeros(new.n_gates)].astype("f8")
    at, turns = flat.copy(), np.tile([0.0, 0, 0, 1], (new.n_gates, 1))
    at[stayed], turns[stayed] = gates[src[stayed], :3], gates[src[stayed], 4:8]
    for g in np.flatnonzero(src < 0):
        near = stayed[np.argmin(((flat[stayed] - flat[g]) ** 2).sum(1))]
        turns[g] = turns[near]
        at[g] = at[near] + rotate(turns[near], flat[g] - flat[near])

    gate = new.port_gate
    anchors = at[gate] + rotate(turns[gate], np.c_[new.port_at, np.zeros(new.n_ports)])
    out = new.bead_xyz.astype("f8").copy()
    old_chain = {k: c for k, c in zip(_chain_keys(old, old_keys), old.chains) if k != (None, None)}
    rng = np.random.default_rng(0)
    for key, c in zip(_chain_keys(new, new_keys), new.chains):
        n, first = c[N], c[BEAD_START]
        if c[DIRECT] or not n:
            continue
        was = old_chain.get(key)
        if was is not None and was[N]:
            path = beads[was[BEAD_START]:was[BEAD_START] + was[N], :3]
            if was[N] != n:   # the same noodle, longer or shorter: along the old one
                u = np.linspace(0, was[N] - 1, n)
                path = np.stack([np.interp(u, np.arange(was[N]), path[:, d]) for d in range(3)], 1)
        elif c[SRC] == NONE and c[DST] == NONE:
            continue          # tied to nothing: as it lies on the board
        else:
            a = anchors[c[SRC]] if c[SRC] != NONE else None
            b = anchors[c[DST]] if c[DST] != NONE else None
            step = out[first:first + n] - out[first]
            if a is None:
                path = b + step - step[-1]
            elif b is None:
                path = a + step
            else:
                t = (np.arange(1, n + 1) / (n + 1))[:, None]
                path = a + (b - a) * t
            path = path + rng.normal(0, 0.05, path.shape)   # no two quite in line
        out[first:first + n] = path
        # The slots it may grow into: past its end, a hair apart.
        spare = np.arange(1, c[CAP] - n + 1)
        out[first + n:first + c[CAP]] = path[-1] + np.c_[spare * 0, spare * 0, spare * 0.02]
    return out, at, turns, len(stayed) / new.n_gates

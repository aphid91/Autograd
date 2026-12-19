"""The board as Graph3D's graph: gates, their ports, and chains of beads.

Built by web/graph3d/graph.js and sent in the bundle; this names the tables'
columns. Units are board cells, centred on the board's middle; z is out of
the board. See web/graph3d.md, "The model".

A link is a bead index (>= 0), a port (-2 - port), or NONE.
"""

import numpy as np

NONE = -1
# Columns of `chains`.
RUN, LENGTH, N, CAP, BEAD_START, SRC, DST, RING, DIRECT, REWRITABLE, SPRING_START, SPRING_SLOTS = range(12)


class Graph:
    def __init__(self, bundle):
        a, h = bundle.arrays, bundle.header["graph"]

        def table(name, columns):
            return a["g_" + name].reshape(-1, columns).copy()
        gates = table("gates", 7)
        self.gate_xy, self.gate_wh, self.gate_colour = gates[:, :2], gates[:, 2:4], gates[:, 4:]
        self.gate_ports = table("gatePorts", 2)          # first, count
        self.gate_class = h["classes"]
        ports = table("ports", 5)
        self.port_at, self.port_normal, self.port_rest = ports[:, :2], ports[:, 2:4], ports[:, 4]
        info = table("portInfo", 4)
        self.port_gate, self.port_out, self.port_link, self.port_ch = info.T
        self.chains = table("chains", 12)
        self.run_chain = a["g_runChain"].copy()
        self.bead_xyz = table("beadXYZ", 3)
        self.bead_rest = table("beadRest", 2)            # to prev, to next
        self.bead_prev, self.bead_next = a["g_beadPrev"].copy(), a["g_beadNext"].copy()
        self.bead_chain, self.bead_index = a["g_beadChain"].copy(), a["g_beadIdx"].copy()
        self.bead_live = a["g_beadLive"].astype(bool)
        none = np.zeros(0, "i4")          # a bundle from before layers were sent
        self.gate_layer = np.resize(a.get("g_gateLayer", none), len(gates))
        self.chain_layer = np.resize(a.get("g_chainLayer", none), len(self.chains))
        self.springs = table("springSlot", 4)            # a, b, chain, live
        self.revision = 0                 # goes up with every change of length
        self.extent, self.middle = np.array(h["extent"]), np.array(h["middle"])
        self.item_cap = h["itemCap"]
        self.n_gates, self.n_ports, self.n_beads = len(gates), len(ports), len(self.bead_xyz)

        # One collision sphere per footprint cell, at its centre.
        xy, gate = [], []
        self.sphere_start = np.zeros(self.n_gates, "i4")
        for g, (w, hh) in enumerate(self.gate_wh):
            self.sphere_start[g] = len(gate)
            for y in range(int(hh)):
                for x in range(int(w)):
                    xy.append((x + 0.5 - w / 2, y + 0.5 - hh / 2))
                    gate.append(g)
        self.sphere_xy = np.array(xy, "f4").reshape(-1, 2)
        self.sphere_gate = np.array(gate, "i4")

    # --- rewriting: a chain longer or shorter, in its own slots (graph.js) --------

    def run_caps(self):
        """The most beads each run may have; 0 for one never rewritten."""
        c = self.chains[self.run_chain]
        return np.where(c[:, REWRITABLE] == 1, c[:, CAP], 0)

    def link_chain(self, ci):
        """Everything that follows from a rewritable chain's `N` live beads."""
        _, _, n, cap, s, src, dst, _, _, _, first, slots = self.chains[ci].tolist()
        prev, nxt = self.bead_prev[s:s + cap], self.bead_next[s:s + cap]
        prev[:] = nxt[:] = NONE
        prev[:n], nxt[:n] = np.arange(s - 1, s + n - 1), np.arange(s + 1, s + n + 1)
        prev[0], nxt[n - 1] = -2 - src, -2 - dst
        self.bead_live[s:s + cap] = np.arange(cap) < n
        springs = self.springs[first:first + slots]
        springs[:] = NONE, NONE, ci, 0
        springs[1:n + 1, 0] = springs[:n, 1] = np.arange(s, s + n)
        springs[0, 0], springs[n, 1] = -2 - src, -2 - dst
        springs[:n + 1, 3] = 1
        self.port_link[src], self.port_link[dst] = s, s + n - 1
        self.revision += 1

    def set_length(self, ci, length):
        self.chains[ci, [LENGTH, N]] = length
        self.link_chain(ci)

    def begin_fuse(self, ci):
        """A tile shorter at once, its last bead live until end_fuse()."""
        self.chains[ci, LENGTH] -= 1

    def cancel_fuse(self, ci):
        self.chains[ci, LENGTH] += 1

    def end_fuse(self, ci):
        self.set_length(ci, self.chains[ci, LENGTH])

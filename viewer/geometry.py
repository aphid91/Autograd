"""The scene as GL buffers, written by CUDA straight from the physics
(cuda/geometry.cu). Nothing here passes through the CPU but the colours and
the tokens' places.

`verts` and `segments` are in optix_curves' format, for its renderer to take
as they are: noodles, then ports, then tokens.
"""

import cupy as cp
import numpy as np
from cuda.bindings import runtime as cudart

from .graph import BEAD_START, DST, LENGTH, SPRING_SLOTS, SPRING_START, SRC
from .physics import launch, module

PIECES = 6                    # round segments a spring is drawn in
PORT_R = 0.12
NOODLE, PORT, TOKEN = range(3) # what a segment is part of
GEO = np.dtype([(n, "u4") for n in "nSprings pieces nPorts nTokens tokenSlots portBase portVerts tokenVerts".split()]
               + [(n, "f4") for n in "gateScale noodleR tokenR portR".split()]
               + [(n, "u4") for n in "nGates spare0 spare1 spare2".split()])


def check(result):
    if result[0] != cudart.cudaError_t.cudaSuccess:
        raise RuntimeError(f"CUDA: {result[0]}")
    return result[1:] if len(result) > 2 else result[1] if len(result) > 1 else None


def pack_glow(light, n):
    """(n, 3) linear light, 0 to 1, each as a whole number a float holds
    exactly: three bytes, red the highest, of its square root."""
    if light is None:
        return cp.zeros(n, "f4")
    return cp.asarray((np.rint(np.sqrt(np.clip(light, 0, 1)) * 255) @ [65536, 256, 1]).astype("f4"))


class Shared:
    """A GL buffer of vec4s that CUDA writes."""

    def __init__(self, ctx, count):
        self.count = max(1, count)
        self.gl = ctx.buffer(reserve=self.count * 16)
        self.resource = check(cudart.cudaGraphicsGLRegisterBuffer(
            int(self.gl.glo), cudart.cudaGraphicsRegisterFlags.cudaGraphicsRegisterFlagsWriteDiscard))

    def __enter__(self):
        check(cudart.cudaGraphicsMapResources(1, self.resource, 0))
        ptr, size = check(cudart.cudaGraphicsResourceGetMappedPointer(self.resource))
        memory = cp.cuda.UnownedMemory(int(ptr), int(size), self)
        return cp.ndarray((self.count, 4), "f4", cp.cuda.MemoryPointer(memory, 0))

    def __exit__(self, *_):
        # Queued after the kernels that write it, and GL waits for both.
        check(cudart.cudaGraphicsUnmapResources(1, self.resource, 0))

    def release(self):
        if self.resource is not None:
            check(cudart.cudaGraphicsUnregisterResource(self.resource))
            self.resource = None
            self.gl.release()


class Geometry:
    def __init__(self, ctx, graph, phys):
        self.graph, self.phys = graph, phys
        n_springs, n_ports, n_tokens = len(graph.springs), graph.n_ports, graph.item_cap
        self.n_springs, self.n_ports, self.n_tokens = n_springs, n_ports, n_tokens
        tube_verts = n_springs * (PIECES + 1)
        self.port_verts, self.token_verts = tube_verts, tube_verts + 2 * n_ports
        self.n_verts = self.token_verts + 2 * n_tokens
        starts = (np.arange(n_springs)[:, None] * (PIECES + 1) + np.arange(PIECES)).ravel()
        balls = tube_verts + 2 * np.arange(n_ports + n_tokens)
        segments = np.concatenate([starts, balls]).astype("u4")
        self.n_segments = len(segments)
        self.kinds = np.repeat([NOODLE, PORT, TOKEN], [len(starts), n_ports, n_tokens])
        self.version = 0                  # goes up when the buffers change
        self.segments = ctx.buffer(segments.tobytes() or bytes(4))
        self.verts = Shared(ctx, self.n_verts * 2)
        self.boxes = Shared(ctx, graph.n_gates * 4)

        mod = module("geometry.cu")
        self.k = {n: mod.get_function(n) for n in ("tubes", "ports", "tokens", "boxes")}
        self.springs = cp.asarray(graph.springs.astype("i4")) if n_springs else cp.zeros((1, 4), "i4")
        # In row order, as the kernel reads it: picking columns gives column order.
        chains = np.ascontiguousarray(graph.chains[:, [BEAD_START, LENGTH, SRC, DST]], "i4")
        self.chains = cp.asarray(chains) if len(chains) else cp.zeros((1, 4), "i4")
        self.items = cp.zeros((max(1, n_tokens), 4), "f4")

    def relinked(self, chains=None):
        """After the graph changed these chains' lengths, or any: their
        springs, and where their ends are."""
        g = self.graph
        if chains is None:
            chains = np.arange(len(g.chains))
        c = g.chains[chains]
        if not len(c):
            return
        at = np.concatenate([np.arange(s, s + n) for s, n in c[:, [SPRING_START, SPRING_SLOTS]].tolist()])
        self.springs[cp.asarray(at)] = cp.asarray(g.springs[at])
        self.chains[cp.asarray(np.asarray(chains)), 1] = cp.asarray(c[:, LENGTH])

    def update(self, gate_colour, chain_colour, tokens, noodle_r, token_r, show_ports=True,
               gate_glow=None, chain_glow=None):
        """Write both buffers. Colours are (n, 4) float32, as displayed, w one
        of status.py's SHOWN, HIDDEN, WASHED;
        `tokens` (n, 4): chain, position, value, 0. The glows are status.py's
        glows()."""
        self.version += 1
        ph, k = self.phys, self.k
        n = min(len(tokens), self.n_tokens)
        if n:
            self.items[:n] = cp.asarray(tokens[:n])
        G = np.zeros(1, GEO)
        for name, v in dict(
                nSprings=self.n_springs, pieces=PIECES, nPorts=self.n_ports, nTokens=n, tokenSlots=self.n_tokens,
                portBase=ph.port_base, portVerts=self.port_verts, tokenVerts=self.token_verts,
                gateScale=ph.p["gateScale"], noodleR=noodle_r, tokenR=token_r, portR=PORT_R if show_ports else 0,
                nGates=self.graph.n_gates).items():
            G[name] = v
        G = G[0]
        gates, chains = cp.asarray(gate_colour), cp.asarray(chain_colour)
        gate_glow, chain_glow = pack_glow(gate_glow, len(gates)), pack_glow(chain_glow, len(chains))
        with self.verts as verts:
            launch(k["tubes"], self.n_springs, G, ph.pos, ph.gs, ph.stat, ph.info, self.springs, chains, chain_glow, verts)
            launch(k["ports"], self.n_ports, G, ph.gs, ph.stat, gates, verts)
            launch(k["tokens"], self.n_tokens, G, ph.pos, ph.gs, ph.stat, ph.info, self.chains, self.items, chains, verts)
        with self.boxes as boxes:
            launch(k["boxes"], self.graph.n_gates, G, ph.gs, ph.stat, gates, gate_glow, boxes)

    def release(self):
        cp.cuda.Device().synchronize()
        self.verts.release()
        self.boxes.release()
        self.segments.release()

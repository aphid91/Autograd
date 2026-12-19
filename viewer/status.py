"""What colour everything is, and which layers show: the editor's status
colours, afterglow, truthiness and layer tints, as web/graph3d/status.js works
them out, a whole board at a time. tests/test_status.py holds it to that.

The settings and the layer table come with the board, as the editor had them
when it was sent; the viewer's panel changes its own copy. A save opened from
disk brings no settings, and has the ones there already are. Layers do nothing
while `view["layers"]` is off, as in the editor.

One thing the editor has not got: the afterglow as light, glows().
"""

import numpy as np

from .graph import DIRECT, DST, RUN, SRC
from .look import COLOURS, VIEW
from .sim import K_BUTTON, K_KEYBOARD

BACKGROUND = dict(id=0, name="Background", colour=None, tint=0, visible=True, active=True, label=0, labelDx=0, labelDy=0)

SHOWN, HIDDEN, WASHED = 0, 1, 2      # cuda/geometry.cu
RUNNING, STARVED, BLOCKED = range(3)
HOLD, LEVELS, REF_LENGTH = 2, 16, 10
GREY, AMBER = np.array([0.42, 0.44, 0.48]), np.array([0.95, 0.78, 0.38])


def rgb(hexed):
    return np.array([int(hexed[i:i + 2], 16) / 255 for i in (1, 3, 5)])


def to_hsv(c):
    mx, mn = c.max(-1), c.min(-1)
    d = mx - mn
    r, g, b = np.moveaxis(c, -1, 0)
    with np.errstate(divide="ignore", invalid="ignore"):
        h = np.where(mx == r, ((g - b) / d) % 6, np.where(mx == g, (b - r) / d + 2, (r - g) / d + 4))
        return np.where(d > 0, h / 6 % 1, 0), np.where(mx > 0, d / mx, 0), mx


def from_hsv(h, s, v):
    i = np.floor(h * 6).astype(int) % 6
    f = h * 6 - np.floor(h * 6)
    p, q, t = v * (1 - s), v * (1 - f * s), v * (1 - (1 - f) * s)
    return np.stack([np.choose(i, c) for c in ([v, q, p, p, t, v], [t, v, v, q, p, p], [p, p, t, v, v, q])], -1)


def mix(a, b, k):
    return a + (b - a) * np.asarray(k)[..., None]


def own_heat(at, rate, end):
    """The 3D view's own look: 1 as it acts, to 0 in a moment."""
    return np.clip(1 - (at - end) / max(15, rate * 0.4), 0, 1)


def as_light(c):
    """A colour's hue as light. How dark it was drawn does not matter, and it
    comes out purer: bright light pales on the way to the screen."""
    c = np.asarray(c, float) ** 2.2
    c = c - 0.5 * c.min(-1, keepdims=True)
    return c / np.maximum(c.max(-1, keepdims=True), 1e-6)


class Status:
    def __init__(self, graph, sim, header, look=None):
        """`look`: a look.Look, whose settings the board's are written over."""
        self.graph, self.sim = graph, sim
        self.view, self.colours = (look.view, look.colours) if look else (dict(VIEW), dict(COLOURS))
        prefs = header.get("prefs") or {}
        self.view.update(prefs.get("view", {}))
        self.colours.update(prefs.get("colours", {}))
        table = header.get("layers") or {"list": [BACKGROUND], "showLabels": True}
        self.layers, self.show_labels = table["list"], table["showLabels"]

        at = {layer["id"]: i for i, layer in enumerate(self.layers)}
        self.gate_layer = np.array([at.get(i, 0) for i in graph.gate_layer.tolist()], int)
        c = graph.chains
        self.direct = c[:, DIRECT] == 1
        self.chain_layer = np.array([at.get(i, 0) for i in graph.chain_layer.tolist()], int)
        self.run = c[:, RUN]
        self.ends = [np.where(c[:, k] >= 0, graph.port_gate[np.maximum(c[:, k], 0)] if graph.n_ports else 0, 0)
                     for k in (SRC, DST)]
        self.interactive = np.isin(graph.gate_class, ["Keyboard", "Button"])

    def key(self):
        """Changes whenever a setting does."""
        return repr(self.view), repr(self.colours), repr(self.layers)

    # --- layers -------------------------------------------------------------------

    def only(self, i):
        """Every other layer inactive, or all active again if they were (the
        editor's long press on a layer's name)."""
        alone = all((k == i) == (x["visible"] and x["active"]) for k, x in enumerate(self.layers))
        for k, x in enumerate(self.layers):
            x["active"] = x["active"] or x["visible"] if alone else k == i
        self.layers[i]["visible"] = True

    def layer_states(self):
        """Per gate and per chain: SHOWN, HIDDEN or WASHED."""
        if not self.view["layers"]:
            return np.zeros(self.graph.n_gates), np.zeros(len(self.run))
        state = np.array([HIDDEN if not x["visible"] else SHOWN if x["active"] else WASHED for x in self.layers])
        gates, chains = state[self.gate_layer], state[self.chain_layer]
        if self.direct.any():
            a, b = (gates[end[self.direct]] for end in self.ends)
            chains[self.direct] = np.where((a == HIDDEN) | (b == HIDDEN), HIDDEN, np.where((a == WASHED) & (b == WASHED), WASHED, SHOWN))
        return gates, chains

    def tint(self, layer, colour, is_status):
        """Each colour as its layer has it. `is_status`: one for all, or each."""
        if not self.view["layers"]:
            return colour
        on = np.array([x["visible"] and bool(x["colour"]) and x["tint"] > 0 for x in self.layers])
        k = np.where(on, [x["tint"] for x in self.layers], 0)[layer]
        own = np.array([rgb(x["colour"]) if x["colour"] else (0, 0, 0) for x in self.layers])[layer]
        is_status = np.broadcast_to(is_status, len(layer))
        over = own
        if self.view["layerHue"]:
            hue, sat, _ = to_hsv(own)
            _, s, v = to_hsv(colour)
            locked = from_hsv(hue, np.where(sat < 0.02, 0, s), v)
            over = np.where(is_status[:, None], locked, own)
        out = mix(colour, over, k)
        active = np.array([x["visible"] and x["active"] for x in self.layers])
        least = min(1, self.view["layerSoloMin"])
        if least > 0 and not active.all():
            h, s, v = to_hsv(out)
            lift = is_status & active[layer] & (v < least)
            out[lift] = from_hsv(h, s, np.full(len(v), least))[lift]
        return out

    # --- what everything is doing -------------------------------------------------------

    def gate_states(self):
        """What each gate rests as: RUNNING, STARVED or BLOCKED."""
        f = self.sim
        held = f.row_state()
        values, fed, out_held = held[:, 0:4], held[:, 4:8] > 0, held[:, 12:16] > 0
        channel = np.arange(4)
        blocked = (((f.drains[:, None] >> channel) & 1 == 1) & out_held).any(1)
        fed = fed & (channel < f.nIn[:, None])
        ready = np.where(f.rule == 0, fed.sum(1) == f.nIn, fed.any(1))
        g = np.flatnonzero(f.rule == 2)
        if len(g):
            sel = f.sel.reshape(-1, 3)[g].astype(int)
            took = np.where(values[g, sel[:, 0]] > 0, sel[:, 1], sel[:, 2])
            ready[g] &= held[g, 4 + sel[:, 0]] > 0
            ready[g] &= held[g, 4 + took] > 0
        waits = f.waits == 1
        on = np.where(f.mode == 0, f.btnEv > 0, np.where(f.mode == 1, f.btnHeld > 0, f.btnOn != 0))
        ready &= ~(waits & (f.kind == K_BUTTON)) | on
        k = np.flatnonzero(waits & (f.kind == K_KEYBOARD))
        ready[k] &= f.keyLen[f.keyOf[k]] > 0
        ready |= (f.nIn == 0) & (f.kind != K_KEYBOARD)
        return np.where(blocked, BLOCKED, np.where(ready, RUNNING, STARVED))

    def run_ends(self):
        """The tick each run last acted: a push, a pop, or an item still
        closing up. Only what leaves, with the view's beltActive off."""
        f, h = self.sim, self.sim.bundle.header
        v, d, whole = h["speed"], h["spacing"], self.view["beltActive"]
        end = np.maximum(f.lastPush, f.lastPop) if whole else f.lastPop.copy()
        i = np.flatnonzero(f.head != f.tail)
        head = f.head[i]
        k = f.tail[i] - 1 if whole else head
        ahead = np.maximum(0, f.L[i] - (k - head) * d)
        free = f.enter[f.base[i] + (k & f.mask[i])] + np.ceil(ahead / v) + 1
        anchor = f.lastPop[i] + np.ceil(np.minimum(d, f.L[i]) / v)
        end = end.astype("f8")
        end[i] = np.maximum(end[i], np.maximum(free, anchor))
        return end

    # --- colours ---------------------------------------------------------------------------

    def fade(self, rate):
        """The afterglow's length in ticks."""
        return self.view["statusGlowS"] * rate if self.view["statusGlowTime"] else self.view["statusGlow"]

    def run_fade(self, fade):
        """The same for each run: long ones may take longer."""
        s = self.view["statusSluggish"]
        return fade * (self.sim.L / self.sim.bundle.header["unit"] / REF_LENGTH) ** s if s else fade

    def fill(self, at, rate, own=False):
        """(gates, chains): (n, 4) float32 each, a colour as displayed and how
        its layer shows. `at`: the time in ticks; `rate`: ticks a second;
        `own`: the 3D view's own look in place of the editor's colours."""
        f, g, view = self.sim, self.graph, self.view
        gates, chains = np.zeros((max(1, g.n_gates), 4), "f4"), np.zeros((max(1, len(self.run)), 4), "f4")
        fired = f.fired_at().astype("f8")
        fade = self.fade(rate)

        def level(end, fade):
            """0 to LEVELS: lit while it acts, then fading."""
            since = at - end
            with np.errstate(divide="ignore", invalid="ignore"):
                cooling = np.where(fade > 0, np.maximum(0, np.floor(LEVELS * (1 - (since - HOLD) / fade) + 0.5)), 0)
            return np.where(since < HOLD, LEVELS, cooling)

        def heat(end):
            return own_heat(at, rate, end)
        shade = {k: rgb(c) for k, c in self.colours.items()}
        truth = view["truthiness"] and not own

        def hot(kind, truthy):
            out = np.tile(shade[kind], (len(truthy), 1))
            if truth:
                out[~truthy] = shade[kind + "F"]
            return out

        lvl = heat(fired) if own else level(fired, fade)
        warm = lvl if own else lvl / LEVELS
        plain = np.full(g.n_gates, own or not view["gateStatus"])
        if not view["keysStatus"]:
            plain |= self.interactive
        h = heat(fired)[:, None] if own else 0
        colour = np.minimum(1, g.gate_colour * (0.75 + 0.6 * h) + 0.12 * h).astype("f8")
        if not plain.all():
            state = self.gate_states()
            rest = np.stack([shade["gateRunning"], shade["gateStarved"], shade["gateBlocked"]])[state]
            lit = mix(rest, hot("gateRunning", f.truth_at() != 0), np.where(state == RUNNING, 1, warm))
            colour = np.where(plain[:, None], colour, lit)
        if not own:
            colour = self.tint(self.gate_layer, colour, ~plain)

        noodle = np.tile(GREY, (len(self.run), 1))
        belt, direct = ~self.direct, self.direct
        run = self.run[belt]
        if own:
            k = np.zeros(len(self.run))
            k[belt] = heat(np.maximum(f.lastPush, f.lastPop)[run])
            k[direct] = warm[self.ends[0][direct]]
            noodle = mix(noodle, AMBER, k)
        elif view["beltStatus"]:
            rest = np.where((f.head == f.tail)[:, None], shade["beltEmpty"], shade["beltStalled"])
            lit = mix(rest, hot("beltMoving", f.runTruth != 0), level(self.run_ends(), self.run_fade(fade)) / LEVELS)
            noodle[belt] = lit[run]
            # No belt, so no colour of the editor's: it glows as its source fires.
            noodle[direct] = mix(np.tile(shade["beltEmpty"], (direct.sum(), 1)), shade["beltMoving"],
                                 np.floor(warm[self.ends[0][direct]] * LEVELS + 0.5) / LEVELS)
        if not own and belt.any():
            noodle[belt] = self.tint(self.chain_layer[belt], noodle[belt], view["beltStatus"])

        gates[:g.n_gates, :3], chains[:len(self.run), :3] = colour, noodle
        gates[:g.n_gates, 3], chains[:len(self.run), 3] = self.layer_states()
        return gates, chains

    def glows(self, at, rate, own=False):
        """(gates, chains): (n, 3) float32 each, the linear light everything
        gives off as its afterglow, 1 at most, where fill() only brightens.
        Its hue is the running colour's or, with layers on, the layer's own,
        whatever the tint. None where the editor shows no afterglow either."""
        f, g, view = self.sim, self.graph, self.view
        gates, chains = np.zeros((g.n_gates, 3)), np.zeros((len(self.run), 3))
        fired, belt, direct = f.fired_at().astype("f8"), ~self.direct, self.direct
        run, source = self.run[belt], self.ends[0][direct]

        def level(end, fade):
            """fill()'s, but smooth."""
            with np.errstate(divide="ignore", invalid="ignore"):
                cooling = np.where(fade > 0, np.clip(1 - (at - end - HOLD) / fade, 0, 1), 0)
            return np.where(at - end < HOLD, 1, cooling)[:, None]

        def hot(kind, truth, layer):
            out = np.tile(as_light(rgb(self.colours[kind])), (len(layer), 1))
            if view["truthiness"]:
                out[truth == 0] = as_light(rgb(self.colours[kind + "F"]))
            if view["layers"]:
                has = np.array([bool(x["colour"]) for x in self.layers])[layer]
                hues = as_light([rgb(x["colour"]) if x["colour"] else (0, 0, 0) for x in self.layers])
                out[has] = hues[layer[has]]
            return out
        if own:
            gates = gate = as_light(g.gate_colour) * own_heat(at, rate, fired)[:, None]
            chains[belt] = as_light(AMBER) * own_heat(at, rate, np.maximum(f.lastPush, f.lastPop)[run])[:, None]
            chains[direct] = gate[source]
        else:
            fade = self.fade(rate)
            gate = hot("gateRunning", f.truth_at(), self.gate_layer) * level(fired, fade)
            if view["gateStatus"]:
                gates = gate * (view["keysStatus"] | ~self.interactive)[:, None]
            if view["beltStatus"]:
                chains[belt] = (hot("beltMoving", f.runTruth[run], self.chain_layer[belt])
                                * level(self.run_ends(), self.run_fade(fade))[run])
                chains[direct] = gate[source]
        return tuple(np.where((state == SHOWN)[:, None], x, 0) if len(x) else np.zeros((1, 3))
                     for x, state in zip((gates, chains), self.layer_states()))

"""Every setting of the viewer's: what the panel edits, the scene and the
renderers read, and settings.json remembers between launches.

Three families of them can also be kept by name, as files in
presets/lighting, presets/materials and presets/physics. The rest (the lens,
the path tracer's quality, which colours show) is only remembered.
"""

import json
import math
import os
import re
from dataclasses import dataclass, field, fields
from pathlib import Path

HERE = Path(__file__).resolve().parent
SETTINGS, PRESETS = HERE / "settings.json", HERE / "presets"
FAMILIES = ("lighting", "materials", "physics")
BRDFS = ("diffuse", "glossy", "mirror")      # optix_curves' BRDF_*, in order
DIFFUSE, GLOSSY, MIRROR = range(3)
SENSOR = 24.0                 # mm tall, as a 35 mm camera's

# web/graph3d/physics.js DEFAULTS; what each does is said there.
PHYSICS = dict(
    temperature=0.3, damping=3.0, bend=0.15, align=0.3, substeps=8, iterations=1, speed=1.0, centre=0.0,
    collide=True, relax=0.4, sizeExp=0.0, repel=0.0, repelRange=4.0, repelEvery=8, restEase=0.4,
    gateScale=1.0, restScale=1.0, noodleR=0.2)
# web/graph3d/status.js VIEW_DEFAULTS and STATUS_COLOUR_DEFAULTS.
VIEW = dict(gateStatus=True, beltStatus=True, beltActive=True, statusGlow=15, statusGlowTime=False, statusGlowS=0.5,
            statusSluggish=0, truthiness=False, keysStatus=False, layers=False, layerHue=False, layerSoloMin=0)
COLOURS = dict(gateRunning="#45a854", gateStarved="#c7423d", gateBlocked="#dbb82e", beltMoving="#50a05c",
               beltEmpty="#b04842", beltStalled="#d6b43a", gateRunningF="#4a7fd4", beltMovingF="#4f86c9")


# Where a name is also one of optix_curves' RenderSettings, trace.py copies it
# there. Colours are linear light, but for `background`.

@dataclass
class Lighting:
    sun_direction: tuple = (0.35, 0.55, 0.75)      # towards it; the plain renderer's too
    sun_color: tuple = (1.0, 0.95, 0.88)
    sun_intensity: float = 12.0
    env_sky_nee: bool = False                      # a broad, soft sun
    sun_exp: float = 15.0                          # how sharp that one is
    sky_color_top: tuple = (0.5, 0.6, 0.8)
    sky_color_bottom: tuple = (0.1, 0.09, 0.09)
    show_sky: bool = False                         # behind everything, in place of:
    background: tuple = (0.075, 0.078, 0.094)      # as displayed
    exposure: float = 1.0
    glow: bool = True                              # the afterglow gives light
    glow_scale: float = 2.0
    glow_tokens: bool = False                      # tokens always do
    emission_scale: float = 3.0
    medium_enabled: bool = False                   # haze
    medium_absorption: tuple = (0.30, 0.15, 0.10)
    medium_scattering: tuple = (0.30, 0.30, 0.30)
    medium_density: float = 0.01
    medium_light_distance: float = 10.0


@dataclass
class Materials:
    gate_brdf: int = GLOSSY
    gate_ior: float = 1.5
    noodle_brdf: int = GLOSSY
    noodle_ior: float = 1.5
    token_brdf: int = GLOSSY
    token_ior: float = 1.5
    box_rounding: float = 0.08
    noodle_r: float = 0.2
    token_r: float = 0.3
    show_ports: bool = True


@dataclass
class Lens:
    focal_length: float = 28.4                     # mm
    aperture: float = 0.0                          # the lens's radius, in cells
    focus_on_target: bool = True                   # what the camera turns about
    focal_depth: float = 50.0                      # or this far off, in cells
    fly_speed: float = 0.5                         # of the distance to the target, a second
    turn_speed: float = 2.0                        # radians a second

    @property
    def fov(self):
        """Vertical, radians."""
        return 2 * math.atan(SENSOR / 2 / self.focal_length)


@dataclass
class Quality:
    samples_per_frame: int = 2
    max_bounces: int = 4
    denoise: bool = True
    firefly_clamp: bool = True
    firefly_clamp_max: float = 50.0
    moving_pixels: float = 0.65                    # millions, at most, while the picture changes
    enough: int = 4096                             # samples a pixel, then rest


@dataclass
class Rewriting:
    """Runs that grow and shrink: web/graph3d/rewrite.js REWRITE_DEFAULTS, where
    the why of each is."""
    parks: bool = True                             # grow the smallest full run of a deadlock
    window_ticks: int = 2000                       # without firing, to count as stuck
    tension: bool = False                          # grow what is taut, shrink what is slack
    slack: float = 0.05                            # stretched less than this
    taut: float = 0.3                              # or more than this
    rate: float = 20.0                             # rewrites a second, the whole board
    reads: float = 10.0                            # tension readings a second
    spare: int = 1                                 # places a shrink leaves beyond what the run holds
    max_fill: float = 0.7                          # how full one may leave it, while ticking; 1 is off
    show: bool = False                             # noodles in the colour of what the rules make of them


@dataclass
class Session:
    rate: float = 30.0                             # ticks a second
    own: bool = False                              # the 3D view's own colours, not the editor's
    tracing: bool = False
    moving: bool = True                            # the physics


@dataclass
class Look:
    lighting: Lighting = field(default_factory=Lighting)
    materials: Materials = field(default_factory=Materials)
    physics: dict = field(default_factory=lambda: dict(PHYSICS))
    rewriting: Rewriting = field(default_factory=Rewriting)         # goes with the physics' presets
    lens: Lens = field(default_factory=Lens)
    quality: Quality = field(default_factory=Quality)
    session: Session = field(default_factory=Session)
    view: dict = field(default_factory=lambda: dict(VIEW))          # the editor's view settings
    colours: dict = field(default_factory=lambda: dict(COLOURS))    # and its status colours
    sections: dict = field(default_factory=dict)                    # panel headers: open or not
    presets: dict = field(default_factory=dict)                     # the last one picked, by family

    def data(self):
        return {f.name: plain(getattr(self, f.name)) for f in fields(self)}

    def take(self, data):
        take(self.sections, data.get("sections"), bool)
        take(self.presets, data.get("presets"), str)
        for f in fields(self):
            if f.name not in ("sections", "presets"):
                take(getattr(self, f.name), data.get(f.name))


def plain(part):
    """A part of a Look as JSON has it."""
    values = part if isinstance(part, dict) else vars(part)
    return {k: list(v) if isinstance(v, tuple) else v for k, v in values.items()}


def fits(old, new):
    if isinstance(old, tuple):
        return isinstance(new, (list, tuple)) and len(new) == len(old) and all(fits(0.0, v) for v in new)
    if isinstance(old, str):              # only colours are
        return isinstance(new, str) and bool(re.fullmatch(r"#[0-9a-fA-F]{6}", new))
    if isinstance(old, bool):
        return isinstance(new, bool)
    return isinstance(new, (int, float)) and not isinstance(new, bool) and math.isfinite(new)


def take(part, data, free=None):
    """Set what `data` has of a part, skipping what does not belong: the file
    may be another version's, or edited by hand. `free`: new keys are welcome,
    with values of that type."""
    if not isinstance(data, dict):
        return
    values = part if isinstance(part, dict) else vars(part)
    for k, new in data.items():
        if free:
            if isinstance(new, free):
                values[k] = new
        elif k in values and fits(values[k], new):
            old = values[k]
            if isinstance(old, tuple):
                new = tuple(new)
            elif type(old) in (int, float) and not isinstance(part, dict):
                new = type(old)(new)      # an editor dial of 15 may well be set to 2.5
            values[k] = new


def kept(look, family):
    """What a preset of that family has."""
    data = plain(getattr(look, family))
    if family == "physics":
        data.pop("noodleR", None)         # it follows the materials' noodle_r
        data["rewriting"] = plain(look.rewriting)
    return data


# --- files -------------------------------------------------------------------------

def read(path):
    try:
        data = json.loads(path.read_text("utf8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def write(path, data):
    """All of it or nothing: a crash half way leaves the old file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(".part")
    part.write_text(json.dumps(data, indent=1) + "\n", "utf8")
    os.replace(part, path)


def remembered(path=SETTINGS):
    """The Look as it was left."""
    look = Look()
    look.take(read(path))
    return look


class Memory:
    """Writes a Look down soon after it changes."""

    def __init__(self, look, path=SETTINGS, every=1.0):
        self.look, self.path, self.every = look, path, every
        self.written, self.due = look.data(), every

    def keep(self, dt=math.inf):
        self.due -= dt
        if self.due > 0:
            return
        self.due = self.every
        now = self.look.data()
        if now != self.written:
            self.written = now
            write(self.path, now)


def preset_names(family, folder=PRESETS):
    return sorted((p.stem for p in (folder / family).glob("*.json")), key=str.lower)


def save_preset(look, family, name, folder=PRESETS):
    """Under the name as a file can have it. Raises OSError."""
    name = re.sub(r"[^\w \-()+']", "", name).strip()[:60]
    if not name:
        raise OSError("a preset needs a name")
    write(folder / family / f"{name}.json", kept(look, family))
    look.presets[family] = name


def load_preset(look, family, name="", folder=PRESETS):
    """No name: the defaults. What the file leaves out is as it was by default."""
    for data in (kept(Look(), family), read(folder / family / f"{name}.json") if name else {}):
        take(getattr(look, family), data)
        if family == "physics":
            take(look.rewriting, data.get("rewriting"))
    look.presets[family] = name

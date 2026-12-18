"""Read a board bundle (web/simbundle.js), and make one from an .npz save.

The browser editor sends bundles ready-made; make_bundle() runs the same web
code under Node, for opening a save without a browser.
"""

import json
import struct
import subprocess
from pathlib import Path

import numpy as np

VERSION = 1
MAKE = Path(__file__).resolve().parent / "make_bundle.mjs"


class Bundle:
    """A bundle's header fields and its arrays, by name (read-only views)."""

    def __init__(self, data):
        if len(data) < 12 or data[:4] != b"GSIM":
            raise ValueError("not a board bundle")
        version, size = struct.unpack_from("<II", data, 4)
        if version != VERSION:
            raise ValueError(f"board bundle version {version}, this viewer reads {VERSION}")
        self.header = json.loads(bytes(data[12:12 + size]))
        start = 12 + size
        self.arrays = {
            name: np.frombuffer(data, "<" + kind, count, start + at)
            for name, (kind, at, count) in self.header["arrays"].items()}


def make_bundle(path):
    """The bundle of an .npz save, as bytes."""
    r = subprocess.run(["node", str(MAKE), str(path)], capture_output=True)
    if r.returncode:
        raise RuntimeError(f"could not read {path}:\n{r.stderr.decode(errors='replace')}")
    return r.stdout

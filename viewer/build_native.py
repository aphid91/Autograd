"""Build the native tick, viewer/build/fastsim.dll (.so elsewhere).

    python viewer/build_native.py

viewer/sim.py calls build() by itself whenever the library is missing or
older than its sources, so this rarely needs running by hand. On Windows it
uses the Visual Studio C++ build tools (which CUDA needs too), elsewhere
`c++`. Floating point stays strict: no fast-math, no fused multiply-adds, or
the tick stops matching the web's bit for bit.
"""

import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SOURCES = [HERE / "native" / "fastsim_native.cpp",
           HERE.parent / "web" / "wasm" / "fastsim.c"]
LIB = HERE / "build" / ("fastsim.dll" if os.name == "nt" else "fastsim.so")


def _vcvars():
    pf = os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")
    vswhere = Path(pf) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"
    if vswhere.exists():
        out = subprocess.run(
            [str(vswhere), "-latest", "-products", "*", "-requires",
             "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
             "-property", "installationPath"],
            capture_output=True, text=True).stdout.strip()
        bat = Path(out) / "VC" / "Auxiliary" / "Build" / "vcvars64.bat"
        if out and bat.exists():
            return bat
    raise RuntimeError("no C++ compiler found: install the Visual Studio "
                       "Build Tools with 'Desktop development with C++'")


def build():
    LIB.parent.mkdir(exist_ok=True)
    # Built beside the target and moved into place, so a failed or
    # concurrent build never leaves half a library there.
    with tempfile.TemporaryDirectory(dir=LIB.parent) as tmp:
        out = Path(tmp) / LIB.name
        if os.name == "nt":
            bat = Path(tmp) / "build.bat"
            bat.write_text(
                f'@call "{_vcvars()}" >nul\n'
                f'@cl /nologo /O2 /W3 /fp:precise /std:c++17 /LD /EHsc '
                f'"{SOURCES[0]}" /Fe:"{out}" /Fo:"{tmp}\\\\"\n')
            cmd = ["cmd", "/c", str(bat)]
        else:
            cmd = ["c++", "-O3", "-std=c++17", "-ffp-contract=off", "-shared",
                   "-fPIC", "-fvisibility=hidden", str(SOURCES[0]), "-o", str(out)]
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode or not out.exists():
            raise RuntimeError(f"building {LIB.name} failed:\n{r.stdout}{r.stderr}")
        os.replace(out, LIB)
    return LIB, r.stdout


def ensure():
    """The library's path, built first if missing or older than its sources."""
    if not LIB.exists() or LIB.stat().st_mtime < max(s.stat().st_mtime for s in SOURCES):
        build()
    return LIB


if __name__ == "__main__":
    lib, log = build()
    sys.stdout.write(log)
    print(f"built {lib}")

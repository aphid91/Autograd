# CLAUDE.md

**Gates**: a grid-based factory game. Belts carry numbers between machines
that compute on them.

| folder | what it is |
|---|---|
| [web/](web/) | **The app.** The 2D board editor, the simulation (JS, and C compiled to WebAssembly), the compiler, and Graph3D, the board as a 3D tangle. Read [web/CLAUDE.md](web/CLAUDE.md) before working there. |
| [viewer/](viewer/) | The desktop 3D viewer, in Python, under construction. So far: the native tick. |
| [legacy/](legacy/) | The old desktop app (moderngl + imgui, with the GPU tick, wake lists and folding), archived but runnable. Its design notes are [legacy/CLAUDE.md](legacy/CLAUDE.md). |
| [tools/](tools/) | The web app's build and check scripts. |
| `*.npz` at the root | Boards used as test fixtures, by name, by both the web and legacy tests. |

## legacy/ is archived, but not dead

Do not develop it, but do not delete it or break it either. The web app
still depends on it:

- `tools/export_web_types.py` generates `web/types.json` from
  `legacy/core/cell.py` and `legacy/core/entity.py`, **on every Pages
  deploy**. Those two files are still where machine types are defined.
- `tools/check_web_sim.py` holds the web tick to the legacy CPU tick.
- The `npz`, `placer`, `segtrace` and `stamp` web tests run legacy Python
  as their reference.

## viewer/: the native tick

`viewer/sim.py`'s `NativeSim` is the web's fast tick as a native library,
over numpy views. **`web/wasm/fastsim.c` is the one source for both.**
`viewer/native/fastsim_native.cpp` includes it inside a struct, so its
file-level variables become members and each sim has its own state. Hence
`LOCAL` instead of `static` in that file, and no libc in it.

- **A board arrives as a bundle** (`web/simbundle.js`, read by
  `viewer/bundle.py`): the arrays FastSim's constructor works out, with a
  version number. `viewer/make_bundle.mjs` makes one from an `.npz` in Node.
  Python knows none of the board's rules. The array order C's `init()`
  reads comes from `web/wasmsim.js` and travels in the bundle.
- **Buttons, keyboards and Pixels** are answered in C here (the `host_*`
  functions), where the WebAssembly build calls back into JS. Those hooks
  are under `#ifdef FS_NATIVE`, so they do not change `fastsim.wasm`.
- **Boards start at tick 0.** There is no audio yet (`H_AUDIO` stays 0).
- **The library builds itself** on first use and whenever a source is newer
  (`viewer/build_native.py`: the Visual Studio build tools on Windows). No
  fast-math: the tick has to match the web's bit for bit.
- **`python -m viewer.tests.test_sim`** holds it to the web's `Sim` after
  every tick: every save in the repo, other belt constants, and small rigs
  for buttons and keyboards in every mode. Run it after any change to
  `fastsim.c`, `fastsim.js`, `wasmsim.js` or `simbundle.js`.

To rebuild `fastsim.wasm` without installing LLVM, the `ziglang` pip package
carries clang and `wasm-ld` (`python -m ziglang clang`, `... wasm-ld`).

## What comes next: the rest of the viewer

Agreed direction. Only the tick above is built:

- The web editor stays the only editor. The viewer is a separate Python
  program that shows a board in 3D; nothing in it edits the board.
- The editor sends the board to the viewer over a localhost connection, so
  the editor tab stays open and keeps its undo history and running sim. The
  viewer starts each board at tick 0.
- The editor's JS already builds the sim arrays and the 3D graph, so it
  sends those ready-made, in a versioned format. To open an `.npz` without
  a browser, the viewer runs the same JS through Node. The board rules are
  not ported to Python.
- Physics is a CUDA port of `web/graph3d/physics.js`. Rendering starts as plain
  moderngl, then an OptiX path tracer.
- After that: layers, rewriting runs, audio; later, scripted 3D videos.

## Commands

```bash
bash web/build.sh && python3 -m http.server -d _site 8000   # run the web app
node --test web/tests/*.test.mjs                            # web tests
python tools/check_web_sim.py                               # web tick vs legacy
python tools/export_web_types.py                            # regenerate types.json
python -m viewer.tests.test_sim                             # native tick vs web (numpy, Node, a C++ compiler)

pip install -r legacy/requirements.txt                      # the legacy app
python legacy/app.py
python legacy/test_drive.py
```

A push to the `Web` branch deploys the site to GitHub Pages.

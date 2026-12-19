# CLAUDE.md

**Gates**: a grid-based factory game. Belts carry numbers between machines
that compute on them.

| folder | what it is |
|---|---|
| [web/](web/) | **The app.** The 2D board editor, the simulation (JS, and C compiled to WebAssembly), the compiler, and Graph3D, the board as a 3D tangle. Read [web/CLAUDE.md](web/CLAUDE.md) before working there. |
| [viewer/](viewer/) | The desktop 3D viewer, in Python: the editor sends it boards, and it shows them as a 3D tangle. `python -m viewer`. |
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

## viewer/: the desktop 3D viewer

```bash
pip install -r viewer/requirements.txt     # Python 3.12+, an NVIDIA GPU, a C++ compiler
python -m viewer                           # wait for the editor
python -m viewer cpu.npz                   # or open a save (needs Node)
python -m viewer cpu.npz --shot out.png    # or write a picture, no window
python -m viewer cpu.npz --shot out.png --samples 256   # path traced

pip install -r viewer/requirements-trace.txt   # for path tracing: also the OptiX SDK 9.1
```

The web editor stays the only editor; nothing in the viewer edits a board.

| file | role |
|---|---|
| `app.py` | the window, its keys and its controller |
| `panel.py` | the panel: dials over a `Look`, and its presets |
| `look.py` | every setting, what is remembered of them, and the preset files |
| `scene.py` | one board: tick, physics, what to draw. No window, so tests and videos can drive it |
| `link.py` | the localhost server the editor sends to |
| `bundle.py`, `make_bundle.mjs` | the board format, and making one from an `.npz` in Node |
| `sim.py`, `native/`, `build_native.py` | the tick |
| `graph.py` | the 3D graph's tables, as the bundle brings them |
| `rewrite.py` | runs that grow and shrink: a port of `web/graph3d/rewrite.js` |
| `physics.py`, `cuda/physics.cu` | the physics: a port of `web/graph3d/physics.js` |
| `geometry.py`, `cuda/geometry.cu` | the physics' state into GL buffers to draw |
| `raster.py`, `camera.py` | the plain renderer, and the orbit camera |
| `trace.py` | the path tracer (optional): the same buffers through `optix_curves/` |
| `optix_curves/` | our copy of the OptiX library; its README lists what we changed |
| `status.py` | the editor's colours, and which layers show: `web/graph3d/status.js`, a board at a time |
| `carry.py` | keeping the tangle across an edit |

### The round trip

Board > **Send to 3D viewer** ([web/viewerlink.js](web/viewerlink.js))
packs the board in a worker (`bundleworker.js`) and POSTs it to
`127.0.0.1:27483`. The editor's board, history and sim are untouched.

- **Who may send**: only the editor's origins (`ORIGINS` in `link.py`), and
  only to this machine by address. Any page a browser opens can try the port.
- **Chrome asks the player once** before a site may reach this machine, and
  says no silently if refused, so "not answering" mentions both causes.
- **The format has a version** (`BUNDLE_VERSION` / `VERSION`), checked before
  a board is packed: the site and the viewer update separately.
- **The tangle stays** (`carry.py`): a machine on the same cells and a noodle
  between the same ports keep their place; new ones start beside their
  neighbours. Below a quarter of the machines matching, it is another board.

### The physics

Pass for pass the web's, so **a change to one wants the same change to the
other**; `tests/test_physics.py` compares them a step at a time, running the
web's on this GPU through Node (Dawn). Two differences, neither a change in
what it computes:

- **A gate's contacts are worked out a collision sphere a thread**
  (`solve_spheres`), then summed. The web has one thread do all of a gate's,
  so BottomFeeder's 672-cell space bar holds up every step: 64 ms a frame
  that way, 4 ms this way.
- The web's is tested with roomier hash buckets than it ships. With 8, a
  dense tangle overflows some, and which contacts are dropped depends on the
  GPU's timing: neither version then repeats itself.

### Rewriting runs

Noodles that grow and shrink to fit the tangle, without changing what the
board computes. `web/graph3d.md`, "Slice 2", has the design and the why.

- **The rules are the web's** (`Rewriter`), so change both together:
  `tests/test_rewrite.py` compares every decision, the queue's random order
  included, and the tick's whole state after it.
- **A run is resized on the live tick** (`NativeSim.resize()`,
  `fastsim_native.cpp`), which needs its ring and the wake wheel big enough:
  `Scene` asks for that when it makes the sim (`caps`). The C keeps a second,
  packed copy of a run's length, so writing `sim.L` alone does nothing.
- **The deadlock search is in C++** too, since a window can close every frame.
- **A change of length goes to four places**: the tick, `Graph`, the physics'
  tables and the geometry's. `Rewrites.relink()` is the one way to the last
  two; `in_one_piece()` in the test checks all four.
- **Tension comes back a frame or so late** (`read_tension()`), so nothing
  waits for the GPU. Each reading says when it was taken.
- **Reset** gives every noodle the board's own length and keeps the tangle,
  where the web lays the board out again.

### Colours and layers

The board comes with its layer table and the editor's view settings
(`prefs`), so a board just sent looks as it did there; sending it again
brings them again, over what the viewer's panel changed. A save opened
straight from disk brings none, and keeps the settings there already are.

- **`status.py` is `status.js` in numpy**: change them together.
  `tests/test_status.py` compares every gate and noodle's colour.
- **How a layer shows rides in each colour's w**: shown, hidden, or washed
  out as the editor does an inactive one. `geometry.cu` gives a port its
  gate's and a token its noodle's. Physics takes no notice: what is hidden
  still takes up its place, so hiding a layer moves nothing.
- These bundle fields are only additions, so the version stayed at 2: either
  side may be older than the other.

- **The afterglow is light** (`Status.glows()`), which the editor has no like
  of: what just acted emits, in its layer's hue with layers on, whatever the
  tint. `fill()`'s colours stay the web's. It rides packed in the fourth
  number of a vertex's or box's colour (`pack_glow()`), and both renderers
  read it there.

### Settings and presets

One `Look` (`look.py`) holds every dial. The scene, both renderers, the
camera and the panel share it and read it each frame, so nothing needs
telling of a change. To add a setting: a field there, and a dial in
`panel.py`. A `Lighting` or `Quality` field named as one of `RenderSettings`'
reaches the path tracer by itself.

- `viewer/settings.json` (not in git) is the whole `Look`, as it was left.
  Anything that opens an `App` as a check must give it another file.
- `viewer/presets/{lighting,materials,physics}/NAME.json` are the presets.
  Those in git are for everyone. What a file leaves out is the default.
- Files are read forgivingly: a key or a value that does not belong is
  skipped, so an old file never stops the viewer.

### The geometry

Noodles, ports and tokens are written as one vertex buffer in the format of
`optix_curves` (the path tracer): tapered round segments, a ball being one of no
length. The plain renderer draws that same buffer, so the path tracer takes
it as it is. Gates are boxes in a buffer of their own.

Tables handed to CUDA must be C-contiguous: picking columns out of a numpy
array gives a column-ordered one, which a kernel reads scrambled.

### The path tracer

T turns it on, H holds everything still. `tests/test_trace.py` holds its
pictures to the plain renderer's.

- **It refines by itself** whenever nothing changed since the last frame.
  `trace.py` compares the geometry's `version`, the view and the dials, so
  anything new that shows must reach one of those; and `Scene.advance` must
  leave the geometry alone when nothing moved.
- **The denoiser is what costs**: 5 ms at 960x600, 23 ms at 1080p, against
  about 1 ms a sample. So a changing picture is traced within a budget of
  pixels and scaled to fit, and a still one is done at full size. OptiX's
  upscaling denoiser was tried: it is no quicker for the same output.
- **Gates are a custom primitive** (`optix_curves/boxes.py`), marched to a
  signed distance function in the gate's own frame. To give them another
  shape, change `box_sdf` and `box_gradient`. It must stay convex, or the
  intersector's early way out is wrong.

### The tick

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

## What comes next

Agreed direction:

- Audio; later, 3D videos (`Scene` and `Physics.substep()` keep to a clock the caller gives
  them, for that).

## Commands

```bash
bash web/build.sh && python3 -m http.server -d _site 8000   # run the web app
node --test web/tests/*.test.mjs                            # web tests
python tools/check_web_sim.py                               # web tick vs legacy
python tools/export_web_types.py                            # regenerate types.json
python -m viewer.tests.test_sim                             # native tick vs web
npm install --prefix viewer/tests                           # once, for:
python -m viewer.tests.test_physics                         # CUDA physics vs web
python -m viewer.tests.test_view                            # the viewer's geometry, picture, link
python -m viewer.tests.test_rewrite                         # its rewriting vs the web's
python -m viewer.tests.test_status                          # its colours vs the web's, and its layers
python -m viewer.tests.test_look                            # its settings, presets and controller
python -m viewer.tests.test_trace                           # the path tracer vs the plain renderer

pip install -r legacy/requirements.txt                      # the legacy app
python legacy/app.py
python legacy/test_drive.py
```

A push to the `Web` branch deploys the site to GitHub Pages.

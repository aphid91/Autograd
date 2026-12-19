# optix_curves

> **This is Gates' copy**, taken from Fluoddity at `2c0f0d7`. What differs:
>
> - **Curves are half as thick.** OptiX's curve "width" is a radius; the
>   original passes twice that, so everything there draws at double its radius.
> - **Rounded boxes** (`boxes.py`): `CurveRenderer(ctx, boxes=True)`, then
>   `set_boxes(buffer)`. An instance level now goes over whatever is present.
> - No curves at all is a scene, not an error; `release_geometry()`.
> - The gradient sky uses `sky_color_bottom`, which it used to ignore.
> - The directional sun counts once. Scattered rays used to find it again in
>   the sky, which brightened the picture and made most of its noise.
> - The denoiser's guides are averaged over the samples, not the first one's:
>   its jagged edges used to stay in the picture however long it refined.
> - Glossy surfaces are followed as mirrors at least a quarter of the time,
>   weighted to match: the same picture, with far less speckle in highlights.
> - **Glow**: light a surface gives off as well as being lit, in the fourth
>   number of a vertex's colour (linear curves only: splines keep `dead` there)
>   or a box's, times `glow_scale`. Three bytes, red the highest, of the
>   colour's square root, as a whole number.
> - Settings: `backdrop` (what the camera sees of empty space), `ray_epsilon`,
>   `box_*`. `samples_per_frame` counts in accumulate mode too.

A drop-in OptiX path tracer for arbitrary curve geometry, reading its scene
directly from ModernGL buffers.

Renders large numbers of curves — hair, fibres, filaments, trails, ribbons —
with RT-core acceleration, progressive accumulation, AI denoising, and offline
motion blur. The renderer has no opinion about what the curves represent: it
takes three buffers and a camera, and hands back a linear HDR texture.

Extracted from the Fluoddity3D particle renderer and made geometry-agnostic.

---

## Requirements

- An RTX GPU (RT cores) with a current NVIDIA driver
- OptiX SDK 9.x headers — found automatically on Windows, or set `OPTIX_PATH`
- Python packages: `optix`, `cupy`, `cuda-bindings`, `moderngl`, `numpy`
- `imgui-bundle` only if you use the optional settings panel

`CurveRenderer.is_available()` reports whether all of this is present, without
raising, so an application can degrade gracefully.

---

## Quick start

```python
from optix_curves import CurveRenderer, CurveScene, Camera, RenderSettings

scene = CurveScene()
scene.add_strand(points, radii=0.01, color=(0.9, 0.2, 0.2))   # (N,3) polyline
buffers = scene.upload(ctx)

renderer = CurveRenderer(ctx)
renderer.set_geometry(*buffers)

camera = Camera(position=(0, 0, -5))
texture = renderer.render(1280, 720, camera, RenderSettings())
```

The returned texture is **linear HDR** (`rgba16f`). Tonemapping and gamma are
the host application's business — see `demo/helix.py` for an ACES + sRGB blit.

Run the demo:

```bash
python -m demo.helix                      # realtime viewer, ~2M segments
python -m demo.helix --offline out.png    # one motion-blurred frame
```

---

## Geometry format

Scenes are three (optionally four) GPU buffers. `CurveScene` is a convenience
builder; a project generating geometry in a compute shader should skip it and
supply its own buffers in this layout.

**Vertex buffer** — 8 floats per control point:

| offset | meaning |
|-------:|---------|
| 0,1,2  | position xyz (world space) |
| 3      | radius (world units) |
| 4,5,6  | color rgb (linear) |
| 7      | reserved |

**Segment buffer** — one `uint32` per segment: the index of that segment's
first control point. This is OptiX's index buffer verbatim. Because each
segment names its own start, **strands may have any number of segments**, and
strands of different lengths share one buffer with no special casing.

A strand of `n` control points contributes `n - 1` segments:

```
vertices  v0   v1   v2   v3
segments  [0,  1,   2]          -> v0-v1, v1-v2, v2-v3
```

**Strand buffer** (optional) — one `uint32` per segment giving its strand id.
Needed only for per-strand materials.

**Strand material buffer** (optional) — one packed `uint32` per *strand*.

Color and radius are **interpolated along each segment** using OptiX's curve
parameter, so tapers and color ramps need no extra data — just author
different values at the two ends. Per-segment constants are the degenerate
case where both ends agree.

A **sphere** is a segment whose two control points coincide; the radius still
applies. `CurveScene.add_sphere()` does this.

### Materials

```python
from optix_curves import pack_material, BRDF_GLOSSY

mat = pack_material(BRDF_GLOSSY, ior=1.6)      # per strand
emissive = pack_material(emissive=True)         # color becomes radiance
```

Packed into a `uint32`: bits 0–1 BRDF (diffuse/glossy/mirror), bit 2 emissive,
bits 8–15 quantized IOR. Bits 3–7 and 16–31 are free for future use (roughness,
light group) without changing the buffer format.

Strands without a material use `RenderSettings.default_brdf`.

---

## Rendering modes

**Realtime** — `render()` each frame. With `accumulate=False` it restarts and
traces `samples_per_frame` samples; with `accumulate=True` it adds one sample
per frame to a refining image. Call `reset_accumulation()` when the camera or
geometry changes.

**Offline / motion blur** — split one frame into temporal substeps. The caller
advances its animation between substeps; all substeps accumulate into one
buffer, so movement integrates into true motion blur:

```python
renderer.render_offline_begin(OfflineSettings(substeps=16, spp_per_substep=8))
for i in range(16):
    update_geometry(i)                    # rewrite the vertex buffer
    renderer.mark_geometry_dirty()
    renderer.render_offline_substep(camera, settings)
texture = renderer.render_offline_finish()
```

**Accumulation slots** — several independent images can refine in parallel
(the two eyes of a stereo pair occupy the same pixels but see different
cameras). `render(..., accum_slot=n)`, or `set_accum_slot(n)` to select one
persistently; passing `None` keeps the current slot.

---

## Updating geometry

The renderer registers your buffers with CUDA and reads them **in place**.
Rewriting their contents — from the CPU or a compute shader — needs no API
call, only `mark_geometry_dirty()` so the BVH is rebuilt:

```python
vertex_buffer.write(new_data)     # or a compute shader writes it
renderer.mark_geometry_dirty()
```

Call `set_geometry()` again only when the buffer *objects* change (different
size, reallocated), since that re-registers them with CUDA.

Static geometry costs nothing per frame: the BVH is built once and reused.

---

## Optional SDF backdrop

Curves in a void read flat — a ground plane gives shadows somewhere to land:

```python
from optix_curves import ground_plane
renderer = CurveRenderer(ctx, sdf_scene=ground_plane(y=-8.0, extent=60.0))
```

Any signed distance function works; see `sdf_scene.py` for the contract
(`sdf_scene`, `sdf_get_albedo`, `sdf_get_ior` in CUDA source). OptiX forbids
mixing curve and custom-primitive geometry in one acceleration structure, so
an SDF scene builds a second GAS combined via an IAS. **Omit it and that
machinery is skipped entirely** — a bare curve GAS, zero cost.

---

## Settings and UI

All parameters live in one `RenderSettings` dataclass — serializable,
diffable, interpolatable for animation. The optional ImGui panel edits it and
reports whether a change invalidated the accumulated image:

```python
from optix_curves.ui import RenderSettingsPanel
panel = RenderSettingsPanel()
if panel.draw(settings, camera=cam, orbit=orbit, renderer=renderer):
    renderer.reset_accumulation()
```

---

## Camera

`Camera` holds position plus yaw/pitch and produces the pinhole basis.
`OrbitController` gives WASD/QE/scroll orbiting; `GamepadController` gives
twin-stick flying. Both are optional — a host driving the camera itself only
needs an object exposing `basis(aspect, fov)` and `lens_basis()`.

---

## Launch parameters

`params.py` generates **both** the numpy dtype and the CUDA `struct Params`
from one table, so the host and device layouts cannot drift. A mismatch here
does not raise — it silently feeds garbage to the GPU — so the generated
struct also carries a `static_assert` on its size.

To add a parameter: add one `F(...)` entry to `PARAM_FIELDS`, then use it in
the shader. Offsets, padding and the struct declaration follow automatically.

```bash
python -m optix_curves.params     # print the offset table and struct
```

---

## Performance

Measured on an RTX 5060, 2.0M curve segments, 1280x720:

| operation | time |
|---|---|
| BVH build (full rebuild) | ~30 ms |
| path trace, 1 spp | ~2 ms |
| offline, 8 substeps x 6 spp, denoised, 960x640 | ~5.9 s |

The BVH is rebuilt only when geometry is marked dirty, so static scenes pay it
once. `ctx.finish()` before each CUDA map is a full GL pipeline stall — correct,
but worth knowing if the host application is GL-heavy.

---

## Module map

| file | role |
|---|---|
| `renderer.py` | `CurveRenderer` — pipeline, BVH, accumulation, denoiser, offline |
| `geometry.py` | buffer format, `CurveScene` builder, material packing |
| `params.py` | launch-params layout; generates the dtype **and** the CUDA struct |
| `cuda_src.py` | OptiX device code: raygen, closest-hit, BRDFs, sky |
| `sdf_scene.py` | optional SDF backdrop; empty by default |
| `camera.py` | camera, orbit controller, gamepad controller |
| `settings.py` | `RenderSettings`, `OfflineSettings` |
| `ui.py` | optional ImGui panel |
| `interop.py` | GL↔CUDA buffer registration, NVRTC compilation |

"""CurveRenderer — OptiX path tracer for arbitrary curve geometry.

Reads curve geometry from ModernGL buffers via GL-CUDA interop, builds a GAS
over round linear curve primitives, and path traces into a GL texture with
progressive sample accumulation and optional AI denoising.

The renderer knows nothing about what the curves represent. Geometry arrives
as three buffers in the format documented in :mod:`optix_curves.geometry`; the
host application owns them and may rewrite them from a compute shader between
frames without the renderer copying anything to the CPU.

Three rendering paths share one accumulation buffer:

- :meth:`render` — one frame, N samples. The realtime path.
- :meth:`render_offline_begin` / :meth:`render_offline_substep` /
  :meth:`render_offline_finish` — multi-substep motion blur.
- accumulation *slots*, which let several independent images (e.g. the two
  eyes of a stereo pair) progressively accumulate without interfering.
"""

from __future__ import annotations

import math
import os

import numpy as np

# OptiX / CUDA are optional. cupy can fail with things other than ImportError
# (it probes for a CUDA 'bin' directory that need not exist), so catch
# BaseException and let is_available() gate every real use of these names.
_OPTIX_IMPORT_ERROR = None
_OPTIX_AVAILABLE = None
try:
    import optix
    import cupy as cp
    from cuda.bindings import runtime as cudart
except BaseException as _e:  # noqa: BLE001
    optix = None
    cp = None
    cudart = None
    _OPTIX_IMPORT_ERROR = _e

import moderngl

from .interop import (
    check_cuda,
    register_gl_buffer,
    map_resource,
    unmap_resource,
    unregister_resource,
    compile_ptx,
    aligned_dtype,
    to_device,
)
from .cuda_src import (
    build_source,
    RESOLVE_TO_HALF_CUDA_SRC,
    RESOLVE_CUDA_SRC,
)
from .boxes import BOX_BOUNDS_CUDA_SRC
from .geometry import VERTEX_STRIDE, CURVE_LINEAR, CURVE_QUADRATIC_BSPLINE
from .params import PARAMS_DTYPE, PARAMS_SIZE
from .settings import RenderSettings


class CurveRenderer:
    """Path-trace curve geometry with OptiX RT cores.

    Args:
        ctx: ModernGL context (must be current).
        sdf_scene: Optional :class:`~optix_curves.sdf_scene.SDFScene` backdrop.
            When omitted no SDF geometry is built and it costs nothing.
        boxes: Also draw rounded boxes: see :meth:`set_boxes`.
        log_level: OptiX log verbosity (0 silent, 4 most verbose).

    Usage::

        renderer = CurveRenderer(ctx)
        renderer.set_geometry(vertex_buf, segment_buf, strand_buf, material_buf)
        tex = renderer.render(width, height, camera, settings)
    """

    def __init__(self, ctx, sdf_scene=None, log_level=3, boxes=False):
        if not self.is_available():
            raise RuntimeError(
                f"OptiX is not available: {_OPTIX_IMPORT_ERROR}")

        self._ctx = ctx
        self._sdf_scene = sdf_scene
        self._boxes_enabled = boxes

        # Curve basis. Set before _build_pipeline(), which bakes it into the
        # primitive-type flags and the built-in intersector module.
        self._curve_type = CURVE_LINEAR

        # -- geometry (set via set_geometry) --
        self._vertex_buffer = None
        self._segment_buffer = None
        self._strand_buffer = None
        self._material_buffer = None
        self._vertex_res = None
        self._segment_res = None
        self._strand_res = None
        self._material_res = None
        self._box_buffer = None
        self._box_res = None
        self._box_count = 0
        self._segment_count = 0
        self._vertex_count = 0
        # Geometry size the acceleration structure was last built at.
        # A change means the pooled build memory cannot be reused, so it
        # is returned to the driver rather than retained - see
        # _release_accel_memory().
        self._last_accel_size = None
        self._geometry_dirty = True

        # -- display (PBO + texture, sized lazily) --
        self._pbo = None
        self._tex = None
        self._pbo_res = None
        self._render_width = 0
        self._render_height = 0

        # -- acceleration structures --
        self._gas_handle = None
        self._d_gas = None
        self._d_temp = None
        self._d_curve_widths = None    # de-interleaved widths for the build
        self._traversable_handle = None
        # SDF: separate GAS combined with the curve GAS through an IAS.
        self._sdf_gas_handle = None
        self._d_sdf_gas = None
        self._d_sdf_temp = None
        self._d_sdf_aabb = None
        self._d_box_gas = None
        self._d_box_temp = None
        self._d_box_bounds = None
        self._d_ias = None
        self._d_ias_temp = None
        self._d_instances = None

        # -- accumulation --
        self._d_accum = None
        self._d_albedo = None
        self._d_normal = None
        self._sample_count = 0
        self._accum_width = 0
        self._accum_height = 0
        self._active_accum_slot = 0
        self._accum_slots = {}

        # -- denoiser --
        self._denoiser = None
        self._denoiser_width = 0
        self._denoiser_height = 0
        self._d_denoiser_state = None
        self._d_denoiser_scratch = None
        self._denoiser_state_size = 0
        self._denoiser_scratch_size = 0
        self._d_resolved = None
        self._d_denoised = None
        self._d_mean_albedo = None
        self._d_mean_normal = None

        # -- photosphere --
        self._photo_cuda_array = None
        self._photo_tex_obj = 0
        self._photo_avg = (0.0, 0.0, 0.0)
        self._photo_loaded = False

        # -- offline session --
        self._offline_active = False
        self._offline_width = 0
        self._offline_height = 0
        self._offline_denoise = False
        self._offline_substeps_done = 0
        self._offline_spp_per_substep = 0

        # RNG decorrelation counter; monotonic, never reset.
        self._global_frame_counter = 0

        # Timing, refreshed each build / render.
        self.last_gas_ms = 0.0
        self.last_render_ms = 0.0

        # Initialize the CUDA primary context before any interop calls.
        cp.zeros(1)

        def _log_cb(level, tag, msg):
            print(f"[OptiX {level:>2}][{tag:>12}]: {msg}")

        self._octx = optix.deviceContextCreate(
            0, optix.DeviceContextOptions(
                logCallbackFunction=_log_cb, logCallbackLevel=log_level))

        self._ptx = self._compile()
        self._pipeline, self._groups = self._build_pipeline()
        self._sbt, self._sbt_mem = self._build_sbt()

        self._d_params = cp.empty(PARAMS_SIZE, dtype=cp.uint8)

        self._stream_obj = check_cuda(cudart.cudaStreamCreate())
        self._stream = int(self._stream_obj)

        self._evt_gas_start = check_cuda(cudart.cudaEventCreate())
        self._evt_gas_end = check_cuda(cudart.cudaEventCreate())
        self._evt_render_start = check_cuda(cudart.cudaEventCreate())
        self._evt_render_end = check_cuda(cudart.cudaEventCreate())

        self._resolve_to_half_kernel = cp.RawKernel(
            RESOLVE_TO_HALF_CUDA_SRC, "resolve_to_half")
        self._resolve_kernel = cp.RawKernel(RESOLVE_CUDA_SRC, "resolve")
        self._box_bounds_kernel = cp.RawKernel(
            BOX_BOUNDS_CUDA_SRC, "box_bounds")

        err, props = cudart.cudaGetDeviceProperties(0)
        if err == cudart.cudaError_t.cudaSuccess:
            name = props.name
            if isinstance(name, bytes):
                name = name.decode().rstrip("\x00")
            print(f"CurveRenderer: CUDA device: {name}")

    # ------------------------------------------------------------------
    # Compilation and pipeline
    # ------------------------------------------------------------------

    @property
    def _sdf_enabled(self):
        return self._sdf_scene is not None

    @property
    def _instanced(self):
        """Whether there is more than curves, so an IAS over several GAS."""
        return self._sdf_enabled or self._boxes_enabled

    def _compile(self):
        """Load pre-compiled PTX if present, else compile via NVRTC."""
        ptx_path = os.path.join(os.path.dirname(__file__), "curves.ptx")
        if os.path.isfile(ptx_path) and self._sdf_scene is None:
            with open(ptx_path, "rb") as f:
                ptx = f.read()
            print(f"CurveRenderer: loaded pre-compiled PTX ({len(ptx)} bytes)")
            return ptx

        print("CurveRenderer: compiling PTX via NVRTC...")
        src = build_source(
            self._sdf_scene.cuda_source() if self._sdf_scene else None)
        ptx = compile_ptx(src)
        print(f"CurveRenderer: PTX compiled ({len(ptx)} bytes)")
        return ptx

    @property
    def curve_type(self):
        """Active curve basis: CURVE_LINEAR or CURVE_QUADRATIC_BSPLINE."""
        return self._curve_type

    @curve_type.setter
    def curve_type(self, value):
        """Switch the curve basis, rebuilding the pipeline if it changed.

        The basis is baked into the pipeline's primitive-type flags and the
        built-in intersector module, so this is not a per-frame uniform: it
        costs a pipeline rebuild plus a GAS rebuild. Cheap enough to sit behind
        a checkbox, far too expensive to set every frame — hence the guard.
        """
        value = int(value)
        if value == self._curve_type:
            return
        self._curve_type = value
        self._pipeline, self._groups = self._build_pipeline()
        self._sbt, self._sbt_mem = self._build_sbt()
        self._invalidate_accel()

    @property
    def _optix_curve_type(self):
        """The OptiX PrimitiveType for the active basis."""
        if self._curve_type == CURVE_QUADRATIC_BSPLINE:
            return optix.PrimitiveType.PRIMITIVE_TYPE_ROUND_QUADRATIC_BSPLINE
        return optix.PrimitiveType.PRIMITIVE_TYPE_ROUND_LINEAR

    def _build_pipeline(self):
        """Create the OptiX pipeline: raygen, two miss programs, hit groups.

        Curves use whichever built-in round intersector :attr:`curve_type`
        selects. The SDF, when present, adds a custom-primitive hit group and
        forces IAS traversal (a GAS cannot mix curve and custom geometry).
        """
        if self._curve_type == CURVE_QUADRATIC_BSPLINE:
            prim_flags = int(
                optix.PRIMITIVE_TYPE_FLAGS_ROUND_QUADRATIC_BSPLINE)
        else:
            prim_flags = int(optix.PRIMITIVE_TYPE_FLAGS_ROUND_LINEAR)
        if self._instanced:
            prim_flags |= int(optix.PRIMITIVE_TYPE_FLAGS_CUSTOM)
            trav_flags = int(optix.TRAVERSABLE_GRAPH_FLAG_ALLOW_ANY)
        else:
            trav_flags = int(optix.TRAVERSABLE_GRAPH_FLAG_ALLOW_SINGLE_GAS)

        pco = optix.PipelineCompileOptions(
            usesMotionBlur=False,
            traversableGraphFlags=trav_flags,
            numPayloadValues=8,
            numAttributeValues=2,
            exceptionFlags=int(optix.EXCEPTION_FLAG_NONE),
            pipelineLaunchParamsVariableName="params",
            usesPrimitiveTypeFlags=prim_flags,
        )
        mco = optix.ModuleCompileOptions(
            maxRegisterCount=optix.COMPILE_DEFAULT_MAX_REGISTER_COUNT,
            optLevel=optix.COMPILE_OPTIMIZATION_DEFAULT,
            debugLevel=optix.COMPILE_DEBUG_LEVEL_DEFAULT,
        )
        module, _ = self._octx.moduleCreate(mco, pco, self._ptx)

        rg_desc = optix.ProgramGroupDesc()
        rg_desc.raygenModule = module
        rg_desc.raygenEntryFunctionName = "__raygen__rg"
        (rg,), _ = self._octx.programGroupCreate([rg_desc])

        ms_desc = optix.ProgramGroupDesc()
        ms_desc.missModule = module
        ms_desc.missEntryFunctionName = "__miss__radiance"
        (ms_rad,), _ = self._octx.programGroupCreate([ms_desc])

        ms2_desc = optix.ProgramGroupDesc()
        ms2_desc.missModule = module
        ms2_desc.missEntryFunctionName = "__miss__occlusion"
        (ms_occ,), _ = self._octx.programGroupCreate([ms2_desc])

        # Curve hit group: built-in intersector + our closest-hit.
        bis = optix.BuiltinISOptions()
        bis.builtinISModuleType = self._optix_curve_type
        bis.buildFlags = int(
            optix.BUILD_FLAG_PREFER_FAST_TRACE
            | optix.BUILD_FLAG_ALLOW_RANDOM_VERTEX_ACCESS
        )
        curve_is_module = self._octx.builtinISModuleGet(mco, pco, bis)

        hg_curve_desc = optix.ProgramGroupDesc()
        hg_curve_desc.hitgroupModuleCH = module
        hg_curve_desc.hitgroupEntryFunctionNameCH = "__closesthit__curve"
        hg_curve_desc.hitgroupModuleIS = curve_is_module
        # Built-in IS: leaving the IS entry-function name unset tells OptiX to
        # use the built-in intersector.
        if self._curve_type == CURVE_QUADRATIC_BSPLINE:
            # Splines need to discard segments bridging a strand break; the
            # linear basis seals those geometrically and pays nothing here.
            hg_curve_desc.hitgroupModuleAH = module
            hg_curve_desc.hitgroupEntryFunctionNameAH = "__anyhit__curve"
        (hg_curve,), _ = self._octx.programGroupCreate([hg_curve_desc])

        groups = [rg, ms_rad, ms_occ, hg_curve]

        if self._sdf_enabled:
            hg_sdf_desc = optix.ProgramGroupDesc()
            hg_sdf_desc.hitgroupModuleCH = module
            hg_sdf_desc.hitgroupEntryFunctionNameCH = "__closesthit__sdf"
            hg_sdf_desc.hitgroupModuleIS = module
            hg_sdf_desc.hitgroupEntryFunctionNameIS = "__intersection__sdf"
            (hg_sdf,), _ = self._octx.programGroupCreate([hg_sdf_desc])
            groups.append(hg_sdf)

        if self._boxes_enabled:
            hg_box_desc = optix.ProgramGroupDesc()
            hg_box_desc.hitgroupModuleCH = module
            hg_box_desc.hitgroupEntryFunctionNameCH = "__closesthit__box"
            hg_box_desc.hitgroupModuleIS = module
            hg_box_desc.hitgroupEntryFunctionNameIS = "__intersection__box"
            (hg_box,), _ = self._octx.programGroupCreate([hg_box_desc])
            groups.append(hg_box)

        max_trace_depth = 2  # primary + shadow
        plo = optix.PipelineLinkOptions()
        plo.maxTraceDepth = max_trace_depth
        pipeline = self._octx.pipelineCreate(pco, plo, groups, "")

        stack = optix.StackSizes()
        for g in groups:
            optix.util.accumulateStackSizes(g, stack, pipeline)
        dc_trav, dc_state, cc = optix.util.computeStackSizes(
            stack, max_trace_depth, 0, 0)
        # The last is how deep the graph goes: an IAS over a GAS is two.
        pipeline.setStackSize(dc_trav, dc_state, cc, 2 if self._instanced else 1)

        return pipeline, groups

    def _build_sbt(self):
        """Build the shader binding table.

        Hit-group record 0 is curves; then the SDF and the boxes, whichever
        are present. The IAS assigns each instance the matching SBT offset.
        """
        rg, ms_rad, ms_occ = self._groups[:3]
        hit_groups = self._groups[3:]

        hdr = f"{optix.SBT_RECORD_HEADER_SIZE}B"
        dtype = aligned_dtype(["header"], [hdr], optix.SBT_RECORD_ALIGNMENT)

        h_rg = np.zeros(1, dtype=dtype)
        optix.sbtRecordPackHeader(rg, h_rg)

        h_ms0 = np.zeros(1, dtype=dtype)
        h_ms1 = np.zeros(1, dtype=dtype)
        optix.sbtRecordPackHeader(ms_rad, h_ms0)
        optix.sbtRecordPackHeader(ms_occ, h_ms1)
        h_ms = np.concatenate([h_ms0, h_ms1])

        records = []
        for group in hit_groups:
            record = np.zeros(1, dtype=dtype)
            optix.sbtRecordPackHeader(group, record)
            records.append(record)
        h_hg = np.concatenate(records)

        d_rg = to_device(h_rg)
        d_ms = to_device(h_ms)
        d_hg = to_device(h_hg)

        sbt = optix.ShaderBindingTable(
            raygenRecord=d_rg.ptr,
            missRecordBase=d_ms.ptr,
            missRecordStrideInBytes=dtype.itemsize,
            missRecordCount=2,
            hitgroupRecordBase=d_hg.ptr,
            hitgroupRecordStrideInBytes=dtype.itemsize,
            hitgroupRecordCount=len(records),
        )
        return sbt, (d_rg, d_ms, d_hg)  # keep device memory alive

    def reload_shaders(self):
        """Recompile the CUDA source and rebuild the pipeline (hot reload)."""
        import importlib
        from . import sdf_scene as _sdf_mod
        from . import cuda_src as _cuda_mod

        importlib.reload(_sdf_mod)
        importlib.reload(_cuda_mod)

        src = _cuda_mod.build_source(
            self._sdf_scene.cuda_source() if self._sdf_scene else None)
        self._ptx = compile_ptx(src)
        self._pipeline, self._groups = self._build_pipeline()
        self._sbt, self._sbt_mem = self._build_sbt()
        self._invalidate_accel()
        print("CurveRenderer: hot reload complete")

    # ------------------------------------------------------------------
    # Geometry
    # ------------------------------------------------------------------

    def set_geometry(self, vertex_buffer, segment_buffer,
                     strand_buffer=None, material_buffer=None,
                     segment_count=None, vertex_count=None):
        """Bind the curve geometry buffers.

        The buffers stay owned by the caller and are read in place by CUDA;
        rewriting their contents (e.g. from a compute shader) needs no call
        here, only :meth:`mark_geometry_dirty` so the GAS is rebuilt.

        Args:
            vertex_buffer: Control points, ``VERTEX_STRIDE`` floats each.
            segment_buffer: ``uint32`` first-control-point index per segment.
            strand_buffer: Optional ``uint32`` strand id per segment. Required
                for per-strand materials.
            material_buffer: Optional packed ``uint32`` material per strand.
            segment_count: Segment count. Inferred from the buffer size if omitted.
            vertex_count: Control-point count. Inferred if omitted.
        """
        if segment_count is None:
            segment_count = segment_buffer.size // 4
        if vertex_count is None:
            vertex_count = vertex_buffer.size // (4 * VERTEX_STRIDE)

        if strand_buffer is not None and material_buffer is None:
            raise ValueError(
                "material_buffer is required when strand_buffer is given")

        self._release_geometry_registration()

        self._vertex_buffer = vertex_buffer
        self._segment_buffer = segment_buffer
        self._strand_buffer = strand_buffer
        self._material_buffer = material_buffer
        self._segment_count = int(segment_count)
        self._vertex_count = int(vertex_count)

        ro = cudart.cudaGraphicsRegisterFlags.cudaGraphicsRegisterFlagsReadOnly
        self._vertex_res = register_gl_buffer(vertex_buffer, ro)
        self._segment_res = register_gl_buffer(segment_buffer, ro)
        if strand_buffer is not None:
            self._strand_res = register_gl_buffer(strand_buffer, ro)
            self._material_res = register_gl_buffer(material_buffer, ro)

        self._invalidate_accel()

    def set_boxes(self, box_buffer, count=None):
        """Bind the rounded boxes (format in :mod:`optix_curves.boxes`).

        Owned by the caller and read in place, as :meth:`set_geometry`'s
        buffers are. Needs ``CurveRenderer(boxes=True)``.
        """
        if not self._boxes_enabled:
            raise RuntimeError("Boxes need CurveRenderer(ctx, boxes=True).")
        if self._box_res is not None:
            unregister_resource(self._box_res)
        self._box_buffer = box_buffer
        self._box_count = int(box_buffer.size // 64 if count is None else count)
        self._box_res = register_gl_buffer(
            box_buffer,
            cudart.cudaGraphicsRegisterFlags.cudaGraphicsRegisterFlagsReadOnly)
        self._invalidate_accel()

    def release_geometry(self):
        """Let go of the bound buffers, so their owner may delete them."""
        self._release_geometry_registration()
        if self._box_res is not None:
            unregister_resource(self._box_res)
            self._box_res = None
        self._vertex_buffer = self._segment_buffer = None
        self._strand_buffer = self._material_buffer = self._box_buffer = None
        self._box_count = 0
        self._invalidate_accel()

    def mark_geometry_dirty(self):
        """Signal that buffer *contents* changed, so the GAS needs rebuilding."""
        self._geometry_dirty = True

    def _release_accel_memory(self, trim=False):
        """Drop the device memory backing the current acceleration structure.

        The handles are invalidated alongside the memory: an OptiX traversable
        is only meaningful while the buffer it was built into is alive, so
        keeping a handle here would be a dangling reference.

        Args:
            trim: Also return the freed blocks to the driver. Dropping the
                reference alone only hands them back to CuPy's pool, and the
                pool cannot merge a freed block with a new, larger one - so a
                run of *increasing* geometry sizes (exactly what dragging a
                count or resolution slider upward produces) grows the pool to
                far more than the largest size alone. Measured, a sweep up to a
                given size held ~10x the memory of allocating that size
                directly, which is why restarting the app and going straight to
                a large geometry behaves so much better than arriving there by
                dragging.

                Trimming costs a real driver free/alloc, so it is reserved for
                the case that actually causes the growth: a size change.
        """
        self._gas_handle = None
        self._traversable_handle = None
        self._sdf_gas_handle = None
        for attr in ("_d_gas", "_d_temp", "_d_sdf_gas", "_d_sdf_temp",
                     "_d_sdf_aabb", "_d_box_gas", "_d_box_temp",
                     "_d_box_bounds", "_d_ias", "_d_ias_temp", "_d_instances"):
            setattr(self, attr, None)
        if trim:
            try:
                cp.get_default_memory_pool().free_all_blocks()
            except Exception:  # noqa: BLE001 - trimming is best effort
                pass

    def _invalidate_accel(self):
        self._gas_handle = None
        self._traversable_handle = None
        self._sdf_gas_handle = None
        self._geometry_dirty = True

    def _release_geometry_registration(self):
        for attr in ("_vertex_res", "_segment_res",
                     "_strand_res", "_material_res"):
            res = getattr(self, attr, None)
            if res is not None:
                try:
                    unregister_resource(res)
                except RuntimeError:
                    pass
                setattr(self, attr, None)

    # ------------------------------------------------------------------
    # Acceleration structures
    # ------------------------------------------------------------------

    def _extract_widths(self, vertices_ptr):
        """Gather per-control-point widths from the interleaved vertex buffer.

        OptiX wants a width per control point in its own array, and by width it
        means the radius (optix_types.h, OptixBuildInputCurveArray); the vertex buffer interleaves radius with position and
        colour. This strided copy is the only per-frame geometry work, and it
        is a single coalesced CuPy kernel.
        """
        n = self._vertex_count
        mem = cp.cuda.UnownedMemory(
            vertices_ptr, n * VERTEX_STRIDE * 4, owner=None)
        flat = cp.ndarray(n * VERTEX_STRIDE, dtype=cp.float32,
                          memptr=cp.cuda.MemoryPointer(mem, 0))
        radii = flat.reshape(n, VERTEX_STRIDE)[:, 3]

        if self._d_curve_widths is None or self._d_curve_widths.shape[0] != n:
            # Drop the old array before requesting the new one, so its block
            # goes back to the pool and can be reused rather than sitting
            # retired beside a differently sized successor.
            self._d_curve_widths = None
            self._d_curve_widths = cp.empty(n, dtype=cp.float32)
        cp.copyto(self._d_curve_widths, radii)

    def _build_curve_input(self, vertices_ptr, segments_ptr):
        # Any-hit is what discards spline segments bridging a strand break, so
        # it must stay enabled for that basis. The linear basis keeps it
        # disabled, which is the faster path and the long-standing default.
        geom_flag = (optix.GEOMETRY_FLAG_NONE
                     if self._curve_type == CURVE_QUADRATIC_BSPLINE
                     else optix.GEOMETRY_FLAG_DISABLE_ANYHIT)
        return optix.BuildInputCurveArray(
            curveType=self._optix_curve_type,
            vertexBuffers=[vertices_ptr],
            vertexStrideInBytes=VERTEX_STRIDE * 4,
            numVertices=self._vertex_count,
            widthBuffers=[self._d_curve_widths.data.ptr],
            widthStrideInBytes=4,
            indexBuffer=segments_ptr,
            indexStrideInBytes=4,
            numPrimitives=self._segment_count,
            flag=geom_flag,
        )

    def _accel_build(self, build_input, allow_random_access=False):
        """Build one GAS and return ``(handle, output_mem, temp_mem)``."""
        flags = int(optix.BUILD_FLAG_PREFER_FAST_TRACE)
        if allow_random_access:
            flags |= int(optix.BUILD_FLAG_ALLOW_RANDOM_VERTEX_ACCESS)
        opts = optix.AccelBuildOptions(
            buildFlags=flags, operation=optix.BUILD_OPERATION_BUILD)

        sizes = self._octx.accelComputeMemoryUsage([opts], [build_input])
        d_temp = cp.cuda.alloc(sizes.tempSizeInBytes)
        d_out = cp.cuda.alloc(sizes.outputSizeInBytes)
        handle = self._octx.accelBuild(
            self._stream, [opts], [build_input],
            d_temp.ptr, sizes.tempSizeInBytes,
            d_out.ptr, sizes.outputSizeInBytes, [])
        return handle, d_out, d_temp

    def _build_box_gas(self, boxes_ptr):
        """A GAS of one custom primitive per box."""
        n = self._box_count
        self._d_box_bounds = cp.empty((n, 6), dtype=cp.float32)
        self._box_bounds_kernel(
            ((n + 255) // 256,), (256,),
            (boxes_ptr, self._d_box_bounds, np.uint32(n)),
            stream=cp.cuda.ExternalStream(self._stream))
        handle, self._d_box_gas, self._d_box_temp = self._accel_build(
            optix.BuildInputCustomPrimitiveArray(
                aabbBuffers=[self._d_box_bounds.data.ptr],
                numPrimitives=n,
                flags=[optix.GEOMETRY_FLAG_DISABLE_ANYHIT],
                numSbtRecords=1,
            ))
        return handle

    def _build_ias(self, gas_handles, sbt_offsets):
        """Combine several GAS into an instance acceleration structure."""
        identity = [1.0, 0.0, 0.0, 0.0,
                    0.0, 1.0, 0.0, 0.0,
                    0.0, 0.0, 1.0, 0.0]
        instances = [
            optix.Instance(
                transform=identity,
                instanceId=i,
                sbtOffset=off,
                visibilityMask=255,
                flags=int(optix.INSTANCE_FLAG_NONE),
                traversableHandle=h,
            )
            for i, (h, off) in enumerate(zip(gas_handles, sbt_offsets))
        ]

        self._d_instances = cp.array(
            np.frombuffer(optix.getDeviceRepresentation(instances),
                          dtype=np.uint8))

        ias_input = optix.BuildInputInstanceArray()
        ias_input.instances = self._d_instances.data.ptr
        ias_input.numInstances = len(instances)

        opts = optix.AccelBuildOptions(
            buildFlags=int(optix.BUILD_FLAG_PREFER_FAST_TRACE),
            operation=optix.BUILD_OPERATION_BUILD)
        sizes = self._octx.accelComputeMemoryUsage([opts], [ias_input])
        self._d_ias_temp = cp.cuda.alloc(sizes.tempSizeInBytes)
        self._d_ias = cp.cuda.alloc(sizes.outputSizeInBytes)
        return self._octx.accelBuild(
            self._stream, [opts], [ias_input],
            self._d_ias_temp.ptr, sizes.tempSizeInBytes,
            self._d_ias.ptr, sizes.outputSizeInBytes, [])

    def build_accel(self):
        """Build the acceleration structure over the current geometry.

        Called automatically when geometry is dirty. Call it directly to pay
        the cost at a controlled moment (e.g. during a loading screen).
        """
        if self._vertex_buffer is None:
            raise RuntimeError("No geometry: call set_geometry() first.")

        self._ctx.finish()
        vertices_ptr, _ = map_resource(self._vertex_res)
        segments_ptr, _ = map_resource(self._segment_res)
        boxes_ptr = map_resource(self._box_res)[0] if self._box_count else 0

        try:
            check_cuda(cudart.cudaEventRecord(
                self._evt_gas_start, self._stream_obj))

            # Drop the previous build's device memory BEFORE sizing the new
            # one, so peak usage is one build's worth rather than two.
            #
            # When the geometry SIZE changed, also return those blocks to the
            # driver. CuPy cannot merge a freed block with a larger request, so
            # a run of increasing sizes - dragging a count or resolution slider
            # upward - otherwise grows the pool to many times the largest size
            # alone. Rebuilds at an unchanged size skip the trim and reuse the
            # pooled blocks, which is the common case and stays cheap.
            size = (self._vertex_count, self._segment_count, self._box_count)
            size_changed = size != self._last_accel_size
            self._release_accel_memory(trim=size_changed)
            self._last_accel_size = size

            # What to trace, and each one's SBT record. A handle of 0 is an
            # empty scene: every ray misses.
            handles, offsets, curve_handle = [], [], 0
            if self._segment_count:
                self._extract_widths(vertices_ptr)
                curve_input = self._build_curve_input(
                    vertices_ptr, segments_ptr)
                curve_handle, self._d_gas, self._d_temp = self._accel_build(
                    curve_input, allow_random_access=True)
                handles.append(curve_handle)
                offsets.append(0)
            self._gas_handle = curve_handle

            if self._sdf_enabled:
                lo = self._sdf_scene.aabb_min
                hi = self._sdf_scene.aabb_max
                self._d_sdf_aabb = cp.array(
                    [[lo[0], lo[1], lo[2], hi[0], hi[1], hi[2]]],
                    dtype=cp.float32)
                sdf_input = optix.BuildInputCustomPrimitiveArray(
                    aabbBuffers=[self._d_sdf_aabb.data.ptr],
                    numPrimitives=1,
                    flags=[optix.GEOMETRY_FLAG_DISABLE_ANYHIT],
                    numSbtRecords=1,
                )
                self._sdf_gas_handle, self._d_sdf_gas, self._d_sdf_temp = \
                    self._accel_build(sdf_input)
                handles.append(self._sdf_gas_handle)
                offsets.append(1)

            if self._box_count:
                handles.append(self._build_box_gas(boxes_ptr))
                offsets.append(2 if self._sdf_enabled else 1)

            if self._instanced and handles:
                self._traversable_handle = self._build_ias(handles, offsets)
            else:
                self._traversable_handle = curve_handle

            check_cuda(cudart.cudaEventRecord(
                self._evt_gas_end, self._stream_obj))
            check_cuda(cudart.cudaStreamSynchronize(self._stream_obj))
            self.last_gas_ms = check_cuda(cudart.cudaEventElapsedTime(
                self._evt_gas_start, self._evt_gas_end))
        finally:
            if self._box_count:
                unmap_resource(self._box_res)
            unmap_resource(self._segment_res)
            unmap_resource(self._vertex_res)

        self._geometry_dirty = False

    # ------------------------------------------------------------------
    # Display and accumulation buffers
    # ------------------------------------------------------------------

    def _ensure_display(self, width, height):
        """Create or resize the PBO and output texture (rgba16f linear HDR)."""
        if self._render_width == width and self._render_height == height:
            return

        if self._pbo_res is not None:
            unregister_resource(self._pbo_res)
            self._pbo_res = None

        self._pbo = self._ctx.buffer(reserve=width * height * 8, dynamic=True)
        self._tex = self._ctx.texture((width, height), 4, dtype="f2")
        self._tex.filter = (moderngl.LINEAR, moderngl.LINEAR)

        self._pbo_res = register_gl_buffer(
            self._pbo,
            cudart.cudaGraphicsRegisterFlags.cudaGraphicsRegisterFlagsWriteDiscard)

        self._render_width = width
        self._render_height = height

    def _ensure_accum_buffers(self, width, height):
        if self._accum_width == width and self._accum_height == height:
            return
        self._d_accum = cp.zeros(width * height * 4, dtype=cp.float32)
        self._d_albedo = cp.zeros(width * height * 4, dtype=cp.float32)
        self._d_normal = cp.zeros(width * height * 4, dtype=cp.float32)
        self._accum_width = width
        self._accum_height = height
        self._sample_count = 0

    def reset_accumulation(self):
        """Discard accumulated samples and start the image over.

        Call whenever the camera or geometry changes in accumulate mode.
        """
        if self._d_accum is not None:
            self._d_accum.fill(0)
        if self._d_albedo is not None:
            self._d_albedo.fill(0)
        if self._d_normal is not None:
            self._d_normal.fill(0)
        self._sample_count = 0

    @property
    def sample_count(self):
        """Samples per pixel accumulated in the active slot."""
        return self._sample_count

    # -- accumulation slots (independent images, e.g. stereo eyes) --

    _ACCUM_STATE_FIELDS = (
        "_d_accum", "_d_albedo", "_d_normal",
        "_sample_count", "_accum_width", "_accum_height",
        "_offline_substeps_done",
    )

    def set_accum_slot(self, slot):
        """Switch to an independent accumulation buffer.

        Slot 0 is the default. Each slot keeps its own accumulation, sample
        count and offline progress, so several images can progressively
        refine in parallel (the two eyes of a stereo pair see different
        cameras at the same pixel coordinates and must not share a buffer).

        Passing ``None`` keeps the current slot — that is what the render
        methods do by default, so a slot selected here stays selected.
        """
        if slot is None or slot == self._active_accum_slot:
            return
        self._accum_slots[self._active_accum_slot] = {
            f: getattr(self, f) for f in self._ACCUM_STATE_FIELDS}
        saved = self._accum_slots.get(slot)
        if saved is None:
            # Fresh slot: allocated on demand by _ensure_accum_buffers.
            self._d_accum = None
            self._d_albedo = None
            self._d_normal = None
            self._sample_count = 0
            self._accum_width = 0
            self._accum_height = 0
            self._offline_substeps_done = 0
        else:
            for f in self._ACCUM_STATE_FIELDS:
                setattr(self, f, saved[f])
        self._active_accum_slot = slot

    def reset_all_accum_slots(self):
        """Reset every accumulation slot, including inactive ones."""
        self.reset_accumulation()
        for state in self._accum_slots.values():
            for buf in ("_d_accum", "_d_albedo", "_d_normal"):
                if state[buf] is not None:
                    state[buf].fill(0)
            state["_sample_count"] = 0
            state["_offline_substeps_done"] = 0

    # ------------------------------------------------------------------
    # Denoiser
    # ------------------------------------------------------------------

    def _setup_denoiser(self, width, height):
        if (self._denoiser is not None
                and self._denoiser_width == width
                and self._denoiser_height == height):
            return

        self._denoiser = None
        self._d_denoiser_state = None
        self._d_denoiser_scratch = None

        opts = optix.DenoiserOptions()
        opts.guideAlbedo = 1
        opts.guideNormal = 1
        self._denoiser = self._octx.denoiserCreate(
            optix.DENOISER_MODEL_KIND_HDR, opts)

        sizes = self._denoiser.computeMemoryResources(width, height)
        self._denoiser_state_size = sizes.stateSizeInBytes
        self._denoiser_scratch_size = sizes.withoutOverlapScratchSizeInBytes
        self._d_denoiser_state = cp.cuda.alloc(self._denoiser_state_size)
        self._d_denoiser_scratch = cp.cuda.alloc(self._denoiser_scratch_size)

        self._denoiser.setup(
            self._stream, width, height,
            self._d_denoiser_state.ptr, self._denoiser_state_size,
            self._d_denoiser_scratch.ptr, self._denoiser_scratch_size)

        self._d_resolved = cp.zeros(width * height * 4, dtype=cp.float32)
        self._d_denoised = cp.zeros(width * height * 4, dtype=cp.float32)
        self._d_mean_albedo = cp.zeros(width * height * 4, dtype=cp.float32)
        self._d_mean_normal = cp.zeros(width * height * 4, dtype=cp.float32)
        self._denoiser_width = width
        self._denoiser_height = height

    @staticmethod
    def _make_image2d(ptr, width, height):
        img = optix.Image2D()
        img.data = ptr
        img.width = width
        img.height = height
        img.format = optix.PIXEL_FORMAT_FLOAT4
        img.pixelStrideInBytes = 16
        img.rowStrideInBytes = width * 16
        return img

    def _run_denoiser(self, width, height):
        block = (16, 16, 1)
        grid = ((width + 15) // 16, (height + 15) // 16, 1)
        stream_wrapper = cp.cuda.ExternalStream(self._stream)

        for summed, mean, count in (
                (self._d_accum, self._d_resolved, self._sample_count),
                (self._d_albedo, self._d_mean_albedo, 0),
                (self._d_normal, self._d_mean_normal, 0)):
            self._resolve_kernel(
                grid, block,
                (summed.data.ptr, mean.data.ptr,
                 np.uint32(width), np.uint32(height), np.uint32(count)),
                stream=stream_wrapper)

        guide = optix.DenoiserGuideLayer()
        guide.albedo = self._make_image2d(
            self._d_mean_albedo.data.ptr, width, height)
        guide.normal = self._make_image2d(
            self._d_mean_normal.data.ptr, width, height)

        layer = optix.DenoiserLayer()
        layer.input = self._make_image2d(
            self._d_resolved.data.ptr, width, height)
        layer.output = self._make_image2d(
            self._d_denoised.data.ptr, width, height)

        dn_params = optix.DenoiserParams()
        dn_params.blendFactor = 0.0
        dn_params.hdrIntensity = 0

        self._denoiser.invoke(
            self._stream, dn_params,
            self._d_denoiser_state.ptr, self._denoiser_state_size,
            guide, layer, 1, 0, 0,
            self._d_denoiser_scratch.ptr, self._denoiser_scratch_size)

    def _resolve_to_pbo(self, image_ptr, width, height, denoise, flip_y):
        """Resolve accumulation (optionally denoised) into the rgba16f PBO."""
        block = (16, 16, 1)
        grid = ((width + 15) // 16, (height + 15) // 16, 1)
        stream_wrapper = cp.cuda.ExternalStream(self._stream)
        flip = np.uint32(1 if flip_y else 0)

        if denoise:
            self._run_denoiser(width, height)
            src, count = self._d_denoised.data.ptr, 1
        else:
            src, count = self._d_accum.data.ptr, self._sample_count

        self._resolve_to_half_kernel(
            grid, block,
            (src, image_ptr, np.uint32(width), np.uint32(height),
             np.uint32(count), flip),
            stream=stream_wrapper)

    # ------------------------------------------------------------------
    # Launch
    # ------------------------------------------------------------------

    def _fill_params_and_launch(self, ptrs, width, height, camera,
                                settings, write_guides):
        """Fill the launch params and trace one sample per pixel."""
        vertices_ptr, segments_ptr, strands_ptr, materials_ptr, boxes_ptr = ptrs

        eye, U, V, W = camera.basis(width / max(height, 1), settings.fov)
        right, up = camera.lens_basis()

        p = np.zeros(1, dtype=PARAMS_DTYPE)

        p["segments"] = segments_ptr
        p["vertices"] = vertices_ptr
        p["strands"] = strands_ptr
        p["strand_materials"] = materials_ptr
        p["boxes"] = boxes_ptr
        p["box_brdf"] = settings.box_brdf
        p["box_ior"] = settings.box_ior
        p["box_rounding"] = settings.box_rounding
        p["ray_epsilon"] = settings.ray_epsilon
        if settings.backdrop is not None:
            p["backdrop_enabled"] = 1
            (p["backdrop_x"], p["backdrop_y"],
             p["backdrop_z"]) = settings.backdrop
        p["vertex_stride"] = VERTEX_STRIDE
        p["segment_count"] = self._segment_count
        p["curve_type"] = self._curve_type
        p["handle"] = self._traversable_handle
        p["width"] = width
        p["height"] = height

        for name, vec in (("eye", eye), ("U", U), ("V", V), ("W", W),
                          ("cam_right", right), ("cam_up", up)):
            p[f"{name}_x"], p[f"{name}_y"], p[f"{name}_z"] = vec

        p["aperture"] = settings.effective_aperture()
        p["focal_plane_depth"] = settings.focal_plane_depth

        sun = np.asarray(settings.sun_direction, dtype=np.float64)
        sun = sun / max(np.linalg.norm(sun), 1e-8)
        p["sun_direction_x"], p["sun_direction_y"], p["sun_direction_z"] = sun

        p["sun_color_x"], p["sun_color_y"], p["sun_color_z"] = settings.sun_color
        # A cos^n lobe integrates to 2*pi/(n+1), so its total power falls as
        # 1/(n+1). Scale by (n+1), normalized to the default exponent, so
        # `sun_intensity` keeps its meaning as sharpness changes.
        intensity = settings.sun_intensity
        if settings.env_sky_nee:
            intensity *= (settings.sun_exp + 1.0) / 16.0
        p["sun_intensity"] = intensity
        p["sun_exp"] = settings.sun_exp
        p["sun_sampling"] = 1 if settings.sun_sampling else 0
        p["env_sky_nee"] = 1 if settings.env_sky_nee else 0

        (p["sky_color_top_x"], p["sky_color_top_y"],
         p["sky_color_top_z"]) = settings.sky_color_top
        (p["sky_color_bottom_x"], p["sky_color_bottom_y"],
         p["sky_color_bottom_z"]) = settings.sky_color_bottom

        use_photo = settings.photosphere and self._photo_loaded
        p["photosphere_enabled"] = 1 if use_photo else 0
        p["photosphere_tex"] = self._photo_tex_obj if use_photo else 0
        (p["photosphere_avg_x"], p["photosphere_avg_y"],
         p["photosphere_avg_z"]) = self._photo_avg

        p["accum_buffer"] = self._d_accum.data.ptr
        if write_guides and self._d_albedo is not None:
            p["albedo_buffer"] = self._d_albedo.data.ptr
            p["normal_buffer"] = self._d_normal.data.ptr
        else:
            p["albedo_buffer"] = 0
            p["normal_buffer"] = 0

        p["sample_index"] = self._sample_count
        p["frame_seed"] = self._global_frame_counter
        self._global_frame_counter += 1

        p["max_bounces"] = settings.max_bounces
        p["rr_start_depth"] = settings.rr_start_depth
        p["firefly_clamp"] = 1 if settings.firefly_clamp else 0
        p["firefly_clamp_max"] = settings.firefly_clamp_max
        p["default_brdf"] = settings.default_brdf
        p["default_ior"] = settings.default_ior
        p["emission_scale"] = settings.emission_scale
        p["glow_scale"] = settings.glow_scale

        # --- participating medium ---
        medium_on = bool(settings.medium_enabled)
        p["medium_enabled"] = 1 if medium_on else 0
        absorption, scattering = settings.effective_medium_coefficients()
        (p["medium_absorption_x"], p["medium_absorption_y"],
         p["medium_absorption_z"]) = absorption
        (p["medium_scattering_x"], p["medium_scattering_y"],
         p["medium_scattering_z"]) = scattering
        light_distance = max(0.0, float(settings.medium_light_distance))
        p["medium_light_distance"] = light_distance

        # Radiance illuminating the medium itself, computed here rather than on
        # the device because it is constant for the whole launch.
        #
        # Uses the same (exp + 1)/16 normalization the sun already gets under
        # the cos-lobe model and the same 1/3.5 the bare directional sun gets in
        # NEE, so the glow tracks the sun's apparent brightness instead of
        # jumping when the sky model changes. Then attenuated by the light
        # distance: the medium is lit by light that already crossed it.
        if medium_on:
            sigma_t = [a + s for a, s in zip(absorption, scattering)]
            attenuation = [math.exp(-light_distance * s) for s in sigma_t]
            light = [c * intensity * (1.0 / 3.5) * a
                     for c, a in zip(settings.sun_color, attenuation)]
        else:
            light = (0.0, 0.0, 0.0)
        (p["medium_light_color_x"], p["medium_light_color_y"],
         p["medium_light_color_z"]) = light

        p["rasterize"] = 1 if settings.rasterize else 0
        p["ao_enabled"] = 1 if settings.ao_enabled else 0
        p["ao_num_rays"] = settings.ao_num_rays
        p["ao_radius"] = settings.ao_radius
        p["ao_frame_index"] = self._global_frame_counter
        (p["ambient_color_x"], p["ambient_color_y"],
         p["ambient_color_z"]) = settings.effective_ambient_color()

        p["sdf_enabled"] = 1 if self._sdf_enabled else 0
        if self._sdf_enabled:
            p["sdf_prim_index"] = 0
            (p["sdf_aabb_min_x"], p["sdf_aabb_min_y"],
             p["sdf_aabb_min_z"]) = self._sdf_scene.aabb_min
            (p["sdf_aabb_max_x"], p["sdf_aabb_max_y"],
             p["sdf_aabb_max_z"]) = self._sdf_scene.aabb_max

        self._d_params.set(np.frombuffer(p.tobytes(), dtype=np.uint8))

        optix.launch(self._pipeline, self._stream, self._d_params.data.ptr,
                     PARAMS_SIZE, self._sbt, width, height, 1)
        self._sample_count += 1

    def _map_geometry(self):
        """Map all geometry buffers; returns the five device pointers."""
        vertices_ptr, _ = map_resource(self._vertex_res)
        segments_ptr, _ = map_resource(self._segment_res)
        strands_ptr = 0
        materials_ptr = 0
        if self._strand_res is not None:
            strands_ptr, _ = map_resource(self._strand_res)
            materials_ptr, _ = map_resource(self._material_res)
        boxes_ptr = map_resource(self._box_res)[0] if self._box_count else 0
        return vertices_ptr, segments_ptr, strands_ptr, materials_ptr, boxes_ptr

    def _unmap_geometry(self):
        if self._box_count:
            unmap_resource(self._box_res)
        if self._strand_res is not None:
            unmap_resource(self._material_res)
            unmap_resource(self._strand_res)
        unmap_resource(self._segment_res)
        unmap_resource(self._vertex_res)

    # ------------------------------------------------------------------
    # Rendering
    # ------------------------------------------------------------------

    def render(self, width, height, camera, settings=None,
               accum_slot=None, flip_y=True):
        """Render one frame and return the resulting texture.

        Traces ``settings.samples_per_frame`` samples: in accumulate mode into
        the running image, otherwise into a fresh one. The
        acceleration structure is rebuilt automatically if geometry is dirty.

        Args:
            width, height: Output resolution in pixels.
            camera: Any object with ``basis(aspect, fov)`` and ``lens_basis()``
                — see :class:`optix_curves.camera.Camera`.
            settings: A :class:`~optix_curves.settings.RenderSettings`.
                Defaults are used if omitted.
            accum_slot: Accumulation slot to render into (stereo: one per
                eye). ``None`` keeps whichever slot is currently selected.
            flip_y: Flip vertically for OpenGL's bottom-up texture convention.

        Returns:
            A ``moderngl.Texture`` (rgba16f, linear HDR). The host applies its
            own tonemap and gamma.
        """
        settings = settings or RenderSettings()

        # Before the dirty check: a basis change invalidates the accel, and
        # the setter is a no-op when the basis already matches.
        self.curve_type = settings.curve_type

        self.set_accum_slot(accum_slot)
        if self._geometry_dirty or self._gas_handle is None:
            self.build_accel()

        self._ensure_display(width, height)
        self._ensure_accum_buffers(width, height)

        denoise = settings.denoise
        if denoise:
            self._setup_denoiser(width, height)
        if settings.resets_each_frame():
            self.reset_accumulation()

        num_samples = settings.samples_this_frame()

        self._ctx.finish()
        ptrs = self._map_geometry()
        try:
            image_ptr, _ = map_resource(self._pbo_res)
            try:
                check_cuda(cudart.cudaEventRecord(
                    self._evt_render_start, self._stream_obj))

                for i in range(num_samples):
                    self._fill_params_and_launch(
                        ptrs, width, height, camera, settings,
                        write_guides=denoise)

                self._resolve_to_pbo(image_ptr, width, height, denoise, flip_y)

                check_cuda(cudart.cudaEventRecord(
                    self._evt_render_end, self._stream_obj))
                check_cuda(cudart.cudaStreamSynchronize(self._stream_obj))
                self.last_render_ms = check_cuda(cudart.cudaEventElapsedTime(
                    self._evt_render_start, self._evt_render_end))
            finally:
                unmap_resource(self._pbo_res)
        finally:
            self._unmap_geometry()

        self._tex.write(self._pbo)
        return self._tex

    # -- offline (motion blur) --

    def render_offline_begin(self, offline_settings, accum_slot=None):
        """Start an offline render session.

        Splits one output frame into temporal substeps. Between substeps the
        caller advances its animation and rewrites the geometry buffers; all
        substeps accumulate into one buffer, integrating movement into true
        motion blur.

        Args:
            offline_settings: An :class:`~optix_curves.settings.OfflineSettings`.
            accum_slot: Accumulation slot to render into.
        """
        self.set_accum_slot(accum_slot)
        w, h = offline_settings.width, offline_settings.height
        self._ensure_display(w, h)
        self._ensure_accum_buffers(w, h)
        self.reset_accumulation()

        self._offline_active = True
        self._offline_width = w
        self._offline_height = h
        self._offline_denoise = offline_settings.denoise
        self._offline_substeps_done = 0
        self._offline_spp_per_substep = offline_settings.spp_per_substep

        if offline_settings.denoise:
            self._setup_denoiser(w, h)

    def render_offline_substep(self, camera, settings=None,
                               accum_slot=None, spp=None):
        """Trace one temporal substep.

        The caller must have advanced the animation and updated the geometry
        buffers (plus :meth:`mark_geometry_dirty`) before calling.

        Args:
            camera: Camera for this substep. Usually constant across a frame,
                but varying it gives camera motion blur.
            settings: Render settings; the same object each substep.
            accum_slot: Accumulation slot.
            spp: Override the samples for this substep.
        """
        if not self._offline_active:
            raise RuntimeError(
                "Call render_offline_begin() before render_offline_substep().")

        settings = settings or RenderSettings()
        self.curve_type = settings.curve_type
        self.set_accum_slot(accum_slot)

        if self._geometry_dirty or self._gas_handle is None:
            self.build_accel()

        w, h = self._offline_width, self._offline_height
        n_spp = self._offline_spp_per_substep if spp is None else max(1, spp)

        self._ctx.finish()
        ptrs = self._map_geometry()
        try:
            check_cuda(cudart.cudaEventRecord(
                self._evt_render_start, self._stream_obj))

            for i in range(n_spp):
                self._fill_params_and_launch(
                    ptrs, w, h, camera, settings,
                    write_guides=self._offline_denoise)

            check_cuda(cudart.cudaEventRecord(
                self._evt_render_end, self._stream_obj))
            check_cuda(cudart.cudaStreamSynchronize(self._stream_obj))
            self.last_render_ms = check_cuda(cudart.cudaEventElapsedTime(
                self._evt_render_start, self._evt_render_end))
        finally:
            self._unmap_geometry()

        self._offline_substeps_done += 1

    def render_offline_finish(self, accum_slot=None, flip_y=True,
                              end_session=True):
        """Denoise and resolve the accumulated offline frame.

        Args:
            accum_slot: Slot to resolve.
            flip_y: Flip vertically for OpenGL convention.
            end_session: Set False to keep the session open (stereo: resolve
                the first eye, then the second, then end).

        Returns:
            A ``moderngl.Texture`` (rgba16f, linear HDR).
        """
        if not self._offline_active:
            raise RuntimeError("No offline render in progress.")

        self.set_accum_slot(accum_slot)
        w, h = self._offline_width, self._offline_height
        self._ensure_display(w, h)

        self._ctx.finish()
        image_ptr, _ = map_resource(self._pbo_res)
        try:
            self._resolve_to_pbo(
                image_ptr, w, h, self._offline_denoise, flip_y)
            check_cuda(cudart.cudaStreamSynchronize(self._stream_obj))
        finally:
            unmap_resource(self._pbo_res)

        self._tex.write(self._pbo)
        if end_session:
            self._offline_active = False
        return self._tex

    def read_pixels(self, flipped=True):
        """Read the last rendered frame back as a ``(H, W, 4)`` float32 array.

        Convenience for saving stills; the realtime path never needs it.

        Args:
            flipped: Set True (the default) when the frame was rendered with
                ``flip_y=True``, so the returned rows run top-down as image
                libraries expect. Pass False if the frame was rendered with
                ``flip_y=False``, which already leaves it top-down.

        Returns:
            Linear HDR pixels, row 0 at the top of the image.
        """
        if self._tex is None:
            raise RuntimeError("Nothing has been rendered yet.")
        raw = np.frombuffer(self._tex.read(), dtype=np.float16)
        image = raw.reshape(
            self._render_height, self._render_width, 4).astype(np.float32)
        # The render flipped rows for OpenGL's bottom-up textures; undo that
        # so the array reads top-down like a normal image.
        return image[::-1] if flipped else image

    # ------------------------------------------------------------------
    # Photosphere
    # ------------------------------------------------------------------

    def set_photosphere(self, image, avg_color=None):
        """Install an equirectangular environment map.

        Args:
            image: ``(H, W, 4)`` float16 RGBA array in **linear** space
                (convert from sRGB before calling). ``None`` removes it.
            avg_color: Mean linear color, used to weight environment
                importance sampling. Computed from the image if omitted.
        """
        self._destroy_photosphere()
        if image is None:
            return

        image = np.ascontiguousarray(image.astype(np.float16))
        height, width = image.shape[:2]

        chan_desc = check_cuda(cudart.cudaCreateChannelDesc(
            16, 16, 16, 16,
            cudart.cudaChannelFormatKind.cudaChannelFormatKindFloat))
        self._photo_cuda_array = check_cuda(
            cudart.cudaMallocArray(chan_desc, width, height, 0))

        pitch = width * 4 * 2  # 4 channels x 2 bytes
        check_cuda(cudart.cudaMemcpy2DToArray(
            self._photo_cuda_array, 0, 0,
            image.ctypes.data, pitch, pitch, height,
            cudart.cudaMemcpyKind.cudaMemcpyHostToDevice))

        res_desc = cudart.cudaResourceDesc()
        res_desc.resType = cudart.cudaResourceType.cudaResourceTypeArray
        res_desc.res.array.array = self._photo_cuda_array

        tex_desc = cudart.cudaTextureDesc()
        tex_desc.addressMode[0] = cudart.cudaTextureAddressMode.cudaAddressModeWrap
        tex_desc.addressMode[1] = cudart.cudaTextureAddressMode.cudaAddressModeClamp
        tex_desc.filterMode = cudart.cudaTextureFilterMode.cudaFilterModeLinear
        tex_desc.readMode = cudart.cudaTextureReadMode.cudaReadModeElementType
        tex_desc.normalizedCoords = 1

        self._photo_tex_obj = check_cuda(
            cudart.cudaCreateTextureObject(res_desc, tex_desc, None))
        self._photo_avg = tuple(
            float(c) for c in (avg_color
                               if avg_color is not None
                               else image[:, :, :3].astype(np.float32).mean((0, 1))))
        self._photo_loaded = True

    def _destroy_photosphere(self):
        if self._photo_tex_obj != 0:
            try:
                cudart.cudaDestroyTextureObject(self._photo_tex_obj)
            except Exception:  # noqa: BLE001
                pass
            self._photo_tex_obj = 0
        if self._photo_cuda_array is not None:
            try:
                cudart.cudaFreeArray(self._photo_cuda_array)
            except Exception:  # noqa: BLE001
                pass
            self._photo_cuda_array = None
        self._photo_loaded = False

    # ------------------------------------------------------------------
    # Teardown and availability
    # ------------------------------------------------------------------

    def cleanup(self):
        """Release all CUDA and OptiX resources. Safe to call twice."""
        self._destroy_photosphere()
        self.release_geometry()

        if self._pbo_res is not None:
            try:
                unregister_resource(self._pbo_res)
            except RuntimeError:
                pass
            self._pbo_res = None

        if getattr(self, "_stream_obj", None) is not None:
            try:
                cudart.cudaStreamDestroy(self._stream_obj)
            except RuntimeError:
                pass
            self._stream_obj = None
            self._stream = None

        for attr in ("_evt_gas_start", "_evt_gas_end",
                     "_evt_render_start", "_evt_render_end"):
            evt = getattr(self, attr, None)
            if evt is not None:
                try:
                    cudart.cudaEventDestroy(evt)
                except RuntimeError:
                    pass
                setattr(self, attr, None)

        self._gas_handle = None
        self._traversable_handle = None
        for attr in ("_d_gas", "_d_temp", "_d_curve_widths", "_d_params",
                     "_d_accum", "_d_albedo", "_d_normal", "_sbt_mem",
                     "_d_sdf_gas", "_d_sdf_temp", "_d_sdf_aabb",
                     "_d_box_gas", "_d_box_temp", "_d_box_bounds",
                     "_d_ias", "_d_ias_temp", "_d_instances",
                     "_d_denoiser_state", "_d_denoiser_scratch",
                     "_d_resolved", "_d_denoised",
                     "_d_mean_albedo", "_d_mean_normal"):
            setattr(self, attr, None)
        self._denoiser = None
        self._accum_slots = {}

    @staticmethod
    def is_available():
        """Whether OptiX, CuPy and a CUDA device are all usable.

        Cached: the result is computed (and any reason logged) exactly once,
        so a UI may call this every frame.
        """
        global _OPTIX_AVAILABLE
        if _OPTIX_AVAILABLE is None:
            _OPTIX_AVAILABLE = CurveRenderer._probe_available()
        return _OPTIX_AVAILABLE

    @staticmethod
    def _probe_available():
        if _OPTIX_IMPORT_ERROR is not None:
            print(f"OptiX unavailable: {_OPTIX_IMPORT_ERROR}")
            return False
        try:
            err, count = cudart.cudaGetDeviceCount()
            if err != cudart.cudaError_t.cudaSuccess or count == 0:
                print("OptiX unavailable: no CUDA device found")
                return False
        except BaseException as e:  # noqa: BLE001
            print(f"OptiX unavailable: {e}")
            return False
        return True

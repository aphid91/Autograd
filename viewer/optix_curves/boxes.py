"""Rounded boxes: the one kind of geometry here besides curves and the SDF
backdrop. Opt in with ``CurveRenderer(ctx, boxes=True)`` and ``set_boxes()``.

Each box is one OptiX custom primitive. Inside its bounds the ray is turned
into the box's own frame and marched to a signed distance function, so the
shape is whatever ``box_sdf`` and ``box_gradient`` say: change those two, and
keep within the half extents, to draw boxes as something else.

**Box buffer** - four vec4 a box:

=======  ==========================================================
 vec4     meaning
=======  ==========================================================
 0        centre xyz; w unused
 1        rotation, a unit quaternion xyzw
 2        half extents xyz; w unused. All zero: no box
 3        linear colour rgb; w its glow (see the README), or 0
=======  ==========================================================
"""

#: Floats per box.
BOX_STRIDE = 16

BOX_CUDA_SRC = r"""
// --- rounded boxes ------------------------------------------------------------
static __forceinline__ __device__ float3 box_rotate(float4 q, float3 v)
{
    const float3 u = mk3(q.x, q.y, q.z);
    const float3 t = 2.0f * cross3(u, v);
    return v + q.w * t + cross3(u, t);
}
static __forceinline__ __device__ float3 box_unrotate(float4 q, float3 v)
{ return box_rotate(make_float4(-q.x, -q.y, -q.z, q.w), v); }

static __forceinline__ __device__ float box_radius(float3 h)
{ return fminf(params.box_rounding, 0.98f * fminf(h.x, fminf(h.y, h.z))); }

// Distance from p to a box of half extents h, its edges rounded to r.
static __forceinline__ __device__ float box_sdf(float3 p, float3 h, float r)
{
    const float3 q = mk3(fabsf(p.x) - h.x + r, fabsf(p.y) - h.y + r, fabsf(p.z) - h.z + r);
    const float3 m = mk3(fmaxf(q.x, 0.0f), fmaxf(q.y, 0.0f), fmaxf(q.z, 0.0f));
    return sqrtf(dot3(m, m)) + fminf(fmaxf(q.x, fmaxf(q.y, q.z)), 0.0f) - r;
}

// Which way that distance grows: the normal, at the surface.
static __forceinline__ __device__ float3 box_gradient(float3 p, float3 h, float r)
{
    const float3 q = mk3(fabsf(p.x) - h.x + r, fabsf(p.y) - h.y + r, fabsf(p.z) - h.z + r);
    float3 m = mk3(fmaxf(q.x, 0.0f), fmaxf(q.y, 0.0f), fmaxf(q.z, 0.0f));
    if (dot3(m, m) <= 0.0f) {
        if (q.x > q.y && q.x > q.z) m = mk3(1.0f, 0.0f, 0.0f);
        else if (q.y > q.z)         m = mk3(0.0f, 1.0f, 0.0f);
        else                        m = mk3(0.0f, 0.0f, 1.0f);
    }
    return normalize3(mk3(copysignf(m.x, p.x), copysignf(m.y, p.y), copysignf(m.z, p.z)));
}

static __forceinline__ __device__ float box_inverse(float d)
{ return 1.0f / (fabsf(d) > 1e-12f ? d : copysignf(1e-12f, d)); }

extern "C" __global__ void __intersection__box()
{
    const float4* box = params.boxes + optixGetPrimitiveIndex() * 4u;
    const float4 turn = box[1];
    const float3 h = mk3(box[2].x, box[2].y, box[2].z);
    const float3 o = box_unrotate(turn, optixGetObjectRayOrigin() - mk3(box[0].x, box[0].y, box[0].z));
    const float3 d = box_unrotate(turn, optixGetObjectRayDirection());

    // Where the ray is inside the sharp box: nothing is outside it.
    const float3 inv = mk3(box_inverse(d.x), box_inverse(d.y), box_inverse(d.z));
    const float3 a = mk3((-h.x - o.x) * inv.x, (-h.y - o.y) * inv.y, (-h.z - o.z) * inv.z);
    const float3 b = mk3(( h.x - o.x) * inv.x, ( h.y - o.y) * inv.y, ( h.z - o.z) * inv.z);
    float t = fmaxf(fmaxf(fminf(a.x, b.x), fminf(a.y, b.y)), fminf(a.z, b.z));
    float end = fminf(fminf(fmaxf(a.x, b.x), fmaxf(a.y, b.y)), fmaxf(a.z, b.z));
    t = fmaxf(t, optixGetRayTmin());
    end = fminf(end, optixGetRayTmax());
    if (!(t <= end)) return;

    const float r = box_radius(h);
    const float near = 0.25f * params.ray_epsilon;
    for (int i = 0; i < 64; i++) {
        const float3 p = o + t * d;
        const float dist = box_sdf(p, h, r);
        if (dist < near) {
            // On the surface but leaving it, as a ray that bounced off it is.
            // A convex shape is not met again.
            if (dot3(box_gradient(p, h, r), d) < 0.0f) optixReportIntersection(t, 0);
            return;
        }
        t += dist;
        if (t > end) return;
    }
}

// Payload as for curves, with p1 = BOX_HIT | which box.
extern "C" __global__ void __closesthit__box()
{
    const float4* box = params.boxes + optixGetPrimitiveIndex() * 4u;
    const float3 h = mk3(box[2].x, box[2].y, box[2].z);
    const float  t = optixGetRayTmax();
    const float3 P = optixGetWorldRayOrigin() + t * optixGetWorldRayDirection();
    const float3 p = box_unrotate(box[1], P - mk3(box[0].x, box[0].y, box[0].z));
    const float3 N = box_rotate(box[1], box_gradient(p, h, box_radius(h)));

    optixSetPayload_0(__float_as_uint(t));
    optixSetPayload_1(BOX_HIT | optixGetPrimitiveIndex());
    optixSetPayload_2(__float_as_uint(N.x));
    optixSetPayload_3(__float_as_uint(N.y));
    optixSetPayload_4(__float_as_uint(N.z));
    optixSetPayload_5(__float_as_uint(box[3].x));
    optixSetPayload_6(__float_as_uint(box[3].y));
    optixSetPayload_7(__float_as_uint(box[3].z));
}
"""

# A CuPy RawKernel, not an OptiX program: the bounds to build over.
BOX_BOUNDS_CUDA_SRC = r"""
extern "C" __global__ void box_bounds(const float4* boxes, float* out, unsigned int count)
{
    const unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i >= count) return;
    const float4 c = boxes[i * 4], q = boxes[i * 4 + 1], h = boxes[i * 4 + 2];
    const float xx = q.x*q.x, yy = q.y*q.y, zz = q.z*q.z, xy = q.x*q.y, xz = q.x*q.z;
    const float yz = q.y*q.z, wx = q.w*q.x, wy = q.w*q.y, wz = q.w*q.z;
    const float e[3] = {
        fabsf(1 - 2*(yy + zz)) * h.x + fabsf(2*(xy - wz)) * h.y + fabsf(2*(xz + wy)) * h.z,
        fabsf(2*(xy + wz)) * h.x + fabsf(1 - 2*(xx + zz)) * h.y + fabsf(2*(yz - wx)) * h.z,
        fabsf(2*(xz - wy)) * h.x + fabsf(2*(yz + wx)) * h.y + fabsf(1 - 2*(xx + yy)) * h.z };
    const float at[3] = { c.x, c.y, c.z };
    for (int k = 0; k < 3; k++) {
        const float pad = 1e-6f * fabsf(at[k]) + 1e-5f;      // rounding, far from the origin
        out[i * 6 + k] = at[k] - e[k] - pad;
        out[i * 6 + 3 + k] = at[k] + e[k] + pad;
    }
}
"""

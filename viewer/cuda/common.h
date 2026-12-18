// What physics.cu and geometry.cu share: vectors, rotations, and the tables'
// layout. Both follow web/graph3d/physics.js (its COMMON block and its
// buffers' layout), name for name, so the two can be read side by side.
//
//   gs     two vec4 a gate: position and inverse mass; rotation (quaternion)
//   stat   per gate: (half w, half h, own scale, inverse inertia),
//                    (first port, ports, first sphere, spheres) as ints;
//          per port (from portBase, three each): (offset, gate as an int),
//                    (normal, link as an int), (rest, 1 for an output, 0, 0);
//          per collision sphere (from sphereBase): (offset, gate as an int)
//   info   per bead: the links to its prev and next, its chain (-1: an
//          unused slot), its place in the chain
// A link: a bead (>= 0), a port (-2 - port), or NONE (-1).

typedef unsigned int u32;
#define NONE (-1)
#define KERNEL extern "C" __global__ void
#define FN __device__ __forceinline__
// This thread's index, over however many blocks were launched.
#define ID (blockIdx.x * blockDim.x + threadIdx.x)

FN float3 v3(float x, float y, float z) { return make_float3(x, y, z); }
FN float3 v3(float4 a) { return make_float3(a.x, a.y, a.z); }
FN float4 v4(float3 a, float w) { return make_float4(a.x, a.y, a.z, w); }
FN float3 operator+(float3 a, float3 b) { return v3(a.x + b.x, a.y + b.y, a.z + b.z); }
FN float3 operator-(float3 a, float3 b) { return v3(a.x - b.x, a.y - b.y, a.z - b.z); }
FN float3 operator-(float3 a) { return v3(-a.x, -a.y, -a.z); }
FN float3 operator*(float3 a, float s) { return v3(a.x * s, a.y * s, a.z * s); }
FN float3 operator*(float s, float3 a) { return a * s; }
FN float3 operator/(float3 a, float s) { return v3(a.x / s, a.y / s, a.z / s); }
FN void operator+=(float3 &a, float3 b) { a = a + b; }
FN float dot(float3 a, float3 b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
FN float3 cross(float3 a, float3 b) { return v3(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x); }
FN float length(float3 a) { return sqrtf(dot(a, a)); }
FN float4 normalize(float4 q) {
  const float l = 1.0f / sqrtf(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  return make_float4(q.x * l, q.y * l, q.z * l, q.w * l);
}
FN float3 qrot(float4 q, float3 v) {
  const float3 u = v3(q), t = 2.0f * cross(u, v);
  return v + q.w * t + cross(u, t);
}
FN float4 qmul(float4 a, float4 b) {
  return v4(a.w * v3(b) + b.w * v3(a) + cross(v3(a), v3(b)), a.w * b.w - dot(v3(a), v3(b)));
}
FN int asInt(float f) { return __float_as_int(f); }
FN float asFloat(int i) { return __int_as_float(i); }

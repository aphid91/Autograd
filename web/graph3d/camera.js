// Graph3D's camera maths, pure (no GPU), so pick.js and Node tests can use it.

export function perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  // WebGPU clip z in 0..1, column-major.
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far * nf, -1, 0, 0, far * near * nf, 0];
}

export function mul(a, b) {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
}

// An orbit camera: { target, yaw, pitch, dist } -> eye, basis and the
// view-projection matrix. yaw = pitch = 0 looks down -z at the board, y up.
export function orbit({ target, yaw, pitch, dist }, aspect) {
  const cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
  const back = [sy * cp, sp, cy * cp];                 // from target toward the eye
  const eye = target.map((t, i) => t + back[i] * dist);
  const fwd = back.map(x => -x);
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map(x => x / l); };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const right = norm(cross(fwd, [0, 1, 0]));
  const up = cross(right, fwd);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const view = [
    right[0], up[0], -fwd[0], 0,
    right[1], up[1], -fwd[1], 0,
    right[2], up[2], -fwd[2], 0,
    -dot(right, eye), -dot(up, eye), dot(fwd, eye), 1,
  ];
  const near = Math.max(0.05, dist * 0.002), far = dist * 20 + 2000;
  return { eye, right, up, viewProj: mul(perspective(0.8, aspect, near, far), view) };
}


// The die shot's optics (dieshot.js): what colour a patch of chip reflects
// under a metallurgical microscope, from first principles, as a lookup
// table the shader samples. Pure, no DOM: tests/dieoptics.test.mjs runs it.
//
// The colour of a die photograph is almost all thin-film interference. A
// chip is a stack of clear dielectrics (oxide, nitride) a few hundred nm
// thick over something reflective (silicon, polysilicon, aluminium); light
// reflected off the top of the film and off the reflector interferes, and
// which wavelengths survive depends on the film's thickness and on what is
// under it. So a colour is a function of two things -- the reflector and
// the oxide thickness above it -- and that is the table: one row per
// reflector, one column per thickness. A slider that changes a thickness
// walks the colour through Newton's sequence, the same as a soap film.
//
// Per entry: a transfer-matrix reflectance (nitride over oxide over the
// reflector, both polarisations), averaged over the illumination cone the
// objective's NA admits (which is what softens the higher orders into the
// washed-out pinks and greens of a real photo), integrated over the
// spectrum of a blackbody lamp against the CIE 1931 observer, and white-
// balanced to a camera set for a blackbody at another temperature.

// --- the spectrum ---------------------------------------------------------

export const LAMBDA = [];
for (let l = 380; l <= 780; l += 10) LAMBDA.push(l);

// CIE 1931 2-degree observer: the multi-lobe Gaussian fit of Wyman, Sloan
// and Shirley (2013), within a percent or two of the tables -- no data file.
function g(l, mu, s1, s2) { const t = (l - mu) / (l < mu ? s1 : s2); return Math.exp(-0.5 * t * t); }
export function cie(l) {
  return [
    1.056 * g(l, 599.8, 37.9, 31.0) + 0.362 * g(l, 442.0, 16.0, 26.7) - 0.065 * g(l, 501.1, 20.4, 26.2),
    0.821 * g(l, 568.8, 46.9, 40.5) + 0.286 * g(l, 530.9, 16.3, 31.1),
    1.217 * g(l, 437.0, 11.8, 36.0) + 0.681 * g(l, 459.0, 26.0, 13.8),
  ];
}

// Planck's law, unnormalised (only ratios between wavelengths matter).
export function planck(l, T) {
  const m = l * 1e-9;
  return 1 / (m ** 5 * (Math.exp(1.4388e-2 / (m * T)) - 1));
}

const XYZ_TO_RGB = [
  [3.2406, -1.5372, -0.4986],
  [-0.9689, 1.8758, 0.0415],
  [0.0557, -0.2040, 1.0570],
];
export function xyzToRgb([X, Y, Z]) {
  return XYZ_TO_RGB.map(r => r[0] * X + r[1] * Y + r[2] * Z);
}

// --- materials --------------------------------------------------------------
//
// Complex refractive indices n + ik at a few wavelengths (nm), linearly
// interpolated: handbook values to two figures, which is all a picture needs.
const TABLES = {
  si: [[380, 6.0, 0.9], [400, 5.57, 0.387], [450, 4.67, 0.13], [500, 4.30, 0.07], [550, 4.08, 0.04], [600, 3.94, 0.025], [650, 3.85, 0.016], [700, 3.78, 0.01], [780, 3.70, 0.006]],
  // Polysilicon: silicon's index with grain-boundary absorption.
  poly: [[380, 5.0, 1.6], [400, 4.8, 1.2], [450, 4.4, 0.75], [500, 4.15, 0.5], [550, 4.0, 0.35], [600, 3.9, 0.25], [650, 3.82, 0.18], [700, 3.76, 0.13], [780, 3.7, 0.08]],
  al: [[380, 0.45, 4.6], [400, 0.49, 4.86], [450, 0.62, 5.47], [500, 0.77, 6.08], [550, 0.96, 6.69], [600, 1.20, 7.26], [650, 1.49, 7.82], [700, 1.83, 8.31], [780, 2.6, 8.9]],
  cu: [[380, 1.2, 2.1], [400, 1.18, 2.21], [450, 1.17, 2.40], [500, 1.13, 2.56], [550, 1.02, 2.58], [575, 0.6, 2.7], [600, 0.30, 3.0], [650, 0.21, 3.67], [700, 0.21, 4.2], [780, 0.24, 4.9]],
  // Titanium nitride: the anti-reflective cap on an aluminium line. Golden,
  // dull in the blue; mixed into the metal's index by "ARC" (see buildLut).
  tin: [[380, 2.1, 1.2], [400, 1.95, 1.17], [450, 1.6, 1.05], [500, 1.25, 1.15], [550, 0.95, 1.6], [600, 0.85, 2.2], [650, 0.9, 2.7], [700, 1.0, 3.2], [780, 1.2, 3.8]],
  au: [[380, 1.5, 1.9], [400, 1.47, 1.95], [450, 1.38, 1.9], [500, 0.97, 1.87], [550, 0.43, 2.45], [600, 0.25, 2.98], [650, 0.17, 3.15], [700, 0.16, 3.95], [780, 0.17, 4.8]],
};
export function index(mat, l) {
  const t = TABLES[mat];
  if (l <= t[0][0]) return [t[0][1], t[0][2]];
  for (let i = 1; i < t.length; i++) {
    if (l <= t[i][0]) {
      const a = t[i - 1], b = t[i], f = (l - a[0]) / (b[0] - a[0]);
      return [a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2])];
    }
  }
  const z = t[t.length - 1];
  return [z[1], z[2]];
}
export const N_OXIDE = 1.46, N_NITRIDE = 2.02;

// --- complex arithmetic, as [re, im] ---------------------------------------
const cadd = (a, b) => [a[0] + b[0], a[1] + b[1]];
const csub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const cmul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const cdiv = (a, b) => { const d = b[0] * b[0] + b[1] * b[1]; return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d]; };
const csqrt = (a) => {
  const r = Math.hypot(a[0], a[1]);
  const re = Math.sqrt(Math.max(0, (r + a[0]) / 2)), im = Math.sqrt(Math.max(0, (r - a[0]) / 2));
  return [re, a[1] < 0 ? -im : im];
};
const ccos = (a) => [Math.cos(a[0]) * Math.cosh(a[1]), -Math.sin(a[0]) * Math.sinh(a[1])];
const csin = (a) => [Math.sin(a[0]) * Math.cosh(a[1]), Math.cos(a[0]) * Math.sinh(a[1])];
const cabs2 = (a) => a[0] * a[0] + a[1] * a[1];

// Reflectance of a stack: `films` is [[n (complex), thickness nm], ...] from
// the top down, `sub` the substrate's index, `s0` sin of the incidence angle
// in air. The characteristic-matrix method, s and p averaged.
export function reflectance(films, sub, l, s0 = 0) {
  const c0 = Math.sqrt(1 - s0 * s0);
  // cos of the angle in a medium of index n, by Snell (complex for a metal).
  const cosIn = (n) => csqrt(csub([1, 0], cmul(cdiv([s0, 0], n), cdiv([s0, 0], n))));
  let R = 0;
  for (const pol of [0, 1]) {
    const eta = (n) => {
      const c = cosIn(n);
      return pol === 0 ? cmul(n, c) : cdiv(n, c);
    };
    const eta0 = pol === 0 ? [c0, 0] : [1 / c0, 0];
    // M = product of the layers' matrices, applied to [1, eta_sub].
    let m11 = [1, 0], m12 = [0, 0], m21 = [0, 0], m22 = [1, 0];
    for (const [n, t] of films) {
      const e = eta(n);
      const d = cmul([2 * Math.PI * t / l, 0], cmul(n, cosIn(n)));
      const cd = ccos(d), sd = csin(d);
      const a11 = cd, a12 = cdiv(cmul([0, 1], sd), e), a21 = cmul(cmul([0, 1], e), sd), a22 = cd;
      [m11, m12, m21, m22] = [
        cadd(cmul(m11, a11), cmul(m12, a21)), cadd(cmul(m11, a12), cmul(m12, a22)),
        cadd(cmul(m21, a11), cmul(m22, a21)), cadd(cmul(m21, a12), cmul(m22, a22)),
      ];
    }
    const es = eta(sub);
    const B = cadd(m11, cmul(m12, es)), C = cadd(m21, cmul(m22, es));
    const r = cdiv(csub(cmul(eta0, B), C), cadd(cmul(eta0, B), C));
    R += cabs2(r) / 2;
  }
  return R;
}

// The same for the one case the table needs -- up to two lossless films
// (index n1 over n2, thicknesses t1, t2; 0 thickness is no film) over a
// substrate n + ik -- with no allocation: the table is ~300k of these.
// tests/dieoptics.test.mjs holds it to reflectance().
export function reflect2(n1, t1, n2, t2, sn, sk, l, s0) {
  const c0 = Math.sqrt(1 - s0 * s0);
  // Substrate: cos theta = sqrt(1 - (s0 / N)^2), N complex.
  const nn = sn * sn + sk * sk;
  const ir = sn / nn, ii = -sk / nn;               // 1 / N
  const qr = s0 * ir, qi = s0 * ii;                // s0 / N
  const ur = 1 - (qr * qr - qi * qi), ui = -2 * qr * qi;
  const um = Math.hypot(ur, ui);
  const cr = Math.sqrt(Math.max(0, (um + ur) / 2));
  let ci = Math.sqrt(Math.max(0, (um - ur) / 2)); if (ui < 0) ci = -ci;
  let R = 0;
  for (let pol = 0; pol < 2; pol++) {
    // Matrix [[m11, m12], [m21, m22]], complex, starts as identity.
    let a = 1, ai = 0, b = 0, bi = 0, c = 0, ci2 = 0, d = 1, di = 0;
    for (let f = 0; f < 2; f++) {
      const n = f === 0 ? n1 : n2, t = f === 0 ? t1 : t2;
      if (!(t > 0)) continue;
      const s = s0 / n, cf = Math.sqrt(1 - s * s);
      const e = pol === 0 ? n * cf : n / cf;
      const del = 2 * Math.PI * n * t * cf / l;
      const co = Math.cos(del), si = Math.sin(del);
      // Layer: [[co, i si/e], [i e si, co]].
      const x12 = si / e, x21 = e * si;
      const na = a * co - bi * x21, nai = ai * co + b * x21;
      const nb = -ai * x12 + b * co, nbi = a * x12 + bi * co;
      const nc = c * co - di * x21, nci = ci2 * co + d * x21;
      const nd = -ci2 * x12 + d * co, ndi = c * x12 + di * co;
      a = na; ai = nai; b = nb; bi = nbi; c = nc; ci2 = nci; d = nd; di = ndi;
    }
    // eta of the substrate: s: N cos, p: N / cos.
    let er, ei;
    if (pol === 0) { er = sn * cr - sk * ci; ei = sn * ci + sk * cr; }
    else { const m = cr * cr + ci * ci; er = (sn * cr + sk * ci) / m; ei = (sk * cr - sn * ci) / m; }
    const e0 = pol === 0 ? c0 : 1 / c0;
    // B = a + b eta, C = c + d eta; r = (e0 B - C) / (e0 B + C).
    const Br = a + b * er - bi * ei, Bi = ai + b * ei + bi * er;
    const Cr = c + d * er - di * ei, Ci = ci2 + d * ei + di * er;
    const pr = e0 * Br - Cr, pi = e0 * Bi - Ci, qr2 = e0 * Br + Cr, qi2 = e0 * Bi + Ci;
    R += (pr * pr + pi * pi) / (qr2 * qr2 + qi2 * qi2) / 2;
  }
  return R;
}

// The illumination cone: incidence angles up to asin(NA), weighted by
// sin(theta) cos(theta) (a uniformly filled pupil), on a few nodes.
export function coneNodes(na, k = 5) {
  const tmax = Math.asin(Math.min(0.95, Math.max(0, na)));
  if (k <= 1 || tmax < 1e-3) return [[0, 1]];
  const out = [];
  let sum = 0;
  for (let i = 0; i < k; i++) {
    const t = tmax * (i + 0.5) / k;
    const w = Math.sin(t) * Math.cos(t);
    out.push([Math.sin(t), w]); sum += w;
  }
  return out.map(([s, w]) => [s, w / sum]);
}

// --- the table ----------------------------------------------------------------

// The table's rows: what reflects, and whether the passivation stack is over it.
export const ROWS = [
  { name: "si", mat: "si", stack: true },          // field and active silicon
  { name: "poly", mat: "poly", stack: true },
  { name: "metal", mat: "metal", stack: true },    // metal under oxide (M1, M2)
  { name: "bare", mat: "metal", stack: false },    // a pad opening: bare metal
  { name: "gold", mat: "au", stack: false },       // ball-bond residue
  { name: "scribe", mat: "si", stack: false },     // the scribe lane: bare silicon
];
export const ROW = Object.fromEntries(ROWS.map((r, i) => [r.name, i]));
export const LUT_W = 512;

// opts: { tMax (nm, the last column), nitride (nm over everything with a
// stack), metal ("al" | "cu"), arc (0..1, how far a line's index is pulled
// toward its TiN cap), lampK, wbK (camera white balance), na }.
// Returns Float32Array(ROWS.length * LUT_W * 4), linear RGB, row-major.
export function buildLut(opts) {
  const { tMax = 3000, nitride = 0, metal = "al", arc = 0, lampK = 3200, wbK = 3200, na = 0.4 } = opts;
  const nodes = coneNodes(na);
  const cmf = LAMBDA.map(cie);
  // Both lights normalised to unit luminance, so only their colour differs.
  const lum = (light) => light.reduce((s, v, i) => s + v * cmf[i][1], 0);
  const norm = (light) => { const y = lum(light); return light.map(v => v / y); };
  const lamp = norm(LAMBDA.map(l => planck(l, lampK)));
  const ref = norm(LAMBDA.map(l => planck(l, wbK)));
  const integrate = (spec, light) => {
    const xyz = [0, 0, 0];
    for (let i = 0; i < LAMBDA.length; i++) for (let k = 0; k < 3; k++) xyz[k] += spec[i] * light[i] * cmf[i][k];
    return xyzToRgb(xyz);
  };
  // White balance (von Kries, in linear RGB): a perfect mirror under the
  // light the camera is set for comes out (1, 1, 1). Under another lamp it
  // keeps that lamp's tint -- tungsten under a daylight setting reads amber.
  const ones = LAMBDA.map(() => 1);
  const wRef = integrate(ones, ref);
  const gain = wRef.map(v => 1 / v);
  const lampW = 1;
  const out = new Float32Array(ROWS.length * LUT_W * 4);
  // The lamp times the observer, per wavelength, once.
  const LC = LAMBDA.map((l, i) => [lamp[i] * cmf[i][0], lamp[i] * cmf[i][1], lamp[i] * cmf[i][2]]);
  const spec = new Float64Array(LAMBDA.length);
  ROWS.forEach((row, ri) => {
    const mat = row.mat === "metal" ? metal : row.mat;
    // A capped line (row "metal") is the metal's index blended toward
    // TiN's by `arc`; an opened pad ("bare") has had its cap etched off.
    const a = row.name === "metal" ? arc : 0;
    const subs = LAMBDA.map(l => { const m = index(mat, l), c = index("tin", l); return [m[0] + a * (c[0] - m[0]), m[1] + a * (c[1] - m[1])]; });
    for (let j = 0; j < LUT_W; j++) {
      const o = (ri * LUT_W + j) * 4;
      // No stack: every column is the same.
      if (!row.stack && j > 0) { out.set(out.subarray(o - 4, o), o); continue; }
      const t = row.stack ? tMax * j / (LUT_W - 1) : 0;
      const tn = row.stack ? nitride : 0;
      const xyz = [0, 0, 0];
      for (let i = 0; i < LAMBDA.length; i++) {
        let R = 0;
        for (const [s0, w] of nodes) R += w * reflect2(N_NITRIDE, tn, N_OXIDE, t, subs[i][0], subs[i][1], LAMBDA[i], s0);
        spec[i] = R;
        xyz[0] += R * LC[i][0]; xyz[1] += R * LC[i][1]; xyz[2] += R * LC[i][2];
      }
      const rgb = xyzToRgb(xyz);
      for (let k = 0; k < 3; k++) out[o + k] = Math.max(0, rgb[k] * gain[k] / lampW);
      out[o + 3] = 1;
    }
  });
  return out;
}

// One entry, for tests and fitting: row name, thickness in nm.
export function lutAt(lut, opts, rowName, t) {
  const tMax = opts.tMax ?? 3000;
  const j = Math.max(0, Math.min(LUT_W - 1, Math.round(t / tMax * (LUT_W - 1))));
  const o = (ROW[rowName] * LUT_W + j) * 4;
  return [lut[o], lut[o + 1], lut[o + 2]];
}

export const toSrgb = (v) => {
  v = Math.max(0, Math.min(1, v));
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
};

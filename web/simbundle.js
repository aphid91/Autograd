// A board, ready to tick, as one block of bytes for the desktop viewer
// (viewer/sim.py): everything FastSim's constructor works out from a synced
// Sim -- the gates, the runs, the folded Sources, the wake list -- so the
// viewer needs none of the board's rules, only the arrays.
//
// The format: "GSIM", a u32 version, a u32 header length, the header as
// UTF-8 JSON (padded with spaces so the data starts on 8 bytes), then the
// arrays, each on 8 bytes. The header names each array's type, offset (from
// the start of the data) and length. Little-endian, as typed arrays are on
// every machine this runs on.
//
// Bump BUNDLE_VERSION, here and in viewer/bundle.py, whenever an array's
// meaning changes or one is removed.

import { INIT_ARRAYS, checkOps } from "./wasmsim.js";

export const BUNDLE_VERSION = 1;

// Beside what the C's init() reads: what Python needs to know of each gate.
const EXTRA = [["i4", "gRow"], ["i4", "srcK"], ["u1", "waits"], ["u1", "mode"]];
const TYPES = { f8: Float64Array, i4: Int32Array, f4: Float32Array, u1: Uint8Array, i1: Int8Array };

// `fast`: a FastSim (or WasmSim) compiled from a fresh Sim, at tick 0.
export function packSim(fast) {
  if (fast.tick !== 0) throw new Error("packSim: the viewer starts boards at tick 0");
  checkOps(fast.T);
  const arrays = {}, parts = [];
  let size = 0;
  const put = (type, name) => {
    const src = fast[name];
    const a = src instanceof TYPES[type] ? src : TYPES[type].from(src);
    arrays[name] = [type, size, a.length];
    parts.push([size, new Uint8Array(a.buffer, a.byteOffset, a.byteLength)]);
    size = (size + a.byteLength + 7) & ~7;
  };
  // The wheel is the C's own (the caller makes it), so it is named in the
  // order but not sent.
  const order = INIT_ARRAYS.map(([type, name, own]) => {
    if (!own) put(type, name);
    return [type, name];
  });
  for (const [type, name] of EXTRA) put(type, name);
  const header = {
    order, arrays,
    G: fast.G, N: fast.N, K: fast.srcs.length, NE: fast.eSrc.length, NFD: fast.foldDirect.length, WM: fast.WM,
    speed: fast.v, spacing: fast.d, ceilD: fast.ceilD, limit: fast.LIMIT, unit: fast.T.sim.UNIT,
    gLen: fast.gLen, dLen: fast.dLen, aLen: fast.aLen,
    stats: { ...fast.stats },   // seeds count as pushed before the first tick
    fillPending: fast.fillPending, truthOn: !!fast.truthOn, opNone: fast.OP.OP_NONE,
  };
  let json = new TextEncoder().encode(JSON.stringify(header));
  const padded = new Uint8Array(Math.ceil((json.length + 12) / 8) * 8 - 12).fill(32);
  padded.set(json);
  const out = new Uint8Array(12 + padded.length + size), dv = new DataView(out.buffer);
  out.set([0x47, 0x53, 0x49, 0x4d]);   // "GSIM"
  dv.setUint32(4, BUNDLE_VERSION, true);
  dv.setUint32(8, padded.length, true);
  out.set(padded, 12);
  for (const [at, bytes] of parts) out.set(bytes, 12 + padded.length + at);
  return out;
}

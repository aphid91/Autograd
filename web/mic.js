// Audio > microphone: the board heard from one point, through its walls.
// Loaded only when it is switched on.
//
// Light goes both ways: what a lamp at the listener sends to a machine is
// what that machine's sound sends to the listener. So one solve of the
// light (hrc.js), with a single lamp where the microphone is, gives every
// machine's and belt's loudness at once. A machine in the lamp's shadow is
// one that is heard round corners, or through a wall, or not at all.
//
// The solve is only of the walls, so it is needed when the microphone or
// the board moves, not every tick.
//
//   Mic         asks the GPU, one question at a time, and keeps the answer
//   earshot()   an answer as the `mic` factor of a space (space.js); pure

export const MIC_N = 256, MIC_PPC = 2;     // so it hears 64 cells each way
export const MIC_SILENT = 0.004;           // quieter than this is not heard at all
const LAMP_R = 0.5, LAMP_S = 40;

// The part of the board solved: whole cells, the microphone in the middle.
export const micFrame = ([x, y]) => ({ ppc: MIC_PPC, cells: MIC_N / MIC_PPC, x0: Math.round(x) - MIC_N / MIC_PPC / 2, y0: Math.round(y) - MIC_N / MIC_PPC / 2 });

// `field`: { at: [x, y], x0, y0, ppc, N, light: Float32Array(N * N), key },
// light in the lamp's own terms: 1 / (cells away), less what is in the way.
// `reach`: the distance, in cells, out to which an unhindered sound is at
// full volume; beyond, it falls as 1 / distance. `muffle` 0..1 is how far a
// wall closes the low-pass. A box or a run is heard from its loudest pixel.
//
// Each answer is { gain, open, clear }: open is the gain had nothing been in
// the way, clear the share of the sound that got through.
export function earshot(field, { reach = 4, muffle = 0.6 } = {}) {
  const { at, x0, y0, ppc, N, light } = field, edge = N / ppc / 2;
  // Every pixel's answer once, so a board of thousands costs only lookups.
  const opens = new Float32Array(N * N), gains = new Float32Array(N * N);
  for (let j = 0, k = 0; j < N; j++) for (let i = 0; i < N; i++, k++) {
    const dx = (i + 0.5) / ppc + x0 - at[0], dy = (j + 0.5) / ppc + y0 - at[1], d = Math.sqrt(dx * dx + dy * dy);
    // Eased out over the last fifth of the plane, so its edge is not heard.
    const e = Math.min(1, Math.max(0, (edge - 1 - d) / (edge * 0.2)));
    opens[k] = Math.min(1, reach / Math.max(d, 1e-3)) * e;
    gains[k] = opens[k] * Math.min(1, light[k] * Math.max(d, LAMP_R));
  }
  const look = (ax, ay, bx, by, best) => {
    const i0 = Math.max(0, Math.floor((ax - x0) * ppc)), i1 = Math.min(N - 1, Math.ceil((bx - x0) * ppc) - 1);
    const j0 = Math.max(0, Math.floor((ay - y0) * ppc)), j1 = Math.min(N - 1, Math.ceil((by - y0) * ppc) - 1);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const k = j * N + i;
      if (opens[k] > best.open) best.open = opens[k];
      if (gains[k] > best.gain) { best.gain = gains[k]; best.clear = gains[k] / opens[k]; }
    }
    return best;
  };
  const done = (b) => { if (b.gain < MIC_SILENT) { b.gain = 0; b.clear = 0; } return b; };
  const none = () => ({ gain: 0, open: 0, clear: 0 });
  return {
    key: `${field.key}|${reach}|${muffle}`, muffle, at,
    // A machine: half a cell round it counts, where the sound leaves it.
    box: (ax, ay, bx, by) => done(look(ax - 0.5, ay - 0.5, bx + 0.5, by + 0.5, none())),
    cells: (cells) => { const b = none(); for (const [x, y] of cells) look(x, y, x + 1, y + 1, b); return done(b); },
  };
}

export class Mic {
  // `onHeard`: called when a new answer is in.
  constructor(onHeard = null) { this.onHeard = onHeard; this.field = null; this.busy = false; this.failed = null; this.n = 0; this.asked = null; this.stage = null; }
  // Listen at `at` ([x, y], cells) on `scene` (main.js lightScene()), with
  // walls 0..1. Cheap to call every frame: it asks only when something
  // changed and the last answer is in.
  listen(scene, at, walls) {
    const p = at.map(v => Math.round(v * 20) / 20), key = `${p}|${walls}|${scene.geomKey}`;
    if (this.busy || this.failed || key === this.asked) return;
    this.busy = true; this.asked = key;
    this.ask(scene, p, walls, key).catch((e) => {
      // A lost device is asked for again, a few times.
      this.stage = null; this.asked = null;
      if ((this.tries = (this.tries || 0) + 1) > 3) { this.failed = e; console.warn("microphone", e); this.onHeard?.(e); }
    }).finally(() => { this.busy = false; });
  }
  async ask(scene, p, walls, key) {
    const { lightDevice, Stage } = await import("./lightboard.js");
    const device = await lightDevice();
    if (!this.stage || this.stage.device !== device) {
      this.stage = new Stage(device, MIC_N);
      this.row = Math.ceil(MIC_N * 8 / 256) * 256;
      this.out = device.createBuffer({ size: this.row * MIC_N, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    }
    const st = this.stage, frame = micFrame(p);
    st.geometry(scene.geomKey, scene.board, scene.lists, scene.sim);
    st.status(null, 1); st.layers(null);
    st.moving([], [], [{ x: p[0], y: p[1], r: LAMP_R, rgb: [LAMP_S, LAMP_S, LAMP_S], stop: 8 }]);
    const enc = device.createCommandEncoder();
    // The machine the microphone is held over is no wall to it.
    st.encode(enc, frame, { gateStop: walls * 0.7, haze: 0, hole: p, bare: true }, null);
    enc.copyTextureToBuffer({ texture: st.hrc.light }, { buffer: this.out, bytesPerRow: this.row }, [MIC_N, MIC_N]);
    device.queue.submit([enc.finish()]);
    await this.out.mapAsync(GPUMapMode.READ);
    const half = new Uint16Array(this.out.getMappedRange()), light = new Float32Array(MIC_N * MIC_N), w = this.row / 2;
    // An opaque lamp of radius r at distance d fills 2 r / d of the view.
    const k = 1 / (2 * LAMP_R * LAMP_S);
    for (let y = 0; y < MIC_N; y++) for (let x = 0; x < MIC_N; x++) light[y * MIC_N + x] = k * fromHalf(half[y * w + x * 4]);
    this.out.unmap();
    this.field = { at: p, ...frame, N: MIC_N, light, key: `${key}#${++this.n}` }; this.tries = 0;
    this.onHeard?.(null);
  }
}

// A 16-bit float's value (finite, not negative: it is light).
export function fromHalf(h) {
  const e = (h >> 10) & 31, m = h & 1023;
  return h & 32768 ? 0 : e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15);
}

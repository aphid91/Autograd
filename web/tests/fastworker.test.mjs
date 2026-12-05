// The worker ticking with a FastSim (simhost.js refresh(), fastDelta()):
// the main thread's mirror against a reference Sim, after every delta. The
// worker tests (worker.test.mjs) configure audio, which hands the ticking
// back to Sim, so these run with none: every delta here is a FastSim's.
//
// Cases: deltas of 1 to 60 ticks; an edit and a Reset with the worker ahead
// unseen; the main thread taking over (a FastSim compiled from a state
// under way); a worker started late; the fast tick switched off and on
// mid-run; button presses sent while it ticks; truthiness bits.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Board } from "../board.js";
import { Sim } from "../sim.js";
import { installWebTypes } from "../webtypes.js";
import { Screen } from "../pixel.js";
import { SimHost, applyDelta, exportFull, boardMessage } from "../simhost.js";
import { stateLine } from "./sim_state.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const T = installWebTypes(JSON.parse(readFileSync(join(here, "..", "types.json"), "utf8")));
const loadBoard = async (path) => {
  const b = readFileSync(path);
  return Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
};

const stamps = (sim) => sim.order.map(s => `${s.lastPush},${s.lastPop},${s.truth}`).join(" ") + " | " +
  sim.gates.map(g => `${sim.fired[g.row]}/${sim.truth[g.row]}`).join(" ");
const screenLine = (sim) => [...sim.screen.px].map(([r, p]) => `${r}:${p.css}:${p.z}`).join(" ");
const buttons = (sim) => [...sim.buttons].map(([r, b]) => `${r}:${b.ev},${b.on},${b.held}`).join(" ");

function same(mirror, ref, at) {
  const a = stateLine(mirror), b = stateLine(ref);
  if (a !== b) {
    const pa = a.split(" ; "), pb = b.split(" ; ");
    const i = pa.findIndex((x, j) => x !== pb[j]);
    assert.fail(`${at}: the mirror differs, first at ${pa[i]?.slice(0, 160)} vs ${pb[i]?.slice(0, 160)}`);
  }
  assert.equal(stamps(mirror), stamps(ref), `${at}: activity stamps or truth`);
  assert.equal(screenLine(mirror), screenLine(ref), `${at}: the Pixel screen`);
  assert.equal(buttons(mirror), buttons(ref), `${at}: the buttons`);
}

// The main thread and the worker in one process, as worker.test.mjs's Pair
// but with no audio.
class Pair {
  constructor(mirror) {
    this.epoch = 0;
    this.inbox = [];
    this.mirror = mirror;
    mirror.screen ||= new Screen();
    mirror.truthOn = true;
    this.host = new SimHost(T, (m) => this.inbox.push(structuredClone(m)));
    mirror.onRebuild = (alloc) => this.send({ ...boardMessage(mirror, alloc, false), epoch: ++this.epoch });
    this.send({ ...boardMessage(mirror, mirror.lastAlloc, true), epoch: ++this.epoch });
    this.send({ ...exportFull(mirror), epoch: this.epoch });
    this.send({ type: "pixels", on: true });
    this.send({ type: "truth", on: true });
  }
  send(m) { const { transfer, ...rest } = m; this.host.message(structuredClone(rest)); }
  frame() {
    this.mirror.sync();
    this.send({ type: "pull" });
    this.drain();
  }
  drain() {
    for (const d of this.inbox.splice(0)) if (d.epoch === this.epoch) applyDelta(this.mirror, d, this.mirror.screen);
  }
  takeOver(n) {
    for (let i = 0; i < n; i++) this.mirror.step();
    this.send({ ...exportFull(this.mirror), epoch: ++this.epoch });
  }
}

function reference(board) {
  const sim = new Sim(T, board);
  sim.screen = new Screen();
  sim.truthOn = true;
  return sim;
}

for (const name of ["cpu.npz", "web/presentations/BottomFeeder.npz", "web/saves/GameOfLife_SLOW.npz"]) {
  test(`the mirror follows a fast worker exactly: ${name}`, async () => {
    const path = join(root, name);
    const pair = new Pair(new Sim(T, await loadBoard(path)));
    const ref = reference(await loadBoard(path));
    const host = pair.host;
    const press = ref.gates.filter(g => g.sim.button).map(g => g.row);
    let t = 0, k = 0;
    const run = (n) => {
      for (let i = 0; i < n; i++) {
        // A finger landing or leaving, sent to the worker while it ticks.
        if (press.length && (t + i) % 13 === 4) {
          const row = press[k++ % press.length], d = k % 3 ? 1 : -1;
          pair.send({ type: "press", row, delta: d, revision: pair.mirror.board.revision });
          ref.press(row, d);
        }
        host.ticker().step(); ref.step();
      }
      t += n;
    };
    const frame = (label) => { pair.frame(); ref.sync(); same(pair.mirror, ref, `${label}, tick ${t}`); };
    const chunks = [1, 7, 60, 3, 25, 1, 40, 2];

    assert.ok(host.fast, "the worker ticks with a FastSim");
    for (let i = 0; i < 12; i++) { run(chunks[i % chunks.length]); frame("running"); }

    // Ticks the mirror never sees, then an edit.
    for (let i = 0; i < 9; i++) host.ticker().step();
    const src = pair.mirror.gates.find(g => g.td.name === "source");
    pair.mirror.board.setEmit(src.row, 3.5);
    ref.board.setEmit(src.row, 3.5);
    frame("after an edit");
    assert.ok(host.fast, "a FastSim for the new board");
    for (let i = 0; i < 6; i++) { run(chunks[i]); frame("after an edit"); }

    // A Reset, with the worker ahead again.
    for (let i = 0; i < 9; i++) host.ticker().step();
    pair.mirror.reset(); ref.reset(); t = 0;
    frame("after a Reset");
    for (let i = 0; i < 6; i++) { run(chunks[i + 1]); frame("after a Reset"); }

    // The main thread takes over and hands its state back: a FastSim
    // compiled from a state under way.
    for (let i = 0; i < 9; i++) host.ticker().step();
    pair.takeOver(12);
    for (let i = 0; i < 12; i++) ref.step();
    t += 12;
    pair.drain();
    assert.ok(host.fast, "a FastSim for the handed-back state");
    for (let i = 0; i < 6; i++) { run(chunks[i]); frame("after the takeover"); }

    // The fast tick off (Sim ticks on from the FastSim's state) and on.
    pair.send({ type: "fast", on: false });
    assert.equal(host.fast, null);
    for (let i = 0; i < 4; i++) { run(chunks[i]); frame("fast off"); }
    pair.send({ type: "fast", on: true });
    assert.ok(host.fast);
    for (let i = 0; i < 4; i++) { run(chunks[i + 2]); frame("fast on again"); }
  });
}

test("a fast worker started late, after edits, lines up with the mirror", async () => {
  const path = join(root, "web/presentations/BottomFeeder.npz");
  const mirror = new Sim(T, await loadBoard(path)), ref = reference(await loadBoard(path));
  mirror.screen = new Screen();
  mirror.truthOn = true;
  const src = mirror.gates.find(g => g.td.name === "source");
  for (const sim of [mirror, ref]) {
    for (let i = 0; i < 40; i++) sim.step();
    sim.board.setEmit(src.row, 2);
    for (let i = 0; i < 30; i++) sim.step();
    sim.reset();
    for (let i = 0; i < 25; i++) sim.step();
  }
  const pair = new Pair(mirror);
  assert.ok(pair.host.fast);
  for (let f = 0; f < 10; f++) {
    for (let i = 0; i < 1 + f * 3; i++) { pair.host.ticker().step(); ref.step(); }
    pair.frame();
    same(pair.mirror, ref, `frame ${f}`);
  }
});

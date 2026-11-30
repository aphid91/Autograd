// The keyboard: a web-only machine that types into a running simulation.
//
// To the engine it is a button whose events are the typed codes: one input
// and one output, and it fires only when POLLED -- a token arriving on its
// input is consumed and answered with one token out. Each press of a key,
// with the keyboard inspected in the Hand, queues one ASCII code (ascii.js
// keyCode()/inputCodes()) on that keyboard (Sim.inject()), and a poll takes
// the queue's head -- one token per poll, back pressure holding the rest.
//
// With WAIT on (button.js WAIT_BIT in slot 26; on for a fresh keyboard), a
// poll waits on the input until a key is queued, so a keyboard fed by a
// Source emits exactly what is typed. With it off it is a POLLED keyboard:
// a poll with nothing queued is answered with 0, as an off button is. An
// unfed input starves it, like any other gate.
//
// 5 x 3, beige, its output in the middle of a long side and its input
// straight across on the other: authored at facing +X with the output on
// the north face of the middle top cell, the input on the south face of the
// middle bottom cell. Flip would only do what a half turn does, so it is
// not offered.
//
// Its type id is new (KEYBOARD_TYPE, past every desktop type), so a save
// holding one is web-only: the desktop does not know the id. Accepted.

import { placePorts } from "./pixel.js";
import { F_BTN_MODE } from "./button.js";

export const KEYBOARD_TYPE = 13;
const FOOTPRINT = [5, 3];
// [lx, ly, face] at facing +X: out the north face of the middle top cell,
// in the south face of the middle bottom cell.
const OUT = [[2, 2, 1]];
const IN = [[2, 0, 3]];
export const KEYBOARD_COLOUR = [0.62, 0.57, 0.46];
// A press queued past this many waiting tokens is dropped.
export const KEY_QUEUE_MAX = 256;

export function installKeyboard(T) {
  if (T.types[KEYBOARD_TYPE]) {
    if (T.types[KEYBOARD_TYPE].class === "Keyboard") return T;
    throw new Error(`type id ${KEYBOARD_TYPE} is taken: the keyboard needs a new one`);
  }
  if (T.entity.STRIDE <= F_BTN_MODE || F_BTN_MODE < T.entity.F_EMIT + 4 * T.sim.MAX_CHANNELS) {
    throw new Error(`entity slot ${F_BTN_MODE} is not free for a keyboard's wait flag`);
  }
  const orient = {};
  for (let d = 0; d < 4; d++) {
    for (const fl of [0, 1]) {
      const [w, h] = d % 2 ? [FOOTPRINT[1], FOOTPRINT[0]] : FOOTPRINT;
      orient[`${d}${fl}`] = { w, h, inputs: placePorts(FOOTPRINT, IN, d, !!fl), outputs: placePorts(FOOTPRINT, OUT, d, !!fl), pass: [] };
    }
  }
  T.types[KEYBOARD_TYPE] = {
    name: "keyboard", class: "Keyboard", kind: "structure", footprint: FOOTPRINT,
    colour: KEYBOARD_COLOUR, chiral: false, glyph: "keys", orient,
    // Fires on a poll (FIRE_ALL over its one input); the constant it emits
    // is the queue's head, or 0 (Sim.fire()).
    sim: { fire_rule: T.sim.FIRE_ALL, in_ch: [0], out_ch: [0], n_in: 1, n_out: 1,
           ops: [[T.sim.OPS.OP_CONST]], select: null, keyboard: true },
  };
  return T;
}

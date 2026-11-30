// Where a machine's ports and extent come from. Every machine's are its
// TYPE's, rotated (types.json `orient[dir + flip]`) -- except a button,
// which the player can resize (resizable_buttons.md): its are worked out
// from its own size. Everything that asks "where are this entity's ports,
// how big is it" asks here, so a resized button cannot be read at 3 x 3 by
// one reader and at its real size by another (the sim and the board
// disagreeing about which cells connect).
//
// A button's size is AUTHORED -- [aw, ah] at facing +X -- so turning it
// never changes it. A row stores the PLACED extent (F_W, F_H); a stamp
// entry carries `size` (authored), absent on everything else and on stamps
// made before buttons were resizable, which are 3 x 3.

import { buttonOrient, buttonChiral, BUTTON_SIZE } from "./button.js";

export const isButtonType = (td) => td?.class === "Button";

// The authored size of a placed w x h extent at facing `dir`.
export const authoredSize = (w, h, dir) => (dir % 2 ? [h, w] : [w, h]);

// A button's size, or the fresh one; null for anything else.
export const sizeOrDefault = (td, size) => (isButtonType(td) ? (size || BUTTON_SIZE) : null);

// The placed orientation { w, h, inputs, outputs, pass } of a machine of
// type `td` at `dir`/`flip`, `size` its authored size (a button only).
export function orientFor(td, dir, flip, size = null) {
  if (isButtonType(td) && size) return buttonOrient(size[0], size[1], dir | 0, !!flip);
  return td.orient[`${dir | 0}${flip ? 1 : 0}`];
}

// Whether a mirror changes this machine: the type's own answer, except a
// button's depends on its height.
export function chiralFor(td, size = null) {
  if (isButtonType(td)) return buttonChiral(size || BUTTON_SIZE);
  return !!td?.chiral;
}

// A stable key for one machine shape -- what may share a cached geometry
// (flow.js): the type, its facing, flip and (a button) size.
export const shapeKey = (dir, flip, size) => `${dir | 0}${flip ? 1 : 0}${size ? `:${size[0]}x${size[1]}` : ""}`;

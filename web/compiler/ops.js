// The compiler's arithmetic: every primitive exactly as the machines compute
// it (sim.js evalOps(): a double result rounded to float32 when it lands in
// a channel), so constant folding, the reference interpreter and the board
// agree to the bit. Pure; no dependencies.
//
// Each operator of the language is defined here in terms of what it lowers
// to, not in terms of C. So `a / b` is `a * (1/b)` (Reciprocal, then Mac),
// `min` is `-max(-a, -b)`, and a comparison is a test of one signal against
// zero. Where that differs from C it is a decision, recorded beside the op.

export const VALUE_LIMIT = 16777216;           // types.json sim.VALUE_LIMIT
export const NEG_HUGE = -3.4028234663852886e38;   // the lowest float32: max(x, NEG_HUGE) == x for every value

const f = Math.fround;

// sim.js clampValue(): only a result infinite as float32 clamps.
function clamp(v) {
  const r = f(v);
  return r === Infinity ? VALUE_LIMIT : r === -Infinity ? -VALUE_LIMIT : r;
}

// Shear's sum. Not clamped (OP_ADD), so it can reach +/-Infinity.
export const add = (a, b) => f(a + b);
// Mac: z + x*y, one rounding (a float32 product is exact in a double).
export const mac = (x, y, z) => f(z + x * y);
// a - b lowers to Mac(b, -1, a), or Shear(a, -b) against a constant: the
// same number either way.
export const sub = (a, b) => f(a - b);
// a * b lowers to Mac(a, b, -0): adding -0 keeps a negative zero product.
export const mul = (a, b) => f(-0 + a * b);
export const neg = (a) => f(-0 + a * -1);
// Reciprocal (OP_RECIP): 1/0 clamps, keeping the zero's sign.
export function recip(x) {
  if (x === 0) return Object.is(x, -0) ? -VALUE_LIMIT : VALUE_LIMIT;
  return clamp(1 / x);
}
export const div = (a, b) => mul(a, recip(b));
// Max (OP_MAX): NaN if either is; otherwise the first unless the second is
// larger -- so max(-0, +0) is +0 and max(+0, -0) is -0, as the machine does.
export function max(a, b) {
  if (a !== a || b !== b) return NaN;
  return clamp(a > b ? a : b);
}
export const min = (a, b) => neg(max(neg(a), neg(b)));
export const abs = (a) => max(a, neg(a));
// Floor (OP_FLOOR): an infinity clamps first.
export function floor(x) {
  return x !== x ? x : Math.floor(clamp(x));
}
// a % b = a - b * floor(a / b): the sign follows b, as Python's does.
export const mod = (a, b) => sub(a, mul(b, floor(div(a, b))));

// Comparisons. Every condition is one signal tested against zero (> 0 is
// true), possibly negated -- which is all a Route, Merge or Swap can ask.
// So `a <= b` is "not (a - b > 0)": with a NaN it is true, where C says
// false. NaN in a condition is otherwise unspecified (and/or may differ).
export function compare(op, a, b) {
  switch (op) {
    case ">": return sub(a, b) > 0;
    case "<": return sub(b, a) > 0;
    case ">=": return !(sub(b, a) > 0);
    case "<=": return !(sub(a, b) > 0);
    case "==": return !(abs(sub(a, b)) > 0);
    case "!=": return abs(sub(a, b)) > 0;
  }
  throw new Error(`unknown comparison ${op}`);
}

// A value used as a condition is true when it is not zero, as in C -- the
// test the machines can make is |x| > 0.
export const truthy = (x) => abs(x) > 0;

export const BINARY = { "+": add, "-": sub, "*": mul, "/": div, "%": mod };
export const BUILTINS = {
  floor: { n: 1, fn: floor },
  abs: { n: 1, fn: abs },
  max: { n: 2, fn: max },
  min: { n: 2, fn: min },
};

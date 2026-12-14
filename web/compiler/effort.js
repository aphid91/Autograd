// The editor's two compile choices, as data.
//
// EFFORTS: how many layouts to try (layout.js opts.tries), keeping the best
// by layoutScore(). p80 is the 80th-percentile compile time, in ms, over the
// editor's examples and compiler/bench.js -- measured by
// `node web/tests/bench_layout.mjs --effort` (Node, one core of the machine
// that ran it; re-run it and paste here when the layout changes). It is a
// guide to how long to expect, not a promise: a phone is slower.
//
// DOMAINS: the contracts of domain.js.

// netlists: how many of those orders' distinct netlists are laid out (each
// with `tries`), the best kept: two at half the tries scored better than one
// (CLAUDE.md, "Experiments on the score").
// orders: copy orders tried (lower()'s orderSeed); dense: dense.js's
// restarts for a whole program under the editor's dense threshold (0: not
// tried). Module blocks are cached, so they cost their time once: p80 is a
// program's first compile (an empty cache), p80warm a compile after it.
export const EFFORTS = [
  { key: "fast", label: "Fast", tries: 1, netlists: 1, orders: 4, dense: 0, p80: 2473, p80warm: 2024 },
  { key: "thorough", label: "Thorough", tries: 2, netlists: 2, orders: 16, dense: 3, p80: 8768, p80warm: 5637 },
  { key: "deep", label: "Deep", tries: 6, netlists: 2, orders: 32, dense: 8, p80: 23640, p80warm: 18855 },
];

export const DOMAINS = [
  { key: "float", label: "Any value", title: "Every float32 value, bit for bit (-0, NaN and the clamps included)." },
  { key: "int", label: "Integers", title: "Every input is an integer under 2^23, and an output of -0 is the same as 0: allows smaller circuits." },
  { key: "bool", label: "Booleans", title: "Every input is 0 or 1, and only an output's truthiness (> 0) matters: allows much smaller circuits." },
];

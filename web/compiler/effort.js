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

export const EFFORTS = [
  { key: "fast", label: "Fast", tries: 1, p80: 902 },
  { key: "thorough", label: "Thorough", tries: 4, p80: 4133 },
  { key: "deep", label: "Deep", tries: 12, p80: 10476 },
];

export const DOMAINS = [
  { key: "float", label: "Any value", title: "Every float32 value, bit for bit (-0, NaN and the clamps included)." },
  { key: "int", label: "Integers", title: "Every input is an integer under 2^23, and an output of -0 is the same as 0: allows smaller circuits." },
  { key: "bool", label: "Booleans", title: "Every input is 0 or 1, and only an output's truthiness (> 0) matters: allows much smaller circuits." },
];

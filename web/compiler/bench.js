// The layout benchmark's corpus: programs bigger than the editor's examples,
// each with inputs that exercise it. tests/bench_layout.mjs lays out these and
// the examples and reports belts, tunnels and area; tests/compiler.test.mjs
// runs every one on the board against the interpreter.
//
// Chosen for shapes the examples lack: a wide pure DAG with heavy fanout (the
// sorting network, the matrix product), a long pipeline with state carried
// round a forever loop (the FIR filter), loops with several variables and
// multiplies inside (Mandelbrot, Newton), nested loops with an early-out
// condition (primes), and a dispatch on a stream of opcodes (the calculator).
// The last six are logic circuits for the boolean mode (domain.js).
//
// `modes`: the contracts a program meets (domain.js) -- "int" when its
// inputs are integers, "bool" when they are 0 or 1 and only its outputs'
// truthiness matters. Every program meets "float".

export const BENCH = [
  { name: "Sorting network (8)", modes: ["int"], inputs: { a0: [5, -1, 3], a1: [2, 8, 3], a2: [9, 0, 1], a3: [1, 4, 1], a4: [7, -3, 2], a5: [3, 6, 2], a6: [8, 2, 0], a7: [0, 1, 7] }, text:
`// Eight values sorted by a fixed network of 19 compare-exchanges.
in a0, a1, a2, a3, a4, a5, a6, a7;
out s0, s1, s2, s3, s4, s5, s6, s7;

let x0 = a0; let x1 = a1; let x2 = a2; let x3 = a3;
let x4 = a4; let x5 = a5; let x6 = a6; let x7 = a7;
let t = 0;
t = min(x0, x2); x2 = max(x0, x2); x0 = t;
t = min(x1, x3); x3 = max(x1, x3); x1 = t;
t = min(x4, x6); x6 = max(x4, x6); x4 = t;
t = min(x5, x7); x7 = max(x5, x7); x5 = t;
t = min(x0, x4); x4 = max(x0, x4); x0 = t;
t = min(x1, x5); x5 = max(x1, x5); x1 = t;
t = min(x2, x6); x6 = max(x2, x6); x2 = t;
t = min(x3, x7); x7 = max(x3, x7); x3 = t;
t = min(x0, x1); x1 = max(x0, x1); x0 = t;
t = min(x2, x3); x3 = max(x2, x3); x2 = t;
t = min(x4, x5); x5 = max(x4, x5); x4 = t;
t = min(x6, x7); x7 = max(x6, x7); x6 = t;
t = min(x2, x4); x4 = max(x2, x4); x2 = t;
t = min(x3, x5); x5 = max(x3, x5); x3 = t;
t = min(x1, x4); x4 = max(x1, x4); x1 = t;
t = min(x3, x6); x6 = max(x3, x6); x3 = t;
t = min(x1, x2); x2 = max(x1, x2); x1 = t;
t = min(x3, x4); x4 = max(x3, x4); x3 = t;
t = min(x5, x6); x6 = max(x5, x6); x5 = t;
s0 = x0; s1 = x1; s2 = x2; s3 = x3; s4 = x4; s5 = x5; s6 = x6; s7 = x7;
` },
  { name: "Matrix product (3x3)", modes: ["int"], inputs: { a: [1, 2], b: [2, 0], c: [3, 1], d: [4, -1], e: [5, 3], f: [6, 2], g: [7, 1], h: [8, 0], i: [9, 5] }, text:
`// A times A-transposed: every input is used six times.
in a, b, c, d, e, f, g, h, i;
out p00, p01, p02, p11, p12, p22;

p00 = a * a + b * b + c * c;
p01 = a * d + b * e + c * f;
p02 = a * g + b * h + c * i;
p11 = d * d + e * e + f * f;
p12 = d * g + e * h + f * i;
p22 = g * g + h * h + i * i;
` },
  { name: "FIR filter (stream)", modes: ["int"], inputs: { x: [1, 0, 0, 0, 0, 0, 0, 0, 2, 3, -1, 4, 0, 5, 1, 2] }, text:
`// An 8-tap filter: each value in gives one out, the weighted sum of the
// last eight. The delay line is eight variables carried round the loop.
in x;
out y;

let d0 = 0; let d1 = 0; let d2 = 0; let d3 = 0;
let d4 = 0; let d5 = 0; let d6 = 0; let d7 = 0;
forever {
  d7 = d6; d6 = d5; d5 = d4; d4 = d3; d3 = d2; d2 = d1; d1 = d0;
  d0 = read(x);
  emit(y, 3 * d0 + 5 * d1 - 2 * d2 + 7 * d3 + d4 - 4 * d5 + 6 * d6 + 2 * d7);
}
` },
  { name: "Mandelbrot escape", inputs: { cx: [1, 0.5, -1, 0.3, 0.27, -0.75], cy: [1, 0.5, 0.3, 0.5, 0, 0.11] }, text:
`// Iterations before z = z*z + c leaves the radius-2 disc, up to 24.
in cx, cy;
out n;

let x = 0; let y = 0;
n = 0;
while (n < 24 && x * x + y * y <= 4) {
  let xt = x * x - y * y + cx;
  y = 2 * x * y + cy;
  x = xt;
  n++;
}
` },
  { name: "Newton square root", inputs: { v: [2, 9, 100, 0.25, 50] }, text:
`// sqrt(v) by Newton's method from v/2 + 1, stopping when two steps agree
// to 1e-4, with the iteration count alongside.
in v;
out r, k;

let g = v / 2 + 1;
let prev = 0;
k = 0;
while (abs(g - prev) > 0.0001 && k < 30) {
  prev = g;
  g = (g + v / g) / 2;
  k++;
}
r = g;
` },
  { name: "Primes (stream)", modes: ["int"], inputs: { a: [2, 3, 4, 5, 9, 11, 15, 17, 21, 23, 25, 29] }, text:
`// 1 for each prime read, 0 otherwise: trial division up to the root.
in a;
out p;

forever {
  let n = read(a);
  let prime = n > 1;
  let d = 2;
  while (prime > 0 && d * d <= n) {
    if (n % d == 0) prime = 0;
    d++;
  }
  emit(p, prime);
}
` },
  { name: "Calculator (stream)", modes: ["int"], inputs: { op: [1, 3, 2, 5, 4, 5, 6, 7, 5, 1, 5], arg: [5, 4, 3, 0, 2, 0, 0, 0, 0, 10, 0] }, text:
`// An accumulator machine: each step reads an opcode and an operand.
// 1 add, 2 subtract, 3 multiply, 4 divide, 5 print, 6 negate, 7 square,
// anything else clears.
in op, arg;
out y;

let acc = 0;
forever {
  let o = read(op);
  let v = read(arg);
  if (o == 1) acc += v;
  else if (o == 2) acc -= v;
  else if (o == 3) acc *= v;
  else if (o == 4) acc /= v;
  else if (o == 5) emit(y, acc);
  else if (o == 6) acc = -acc;
  else if (o == 7) acc = acc * acc;
  else acc = 0;
}
` },
  { name: "Day of week", modes: ["int"], inputs: { day: [13, 1, 25, 29], month: [12, 1, 12, 2], year: [2026, 2000, 1999, 2024] }, text:
`// Zeller's congruence: 0 is Saturday.
in day, month, year;
out w;

let m = month;
let y = year;
if (m < 3) { m += 12; y -= 1; }
let k = y % 100;
let j = floor(y / 100);
w = (day + floor(13 * (m + 1) / 5) + k + floor(k / 4) + floor(j / 4) + 5 * j) % 7;
` },
  { name: "Full adder (bool)", modes: ["int", "bool"], inputs: { a: [0, 0, 0, 0, 1, 1, 1, 1], b: [0, 0, 1, 1, 0, 0, 1, 1], c: [0, 1, 0, 1, 0, 1, 0, 1] }, text:
`in a, b, c;
out s, carry;

s = (a != b) != c;
carry = (a && b) || (c && (a || b));
` },
  { name: "4-bit adder (bool)", modes: ["int", "bool"], inputs: { a0: [1, 0, 1, 1, 0], a1: [1, 1, 0, 1, 0], a2: [0, 1, 1, 1, 1], a3: [1, 0, 0, 1, 0], b0: [1, 1, 0, 1, 0], b1: [0, 1, 1, 1, 1], b2: [1, 0, 1, 1, 0], b3: [0, 0, 1, 1, 1] }, text:
`// Two 4-bit numbers, least significant bit first, added bit by bit.
in a0, a1, a2, a3, b0, b1, b2, b3;
out s0, s1, s2, s3, s4;

fn sum(x, y, c) { return (x != y) != c; }
fn carry(x, y, c) { return (x && y) || (c && (x || y)); }
let c1 = carry(a0, b0, 0);
let c2 = carry(a1, b1, c1);
let c3 = carry(a2, b2, c2);
s0 = sum(a0, b0, 0); s1 = sum(a1, b1, c1); s2 = sum(a2, b2, c2);
s3 = sum(a3, b3, c3); s4 = carry(a3, b3, c3);
` },
  { name: "Majority of five (bool)", modes: ["int", "bool"], inputs: { a: [1, 0, 1, 0, 1], b: [1, 0, 0, 1, 1], c: [0, 0, 1, 1, 1], d: [1, 1, 0, 0, 0], e: [0, 1, 0, 1, 0] }, text:
`in a, b, c, d, e;
out m;

m = a + b + c + d + e >= 3;
` },
  { name: "Parity (bool)", modes: ["int", "bool"], inputs: { a0: [1, 0, 1], a1: [1, 1, 0], a2: [0, 1, 1], a3: [1, 0, 0], a4: [1, 1, 0], a5: [0, 1, 1], a6: [1, 0, 1], a7: [0, 0, 1] }, text:
`in a0, a1, a2, a3, a4, a5, a6, a7;
out odd;

odd = ((a0 != a1) != (a2 != a3)) != ((a4 != a5) != (a6 != a7));
` },
  { name: "Life cell (bool)", modes: ["int", "bool"], inputs: { self: [1, 1, 0, 0, 1], n0: [1, 1, 1, 0, 1], n1: [0, 1, 1, 0, 1], n2: [1, 0, 1, 1, 1], n3: [0, 0, 0, 0, 1], n4: [0, 0, 0, 0, 0], n5: [0, 1, 0, 0, 0], n6: [0, 0, 0, 1, 0], n7: [0, 0, 0, 0, 0] }, text:
`// The next state of a Game of Life cell from its own and its eight
// neighbours' states.
in self, n0, n1, n2, n3, n4, n5, n6, n7;
out alive;

let n = n0 + n1 + n2 + n3 + n4 + n5 + n6 + n7;
alive = n == 3 || (self && n == 2);
` },
  { name: "4-bit compare (bool)", modes: ["int", "bool"], inputs: { a0: [1, 0, 1, 0], a1: [0, 1, 1, 1], a2: [1, 1, 0, 1], a3: [0, 0, 1, 1], b0: [0, 1, 1, 0], b1: [0, 1, 1, 0], b2: [1, 0, 0, 1], b3: [0, 0, 1, 1] }, text:
`// a > b, for two 4-bit numbers given bit by bit.
in a0, a1, a2, a3, b0, b1, b2, b3;
out gt;

gt = (a3 && !b3) || (a3 == b3 && ((a2 && !b2) || (a2 == b2 && ((a1 && !b1) || (a1 == b1 && a0 && !b0)))));
` },
];

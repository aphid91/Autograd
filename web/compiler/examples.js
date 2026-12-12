// Example programs for the compiler's editor: each short, each showing one
// thing the language does. tests/compiler.test.mjs compiles every one.

export const EXAMPLES = [
  { name: "Add and multiply", text:
`// Two streams in, two out: one value from each input per activation.
in a, b;
out sum, product;

sum = a + b;
product = a * b;
` },
  { name: "Absolute difference", text:
`in a, b;
out d;

// Both sides are computed; a Swap keeps the one the condition picks.
d = a > b ? a - b : b - a;
` },
  { name: "Sum to n", text:
`// 0 + 1 + ... + (n - 1). A loop: each variable it changes goes round
// through a Merge and a Route, once per iteration.
in n;
out s;

s = 0;
for (let i = 0; i < n; i++) {
  s += i;
}
` },
  { name: "Factorial", text:
`fn fact(n) {
  let r = 1;
  while (n > 1) {
    r *= n;
    n -= 1;
  }
  return r;
}

in a;
out y;

// A loop inside a branch: the branch is steered, so only the side
// that runs gets a token.
if (a >= 0) y = fact(a);
else y = -1;
` },
  { name: "GCD", text:
`in a, b;
out g;

let x = abs(a);
let y = abs(b);
while (y > 0) {
  let t = x % y;
  x = y;
  y = t;
}
g = x;
` },
  { name: "Collatz steps", text:
`in n;
out steps;

let k = n;
steps = 0;
while (k > 1) {
  if (k % 2 == 0) k = k / 2;
  else k = 3 * k + 1;
  steps++;
}
` },
  { name: "Clamp", text:
`fn clamp(x, lo, hi) { return min(max(x, lo), hi); }

in x;
out y;

y = clamp(x, 0, 10);
` },
];

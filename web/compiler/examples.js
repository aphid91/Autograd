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
  // --- stream programs: read, emit, forever, queues ---
  { name: "Count zeros (stream)", text:
`// A stream program: the top level runs once, a forever loop keeps
// going. Count the 0s; a 1 sends the count and starts again.
in a;
out count;

let c = 0;
forever {
  let x = read(a);
  if (x == 1) { emit(count, c); c = 0; }
  else if (x == 0) c += 1;
}
` },
  { name: "Latch (stream)", text:
`// Has 'set' ever been true since 'reset' last was? One answer per pair.
in reset, set;
out held;

let s = 0;
forever {
  if (read(reset) > 0) s = 0;
  if (read(set) > 0) s = 1;
  emit(held, s);
}
` },
  { name: "Reverse fours (stream)", text:
`in a;
out y;

forever {
  let a0 = read(a); let a1 = read(a);
  let a2 = read(a); let a3 = read(a);
  emit(y, a3); emit(y, a2); emit(y, a1); emit(y, a0);
}
` },
  { name: "Repeat five times (stream)", text:
`in a;
out y;

forever {
  let x = read(a);
  for (let i = 0; i < 5; i++) emit(y, x);
}
` },
  { name: "Bits to number (stream)", text:
`// Eight bits, most significant first, become one number.
in bits;
out n;

forever {
  let v = 0;
  for (let i = 0; i < 8; i++) v = v * 2 + read(bits);
  emit(n, v);
}
` },
  { name: "Run-length encode (stream)", text:
`// Runs of equal values, each sent as count then value; -1 ends a
// sequence (and is passed on).
in a;
out y;

forever {
  let prev = read(a);
  let n = 1;
  let x = read(a);
  while (x != -1) {
    if (x == prev) n++;
    else { emit(y, n); emit(y, prev); prev = x; n = 1; }
    x = read(a);
  }
  emit(y, n); emit(y, prev); emit(y, -1);
}
` },
  { name: "Sort (stream, queue)", text:
`// Sort each -1-terminated sequence (up to 16 values) and send it on,
// -1 after it. The values wait on a queue: a belt on the board.
in a;
out y;
queue q[16];

forever {
  let n = 0;
  let x = read(a);
  while (x != -1) { push(q, x); n++; x = read(a); }
  // Selection sort: each pass takes the smallest and recirculates the rest.
  while (n > 0) {
    let m = pop(q);
    for (let i = 1; i < n; i++) {
      let v = pop(q);
      if (v < m) { push(q, m); m = v; } else push(q, v);
    }
    emit(y, m);
    n--;
  }
  emit(y, -1);
}
` },
  { name: "Find and replace (stream)", text:
`// Text as character codes: every "ab" becomes "X". A newline (10)
// clears a half-seen match, so matches never span lines.
in text;
out y;

let pending = 0;      // 1: an 'a' (97) has been held back
forever {
  let c = read(text);
  if (pending == 1) {
    pending = 0;
    if (c == 98) emit(y, 88);                 // "ab" -> "X"
    else if (c == 97) { emit(y, 97); pending = 1; }
    else { emit(y, 97); emit(y, c); }
  } else {
    if (c == 97) pending = 1;
    else emit(y, c);
  }
}
` },
];

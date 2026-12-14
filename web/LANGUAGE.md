# The Gates language: a guide

A small C-like language that compiles into a factory: machines joined by
belts, on the board, computing what the program says. This guide is the
language as it stands, what each construct turns into, and a sketch of how
the compiler gets from source to netlist. The layout half (netlist to
board) is in `CLAUDE.md`.

Every complete program in this guide compiles; most are runnable in the
compiler editor as written. (The ones using modules need a module of that
name in your library -- see "Modules".)

---

## 1. The mental model

A program is not a list of steps a processor runs. It **describes a
circuit**, and the circuit is what runs:

- Every value is an **item on a belt**: a float32 number travelling from
  the machine that made it to the machines that use it.
- Every operation is a **machine**. `a + b` is a Shear, `a * b` a Mac,
  `max` a Max. A machine fires when its inputs have arrived and its outputs
  have room, and many fire at once: everything that can work, works.
- **Constants cost nothing.** Arithmetic on known numbers is done at
  compile time, and a constant feeding a machine is a Source parked against
  its port. Even whole loops run at compile time when nothing in them
  varies.
- **Control flow is plumbing.** An `if` becomes machines that pick or steer
  values; a loop becomes a ring the values go round. The compiler builds
  these from a handful of standard shapes ("schemas").
- **Input and output are streams.** Values arrive on input belts in order,
  and leave on output belts in order. Reading a value takes the next one;
  emitting puts one on the belt.

So the questions that matter are not "how many steps?" but "how many
machines?" and "how long are the belts?". The compiler's job is to make
both small.

```c
// Two streams in, two out: one value from each input per activation.
in a, b;
out sum, product;

sum = a + b;
product = a * b;
```

That is two machines: a Shear for the sum and a Mac for the product, the
inputs copied to both.

---

## 2. Two kinds of program

### Activation programs

A program that never says `read`, `emit`, `push` or `pop` is an
**activation program**. Each activation takes **one value from every
input** and gives **one value to every output**. Inside, the `in` and `out`
names are ordinary variables: inputs hold this activation's values, and
outputs **start at 0** each time and are sent whatever they hold at the
end.

```c
in a, b;
out d;

// Both sides are computed; a Swap keeps the one the condition picks.
d = a > b ? a - b : b - a;
```

It runs again for every set of inputs, for ever. (With no inputs at all it
runs once.)

### Stream programs

A program that uses `read` or `emit` (or a queue) is a **stream program**.
Now `in` and `out` names are *streams*, touched only through
`read(name)` and `emit(name, value)`. The top-level code runs **once**;
a `forever` loop is how it keeps going.

```c
// Count the 0s; a 1 sends the count and starts again.
in a;
out count;

let c = 0;
forever {
  let x = read(a);
  if (x == 1) { emit(count, c); c = 0; }
  else if (x == 0) c += 1;
}
```

A stream program can read and emit as many times as it likes, in loops and
branches; each stream's values still go in program order (section 7).

An activation program is exactly the stream program
`forever { let a = read(a); ...; let y = 0; <body>; emit(y, y); }`, and
the compiler rewrites it into that.

---

## 3. Values and arithmetic

All values are **float32**. There are no integers, strings, pointers or
arrays. (The Values setting can promise the compiler more -- see
section 9.)

| write | means | machine(s) |
|---|---|---|
| `a + b` | sum | Shear (1) |
| `a - b` | difference | Mac: `a + b * -1` (1) |
| `a * b` | product | Mac: `-0 + a * b` (1) |
| `-a` | negation | Mac (1) |
| `a / b` | `a * (1/b)` | Reciprocal, then Mac (2; 1 if `b` is a constant) |
| `a % b` | `a - b * floor(a / b)` | 6 |
| `floor(a)` | round down | Floor (1) |
| `max(a, b)` | larger | Max (1) |
| `min(a, b)` | `-max(-a, -b)` | 4 |
| `abs(a)` | `max(a, -a)` | 2 |
| `a > b` (as a value) | 1 or 0 | Mac and a Swap (2) |

Numbers: `3`, `2.5`, `.5`, `1e6`. Arithmetic on constants is folded at
compile time, so `a + 3` is one Shear with a 3 parked on it, and
`x * (2 + 2)` is one Mac.

Things that differ from C, on purpose, because they are what the machines
do:

- **Division is multiplication by a reciprocal**, so it can miss by the
  last bit: `21 / 7` is 3.0000002 and `41 / 41` is 0.99999994. Dividing by
  a constant is one machine (the reciprocal is folded); by a variable, two.
  `1 / 0` is **2^24** (16777216), keeping the zero's sign: machines clamp
  infinities rather than make them.
- **`%` follows the divisor's sign** (as in Python): `-1 % 3` is 2.
- **A condition is true when it is not zero.** Comparisons give 1 or 0 as
  values. With NaN, `a <= b` is true (it is "not `a > b`") where C says
  false; NaN in conditions is otherwise unspecified.
- **`-0` exists** and is kept where the machines keep it.

Precedence, high to low: `!` and unary `-`; `* / %`; `+ -`;
`< <= > >=`; `== !=`; `&&`; `||`; `c ? a : b`.

**Sharing a value costs a copy.** Using one value in two places needs a
copy machine (a Max fork), unless a machine that reads it passes it
through for free -- a Shear's first output is its first input unchanged,
and the compiler chains copies through those. There is no
common-subexpression elimination: `(a + b) * (a + b)` builds two adders
(4 machines), `let s = a + b; y = s * s;` one (3).

---

## 4. Variables

```cpp
let x = 1;          // also: var, int, float, bool -- all the same
x = x + 2;          // also += -= *= /= %=
x++; --x;
```

- The type words are spelling only: every value is a float32.
- Declare before use; a declaration needs a value.
- A block (`{ ... }`) is a scope. A name may not be declared again while it
  is visible -- no shadowing.
- A variable is not a box in memory. It names whichever belt currently
  carries its value; assigning just points the name at another belt. That
  is why constants and dead values cost nothing.

---

## 5. Control flow

### `if` / `else`, and `c ? a : b`

Two strategies, and the compiler picks:

- **No loop and no stream operation inside either side:** both sides are
  computed, and each variable either side changed is picked by a **Swap**
  on the condition (the loser is discarded). Cheap and fast; the cost is
  computing both sides.

  ```c
  in v, lo, hi;
  out y;
  y = v;
  if (v < lo) y = lo;
  if (v > hi) y = hi;
  ```

- **A loop or a stream operation inside:** the live values are **steered**
  by Routes into the side that runs, and the sides are joined by a Merge,
  so only the chosen side gets any items.

  ```c
  fn fact(n) {
    let r = 1;
    while (n > 1) { r *= n; n -= 1; }
    return r;
  }
  in a;
  out y;
  if (a >= 0) y = fact(a);
  else y = -1;
  ```

An `if` whose condition is a constant is decided at compile time and the
other side is never built.

`&&`, `||` and `!` combine conditions. The right side of `&&`/`||` may not
read a stream or loop ("would always run here: use an if"), since both
sides are computed.

### Loops

```cpp
while (cond) body
for (init; cond; step) body       // { init; while (cond) { body; step } }
forever body                      // while (1), meant for stream programs
```

There is no `break` or `continue`; put the condition in the loop test.

A built loop is a ring: each variable the loop changes enters through a
**Merge** (seeded to take its starting value first) and leaves through a
**Route** (round again, or out), once per iteration.

```c
// 0 + 1 + ... + (n - 1)
in n;
out s;
s = 0;
for (let i = 0; i < n; i++) s += i;
```

**Loops over constants run at compile time.** A loop whose variables are
all known is executed by the compiler, and only its results reach the
board -- `for (let i = 0; i < 8; i++) x = x * 2;` with `x` known is just a
constant. The moment something varies, the rest is built: in
`for (i < 8) v = v * 2 + read(bits)`, the first iteration is run at
compile time (until the read makes `v` vary) and the remaining 7 are a
ring. A loop with stream operations is unrolled at most 64 times; a
constant loop that never ends is an error after 100,000 iterations.

---

## 6. Functions

```c
fn sq(x) { return x * x; }       // also C style: float sq(float x) { ... }
in a, b;
out y;
y = sq(a) + sq(b);
```

- `return e;` is the **last statement**, and the only one. A function
  always returns a value.
- **Functions are inlined.** Each call builds its own copy of the body,
  so two calls are two circuits working in parallel. (To share one circuit
  between calls, see modules.)
- **No recursion**: a fixed board cannot grow. A function sees only its
  parameters, not the caller's variables.
- In a stream program a function may read and emit; its stream operations
  happen in order with the caller's.
- A call on its own (`f(x);`) is an error for a function: it would do
  nothing. (For a module instance it is allowed -- section 8.)

---

## 7. Streams

```cpp
let x = read(a);         // the next value from input a
emit(y, x * 2);          // the next value to output y
```

- **Order is guaranteed per stream.** All reads of one input take its
  values in program order, and all emits to one output give values in
  program order -- across loops, branches and function calls. The compiler
  builds small gadgets that sequence them; where the order is fixed (the
  same number each time round), a stream is just a belt and costs nothing.
- **Reading waits.** A read takes the next value when it arrives; nothing
  can make it skip. If no value ever comes, that part of the circuit waits
  for ever.
- **Every input should be read, every output written.** An output nothing
  is ever sent to is an error. An input never read, or a value read and
  never used, is drained by a machine that throws it away (or the input
  belt would back up and stall the board).
- Different streams are independent: there is no ordering *between* a read
  of `a` and a read of `b` except through the data.

```c
// Has 'set' ever been true since 'reset' last was? One answer per pair.
in reset, set;
out held;
let s = 0;
forever {
  if (read(reset) > 0) s = 0;
  if (read(set) > 0) s = 1;
  emit(held, s);
}
```

### Queues

A queue is a belt that holds values between a `push` and a `pop`:

```c
// Take 4 values, then send them on: the queue holds them in between.
in a;
out y;
queue q[4];
forever {
  let n = 0;
  while (n < 4) { push(q, read(a)); n++; }
  while (n > 0) { emit(y, pop(q)); n--; }
}
```

A queue is first in, first out, so they leave in the order they came. The
editor's *Sort* example uses one to recirculate values.

- `queue name[size];` at the top level, 1 to 4096 places: a belt of that
  many cells.
- `push(q, v)` adds to the back, `pop(q)` takes from the front. Pops wait
  for a value; pushes beyond the size wait for room (on the board, the
  belt backs up).
- Something must push to and pop from every queue.

---

## 8. Modules

A **module** is a circuit in your library with named inputs and outputs.
You make one from a stamp (the stamp menu's *Make module...*), or add one
the corpus miner found. Two kinds, which behave differently:

- **Functional modules** -- built only from machines that fire on every
  input (Shear, Mac, Max, Floor, Reciprocal, Swap), no seeds. The compiler
  puts one **automatically** wherever a piece of any program computes the
  same thing, and lays it out with your layout. You do not write anything.
- **Exact modules** -- holding state (a Route, a Merge, a seeded belt).
  These stand in only where a piece of a program is wired exactly like
  them.

Either kind can also be **used directly** by a program, as an instance.

### Instances: `use`

```cpp
use acc s;                       // an instance of library module "acc"
use "compare-exchange" ce;       // quotes for a name that is not an identifier
use acc s1, s2;                  // two separate instances
```

An instance is **one circuit, shared by every use of it**. Its ports are
streams: send to an input port with `emit`, take from an output port with
`read`.

```c
// Library module "acc": input a, output sum -- a running total.
use acc s;
in x;
out y;
forever {
  let v = read(x);
  emit(s.a, v);
  emit(y, read(s.sum));
}
```

- A port is named by its name with anything but letters, digits and `_`
  dropped (`"in 0"` is `in0`), or by position: `in0`, `in1`, ... for the
  inputs and `out0`, ... for the outputs.
- All the stream rules hold: every emit to a port, from anywhere, goes in
  program order, and a read takes the **next** value from a port -- not the
  latest. A loop that emits three times and reads once leaves two values
  waiting.
- Sharing is the point. A stateful module (a running total, a stack, a
  memory) only means something if every use reaches the same one. For a
  pure function it trades speed for area: ten call sites, one circuit,
  taking turns. (A function is the opposite trade: a copy per call.)
- The instance gets its **own layer** on the board, named after the module,
  and is laid out with the module's own layout where it has one (when that
  scores better than laying it out fresh).

### Calling an instance like a function

When a module's ports line up -- one value on each input and one out of
each output per use, as a function's do -- call it:

```c
// "compare-exchange": inputs a, b; outputs lo, hi (the smaller, the larger).
use "compare-exchange" ce;
in a, b, c;
out lo, mid, hi;
let (x, y) = ce(a, b);           // all its outputs
let (p, q) = ce(y, c);
lo = ce(x, p).lo;                // one of them, by name
mid = ce(x, p).hi;
hi = q;
```

| write | does |
|---|---|
| `y = f(a, b)` | one argument per input, in order; its one output |
| `y = f(a, b).hi` | one output of several, by name |
| `let (lo, hi) = f(a, b);` | all of them (`_` drops one) |
| `(lo, hi) = f(a, b);` | the same, into existing variables |
| `f(a);` | a call alone: for its effect on a stateful module |

Every call **reads every output**, keeping the ones you asked for -- an
output left unread would hand its value to the next call. And every
argument is worked out **before** anything is sent, so calls can nest
(`ce(ce(a, b).lo, c)`). A program that only *calls* modules (no raw `emit`
or `read`) can still be an activation program, as above.

### Methods: functions that talk to an instance

A module whose ports do not line up -- say a stack with a value port, an
operation port and an output -- is used through `emit` and `read`, and a
function wrapping that is its method:

```cpp
use stack s;
fn push(v) { emit(s.v, v); emit(s.op, 1); return v; }
fn pop() { emit(s.op, -1); return read(s.top); }
```

(Storing such methods with the module, so `use` brings `s.push(x)` along,
is planned but not built.)

### Things to know

- `use` needs the module in **your library**; the program does not carry
  it. A program using a module you do not have will not compile.
- Emitting many values into an instance before reading any can **jam**
  the belts between you and it, as with a queue.
- The compiler never rewrites an instance's machines: you asked for that
  module.

---

## 9. Values: what the compiler may assume

The editor's **Values** setting is a promise about the program's inputs
and what you care about in its outputs. The more you promise, the smaller
the circuit can be.

| setting | promise | lets the compiler |
|---|---|---|
| Any value | nothing: every float32, bit for bit (-0, NaN, clamps) | only rewrite into exactly equal circuits |
| Integers | every input is an integer under 2^23, and -0 equals 0 | use smaller pieces that agree on integers (about 8% fewer machines overall) |
| Booleans | every input is 0 or 1, and only an output's truthiness (> 0) matters | replace logic wholesale: about half the machines on logic programs |

Every rewrite is checked against the plain compile in a token simulator
before it is kept.

---

## 10. The editor's other knobs, in one line each

- **Effort** (Fast, Thorough, Deep): how many layouts and copy orders to
  try; each option shows its 80th-percentile compile time.
- **dense up to N machines**: small programs also try a tight placer that
  packs machines against each other.
- **modules as blocks**: lay each module out once, as a block, and try that
  too.
- **loop belts cost more** / **runtime loops ×**: weigh a belt inside a
  loop by how often the loop runs (exactly, where the compiler can work
  the count out; by the dial where the inputs decide it).
- **head-on tunnels**: every underground entrance fed straight along its
  axis. Tidier; about 9% larger.

---

## 11. How the compiler gets from source to netlist

The netlist is the circuit before it has a place: machines, and the belts
between them as edges (`compiler/lower.js`'s header has the exact format).
Getting there:

1. **Parse** (`parse.js`). Source to a syntax tree. An activation program
   is rewritten into its stream form here (section 2), so everything after
   sees only streams.

2. **Bind modules** (`devices.js`). Each `use` is matched to a library
   module, every port name is checked and made canonical, and calls are
   **desugared** into plain emits and reads (a call becomes a small
   generated function). After this, nothing downstream knows calls exist.

3. **Run the program symbolically** (`lower.js`). The lowerer walks the
   tree once, like an interpreter, but a variable holds a **Value**: either
   a **number** (a constant, folded on the spot with exactly the machines'
   arithmetic, `ops.js`) or a **wire** (an output of a machine built so
   far). Arithmetic on wires builds machines; arithmetic on numbers just
   computes. That is where constant folding and compile-time loops come
   from: the same walk, with numbers.

4. **Control flow becomes schemas.** An `if` without loops: both sides
   built, a Swap per changed variable. With loops: Routes steer, a Merge
   joins. A `while`: a Merge per loop variable (seeded to take the start
   value), the condition computed inside, a Route per variable sending it
   round or out. A loop with only constants is executed instead.

5. **Streams get sequenced.** Every read and emit is an **effect** on its
   stream. Each region of code yields, per stream, either a **pattern** (a
   fixed number of values per run -- free: concatenate, or join slot by
   slot) or a **dynamic** stream with markers saying where each run ends.
   Three small gadgets order dynamic streams: one region after another; the
   side an `if` took; a loop's iterations until it exits. Reads use the same
   gadgets backwards, to send each arriving value to the read waiting for
   it. Queues and module instances are built here too: their input streams
   feed them, their output streams leave them.

6. **Clean up.** Placeholders for reads are resolved to the wires that
   feed them; everything no output depends on is dropped; a value read
   and never used gets a drain.

7. **Copies.** A wire used more than once needs copies. The compiler puts
   machines in a topological order (several orders are tried -- the
   editor's *Effort* -- since the order decides how many copies are needed)
   and chains copies through the pass-through outputs of the machines that
   read the value, adding a Max fork only where none is free.

8. **Modules.** Machines built by the same idiom (a loop variable, an
   if-gadget, an instance) are tagged as a module instance, so the layout
   can place each as a block and put it on its own layer.

9. **Rewrites.** Under a Values contract, pieces of the netlist are
   replaced by smaller ones that agree on the promised inputs; and pieces
   computing what a functional module computes are replaced by the module.
   Each rewrite is checked by running the old and new netlists in the
   token simulator; a disagreement keeps the old one.

Then the netlist goes to layout: placement, routing, compaction.

Two things keep all this honest. **The interpreter** (`interp.js`) runs the
syntax tree directly -- sharing only the arithmetic with the compiler,
never its control flow -- and is the reference every compiled board is
tested against. **The token simulator** (`tokensim.js`) runs a netlist with
no layout at all, as machines and queues, to check it before anything is
placed.

---

## 12. Errors you will meet

| message | meaning |
|---|---|
| `unknown name 'x'` | not declared, or declared in a block that ended |
| `'x' is already declared` | no shadowing: pick another name |
| `'f' calls itself` | no recursion |
| `'return' must be the last statement of the function` | one return, at the end |
| `a call on its own does nothing` | a function call as a statement (fine for a module instance) |
| `a read or a loop on the right of '&&' would always run here` | both sides of `&&`/`\|\|` are computed: use an `if` |
| `this loop never ends: its condition is always true` | write `forever` if that is meant |
| `this loop does not end (it was run at compile time, 100000 times)` | a constant loop that never exits |
| `nothing is ever sent to the output 'y'` | a stream program must emit to every output |
| `'a' is an output: it cannot be read` / `... an input: nothing can be emitted to it` | streams have a direction |
| `nothing is ever pushed to / popped from the queue 'q'` | a queue needs both |
| `there is no module 'm' in the library` | `use` names a module you do not have |
| `'m' has no input 'b' (its inputs: a)` | the port names are listed |
| `'ce' has 2 outputs (lo, hi): take them all with ...` | a call must take one output or all of them |
| `nothing is ever read from 's'` | an instance nobody reads from does nothing visible |

---

## 13. Writing small circuits

- **Let constants be constants.** Anything computable from numbers alone
  is free: `x / 2` is one machine (`x * 0.5`), `x / y` two.
- **Name a value you use twice** (`let s = a + b;`): there is no
  common-subexpression sharing.
- **Branches cost a Swap per changed variable**; changing fewer variables
  inside an `if` is cheaper.
- **Loops are rings**, a Merge and a Route per variable plus the
  condition: keep the loop's variables few. Loops over constants are free.
- **`min`, `abs` and `%` are compound** (4, 2 and 6 machines); `max` is
  one.
- **Choose the Values setting honestly.** Integers and Booleans buy
  smaller circuits, and the compiler checks every rewrite.
- **Share with an instance, parallelise with a function.** A function
  copies its circuit per call; a module instance is one circuit the calls
  take turns on.

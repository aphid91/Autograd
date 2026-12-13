# Compiling programs into boards — design notes

Status: **steps 1-3 and 7 of the plan (§12) are built, and streams**: the
netlist and token simulator, layout with place-and-route and the LVS check,
the front end through `while`, `read`/`emit`/`forever` and queues (the
ordering mechanism §7.3 sketched for memory, built for streams), the
module library (§8: the lowering's idioms as modules and layers, the
systematic search and the rewrite, the weights), compaction (direct
docking, annealing placement, the squeeze), and the editor. See "The compiler" in
[CLAUDE.md](CLAUDE.md) for what was built and what it taught. Not yet: the
LLM judge, the memory peripheral, and a global placer. This is the
outline of how a high-level program could become a static graph of our
machines joined by belts, and then a valid board.

Contents:

1. Two targets: interpreter vs. spatial
2. What our machine set already is
3. The pipeline and the netlist IR
4. Lowering: expressions, branches, loops
5. Instruction selection onto our gates
6. Correctness: the token invariants
7. Memory and pointers: the memory peripheral
8. A library of named modules
9. Place and route
10. Verification
11. Precedent
12. Plan of attack
13. Open questions

---

## 1. Two targets: interpreter vs. spatial

We already have one compiler target: the **Hack CPU on the board**, whose
program is data (ROM Sources filled by indexing from `hack.js`). Compiling a
language to Hack assembly is a solved, conventional problem
(nand2tetris's VM and Jack chapters), and the board never changes shape.

This document is about the other one, **spatial compilation**: the program
*is* the circuit. Every operation becomes a machine, every value a belt, and
there is no instruction fetch.

| | CPU + ROM | spatial |
|---|---|---|
| area | fixed, compact | grows with the program |
| speed | one instruction at a time | everything at once; streams pipeline for free |
| recursion, pointers, big memory | natural | needs a memory peripheral (§7) |
| compiler difficulty | conventional | the interesting part |

The two are not rivals. The long-run shape is probably a **hybrid**: the CPU
runs the program and hot loops are compiled spatially as accelerators hung
off it, the way an FPGA sits beside a processor. Both need the same
memory-peripheral interface (§7), which is an argument for designing it
early.

## 2. What our machine set already is

The machine set is a **bounded-FIFO token dataflow machine**. That is good
news, because fifty years of theory applies more or less directly.

| game | dataflow meaning |
|---|---|
| belt run | FIFO channel: keeps order, capacity `L/d+1`, back pressure |
| `FIRE_ALL` machine | actor that fires when inputs are present and outputs free, i.e. an elastic valid/ready handshake |
| `Route` | **steer / branch**: one input to one of two outputs, chosen by a control |
| `Merge` | **controlled select (mu)**. The lane it did not pick **stays loaded**, and that is a feature (§4.3) |
| `Swap` with one output dangling | a **mux that consumes both inputs**, because a dangling output is a free sink |
| `Source` (folded) | constant |
| belt seed | an **initial token**, which is what a loop needs to start |
| dangling output | sink / dead-code elimination for free |
| button, keyboard | input stream |
| pixel | output stream |

**Fan-out has no dedicated machine.** Copies come from existing parts:

- `Max(a, −2²⁴)` emits `a` on **both** outputs.
- `Shear(a, 0)` gives `a, a`.
- **Pass-throughs are free copies**: Shear's x, Mac's x and y, Swap's x, and
  the controls on Route and Merge. A good instruction selector harvests
  these before it builds any fork.

**Values are float32**: integers are exact to 2²⁴, `VALUE_LIMIT` clamps, and
booleans are the sign (`> 0` is true), matching the machines' control polarity.

## 3. The pipeline and the netlist IR

```
source ─parse─▶ AST ─▶ SSA / CFG ─▶ dataflow graph ─▶ gate netlist ─place+route─▶ board
                                    (abstract ops)    (our machines,     (.npz / stamp)
                                                       named modules)
```

The **netlist** is the pivot, and it should be pinned down first because it
splits the work into two independently testable halves.

```jsonc
{
  "nodes": [
    { "id": "n3", "kind": "gate",   "type": "mac" },
    { "id": "n7", "kind": "module", "name": "loop_head/2", "params": {} },
    { "id": "c1", "kind": "const",  "value": -1 },
    { "id": "i0", "kind": "input",  "name": "a" },
    { "id": "o0", "kind": "output", "name": "x" }
  ],
  "edges": [
    { "from": ["i0", 0], "to": ["n3", 0] },
    { "from": ["c1", 0], "to": ["n3", 1], "seed": null }
  ],
  "seeds": [ { "edge": 12, "value": 0 } ]   // initial tokens
}
```

- Edges are **(node, out channel) → (node, in channel)**, using the same
  channel numbering as `types.json`, so placement can map them onto port faces.
- **Every edge is a two-pin net.** Fan-out is a node, never a belt property.
  This keeps routing simple (§9).
- A node may be a **module**: a named subgraph with its own interface
  (§8). The IR is hierarchical from day one.
- Seeds are on edges because a seed is a token *in flight*.

## 4. Lowering: expressions, branches, loops

### 4.1 Straight-line code

Straight-line code becomes an expression DAG. A value used *k* times needs
*k − 1* copies, from pass-throughs first and then fork trees. Constants are
Sources, which the sim already folds.

### 4.2 `if` / `else`: two strategies

- **Steer.** Each live variable goes through a `Route` keyed on the
  predicate, into the branch that uses it. The branch outputs come back
  through a `Merge` keyed on the **same** predicate, so each Merge needs its
  own copy of it. Only the taken side runs. This is required when a branch
  has side effects (memory, output) or contains a loop.
- **If-conversion (predication).** Compute both sides, then pick one with a
  `Swap` mux and dangle the loser. This is simpler and has balanced latency,
  and fits small pure branches. **Never use `Merge` here.** It would leave the
  loser's value stranded inside the machine, and the next activation would
  read that stale token.

The compiler chooses per branch: predicate cheap pure branches, steer the
rest.

### 4.3 `while`: the Dennis loop schema

```
         init ──▶┐
                 Merge(ctl) ──▶ body ──▶ pred ──┬─▶ Route(pred) ──▶ back edge ─┐
         ┌──────▶┘                              │            └──▶ exit         │
         │                                      └─▶ (copy) ──▶ ctl loop (seeded)│
         └──────────────────────────────────────────────────────────────────────┘
```

- Each loop-carried variable has an **entry Merge** that picks either the
  initial value or the back-edge value.
- The Merges' control is a little loop of its own, **seeded** with "take the
  initial value". After that it carries "continue" while the predicate holds.
- The predicate drives one `Route` per variable: back along the return belt,
  or out.
- **Merge's "unselected lane stays loaded" is what serialises
  activations.** While the loop runs, the next input waits *inside the entry
  Merge* until the loop exits and the control flips back. No extra
  machinery is needed.

### 4.4 Functions, I/O

- **Functions are always inlined**, so the graph is static. Recursion needs
  a stack, which means memory (§7).
- **I/O as streams.** A program is a stream transformer: `in` binds to a
  button or keyboard, `out` to a pixel or a dangling inspection belt.
  Feeding independent inputs pipelines them automatically, and FIFO order
  keeps outputs in input order.

## 5. Instruction selection onto our gates

| op | lowering |
|---|---|
| `a + b` | Shear's sum output (x passes through, which is a free copy) |
| `a − b` | `Mac(b, −1, a)` |
| `a * b` | `Mac(a, b, 0)` |
| `a / b` | `recip(b)`, then Mac |
| `floor`, `max` | native |
| `min(a,b)` | `−max(−a, −b)` |
| `abs(a)` | `max(a, −a)` |
| `a < b` | sign of `b − a`, used as a control |
| `and`, `or` on signs | `min`, `max` |

Optimisations worth having from the start:

- constant folding;
- CSE;
- **pass-through harvesting** for copies;
- using dangling outputs as sinks instead of building `Sink`s;
- **module matching** (§8).

## 6. Correctness: the token invariants

The circuit is **elastic**: unequal path lengths cost throughput, never
correctness, because FIFOs preserve order. What the compiler must guarantee
instead:

1. **Every token produced is consumed exactly once.** No machine may be left
   holding a stray token (the Merge trap in §4.2).
2. **Every cycle holds at least one initial token** (a seed), or it can
   never fire.
3. **Every cycle has enough slack** (buffering) to circulate, or it
   deadlocks under back pressure. "Slack matching" also decides throughput:
   a loop with one token in flight runs one iteration per round trip.

These are checked on the netlist by the token simulator (§10) before any
layout exists.

## 7. Memory and pointers: the memory peripheral

The earlier "pointers are hard or impossible" was too strong, and only true
of the naive model in which every value is a wire. The Hack platform already
proves the point: a pointer is just a number, provided there is somewhere
addressable to send it. **So build that somewhere as a hand-designed
peripheral and let the compiler plug into it.**

### 7.1 Why the naive model struggles

A pure dataflow graph knows statically where every value lives (on a
particular belt). `*p` asks for a value whose location is decided at run
time, so it cannot be a wire. It has to be a request to a shared,
addressable store, and that brings three things the pure model never needed:

- **Ordering.** `*p = 1; x = *q;` must keep program order if `p` may equal
  `q`. Wires do not order unrelated operations; everything runs as soon as
  its inputs arrive.
- **Arbitration.** Many access sites share one store, so their requests
  must be merged onto its port and the responses sent back to the right
  requester.
- **The von Neumann bottleneck comes back.** One port means one access per
  round trip, and a spatial circuit's parallelism collapses onto it.

None of these is impossible. They are costs, and the design is about
keeping them small.

### 7.2 The peripheral

A `memory` module with a narrow interface:

```
request:  op (load/store as sign), addr, data   →
response: data (for loads), ack (for stores)    ←
```

Inside, it is the existing RAM design (the RAM experiments save), with the
handshake adapted. From the compiler's side it is just a module node with
three inputs and one or two outputs.

### 7.3 Ordering: thread a state token

Following the VSDG's state edge and Dynamatic's memory tokens, the compiler
threads a **memory-state token** through every load and store in program
order. An access fires only when it holds that token, and passes it on when
done.

- Under **steer** branches the state token is routed like any variable, so
  the order of accesses is always decided by predicates the circuit already
  computes.
- Because the order is decided by those predicates, **arbitration needs no
  dynamic arbiter**. Requests are merged onto the port by a `Merge` tree
  keyed on the same predicates, and responses are sent back by a mirror
  `Route` tree. That is fully deterministic and fits the existing machines;
  no new machine type is needed.

### 7.4 Getting parallelism back

- **Alias analysis splits memory into banks.** Arrays that provably never
  alias each get their own peripheral and their own state chain, so they run
  in parallel. Without pointer arithmetic across objects (a sane language
  choice), every array is its own bank.
- **Small fixed arrays are expanded into separate wires**, with no
  peripheral at all.
- **Loads may run ahead of a store when the addresses are known to differ.**
  This is a later optimisation; Dynamatic's LSQ is the reference.

### 7.5 What memory then unlocks

- **Recursion**: a stack is a bank plus a stack-pointer register (a seeded
  loop).
- **Function pointers**: a finite `Route` tree over every possible target.
- **Dynamic data structures**: a heap bank and a bump allocator.

The remaining limit is capacity: memory costs board area per word. The
hybrid answer is that the CPU's RAM is just another bank.

## 8. A library of named modules

### 8.1 Why

A compiled netlist of ten thousand anonymous gates is correct but
unreadable, and it is hard to lay out. A netlist of two hundred **named
modules** with narrow interfaces is:

- **interpretable**: a player can look at the board and see `abs`, `loop
  head`, `mux` and `memory bank`;
- **easier to lay out**: each module is a pre-laid, pre-verified stamp, so the
  router only connects module ports;
- **cheaper to verify**, since a module is proven once.

**The objective is subunit count**, where each module instance counts as 1
and each unbound gate counts as 1. That is a cost function the compiler can
minimise.

### 8.2 What a module is

```
name         abs
description  |a|: copies a, negates one copy, takes the max
interface    in: a        out: |a|
body         netlist (gates and/or modules: modules nest)
layout       one or more stamps, per orientation
semantics    function + token behaviour (below)
cost         subunits = 1; gates = 3; cells = …
provenance   hand / search, verifier result, judge scores
```

**A module's semantics are more than its function.** Two subgraphs that
compute the same value can still differ in **token behaviour**: which inputs
they consume per firing, whether they can hold a token back (Merge), and
whether they emit on every output every time (Route does not). A match is
valid only if both agree, so the signature has to include the
consumption/emission pattern under each input condition. Otherwise
swapping one in silently breaks invariant 1 in §6.

### 8.3 Two ways modules enter the netlist

- **Top-down (preferred).** Lowering emits modules directly. The loop
  schema *is* a `loop_head/k` module, the fork tree is `fork/n`, and steer is
  `branch/k` plus `join/k`. This is syntax-directed translation (Tangram,
  Balsa), and it comes free, because those templates have to be written
  anyway. Most of the library's value is captured here.
- **Bottom-up (covering).** After lowering, cover the gate-level graph with
  library patterns that minimise subunits. This is **technology mapping**
  (ABC's library mapping) or **instruction selection by DAG covering**
  (BURS, maximal munch). Pattern matching is subgraph isomorphism, which is
  NP-hard in general but cheap for patterns of a few gates on a sparse graph.
  Use greedy maximal munch first, then ILP or DP covering where it pays.
- **Rewriting to expose matches.** `a − b` written as `Mac(b, −1, a)` may
  not syntactically match a `sub` module built differently. An **e-graph**
  (equality saturation, as in `egg`) holds all equivalent forms at once and
  extracts the cheapest under the subunit cost, so matches no longer depend
  on how the source happened to phrase things.

**One tension to manage.** Minimising subunits can increase total gates,
cells and latency, because a library module may be bigger than the best
custom wiring for that spot. So the cost should be a weighted sum, with
subunits dominating when readability is the goal. The weighting can be a
compiler flag (`-Oreadable` vs `-Osmall`).

### 8.4 Building the library: search plus judge

**Hand-built** modules come first: fork, mux, abs, min, compare, loop head,
branch and join, counter, accumulator, delay, memory bank. These are the
ones the lowering needs.

**Systematic search** for the rest is **superoptimisation** (Massalin,
STOKE, Souper):

1. **Enumerate** small netlists, of 1–4 gates plus constants, over the logical
   machine set. Orientation is irrelevant at this level.
2. **Canonicalise** to kill isomorphic duplicates.
3. **Fingerprint behaviour** by evaluating on a fixed bank of test vectors
   (including 0, ±1, ±2²⁴ and NaN) through the opcode tables (`eval_ops`),
   together with the token pattern. Keep the smallest netlist per
   fingerprint. Confirm candidate equivalences with exhaustive token
   simulation or an SMT check on the opcode semantics.
4. **Measure usefulness empirically**, not by opinion. Compile a corpus of
   programs and count how often each candidate would be matched, and how
   many subunits it saves (cost × frequency). This is **library learning**
   (DreamCoder, Stitch, babble): mine the corpus for recurring motifs by
   anti-unification, and promote the ones that pay.
5. **The LLM judge's job is narrow.** It names the module, writes the
   description, and scores **interpretability** (does it read as one idea?)
   and **interface narrowness**. Usefulness and concision are measured
   rather than judged, because measurement does not hallucinate. The judge
   also catches near-duplicates that differ only in a constant
   (parameterise them).

Library hygiene:

- modules are **versioned and immutable** once used in a save;
- each carries its **verifier result**;
- **a module that never gets matched is deleted**: the corpus decides.

## 9. Place and route

This is FPGA/VLSI physical design under our own design rules.

**In our favour:**

- **Every net has two pins**, since fan-out happens in nodes. That is much
  easier than general routing.
- **Undergrounds are a second layer** with straight jumps of 2–5 cells.
  They behave like vias with a range.
- **Elastic semantics**: wire length changes throughput and latency, never
  correctness, except inside loops (slack, §6).
- **Modules arrive as pre-laid stamps** (§8): placement works on blocks,
  routing only joins ports.

**Placement**

- A **layered (Sugiyama) layout** suits dataflow: topological columns
  flowing in one direction, routing channels between columns, and loop back
  edges in a dedicated return channel. That is standard-cell rows plus
  channel routing.
- Choose each block's **rotation and flip** so its ports face the flow; the
  machines already support every orientation.
- Refine with **simulated annealing** or **force-directed / analytic
  placement**, on wirelength plus congestion plus loop length.

**Routing**

- **A\* / Lee maze routing**, where a straight underground jump is an extra
  move, wrapped in **PathFinder negotiated congestion** (McMurchie and
  Ebeling, as used in VPR) with rip-up and reroute.
- Loops route first and shortest, because their length is their throughput.

**Design rules: the accidental connections.** These are the game-specific
hazards:

- A belt pointing at another belt's *side* gets picked up by `take_dir` as a
  feeder.
- An output face next to a stray belt tail drains into it.
- An input face next to an unrelated belt head loads from it.
- **Parallel undergrounds on one line steal each other's partners**, because
  an end pairs with the *nearest* unpaired opposite end along its axis.

The router needs keep-out halos around ports, and must not lay same-axis
underground runs that interleave.

## 10. Verification

Three oracles, in the project's usual style:

1. **Reference interpreter** of the source language: the semantics.
2. **Token simulator** on the netlist (bounded FIFOs, no layout). It checks
   the §6 invariants and compares outputs against the interpreter on random
   inputs. Module bodies are verified the same way, once.
3. **LVS (layout vs. schematic).** Run the real segment tracer
   (`segtrace.js`, the sim's own segment derivation) over the generated board,
   *extract* the netlist it actually produced, and diff it against the
   intended one. This catches every accidental connection in §9.

End to end: compile → lay out → run the board in the real web sim headless
under node → compare against the interpreter. Mutation-test each checker,
as the rest of the project does; a checker nobody has tried to break
probably cannot catch anything.

## 11. Precedent

- **Dataflow machines**: Dennis and Misunas, MIT static dataflow (1975);
  Arvind's tagged-token machine; the Manchester dataflow machine. These are
  where steer, merge and the loop schema come from.
- **Models of computation**: Kahn process networks (1974); Petri nets;
  synchronous dataflow (Lee and Messerschmitt, Ptolemy).
- **C to dataflow circuits**, the closest match: **Dynamatic** (EPFL,
  Josipović and Ienne), elastic circuits from fork, join, branch, merge, mux
  and buffer parts, with memory tokens and an LSQ. Also **CASH/Pegasus**
  (Budiu and Goldstein, "spatial computation") and CIRCT's Handshake dialect.
- **Syntax-directed translation**: Philips Tangram and Balsa, where each
  construct maps to a circuit template. This is the model for §8.3's
  top-down modules.
- **HLS**: Vivado HLS, LegUp, Bambu. **Spatial / CGRA hardware**:
  WaveScalar, TRIPS, Plasticine, Cerebras.
- **IRs**: gated SSA, the Value State Dependence Graph (its state edge is
  §7.3), sea of nodes.
- **Technology mapping and instruction selection**: ABC, BURS, maximal
  munch, e-graphs and `egg`.
- **Superoptimisation and library learning**: Massalin, STOKE, Souper;
  DreamCoder, Stitch, babble.
- **Physical design**: VPR and PathFinder, Lee and A\* maze routing,
  Sugiyama layered layout.
- **Games**: Verilog → Factorio combinator compilers, Minecraft redstone
  compilers, Zachtronics (TIS-100, Shenzhen I/O), Turing Complete.

## 12. Plan of attack

1. **Netlist IR and token simulator** (pure JS in `web/`, node-tested). Pin
   the format and write the simulator that checks §6.
2. **Hand-written netlists → board.** Placer, router and LVS. This is the
   riskiest half and the most reusable: it also lays out hand-designed
   netlists and modules.
3. **Front end, in stages**: expressions → `if` (steer and predicate) →
   `while` → I/O streams. Each stage is checked against the interpreter
   through the token simulator.
4. **Seed module library** from the lowering's own templates, laid out as
   stamps.
5. **Memory peripheral** and the state token. Banks via alias analysis.
6. **Covering, e-graphs and search**: bottom-up matching, then the
   superoptimiser plus judge, with usefulness measured against the corpus
   built up in steps 3–5.
7. An editor in the style of `assembler.js`: source on one side, compiled
   board preview on the other, and errors live.

Tracks A (steps 1, 3) and B (step 2) meet at the netlist and can proceed in
parallel.

## 13. Open questions

- **The language.** Our own tiny one (expression-oriented, streams as
  first-class) or a C subset? Our own is easier to make honest about what
  the hardware can do.
- **Integers and bits.** Float32 is exact to 2²⁴. Bitwise operations need
  floor/divide tricks, as the Hack ALU already shows. Is that a library
  module family, or a language restriction?
- **Throughput targets.** Should the compiler slack-match for full rate, or
  only guarantee progress?
- **Board size.** 512×512 bounds what can be compiled. The hybrid CPU +
  accelerator route may matter sooner than expected.
- **Do modules become a game object?** A named, collapsible block on the
  board, rather than only a compiler concept, would make the interpretability
  goal visible to the player.

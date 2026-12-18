# Graph3D: the board as a tangle of springs

A design record and spec. It holds the brainstorm that produced the idea,
the decisions taken, the model, and the build plan. The first slice is
built (see "Slice 1: what was built"); everything after that section is
still a plan. The [web/CLAUDE.md](CLAUDE.md) section "Graph3D" points
here.

## The idea

A board is a directed graph that the 2D grid happens to embed:

- **vertices** are gates (machines);
- **edges** are belt runs. Each run is a bounded FIFO whose capacity and
  latency are set by its length.

Graph3D throws the grid away and embeds that graph in 3D as a physical
object:

- **A run of length L becomes a chain of L small masses joined by L+1
  springs.** Two gates joined directly (no belt) get a single spring. A
  3-tile run gets 3 beads and 4 springs.
- **A gate is a rigid body** (an oblong box). Its ports sit at fixed places
  on its surface, so a chain pulls at a lever arm and can turn it.
- **Springs are heavily damped, and there is an adjustable temperature**
  that kicks every body at random. Lower it and the tangle settles; raise
  it and it wriggles.
- **Tokens ride the chains**, one bead per tile, as items ride a belt. The
  simulation underneath is the game's own exact tick.

The long belts should read as spaghetti between oblong gates.

### Why

It started from the compiler's annealer (`compiler/layout.js`). The
annealer works, but it is slow, and watching an annealer is both fun and a
debugging aid. Then came the thought that **routing is vastly easier in
3D**: an underground belt is a tiny peephole into a third dimension. And a
3D annealer is little more than a physics simulation. So why not model
circuits with physics semantics directly, and see what that looks like?

The deeper attraction is a **structure-rewriting rule that falls out
naturally**. That rule is Parks' algorithm (below): runs that grow when they
fill and shrink when they idle.

## Conclusions from the brainstorm

These are kept here so the reasoning survives even if the conversation does
not.

### What works, and why it is sound

- **The graph already exists, twice.** The compiler's netlist plus
  `compiler/tokensim.js` is exactly "machines joined by bounded FIFOs, no
  routing". On the board side, belts never merge (`take_dir()` picks one
  source), so every segment is exactly one edge from a port to a port:
  - a dangling run is a chain with a free end;
  - a seeded closed loop with no gate is a free-floating ring.

  The 2D board is one embedding of the graph; Graph3D is another.
- **`compiler/force.js` is the 2D ancestor**: rigid bodies, springs pin to
  pin, cooling noise. Its measured lesson was that a settled blob says
  nothing about routing. Graph3D does not try to route, so that lesson does
  not bite here.
- **Kahn determinism makes dynamic capacity safe.** Every machine is a
  deterministic Kahn process: Route, Merge and Swap decide on *values*,
  never on which input arrived first. So a program's output streams do not
  depend on buffer capacities at all; only timing and deadlock do. Changing
  run lengths mid-run therefore cannot change the answer. It can only cause
  or cure a deadlock. (`tokensim.js` already relies on this.)

  **Exceptions:** buttons and keyboards inject live input, so their *timing*
  is part of the program; Pixels record order. Neither breaks the rule for
  the streams in between.
- **"A full run grows instead of deadlocking" is Parks' algorithm** (T. M.
  Parks, *Bounded Scheduling of Process Networks*, 1995). When a Kahn
  network is stuck only because buffers are full (an *artificial*
  deadlock), grow the smallest full buffer and carry on. This provably
  finds a bounded execution whenever one exists. The proposed rewrite rule
  has a pedigree and a theorem behind it.
- **3D is genuinely easier for routing.** In 2D a graph's area grows as the
  square of its bisection width; in 3D its volume grows only as the 1.5
  power. Wire length (latency, here) scales roughly as n^(1/3) rather than
  n^(1/2). Graph3D does not route, so this is motivation, not mechanism.

### Feasibility

- **Scale is modest.** Real boards are hundreds to a few thousand gates and
  roughly 5-20k belt tiles. The profiling board `test` has 3.4k machines,
  16.5k belts and 1.6k underground ends. That is tens of thousands of
  particles: comfortable for a GPU, borderline for a CPU at 60 Hz.
- **WebGPU is the GPU path.**
  - WebGL2 has no compute shaders, so collision hashing and constraint
    accumulation would mean painful ping-pong textures.
  - WebGPU ships in Chrome (desktop and Android) and Safari 26.
  - A later CUDA + OptiX port for high-quality rendering on an RTX 5060 is
    expected. Keep the physics in plain, data-parallel kernels so it ports
    mechanically.
  - **Headless Chromium here runs WebGPU on SwiftShader**: a localhost page
    plus `--enable-unsafe-webgpu`. Note `about:blank` has no
    `navigator.gpu`, since it is not a secure context. The adapter allows
    **8 storage buffers per shader stage**, which is the binding budget
    every kernel below is written to.
- **XPBD, not springs.** Long chains of stiff, heavily damped springs in
  series are the textbook *stiff system*: explicit spring integration needs
  a tiny timestep and still explodes. Position-based dynamics with
  substeps (XPBD, "small steps") is unconditionally stable, and a rope is
  its canonical demo. Temperature becomes a random velocity kick (Langevin)
  and damping becomes velocity decay.
- **The closed form cannot survive a length change by itself.** It is the
  reason a board edit drops every item. But it can be **re-encoded** at a
  window boundary (see "Re-encoding a run"), which is what lets the exact
  tick and the rewriting coexist.
- **The clocks differ.** The tick runs at thousands per second, the physics
  at frame rate. So the geometry must read *windowed statistics*, never
  per-tick events.

### Pain points identified

1. **Passing through each other.** Without chain-on-chain collision the
   noodles pass straight through one another, and any graph embeds in 3D
   anyway. With collision you get permanent knots. Graph3D collides, for
   the look; it is not a routing claim.
2. **Shrinking is constrained in three ways:**
   - only empty capacity can be removed;
   - a cycle's capacity must stay above the tokens it holds;
   - shrink and Parks-style grow oscillate without hysteresis.
3. **Runaway growth.** Ballooning, tension-driven growth and Parks' growth
   together inflate everything. That calls for a total bead budget.
4. **Nondeterminism.** GPU physics is not bit-reproducible. That is fine
   while geometry does not feed back into the tick. Once it does (slice 3),
   *timing* becomes run-dependent, though outputs stay Kahn-determinate.
5. **Masses need tuning.** Long chains are floppy and would dominate a
   light gate, so gates are heavy and beads light.

### Ideas raised and parked

- **The squash** (flatten 3D to a plane, counting crossings as tunnels) and
  **buffer sizing for the 2D compiler**. Both were dropped: Graph3D is
  *not* meant to feed back into the 2D board or the compiler (decision 1).
- **Temperature-gated permeability**: hot chains pass through each other,
  cold ones are solid. That is an anneal over topology that unties knots
  solid chains cannot. Cheap to try: one flag on the collision pass.
- **Watching the existing annealer** by streaming `layout.js` snapshots to
  the 2D renderer. Separable, cheap, and not part of this work.

## Decisions

The answers to the brainstorm's open questions:

1. **Purpose: a viewer and a new substrate.** The substrate is specifically
   for growing and shrinking belt chains. It does **not** embed back into
   the 2D board and is **not** a compiler aid. It is an experiment in
   representing computational structure differently, with a natural
   structure-rewriting rule (Parks) falling out.
2. **Input: a board, or a bare netlist.**
   - A *board* is just a way of specifying initial conditions: the netlist,
     each chain's length, and every part's position, all on one plane, with
     only undergrounds dipping into the third dimension.
   - A bare *netlist* gets random or uniform initial conditions.
3. **Time structure: windows of exact ticks.** Run many (probably
   thousands of) exact closed-form ticks, read averaged statistics over
   that window, optionally rewrite the graph (with hysteresis), then run
   more exact ticks. No tick-for-tick match with the 2D board is required
   once rewriting is on. Rewrites are rare relative to ticks, roughly at
   frame rate, and so is the physics.
4. **No editing in 3D.** Editing happens on the 2D board or in a program.
5. **3D gate geometry: whatever is simplest.** A gate is a box of its
   placed footprint, one cell deep, with ports on its side faces exactly
   where the 2D ports are. Top and bottom carry nothing. Revisit later.
6. **WebGPU now**, with a CUDA + OptiX port expected on success.

## The model

### The graph

| board | graph |
|---|---|
| a machine | a **gate**: a rigid box, w x h x 1 cells, ports at face midpoints |
| a segment of length L | a **chain** of L beads, L+1 springs, from an output port to an input port |
| a direct hand-off (machine abutting machine) | a chain of **0 beads**: one spring, port to port |
| a run with no producer / consumer | a chain with a **free end** |
| a closed loop with no machine | a **ring**: its last bead springs to its first |
| a buried underground tile | an ordinary bead (its position counts toward L) |

L is the sim's `seg.length`: cells plus buried tiles. Bead `k` stands for
closed-form position `k` (in cells, from the tail cell's centre), so bead
`L-1` is the head cell. Position `L` is the hand-off into the next machine,
drawn at the input port.

A chain's capacity is the sim's: `L/d + 1` items at spacing `d`.

### Initial conditions

- **From a board.** Everything sits in the board's plane (world z = 0,
  board x and y kept, centred on the board's middle):
  - a gate at its footprint's centre, unrotated;
  - a bead at its cell's centre;
  - a buried bead lowered to z = -1 between its two ends.

  So the first frame is the 2D board seen from above.
- **Scatter.** Gates at random in a cube sized to the board's extent, and
  each chain's beads along the straight line between its two ports, with
  jitter. This is the "random initial conditions" case, and it is also
  available for a board.
- **From a netlist** (slice 2). Gate positions random or on a grid, and
  chain lengths uniform (a dial) or from the netlist's FIFO capacities.

### Time: windows

Each frame:

1. Run `n` exact ticks: the tick rate, divided by the frame rate.
2. *(slice 2)* Fold that window's statistics into running averages, and
   apply any rewrite whose hysteresis has expired.
3. Run the physics: a fixed number of substeps per frame.
4. Draw the bodies, and the tokens at their closed-form positions
   (interpolated with the clock's `alpha`).

The tick and the physics never wait for each other. The tick does not read
geometry at all until slice 3.

### Physics

A deliberately simple position-based solver, entirely on the GPU, with
everything in **gather** form: each thread writes only its own body. That
means no float atomics, which WGSL lacks, and it ports straight to CUDA.

**State.**
- Beads: position, previous position, velocity, inverse mass.
- Gates: position and orientation quaternion, their previous values,
  linear and angular velocity, mass, and a scalar inertia.
- Gates use a scalar inertia rather than a tensor, which is plenty for a
  viewer.

**Substeps are fixed in length**, h = 1 / (60 S) seconds each (times the
time scale), S = 8 by default: a frame runs as many whole substeps as it
owes and the remainder waits for the next frame. They used to be the
frame's own time divided by S, and a position solver's behaviour depends on
the step -- its stiffness goes as 1 / dt^2 and its velocities are position
changes over dt -- so the physics changed with the frame rate, and a dip in
the frame rate (a big board, or a frame skipped while the GPU was behind)
injected energy. A frame owes at most two frames' worth (2/60 s, 2S
substeps): a machine that cannot keep up runs the physics slower, never in
bigger steps. The readout says how fast it is running ("physics N% of real
time"). Splice ramps and the tension readings' clock run on the physics'
own time, so they slow with it.

**Two frames in flight.** A frame is encoded while the GPU may still be
drawing the previous one, but not two behind it: with one, the next frame
waited for the GPU to report the last one done, so CPU and GPU never
overlapped and the report's own delay came on top.

**The frame profiler** (in the readout): CPU milliseconds per part of the
frame -- the tick, the rewriter and the rest per animation frame; sizes,
colours, tokens, the upload and the encoding per drawn frame -- and, where
the browser offers timestamp queries, GPU milliseconds for the physics pass
and the draw. Measured in Node on BottomFeeder (4,722 gates, 3,826 runs,
64,762 bead slots of which 24,426 live): the tick 0.008 ms at 240 tps and
0.34 ms at 10,000; the rewriter's observe 0.02 ms; the status colours
1.0-1.5 ms; the tokens 0.06 ms; the activity sizes 0.16 ms. The CPU is not
what limits a big board.

**Each substep:**

1. **Predict.** Velocity decays by `exp(-damping dt)`. A Langevin kick of
   `sqrt(2 damping T dt / m) * N(0,1)` is added per axis (and per rotation
   axis for gates). Positions then advance.
2. **Hash.** Beads and gate collision spheres (one per footprint cell) are
   inserted into a uniform hash grid of 1-cell buckets. Each bucket holds a
   fixed number of slots filled by an atomic counter, so no prefix sum is
   needed. A full bucket drops the extra entry, which costs a missed
   collision, never corruption.
3. **Solve**, K Jacobi iterations (default 2), ping-ponging positions:
   - **Bead pass**, one thread per bead, gathering:
     - its two spring constraints (to a neighbour bead, or to a port anchor
       on a gate);
     - a bending term pulling it toward the midpoint of its neighbours;
     - at a port, an alignment term pulling the first or last bead out
       along the port's normal (so a noodle leaves its port square on);
     - collisions with beads (not its own chain neighbours within 2) and
       with gate spheres.

     Corrections are averaged.
   - **Gate pass**, one thread per gate, gathering the same constraints
     from the gate's side:
     - every port's spring (to its bead, or to the other gate's port for a
       direct edge) and its alignment term;
     - its spheres' collisions with beads and with other gates.

     It sums a linear and an angular correction (the standard rigid XPBD
     generalised inverse mass, `1/M + |r x n|^2 / I`), averages them, and
     applies them.

   Both sides use the same formula, so the two gathers are consistent.
4. **Velocity** = (position - previous) / dt. For a gate, angular velocity
   comes from the orientation change.

An optional pull toward the origin exists, off by default (see "What
slice 1 taught"). Units
are cells. The defaults: bead radius 0.35, chain rest length 1, port-to-bead
rest 0.5, gate sphere radius 0.45, port-to-port rest 0 (the faces stay
docked).

**The board layout is an exact rest state, except for bending.** Every
spring starts at its rest length, including a tunnel's: a straight span
cannot dip below the board at unit spacing, so a spring touching a buried
tile rests at its *starting* length (`beadRest`, per bead and side).
Bending has a straight rest shape, so with it on every corner of the board
relaxes. That is the noodle physics, not drift: measured on `cpu.npz` at
temperature 0, nothing moves with bending off, and a mean of 1.5 cells in
1.5 s with it at 0.15.

#### Bending, and momentum

Each bead carries a bend constraint over three consecutive beads,
`C = x_j - (x_prev + x_next) / 2`, with a straight rest shape. A port end
has none (the alignment term does that job). The gradient is 1 at the
middle bead and -1/2 at each neighbour, so a correction moves the middle
bead one way and its neighbours half as far the other. In gather form a
bead takes its share of three such constraints: its own, and the ones
centred on its two neighbours.

**The first version applied only the bead's own term**: a net force from
nowhere. Every curved chain crawled toward its centre of curvature. This
was what showed as energy and momentum appearing in tangles. Measured on
`cpu.npz` from the board layout at temperature 0, with collisions off, it
moved the centre of mass 0.064 cells in 20 frames; with bending off, 0.000.

**The second leak was Jacobi averaging.** Each body divided its summed
corrections by its own constraint count. The two sides of a constraint
then apply *different* fractions of their equal-and-opposite corrections
wherever their counts differ, which is everywhere in a dense tangle full of
collisions. Averaging is the standard way to keep Jacobi stable, but it
trades away momentum conservation. **Relaxation** (default 0.4) replaces
it: every correction is multiplied by one global factor, the same on both
sides of every constraint, so momentum is conserved exactly. Its slider at
0 brings averaging back.

Measured (same test, the centre of mass over 20 frames):

| | collisions off | collisions on |
|---|---|---|
| original (own-term bending, averaging) | 0.064 | -- |
| reciprocal bending, averaging | 0.001 | 0.002 |
| reciprocal bending, relaxation 0.4 | **0.000** | **0.000** |

**The speed clamp (60 cells/s) also breaks momentum, and should.** A
scattered start is stretched far past rest, its first corrections imply
huge velocities, and clamping them removes momentum unevenly. That is a
safety valve against explosions, not a solver property; the table above
uses the board layout, which stays far below it.

**What is left is the solver's ordinary limit.** Too few substeps or
iterations for a stiff, dense tangle leave constraints unconverged.
Chains then stretch and wobble, and damping does more of the work. The
answer is more substeps (better than more iterations for XPBD), or a lower
time scale.

#### Sizes, slewed

Four sizes are sliders: gate scale, segment length (the bead-to-bead rest
length; a port's rest follows), token size and noodle width. **A slider
sets a target, and each frame the live value moves toward it by at most a
set number of doublings a second** (Resize speed), in log space. Jumping a
size in one frame is a large constraint violation everywhere at once:
doubling a gate leaves every port's noodle at half its rest length. That is
what explodes. All four reach the GPU as uniforms, so slewing costs no
buffer writes:
- the gate scale multiplies port offsets, collision spheres and the drawn
  box;
- the segment length scales every bead rest, tunnels' included;
- a bead's collision radius is 1.75 times the noodle's drawn radius;
- the hash cell grows to span the widest contact.

Mass and inertia stay as they were.

**Snake mode** draws a token as a swollen stretch of its own noodle instead
of a coloured sphere. It is a capsule of the token's radius laid *along the
chain* around the token's position, in the noodle's colour.

### Drawing

A WebGPU render pass reading the physics buffers directly. **Nothing is
read back to the CPU.**

- **Chains** are smooth tubes (see "Tubes, bulges and gate shapes" below).
  Tinted by recent activity (the run's last push or pop, as the 2D
  afterglow does).
- **Gates** are lit boxes, rounded boxes or ovals in the machine's own
  colour, brightened by recent firing. Ports are small spheres: blue for
  inputs, red for outputs.
- **Tokens** are sphere impostors, green above zero and red at or below, as
  on the board, or in snake mode a swelling of the tube. The CPU uploads
  one record per item per frame (chain, its closed-form position, its
  value). The vertex shader places it on the tube's own curve, so token
  placement needs no readback either.

#### Tubes, bulges and gate shapes

The first noodles were one straight capsule per spring, and snake mode
drew each token as a fatter capsule from the chain point before it to the
one after: a rigid cylinder that cut the corner at a bend and swelled a
whole stretch at once, rather than a bulge. Option A of the geometry
discussion (cheap analytic shapes, no blending) replaced both:

- **The centreline is a curve.** Each spring is a cubic Hermite segment:
  at a bead the Catmull-Rom tangent (half the span from the bead before to
  the bead after, so neighbouring springs join with a continuous
  direction), at a port the port's normal times the spring's length, so a
  noodle leaves and enters a face square, as the solver's port align
  pulls it to. `segOf()` / `hermite()` in render.js's CURVE, which reads
  the physics' bead table (`info`) for the neighbours. Tokens are placed
  on the same curve (`chainPoint()`), so a token sits in its noodle at a
  bend.
- **Each spring is drawn in `tubeDetail` pieces** (View > tube detail, 6 by
  default, 1..8), each a **round cone** impostor: a sphere at each end and
  the cone tangent to both, so the radius can change along it. iq's
  intersector, checked against ray-marching the exact SDF on 20,000 random
  cones (the only disagreements are where one sphere holds the other,
  where the reference itself is ill-defined and ours correctly draws the
  bigger sphere). The draw is `springCap × tubeDetail` instances; a dead
  slot is culled in the vertex shader.
- **Snake bulges are a radius profile.** The tube's radius at chain
  position u is the noodle's plus (token radius − noodle radius) times the
  biggest of the nearby tokens' bumps (1 − x²)², x the distance in
  bulge lengths (View > bulge length, 0.8 tiles each way by default).
  Packed tokens merge into a lumpy queue. Evaluated at each piece's ends in
  the vertex shader: the chain's tokens are contiguous and in falling
  position (fillTokens()), so the renderer uploads each chain's first
  token and count with its width factor (`chainx`, replacing the old
  width buffer), and the shader bisects to the first token in reach. That
  pipeline uses all 8 storage buffers a stage may bind. The radius is
  linear between piece ends, so tube detail is also the bulge's
  resolution: at 1 (sampled at the beads only) a moving bulge visibly
  steps.
- **Gate shapes** (View > gate shape): box (the old mesh), **rounded** (an
  impostor sphere-tracing the exact rounded-box SDF from where the ray
  enters the box, View > roundness 0..1 of the smallest half-extent), and
  **oval** (an analytic ellipsoid in the gate's frame). The oval is the
  ellipsoid through the box's mid-faces scaled by √2 in the board's plane,
  so it holds every port: a port at a cell's face, off the axis, sat
  outside the tighter one with its noodle floating. Drawing only: the
  collision spheres are unchanged. The impostors read the gate's frame in
  the fragment shader, so their buffers are bound to both stages.

Checked by eye in headless Chromium (each shape, balls and snake, detail
1 and 6), and the browser check draws ovals with snake bulges and then
rounded gates through its later phases.

#### Lighting

One model, `shade()` in render.js, used by every shape. The **Lighting**
folder holds its settings (View keys, so they ride presets):

- **Sky/ground ambient** in place of the flat 0.28: surfaces facing up (the
  light's vertical, +y) take the sky colour, facing down the ground's, so
  shadowed sides still show shape. Background, light, sky and ground are
  colour pickers; the light and the ambient have strengths.
- **Material**: gloss (the highlight's exponent), highlight and rim.
- **Depth fog** toward the background, from **fog from** to **fog to**,
  measured in multiples of the camera's distance to its orbit centre, so it
  looks the same at every zoom (in world units, zooming out would bury the
  board in fog).
- **Filmic**: base colours to linear, ACES tone mapping, back to display
  space; off by default since it shifts colours from the 2D view's. Fog is
  mixed after it, in display space, so it still meets the background.
- The defaults reproduce the old look but for fog (0.5) and crowding (1).
- **Crowding**, the cheap occlusion. `Physics.occlusion()`, once a frame
  after the step: a hash of every live bead (weight 1) and gate collision
  sphere (weight 3), cells one reach wide (**crowding reach**, 2 tiles),
  and for each bead and gate the sum of (1 − d/R)² over everything in
  reach. A bead skips itself and its two chain neighbours (always about a
  tile off, they only add a constant); a gate skips its own spheres. The
  sum is per volume (times 8/R³), since raw it grew as R³ -- the median
  bead on cpu5_3 read 0.65 at 2 tiles and 5.7 at 4 -- so the reach sets
  how far it looks rather than how dark. The shader takes exp(−0.5 ×
  crowding × sum), darkening the ambient fully and the light by half, so
  a dense core reads dark while its lit side still shows form. Off, the
  pass is not run. The tubes take it per piece, interpolated between their
  ends (a port end reads its gate's); the tubes' pipeline had to merge its
  colour and size buffers to make room, since it already bound the 8
  storage buffers a stage may.

### Tapping re-centres the camera

A tap on the view (one finger or the left button, down and up within
450 ms and 6 px; a drag, a second finger or a long hold is a camera
gesture) picks what is under it and eases the orbit centre onto that
entity's position over 0.35 s, keeping the angle and distance. Any camera
gesture takes over from an easing in progress.

[graph3d/pick.js](graph3d/pick.js) does the picking on the CPU, from one
position readback: the ray (`rayAt()`, from the same camera maths as the
renderer, now in [graph3d/camera.js](graph3d/camera.js) so Node can load
it) against each gate's box in its own frame and each live bead as a
sphere of the noodle's radius, never thinner than 10 px at its distance
so a far-off noodle can still be hit; the nearest wins. A test casts rays
down onto the board layout (every 7th gate hit through its centre, 200
beads, nothing off the board) and checks that every ray passes through
the world point the projection puts at that spot on screen.
- Orbit camera: drag to orbit, the wheel or a pinch to zoom, and
  right-drag or a two-finger drag to pan.

## Slice 1: what was built

A standalone page, **`graph3d.html`**, beside the editor and sharing its
modules:

| file | role |
|---|---|
| [graph3d/graph.js](graph3d/graph.js) | pure: Sim -> graph (gates, ports, chains, beads, initial positions); tokens from the tick's state. Node-tested |
| [graph3d/physics.js](graph3d/physics.js) | the WebGPU solver: buffers and the WGSL kernels |
| [graph3d/render.js](graph3d/render.js) | the WebGPU renderer: capsules, spheres, boxes |
| [graph3d/main.js](graph3d/main.js) | the page: load a board, tick it, drive the physics, the camera and the controls |

- **The tick is the game's own.** A `FastSim` (or plain `Sim` where it is
  unsupported) is compiled from the board and stepped `rate / fps` times a
  frame. Tokens come from its ring arrays through the closed form.
- **The boards on offer**: the bundled saves, the presentations' boards,
  the browser's own saves (the editor's autosaves included, newest first),
  or an `.npz` file.
- **Controls** are one Tweakpane (see "Tweakpane for the controls"):
  play/pause and the tick rate; temperature, damping, bending, port
  alignment, time scale, substeps, iterations and relaxation; the four
  slewed sizes and the resize speed; snake tokens, ports and collisions;
  **Board layout** (back to the board's initial conditions), **Scatter**
  and **Frame**.
- **The readout** (board, counts, tick, ticks/s, tokens, GPU frames/s,
  rewrites) sits at the top left. View > readout hides it.

- **Reached** from the editor's **Board > Open in 3D view**: the board as it
  stands is saved to the browser as `(3D view)` and a new tab opens on it.

**Not in slice 1:** any rewriting, netlist input, window statistics beyond
the afterglow, or tokens held inside gates.

### What slice 1 taught

- **No centring force.** A pull toward the origin proportional to distance
  (meant to stop drift) squeezed the board: at temperature 0, beads at the
  edge of `cpu.npz` moved 6 cells in a second and a half. It is off by
  default. The thermal kicks are zero-mean, so the drift it guarded against
  is a slow random walk.
- **One GPU frame in flight.** `requestAnimationFrame` fires at 60 whatever
  the GPU manages. Without a cap, a slow GPU (SwiftShader in tests: 2-3
  frames a second on `cpu.npz`; plausibly a phone on a big board) queues
  work without bound, and every readback waits behind the backlog. The page
  waits on `queue.onSubmittedWorkDone()` before encoding the next frame.
  The tick goes on meanwhile, and the skipped time is carried into the next
  physics step (capped at 1/30 s).
- **Headless Chromium cannot present a WebGPU canvas**: configuring one
  destroys the device. Hence `?offscreen`, which draws into a texture, and
  `snapshot()`. See web/CLAUDE.md, "Testing".
- **Binding budget.** Every kernel fits 8 storage buffers. That is why the
  gate headers, ports and spheres share one packed array, and why the
  predict kernel does beads and gates from one bind group.
- **Explicit bind group layouts.** `layout: "auto"` drops bindings an entry
  point does not use. The port shader reads no beads, so its bind group
  would not match an auto layout.
- **A backtick in a WGSL comment ends the JS template string** holding the
  shader. web/CLAUDE.md warns of this for GLSL, and it happened here anyway.

Scale: `cpu.npz` has 1,021 gates, 1,395 chains (692 of them direct
hand-offs), 4,228 beads, 5,514 springs and 346 buried tiles. `test` has
3,400 gates and 19,572 beads; GameOfLife_SLOW has 57,856 beads.

## Slice 2: windows and Parks -- what was built

[graph3d/rewrite.js](graph3d/rewrite.js) is the tick side (pure,
Node-tested in `tests/graph3d_rewrite.test.mjs`). The geometry side is in
graph.js, physics.js and main.js. **Parks** is on by default; **Shrink** is
off (it is the one that changes a healthy board's shape).

### The tick stays the game's own: no second engine

The plan was a graph-native tick. Measuring killed the need for it. A
rewrite first wrote the FastSim's state back into its Sim (`writeTo()`),
changed run lengths there, and compiled a fresh FastSim from it, which
FastSim already supports mid-run. That was fast enough for a window's
batch and too slow for a stream (see "Rewrites in place" below), so a run
is now resized on the FastSim's own arrays. What it cost per rewrite:

| board | writeTo + compile |
|---|---|
| `cpu.npz` | 2.7 ms |
| `test` | 6.3 ms |
| GameOfLife_SLOW | 27.6 ms (a visible hitch on the largest board, and only on a window that rewrites) |

Both ways, the board-derived Sim never notices that `seg.length` no longer matches
its cells: only rebuild() derives it, and nothing in the 3D page triggers
one.

**Netlist input is therefore still to do.** It needs a FastSim compiled
from a graph rather than from a board, and is now the only reason to build
one.

### Resizing a run exactly (`resizeRun()`)

An item's position is `min(unblocked, packed)`, with
`unblocked = (t - enter) v` and `packed = anchor - (k - head) d`. **Only the
anchor and an age cap involve the length**, and the cap never decides the
min. So a resize keeps every entry tick:
- **grow** changes the length only;
- **shrink** also pulls the anchor in to the new end, and is refused while
  an item sits past it.

The change is at the head (destination) end, so positions, which count from
the tail, never move. The ring grows (a power of two, keeping `k % cap`) when
the new length needs more slots. The Sim's wake list is dropped, since its
timed wakes came from the old length.

**The first version re-encoded entry ticks so that unblocked equalled
position.** It reproduced every position exactly, and still popped a tick
late. A packed item's unblocked term is usually *ahead* of its position,
pressed against the anchor, and that pressure is what makes it follow the
instant the anchor moves (the pop test reads the unblocked term at the
step's tick). The exactness test caught it on every save within 3 ticks.

**The exactness test** shrinks every run as far as its items allow and
grows it straight back, every 7 ticks for 400 ticks on three saves, and
requires the timeline to be identical to an untouched one. It is not
trivial: a shrink pulls the anchor in and the grow does not undo it. The
entry-tick version fails it. Removing the anchor clamp passes it, and that
is equivalent rather than a gap: the tick clamps the anchor first thing in
every step anyway.

### Windows, local deadlock and the rules (`Rewriter`, `findDeadlocks()`)

Every frame `observe()` samples each run's occupancy. When a window's
worth of ticks has passed (2,000 by default), `close()` decides.

**Deadlock is local**, after Geilen and Basten's refinement of Parks,
because on a real board some part is always running, so Parks' global "no
process can move" never holds. A gate is *stuck* if it did not fire this
window. A stuck gate *waits for* the gate it needs to move first:
- blocked on an output: across a full run to its consumer, or across a
  direct hand-off;
- starved: across an empty run or hand-off to its producer.

A cycle of stuck gates (a strongly connected component, found with
Tarjan's algorithm) is deadlocked. It is **artificial** if some edge on it
waits on a full run; Parks then grows the smallest such run.

Some waits end the walk, since no gate can answer them: an input with no
feeder, a dangling output, a button or keyboard waiting on the player. A
`FIRE_ANY` gate counts as waiting only when a single lane has a feeder. A
Merge waits on its control, or on the lane its control selects.

On the real saves, shrinking every run to its minimum produced no
artificial deadlock. It did find *direct-only* cycles: idle loops of
hand-offs holding no token, which are true deadlocks no buffering can fix
(78 on `cpu.npz`, 1,131 on `Ram2.npz` over the run). They are reported and
left alone.

**The fixture is built rather than found**: a ring of two Floors joined by
two 5-tile runs, with every run, lane and zone full (16 tokens in 16
places). It never fires. The detector reports exactly that one deadlock,
artificial with both runs full. One Parks grow (5 to 6 beads) restarts it,
with every token kept. Without a full ring (a bubble), there is no
deadlock.

**The rules.** On the tick, Parks alone; everything else now follows the
physics' tension and works with the tick paused ("Tension, splices, and
mass by size" below replaced the window-based shrink described here):
- **Parks**: grow the smallest full run of each artificial deadlock by
  `max(growStep, growFrac x L)` (default 1 bead, or a quarter), and set that
  run's floor there, so a shrink can never take it back.
- **Shrink** (replaced): a run joining two gates whose peak occupancy stays at most
  `slackFrac` (default half) of its capacity for `shrinkWindows`
  (default 4) consecutive windows loses one bead. Never below its floor,
  `minL`, or the window's peak plus `spare` places (1 by default); and with
  a cooldown after any change.
  - **`slackFrac` barely matters on a computer, and `spare` is the dial
    that does.** Measured over 60,000 ticks with 200-tick windows: about
    89% of cpu5_3's joining runs (1,213 of 1,366) and 70% of `cpu.npz`'s
    hold nothing in a whole window, and a run holding nothing is slack at
    any fraction. Converged, slack below 0.05 left 3,157 tiles of
    cpu5_3's rewritable runs and 0.95 left 2,990 (from 8,950); on
    `cpu.npz` 1,153 and 942. The idle runs shrink until the peak-plus-one
    rule stops them, at one tile. So the old fixed "+1" became
    **keep spare** (Rewriting, 0..32): it is what sets how short an idle
    run gets. A test pins that every shrink leaves at least that much room
    and that spare 6 leaves the board longer than spare 1; mutation-tested
    (the fixed +1 fails it).
- **Windows can be as short as 10 ticks** (panel, was 100). A gate that
  has not fired within one counts as stuck, but a deadlock still needs a
  closed cycle of real waits (a run with a token in flight is not a
  wait), so a short window reacts fast without seeing false deadlocks.
  `observe()` runs once a frame, so at most one window closes a frame.
- A run grows only into its chain's reserved bead slots (`capOf`).

### Geometry: reserved slots, no readback

Each rewritable chain (both ends on gates, not a ring) reserves bead slots
past its length: its length again, and at least 8. So a grow *appends*
beads before the destination port and a shrink *retires* them from there,
and nothing in the bead arrays moves:
- **`setLength()`** re-derives the chain's beads' neighbours, its springs
  and its two port links, over its own slots only (`relink()` does every
  chain, at build). Each chain owns a fixed block of spring slots too
  (`springStart`, `springSlots`: its reservation plus one), so nothing
  else moves.
- **The GPU gets that chain's links and live flags**, its two ports' links,
  its spring slots and its chain record, and nothing else
  (`Physics.relinked(born, chains)`, `Renderer.relinked(chains)`). A
  retired slot has chain -1, and every kernel skips it; a dead spring slot
  draws nothing.
- **Born beads are placed by a spawn kernel** that spreads them evenly from
  the old last bead toward the destination port, with a hair of jitter. The
  positions live on the GPU, so this is the one way to place them without a
  readback.
- **The renderer** re-uploads its springs and chain lengths. A grown chain
  flashes cyan and a shrunk one magenta, fading over a second.

**Reset rebuilds the view** when any run was rewritten, because a fresh
Sim has the board's own lengths: Reset restores the substrate too.

### A ratchet on a player's save, and the rules that followed

**The bug (cpu5_3).** After several shrinks, a 3-gate deadlock with two
full runs, 1013 (24 beads) and 1003 (1 bead), stayed for good. Two
mistakes compounded:
1. **Only the run Parks grew got a floor.** Parks grew 1003 by one and flow
   resumed. But 1013 had been just as full in the deadlock, looked slack
   again once flow resumed, and was shrunk, which recreated the deadlock.
   So each cycle 1003 gained a bead and 1013 lost one (24 → 23 → … → 16): a
   ratchet.
2. **Parks gave up when its run could not grow.** 1003 started at one
   bead, so its reserved slots ran out at 9. From window 151 the deadlock
   was found every window and nothing grew, though 1013 had room.

Fixed: every full run of an artificial deadlock is floored at its current
length, and Parks grows the smallest full run that *can* grow. On the same
save, with shrinking as aggressive as before, the deadlock now happens
once and is resolved for good. A test on the ring fixture pins each fix,
and each fails with its fix reverted.

**Shrinks were waves.** Every run's slack count started together, so
hysteresis plus cooldown made a 6-window period: 977 runs shrank in one
window on cpu5_3, then 638, 525, 359, … and the board jumped. A per-window
budget (the longest-slack 2% first) cut the largest window to 27, but kept
the jolt (they still went together), correlated the shrinks (longest slack
first), made the rate tiny on a big board, and each window's batch was a
hitch. Replaced by the stream below.

### Rewrites in place, and a stream of shrinks

Rewriting was too slow to tune by: on cpu5_3 (1,366 runs, 2,116 gates,
23,376 bead slots) a window of 40 rewrites cost about 53 ms, ~45 ms of it
`setLength()` re-deriving every chain and ~8.5 ms the recompile, plus the
GPU buffers re-uploaded whole. Each rewrite now costs only what it
touches:

- **`resizeFast()`** resizes a run on the FastSim's arrays: the length,
  the two fields derived from it (`lim`, `ceilL`), the anchor clamp, a
  bigger timed-wake wheel if the run outgrew it, and a wake. No
  `writeTo()`, no recompile. Its ring must already be big enough, so
  **`presizeRings()`** gives every run a ring for its chain's whole
  reservation before the FastSim is compiled (at load and on Reset).
  `tests/graph3d_rewrite.test.mjs` holds it to the old recompiled resize,
  tick for tick, over hundreds of random grows and shrinks on two saves:
  every ring, counter, anchor and channel. Mutation-tested: dropping the
  `lim` or `ceilL` update, or the wake, each fails it.
- **`setLength()`** relinks one chain (above). A test makes 400 random
  resizes on each save and requires the result to equal a full `relink()`
  byte for byte; it fails if retired slots are not cleared or the spring
  count is not kept.
- **The GPU writes** are per chain (above). The browser check
  (`tests/graph3d_gpu.mjs`) reads the buffers back after a run of shrinks
  and compares every byte with a full rebuild from the graph.

Measured in Node: **4.2 µs per resize on cpu5_3** (resizeFast plus
setLength), 5.0 µs on `cpu.npz`, against about 1.3 ms each plus the
recompile before. The per-window cost that remains is the deadlock search
(1.7 ms on cpu5_3), once a window.

**Shrinks were a stream**, and the tension rules still are: runs that
qualify join a queue, and `Rewriter.drain(f, n)` takes up to n of them **at
random**, re-asking each (one that may no longer change leaves the queue;
one whose head is only passing the new end stays). main.js drains at
**rewrites / s** (20 by default, real time), a few a frame. Grows by Parks
stay immediate: they unblock the machine.

The window-based shrink (slack for `shrinkWindows` windows below
`slackFrac`), the busy grow, the taut grow and rest easing are gone; what
replaced them is "Tension, splices, and mass by size" below.

**Activity sizes** (Sizes > activity sizes). Each gate is sized by how
recently it fired, exp(−age / memory), smoothed over the same memory in
real time so a burst does not flicker, between a cold size and a hot size.
Each noodle is sized the same way by its run's last push or pop.
- A gate's size is physical: a per-gate factor in its static header
  (`Physics.setGateScales()`) that scales its ports and collision spheres
  as well as its box -- and, with a size exponent above 0, its mass and
  its spacing push (below).
- A noodle's is drawn only: thicker, never longer. Its rest lengths do
  not depend on activity at all, and its collision radius stays the
  global one.

### Tension, splices, and mass by size

Three changes made together, because they are one loop: busy gates grow,
push harder and strain their noodles, which lengthen; when the activity
passes, the noodles slacken and cinch back in.

**The rules, split by what drives them.**
- **On the tick: Parks only** (windows, deadlock search, floors), as
  above.
- **On the physics, ticking or paused: tension.** A run's tension is its
  noodle's stretch, (length / rest length) - 1 over all its links, ports
  included (measured on the GPU each reading; [graph3d/tension.js](graph3d/tension.js)
  is the host's reference). Above **taut above** it grows a tile; below **slack below** it
  shrinks one; between, it holds. The two sliders keep their order:
  raising slack below past taut above carries taut above up, and the
  other way round, so a hold window is opened by dragging both up and
  then slack below down.
  - **Stretch measures pull, not slack.** A slack noodle reads about 0
    however much spare length it has, so "slack below 5%" means "shrink
    until the noodle pulls at least that hard". With spacing off (and
    collisions off) nothing pushes gates apart, every noodle reads slack,
    and every run shrinks to its floor: the rule needs spacing on. How far
    a noodle stretches under a given pull also depends on the solver
    (substeps, iterations, relaxation), so changing those moves the
    equilibrium.
  - **A shrink is refused** below the Parks floor or minL; when the run
    would have no room for the items it holds now plus **keep spare** --
    so a run full of seeds never shrinks, ticked or never ticked; and,
    **only while the tick runs**, when it would leave the run fuller than
    **max fill** (70%; 1 is off), counting the most it held over this
    window and the last, so it is not shrunk into a deadlock Parks then
    undoes.
  - **A run being spliced is left alone**, and judged again only on a
    reading taken after its splice ended (`Rewriter.busy()`,
    `settled()`): a reading mid-splice is about a noodle in transit.
  - The readout shows the spread of tensions (10th percentile, median,
    90th) and how many runs are below and above the set points, so the
    sliders can be set against what the board actually reads.

  Tests (`tests/graph3d_rewrite.test.mjs`): taut grows, slack shrinks,
  the window holds; a run being spliced, and a reading from before it
  settled, are ignored; a full run never shrinks, paused or ticking, at
  spare 0; max fill refuses only while ticking, and 1 turns it off; Parks'
  floors hold against a board that reads slack everywhere; the queue is
  random; keep spare leaves the room it says.

**How fast one noodle can change**, which is not the rewrites / s dial:
that dial is the whole board's throughput. One run changes a tile at a
time, at most once per tension reading, and only on a reading *taken after
its last splice ended* -- a reading mid-splice is about a noodle in
transit. A splice is never cut short: a run is off limits until its splice
time is up (the one exception is a Parks grow, which reopens a closing
link at once). So a run changes at most about once every

  splice time + 1 / tension reads + a frame or two (the reading's way back)

It used to be read every 0.4 s from a readback of every position, which
capped a run at about two changes a second however the other dials were
set. Now:
- **The tension is measured on the GPU** (Physics TENSION): one thread a
  run sums its links' lengths and their ramped rests, and one float a run
  comes back, encoded after the frame's physics and mapped when it is
  done. tension.js is kept as the host's reference, and the browser check
  holds the two together on every run not mid-ramp.
- **Rewriting > tension reads / s** (10 by default, up to 60, every
  frame) sets the cadence. With splice time 0 and 60 reads a second a run
  can change every few frames -- at the cost of the snap the splice exists
  to avoid.
- Readings are taken while tension rewrites or the rewrite debug colours
  are on, and not otherwise.

**Sim > tension rewrites** is the same switch as Rewriting's, beside Reset:
off, Reset for the board's own lengths, run a while, then on to watch the
noodles adapt.

**View > rewrite debug** colours each noodle by what the rewriter makes of
it from the latest reading (`Rewriter.status()`, `RW_STATUS`), rewriting
on or not: green holding (between the set points); blue slack, waiting to
shrink; orange taut, waiting to grow; purple slack but at a Parks floor;
yellow slack but held long by its tokens (keep spare, max fill, or one
past the new end); grey-violet slack at the shortest a run may be; red
taut but at its reservation; white splicing; dark grey not rewritable (or
no reading yet). The readout counts each. A test builds each state on the
two-run ring.

**Splices: a rewrite without a jolt.** Rest easing kept a noodle's *total*
rest length through a resize and eased it, but a resize is a local change,
and the solver corrects a local mismatch within a substep or two, at up to
its speed limit:
- a shrink dropped the last bead, leaving the bead before it on a
  half-tile port link about 1.5 tiles long: yanked a tile toward the port;
- a grow placed the new beads in the last half-tile gap, against rests of
  about a tile: pushed apart;
- new beads started at rest, and the drawn curve lost or gained a control
  point at once.

Now a rewrite is spliced over **splice time** (Physics, 0.4 s; 0 is
instant). Every link's rest is ramped: each bead holds, per link end,
`(target, from, t0, t1)`, eased with a smoothstep by the solver
(`restOf()`). Both ends of a link hold the same ramp, a port's link
included, so a bead and its gate agree mid-splice.
- **Grow**: the new beads split the link from the last bead to the
  destination port, on the GPU (the SPLICE kernel, since positions live
  there), moving with the bead they grew from. Each new link's starting
  rest keeps the *stretch the split link carries now* -- a link's pull is
  its stretch, so the pull on every bead and gate is unchanged at the
  moment of the splice -- and then eases to its own rest.
- **Shrink**: one tile at a time. The tick's length drops at once (the
  tokens are drawn by it), but the last bead stays live (`beginFuse()`:
  the chain's `n` is one more than its `L`) while the link into it eases
  shut, to 0.05 tiles -- never 0, since a zero-length link has no
  direction and the solver skips it. Then it merges into the bead before
  it (`endFuse()`, a SPLICE merge record): that bead takes its link to the
  port, with a rest that again keeps the link's stretch, and the average
  of the two velocities. Tokens near the head are drawn on the curve that
  skips the closing link, which is what the noodle becomes.
- **A grow arriving while a shrink is closing** reopens that link instead
  (`cancelFuse()`), and adds beads only for the rest.
- **Bending had to change for it.** The bend term pulled each bead to its
  neighbours' midpoint, which on a straight noodle with a half-closed link
  beside a whole one is a push *along* it. It now pulls to the point the
  rests divide the line at (with equal rests, the midpoint, as before).

Tests: `beginFuse` / `endFuse` / `cancelFuse` in `tests/graph3d.test.mjs`.
In the browser check, every live link's rest target on the GPU is
compared with the host's copy and the link's own rest, and the splices
are measured: the fastest bead on a quiet, cold noodle, through a spliced
shrink and grow against instant ones (splice time 0, the old snap), on
`CPU experiments` -- shrink 0.83 tiles/s against 8.26, grow 1.99 against
9.03 (from a resting 0.05-0.12). The check requires at least 3x.

**Mass and charge by size** (Physics > **size exponent**, 0 by default).
A gate's size is its activity factor times the square root of its
footprint's cells (the side of its box). Its mass is 4 per cell times
factor^p, its moment of inertia likewise, and its spacing charge size^p.
The push between two gates is the product of their charges, the same
from both ends, so momentum is still kept. At p = 0 that is exactly the
old physics (mass by footprint, every charge 1), which is why 0 is the
default: at 3, activity alone spans a charge of 12x per gate and about
140x per pair of hot gates, and spacing strength would want re-tuning.
- A gate's acceleration from a push is then the *other* gate's charge
  over a mass that scales with its own: at p > 0 big hot gates shove
  everything around them and are hard for their noodles to pull.
- The mass stays per footprint cell at any exponent (only the activity
  factor is raised to p), so the footprint law never changes; the charge
  sees the footprint through the exponent.
- Worked out in the shaders from the size factor already in each gate's
  header and one exponent in the params (`massK()`, `chargeOf()`): no new
  buffer, nothing extra written per frame.
- Checked in the browser: with every gate given its own size and the
  exponent at 3, spacing moves the centre of mass no more than the
  baseline does (0.0005 cells in 20 frames, against a baseline of
  0.0004).

**What it reads like, on `CPU experiments`** at spacing 20 (browser
check, paused): tensions spread from -1.4% (10th percentile) through 2.5%
(median) to 9.4% (90th), so the default set points of 5% and 30% shrink
about two thirds of the runs and grow almost none. With the tick paused,
30 frames of rewriting made 632 shrinks and 10 grows, 374 of the shrinks
already merged.

### Spacing: a soft repulsion between gates

Shrinking belts pull the machine together, and nothing pushed back but
contact collisions, so it settled into the densest packing they allow: a
clump. **Physics > spacing** (strength, off at 0) and **spacing range**
(tiles, 4 by default) add a soft repulsion between gates: strongest at
contact, (1 − d/R)², nothing at the cutoff R. This is the grid variant of
Fruchterman and Reingold's layout.

- **How** (first version; see "The search was rebuilt" below): a second,
  coarse hash over gates only, with cells one cutoff wide, so the 27 around
  a gate hold every gate in range. The push is
  applied as a velocity change, in a pass of its own before each
  substep's predict: each gate reads positions and writes only its own
  velocity, so there is no race. It costs three small dispatches over
  about 2,000 gates, only while it is on.
- **Momentum is conserved**: each pair feels one force, divided by each
  gate's own mass. That holds only if every pair is seen from both ends:
  - With 16 slots a bucket, a clump overflowed a cutoff-wide cell.
  - Two of the 27 cells can hash to one bucket, which was then counted
    twice.

  The centre of mass of everything drifted with the strength: 0.012 cells
  in 20 frames at 100, 0.034 at 400. Now there are 64 slots and a visited
  bucket is skipped, and it is 0.0024 and 0.0006, under the 0.003 baseline
  with spacing off.
- **The search was rebuilt for crowded boards** (BottomFeeder at a dense
  setting: busiest cell 192 gates, spacing 50 ms of a frame's GPU time
  against 0.5 ms for the whole draw). Two changes:
  - **A sorted grid** (a counting sort: count each gate's bucket, scan the
    counts into starts in one workgroup, scatter the gates into one array
    bucket by bucket) with cells **half the cutoff wide**, so the 125
    around a gate hold every gate in range. That scans about 15.6 R^3
    against the old 27 R^3, and each cell's gates are read as one run of
    `sorted` (position and charge together) rather than gathered from
    slots. Nothing caps a cell -- the fixed slots, and the readback that
    resized them (`checkSpacing()`), are gone -- and the buffers are a few
    hundred KB instead of up to 32 MB. Two of the 125 cells can hash to
    one bucket; a gate counts only in the cell it actually sits in, so that
    bucket is never counted twice and a stranger hashed into it never
    counts.
  - **Physics > spacing every** (substeps, 8 by default: once a frame).
    The force is worked out into a buffer, as an acceleration per gate,
    every that many substeps, counted across frames, and applied every
    substep (`apply`). Momentum is still conserved: each pair's force is
    the same from both ends whenever it is worked out.
  - Candidate checks per gate, per frame, gates spread evenly: old
    27 x D per substep, 8 substeps a frame; new 125 x D / 8 per working-out
    (D the gates in a range-wide cell). That is 1.7x fewer at "every 1" and
    13.8x at "every 8", before the memory-access gain. Not measured here:
    SwiftShader runs the bead physics on the CPU at about 4 s a frame on
    BottomFeeder, which swamps the spacing either way. The readout's "gpu:
    physics" line is the number to read on a real GPU.
  - The browser check compares the grid's force with a brute-force sum
    over every pair, on frozen positions, at range 12 with every gate its
    own size (size exponent 3); scripted checks agreed to a few parts in a
    million on CPU experiments at ranges 4 and 16 and on BottomFeeder at 6
    (66,468 pairs).
- **The browser check's spacing phase** measures from a *settled* state, a
  baseline window with spacing off and then one with it on. Measured
  straight after the earlier phases, the speed clamp (a safety valve that
  does not conserve momentum, and should not) swamped it at 0.41 cells,
  with or without spacing: grown chains re-laid out stack their extra
  beads near the tip. Settled, it reads 0.0003 then 0.0025. Its
  sensitivity to the old 16-slot bug is shown by the cpu5_3 measurements
  above, not by re-running the phase against that build.

The panel goes to a strength of 1,000 (was 100) and a range of 32 tiles
(was 16).

**What it does, measured on cpu5_3** with shrinking on (90 frames,
temperature 0.3):

| spacing | grow when taut | nearest gate, median | 10th percentile | radius (RMS) |
|---|---|---|---|---|
| off | off | 1.18 | 0.87 | 61.6 |
| 100 | off | 1.41 | 1.11 | 61.8 |
| 400 | off | 1.51 | 1.27 | 61.8 |
| off | on | 1.35 | 0.97 | 67.5 |
| 100 | on | 1.48 | 1.14 | 67.5 |

**It spaces gates locally and does not inflate the machine.** Belts are
hard constraints, so a soft force cannot open a gap a taut belt forbids:
the overall scale is set by belt lengths. Repulsion can only spread gates
where belts have slack, or stretch the belts against the solver. The one
thing that changes the scale is the rewriter. With **grow when taut** on,
the stretch the repulsion causes becomes beads, and the radius grows
about 10%. A **particle-mesh pressure** field (spreading density onto a
coarse grid, blurring it, pushing down its gradient) would act at every
scale. It would still be bounded by the belts in the same way, so it is
only worth building if local spacing proves not enough.

### What slice 2 left out

- Netlist input (above).
- Direct hand-offs growing into runs: a hand-off has no ring in the tick.
- The bead budget, and a reservation that can itself grow. A chain that
  needs more than double its length today stops at its reservation (the
  grow is clipped and counted as refused).
- Statistics beyond occupancy and stuck gates (a starved-and-blocked count
  per gate). Shared view settings will want those; see "Feasibility".

## Slice 3: geometry driven by tokens (stretch)

- **Tension-driven length.** Shorten the rest length while a chain is
  slack, and pop a bead when it falls below a threshold. Lengthen it when
  the chain is in tension, and add a bead above one. Capacity follows the
  bead count. This is the "annealer" form: geometry decides capacity.
- **Full runs grow** (Parks, from slice 2) rather than backing up.
- **A bead holding a token gets a larger radius**, so busy chains take up
  space.
- **Gates shrink slowly, and firing inflates them**, so active parts of the
  machine balloon.

Together these make buffering self-organise toward where traffic is. They
need the bead budget, or everything grows. Timing then depends on the
physics, which is nondeterministic on a GPU, while outputs stay
Kahn-determinate.

## Feasibility of three requests, and where they go

### Tweakpane for the controls: done

Every control is in one Tweakpane, [graph3d/panel.js](graph3d/panel.js),
with folders Board, Sim, View, Physics, Sizes and Rewriting.

**Explanations.** Tweakpane 4 has no tooltip option, so `help()` in
panel.js adds one: the text is the label's `title` (a hover tooltip on a
desktop) and a small line inside the control's row, shown only while
**explain controls** (top of the pane) is ticked -- touch screens have no
hover. Off by default, kept in localStorage apart from presets (it is
about the reader, not the look). The line goes *inside* the row, not after
it: Tweakpane inserts each new row by child index, which counted a
sibling, and every explanation ended up at the folder's end, backwards. It binds the
page's settings objects and reports actions through callbacks, so main.js
stays the one writer, the editor's split. The page copies the editor's
palette and `--tp-*` theme from `style.css` rather than loading all of it,
since the rest lays out the editor's shell. Three things worth knowing:

- **A log slider binds a proxy holding the slider *position*** and shows
  the real value through `format`. Its text box would then read a typed
  number as a position: type a temperature of 2 and the slider pins to its
  end. A capture-phase listener on the binding rewrites the typed text into
  its position before Tweakpane parses it, and remembers the real value, so
  what was typed is what is set.
- **The position step is snapped on every read**, so a log slider steps
  1e-6 of its travel. At 0.001, a five-decade slider moves in 1.15%
  steps, and a typed 500 ticks/s showed and applied as 498.
- **Every setting persists** under `gates.graph3d.v1`: the solver, the size
  targets and resize speed, the rewriting rules, the view switches, the
  tick rate, and whether the pane is open. Only keys this build knows, of
  the type it expects, are taken back.

Tests and scripts drive the page through `window.graph3d.ui` (play,
scatter, the view and settings objects), never through the panel's DOM.

### Presets: done

[graph3d/presets.js](graph3d/presets.js) (pure;
`tests/graph3d_presets.test.mjs`), the editor's audio presets' pattern. The
panel's **Presets** folder has a name, Save, the saved list, Load, Export
.json, Delete and Import .json.

- **What a preset holds**: the solver, the size targets and resize speed,
  the rewriting rules, the look (light, ports, snake tokens, editor
  colours) and the tick rate. It leaves out the readout switch and the
  board, which are about the screen and the factory.
- **Loading sets the whole record**: a key the preset lacks goes back to
  its default, so a preset always means the same thing. Cleaned like the
  settings: known keys, of the right type, finite.
- **Built-ins**, listed first and fixed (Delete disabled, their names
  refused for saving, an imported file of that name renamed):
  - Default
  - Calm
  - Hot spaghetti
  - Stiff noodles
  - Big gates
  - Snakes
  - Tighten (shrink)
- **Files** are tagged `gates-3d-preset`, so an audio preset or any other
  JSON is refused rather than read as defaults.
- **A trap it found**: showing a loaded value made each slider's change
  handler write back its *snapped* position (2.5 came back as 2.4999998,
  and a preset saved after that kept the drift). `Panel.refresh()` now
  marks itself, and the handlers ignore changes it causes.

### Shared view settings with the editor: done

[graph3d/status.js](graph3d/status.js) (pure; `tests/graph3d_status.test.mjs`)
colours every gate and every noodle by the editor's rules, from the
editor's own settings. View > **editor colours** switches it off, back to
the 3D view's own look (type colours brightening as gates fire, noodles
warming grey to amber).

- **What is shared**:
  - gate status colours (running, starved, blocked) and belt status
    colours (moving, stalled, empty), each on or off as the editor has them;
  - the six status colours and the two falsy ones, as the player picked
    them;
  - the afterglow (in ticks or by time), its sluggishness, and "stalled but
    moving: green";
  - truthiness;
  - keyboards and buttons keeping their own colour unless "keys obey
    status colours";
  - layer tints with the hue override and the solo floor (View > layers
    on).

  Not shared: what the editor does on its screen beyond colour (hiding,
  washing out inactive layers, labels).
- **Read, never written**: the editor's preferences key,
  `gates.web.pane.v1`, read at load and again on the `storage` event, so a
  change in an editor tab shows live in a 3D tab. Known keys of the right
  type only.
- **The rules are the editor's, over the fast tick's arrays.**
  - A gate's resting state reads its channel block through
    `FastSim.rowState()`, which reconstructs a folded Source's zones exactly
    as the Sim would hold them. Readiness is FIRE_ALL, FIRE_ANY, or Merge's
    select, plus a waiting button or keyboard.
  - A run's last action is main.js `runEnd()`, with `Sim.restTick()`
    redone over the ring arrays.
  - Truth bits are recorded only while truthiness is on, on the Sim too, so
    a rewrite's recompile keeps them.
- **A direct hand-off** has no belt in the editor. Here it is a noodle,
  coloured "empty" and glowing as its source gate fires.
- **Checked against the editor's rules** written over a Sim (asking its own
  `inputsReady()`, `restTick()`, fire stamps and truth bits). Two timelines
  on one board must colour every gate and run identically, every 5 ticks
  for 160 ticks, at two sub-tick times and four view settings, on three
  saves. Every resting state and stage of a glow must occur. The colour and
  view defaults are checked against panel.js's source text.
- **Mutation-tested**: Merge readiness without its control, `runEnd()`
  without the rest-time term, the afterglow hold at 1, and by-time glow
  ignoring the rate all fail it. The hold passed at first, because the
  reference imported status.js's own `heatLevel()`; it now has its own
  copy.

### The editor's panel in the 3D view

The 3D page now carries **the editor's own View and Audio folders**,
presets included, below its own pane
([graph3d/editorpanel.js](graph3d/editorpanel.js)). This is not a copy: it
mounts the editor's `Panel` (panel.js) itself, with every top-level folder
but View and Audio hidden. So it reads and writes the editor's preferences
exactly as the editor does. A change made in 3D is the editor's setting,
and the editor shows it on its next load (or at once in an open editor
tab, through the storage event).

- **What main.js does for the editor, editorpanel.js does here.**
  - The audio and view presets' actions (save, load, delete, export,
    import), over audiopresets.js and viewpresets.js.
  - A view preset's layer settings applied to the board in the 3D view.
  - A loaded board's own audio record applied over the dials, as the
    editor's `loadAudioSettings()` does.
- **The sound plays the editor's dials as that panel shows them.** The 3D
  pane's own "Sound" folder is now just the switch and a readout; its
  volume slider is gone, since the editor's Audio folder has the volume
  and every other dial. The editor's meter shows the 3D view's sound.
- **A dial that changes which runs sound** (the lengths, muting the belts,
  truthiness) reconfigures the fast tick's tap (`Audio3D.setDials()`). The
  editor's Recorder only flags that for its own Sim path.
- **Callbacks the panel calls without checking** (`onTune`, `onScale`,
  `onBake`, `onAudioSelection`, `onAudioRegion`) are about the editor's
  own screen and board, and do nothing here.
- **Known side effect:** opening or closing that pane stores the *editor's*
  pane-open state, since it is the editor's pane.
- **Checked in Chromium**, through the panel's own DOM:
  - unticking "gate status colours" reached both the 3D colours and the
    editor's storage;
  - the built-in "Pale" view preset loaded (its grey running colour);
  - the editor's volume at 0.2 reached the playing synth, with the meter
    showing the 3D view's voices.

### The light, and the tab

- **View > light angle and light height** turn the light: a bearing round
  the vertical, and a height above the horizon, in degrees. The defaults
  are the old fixed direction.
- **The 3D view opens in the editor's own tab**, not a new one.
  - Coming back has to find the same board. The editor resumes its
    exitsave or auto save on opening, but writes those only once the player
    has edited this session. So after an unedited look, a plain return
    would resume an *older* board.
  - `open3D()` therefore saves the board as `(3D view)` with its own name
    beside it, marks the editor's history entry `#from3d`, and navigates.
  - Startup reads the mark and reopens that save under the board's name.
    Both the browser's back button and **Back to the editor** (to
    `./#from3d`) land there.
  - Undo history and a running simulation do not survive the trip, since
    the page reloads.
  - Checked in Chromium against a planted older exitsave of a different
    board: both ways back return the board that was shown.
  - The 3D page stops drawing on `pagehide`: a frame submitted while the
    page tore down raised a WebGPU error as the navigation began.

### Audio: done

[graph3d/audio3d.js](graph3d/audio3d.js), loaded only when **Audio > sound**
is switched on. It is the editor's synth hearing the fast tick the 3D page
runs, wired as the editor's sim worker wires it:
- `startAudio()` makes the worklet and a Recorder.
- The Recorder picks which runs sound and sends the synth its config.
- A `ChunkTap` on `FastSim.audio` does the hearing, and its batches go to
  the synth once a frame.
- A board the fast tick cannot run keeps the Recorder on the Sim instead
  (the editor's main-thread path).

**The dials are the editor's, by its own rule**: the board's saved audio
record, else the editor's last dials, else the defaults. The 3D panel sets
only the volume, and its readout says whose dials are playing.

**Changing geometry is heard, by retuning.** A run's drone pitch follows its
length, so Parks' growth drops a run in pitch and a shrink raises it. A
rewrite sends the synth a new message, **`retune`** (audio-dsp.js), for the
runs it resized: the same voice takes the new length's pitch, gain and
envelope, its phase running on. A new config instead releases every voice
and re-attacks the whole drone at each window. Only a rewrite that moves a
run into or out of the lengths that sound (`beltMinLen`..`beltCutoff`)
changes the candidates, and that one reconfigures.

- `tests/audio.test.mjs` pins the retune: the drone measured at the old
  pitch, then at the new length's on the same voice, with gain and
  envelope equal to a fresh voice's; a retune for another configuration
  is dropped.
- Checked in Chromium (`--autoplay-policy=no-user-gesture-required`; the
  switch clicked through the panel). Playing `cpu.npz`: 697 candidate
  runs, about 15 sounding, lag 59 ms against the 60 ms dial. With Shrink
  on: 1,647 shrinks became 1,582 retunes and **no** reconfigure. The
  difference is runs past the 64-tile cutoff, which have no voice.

**Not yet:**
- **Spatial audio.** The editor weights runs by distance from a 2D box. In
  3D the listener is the camera and the runs' beads live on the GPU, so it
  wants a small reduce kernel (a gain per run) read back a few times a
  second.
- **A glide on retune.** Today the pitch steps, which is phase-continuous
  and click-free. A per-block glide in the synth's render loops would make
  a large regrow sound like a slide.
- **The editor's other audio controls** (presets, the sound selection, the
  region) are not in the 3D panel.

## Later

- The CUDA port, with OptiX for rendering (path-traced noodles).
- Temperature-gated permeability.
- Tokens held inside gates (a gate's channels, at its ports).

## Open questions

- Should a direct gate-to-gate hand-off have a geometric length at all?
  Today it has capacity 0 (only the zones) and latency 1. In slice 3, may it
  grow into a run?
- What is a "port" on a 3D gate? Kept as the 2D faces. Ports on top and
  bottom would let gates stack.
- How should hysteresis be scaled: in windows, or in ticks? Windows change
  length with the rate and frame rate, so probably ticks.
- Is collision part of the substrate's semantics, or only the look? Today
  it is only the look.

# web/ — the mobile board editor

A phone-first web interface for building and editing Gates saves (`.npz`).
The old Python app is archived in [../legacy/](../legacy/), and "the desktop"
below means it; paths such as `core/entity.py` are under `legacy/`. This is
the editor, and where the *building* UX gets designed: structure
placement, belt routing, copy/paste, move/rotate/flip, seeds and Source
values, camera, toolbelt. It also runs the simulation, as a plain port of
the desktop's **CPU** tick (see "The simulation" below). Read
[../legacy/CLAUDE.md](../legacy/CLAUDE.md) for what the game *is*; most of its engineering notes are about
the schedulers and the GPU, which do not apply here.

Current state: **the phone shell, the belt planner, machine placement,
per-instance settings, select / cut / copy / paste, layers, the simulation,
and a compiler from C-like programs to boards.** It
loads a save, pans (one finger) and zooms (pinch, or the wheel), lays belt
runs (auto-tunnelling under obstacles), places machines and raw belts, edits
a Source's emit value or a belt's seed, selects, moves, turns, deletes,
copies and pastes groups of entities, and ticks the board -- items on belts,
gates firing -- at a chosen rate.
Boards save to the browser and export as `.npz` files the desktop loads
(see "Saving" below). The planner tunnels on its own (see
"Auto-undergrounds"), and the Underground tool places one end at a time.

## Run it

```bash
bash web/build.sh && python3 -m http.server -d _site 8000
```

`build.sh` copies the app and every `.npz` in **`web/saves/`** into
`_site/`, writing `saves/index.json` for the save picker. On push to `Web`,
`.github/workflows/pages.yml` does the same and deploys to GitHub Pages.
`Default.npz` is loaded at startup if it exists. The bundled boards are
**CPU experiments** (the root's `cpu.npz`), **RAM experiments** (the root's
`quicksave.npz`), **GameOfLife_SLOW**, **List processing** and **Default**; the `.npz` files at
the repo root are not shipped -- they are the desktop's and the tests'
fixtures (`check_web_sim.py`, the web tests and the desktop's profiling
tools load them by name), so they stay where they are.

Each presentation's board is in the picker too, after the bundled saves, as
`<name> (presentation)` (`build.sh` writes `presentations/index.json`;
`loadBundled()` takes `presentations/<name>.npz`). It loads as a plain board
to edit: the board only, none of the show's views. **`test`** is one: a
large, long-running board (3.4k machines, 16.5k belts, 1.6k undergrounds)
kept as the renderer's profiling load -- see "Profiling a frame". **`BottomFeeder`**
is another, with an interaction script (camera, rate and button presses).

## Installing it, and offline

The site is a **PWA**: `manifest.webmanifest` (name, standalone display,
icons) and `sw.js`, a service worker that caches **every file of the
site** -- the app, `types.json`, Tweakpane, the icons and every bundled save
-- on first load and serves from that cache first. So once opened online,
it installs (Chrome/Android: the install prompt or menu item; iOS Safari:
Share, Add to Home Screen) and runs with no network at all.

- **`build.sh` stamps the worker**: the precache list (every file in
  `_site/`) and a version hashed from all their contents. A deploy that
  changes anything changes `sw.js`, so the browser installs the new worker,
  which caches the new set and deletes the old. It takes over at once, but
  the open page keeps the code it loaded: **an update shows on the next
  launch**, never mid-session. Served unbuilt, the worker caches nothing.
- **Local dev**: after a rebuild, the first reload installs the new worker
  and the second shows the change.
- **Browser saves live with the installed app's storage.** On iOS a
  home-screen app has its own storage, separate from Safari's, so boards
  saved in Safari do not appear in the installed app -- export and open the
  `.npz` instead.
- The icons are drawn by `tools/make_web_icons.py` (committed PNGs; rerun
  by hand to change them). The maskable one keeps its art inside the
  central circle launchers crop to.

## The phone shell

Copied from Fluoddity's **sand mode** (`aphid91/fluoddity-web`, `sand.html`
and `src/sand/sandUi.ts`), portrait "band" plan: the board, then a row of
controls, then a scrolling swatch bar. The layout tokens and darkroom colours
at the top of `style.css` are sand mode's; sizes are `N * var(--u)` at UI
scale 1.15.

- **Mode** (left): Build and Hand. It decides what the swatch bar shows.
  - **Build**: the toolbelt. Tap selects, tapping the held slot again puts it
    down, **long press** (right-click on a mouse) opens the picker for that
    slot, and the `+` swatch appends. Slots persist in localStorage.
    The default bar is Belt, Shear, Source, Swap, Merge, Route, Mac, Max,
    Label (`DEFAULT_SLOTS` in ui.js). A stored bar that is **exactly** an
    earlier default (`OLD_DEFAULTS`, compared by kind and type) was never
    arranged by the player, so it takes the new one; any change and it is
    theirs and is kept. Add the outgoing default there whenever this one
    changes.
    Tapping an existing entity **selects** it, whatever the hand holds, and
    the bar becomes the selection's: Delete, Cut, Copy, then the stamp
    history, most recent first. See "Selecting" below.
  - **Hand**: tapping the board inspects: the Status folder fills in (the
    panel is **not** opened for you -- a tap is often only to reach the
    number swatches), and a tap on bare board clears it. While Status shows a Source or
    a belt, the bar offers the number swatches (0, 1, −1, 2, 4, 8) for its
    emit value or seed; on a belt, tapping the lit number unseeds it. A
    **text box** after the swatches takes any other value, for a Source or
    a belt's seed (see "Placing machines and raw belts"); typing the seed a
    belt already has changes nothing, so it never unseeds.
    With nothing inspected the bar is a hint and a **?** button, which
    reopens the help sheet (below).
- **Help** (`#helpsheet` in index.html, `Shell.openHelp()`): a short sheet
  of what poking around will not teach -- the long presses, the Hand's
  numbers, truthiness, a line per machine. It opens by itself on the first
  visit to the editor (`helpSeen`, persisted with the shell) and **never in
  a presentation**, whose stores are frozen so it could not be marked seen.
  Closing it (Got it, or the backdrop) toasts where to find it again. The
  text is static HTML: keep it short, and keep it true when a gesture moves.
  It sits in the **middle** of the screen (`.sheet-center`), rounded all
  round, where the other sheets rise from the bottom.
- **Toasts** ([toast.js](toast.js)) sit just above the bottom menu, and
  above the rate panel while it is open, measured when each one shows; with
  neither on screen (a presentation) they keep the stylesheet's place.
- **Sim** (right): Reset (the desktop's ctrl+R: tick 0, every item gone,
  seeds back on, the factory untouched) and Play/Pause. Space toggles
  play. It **starts paused**, and loading a save pauses it again. **Long
  press Play/Pause** (right-click on a mouse) for the rate panel, just above
  the Sim section: presets of 1, 5, 30 and 240 ticks a second, and Custom,
  which opens a text box (0.1 to 1e12). It stays open until the next long
  press or its × button, and shows the tick count. The rate (30 by default)
  and the panel's open state persist with the shell's localStorage. The
  panel is **open on a first visit**, so it is found; the first time it is
  ever closed, a hint over the Sim section says "long press play/pause for
  tick controls" for a couple of seconds (`simHinted`, kept, so once).
  **With a custom rate** (not a preset), a vertical slider shows on the
  board's right edge while the panel is open: the clock runs at the custom
  rate times the slider (0..1, 1 by default -- the custom value is the
  maximum), its readout the rate that gives. **The track is logarithmic**
  (`rate.js` `sliderToScale()`/`scaleToSlider()`): its bottom is `RATE_MIN`
  and every decade up to the custom rate gets equal travel, so a huge
  ceiling still leaves fine control at a few ticks a second. Linear, a 1M
  ceiling moved 1000 tps per thousandth of the track. What is stored is
  still the scale, not the position. It hides when the panel closes
  or a preset is picked, and keeps its value (`rateScale`, persisted with
  the shell); hidden on a custom rate, it still applies. Presentations
  ignore it (their rates are their own), and a bake's playback sets the
  exact rate, putting it back to 1.
- **Edit**: Undo, Redo and Checkpoint (ctrl+Z, ctrl+shift+Z / ctrl+Y on a
  keyboard). See "Undo" below. Turning lives on the **thumb pads** in the
  board's corners, which show whenever there is something to turn: a held
  tool, a run, a ghost or a selection. Rotate CW, CCW, and flip act on what
  the hand holds: the held tool in Build (a stamp tool turns its stamp),
  the stamp being pasted, or the selection. A swatch draws its tool **at
  the orientation the next placement would have**, from the placed port
  tables in `types.json`, so turning is visible with nothing on the board.
  Flip is disabled on tools with no chirality (belts, Sink); on the
  underground it swaps which end the next tap lays, as on the desktop.

Three things worth knowing:

- **A long press swallows exactly one click**: the one the finger's own
  release produces. The first version used sand mode's 800 ms timeout, and
  that ate a genuine quick tap made right after the picker closed. Now the
  next pointerdown anywhere clears the flag.
- **A slot is plain data** (`{ kind, type?, dir, flip }`), and the kind
  strings are a compatibility surface because they live in localStorage. An
  entry naming a machine this build lacks becomes an empty slot rather than
  discarding the bar, the same rule the desktop's toolbar file follows.
- **`ui.js` and `panel.js` only request.** They report intents through
  callbacks and `main.js` applies them, so the board has one writer. That is
  the desktop's panel/orchestrator split.

The **Tweakpane** panel sits in the board's top-right corner, collapsed by
default. Top to bottom: Status, Board, View, Audio, Video, Presentation,
Assembler, Dev, Debug. It holds the saves, View toggles (seed
tint -- the green/red wash on seeded belts, ghosts included -- labels,
items, **item numbers** (on by default; off, items are just their
green/red discs), belts (placed belts and underground ends; a planned run's
ghost still draws), gates (every machine, Sources included -- for a brief
look at the belts underneath; still there and still tappable, and items
held inside a machine still draw: View > items hides those), sources
(hidden, not removed), **gate status colours** and **belt status
colours** (both on by default), a **status
colours** folder of pickers for both, and an **fps counter** -- frames and
ticks per second actually reached, over half-second windows, top-left of
the board under the sound button, plus ticks dropped per second while any
are), Dev, Debug, and
the Status folder. **The rarely changed View and Audio controls live in
Dev** -- grid lines (off by default), ports, source values, pan momentum,
stalled but moving: green and pixel max size under **Dev > View**, and
Audio's follow tick rate and at tick rate under **Dev > Audio > belts** --
in sub-folders named after where they came from (see "The Dev folder"). Tweakpane is **vendored** (`vendor/`, MIT) rather than
pulled from a CDN, which keeps the no-build, works-offline property. Status
writes the same row fields the desktop's Status window does, plus the
seed's `.z` bits, so a save edited here reads correctly there.

### Undo

[history.js](history.js) keeps **states, not edits**: each entry is a whole
`Board.snapshot()` (grid, entity table, row allocator), so restoring
cannot half-apply anything and no edit needs an inverse. It keeps
`UNDO_DEPTH` (15) steps behind the current state, one constant.

- **A snapshot is sparse.** A dense copy was about 5 MB on a 512×512 board
  (the 4 MB grid is nearly all zeros, and the entity table is kept at its
  doubled capacity), which was why the depth was 3: 16 of them is 80 MB on
  a phone. The grid is stored as the occupied cells' indices and their four
  words, and the entity table up to its last non-zero value (compared as
  bits, so a trailing `-0` survives). About 1.2 MB on `cpu.npz`, `Ram2.npz`
  and `noram.npz`, and 2-4 ms to take or restore. `Board.toNpz(snap)`
  expands one to write it. `tests/npz.test.mjs` restores one word for word
  and saves it byte for byte as the board it was taken from.
- **The checkpoint** is one more state, just before the oldest: undo from
  the oldest step restores it, and redo walks forward through the history
  again from there. It is set when a board loads and whenever Checkpoint is
  pressed (which puts a selection down first). An edit made while on the
  checkpoint starts the history afresh from it.
- **Only stable states are recorded**: nothing lifted. A selection's
  entities are off the board, so select, move, put down is **one** step,
  committed when the selection ends -- and Undo while something is lifted
  throws that change away, back to the current state. `recordStep()` runs
  every frame and commits when the board's revision moved, so everything
  one gesture does (force build clearing the way, then building) is one
  step.
- Restoring drops whatever was in progress (a run, a ghost, a selection)
  and is an edit like any other, so the simulation starts fresh.
- `tests/history.test.mjs` covers the walk, the depth, the checkpoint
  landing and the truncation after an undo.

### Gate status colours

View > **gate status colours** replaces each machine's body colour with what
it is doing in the state on screen (`gateStatus()` in main.js; glyphs,
ports and values stay, ghosts keep their own colours):

- **yellow, blocked**: an output with somewhere to go is holding a result it
  could not hand on. This wins over starved -- the machine already made
  something that cannot leave, and that downstream jam is the thing to
  chase. Dangling outputs discard their results and never block.
- **red, starved**: it does not have what **its own firing rule** needs
  (`Sim.inputsReady()`), not "an input is empty": a Merge with its control
  and the lane that control selects is not starved, nor is a Sink with any
  lane fed, and a Source (no inputs) never starves.
- **green, running**: neither.

All six status colours (these three and the belts' three below) are the
player's: View > **status colours** has a picker for each -- Tweakpane's
saturation/value square and hue strip -- and **Reset colours**. They persist
with the panel's preferences, as hex (`STATUS_COLOUR_DEFAULTS` in
panel.js); a stored key this build does not know, or a value that is not a
`#rrggbb`, is ignored.

**Belt status colours** do the same for belts, per run (segment), in
`beltStatus()`: **red** empty; **yellow** stalled -- holding items, none of
them moving and nothing pushed or popped lately; **green** moving.
**Stalled but moving: green** (Dev > View, on by default) counts the whole run: a push,
a pop, or any item still closing up. Off, only the head counts -- a run is
stalled once its head reaches the end and sits there, whatever is still
packing behind it. Underground ends take their run's colour too, and the
dots over a buried span a lighter wash of it. The seed tint still draws
under.

#### The afterglow

View > status colours > **afterglow** (ticks, 0..250, 15 by default, 0
off): a machine or run lights up the moment it acts and cools back to its
resting colour over that many ticks -- for machines from RUNNING to blocked
or starved, for runs from MOVING to stalled or empty. **Ticks, not
seconds**, so the share of the time something spends lit -- how bright a
busy board looks -- is the same at every tick rate; it **freezes while
paused**. (It was seconds at first, stored as `statusFade`; the new key is
`statusGlow`, so a stored seconds value is never read as ticks.)

**Afterglow by time** (off by default) measures the fade in **seconds**
instead (its own dial, 0..5 s, 0.5 by default; only the dial in use
shows): the same pace on screen at any tick rate, where ticks keep the
share of the time something is lit -- and so a busy board's brightness --
the same at any rate. It is still a span of **sim** time: the seconds are
turned into ticks at the current rate (`glowTicks()`), so the colour stays
a function of the state on screen, it freezes while paused, a rate change
rescales a glow already under way, and a video uses its own ticks/s. The
two-tick hold below is in ticks either way. Both keys (`statusGlowTime`,
`statusGlowS`) ride presentations' views; a view saved before them keeps
whatever the player has.

**Glow sluggishness** (-2..2, 0 by default) scales a **run's** fade by
(length / 10)^s -- the sim's length, buried tiles included, the law and
reference length Audio's sluggishness uses -- so at 1 a 20-tile run glows
twice as long as a 10-tile one, and below 0 long runs cool faster.
Machines are unaffected. One multiply per run per frame, the factor looked
up per length: `beltStatus()` measured 0.20 ms a frame on `test` with it on
and off. Both dials ride presentations' views. **Reset colours** asks
before resetting, and leaves both dials alone.

- **Activity is read back, not predicted.** The sim stamps the tick a gate
  last fired (`Sim.fired[row]`) and a run last pushed or popped
  (`seg.lastPush`, `seg.lastPop`) -- one write per event, never read by the
  tick, skipped while forecasting, cleared on every rebuild, carried by
  `clone()` and `restoreFrom()`. An item travelling down a run makes no
  event, so a run is also hot until **`Sim.restTick()`**: when its newest
  item (or its head, with the option off) comes to rest if nothing more
  happens -- the later of its entry tick plus its packed place over the
  speed, and the last pop plus spacing over speed (the anchor's way back
  to the end). That is a constant between pops, so the colour is a pure
  function of the state on screen and the time: no per-frame history, so
  a gate that fired once between two frames at 5000 tps still lights, and
  a video's copy colours as the screen does. `tests/sim.test.mjs` pins
  `restTick()` against running the run on with nothing offered or taken
  (150 random runs, speeds and spacings), and that it does not move
  without a pop; mutation-tested (drop the anchor term, an off-by-one, the
  wrong stamp, the wrong packed place: each fails).
- **Two ticks of look-back replace the old look-ahead.** Anything that
  acted in the last `AFTERGLOW_HOLD` (2) ticks is fully hot at any fade, so
  a run a gate takes from every other tick does not flicker. The status
  colours used to ask the forecast "will the head pop on the coming tick?"
  for that; they no longer read the forecast at all. A machine that is
  ready and unblocked (it fires on the coming tick) is RUNNING, as before.
- **Heat is rounded to 16 levels**, and every (state, level) colour is
  built once per colour change (`statusPalette()`), so a fading board is a
  few dozen colours and render.js's batching by colour holds.
- **Cost**: a gate's resting state is worked out once per sim version (at
  most once a frame); heat is per frame, one stamp read per machine and run.
  On `test`, both together about 0.5 ms a frame.

### Truthiness

One bit per gate and per run, saying which side of zero the thing it just
did was, for the afterglow's colours and the audio. **Recorded only while
something reads it** -- View > **truthiness colours** or Audio >
**truthiness** (`Sim.truthOn`, set by `paint()` each frame) -- and off,
nothing is written: one boolean test per fire and per push, measured as no
change to the tick on `cpu.npz` and `test`. So turning it on starts from
stale bits: 1 (truthy, today's colours) until each gate fires and each run
pushes again.

- **A gate's bit** (`Sim.truth[row]`, written by `fire()`) is 1 iff the
  value `truthSource()` names is > 0 (NaN is not). That is read from the
  machine's own exported data, not a table: a select rule (Merge) or a
  conditional op (Swap's `OP_SEL`, Route's `OP_GATED`) gives the
  **control** input; otherwise the first output that is not a plain copy
  (`OP_IN`, the pass-throughs) -- Shear's sum, Mac's accumulator, Max,
  Floor, 1/a, a Source's emitted value; a machine with no outputs (Pixel)
  is always truthy.
- **A run's bit** (`seg.truth`) is its newest item's sign, set on a push
  (seeds included) and never on a pop.
- Both ride the worker's deltas while on (`runTruth`, `rowTruth`), and
  clones, bakes and `restoreFrom()`. A forecast writes neither.
- **Colours**: a falsy fire or push glows from View > status colours'
  **gate running (falsy)** / **belt moving (falsy)** (blue by default)
  instead of the running / moving colour, cooling to the same resting
  colours. Read per row only when the switch is on.
- **Audio**: see "Truthiness in the audio" under Audio.

`tests/truth.test.mjs`: what each machine reads; nothing written while off
and the tick unchanged while on; every fire's bit against the forecast's
values and every run's against its newest item on `cpu.npz`; the worker's
mirror and the recorder's falsy fires and flips against a main-thread
reference; truthy plus falsy fires is every fire; the synth's falsy clicks,
transposition and crossfade time; and the block renderer against the
per-tick reference. Mutation-tested: dropping the delta's run bits, or the
synth applying no flips, each fails it.

### Pan momentum

A one-finger pan released while moving keeps gliding, slowing exponentially
(`camera.js`: time constant 325 ms, about iOS's own feel). The release
velocity is measured over the pan's last 90 ms, so a finger that stopped
before lifting does not fling; any touch catches the glide. Dev > View > **pan
momentum** turns it off.

### Labels

The desktop's text-box annotations, read from and written back to the
save's `annotations` blob in the desktop's own record
(`{ kind: "text", colour, size, text, rect: [x, y, w, h] }`, world cells,
top-left anchor), so labels made on either side show on the other.
[notes.js](notes.js) is the model; the desktop's freehand strokes are kept
and written back untouched, not drawn.

- **The Label tool** (in the slot picker) takes every tap: on a label it
  opens the editor, anywhere else -- over machines too, labelling them is
  the point -- it makes a new label there, a **default-sized** box with its
  top-left at the tap, and opens the editor. With the tool held every label
  wears a **grip** at its bottom-right corner: a drag from the grip
  resizes (top-left fixed; the grip is sized and hit in screen pixels, and
  is checked before the body so a corner grab never moves the box), a drag
  from anywhere else on the box moves it, and a drag off any label pans. In the **Hand**, a tap on a
  label edits it before the entity under it is inspected: labels draw over
  the board, so they win, as on the desktop.
- **The editor** is a sheet: the text (any length, newlines kept), size
  S / M / L (the desktop's 0.5 / 0.9 / 1.6 cells) and the desktop's six
  colours, live on the board behind it. New labels start at the last size
  and colour picked. A label left empty when the editor closes is removed.
- **The player sizes the box**; the text wraps to its width and is clipped
  to it, as the desktop draws it, so a label reads the same on both.
  (`fitRect()` in notes.js fits a box to its text and is not used today.)
- Drawn like the desktop's: a faint box in the label's colour, the text
  wrapped and clipped to it, zooming with the board; below
  Dev > text fades > "label text from" (6 px of text) only the box. View > **labels** hides them, and hidden labels take no taps.
- **One undo step per edit**: a label's own revision (`board.notesRev`) is
  part of the history's key, so moving or editing one is undoable without
  restarting the simulation, and a drag or an open editor is held back as
  a change in progress until it ends (otherwise every frame of a drag was
  a step).
- **Labels join a selection** (see "Selecting"): a box picks up every
  label it touches, and they move, turn, delete, cut, copy and paste with
  the rest, and bake into stamp slots.

### Layers

AutoCAD-LT-style layers: named groups that **partition** the entities, all
on the one shared grid. [layers.js](layers.js) is the model (pure, tested in
`tests/layers.test.mjs`), [layerpanel.js](layerpanel.js) the panel, and
main.js's "layers" section applies them. View > **layers** turns them on
and shows the panel (top left, under the sound button); while it is off,
layers change nothing -- everything draws and can be touched -- but new
entities still go on the current layer. View > **layers menu** (on by
default) hides **only the panel**: the tints, labels, hiding and locking
stay, for a clean screen over a layered board. The panel shows only with
both ticked.

- **The tag is in the entity row, slot `F_LAYER` (27)**: the last slot
  spare at the desktop's stride (24..25 a belt's seed, 26 the desktop's
  sleep flag). Not exported in `types.json` (the desktop is not changed for
  this), so `Board` checks at load that nothing else claims it. In the row
  it rides snapshots, undo and saves for free, and a zeroed row -- anything
  placed by the desktop or an old save -- is on 0, **Background**.
- **The table** (names, colours, flags, sliders, current) is a JSON string
  under the save's `layers` key, like `annotations`; the desktop ignores it.
  Malformed entries are repaired, not refused. Ids are handles, never
  reused. A row naming an id the table lacks gets a "Layer n" entry rather
  than being folded into Background.
- **Current** is always visible and active; making a layer current turns
  both on. **Hidden implies inactive** (the stored `active` survives, so
  showing a layer again restores it). Background cannot be renamed or
  deleted and takes no tint or label.
- **Inactive means untouchable**: every cell lookup an interaction makes
  goes through `pickAt()` -- tap-select, box, long press (the run is traced
  whole and only its active cells lift; a hold on a locked belt arms a box),
  vectored selection's match, a run starting on a belt, force build (which
  never deletes a locked entity). The Hand inspects through `seeAt()`:
  hidden entities are not there, inactive ones inspect **read only** (no
  number swatches; Status edits are refused). Hidden entities still occupy
  their cells and still simulate.
- **Which layer a new entity gets**: a builder tool (belts, machines, raw
  belts, a baked stamp, the planner's undergrounds) places on the current
  layer (`Board.tagLayer`). A selection keeps each entity's layer through
  lift, move, turn and put-down (`capture()` records it, `placeEntries()`
  honours `entry.layer`). A **cut**'s first placement is a move and keeps
  them by id (`place.keepLayers`). **Every other paste keeps them too, by
  name**: Copy and Cut record each entry's layer as `layerRef`
  (`tagLayers()`: `{ name, colour }`, `null` for Background), and a paste
  resolves it against the board's table (`resolveLayers()`) -- a name the
  save already has merges into that layer (case and end spaces ignored,
  and **its own colour wins**); a name it lacks becomes a new layer with
  the stamp's name and colour. So a stamp copied in one save and pasted in
  another brings its layers. An entity that does not fit makes no layer.
  A stamp from before this has no `layerRef` and goes on the current
  layer, as copies used to. A paste landing on hidden or inactive layers
  says so in a toast (only while View > layers is on). New layers are part
  of the paste's undo step. **Adopt**
  rewrites the lifted entries' layer; it lands when the selection goes
  down, and a Copy after it records the adopted layer.
- **Undo**: `board.layersRev` is part of the history key, bumped for
  membership, names and colours (deleting a layer retags its rows to
  Background without a derive, so none of this restarts the simulation).
  Visibility, current and the sliders are view: not steps, and a restore
  keeps the view as it stands.
- **Drawing** (`layerView()` in main.js) is rebuilt only when the board, the
  table or its view changes: the visible lists (only while something is
  hidden), a hidden-cell mask that culls items (one byte read per item),
  each layer's member count and centre of mass, and the tints. A tint
  blends the layer's colour over what the entity would otherwise wear --
  its own colour **or a status colour** -- by the layer's own amount, so at
  1 the layer wins and below it both read. Lifted selections and ghosts are
  not tinted.

  **The tint must cost a lookup per drawn entity, nothing more.** It used
  to build a `"layer|css|status"` key string per belt per frame, and rebuild
  the machines' whole tinted map every frame while playing (the status map
  is a new object each frame, so its cache never hit), handing every
  machine a *fresh* rgb array -- which also defeated render.js's `cssOf()`
  memo, keyed by identity, so each machine's css string was re-formatted
  every frame. On `test` with 36 layers, whole board, playing: belts'
  `group` 0.96 → 3.37 ms and `bodies` 1.04 → 2.32 ms with the tint on.
  Now the blends are memoised per layer on what the caller already holds
  (a belt's css string, the palette's own rgb array -- so a machine gets
  the same array back every frame), `gateTint()` is a lazy `get(row)`
  asked only about the culled machines, and belt cells read their layer
  from a per-cell array built once per view: `group` 1.7, `bodies` 1.2.
  Checked pixel-identical to the old code (plain, hue override with the
  solo floor, and tints with status colours off).
- **View > layer status** (its own folder) holds five dials, all View keys
  (`LAYER_STATUS_DEFAULTS` in panel.js), so they ride presets and
  presentations:
  - **layer override**: a *status* colour takes the hue of its layer's
    colour and keeps its own saturation and value (`hueLock()` in
    layers.js), so the status pickers still set those two; their hue is
    simply unused while it is on. The layer's **tint** is then how far: 0
    the plain status colours, 1 fully hue-locked. Anything without a
    status colour (status colours off, keyboards and buttons) still tints
    toward the layer's colour as before. Background has no colour and is
    untouched; a grey, black or white layer colour gives saturation 0, so
    that layer's states read as greys rather than red. Belts go per cell
    through the same blend cache, so nothing is per run here.
  - **label status fade (s)**, 0 off: a layer label is lit while anything
    on its layer acts and fades over that many seconds after the last of it
    stops. "Acts" is exactly the afterglow's measure: a machine in the
    RUNNING state (so a layer with an un-backed-up Source is always lit),
    the tick it last fired, or a run's `runEnd()` -- push, pop, an item
    closing up, per "stalled but moving: green". Sim seconds at the current
    rate, so it freezes while paused. A run counts for its **first cell's
    layer** (`segLayers()`): the player's side of the bargain is that a run
    is all on one layer. `layerActivity()` is once per sim version;
    `fadeLevel()` (layers.js, tested) is the two-tick hold then linear.
  - **fade to belt colours**: the label's text goes from belt moving to
    belt empty, both hue-locked to the layer, instead of fading out; fully
    opaque.
  - **label min visibility**: the least a fading label shows (lerped, so 0
    is invisible). A label below 2% is not drawn and so cannot be tapped.
  - **label box opacity**: the black box behind every layer label (0.82
    was the fixed value before).
  - **min brightness on solo**, 0 off: while **any** layer is inactive
    (an isolate, or stars turned off by hand; hidden counts), a status
    colour on an **active** layer has its value lifted to at least this
    (`liftValue()`, hue and saturation kept), override or not -- so the
    idle parts of what is soloed still stand out from the washed-out
    rest. Status colours only: a machine's own colour is left alone.
    Applied after the tint. Checked in Chromium with dark starved/blocked
    pickers and the board isolated on one layer: 0 left them dark, 0.6
    lifted them. **In a presentation it follows the tap's solo alone**
    (see "Presentation mode"): off with nothing soloed, whatever the view
    leaves inactive or hidden, and on the soloed layer only while one is.
- **The colour swatch opens Tweakpane's picker** (`openPicker()` in
  layerpanel.js; the native `<input type=color>` neither showed the colour
  on Android nor took a typed one): a box beside the panel with the
  saturation/value square, hue strip and hex box, starting at the layer's
  colour. A pick is reported when it ends (`ev.last`: a drag let go, the
  hex box entered), so a drag is one undo step. Done, Esc, a tap outside,
  hiding the panel or the layer going away close it; an undo moves it to
  the restored colour unless a drag is under way. Checked in Chromium as a
  Pixel 7: opens at the layer's colour, `#123456` typed lands on the swatch.
- **The tint slider sets every active layer** (not Background); each layer
  keeps its value after. It shows the current layer's value (with
  Background current, the first active layer's).
- **The label slider sets the current layer only**, and is disabled with
  Background current, which never has a label. The label is the layer's
  name at its centre of mass, its height in world cells (zooming like the
  board's own labels, 0 to 18, 0 off), in its colour over a black box, drawn
  **last of all** -- over the Source values too. **The slider is curved**
  (`labelFromSlider()` / `labelToSlider()` in layers.js): its position p
  gives 18·p², so the small sizes, where a step is a large relative change,
  take most of the travel (half way is 4.5, a third about 2); the value
  rounds to 0.05 below 2, 0.1 below 6 and 0.5 above. Background is counted in
  `layerStats()` but never given a centre of mass.
- **A long name wraps** (`wrapLabel()`): into about `sqrt(width / (4 ×
  line height))` lines, so the block comes out roughly four times as wide
  as tall, then the narrowest width that keeps that many lines, so they are
  even rather than one long line and a tail. Words are never split, and
  short names stay one line. Wrapping is the same at every size, so the
  renderer measures once at 100 px and caches the lines per name.
  **`//` forces the breaks** (`LABEL_BREAK`; a single slash is ordinary
  text, so `in/out` survives): the lines are used exactly as typed, each
  trimmed and empty ones dropped, with no automatic wrapping on top. The
  panel and the Hand chip show the name as typed, `//` and all.
- **Long press a layer's name to isolate it**: it becomes current and every
  other layer, Background included, inactive. Long press it again while it
  is the only active layer and every **visible** layer is active again (a
  hidden one keeps its own flag). View, not an undo step. Right-click on a
  mouse; the hold swallows the click its release makes.
  **On touch the hold is the panel's own timer, never the browser's
  contextmenu** (`wirePress()`). Android Chrome fires one for the same long
  press, with its haptic, a moment after the timer -- and the isolate has
  by then rebuilt every row, so it lands on a *new* button that never saw
  the press, and a per-button "already held" flag let it hold again: the
  isolate undone a frame later, unless the finger lifted in the gap. So the
  pointer kind and the swallowed click live on the panel, not the button.
  Reproduced in Chromium as a Pixel 7 (a CDP touch hold, then a touch
  contextmenu at whatever is under the finger 100 and 300 ms later):
  undone before, kept after; a right-click still isolates.
- **Double tap a layer's name to select all of it**: the first tap makes it
  current as usual, the second (within 350 ms) lifts every entity on it
  into the selection -- adding, as selecting always does. Selecting is a
  state of Build, so the shell switches there, dropping a run, placement or
  paste in progress. The timing is kept on the panel (`lastTap`), not the
  button: the first tap makes the layer current, which rebuilds its row, so
  the second tap lands on a new element. Background's 5,145 entities on
  `cpu.npz` lift in about 16 ms.
- **Inactive layers are washed out**: their cells get a `saturation`
  composite with grey (colour drained) and then a dark wash, in one batched
  pass after the items, so body, glyph, ports and items all fade; Source
  values and item numbers over them, drawn later in screen space, fade to
  30%. Not in video frames: what can be touched is an editing matter, like
  the selection.
- **The toggles**: an eye for visible, a **star** for active -- filled and
  amber when active, a dim outline when not -- since fill against outline
  reads at a glance where an open lock against a closed one did not. The
  current layer's pair show on (and cannot be turned off); a hidden
  layer's star is faint and disabled.
- **Mute** (a speaker, crossed out and red when muted), a third toggle,
  shown only while Audio > **layer muting** is on. A muted layer's
  entities are not eligible to sound -- exactly as if a sound selection
  left them out (see "Set audio selection" under Audio). It ignores View >
  layers and the layer's own eye and star, and is allowed on the current
  layer, since it never stops an edit. Saved with the table (`muted`),
  never an undo step.
- **The Hand's bar** shows the inspected entity's layer -- its colour box
  and name (shortened to about 110 px) -- with a small icon-only **Make
  current** button under them, unless it already is current. No "Layer"
  word: the colour box says what it is.
- **Long press the word "Label"** (beside its slider) to switch every
  layer label off or on (`showLabels` on the table, saved with it). Off,
  the word is struck through and the slider dimmed and disabled; each
  layer keeps its own size, so on again brings them all back as they were.
  View, not an undo step, like visibility.
- **In the Hand, a tap on a layer label picks it up** (a dashed outline) and
  a drag from it moves it: an offset in cells from the layer's centre of
  mass (`labelDx`/`labelDy`, saved with the table), so the label keeps its
  place relative to the layer as members come and go. A drag follows the
  finger's motion, never pans, and is one undo step when it ends. Layer
  labels draw over everything, so they win a tap before notes and
  entities; with one picked up, any other tap only puts it down. Leaving
  the Hand, switching labels off or turning View > layers off also puts it
  down. Hit-tested against the boxes the last render drew
  (`labelHits`, filled by `drawLayerLabels()`), since only drawing knows a
  label's measured size; the topmost wins.
- **The grip** in the panel's bottom-right corner resizes it: across sets
  the width (the name column takes it all, so names show more or less;
  the count, eye and star keep their size, and Rename / Delete / Adopt and
  the sliders stretch, their labels ellipsizing when narrow), down sets
  how tall the list may grow before it scrolls. It follows the finger's
  motion from the press, the list from its **real** height rather than its
  limit (so on a short list dragging up shrinks it at once). At least 180
  px wide and one row tall, clamped to the board; kept in localStorage
  (`gates.web.layers.size.v1`), not in the save, since it is about the
  screen rather than the board. The grip captures the pointer, so a drag
  from it never pans the board.
- The panel redraws only when its model changes, and never under a finger:
  the sliders are built once, and a colour is reported on `change` (the
  picker closing), since rebuilding a row mid-pick would close the picker.

### The Dev folder

Every number tuned by eye, and one behaviour switch, as dials in the
panel's **Dev** folder ([tune.js](tune.js)): belt width, chevron size,
overlay width and edge, port size and edge, glyph size and weight, the
Source value's size, grid opacity, ghost opacity, and the tap margin round
a ghost or a run's tip. Scales multiply the shipped value, so 1 is always
"as shipped", and **Reset dials** puts them all back. They persist with the
panel's preferences; a stored key this build does not know is ignored.

**It also holds controls moved out of other folders because they are
rarely changed**, under sub-folders named for where they came from, so
their grouping reads the same: **Dev > View** (grid lines, ports, source
values, pan momentum, stalled but moving: green, pixel max size) and **Dev
> Audio > belts** (follow tick rate, at tick rate). Only where they show
moved: they are still View and Audio settings, under the same keys, so
presets, presentation views, saves and Reset audio dials treat them as
before, and Reset dials leaves them alone. Moving another one is a
line in panel.js (`DEV_VIEW` / `DEV_AUDIO`); its sub-folder is made from
the group it was in. The Dev folder sits just above Debug.

Below a divider, two sub-folders of **zoom thresholds**: the zoom (CSS px
per cell) below which belts turn to solid squares (0 by default: never), and from which the grid,
glyphs and Source values, ports, port edges and belt chevrons draw, and
from which items are ringed discs rather than plain squares (6); and the
**text fades**, in px of text height (what legibility depends on) -- item
numbers fading in between two values, and a label's text appearing from
one. `render.js`'s `LOD` reads them live through getters.

**View > simple view** is exactly override zoom 1, and wins over the Dev
dial while ticked (unticked, the dial applies as usual). It is in View, so
it rides presets and presentation views.

**Keyboards and buttons are exempt** from the look of the rest, because
they are what the player talks to and must stay readable while the rest is
tuned for a cleaner look:

- **No status colours.** `gateStateOf()` leaves them out (`INTERACTIVE`),
  so gate status colours and truthiness colours never reach them; their
  own beige stays, and a **layer tint still applies** over it.
  **Dev > View > keys obey status colours** (off by default; a View key,
  `keysStatus`, so it rides presets and presentation views) puts them back
  in: the cap takes the status colour like any machine, and a button's
  legend and glyph switch from dark ink to the light ink every other
  machine wears (`keyInk` in render.js), since dark ink on a red or green
  cap does not read. The reason it exists: the pale beige is far above
  the bloom's cutoff, so with bloom on the keys glowed.
- **They draw on top, and never bloom** (Dev > **keys on top**, on by
  default). render.js splits them out of the board pass (`keyStructs`)
  and draws them **after** the bloom takes its picture (`onWorld`), so the
  pale caps add no glow, and over the items and the layer washout -- what
  the player talks to sits on top. Costs nothing: the same drawing, moved.
  Consequences: an item entering a button's input disappears under the cap
  rather than at its edge; a neighbour's glow can still spill onto a cap
  and is then covered by it; an inactive layer's key is washed out again
  after it is drawn (the board pass's washout is under it); and with
  motion blur the keys are drawn in the overlay pass, sharp, like the
  ghosts. Off, they draw with the other machines as before.
- **Their glyphs and values draw at every zoom** (`keyFree()` in
  render.js): the zoom thresholds, override zoom and simple view do not
  apply, and neither does View > source values. Only their glyph and
  value: their ports still follow the thresholds. **Dev > keys follow
  zoom** (off by default) puts them back under the thresholds with
  everything else.

**Override zoom** (first in the zoom thresholds; 0 is off): above 0, the
thresholds decide as if the zoom were that value, whatever the real zoom
-- for a far-out view with full detail, or a close one without. The real
zoom also sets sizes, so it is not swapped out; each threshold is rescaled
instead (`t * z / override`, against the zoom of the render in progress),
which gives exactly the same yes or no. It applies to video frames too.

**Force build** makes the builder tools win: a blocked machine, raw belt
or **stamp** deletes whatever is in its way and is placed, and a belt run
deletes what occupies its **blocked** cells (not the ones it tunnels under,
which it never wanted) and is built in full. Whole entities go -- one cell
of a machine takes the machine -- through the same erase as everywhere
else; an inactive layer's entities are never deleted, and what they block
simply does not go down. It applies to **every copy** the vector makes,
not just the original.

It is one feature reached two ways, both reading `forceOn` in main.js:

- **Block / Force** on the bar, while placing (Cancel, Left, Right, Force)
  and while planning a run (Cancel, Route, Force, Build). It **starts at
  Block every time the bar appears** and lasts only while it is up. Block
  is the old behaviour: a machine or raw belt needs every cell free, a
  stamp places what fits, a run builds around what blocks it.
- **Dev > force build**, persisted. While it is on the bar starts at Force
  instead, and turning it sets the bar's toggle at once.

**Everything in the way is cleared before anything is built** --
`placeOnce()` and `commitRun()` collect the blocked cells of the original
and every copy against the board as it stands, clear them in one go, then
build in order. Clearing per placement would let a copy delete one laid a
moment before. For the same reason the copies are laid (`placements()`,
`busFor()`) with "occupied by something clearable" counted as free but an
earlier copy's claim still counted as taken, so copies never overlap each
other. Under Force the blocked cells of a ghost tint **orange**
(`COL.forced`, `ghost.force`) rather than red: they will be cleared, not
refused.

## The belt planner

[planner.js](planner.js) is the geometry, as pure functions over a
`free(x, y)` predicate; `main.js` owns the gesture and the run state.

The gesture, with the Belt tool held:

| input | idle | planning |
|---|---|---|
| tap | start a run on that cell, **including a placed belt** (see below) | **on the tip** (or within 20 px): turn it, cycling straight, right, left -- or, on a one-cell run started on a belt, select that belt |
| | | **anywhere else**: **build** the run exactly as shown |
| one-finger drag | pan | move the run's **tip** |
| two fingers | pan / zoom | pan / zoom, always |
| rotate CW / CCW | turn the swatch | turn the **tip** |
| flip | -- | nothing |
| the bar | swatches | Cancel / Route / Build |

Four rules, each chosen over an obvious alternative:

- **A drag only ever moves the tip.** The first version moved whichever end
  was nearer the finger (the tip winning ties, so tap-then-drag always
  pulled the tip off the start). In practice that read as confusing and
  bought nothing, since Cancel and a fresh tap move the start just as well.
- **A dragged tip follows the finger's motion, not its position.** It never
  jumps under the thumb, so you can drag from below the tip and keep it in
  view. The cost is that an end cannot be teleported: pan with two fingers
  and drag again.
- **The tip is a turn, not a facing**: straight, left or right off the
  run's travel direction, never back into it (the desktop's `_exit_turn`
  rule). The buttons walk that ring, skipping "backwards". It is stored
  relative, but **resets to straight whenever the tip moves to a new cell**.
  A one-cell run has no travel direction, so there the buttons cycle all
  four facings, starting from the swatch's own rotation.
- **The second tap builds what is shown**, rather than moving the tip to
  where the finger landed. Tapping is a confirmation, not an aim.
- **A run may start on a placed belt, and turns it.** With the planner
  held, a tap on a belt (not an underground end, not a machine) starts a
  run there instead of selecting it, and Build turns that belt to the run's
  first step. So successive runs chain: stop one short, start the next on
  its last belt, and that belt is re-aimed -- no need to aim a run's tip
  before confirming. The turn is **in place** (`Board.turnBelt()`, the
  desktop's empty-hand R): the row and its seed survive. The start cell
  counts as free to the planner, and while planning the belt draws only as
  the ghost, at its new facing. A one-cell run starts at the belt's own
  facing, so Build with nothing turned changes nothing, and the tip buttons
  re-aim the belt. If the planner tunnels from the very first cell (an
  obstacle right after it), the belt is replaced by the entrance, seed and
  all. The **tip** is unchanged: it still cannot land on anything. A long
  press still selects the belt's run.
- **Tapping a one-cell run started on a belt selects that belt** instead of
  turning the tip: the run is cancelled and the belt lifted, since a tap on
  a belt you just tapped means the belt. The rotate buttons and thumb pads
  still re-aim it, and a tap elsewhere still builds, so a one-cell re-aim
  is still there -- just not by tapping the tip.
- **The route switches itself when only the other one gets through.**
  `chooseRoute()` plans the player's elbow first; if it leaves a cell
  blocked and the other elbow does not, the other is used. A tunnel counts
  as getting through, and **a blocked last cell is not counted**: dragging
  the tip up onto the machine the run feeds is the common case, and it
  must not swing the route. When both get through, or neither does, the
  player's route stands. It is decided per plan and never stored: the
  Route button names the route in use, **dimmed** when it was forced, and a
  press still flips the stored preference, which shows again as soon as
  both routes work.

**Thumb pads.** While anything is planned (a run, a placement, a paste), a
tool is held, or a selection is held, the Turn buttons appear in both bottom corners of the board -- rotate
left and right, flip above them -- so the thumb steering the ghost need not
travel to the Turn row. On a belt run, flip toggles the route. Added in its
own commit as an experiment.

A second finger mid-drag ends the drag where it is and becomes a pinch. If
it then drops back to one finger, that finger does nothing (`dead` in
`camera.js`), rather than resuming a drag from wherever it happens to be.

The route (H-first or V-first) is stored on the tool slot, so it persists
like the desktop builder's mode. `planner.js` still knows the staircase
line, which the desktop offers, but the phone's Route button does not: it
was dropped as not worth a button. A slot saved while it existed reads as
H-first.

### Vectors

[vector.js](vector.js) is the core, pure: offsets, the vector's turns, a
**claims** overlay and the chain follow for vectored selection. With the
vector on, whatever is built repeats at `k * v` for `k = 0 .. count-1`.

**The picker.** Tap **Build while already in Build**: the hammer gets an
arrow across it and the bar becomes Cancel / Reset / Less / More (× count).
The thumb pads turn the vector instead of the tool -- rotate a quarter, flip
negates x -- and gain a − / + row. The first drag after opening sets the
**anchor** where it starts (highlighted, with every copy's cell outlined
along the vector); each drag moves the offset by the finger's motion, so
the offset never jumps under the thumb. Tapping Build again, or tapping the
board, confirms: the picker closes and Build stays **tinted** (vectored
building is on). Cancel closes it and turns vectored building off. The
vector starts at (0, 0), which makes no copies; count starts at 2 and
doubles up to 256 (`VEC_MAX`). Not persisted.

**Copies are laid in sequence** (`layCopies`): copy `k` sees copies
`0..k-1` as occupied, through the claims overlay over the board's own
`isFree`, so they never land on each other. The original is always kept
(red where blocked, as without a vector); a later copy is kept only if it
fits **whole** -- a stamp copy that would only partly fit is dropped, not
half-shown. Everything a placement shows reads the tool, so turning the
tool re-lays the copies at once (a 2-wide Shear on a (1, 0) vector of 8
ghosts as 4; turned 1×2, all 8). A tap on any copy places them all, in
order, each re-checked against the board as the ones before it left it,
with **one** re-derive for the lot; Force clears the way for the original
and every copy (see "Force build").

**Belt runs.** A run begun with the vector on remembers it (`run.v0`):
copy `k` starts at `start + k * v0` and ends at `end + k * v` with `v` the
vector **now**. So a run's copies are a bus whose starts stay put while
re-picking the vector mid-run swings their ends -- a bus laid east, its
vector turned to point down its own column, fans out as nested corners;
turned the other way it twists, and the copies that cannot get through
drop out. (A run begun without a vector takes the current one for its
starts too.) Copies are planned in sequence over the claims of the ones
before -- belts and underground ends; buried tiles stay free, so a copy may
tunnel under an earlier one -- and a copy that does not get through
(`routeWorks`, the blocked last cell excused) is dropped; copy 0 always
shows, ringed, red where blocked. A copy starting on a placed belt turns it.

**One route for the whole bus, chosen for the bus**: the player's, unless
the other gets strictly more copies through. Choosing for copy 0 alone was
the first version and it was wrong in the common case: a bus whose starts
sit in one row can never go along that row first, since every copy's start
is on copy 0's first leg -- copy 0's route doomed all the others. The bus is
cached on the board revision, the run and the vector, since it is two full
plannings of up to 256 runs.

**Vectored selection** is separate from vectored building: the selection
bar's **Vector** swatch opens the same picker in its "select" form, with
its own offset (`vec.sv`, so it never disturbs the building vector). The
anchor is a cell of the first selected entity, the offset starts on it,
and the bar is Cancel / Reset / Confirm (no count: this vector runs until
the pattern breaks). On Confirm -- or a tap on the board -- the selection
as it now sits is the **pattern**, and `followChain()` steps along `v`:
if the board holds the whole pattern again at `k * v` (`matchRow()`: same
type, origin, facing, flip and underground role; a Source's value, a seed
and pairing **ignored**, or indexing Sources that hold different numbers
would stop at the first), those entities are added; the first `k` where
any is missing ends it. They are added chain step by chain step, the
pattern's own order within a step -- a selection order, which indexing
uses.

### Indexing

Giving a set of Sources, buttons and belts a number each, then a value from
a table by that number -- a Source's or a button's value, a belt's seed. One-shot: the order is
not stored once applied. [indexer.js](indexer.js) is the pure part (orders,
tables, the file parser, `a*x+b`), tested in `tests/indexer.test.mjs`.

- **Index** on the selection bar starts it. The bar becomes Done / Tap order
  / Position / Values…, and every selected Source and belt wears its number
  (a badge in screen space). Selecting carries on as normal: in **tap
  order**, tapping one off and on again sends it to the end, which is how
  the order is fixed up; vectored selection adds a chain in step order.
  **Position** is left to right along each row, rows from the bottom up.
  Other selected entities are not numbered and keep their settings.
- **Values…** opens a sheet: the table -- **Random** (a shuffle of
  0..n-1, from a seed so the preview is what Apply writes; Re-roll), 
  **Ascending** (0, 1, 2…), **Doubling** (1, 2, 4…, clamped at 2²⁴),
  **Alternating** (0, 1, 0, 1…),
  **Hack…** (below), or **File…** (numbers separated by commas or whitespace, repeated to fill
  the index; `D` is the default: 0 for a Source, 1 for a button, no seed
  for a belt; any other token rejects the file with its line) -- then **a** and **b**
  (1 and 0), so the value is `a*x + b`, float32, clamped; a default stays a
  default. A live preview lists the first dozen; **Apply to n** writes the
  values into the lifted entries and puts the selection down: one edit,
  one undo step.
- **File… remembers the last 8 files** (`RECENT_FILES`; localStorage
  `gates.web.indexFiles.v1`, the parsed values, cleaned on read). With
  none, File… opens the browser's picker as before; with some, it takes
  the most recent and shows a drop-down of them, newest first, ending in
  **Browse…** for the picker. Loading or picking one moves it to the front;
  a file loaded again under the same name replaces its old entry.
- **Buttons** index like Sources: the value goes in their value, and the
  sheet's **ASCII** box (named for what is indexed: Sources, buttons or
  both) covers them too. A **mode** button beside it sets every indexed
  button's mode at once, cycling Event, Hold, Toggle; it starts at their
  shared mode, or **Mixed** (each keeps its own) until tapped. A **Wait**
  box under it does the same for their wait flag (indeterminate while
  mixed). Both fresh on each opening, like the ASCII box.
- **Position has three switches** on the bar while it is the order:
  **Transpose** (up each column, columns left to right), **Reverse X**
  and **Reverse Y**. Together they reach all eight ways a rectangle can be
  read, so a block placed rotated or mirrored is still numbered in its own
  reading order. Session-only (`shell.state.indexOrder`).
- **Hack…** is the sixth table: a program saved in the Assembler (below),
  assembled on the spot. Its words fill from #0 and the rest get 0; a
  program longer than the index is cut short, said in the preview and in a
  toast on Apply. a and b do not apply (they are disabled): the values are
  machine code, written as **unsigned** integers (a C-instruction is
  57344 or more). A program with errors is refused in the preview.
- **ASCII** (a checkbox beside the program, Hack… only) streams the
  program's **text** instead of its machine code: one character code per
  entry from #0 (`asciiCodes()` in hack.js: the file exactly as written,
  comments and `#define`s included, a CRLF or lone CR read as one `\n`,
  characters past ASCII as their code point), and every entry past the end
  is **-1**, end of stream (`END_OF_STREAM`; `tableValues()`'s `pad`).
  Assembly errors do not matter here, so any saved text works. The sheet
  shows the character count beside the box, and the preview how many to
  index for the whole file **plus its -1** (count + 1) and shows each
  code's character; a stream that is cut, or ends with no room for the
  -1, says so in a toast on Apply. The Assembler's status strip leads with
  the same character count, errors or not.

### The assembler

The panel's **Assembler** folder opens a full-screen Hack editor
([assembler.js](assembler.js)) over the app; the simulation pauses while it
is open and resumes on close if it was running. Its only link to the board
is indexing's Hack… table. [hack.js](hack.js) is the pure assembler,
tested in `tests/hack.test.mjs` (the book's Max.asm, word for word
but for the comp bits).

- **The comp bits are not the book's.** `COMP_A` holds the control bits of
  this project's own ALU, which decodes c1..c6 differently: `1`, `-1`, `D`,
  `A`, `!D`, `!A` and the four ±1 forms all differ (`D+1`/`D-1` and
  `A+1`/`A-1` are each the book's codes swapped). The `a` bit and the bit
  order are standard, so an M form is still its A form with `a=1`. A test
  pins the whole table, since a transposed pair still assembles cleanly.

- **Standard Hack**: `@n` (0..32767) or `@symbol`, `dest=comp;jump`,
  `(LABEL)`, `//` comments, whitespace ignored. Predefined symbols (SP, LCL,
  ARG, THIS, THAT, R0-R15, SCREEN, KBD) are one table, `PREDEFINED`, and
  variables are allocated from `VAR_BASE` (16): change either there for a
  platform with a different memory map. Two leniencies: dest letters in any
  order, and the commutative comps either way round (`A+D`).
- **`#define NAME replacement`**: plain-text replacement, in definition
  order (a define's replacement is expanded by the ones before it), over the
  whole file. `#define gg @` makes `gg100` read `@100`. No word boundaries,
  on purpose.
- **Highlighting is a textarea over a coloured copy** of its text, scrolled
  in step. Every edit re-assembles: a bad line is tinted and its error is in
  the status strip (tap to jump). The gutter shows each instruction's ROM
  address. **Binary** lists the words, with a **decimal** toggle.
- **Programs save to the browser** ([hackstore.js](hackstore.js), one
  localStorage key), import and export as `.asm`. The working text is kept
  as a draft on every keystroke, so closing loses nothing; New, Load and
  Import over unsaved changes, Delete, and saving over a different program
  all ask first.

### Placing machines and raw belts

The other one-tap tools (every machine, and the raw belt) share one flow.
The **ghost** is held as a continuous world point and the footprint is
centred on it by `placer.js`, a port of `Entity.origin_for_cursor()` that is
**tested against the Python function itself**. An even extent snaps to the
nearest cell boundary, so a 2×1 moves every half cell, and rotation turns
the footprint about its middle.

| input | idle | placing |
|---|---|---|
| tap | start placing: ghost centred on the tap | **on the ghost** (or within 20 px of it): place it, and keep placing with the ghost where it is |
| | | **anywhere else**: place it, then stop placing |
| one-finger drag | pan | move the ghost, by the finger's motion |
| two fingers | pan / zoom | pan / zoom |
| the bar | swatches | Cancel, Left, Right, and number swatches for Source and raw belt |

- **Both taps place only if every cell is free**, as the desktop's
  `StructureBuilder` does, and the tap elsewhere stops placing **even when
  the placement was refused**. So a blocked ghost never strands you in the
  mode.
- **Tapping the ghost leaves it where it is**, now over what it just built
  and so tinted red. A row of machines is tap, nudge, tap, nudge.
- **The 20 px margin** exists because a 1×2 machine at building zoom is a
  small target, and a near miss would otherwise drop you out of placing
  mid-row.
- **The ghost reads the held tool on every redraw** (type, facing, flip,
  number), so the Turn buttons and the number swatches show on it at once,
  with no second copy of the tool to keep in step.
- **The number swatches**: 0, 1, −1, 2, 4, 8, in a 3×2 grid so Cancel and
  both rotations fit beside them without scrolling. They are the Source's
  emit value (default 0, so one is always selected) or the raw belt's seed
  (default **none**, meaning unseeded; tapping the selected number again
  clears it). The choice is stored on the slot (`slot.value`), so it carries
  to the next placement.
- **A Source's value is not restored on reload.** It carries from one
  placement to the next within a session, but `freshValue()` drops it when
  the bar is read back from localStorage, so every session's Source starts
  at 0 (`Source.EMIT_VALUE`). Restoring it made a value picked days ago
  read as "the default is 1". The raw belt's seed is still restored.
- **A Source has a custom-value box** after its swatches, here and in the
  Hand's bar. It shows (and is lit for) a value the swatches do not offer,
  and applies on Enter or when it loses focus -- never per keystroke, since
  the bar re-renders on a change and would take the field away mid-number.
  The value is stored as the float32 the row will hold, so the box and the
  board agree. It uses the plain keyboard because iOS's decimal pad has no
  minus sign.
- **Re-picking the value a Source already holds is not an edit.** Any edit
  restarts the simulation (see "The simulation"), so the Hand's swatches and
  box skip a write that would change nothing.

Underground ends draw **narrowing toward the buried side** (the front of an
entrance, the back of an exit), on the board and on the swatch.

### Pixels

**Pixel** ([pixel.js](pixel.js)) is a **web-only machine** that replaces
Sink: `installPixel(T)` swaps it into the loaded `types.json` under **Sink's
type id**, so every Sink in a save *is* a Pixel here, with no conversion
pass (same 2x2 footprint, same look, same row layout). It is the one
machine defined outside `core/entity.py`, by choice: the desktop is
reference material and still reads the id as a Sink. Old toolbar slots and
stamps naming "sink" resolve through `T.aliases` (`typeByName()`).

- **Four inputs, all needed to fire, no outputs.** Facing +X with cell 0
  bottom-left: **H** on cell 0's west face, **S** on the west face of the
  cell above it, **V** on cell 0's south face -- three contiguous perimeter
  spaces, V alone on its face -- and **Z** on the north face of the far
  corner. Chiral, so F mirrors it. The placed ports for all eight
  orientations come from `placePorts()`, a port of the desktop's
  flip-then-rotate, which `tests/pixel.test.mjs` checks by rebuilding every
  exported machine's ports from its authored ones.
- **A fire sets its pixel**: hue H in turns (wrapping), saturation S and
  value V clamped to 0..1, NaN as 0. **Z is the size**: 0 or less draws
  nothing; above 0, `round(Z)` clamped to 1..Dev > View > pixel max size (64 by default: in practice
  the Pixel's own Z sets the size), as half
  the side in cells -- Z = 1 covers exactly the machine (2x2), Z = 2 a 4x4,
  centred on the machine's centre, which is always a grid corner, so every
  square sits on the grid.
- **A V above 1 is a character.** `floor(V)` is an ASCII code and its
  fractional part the value -- except a fractional part of exactly 0 means
  *full* value, so 55 is a bright `7` and 55.5 a half-bright one (55.25 is
  a quarter, not three quarters). 33..126 draw their glyph in a monospace
  font, scaled so the *measured ink* from the top of `M` to the bottom of
  `g` is the square's height, centred -- not the font's declared cell,
  whose metrics vary by browser and pushed glyphs up out of the square on
  a phone;
  32 draws an empty square; the control codes 1..31 and DEL draw what a
  key or an ASCII source shows for them (`glyphOf()`: `↵ ⇥ ⌫ ⏎ ⎋` for
  newline, tab, backspace, return and escape, the Unicode control pictures
  for the rest -- code 0 is unreachable, since V must exceed 1), so a
  streamed `\n` or backspace is visible; codes past 127 draw the ordinary
  square at that same fractional value. V of exactly 1 is still a plain
  full square.
  **View > pixel text on black** puts a black square behind a character
  (and behind a space); off, the board shows through. The glyph is drawn
  at a fixed 100px font and scaled into place, since canvas text a few
  world units tall is quantised or floored by some browsers.
- **View > pixel overlay** (0..1) is the screen's opacity, and 0 is off:
  the sim then has no `Screen` and a fire records nothing (the Pixel still
  consumes its inputs). Switching it on starts blank; so do every edit,
  Reset (including a bake's), load and undo -- the sim clears it on any
  rebuild. Not saved.
- **The most recent fire draws on top** where squares overlap: the Screen
  is a Map that re-inserts a row on each fire, so iteration order is fire
  order. **Glyphs are the exception: they all draw after all the squares**
  (two passes in `drawPixels()`), so no square -- a black box or a
  coloured one -- ever covers a character. A glyph can run past its square
  (`W`, `M`, the control arrows) and squares of different sizes overlap;
  drawn box-then-glyph per pixel, a newer neighbour's box cut into an
  older glyph, and which one flickered as they refired.
- Drawn over the board and its items; while it is on, the planning ghosts
  move above it so what is being placed stays visible.
- **Not heard in a forecast**, like audio: `forecast()` runs a real step,
  so the hook is skipped while `rec` is set. A bake's clone has no screen.
- Its fires click in audio group 1. Items going in vanish at its edge, as
  they did into a Sink (it has no `LINKS`).
- `tools/check_web_sim.py` and the tests that compare with the desktop load
  `types.json` without `installPixel()`, so they still compare Sink with
  Sink.

### ASCII sources

An **ASCII source** is a Source that draws its value as a character. To the
engine it is an ordinary Source -- the same type, the same row, the same
ticks -- and the difference is a **flag in the row**, so a save carrying
them loads on the desktop as plain Sources. [ascii.js](ascii.js) is the one
place that says what a number means as a character (`isAscii()`: the whole
part in 0..127; `glyphOf()`, `parseValue()`, `valueText()`), shared by the
board, the picker, the index preview and the keyboard; tested in
`tests/ascii.test.mjs`.

- **The flag is in slot 24** (`F_ASCII` in board.js), a belt's seed
  on-flag, which nothing reads on a Source. Not a spare *input* slot,
  though the Source has three: the worker's deltas copy a gate's whole
  channel block (`F_IN_VALUE` .. +16) into the screen's rows on every fire,
  so a flag there was overwritten by the worker's stale copy the first time
  the Source fired. `checkAsciiSlot()` pins the slot at load.
- **Converting is not an edit.** The engine never reads the flag, so
  `Board.setAscii()` patches the render list in place and bumps
  `board.styleRev` (part of the undo key, so an undo step and an autosave)
  -- no `derive()`, and the simulation runs on.
- **Drawing**: a muted lime (`ASCII_COLOUR`, at about the Source's own
  saturation and brightness) where a Source is light blue, and the
  value's character where a Source shows its number: printable ones as
  themselves (a space as `␣`), control codes and DEL as their Unicode
  control pictures (`␇` bell) -- except newline, tab, backspace, carriage
  return and escape, which get the arrows printed on their keys (`↵ ⇥ ⌫ ⏎
  ⎋`, `CONTROL_ARROWS`), since the pictures read as two tiny letters ("LF")
  and a newline is a common character -- a **negated character**
  -- a negative value whose magnitude is ASCII -- as `-` and that character
  (`-70` is `-F`, `signedGlyph()`), and anything else -- -200.5, say,
  which an ASCII source is allowed to emit -- as the **null glyph**, a
  hollow box. With gate status colours on (the
  default) the status colour wins, as it does over every machine's own
  colour; the character still says which it is.
- **While the Hand has an ASCII source inspected** (or a keyboard with its
  ASCII flag on -- see "The keyboard"), every value whose whole
  part is printable shows as its character instead of its number: the
  items' numbers and the other Sources' values (`view.asciiChars`,
  `sourceText()`/`valueText()` in render.js).
- **The Hand's picker** on an ASCII source: its six swatches are the six
  most recent distinct values picked in the picker for one (localStorage,
  `gates.web.asciiRecent.v1`; picks only -- indexing does not count),
  starting from space, `A`, `0`, `\n`, `.`, `-`; drawn as characters. The
  value box reads a single character as that character (`5` is 53, `=`
  is 61), **`-` and one character as that character negated** (`-F` is -70,
  `-5` is -53, `- ` minus a space; a lone `-` is still the minus sign, 45),
  and longer text as a number (`-12`, `53`), and shows a character value as
  the character and a negated one as `-F`. So -1 .. -9 cannot be typed as
  numbers on an ASCII source (`-1` is minus `'1'`, -49): convert it to a
  plain Source for those. On a **plain** Source the box reads a number as a
  number and a lone non-number character as its code, so `=` gives 61 and
  shows as 61, and `-=` gives -61. A **Number / ASCII** button converts the inspected Source to
  the other kind. The placing bar has the same swatches, box and button for
  the tool.
- **The tool**: "ASCII source" in the slot picker (a `structure` slot of
  type `source` with `ascii: true`). Copy, paste, cut, stamps and baked
  slots carry the flag (`entry.ascii`); vector selection's pattern match
  ignores it, as it ignores the value.
- **Indexing** has an **ASCII sources** box when the indexed set holds
  Sources: ticked, every indexed Source becomes an ASCII source; unticked,
  a plain one; a mixed set starts indeterminate, each keeping its kind
  until the box is touched. Ticking the Hack table's ASCII stream ticks it
  too. With it on, values that are neither a character (whole part 0..127)
  nor a negated one are warned about in the preview and in a toast on
  Apply -- allowed, shown as the null glyph. (The stream's end-of-stream
  -1s are negated characters, so they pass.)

### The keyboard

**Keyboard** ([keyboard.js](keyboard.js)) is a second web-only machine: 5×3,
beige, one output in the middle of a long side and one **input** straight
across on the other (authored on the north face of the middle top cell and
the south face of the middle bottom one; flip is not offered, since it
would only do what a half turn does). It is the first thing on the board
the player talks to **while the simulation runs**. Tap it in the Hand and
the device's keyboard comes up; each key press is one ASCII code
(`ascii.js keyCode()`: Enter is 10, Backspace 8, Delete 127, Tab 9, Escape
27, ctrl+letter its control code; keys with no code, like the arrows,
nothing). It answers **polls** with them, in order, holding the rest under
back pressure.

- **A new type id, 13**, so a save holding one is **web-only**: the desktop
  does not know the id (accepted). `installWebTypes()` ([webtypes.js](webtypes.js))
  installs the web-only machines (Pixel, Keyboard, and Button), wherever types.json
  is loaded.
- **To the engine it is a button whose events are the keys**: a token on
  its input is consumed and answered with one token out, the head of its
  queue (taken by that poll). With **Wait** on -- the default for a fresh
  keyboard -- a poll waits on the input, unconsumed, until a key is queued
  (`inputsReady()`), so a keyboard fed by a Source emits exactly what is
  typed, one per tick at most. With Wait off it is a **polled keyboard**:
  every poll is answered, 0 with nothing queued, as an off button answers.
  **An unfed input starves it**, like any gate -- there is no generator
  fallback, so a keyboard from a save made before the input existed does
  nothing until something feeds it (accepted: put a Source under it).
  Gate status colours call it starved while it waits. `Sim.keys` is the queues (row -> codes, at most
  `KEY_QUEUE_MAX`, 256); `Sim.inject(row, code)` queues one and `touch()`es
  the row, since a sleeping gate reads nothing and would never notice
  (mutation-tested: without the touch the wake-list test fails).
- **A key press is not an edit.** An edit restarts the simulation, so a
  press goes into the running sim instead: **to the worker** while it ticks
  (a `key` message carrying the board's revision -- one sent just before an
  edit or a load is dropped by the worker rather than landing on the new
  board), or **into the mirror** while this thread ticks or the clock is
  paused, after which the worker is handed the whole state before it runs
  again (`mirrorMoved()`).
- **The queue is dynamic state, like a ring**: emptied by every fresh start
  (`flush()`: an edit, Reset), carried by `clone()` and `restoreFrom()`, and
  sent whole in a delta whenever it changed (`Tracker.keys`) and in every
  full state, so the mirror's Status and the Hand show how many are
  waiting. A **forecast** sees the coming fire but never takes the token
  (it does not know the queue to roll back).
- **What it cannot replay**: a bake or a video does not contain keystrokes
  (they are not on the board), and Reset forgets them. The tick being
  animated was forecast before a key arrived, so a token pops onto the
  out-edge rather than gliding for one tick.
- **Taking the keys** ([keycapture.js](keycapture.js)): a hidden textarea
  that takes the focus inside the Hand's tap (a phone raises its keyboard
  only for a focus made in a gesture). A physical keyboard is read from
  `keydown` (default prevented, so the field never changes); an on-screen
  one reports no usable keys (Android's keyCode 229), so its `input` events
  are read as the field's text before and after (`textDiff()`): a typed
  character, a backspace, a newline, or an autocorrected word as backspaces
  and its new text. The field keeps a few spaces between presses, so a
  backspace always has something to delete, and is reset after each press
  but never mid-composition. The app's shortcuts ignore keys in a text
  field, so Space types a space; a `mousedown` on any button is kept from
  taking the focus, so Play or Reset does not drop the phone's keyboard --
  and so is one on the board canvas, which is what made the tap on the
  keyboard work on a phone at all: the field was focused on touch-up and the
  browser's synthesized mousedown on the canvas took the focus straight
  back, so only the Type button raised the keyboard. A board tap still ends
  typing, through the Hand (another entity or bare board blurs the field).
  **The field sits at the top of the screen**, not the bottom: a phone
  scrolls the caret into view on the first keystroke, and a field behind
  its keyboard made the whole page pan up and the bar rise above the
  keyboard. Up there nothing needs scrolling; a page scroll that happens
  anyway is undone on each keystroke. The bar belongs behind the phone's
  keyboard while typing; deselecting the keyboard closes it.
  The Hand's bar shows **Type / Typing** (tap to raise the keyboard again)
  and the last code and how many are waiting.
- **Number / ASCII**, on the Hand's bar beside those: purely cosmetic. A
  keyboard carries the same **ASCII flag in slot 24** as a Source or a
  button (`hasAsciiFlag()` in board.js), and while a keyboard with it on is
  inspected, every printable value on the board shows as its character
  (`asciiChars()` in main.js) -- the way an ASCII source does, without
  having to inspect one. It is **on for a fresh keyboard**
  (`asciiDefault()`: `spawnStructure()`'s `ascii: null` means the type's
  default, and the tool passes null); a keyboard from a save made before the
  flag has slot 24 clear and reads as off. Copies, stamps and undo carry it
  (`entry.ascii`, explicit, so a copied Number keyboard pastes as Number).
  Toggling is not an edit, and the keys are unchanged. The body stays beige:
  only a Source turns lime.
- **Wait** is the button's flag (see "The button"): the same bit in slot
  26, a **Wait** box on the Hand's bar and on the placing bar (`tool.wait`;
  `toolWait()` in tools.js, null meaning the type's default). Changing it
  is an edit. A keyboard has no mode, so the bit is all slot 26 holds.

`tests/keyboard.test.mjs`: the type's geometry at every facing (the input
across from the output); wait on by default, a waiting poll held
unconsumed, a polled keyboard answering 0s with the keys among them and
never the poll's own value, an unfed keyboard starved either way, Wait an
edit that survives a copy; typed codes
come out in order, one a tick, and nothing without a key; back pressure
holds the rest (nothing lost or made); a sleeping and a full timeline agree
tick for tick with keys typed mid-run after quiet stretches; a forecast
does not take a token, a clone owns its queue, Reset and an edit empty it;
the ASCII flag is on when fresh, survives a copy, is not an edit and leaves
the emitted codes alone; and keys sent to a ticking worker reach the mirror exactly as a reference
typed into directly, a stale key is dropped, and a full state carries the
queue back. Mutation-tested: no wake on a key, the forecast taking the
token, the delta without the queue, a stale key kept, and a flush that
keeps the queue each fail it. Checked in Chromium: typing `Hi there`, Enter
and Backspace with the sim paused, then `!?` while it played (through the
worker), put exactly those codes on the keyboard's belt.

### The button

**Button** ([button.js](button.js)) is a third web-only machine (type id
**14**): 3×3, a pale classic-keycap beige, one input in the middle
of the west face and the output straight across on the east (facing +X; a
3×3 is symmetric about that row, so flip is not offered; no pass-through
overlay). It has a **value** and an **ASCII flag** like a Source, drawn the
same way (the value, or its character), and a **mode**: Event, Hold or
Toggle. It fires only when **polled**: any token arriving on its input is
consumed and answered with one token out -- the value while the button is
"on", else 0. A fresh one has the value 1 (0 would look exactly like off).

- **Pressing** happens in the **Hand**, and only while a button is the
  inspected entity. Then a finger that lands on *any* button (the
  inspected one included) is a press, not a tap: it never changes what the
  Hand holds, never pans and never joins a pinch (`hooks.press` in
  camera.js: a claimed pointer is kept out of `pts` from down to up). Each
  finger is followed: arriving on a button presses it (+1), leaving it lets
  go (-1), so a drag across a row presses each in turn. A finger landing
  anywhere else is the Hand's as always -- bare board empties the hand,
  another machine is inspected -- so to configure a different button, tap
  bare board first. A label under the finger keeps its tap.
- **Modes** (`Sim.press()`): **Event** -- each arrival queues one event (at
  most `BUTTON_EVENT_MAX`, 16; a finger held still is one press), and each
  poll with one waiting takes it and answers the value. **Hold** -- the
  value while any finger is on it. **Toggle** -- each arrival flips it. The
  queue count is deliberately not shown anywhere.
- **Wait** (a box beside the mode, off for a fresh button): the button
  never answers 0. A poll waits on the input, **unconsumed**, until the
  button is on (`buttonOn()`) -- for Event a tap arms it and the poll it
  answers takes the arm, for Hold it fires only while a finger is on it,
  for Toggle only while toggled on. One rule in `inputsReady()`, shared
  with the keyboard. Stored as a bit (`WAIT_BIT`, 4) beside the mode in
  slot 26, so no new slot: **read the slot only through `rawMode()` /
  `rawWait()`** (button.js), since `modeOf()` reads any unknown number as
  Event and would make Toggle+wait an Event button -- mutation-tested.
  `setButtonMode()` keeps the bit and `setWait()` keeps the mode; both are
  edits. A quick tap between two ticks never fires a Hold+wait button, by
  definition. **A press now wakes a waiting button** (`touch()`), since it
  may be asleep holding its poll -- mutation-tested: without it the wake
  list's differential test diverges.
- **Row slots**: the value in **25** and the mode in **26** (a belt's seed
  value; the desktop's sleep flag -- nothing reads either on a machine
  here), the ASCII flag in **24** as on a Source. **Not `F_EMIT`**: on a
  Source that slot is a dead input, but the button's input channel 0 is
  live there. `emitSlot()` in board.js says where each machine keeps its
  value; `describe()`, `capture()`, stamps, ghosts and the render list carry
  `emit`, `ascii` and `mode`. Changing the value or the mode is an **edit**
  (`setEmit`, `setButtonMode`), as a Source's value is; the ASCII flag is
  not (`setAscii`).
- **The press state is sim state** (`Sim.buttons`: row -> `{ ev, on, held }`),
  like a keyboard's queue: emptied by every fresh start (an edit, Reset),
  carried by `clone()`/`restoreFrom()`, sent in deltas and full states with
  the keyboards' queues (the same `Tracker.keys` flag), and a forecast never
  takes an event. A press goes to the worker as a `press` message carrying
  the board's revision (a stale one is dropped), or into the mirror while
  this thread ticks or the clock is paused. Pressing a button that does not
  wait needs no wake: it acts only when polled, and a poll's arrival wakes
  it (a waiting one is woken: see Wait above).
- **Drawn sunk**: a strong dark shadow over the whole cap, whatever the
  status colour, while a finger is on it or it is toggled on
  (`Sim.buttonLit()`, read from the mirror, so a press made while the
  worker ticks shows a frame later).
- **A keycap's legend**: its value (or character) is **dark ink**
  (`COL.buttonText`) and **sized to the button** -- half its height, or
  narrower to fit the width (`emitSize()`), not the fixed per-cell size a
  Source's number uses, which left it tiny in the middle of a 3×3. Below
  the glyph zoom the type glyph shows instead, also dark (`COL.buttonMark`,
  and on the swatch) -- only with Dev > keys follow zoom on, since by
  default a button's legend draws at every zoom. Its body keeps its own
  colour under gate status colours (see "The Dev folder": keyboards and
  buttons are exempt).
- **It clicks** -- see "Button clicks" under Audio: one sound when a finger
  lands on it, another when it leaves.
- The Hand's bar: the value swatches and box, **Number/ASCII**, the
  **mode** button (tap for the next) and the **Wait** box. The placing bar
  has the same four for the tool (`tool.mode`, `tool.wait`).
- **Resizable**: any whole-cell rectangle, 1 to `BUTTON_MAX_SIDE` (64) a
  side. See "Resizing buttons" below.

#### Resizing buttons

The design is [resizable_buttons.md](resizable_buttons.md); this is what
was built, and where it went further.

- **The gesture** is in Build, on a selection of **buttons and nothing
  else** (no other machine, belt or label): every selected button wears a
  **grip** at its bottom-right corner, sized and hit in screen pixels like
  a label's (`buttonGripHit()` in main.js), checked before the selection's
  body so grabbing a corner never moves the lot. Dragging one resizes
  **that** button by the finger's motion -- whole cells, top-left fixed,
  height growing **down** -- and **every other selected button snaps to
  the same placed width and height**, each keeping its own top-left, so a
  mixed row of buttons becomes a uniform keypad in one drag. The selection
  stays lifted: clashes are what a moved selection's are, and putting it
  down is the usual deselect -- an edit, one undo step. A tool does not
  carry a size (a Button tool places a 3 x 3); copy a resized one, or bake
  it into a stamp slot.
- **The size is the row's `F_W`/`F_H`** -- the placed extent every row
  already has -- un-rotated by the facing into the **authored** size
  (`authoredSize()`), so turning a button never changes it. No new slot.
  Stamp entries carry `size` (authored); one without it (an old stamp, an
  old save) is a 3 x 3.
- **Ports**: in on the west face of the middle row, out on the east face
  straight across, authored at +X (`buttonPorts()`); for an even height the
  **lower** middle row, so a flip has the upper and the button is chiral
  exactly when its height is even (`buttonChiral()`, `chiralFor()` --
  stamp mirrors and the Status panel ask the instance, not the type).
- **One accessor**: [orient.js](orient.js) `orientFor(td, dir, flip,
  size)` is every machine's placed `{ w, h, inputs, outputs, pass }` -- the
  type's table, or a button's at its own size (`buttonOrient()`,
  memoised). Every reader goes through it -- the sim (`orientOf()`), the
  board (`footprint()`, `entryBlocked()`, the render list, `orientOfRow()`),
  ghosts, stamps, tool art, placement -- so none can read a resized button
  at 3 x 3. Two readers needed more than the swap: **flow.js** caches item
  geometry per shape, keyed now by size too (`shapeKey()`), or a resized
  button reused the first size's edges; and **vectored selection's pattern
  match** compares the size, or a 5 x 2 at the same origin read as a
  repeat of a 3 x 3.

`tests/resize.test.mjs`: the port rule at every size to 6 x 6, facing and
flip (facing out, straight across, the lower middle row, flip the identity
iff the height is odd); the row holding the size at every facing; the sim
and the board agreeing on 40 random sizes; a poll driven through a resized
button at six sizes, every facing and flip, landing on the belt at its
real output; the size through capture, paste, four turns and mirrors, and a
size-less entry as 3 x 3; a resize changing the content hash.
Mutation-tested: the sim reading the type's table, a capture without the
size, and the upper middle row each fail it. Checked in Chromium (Pixel 7,
CDP touches): grips show on an all-button selection and not with a Shear in
it (the same drag then moves the lot); a 3 x 3 and a turned 2 x 4 dragged
from one grip became 6 x 5 placed, each top-left kept, and went down; a
stretch over a placed button stayed lifted on deselect; a shrink to 1 x 1
went down and undo brought back 6 x 5. **Known gap**: placed buttons draw
on top ("keys on top"), so a lifted button's red clash tint is hidden where
it overlaps another placed button.

`tests/button.test.mjs`: the geometry at every facing; value, mode and flag
in the row and through a capture; wait stored beside the mode, each kept by
the other's setter; each mode with wait firing only when armed and never
answering 0; each mode's answers poll by poll, the
event cap; a forecast keeps the event, a clone owns its state, Reset and an
edit forget; a sleeping and a full timeline agree with presses mid-run in
every mode, with and without wait; presses sent to a ticking worker reach the mirror exactly as a
reference pressed directly, a stale press is dropped, a full state carries
the state back. Mutation-tested: the forecast taking an event, and the
delta dropping the buttons, each fail it. Checked in Chromium with Pixel 7
emulation and CDP touches: tap selects a button with no press; with it
held, taps on other buttons (and on itself) press without moving the
selection; a drag from one button across another presses the second on
arrival and does not move the camera; the mode button cycles; played, an
Event button answered one 65 among 0s and a toggled-on one answered 66 on
every poll; a tap on bare board emptied the hand.

### How machines draw

As the desktop draws them, because a design reads by it: the body, the
**control overlay** -- a faint belt straight through each cell a channel
passes unchanged (`Entity.PASS_THROUGH`) -- then the type's **glyph**
(Shear's +, Mac's ×, Swap's Z, Floor's arrow...), then small port arrows.
There are no type names; a Source shows its value instead of its dot, at
every zoom the glyphs draw at (it was first cut off at legibility, which
turned values into dots too early to be useful for finding a constant).

The overlay is **0.28 cells wide and opaque, with a thin dark edge** -- between
the desktop's faint 0.22 and a belt's 0.34 -- so it reads as a belt
running through the machine. The edge scales with the board
(0.03 cells, at least half a pixel) so zoomed out it thins rather than
striping every machine.

- **The overlay's cells are exported**, not worked out here.
  `export_web_types.py` applies the shader's rule (an axis from
  `PASS_THROUGH`, flipped then rotated like a port; drawn on a cell with a
  port along it, or between two cells of the footprint on that axis) and
  writes `pass: [[lx, ly, axis]]` per orientation, beside the ports.
- **The glyphs are ports of the `sd_*` functions in world.frag**, as SVG
  path data in `glyphs.js`, so the board (`Path2D`) and the swatches share
  one definition. A distance field minus a half-thickness is a round-capped
  stroke, so the shapes match. They do not turn with the machine: the
  shader draws them in world-aligned footprint space.
- **Ports are small and lightly edged.** They were enlarged while there was
  no overlay to orient a machine by; with it they came back down 35%, and
  the black edge became a translucent 0.75 px line drawn only from 14
  px/cell up, where zoomed out it had been most of what was drawn.

`Board.spawnStructure()` stamps every cell with its offset within the
**placed** footprint, as `Gameboard._stamp_footprint()` does. Checked by
re-placing every machine on a board (1,026 of them, the save's own plus new
ones) with the desktop's `spawn()` and comparing every cell and row field:
no differences.

## Selecting

Selecting is **a state of Build, not a mode**. With nothing planned, a tap on
an existing entity selects it, whatever tool is held (or none); a tap on
empty board is the held tool's (a run, a ghost). While anything is
selected or a stamp is being pasted the bar shows the selection's swatches
and the held tool is set aside (`Shell.heldTool` reads null). The moment
nothing is selected and nothing is pasted, the tool is back -- so with the
belt held, tapping empty board plans a run and tapping a machine selects
it. The tap that deselects the last entity only hands the tool back; it
does not also start a run. A run or ghost already being planned keeps its
taps, even over an entity.

Selecting lifts entities **off the board**. A selected entity is deleted
from the board and held in `sel`, a stamp at a pose; it draws as a ghost
outlined in cyan. Deselecting places it back wherever the selection now is.

| input | does |
|---|---|
| tap a board entity | select it |
| tap a selected entity | deselect it, if it fits where it now is |
| tap empty board | deselect everything that fits |
| one-finger drag from a selected entity | move the whole selection |
| one-finger drag elsewhere | pan |
| Index, then Values… | number the selected Sources and belts and write them values (see "Indexing") |
| Reverse | every selected belt and underground faces the other way, in place; Swap and Reciprocal turn half round, Merge and Route swap for each other (see below) |
| Vector, drag the offset, Confirm | add every repeat of the selection along the vector, until it breaks (see "Vectors") |
| Turn buttons | turn / mirror the selection as one stamp |
| Delete | discard the selection |
| long press a belt or underground | select its whole run; if the whole run is already selected, deselect it |
| long press anywhere else, then drag | a box from the press point: everything it touches is **added**, labels included. The box corner shows the moment the hold registers; lifting without dragging selects nothing |
| tap a selected label | put that label back |
| one-finger drag from a selected label | move the whole selection |
| Cut | the selection becomes a stamp, and pasting starts with the ghost **exactly where the selection was** |
| Copy | the selection becomes a stamp and goes back down; if all of it fit, pasting starts with the ghost over the originals |
| a stamp swatch | paste it (tap it again to stop) |
| long press a stamp swatch | rename it, or delete it from the history |

- **Deselecting is "if able", per entity.** Anything that does not fit
  (moved onto something, say) stays selected, tinted red where it clashes.
  So a deselect-all can leave a few behind, and Copy then does not start
  pasting, leaving the player to deal with them.
- **A box only adds.** It first toggled (dropping what was selected in the
  rectangle), which made growing a selection by overlapping boxes undo
  itself. There used to be a Box button on the selection bar as well; it
  was removed because the long press below was the only way it got used.
- **The pose is a continuous centre point**, like a placement ghost, so four
  turns come back exactly where they started. It is re-centred on the
  selection's box whenever the membership changes.
- **Pasting never coexists with a selection.** Entering a paste puts the
  selection down and deletes whatever of it could not go down.
- **Leaving Build (for Hand) puts the selection down.** What does not fit
  stays lifted and is still there on coming back.
- **Cut is a move you can carry off or cancel.** Its ghost uses the
  selection's own pose, so the stamp lands cell for cell where the
  entities were: tap the ghost to put them back, drag it and tap to move
  them, or Cancel to delete them.
- **Long press traces the run over the board and the selection together**
  (`segtrace.js`), so a run that is partly lifted is still one run; it
  lifts whatever of the run is still on the board, and only when all of it
  is lifted does it put the run down. It stops where a desktop segment
  stops -- at a machine, at the loser of a merge, at an unpaired
  entrance -- and passes through underground pairs.
  `tests/segtrace.test.mjs` checks it against `core/segments.py` on every
  belt cell of `cpu.npz`, and was mutation-tested (dropping either the
  merge check or the underground jump fails it). Long press works in Build
  with nothing planned, and while selecting; elsewhere it is an ordinary
  press.
- **A long press anywhere but a belt arms a box** at the press, so a box
  select needs no first entity. `onLongPress` answers
  `"drag"` and `camera.js` hands the finger's moves and lift to the drag
  hooks. The cost is that a
  still hold off a belt no longer ends as a tap (it used to start a run or
  a placement there); it does nothing. A hold on a **selected** entity is
  the exception and stays a press, so a slow drag from it still moves the
  selection.
- **Reverse** turns the selection's belts round where they stand -- cell,
  seed and all. **A belt faces what fed it**, not the reverse of where it
  pointed: at a corner those differ (fed from the west, facing north, it
  must face west, not south), and turning every belt round broke a
  reversed run at each turn -- the first version did exactly that. Feeders
  are read from the selection as it was, all before any changes, through
  the run tracer's emit mask (the selection is lifted off the board); a
  belt fed by nothing selected -- a run's tail -- just turns round. It
  swaps each underground end's role **and** facing
  (the desktop's empty-hand R on a pair: the exit is downstream of the
  entrance by position, so swapping the role alone would leave it upstream
  of its own entrance). A pair inside the selection reverses together and
  stays paired. It changes the lifted entries; the selection going down is
  the edit, one undo step.
- **Reverse inverts the machines that have an inverse**
  (`reversedGate()` in stamp.js). Swap and Reciprocal turn half round, and
  Merge and Route each become the other, turned half round. A half turn
  keeps the box, and so the origin, where it was, and puts every input
  port exactly where an output was. The point is a tree of these: send
  signals out through it, then copy it and Reverse the copy to undo every
  swap and route. That only works if the control polarity lines up too, and
  it does: Merge takes lane `a` when `c > 0`, and the turned Route sends a
  positive control's value back out of that same cell. A half turn
  commutes with the mirror, so a flipped machine keeps its flip. Every
  other machine is left alone.

  `tests/stamp.test.mjs` runs values through each gate, joins each output
  port to the reversed gate's input on the same cell and face, and asserts
  every value comes back out of the port it went in by. It covers every
  orientation and both control signs. It is mutation-tested: no turn, a
  turn plus a mirror, and Merge/Route kept as themselves all fail. The
  turn-plus-mirror case **passed** at first, because the test looked up
  the reversed gate's orientation with the original flip and not its own.
- **Labels travel with the selection.** A box lifts every label whose box
  it touches off `board.notes` into the stamp's `notes`
  (`core/stamp.py`'s `Stamp.annotations`, rects in the stamp's frame), drawn
  dimmed with the lifted outline; hidden labels (View > labels off) are not
  picked up, as they take no taps. A label always fits, so it goes back
  whenever the whole selection does (`dropAll()`), or alone on a tap. Turns
  and mirrors move a label's **centre** with the cells and never its box or
  text, so it stays upright, readable and over what it labels. Copy, Cut and
  the paste ghost carry them; a paste places them wherever it lands
  (nothing blocks a label), and a label-only paste is a label edit, so it
  does not restart the simulation. The stamp's box is the **entities'**,
  so a label hanging outside them does not move the paste ghost; a stamp of
  labels alone takes their box on the cell lattice. Reverse, Index and the
  selection vector ignore labels.

  `tests/stamp.test.mjs` puts each label on a marker belt and asserts it is
  still centred on that belt, at its own size, after random sequences of
  turns and mirrors (mutation-tested: turning the wrong way, a no-op mirror
  and swapping w/h all fail). The desktop is **not** the oracle here:
  `core/stamp.py`'s `rotated()` and `mirrored()` turn a label inside the
  box (`rotate_in_box()`) *and then* shift it again in `normalise()`, so on
  a 3×1 run a label on the last belt comes back on the wrong end after a
  clockwise turn or a mirror (the counter-clockwise turn is only right
  there because the run is one cell tall). The two apps do not share
  stamps, so nothing crosses over, but the desktop's is a bug.
- Rounding: a label's rect is rounded to a millionth by the transforms, not
  to the thousandth a dragged label uses -- at a thousandth a box of odd
  thousandths moved half a thousandth a turn.
- **Underground pairs.** Lifting one end of a pair releases the other
  (`Engine.unpair_under()`). Both ends lifted stay paired to each other.
  Placing back pairs the stamp's own ends first, then each unpaired end
  with its nearest candidate, the order `Engine.commit_ghosts()` uses.

Pasting is the machine-placement flow with a stamp: tap for a ghost, drag
it, tap the ghost to place and keep pasting, tap elsewhere to place and
stop. It places **partially** (whatever fits, the desktop's shift-click),
not all-or-nothing. The bar shows Cancel and the two rotations.

A stamp from the history can be **baked into a toolbar slot** from the
slot picker (long press), which lists the history after the machines. It
then places in Build with the same flow, and its Turn buttons turn its own
stamp. The stamp is stored in the slot, so it survives a reload; the
history itself is in-session.

[stamp.js](stamp.js) is the geometry, a port of `core/stamp.py`
(`rotated()`, `mirrored()`), **tested against the Python methods
themselves** on random stamps of every type and orientation.
`Board.capture()` / `eraseRows()` / `placeEntries()` port the clipboard's
capture, `Engine.erase()` and the paste commit. Checked by box-selecting
147 entities of `cpu.npz` (with 4 underground pairs inside) and putting them
back: the desktop's `SegmentIndex` found the same entities, the same 703
segment lengths and the same 334 paired underground ends, with a clean
audit; turned 180° and put back, still a clean audit.

### The Underground tool

Placed like a raw belt -- tap for a ghost, tap the ghost to build, drag it,
tap elsewhere to build and stop -- one 1x1 end per tap. The tool's `flip`
is its **polarity**: unset lays an entrance ("To under"), set an exit
("From under"). Every placement that builds something switches it, so the
taps alternate entrance, exit, entrance and lay pairs; with the vector on,
every copy of one tap has the same polarity and the switch happens once.
The placing bar carries a button naming the end the next tap lays (an arrow
down or up); a tap on it, or the thumb pads' Flip, switches it by hand.

A new end pairs with `findUnderPartner()` -- the nearest unpaired end of the
other role with the same facing, upstream of an exit or downstream of an
entrance, within `MAX_SPAN` -- as a paste's leftover ends do. The ghost asks
the same question and draws the span's dots to that end, so whether a tap
will pair is visible before it is made. The tool's flip persists with the
bar, so the polarity is where it was left after a reload.

### Auto-undergrounds

A run that crosses occupied cells tunnels under them **when the geometry
allows**, because placing underground ends by hand is clumsy on a phone.
Otherwise blocked cells are skipped and tinted red, as on the desktop, and
nothing is ever overwritten. A bridge from entrance `a` to exit `e` needs:

- `a` and `e` on the run and free: the cells either side of a blocked
  stretch, so an obstacle touching either end of the run is never bridged;
- **every step from `a` to `e` in one direction**: the pair is a straight
  span;
- **the exit's own facing in that direction too.** An exit only surfaces
  forward, so a run that turns on the cell straight after the crossing
  cannot be bridged. This includes the tip's turn when the exit is the tip;
- at most `Underground.MAX_GAP` (4) cells between them, exported in
  `types.json` rather than copied.

**Two obstacles one free cell apart are one obstacle.** Bridging them
separately would need the first exit and the second entrance on that same
cell, so they are bridged whole or not at all. Two free cells between them
leave room for exit-then-entrance, and each is decided on its own.

An entrance's input side is **not** constrained: an underground takes input
from any side, as a belt does (`_incoming()` in core/segments.py).

`tests/planner.test.mjs` pins each rule, and each was mutation-tested.
Removing the straightness check at first passed everything, because every
bent fixture also had its exit turned, so the exit rule refused it first. A
staircase (Line route) bending inside the span with both ends facing east is
the case that isolates it.

The same file pins the route choice: kept while it gets through (tunnels
included), switched and flagged when only the other does, kept when neither
does, and a blocked last cell -- only the last -- excused.

### Placing is a port, and was checked against the desktop

`Board.spawn1()`, `pairUnder()` and `buildPlan()` port `_claim_row()` (free
list first, popped from the end; row 0 is never handed out), `spawn()`,
`_stamp_footprint()` and `pair_under()`. A built board was copied into a
Python `Gameboard`: rows and cells agreed, the free list held only dead rows,
`SegmentIndex.audit()` reported nothing, and the crossing run came out as
one segment through its underground pair.

`buildPlan()` re-checks `isFree()` per cell and skips anything that has
become occupied, so a stale plan can never overwrite. It pairs only ends
that were both actually built, the dangling-partner rule the desktop
enforces.

### A sheet must not close on the tap that opened it

A sheet (the label editor, the index values, the stamp menu) closes on a
tap on its dimmed backdrop -- but only when the **press began there**
(`closeOnBackdrop()` in ui.js). A tap on the board that opens a sheet is
followed on a phone by the browser's own synthesized click a moment
later, by which time the sheet is up, so that click lands on the
backdrop: closing on any backdrop click shut the label editor the instant
it opened, and an empty new label was then removed -- a box that showed
for one frame. A mouse test does not reproduce it; a touch test
(`devices['Pixel 7']`, `touchscreen.tap`) does.

### A testing trap: instant drags read as flings

A test drag sent as a burst of moves with no time between them looked like a
**fling** to Chrome, and the next tap anywhere was spent stopping it: the
button got `pointerdown` and `pointerup` and never a `click`. It looked
exactly like a dead button. Space the moves about 16 ms apart and pause
before lifting. The controls also carry `touch-action: manipulation`, which
is harmless and removes double-tap arbitration.

## The simulation

[sim.js](sim.js) is a port of the desktop's **CPU** tick --
`core/segments.py`, `core/belts.py`, `core/gates.py`, `core/tick.py` and the
tick half of `engine.py` -- with the desktop's schedulers left out (no
constant folding, no GPU) and **a wake list of its own** (below), exact
where the desktop's gate sleep was a heuristic. The other optimisations are
the closed-form belt (a run ticks in O(1) however many items are on it) and
the gate prefilter (an occupancy test rejects gates that cannot act before
the full firing rule runs). One module, no DOM, so Node can run it.

**It matches the desktop tick for tick**, and
[tools/check_web_sim.py](../tools/check_web_sim.py) is what says so: it runs
the desktop's `Engine` (folding off, both sleep layers latched off, no GL)
and `web/tests/sim_dump.mjs` on the same save, and compares every segment's
id, ring counters, anchor, every item's entry tick and payload bits, and
every gate's eight channel slots, after every tick. Every root save agrees
for 200 ticks with a Reset halfway. Mutation-tested: numbering segments
fresh on each rebuild fails just after the reset, and letting Merge consume
both lanes fails on `cpu.npz` at tick 23. Two mutations it does **not**
catch, both of them behaviour-neutral on today's boards: pushing before the
pop (at spacing == speed the room test cannot see the pop), and applying
direct hand-offs one at a time instead of from a snapshot (they differ only
when two gates feed one Sink lane).

Matching forced three details that would otherwise look arbitrary:

- **Segment ids come from the desktop's allocator**: a free list popped from
  the end and refilled in creation order on every rebuild. The belt phase
  visits runs in id order, and a run that drains a gate first changes what a
  later run sees, so the ids decide the result -- and they alternate between
  ascending and descending scan order on each rebuild, exactly as the
  desktop's do. A new `Sim` per loaded board, like a fresh desktop session.
- **The rebuild scans y-major** (numpy's `nonzero()` order), so the same
  cells become tails in the same order.
- **Values are float32 at the same points**: gate channels live in the
  save's own entity `Float32Array`, and ring payloads are `Float32Array`s.

**What the tick costs, and the two fixes that took it 4-6x.** Measured in
Node on `test` (3.4k machines, 2k runs): 0.74 ms a tick before, 0.13 after
(`cpu.npz` 0.11 -> 0.028, `Ram2.npz` 0.074 -> 0.018, `GameOfLife_SLOW`
2.0 -> 0.70); in the editor at 10000 tps with the whole board on screen,
555 -> 2376 ticks a second reached. Both are exact -- `check_web_sim.py`
passes on every save, `test` and `GameOfLife_SLOW` included:

- **The prefilter tests the connected outputs.** It asked whether *any*
  output was free, and a dangling output always is, so every Source with an
  unconnected face passed and `fire()` ran ~1770 times a tick to fire about
  once. It now asks `fire()`'s own question of `drains`: a generator needs
  one free, anything else all of them.
- **A run's ports are plain numbers** (`srcRow`/`srcCh`, `dstRow`/`dstCh`,
  resolved in `buildGates()`). `offer()` and `accept()` re-ran `livePort()`
  -- an alive flag and a grid read for the ghost bit -- on every run every
  tick, ~2000 calls to learn what only an edit (a rebuild) can change.

That left three scans over everything -- every gate, every run, every
direct edge -- to find the few with work: on `test` 0.27% of runs and 0.08%
of gates change in a tick. The wake list is what removed them.

### The wake list

`Sim.sleepStep()` visits only what can act; `Sim.fullStep()` is the old scan,
kept for the forecast and as the reference. **They are the same tick** --
every rule below only ever skips work that would change nothing -- and
`check_web_sim.py` still passes on every save against the desktop. The
reasoning is in the comment above `makeSched()`; in short:

- **A gate's firing reads only its own row**, so it is asked again only
  when one of its channels was written (`touch()`, from the four channel
  setters). In row order: Pixels fired in one tick paint in that order, and
  a spatial recorder sums float gains in it.
- **A direct edge** is checked only when its source or target row changed
  since the last hand-off. All decided, then all applied, as before.
- **A run touches only its own two lanes** (each lane has exactly one run
  or edge on it), so runs never see each other within the belt phase, in
  any order. One that ticks with no pop, no push and its anchor at the end
  sleeps until its producer fills the zone it takes from (`setOut()` wakes
  it), its consumer empties the lane it pops into (`clearIn()`), or -- by
  the closed form alone, with nobody ticking it -- its head reaches the end
  or room opens behind its newest item: a **timed wake** at entry +
  length / speed or entry + spacing / speed (`wakeAt`). That is the case
  the desktop's belt sleep once got wrong (a seeded item sliding down a
  sleeping run, never popped); here the arrival tick is computed. Asleep, a
  run's anchor is always at the end, so its skipped ticks lose nothing.
- **Anything structural wakes everything** -- an edit's rebuild, Reset, a
  bake's restore, a clone, a new audio recorder (`makeSched()`) -- and
  waking too much is always safe, so every rule errs that way.
- **The forecast runs `fullStep()`** with the scheduler set aside, so it
  has nothing of the wake list's to roll back.
- **Audio rides on it.** The recorder no longer scans: the sim calls
  `Recorder.hit(seg)` for each run active on the tick -- every run it
  ticks, by the drone's rule as before, and every sleeping run whose newest
  item is still sliding into place, by the closed form (`moveUntil`,
  `movers`; with the anchor at the end it moves on every tick before entry
  + its packed place / speed). The bits are identical to the scan's. Only
  **candidates** (`seg.aIdx >= 0`) are asked or tracked as movers: `hit()`
  ignores every other run, so the rest cost nothing (see "Muted belts cost
  nothing").

**Measured** (Node, `step()` alone, best of 5):

| board | full scan | wake list |
|---|---|---|
| `test` (3.4k gates, 2k runs) | 102 µs | **4.4 µs** -- 230k ticks/s |
| `Ram2.npz` | 22 µs | **0.9 µs** |
| `cpu.npz` | 21.5 µs | **6.1 µs** |
| `GameOfLife_SLOW` (15% of runs active) | 690 µs | **265 µs** |

**Debug > wake list** switches it off (and on, waking everything), for
comparing: the same ticks either way, only the cost differs. Kept across
board loads in the session, not stored.

So the tick now costs what the board *does*, not what it *holds*: per tick
on `cpu.npz` about 13 gates asked, 12 runs ticked, 12 edges checked. On the
main thread, `GameOfLife_SLOW` reached only ~500 tps: its frame is 27 ms of
rendering, and the step got its 12 ms budget per frame, so the frame rate
capped the tick rate. Moving the tick to a worker (below) is what unhooked
the two.

**`tests/sleep.test.mjs` is the differential check**: a sleeping and a
full timeline on six saves (and four more at belt constants other than
the shipped ones), compared every tick -- every ring, counter and anchor,
every gate channel, the activity stamps, the Pixel screen in paint order,
and the audio recorder's bits and fire counts -- with a recorder attached
partway and a Reset halfway. It also asserts the wake list actually slept
(under 60% of the work visited) and fired timed wakes, so a run that never
slept cannot pass it. **Mutation-tested, eleven ways**, every one caught:
no timed wakes, no head-arrival wake, no room wake, no wake on a consumer
emptying or a producer filling, a pop's input or a push's emptied zone not
marking the gate, direct edges never checked, sleeping with the anchor
short, sliding sleepers not heard, gates asked out of row order. Three of
those passed at first: the room wake and the anchor rule cannot matter at
the shipped constants (spacing == speed: a run with no room has just
pushed, and one tick after a pop the anchor is back), hence the runs under
other constants; and gate order shows only on the Pixel screen, hence
comparing it.

### The tick on a worker

While the sim plays, the ticking happens on a **Web Worker**
([simworker.js](simworker.js), driving a `SimHost` from
[simhost.js](simhost.js)), so the tick rate is no longer capped by how long a
frame takes to draw. The ceiling is `RATE_MAX`, 1e12 tps -- a sanity bound
rather than a speed limit, since both tick loops are time-budgeted and drop
what they cannot reach; what a board actually manages is set by the board.

| board | main thread | worker |
|---|---|---|
| `test` | 100k (the ceiling) | 100k (the ceiling) |
| `GameOfLife_SLOW` | ~500 | **~3,700** |

(Headless Chromium, the whole board on screen.) At 3,700 tps Game of Life
is the worker's own CPU: 265 µs a tick. The frame cost of the worker is
applying its delta, 3.6 ms on Game of Life.

**The main thread keeps its Sim as an exact mirror.** Each frame it asks the
worker for a delta -- what changed since the last one, collected by a
`Tracker` the worker's Sim calls from the same places the wake list hears of
a change: the runs ticked, the ring slots pushed into, the gate rows whose
channels were written, the Pixel fires in order, the audio recorder's bits.
`applyDelta()` writes it into the mirror, so everything that reads the sim
-- the renderer, the forecast, status colours, Status, bakes, video -- reads
the mirror and needed no change. A delta is small because a tick changes
little; that is the wake list paying twice.

**Edits stay on the main thread**, which owns the Board. After the mirror
rebuilds, `Sim.onRebuild` sends the board's arrays and the run-id
allocator's state from just *before* that rebuild (`Sim.lastAlloc`, taken
after the old runs' ids are released), and the worker rebuilds the same way
(`allocOverride`) and so numbers every run the same -- deltas are keyed by a
run's index and a gate's row. Taking the allocator before the release was
the first version's bug, and broke every test from tick 1. Anything the
worker ticked past the mirror on the old board is dropped: the board
message carries the mirror's tick.

**The main thread still steps the mirror itself** while a baked soundtrack
plays (the audio clock decides each frame's tick), and whenever the worker
is off. Taking over pauses the worker and bumps the **epoch**, so any delta
already in flight is dropped; the next time the worker plays, it is sent the
mirror's whole dynamic state first (`exportFull`/`applyFull`, with
everything awake). A bake's restore does the same. **`mirrorMoved()`
pauses a running worker**, for any caller: the state goes over only at the
next play, so a worker left ticking would never get it and every delta
would be dropped (see "Reset while playing froze the preview"). Every board or state
message bumps the epoch, and a delta carries the epoch it grew from, so a
delta can never land on the wrong state. A Bake pauses and resets in one
go, so a board message sent while the clock is paused but the worker is not
yet told pauses the worker first -- otherwise it ticks the new board past
where the mirror stands.

Smaller parts:

- **Audio.** The recorder no longer hears ticks it did not run: the worker
  has an `AudioTap` filling the same bits and click counts from the
  recorder's own configuration (`Recorder.tapConfig()`, sent whenever its
  generation or the gains change). Measured identical to the main-thread
  recorder: 244,083 run bits and 96,328 clicks either way over `test`'s
  active stretch. With sound on, the tap's ticks go **straight to the
  synth** down a port of their own, not through the deltas -- see
  "Realtime at high tick rates" under Audio; without that line (the tests'
  default) they ride the deltas and `Recorder.ingest()` appends them. A
  new tap wakes the worker's Sim, as `Recorder.configure()` does: the wake
  list hears a sleeping run still sliding into place only if it was told
  of it, and without the wake those runs went unheard until something
  woke them. The first worker test compared only ticks after a takeover
  (which wakes everything), so it never saw this; the direct-line test
  did, on its first run.
- **Alpha.** Items glide between deltas: `clock.frac` is the worker's frac
  when it answered, plus the time since times the rate, held below the next
  tick, which the mirror does not have yet.
- **A background tab.** The worker stops ticking when it has not been asked
  for a delta in `IDLE_MS` (500 ms), and starts again without catching up at
  the next request -- what the main thread did when a hidden tab's frames
  stopped. Ticking on unseen would grow the delta and its audio without
  bound.
- **The loop** runs a slice of at most `SLICE_MS` (6 ms) at a time, so a
  request or a pause is never kept waiting, and chains slices through a
  `MessageChannel` post rather than `setTimeout`, which clamps to 4 ms. At a
  slow rate it sleeps until the next tick is due. **A slice that runs out of
  time owes the ticks it did not reach to the next**, up to `BACKLOG_MS`
  (50 ms) of them at the rate; only past that are they dropped, which is
  what overload looks like. It used to drop them at every overrun, and an
  overrun is usually not overload: anything that takes the thread for a
  while -- building a delta, a late timer, a garbage collection, a phone
  moving the thread between cores -- makes the next slice owe more than
  6 ms whenever the rate is near capacity. Those ticks were lost on a board
  that keeps up on average; a 20 ms stall every 100 ms cost 10% of a 150k
  rate on a 250k board ("near capacity the loop keeps its rate" in
  worker.test.mjs, which also pins the bound). The fps counter shows
  **dropped/s** beside the tps whenever ticks are dropped (the worker's
  running total rides every delta; this thread's step budget adds its own),
  so a rate that falls short says whether the tick could not keep up.
- **Debug > sim worker** switches it off, for comparing; off, `paint()`
  steps the mirror within `STEP_BUDGET_MS` as before. If the worker fails to
  start (or posts an error), it stays off for the session and the main
  thread ticks.

**`tests/worker.test.mjs` holds the mirror to a reference timeline** -- an
ordinary Sim on its own copy of the board -- after every delta, on three
saves: every ring, counter, anchor and channel, the activity stamps, the
Pixel screen in paint order, and the recorder's bits and clicks. Both ends
run in one process and every message goes through `structuredClone`, so
anything that would not survive the trip to a real worker fails there too.
The cases: deltas of 1 to 60 ticks; an edit and a Reset with the worker
ticked ahead unseen; the main thread taking over with a stale delta in
flight; a worker started late, after edits; audio recorded under a sound
selection that changed while it was in flight; the loop's rate, pause and
idle. **Mutation-tested, eleven ways**, ten caught: untracked pushes or
ticked runs, the allocator or the rebuild's tick not carried, stale changes
kept across a rebuild, Pixel fires not replayed, a full state without its
rings, a board message keeping the old epoch, a worker that never idles, and
stale audio ingested (which needed its own case: the selection reconfigures
the recorder with no rebuild, so the epoch alone cannot drop it). The one
survivor is equivalent: the fire stamp's row mark, since every fire also
writes one of that row's channels, which marks it anyway -- kept so the
stamp does not rely on that. In the browser the same comparison held
through edits while playing, pause and resume, a Reset while playing, the
wake list switched off mid-play, Pixels, and a bake's playback handing over
to the worker at its end.

One trap: a version of `deliverDirect()` over flat `Int32Array` offsets
measured 25x *slower* in the step (0.38 ms) and was also wrong -- it ended
`test` with 1922 items in flight where the real tick has 1696. Reverted; the
check would have caught it, and the timing alone would have looked like a
V8 oddity.

**The arithmetic is data.** `types.json` now carries a `sim` record per
machine -- firing rule, port-to-channel maps, the `OPS` opcode table and
Merge's `SELECT_RULE` -- and `evalOps()` is a port of `Entity.eval_ops()`.
Nothing about a machine's semantics is written in JS; the desktop's
self-check already pins `OPS` against every `fire()`.

**Any edit is a fresh start.** `Board.derive()` ends every mutation, so it
bumps `board.revision`; `Sim.sync()` (called at the top of every frame and
every tick) sees it and rebuilds the index, flushes every item from every
belt and every gate channel, and puts the seeds back on. That is the
desktop's rule for a belt-network edit applied to *every* edit, including a
Source's value, a seed, and lifting a selection off the board. **The tick
count starts over too** (`sync()` zeroes it before the seeds go back on,
since they are dated from it): an edit is exactly a Reset's fresh start,
and main.js's `onRebuild` does what `resetSim()` does for the rest -- the
clock's fraction and a stopped recorder -- so Audio's start tick and
fade-in shield the first ticks after an edit as they do after Reset. It
used to keep counting, which left an edit's burst of activity at full
volume. `Sim.rebuilds` counts rebuilds, for anything that keeps per-run
ids past a frame.

**The clock banks fractional ticks, not seconds.** `Clock.advance(dt)`
adds `dt * rate` and spends the whole ticks; the remainder is `alpha`,
which the renderer feeds to the closed form so items glide between ticks.
Banking seconds and dividing (the desktop's way) left float residue that
turned a whole tick into 0.9999 of one; the unit test caught it. A frame's
dt is clamped to 0.25 s and the backlog to 240 ticks or a quarter second's
worth at the rate, whichever is more, so a backgrounded tab never freezes to
catch up -- a flat 240 would have capped 10000 tps at 240 ticks a frame.
When the main thread ticks (see "The tick on a worker"), `paint()` also
stops stepping after `STEP_BUDGET_MS` (12 ms) of a frame and
drops the rest, so a rate the board cannot sustain runs as fast as it can
rather than starving frames into a growing backlog; the fps counter's tps is
the rate actually reached. **Rendering loops only while playing**; paused,
the board is still redrawn on demand.

### The fast tick

[fastsim.js](fastsim.js) is `Sim`'s step compiled into flat typed arrays,
**the same tick**: `tests/fastsim.test.mjs` holds it to `Sim` on every save,
every tick. The worker ticks with it whenever it can (`SimHost.refresh()`);
**Debug > fast tick** switches it off, for comparing. `Sim` stays the
authority on everything derived from the board (the segment index, the gate
table, the edges, run ids): a `FastSim` is compiled from a synced `Sim` and
only ticks it, so it is built afresh after every rebuild.

| board | Sim (wake list) | FastSim | |
|---|---|---|---|
| `BottomFeeder` (4.7k machines, 3.8k runs) | 10.7 µs | **1.5 µs** -- 655k tps | 7x |
| `cpu.npz` | 6.5 µs | **1.8 µs** | 3.6x |
| `GameOfLife_SLOW` | 492 µs | **46 µs** | 10.6x |

(Node, `step()` alone: `node web/tests/bench_fastsim.mjs SAVE`.) In headless
Chromium at a rate of a million, with the board on screen, BottomFeeder's
worker reached **550-590k tps** against Sim's 80-100k. Measure it inside the
first ~1.8M ticks: past that BottomFeeder falls nearly idle (about 0.3 fires
a tick) and both engines run at the rate cap.

Two things make it fast, and neither changes a tick:

- **The layout.** Every run's counters in typed arrays indexed by its place
  in `sim.order`, every ring in one arena, every gate's channels in four
  typed arrays indexed `gate * 4 + channel` (a gate is its index in
  `sim.gates`, so row order), the wake list's sets as flag arrays and
  stacks, timed wakes in a wheel rather than a Map, the opcodes in an
  `Int32Array`. Nothing is allocated per tick but a Pixel's fire. The wake
  rules are `Sim`'s, rule for rule (see "The wake list").
- **Sources are folded, exactly.** A Source fills each connected output on
  its own, so each output channel is a constant stream of its own. One
  feeding a gate's input lane is exactly "that lane is held from the end of
  tick 0, for ever": on tick 0 the Source fires and the hand-off at the end
  of the tick fills the lane; after that, a lane consumed in tick t is
  refilled by tick t's hand-off, because the Source's zone refilled in the
  same structure phase. One feeding a belt is a producer that offers on
  every belt phase from tick 0. So a folded Source is never asked, never
  fires and owns no edge -- on BottomFeeder that is 2008 of 4722 gates, 37%
  of the fires and 68% of the hand-offs. **The desktop's fold holds the
  lane from tick 0**, which is why its timeline runs a tick ahead of the
  unfolded one for ever; holding it from the end of tick 0 is what makes
  this one the same tick (mutation-tested: the desktop's version fails).

  A folded Source's own state is still the tick's output (its zones and
  fire stamp draw), so it is **reconstructed**: a zone is empty after tick
  t exactly when its consumer took from it in tick t (`emp`), and the
  Source fires on the tick after any zone empties (`fireAt`, with the fire
  before it in `prevFire` while that one is still to come). Only
  `stats.fired` and `stats.direct` differ from Sim's: the folded Sources'
  fires and hand-offs are not counted. A Source folds only if every lane it
  feeds has no other feeder; a lane with two (two hand-offs into one Sink
  lane, a desktop-only case) makes the board unsupported
  (`FastSim.supports()`), and the worker ticks Sim.

**When the worker ticks Sim instead**: while audio records with no direct
line into the synth (the main thread's Recorder takes the per-tick tap's
ticks then; in the app the line is always there, so sound is heard in
chunks -- see "Chunked audio" under Audio), with the wake list switched off
(a comparison of the full scan), with Debug > fast tick off, and on an
unsupported board. Each switch goes through
`settle()`, which writes the FastSim's state into the Sim (`writeTo()`) and
hands its untaken changes to the tracker; switching back compiles a new
FastSim from the Sim's state as it stands (`restoreFolds()` reads the fold's
bookkeeping back out of the zones and stamps). A `state` message or a board
drops the FastSim without writing it back: its state is the one replaced.
Nothing on the main thread changed: the mirror is still a `Sim`, and the
deltas are the same message.

**The deltas.** A FastSim records what changed since the last delta in flag
arrays and stacks of its own (`tracking`, `takeChanges()`), not through
calls into the Tracker on every event, which measured a third of the tick:
a run only when its counters or anchor moved, and the ring slots pushed
into worked out from its tail at the delta (`tailSent`) rather than
recorded per push. Two things in `fastDelta()` exist because a folded
Source changes with no event: its row is sent when a zone empties, and
**carried into the next delta** while one is empty, since its refill on the
next tick makes no event; and every folded Source's row goes in after the
first step from tick 0 and after a FastSim is compiled with a zone empty.
The worker's slice also reads the clock every 32 ticks instead of every
tick.

`tests/fastsim.test.mjs` compares a Sim and a FastSim (written back into a
second Sim every tick) on seven saves and under four other belt constants:
every ring, counter and anchor, every channel (the folded Sources'
reconstructed zones included), the stamps and truthiness bits, the Pixel
screen in paint order, the buttons and keyboards -- with presses in every
button mode, waiting or not, keys typed into a keyboard polled through a
folded lane, a Reset, and a FastSim compiled mid-run. It also asserts that
gates are asked in row order, which only the Pixel screen can otherwise
see and only when two Pixels fire in one tick. **Mutation-tested, 22
ways**, every one caught; three passed at first (Event and waiting buttons,
which no save presses, and the small-list sort), hence the button rig and
the order check. `tests/fastworker.test.mjs` holds the mirror to a
reference through a fast worker with no audio (worker.test.mjs configures
audio, which hands ticking back to Sim): edits and a Reset with the worker
ahead unseen, a takeover, a late start, the fast tick switched off and on,
presses sent while it ticks. **Mutation-tested, 13 ways**, every one
caught.

### The WebAssembly tick

[wasmsim.js](wasmsim.js)'s `WasmSim` is a `FastSim` whose `step()` runs in
WebAssembly: [wasm/fastsim.c](wasm/fastsim.c), a line-for-line port of the
JS step, built by [tools/build_wasm.sh](../tools/build_wasm.sh) (clang's
`wasm32` target and `wasm-ld`, freestanding: no libc, no Emscripten) into
**`fastsim.wasm`, which is committed** -- the site and its Pages build need no
compiler, and `tests/wasmsim.test.mjs` rebuilds it where clang is present and
fails if the committed binary is stale. The worker ticks with it whenever the
module loaded (`SimHost.compile()`), and bakes and videos too
(`audio-bake.js fastOf()`); **Debug > wasm tick** switches it off, for
comparing; a browser without WebAssembly gets the JS FastSim.

| board | FastSim (JS) | WasmSim | |
|---|---|---|---|
| `BottomFeeder` | 1.52 µs | **0.91 µs** -- 1.1M tps | 1.7x |
| `cpu.npz` | 1.35 µs | **0.66 µs** -- 1.5M tps | 2x |
| `GameOfLife_SLOW` | 47 µs | **32 µs** | 1.5x |

(Node, `step()` alone: `node web/tests/bench_fastsim.mjs SAVE`.) In headless
Chromium at a rate of a million, BottomFeeder's worker reached **860-965k
tps** with it against 366-380k with the JS tick in the same run, and with
sound on **635-700k** against 270k.

**Why only 1.5-2x, and what bought the second half.** The step is a few
dozen visits a tick -- a gate asked, a run ticked -- each a handful of
branches and loads, which V8 already compiles well; what costs is memory.
A gate's fields lived in some fifteen separate arrays (FastSim's layout,
which the JS views need), so one visit touched as many cache lines, on a
board too big for the cache to hold: the first build was barely faster
than JS on BottomFeeder (1.42 against 1.49 µs) while 2x on the smaller
`cpu.npz`. The C now packs each gate's and each run's **read-only** fields
into one record (`GS`, `RS`, filled by init(); nothing but an edit, which
is a new WasmSim, changes them), so a visit reads one line of them: 25%
off BottomFeeder, nothing off `cpu.npz`, which already fit. The fields
that change stay in FastSim's arrays, where the JS reads them.

**The JS wrapper was the other 0.4 µs.** The header's accessors were first
installed per instance with `defineProperty`, which drops the object into
V8's slow dictionary mode -- every property read on it, in every method,
slower -- and one `step()` cost 0.4 µs more than a tick inside `run()`.
They are on the prototype now (`headerField()`): FastSim's constructor
assigns the fields through the inherited setters, which keep them as plain
`_` fields until `attach()` moves them into the header.

**A WasmSim IS a FastSim**, and that is what kept the port to the step. It
compiles the same way, in JS, and then moves every array the step touches
into the module's memory (`attach()`), keeping each as a typed-array view
there. Everything off the hot path -- `writeTo()`, the worker's deltas and
`takeChanges()`, the fold's reconstruction, presses and keys, a ChunkTap's
start -- reads and writes those views and is FastSim's own JS, unported. The
counters both sides touch (the wake list's lengths, the tick, the stats, the
tracking and truthiness flags) live in a small header in the same memory,
behind accessors installed over the fields FastSim's constructor made.

- **What stays in JS, called back through imports**: a gate that is a
  button, a keyboard or a Pixel (`ask_js`: queues in Maps, a Screen), and
  the audio tap's events -- a push or pop of a candidate run (with its rest
  step, worked out in C), a fire, a truthiness flip. A script's presses and
  the tap's `pre()`/`post()` stay around the call, as in `FastSim.step()`.
- **`run(n)`** runs n ticks in one call when nothing needs a word between
  them (no script, no audio); the worker's slice uses it, 32 ticks a call.
- **Memory is sized once**, at attach: the module's own stack and statics
  first (`__heap_base`), then every array, the init block that tells C the
  layout, and a pool for the timed-wake wheel -- the one structure C owns
  (bucket lists through a pool, first in first out like the JS wheel's
  arrays; a full pool wakes the run at once, which is always safe). Nothing
  grows afterwards, so no view is ever detached.
- **The arithmetic is the JS step's**: doubles throughout, rounded to float32
  only where a Float32Array store rounds, and a clamp asks whether the
  float32 rounding is infinite (`Math.fround`), as `clampValue()` does.
- **The opcodes are checked** against `types.json` at construction: a build
  that numbered them otherwise is refused, and the JS tick runs.
- **Main-thread instantiation is async** (`WasmSim.create()`, a browser
  refuses large synchronous ones there); the worker and Node use
  `createSync()`. The module is compiled once at start (`loadWasm()`), on
  each thread.

**The same tick, tick for tick.** `tests/wasmsim.test.mjs` runs every check
in `fastsim.test.mjs` with the WebAssembly step (seven saves, four other
belt constants, presses and keys, a Reset, mid-run compiles), and
`chunk.test.mjs`, `fastworker.test.mjs` and `bake.test.mjs` again with it --
the audio hooks, the worker's deltas, and bakes at one tick a chunk to the
bit. And it asserts the worker and a bake really pick WasmSim when the
module is loaded, and the JS one with Debug > wasm tick off. One thing it
caught that state comparisons could not: the first wheel prepended, so the
runs a bucket wakes ticked in reverse order -- the same state (runs touch
only their own lanes), but the audio tap's flips came in another order.
**Mutation-tested on the C source, 18 ways**, each rebuilt into the module
and run against `wasmsim.test.mjs`: the wheel back to LIFO, no timed wakes at
all, a lane set or cleared without its mark or its run's wake, the fold's
fire bookkeeping dropped, MAC's operands transposed, the clamp asked of the
double instead of its float32 rounding, the big wake lists left unsorted, the
first fill untracked, the audio interval a tick short, a rest a tick late, an
anchor move untracked, a fire stamp a tick early, edge marks never cleared,
Merge eating both lanes, a packed record losing its constant, a reciprocal
of -0 coming out positive. 17 are caught. Two of them only after the
reciprocal fixtures were added to `fastsim.test.mjs` (`1 / 1e-39` and
`1 / -0`): none of the saves divides by a number that small or that signed.

The 18th, the age limit one tick longer, is **equivalent**, not a gap. The
limit is `L/v + 1`, already past the end, and exists only so `age` cannot
grow without bound. Past `L/v`, `unblocked >= L >= anchor >= packed`, so the
`min` picks `packed` whether it clamps there or a tick later. Moved the other
way, to `L/v - 1`, it fails 38 tests, so the bound itself is checked.

### How items draw

As the desktop's discs -- a dark disc with a ring, **green above zero, red
at or below**, its number on top once the zoom makes it legible (faded in
over the shader's 6-10 px glyph band) -- but **seen all the way through a
machine**, not popping out of existence at a belt's end. Where every item
is drawn is [flow.js](flow.js), a pure module over the sim; `render.js`
only turns its points into discs. Drawn after the machines, so items sit
over the control overlays.

**One path from belt to belt.** A run's head front edge is a machine's
**in-edge**; from there an item goes to its input's **wait point**, then to
an output's **out-edge**, which is the next run's back edge. Its value
switches at the wait point, as if computed there:

- **An input held in a machine sits at its wait point** -- the middle of
  its path when every way out runs straight through (Shear's y waits on the
  boundary between its cells), otherwise the centre of its own cell, so a
  lane that turns or branches (Floor, Route's a, Merge's a and b, Swap's y
  and z) waits before committing to a direction. No two lanes share one.
- **A result held in an output zone sits on the out-edge**, an ordinary
  disc half on the machine and half on the belt. (The desktop's squashed
  waiting-zone disc is gone here.)
- **A run blocked at a full input holds its head on the in-edge.**
- **Which way out** an item takes is read from the machine's own opcodes
  (`sourcesOf()` / `linkFor()`): the output whose value came from this
  input on this fire. `LINKS` only says which input ports can reach which
  output ports, as geometry; Route's choice and Swap's exchange are the
  machine's. Swap's exchange cuts **diagonally** from the cell centre to
  the other cell's port; everything else runs through cell centres. Sink is
  legacy and has no links: what enters it vanishes at the edge. A Source's
  results appear on its out-edge.

**Belts draw half a cell back** (`pos - 0.5`). The closed form's 0 is the
tail cell's centre and its length is one cell past the head's centre, inside
the next machine; shifted, 0 is the tail's back edge (where a push enters)
and the length is the head's front edge (where a blocked head waits), so a
run's ends meet its machines exactly at their ports. The back half of the
tail cell comes in from the feeding port's face. **Corners**: an item is
carried by the cell whose centre is nearest, ahead of the centre along that
cell's facing and behind it along the way the run came in, so it rounds a
corner on the belt. (This was already so here; the desktop's shader draws
along the cell's facing only, which is what makes items there vanish into a
corner and reappear across it -- see `docs/item_flow_spec.md`.)

**The tick is animated from its forecast.** `Sim.forecast()` runs the real
`step()` on the live state with an event log -- pops, fires (consumed,
produced), pushes (and where each pushed item lands), direct hand-offs --
and rolls everything back: the entity table, each run's head/tail/anchor,
the ring slots pushes wrote, the tick, the stats. Not a second copy of the
rules, so it cannot disagree with the tick it predicts. Cached on
`Sim.version` (bumped by every step and rebuild): one extra step per tick
drawn, about 1 ms on `cpu.npz`, not per frame. Over the coming tick, at
`alpha`:

- a head that will pop moves from where it is to the in-edge and on to its
  wait point;
- an input that will be consumed moves from its wait point to its out-edge
  and on -- onto the run that takes the push (as far as the closed form will
  have it next tick), or into the next machine's wait point for a direct
  hand-off; a result for a dangling output stops at the edge and is gone;
- a held output that will be pushed or handed off does the same from the
  edge; a Source's new item starts on the edge (and is not drawn until next
  tick if it will not move, or it would sit on the item just leaving).

Each covers its whole path at a constant speed. **Items speed up through
machines**, and that is the tick, not the drawing: a hop costs one tick of
latency, and on a saturated run the head pops while still a cell short
(the step advances the anchor before testing the pop), so the last belt
cell plus the first half of the machine, then the second half plus the
first belt cell, each pass in one tick.

Two overlaps are real states, not drawing bugs: a packed run's newest item
at position 0 and a result waiting in the zone behind it are both "on the
out-edge" for an instant; and a lane that turns along another's centre
line (Route's a to the right output, Merge's a) crosses that lane's discs
mid-tick.

**The machines' paths are built once per tick, for what is on screen.**
Everything about an item in or leaving a machine -- its path over the
tick, or the point it waits at -- is fixed by the state and the forecast;
only `along(path, alpha)` moves with the frame. So `gateItems()` builds a
machine's items only when it is on screen and the state has moved since,
keeping them on its gate record (`flowItems`/`flowKey`; its geometry and
box too, `flowGeom`/`flowBox` -- a rebuild makes new records). A first
version built every machine on the board once per tick: fine at 30 tps,
but at 20k tps every frame is a new tick, and zoomed in it paid for the
whole board.

**`still`: no forecast above two ticks a frame.** main.js sets
`itemsStill` when the clock plays at more than two ticks per frame
(`rate * MB.frameSec`), and `itemPoints()` then draws the state as it
stands -- runs at their closed-form positions, inputs at wait points,
results on out-edges, alpha ignored -- with an empty forecast. A frame at
20k tps shows a state ~330 ticks on, so animating one tick of it is
invisible, and the forecast is a whole extra `fullStep()`: on a phone that
and the paths made `itemPoints` 10-19 ms a frame. In Node on `test`, a new
tick every frame: 4.56 -> 2.00 ms whole board, 2.30 -> 0.08 ms zoomed in.
Paused, and in videos, the forecast is used as before.

**Items have a zoom threshold of their own**: Dev > zoom thresholds >
**items from** (`lodItems`, 3 px/cell). Below it no item is placed or
drawn, in either renderer -- zoomed out on a big board the items are
noise, and placing them was still most of a phone's frame there.

`tests/flow.test.mjs` pins it: every fire sends each consumed input down
exactly one link and reaches each result exactly once (all machines, 200
value sets); paths start on the in-edge, pass the wait point, end on the
out-edge, and stay in the body at every orientation; the forecast equals
the step it predicts and leaves no trace; a run is one unbroken path whose
ends sit on its machines' port edges; and **the picture is continuous**:
on six saves over 80 ticks, everything drawn at alpha 1 is drawn at the
same place at the next tick's alpha 0. Mutation-tested: dropping the half
shift, the push or hand-off continuation, the pop's start position, the
corner rule or the tail's port direction each fails it.

**Status** shows a live readout under the settings: a machine's input and
output channels (`–` empty, `×` an output with nothing to take it, whose
results are discarded), or a belt's run (its id, length, whether it is fed
and drains, and the items on it, head first). Rewritten every frame; the
panel touches the DOM only when the text changes.

## Audio

The panel's **Audio** folder makes sound from the ticks: a drone per moving
belt run and a click per gate fire. **On by default, and remembered across
sessions** (`gates.web.sound.v1` in localStorage, written only by the
player's own tap). A browser starts audio only from a gesture, so a launch
with sound on shows the button on and starts it on the **first tap or key
anywhere** (`armSound()`: pointerup, touchend, keydown -- the events that
count as activation on a touch screen; a tap on the sound button itself is
left to its own click, which turns sound off). It is switched by the
**sound button** in the board's top-left corner -- a speaker, crossed out
while off -- not from the panel; the Audio folder holds the meter and the
dials. The dials travel **with
the save** (below) and are also kept in the panel's preferences as the
last ones in front of the player; the switch is never in a save.

**Off costs nothing.** `audio.js` and the worklet are imported only when
the switch is ticked, and the tick's only trace is `Sim.audio`, null: one
check in `step()`, passed on to `structurePhase()`. Measured on `cpu.npz`
(best of 8 runs in node): 67 µs a tick before, 63 µs after with audio off,
73 µs with it on -- the recorder is the whole on-cost.

Three files, split by thread:

- [audio-params.js](audio-params.js) -- the dials (`AUDIO_DEFAULTS`,
  `AUDIO_SPEC`) and the gate groups. Tiny and loaded always, so the panel
  can show the dials without any audio code.
- [audio.js](audio.js) -- main thread. `Recorder` is `Sim.audio`: per tick
  it writes one bit per **candidate run** (a run no longer than the cutoff)
  and a fire count per **group** into flat typed arrays, and `paint()`
  posts the frame's ticks to the worklet (`flush()`, buffers transferred),
  or `stop()` while paused. `startAudio()` builds the graph.
- [audio-dsp.js](audio-dsp.js) -- `GatesSynth`, the synthesiser, as a plain
  class; [audio-worklet.js](audio-worklet.js) is its AudioWorklet wrapper.
  Plain so `tests/audio.test.mjs` renders it under node.

What sounds:

- **A belt run is active on a tick** if it pushed or popped, or its newest
  item moved (the belt status colours' "moving", with "stalled but moving:
  green"). The sim reports it (`Recorder.hit()`, see "The wake list"), so
  it costs nothing for a run that is asleep and still. Its drone has
  pitch **min-length Hz × min length / length** (the sim's length, buried
  underground tiles included): the dial is the pitch of the shortest run
  that sounds, so raising min length transposes everything up and the
  shortest audible run stays at the dial's pitch, 10 tiles is still an
  octave above 20, and every run is a subharmonic of that pitch. (The key
  is still `beltMaxHz`, so saves keep it; at min length 1 nothing moved.) Runs outside **min length** to **max
  length** get no voice (the recorder leaves them out of the candidates).
  Attack and release dials gate it per tick: short, a run moving every
  other tick buzzes at half the tick rate; long, it smooths to a drone.
  The dials are a **10-tile run's** times: **sluggishness** s (-2..2, 0 by
  default) scales them by (length / 10)^s, so at 1 a 20-tile run is twice
  as slow and a 5-tile one twice as quick. Per voice (`envFor()`), set on
  allocation and on any dial change, so a sounding voice follows it.
  **Follow tick rate** (Dev > Audio > belts, with its reference, **at
  tick rate**) scales the pitch by (rate / reference)^track; 0
  (the default) keeps it fixed.
- **A gate fire is a click**: an impulse into a two-pole resonator (tone,
  decay), per group -- **0: Swap, Route, Merge; 1: everything else**;
  Sources are silent (`audioGroupOf()`). Only the per-tick **count** per
  group crosses threads, so fires cost the same on any board.
- **Gates: steady loudness** (a dial at the top of Audio, 0..1, 0 by
  default). Fires land at random times, so their power adds and the gates
  get louder as the square root of the tick rate -- about +31 dB from 30
  to 40k tps -- which buries the belts at high rates. Both groups' gain is
  scaled by `(GATE_REF_RATE / rate)^(steady / 2)` (`GATE_REF_RATE` = 30,
  in audio-params.js): at 1 the whole `sqrt` law, holding the level; at 0
  none of it; between, that share of the rise in dB is taken away, so 0.5
  lets half of it through -- the clicks still swell as the sim spins up,
  like an engine revving, without burying the belts. It was a switch:
  `cleanDials()` reads a stored `true` as 1 and `false` as 0. **30 tps
  sounds exactly the same at any setting**
  (tested sample for sample) and the clicks hold their level as the rate
  climbs. Applied per tick in `nextTick()` from that tick's own rate, so
  bakes and video soundtracks follow it too. Measured at the default dials
  (jitter 1, 3 ms decay): within about ±1.3 dB from 30 to 3k tps, and -5
  to +3 dB at 10k-100k. It is a law, not a meter, so it drifts where the
  clicks stop behaving as random: many fires per tick at 40k tps (a tick
  is then about one sample, and clicks on one sample add in amplitude: up
  to +9 dB), a low tone or a long decay (a narrow resonator hears a dense
  jittered stream less: up to -11 dB), and jitter 0 (a strictly periodic
  buzz, whose loudness depends on how the rate lines up with the tone). A
  correction from the jittered stream's spectrum (`1 - sinc^2`) was tried
  and overcorrected badly at high rates, so the plain law stays.

  **A batch's rate label must be the rate its ticks ran at.** The worker
  posts ticks every `AUDIO_POST_MS` labelled with `clock.rate` *at post
  time*, so a rate change used to relabel the ticks run just before it:
  slowing 10k → 30 sent a 10k-tick batch marked 30, scaled up by
  `sqrt(30/30)` instead of down by `sqrt(30/10000)` (+25 dB) and played
  at the wrong speed -- a short loud blip; speeding up, a quiet one. The
  worker's `"rate"` handler now flushes `sendAudio()` before
  `setRate()`. Pinned by "a rate change does not relabel the ticks
  already run" (worker.test.mjs), which failed before the flush.
- **Click timing** (a sub-folder; `clicks()` in audio-dsp.js). **Jitter**
  (ticks, 0..4, default 1): at 0 a group's fires in one tick are a single
  impulse at the tick's start -- many fires only louder, and a buzz at the
  tick rate, the original sound. Above 0 each fire is its own click at a
  uniformly random time up to `jitter` ticks after its tick's start: a
  Poisson process conditioned on the tick's count. 1 spreads fires through
  their own tick; more blurs the tick grid away (at the cost of up to that
  many ticks of extra delay). Many fires then add in **power**, not
  amplitude, so a busy tick is denser and quieter than at 0 --
  deliberately: it should sound like many events in sequence. The times
  are a hash of (tick, group, fire), not `Math.random`, so a bake is still
  bit-identical however it is chunked: offline a fire at offset o in tick k
  lands at sample `round((k + o) * sr / rate)`; realtime it follows the
  playback speed. A group's fires in a tick become at most 64 clicks (the
  weight shared), and at most 8192 are scheduled ahead (past that, one
  plays at once). A stop drops the scheduled ones. **Detune** (semitones,
  0..12, default 0): each group has five resonators, at the tone and spread
  ±detune about it, and each fire picks one at random, so a dense patch
  rings on several pitches rather than one struck faster. At 0 every fire
  uses the first, which is exactly the single resonator.
- **Normalisation is against the board, not the moment**: a drone is scaled
  by 1 / N^p with N the candidate runs, a group's clicks by 1 / N^p with N
  that group's gates. N changes only on an edit, so more activity is always
  louder; p = 0.5 puts "everything active" near full scale for
  uncorrelated voices. A tanh soft clip is the safety net (switchable). The
  meter shows the peak before it, in dB, and counts clipped samples.

**Time.** The sim ticks in bursts; the synth plays them back evenly at the
rate they were run at, **latency** behind (60 ms) -- the dial's figure at
every tick rate. Each tick is **dated on the audio clock** when its batch
arrives: the batch's last tick at the arrival, the ones before it a tick
apart (`runAt()`), since they were run at that rate. Playback starts when
the oldest queued tick was run the latency ago, and its speed follows the
**lag** (`lagS()`: when the next queued tick will start, at normal speed,
less when it was run; smoothed, 0.25× to 1.25×): if the sim cannot reach
its rate, playback slows and pitches sag rather than gapping. A lag over 3
latencies is **skipped** to the target, not raced through. Run dry --
paused, or stalled -- every voice releases and playback waits to refill. A
tick takes effect at its start (an early version applied each tick after
its own duration, at a placeholder rate of 1 tps, and so played nothing at
all). The meter's `lag` is `lagS()`; it does not include the device's own
output latency.

**Voices.** A voice belongs to an active run, never to a candidate as such:
13 candidates of which 4 are active take 4 voices. Past the **voice limit**,
a run turning on is **refused** (no stealing, which would click) and counted;
when a voice frees -- its run off and its release finished -- the first
refused run still on takes it. A releasing voice still holds its slot, so
at high tick rates with a long release the count runs near the limit while
few runs are active at any one instant: the meter shows both
(`voices n / limit`, `runs active k of N`). The pool is
`VOICE_LIMIT_MAX` (1024). A reconfig (any edit: the run ids are rebuilt)
orphans the old voices, which release out at their old pitch.

**The forecast is not heard.** `forecast()` runs a real `step()` and rolls
it back; `step()` skips the recorder while `rec` is set, or every drawn tick
would be heard twice. Pinned by the recorder test, which also asserts the
recorded run is tick-for-tick identical to an unrecorded one.

**The scale** ([scale.js](scale.js); Audio > **Customize scale…**). A
scale is a **wavelength** function f(n), normalised so the min-length run
keeps the dial's pitch: `Hz(n) = (min-length Hz) × f(m) / f(n)`, m the min
length. f(n) = n is the original law (the Standard preset), and
`tests/scale.test.mjs` pins that it gives exactly the old pitch.

- **The sheet sits at the top of the screen** (`.sheet-top`), for room,
  and scrolls if the screen is short. Top to bottom: a short scrolling
  list of the presets with their formulas, ending in **Table…**; the
  formula box; copies of the **min-length Hz** (logarithmic, 50-8000,
  snapped to 10) and **min length** dials, so the pitch can be retuned
  without leaving the sheet (they and the panel's are the same dials);
  then **Notes** or **Lengths** below.
- **Notes** lists the lengths from the min length with Hz, the nearest
  note and cents. **Lengths** is a histogram of every run that may sound
  -- inside the min and max length and, with an audio selection, touching
  it -- one bar per length, coloured by the note it plays (hue = pitch
  class, so a scale's shape shows), heights on a **square-root** scale (one
  length usually dwarfs the rest, and a lone run would be a pixel tall).
  A tap or drag on it reads out that length's count, Hz and note. The runs
  come from `eligibleRuns()` in audio-params.js, which the recorder now
  uses too, so the plot and what sounds cannot disagree.
- **Presets are formulas** (Standard, Semitones, Major, Minor, Harmonic
  minor, Pentatonic, Minor pentatonic, Blues, Whole tone, Dorian): picking
  one fills the formula box, so a preset is a starting point to edit.
  **Table…** loads a file; with one loaded and a formula playing, it
  switches back to that table instead, and tapped while the table plays it
  loads a new one. The
  scale ones are `2 ** (major(n - m) / 12)` and so on: longer runs walk
  down the scale from the min length, which is the root.
- **The formula language** is parsed, never `eval`ed, since a formula
  rides in save files: numbers, `n`, `m`, `pi`, `e`, `+ - * / % ** ^ ( )`
  (`%` never negative, `**` right-associative, `-2 ** 2` is -4), and
  `floor ceil round abs sqrt exp log log2 log10 sin cos tan sign fract min
  max pow mod clamp`, plus one function per scale (`major minor harmonic
  pent minpent blues whole dorian`) giving degree k's semitones, continuing
  by octaves both ways. Errors name what went wrong.
- **A table file** ("Table…"): numbers separated by spaces, commas or
  lines; the i-th is f(i) from n = 1, and past the end the last holds.
- **It applies as it changes.** Every edit that parses goes straight to
  the dials (`setScale()`): the synth re-pitches sounding voices on its next
  tick. A half-typed formula shows red and the last good one keeps
  playing. The preview lists the lengths from the min length, with Hz and
  the nearest note and cents.
- **The synth compiles it** (`scaleTable()` in `applyParams()`, only when
  the formula, table or min length changed), so live playback, a bake and
  a video's soundtrack read the same dials the same way. Three dials:
  `scaleMode` (`formula` / `lut`), `scaleExpr`, `scaleLut` (the numbers as
  text); saved with the board and the panel's preferences like any dial,
  and a bake under another scale goes stale. A length whose f is not a
  positive number falls back to the standard pitch, and the preview says
  how many did.

**Tone** (a sub-folder): a gain per run length for **lengths 1 to 6** --
the shortest runs are the highest pitches, and the usual thing to tame --
with 7 and longer at 1. Per voice, not a filter, so it takes exactly those
runs and nothing else (a filter would also take the upper harmonics of
longer runs under a triangle or saw); it follows the dial on voices already
sounding. **Pitch tilt** (0..2) multiplies that by (length / min length)^tilt:
a min-length run is unchanged and each doubling of length is +6 dB per unit
of tilt -- about what a small speaker (and an ear) loses per octave down,
so near 1 a single run sounds about equally loud at every length and above
1 the low runs dominate. Capped at +24 dB. Phone speakers barely play
below 150-200 Hz at all, which the waveform dial helps with too: a saw
gives a low run harmonics the speaker can reproduce. **Low cut** is a 2nd-order Butterworth high-pass on the whole mix
against rumble (0 Hz is off), per sample, so a bake stays bit-identical.

**Start tick and fade** (`startTick`, `fadeMs`): the synth is silent while
the tick it plays is before the start tick, then fades in. It keeps
following the runs while silent, so a drone already going at the start
tick fades in rather than starting cold. Each batch carries its first
tick's number (`tick0`) for this. Default 0 and 0: no change.

**Set audio selection** (a button): with entities selected, only they
sound -- a run if any of its cells is selected (underground ends count),
a gate if any of its cells is -- and with nothing selected everything does
again. The cells are taken where the selection sits at the press, and kept
after deselecting; the meter adds "sound selection: n runs, m gates".
Unselected gates click in the silent group, as a Source does, so it costs
nothing per tick, and **normalisation counts only the selection**, so an
isolated part fills the mix. A change of sound selection makes a bake stale,
and a video's soundtrack uses it.

**Layer muting** (Audio > **layer muting**, on by default; a dial, so it
rides saves and presets) applies each layer's mute toggle (see "Layers"):
a muted layer's entities are treated exactly as if a sound selection left
them out -- a run sounds if any of its cells is on an unmuted layer, a
gate on a muted one clicks in the silent group, and normalisation counts
only what is left. It narrows a sound selection or region rather than
replacing it. `audioCells()` in main.js is the effective selection every
consumer uses (the recorder, the Lengths plot, bakes, videos): the sound
selection's cells, filtered by the board's muted layers through the same
`has(y * W + x)` the recorder already asks at configure time -- so the
worker's tap, which is handed the result, needed nothing. It returns the
**same object** until the selection, the muted ids or the table's
revision change (a deleted layer retags its rows without a rebuild),
since a new one reconfigures the recorder; `syncSpace()` hands it over
each frame. Off, the toggles disappear from the panel and mutes do
nothing. A mute change makes a bake stale. Checked in Chromium on
`cpu.npz`: half the runs moved to a muted layer took the eligible runs
from 613 to 306, and back to 613 with layer muting off.

**Audio > inactive layer gain** (0..1, 1 by default: no effect) is the
soft form of a solo: while View > layers is on and some layer is inactive
(hidden ones included), whatever is on those layers sounds at that gain
relative to the active layers -- 0.5 half, 0 silent. It is a **gain, not
a filter**: `layerGains()` (main.js) hands the space (space.js) a factor
per run (its first cell's layer, the one-layer-per-run contract) and per
gate, so it rides the existing weights path -- recomputed only when its
key (the dial, the inactive ids, `layersRev`) changes, gliding 40 ms, a
run at 0 taking no voice, and normalised by the weights' sum like the
camera's falloff. The stored mutes are untouched and it works whether or
not layer muting is on. With no box (no region, camera-aware off) the
space is `{ rect: null, layer }`: distance gain 1, no low-pass, and
nothing drawn. Null when it changes nothing, so every path is then as
before. A video's soundtrack takes it at the press; a bake too.

**Set audio region** (the next button) is the other way to choose: a
**place**, not a set of entities. The button arms it ("drag a box…"); the
next one-finger drag on the board, in Build or the Hand, draws a box (a
still hold then a drag starts it at the finger, not a selection), and
every run and gate touching the box sounds -- whatever is built, moved or
deleted there afterwards, since the recorder re-asks on every rebuild. It
shows as a dashed cyan outline (an editing mark, not in videos). A tap
while armed, or a box touching no entity, goes back to everything. Edits
never reset it, only choosing again (either kind -- they replace each
other) or loading a board. Its `cells` is an object with `has(y*W+x)`
rather than a Set: that is the only call the recorder, `eligibleRuns()`, a
bake and a video make of a selection, so none of them knows which kind
they have. `tests/region.test.mjs` checks a region picks exactly the runs
touching its box on `cpu.npz`, and that a run built inside it afterwards
becomes a candidate.

**Space: camera-aware audio, and soft edges** ([space.js](space.js);
Audio > **space**). The region is no longer a cell filter but a **space**: a
box, and every run and gate weighted by its distance from it. Inside
(anything touching the box) is full volume and unfiltered; out to the
**soft edge** -- a fraction of the box's longer side, so a camera box feels
the same at any zoom -- the volume falls along a half cosine to 0, and the
**distance low-pass** (a one-pole per voice) closes from 18 kHz by up to 7
octaves at the fringe's edge. Beyond it nothing is heard. **Soft edge 0 is
a hard edge** -- touching or nothing, exactly the region as it was -- and
both dials default to 0.

- **Camera-aware** (a switch) makes the box the screen -- the whole board
  view, scaled about its centre by **screen scale** (0.5: a box half the
  screen's size). It takes over from a drawn region while on. An entity
  selection still narrows what can sound, and the box weighs it.
- **Panning never re-voices.** The candidates (length window and entity
  selection) are fixed; distance is a per-candidate gain and cutoff sent
  as their own message (`Recorder.setSpace()` -> the synth's `space`),
  only when the box moves by a hundredth of a cell or a dial changes
  (`spaceKey()`). A reconfigure would orphan every voice. On `cpu.npz`
  panning took the heard runs from 110 to 245 of a fixed 613.
- **Out of earshot takes no voice**: a run at gain 0 is not voiced even
  while active (and not counted as refused), so a big board seen through a
  small screen does not fill the voice limit with silence; moving it into
  earshot voices it at once.
- **Gains glide** (40 ms) per voice, and the drones normalise by the
  weights' **sum** rather than the count -- glided too, since it moves with
  the camera -- so a screen's worth fills the mix as an isolated part does.
- **Gates click by their weight**: a fire adds its gate's gain to its
  group's count, and groups normalise by the gains' sums. They get the
  falloff but not the low-pass, since a group's clicks share one
  resonator.
- **Shown** as the box dashed and, with a soft edge, the fringe's limit
  dotted with round corners (distance is Euclidean). The region's always
  shows; the camera's only while the Audio folder is open in an expanded
  pane. The video frame deliberately does **not** follow that rule (see
  "Video"): it stays up with the pane collapsed. A sub-folder folding inside Audio or Video bubbles a fold
  event up; those are ignored by target.
- **Bakes and videos**: a bake uses the space at the press; a video's
  soundtrack with camera-aware on hears the **video's** frame, which moves
  with the end camera (`videoSpaceAt()`: tick -> frame -> crop box, scaled).
  A bake does not follow a pan made after it.
- Without a space every path is unchanged to the bit (the existing audio
  tests, bit-identical bakes included, pass untouched);
  `tests/space.test.mjs` pins the curves, a hard edge being exactly
  "touching the box" on `cpu.npz`, the soft fringe, and the synth: no
  voice at gain 0, re-voiced on a pan without a reconfigure, and the
  low-pass cutting a saw's high-frequency energy tenfold.

**The microphone** ([mic.js](mic.js); Audio > microphone): the board heard
from one point, through its walls. Light goes both ways, so one solve of
hrc.js with a single lamp **at the listener** gives the loudness of every
machine and run at once: one in the lamp's shadow is one heard through a
wall. WebGPU only; loaded when switched on.

- **Where**: at the pointer, or where a finger last touched (so a pan keeps
  it over the same machine); off the board it stays put. "Pin microphone",
  then a tap, holds it. The machine it is over is no wall to it.
- **How loud**: full volume within `micReach` cells, 1 / distance beyond,
  gone by 64 cells (the solved plane, eased out). `micWalls` is how much of
  it a cell of machine stops; `micMuffle` closes a run's low-pass by the
  share that was stopped (machines' clicks have no low-pass).
- **It is a factor on a space** (`space.mic`, `earshot()`), taking the
  screen box's place; an audio region and the layer gain still apply. What
  the synth normalises by is what would be heard with **nothing in the way**
  (`gateNorm`, `runSum`), or going behind a wall would turn everything else up.
- **It solves when the microphone or the board moves**, not every tick, one
  question at a time; the answer is a frame or two late and the synth's own
  glide covers it. A bake, or a video, hears it from where it is at the press.
- Mono: which side a sound is on is not heard.

**Any change to the board resets** an entity selection, and since selecting is itself an
edit here (the selection is lifted off), "a change" means a change of
**content**: `Board.contentHash()` -- every occupied cell's type, facing,
footprint offset and flags, a Source's value and a belt's seed value, but
**not row ids** (putting a selection back where it was can take different
rows) and not gate channels (rewritten every tick). The reference is the
first stable board after the press, so deselecting in place keeps it and
moving the selection, any other edit, an undo or a load resets it (labels
are not content). `Recorder.setSelection()` syncs the sim and reconfigures
at once rather than at the next tick -- configuring against a sim that had
not yet seen the lift read rows the lift had freed. Tested: the hash
survives a lift and put-back, ticking and a label, and moves with a moved
machine or a Source's value; the recorder takes exactly the touched runs
and gates.

**A slow tick rate must not kill the worklet.** At 5 tps one tick lasts
200 ms, longer than the skip threshold (3 × 60 ms latency): starting
playback took the only queued tick, and the skip test, on the depth
measured *before* that, `skip()`'d an empty queue -- a throw, and an
AudioWorkletProcessor that throws is silent for good, so sound came back
only by switching it off and on. Now the lag is measured after the start,
a skip needs a queued tick, `skip()` returns on an empty queue and keeps
the newest tick, and the worklet catches any throw, stops the synth (it
restarts on the next ticks) and posts `{type: "error"}`, which main.js
logs. Pinned by a test streaming 1000 → 5 → 10 → 2 → 1000 tps that
asserts no 100 ms window goes silent.

**Slow rates used to ignore the latency dial.** The queue's depth was
counted in whole waiting ticks, which cannot tell a backlog from the next
tick not having come yet, so the fix above gave it a floor of 1.5 ticks
(`max(latency, 1.5 / rate)`): 300 ms at 5 tps, 750 at 2, whatever the
dial said, and the meter read only 200 or 400 (one or two ticks). Dating
each tick on arrival removed the floor: the lag is a time, not a count,
so it reads the latency right through a tick. Two details make it steady
at 1-2 tps, each found by a swing of about ±100 ms there: the lag is read
off the next tick **at normal speed** (so it answers to the speed at
once), and the speed **holds while nothing is queued** -- the lag is then
the playing tick's, already history, and steering on it wound the speed
up. Measured under node with arrivals jittered 3 ms, posts every 5 ms and
4-block render bursts: within a few ms of the dial from 1 to 20k tps,
speed within 0.95-1.06; at 20 ms latency it ran dry once or twice in 25 s
below 10 tps. `tests/audio.test.mjs` holds every tick to the dial ±6 ms
at 20, 60 and 250 ms and 1 to 1000 tps (mutation-tested: the old floor,
the speed steering with nothing queued, and undated batches each fail it).

**The queue's lag cap scales with the tick.** It drops the oldest ticks
past 1 s queued, which at 1 tps is one tick -- the one waiting behind the
tick playing, so the drone moved every other tick. The cap is at least 2
ticks. Pinned by a test that every tick plays at 0.5, 1 and 2 tps.

**Hold on underrun** (off by default): when the queue runs dry, the voices
hold where they are instead of releasing, and playback picks up the moment
ticks arrive, with no refill wait. A hold gives up after `HOLD_MAX_S`
(0.5 s); a pause is still a stop. It is the realtime remedy for stutter at
busy moments; baking is the thorough one.

### Button clicks

[audio-keys.js](audio-keys.js): a press (a finger landing on a button) and
a release (leaving it) each play a click evoking a mechanical keyboard
switch -- white noise under an attack/release envelope, rung through a
short two-pole resonator at the **tone** (the tick), plus a sine at 0.3×
the tone under the same envelope (the keycap's pop). Release is
exponential, -60 dB at the release time, where the click ends.

- **A finger's press is not a tick sound.** `pressButton()` in main.js
  sends `{ type: "key", down }` straight to the worklet
  (`audio.keyClick()`) and the synth adds the click from the next block,
  outside the ticks' queue and latency, so it is heard paused or playing,
  with sound on.
- **A script's press is**, so it is heard wherever the script plays: the
  editor's follow preview, a presentation, and a video's soundtrack. All
  four places a script's inputs are applied (the mirror's follow, the
  worker, a video's frames and its soundtrack clones) go through
  `applyInput()` in script.js, which tells the sim's audio recorder of a
  press the button took (`Recorder.key()`, or the worker's
  `AudioTap.key()`). The recorder files it under the tick it lands on (it
  is made before the step, so `pre()` takes it) as `[tick index, down]`
  pairs (`ke`) in that tick's batch, through `take()`, `ingest()` and
  `flush()`, and the synth clicks it in `nextTick()` at that tick's own
  sample (`KeyClicks.trigger(d, delay)`: `logAt` in the realtime block
  walk, `keyAt` where `render()` applies a tick). So it sits on the tick
  grid with the rest of the sound, in a bake to the sample; a backlog the
  realtime synth skips takes its clicks with it. The button dials are still
  `REALTIME_ONLY` for the Bake dialog's staleness (a plain bake has no
  script), though a video's soundtrack now uses them.
- **Audio > buttons**: press gain, tone, attack, release, and the same four
  for the release. They ride saves and presets like any dial but are
  `REALTIME_ONLY`, so changing them never makes a bake stale.
- A click is the same every time (a per-click xorshift); at most 32 overlap.

`tests/keys.test.mjs`: heard in the first block with nothing ticking, over
by its release time; each half answers only to its own dials; repeatable,
and two at once add; the folder's dials and the bake key.
`tests/button.test.mjs` holds a script's clicks: in a bake the press and
the release each start exactly on their tick's sample, and a press no
button took is silent; through a `SimHost` with an audio tap, the main
thread's recorder ingests each under its tick, the bake synth clicks there
to the sample, and the realtime block renderer hears both about six ticks
apart (its playback speed steers, so not to the sample). Mutation-tested:
the recorder not told, the tap's `take()`, `ingest()` or `flush()`
dropping the presses, and the offline click placed at the block's start
each fail it.

### Realtime at high tick rates

Above about 20k tps the realtime sound hiccuped where a bake of the same
ticks did not. Two causes, both fixed, and neither touches a bake:

- **The synth's cost grew with the tick rate.** Realtime playback cut
  every 128-sample block at every tick boundary and ran every voice's
  setup for each piece -- at 20k tps a piece every 2.4 samples, at 100k
  every sample -- so the voices' setup, not their samples, was the cost.
  `renderBlock()` walks the block's ticks first, applying them at the
  same samples and logging each voice's on/off changes with their
  offsets, then renders each voice over the whole block, switching at its
  own change points: O(voices + changes) a block instead of O(ticks x
  voices). In Node, per 128-sample block (budget 2.67 ms):

  | board | rate | per tick | by block |
  |---|---|---|---|
  | `cpu.npz` | 20k | 0.32 ms | **0.21** |
  | `cpu.npz` | 100k | 0.79 ms (worst 2.64) | **0.30** (worst 0.46) |
  | `test` | 20k | 0.34 ms | **0.20** |
  | `GameOfLife_SLOW` | 20k | 0.62 ms | **0.48** |

  What remains on Game of Life is real work a bake does too: applying
  6,386 runs' bits a tick, and scheduling each jittered click.
- **Ticks reached the synth once a frame.** The worker's ticks went to the
  main thread in each frame's delta and on to the synth from there, so a
  frame's gap plus the audio thread's own bursts (3-4 blocks at a time in
  Chromium) had to fit in the latency. They did not always: `test`
  carries a 20 ms latency in its save, and with frames 17-48 ms apart it
  ran dry about three times a second, at **any** tick rate. Now the main
  thread hands the worker a port into the synth (`audio.js tickPort()`,
  the worklet's `tickport` message) and the worker posts its tap's ticks
  down it every `AUDIO_POST_MS` (5 ms) and on every delta request; a
  pause sends the last ticks and then `stop` down the same line, so
  nothing arrives after it. In the browser, `test` went from 14-54
  underruns per 5 s to **none**, at 1k, 20k, 100k and 1M tps. Configs
  still come from the main thread, on the worklet's own port, so the two
  are not ordered: configs and tick batches both carry the recorder's
  generation, and the synth drops a batch from another one.

**Muted belts cost nothing.** With the belt gain at 0 -- and the falsy
belt gain too while truthiness is on (`beltsMuted()` in audio-params.js)
-- no run is a candidate: the recorder (and so the worker's tap) records
no belt bits and ships none, the sim skips the audio's per-run work, and
the synth keeps no voices and walks no bits (`dropVoices()`). Each voice
would only ever have added exactly 0.0, so the sound is **bit-identical**
to before -- checked end to end against the previous commit's sim,
recorder and synth on `cpu.npz` and `GameOfLife_SLOW`, at 240 and 40k
tps, realtime and offline, with truthiness and with vibrato and noise:
not one sample differs. Unmuting reconfigures, and the next tick voices
every run active then. Before, a muted belt cost everything a sounding one
did. Per 128-sample block at 40k tps (budget 2.67 ms, Node):

| | sounding | muted, before | muted, now |
|---|---|---|---|
| `GameOfLife_SLOW` | 0.59 ms | 0.59 | **0.25** |
| ...with vibrato | 0.89 | 0.86 | **0.25** |
| `cpu.npz` | 0.16 | 0.15 | **0.02** |

And the recorder's share of the tick, on `cpu.npz`: +46% sounding, +27%
muted; the belt bits shipped (up to 32 MB/s on Game of Life at 40k tps)
go to nothing. **Muted gates already cost nothing**: `clicks()` returns at
gain 0 and a silent resonator is skipped. `tests/audio.test.mjs` holds
both halves: muted sounds exactly like no belts at all, with no voices;
and a sounding, muted, sounding round trip voices the same runs as a
synth never muted (mutation-tested: walking the bits while muted, and not
forgetting them on mute, each fail it).

Where a high tick rate's time goes otherwise, on `GameOfLife_SLOW` at 40k
tps: about 0.20 ms a block walking every candidate's bit each tick, 0.26
ms scheduling jittered clicks (jitter 1 times up to 64 clicks per group
per tick separately; jitter 0 is one impulse, almost free -- but louder,
since it adds in amplitude), 0.12 ms for 256 voices -- and **+0.3 ms when
vibrato, tremolo or truthiness is on**, which puts every voice on the
two-oscillator path. The noise exciter measured as free.

**The meter shows "ran dry n · skipped m"** once either happens: the
queue running out of ticks (an underrun: they came late, so raise the
latency or lighten the frame) or a backlog skipped. Counted since sound
was switched on. Its "refused" count could also read -1 after an underrun,
since `gatesOff()` zeroed the count and left each run's refused flag set;
it clears both now.

**It is the same sound, to the bit**: the per-tick renderer is kept as the
reference (`synth.batch = false`), and `tests/audio.test.mjs` renders a
real save's ticks both ways from 30 to 100k tps and compares every sample.
That took moving one thing in the reference: realtime now frees finished
voices at the end of each render call rather than at tick boundaries
inside it, so a refused run waits up to a block for a voice. (A bake still
frees on tick edges; its exactness is about chunking, not this.) Three
more details the walk needed: a voice allocated mid-block runs silent from
the block's start with its phase wound back to 0 at its offset; a click
due "now" lands at its tick's sample, not the block's first; and the click
pool **grows** (to 2^20), since a block schedules all its ticks' clicks
before any play -- 300k tps of 64 fires a tick is 51k clicks a block. One
deliberate difference: with a space, a voice's gain glides once a block,
not at each tick boundary, which the test holds to under 0.1% of the
signal. Mutation-tested eight ways (a change logged a sample early, a
run's off not logged, the phase not wound back, either kind of click at
the block's start, the start tick ignored, voices never switching
mid-block, the pool not growing): each fails it -- three only once cases
for unjittered clicks, a start tick and a click burst were added. The
direct line is mutation-tested in `tests/worker.test.mjs`: the new tap's
wake, audio left in the deltas, no send on a request, the stop before the
last ticks, the synth ignoring the generation.

### Chunked audio

With the worker ticking a FastSim (see "The fast tick"), audio comes from
[chunktap.js](chunktap.js) in **chunks** of ticks, not ticks: about half a
millisecond of playback each (`CHUNK_HZ` = 2000 a second, so C = rate / 2000
ticks, at least 1). The per-tick tap wrote a row of bits a tick, one per
candidate run -- at 600k tps over a hundred words of mostly zeroes a tick,
written, shipped and walked, for a synth that plays one sample every ten
ticks. That was what audio cost: with sound on, BottomFeeder ran at
**111k tps** in Node (the old Sim and recorder) and now runs at **459k**
(584k with sound off); in headless Chromium with sound on, 110-150k before
and **450-530k** now. Per chunk the tap sends:

- **each run's active ticks**: for every candidate active in the chunk, on
  how many of its ticks (`di`, `dv`, `doff`);
- **the fires in bins**: per group (and falsy half), the fires' summed gains
  in B bins through the chunk (`s0`, `s1`, `s0F`, `s1F`) -- one bin a tick
  while a chunk is at most `BINS` (32) ticks, else 32 of them;
- the truthiness flips and a script's presses, by chunk.

The synth takes a chunk as one of its ticks at the chunk rate, so its clock,
latency, queue, skipping and start tick needed nothing new; a batch carries
`per` (ticks a chunk) and `tickRate` (the sim's own rate, which pitch
tracking and steady gates follow, where everything about playback follows
`rate`, the chunks').

**Which ticks a run is active on is worked out from events, exactly.** The
recorder's rule is "it pushed or popped, or its newest item moved", asked
every tick. Between events the newest item moves on every step until it
rests and never after -- both terms of the closed form only grow, and the
position is their min -- so a run is active on `[t, until)` from an event at
step t, `until` the first step that leaves it still (`FastSim.restStep()`:
the later of its entry plus its packed place over the speed, and the last
pop plus spacing over speed). Its activity is a union of those intervals and
a chunk's count is their overlap with it: O(1) per push or pop, O(runs
active) per chunk, one comparison per tick. (`Sim.restTick()`, the
afterglow's version, is a tick later in its first term; the bits say
`restStep()`'s.)

**The drone plays a run's fraction of the chunk.** A voice's target is now a
number: 1 attacks and 0 releases exactly as before, and a fraction f heads
for atk.f / (atk.f + rel.(1 - f)) at rate atk.f + rel.(1 - f) (`dutyEnv()`):
what an envelope switched on and off faster than it can follow does on
average. Measured against the true on/off signal stepped 64 times a sample,
it is within 0.3% on periodic, bursty and random patterns, with attack
faster or slower than release. **The per-tick renderer is not**: it samples
a tick's state at sample boundaries, so a run on one tick in ten read 0.42
at 20k tps and 0.62 at 400k where the true envelope is 0.47. That aliasing
is why real boards' drones come out 0.5-2 dB louder in chunks than in
ticks: the chunks are the faithful ones.

**The clicks keep their timing.** The first version scattered a chunk's fires
at random through it, and it was wrong two ways at once. Loudness: the
per-tick renderer played a tick's fires at one sample, where they add in
amplitude, and how much that adds depends on how the fires bunch from tick to
tick -- several dB, and different at every rate (-2 dB at 100k, -7 dB at
400k). Worse, timing: at these rates the clicks *are* the machine's fire
density at audio rate, so a loop that fires every half millisecond rings as a
2 kHz tone, and scattering destroyed it. Two corrections from expected-power
arguments overshot and undershot in turn, because the resonators reject the
DC that most of the collision power is. Binned, the synth plays each bin
exactly as it played a tick (`binClicks()` -> `clicks()` at the bin's place,
its jitter in ticks, its hash seeded by the bin's first tick): **within 0.04
dB of the per-tick clicks from 10k to 400k tps**, and at a tick a bin the same
impulses, correlation 1.0000 offline.

Details that are load-bearing:

- **A chunk closes at the end of its last tick's step** (`post()`), not at the
  start of the next one: otherwise a batch taken between frames lacked the
  last tick, so at one tick a chunk it ran a tick behind the recorder's.
- **A rate change closes the open segment**: its whole chunks as one batch,
  the partial chunk as a batch of its own whose `per` is its own length
  (`setRate()`), its bins re-laid for that length. A batch plays at one
  rate. The worker calls it on `rate` and `play`, after sending what ran.
- **The duty walk visits candidates in the bit walk's order** (`dutyWalk()`:
  by word, high bit first, on and off interleaved). The first version turned
  all the chunk's runs on, then the rest off, which under the voice limit gave
  the voices to different runs.
- **Chunks need the direct line.** The main thread's Recorder, which takes the
  per-tick tap's ticks when there is no line (the tests' default), does not
  read chunks, so without one the worker ticks Sim. New gains alone (the
  camera moving under camera-aware audio) update the tap in place
  (`setGains()`): a FastSim compile is ~10 ms, too much for every pan.

`tests/chunk.test.mjs`: **at one tick a chunk the tap's counts are the
recorder's bits, tick for tick**, and its fires, bins and flips, on five
saves and two other belt constants; at any chunk size each count is the
number of that chunk's ticks the recorder set the bit on, and each bin its
ticks' fires; a tap started mid-run; the partial chunk at a rate change.
Then the synth: **at one tick a chunk it renders chunks to the bit as it
renders ticks** (voice limit, detune, jitter 0 and 2, truthiness); the clicks'
loudness against the ticks' at 10k-400k tps (steady gates and jitter 0
among them) and their correlation at a tick a bin; the drone against the
ideal envelope; pitch tracking by the ticks' rate; and the worker choosing
chunks only with a line. worker.test.mjs's direct-line tests now read chunks
(at 30 tps, one tick each, still compared bit for bit with the reference)
and check a chunk batch's two rates agree. **Mutation-tested, 22 ways**,
every one caught; two passed at first -- a change of fraction never applied
(no fixture changed a run's fraction while it stayed on) and pitch tracking
by the chunks' rate (the test's pitch hit the synth's ceiling either way) --
hence the "90% then 10%" pattern and the gentler tracking. One trap worth
knowing: the first click test passed **vacuously**, at exactly 0.000 dB --
the rig dropped the recorder's config message, so neither synth made a
sound; the tests now assert that something did.

**Bakes and video soundtracks are chunked too** -- they run this same path,
the FastSim and its tap, offline (see "Baking" and "Video").

### Baking

**Bake audio…** (Audio folder) opens a sheet: seconds (default 30, at most
300) and ticks per second (default the current rate), **Bake**, **Cancel
bake**, **Play / Pause** and **Download WAV** (16-bit mono). Play / Pause
plays the baked buffer on its own -- the simulation untouched -- from where
it was paused, from the start once it has played through; on the sound's
context, or one made in the tap when sound is off. Closing the dialog, a
new bake or Play on the board stops it. [audio-bake.js](audio-bake.js)
renders the stretch ahead of time with no frame budget and no deadline:
the same recorder and the same synth, the synth **offline** (no latency, no
speed control, no skipping), fed every tick before it renders their
samples. About 0.6 s for 4 s at 240 tps on desktop; most of the cost is
ticks, so 10000 tps is far slower to bake than 240.

- **It starts with a Reset and keeps that state** (`Sim.clone()`), and
  while the bake is live **Reset restores it** (`Sim.restoreFrom()`)
  instead of re-deriving. A rebuild renumbers the runs, alternating scan
  order, and the numbering decides the belt phase's order, so only the
  same state is sure to replay the same ticks. With no bake, or after an
  edit, Reset is the desktop's as before (`check_web_sim.py` is unaffected).
- **It runs on a clone**, in 25 ms chunks with a yield between, so the live
  board is untouched and the page stays live. A clone copies the entity
  table and each run's ring and counters; everything derived (gate table,
  edges, cell maps, the grid) is shared, since a clone never rebuilds. An
  edit or a new board cancels the bake.
- **Warm-up**: the synth runs from about half a second (attack + release)
  before the start tick, so the bake starts with the voices a realtime run
  would have.
- **Playback**: while the live sim is in the baked stretch, at the bake's
  rate, with the same dials (`bakeKey()`: everything but latency and hold),
  the buffer plays straight to the destination -- no queue, so only the
  output's own latency -- and **the audio is the clock**: each frame steps
  the sim to the tick being heard (context time less `outputLatency`), with
  a 100 ms step budget, so a busy frame drops frames rather than drifting.
  Leaving the stretch, pausing, or the bake going stale hands back to
  realtime (a small skip, accepted). The meter's last line says which bake
  exists and why it is stale.
- **It runs the live path** (`FastBake`): a FastSim compiled from the clone,
  heard by a chunk tap, its chunks fed to the offline synth -- so a bake
  sounds as live play does, and costs what the fast tick costs. The per-tick
  bake (Sim and the recorder) is kept as `bakeAudioSim()`, `engine: "sim"`:
  the reference, and the path for a board the fast tick cannot run.
  Measured in Node: 0.5 s of `cpu.npz` at 100k tps 1.43 s -> **0.24 s**;
  0.5 s of BottomFeeder at 300k 3.93 s -> **0.47 s**. Offline the synth
  places chunk x at `x * C * sr / rate` (the per-tick bake's own sum at one
  tick a chunk), and under a timeline through each chunk's first tick
  (`cStart`), since a rate change closes a chunk early.
  `tests/bake.test.mjs`: **at one tick a chunk the fast bake is the per-tick
  bake to the bit** (truthiness, detune, a start tick and fade, a voice
  limit, a moving spatial weighting); above it the clicks within 0.3 dB and
  the mix within 3 (measured 0.01); under a gliding timeline the right
  length and as loud, window by window; and at least twice as fast.
  Mutation-tested 9 ways, 7 caught; the two that pass are below the
  float32 output's last bit (the gates' gains as float32, the order of a
  bin's amplitude product) and are documented as not load-bearing.
- **New spatial weights are rendered up to, then sent.** The synth applies a
  `space` message the moment it arrives, but a bake rendered only every
  25 ms of work, so a soundtrack under a moving camera took each new
  weighting early by however far the bake had got -- the result depended on
  the machine's speed. Both paths now render what is fed before sending
  new weights (`Recorder.beforeSpace`, `FastBake.step()`).
- **And the per-tick bake labelled them 1 tps.** New weights flush what the
  recorder holds at `lastRate || 1`, and a bake set `lastRate` only at its
  first periodic flush, 25 ms of work in: a camera-aware soundtrack's first
  ticks went to the synth as one tick a second each, and played that way.
  Found by holding the fast bake to it; `rec.lastRate` is now the bake's
  rate from the start.
- **A bake is the same to the bit however it is chunked**, which took three
  fixes in the synth, all inaudible but each a real dependence on where a
  render call ended: offline, tick k starts at sample `round(k * sr /
  rate)` from a sample count rather than an accumulated float; finished
  voices are freed only on a tick boundary, **after** the span is rendered
  (a refused run given the freed slot mid-loop was rendered over the whole
  span, starting before its time); and a dead click is flushed to zero per
  sample rather than at span ends. Found by baking twice and comparing.

### Audio settings in the save

Every save carries the dials and the Bake dialog's seconds and rate under
its own `audio` key: a JSON string in a 0-d array, the same shape as
`annotations` (`audioRecord()` / `parseAudio()` in audio-params.js). The
desktop ignores a key it does not know, so it still loads these files; it
does not write the key back, and is deliberately left that way.

- **Loading a save with settings applies them** over the dials and shows
  "audio settings loaded from this save" in the meter for a few seconds.
  **A save without them** (the bundled ones, anything older) leaves the dials
  as they are. Either way `board.audio` then becomes the dials in front of
  the player, so the next save writes them.
- **A dial change is a change for the autosaves**, like a label edit
  (`board.audioRev` is part of the save key, and it sets `edited`), but it
  does not restart the simulation and is not an undo step: a slider drag
  is dozens of changes. Reset audio dials is one more such change.
- **Applying a save's dials is not a change.** Tweakpane's `refresh()` fires
  `change` (it re-snaps the value to the step), so `Panel.applyAudio()`
  holds `applyingAudio` while it refreshes and the panel does not report
  it; without that, merely loading a save counted as an edit and woke the
  autosaves.
- **Cleaned on read** (`cleanDials()`): only known dials of the right type,
  clamped to the panel's ranges; a bad entry costs that dial, a corrupt
  blob costs the settings, never the board.
- The baked audio itself is not saved: memory only, and tens of MB.

### Truthiness in the audio

Audio > **truthiness** splits the sound by the bits above (Sim.truthOn is
on while it is). Off, none of it runs and the synth renders exactly as
before (every existing audio test, the bit-identical bakes included, is
untouched). The falsy dials (Audio > **falsy (truthiness)**) default to
copies of the truthy ones, so switching on changes nothing until they are
tuned; the truthy half is the existing dials. All of them ride saves,
audio presets and bakes like any dial.

- **Clicks**: Audio > click timing > **resonators** (1-16, 5 by default)
  is each group's total. Off, all of them are the group's, as before (at 5
  the layout, the detune spread `detuneAt()` and the hash salts are
  exactly the old ones). On, the truthy half gets `ceil(n / 2)` and the
  falsy half the rest, at least one; each half has its own gain, tone,
  decay and detune, and its own hash salt. The recorder counts a falsy
  fire in `fires[group + 3]`, sent as `f0F`/`f1F` beside `f0`/`f1`.
- **Belts: no extra voices.** A run's voice switches settings when its
  bit changes: falsy gain, waveform, **transpose** (semitones) and
  **brightness** (a low-pass closing up to 7 octaves, on top of the
  distance low-pass). A change crossfades over **belt crossfade ms**
  (0: a cut) between the two oscillators, each computed only while
  heard (`truthRun()`). A newly voiced run starts straight in its state.
- **Only changes cross threads**: the recorder lists flips (`tf`, 2 x
  candidate + bit, with per-tick ends `to`) rather than a second bitset per
  tick, so the busiest stream does not double at high tick rates; the
  config carries every candidate's bit to start from. Ticks dropped or
  skipped still apply their flips. The worker's tap records the same.
- In the block renderer a flip is a change point like on/off (log values
  2/3). It matches the per-tick reference to the bit with brightness open;
  closed, a voice allocated mid-block warms its filter over the block's
  silent start, as the distance low-pass does (under 1%).

### Advanced audio

Audio > **advanced audio** (a switch beside truthiness) shows Audio >
**advanced** and turns on four timbre features. Off, the folder is hidden
and the synth reads none of its dials: every advanced branch is behind a
flag set in `applyParams()`, and `tests/advaudio.test.mjs` asserts the
output is **bit-identical** whatever the advanced dials hold, and also with
the switch on at its defaults. Each feature has a truthy dial set (applied
to everything) and a falsy one (only with truthiness on). The dials ride
saves, audio presets and bakes like any dial.

- **Falsy envelope** (`attackMsF`, `releaseMsF`): a falsy run's own attack
  and release, sluggishness included. The envelope runs at the pace of the
  half it is heading for (`vAtkF`/`vRelF`, equal to the truthy ones
  otherwise), so e.g. truthy runs sustain while falsy ones pluck.
- **Pulse wave** (`beltPulse`, `beltPW`): blends the sine/tri/saw table
  toward a mean-zero pulse of the given width -- a square at 0.5, nasal
  below. Only the table changes (rebuilt when the dials move), so it costs
  nothing per sample.
- **Tremolo and vibrato** (`trem*`, `vib*`: Hz, and depth -- a share of
  the gain, or semitones): per-sample gain and pitch factors for each half,
  computed once per span (`lfo()`) as a function of the **absolute sample
  clock**, so how the rendering is split never changes them; then every
  voice multiplies by them. With either on, voices take the two-oscillator
  path (`truthRun()`) even with truthiness off. A voice allocated mid-block
  winds its phase back by the pitch it would actually have advanced, or
  the block renderer drifts from the per-tick reference under vibrato.
- **Noise exciter** (`clickNoise`, `clickNoiseMs`): a share of each click
  becomes a burst of noise into its resonator, decaying over the dial's
  time, scaled to about the impulse's loudness -- a "tsk" rather than a
  ping, and with a long burst a snare-like wash. Each resonator has its
  own noise generator, so a bake is the same however it is chunked;
  resonators with no noise take the old loop.

`tests/advaudio.test.mjs`: off and at defaults bit-identical; with every
feature on, a bake chunked two ways identical and the block renderer equal
to the per-tick reference; the pulse's duty cycle; tremolo's dip and
vibrato's spread of periods; a noise burst still ringing where an impulse
has died; and a falsy run's own attack. Mutation-tested: the noise read
while off, and the vibrato wind-back dropped, each fail it.

**Presets** (Audio > presets; [audiopresets.js](audiopresets.js)) carry a
sound between saves: the same record a save holds (every dial, the scale
included, and the Bake dialog's seconds and rate -- not the switch, the
audio selection or the region), kept under a name in this browser
(`gates.web.audioPresets.v1`) and exported or imported as a tagged
`.json` file. A preset stores **every** dial, defaults filled in, so
loading one sets the whole sound rather than only the dials it recorded.
Loading is a dial change like any other: it lands in the board's record,
so the next save carries it. Importing applies the file at once and keeps
it in the list under its own name (asking before replacing one). Cleaned
on read with `cleanDials()`, like a save's. `tests/audiopresets.test.mjs`.

Two practical notes: the `AudioContext` is created and resumed **inside the
tap** (main.js `setAudio()`), before the dynamic import, since iOS will not
start one made after an await; `navigator.audioSession.type = "playback"`
is set where the browser has it, or the iPhone's silent switch mutes it.
The sound button **blurs itself** after a tap: otherwise the next Space
(play) toggled audio off again.

`tests/audio.test.mjs`: the octave rule and rate tracking by zero
crossings; silence when idle; the buzz's period is the tick's; the start
threshold and run-dry release; the skip; the voice limit (refusal and
reuse); stop; the groups; the recorder on `cpu.npz`; the start tick and
fade; hold on underrun; sample-exact ticks offline; the WAV header; and a
real bake -- the live sim untouched, two bakes identical, and
`restoreFrom()` replaying the same ticks; the length window (and that
changing it reconfigures); the per-length gains, live; and the low cut. Mutation-tested:
recording the forecast, never reusing a freed voice, and a wrong pitch law
each fail it.

## Look: background, corners, chevrons and bloom

View > **look** (per player: the panel's preferences, and in a
presentation's views like the rest of View; not in saves yet), with
**Reset look**:

- **background**: the board's colour (`COL.bg`; the void outside the board
  and the grid lines are unchanged).
- **corner radius** (cells, 0..0.5): machine bodies drawn with `roundRect`
  (`bodyRect()` in render.js), ghosts and the lifted outlines too; 0 is the
  old `fillRect` path.
- **chevron opacity**: belts', underground ends' and the control overlays'
  chevrons alike (`strokeChevrons()`).
- **bloom intensity** (0 is off), **cutoff** (luminance 0..1) and
  **radius** (1..8 levels). [bloom.js](bloom.js) is the one piece of WebGL2
  in the app -- Canvas 2D can blur but not threshold -- imported only once
  the intensity is raised; without WebGL2 the bloom is simply off. It has a
  canvas of its own, never shown: render() calls `onWorld` at the point
  where the board is drawn and the editing marks are not; the 2D canvas is
  uploaded, bright-passed (a soft knee about the cutoff) to half size,
  halved down a chain with a 13-tap filter and summed back up with a tent,
  and the glow drawn into the 2D canvas with `"lighter"`. So selections,
  frame boxes, the audio box and the screen-space text (Source values, item
  numbers, notes, layer labels) draw crisp over the glow and never glow
  themselves. A plain luminance cutoff, by choice: the player makes what
  should glow the brightest thing on screen (the chevrons, `#bdc2d1`, are
  bright -- chevron opacity is the usual lever). Video frames use a second
  instance, so a recording glows as the screen does.

## Motion blur

View > look > **motion blur** (samples per render, 1..64; **1 is off**):
temporal supersampling. Each frame shown is the mean of k renders spread
over the span of sim time the frame covers, each at its own tick and its
own camera, bloomed once at the end -- a model of a real exposure rather
than a smear filter. For video above all, and for realtime on a machine
that can afford k renders a frame. Per player and in views (presets,
presentations), like the rest of look. [mblur.js](mblur.js) is the timing
(pure, `tests/mblur.test.mjs`), [blur.js](blur.js) the averaging.

- **Off is the old path, not a cheap version of the new one.** At 1,
  paint() takes exactly its old branches, no accumulator is created and the
  worker cuts nothing (`W.blurG` 0); the only additions are a number
  compared per frame and render.js's `part` tests. Measured in the
  browser: with the setting at 1, zero accumulators exist and zero frames
  take the blur path.
- **What is blurred**: the board -- belts, machines, items **and their
  numbers** (they move), status colours and afterglow (each sample is
  coloured at its own time), the pixel overlay. **What is not**: ghosts,
  the selection, frame and audio boxes, vector marks, Source values,
  notes, index badges and layer labels, drawn once, sharp, over the mean
  from the frame's final state (render.js `part: "board"` /
  `"overlay"`). A paused board with a still camera draws ordinarily.
- **Bloom is taken from the samples without their numbers.** Item numbers
  never glowed (they were drawn after bloom), so with bloom on each sample
  is captured twice -- before its numbers (render.js `onCapture`) and whole
  -- into two sums: the frame is the whole sum's mean, and the glow is
  taken from the other's (`Bloom.apply(ctx, params, source)`). Bloom off,
  one capture per sample.
- **Averaged in floating point and linear light.** Each sample is uploaded
  to a WebGL2 texture and added into a half-float buffer, sRGB decoded
  before and encoded after. Canvas alpha would round every step to 8 bits
  and band by 64 samples; sRGB averaging would darken a bright item
  smeared over the dark board. Needs `EXT_color_buffer_float`; without it
  motion blur is off (a console warning), as bloom is without WebGL2.

**Where the samples sit.** A **video** knows each frame's time, so frame
f's samples end on the frame's own tick and step back evenly through it,
`T_f - (k-1-i) * span / k` (`frameSampleTimes()`): the last sample is the
frame, so the blur trails motion and adds no lag; frame 0's do not reach
back before the video's first tick. The camera moves **per sample** --
`frameBox()` at the sample's fractional frame -- so a fast zoom blurs the
whole picture, as a real shutter would.

**Realtime** cannot do that: the worker ticks ahead on its own clock and
the screen sees its state once a frame. So the samples sit on a fixed
**grid** of sim time, `m * g` for whole m, with `g` a frame's ticks over k
(`gridSpacing()`: rate x the smoothed frame interval / k, resent to the
worker only when it moves by a tenth). The worker **cuts its delta at the
grid's ticks** (`isCut()`, in `SimHost.slice()`): each cut is a delta of
its own, and a reply carries the slices ahead of the delta (`d.chunks`).
The screen holds them (`W.queue`) and, for each grid point in the frame's
span (`gridSampleTimes()`: `(S, E]`, S what the last frame showed),
applies the slices up to that tick and renders -- so **every sample is a
real state**, never an extrapolation, and the forecast animates each one's
fraction of a tick as usual. The camera is interpolated from the last
frame's to this one's (`lerpCam()`: centre linear, zoom geometric), so a
pan blurs too -- and while paused, a moving camera takes k samples of the
one state.

- A frame that runs long holds more grid points; past 2k they are thinned
  evenly, keeping the newest. A frame with **no** grid point in its span
  (the worker's next delta had not come) shows the last frame's mean again
  (`MB.held`): a sharp frame among blurred ones reads as flicker -- 3 frames
  in 10 did in headless Chromium before this, none after. Only while
  playing and only for the same board revision, canvas size and camera, so
  an edit or a pan is never shown stale.
- Both sides compute a grid point as the same `m * g` in doubles and the
  worker tests the neighbouring m's with that very `floor()`, so they agree
  on the tick to the bit rather than by algebra that could round the other
  way. A slice cut on an old grid (g just changed) is still applied in
  order; its sample is drawn from the latest state at or before its tick.
- At most `MAX_CHUNKS` (256) slices wait between replies; past that the
  worker stops cutting and the changes ride the next slice. Merging is
  safe, dropping would not be -- a delta is only what changed since the
  last.
- **The main thread** (worker off, or a baked soundtrack playing) steps the
  mirror to each grid point itself, inside its usual frame budget, and
  draws there; what does not fit is dropped as before.
- The audio flush, the tick counter and the Status readout run after the
  samples, so they see the frame's final state as always.

`tests/mblur.test.mjs` holds the realtime claim: the worker runs its real
loop on a fake clock with the grid on, and at **every grid point** the
mirror, stepped through the slices, is checked against an ordinary Sim
stepped to exactly that tick (every ring, counter, anchor, channel and the
Pixel screen) -- at grid spacings of 0.4, 1, 7.5 and 40 ticks on
`cpu.npz`. Mutation-tested: no cuts fails all four; cutting a tick late
fails the two coarse grids (at 1 tick or less every tick is cut anyway,
so it changes nothing there). Plus the pure parts: cuts against a brute
force over 5000 ticks at nine spacings, the span and its thinning, a
video frame's times, the camera lerp. In headless Chromium every path ran
without an error -- worker, main thread, bloom (both sums filled), a
paused pan, a video frame -- and a video frame of a moving run at 3 ticks
a frame came out smeared along the belts with the machines sharp.

**Cost** is k renders a frame, plus an upload and a blend each: in headless
Chromium's software GL a whole-board frame at 16 samples is a few frames a
second. That is why it is a slider: a video does not care, and a
realtime view wants as many as the machine affords.

## Light: lamplight and headlights

View > light ([lightboard.js](lightboard.js); dials in
[lightparams.js](lightparams.js)): the board in the dark, lit by its own
machines and items, with real shadows. Off, nothing is loaded. **WebGPU
only**: without it, one toast, and the board draws as usual.

**The solver** ([hrc.js](hrc.js), "HRC") gives every pixel of a square map
the light reaching it from all round, exactly and with no noise, in time
that does not depend on what is on the board. Its header has the method:
reciprocal radiance cascades, after OrionReed/radiance. That repo has **no
licence**, so ours is written from the maths; copy nothing from it. Ours has
three things more: lamps that are **aimed**, a **sky**, and walls with a
**grain**, which stop light by the way it is going.

- **What is drawn into it** (`Stage`): per map pixel, light given off, how
  fast light is stopped, and an aim. A machine glows by the afterglow's rule
  (`glStatus()`, the same record the GL renderer reads); an item glows in its
  sign's colour, dimmer on a stalled run; belts faintly; a lit Pixel is a
  tile of light.
- **headlights** (0..1) moves the light from "all round" to "ahead": a
  machine's into a lamp at each output port, an item's and a belt's along its
  travel (round a corner, turning with it). It costs nothing: it is only what
  the first rays are given. There are 16 directions, blended.
- **Shadows are shares**: machine, belt and item shadows say how much of the
  light one of them stops, 0 to 1, whatever its size (`stopOf()`), and shadow
  intensity multiplies all three. What a lamp gives off is made up for how
  much of its own light it stops (`giveOf()`), so these dials change shadows
  and not the lamps.
- **A belt stops only what crosses it** (the grain: `sceneD.zw`). Stopping
  light every way, a belt dark enough to cast a shadow put out the headlights
  running along it.
- How a thing looks is kept apart from what it stops (`face`, `low`), so
  relief and machine tops do not change with the shadow dials.
- **What it falls on** is the picture render.js already drew, copied from the
  canvas (`LightBoard.apply()`, after the board pass, before ghosts, pixels,
  bloom and marks). So glyphs, layers and either renderer are lit as they
  are. Lit, the board is drawn on `lightFloor` (light needs a pale floor to
  show on) and without the status colours, which the lamps stand for;
  "keep status colours" brings them back.
- **Machine tops** take the light round about them (`open`, a mip chain of
  the light weighted by how open each pixel is), or a solid machine would be
  black. **Relief** is the light's net flow against the slope of machine and
  belt edges.
- **The map** (`lightFrame()`) has whole pixels to a cell and its corner on a
  cell, so panning never makes the light crawl, and reaches a third past the
  screen, so lamps just off it still light it.
- **Resolution** (`lightPlan()`): "auto" spreads a map of 512 pixels over the
  screen, rounded down to whole pixels a cell, so its detail falls in steps
  as the view widens. "auto (high)" and "auto (max)" use 1024 and 2048 and
  round to quarter pixels (the corner then on every fourth cell, so a pan
  still moves it by whole pixels). A number of pixels a cell is kept to at
  any zoom, by the size of the map, up to 2048; past that it is the finest
  that fits. "in videos" may differ from the screen: `lightRes(key)`.
- 2048 is the limit: one pass more would be over WebGPU's count of
  workgroups. A map there is no memory for is halved, for good
  (`LightBoard.size()`), and a video makes its map before its first frame
  (`videoLightReady()`) so none is lit by a map that failed.
- **It solves again only when something moved** (`solveKey`). A paused board
  is laid over again, not solved.
- **Zoomed far out** (a map past 256 cells; 2048, but for the coarse autos) items are not placed: a run
  shines by how full it is (`runs[].z`), at about the same brightness.
- **Motion blur** lights the frame's mean once, not each sample. Videos have
  a LightBoard of their own. A layer that is not active shines at 8%.
- Memory is about 20 / 85 / 356 / 1424 MB at 256 / 512 / 1024 / 2048.
  Settings from before `lightRes` had the map's width, `lightSize`
  (`fromOldLight()`).

**Read-back**: where a WebGPU canvas takes its device down (headless
Chromium), the picture is read back and shown a frame or more late instead
(`readback`). Every picture taken by the checks came that way, so **the
canvas path is only ever exercised in a real browser**; and a video there
would be late too. The lost device takes WebGL down with it, so a check sets
`gates.light.readback = true` before switching the light on.

## Die shot

View > **die shot** draws the board as a photograph of a silicon die under
a reflected-light (metallurgical) microscope. It is a mode of its own, for
stills and export: the wiring is static, the way a real chip's is (no
chevrons, no direction), and items are off unless **items overlay** is
ticked. Every dial is a View key (`DIE_DEFAULTS` in
[dieparams.js](dieparams.js)), so they ride presets, presentation views
and the panel's preferences, with sub-folders for illumination, the oxide
stack, metal, topography, layout, wear and camera, and quality. **Reset die
shot** asks first, then puts every dial back and leaves the mode as it is.

**Die shot presets** ([diepresets.js](diepresets.js), the presets
sub-folder) work like the view and audio presets: name and Save, a
drop-down, Load, Export .json, Delete, and Import. A preset holds
**every** die dial except the on/off switch (`dieRecord()` fills any
missing key from `DIE_DEFAULTS`), so loading one leaves nothing behind
from the look before it. Loading the old Process buttons left some dials
alone. The built-ins (Analog 2001, Modern, Vintage NMOS, from
`DIE_PRESETS`) are listed first and cannot be overwritten or deleted.
Their names are reserved, compared without case, and an imported file with
one is kept as "<name> (imported)". Stored in localStorage
(`gates.web.diePresets.v1`). Files are `{format: "gates-die-preset",
version, name, dials}`. `tests/diepresets.test.mjs` covers the record, the
store and the round trip through a file.

**Off it costs nothing.** [dieshot.js](dieshot.js) and
[dieoptics.js](dieoptics.js) are imported only once the mode is switched
on (`dieHook()` in main.js). The tiny `dieparams.js` is always loaded, so
the panel can show the dials. With the mode on, `paint()` skips the GL
board, the bloom's tints and the screen-space labels.

**Two passes, in WebGL2, on a canvas of its own:**

1. **Layout to G-buffer.** Each pixel works out from its own cell which
   layers of a chip lie under it: active diffusion, polysilicon, metal 1,
   metal 2, a passivation opening, gold. It reads them from a per-cell
   `RGBA32UI` texture (`buildCells()`: kind, facing, the side a belt is fed
   from, underground role and pairing, buried spans, a machine's port faces
   and pass axes per cell, its placed footprint, its glyph, and a row hash
   for per-instance variety). It turns those layers into smooth coverages,
   then a colour and a surface height in microns. The G-buffer is RGBA16F
   with `EXT_color_buffer_float`, otherwise RGBA8 with the height encoded.
2. **Shading.** The height's gradient is compared against the objective's
   aperture. A slope whose reflection leaves the aperture (2θ > asin NA)
   reads dark in **bright field** and bright in **dark field**. **DIC** and
   **oblique** show relief. Then the camera: exposure, vignette, stitched
   tiles, sRGB, contrast, saturation and sensor noise. Noise and tiles are
   keyed by the *full image's* pixel, so a tiled export matches one big
   render.

**The colours are physics, not a palette.** `buildLut()` is a thin-film
interference table: for each reflector (silicon, poly, metal under oxide,
bare metal, gold, the scribe lane's bare silicon) and each oxide thickness
up to 3000 nm, it integrates the spectral reflectance of nitride over oxide
over the reflector. It uses a lamp of a chosen colour temperature, the
camera's white balance (von Kries) and the CIE matching functions, and
averages over the aperture's cone of angles. The stack's thicknesses are
the dials, and they decide the hue. The table is rebuilt only when a key
in `DIE_LUT_KEYS` changes (about 70 ms). `reflect2()` is the
allocation-free two-film case the table needs, held to the general
transfer-matrix `reflectance()` by `tests/dieoptics.test.mjs`. A metal
line's index is pulled toward titanium nitride by **anti-reflective cap**,
which is what lets lines take oxide colours, as on real chips.

**What becomes what:**

- **Belts** are metal lines. With **layer per direction**, vertical runs
  are metal 1 and horizontal runs metal 2, with a via at each corner that
  changes layer.
- **Undergrounds** dive through a via stack to a landing, and the buried
  span is polysilicon.
- **Machines** are CMOS gate cells about as complex as a NAND
  (`gatecell()`), one gate per input. A machine with no inputs (a Source)
  gets one gate. The cell runs along the footprint's long side. A GND rail
  and a VDD rail run in metal 1. Between them sit an N diffusion strip and
  a wider P strip, and one poly line per input crosses both strips. **A
  poly line over diffusion is a transistor**, so an n-input cell has 2n
  transistors. The contacts between the gates strap alternately to VDD and
  the output in the P row, which puts the P transistors in parallel. In
  the N row only the two end contacts are wired, to GND and the output, so
  the N transistors are in series. That is a NAND. Each input lands on its
  gate's poly pad through an L-shaped metal-2 route from its port. The
  output bus collects in metal 1 and goes up to metal 2, which routes to
  every output port. The routes are drawn, not placed, so two of them can
  overlap. Ports are metal-2 stubs ending in a landing with a via. Below
  about 3 px of detail the cell fades to a flat tone of each layer.
  **Glyph die art** (off by default) draws the type's glyph in metal 2
  over the cell.

  The **machines** sub-folder sets a **style** and a **wire** scale for
  each of three groups: **logic** (everything else), **control** (Merge,
  Route and Swap; fingers at 1.5 by default) and **sources** (Source and
  Pixel; gold block by default). The group is in the cell texture, `.x`
  bits 30-31 (`GATE_GROUP` in dieshot.js), so the shader picks per pixel.
  **Wire** (0.5 to 3, 1 by default) scales every width inside a machine,
  because thick belts beside thin, sparse cells looked unbalanced.
  **Gate sidewall** (`dieRoundGate`) is the machines' own sidewall width:
  the shader's sidewall is a global, `RAMP`, set to it while a machine is
  drawn. Six styles:
  - **CMOS cell** is the cell above. Gate wire widens its rails,
    poly, contacts, straps and routes, and spreads the gates along the
    cell, until the features merge into a dense block.
  - **fingers** is a power transistor: active diffusion under the
    footprint, source and drain as interdigitated metal-2 fingers off two
    buses, and a poly gate in each gap tied to a gate bus. The inputs
    route in metal 1 to the gate bus, and the outputs to the drain bus.
    Gate wire sets the finger pitch and width.
  - **gold block** is plated gold over most of the footprint, on a
    metal-2 pad a little larger, so a metal rim shows round it. The gold
    has its own `gold` coverage and colour (`R_GOLD`), and a near-flat
    orange-peel texture: rougher heights showed as black squiggles under
    slope shading. Its port stubs are a belt's width, so the belts run
    straight into it. Glyph die art etches the glyph through the gold.
  - **via array**: a metal-2 plate stitched down by a dense grid of vias,
    like a capacitor, with a poly ring round it.
  - **serpentine**: a poly meander resistor. The inputs route to one end
    and the outputs to the other.
  - **loops**: rows of rounded metal-1 loops over stippled diffusion,
    bussed along their crowns. This copies the look of an old
    standard-cell row and is not a circuit.

  Presets store all of these dials. Loading a built-in puts them back to
  the defaults.

**Edges and optics, for the feel of a real photo** (all off by default).
Real edges are etched, not ruled, and the microscope is not perfect:

- **Roughness** and **roughness scale**: one noise field, worked out once
  per pixel (`ROUGH`), is added to every signed distance, so every edge in
  the picture wanders in and out together. Being one field, it costs one
  fbm a pixel whatever is drawn. **Sidewall fuzz** varies the sidewall's
  width along the edge (`RAMP` times a noise).
- **Cell oxide variety**: each machine's own films (active, poly, metals)
  shift by a per-row hash of up to that many nm, so identical machines
  differ in colour. The field round a machine is not shifted: shifting it
  showed every machine's cell square.
- **The optics are a post chain**, four passes: layout (the G-buffer),
  shade (linear light, unblurred, the slope over one pixel), a separable
  Gaussian (across, then down), and the camera (into the canvas). The
  first soft focus was a 3 x 3 tent at an integer stride inside the shade
  pass, and its slope was taken over the same stride, so sidewalls came
  out blocky. Now:
  - **Soft focus** (screen px, a sigma) and **field curvature** (the sigma
    grows toward the rim, per pixel) blur the shaded light, not the
    reflectance and the height, so a sidewall's dark line blurs like
    everything else. Taps are bilinear, at most 24 a side, at a wider step
    once 3 sigma outruns them, so any radius is smooth.
  - The blur pass writes **two** pictures at once (MRT): the focus, and a
    wide **halo** (**halo reach**, a sigma in screen px). **Edge ringing**
    is their difference (`A + ring * 1.5 * (A - W)`): a bright fringe on
    the light side of every step and a dark one on the dark side, now from
    the picture rather than the height. **Halation** adds light from the
    halo where it is brighter than the focus: bright metal bleeds over
    dark field.
  - **Chromatic fringe** samples red and blue at radial offsets with
    filtering, so the fringe is sub-pixel and smooth (it was whole pixels).
  - The camera pass then does the vignette, tiles, sRGB, contrast,
    saturation and noise, as before.
  - The blurs are skipped when soft focus, field curvature, ringing and
    halation are all 0. Radii are in screen px times the render scale (or
    the export's scale), so an export looks like the screen; an export
    tile's apron grows to 3 sigma (`apronFor()`).
  - Without float targets the post textures are 8 bits holding the square
    root of a quarter of the light (`encL`), so darks keep their steps.
  Three post textures plus the G-buffer, which the down pass reuses.
- **Keyboards and buttons** are bond pads, with a passivation opening,
  cracks and, if big enough, a ball bond.
- **Dummy fill** is a lattice of metal squares in the empty field, kept off
  the wires.
- Around the die, which is the board's bounds plus three cells, there is a
  seal ring, a scribe lane whose film thins toward the saw, a jagged cut,
  and then nothing. Dust and stains are drawn only near the die.

**Edges stay legible at every zoom.** A sidewall is **sidewall** cells
wide, or **min edge** device pixels, whichever is wider. A ramp widened
for the zoom is a gentler slope, so its darkness is weighted down by the
widening (`(1/k)^0.5`). Without that weighting, zoomed-out wires were
entirely edge and drew black. Periodic detail (the standard-cell grating,
the fill) fades out between 3 and 6.5 pixels a period (`lodk()`), before
it can alias into moiré.

**Redrawn only when something changes.** The canvas keeps its picture
(`preserveDrawingBuffer`), and `draw()` re-renders only when its key
changes: the board's geometry, the table, the size, the camera and every
dial. An unchanged frame is one `drawImage`. **render scale** renders at a
fraction or multiple of the screen's resolution.

**Export PNG** renders the view on screen at **export scale** times the
screen's resolution, in 2048-pixel tiles with a 4-pixel apron (the
gradient reads a neighbour). Each tile is read back and flipped into one
2D canvas. It is capped at 16384 px a side and 120 Mpx, and the scale is
cut to fit with a toast saying so. The file is `<save>-die-WxH.png`. An export draws no new geometry: it renders the cells the screen's last
draw built. It once passed no geometry key and crashed (`cellsFor()`).

A lost GL context, or a browser without WebGL2, turns the mode into a
toast, and the board draws as usual.

**Not built yet:** the afterglow as emission (lines lighting as they act,
for an animated die), and any thought-through look for items. The overlay
draws the ordinary item discs.

## Video

The panel's **Video** folder renders a stretch of the simulation **offline**
into an MP4: after Fluoddity's Recording tab (`aphid91/fluoddity-web`,
`src/recorder/`), with **mediabunny** (MPL-2.0, vendored unmodified as
`vendor/mediabunny-1.55.1.min.mjs` with its licence, and imported only when
a recording starts). [video-params.js](video-params.js) is the settings and
the camera arithmetic, loaded always and tested in node;
[video.js](video.js) is the recorder, loaded on demand.

- **Settings**: width and height (128-3840, even -- H.264 4:2:0 needs it;
  the first default is the board's size on screen in device pixels),
  duration (1-120 s), **ticks / s** of video, and mediabunny's five named
  quality levels. 60 fps, fixed. The summary line reads "frames · size ·
  ticks/frame", then progress. Persisted with the panel; the end camera is
  per session.
- **Offline, on a copy.** It starts **from the current tick**, on a clone
  of the sim (as a bake does), and draws each frame into its own canvas
  with `render()`, so the frame budget and the live board's playback never
  touch it. The live sim is paused meanwhile, and an edit or a new board
  stops the render. Frame `f` is the state at tick `t0 + f * tps / 60` --
  fractional ticks drawn at that alpha, so a slow tick rate still moves
  smoothly -- stamped `f / 60`, a **computed** time, so a frame that takes a
  second to draw still lasts 1/60 s. `await video.add()` is the
  backpressure (Fluoddity's note): dropping it queues frames until the tab
  dies.
- **Motion blur** (View > look): each frame is k samples over the frame's
  ticks, the camera moving per sample (see "Motion blur").
- **What is drawn**: the board as View draws it -- grid, status colours,
  the pixel overlay (the copy gets its own Screen, starting blank), labels,
  **layers** (hidden ones left out, items included, tints and layer labels)
  -- and never the selection, ghosts or other editing marks
  (`drawVideoFrame()` in main.js; `gateStatus()`/`beltStatus()` take the sim
  to read for this). The layers are the view taken at Record
  (`recLayers`), applied through the same `layerOpts()` the screen uses, so
  the two cannot draw them differently; the copy shares the live board's
  grid, table and lists (an edit stops the recording), so that view is
  exact for every frame. Changing a layer's visibility or sliders mid-render
  does not reach the video.
- **One pass, on the fast tick.** The frames and the soundtrack come from
  one FastSim compiled from the copy: each frame (each motion-blur sample)
  steps it to its tick and writes its state into the copy (`writeTo()`,
  which no longer builds the copy a wake list it never uses) for the
  renderer to read, and with sound the same FastSim is heard by a
  `FastBake` in lockstep, its samples fed to the audio track as they are
  rendered and its last ticks after the last frame. The soundtrack used to
  be a whole separate run of the ticks on Sim, before the first frame. In
  headless Chromium, 1 s of BottomFeeder at 300k tps with sound, 480x480:
  **11.7 s -> 2.5 s**. A board the fast tick cannot run takes the old way.
- **Sound**: with Audio's switch on, the soundtrack starts at the video's own
  first tick (the start tick still silences what comes before it), and is
  fed to an audio track a second at a time beside the frames. AAC, or Opus where AAC cannot be
  encoded (Linux Chromium); H.264, then VP9, then AV1 for the picture, each
  asked of the browser rather than assumed.
- **The camera**: the frame is the largest box of the video's aspect that
  fits the view (`cropBox()`), shown on the board while the folder is open
  -- **including with the whole pane collapsed**, which is how the player
  gets the panel out of the way to frame the shot (it once hid with the
  pane, which defeated that; Audio's camera box still does);
  **Select end camera state** captures the view as it is, drawn dashed, and
  **Unset end camera** drops it. The move runs from the view at Record to
  the end state over **start lerp .. end lerp** (fractions of the video,
  still outside), its speed a trapezoid: **fade in** and **fade out** are
  the ramps as fractions of that window (0/0 constant speed, 0.5/0.5 a
  smooth S; scaled down if they exceed 1). Centre linear, size geometric,
  so a zoom feels even.
- **The file name** is the board's name and a short timestamp, e.g.
  `CPU experiments 11-20 12_07_33.mp4` (underscores, not dots), so several
  takes of one scene do not collide.
- **Saving**, as Fluoddity: the file picker is raised **before any other
  await** in the click (it needs the gesture), and a chosen file is
  **streamed** into (`fastStart: false`, flat memory; `finalize()` closes
  it -- closing again throws); no picker (Firefox, Safari, iPhone) or a
  failed one **buffers** in memory and downloads at the end; Cancel in the
  picker records nothing. **Cancel recording** keeps what was encoded: a
  partial video is still a video.

**The dry run**: with an end camera set, pressing play flies the view along
the path a recording started now would take, to tune the start view and
the fades without rendering. The view at the press is the start, and the
**tick on screen** picks the frame (frame f is tick `t0 + f * tps / 60`, as
in video.js), so the camera matches the content at any play rate -- at the
video's own ticks/s it runs in real time. The view is set so the crop box
*is* that frame, and holds the end view once the path is done. The video
and camera dials apply live. **Any disturbance restores the view** from the
press: pause, a pan or zoom of any kind, an edit (undo included), Reset, a
load (which then frames the new board), unsetting the end camera, starting
a recording. A manual move is detected by the camera no longer being where
the dry run last put it (`driveDryRun()`), which catches drag, pinch,
wheel, the pan glide and Fit board without touching camera.js. Checked in
the browser: a second into a 2 s path at the video's rate the zoom is the
geometric midpoint, a pause or a pan puts back the exact start view, and a
full run holds the end view.

Checked in headless Chromium: 2 s at 480×270 with sound and an end camera
gave 120 frames of H.264 at exactly 2.00 s and an Opus track (mean
-15 dB), the first frame the whole board and the last the zoomed end
camera, the live sim still at its tick; cancelling a 1080p recording at
frame 182 gave a valid 3.03 s file. `tests/video.test.mjs` covers the move
(still outside the window, monotone, continuous, linear without fades,
symmetric), the crop box, the lerp, the settings, and a bake starting
mid-run.

### Interaction scripts

**Video > script** records what the player does and replays it by tick --
in a video, its live preview, and a presentation. [script.js](script.js)
is the model, pure and tested in `tests/script.test.mjs`; main.js's
"interaction scripts" section records and follows.

- **What is recorded**: the camera (a world box, `viewBox()`, sampled at
  most every `CAM_SAMPLE_MS` (125 ms) while it moves), button presses and
  releases, keys typed at a keyboard, the layers' view and mutes (visible,
  active, muted, tint, current, the labels switch) and the tick rate. Not
  the panel's settings. **Record script** resets to tick 0 first and keeps
  that state, as a bake does (`scriptSnap`): while the board and its run
  numbering are unchanged, Reset restores it rather than rebuilding, so a
  replay steps exactly the recorded ticks. An edit, Reset, an undo or a load
  ends a recording; pausing does not (everything done while paused shares
  its tick -- a camera move then is a step, which the smoothing glides).
- **Presses land on exact ticks.** A press sent to the worker lands on
  whatever tick the worker is on, so the worker logs each press and key
  with that tick (`applied`) and returns them with the next delta; in the
  mirror (paused, or the worker off) the stamp is the mirror's tick. On
  replay the worker is told the whole list up front (`script` message, with
  the tick it was armed at) and applies each **before the step that makes
  the next tick** (`InputCursor`); the main thread's own steps do the same
  through `Sim.beforeStep` (never in a forecast, never inherited by a
  clone). A cursor applies an input only **at** its tick and skips one
  already past, so a takeover mid-script never replays what the worker
  already did. `tests/button.test.mjs` records presses on one worker,
  replays the reported ticks on another and compares the boards tick for
  tick (mutation: stamping a tick late fails it).
- **A press names its machine by its origin cell** as well as its row: a
  row can change with no change to content (a selection lifted and put
  back), so a replay finds the button or keyboard at the cell and drops
  the input if it is gone (`scriptRowOf()`).
- **Time is seconds of script time.** Camera smoothing and the rate's glide
  are in seconds while the rate itself is scripted, so `Timeline`
  integrates the glided rate once (at 240 Hz) and everything maps tick ↔
  seconds through it. The **rate smoothing** dial eases a change over that
  many seconds (smoothstep in log space; 0 jumps), and **always in the
  slower rate's stretch of the script**: an *increase* begins at its tick,
  and a *decrease* ends at its tick -- it starts early enough
  (`easeTicks()`: the ticks an ease covers per second) to be done by then.
  So the ticks the scripter watched slowly play slowly: a slow-down glided
  *after* its tick rushed through exactly the ticks they slowed down to
  watch, and a recording made at the slow rate then waited a long wall
  clock time for a few seconds of script. A decrease starts no earlier than
  the change before it (easing faster, still ending at its tick).
  `rateChanges()` folds rate events to one per tick (the last wins) and
  drops non-changes. The **camera smoothing** dial filters the recorded
  path (centre linear, size geometric) forward and back -- a zero-lag
  smooth, so the camera still passes where it was recorded and a step
  becomes a glide centred on it (a move right at tick 0 is anticipated a
  little). 0 is the raw keyframes joined straight. Both are applied at
  replay time, so different values can be previewed on one recording.
- **Both dials are curved sliders**, 0 to 60 s, like the layer label slider:
  position p gives `60·p³` (`smoothFromSlider()` / `smoothToSlider()` in
  video-params.js), so a quarter of the travel is under a second and half
  is 7.5 s. The stored value is seconds; `Panel.curvedBinding()` binds the
  Tweakpane slider to the position through a getter/setter proxy, shows
  seconds in the box, and reads a typed number as seconds (a capturing
  `change` listener converts it before Tweakpane parses it).
- **Follow script** (the checkbox) arms a preview at every Reset (and when
  ticked): the camera, the rate, the layers and the presses follow the
  tick on screen, so play shows what a video would record. **Any
  interaction cuts it** -- a pan, zoom or glide (the camera no longer where
  it was put, as the dry run detects), a rate pick, any layer panel action,
  a press, a key -- until the next Reset. Pause does not: the camera
  follows the tick, so a pause holds it.
- **The video**, with follow script on, starts from the script's tick-0
  state and frame f is the tick `timeline.tickAt(f / 60)` -- the scripted
  rate, glided -- with the script's camera cropped to the video's aspect,
  its layers applied per frame (and put back after) and its presses on the
  clone (`video.js script`); its presses click in the soundtrack (see
  "Button clicks"). **Set duration to script length** sets the
  duration to the script's seconds, from where a tail can be added or the
  script cut short. The afterglow uses the scripted rate.
- **Its soundtrack follows the rate**: `bakeAudio({ timeline })` places
  tick k at sample `secAt(k) * sampleRate` (`GatesSynth.tickSample`,
  offline only) and flushes a batch whenever the rate moves by 0.1%, so
  pitch tracking and steady gate loudness follow it; a constant-rate
  timeline is the plain bake to the sample (`tests/audio.test.mjs`). Mutes
  and inactive layers are **gains** that follow the script's layers
  (`scriptSpaceAt()`), not the live mute filter, so a mute mid-video
  glides. The sound selection still applies; camera-aware audio hears the
  script's frame.
- **Saved with the board** (a `script` JSON key in the `.npz`, cleaned on
  read; the desktop ignores it) and autosaved like the audio dials
  (`scriptRev`), never an undo step. A presentation exported with follow
  script ticked carries it in its record (`script`, `scriptSmooth`) and
  follows it instead of the camera schedule (`api.followScript()`), re-armed
  by Reset and cut like the schedule.

Checked in headless Chromium: a recorded pan and zoom replayed from Reset
to the recorded end view; a script with a pan, a zoom and two rate changes
made a 3.5 s video of 210 frames with an Opus track, the camera following
it; a presentation preview opened on the recorded start and zoomed in on
its own after "tap to begin".

## Presentation mode

`…/#b=<name>` opens a **presentation**: `presentations/<name>.json` and the
board it names (`<name>.npz` beside it), as a show rather than an editor.
[present.js](present.js) is the page; main.js hands it a small interface
(`presentApi`) and three hooks (taps, the frame, Space). The editor makes
them: the panel's **Presentation** folder, and **Export presentation
(.zip)**, which zips the pair. Unzip it into `web/presentations/` and push;
`build.sh` copies the pairs into the site. A change of hash reloads.

- **The JSON**: `rate` and up to four other `rates`; `startCamera` and
  `endCamera` as world boxes `{cx, cy, hw, hh}` (`viewBox()`), fitted to
  whatever screen opens it (`fitBox()`); `schedule` -- ticks, and the
  video's lerp start/end and fade in/out; `views`, one or more, the first
  the default. A view is the panel's View, status colours and Dev dials
  (`Panel.captureView()` / `applyView()`) plus each layer's visible, active,
  tint and label size and the labels' master switch (`captureViewState()`
  / `applyViewState()` in main.js; layers are matched by name, below).
- **Export** takes the board as it stands -- a selection put down first;
  audio settings and labels ride in the save -- the stored standard view as
  "default" (the view in front of the player if none is set), the captured
  detail view if set, and the folder's
  draft: name, start rate and four rate boxes (blank or 0 unused), the
  cameras (no start camera: the whole board) and the schedule. The draft
  persists with the panel's preferences.
- **The views** (Presentation > views): **Set standard view** and **Set
  detail view** capture the view in front of the player into the draft;
  **Load** puts one back in front of the player, so changing one setting
  of a view is Load, change, Set -- not rebuilding it from memory; **Clear**
  drops it (Load and Clear are disabled while it is unset). A cleared
  standard view means "the live view at Export", as before it existed, so
  a draft from before keeps its behaviour. `#edit=` fills both from the
  record.
- **View presets** (View > presets, beside the settings they hold;
  [viewpresets.js](viewpresets.js)): a view -- the same record
  `captureViewState()` makes, minus its name -- kept under a name in this
  browser (`gates.web.viewPresets.v1`) and exported or imported as a tagged
  `.json` (`gates-view-preset`, so an audio preset is refused). Loading one
  sets the view in front of the player through `applyViewState()`, from
  where Set standard / detail view makes it either view. Cleaning on read
  is structural only (scalars, layer entries with an integer id);
  `applyViewState()` already takes only keys the panel knows, of the right
  type.
- **Built-in view presets** ([viewpresets-builtin.js](viewpresets-builtin.js)):
  Base, Sisyphus and Pale, listed first in that order whatever the browser
  holds (presentations included, which store nothing). Their names are
  reserved, case ignored: Save refuses them, Delete is disabled on them
  (`setViewPresets(..., fixed)`), an imported file of that name is kept as
  "<name> (imported)", and a stored entry of a reserved name is hidden. To
  change one, export it from the editor and replace its record in that file
  wholesale.
- **A first visit opens on Base**: `Panel.fresh` is true when no panel
  preferences (`gates.web.pane.v1`) are stored, and main.js applies Base once
  the first board is up (never in a presentation). Applying it stores the
  preferences, so it happens once and a returning player keeps their own.
- **Layers in a view are matched by name** (`layerKey()`: case and end
  spaces ignored, as a paste's are), presets and presentation views alike,
  so a view carries to another board: a layer whose name the view does not
  mention, or a name the board lacks, is left alone; two layers of one name
  both take it. A view recorded before names were (an older presentation
  JSON) has none, and matches by id as it always did.
  `tests/viewpresets.test.mjs`.
- **The page** shows the board, the sound button, Reset and Play/Pause
  (bottom middle), an **i** button cycling the views (hidden with only
  one), and the **speed** panel (bottom left, level with the buttons: the
  rates wrap to two rows of three, and a rate of 1000 or more reads as
  "1k" -- a million as "1M" -- so five never reach the centred buttons), the starting rate lit --
  no panel at all without other rates. Everything else is hidden by
  `body.presenting`. It writes **nothing** to the browser's storage:
  `freezePersist()` runs before the shell and the panel are built, and
  every store (panel prefs, the shell's, the layer panel size, saves and
  autosaves) checks `persistEnabled()`; no resume, no autosave timers.
- **Tap to begin**: the board loads dimmed under a cover that takes the
  whole gesture, tap or drag, so the drag that dismisses it neither pans nor
  ends the schedule; its lift also starts the sound. Then the sim plays and
  a toast says "drag to pan, pinch to zoom".
- **The camera schedule** places the camera from the **tick on screen**
  (`sim.tick + alpha` over the schedule's ticks, through `pathBox()`), so a
  pause holds it and Reset puts it back at the start pose. It ends **for
  good** (until a reload) the moment the camera is not where it last put it
  -- a drag, pinch, wheel or glide, detected as the dry run does -- or the
  rate is changed. 0 ticks, or no end camera: no schedule.
- **A tap on an entity solos its layer** (any visible entity: machine,
  belt or underground; `soloLayer()` in main.js). The layer becomes current
  and the only active one, so the rest washes out as an isolate does, and
  its name shows as a **title** at the top of the screen, a fixed screen
  size (about 1/16 of the width, 22 to 40 px, wrapped as a label is, kept
  clear of the corner buttons; `drawLayerTitle()` in render.js), in the
  layer's colour over the label box. The title **takes over** that layer's
  label: it is not drawn on the board while soloed, whatever its size or
  the labels' switch. A tap on another layer's entity solos that one
  instead; a tap on bare board puts every layer's active flag and the
  current layer back as they were. The sim plays on throughout. View >
  layer status > **min brightness on solo** follows this solo alone here:
  off until something is soloed (a view's own hidden or inactive layers do
  not trigger it), then it lifts the soloed layer only. Changing
  view (the **i** button) drops the solo first, so the view starts from
  its own layers; closing a preview drops it too. Needs View > layers on
  in the presentation's view -- with layers off, a tap does nothing (the
  washout and the labels are layer view). A view, never an edit: nothing
  is saved and no undo step is made. Long press, selection drags and
  editing keys are all off.
- **Keys are pressed, not soloed -- and only by a tap.** A tap on a
  **button** presses it (`tapButton()` from `onTap()`): down at once, up
  1.5 ticks later (100 ms to 1 s), so a Hold button sees the finger and
  the key draws lit. No finger is claimed (`pressingButtons()` is off while
  presenting), so a drag or a pinch that starts on a key pans or zooms.
  It used to press exactly as in the Hand -- held, dragged across a row,
  it clicks -- and on BottomFeeder's keyboard of buttons every pan pressed
  a run of keys. The editor keeps the Hand's slide. A tap on a **keyboard** gives it the device's
  keys (`presentKeyRow`, the Hand's `KeyCapture`); a tap anywhere else
  takes them back (that tap alone is not an interaction; a key typed is).
  Neither solos.
- **What the viewer takes from the script**, each said in a toast
  (`notify()`: the presentation's own toast while presenting):
  - **A pan or a pinch takes the camera only** -- "Camera no longer
    scripted. Reset to follow it again." (`follow.camFree`); presses,
    keys, layers and the rate play on.
  - **A speed button, a button press or a typed key cancels the whole
    script** -- "Script cancelled. Reset to replay it." -- presses, layers,
    camera and rate alike (`api.cancelScript()`, `pressButton()`,
    `typeKey()`, all `scriptCut()`).
  Reset re-arms all of it. The rate is cancelled **by its cause**, not
  detected: a rate that merely differs from the script's is put back by
  `driveFollow()`, so nothing ends a show unasked. Two things did. Reading
  any rate or camera the script had not set as the viewer taking over
  ended the whole follow, so the first speed tap silently stopped the
  presses; and in Preview the editor's **video dry run** (Video > end
  camera) started on every unpause and moved the camera each frame, which
  read as a pan and ended the script with nobody touching it.
  `startDryRun()` now does nothing while presenting.

- **The hammer** (bottom right, over the tap-to-begin cover) goes to the
  editor: `#edit=<name>`, which loads that presentation's board, applies
  its default view, fills the Presentation folder from its record (name,
  rates, cameras, schedule, detail view) and sets the start camera -- so a
  deployed show can be changed and exported again. The hash is dropped once
  read, so a reload resumes as usual. Loading it is not an edit, so no save
  is written until something changes.
- **Preview** (Presentation > Preview presentation) shows the presentation
  the folder describes -- the record Export would write -- on the board in
  front of the player, **in the page**, with no reload: the hammer or Esc
  comes back with the undo history, stamps, tool bar and board untouched
  (`enterPreview()` / `exitPreview()` in main.js). The preview starts from
  Reset, as a viewer's would. On the way out the view (View, colours, Dev
  dials, layer visibility), camera, rate and play state are put back, all
  while the stores are still frozen (`unfreezePersist()` comes last), so
  localStorage is byte-identical after a preview. `startPresentation()`
  takes the record directly (`opts.rec`, no board load) and returns before
  the cover is tapped, so its `close()` can take everything it made back
  off the page at any point.

`tests/present.test.mjs` covers the hash, the record, the speed panel and
the schedule. Preview and the hammer, driven as a Pixel 7: an edit, a
preview, a tap to begin, the hammer back -- undo still there, view, camera
and board restored, no presentation element left, localStorage
byte-identical; the hammer straight off the cover and Esc likewise; and
`#b=test`'s hammer opening it in the editor with its settings. The show
itself, also as a Pixel 7: export, unzip, open; the cover's drag leaves the
camera; the schedule zooms with the ticks and Reset
returns it; i cycles; a pan
and a rate change each end the schedule; localStorage byte-identical after.
The solo, as a Pixel 7 on `#b=test` with layers and labels switched on in
the page: a tap on a machine soloed its layer (one active, the title at the
top, its board label gone), a tap on another layer's machine moved the solo,
and a tap on bare board put all 23 active layers and the current one back.
On `#b=BottomFeeder` a touch held on an Event button queued its event and
left all 53 active layers as they were.

**Reset while playing froze the preview** (fixed in `mirrorMoved()`). A
preview whose script was recorded in the session restores the script's
tick-0 snapshot on Reset rather than rebuilding, and the mirror then waits
to hand the worker that state "the next time it plays" -- which, with the
worker still ticking, was never: every delta it sent carried the old epoch
and was dropped, the mirror sat on tick 0, and the camera stopped once the
glide between deltas ran out, about a second in. Pause, Reset, Play worked
because the worker was already stopped. `mirrorMoved()` now pauses a
running worker itself. A bake's Reset had the same hole. Reproduced and
checked in Chromium (record a script, preview, play, Reset: stuck at tick
0 before; ticking and the camera following after).

## The compiler

[compiler/](compiler/) turns a C-like program into a **stamp** of machines,
belts and underground pairs: the program *is* the circuit, no CPU, no
instruction fetch. The design and its reasoning are in
[compiler.md](compiler.md); this is what was built. **The language itself,
for someone writing programs, is [LANGUAGE.md](LANGUAGE.md)** -- every
construct, what it costs, and how the netlist is generated; a test compiles
every program in it and checks it on the board. The panel's
**Compiler** folder opens a full-screen editor ([compiler/editor.js](compiler/editor.js),
wearing the assembler's styles): every keystroke re-parses and re-lowers, so
errors and the machine count are live; **Netlist** shows what the program
became; **Compile** lays it out and hands the stamp to main.js (`openCc()`),
which puts it in the paste history under the program's name and starts
pasting. Programs save to the browser ([compiler/store.js](compiler/store.js),
its own keys); **Examples…** opens one of [compiler/examples.js](compiler/examples.js).

**Its only coupling to the app is the stamp.** Nothing in the board, the
sim or the renderer knows the compiler exists: the output is a plain
`stamp.js` stamp (entries with explicit underground `partner`s, Source
values, belt seeds, and a label per stub), which paste, bake-to-slot,
turning and saving already handle. The app-side change is the folder, the
`openCc()` hook, the keyboard guard, and `build.sh` copying the folder.

```
source --parse.js--> AST --lower.js--> netlist --layout.js--> stamp
                       \--interp.js (the oracle)   \--tokensim.js   \--onboard.js (lvs, run)
```

| file | role |
|---|---|
| `parse.js` | the language: lexer, parser, `CompileError { msg, line, col }` |
| `ops.js` | every operator exactly as the machines compute it, float32 and all |
| `interp.js` | the reference interpreter, one activation at a time |
| `lower.js` | AST -> netlist: symbolic execution, folding, the dataflow schemas, `prune`, `fanout`, `census` |
| `tokensim.js` | runs a netlist as machines joined by bounded FIFOs, no layout |
| `layout.js` | blocks, placement, annealing, negotiated-congestion routing -> stamp entries |
| `force.js` | the spring pre-placement (opt-in, an experiment): rigid bodies settled off the grid |
| `bench.js` | the layout benchmark's corpus: bigger programs, with inputs (`tests/bench_layout.mjs`) |
| `onboard.js` | the stamp on a real `Board` + `Sim`: `lvs()` and `runOnBoard()` |
| `compile.js` | the front door: source -> `{ net, lay, stamp, pins, census }`, each module type's entries tagged with its layer; `opts.domain` |
| `dense.js` | the small-net placer: no gap, hand-offs by adjacency, every candidate routed (an experiment) |
| `modlib.js`, `modsheet.js` | functional modules: matching by function, a module from a stamp, mining the corpus, exact modules (a stamp holding state); the stamp menu's sheet |
| `loops.js` | loop weights: which loops each run is in, a known count or the player's guess, and the dial's curve |
| `devices.js` | module instances in a program (`use stack s;`): binding them to the library, their ports' canonical streams, and the interpreter's runner |
| `library.js` | the module library: signatures, a module laid out alone, macros' entries, the board round trip (`entryStamp`, `captureEntry`), export/import |
| `domain.js` | the integer and boolean modes: wire types, how each wire is read, the rewrite they allow, `lowerIn()` |
| `modules.js` | the module library: the idioms' descriptions, layer names and colours, the weighted cost, the search-driven rewrite |
| `search.js` | the systematic search for smallest circuits, and the corpus measurement |
| `editor.js`, `store.js`, `examples.js` | the UI (and the editor's options: head-on tunnels, values, effort) |
| `effort.js`, `ccworker.js` | the effort settings with their measured times; compiling on a Web Worker |

**The language.** `in a, b;` and `out y;` declare streams. `let`/`var`/`int`/`float`, `= += -= *= /= %=
++ --`, `if`/`else`, `while`, `for`, `forever`, blocks, functions (`fn f(x)`
or `float f(float x)`, always inlined, `return` last, no recursion), `+ - *
/ %`, comparisons, `&& || !`, `?:`, and `floor abs min max`; streams through
`read(in)` and `emit(out, v)`, and queues (`queue q[16];`, `push(q, v)`,
`pop(q)`). No break, no pointers, no arrays, no bitwise operators. A name
may not shadow one already visible. A condition is true when not zero, as in
C.

**Two kinds of program, one compiler.** A program with no `read`, `emit`,
`push`, `pop` or `forever` is an **activation** program: each activation
takes one value from every input and gives one to every output (which starts
the activation at 0). `normalize()` (parse.js) rewrites it into the
**stream** form -- `forever { let a = read(a); let y = 0; body; emit(y, y); }`,
or just once with no inputs -- so the interpreter and the lowering only ever
see streams. In a stream program the top level runs once, `forever` keeps
it going, and `in`/`out` names are streams, usable only through read and
emit.

**The arithmetic is the machines', not C's** (`ops.js`). `a / b` is
`a * (1/b)`, `min` is `-max(-a, -b)`, `a % b` is `a - b*floor(a/b)` (sign of
b), `1/0` clamps to 2²⁴, and a multiply is `Mac(a, b, -0)` -- adding `-0`
keeps a negative zero product, so the board's answer is IEEE's. The
interpreter and the constant folder use the same functions, which is what
lets every test compare with `Object.is`. NaN in a condition is unspecified.

### Lowering

Symbolic execution: a variable holds a number (folded at compile time) or a
wire. Conditions are `{ s, n }` -- "signal `s` > 0", negated when `n` -- since
that is all a Route, Merge or Swap can test; a negation costs nothing (the
branches swap).

- **`if` with no loop inside** computes both sides and picks each changed
  variable with a **Swap** whose loser output dangles. Never a Merge: its
  unselected lane would stay loaded and the next activation would read it.
- **`if` with a loop inside** (directly or in a called function, and a
  `?:` likewise) **steers**: each wire it touches goes through a Route into
  the side that runs; a Merge on the same signal joins them. A predicated
  loop would run both sides' loops, and the one the branch guards against
  may never end.
- **`while`**: each loop variable enters through a Merge whose control is
  the predicate, with **one seed** on that control belt selecting the
  initial value (0, or 1 when the condition is negated, since the lanes swap);
  a Route per variable sends it round or out. Exit leaves a "take the
  initial value" token behind for the next activation, and the next
  activation's inputs wait inside the Merge meanwhile. Read-only wires
  circulate too; constants do not.
- **A loop whose variables are all constants runs at compile time**
  (100k iterations of fuel). This is load-bearing, not an optimisation: such
  a loop's entry Merge would have a constant on its initial lane and nothing
  tying it to an activation.
- **A constant output** goes through a Swap triggered by the first input
  (or, with no inputs, a seed), or it would be a Source's endless stream.
- **`prune`** drops what no output needs; an input nothing reads gets a
  Floor whose result dangles, so its stream drains.

#### Fanout: copies through pass-throughs

Every wire used twice needs copies. A consumer whose port has a **pass-through
output** (Shear's x, Mac's x and y, Route's control, Merge's control, Swap's
x) re-emits the value, so the uses are chained through it for free; only
when a use has no free pass-through is a **fork** made: `Max(x, lowest
float32)`, whose two outputs are both exactly x. Max's twin output is also
harvested when a `max` result is used twice.

**One global topological order serves every wire's chain, and that is the
whole acyclicity argument.** The first version ordered each wire's uses on
its own (by reachability, to put pass-capable uses first) and built a cycle
on `a + b; a - b; a * b; a / (abs(b) + 1)`: a's chain ran Shear -> Mac and
b's ran Mac -> fork -> Shear. Each chain was fine alone; together they
closed a loop and the netlist deadlocked. With one order every chain link
runs forward in it, so their union does too. Ties in that order go to
creation order, which puts outputs last and keeps most chains possible.

Back edges come last in a chain, seeded ones after those, and **a seed rides
the first seeded edge only**: a loop's Merges chain their control through each
other's pass-through, so the token the first one received is already in
every later copy. Seeding each would start the loop twice (mutation-tested).

### Streams: effects in program order

Every `read`, `emit`, `push` and `pop` is an **effect** on a stream, and the
effects on one stream must happen in program order wherever the control flow
puts them -- a read in a loop header, another after the loop, a third in one
branch. The lowering keeps, per region and per stream, one of two things:

- **A pattern**: a fixed number of slots per execution, one wire each (an
  emit's value; a read's relay, the placeholder its value is delivered to).
  Sequence concatenates and an if with equal counts joins slot by slot, like
  variables -- so wherever the order is fixed at compile time there is **no
  machinery at all**. A single read and a single emit are plain belts
  (`forever emit(y, read(a) + 1)` is one Shear).
- **A dynamic stream**: the data and a **marker** stream, `D` (+1) per datum
  and `E` (-1) closing each execution. Three gadgets put markers in order:
  **seq** (A then B: a state, -1 then +1, flips on each E, and A's E is
  dropped), **if** (the side the condition picks, fetched at each
  execution's start and held while the markers are D), and **loop** (per
  event -- each test of the condition -- the header's effects then, if it
  continues, the body's; every event's E is dropped but the exit's). Each
  is a few Merges, Routes, a Max and a Mac with one seeded state belt. The
  data follows the markers: a Merge (emits) or a Route (reads), controlled by
  which side each D came from.

Reads run the same gadgets **backwards**: the markers say where the next
input value must go. The markers for a read come from the control flow
(the patterns' are free-running rings), never from the value, so a loop
whose condition reads its own bound is causal.

A pattern meets a dynamic stream through a **ring**: a Merge (or Route, or
Max for markers) whose own pass-through output loops back into its control
on a belt seeded with the pattern -- `[D, E]`, `[D, E, E]` -- so it takes its
lanes in turn for ever, clocked by nothing but its own consumption.

**GO** is a hidden variable carrying one token per execution of wherever it
is. A constant is emitted through a Swap triggered by GO, and a loop
variable starting from a constant starts from one so triggered -- without
either, a constant is a Source's endless stream and the loop restarts on its
own, emitting more than the program does (each mutation-tested: they show
only as **extra** outputs, so the tests check that the token simulator, run
until idle, makes exactly what the interpreter does). After a read, the
value read is the GO, so what comes after waits for it.

**A queue** is a `fifo` node, laid out as a **serpentine** of `cap` belts
between the gadget that orders its pushes and the one that splits its pops:
one run on the board. The interpreter refuses to overflow it; a pop from an
empty queue stops the run (the board would wait for ever).

**A forever loop's control is a Source** ("go round") on a belt seeded with
the one token that selects the initial values; it has no exit Routes.
Nothing may follow it in a block (`unreachable()` in parse.js).

#### Back edges that are not loops

The gadgets close cycles that never block at run time but that the ordering
passes must not follow: a Merge lane taken only later (seq's B side, the
loop gadget's exit test) and every seeded state. Those are marked `back`;
a loop's own way back is `back: "loop"`. The difference matters to
**copy chaining** (fanout): a chain through a pass-through makes every later
copy wait for that machine, and a gadget's back-marked lane can be a real
dependency for some tokens -- chaining an if-gadget's condition through the
Merge that joins the branches, which fires only once the gadget has
delivered the branch's read, deadlocked. So a link is made only if none of
the later uses' machines can reach the chained one over any edge but a
loop's way back. Checking only the next use was the first fix, and wrong:
a fork's other copy also derives from the chained machine.

Found by the stream fuzzer, reduced by deleting statements while it still
failed (a throwaway script; worth rebuilding if this regresses):
`forever { let z = read(b); if (z > 0) {} else emit(x, read(b)); emit(x, 9); }`.

### Modules

A **module** is a named group of machines. The first ones are the
lowering's own idioms -- `abs`, `min`, `mod`, `divide`, `equals`, `and`,
`or`, `loop variable`, `loop go`, and the stream gadgets `sequence order`,
`branch order`, `loop order`, `in turn` -- built inside `Lowerer.group()`,
so every machine carries the instance it belongs to (`mod`). The netlist
lists the instances left with two machines or more (`net.modules`); a copy
fork made between two members of one joins it. The census counts
**subunits**: each module once, each machine outside one once.

**On the board each module type is a layer named after it.**
`compile()` tags a machine (and its docked constants) with its module's
`layerRef`, and a **run with the layer of what made its value**: the
machine whose output it leaves -- except that a pass-through output and a
copy fork carry a value they did not make, so those look further upstream
to its maker (and a fork takes that layer itself). So a module is one
layer, the runs between its machines included, and its outgoing runs keep
its layer through any copying until they reach a machine that computes
something. Tracing stops at a program input (no layer: no module made it),
at a seed or a constant (the machine's own: the token was put there for
it), and round a loop of pass-throughs at the machine it started from. A
block's own belts take its module's layer. A paste's `resolveLayers()`
then merges into a layer of that name or makes one -- the stamp machinery
the app already had, nothing new in it. The first version only tagged a
belt whose two ends were in the same instance, which left most runs on
whatever layer was current.

**The systematic search** (`search.js`) enumerates every circuit of one or
two *pure* machines (Shear, Mac, Max, Floor, Reciprocal, Swap: they fire on
every input and emit on every output, so swapping one circuit for another
changes values, never tokens) over two inputs and eight constants, and
keeps the smallest per function. A function is its **fingerprint**: the
float32 bits it gives on a set of test vectors -- special values (-0, NaN,
the clamps, 3e38) and random ones. It screens with ~130 vectors (1.5 s for
the two-machine table, keyed by a 53-bit hash of the float32 bits -- 4x
faster than joining them into a string; a collision can only hide a
circuit, since every match is confirmed bit for bit) and **confirms on ~460** before calling two
circuits equal. `measure()` cuts the corpus's value graphs (before copies)
into **pieces** -- pure machines with one result leaving, internal values
used only inside, at most two outside wires -- and reports every piece the
table knows a smaller circuit for. `rewriter()` puts the smaller circuit in
wherever the weighted cost drops.

**What it found: nothing to shrink, on today's examples.** At exact
semantics the idioms are already the smallest circuits for their
functions; even with NaN and -0 relaxed it found one machine. That is a
result rather than a disappointment -- the lowering's arithmetic was
already right -- and it moves the value of modules to grouping and to
layout. The rewrite is tested on a program that is not minimal
(`-(-a) + floor(floor(b)) + max(a, a)`: 8 machines to 3, same outputs), on
the whole corpus (rewritten, still the interpreter's answers), and
mutation-tested (swapping the rewrite's x and y fails it).

**The editor's Modules view** (the view button cycles Code, Netlist,
Modules): this program's modules with their descriptions, the **weights**
(subunits, machines, area; kept with the editor's options) that the
rewrite and the placer minimise, a switch to compile with the search's
circuits, and **Measure / Re-measure the corpus** -- the examples and every
saved program, against the search's table (built on first use).

### Layout

`layout.js`: **blocks** (a machine with a Source docked against each
constant input, so it folds), **columns** by longest path from the inputs
(back edges ignored), rows by barycentre, each machine turned to whichever of
its eight orientations shortens its wires, then **routing**: every edge is a
two-pin net, A\* over (cell, heading) with an underground jump (2..5 cells,
straight on after) as one move, inside PathFinder's negotiated congestion.
On failure it retries with more space (`scales`).

**The invariant that keeps belts from joining the wrong things: every cell
across a port face is reserved** -- the pin of that port's net, or kept
empty (a dangling output). A route may only use unreserved cells, so no
route cell is ever adjacent across a port it was not meant for; and a belt
only ever points at the next cell of its own path, so belts of different
nets never join. Underground pairs are explicit `partner`s in the stamp, so
parallel tunnels on one line cannot steal ends. Removing the kept-empty
reservation is caught by the tests (mutation-tested).

**No two tunnels on one line, facing the same way, may overlap** -- nested
or interleaved, ends included. The board pairs an end with the nearest
*unpaired* match and the stamp names every partner, so such tunnels work
here; Factorio pairs with the nearest match, paired or not, and would join
them wrongly, so the compiler keeps Factorio's rule rather than leaning on
the engine's leniency. Before the rule: 30 such pairs over 999 tunnels on
the corpus. A tunnel's span is a routing resource like a cell -- one layer
per facing, priced with the same present and history costs, overuse
counted for convergence -- so the negotiation removes them. Cost: score
+1.3%, layout time +20%. Opposite-facing tunnels may still weave (Factorio
pairs only same-facing ends); `opts.tunnelRule: "axis"` forbids that too,
at +2.9% and +74% time. `tunnelClashes()` checks a layout, and the test
over the whole corpus fails with the pricing removed (mutation-tested).

**A tunnel costs more than the belts it replaces** (`UG`). At 3.5 the router
tunnelled down every open straight run, since a 5-cell jump was cheaper than
6 belts: 628 underground ends over the examples. At 7 it tunnels to cross:
90, and 15% less area. Back edges no longer widen the column gaps either
(they route round the margins).

The layout started **big but correct and legible**; see "Compaction" below
for what now shrinks it.

### Compaction

Three steps, after the columns, each checked by the same layout-vs-schematic
test:

1. **Units: direct connections.** A consumer is docked against its
   producer's output face where the netlist connects them -- no belt -- and
   the pair (with their docked constants) becomes one block. Tried for
   every unseeded machine-to-machine edge, same-module edges first, by
   turning the newcomer through its eight orientations. `assembleUnit()`
   checks an arrangement whole: every face against a body is a connection
   the netlist wants (a face that happens to meet another wanted edge is
   made direct too), every port with a belt to come has a free cell, every
   unused output's cell is kept empty, nothing is claimed twice, and **every
   pin can be reached from outside the box** -- the first version let a
   unit wall a pin in, and the router then failed. In practice few edges
   dock: these 2×1 machines have ports on several faces, so touching one
   usually covers another. Seeded edges keep their belts (a seed sits on
   one); the LVS check accepts an intended hand-off where it would have
   wanted a run.
2. **Annealing placement.** From the column placement, simulated annealing
   moves units (and the stubs, along their edges) to shorten every routed
   edge's pin-to-pin distance plus a little of the box's area (the area
   weight), with every two units a gap apart so belts can pass. This is the
   big lever: half the total area over the examples, and the sort's belts
   from 8,162 to 2,390. Two things were added later, each measured below:
   - **It turns lone machines too** (a quarter of the moves, about the
     middle). The turn pass before it picks each machine's orientation
     against the *column* positions, and the annealer then moves machines
     far from there, so a frozen orientation left pins facing away from
     partners that had moved. Units of several machines keep theirs (their
     docking fixes it), and so do queues.
   - **The gap is soft for the first half** (`opts.soft`, on by default):
     a move that intrudes on another unit's box plus the gap is allowed at
     a cost of `mu` per cell of intrusion, `mu` growing ×1.25 a round from
     0.05. Halfway, `legalize()` moves every unit that still intrudes,
     biggest first, to the nearest legal place, and the rest of the rounds
     are hard as before. A hard rule from the start rejects almost every
     move once the units are packed, so the search froze early; letting
     units pass through each other while hot is what let it reorder them.
3. **The squeeze.** After routing, every column (row) that is only slack --
   empty cells, or belts running straight across it inside their path,
   unseeded -- is deleted and its neighbours joined. Nothing that points
   across it is lost (a belt only points along its own path; a machine's
   port cells are pins or kept empty), and a tunnel passing under just gets
   shorter. Queue serpentines, pins and seeded belts stay.

Tighter spacings are tried first (`scales` from 0.5), looser ones if
routing fails. Measured over the 15 examples: **38,917 cells to 20,455**.
**What a layout costs** is `layoutScore()`: its **run length** -- every
routed path's length, a tunnel's buried tiles included, since an item
crosses one a tile a tick, so run length is latency -- plus the **area
weight** (`weights.cell`, 0.25: tiles of run length one cell of the box is
worth; the editor's Modules view has the dial) per cell of the box. The
annealer's own area term is 0.16 times that weight, since it prices
pin-to-pin distance before routing and the box before the squeeze; 0.16
keeps the default where it was measured best.

**Stubs go on any edge.** The annealer holds each one as a side and a place
along it, and moves it along its side or (a fifth of the time) onto
another; the box is the units' extent plus the gap, and one line more on a
side that has stubs. An input's belt never faces off its edge and an
output's ends facing off it (`pins.ins/outs[].side`, the outward
direction), and its label sits outside that edge. Measured: run length
-4.6%, area +2.5%, the score -2.2%. Left and right only is
`opts.stubSides: "lr"`.

A routing failure retries the same spacing once with another seed
(`opts.retries`, 1) before widening every gap. That halved how often a
program ended at a looser spacing (9 of 92 layouts to 4), though the
benchmark's totals moved within noise. **`opts.tries`** lays out with that
many seeds and keeps the lowest score -- the editor's **effort** setting
(below).

**Copy trees may be rewired** (`opts.copySwap`, off): the annealer hands a
fork-only copy tree's leaves to each other's consumers. Always acyclic (no
fork depends on a consumer), and the layout then carries the netlist it
laid out (`lay.net`), which LVS and `runOnBoard()` use. Measured neutral --
most copy trees are one fork, and swapping its two outputs is what turning
it already does -- so it is off.

#### Measuring layout

[tests/bench_layout.mjs](tests/bench_layout.mjs) lays out the 15 examples
and the 8 bigger programs in [compiler/bench.js](compiler/bench.js) (a
sorting network, a 3×3 matrix product, an 8-tap FIR filter, Mandelbrot,
Newton's square root, primes, an opcode calculator, Zeller's day of the
week; `compiler.test.mjs` runs each on the board against the
interpreter) and reports area, belts, tunnels and total path length,
holding every layout to LVS (the 6 logic programs added for the modes,
below, came later and are not in this table). **Compare with `--avg 4`,
never one run**:
the seed alone moves the totals by 15-20%, more than most changes being
measured. Means of 4 seeds over the 23 programs:

| variant | area | belts | tunnels | time |
|---|---|---|---|---|
| before (hard gap, no turning in the annealer) | 36,948 | 11,401 | 1,119 | 11.8 s |
| turning in the annealer | 37,776 | 10,827 | 965 | 9.8 s |
| **turning + soft gap (the default)** | **31,950** | **9,470** | **965** | 18.4 s |
| ...with `tries: 4` | 30,200 | 9,102 | 944 | 66 s |
| ...with area weight 0.05 | 29,780 | 9,924 | 1,131 | 27 s |
| ...with `force` (springs start) | 31,429 | 9,355 | 1,212 | 40 s |

What did not help, measured the same way: more annealing rounds (60 to
120: no change; 600 on the old annealer: 1%), re-routing each net after
convergence with the others fixed (nothing: the router is not where length
is lost), the soft phase's own knobs (`mu0`, `muGrow`, `softFrac`: all
within noise), and a cooler, narrower anneal from the springs' start
(worse). The **spring settle** (`force.js`) is kept opt-in as an
experiment: it does make the boards square instead of strips (the sort,
393×54 from the columns, settles to about 70×55), but a square blob is
congested in the middle, so it routes with more tunnels and fails the
tight spacing more often, and comes out level on area and belts at twice
the time. A congestion-aware spread (whitespace where the pins are dense)
is what it would need.


### Integer and boolean modes

The editor's **Values** choice is a contract the program promises to keep,
and [compiler/domain.js](compiler/domain.js) uses it to find smaller
circuits:

- **Any value** (`float`): today's compiler, every float32 bit for bit.
- **Integers** (`int`): every input is an integer under 2²³, and an output
  of -0 is the same as 0.
- **Booleans** (`bool`): every input is 0 or 1, and only an output's
  truthiness (`> 0`, as the machines test it -- not C's `!= 0`) matters.

**It is the search, under a narrower contract.** `search.js` already knows
the smallest circuit of one or two machines for every function it can tell
apart; a contract makes it tell fewer apart, so more pieces have a smaller
twin. Two things decide which contract applies to a piece, per wire:

- `types()`: what a wire can hold -- `bool` (0 or 1), `int`, or `real`. From
  the opcode tables, as a fixpoint over the loops: integer arithmetic stays
  int, a reciprocal makes real, a floor makes int again, a Swap or Merge
  joins its lanes. A piece is tested on its own inputs' domains (0 and 1,
  integers, or the float specials).
- `observe()`: how a wire is read -- `truth` if only by tests (a Swap,
  Route or Merge control, through any pass-through, or a bool-mode output),
  `int` if as an integer where -0 cannot matter (no reciprocal downstream:
  the one machine whose answer tells -0 from 0), else `exact`. A piece's
  output is compared that way: by sign, as an integer, or bit for bit.

`tableFor(tx, ty)` builds the three tables (one per observation) for a pair
of input types in **one** pass, about 2 s each, kept for the session.

Three things the first version got wrong, each now a test:

- **A test against a constant is "always" on vectors that never hold it.**
  The Calculator's `o == 6` was rewritten to *true*, since no test vector
  was a 6. Every match is now confirmed on extra vectors made from the
  piece's own constants (`c`, `c ± 1`, `-c`, pairs `c` apart:
  `withConstants()`).
- **A rewrite can leave a read with no use**, and an input stream nothing
  drains stalls the program. `lower()` now re-drains after any rewrite
  (`drained()`); the float search's rewrite had the same hole, never hit.
- **A rewrite can deadlock the whole** while every piece is right: a fuzzed
  program stalled after `|x| + 1` became `Mac(sign(x), x, 1)`, and turning
  off fanout's chaining through pass-throughs cured it. **The root cause is
  not found.** `lowerIn()` therefore runs the rewritten netlist against the
  plain one in the token simulator, on random inputs of the domain, and
  keeps only the longest prefix of rewrites that agrees. Lowering and the
  check are milliseconds, so this costs nothing that shows.

`lowerIn()` also keeps the plain lowering if it came out smaller (the
rewrite prices the copies it causes only roughly), and makes copies with
**Shear(x, 0)** where -0 cannot matter (its second output is `x + 0`),
Max(x, lowest) elsewhere. Measured over two seeds, Shear and Max copies come
out level on the score; Shear is the default.

Measured (machines, and the layout score at the default area weight):

| | machines | score |
|---|---|---|
| bool mode, the 6 logic programs | 277 → 121 (-56%) | 6,200 → 2,477 (-60%) |
| int mode, everything integer (logic included) | 955 → 881 (-8%) | 25,064 → 23,225 (-7%) |
| int mode, the arithmetic programs alone | 678 → 669 (-1.3%) | 18,864 → 18,646 (-1.2%) |

So **booleans are where the contract pays**: a full adder 32 → 14 machines,
a 4-bit comparison 70 → 20. Integers barely change arithmetic -- the
compiler's idioms are already the smallest there -- and their gains are the
comparisons and logic inside integer programs. Lowering's time is the
tables' (a few seconds once a session); the layout is faster, being
smaller.

`tests/compiler.test.mjs` runs every benchmark program in each mode it
declares (`modes` in bench.js) through the token simulator, two of them on
the board, 60 random programs in both modes against the interpreter (equal
under the contract), and the two pins above.

### Loop weights: belts in loops cost more

A belt inside a loop is travelled once per iteration, and run length is
latency, so a tile of it is worth that many tiles of a belt travelled once
per execution. The editor's **loop belts cost more** checkbox turns this
on, and **runtime loops ×** (1 to 32, curved: `2^(5p)`, the middle about
5.7, most of the travel at the low end; [compiler/loops.js](compiler/loops.js)
`guessFromSlider()`) is the guess for a loop whose count the program's
inputs decide. At 1 those are ordinary belts; at 2, twice as dear.

- **Which loops a node is in** is the lowering's to say: every node made
  while a loop is being *built* carries the ids of the loops round it
  (`node.loops`, a stack in `Lowerer.loopStack`); a loop peeled away at
  compile time is not one. `net.loops` lists them, `{ id, forever, trips }`.
- **A forever loop weighs 1**: it is the program's execution itself (every
  program is one, an activation program included).
- **A known count weighs itself** (at least 1). `tripsOf()` takes the
  variables the condition reads, grows that set through the body's
  assignments to them and the tests those sit under, and if every one is a
  constant at the point the loop is built and none of those expressions
  reads a stream, runs just that slice in the interpreter
  (`Interpreter.loopTrips()`). Measured from the build point, so a loop
  whose first iterations were peeled counts the rest: Bits to number's
  `for (i < 8)` peels one (its read makes `v` vary) and weighs 7.
- **Nested loops multiply**; an unknown inside an unknown is guess².
- **A run is in the loops both its ends are in.** A program input or output
  takes the loops of the machine at its other end (a read inside a loop is
  a token per iteration); a seed's run weighs 1; and a run into a loop
  variable's **entry lane** (`node.entryCh`, the merge's lane a value
  enters by) is never in the loop it enters -- the first version weighed a
  read made before a loop as though it ran every iteration. Copy forks and
  the machines a rewrite puts in were not made inside any loop: they take
  the loops their neighbours share, an entry lane counting as outside.
- **Where it applies**: the weight rides each netlist edge (`lw`) and
  multiplies that run's length in `runLength()` (so `layoutScore()`, which
  picks between every layout `compile()` tries), the annealer's wire
  length, and the dense placer's runs, its lower bound and its failure
  penalty. A block's own belts weigh what its heaviest internal run does.
  The router is unchanged: scaling one net's whole cost does not change its
  path. Module blocks are laid out **unweighted** and cached as before, and
  `netKey()` takes a weight only where it is not 1, so nothing cached
  without loop weights changes key.
- **Two things had to scale with it**, found because the first version
  came out *worse* than the unweighted layout under its own measure: the
  dense placer's temperature was a fixed 4, so weights of 5 annealed it
  five times colder (now times the mean weight); and its failure penalty
  was a fixed 60, so a long heavy run cost more routed than failed (now
  times the run's weight).

Measured over the corpus (blocks on, tries 4, one seed), each layout's
weighted length scored the same way, block belts included: the 18 programs
with no loop but their forever come out identical, and on the 11 with one,

| guess | weighted length, off -> on | area, off -> on |
|---|---|---|
| 4 | 34,923 -> **30,495 (-12.7%)** | 14,870 -> 17,930 (+21%) |
| 8 | 92,675 -> **83,607 (-9.8%)** | 14,870 -> 20,521 (+38%) |

-- the layout trading area for shorter loops, which is what the dial asks
for. Per program it is noisy (Primes at 4 came out 2% worse, one seed).
Collatz -21%, Mandelbrot -21%, Run-length encode -16% at 4.

Tests: the counts (a counter, an input-decided count, the peeled
remainder, a count under a test, nested), the weights (nested products,
entry lanes and a read before the loop at 1), the dial, and a compile
with weights on LVS-clean and scored with them. Mutation-tested: the
entry-lane rule removed, and `tripsOf()` always null, each fail them.

### Effort, and compiling off the main thread

The editor's **Effort** is `opts.tries` and `opts.netlists` -- Fast 1 x 1,
Thorough 2 x 2, Deep 6 x 2 (see "Experiments on the score") --
and each option names its **80th-percentile compile time** over the
examples and the benchmark, from [compiler/effort.js](compiler/effort.js).
Those numbers are measured, not guessed: `node web/tests/bench_layout.mjs
--effort` times `compile()` at each setting on a quiet machine, and they go
into effort.js by hand when the layout changes. They are Node on one core
of the measuring machine; a phone takes longer. Measured over the 29
programs:

Measured over the 29 programs as the editor compiles (blocks on, dense up
to 8 machines), first with an empty cache and then again:

| effort | first: p50 / p80 / slowest | again: p50 / p80 / slowest | score |
|---|---|---|---|
| Fast | 1.1 / 2.5 / 14 s | 0.2 / 2.0 / 12 s | 25,486 (-10%) |
| Thorough | 3.4 / 8.8 / 37 s | 0.9 / 5.6 / 35 s | 22,307 (-21%) |
| Deep | 7.4 / 23.6 / 94 s | 2.8 / 18.9 / 92 s | 21,572 (-23%) |

(Before the experiments below -- the polish, the tunnel price, two
netlists: Fast 25,701 at 2.3 s, Thorough 23,215 at 7.1 s, Deep 22,379 at
18.7 s.)

Twice as fast as before the profiling below (Fast p80 4.2 s, Thorough
14.8, Deep 40.6), the scores unchanged by it; Fast's score moved with the
dense placer's changes, not the speed-ups.

The score is against the plain layout's 28,173 (the earlier pipeline, 2
seeds). A compile now lays out twice (plain and as blocks), which is why a
warm compile is not instant; the cache saves the compaction, not those.

Compiling runs on a **Web Worker** ([compiler/ccworker.js](compiler/ccworker.js))
so a Deep compile does not freeze the editor: the Compile button shows
`Cancel (done/of)` while it runs, and a press terminates the worker.
Closing the editor cancels too. With no worker (none in the browser, or it
failed to start), it compiles on the main thread as before. The search's
float rewrite (Modules > "use the search's smaller circuits") builds its
own table in the worker.

The editor's live machine count stays the float lowering's: a mode's tables
take seconds to build the first time, too long for a keystroke. The status
line says so while a mode is on.

#### Where a compile's time went, and what took half of it

A CPU profile of Deep over the corpus (666 s): the main placer 70% --
the annealer 36% (a third of that its wire-length bookkeeping), the
router 31% -- and the dense placer 27%, nearly all of it routing. Five
changes, every one of them **exact** (the corpus scores bit for bit the
same, checked at Thorough program by program), took it to about half:

- **The router's search arrays are made once per layout** and stamped per
  search. Each route allocated and `fill()`ed `g`, `prev` and `how` the
  size of the whole grid times five headings -- for every net, in every
  one of the ~25 negotiation rounds.
- **A stale heap entry is skipped** (its key above the state's current
  cost plus the heuristic). Expanding it again relaxed nothing, since it
  uses the current cost; it only cost time.
- **The annealer keeps the stubs' wire length as a running total**
  (`ioSum`) and re-prices every edge to a stub only when the box moved;
  otherwise only the moved thing's own. Lengths are whole numbers, so the
  total is exact and every accept/refuse decision the same. An edge end
  caches its position object and pin, re-read only when its unit's block
  changes (a turn), in place of two Map lookups (one string-keyed) per
  length.
- **The box is not recomputed from scratch per move**: a refused move puts
  the saved box back, and an accepted one grows the units' extent by the
  moved rectangle unless the unit's old rectangle touched its edge (then
  a full pass).
- **The dense placer stops routing a move that will be refused** as soon
  as the runs so far plus the rest's lower bound exceed the Metropolis
  limit (the bound it already applied once, before routing, now applied
  after each run). And **a pin walled in on every side fails at once**
  rather than after searching the whole window -- failed searches were
  40% of the dense router's work at 10-20x the cost of a successful one.
  The first version of that check refused a run whose two pins share a
  cell (two machines one cell apart: a one-belt run), which changed Reverse
  fours' score; caught by comparing it, instrumented, against the full
  search on every call.

Tried and **not** kept: rerouting only the congested nets after the first
negotiation round (incremental PathFinder). 7% faster, but 1.8% worse
(Run-length encode +11%): rerouting the rest each round with the updated
prices is what keeps them out of each other's way.

### Module instances: `use`, and `emit` / `read` on ports

A program can hold an instance of a library module and talk to it through
its ports, which are streams:

```
use acc s;                       // one instance of the library's "acc"
use "compare-exchange" ce;       // a name that is not an identifier
emit(s.a, v);                    // to an input port
let t = read(s.sum);             // from an output port
fn lo(p, q) { emit(ce.a, p); emit(ce.b, q); let h = read(ce.hi); return read(ce.lo); }
```

**One instance, shared.** Every emit to a port, from any call site, in
any loop or branch, joins the one ordered stream into that port, and
every read of an output port splits off the one stream out of it -- the
stream machinery inputs, outputs and queues already use (a queue is the
one-port case: its FIFO between its push stream and its pop stream). So a
stateful module (a stack, a RAM, a running total) means something, and a
pure one trades throughput for area: ten call sites, one multiplier. The
inlined `fn` and the functional modules stay for parallel copies. A
function wrapping an emit and a read is a "method" with no new mechanism,
since functions are inlined and may already touch streams; nested calls
through one instance work (`lo(lo(a, b), c)`), and so does emitting into
an instance a value read from it.

- **Ports** are named by their name with anything but letters, digits and
  `_` dropped ("in 0" is `in0`), or by position (`in0`, `out1`).
  `bindDevices()` rewrites every port a read or an emit names to one
  canonical stream (`s.#i0`), or the two spellings of one port would be
  two streams into it. It runs in `compile()` and in the editor's live
  lowering (`libModules()`); the parser knows only that `s` is an
  instance, since which ports a module has is the library's business.
- **The lowering** (`Lowerer.device()`) builds the module's netlist once,
  after the queues: each input port fed by its emit stream, each output
  port read by its read stream, its machines one module instance of the
  module's name -- so it is laid out as a block (an exact module's own
  layout, where the instance is wired as it, which it is by construction)
  on a layer of that name. Two things it needed:
  - **Its inputs are back edges.** A value read from the instance may be
    emitted back into it (`ce.a <- ce.hi`): a cycle through the shared
    instance, which its tokens' order makes sound, as a queue's is. The
    topological order refused it ("a cycle without a back edge") until the
    input feeds were marked, as a loop's way round is; and a cycle inside
    the module is found by a DFS and marked the same way.
  - **No rewrite touches it** (`node.device`; `search.js` `pieces()` and
    modlib's sets skip such machines). The compare-exchange is also a
    functional module, and the rewriter found the instance's own machines
    computing it and replaced them -- dropping those back edges. The
    program asked for this module; for a stateful one a rewrite could
    change what it does.
- **The interpreter** (the oracle) runs an instance as its module's own
  netlist in the token simulator (`makeRunner()`): a read takes the next
  value of that port from running it on everything emitted so far.
  Exact, because a dataflow network's outputs are a function of its inputs
  whatever the timing (Kahn); quadratic, which is fine for an oracle, and
  memoised on the input counts. Port nodes are renamed by position (names
  need not be unique) and an output driving two edges gets explicit copy
  forks, which the simulator wants.
- **A Source feeding a belt is a module's machine**, not a constant
  (`moduleFromStamp()`): a compiled program's stamp has them (the forever
  loop's "go round"), and making a module from one failed with "a
  constant's Source must sit against the port it feeds" until it was. Only
  a Source handing its value straight into a machine is a docked constant.
  Exact matching compares a Source's value.
- **Errors**, each with its line: no such module; no such port (with the
  module's ports listed); emitting to an output or reading an input; a
  name that is not an instance; an instance named without a port; a port
  nothing is ever emitted to; an instance nothing is ever read from (it
  would do nothing anyone can see). An output port nobody reads dangles:
  what reaches it is discarded.

Semantics worth knowing: every emit makes whatever the module makes of
it, and a read takes the **next** value, not the latest -- a loop that
emits three times and reads once leaves two waiting on the belt. And the
belts between the program and an instance hold few values, so emitting
many before reading any can jam, as a queue can.

Tests: a running total from one call site and two, by name and by
position, in a loop, in a branch, behind a function; the compare-exchange
nested and fed back into itself; under Integers; every error; and a module
written as a program, compiled, made a module from its stamp and used --
its own layout offered, matched and right on the board. Each is checked
interpreter against board and by LVS. Mutation-tested: a read taking the
latest value, ports not made canonical, the input feeds not back edges,
and the rewriter allowed in each fail them. Checked in Chromium: a
program `use`-ing a library module counts its machines live and compiles
on the worker with the module's layer.

#### Calling an instance like a function

When a module's ports line up -- one value in on each input and one out on
each output per call, as a pure function's do -- it can be called:

```
y = f(a, b);                     // one argument per input, its one output
h = ce(a, b).hi;                 // one output of several, by name
let (lo, hi) = ce(a, b);         // all of them; _ drops one
(lo, hi) = ce(a, b);             // assigned
s(x);                            // alone, for its effect on a stateful module
```

All of it is **desugared in `bindDevices()`** into phase 1 (`desugarCalls()`),
so the interpreter and the lowering do not know calls exist. An expression
call becomes a call to a generated function (`f#call#k`, a name no program
can spell) that emits each argument to its port, reads **every** output and
returns output k. The statement forms become: the arguments into
temporaries, the emits, then a read per output. The instance is still one,
shared by every call.

Two rules carry the semantics, and each is mutation-tested:

- **Every call reads every output**, even the ones it does not return.
  An output left unread keeps its value on the belt, and the next call's
  read of it gets that one: `ce(a, b).hi - ce(a, b).lo` came out wrong
  the moment the generated function read only the output it returned.
- **Every argument is evaluated before any emit.** A nested call to the
  same instance in an argument (`let (m, n) = ce(ce(a, b).lo, c)`) emits
  its own tokens; emitting this call's first argument before evaluating
  its second would interleave the two calls' tokens on the input ports.
  An expression call gets this for free (a function's arguments are
  evaluated first); the statement forms use temporaries for it.

**A program using only calls stays an activation program** (`y = f(a, b);`
with `in`/`out` as variables): only a raw `emit`/`read` on a port makes it
a stream program, so the parser no longer forces stream mode for `use`.

Errors: the wrong number of arguments (with the module's inputs listed);
a call to a module with several outputs that takes neither one nor all
(the message names both forms); an unknown output; the wrong number of
names; `.port` or a tuple on a plain function; a plain function's call
alone ("does nothing", as before); a call alone that picks an output.

Modules whose ports do not line up -- a stack with a push port and a pop
port, which take different numbers of values -- are used through `emit`
and `read`; a function wrapping them is the method (`fn pop() { emit(s.pop,
1); return read(s.top); }`).

#### Remaining phases (not built)

Phases 1 (`use`, `emit`/`read` on ports) and 2 (calls) are done; the user
asked to stop there and try them first. What is left, designed far enough
to pick up:

**Phase 3: methods stored with a module.** A stateful module whose ports do
not line up (a stack: a value port, an operation port, an output) is used
through `emit`/`read`, and the wrapping functions are written in every
program that uses it. Store them with the module instead:

- **Data:** `module.methods`, source text of ordinary `fn` definitions in
  which `self` names the instance: `fn push(v) { emit(self.v, v);
  emit(self.op, 1); return v; } fn pop() { emit(self.op, -1); return
  read(self.top); }`. Kept in the library like the rest of the module, so
  it exports and imports with it.
- **Syntax:** `s.push(x)` and `let t = s.pop();` -- a dotted call. Parser:
  `id . id (` in `primary()` (and as a statement in `simple()`, where it is
  a `callstmt`), giving `{ k: "call", name: "s.push", ... }`.
- **Binding:** in `bindDevices()`, for each instance, parse the methods
  (a parse of the text alone: `fnDef` only), rename each to `s#m#push`,
  replace `self.` with `s.` in every stream, add them to `prog.fns`, and
  rename calls `s.push(...)` to them -- before `desugarCalls()` and the
  port check, so the ports inside methods are checked and made canonical
  like any others. Errors in a method name the module and the method.
- **A method with nothing to return** has to return something today (a
  function must end in `return`). Either let methods omit it (a `void`
  method usable only as a statement), or keep the rule and document
  `return 0;`. The first is nicer and touches `fnDef()`.
- **UI:** a text box in the module sheet (modsheet.js) and the Modules
  view's Edit, checked by parsing on save.
- **Tests:** a stack built from a stamp with push/pop methods, through
  the interpreter and the board; a method calling another method; a
  method error's message.

**Phase 4: modules written in the language.** `device NAME { in ...; out
...; queue ...; fn ...; <body> }` at the top level: a sub-program whose
streams are the module's ports. Then a module needs no stamp at all, and a
queue is the built-in case of the same idea.

- **Lowering:** parse the block as its own program (it is one: the same
  grammar), `lower()` it to a netlist, and wrap it as a module
  `{ kind: "module", name, inputs, outputs, net, exact: true }` added to
  the list `bindDevices()` binds against -- so `use NAME s;`, calls and
  methods all work unchanged, and the instance is laid out as a block by
  signature like any module (and cached).
- **The oracle:** the interpreter should run the device's *source*, not
  its compiled netlist (phase 1's `makeRunner()` runs the netlist, which
  is fine for a stamp but would make a source device its own oracle).
  The same Kahn argument gives a cheap way: rerun
  `new Interpreter(sub).runStreams(inputsSoFar)` on each read and take
  the next value -- no coroutine needed.
- **Open questions:** devices using devices (allow, forbid cycles); a
  device's top-level code (runs once, before its `forever`, as a stream
  program's does); whether `queue q[16]` should become
  `use queue(16) q` with `q.push`/`q.pop` (keep the old spelling either
  way -- saved programs use it).

**Known gaps, any phase:**

- **Deadlock is not checked.** Emitting many values into an instance
  before reading any can jam the belts between them (as a queue can). The
  token simulator could run each compiled program with small capacities
  on random inputs and warn; the domain rewrites already have a
  simulator-based safety net to copy from (domain.js `lowerIn()`).
- **Arrays of instances** (`use acc s[4]`, `s[i].a`) would need constant
  indices at least -- a runtime index is a mux over instances.
- **The interpreter's runner is quadratic** (it reruns the module on
  everything emitted so far for each read). Fine as an oracle; a long
  stream through an instance in the editor's interpreter would want an
  incremental token simulator.

### Experiments on the score

Thirteen hypotheses, written down before testing, the promising ones
tested. Two kinds of measurement: `node web/tests/bench_layout.mjs OPTS
--avg 12` (layout() alone, LVS-checked, the mean of 12 seeds; `--seed0`
runs another set -- three sets of 4 seeds spread +-1% on their own, so
12 seeds resolve about +-0.6%), and the whole compile as the editor runs
it at an effort. Baseline 28,281 (12 seeds).

**Kept** (all on by default now):

| idea | layout score | time |
|---|---|---|
| **The polish** (`polishFinal()`): every unseeded run rerouted at its score's own length on the squeezed layout, every other cell a wall | -1.4% (paired: same placements) | ~0 |
| ...plus **stub sliding**: an input's run may start, an output's end, at any free edge cell a cell clear of the other stubs | a further -0.5% | ~0 |
| ...plus a **second squeeze** of the polished layout | a further -0.2% | ~0 |
| **Tunnel price 5** (was 7; 4: +0.7%, 6: -1.3%) | -1.6% | 0 |
| all four together | **-2.8%** (27,499) | 0 |
| **Two netlists at half the tries** (`opts.netlists`) | Thorough -1.7%, Deep -1.5%, against the same tries spent on one | +15-20% |

The polish first ran *inside* the router, before the squeeze, and was a
wash: -1.6% run length, +2.3% area. Its gain was tunnels replacing belts,
and a tunnel end or a bend in a line the squeeze would have deleted keeps
that line. On the squeezed layout the box is already fixed, so a shorter
run is a lower score and nothing else. Its guard against accepting a
longer run is redundant (the run's old path is always still on offer to
the search; mutating it to accept 3 longer passes), and the test pins the
tunnel price instead: pricing a tunnel at 2 fails it.

Laying out the best two netlists rather than one: at Fast's single try it
is worth exactly what a second try is (-10.6% vs -10.7%: Fast is mostly
seed noise); at Thorough and Deep, where each netlist gets several tries,
the alternative netlist itself pays -- 2 x 2 scored 22,307 against 4 x 1's
22,683, and 6 x 2 21,465 against 12 x 1's 21,798. End to end, against the
efforts before these experiments (`bench_layout.mjs --effort`): Fast
25,701 -> 25,486 (-0.8%, p80 2.3 -> 2.5 s), Thorough 23,215 -> 22,307
(-3.9%, 7.1 -> 8.8 s), Deep 22,379 -> 21,572 (-3.6%, 18.7 -> 23.6 s).

**Not kept** (12 seeds unless said; code removed):

| idea | score | why it fails |
|---|---|---|
| Pin swapping (Max a<->b, Mac x,out0<->y,out1, Swap y,out1<->z,out2), an annealer move; 195 of 1,072 machines have a wired swappable pair | +1.2% | unclear; the swaps are accepted early at high temperature and fix a worse wiring |
| Moving a unit to the median of its pins | +4.4% (4 seeds); in the hard phase only -0.2% | in the soft phase it piles units onto one spot and the legaliser scatters them |
| Exchanging two units | -0.6% alone, and made the combination worse | within noise |
| Copy-tree swapping (`copySwap`, exists, off) | +0.4% | noise |
| Turn price 0.5 (was 0.15) | -0.6%, nothing on top of tunnel price 5 | |
| Routing longest nets first / a shuffled order per round | ~0 | |
| Every spacing tried, best kept (0.75 beat 0.5 in 40% of layouts) | -2.9% at 2.7x time; 0.5 and 0.75 only -2.8% at 2x | a second try costs the same and gives -4.1% |
| Twice the annealing rounds | -0.6% at 1.6x | a second try is far better value |
| Dense placement up to 12 machines (was 8) | -0.3%, Thorough | the medium programs are not where dense wins |
| Rerouting only congested nets (from the profiling) | +1.8% | |

Untested, recorded for later: re-placing with routed lengths in the loop
(a short zero-temperature anneal penalising each edge's detour, then
reroute); a copier choice per fork at layout time; re-associating sums
(`(a+b)+c` vs `a+(b+c)`) as alternative netlists beside the copy orders --
the netlist result above says that is where gains are.

### The module library

Every module instance has a **signature** (library.js `instances()`): its
members' types and constants in creation order, its internal edges and its
ports. Instances built by the same code path list their members in the same
order, so this needs no graph matching (isomorphic instances built otherwise
just do not share a layout). Over the corpus' 29 programs: 193 instances
fall into 64 signatures, six of them with 10 instances or more (`abs`,
`equals`, `min` and `branch order` among them).

**An entry is a signature's layout**, placed by `layout()` as one rigid
block (`opts.library`, a Map from signature to entry): its machines, docked
Sources, belts and tunnels exactly as laid out, its internal edges never
routed or annealed, and a pin per port where the main layout's run ends (an
input, facing `face`) or starts (an output). `macroBlock()` keeps each
dangling output's cell empty, refuses an entry whose pins are walled in, and
marks the internal edges that are hand-offs, since LVS reads `lay.direct` as
exactly the hand-offs and a macro's other internal edges are runs. A macro's
tunnels count as fixed spans in the no-overlap rule.

**Laid out alone** (`layoutModule()`): the instance's subnet through
`layout()`, its stub runs then dropped so the pins sit right at the ports.
Compiling with **modules as blocks** (`opts.blocks`, a checkbox in the
Modules view) uses the library's entry for each signature, or one laid out
alone on the spot. Measured over two seeds on the 29 programs: **27,970 to
the flat layout's 28,173** -- level. Rigid blocks cost the annealer nothing
it could not recover, and every program passed LVS and ran right on the
board; a hand-tightened module can only improve on that.

**By hand, on the board.** The Modules view lists this program's
signatures. **Edit on board** pastes one (the library's, or laid out alone)
with a label on each pin, "in 0" / "out 1" -- the port's index in the
signature. The player reworks it with the ordinary tools, box-selects it
*with its labels* (View > labels must be on: hidden labels are not
selectable, and the refusal says so), reopens the compiler and presses
**Save selection**. `captureEntry()` then:

- finds the pins from the labels (each label's centre cell), and which
  machine port each is against, so an input pin's belt faces the port;
- places the selection on a blank board with a belt on every pin and reads
  the runs and hand-offs its own simulation derives;
- matches machines to the module's members by backtracking, by type, every
  internal edge and every docked constant (with its value) present;
- runs `lvs()` against the module's subnet, and keeps the entry only if
  nothing is wrong.

An output pin's belt points at a free cell, not straight on, when straight
on is another pin: two belts pointing on would make one run there, which in
a real layout -- each run's belt pointing along its own path -- never
happens. Found by the round trip of every signature in the corpus, as laid
out, turned and mirrored: 192 of 192 now.

The library lives in the browser (`store.js`, `gates.web.cc.library.v1`)
as the same JSON **Export** writes and **Import** reads, so a library moves
between devices like the other browser-only saves. JSON has no -0 and no
NaN and the lowering uses both (a multiply is `Mac(a, b, -0)`), so they
travel as strings; an import that met that as a plain 0 would have put a
wrong constant in every multiply. A malformed entry costs only itself.

The library view lists the **float** lowering's modules; a program compiled
in the integer or boolean mode may have other signatures, which are laid
out alone when compiled.

Tests: every signature of three programs round-trips (turned and mirrored)
and the whole program then compiles with those blocks, passes LVS and the
interpreter's answers on the board; a turned machine, a changed constant
and a missing label are refused; export/import round-trips; every program
compiles with modules as blocks and passes LVS. Checked in Chromium: Edit
on board, place, box-select, Save selection saved the layout.

### Small nets: the dense placer

Add and multiply came out 9×9 with 22 belts at any effort, where a hand
layout needs almost none. Not an annealer bug: the main placer's model
cannot express the answer. Units are kept a gap apart, so every edge not
docked in the greedy pre-pass costs a belt (here: none docked); it
optimises pin-to-pin distance rather than routed length; stubs sit outside
a margin; and on a net this small every seed converges to the same
layout, so Deep buys nothing.

[compiler/dense.js](compiler/dense.js) is the placer for small nets: no
gap, a machine may touch another wherever the two faces are a connection
the netlist wants (a hand-off, no belt) and every other port keeps its cell
free, each candidate **routed for real** (A* with tunnels over typed arrays,
generation-stamped), annealed with restarts. A lower bound (pin distances
plus the bodies' box) rejects a move without routing when even the bound
would be refused, which leaves the Metropolis decision unchanged.
`opts.pins` lays out a module (pins at its ports, each reachable from
outside) rather than a program (stubs on the edge).

Measured, LVS clean throughout:

| | main placer | dense |
|---|---|---|
| programs of 3-6 machines (score) | 525 (Thorough, ~0.1 s each) | 353 (-33%; 0.2-29 s each) |
| the corpus' 62 module signatures | 1,638 (`layoutModule`, tries 4, 4.8 s) | 1,130 (-31%, 97 s) |
| every program, modules as blocks (2 seeds) | flat 28,173; auto blocks 27,970 | **dense blocks 25,015 (-11%)** |

With dense blocks the sorting network is -25%, the 4-bit adder -34%, the
4-bit compare -26%; a few loop-heavy programs are worse (Newton +16%,
Mandelbrot +9%). Find and replace **failed to route** with dense blocks (a
tight module can leave a pin in a pocket two runs must share). Requiring
every pin on the module's edge (`opts.pinsOnEdge`) fixes that and costs
everything: 47 of the 62 signatures then had no legal layout and the gain
vanished (28,427). So it is off, and `compile()` keeps the best layout that
routes -- a block layout that does not is simply not chosen. Still open: a
stub could be the pin itself when the pin is on the box's edge.

**Runs holding several seeds** (`in turn`'s rings: a Merge's control output
looped back into its own control, holding 2-4 tokens) took two fixes, and
until both landed dense found no layout for them at all:

- **The router counts cells.** A run with n seeds needs n belts, so its
  state is (cell, heading, cells so far), capped one past n (`NL`, 5: four
  seeds at most); without the count, a longer path through a cell already
  reached more cheaply is never found. The seeds sit on the run's first n
  cells, which must be belts, so a tunnel may start only past them.
- **A pin may be reached by a tunnel.** A ring from a Merge's east face back
  to its west face goes round the north side (walling in its lane inputs)
  or the south (its output), so some pin is always enclosed. The program's
  router reaches it by tunnelling under the ring, as it can under any
  block's belts, so both pin checks -- dense's, and `macroBlock()`'s
  refusal in layout.js -- count a cell as reachable across a jump of 2..5
  to a free exit, followed by a free cell or by the pin itself. Fixing only
  the router left the pin walled in on every layout. In dense a pin reached
  only that way is **charged** `TUNNEL_PIN` (10, about the tunnel's cost to
  the program's router), not counted free: free, such layouts won modules
  in isolation and cost the programs that used them (+3.6% over the
  corpus at one seed).

Measured over the corpus with blocks on, three layout seeds each: 25,203
before, 24,870 after (-1.3%, inside the seeds' own ±900 spread), LVS clean.
So neutral overall. `in turn` now gets dense blocks (51.5 and 52.5), but
Reverse fours laid out with them scores 236.5 against the plain layout's
178, so `compile()` keeps the plain one there.


`lower()`'s **`opts.orderSeed`** breaks ties in the topological order at
random. Every topological order keeps copy chains acyclic, and which one
the chains follow decides how many forks are needed: the best of 32
orders saved 38 machines over the corpus (-3.5%, forks 175 -> 137; Add and
multiply loses its fork, since its uses can chain through the Mac). The
token simulator agrees on every order tried; one order of Sum to n defeats
the main layout at every spacing ("routing did not converge"), so a choice
must fall back past an order that does not lay out -- which `compile()`
does (below).

#### Head-on tunnels, everywhere; and a run that crossed itself

**Head-on** (the editor's checkbox, `opts.layout.headOn`: every tunnel
entrance fed straight along its axis) was honoured by the main router and
the polish but **never reached `dense.js` or the module blocks**:
`compile()` called `denseLayout()` and `layoutModule()` without it, and
their cache keys did not include it. So small programs (dense) and blocks
came out with side-fed entrances -- 10 over the corpus. It now reaches
every layout `compile()` makes, and is part of the dense and block cache
keys (`|h`), so a head-on compile never reuses a side-fed block.

Exits are another matter: 654 over the corpus feed a belt that turns at
once, which the rule never covered. **`opts.straightExits`** makes them
carry on straight first (a jump lands one cell past the exit's belt; the
squeeze keeps that belt unless the next one carries on too), in the
router, the polish and dense.js. It is **off, and not in the UI**: on top
of head-on it cost +22% score and 3x the time (head-on alone costs +9%,
as it always has -- measured identical on the code before this).

Testing it found a **real bug in dense.js**: its search does not see its
own path, so a run could cross a cell twice -- a tunnel's exit then a belt
of the same run on it. Two entities on one cell is a board that does not
fit together (`placeOnBoard()` places one and drops the other), and in the
editor that is a stamp missing a belt or a tunnel end, which can leave a
machine unfed. A path that revisits a cell is now a failed route, as the
main router's always was (`DENSE_VERSION` 4, so cached dense layouts are
redone), and **`compile()` drops any candidate layout whose entities share
a cell**, whatever made it. The test removes both guards to fail.

### What compile() tries, and keeps

`compile()` now tries several things and keeps the one with the best
`layoutScore()`:

- **Copy orders** (`opts.orders`): the program lowered with that many
  topological orders (`orderSeed`), fewest machines first; an order whose
  netlist will not lay out falls back to the next. The best
  `opts.netlists` distinct netlists (duplicate lowerings skipped) are each
  laid out with everything below, and the best score kept -- Thorough and
  Deep lay out two (see "Experiments on the score").
- **The plain layout**, always.
- **Dense, for a small program** (`opts.denseMax` machines or fewer, with
  `opts.denseRestarts`).
- **Modules as blocks** (`opts.blocks`): each module instance a block --
  the player's layout of its signature, a functional module's own layout
  where the instance is wired exactly as the module, else one compacted by
  `dense.js` (modules of up to `denseModuleMax`, 6, machines; bigger ones by
  the main placer). Only the two tightest spacings are tried: the plain
  layout is in hand if they do not route.

**Computed at most once.** `opts.cache` (a Map; the browser keeps it,
`store.js` `getCache`/`putCacheAdds`, newest 600) holds every compacted
module, keyed by signature, area weight and `DENSE_VERSION`, and every dense
small program, keyed by `netKey()` (a hash of the netlist) and the
settings. A change to any of them is a new key, so nothing stale is ever
read and nothing is computed twice. Bump `DENSE_VERSION` whenever dense.js
can lay something out differently. `compile()` returns what it added
(`cacheAdds`), since the worker has no storage of its own.

**The dials**, on the editor's bar under Values and Effort: *dense up to N
machines* (0 to 16, default 8) and *modules as blocks* (on). Effort sets the
rest (`effort.js`): Fast tries 1 layout, 4 orders, no dense program;
Thorough 4, 16, dense with 3 restarts; Deep 12, 32, 8.

### Functional modules

[compiler/modlib.js](compiler/modlib.js). A module is a small circuit with
named inputs and outputs, and it goes **wherever a piece of a program
computes the same thing** -- not only where a piece is built the same way.
Every machine in it must fire on every input and emit on every output
(Shear, Mac, Max, Floor, 1/x, Swap), so swapping it in changes values,
never when tokens flow.

- **Matching** (`moduleRewriter()`, a lowering rewrite): connected sets of
  pure machines (neighbours through a wire or through reading the same one
  -- a compare-exchange's max shares only its inputs with its min) from the
  module's size up to four more; those with as many inputs as the module and
  every result one of its outputs are fingerprinted for every assignment of
  inputs, on test vectors that include values made from either side's
  constants, and confirmed on a larger set. Never more machines than the
  piece, counting the copies a module needs when it reads an input more
  often than the piece did.
- **Under a contract it matches as the contract reads values.** In float
  mode "the same" is bit for bit, which is strict: a Swap-based min differs
  from `-max(-a, -b)` only on ±0 ties, and never matches. With Integers or
  Booleans, a piece whose inputs are all integer or 0/1 typed is tested on
  those domains and each result compared by its observation (`domain.js`),
  so it does. The rewrite runs inside `lowerIn()`, before the contract's
  own, under the same token-simulator safety net.
- **The payoff, measured:** a compare-exchange made from a stamp (a fork, a
  subtract, one Swap) under Integers takes the sorting network from 95
  machines to **57**, score 2,701 to **1,375 (-49%)**, all 19 comparators
  replaced, right on the board, on a layer of the module's name.
- **A node the pass made is never matched again**: two modules computing
  the same thing would otherwise trade a piece back and forth for ever
  (the first version hit its round limit doing exactly that).
- **A fork keeps its input's type** (`domain.js` `types()`): `Max(x,
  lowest)` read as `real` from its constant, so every value after the first
  copy left the integer contract and only 5 of 19 comparators matched.

**Copies may chain through a module's machines**, which changes an
instance's internal wiring from the module's own. Forbidding it cost one
fork per comparator (57 machines became 76), so it is allowed, and an
instance wired otherwise than its module is laid out by signature like any
other; the module's own layout serves the instances that match it.

**From a stamp** (`openPorts()`, `moduleFromStamp()`; the sheet is
[compiler/modsheet.js](compiler/modsheet.js), from the stamp menu's **Make
module...**): the sheet draws the stamp with every open port numbered -- a
machine port with nothing on it, or a belt run with a loose end (a compiled
program's stubs: a run fed by nothing into a machine is an input, one out of
a machine ending at an empty cell an output; the first version saw only
bare machine ports and found no inputs on a compiled stamp at all) -- and
asks for a name per input, which
outputs to keep (a pass-through is unticked by default; the others are
discarded, as a dangling output is) and the module's name. The netlist is
read off the board's own simulation of the stamp with a belt on every kept
port; constants are Sources docked against their port; the layout is the
stamp itself, pins named by the member port they serve (`i@m.ch`), so an
instance leaving an output unused still finds the rest. Refused, with a
reason: a constant reached by belt, an open input left unnamed, a belt that
goes nowhere, an input fed twice or not at all, a seed on an input's or an
output's run. A kept output's test belt points at a free cell (straight on
if it can), never into a run of the stamp's, which it would join -- the
first version did, and broke a stamp of `loop variable` into "a belt goes
nowhere".

#### Exact modules: a stamp that holds state

A stamp with a **Route**, a **Merge** or a **seeded run** becomes an *exact*
module (`mod.exact`) rather than being refused. Matching by trying values
is only safe for pure machines: a Route emits on one output chosen by the
data, a Merge leaves the lane it did not select loaded, and a seed is a
token from before the first activation -- all invisible to a fingerprint of
values, and any of them could make a swapped-in piece emit a different
number of tokens.

So an exact module is never rewritten in. It stands in only where a piece
of a program is **wired exactly like it** (`exactEntryFor()`, from
`compile()` for each module instance, before the cache): the same machines
with the same constants, every member port fed the same way -- the same run
from the same member port carrying the same seeds in the same order, its
own token on the same port, or an input -- and every output the piece uses
one the module keeps. Members are matched by a backtracking search over
type-and-constant-equal pairs, so the stamp's machine order is free. Then
the two behave the same token for token, whatever the timing, and the
module's layout (the stamp) is the instance's block, with its members and
`i@m.ch` pins renamed to the instance's. Back flags (lowering bookkeeping)
and seeds on an input's run (which ride outside the block) are ignored.

- **A seeded run fed by nothing** is the module's own token (the lowering's
  `seed` node), not an input: `openPorts()` reports it as `kind: "seed"`
  with its values, and the sheet shows it as such.
- **Your modules are tried with blocks off too**: with "modules as blocks"
  unticked, `compile()` still tries a layout where your own (exact or
  functional, or a signature layout you saved) are blocks and nothing else
  is.
- Checked on the corpus: every stateful gadget's own layout, made a stamp,
  made a module, matched its instance and compiled LVS-clean (25 of 25 that
  build), several better than the plain layout (GCD 330.8 to 294.8,
  Factorial 303 to 283, Bits to number 786.5 to 696).
- **It found a layout bug**: a **one-member** macro block was taken for a
  lone machine, so the annealer's turns and the final orientation pass put
  a bare machine in its place and dropped its belts -- a block whose only
  run is its token lost the token. Blocks are excluded from both.
- Tests: the instance matches and not with another token or constant, LVS
  with blocks on and off, never rewritten in; a synthetic one-Merge module
  whose control is its own seed. Mutation-tested: seeds not compared, and
  the one-member macro fix reverted, each fail them.

**Mined** (`mine()`, the Modules view's *Find modules in the corpus*):
every connected piece of 2 to 5 pure machines with 1 to 3 inputs and 1 to 2
results, across the examples, the benchmark and the saved programs, grouped
by what it computes (results' fingerprints, inputs in the order giving the
smallest key); each group's smallest circuit, ranked by uses times size.
Named by its machines (`mac·max·mac (2→1)`) until renamed; **Add** puts it
in the library, laid out (dense, cached) on first use. On today's corpus
the top of the list is fragments of the compiler's own `min` and `abs`:
mining works on the value graph, so that is what recurs.

The library holds both kinds -- signature layouts, and modules under
`module:<name>` -- and exports and imports them together. The Modules view
lists your modules (Rename, Edit on board where there is a layout, Remove)
and the mined candidates.

### Checking it

`tests/compiler.test.mjs`, at both ends of the pipeline:

- **The netlist** against the interpreter through `tokensim.js`, with
  random edge capacities and at capacity 1 everywhere (any deadlock shows as
  a stall), over a 25-program corpus and **150 fuzzed programs** (random
  straight-line code, ifs and bounded loops; 109 of them lower to runtime
  loops).
- **The board**: `lvs()` places the stamp on a blank `Board`, builds a real
  `Sim`, and checks that its own segment table, direct hand-offs and gate
  drains *are* the netlist -- every edge one run with the right source,
  destination and seeds, no stray run or hand-off, every constant reaching
  its port with the right value. Then `runOnBoard()` feeds the input stubs'
  tails and takes from the output stubs' heads, as belts joined to them
  would, and compares with the interpreter: the corpus, 12 fuzzed programs
  and every editor example.
- **Stream programs**: 15 hand-written ones (count zeros, a latch, reversal,
  length-prefixed sums, emits in nested loops, a read in a ternary arm, reads
  inside a function...) and **120 fuzzed** (reads in expressions, emits in
  branches and bounded loops, state across iterations), through the token
  simulator at capacities 1-3 and run until idle, and on the board; a sort
  through a queue; every editor example on the board; and every program in
  `compiler/bench.js` on the board with its own inputs.
- Errors with their lines, folding, the arithmetic, the stubs' geometry,
  head-on tunnels both ways.

Mutation-tested: the loop seed's value, the steered Route's sides, seeding
every chained edge, chaining a node into itself (`Mac(a, a)`), the kept-empty
port cells and the `!A && !B` rule each fail it; for streams, the seq
state's seed, its E-dropping Max, the loop gadget's exit polarity, the if
gadget's hold, the chain check reduced to the next use, and dropping GO's
trigger or its update after a read (these last two only once the corpus had
programs whose failure is an extra output). One rule is **defensive**:
an input stub never faces off the stamp's west edge -- inputs sit at x = 0
and everything they feed is east, so the router never picks west anyway.

## Graph3D: the board as a tangle of springs

**[graph3d.md](graph3d.md) is the design record and spec** -- read it first;
it holds the reasoning, the decisions and the slices to come. In short:
[graph3d.html](graph3d.html) shows a board's simulation as a 3D graph --
gates as rigid boxes, each belt run a chain of beads (one per tile, buried
underground tiles included) between the ports it joins -- simulated by a
position-based solver on **WebGPU** at an adjustable temperature, with the
game's own exact tick (`FastSim`) driving the tokens along the chains. It is
an experiment toward a substrate whose runs grow and shrink (Parks'
algorithm), not an editor: nothing in 3D edits the board.

- **Reached** from the editor's **Board > Open in 3D view**, in the same
  tab. The board goes to the browser saves as `(3D view)`, and the editor's
  history entry is marked `#from3d`, so coming back (the browser's back
  button, or the 3D panel's "Back to the editor") reopens that board rather
  than resuming an older one. Or open `graph3d.html` directly and choose
  any browser save, bundled save or `.npz`.
- **It wears the editor's colours**: status colours, afterglow, truthiness
  and layer tints, read (never written) from the editor's preferences
  ([graph3d/status.js](graph3d/status.js)).
- **It plays the editor's sound** ([graph3d/audio3d.js](graph3d/audio3d.js)),
  with the board's or the editor's dials. A rewrite *retunes* the runs it
  resized (the synth's `retune` message: same voice, new pitch) rather
  than re-attacking every drone.
- **Its only coupling to the app** is reading: `Board`, `Sim`, `FastSim`,
  `saves.js`. Nothing in the editor, the sim or the renderer knows it exists
  beyond that one button.
- **Slice 2 is built**: runs grow and shrink between windows of ticks
  ([graph3d/rewrite.js](graph3d/rewrite.js)). On the tick, Parks' algorithm
  grows the smallest full run of an artificial deadlock (found locally, as
  a cycle of gates that made no progress in the window). Everything else
  follows the physics, ticking or paused: a noodle stretched past **taut
  above** grows a tile and one under **slack below** shrinks one (two
  sliders that keep their order, opening a hold window), never past what
  the run holds plus **keep spare**, and while ticking never fuller than
  **max fill**. The tick is still the game's own: a rewrite resizes
  the run on the FastSim's own arrays (`resizeFast()`, exact: it keeps every
  entry tick, and is held tick for tick to the old write-back, resize and
  recompile). Each rewritable chain reserves bead slots and a block of
  spring slots, so a resize relinks that chain alone and writes only its
  slots to the GPU, which never reads anything back: about 4 µs a resize
  on a 1,366-run board. Rewrites queue and leave at a **rewrites / s** dial
  in random order, never as a wave. Each is **spliced** over a splice time
  on the GPU: new links start at rests that keep the pull they had and
  ease to their own, and a shrink closes the last link before merging its
  bead, so nothing jerks. Tension is measured on the GPU at **tension
  reads / s**; one run changes at most once a reading taken after its last
  splice ended. **View > rewrite debug** colours each run by its rewrite
  status, and **Sim > tension rewrites** switches the tension rules beside
  Reset. A **size exponent** (0 by default, the old
  physics) scales gates' mass and spacing push with their size. See
  graph3d.md, "Rewrites in place, and a stream of shrinks" and "Tension,
  splices, and mass by size". Spacing searches a sorted grid of half-range
  cells and is worked out every **spacing every** substeps; physics
  substeps are a fixed length, so a slow frame slows the physics rather
  than changing it; the readout profiles CPU and GPU time per frame.
- `tests/graph3d.test.mjs` holds the graph to the sim,
  `tests/graph3d_rewrite.test.mjs` the resizing and the rules, and
  `tests/graph3d_status.test.mjs` the colours against the editor's rules,
  and `tests/graph3d_presets.test.mjs` the presets (all in the suite); `tests/graph3d_gpu.mjs` (by hand) runs the page in headless
  Chromium on WebGPU -- see "Testing".

## Saving

The panel's **Board** folder saves the board **to this browser** under a
name (the loaded board's, until edited), and keeps a list of those saves:
pick one, then **Load saved**, **Export .npz** (a download) or **Delete
saved**. Picking alone does nothing, so choosing what to export never
replaces the board in front of you. Saving over an existing name asks first.

- **A save is a real `.npz`**, written by `Board.toNpz()` in the layout
  `core/persistence.py save()` uses: the same keys, `.w` zeroed (derived),
  `next_row` / `free_rows` / `live_count` from the board's allocator, and
  the annotations blob re-written from `board.notes` -- the labels as
  edited here, and the desktop's strokes untouched (a save that predates
  notes gets `"[]"`, as the desktop writes). `npz.js` has the
  writer: `.npy` headers, deflate through the native `CompressionStream`,
  and a CRC-32 per member, which numpy checks.
- **IndexedDB, not localStorage**, in [saves.js](saves.js): two stores
  keyed by name, `meta` (the index) and `data` (the bytes, as a
  `Uint8Array`), so listing never reads a board. `listSaves()` stays
  synchronous off an in-memory index that `openSaves()` loads; reading,
  writing and deleting are asynchronous.

  **They used to be in localStorage, and that is what "storage full"
  was.** localStorage is ~5.2M characters per site (measured in
  Chromium); a save is 75-625 KB of `.npz` (`Default` 91 KB,
  `GameOfLife_SLOW` 625 KB -- not "tens of KB") and a third more as
  base64; and the four saves the app keeps by itself are **each a whole
  copy**. A big board's autosaves alone took most of the quota, after
  which every write -- the exitsave on close included -- failed. The
  panel listed raw `.npz` sizes, so it never looked full. IndexedDB keeps
  the bytes as they are under a quota that is a share of the disk.

  **The exitsave alone stays in localStorage** (`putSave(..., { sync:
  true })`). It is written as the app hides, the only warning a phone
  gives of a close, and an IndexedDB write is asynchronous and may not
  finish before the page is frozen; localStorage is synchronous, and one
  copy fits easily. **A name lives in one store**: writing it to one
  deletes it from the other, and `listSaves()` / `getSave()` prefer the
  newer if both are briefly there.

  `openSaves()` (started early in `init()`, **awaited only just before
  resuming** -- awaiting it at the top let a frame paint before the panel
  existed) moves any saves an older version left in localStorage across,
  freeing the quota they filled only once the move has committed, and
  calls `navigator.storage.persist()`: without it storage is "best
  effort" and Chrome may evict the whole site under disk pressure;
  Chrome grants it silently (an installed app normally is). It does not
  change the quota. Board > **storage** shows the site's usage against
  the quota (`storageInfo()`), "· kept" when persistent. Without
  IndexedDB everything falls back to localStorage, as before; presenting
  never opens it. A failed write is reported, not swallowed, and not
  left listed.
- **A lifted selection is put down before saving**, since lifted entities
  are off the board. Anything that still does not fit is asked about rather
  than silently left out of the file.
- The simulation's items are **not** saved, as on the desktop: a loaded
  board starts paused at tick 0 with its seeds on.
- **Four saves keep themselves**, listed with the rest. Three timed tiers
  (`AUTOSAVES`): **auto save** every 30 s, **autosave5** every 5 min and
  **autosave15** every 15 min. Each writes when the board has changed since
  that tier last wrote, so the slow two are older copies to fall back on.
  The fourth is **exitsave**, whenever the app is hidden -- closed, switched away from,
  the screen locked. A phone gives no other warning of a close, and nothing
  asynchronous can be relied on to finish in that moment, so the save's
  bytes are **prepared ahead of time** (compressed after every committed
  undo step, `prepareSave()`) and the hide only writes them, synchronously.
  An edit made in the last few milliseconds before a close may miss it
  (still compressing), and the previous step is saved instead.
- **Both write the history's current state** -- the last stable board,
  `Board.toNpz(snapshot)` -- so a selection half-lifted off the board is
  saved where it was picked up, not missing.
- **Nothing is written until the board has been edited this session**: no
  tier and no exitsave (`edited`, set by `recordStep()`; loading a board
  does not count). Opening the app used to clobber the saves it was opened
  to choose between: the resumed board overwrote an older autosave before
  the player got round to loading it. A session that only looks, or only
  loads, leaves every save as it found it. The cost is that loading a
  board and closing without an edit resumes the previous one next time.
- **Opening the app loads the exitsave, unless the auto save is newer**,
  and either opens under the name of the board it holds (kept in its index
  entry), so saving it again does not write over the autosave. With
  neither, the bundled default loads as before. The 5- and 15-minute tiers
  are never resumed; they are loaded by hand.

`tests/npz.test.mjs` writes `cpu.npz` and `ram.npz` back out after an edit,
reads them here, and loads them through the desktop's `persistence.load()`,
asserting every array matches and exactly the edited value differs.

## Profiling a frame

**Debug > profile frames** shows a timing tree under the fps counter, a
mean per frame over one-second windows ([prof.js](prof.js), after the
desktop's `core/tick_profile.py`): `begin()`/`end()`/`span()` name nested
spans (`paint/render/structs/ports`), and off they cost one boolean test.
`window.gates.setProfiling(true)` and `gates.profText()` do the same from
the console or a headless test.

**Where the GPU time goes, with GPU sync on.** A span measures the CPU,
and a GPU wait lands on whichever call first needs the work finished --
which was bloom's upload of the 2D canvas, so on a phone (the `GameOfLife`
-sized board, GL renderer on) `bloom` read 33-40 ms of a 78-95 ms frame
and said nothing about why. With Debug > GPU sync each GPU step now ends
in a 1-pixel readback and so gets its own span: `render/gl/gpu` (the GL
board's own GPU time), and `render/bloom/upload`, `passes`, `composite`.
Only with the switch on; off, nothing waits. Bloom's upload also no
longer flips (`UNPACK_FLIP_Y`, which can force a slow copy of a canvas):
BRIGHT reads the source upside down instead, checked identical to under
a thousandth of a level on average, Canvas and GL.

**GPU sync must never read back the board's own canvas.** It used to call
`getImageData(0, 0, 1, 1)` on it every frame, and Chrome counts readbacks
on a 2D canvas: past a few it moves that canvas to CPU (software) drawing,
**for good** -- so ticking GPU sync once left the board slow until a
reload, unticked or not, and every profile taken with it on measured a
demoted canvas. `gpuSync()` in main.js copies one pixel into a 1x1 canvas
of its own (`willReadFrequently`) and reads that, which waits just the
same. WebGL readbacks (the GL board's, bloom's) do not demote anything.

**`(unspanned)`** under a span is the time its children do not account
for. The `render` span in `paint()` also covers **building render()'s
arguments** -- `layerOpts()` (the layer labels' activity fade walks every
machine and run once per sim version, i.e. every frame at high tick
rates), the audio box, the vector marks -- which is why that row stayed at
~7 ms on a phone after every pass inside `render()` had a span. They are
now `render/args/*`, and the phone's next profile put ~10 ms on
`args/layerOpts`: `layerActivity()` walks every machine and run per sim
version. The screen now takes a new reading at most every `ACT_EVERY_MS`
(100) of real time, with the same settings; a video's sim is read every
frame, exactly. A phone profile had `render` at 10.8 ms with its children summing to
4.2, which read as complete until the row existed. Labels (`notes`), the
vector marks and index badges now have spans, and a label's text is
wrapped once per text, size and width rather than every frame.

**These are main-thread CPU times.** Canvas 2D *records* draw calls there
and rasterises them later, so a fill's pixel cost is in no span: `frame`
(paint to paint) minus `paint` is idle, raster and compositing. **GPU sync**
ends each render by reading one pixel back, which waits for the raster, and
reports the wait as `render/gpu sync` -- honest, and it slows the frame, so
it is its own switch.

Measured on `test` (above), whole board on screen, playing at 30 tps,
headless Chromium (software raster, so the raster numbers are not a
phone's):

| | before | after |
|---|---|---|
| 1280×800, DPR 1 | 50.7 ms/frame (JS 30) | **19.2** (JS 7.5) |
| 412×915, DPR 2.6 | 58.4 (JS 31) | **34.5** (JS 8) |
| zoomed in (19 px/cell) | 16.7 (JS 4.2) | 16.7 (JS 1.6) |

What it took, each found by the tree:

- **`closePath()` is quadratic in Chrome.** Its cost grows with the length
  of the path it is called on, so n polygons closed with it cost O(n²):
  3200 triangles took 40 ms against 2.4 ms closed with a `lineTo` back to
  the start. The underground funnels alone were 17 ms of a whole-board
  frame. **Never call it** on a batched path: `closePoly()` in render.js
  (a `lineTo` to the first vertex and on to the second, so a stroke still
  joins the corner). `arc()`, `rect()` and SVG `Z` in a `Path2D` string
  are all linear.
- **Status colours at most once per frame.** They are worked out in
  `paint()` after the frame's ticks, for the state on screen only, and
  cached on that state and the time, so a frame with no new tick (a slow
  rate, or panning while paused) reuses them. (Now the afterglow's; see
  "Gate status colours".)
- **The forecast rolls back with an undo log**, not a copy of the entity
  table: `setF()` logs each value it replaces while a forecast runs. The
  copy was 3.6 MB on a 32k-row board and three quarters of the forecast.
- **Belts are culled before they are grouped by tint**, so a zoomed-in view
  asks the tint about what is on screen, not all 16k belts.
- **Machine bodies are one path per colour** (fill, then edge), not a
  `fillRect` + `strokeRect` and two style changes per machine.
- **Items below Dev > `item rings from` (6 px/cell) are plain squares** in
  the ring's colour: a disc there is a pixel or two, and rects are far
  cheaper than arcs to build and to rasterise.

Tried and not kept: filling belt spines as rects instead of stroking them
with round joins -- slower in this rasteriser, and unmeasurable on a phone
from here. Solid-square belts (`solid belts below`) are slower too.

What is left, zoomed out on a phone, is mostly **raster**: tens of
thousands of sub-pixel shapes. The next steps, cheapest first: a
far-zoom tier drawing the board as a bitmap at a few texels per cell
(written from the grid, redrawn on an edit or a tick's status change, then
one `drawImage`); and past that, the board in WebGL2 the way the desktop
draws it -- the grid as an integer texture and one fragment pass, O(pixels)
whatever the entity count -- with Canvas 2D kept on top for text, ghosts
and editing marks. `itemPoints()` (flow.js, ~2 ms whole-board) is the
largest JS span left.

## The GL renderer

**Dev > GL renderer** (**on by default** since the player checked it on a
phone; a Dev dial, `glRender`, so a stored `false` still wins) draws the
board pass in WebGL2 ([glboard.js](glboard.js)) instead of Canvas 2D: the
background and grid, belts and seeds, underground ends and spans, machine
bodies, control overlays, glyphs, ports, items and the inactive-layer
washout. Everything else -- ghosts, the pixel overlay, bloom, keys on top,
every piece of text, the editing marks -- is still render.js's Canvas 2D,
drawn after it. Phase one of moving rendering to shaders; the plan is below.

**STABLE marker.** Commit `06ad335` (`[STABLE]` in its subject, `git log
--grep STABLE`) is the last commit before this work: the app as it was,
working well. If the renderer work goes wrong, start from there.

How it fits in:

- **It is copied into the 2D canvas** where the board would have been
  drawn (`drawBoardGL()` in render.js: `drawImage` of the GL canvas, in
  device pixels), so the rest of `render()` is untouched and draws over it
  as before: bloom still takes its picture from the 2D canvas, text and
  marks still land on top. The copy is a GPU-to-GPU blit on a phone; on
  headless Chromium (SwiftShader, a CPU rasteriser) it is where the whole
  GL frame's ~0.5 s shows up, so timings there say nothing about a GPU.
- **Instanced quads, one draw per family**: belts, span dots, underground
  ends, machine bodies, overlays, glyphs (the machine instances drawn a
  second time), ports, items, then the border. Each fragment shader is a
  distance field: `segd`/`boxd`/`rboxd`/a triangle, and the glyphs are
  glyphs.js's segments, circles and boxes written as distances. Same order
  as Canvas, so the stacking is the same.
- **Geometry is uploaded per change.** The instance buffers are rebuilt
  when `geomKey` changes: the board, its revision, `styleRev` and
  `layersRev`, the sim and **its rebuild count**, the lists, the belt/gate/source toggles, keys on
  top, the belts a run hides. Each instance carries its run id (from
  `segAt`) and its layer id.
- **Colours are worked out in the vertex shaders, from per-tick data**
  (phase two). `gateColour()`, `runColour()` and `shade()` in glboard.js
  are main.js's `gateStatus()`/`beltStatus()` and `layerView()`'s blend,
  per instance: the heat (`HOLD`, 16 levels, the fade, a run's
  sluggishness), the truthiness hot colours, the layer tint, the hue
  override and the solo floor. What they read:
  - per machine instance, its resting state (-1: none -- keys, or status
    colours off), the tick it last fired and its truth bit, refilled once
    per sim version (`glStatus()` in main.js; `GLBoard.status()`);
  - per run id, a texture: state, `runEnd()`, truth bit, length
    (`glSegData()`, once per version);
  - per layer id, a texture: the tint and the layer colour's hsv with its
    active flag (`lv.glTable`, with `layerView()`);
  - per frame, only uniforms: the time on screen, the fade, the palette.

  Ticks are stored **relative to the sim's tick** at the fill, so float32
  holds them exactly however long the board has run. With the GL renderer
  on, main.js builds neither `beltStatus()` nor `gateStatus()` per frame;
  the keys on top (Canvas) ask a lazy `gateStatus()` only if drawn. A
  pressed button is a flag in the machine's status attribute, uploaded
  only when the set of pressed buttons changes.

  **The run ids are per rebuild, not per board revision**, which was a
  live bug: a Reset rebuilds the runs without an edit, and the ids come
  back in the other scan order (the desktop's allocator), so nearly every
  belt kept another run's id and glowed with its status -- always lit, or
  at the wrong times. Every second Reset lined up again, which is why
  pause, reset, play seemed to cure it. A headless check (`beltRuns`, kept
  on the GLBoard, against `sim.segAt`) showed 4164 of 4300 belts stale
  after one Reset before the fix, none after.

  Two traps found on the way. **A uniform a shader does not use is
  compiled out** and its location is null: guarding the status uniforms on
  `u_segs` (which only runs read) skipped the machines, which drew in
  their own colours. And a GLSL comment with backticks ends the
  JavaScript template string holding it -- the page then fails to load
  with "Unexpected identifier".
- **One deliberate difference**: an ASCII source under a layer tint is
  tinted from its lime here, from the Source's blue in Canvas.
- **Items** are still placed by flow.js and uploaded per frame as (x, y,
  sign); their numbers stay Canvas text (`cargo`). Measured before moving
  them: on `test` the items **on belts** cost 0.16 ms of `itemPoints()`'s
  2.65 ms a frame, and the machines' share the rest -- so the closed form
  on the GPU (step 3 below) would buy little, and the machine half was
  fixed in JS instead (see "How items draw").
- **The washout** is a full-screen pass: the board drawn into a texture,
  then each pixel over an inactive cell (`lv.dim.cells`, an R8 texture)
  desaturated 0.9 toward its luminance and mixed 0.6 toward the dark wash
  -- the same arithmetic as Canvas's `saturation` composite and fill. The
  mask holds 1, which an 8-bit texture reads as 1/255: test `> 0.0`. (It
  tested `> 0.5` first and never fired; the comparison's brightness
  column caught it.)
- **Coverage is a box filter**, not `0.5 - d / px`: `band()` for strokes,
  `boxCover()` for rects, `area()` for filled shapes. The plain distance
  form paints anything smaller than a pixel at about half the pixel, so
  zoomed out the whole board came out brighter than Canvas, whose
  coverage is real. Quads are grown by half a device pixel so a sub-pixel
  shape still reaches a pixel centre.
- **WebGL2 missing, a shader failing to compile**: a toast, and the Canvas
  pass for the rest of the session (`screenGL()` in main.js). **A lost
  context** (a phone backgrounding the tab): that frame draws with Canvas,
  and everything is rebuilt on restore.
- Only the **screen** uses it. Motion-blur samples, video frames and
  presentation previews still draw with Canvas.

**What looks different** (for the player to okay): ghosts -- a planned
run, a placement, a selection -- now draw **over** the items rather than
under them, since they are Canvas after the copy. Antialiasing differs at
edges (rounded joins on chevrons where Canvas mitres; one-pixel grid lines
fall slightly differently). Otherwise the same:
[tests/gl_compare.mjs](tests/gl_compare.mjs) draws seven views both ways
and compares them pixel for pixel -- brightness within half a level, 1-4%
of pixels differing by more than 30 (9% with the grid on), all at edges.
The status views (a long afterglow, sluggishness, truthiness, the
override with the solo floor) are centred on a machine that fired a few
ticks ago with a falsy truth bit, and each reports how far its picture
moved from the view it varies: on the first version they were centred on
a part of the board that is always busy or never fires, and changed
nothing at all -- three checks that could not fail.

### The plan

1. **Done: the board pass on the GPU**, colours and items still from JS.
2. **Done: status colours, afterglow and layer tints in the shaders**,
   from per-tick data. Still to do from this step: ghosts in GL, so their
   order is the Canvas order again.
3. **Items from the closed form on the GPU** -- deprioritised: belts are
   0.16 ms of the items' cost (see above). Each run's head, tail,
   anchor and ring uploaded per tick (the desktop's `belt_device.py`
   layout, as data textures), positions evaluated per instance at `alpha`;
   flow.js only for what is inside a machine (a few per gate). Needs a GPU
   form of flow.js's continuity test.
4. **The 2D canvas as an overlay** over the GL canvas instead of a copy
   into it, bloom reading the GL framebuffer directly; video and blur
   samples through GL.

## Rules

- **No build step, no npm, no framework.** Plain ES modules and Canvas 2D,
  with WebGL2 for the bloom's post-pass (off by default) and the GL
  renderer (on by default, Canvas 2D when it is off or unavailable). Shaders are strings in their modules.
  The point is to iterate cheaply.
- **Hold the save's own arrays as the model.** `Board` keeps the int32 grid
  and float32 entity table exactly as the file has them, so writing a save
  is a dump, and the Python app and this one read each other's files.
  Anything else (`belts`, `structs`, `unders`, `portOut`) is derived by
  `Board.derive()` and must be rebuilt after an edit, never edited itself.
- **Never hand-copy machine definitions.** `types.json` is generated by
  `tools/export_web_types.py` from `core/cell.py` and `core/entity.py`,
  including port faces **already placed** for each (direction, flip). Re-run
  it after changing either file; the Pages workflow regenerates it anyway.
- **Agree with the simulation about topology.** `Board.incoming()` mirrors
  `take_dir()` in `core/segments.py` (straight-through first, then CCW; the
  cell a belt outputs into is never its source). If the two disagree, the
  picture shows material going where it does not go.
- **Redraw on demand while paused, loop while playing.** Input calls
  `redraw()`, which coalesces into one `requestAnimationFrame`; the only
  continuous frames are the ones advancing the clock. Every draw pass is one
  batched path per family, culled to the viewport, with detail gated on zoom
  (`LOD` in `render.js`). No `closePath()` on a batched path (see
  "Profiling a frame").
- **The tick stays the desktop's CPU tick.** The closed-form belt transport,
  the gate prefilter and the wake list are its optimisations, all exact:
  `tools/check_web_sim.py` must still pass, and so must
  `tests/sleep.test.mjs` (sleeping against full, every tick), and
  `tests/worker.test.mjs` (the main thread's mirror against a reference).
  No folding, no GPU yet. A change to the desktop's tick semantics needs the same
  change in `sim.js` -- and any new way a gate's channels or a run's state
  can change needs a wake, or the sleeping tick drifts from the full one.

## Files

| file | role |
|---|---|
| `index.html`, `style.css` | the shell: board, controls row, swatch bar, picker sheet |
| `main.js` | wiring: applies the shell's and panel's requests to the board; resize, redraw, the play loop |
| `sim.js` | the simulation: segment index, closed-form belts, gates, the wake list, the clock -- the desktop's CPU tick; `forecast()` |
| `rate.js` | `RATE_MIN`/`RATE_MAX`, the tick-rate bounds: the one place the cap is stated. The clock, the speed box, video ticks/s and audio's reference rate all read it; import-free so the AudioWorklet can load it |
| `simhost.js` | the sim on a worker: the deltas, the board and state messages, the epoch, `SimHost` and its loop's slices, motion blur's grid-tick slices; pure, no DOM |
| `simworker.js` | the worker itself: a `SimHost` and the loop that runs it |
| `fastsim.js` | the fast tick: `Sim`'s step compiled into typed arrays, Sources folded exactly; what the worker ticks with (see "The fast tick") |
| `wasmsim.js` | the fast tick in WebAssembly: a FastSim whose arrays live in the module's memory and whose step is `fastsim.wasm` (see "The WebAssembly tick") |
| `wasm/fastsim.c`, `fastsim.wasm` | the step in C, and its build (committed; `tools/build_wasm.sh`). The desktop viewer compiles the same file natively: see the root CLAUDE.md |
| `simbundle.js` | a board ready to tick, and its 3D graph, as one block of bytes for the desktop viewer |
| `viewerlink.js`, `bundleworker.js` | Board > Send to 3D viewer: the board to the desktop viewer on this computer (see the root CLAUDE.md), and the worker that packs it |
| `chunktap.js` | the fast tick's audio: run activity and binned fires per chunk of ticks, for the synth (see "Chunked audio") |
| `graph3d.html`, `graph3d/*.js` | Graph3D, the 3D spring-graph view (see [graph3d.md](graph3d.md)): `graph.js` the model (pure), `rewrite.js` runs that grow and shrink (pure), `tension.js` how stretched each run is (pure), `physics.js` the WebGPU solver, `render.js` the WebGPU renderer, `status.js` the editor's colours over the fast tick (pure), `presets.js` its presets (pure), `audio3d.js` its sound (the editor's synth on the fast tick; rewrites retune), `editorpanel.js` the editor's own View and Audio folders mounted in the 3D page (shared settings and presets), `panel.js` its Tweakpane, `main.js` the page |
| `flow.js` | where items are drawn: belt paths, the machines' internal links and wait points, the tick animated from the forecast |
| `ui.js` | the shell's state and DOM: modes, sim and turn buttons, thumb pads, swatches, long press, picker |
| `tools.js` | the tool catalog (from `types.json`) and the swatch drawings |
| `icons.js` | line icons as path data (mostly Lucide, ISC) |
| `panel.js` | the Tweakpane panel: bundled and browser saves, export, View, Audio, Debug, Status (with the live channel readout) |
| `audio-params.js` | the Audio dials and the gate groups; loaded always |
| `audio.js` | audio, main thread: the per-tick recorder and starting the graph; loaded on demand |
| `audio-dsp.js`, `audio-worklet.js` | the synthesiser, and its AudioWorklet wrapper |
| `space.js` | spatial audio: distance to the region or screen box, the falloff and low-pass curves, per-run and per-gate weights |
| `scale.js` | belt scales: the formula language, presets, tables, the wavelength table the synth reads |
| `audiopresets.js` | audio presets: the dials under a name, in the browser and as `.json` files |
| `viewpresets.js` | view presets: a presentation view (View, colours, Dev, layers) under a name, in the browser and as `.json` files |
| `audio-bake.js` | baking: a stretch of ticks rendered offline, and the WAV writer; loaded on demand |
| `pixel.js` | the Pixel machine (web-only, in Sink's id), its screen, and the overlay's drawing |
| `keyboard.js` | the Keyboard machine (web-only, type id 13): answers polls with what is typed |
| `audio-keys.js` | the buttons' press and release clicks |
| `button.js` | the Button machine (web-only, type id 14): answers each poll with its value while pressed, by mode; its ports at any size |
| `orient.js` | `orientFor()`: every machine's placed ports and extent -- its type's, or a button's at its own size |
| `webtypes.js` | `installWebTypes()`: Pixel and Keyboard into a loaded types.json |
| `keycapture.js` | the hidden field that takes a keyboard's keys, physical or on-screen |
| `ascii.js` | what a value means as a character: glyphs, the value box, recents, key codes (pure) |
| `present.js` | presentation mode: the `#b=` route, its controls, the camera schedule, the tap that solos a layer (keys are pressed instead) |
| `prof.js` | Debug > profile frames: named spans, the per-frame timing tree |
| `persist.js` | the one switch that stops every localStorage write (presentation mode) |
| `presentations/` | presentation pairs, `<name>.json` + `<name>.npz`, copied into the site |
| `video-params.js` | video export: the settings and the camera move; loaded always |
| `video.js` | video export: the offline recorder (mediabunny); loaded on demand |
| `script.js` | interaction scripts: the record, the rate timeline, the smoothed camera, inputs by tick (pure) |
| `vendor/` | Tweakpane 4.0.5 (MIT) and mediabunny 1.55.1 (MPL-2.0, with its licence), vendored |
| `npz.js` | `.npz` reader and writer: zip directory + native `DecompressionStream` / `CompressionStream` + `.npy` headers |
| `saves.js` | browser saves: whole `.npz` files in IndexedDB (the exitsave in localStorage), the in-memory index, persistent storage |
| `board.js` | the save's arrays, validation, derived render lists, `entityAt`/`describe`, placing, erasing, capturing, and the two setting writers |
| `camera.js` | camera (world +Y up, zoom in CSS px/cell), pointer gestures, and taps |
| `render.js` | Canvas 2D drawing under a world transform; labels in screen space; `part` splits a frame into a blur sample and the sharp marks over it; `drawBoardGL()` hands the board pass to glboard.js |
| `glboard.js` | Dev > GL renderer: the board pass in WebGL2, instanced quads shaded by distance fields (see "The GL renderer") |
| `planner.js` | belt-run geometry: paths, facings, the tip, auto-undergrounds |
| `stamp.js` | stamps: rotate and mirror (port of `core/stamp.py`), cells, subsets |
| `segtrace.js` | the belt run through a cell, as `core/segments.py` would cut it |
| `ghost.js` | a stamp at a board position, in the renderer's shapes |
| `placer.js` | where a ghost's footprint sits: the port of `origin_for_cursor()` |
| `glyphs.js` | the machine glyphs, ports of the shader's `sd_*` marks |
| `tune.js` | the Dev dials: defaults, panel spec, the live values |
| `bloom.js` | View > look's bloom: a WebGL2 post-pass over the 2D canvas; loaded on demand |
| `hrc.js` | the light solver: reciprocal radiance cascades in WebGPU compute (see "Light") |
| `lightparams.js` | View > light's dials, `cleanLight()`, and where the light map sits; loaded always |
| `lightboard.js` | View > light: the board as lamps and walls, solved and laid over the picture; loaded on demand |
| `mic.js` | Audio > microphone: one solve from the listener, read as a gain per machine and run; loaded on demand |
| `dieparams.js` | View > die shot's dials, presets and `cleanDie()`; loaded always |
| `diepresets.js` | die shot presets: the complete record, the localStorage store, the .json file format |
| `dieshot.js` | the die shot: the cell texture, the layout and shading shaders, tiled PNG export; loaded on demand |
| `dieoptics.js` | the die shot's optics: refractive indices, thin-film reflectance, the colour table (pure) |
| `mblur.js` | motion blur's timing: the sample grid, the worker's cut ticks, a video frame's sample times, the camera lerp; pure |
| `blur.js` | motion blur's averaging: a WebGL2 half-float accumulator, in linear light, two layers for bloom |
| `history.js` | undo, redo and the checkpoint, over board snapshots |
| `notes.js` | labels: the desktop's text-box records, hit-testing, wrapping, fitting a box to its text |
| `indexer.js` | indexing: the orders, the value tables, the file parser, a·x+b |
| `hack.js` | the Hack assembler and its `#define` preprocessor (pure) |
| `roms/comp-lut.txt` | a disassembly ROM for indexing's Hack… ASCII stream: the 18 comp mnemonics, 3 characters each, at address `c1 c2 c3 c4 (c5 and not c6)` (32 slots; an unused address reads `???`) |
| `hackstore.js` | saved Hack programs and the editor's draft, in localStorage |
| `assembler.js` | the full-screen Hack editor |
| `compiler/` | the compiler: C-like source to a stamp of machines and belts (see "The compiler") |
| `toast.js` | a brief message that fades by itself |
| `vector.js` | vectors: offsets, turns, the claims overlay, laying copies, following a chain |
| `layers.js` | layers: the table, its rules (current, visible, active), parsing, stats (counts, centres, hidden cells) |
| `layerpanel.js` | the layer panel's DOM: rows, +, Rename / Delete / Adopt, the tint and label sliders |
| `tests/` | `node --test` suites for the pure modules |
| `types.json` | generated — do not edit |
| `build.sh` | assembles `_site/`, and stamps `sw.js` with its file list and version |
| `sw.js`, `manifest.webmanifest`, `icons/` | the install and offline layer (see "Installing it, and offline") |

The camera's one primitive is `move(from, to, scale)`: the world point under
screen point `from` ends up under `to`. Drag, pinch and wheel are all that
call, so they cannot disagree. Gestures compare the first two pointers
before and after each move rather than against a stored baseline, so a
finger landing or lifting mid-gesture never makes the view jump.

`window.gates` exposes the camera, board, `redraw()` and the last render
time, for the console and headless tests.

## Testing

```bash
node --test web/tests/*.test.mjs
```

Pure-JS tests (the planner, the placer, the stamp transforms, the run
tracer, the closed form against the naive oracle, the opcodes, the clock,
the `.npz` writer, audio settings in a save, the wake list against the
full tick, the fast tick against Sim, and the worker's mirror against a
reference) run in Node, with no npm and no browser. The whole tick against the
desktop's is a separate, slower check (about 25 s for every save):

```bash
python tools/check_web_sim.py              # every root .npz, 200 ticks
python tools/check_web_sim.py cpu.npz 500  # one save, longer
```

`segtrace.test.mjs` imports the Python app, and `core/tick_profile.py`'s
import-time self-check is timing-based: run alongside the other suites it
occasionally fails that import under load. Rerun the file alone.

Playwright with phone emulation (`devices['Pixel 7']`) and CDP
`Input.dispatchTouchEvent` drives real multi-touch. Check counts against
Python (`entities[:,0] != 0`, grouped by type) to confirm a save parsed.
Measured on `cpu.npz` (4.9k entities) with the CPU throttled 4×: about 10 ms
a frame with the whole board visible, and 2–5 ms zoomed in.

**The light and the microphone in a browser** (by hand, each about a
minute; SwiftShader, so its times say nothing about a GPU):

```bash
node web/tests/hrc_gpu.mjs                              # the solver against brute force
bash web/build.sh /tmp/site
node web/tests/light_shot.mjs /tmp/site cpu.npz /tmp/out   # pictures
node web/tests/mic_browser.mjs /tmp/site                # sound on, what is heard from where
```

**Graph3D in a browser** ([tests/graph3d_gpu.mjs](tests/graph3d_gpu.mjs),
by hand: a few minutes):

```bash
bash web/build.sh /tmp/g3site && node web/tests/graph3d_gpu.mjs /tmp/g3site "CPU experiments" /tmp/g3out
```

Headless Chromium runs WebGPU on SwiftShader (`--enable-unsafe-webgpu
--use-webgpu-adapter=swiftshader`, on a `localhost` page: `about:blank` is
not a secure context and has no `navigator.gpu`). Two traps, both found the
hard way:

- **Configuring a WebGPU canvas destroys the device** there, at once, with
  every launch flag tried (reason `destroyed`, no `destroy()` called, on a
  20-line page too). So the page has an **`?offscreen`** mode that draws
  into a texture instead, and `graph3d.snapshot()` reads the picture back;
  the check uses it. The canvas path itself is only exercised in a real
  browser.
- **SwiftShader manages about 2-3 frames a second** on `cpu.npz`, and
  `requestAnimationFrame` still fires at 60: the page keeps **one frame in
  flight** (`queue.onSubmittedWorkDone()`), or frames pile up and any
  readback waits behind the whole backlog -- which first read as a hang.
  The check therefore waits for GPU frames (`gpuTotal`), never for time.

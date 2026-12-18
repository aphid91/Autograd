// The tick-rate bounds: the one place the cap is stated. sim.js's Clock
// clamps to it and re-exports it; anything else offering a ticks/s dial --
// the speed box, video ticks/s, audio's reference rate -- reads it from here.
// A module of its own, with no imports, so the AudioWorklet (which loads
// audio-params.js) need not pull in the whole sim to learn one number.
//
// The cap is a sanity bound, not a speed limit: what a board actually
// reaches is set by how fast it ticks, and both tick loops (simhost.js's
// slice(), main.js's fallback) are time-budgeted and drop what they cannot
// reach. A trillion is far past any board, and its quarter-second catch-up
// cap (Clock.advance) is still an exact integer in a double.
export const RATE_MIN = 0.1;
export const RATE_MAX = 1e12;

// The rate slider's curve. With a custom rate the slider on the board's edge
// scales it (ui.js); the stored value is the *scale* (0..1, a share of the
// custom rate), the slider's position a fraction of the way from RATE_MIN up
// to the custom rate on a LOG axis -- so every decade gets the same travel,
// and the low speeds, where one tick a second against three is the
// difference that matters, are not crammed into the first sliver of the
// track. Linear, a 1M ceiling gave 1000 tps per thousandth of the track.
// The two are inverses; a ceiling at or under RATE_MIN has no range to
// curve, so it reads as the full rate.
export function sliderToScale(u, ceiling) {
  if (!(ceiling > RATE_MIN)) return 1;
  const t = Math.min(1, Math.max(0, u));
  return Math.min(1, (RATE_MIN * (ceiling / RATE_MIN) ** t) / ceiling);
}
export function scaleToSlider(scale, ceiling) {
  if (!(ceiling > RATE_MIN)) return 1;
  const r = Math.max(RATE_MIN, Math.min(ceiling, scale * ceiling));
  return Math.log(r / RATE_MIN) / Math.log(ceiling / RATE_MIN);
}

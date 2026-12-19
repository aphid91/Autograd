// Board > Send to 3D viewer: hands the board to the desktop viewer
// (viewer/link.py), a program listening on this computer. The editor stays
// open as it was -- its undo history, its running sim -- unlike a trip to
// graph3d.html. Loaded on demand.
//
// Packing a board (simbundle.js) takes a few hundred ms on a big one, so a
// worker does it. The request itself is made here: a browser asks the player
// before a web page may reach this computer, and it can only ask for a page.

import { BUNDLE_VERSION } from "./simbundle.js";

export const VIEWER_URL = "http://127.0.0.1:27483";
const NOT_THERE = "The 3D viewer is not answering. Start it with: python -m viewer (and allow this site to reach your device, if the browser asks)";

// The board as a bundle, from its .npz bytes.
function pack(npz, name, prefs) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./bundleworker.js", import.meta.url), { type: "module" });
    const done = (fn, v) => { w.terminate(); fn(v); };
    w.onmessage = (e) => (e.data.error ? done(reject, new Error(e.data.error)) : done(resolve, e.data.bundle));
    w.onerror = (e) => done(reject, new Error(e.message || "the board could not be packed"));
    w.postMessage({ npz, name, prefs });
  });
}

// Send it. Resolves once the viewer has it; rejects with a message to show.
// `prefs`: { view, colours }, the editor's, for the viewer to colour it alike.
export async function sendToViewer(npz, name, prefs) {
  // Asked first, so that a viewer that is not there costs no packing.
  let hello;
  try {
    const r = await fetch(`${VIEWER_URL}/hello`, { cache: "no-store" });
    hello = r.ok ? await r.json() : null;
  } catch { hello = null; }
  if (hello?.app !== "gates-viewer") throw new Error(NOT_THERE);
  if (hello.bundle !== BUNDLE_VERSION) {
    throw new Error(hello.bundle < BUNDLE_VERSION
      ? "The 3D viewer is older than this editor: update it (git pull)"
      : "This editor is older than the 3D viewer: reload the page");
  }
  const body = await pack(npz, name, prefs);
  let r;
  try {
    r = await fetch(`${VIEWER_URL}/board`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
  } catch { throw new Error(NOT_THERE); }
  if (!r.ok) throw new Error(`The 3D viewer refused the board (${r.status})`);
}

// A board's .npz bytes into the desktop viewer's bundle, off the main thread
// (viewerlink.js starts one per send).

import { Board } from "./board.js";
import { Sim } from "./sim.js";
import { packBoard } from "./simbundle.js";
import { installWebTypes } from "./webtypes.js";

self.onmessage = async ({ data: { npz, name, prefs } }) => {
  try {
    const T = installWebTypes(await (await fetch(new URL("./types.json", import.meta.url))).json());
    const sim = new Sim(T, await Board.fromNpz(T, npz.buffer.slice(npz.byteOffset, npz.byteOffset + npz.byteLength)));
    sim.truthOn = true;
    const bundle = packBoard(sim, name, prefs);
    self.postMessage({ bundle }, [bundle.buffer]);
  } catch (e) {
    self.postMessage({ error: String(e?.message || e) });
  }
};

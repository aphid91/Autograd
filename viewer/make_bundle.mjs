// An .npz save as a board bundle (web/simbundle.js), on stdout:
//
//   node viewer/make_bundle.mjs SAVE.npz > BOARD.gsim

import { readFileSync, writeSync } from "node:fs";
import { basename } from "node:path";
import { Board } from "../web/board.js";
import { Sim } from "../web/sim.js";
import { installWebTypes } from "../web/webtypes.js";
import { packBoard } from "../web/simbundle.js";

const T = installWebTypes(JSON.parse(readFileSync(new URL("../web/types.json", import.meta.url), "utf8")));
const b = readFileSync(process.argv[2]);
const sim = new Sim(T, await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
sim.truthOn = true;
const out = packBoard(sim, basename(process.argv[2], ".npz"));
for (let at = 0; at < out.length;) at += writeSync(1, out, at);

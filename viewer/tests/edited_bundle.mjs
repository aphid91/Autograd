// A save with everything in its leftmost COLUMNS deleted, as a board bundle:
//
//   node viewer/tests/edited_bundle.mjs SAVE.npz COLUMNS OUT

import { readFileSync, writeFileSync } from "node:fs";
import { Board } from "../../web/board.js";
import { Sim } from "../../web/sim.js";
import { installWebTypes } from "../../web/webtypes.js";
import { packBoard } from "../../web/simbundle.js";

const [save, columns, out] = process.argv.slice(2);
const T = installWebTypes(JSON.parse(readFileSync(new URL("../../web/types.json", import.meta.url), "utf8")));
const b = readFileSync(save);
const board = await Board.fromNpz(T, b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
const E = T.entity, at = (row) => board.field(row, E.F_ORIGIN_X), rows = [];
for (let row = 1; row * E.STRIDE < board.entities.length; row++) if (board.alive(row)) rows.push(row);
const left = Math.min(...rows.map(at));
board.eraseRows(rows.filter((row) => at(row) < left + Number(columns)));
writeFileSync(out, packBoard(new Sim(T, board)));

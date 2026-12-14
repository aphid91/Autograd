// The compiler on a Web Worker: a long layout (a high effort, a big program)
// must not freeze the editor. Messages:
//
//   in   { id, source, opts }      opts: compile()'s, plus `simplify` (build
//                                  the search's table here and rewrite with it)
//   out  { id, progress: [done, of] }   after each layout try
//        { id, ok: { stamp, census, w, h, ms } }
//        { id, error: { msg, line, col, compile } }   compile: a CompileError
//
// Cancelling is terminating the worker (editor.js makes a new one).

import { installWebTypes } from "../webtypes.js";
import { compile } from "./compile.js";
import { CompileError } from "./parse.js";
import { buildTable } from "./search.js";
import { rewriter } from "./modules.js";

let T = null, TABLE = null;
const early = [];

function run({ id, source, opts }) {
  const t0 = performance.now();
  try {
    const o = { ...opts, layout: { ...opts.layout, progress: (done, of) => self.postMessage({ id, progress: [done, of] }) } };
    if (opts.simplify) {
      if (!TABLE) TABLE = buildTable({ gates: 2 });
      o.lower = { rewrite: rewriter(TABLE, opts.weights) };
    }
    const out = compile(T, source, o);
    self.postMessage({ id, ok: { stamp: out.stamp, census: out.census, w: out.lay.w, h: out.lay.h, ms: performance.now() - t0, cacheAdds: out.cacheAdds } });
  } catch (e) {
    const ce = e instanceof CompileError;
    self.postMessage({ id, error: { msg: ce ? e.msg : String(e.message || e), line: ce ? e.line : 0, col: ce ? e.col : 0, compile: ce } });
  }
}

self.onmessage = (e) => (T ? run(e.data) : early.push(e.data));
fetch(new URL("../types.json", import.meta.url)).then(r => r.json()).then(t => {
  T = installWebTypes(t);
  for (const m of early.splice(0)) run(m);
}).catch(e => self.postMessage({ id: -1, error: { msg: `no types.json: ${e.message}`, compile: false } }));

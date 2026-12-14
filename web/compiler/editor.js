// The compiler's editor: a full-screen sibling of the Hack assembler
// (assembler.js), opened from the panel's Compiler folder, wearing its
// styles. Every edit re-parses and re-lowers, so errors and the machine
// count are live; Compile lays the program out and hands the stamp to the
// app (onCompile), which puts it in the paste history and starts pasting.
//
// Programs save to the browser (store.js); the working text is kept as a
// draft on every keystroke.

import { parse, CompileError } from "./parse.js";
import { lower, census, valueGraph } from "./lower.js";
import { buildTable, measure } from "./search.js";
import { IDIOMS, DEFAULT_WEIGHTS, rewriter } from "./modules.js";
import { compile } from "./compile.js";
import { EFFORTS, DOMAINS } from "./effort.js";
import { EXAMPLES } from "./examples.js";
import { listPrograms, getProgram, putProgram, deleteProgram, getDraft, putDraft, getOptions, putOptions, getLibrary, putLibrary, getCache, putCacheAdds } from "./store.js";
import { instances, layoutModule, entryStamp, captureEntry, exportLibrary, importLibrary } from "./library.js";
import { guessFromSlider, guessToSlider } from "./loops.js";
import { bindDevices } from "./devices.js";
// The library's modules, for `use` in a program (devices.js).
const libModules = () => [...getLibrary().values()].filter(e => e.kind === "module" && e.net);
import { mine, membersOf } from "./modlib.js";
import { BENCH } from "./bench.js";
import { toast } from "../toast.js";

let root = null, ui = null, state = null, T = null, onCloseCb = null, onCompileCb = null, getSelectionCb = null;
let lastNet = null;          // the last good lowering, for the Modules view's library actions
let TABLE = null;            // search.js's table of smallest circuits, built on first need
let REPORT = null;           // the last corpus measurement, for the Modules view
let MINED = null;            // the last corpus mining: candidate modules

const esc = (s) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const span = (cls, s) => (s ? `<span class="${cls}">${esc(s)}</span>` : "");

export function isCompilerOpen() { return !!root && root.dataset.open === "true"; }

export function openCompiler(types, { onClose, onCompile, getSelection } = {}) {
  T = types;
  onCloseCb = onClose || null;
  onCompileCb = onCompile || null;
  getSelectionCb = getSelection || null;
  if (!root) build();
  const d = getDraft();
  state = d
    ? { name: d.name ?? "", text: d.text, base: d.base ?? null, loadedName: d.loadedName ?? null, view: "code" }
    : { name: EXAMPLES[0].name, text: EXAMPLES[0].text, base: EXAMPLES[0].text, loadedName: null, view: "code" };
  ui.text.value = state.text;
  ui.name.value = state.name;
  refreshList();
  root.dataset.open = "true";
  update();
}

function close() {
  if (ccJob) { ccJob = null; ccWorker?.terminate(); ccWorker = null; setCompiling(null); }
  root.dataset.open = "false";
  ui.text.blur();
  ui.name.blur();
  onCloseCb?.();
}

const dirty = () => state.text !== state.base;
const keep = () => putDraft({ name: state.name, text: state.text, base: state.base, loadedName: state.loadedName });
const askDiscard = (what) => !dirty() || confirm(`The program has unsaved changes. ${what} anyway and lose them?`);

function build() {
  root = document.createElement("div");
  root.id = "cc";
  root.className = "asm";
  root.dataset.open = "false";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Compiler");
  root.innerHTML = `
    <div class="asm-bar">
      <button type="button" class="b asm-btn" data-act="close">Close</button>
      <input class="asm-name" type="text" maxlength="40" placeholder="program name" autocomplete="off" spellcheck="false" aria-label="Program name">
      <button type="button" class="b asm-btn asm-save" data-act="save">Save</button>
    </div>
    <div class="asm-bar">
      <select class="asm-list" aria-label="Saved programs"></select>
      <button type="button" class="b asm-btn" data-act="load">Load</button>
      <button type="button" class="b asm-btn danger" data-act="delete">Delete</button>
      <button type="button" class="b asm-btn" data-act="new">New</button>
    </div>
    <div class="asm-bar">
      <select class="asm-list cc-examples" aria-label="Examples"></select>
      <button type="button" class="b asm-btn" data-act="view">Netlist</button>
      <label class="asm-check"><input type="checkbox" class="cc-headon"> head-on tunnels</label>
      <span class="asm-spacer"></span>
      <button type="button" class="b asm-btn cc-compile" data-act="compile">Compile</button>
    </div>
    <div class="asm-bar">
      <select class="asm-list cc-domain" aria-label="Values"></select>
      <select class="asm-list cc-effort" aria-label="Effort"></select>
    </div>
    <div class="asm-bar">
      <label class="asm-check" title="Programs of at most this many machines are also placed by the small-net placer (Thorough and Deep), which packs machines against each other; 0 turns it off.">dense up to <input type="range" class="cc-dense" min="0" max="16" step="1"> <span class="cc-dense-v"></span> machines</label>
      <label class="asm-check" title="Every module is also tried as a block, compacted once by the small-net placer and cached (or your own layout from the library). The better layout is kept."><input type="checkbox" class="cc-blocks"> modules as blocks</label>
    </div>
    <div class="asm-bar">
      <label class="asm-check" title="A belt inside a loop is travelled once per iteration, so the layout weighs its length by how many times the loop runs: exactly, where the compiler can work the count out (a loop over constants), and by the dial for a loop whose count the program's inputs decide. Nested loops multiply. Off, every belt weighs the same."><input type="checkbox" class="cc-loops"> loop belts cost more</label>
      <label class="asm-check cc-guess-l" title="How many times to assume a loop runs when its count is decided at run time. At 1 its belts are ordinary belts; at 2 twice as dear.">runtime loops × <input type="range" class="cc-guess" min="0" max="1" step="0.005"> <span class="cc-guess-v"></span></label>
    </div>
    <div class="asm-body">
      <div class="asm-edit">
        <div class="asm-gutter"><div class="asm-gutter-in"></div></div>
        <div class="asm-code">
          <div class="asm-hl"></div>
          <textarea class="asm-text" wrap="off" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" aria-label="Program"></textarea>
        </div>
      </div>
      <div class="asm-bin" hidden></div>
    </div>
    <div class="asm-status"></div>`;
  document.body.append(root);
  const q = (s) => root.querySelector(s);
  ui = {
    name: q(".asm-name"), list: q(".asm-list"), text: q(".asm-text"), hl: q(".asm-hl"),
    gutter: q(".asm-gutter-in"), edit: q(".asm-edit"), bin: q(".asm-bin"), status: q(".asm-status"),
    viewBtn: q('[data-act="view"]'), saveBtn: q(".asm-save"), examples: q(".cc-examples"),
    headOn: q(".cc-headon"), domain: q(".cc-domain"), effort: q(".cc-effort"), compileBtn: q(".cc-compile"),
  };
  // Values: the contract the program meets (domain.js). Effort: how many
  // layouts to try, each option naming the 80th-percentile time it took over
  // the examples and the benchmark (effort.js, measured by
  // tests/bench_layout.mjs --effort).
  ui.domain.replaceChildren(...DOMAINS.map(d => { const o = document.createElement("option"); o.value = d.key; o.textContent = d.label; o.title = d.title; return o; }));
  ui.effort.replaceChildren(...EFFORTS.map(e => { const o = document.createElement("option"); o.value = e.key; o.textContent = `${e.label} (p80 ${fmtTime(e.p80)} first, ${fmtTime(e.p80warm ?? e.p80)} after)`; return o; }));
  ui.dense = q(".cc-dense"); ui.denseV = q(".cc-dense-v"); ui.blocks = q(".cc-blocks");
  ui.loops = q(".cc-loops"); ui.guess = q(".cc-guess"); ui.guessV = q(".cc-guess-v"); ui.guessL = q(".cc-guess-l");
  const o0 = getOptions();
  // Loop weights (loops.js): a checkbox, and the guess for loops decided at
  // run time on a curved 1..32 dial (most of its travel at the low end).
  const showGuess = () => {
    const o = getOptions();
    ui.loops.checked = !!o.loopWeights;
    ui.guess.value = String(guessToSlider(o.loopGuess ?? 4));
    ui.guessV.textContent = `${o.loopGuess ?? 4}`;
    ui.guess.disabled = !o.loopWeights; ui.guessL.style.opacity = o.loopWeights ? "" : "0.5";
  };
  showGuess();
  ui.loops.addEventListener("change", () => { putOptions({ ...getOptions(), loopWeights: ui.loops.checked }); showGuess(); });
  ui.guess.addEventListener("input", () => { putOptions({ ...getOptions(), loopGuess: guessFromSlider(Number(ui.guess.value)) }); ui.guessV.textContent = `${getOptions().loopGuess}`; });
  ui.dense.value = String(o0.denseMax ?? 8); ui.denseV.textContent = ui.dense.value;
  ui.blocks.checked = o0.blocks !== false;
  ui.dense.addEventListener("input", () => { ui.denseV.textContent = ui.dense.value; putOptions({ ...getOptions(), denseMax: Number(ui.dense.value) }); });
  ui.blocks.addEventListener("change", () => { putOptions({ ...getOptions(), blocks: ui.blocks.checked }); update(); });
  ui.domain.value = getOptions().domain || "float";
  ui.effort.value = getOptions().effort || "fast";
  ui.domain.addEventListener("change", () => { putOptions({ ...getOptions(), domain: ui.domain.value }); update(); });
  ui.effort.addEventListener("change", () => putOptions({ ...getOptions(), effort: ui.effort.value }));
  ui.headOn.checked = !!getOptions().headOn;
  wireModulesView();
  ui.headOn.addEventListener("change", () => putOptions({ ...getOptions(), headOn: ui.headOn.checked }));
  ui.examples.replaceChildren(...[{ name: "Examples…" }, ...EXAMPLES].map((ex, i) => {
    const o = document.createElement("option");
    o.value = String(i - 1);
    o.textContent = ex.name;
    return o;
  }));
  ui.examples.addEventListener("change", () => {
    const ex = EXAMPLES[Number(ui.examples.value)];
    ui.examples.value = "-1";
    if (!ex || !askDiscard(`Open the example "${ex.name}"`)) return;
    state.loadedName = null;
    setText(ex.text, ex.name, ex.text);   // unchanged until edited: no question on leaving it
  });
  ui.text.addEventListener("input", () => { state.text = ui.text.value; keep(); update(); });
  ui.text.addEventListener("scroll", syncScroll);
  ui.text.addEventListener("keydown", (e) => {
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      document.execCommand("insertText", false, "  ");
    }
  });
  ui.name.addEventListener("input", () => { state.name = ui.name.value; keep(); update(); });
  for (const b of root.querySelectorAll("[data-act]")) b.addEventListener("click", () => ACTIONS[b.dataset.act]());
  ui.status.addEventListener("click", (e) => {
    const line = Number(e.target.closest("[data-line]")?.dataset.line);
    if (line) gotoLine(line);
  });
}

function refreshList(selected) {
  const progs = listPrograms();
  const pick = selected ?? (progs.some(p => p.name === state.name) ? state.name : progs[0]?.name);
  ui.list.replaceChildren(...(progs.length ? progs : [{ name: "" }]).map(p => {
    const o = document.createElement("option");
    o.value = p.name;
    o.textContent = p.name || "(no saved programs)";
    o.selected = p.name === pick;
    return o;
  }));
  ui.list.disabled = !progs.length;
  for (const act of ["load", "delete"]) root.querySelector(`[data-act="${act}"]`).disabled = !progs.length;
}

function setText(text, name, base) {
  state.text = text;
  state.name = name;
  state.base = base;
  ui.text.value = text;
  ui.name.value = name;
  ui.text.scrollTop = ui.text.scrollLeft = 0;
  keep();
  update();
}

const ACTIONS = {
  close,
  save() {
    const name = state.name.trim();
    if (!name) { toast("Give the program a name first."); ui.name.focus(); return; }
    if (getProgram(name) !== null && name !== state.loadedName && !confirm(`Replace the saved program "${name}"?`)) return;
    try { putProgram(name, state.text); } catch (e) { alert(e.message); return; }
    state.name = name;
    state.loadedName = name;
    ui.name.value = name;
    state.base = state.text;
    keep();
    refreshList(name);
    toast(`Saved "${name}".`);
    update();
  },
  load() {
    const name = ui.list.value;
    const text = getProgram(name);
    if (text === null) { toast(`"${name}" is not saved any more.`); refreshList(); return; }
    if (!askDiscard(`Load "${name}"`)) return;
    state.loadedName = name;
    setText(text, name, text);
  },
  delete() {
    const name = ui.list.value;
    if (!name || !confirm(`Delete the saved program "${name}"? This cannot be undone.`)) return;
    deleteProgram(name);
    if (state.loadedName === name) { state.loadedName = null; state.base = null; keep(); }
    refreshList();
    toast(`Deleted "${name}".`);
    update();
  },
  new() {
    if (!askDiscard("Start a new program")) return;
    state.loadedName = null;
    setText("in a;\nout y;\n\ny = a;\n", "", null);
  },
  view() {
    state.view = { code: "net", net: "mods", mods: "code" }[state.view] || "code";
    update();
  },
  compile() {
    if (ccJob) { cancelCompile(); return; }
    const opts = compileOptions();
    const done = (m) => {
      if (m.error) {
        if (m.error.compile) { toast(`Line ${m.error.line}: ${m.error.msg}`); if (m.error.line) gotoLine(m.error.line); }
        else toast(`Could not lay it out: ${m.error.msg}`);
        return;
      }
      putCacheAdds(m.ok.cacheAdds);
      const name = state.name.trim() || "Compiled";
      close();
      const { cacheAdds, ...ok } = m.ok;
      onCompileCb?.({ ...ok, name });
    };
    if (!workerCompile(opts, done)) runHere(opts, done);
  },
};

function weights() { return { ...DEFAULT_WEIGHTS, ...(getOptions().weights || {}) }; }
function table() { if (!TABLE) TABLE = buildTable({ gates: 2 }); return TABLE; }
function compileOptions() {
  const o = getOptions();
  const effort = EFFORTS.find(e => e.key === o.effort) || EFFORTS[0];
  return {
    domain: o.domain || "float",
    layout: { headOn: !!o.headOn, weights: weights(), tries: effort.tries },
    simplify: !!o.simplify && !(o.domain && o.domain !== "float"),
    weights: weights(),
    blocks: o.blocks !== false,
    library: o.blocks !== false ? getLibrary() : null,
    orders: effort.orders, netlists: effort.netlists ?? 1, denseRestarts: effort.dense, denseMax: o.denseMax ?? 8,
    loops: o.loopWeights ? { guess: o.loopGuess ?? 4 } : null,
    modules: [...getLibrary().values()].filter(e => e.kind === "module"),
    cache: getCache(),
  };
}
const fmtTime = (ms) => (ms < 1000 ? `${Math.round(ms / 100) / 10 || 0.1} s` : ms < 60000 ? `${Math.round(ms / 100) / 10} s` : `${Math.round(ms / 6000) / 10} min`);

// Compiling happens on a worker (ccworker.js), so a deep layout does not
// freeze the editor; the Compile button shows progress and cancels. With no
// worker (none in this browser, or it failed), it runs here.
let ccWorker = null, ccJob = null, ccFailed = false;
function workerCompile(opts, done) {
  if (ccFailed || typeof Worker === "undefined") return false;
  try {
    if (!ccWorker) {
      ccWorker = new Worker(new URL("./ccworker.js", import.meta.url), { type: "module" });
      ccWorker.onmessage = (e) => {
        const m = e.data;
        if (m.id === -1) { ccFailed = true; return; }
        if (!ccJob || m.id !== ccJob.id) return;
        if (m.progress) { setCompiling(m.progress); return; }
        const job = ccJob;
        ccJob = null;
        setCompiling(null);
        job.done(m);
      };
      ccWorker.onerror = () => { ccFailed = true; const job = ccJob; ccJob = null; setCompiling(null); ccWorker?.terminate(); ccWorker = null; job && runHere(job.opts, job.done); };
    }
  } catch { ccFailed = true; return false; }
  ccJob = { id: (ccJob?.id ?? 0) + 1 + Math.floor(Math.random() * 1e6), opts, done };
  ccWorker.postMessage({ id: ccJob.id, source: state.text, opts });
  setCompiling([0, opts.layout.tries || 1]);
  return true;
}
function cancelCompile() {
  if (!ccJob) return;
  ccJob = null;
  ccWorker?.terminate();
  ccWorker = null;
  setCompiling(null);
  toast("Compile cancelled.");
}
function setCompiling(p) {
  const b = ui.compileBtn;
  if (!p) { b.textContent = "Compile"; b.dataset.busy = "false"; return; }
  b.dataset.busy = "true";
  b.textContent = p[1] > 1 ? `Cancel (${p[0]}/${p[1]})` : "Cancel";
}
function runHere(opts, done) {
  const t0 = performance.now();
  try {
    const o = { ...opts };
    if (opts.simplify) o.lower = { rewrite: rewriter(table(), opts.weights) };
    const out = compile(T, state.text, o);
    done({ ok: { stamp: out.stamp, census: out.census, w: out.lay.w, h: out.lay.h, ms: performance.now() - t0, cacheAdds: out.cacheAdds } });
  } catch (e) {
    const ce = e instanceof CompileError;
    done({ error: { msg: ce ? e.msg : e.message, line: ce ? e.line : 0, compile: ce } });
  }
}

// Measure the corpus: the examples and every saved program, against the
// search's table -- where a piece of one computes, bit for bit, what a
// smaller circuit does -- and how often each of the compiler's own modules
// is used.
function measureCorpus() {
  const progs = [...EXAMPLES.map(e => ({ name: e.name, text: e.text })),
    ...listPrograms().map(p => ({ name: p.name, text: getProgram(p.name) }))];
  const graphs = [], idioms = {};
  let machines = 0, subunits = 0, failed = 0;
  for (const p of progs) {
    try {
      const prog = bindDevices(T, parse(p.text), libModules());
      graphs.push({ ...valueGraph(T, prog), name: p.name });
      const c = census(lower(T, prog));
      machines += c.machines; subunits += c.subunits;
      for (const [k, n] of Object.entries(c.modules)) idioms[k] = (idioms[k] || 0) + n;
    } catch { failed++; }
  }
  REPORT = { programs: progs.length - failed, failed, machines, subunits, idioms, found: measure(graphs, table()), at: Date.now() };
}

function gotoLine(line) {
  if (state.view !== "code") { state.view = "code"; update(); }
  const lines = ui.text.value.split("\n");
  const at = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  ui.text.focus();
  ui.text.setSelectionRange(at, at + (lines[line - 1] || "").length);
  const lh = parseFloat(getComputedStyle(ui.text).lineHeight) || 22;
  ui.text.scrollTop = Math.max(0, (line - 3) * lh);
  syncScroll();
}

function syncScroll() {
  const { scrollTop: t, scrollLeft: l } = ui.text;
  ui.hl.style.transform = `translate(${-l}px, ${-t}px)`;
  ui.gutter.style.transform = `translateY(${-t}px)`;
}

// --- highlighting: lexical, line by line, block comments carried over -------

const KW = new Set(["in", "out", "fn", "if", "else", "while", "for", "return", "let", "var", "int", "float", "bool", "void", "forever", "queue"]);
const BUILTIN = new Set(["floor", "abs", "min", "max", "read", "emit", "push", "pop"]);

function highlightAll(text) {
  let inComment = false;
  return text.split("\n").map(line => {
    let html = "", i = 0;
    while (i < line.length) {
      if (inComment) {
        const end = line.indexOf("*/", i);
        const j = end < 0 ? line.length : end + 2;
        html += span("cm", line.slice(i, j));
        i = j;
        if (end >= 0) inComment = false;
        continue;
      }
      const rest = line.slice(i);
      if (rest.startsWith("//")) { html += span("cm", rest); break; }
      if (rest.startsWith("/*")) { inComment = true; continue; }
      const m = /^(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)/.exec(rest) || /^[A-Za-z_]\w*/.exec(rest);
      if (m) {
        const w = m[0];
        const cls = /^[\d.]/.test(w) ? "num" : KW.has(w) ? "pp" : BUILTIN.has(w) ? "lb" : /^\s*\(/.test(rest.slice(w.length)) ? "sym" : "";
        html += cls ? span(cls, w) : esc(w);
        i += w.length;
        continue;
      }
      const op = /^[-+*/%<>=!&|?:]+/.exec(rest);
      if (op) { html += span("op", op[0]); i += op[0].length; continue; }
      html += esc(line[i]);
      i++;
    }
    return html;
  });
}

// --- the netlist view: what the program became, in words --------------------

function netlistText(net) {
  const byId = new Map(net.nodes.map(n => [n.id, n]));
  const label = (n) => n.type === "input" ? `in ${n.name}` : n.type === "output" ? `out ${n.name}` : n.type === "seed" ? "seed" : `${n.type}#${n.id}${n.label ? ` (${n.label})` : ""}`;
  const fmt = (v) => (v === -3.4028234663852886e38 ? "-inf" : Object.is(v, -0) ? "-0" : String(v));
  const rows = [];
  for (const n of net.nodes) {
    if (n.type === "input") continue;
    const feeds = net.edges.filter(e => e.to[0] === n.id).sort((a, b) => a.to[1] - b.to[1]);
    const args = [];
    const nIn = Math.max(-1, ...feeds.map(e => e.to[1]), ...Object.keys(n.consts).map(Number)) + 1;
    for (let c = 0; c < nIn; c++) {
      const e = feeds.find(x => x.to[1] === c);
      if (e) args.push(`${label(byId.get(e.from[0]))}.${e.from[1]}${e.seeds.length ? ` +seed ${e.seeds.join(",")}` : ""}${e.back ? " (loop)" : ""}`);
      else if (n.consts[c] !== undefined) args.push(fmt(n.consts[c]));
      else args.push("–");
    }
    rows.push(`<div class="asm-row"><span class="asm-word${n.type === "output" ? " c" : ""}">${esc(label(n))}</span><span class="asm-src">${esc(args.join(", "))}</span></div>`);
  }
  return rows.join("");
}

// --- the Modules view: this program's parts, the dials, the corpus --------

const fmtC = (v) => (v === -3.4028234663852886e38 ? "-inf" : Object.is(v, -0) ? "-0" : String(v));
function circuit(b) {
  if (!Array.isArray(b.out)) return b.out;
  return b.body.map((g, i) => `g${i} = ${g.type}(${g.ins.map(x => (Array.isArray(x) ? `g${x[1]}.${x[2]}` : fmtC(x))).join(", ")})`).join("; ") + `  -> g${b.out[0]}.${b.out[1]}`;
}

function modulesView(net) {
  const o = getOptions(), w = weights();
  const row = (k, v) => `<div class="asm-row cc-row"><span class="asm-word">${esc(k)}</span><span class="asm-src">${v}</span></div>`;
  const out = [];
  if (net) {
    const c = census(net);
    out.push(`<div class="asm-bin-msg">This program: ${c.machines} machines in ${c.subunits} subunits (each module counts once, each machine outside one once). On the board each module type is a layer of its own name.</div>`);
    const types = Object.entries(c.modules).sort((a, b) => b[1] - a[1]);
    for (const [k, n] of types) row && out.push(row(`${n} × ${k}`, esc(IDIOMS[k] || "")));
    if (!types.length) out.push(`<div class="asm-bin-msg">No module here has two machines or more.</div>`);
  } else out.push(`<div class="asm-bin-msg">Fix the error to see its modules.</div>`);
  out.push(libraryView(net));
  out.push(`<div class="asm-bin-msg"><b>Weights</b> -- what the compiler minimises:
    <label class="asm-check">subunits <input type="range" min="0" max="4" step="0.25" data-w="subunits" value="${w.subunits}"> ${w.subunits}</label>
    <label class="asm-check">machines <input type="range" min="0" max="4" step="0.25" data-w="machines" value="${w.machines}"> ${w.machines}</label>
    <label class="asm-check">area <input type="range" min="0" max="2" step="0.05" data-w="cell" value="${w.cell}"> ${w.cell}</label> (tiles of run length one cell of the box is worth)
    <label class="asm-check"><input type="checkbox" data-o="simplify" ${o.simplify ? "checked" : ""}> use the search's smaller circuits when compiling</label></div>`);
  out.push(`<div class="asm-bin-msg"><button type="button" class="b asm-btn" data-act2="measure">${REPORT ? "Re-measure" : "Measure"} the corpus</button> -- the examples and your saved programs, against every circuit of one or two machines (the search builds its table the first time: a few seconds).</div>`);
  if (REPORT) {
    const r = REPORT;
    out.push(`<div class="asm-bin-msg">${r.programs} programs${r.failed ? ` (${r.failed} did not compile)` : ""}: ${r.machines} machines in ${r.subunits} subunits.</div>`);
    for (const [k, n] of Object.entries(r.idioms).sort((a, b) => b[1] - a[1])) out.push(row(`${n} × ${k}`, "used across the corpus"));
    if (!r.found.length) out.push(`<div class="asm-bin-msg">No piece of the corpus computes, bit for bit, what a smaller circuit of one or two machines does: the compiler's idioms are already the smallest for their functions.</div>`);
    for (const f of r.found.slice(0, 30)) out.push(row(`${f.uses} place${f.uses === 1 ? "" : "s"}, −${f.saved} machines`, `${esc(circuit(f.best))} · in ${esc([...f.programs].slice(0, 3).join(", "))}`));
  }
  return out.join("");
}

// The module library: this program's module layouts (one per signature --
// instances built the same way, library.js), hand-made or laid out alone,
// placed as blocks when "modules as blocks" is on. A layout is reworked on
// the board: Edit on board pastes it with a label on each port ("in 0",
// "out 1"); select it all, labels too, reopen the compiler and press Save
// selection, which matches it to the module and checks it on a board of its
// own before keeping it. Export/Import move the library between devices.
function libraryView(net) {
  const o = getOptions(), lib = getLibrary();
  const mods = [...lib.values()].filter(e => e.kind === "module"), lays = [...lib.values()].filter(e => e.kind !== "module");
  const out = [`<div class="asm-bin-msg"><b>Module library</b>: ${mods.length} module${mods.length === 1 ? "" : "s"}, ${lays.length} layout${lays.length === 1 ? "" : "s"} (${lays.filter(e => e.hand).length} by hand).
    <label class="asm-check"><input type="checkbox" data-o="blocks" ${o.blocks !== false ? "checked" : ""}> modules as blocks when compiling (the library's layout, or one laid out alone)</label>
    <button type="button" class="b asm-btn" data-act2="lib-export">Export</button>
    <button type="button" class="b asm-btn" data-act2="lib-import">Import</button></div>`];
  // Your modules: made from a stamp (the stamp menu's Make module...) or
  // added from the corpus. Each replaces any piece computing what it does.
  out.push(`<div class="asm-bin-msg"><b>Your modules</b> -- make one from a stamp (long press it, Make module...), or find them in the corpus. Each goes wherever a piece of a program computes the same thing, on a layer of its name.</div>`);
  mods.forEach((m, i) => out.push(`<div class="asm-row cc-row"><span class="asm-word">${esc(m.name)}</span><span class="asm-src">${m.inputs.length} in, ${m.outputs.length} out, ${membersOf(m)} machine${membersOf(m) === 1 ? "" : "s"}${m.exact ? ", exact wiring (holds state)" : ""}${m.hand ? ", your layout" : m.mined ? `, mined (${m.mined.uses} uses)` : ""}
      <button type="button" class="b asm-btn" data-act2="mod-rename" data-k="${esc(`module:${m.name}`)}">Rename</button>
      ${m.entry ? `<button type="button" class="b asm-btn" data-act2="mod-paste" data-k="${esc(`module:${m.name}`)}">Edit on board</button>` : ""}
      <button type="button" class="b asm-btn danger" data-act2="mod-remove" data-k="${esc(`module:${m.name}`)}">Remove</button></span></div>`));
  out.push(`<div class="asm-bin-msg"><button type="button" class="b asm-btn" data-act2="mine">${MINED ? "Search again" : "Find modules in the corpus"}</button> -- pieces that recur across the examples, the benchmark and your saved programs, grouped by what they compute.</div>`);
  if (MINED) {
    if (!MINED.length) out.push(`<div class="asm-bin-msg">Nothing recurs often enough.</div>`);
    MINED.slice(0, 20).forEach((m, i) => out.push(`<div class="asm-row cc-row"><span class="asm-word">${esc(m.name)}</span><span class="asm-src">${m.mined.uses} uses in ${m.mined.programs.length} program${m.mined.programs.length === 1 ? "" : "s"}, ${membersOf(m)} machines
      ${lib.has(`module:${m.name}`) ? "(in the library)" : `<button type="button" class="b asm-btn" data-act2="mine-add" data-i="${i}">Add</button>`}</span></div>`));
  }
  if (net) {
    const bySig = new Map();
    for (const inst of instances(net)) { if (!bySig.has(inst.sig)) bySig.set(inst.sig, { inst, n: 0 }); bySig.get(inst.sig).n++; }
    if (bySig.size) out.push(`<div class="asm-bin-msg">This program's modules -- Edit on board pastes one to rework; select it with its labels, come back, and Save selection.</div>`);
    let i = 0;
    for (const [sig, { inst, n }] of bySig) {
      const e = lib.get(sig);
      const status = e ? `${e.hand ? "yours" : "in the library"}, ${e.w} × ${e.h}` : "laid out when compiled";
      out.push(`<div class="asm-row cc-row"><span class="asm-word">${n} × ${esc(inst.type)}</span><span class="asm-src">${inst.members.length} machines, ${inst.ins.length} in, ${inst.outs.length} out · ${status}
        <button type="button" class="b asm-btn" data-act2="mod-edit" data-i="${i}">Edit on board</button>
        <button type="button" class="b asm-btn" data-act2="mod-save" data-i="${i}">Save selection</button>
        ${e ? `<button type="button" class="b asm-btn danger" data-act2="mod-del" data-i="${i}">Remove</button>` : ""}</span></div>`);
      i++;
    }
  }
  return out.join("");
}
const sigsOf = (net) => [...new Map(instances(net).map(inst => [inst.sig, inst])).values()];

function libraryAction(act, i, k) {
  const lib = getLibrary();
  const save = () => { try { putLibrary(lib); } catch (e) { alert(e.message); } };
  if (act === "mine") {
    const progs = [...EXAMPLES, ...BENCH, ...listPrograms().map(p => ({ name: p.name, text: getProgram(p.name) }))];
    MINED = mine(T, progs, { maxSize: 5, minUses: 3 });
    update();
    return;
  }
  if (act === "mine-add") {
    const m = MINED?.[i];
    if (!m) return;
    lib.set(`module:${m.name}`, { ...m, kind: "module" }); save(); update();
    toast(`Added "${m.name}". Rename it from the list; the compiler lays it out once and keeps the layout.`);
    return;
  }
  if (act === "mod-remove") { lib.delete(k); save(); update(); return; }
  if (act === "mod-rename") {
    const m = lib.get(k);
    const name = m && prompt("Module name", m.name)?.trim();
    if (!name || name === m.name) return;
    if (lib.has(`module:${name}`)) { toast(`There is already a module "${name}".`); return; }
    lib.delete(k);
    lib.set(`module:${name}`, { ...m, name, ...(m.entry ? { entry: { ...m.entry, type: name } } : {}) });
    save(); update();
    return;
  }
  if (act === "mod-paste") {
    const m = lib.get(k);
    if (!m?.entry) return;
    const stamp = entryStamp(T, m.entry);
    close();
    onCompileCb?.({ stamp, name: `module: ${m.name}`, census: { machines: membersOf(m) }, w: stamp.w, h: stamp.h,
      hint: "Rework it, copy it, then Make module... from the stamp menu to save it again." });
    return;
  }
  if (act === "lib-export") {
    const url = URL.createObjectURL(new Blob([exportLibrary(lib)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url; a.download = "gates-modules.json";
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (act === "lib-import") {
    const inp = document.createElement("input");
    inp.type = "file"; inp.accept = ".json,application/json";
    inp.onchange = async () => {
      const f = inp.files?.[0];
      if (!f) return;
      try {
        const before = lib.size;
        importLibrary(await f.text(), lib);
        save();
        toast(`Imported: ${lib.size - before} new layout${lib.size - before === 1 ? "" : "s"}, ${lib.size} in the library.`);
      } catch (e) { toast(`Not a module library: ${e.message}`); }
      update();
    };
    inp.click();
    return;
  }
  if (!lastNet) return;
  const inst = sigsOf(lastNet)[i];
  if (!inst) return;
  if (act === "mod-del") { lib.delete(inst.sig); save(); update(); return; }
  if (act === "mod-edit") {
    const entry = lib.get(inst.sig) || layoutModule(T, lastNet, inst, { tries: 4 });
    const stamp = entryStamp(T, entry);
    close();
    onCompileCb?.({ stamp, name: `module: ${inst.type}`, census: { machines: inst.members.length }, w: stamp.w, h: stamp.h,
      hint: "Rework it, select it with its labels, then Save selection in the compiler's Modules view." });
    return;
  }
  if (act === "mod-save") {
    const st = getSelectionCb?.();
    if (!st || !st.entries.length) { toast("Select the module on the board first, its labels too."); return; }
    const r = captureEntry(T, lastNet, inst, st);
    if (r.error) { toast(`Not saved: ${r.error}.${/no label/.test(r.error) ? " (Labels are only selected while View > labels is on.)" : ""}`); return; }
    lib.set(inst.sig, r.entry); save();
    toast(`Saved your ${inst.type} layout (${r.entry.w} × ${r.entry.h}).`);
    update();
  }
}

function wireModulesView() {
  ui.bin.addEventListener("input", (e) => {
    const k = e.target.dataset?.w;
    if (!k) return;
    const o = getOptions();
    putOptions({ ...o, weights: { ...weights(), [k]: Number(e.target.value) } });
    e.target.nextSibling.textContent = ` ${e.target.value}`;
  });
  ui.bin.addEventListener("change", (e) => {
    if (e.target.dataset?.o === "simplify") { putOptions({ ...getOptions(), simplify: e.target.checked }); update(); }
    if (e.target.dataset?.o === "blocks") { putOptions({ ...getOptions(), blocks: e.target.checked }); ui.blocks.checked = e.target.checked; update(); }
  });
  ui.bin.addEventListener("click", (e) => {
    const act = e.target.dataset?.act2;
    if (act && act !== "measure") { libraryAction(act, Number(e.target.dataset.i), e.target.dataset.k); return; }
    if (act !== "measure") return;
    e.target.textContent = "Measuring...";
    e.target.disabled = true;
    setTimeout(() => { measureCorpus(); update(); }, 30);
  });
}

function update() {
  let net = null, err = null, mode = "";
  try { const prog = bindDevices(T, parse(state.text), libModules()); mode = prog.mode; net = lower(T, prog); lastNet = net; } catch (e) {
    if (e instanceof CompileError) err = e;
    else err = { line: 0, msg: `internal error: ${e.message}` };
  }
  const lines = state.text.split("\n");
  const hl = highlightAll(state.text);
  ui.hl.innerHTML = lines.map((l, i) => `<div class="asm-line${err && err.line === i + 1 ? " err" : ""}">${hl[i] || " "}</div>`).join("");
  ui.gutter.innerHTML = lines.map((_, i) => `<div class="asm-ln${err && err.line === i + 1 ? " err" : ""}"><span class="asm-num">${i + 1}</span></div>`).join("");
  syncScroll();
  if (err) {
    ui.status.dataset.error = "true";
    ui.status.innerHTML = `<div class="asm-err" data-line="${err.line}">${err.line ? `line ${err.line}: ` : ""}${esc(err.msg)}</div>`;
  } else {
    ui.status.dataset.error = "false";
    const c = census(net);
    const parts = Object.entries(c.by).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`);
    ui.status.textContent = `${mode === "stream" ? "stream program · " : ""}${c.machines} machine${c.machines === 1 ? "" : "s"}${parts.length ? ` (${parts.join(", ")})` : ""} + ${c.consts} constant${c.consts === 1 ? "" : "s"} · ${net.ins.length} in, ${net.outs.length} out` +
      (dirty() ? " · unsaved" : state.loadedName ? " · saved" : "") +
      ((getOptions().domain || "float") !== "float" ? ` · counted for any value: the ${DOMAINS.find(d => d.key === getOptions().domain)?.label.toLowerCase()} contract is applied when compiled` : "");
  }
  ui.saveBtn.dataset.dirty = String(dirty());
  const other = state.view !== "code";
  ui.edit.hidden = other;
  ui.bin.hidden = !other;
  ui.viewBtn.textContent = { code: "Netlist", net: "Modules", mods: "Code" }[state.view];
  if (state.view === "net") ui.bin.innerHTML = net ? netlistText(net) : `<div class="asm-bin-msg">Fix the error to see the netlist.</div>`;
  if (state.view === "mods") ui.bin.innerHTML = modulesView(net);
  ui.compileBtn.disabled = !!err && !ccJob;
}

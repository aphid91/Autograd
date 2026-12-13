// The compiler's editor: a full-screen sibling of the Hack assembler
// (assembler.js), opened from the panel's Compiler folder, wearing its
// styles. Every edit re-parses and re-lowers, so errors and the machine
// count are live; Compile lays the program out and hands the stamp to the
// app (onCompile), which puts it in the paste history and starts pasting.
//
// Programs save to the browser (store.js); the working text is kept as a
// draft on every keystroke.

import { parse, CompileError } from "./parse.js";
import { lower, census } from "./lower.js";
import { compile } from "./compile.js";
import { EXAMPLES } from "./examples.js";
import { listPrograms, getProgram, putProgram, deleteProgram, getDraft, putDraft, getOptions, putOptions } from "./store.js";
import { toast } from "../toast.js";

let root = null, ui = null, state = null, T = null, onCloseCb = null, onCompileCb = null;

const esc = (s) => s.replace(/[&<>]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const span = (cls, s) => (s ? `<span class="${cls}">${esc(s)}</span>` : "");

export function isCompilerOpen() { return !!root && root.dataset.open === "true"; }

export function openCompiler(types, { onClose, onCompile } = {}) {
  T = types;
  onCloseCb = onClose || null;
  onCompileCb = onCompile || null;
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
    headOn: q(".cc-headon"),
  };
  ui.headOn.checked = !!getOptions().headOn;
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
    state.view = state.view === "code" ? "net" : "code";
    update();
  },
  compile() {
    let out;
    try { out = compile(T, state.text, { layout: { headOn: !!getOptions().headOn } }); } catch (e) {
      if (e instanceof CompileError) { toast(`Line ${e.line}: ${e.msg}`); if (e.line) gotoLine(e.line); }
      else toast(`Could not lay it out: ${e.message}`);
      return;
    }
    const name = state.name.trim() || "Compiled";
    close();
    onCompileCb?.({ stamp: out.stamp, name, census: out.census, w: out.lay.w, h: out.lay.h });
  },
};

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

function update() {
  let net = null, err = null, mode = "";
  try { const prog = parse(state.text); mode = prog.mode; net = lower(T, prog); } catch (e) {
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
      (dirty() ? " · unsaved" : state.loadedName ? " · saved" : "");
  }
  ui.saveBtn.dataset.dirty = String(dirty());
  const netView = state.view === "net";
  ui.edit.hidden = netView;
  ui.bin.hidden = !netView;
  ui.viewBtn.textContent = netView ? "Code" : "Netlist";
  if (netView) ui.bin.innerHTML = net ? netlistText(net) : `<div class="asm-bin-msg">Fix the error to see the netlist.</div>`;
  root.querySelector(".cc-compile").disabled = !!err;
}

// Make a module from a stamp: a sheet over the app, opened from the stamp
// menu (long press a stamp swatch, "Make module..."). It draws the stamp
// with every open port numbered -- a machine port with nothing on it --
// and asks for the module's name, a name for each input, and which outputs
// to keep (the rest are discarded, as a dangling output is). Saving checks
// the stamp on a board of its own (modlib.js moduleFromStamp()) and puts
// the module in the library, where the compiler finds it.

import { openPorts, moduleFromStamp } from "./modlib.js";
import { machineInfo } from "./lower.js";
import { typeByName } from "../stamp.js";
import { getLibrary, putLibrary } from "./store.js";
import { toast } from "../toast.js";

const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function openModuleMaker(T, stamp, stampName) {
  const M = machineInfo(T);
  const ports = openPorts(T, stamp);
  // Outputs default to kept unless they only pass an input through.
  const passOut = (p) => {
    const t = M.get(p.type), ops = t?.td.sim.ops;
    return ops && ops[p.ch]?.[0] === T.sim.OPS.OP_IN;
  };
  let nIn = 0, nOut = 0;
  const rows = ports.map(p => ({ p, name: p.kind === "in" ? `in ${nIn++}` : p.kind === "seed" ? "seed" : `out ${nOut++}`, keep: p.kind !== "out" || !passOut(p) }));
  // Route, Merge or a seed: the module holds state, and is used only where
  // a piece of a program is wired exactly like it (modlib.js).
  const PURE = new Set(["shear", "mac", "max", "floor", "recip", "swap"]);
  const exact = stamp.entries.some(e => (e.type === "belt" && e.seed !== null && e.seed !== undefined)
    || (e.type !== "belt" && e.type !== "under" && e.type !== "source" && !PURE.has(typeByName(T, e.type)?.td.name ?? e.type)));
  const root = document.createElement("div");
  root.className = "sheetwrap";
  root.dataset.open = "true";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.innerHTML = `
    <div class="sheet modsheet">
      <div class="sheet-head"><span>Make a module from "${esc(stampName)}"</span><button type="button" class="b sheet-btn" data-act="cancel">Cancel</button></div>
      <div class="namerow"><input class="modsheet-name" type="text" maxlength="32" value="${esc(stampName)}" aria-label="Module name" spellcheck="false"></div>
      <div class="modsheet-pic"></div>
      <div class="modsheet-ports"></div>
      <div class="modsheet-err" style="color:#e06c75;min-height:1.2em"></div>
      <button type="button" class="b sheet-btn" data-act="save">Save module</button>
      <div class="modsheet-help" style="opacity:.7;font-size:.85em">${exact
        ? "Every open input is one of the module's inputs; a seeded run fed by nothing is the module's own token. This one holds state (a Route, a Merge or a seed), so the compiler uses its layout only where a piece of a program is wired exactly like it: the same machines and constants, the same runs with the same seeds."
        : "Every open input is one of the module's inputs. The compiler puts the module in place of any piece of a program that computes the same thing (bit for bit, or as the program's Values contract reads it), wherever that is no more machines."}</div>
    </div>`;
  document.body.append(root);
  const q = (s) => root.querySelector(s);
  // The picture: machines, belts, numbered ports.
  const S = Math.max(12, Math.min(28, Math.floor(300 / Math.max(stamp.w, stamp.h))));
  const W = (stamp.w + 2) * S, H = (stamp.h + 2) * S;
  const X = (x) => (x + 1) * S, Y = (y) => (stamp.h - y) * S;      // world +Y is up
  let svg = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="background:#111;max-width:100%">`;
  for (const e of stamp.entries) {
    if (e.type === "belt" || e.type === "under") { svg += `<rect x="${X(e.dx) + S * 0.3}" y="${Y(e.dy) + S * 0.3}" width="${S * 0.4}" height="${S * 0.4}" fill="#555"/>`; continue; }
    const t = typeByName(T, e.type);
    const o = t?.td && M.get(t.td.name)?.td.orient[`${e.dir}${e.flip ? 1 : 0}`];
    if (!o) continue;
    const col = e.type === "source" ? "#4a6a8a" : "#6a5a8a";
    svg += `<rect x="${X(e.dx) + 1}" y="${Y(e.dy + o.h - 1) + 1}" width="${o.w * S - 2}" height="${o.h * S - 2}" rx="3" fill="${col}"/>`;
    svg += `<text x="${X(e.dx) + o.w * S / 2}" y="${Y(e.dy + o.h - 1) + o.h * S / 2 + 4}" font-size="${S * 0.45}" fill="#ddd" text-anchor="middle">${esc(e.type === "source" ? String(e.emit ?? 0) : e.type)}</text>`;
  }
  rows.forEach((r, i) => {
    const [cx, cy] = r.p.cell;
    svg += `<circle cx="${X(cx) + S / 2}" cy="${Y(cy) + S / 2}" r="${S * 0.42}" fill="${r.p.kind === "in" ? "#3aa7c8" : r.p.kind === "seed" ? "#c8a03a" : "#5fb86a"}"/>`;
    svg += `<text x="${X(cx) + S / 2}" y="${Y(cy) + S / 2 + 4}" font-size="${S * 0.5}" fill="#000" text-anchor="middle">${i + 1}</text>`;
  });
  q(".modsheet-pic").innerHTML = svg + "</svg>";
  q(".modsheet-ports").innerHTML = rows.map((r, i) => `
    <div class="namerow">
      <span style="min-width:2.5em">${i + 1}</span>
      <span style="min-width:7em">${r.p.kind === "in" ? "input" : r.p.kind === "seed" ? "seed" : `<label><input type="checkbox" data-keep="${i}" ${r.keep ? "checked" : ""}> output</label>`}</span>
      <span style="min-width:6em;opacity:.7">${esc(r.p.type)} ${r.p.kind === "seed" ? "in" : r.p.kind} ${r.p.ch}</span>
      ${r.p.kind === "seed" ? `<span style="opacity:.7">its own token${r.p.seeds.length > 1 ? "s" : ""}: ${r.p.seeds.map(v => esc(String(v))).join(", ")}</span>` : `<input type="text" data-name="${i}" value="${esc(r.name)}" maxlength="16" spellcheck="false" aria-label="Port ${i + 1} name">`}
    </div>`).join("") || `<div>This stamp has no open ports: nothing could go in or come out.</div>`;
  root.addEventListener("input", (e) => {
    const i = e.target.dataset?.name;
    if (i !== undefined) rows[Number(i)].name = e.target.value;
  });
  root.addEventListener("change", (e) => {
    const i = e.target.dataset?.keep;
    if (i !== undefined) rows[Number(i)].keep = e.target.checked;
  });
  const close = () => root.remove();
  root.addEventListener("click", (e) => {
    if (e.target === root) close();
    const act = e.target.dataset?.act;
    if (act === "cancel") close();
    if (act !== "save") return;
    const name = q(".modsheet-name").value.trim();
    const choices = {
      name,
      inputs: rows.filter(r => r.p.kind === "in").map(r => ({ port: r.p.id, name: r.name.trim() || `in ${r.p.id}` })),
      outputs: rows.filter(r => r.p.kind === "out" && r.keep).map(r => ({ port: r.p.id, name: r.name.trim() || `out ${r.p.id}` })),
    };
    const res = moduleFromStamp(T, stamp, choices);
    if (res.error) { q(".modsheet-err").textContent = `Not saved: ${res.error}.`; return; }
    const lib = getLibrary();
    const key = `module:${res.module.name}`;
    if (lib.has(key) && !confirm(`Replace the module "${res.module.name}"?`)) return;
    lib.set(key, res.module);
    try { putLibrary(lib); } catch (err) { q(".modsheet-err").textContent = err.message; return; }
    close();
    toast(`Module "${res.module.name}" saved: ${res.module.inputs.length} in, ${res.module.outputs.length} out. The compiler uses it wherever a piece ${res.module.exact ? "is wired exactly like it" : "computes the same thing"}.`);
  });
}

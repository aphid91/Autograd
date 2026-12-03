// The layer panel: a small floating list in the board's top-left corner,
// shown while View > layers is on. One row per layer -- colour swatch, name
// (tap to make it current, double tap to select all of it, long press to
// isolate it), member count, the
// visible toggle (an eye) and the active one (a star, filled when active) --
// then a + row, the commands (Rename, Delete, Adopt selection) and the two
// sliders: tint, which sets every active layer at once, and label size,
// which sets the current layer's.
//
// Like ui.js and panel.js it only requests: every change goes out through a
// callback and main.js applies it. `update(model)` redraws the list only
// when what it shows changed, so it is cheap to call every frame -- and a
// rebuild never happens under a finger: the sliders are built once, and a
// colour is reported only when a pick ends (see openPicker()), not per drag
// step -- each colour change is an undo step.

import { icon } from "./icons.js";
import { labelFromSlider, labelToSlider } from "./layers.js";
import { persistEnabled } from "./persist.js";
import { Pane } from "./vendor/tweakpane-4.0.5.min.js";

const HOLD_MS = 500, HOLD_SLOP = 10;   // a long press, as the shell's
const DOUBLE_TAP_MS = 350;
const MIN_W = 180, MIN_LIST_H = 28;     // CSS px: a few letters of a name; about one row
const SIZE_KEY = "gates.web.layers.size.v1";
function loadSize() {
  try { const v = JSON.parse(localStorage.getItem(SIZE_KEY) || "null"); return v && typeof v === "object" ? v : null; } catch { return null; }
}
function saveSize(v) {
  if (!persistEnabled()) return;
  try { localStorage.setItem(SIZE_KEY, JSON.stringify({ w: v.w, listH: v.listH })); } catch { /* not kept */ }
}

const el = (tag, cls, attrs = {}) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

export class LayerPanel {
  constructor(host, cb) {
    this.cb = cb;
    this.sig = null;
    this.root = el("div", "layerpanel", { "data-open": "false", role: "region", "aria-label": "Layers" });
    // What wirePress() needs to know across a rebuild (see there): the kind
    // of pointer that last pressed anywhere on the panel, and whether a hold
    // has just happened, whose release must not also count as a tap.
    // Captured, so it is up to date before any button hears the press.
    this.lastPointer = "mouse";
    this.swallowClick = false;
    this.root.addEventListener("pointerdown", (e) => { this.lastPointer = e.pointerType; this.swallowClick = false; }, true);

    const head = el("button", "ly-head", { type: "button", "aria-expanded": "true" });
    head.innerHTML = `${icon("layers")}<span>Layers</span><span class="ly-fold"></span>`;
    head.addEventListener("click", () => {
      const folded = this.root.dataset.folded !== "true";
      this.root.dataset.folded = String(folded);
      head.setAttribute("aria-expanded", String(!folded));
    });

    this.body = el("div", "ly-body");
    this.list = el("div", "ly-list", { role: "list" });
    const add = el("button", "ly-add", { type: "button", "aria-label": "Add layer", title: "Add layer" });
    add.innerHTML = icon("plus");
    add.addEventListener("click", () => cb.onAdd());

    const acts = el("div", "ly-acts");
    this.renameBtn = this.act(icon("pencil"), "Rename", () => cb.onRename());
    this.deleteBtn = this.act(icon("trash"), "Delete", () => cb.onDelete());
    this.adoptBtn = this.act(icon("check"), "Adopt", () => cb.onAdopt());
    this.adoptBtn.title = "Put the selected entities on the current layer";
    acts.append(this.renameBtn, this.deleteBtn, this.adoptBtn);

    this.tint = this.slider("Tint", 0, 1, 0.05, (v) => cb.onTint(v));
    this.label = this.slider("Label", 0, 1, 0.001, (v) => cb.onLabel(v),
                             { from: labelFromSlider, to: labelToSlider });
    // A long press on the word "Label" switches every layer label off or on;
    // off, the slider is dimmed and disabled (each layer keeps its size).
    const lname = this.label.wrap.querySelector(".ly-sname");
    lname.title = "Hold to show or hide layer labels";
    this.wirePress(lname, () => {}, () => cb.onLabelsToggle());

    this.body.append(this.list, add, acts, this.tint.wrap, this.label.wrap);
    // The resize grip, bottom-right: across sets the panel's width (the
    // names take it up; the buttons and sliders stretch), down sets how tall
    // the list is before it scrolls. Kept across sessions.
    this.grip = el("div", "ly-grip", { role: "separator", "aria-label": "Resize layers panel", title: "Drag to resize" });
    this.wireGrip(this.grip);
    this.root.append(head, this.body, this.grip);
    host.append(this.root);
    this.applySize(loadSize());
  }

  act(art, name, onTap) {
    const b = el("button", "b ly-act", { type: "button" });
    b.innerHTML = `${art}<span>${name}</span>`;
    b.addEventListener("click", () => { if (b.dataset.disabled !== "true") onTap(); });
    return b;
  }

  // `curve`, if given, maps the input's position to the value ({ from })
  // and back ({ to }): the label slider is curved (layers.js).
  slider(name, min, max, step, onInput, curve = null) {
    const wrap = el("div", "ly-slider");
    const span = el("span", "ly-sname");
    span.textContent = name;
    const input = el("input", "", { type: "range", min: String(min), max: String(max), step: String(step) });
    const out = el("span", "ly-sval");
    const value = () => (curve ? curve.from(Number(input.value)) : Number(input.value));
    input.addEventListener("input", () => { const v = value(); out.textContent = fmt(v); onInput(v); });
    wrap.append(span, input, out);
    return { wrap, input, out, pos: (v) => String(curve ? curve.to(v) : v) };
  }

  show(on) {
    this.root.dataset.open = String(!!on);
    if (!on) this.closePicker();
  }

  // The layer colour picker: Tweakpane's (a saturation/value square, a hue
  // strip and a hex box), the same one View > status colours uses, opened
  // beside the panel at the swatch tapped and starting at the layer's
  // colour. A pick is reported when it ends -- a drag let go, the hex box
  // entered -- so a drag is one undo step, not dozens; the swatch in the
  // picker shows the colour as it goes. Done, Esc, a tap outside, hiding
  // the panel or the layer going away close it.
  openPicker(id, name, colour, anchor) {
    this.closePicker();
    const host = this.root.parentElement;
    const box = el("div", "ly-picker", { role: "dialog", "aria-label": `${name} colour` });
    const title = el("div", "ly-picker-title");
    title.textContent = name;
    const pdiv = el("div", "ly-picker-pane");
    const done = el("button", "b ly-picker-done", { type: "button" });
    done.textContent = "Done";
    box.append(title, pdiv, done);
    host.append(box);
    const obj = { colour };
    const pane = new Pane({ container: pdiv });
    const bind = pane.addBinding(obj, "colour", { label: "", view: "color", picker: "inline", expanded: true });
    const p = this.picker = { id, obj, pane, bind, box, held: false };
    bind.on("change", (ev) => {
      p.held = !ev.last;
      if (ev.last && /^#[0-9a-f]{6}$/i.test(obj.colour)) this.cb.onColour(id, obj.colour.toLowerCase());
    });
    done.addEventListener("click", () => this.closePicker());
    // Beside the panel, level with the swatch, kept on the board.
    const hr = host.getBoundingClientRect(), ar = anchor.getBoundingClientRect(), pr = this.root.getBoundingClientRect();
    const bw = box.offsetWidth, bh = box.offsetHeight;
    const left = Math.min(pr.right - hr.left + 6, hr.width - bw - 6);
    const top = Math.max(6, Math.min(ar.top - hr.top - 10, hr.height - bh - 6));
    box.style.left = `${Math.max(6, left)}px`;
    box.style.top = `${top}px`;
    p.outside = (e) => { if (!box.contains(e.target) && e.target !== anchor) this.closePicker(); };
    p.key = (e) => { if (e.key === "Escape") this.closePicker(); };
    // Next frame, so the tap that opened it is not the tap that closes it.
    requestAnimationFrame(() => {
      if (this.picker !== p) return;
      document.addEventListener("pointerdown", p.outside, true);
      document.addEventListener("keydown", p.key);
    });
  }

  closePicker() {
    const p = this.picker;
    if (!p) return;
    this.picker = null;
    document.removeEventListener("pointerdown", p.outside, true);
    document.removeEventListener("keydown", p.key);
    p.pane.dispose();
    p.box.remove();
  }

  // The layer's colour changed elsewhere (an undo, say): follow it, unless
  // a drag in the picker is under way. Gone: close.
  syncPicker(rows) {
    const p = this.picker;
    if (!p) return;
    const r = rows.find(x => x.id === p.id);
    if (!r || !r.colour) { this.closePicker(); return; }
    if (!p.held && r.colour !== p.obj.colour.toLowerCase()) { p.obj.colour = r.colour; p.bind.refresh(); }
  }

  // { w, listH } in CSS px, either absent for the stylesheet's default.
  // Clamped to the board, so a size saved on a larger screen still fits.
  applySize(size) {
    this.size = size || {};
    const host = this.root.parentElement?.getBoundingClientRect();
    if (Number.isFinite(this.size.w)) {
      const max = host ? host.width - 12 : Infinity;
      this.root.style.width = `${Math.round(Math.max(MIN_W, Math.min(max, this.size.w)))}px`;
    }
    if (Number.isFinite(this.size.listH)) {
      this.list.style.maxHeight = `${Math.round(Math.max(MIN_LIST_H, this.size.listH))}px`;
    }
  }

  // The grip follows the finger's motion from where it was pressed: width
  // from the panel's width then, the list's height from its height then (its
  // real height, not its limit, so a short list shrinks at once rather than
  // only after the drag passes its unused allowance).
  wireGrip(g) {
    let drag = null;
    g.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      g.setPointerCapture(e.pointerId);
      drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY,
               w0: this.root.getBoundingClientRect().width, h0: this.list.clientHeight };
      this.root.dataset.resizing = "true";
    });
    g.addEventListener("pointermove", (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      this.applySize({ w: drag.w0 + e.clientX - drag.x0, listH: drag.h0 + e.clientY - drag.y0 });
    });
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag = null;
      this.root.dataset.resizing = "false";
      saveSize(this.size);
    };
    g.addEventListener("pointerup", end);
    g.addEventListener("pointercancel", end);
  }

  // model: { rows: [{ id, name, colour, visible, active, muted, current, count }],
  //          tint, label, selCount, canEdit, muting }
  update(m) {
    const sig = JSON.stringify(m);
    if (sig === this.sig) return;
    this.sig = sig;
    this.syncPicker(m.rows);
    this.renderList(m);
    this.renameBtn.dataset.disabled = String(!m.canEdit);
    this.deleteBtn.dataset.disabled = String(!m.canEdit);
    this.adoptBtn.dataset.disabled = String(!m.selCount);
    this.adoptBtn.querySelector("span").textContent = m.selCount ? `Adopt ${m.selCount}` : "Adopt";
    this.label.wrap.dataset.off = String(!m.labelsOn);
    // Background current: it has no label, so there is nothing to size.
    this.label.wrap.dataset.na = String(!m.labelEditable);
    this.label.input.disabled = !m.labelsOn || !m.labelEditable;
    // A slider under the finger is left alone: its own input is the truth.
    for (const [s, v] of [[this.tint, m.tint], [this.label, m.label]]) {
      if (document.activeElement !== s.input) { s.input.value = s.pos(v); s.out.textContent = fmt(v); }
    }
  }

  renderList(m) {
    const keep = this.list.scrollTop;
    this.list.replaceChildren();
    for (const r of m.rows) {
      const row = el("div", "ly-row", { role: "listitem" });
      row.dataset.current = String(r.current);
      row.dataset.hidden = String(!r.visible);

      // The colour: a swatch that opens the picker. Background has none.
      const sw = el(r.colour ? "button" : "span", "ly-swatch", r.colour ? { type: "button", "aria-label": `${r.name} colour` } : {});
      if (r.colour) {
        sw.style.background = r.colour;
        sw.addEventListener("click", () => this.openPicker(r.id, r.name, r.colour, sw));
      } else sw.dataset.none = "true";

      const name = el("button", "ly-name", { type: "button" });
      name.textContent = r.name;
      name.title = `${r.current ? "The current layer" : "Make current"}; double tap to select it all; hold to isolate`;
      // A second tap on the same layer soon after the first selects all of
      // it. Kept on the panel, not the button: the first tap makes the layer
      // current, which rebuilds the row, so the second lands on a new one.
      this.wirePress(name, () => {
        const now = performance.now(), last = this.lastTap;
        this.lastTap = { id: r.id, t: now };
        if (last && last.id === r.id && now - last.t < DOUBLE_TAP_MS) {
          this.lastTap = null;
          this.cb.onSelectAll(r.id);
        } else this.cb.onSelect(r.id);
      }, () => { this.lastTap = null; this.cb.onIsolate(r.id); });

      const count = el("span", "ly-count");
      count.textContent = String(r.count);

      // The current layer is always visible and active: its toggles are
      // shown on and cannot be turned off. Hidden implies inactive, so a
      // hidden layer's active toggle shows off and is disabled.
      const vis = this.toggle("ly-vis", r.visible ? "eye" : "eyeOff", r.visible, r.current,
                              r.visible ? "Hide" : "Show", () => this.cb.onVisible(r.id, !r.visible));
      const act = this.toggle("ly-star", "star", r.active, r.current || !r.visible,
                              r.active ? "Make inactive" : "Make active", () => this.cb.onActive(r.id, !r.active));
      row.append(sw, name, count, vis, act);
      // Mute: whether the layer's entities may sound. Shown only while
      // Audio > layer muting is on; independent of the eye and the star,
      // and allowed on the current layer, since it never stops an edit.
      if (m.muting) {
        row.dataset.mute = "true";
        row.append(this.toggle("ly-mute", r.muted ? "soundOff" : "soundOn", !r.muted, false,
                               r.muted ? "Unmute" : "Mute", () => this.cb.onMute(r.id, !r.muted)));
      }
      this.list.append(row);
    }
    this.list.scrollTop = keep;
  }

  // A tap, or a long press (right-click on a mouse) -- which then swallows
  // the click its own release makes, so a hold never also selects.
  //
  // On touch the hold is our own timer, and the browser's contextmenu is
  // ignored: Android Chrome fires one for the same long press (with its
  // haptic), a moment after the timer. The hold usually rebuilds the rows
  // (isolating a layer changes every row's state), so that contextmenu
  // lands on a NEW button under the finger, one that never saw the press --
  // a per-button "already held" flag cannot stop it, and it ran the hold a
  // second time: an isolate undone a frame later, unless the finger lifted
  // in the gap between the two. So the kind of pointer and the swallowed
  // click are the panel's (constructor), not the button's: contextmenu acts
  // only after a mouse press, and the click after a hold is swallowed
  // whichever element it lands on. The shell's wireHold() learnt the same.
  wirePress(b, onTap, onHold) {
    let timer = null, x0 = 0, y0 = 0;
    const cancel = () => { if (timer !== null) clearTimeout(timer); timer = null; };
    const hold = () => { this.swallowClick = true; onHold(); };
    b.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      x0 = e.clientX; y0 = e.clientY;
      cancel();
      timer = setTimeout(() => { timer = null; hold(); }, HOLD_MS);
    });
    b.addEventListener("pointermove", (e) => {
      if (timer !== null && Math.hypot(e.clientX - x0, e.clientY - y0) > HOLD_SLOP) cancel();
    });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, cancel);
    b.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (this.lastPointer === "mouse") hold();
    });
    b.addEventListener("click", () => {
      if (this.swallowClick) { this.swallowClick = false; return; }
      onTap();
    });
  }

  toggle(cls, art, on, disabled, label, onTap) {
    const b = el("button", `ly-tog ${cls}`, { type: "button", "aria-label": label, title: label, "aria-pressed": String(on) });
    b.innerHTML = icon(art);
    b.dataset.on = String(on);
    if (disabled) b.disabled = true;
    b.addEventListener("click", onTap);
    return b;
  }
}

function fmt(v) { return Number.isInteger(v) ? String(v) : v.toFixed(v < 1 ? 2 : 1); }

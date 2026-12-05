// A brief message at the bottom of the screen that fades by itself. One at a
// time: a new toast replaces the one showing.

let el = null, timer = 0;

export function toast(text, ms = 3200) {
  if (!el) {
    el = document.createElement("div");
    el.className = "toast";
    el.setAttribute("role", "status");
    document.body.append(el);
  }
  // Just above the bottom menu (the controls row and the bar) and the rate
  // panel when it is open over the board, wherever they have ended up; with
  // no menu showing (a presentation), the stylesheet's place near the bottom.
  let top = 0;
  for (const id of ["controls", "simpanel"]) {
    const e = document.getElementById(id);
    if (!e || !e.offsetParent) continue;
    const r = e.getBoundingClientRect();
    if (r.height > 0) top = top ? Math.min(top, r.top) : r.top;
  }
  el.style.bottom = top > 0 ? `${Math.max(0, window.innerHeight - top) + 12}px` : "";
  el.textContent = text;
  el.dataset.show = "true";
  clearTimeout(timer);
  timer = setTimeout(() => { el.dataset.show = "false"; }, ms);
}

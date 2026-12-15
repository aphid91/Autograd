// The editor's own View and Audio panel, in the 3D view (see
// web/graph3d.md, "The editor's panel in the 3D view").
//
// Not a copy: this mounts the editor's Panel (panel.js) itself, under the
// 3D page's own pane, with every top-level folder but View and Audio
// hidden. The Panel reads and writes the editor's preferences
// (gates.web.pane.v1) as it does in the editor, so a change made here is
// the editor's setting too, and shows there on its next load (or at once
// in an editor tab, which hears the storage event).
//
// What the editor does in main.js the 3D page does here: the view and
// audio presets' actions (audiopresets.js, viewpresets.js), and telling the
// 3D page what changed. A few Audio controls are about the editor's own
// board and screen -- the sound selection and region, baking -- and do
// nothing here: their callbacks are not given.

import { Panel } from "../panel.js";
import { readPresets, presetNames, putPreset, deletePreset, presetFile, parsePresetFile } from "../audiopresets.js";
import { readViewPresets, allViewPresets, allViewPresetNames, builtinViewPresetNames, isBuiltinViewPreset,
         putViewPreset, deleteViewPreset, viewPresetFile, parseViewPresetFile } from "../viewpresets.js";
import { BACKGROUND, byId, layerKey } from "../layers.js";

const store = () => { try { return localStorage; } catch { return null; } };
const download = (name, text, ext) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  a.download = `${name.replace(/[^\w.-]+/g, "_")}.${ext}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};
const pickFile = (then) => {
  const input = document.createElement("input");
  input.type = "file"; input.accept = ".json,application/json";
  input.onchange = async () => { const f = input.files?.[0]; if (f) then(f, await f.text()); };
  input.click();
};

// main.js applyLayerView(): a view's settings for one layer.
function applyLayerView(l, s) {
  if (typeof s.visible === "boolean") l.visible = s.visible;
  if (typeof s.active === "boolean") l.active = s.active;
  if (l.id !== BACKGROUND && Number.isFinite(s.tint)) l.tint = s.tint;
  if (l.id !== BACKGROUND && Number.isFinite(s.label)) l.label = s.label;
}

// `getBoard()`: the board the 3D view shows (its layers take a view
// preset's). `on`: { view(), audio(dials) } -- the 3D page re-reads the
// preferences, or passes the dials to its synth.
export function mountEditorPanel(host, getBoard, on) {
  let panel = null;
  const refreshAudioPresets = (sel) => { const st = store(); panel.setAudioPresets(st ? presetNames(st) : [], sel); };
  const refreshViewPresets = (sel) => panel.setViewPresets(allViewPresetNames(store()), sel, builtinViewPresetNames());
  const applyAudio = (dials) => { panel.applyAudio(dials); on.audio({ ...panel.audio }); };
  // main.js captureViewState() / applyViewState(), on the 3D view's board.
  const captureView = (name) => {
    const b = getBoard(), t = b?.layers;
    return { name, ...panel.captureView(),
      ...(t ? { layers: t.list.map(l => ({ id: l.id, name: l.name, visible: l.visible, active: l.active, tint: l.tint, label: l.label })), showLabels: t.showLabels !== false } : {}) };
  };
  const applyView = (v) => {
    panel.applyView(v);
    const t = getBoard()?.layers;
    if (t && Array.isArray(v.layers)) {
      const byName = new Map();
      for (const l of t.list) { const k = layerKey(l.name); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(l); }
      for (const s of v.layers) {
        const ls = typeof s.name === "string" ? byName.get(layerKey(s.name)) || [] : [byId(t, s.id)].filter(Boolean);
        for (const l of ls) applyLayerView(l, s);
      }
      if (typeof v.showLabels === "boolean") t.showLabels = v.showLabels;
    }
    on.view();
  };
  // The panel calls some callbacks without asking whether they exist:
  // applyView() always calls onTune, and the Audio folder's scale, bake,
  // selection and region buttons theirs. Here they are about the editor's
  // own screen and board, so they do nothing (rather than throw).
  const nothing = () => {};
  const cb = {
    onTune: nothing, onScale: nothing, onBake: nothing, onAudioSelection: nothing, onAudioRegion: nothing,
    onView: () => on.view(),
    onColours: () => on.view(),
    onAudio: (p) => on.audio(p),
    // Audio presets: as the editor's (main.js presetActions), without the
    // bake options and without writing a board.
    onSavePreset: (name) => {
      const st = store();
      if (!st) return;
      if (!name) { alert("Give the preset a name first."); return; }
      if (name in readPresets(st) && !confirm(`Replace the preset "${name}"?`)) return;
      try { refreshAudioPresets(putPreset(st, name, panel.audio, null)); } catch (e) { alert(`Could not save the preset: ${e.message}`); }
    },
    onLoadPreset: (name) => { const r = store() && readPresets(store())[name]; if (r) applyAudio(r.dials); else refreshAudioPresets(); },
    onDeletePreset: (name) => { const st = store(); if (st && confirm(`Delete the audio preset "${name}"?`)) { deletePreset(st, name); refreshAudioPresets(); } },
    onExportPreset: (name) => { const r = store() && readPresets(store())[name]; if (r) download(name, presetFile(name, r), "audio"); },
    onImportPreset: () => pickFile((f, text) => {
      let got;
      try { got = parsePresetFile(text, f.name.replace(/(\.audio)?\.json$/i, "")); } catch (e) { alert(`Could not import "${f.name}": ${e.message}`); return; }
      applyAudio(got.record.dials);
      const st = store();
      if (st && (!(got.name in readPresets(st)) || confirm(`Replace the preset "${got.name}" with the imported one?`))) {
        try { putPreset(st, got.name, got.record.dials, got.record.bake); } catch (e) { alert(`Could not keep the preset: ${e.message}`); }
      }
      refreshAudioPresets(got.name);
    }),
    // View presets: as the editor's (main.js viewPresetActions).
    onSaveViewPreset: (name) => {
      const st = store();
      if (!st) return;
      if (!name) { alert("Give the preset a name first."); return; }
      if (isBuiltinViewPreset(name)) { alert(`"${name}" is a built-in preset; save under another name.`); return; }
      if (name in readViewPresets(st) && !confirm(`Replace the view preset "${name}"?`)) return;
      try { refreshViewPresets(putViewPreset(st, name, captureView(name))); } catch (e) { alert(`Could not save the preset: ${e.message}`); }
    },
    onLoadViewPreset: (name) => { const r = allViewPresets(store())[name]; if (r) applyView(r); else refreshViewPresets(); },
    onDeleteViewPreset: (name) => {
      const st = store();
      if (isBuiltinViewPreset(name) || !st || !confirm(`Delete the view preset "${name}"?`)) return;
      deleteViewPreset(st, name);
      refreshViewPresets();
    },
    onExportViewPreset: (name) => { const r = allViewPresets(store())[name]; if (r) download(name, viewPresetFile(name, r), "view"); },
    onImportViewPreset: () => pickFile((f, text) => {
      let got;
      try { got = parseViewPresetFile(text, f.name.replace(/(\.view)?\.json$/i, "")); } catch (e) { alert(`Could not import "${f.name}": ${e.message}`); return; }
      applyView(got.record);
      if (isBuiltinViewPreset(got.name)) got.name = `${got.name} (imported)`;
      const st = store();
      if (st && (!(got.name in readViewPresets(st)) || confirm(`Replace the view preset "${got.name}" with the imported one?`))) {
        try { putViewPreset(st, got.name, got.record); } catch (e) { alert(`Could not keep the preset: ${e.message}`); }
      }
      refreshViewPresets(got.name);
    }),
  };
  panel = new Panel(host, cb);
  panel.pane.title = "Editor: view & audio";
  for (const f of panel.pane.children) if (f.title !== "View" && f.title !== "Audio") f.hidden = true;
  refreshAudioPresets();
  refreshViewPresets();
  return {
    panel,
    // A board just loaded: its own audio record, if it has one, over the
    // dials in front of the player -- the editor's loadAudioSettings().
    boardLoaded(board) { if (board?.audio?.dials) applyAudio(board.audio.dials); },
    get audio() { return { ...panel.audio }; },
    setMeter(text) { panel.setAudioMeter(text); },
  };
}

/**
 * Toolbar UI, floating context-aware property bar, and viewport controls
 * @module toolbar
 */

import {
  state, NOTE_COLORS, PEN_COLORS, CONN_COLORS,
  pushUndo, upsert, undo, redo, duplicateSelected, removeSelected,
  getSelectedIds, undoStack, redoStack,
} from './state.js';
import { requestRender } from './renderer.js';
import { broadcastThrottled, clearThrottled } from './network.js';
import { clamp, screenToWorld, toast } from './utils.js';
import { contentBounds } from './geometry.js';
import { insertImageFile } from './interaction.js';
import { bus, EVENTS } from './events.js';

const FS_MIN = 10, FS_MAX = 960, FS_LOG = Math.log(FS_MAX / FS_MIN);
const fsToSlider = fs => Math.round(100 * Math.log(Math.max(FS_MIN, fs) / FS_MIN) / FS_LOG);
const sliderToFs = v => Math.round(FS_MIN * Math.pow(FS_MAX / FS_MIN, v / 100));

function getSelectedByType(targetType) {
  const out = [];
  for (const id of getSelectedIds()) {
    const el = state.elements[id];
    if (el && el.type === targetType) out.push(el);
  }
  return out;
}

// Sliders / colour pickers: always update tool defaults even when nothing is
// selected; when one or more matching elements are selected, push one undo
// snapshot per gesture, stream throttled live updates while dragging, and
// commit on change.
function bindLiveStyleInput(el, targetType, apply) {
  if (!el) return;
  let gestureUndo = false;
  const matchingSels = () => getSelectedByType(targetType);
  const begin = () => {
    if (!gestureUndo && matchingSels().length > 0) {
      pushUndo();
      gestureUndo = true;
    }
  };
  el.addEventListener('pointerdown', begin);
  el.addEventListener('keydown', e => { if (!e.repeat) begin(); });
  el.addEventListener('input', e => {
    const sels = matchingSels();
    if (sels.length > 0) begin();
    if (apply(e, sels) && sels.length > 0) {
      for (const s of sels) broadcastThrottled(s);
      requestRender();
    }
  });
  el.addEventListener('change', e => {
    gestureUndo = false;
    const sels = matchingSels();
    if (apply(e, sels) && sels.length > 0) {
      for (const s of sels) {
        clearThrottled(s.id);
        upsert(s);
      }
    }
  });
  el.addEventListener('blur', () => { gestureUndo = false; });
}

export function initToolbar() {
  document.getElementById('tools').addEventListener('click', e => {
    const b = e.target.closest('.tool');
    if (!b || !b.dataset.tool) return;
    selectTool(b.dataset.tool);
  });

  // Note color swatches (supports single and multi-selection)
  const ns = document.getElementById('note-swatches');
  ns.innerHTML = '';
  NOTE_COLORS.forEach((c, i) => {
    const d = document.createElement('div');
    d.className = 'sw' + (i === 0 ? ' sel' : '');
    d.dataset.color = c;
    d.style.background = c;
    d.addEventListener('click', () => {
      state.noteColor = c;
      document.querySelectorAll('#note-swatches .sw').forEach(x => x.classList.remove('sel'));
      d.classList.add('sel');
      const sels = getSelectedByType('note');
      if (sels.length > 0) {
        pushUndo();
        for (const sel of sels) {
          sel.color = c;
          upsert(sel);
        }
      }
    });
    ns.appendChild(d);
  });

  // Pen color swatches & custom color picker (supports single and multi-selection)
  const ps = document.getElementById('pen-swatches');
  ps.innerHTML = '';
  PEN_COLORS.forEach((c, i) => {
    const d = document.createElement('div');
    d.className = 'sw' + (i === 1 ? ' sel' : '');
    d.dataset.color = c;
    d.style.background = c;
    d.addEventListener('click', () => {
      state.penColor = c;
      document.getElementById('pen-color').value = c.length === 7 ? c : '#e23b3b';
      document.querySelectorAll('#pen-swatches .sw').forEach(x => x.classList.remove('sel'));
      d.classList.add('sel');
      const sels = getSelectedByType('stroke');
      if (sels.length > 0) {
        pushUndo();
        for (const sel of sels) {
          sel.color = c;
          upsert(sel);
        }
      }
    });
    ps.appendChild(d);
  });

  bindLiveStyleInput(document.getElementById('pen-color'), 'stroke', (e, sels) => {
    state.penColor = e.target.value;
    document.querySelectorAll('#pen-swatches .sw').forEach(x => x.classList.remove('sel'));
    if (sels.length > 0) {
      for (const sel of sels) sel.color = state.penColor;
      return true;
    }
    return false;
  });

  bindLiveStyleInput(document.getElementById('pen-size'), 'stroke', (e, sels) => {
    state.penSize = +e.target.value;
    document.getElementById('pen-size-val').textContent = state.penSize;
    if (sels.length > 0) {
      for (const sel of sels) sel.width = state.penSize;
      return true;
    }
    return false;
  });

  // Note font size slider (log scale 10 -> 960)
  const fsSlider = document.getElementById('note-font-size');
  const fsVal = document.getElementById('note-font-size-val');
  fsSlider.value = fsToSlider(state.noteFontSize);
  fsVal.textContent = state.noteFontSize;
  bindLiveStyleInput(fsSlider, 'note', (e, sels) => {
    const size = sliderToFs(+e.target.value);
    state.noteFontSize = size;
    fsVal.textContent = size;
    if (sels.length > 0) {
      for (const sel of sels) sel.fontSize = size;
      return true;
    }
    requestRender();
    return false;
  });

  // Note background opacity slider (0-100%)
  const bgOpSlider = document.getElementById('note-bg-opacity');
  const bgOpVal = document.getElementById('note-bg-opacity-val');
  bgOpSlider.value = state.noteBgOpacity;
  bgOpVal.textContent = state.noteBgOpacity;
  bindLiveStyleInput(bgOpSlider, 'note', (e, sels) => {
    state.noteBgOpacity = +e.target.value;
    bgOpVal.textContent = state.noteBgOpacity;
    if (sels.length > 0) {
      for (const sel of sels) sel.bgOpacity = state.noteBgOpacity;
      return true;
    }
    requestRender();
    return false;
  });

  // Note text opacity slider (0-100%)
  const textOpSlider = document.getElementById('note-text-opacity');
  const textOpVal = document.getElementById('note-text-opacity-val');
  textOpSlider.value = state.noteTextOpacity;
  textOpVal.textContent = state.noteTextOpacity;
  bindLiveStyleInput(textOpSlider, 'note', (e, sels) => {
    state.noteTextOpacity = +e.target.value;
    textOpVal.textContent = state.noteTextOpacity;
    if (sels.length > 0) {
      for (const sel of sels) sel.textOpacity = state.noteTextOpacity;
      return true;
    }
    requestRender();
    return false;
  });

  // Connection color swatches (supports single and multi-selection)
  const cs = document.getElementById('conn-swatches');
  cs.innerHTML = '';
  CONN_COLORS.forEach((c, i) => {
    const d = document.createElement('div');
    d.className = 'sw' + (i === 0 ? ' sel' : '');
    d.dataset.color = c;
    d.style.background = c;
    d.addEventListener('click', () => {
      state.connColor = c;
      document.getElementById('conn-color').value = c;
      document.querySelectorAll('#conn-swatches .sw').forEach(x => x.classList.remove('sel'));
      d.classList.add('sel');
      const sels = getSelectedByType('connection');
      if (sels.length > 0) {
        pushUndo();
        for (const sel of sels) {
          sel.color = c;
          upsert(sel);
        }
      }
    });
    cs.appendChild(d);
  });
  bindLiveStyleInput(document.getElementById('conn-color'), 'connection', (e, sels) => {
    state.connColor = e.target.value;
    document.querySelectorAll('#conn-swatches .sw').forEach(x => x.classList.remove('sel'));
    if (sels.length > 0) {
      for (const sel of sels) sel.color = state.connColor;
      return true;
    }
    return false;
  });

  // Viewport zoom controls
  document.getElementById('zoom-in').addEventListener('click', () => zoomBy(1.2));
  document.getElementById('zoom-out').addEventListener('click', () => zoomBy(1 / 1.2));
  document.getElementById('zoom-reset').addEventListener('click', resetView);
  document.getElementById('fit').addEventListener('click', fitToContent);

  // Undo / Redo toolbar buttons
  const undoBtn = document.getElementById('undo-btn');
  const redoBtn = document.getElementById('redo-btn');
  if (undoBtn) undoBtn.addEventListener('click', () => undo());
  if (redoBtn) redoBtn.addEventListener('click', () => redo());

  // Duplicate button
  const dupBtn = document.getElementById('dup-btn');
  if (dupBtn) {
    dupBtn.addEventListener('click', () => duplicateSelected());
  }

  // Delete button (supports single and multi-selection)
  document.getElementById('delete-btn').addEventListener('click', () => {
    if (getSelectedIds().length > 0) {
      removeSelected();
    } else {
      toast('请先选择一个元素');
    }
  });

  // Image upload button
  const uploadBtn = document.getElementById('upload-img-btn');
  const fileInput = document.getElementById('image-upload');
  uploadBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', e => {
    const file = e.target.files[0];
    if (file) insertImageFile(file);
    fileInput.value = '';
  });

  // Collapsible shortcut help popover (hidden by default so canvas stays clean)
  const hintBox = document.getElementById('hint-box');
  const hintCloseBtn = document.getElementById('hint-close-btn');
  const helpBtn = document.getElementById('help-btn');
  if (hintBox && helpBtn) {
    helpBtn.addEventListener('click', () => {
      const open = hintBox.hidden;
      hintBox.hidden = !open;
      if (helpBtn.classList) helpBtn.classList.toggle('active', open);
    });
  }
  if (hintBox && hintCloseBtn) {
    hintCloseBtn.addEventListener('click', () => {
      hintBox.hidden = true;
      if (helpBtn && helpBtn.classList) helpBtn.classList.remove('active');
    });
  }

  bus.off(EVENTS.SELECTION_CHANGED, updateDeleteBtn);
  bus.on(EVENTS.SELECTION_CHANGED, updateDeleteBtn);
  bus.off(EVENTS.HISTORY_CHANGED, updateHistoryBtns);
  bus.on(EVENTS.HISTORY_CHANGED, updateHistoryBtns);
  updateHistoryBtns();
  updateDeleteBtn();
}

export function updateHistoryBtns() {
  const undoBtn = document.getElementById('undo-btn');
  const redoBtn = document.getElementById('redo-btn');
  if (undoBtn) undoBtn.disabled = undoStack.length === 0;
  if (redoBtn) redoBtn.disabled = redoStack.length === 0;
}

/**
 * Synchronize floating context property pill visibility with active tool
 * and currently selected elements. Hidden smoothly when nothing applies.
 */
function syncContextBar() {
  const t = state.tool;
  const selIds = getSelectedIds();
  const sels = selIds.map(id => state.elements[id]).filter(Boolean);
  const showNote = t === 'note' || sels.some(e => e.type === 'note');
  const showPen = t === 'pen' || sels.some(e => e.type === 'stroke');
  const showConn = t === 'connect' || sels.some(e => e.type === 'connection');

  const ctxNote = document.getElementById('ctx-note');
  const ctxPen = document.getElementById('ctx-pen');
  const ctxConn = document.getElementById('ctx-connect');
  if (ctxNote && ctxNote.classList) ctxNote.classList.toggle('hidden', !showNote);
  if (ctxPen && ctxPen.classList) ctxPen.classList.toggle('hidden', !showPen);
  if (ctxConn && ctxConn.classList) ctxConn.classList.toggle('hidden', !showConn);

  const selCount = document.getElementById('sel-count');
  if (selCount) {
    if (sels.length > 1) {
      selCount.textContent = `已选 ${sels.length} 项`;
      selCount.style.display = '';
    } else {
      selCount.style.display = 'none';
    }
  }

  const bar = document.getElementById('ctx-bar');
  if (bar && bar.classList) {
    bar.classList.toggle('empty', !showNote && !showPen && !showConn && sels.length === 0);
  }
}

export function selectTool(t) {
  state.tool = t;
  document.querySelectorAll('.tool[data-tool]').forEach(b => b.classList.toggle('active', b.dataset.tool === t));
  syncContextBar();
  const stage = document.getElementById('stage');
  if (stage && stage.classList) {
    stage.classList.remove('tool-select', 'tool-note', 'tool-pen', 'tool-connect', 'tool-pan');
    stage.classList.add('tool-' + t);
  }
  if (t !== 'connect') state.connectFrom = null;
  bus.emit(EVENTS.TOOL_CHANGED, t);
  requestRender();
}

export function updateDeleteBtn() {
  const delBtn = document.getElementById('delete-btn');
  const dupBtn = document.getElementById('dup-btn');
  const selIds = getSelectedIds();
  const sels = selIds.map(id => state.elements[id]).filter(Boolean);
  const el = state.selectedId ? state.elements[state.selectedId] : sels[0] || null;
  if (delBtn) delBtn.style.display = sels.length > 0 ? '' : 'none';
  if (dupBtn) dupBtn.style.display = sels.some(e => e.type !== 'connection') ? '' : 'none';

  const noteEl = (el && el.type === 'note') ? el : sels.find(e => e.type === 'note');
  const strokeEl = (el && el.type === 'stroke') ? el : sels.find(e => e.type === 'stroke');
  const connEl = (el && el.type === 'connection') ? el : sels.find(e => e.type === 'connection');

  if (noteEl) {
    const fs = noteEl.fontSize || 16;
    state.noteFontSize = fs;
    document.getElementById('note-font-size').value = fsToSlider(fs);
    document.getElementById('note-font-size-val').textContent = fs;
    const bgOp = noteEl.bgOpacity ?? 88;
    state.noteBgOpacity = bgOp;
    document.getElementById('note-bg-opacity').value = bgOp;
    document.getElementById('note-bg-opacity-val').textContent = bgOp;
    const textOp = noteEl.textOpacity ?? 72;
    state.noteTextOpacity = textOp;
    document.getElementById('note-text-opacity').value = textOp;
    document.getElementById('note-text-opacity-val').textContent = textOp;
    document.querySelectorAll('#note-swatches .sw').forEach(sw => {
      sw.classList.toggle('sel', sw.dataset.color === noteEl.color);
    });
  }
  if (strokeEl) {
    state.penColor = strokeEl.color || state.penColor;
    state.penSize = strokeEl.width || state.penSize;
    document.getElementById('pen-size').value = state.penSize;
    document.getElementById('pen-size-val').textContent = state.penSize;
    if (state.penColor.length === 7) document.getElementById('pen-color').value = state.penColor;
    document.querySelectorAll('#pen-swatches .sw').forEach(sw => {
      sw.classList.toggle('sel', sw.dataset.color === state.penColor);
    });
  }
  if (connEl) {
    state.connColor = connEl.color || state.connColor;
    if (state.connColor.length === 7) document.getElementById('conn-color').value = state.connColor;
    document.querySelectorAll('#conn-swatches .sw').forEach(sw => {
      sw.classList.toggle('sel', sw.dataset.color === state.connColor);
    });
  }

  syncContextBar();
}

export function updateZoomLabel() {
  const z = document.getElementById('zoom-reset');
  if (z) z.textContent = Math.round(state.view.scale * 100) + '%';
}

export function resetView() {
  state.view.scale = 1;
  state.view.x = state.W / 2;
  state.view.y = state.H / 2;
  updateZoomLabel();
  requestRender();
  toast('已重置视图至中心 100%');
}

export function zoomBy(f) {
  const cx = state.W / 2, cy = state.H / 2;
  const before = screenToWorld(cx, cy, state.view);
  state.view.scale = clamp(state.view.scale * f, 0.15, 6);
  state.view.x = cx - before.x * state.view.scale;
  state.view.y = cy - before.y * state.view.scale;
  updateZoomLabel();
  requestRender();
}

export function fitToContent() {
  const b = contentBounds();
  const cw = Math.max(1, b.maxX - b.minX), ch = Math.max(1, b.maxY - b.minY);
  const s = clamp(Math.min(state.W / cw, state.H / ch) * 0.85, 0.15, 2);
  state.view.scale = s;
  state.view.x = state.W / 2 - (b.minX + b.maxX) / 2 * s;
  state.view.y = state.H / 2 - (b.minY + b.maxY) / 2 * s;
  updateZoomLabel();
  requestRender();
}

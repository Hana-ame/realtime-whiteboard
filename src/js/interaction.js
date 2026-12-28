/**
 * Pointer, touch, and keyboard interaction handlers
 * @module interaction
 */

import {
  state, pushUndo, removeEl, removeSelected, upsert, bringToFront, sendToBack,
  undo, redo, undoStack, duplicateSelected,
  getSelectedIds, isSelected, setSelection, clearSelection, toggleSelection,
} from './state.js';
import { screenToWorld, uid, clamp, toast, roundCoord } from './utils.js';
import { requestRender } from './renderer.js';
import { openEditor, closeEditor, positionEditor } from './editor.js';
import { broadcastCursor, broadcastThrottled, clearThrottled } from './network.js';
import { selectTool, updateZoomLabel, updateDeleteBtn, zoomBy, fitToContent, resetView } from './toolbar.js';
import {
  NOTE_W, NOTE_H, ROTATE_OFFSET,
  elCenter, rotatePointAround, hitNote, distToSeg, distToStroke,
  noteCenter, rectEdgePoint, connEndpoints, pick,
  noteHandles, hitHandle, hitRotateHandle, handleCursor,
  contentBounds, elementsInBox, simplifyStrokePoints,
} from './geometry.js';

// Re-export geometry functions for backward compatibility (e.g. rotate.test.mjs)
export {
  NOTE_W, NOTE_H, ROTATE_OFFSET,
  elCenter, rotatePointAround, hitNote, distToSeg, distToStroke,
  noteCenter, rectEdgePoint, connEndpoints, pick,
  noteHandles, hitHandle, hitRotateHandle, contentBounds,
};

function getPos(e, canvas) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

/**
 * Check if a connection between `fromId` and `toId` already exists
 */
function hasConnectionBetween(fromId, toId) {
  for (const id in state.elements) {
    const el = state.elements[id];
    if (el && el.type === 'connection' && el.from === fromId && el.to === toId) {
      return true;
    }
  }
  return false;
}

/**
 * Create a connection between two connectable elements if valid and non-duplicate
 */
function createConnectionIfValid(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return false;
  if (hasConnectionBetween(fromId, toId)) {
    toast('已存在相同连线');
    return false;
  }
  pushUndo();
  const c = {
    id: uid(),
    type: 'connection',
    from: fromId,
    to: toId,
    color: state.connColor,
    rev: 0,
  };
  upsert(c);
  setSelection([c.id]);
  toast('已连接');
  return true;
}

/**
 * Create a note centred on a world-space point, select it and open its editor.
 * Shared by the Note tool, double-clicking blank canvas, and the blank context menu.
 */
function createNoteAt(wp) {
  pushUndo();
  const n = {
    id: uid(),
    type: 'note',
    x: Math.round(wp.x - NOTE_W / 2),
    y: Math.round(wp.y - NOTE_H / 2),
    w: NOTE_W,
    h: NOTE_H,
    text: '',
    color: state.noteColor,
    fontSize: state.noteFontSize,
    bgOpacity: state.noteBgOpacity,
    textOpacity: state.noteTextOpacity,
    rotation: 0,
    rev: 0,
  };
  upsert(n);
  setSelection([n.id]);
  if (state.tool !== 'select') selectTool('select');
  openEditor(n, { skipHistory: true });
  return n;
}

/**
 * Insert an image file onto the board, scaling static images to max 1200px
 * while preserving animated GIF byte streams intact.
 */
export function insertImageFile(file) {
  const reader = new FileReader();
  reader.onload = evt => {
    const rawDataUrl = evt.target.result;
    const img = new Image();
    img.onload = () => {
      const isGif = rawDataUrl.startsWith('data:image/gif');
      let dataUrl = rawDataUrl;
      let targetW = img.naturalWidth;
      let targetH = img.naturalHeight;

      if (!isGif) {
        const maxDim = 1200;
        if (targetW > maxDim || targetH > maxDim) {
          const ratio = Math.min(maxDim / targetW, maxDim / targetH);
          targetW = Math.round(targetW * ratio);
          targetH = Math.round(targetH * ratio);
        }
        const offCanvas = document.createElement('canvas');
        offCanvas.width = targetW;
        offCanvas.height = targetH;
        const offCtx = offCanvas.getContext('2d');
        offCtx.drawImage(img, 0, 0, targetW, targetH);
        // WebP keeps alpha but is dramatically smaller than PNG for photos/screenshots,
        // avoiding the 5 MB localStorage quota after just 2-3 pasted images.
        dataUrl = offCanvas.toDataURL('image/webp', 0.85);
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = offCanvas.toDataURL('image/png');
        }
      }

      const displayMax = 320;
      let dw = targetW, dh = targetH;
      if (dw > displayMax || dh > displayMax) {
        const dRatio = Math.min(displayMax / dw, displayMax / dh);
        dw = Math.round(dw * dRatio);
        dh = Math.round(dh * dRatio);
      }

      const center = screenToWorld(state.W / 2, state.H / 2, state.view);
      const hasMoved = state.pointerWorld.x !== 0 || state.pointerWorld.y !== 0;
      const px = hasMoved ? state.pointerWorld.x : center.x;
      const py = hasMoved ? state.pointerWorld.y : center.y;
      const posX = Math.round(px - dw / 2);
      const posY = Math.round(py - dh / 2);

      pushUndo();
      const imageEl = {
        id: uid(),
        type: 'image',
        x: posX,
        y: posY,
        w: dw,
        h: dh,
        dataUrl,
        rotation: 0,
        rev: 0,
      };
      upsert(imageEl, true);
      setSelection([imageEl.id]);
      selectTool('select');
      toast('已插入' + (isGif ? '动图' : '图片'));
    };
    img.src = rawDataUrl;
  };
  reader.readAsDataURL(file);
}

/**
 * Nudge all currently selected movable elements by (dx, dy) in world space.
 */
function nudgeSelected(dx, dy) {
  const ids = getSelectedIds();
  const movable = ids
    .map(id => state.elements[id])
    .filter(el => el && (el.type === 'note' || el.type === 'image' || el.type === 'stroke'));
  if (!movable.length) return;
  pushUndo();
  for (const el of movable) {
    if (el.type === 'note' || el.type === 'image') {
      el.x = Math.round((el.x || 0) + dx);
      el.y = Math.round((el.y || 0) + dy);
    } else if (el.type === 'stroke' && Array.isArray(el.points)) {
      el.points = el.points.map(p => ({ x: roundCoord(p.x + dx), y: roundCoord(p.y + dy) }));
    }
    upsert(el, true);
  }
}

export function initInteraction() {
  const canvas = document.getElementById('board');
  const stage = document.getElementById('stage');
  const mm = document.getElementById('mm');

  const ctxMenu = document.getElementById('ctx-menu');
  let ctxWorld = { x: 0, y: 0 };
  const hideCtxMenu = () => {
    if (ctxMenu) ctxMenu.hidden = true;
  };

  function setMenuVisible(selector, visible) {
    if (!ctxMenu || !ctxMenu.querySelectorAll) return;
    ctxMenu.querySelectorAll(selector).forEach(el => {
      el.hidden = !visible;
    });
  }

  function updateHoverAndCursor(sp, wp) {
    if (state.drag) return;
    const prevHover = state.hoverId;
    let nextHover = null;
    let cursor = '';

    if (state.tool === 'pan' || state.spaceDown) {
      cursor = 'grab';
    } else if (state.tool === 'select') {
      const sel = state.selectedId && state.elements[state.selectedId];
      if (sel && (sel.type === 'note' || sel.type === 'image')) {
        if (hitRotateHandle(sel, sp)) {
          cursor = 'grab';
        } else {
          const hk = hitHandle(sel, sp);
          if (hk) cursor = handleCursor(hk, sel.rotation || 0);
        }
      }
      if (!cursor) {
        const hit = pick(wp);
        if (hit) {
          nextHover = hit.id;
          cursor = 'move';
        }
      }
    } else if (state.tool === 'connect') {
      const hit = pick(wp);
      if (hit && (hit.type === 'note' || hit.type === 'image')) {
        nextHover = hit.id;
        cursor = 'pointer';
      }
    }

    if (canvas && canvas.style) canvas.style.cursor = cursor;
    state.hoverId = nextHover;
    if (prevHover !== nextHover) requestRender();
  }

  canvas.addEventListener('pointerdown', e => {
    if (state.editingId != null) closeEditor(true);
    if (e.button === 2) return;
    hideCtxMenu();
    if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId);
    const sp = getPos(e, canvas);
    const wp = screenToWorld(sp.x, sp.y, state.view);
    state.pointerWorld = wp;
    const panMode = state.tool === 'pan' || state.spaceDown || e.button === 1;

    if (panMode) {
      state.drag = { mode: 'pan', sx: sp.x, sy: sp.y, vx: state.view.x, vy: state.view.y, pointerId: e.pointerId };
      stage.classList.add('panning');
      return;
    }

    // 1. Rotation handle check on single selected note/image
    if (state.selectedId && state.elements[state.selectedId]) {
      const sel = state.elements[state.selectedId];
      if ((sel.type === 'note' || sel.type === 'image') && hitRotateHandle(sel, sp)) {
        const c = elCenter(sel);
        pushUndo();
        state.drag = {
          mode: 'rotate',
          id: sel.id,
          center: c,
          startAngle: Math.atan2(wp.y - c.y, wp.x - c.x),
          origRotation: sel.rotation || 0,
          moved: false,
          pointerId: e.pointerId,
        };
        if (canvas.style) canvas.style.cursor = 'grabbing';
        requestRender();
        return;
      }
    }

    // 2. Resize handle check on single selected note/image
    if (state.selectedId && state.elements[state.selectedId]) {
      const sel = state.elements[state.selectedId];
      if (sel.type === 'note' || sel.type === 'image') {
        const hk = hitHandle(sel, sp);
        if (hk) {
          pushUndo();
          state.drag = {
            mode: 'resize',
            id: sel.id,
            hk,
            origX: sel.x,
            origY: sel.y,
            origW: sel.w,
            origH: sel.h,
            rotation: sel.rotation || 0,
            startWp: { x: wp.x, y: wp.y },
            moved: false,
            pointerId: e.pointerId,
          };
          requestRender();
          return;
        }
      }
    }

    // 3. Tool-specific creation / interaction modes
    if (state.tool === 'pen') {
      pushUndo();
      const s = {
        id: uid(),
        type: 'stroke',
        points: [{ x: roundCoord(wp.x), y: roundCoord(wp.y) }],
        color: state.penColor,
        width: state.penSize,
        rev: 0,
      };
      state.elements[s.id] = s;
      state.drag = { mode: 'draw', id: s.id, pointerId: e.pointerId };
      upsert(s, true);
      return;
    }

    if (state.tool === 'connect') {
      const hit = pick(wp);
      const isConnectable = hit && (hit.type === 'note' || hit.type === 'image');
      if (state.connectFrom && isConnectable && hit.id !== state.connectFrom) {
        createConnectionIfValid(state.connectFrom, hit.id);
        state.connectFrom = null;
        state.drag = null;
        requestRender();
        return;
      }
      if (isConnectable) {
        state.connectFrom = hit.id;
        state.drag = { mode: 'connect', fromId: hit.id, moved: false, pointerId: e.pointerId };
        toast('已选起点，点击或拖到另一个便签/图片完成连线');
      } else {
        state.connectFrom = null;
      }
      requestRender();
      return;
    }

    if (state.tool === 'note') {
      const hit = pick(wp);
      if (hit && hit.type === 'note') {
        setSelection([hit.id]);
        bringToFront(hit.id);
        selectTool('select');
        pushUndo();
        state.drag = { mode: 'move', id: hit.id, dx: wp.x - hit.x, dy: wp.y - hit.y, moved: false, pointerId: e.pointerId };
        requestRender();
      } else {
        createNoteAt(wp);
      }
      return;
    }

    // 4. Select mode: marquee box on blank canvas, Shift+Click multi-select, or move
    const hit = pick(wp);
    if (!hit) {
      const baseSelection = e.shiftKey ? getSelectedIds() : [];
      if (!e.shiftKey) clearSelection();
      state.marquee = null;
      state.drag = {
        mode: 'marquee',
        sx: wp.x,
        sy: wp.y,
        spX: sp.x,
        spY: sp.y,
        baseSelection,
        moved: false,
        pointerId: e.pointerId,
      };
      requestRender();
      return;
    }

    if (e.shiftKey) {
      toggleSelection(hit.id);
      return;
    }

    if (!isSelected(hit.id)) {
      setSelection([hit.id]);
      bringToFront(hit.id);
    }

    const selIds = getSelectedIds();
    if (selIds.length > 1) {
      const items = [];
      for (const id of selIds) {
        const el = state.elements[id];
        if (!el) continue;
        if (el.type === 'note' || el.type === 'image') {
          items.push({ id, type: el.type, origX: el.x, origY: el.y });
        } else if (el.type === 'stroke' && Array.isArray(el.points)) {
          items.push({ id, type: 'stroke', origPoints: el.points.map(p => ({ x: p.x, y: p.y })) });
        }
      }
      if (items.length) {
        pushUndo();
        state.drag = {
          mode: 'move-multi',
          sx: wp.x,
          sy: wp.y,
          items,
          moved: false,
          pointerId: e.pointerId,
        };
      }
      requestRender();
      return;
    }

    if (hit.type === 'note' || hit.type === 'image') {
      pushUndo();
      state.drag = { mode: 'move', id: hit.id, dx: wp.x - hit.x, dy: wp.y - hit.y, moved: false, pointerId: e.pointerId };
    } else if (hit.type === 'stroke') {
      pushUndo();
      state.drag = {
        mode: 'move-el',
        id: hit.id,
        sx: wp.x,
        sy: wp.y,
        orig: hit.points.map(p => ({ x: p.x, y: p.y })),
        moved: false,
        pointerId: e.pointerId,
      };
    }
    requestRender();
  });

  canvas.addEventListener('pointermove', e => {
    const sp = getPos(e, canvas);
    const wp = screenToWorld(sp.x, sp.y, state.view);
    state.pointerWorld = wp;
    broadcastCursor(wp);

    if (!state.drag) {
      updateHoverAndCursor(sp, wp);
      if (state.tool === 'connect' && state.connectFrom) requestRender();
      return;
    }
    if (state.drag.pointerId !== e.pointerId) return;

    if (state.drag.mode === 'pan') {
      state.view.x = state.drag.vx + (sp.x - state.drag.sx);
      state.view.y = state.drag.vy + (sp.y - state.drag.sy);
      if (state.editingId != null) {
        const n = state.elements[state.editingId];
        if (n) positionEditor(n);
      }
      requestRender();
      return;
    }

    if (state.drag.mode === 'marquee') {
      if (!state.drag.moved && Math.hypot(sp.x - state.drag.spX, sp.y - state.drag.spY) < 4) {
        return;
      }
      state.drag.moved = true;
      state.marquee = { x0: state.drag.sx, y0: state.drag.sy, x1: wp.x, y1: wp.y };
      const inBox = elementsInBox(state.marquee);
      const merged = new Set([...state.drag.baseSelection, ...inBox]);
      setSelection(merged);
      return;
    }

    if (state.drag.mode === 'move-multi') {
      const dx = wp.x - state.drag.sx;
      const dy = wp.y - state.drag.sy;
      for (const item of state.drag.items) {
        const el = state.elements[item.id];
        if (!el) continue;
        if (item.type === 'note' || item.type === 'image') {
          el.x = Math.round(item.origX + dx);
          el.y = Math.round(item.origY + dy);
        } else if (item.type === 'stroke') {
          el.points = item.origPoints.map(p => ({ x: roundCoord(p.x + dx), y: roundCoord(p.y + dy) }));
        }
        broadcastThrottled(el);
      }
      state.drag.moved = true;
      requestRender();
      return;
    }

    if (state.drag.mode === 'move') {
      const n = state.elements[state.drag.id];
      if (!n) return;
      n.x = Math.round(wp.x - state.drag.dx);
      n.y = Math.round(wp.y - state.drag.dy);
      state.drag.moved = true;
      state.elements[n.id] = n;
      broadcastThrottled(n);
      requestRender();
      return;
    }

    if (state.drag.mode === 'move-el') {
      const el = state.elements[state.drag.id];
      if (!el) return;
      if (el.type === 'stroke') {
        const dx = wp.x - state.drag.sx, dy = wp.y - state.drag.sy;
        el.points = state.drag.orig.map(p => ({ x: roundCoord(p.x + dx), y: roundCoord(p.y + dy) }));
        state.drag.moved = true;
        broadcastThrottled(el);
        requestRender();
      }
      return;
    }

    if (state.drag.mode === 'rotate') {
      const n = state.elements[state.drag.id];
      if (!n) return;
      const { center, startAngle, origRotation } = state.drag;
      const ang = Math.atan2(wp.y - center.y, wp.x - center.x);
      let rot = origRotation + (ang - startAngle);
      if (e.shiftKey) {
        const step = Math.PI / 12;
        rot = Math.round(rot / step) * step;
      }
      n.rotation = rot;
      state.drag.moved = true;
      state.drag.angle = rot;
      state.elements[n.id] = n;
      broadcastThrottled(n);
      requestRender();
      return;
    }

    if (state.drag.mode === 'resize') {
      const n = state.elements[state.drag.id];
      if (!n) return;
      const { hk, origX, origY, origW, origH, rotation } = state.drag;
      const sx = hk.includes('e') ? 1 : (hk.includes('w') ? -1 : 0);
      const sy = hk.includes('s') ? 1 : (hk.includes('n') ? -1 : 0);
      const c0 = { x: origX + origW / 2, y: origY + origH / 2 };

      const q = rotatePointAround(wp.x, wp.y, c0.x, c0.y, -rotation);
      const ax = sx === 1 ? origX : (sx === -1 ? origX + origW : c0.x);
      const ay = sy === 1 ? origY : (sy === -1 ? origY + origH : c0.y);

      const nw_min = 40;

      let nw, nh;
      if (sx !== 0 && sy !== 0) {
        const dx = sx * origW, dy = sy * origH;
        const vx = q.x - ax, vy = q.y - ay;
        let t = (vx * dx + vy * dy) / (dx * dx + dy * dy);
        const minT = Math.max(nw_min / origW, nw_min / origH);
        t = Math.max(minT, t);
        nw = origW * t;
        nh = origH * t;
      } else {
        nw = sx !== 0 ? Math.max(nw_min, sx * (q.x - ax)) : origW;
        nh = sy !== 0 ? Math.max(nw_min, sy * (q.y - ay)) : origH;
      }

      const aw = rotatePointAround(ax, ay, c0.x, c0.y, rotation);
      const ox = -sx * nw / 2, oy = -sy * nh / 2;
      const roff = rotatePointAround(ox, oy, 0, 0, rotation);
      const nx = aw.x - roff.x - nw / 2;
      const ny = aw.y - roff.y - nh / 2;

      n.x = Math.round(nx);
      n.y = Math.round(ny);
      n.w = Math.round(nw);
      n.h = Math.round(nh);
      state.drag.moved = true;
      state.elements[n.id] = n;
      broadcastThrottled(n);
      requestRender();
      return;
    }

    if (state.drag.mode === 'draw') {
      const s = state.elements[state.drag.id];
      if (!s) return;
      const last = s.points[s.points.length - 1];
      const minStep = 1.2 / state.view.scale;
      if (!last || Math.hypot(wp.x - last.x, wp.y - last.y) >= minStep) {
        s.points.push({ x: roundCoord(wp.x), y: roundCoord(wp.y) });
        broadcastThrottled(s);
        requestRender();
      }
      return;
    }

    if (state.drag.mode === 'connect') {
      state.drag.moved = true;
      const hit = pick(wp);
      state.hoverId = (hit && (hit.type === 'note' || hit.type === 'image') && hit.id !== state.connectFrom) ? hit.id : null;
      requestRender();
      return;
    }
  });

  canvas.addEventListener('pointerup', e => {
    if (!state.drag) return;
    if (state.drag.pointerId !== e.pointerId) return;
    const mode = state.drag.mode;
    const dragId = state.drag.id;
    const moved = state.drag.moved;

    if (dragId) {
      clearThrottled(dragId);
    }

    if (mode === 'marquee') {
      state.marquee = null;
    } else if (mode === 'move-multi') {
      const items = state.drag.items || [];
      for (const item of items) clearThrottled(item.id);
      if (moved) {
        for (const item of items) {
          const el = state.elements[item.id];
          if (el) upsert(el);
        }
      } else if (undoStack.length) {
        undoStack.pop();
      }
    } else if (mode === 'draw') {
      const s = state.elements[dragId];
      if (s) {
        if (s.points.length > 3) {
          s.points = simplifyStrokePoints(s.points, 0.6 / state.view.scale);
        }
        upsert(s);
      }
    } else if (mode === 'move' || mode === 'move-el' || mode === 'resize' || mode === 'rotate') {
      const el = state.elements[dragId];
      if (el && moved) {
        upsert(el);
      } else if (!moved && undoStack.length) {
        undoStack.pop();
      }
    } else if (mode === 'connect') {
      const sp = getPos(e, canvas);
      const wp = screenToWorld(sp.x, sp.y, state.view);
      const hit = pick(wp);
      if (state.connectFrom && hit && (hit.type === 'note' || hit.type === 'image')) {
        if (hit.id !== state.connectFrom) {
          createConnectionIfValid(state.connectFrom, hit.id);
          state.connectFrom = null;
        }
      } else {
        state.connectFrom = null;
      }
    }
    state.drag = null;
    stage.classList.remove('panning');
    if (canvas.style) canvas.style.cursor = '';
    requestRender();
  });

  canvas.addEventListener('pointercancel', () => {
    if (state.drag) {
      if (state.drag.mode === 'marquee') {
        state.marquee = null;
      } else if (state.drag.mode === 'move-multi') {
        for (const item of state.drag.items || []) {
          clearThrottled(item.id);
          if (state.drag.moved && state.elements[item.id]) upsert(state.elements[item.id]);
        }
      } else if (state.drag.id) {
        if (state.drag.moved && state.elements[state.drag.id]) {
          upsert(state.elements[state.drag.id]);
        }
        clearThrottled(state.drag.id);
      }
      state.drag = null;
      stage.classList.remove('panning');
      if (canvas.style) canvas.style.cursor = '';
      requestRender();
    }
  });

  canvas.addEventListener('dblclick', e => {
    const sp = getPos(e, canvas);
    const wp = screenToWorld(sp.x, sp.y, state.view);
    const hit = pick(wp);
    if (hit && hit.type === 'note') {
      setSelection([hit.id]);
      bringToFront(hit.id);
      openEditor(hit);
    } else if (!hit && state.tool === 'select') {
      createNoteAt(wp);
    }
  });

  // Right-click opens a contextual menu for both elements and blank canvas.
  canvas.addEventListener('contextmenu', e => {
    e.preventDefault();
    hideCtxMenu();
    if (state.editingId != null) return;
    const sp = getPos(e, canvas);
    const wp = screenToWorld(sp.x, sp.y, state.view);
    ctxWorld = wp;
    const hit = pick(wp);

    if (hit) {
      if (!isSelected(hit.id)) {
        setSelection([hit.id]);
      }
      const selIds = getSelectedIds();
      const single = selIds.length === 1 ? state.elements[selIds[0]] : null;
      setMenuVisible('[data-scope="blank"]', false);
      setMenuVisible('[data-scope="el"]', true);
      setMenuVisible('[data-action="edit"]', Boolean(single && single.type === 'note'));
      setMenuVisible('[data-action="duplicate"]', selIds.some(id => state.elements[id]?.type !== 'connection'));
      setMenuVisible('[data-action="reset-rot"]', Boolean(single && (single.type === 'note' || single.type === 'image') && single.rotation));
    } else {
      setMenuVisible('[data-scope="el"]', false);
      setMenuVisible('[data-scope="blank"]', true);
    }

    if (!ctxMenu) return;
    ctxMenu.hidden = false;
    const r = ctxMenu.getBoundingClientRect();
    const menuW = r.width || 156, menuH = r.height || 140;
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8));
    ctxMenu.style.left = x + 'px';
    ctxMenu.style.top = y + 'px';
  });

  if (ctxMenu) {
    ctxMenu.addEventListener('click', e => {
      const btn = e.target && e.target.closest ? e.target.closest('button[data-action]') : null;
      if (!btn) return;
      const action = btn.dataset.action;
      hideCtxMenu();

      if (action === 'new-note') {
        createNoteAt(ctxWorld);
        return;
      }
      if (action === 'select-all') {
        setSelection(Object.keys(state.elements));
        return;
      }
      if (action === 'fit') {
        fitToContent();
        return;
      }
      if (action === 'zoom-reset') {
        resetView();
        return;
      }

      const selIds = getSelectedIds();
      if (!selIds.length) return;
      if (action === 'edit' && selIds.length === 1) {
        const el = state.elements[selIds[0]];
        if (el && el.type === 'note') openEditor(el);
      } else if (action === 'duplicate') {
        duplicateSelected();
      } else if (action === 'front') {
        pushUndo();
        for (const id of selIds) bringToFront(id);
        toast('已置于顶层');
      } else if (action === 'back') {
        pushUndo();
        for (const id of selIds) sendToBack(id);
        toast('已置于底层');
      } else if (action === 'reset-rot' && selIds.length === 1) {
        const el = state.elements[selIds[0]];
        if (el && (el.type === 'note' || el.type === 'image')) {
          pushUndo();
          el.rotation = 0;
          upsert(el);
          toast('旋转已复位');
        }
      } else if (action === 'delete') {
        removeSelected();
      }
    });
    window.addEventListener('pointerdown', e => {
      if (ctxMenu.hidden) return;
      if (ctxMenu.contains && ctxMenu.contains(e.target)) return;
      hideCtxMenu();
    }, true);
    window.addEventListener('blur', hideCtxMenu);
    window.addEventListener('resize', hideCtxMenu);
  }

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    hideCtxMenu();
    const sp = getPos(e, canvas);
    const unit = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? state.H : 1);
    const dx = (e.deltaX || 0) * unit;
    const dy = (e.deltaY || 0) * unit;

    if (e.ctrlKey || e.metaKey) {
      const before = screenToWorld(sp.x, sp.y, state.view);
      const zoomFactor = Math.exp(-dy * 0.0025);
      const newScale = clamp(state.view.scale * zoomFactor, 0.15, 6);
      state.view.scale = newScale;
      state.view.x = sp.x - before.x * newScale;
      state.view.y = sp.y - before.y * newScale;
      updateZoomLabel();
    } else {
      let panX = dx, panY = dy;
      if (e.shiftKey && dx === 0) {
        panX = dy;
        panY = 0;
      }
      state.view.x -= panX;
      state.view.y -= panY;
    }
    if (state.editingId != null) {
      const n = state.elements[state.editingId];
      if (n) positionEditor(n);
    }
    requestRender();
  }, { passive: false });

  mm.addEventListener('pointerdown', e => {
    const m = mm._map;
    if (!m) return;
    const r = mm.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const wx = m.b.minX + (mx - m.ox) / m.sc;
    const wy = m.b.minY + (my - m.oy) / m.sc;
    state.view.x = state.W / 2 - wx * state.view.scale;
    state.view.y = state.H / 2 - wy * state.view.scale;
    requestRender();
  });

  window.addEventListener('keydown', e => {
    if (state.editingId != null) return;
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    if (e.code === 'Space') {
      state.spaceDown = true;
      stage.classList.add('space-pan');
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      if (ctxMenu && !ctxMenu.hidden) {
        hideCtxMenu();
        return;
      }
      state.connectFrom = null;
      if (getSelectedIds().length > 0) {
        clearSelection();
      } else if (state.tool !== 'select') {
        selectTool('select');
      }
      requestRender();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      const allIds = Object.keys(state.elements);
      if (allIds.length) {
        setSelection(allIds);
        toast(`已全选 ${allIds.length} 个元素`);
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.shiftKey ? redo() : undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
      if (getSelectedIds().length > 0) {
        e.preventDefault();
        duplicateSelected();
      }
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (getSelectedIds().length > 0) {
        e.preventDefault();
        removeSelected();
      }
      return;
    }
    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
      const selIds = getSelectedIds();
      if (selIds.length === 1) {
        const el = state.elements[selIds[0]];
        if (el && el.type === 'note') {
          e.preventDefault();
          openEditor(el);
          return;
        }
      }
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (getSelectedIds().length > 0) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : (e.key === 'ArrowRight' ? step : 0);
        const dy = e.key === 'ArrowUp' ? -step : (e.key === 'ArrowDown' ? step : 0);
        nudgeSelected(dx, dy);
        return;
      }
    }
    if (!e.ctrlKey && !e.metaKey && (e.key === ']' || e.key === '[')) {
      const selIds = getSelectedIds();
      if (selIds.length > 0) {
        e.preventDefault();
        pushUndo();
        for (const id of selIds) {
          if (e.key === ']') bringToFront(id);
          else sendToBack(id);
        }
        toast(e.key === ']' ? '已置于顶层' : '已置于底层');
        return;
      }
    }
    if (e.shiftKey && e.code === 'Digit1' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      fitToContent();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key === '0') {
      e.preventDefault(); resetView(); return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey) {
      if (e.key === '=' || e.key === '+') { e.preventDefault(); zoomBy(1.2); return; }
      if (e.key === '-') { e.preventDefault(); zoomBy(1 / 1.2); return; }
      if (e.key === '0') { e.preventDefault(); resetView(); return; }
    }
    if (e.shiftKey && state.selectedId && state.elements[state.selectedId]) {
      const el = state.elements[state.selectedId];
      if (el.type === 'note' || el.type === 'image') {
        const step = Math.PI / 12;
        if (e.code === 'KeyR') {
          e.preventDefault();
          pushUndo();
          el.rotation = Math.round(((el.rotation || 0) + step) / step) * step;
          upsert(el);
          toast('旋转 ' + Math.round(el.rotation * 180 / Math.PI) + '°');
          return;
        }
        if (e.code === 'Digit0') {
          e.preventDefault();
          pushUndo();
          el.rotation = 0;
          upsert(el);
          toast('旋转已复位');
          return;
        }
      }
    }

    const map = { v: 'select', n: 'note', p: 'pen', l: 'connect', h: 'pan' };
    const k = e.key.toLowerCase();
    if (map[k] && !e.ctrlKey && !e.metaKey) {
      selectTool(map[k]);
    }
  });

  window.addEventListener('keyup', e => {
    if (e.code === 'Space') {
      state.spaceDown = false;
      stage.classList.remove('space-pan');
      if (canvas.style) canvas.style.cursor = '';
    }
  });

  window.addEventListener('paste', e => {
    if (state.editingId != null) return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.indexOf('image') !== -1) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) insertImageFile(file);
        break;
      }
    }
  });

  // Pinch-to-zoom & two-finger pan (mobile)
  let pinchState = null;
  const getTouchDist = touches => {
    const dx = touches[0].clientX - touches[1].clientX;
    const dy = touches[0].clientY - touches[1].clientY;
    return Math.hypot(dx, dy);
  };
  const getTouchCenter = (touches, rect) => ({
    x: (touches[0].clientX + touches[1].clientX) / 2 - rect.left,
    y: (touches[0].clientY + touches[1].clientY) / 2 - rect.top,
  });

  canvas.addEventListener('touchstart', e => {
    if (e.touches.length !== 2) return;
    if (state.drag) {
      if (state.drag.id) clearThrottled(state.drag.id);
      state.drag = null;
      state.marquee = null;
      stage.classList.remove('panning');
    }
    const rect = canvas.getBoundingClientRect();
    const c = getTouchCenter(e.touches, rect);
    pinchState = {
      dist: getTouchDist(e.touches),
      scale: state.view.scale,
      cx: c.x,
      cy: c.y,
      vx: state.view.x,
      vy: state.view.y,
    };
    e.preventDefault();
  }, { passive: false });

  canvas.addEventListener('touchmove', e => {
    if (e.touches.length !== 2 || !pinchState) return;
    const rect = canvas.getBoundingClientRect();
    const c = getTouchCenter(e.touches, rect);
    const dist = getTouchDist(e.touches);
    const newScale = clamp(pinchState.scale * (dist / pinchState.dist), 0.15, 6);
    const anchor = screenToWorld(pinchState.cx, pinchState.cy, {
      x: pinchState.vx,
      y: pinchState.vy,
      scale: pinchState.scale,
    });
    state.view.scale = newScale;
    state.view.x = pinchState.cx - anchor.x * newScale + (c.x - pinchState.cx);
    state.view.y = pinchState.cy - anchor.y * newScale + (c.y - pinchState.cy);
    updateZoomLabel();
    if (state.editingId != null) {
      const n = state.elements[state.editingId];
      if (n) positionEditor(n);
    }
    requestRender();
    e.preventDefault();
  }, { passive: false });

  canvas.addEventListener('touchend', e => {
    if (e.touches.length < 2) pinchState = null;
  });
}

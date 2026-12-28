/**
 * State management, undo/redo history, multi-selection, and persistence for the whiteboard
 * @module state
 */

import { hslColor, deepCopy, toast, uid } from './utils.js';
import { bus, EVENTS } from './events.js';
import { computeStateDiff } from './crdt.js';

export const NOTE_COLORS = ['#FFE08A', '#FFB3BA', '#BAFFC9', '#BAE1FF', '#E0BBE4', '#FFD8A8'];
export const PEN_COLORS  = ['#1c1f2b', '#e23b3b', '#1f8a4c', '#2b6fe2', '#f59e0b', '#8b3bd6'];
export const CONN_COLORS = ['#9aa0b4', '#e23b3b', '#1f8a4c', '#2b6fe2', '#f59e0b', '#8b3bd6', '#1c1f2b'];

export const state = {
  view: { x: 0, y: 0, scale: 1 },
  elements: {},
  selectedId: null,
  selectedIds: new Set(),
  hoverId: null,
  marquee: null,
  tool: 'select',
  noteColor: NOTE_COLORS[0],
  penColor: PEN_COLORS[1],
  penSize: 4,
  noteFontSize: 16,
  noteBgOpacity: 88,
  noteTextOpacity: 72,
  connColor: CONN_COLORS[0],
  drag: null,
  spaceDown: false,
  connectFrom: null,
  pointerWorld: { x: 0, y: 0 },
  editingId: null,
  W: 0,
  H: 0,
  // Structural mutation counter used to invalidate sortedIds & contentBounds caches
  __mut: 0,
  // Persistence gate. Every UUID board is a local board now, so the app keeps this true;
  // the primitive remains for tests/defensive callers.
  persistable: true,
};

export const undoStack = [];
export const redoStack = [];
export const MAX_HISTORY = 60;

export const peerId = Math.random().toString(36).slice(2, 9);
export const peerName = '用户' + peerId.slice(0, 3).toUpperCase();
export const peerColor = hslColor(peerId);
export const peers = {};

// Versioned tombstones (id -> deleted rev, at least 1) prevent stale snapshots
// from resurrecting deleted elements, while still allowing an explicit upsert
// with a higher rev (e.g. undo after delete) to restore them. Mirrors room-go/store.go.
export const tombstones = new Map();

/**
 * Record a deletion tombstone, keeping the highest known revision.
 * @param {string} id
 * @param {number} [rev]
 * @returns {number} the tombstone revision stored
 */
export function recordTombstone(id, rev = 0) {
  if (!id) return 0;
  const r = Math.max(
    1,
    Number(rev) || 0,
    Number(state.elements[id]?.rev) || 0,
    tombstones.get(id) || 0
  );
  tombstones.set(id, r);
  return r;
}

/**
 * Clear undo/redo history and tombstones (used when switching rooms).
 */
export function clearHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
  tombstones.clear();
  notifyHistory();
}

// Room-scoped localStorage persistence key
export let persistKey = 'wb-elements-v2:default';
export function setPersistKey(k) {
  persistKey = k;
}
export function getRoomKey() {
  return persistKey.replace(/^wb-elements-v2:/, '');
}

// Local PeerJS ID assigned by signaling server
export let selfPeerId = null;
export function setSelfPeerId(id) {
  selfPeerId = id;
}

// Legacy dependency injection callbacks (kept alongside EventBus for backward compatibility)
let _broadcastFn = null;
let _requestRenderFn = null;
let _clearImageCacheFn = null;
let _updateDeleteBtnFn = null;

export function setDeps(broadcastFn, requestRenderFn, clearImageCacheFn, updateDeleteBtnFn) {
  _broadcastFn = broadcastFn;
  _requestRenderFn = requestRenderFn;
  _clearImageCacheFn = clearImageCacheFn;
  _updateDeleteBtnFn = updateDeleteBtnFn;
}

function notifyRender() {
  if (_requestRenderFn) _requestRenderFn();
  bus.emit(EVENTS.RENDER_REQUEST);
}

function notifySelection() {
  if (_updateDeleteBtnFn) _updateDeleteBtnFn();
  bus.emit(EVENTS.SELECTION_CHANGED, state.selectedId);
}

function notifyBroadcast(msg) {
  if (_broadcastFn) _broadcastFn(msg);
  bus.emit(EVENTS.NET_BROADCAST, msg);
}

function notifyClearImageCache(id) {
  if (_clearImageCacheFn) _clearImageCacheFn(id);
  bus.emit(EVENTS.IMAGE_CACHE_CLEAR, id);
}

function notifyHistory() {
  bus.emit(EVENTS.HISTORY_CHANGED, {
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
  });
}

/**
 * Return all currently selected element IDs that still exist in state.elements.
 * Stays backward-compatible with callers/tests that mutate `state.selectedId` directly.
 * @returns {string[]}
 */
export function getSelectedIds() {
  if (state.selectedIds && state.selectedIds.size > 0) {
    const valid = [];
    for (const id of state.selectedIds) {
      if (state.elements[id]) valid.push(id);
    }
    if (valid.length > 0) return valid;
  }
  if (state.selectedId && state.elements[state.selectedId]) {
    return [state.selectedId];
  }
  return [];
}

/**
 * Check whether an element ID is currently selected.
 * @param {string} id
 * @returns {boolean}
 */
export function isSelected(id) {
  if (!id || !state.elements[id]) return false;
  if (state.selectedIds && state.selectedIds.size > 0) {
    return state.selectedIds.has(id);
  }
  return state.selectedId === id;
}

/**
 * Set the active selection (0, 1, or many element IDs) and sync `state.selectedId`.
 * @param {Iterable<string>} ids
 */
export function setSelection(ids) {
  const next = new Set();
  if (ids) {
    for (const id of ids) {
      if (id && state.elements[id]) next.add(id);
    }
  }
  state.selectedIds = next;
  state.selectedId = next.size === 1 ? next.values().next().value : null;
  notifySelection();
  notifyRender();
}

/**
 * Clear all selections.
 */
export function clearSelection() {
  setSelection([]);
}

/**
 * Toggle an element ID in/out of the current selection (Shift+Click).
 * @param {string} id
 */
export function toggleSelection(id) {
  if (!id || !state.elements[id]) return;
  const current = new Set(getSelectedIds());
  if (current.has(id)) current.delete(id);
  else current.add(id);
  setSelection(current);
}

/**
 * Reset whiteboard state cleanly (useful for room transitions and tests)
 * @param {boolean} [clearHistoryFlag=true]
 */
export function resetState(clearHistoryFlag = true) {
  state.elements = {};
  state.selectedId = null;
  state.selectedIds = new Set();
  state.hoverId = null;
  state.marquee = null;
  state.editingId = null;
  state.drag = null;
  state.connectFrom = null;
  state.__mut++;
  if (clearHistoryFlag) {
    undoStack.length = 0;
    redoStack.length = 0;
    tombstones.clear();
  }
  notifyHistory();
  notifySelection();
  notifyRender();
}

/**
 * Persist elements to localStorage (only when in user's own room)
 */
export function persist() {
  if (!state.persistable) return;
  try {
    localStorage.setItem(persistKey, JSON.stringify(state.elements));
  } catch (e) {
    if (e && (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 1014)) {
      toast('本地存储空间不足，当前更改未能保存');
    }
  }
}

/**
 * Push current state snapshot onto undo stack
 */
export function pushUndo() {
  undoStack.push(deepCopy(state.elements));
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack.length = 0;
  notifyHistory();
}

/**
 * Broadcast incremental element changes produced by undo/redo to connected peers
 * @param {Record<string, Object>} before
 * @param {Record<string, Object>} restored
 */
function broadcastHistoryDelta(before, restored) {
  if (!_broadcastFn && !bus._listeners.has(EVENTS.NET_BROADCAST)) return;
  const { upserts, deletes } = computeStateDiff(before, restored, selfPeerId || '');
  for (const id of deletes) {
    const rev = recordTombstone(id, before[id]?.rev || 0);
    notifyBroadcast({ t: 'delete', id, rev });
  }
  for (const el of upserts) {
    notifyBroadcast({ t: 'upsert', el });
  }
}

/**
 * Undo last action and synchronize incremental delta
 */
export function undo() {
  if (!undoStack.length) return;
  redoStack.push(deepCopy(state.elements));
  const before = state.elements;
  const restored = undoStack.pop();

  for (const id in restored) {
    const delRev = tombstones.get(id) || 0;
    if (delRev > 0 && (restored[id].rev || 0) <= delRev) restored[id].rev = delRev;
    tombstones.delete(id);
  }
  for (const id in before) {
    if (!Object.prototype.hasOwnProperty.call(restored, id)) {
      recordTombstone(id, before[id]?.rev || 0);
      if (before[id]?.type === 'image') notifyClearImageCache(id);
    }
  }

  state.elements = restored;
  state.selectedId = null;
  state.selectedIds = new Set();
  state.__mut++;
  broadcastHistoryDelta(before, restored);
  persist();
  notifyHistory();
  notifySelection();
  notifyRender();
  toast('已撤销');
}

/**
 * Redo last undone action and synchronize incremental delta
 */
export function redo() {
  if (!redoStack.length) return;
  undoStack.push(deepCopy(state.elements));
  const before = state.elements;
  const restored = redoStack.pop();

  for (const id in restored) {
    const delRev = tombstones.get(id) || 0;
    if (delRev > 0 && (restored[id].rev || 0) <= delRev) restored[id].rev = delRev;
    tombstones.delete(id);
  }
  for (const id in before) {
    if (!Object.prototype.hasOwnProperty.call(restored, id)) {
      recordTombstone(id, before[id]?.rev || 0);
      if (before[id]?.type === 'image') notifyClearImageCache(id);
    }
  }

  state.elements = restored;
  state.selectedId = null;
  state.selectedIds = new Set();
  state.__mut++;
  broadcastHistoryDelta(before, restored);
  persist();
  notifyHistory();
  notifySelection();
  notifyRender();
  toast('已重做');
}

/**
 * Update or insert an element with monotonic revision and client ID
 * @param {Object} el
 * @param {boolean} [doBroadcast=true]
 */
export function upsert(el, doBroadcast = true) {
  if (!el || !el.id) return;
  const cur = state.elements[el.id];
  el.rev = Math.max(el.rev || 0, cur?.rev || 0) + 1;
  el.updatedAt = Date.now();
  el.cid = selfPeerId || el.cid || '';
  delete el._isLiveMove;
  tombstones.delete(el.id);
  state.elements[el.id] = el;
  state.__mut++;
  persist();
  if (doBroadcast) notifyBroadcast({ t: 'upsert', el });
  bus.emit(EVENTS.ELEMENT_UPSERTED, el);
  notifyRender();
}

/**
 * Bring an element to the top of the z-order if it is not already uniquely at the top
 * @param {string} id
 */
export function bringToFront(id) {
  if (!state.elements[id]) return;
  const el = state.elements[id];
  let maxZ = el.z || 0;
  for (const k in state.elements) {
    const z = state.elements[k].z || 0;
    if (z > maxZ) maxZ = z;
  }
  if (el.z === maxZ && Object.keys(state.elements).filter(k => (state.elements[k].z || 0) === maxZ).length <= 1) {
    return;
  }
  el.z = maxZ + 1;
  upsert(el, true);
}

/**
 * Send an element to the bottom of the z-order if it is not already uniquely at the bottom
 * @param {string} id
 */
export function sendToBack(id) {
  if (!state.elements[id]) return;
  const el = state.elements[id];
  let minZ = el.z || 0;
  for (const k in state.elements) {
    const z = state.elements[k].z || 0;
    if (z < minZ) minZ = z;
  }
  if (el.z === minZ && Object.keys(state.elements).filter(k => (state.elements[k].z || 0) === minZ).length <= 1) {
    return;
  }
  el.z = minZ - 1;
  upsert(el, true);
}

/**
 * Remove an element by ID and cascade-delete any attached connections
 * @param {string} id
 * @param {boolean} [doBroadcast=true]
 */
export function removeEl(id, doBroadcast = true) {
  if (!state.elements[id]) return;
  const el = state.elements[id];
  if (el.type === 'image') notifyClearImageCache(id);
  delete state.elements[id];
  if (state.selectedId === id) state.selectedId = null;
  if (state.selectedIds) state.selectedIds.delete(id);
  const delRev = recordTombstone(id, el.rev || 0);

  const linkedConnections = [];
  for (const key in state.elements) {
    const item = state.elements[key];
    if (item && item.type === 'connection' && (item.from === id || item.to === id)) {
      linkedConnections.push(key);
    }
  }
  for (const connId of linkedConnections) {
    const connEl = state.elements[connId];
    delete state.elements[connId];
    if (state.selectedId === connId) state.selectedId = null;
    if (state.selectedIds) state.selectedIds.delete(connId);
    const connRev = recordTombstone(connId, connEl?.rev || 0);
    if (doBroadcast) notifyBroadcast({ t: 'delete', id: connId, rev: connRev });
  }

  if (state.selectedIds && state.selectedIds.size === 1) {
    state.selectedId = state.selectedIds.values().next().value;
  }

  state.__mut++;
  persist();
  if (doBroadcast) notifyBroadcast({ t: 'delete', id, rev: delRev });
  bus.emit(EVENTS.ELEMENT_REMOVED, id);
  notifySelection();
  notifyRender();
}

/**
 * Remove all currently selected elements in a single undo step.
 * @returns {number} Number of removed elements
 */
export function removeSelected() {
  const ids = getSelectedIds();
  if (!ids.length) return 0;
  pushUndo();
  for (const id of ids) {
    if (state.elements[id]) removeEl(id, true);
  }
  state.selectedId = null;
  state.selectedIds = new Set();
  notifySelection();
  toast(ids.length > 1 ? `已删除 ${ids.length} 个元素` : '已删除');
  return ids.length;
}

/**
 * Duplicate the currently selected element(s) with a small spatial offset.
 * @returns {Object|null} The first duplicated element (backward-compatible return value)
 */
export function duplicateSelected() {
  const ids = getSelectedIds();
  const sources = ids
    .map(id => state.elements[id])
    .filter(el => el && el.type !== 'connection');
  if (!sources.length) return null;

  pushUndo();
  let maxZ = 0;
  for (const k in state.elements) {
    const z = state.elements[k].z || 0;
    if (z > maxZ) maxZ = z;
  }

  const offset = 24;
  const created = [];
  for (const src of sources) {
    const copy = deepCopy(src);
    copy.id = uid();
    copy.rev = 0;
    if (copy.type === 'note' || copy.type === 'image') {
      copy.x = (copy.x || 0) + offset;
      copy.y = (copy.y || 0) + offset;
    } else if (copy.type === 'stroke' && Array.isArray(copy.points)) {
      copy.points = copy.points.map(p => ({ x: p.x + offset, y: p.y + offset }));
    }
    copy.z = ++maxZ;
    upsert(copy, true);
    created.push(copy);
  }

  setSelection(created.map(c => c.id));
  toast(created.length > 1 ? `已复制 ${created.length} 个元素` : '已复制元素');
  return created[0];
}

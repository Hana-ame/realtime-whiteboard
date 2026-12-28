/**
 * Regression tests for the intuitive-interaction & UX refactor:
 * - wheel pans, Ctrl/Cmd+wheel zooms
 * - right-click opens a context menu (element & blank canvas) without deleting
 * - double-click blank canvas creates a note with one undo snapshot
 * - editing existing text keeps it (no select-all overwrite) and only records
 *   undo when text actually changes
 * - select-mode blank drag performs marquee multi-select (instead of pan)
 * - Shift+Click toggles multi-selection; multi-move / multi-dup / multi-delete
 *   each record a single undo step
 * - keyboard shortcuts: Ctrl+A, Arrow/Shift+Arrow nudge, Enter to edit, ] / [ z-order
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { shim } from './setup.mjs';
import {
  state, resetState, undoStack, undo, setPersistKey,
  getSelectedIds, duplicateSelected, removeSelected,
} from '../src/js/state.js';
import { initInteraction } from '../src/js/interaction.js';
import { initEditor, openEditor, closeEditor } from '../src/js/editor.js';

for (const id of ['stage', 'ctx-note', 'ctx-pen', 'ctx-connect', 'ctx-bar', 'ctx-menu']) {
  shim.dom.getElementById(id).classList = { toggle() {}, add() {}, remove() {} };
}
const editor = shim.dom.getElementById('editor');
const canvas = shim.dom.getElementById('board');
const stage = shim.dom.getElementById('stage');

initEditor();
initInteraction();

function reset() {
  if (state.editingId != null) closeEditor(true);
  resetState();
  localStorage.clear();
  setPersistKey('wb-elements-v2:ux-test');
  state.persistable = true;
  state.tool = 'select';
  state.W = 800;
  state.H = 600;
  state.view = { x: 0, y: 0, scale: 1 };
  state.pointerWorld = { x: 0, y: 0 };
  shim.dom.getElementById('ctx-menu').hidden = true;
}

function fireCanvas(type, ev) {
  for (const fn of (canvas._listeners.get(type) || [])) fn(ev);
}

function fireWindow(type, ev) {
  for (const fn of (window._listeners.get(type) || [])) fn(ev);
}

test('wheel pans the canvas; Ctrl+wheel zooms around the pointer', () => {
  reset();
  const wheel = stage._listeners.get('wheel')[0];
  wheel({
    deltaX: 10, deltaY: 30, deltaMode: 0,
    clientX: 200, clientY: 150,
    ctrlKey: false, metaKey: false, shiftKey: false,
    preventDefault() {},
  });
  assert.equal(state.view.scale, 1, 'plain wheel must not change zoom');
  assert.equal(state.view.x, -10);
  assert.equal(state.view.y, -30);

  const anchorX = 200 - state.view.x;
  const anchorY = 150 - state.view.y;
  wheel({
    deltaX: 0, deltaY: -100, deltaMode: 0,
    clientX: 200, clientY: 150,
    ctrlKey: true, metaKey: false, shiftKey: false,
    preventDefault() {},
  });
  assert.ok(state.view.scale > 1, 'Ctrl+wheel zooms in');
  assert.ok(Math.abs(state.view.x - (200 - anchorX * state.view.scale)) < 1e-6);
  assert.ok(Math.abs(state.view.y - (150 - anchorY * state.view.scale)) < 1e-6);
});

test('double-click blank canvas creates a note with a single undo step', () => {
  reset();
  const dbl = canvas._listeners.get('dblclick')[0];
  dbl({ clientX: 400, clientY: 300 });

  const notes = Object.values(state.elements).filter(e => e.type === 'note');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].x, 400 - 85);
  assert.equal(notes[0].y, 300 - 60);
  assert.equal(state.selectedId, notes[0].id);
  assert.equal(state.editingId, notes[0].id);
  assert.equal(undoStack.length, 1, 'creation pushed exactly one snapshot');

  editor.value = 'hello';
  const input = editor._listeners.get('input')[0];
  input();
  assert.equal(undoStack.length, 1);
  closeEditor(true);
  assert.equal(state.elements[notes[0].id].text, 'hello');
});

test('editing an existing note keeps text unless changed, and undo works once', () => {
  reset();
  const note = {
    id: 'N1', type: 'note', x: 100, y: 100, w: 170, h: 120,
    text: 'original', color: '#FFE08A', fontSize: 16, rev: 1,
  };
  state.elements = { N1: note };

  openEditor(note);
  assert.equal(editor.value, 'original');
  closeEditor(true);
  assert.equal(undoStack.length, 0);
  assert.equal(state.elements.N1.rev, 1);
  assert.equal(state.elements.N1.text, 'original');

  openEditor(state.elements.N1);
  editor.value = 'original + more';
  editor._listeners.get('input')[0]();
  assert.equal(undoStack.length, 1);
  closeEditor(true);
  assert.equal(state.elements.N1.text, 'original + more');
  undo();
  assert.equal(state.elements.N1.text, 'original');
});

test('right-click selects and opens a menu without deleting the element', () => {
  reset();
  state.elements = {
    N2: {
      id: 'N2', type: 'note', x: 100, y: 100, w: 170, h: 120,
      text: 'keep me', color: '#FFE08A', fontSize: 16, rev: 1,
    },
  };
  const menu = shim.dom.getElementById('ctx-menu');
  const ctx = canvas._listeners.get('contextmenu')[0];
  ctx({
    clientX: 150, clientY: 150,
    preventDefault() {},
  });
  assert.ok(state.elements.N2, 'right-click must not delete');
  assert.equal(state.selectedId, 'N2');
  assert.equal(menu.hidden, false, 'context menu opens');
});

test('select-mode blank drag performs marquee multi-select and multi-drag moves all with 1 undo', () => {
  reset();
  state.elements = {
    A: { id: 'A', type: 'note', x: 50, y: 50, w: 100, h: 80, text: 'A', color: '#FFE08A', rev: 1, z: 1 },
    B: { id: 'B', type: 'note', x: 200, y: 60, w: 100, h: 80, text: 'B', color: '#FFE08A', rev: 1, z: 2 },
    C: { id: 'C', type: 'note', x: 500, y: 400, w: 100, h: 80, text: 'C', color: '#FFE08A', rev: 1, z: 3 },
  };

  // Drag marquee from (20, 20) to (320, 180) covering A and B (not C)
  fireCanvas('pointerdown', { button: 0, pointerId: 1, clientX: 20, clientY: 20, shiftKey: false });
  fireCanvas('pointermove', { pointerId: 1, clientX: 320, clientY: 180, shiftKey: false });
  fireCanvas('pointerup', { pointerId: 1, clientX: 320, clientY: 180, shiftKey: false });

  assert.equal(state.view.x, 0, 'marquee drag must not pan the canvas');
  assert.equal(state.view.y, 0);
  const sel = getSelectedIds().sort();
  assert.deepEqual(sel, ['A', 'B']);

  // Drag element A by (+40, +30) -> both A and B should move together in 1 undo step
  fireCanvas('pointerdown', { button: 0, pointerId: 2, clientX: 80, clientY: 80, shiftKey: false });
  fireCanvas('pointermove', { pointerId: 2, clientX: 120, clientY: 110, shiftKey: false });
  fireCanvas('pointerup', { pointerId: 2, clientX: 120, clientY: 110, shiftKey: false });

  assert.equal(state.elements.A.x, 90);
  assert.equal(state.elements.A.y, 80);
  assert.equal(state.elements.B.x, 240);
  assert.equal(state.elements.B.y, 90);
  assert.equal(state.elements.C.x, 500, 'unselected element stays put');
  assert.equal(undoStack.length, 1, 'multi-drag pushes 1 undo snapshot');

  undo();
  assert.equal(state.elements.A.x, 50);
  assert.equal(state.elements.B.x, 200);
});

test('Shift+Click toggles multi-selection; duplicateSelected and removeSelected handle groups in 1 undo', () => {
  reset();
  state.elements = {
    A: { id: 'A', type: 'note', x: 50, y: 50, w: 100, h: 80, text: 'A', color: '#FFE08A', rev: 1, z: 1 },
    B: { id: 'B', type: 'note', x: 200, y: 60, w: 100, h: 80, text: 'B', color: '#FFE08A', rev: 1, z: 2 },
  };

  // Click A
  fireCanvas('pointerdown', { button: 0, pointerId: 1, clientX: 80, clientY: 80, shiftKey: false });
  fireCanvas('pointerup', { pointerId: 1, clientX: 80, clientY: 80, shiftKey: false });
  assert.deepEqual(getSelectedIds(), ['A']);

  // Shift+Click B -> adds B
  fireCanvas('pointerdown', { button: 0, pointerId: 2, clientX: 230, clientY: 90, shiftKey: true });
  fireCanvas('pointerup', { pointerId: 2, clientX: 230, clientY: 90, shiftKey: true });
  assert.deepEqual(getSelectedIds().sort(), ['A', 'B']);

  // Duplicate both in 1 undo step
  const lastClone = duplicateSelected();
  assert.ok(lastClone, 'duplicateSelected returns cloned element');
  assert.equal(getSelectedIds().length, 2, 'both clones are selected');
  assert.equal(Object.keys(state.elements).length, 4);
  assert.equal(undoStack.length, 1);

  // Delete the 2 selected clones in 1 undo step
  removeSelected();
  assert.equal(Object.keys(state.elements).length, 2);
  assert.equal(undoStack.length, 2);

  undo();
  assert.equal(Object.keys(state.elements).length, 4, 'undo restores all deleted elements');
});

test('keyboard shortcuts: Ctrl+A select all, Arrow/Shift+Arrow nudge, Enter edit, ] / [ z-order', () => {
  reset();
  state.elements = {
    A: { id: 'A', type: 'note', x: 50, y: 50, w: 100, h: 80, text: 'A', color: '#FFE08A', rev: 1, z: 1 },
    B: { id: 'B', type: 'note', x: 200, y: 60, w: 100, h: 80, text: 'B', color: '#FFE08A', rev: 1, z: 2 },
  };

  // Ctrl+A selects all
  fireWindow('keydown', { key: 'a', ctrlKey: true, metaKey: false, shiftKey: false, target: { tagName: 'BODY' }, preventDefault() {} });
  assert.deepEqual(getSelectedIds().sort(), ['A', 'B']);

  // Shift+ArrowRight nudges both by +10px
  fireWindow('keydown', { key: 'ArrowRight', ctrlKey: false, metaKey: false, shiftKey: true, target: { tagName: 'BODY' }, preventDefault() {} });
  assert.equal(state.elements.A.x, 60);
  assert.equal(state.elements.B.x, 210);

  // Select only A, test ] (bring to front) and [ (send to back)
  state.selectedIds = new Set(['A']);
  state.selectedId = 'A';
  fireWindow('keydown', { key: ']', ctrlKey: false, metaKey: false, shiftKey: false, target: { tagName: 'BODY' }, preventDefault() {} });
  assert.ok(state.elements.A.z > state.elements.B.z, '] brings A to front');

  fireWindow('keydown', { key: '[', ctrlKey: false, metaKey: false, shiftKey: false, target: { tagName: 'BODY' }, preventDefault() {} });
  assert.ok(state.elements.A.z < state.elements.B.z, '[ sends A to back');

  // Enter opens editor on selected note A
  fireWindow('keydown', { key: 'Enter', ctrlKey: false, metaKey: false, shiftKey: false, target: { tagName: 'BODY' }, preventDefault() {} });
  assert.equal(state.editingId, 'A');
  closeEditor(true);
});
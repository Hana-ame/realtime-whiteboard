/**
 * Regression tests for the intuitive-interaction pass:
 * - wheel pans, Ctrl/Cmd+wheel zooms
 * - right-click opens a menu instead of deleting immediately
 * - double-click blank canvas creates a note with one undo snapshot
 * - editing existing text keeps it (no select-all overwrite) and only records
 *   undo when text actually changes
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { shim } from './setup.mjs';
import { state, resetState, undoStack, undo, setPersistKey } from '../src/js/state.js';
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
  // The world point under the cursor must stay fixed while zooming.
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

  // Typing inside the editor must not add a second snapshot for a new note.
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

  // Open then close without editing: no fake undo entry, no rev bump.
  openEditor(note);
  assert.equal(editor.value, 'original');
  closeEditor(true);
  assert.equal(undoStack.length, 0);
  assert.equal(state.elements.N1.rev, 1);
  assert.equal(state.elements.N1.text, 'original');

  // Edit text: one undo snapshot, and undo restores the original text.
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
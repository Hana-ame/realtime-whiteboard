/**
 * Regression tests for the Gemini Neon review findings (P1/P2 fixes).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { shim } from './setup.mjs';
import { MockPeer } from './mock-peer.mjs';
import {
  initNetwork, connectToPeer, getNetworkState, switchBoard, navigateToBoard,
} from '../src/js/network.js';
import {
  state, resetState, setPersistKey, persist, pushUndo, undo, redo,
  undoStack, redoStack, tombstones, upsert, removeEl, bringToFront, getRoomKey,
} from '../src/js/state.js';
import { parseGif } from '../src/js/gif.js';
import { applyLiveMoveGeometry } from '../src/js/crdt.js';

const note = (id, rev = 1, extra = {}) => ({
  id, type: 'note', x: 1, y: 2, w: 10, h: 10, rev, ...extra,
});

function bootNetwork(id) {
  shim.window.location.hash = '';
  initNetwork();
  const p = MockPeer.instances.at(-1);
  p.emit('open', id);
  return p;
}

test('fullSync with <=25 elements including a large image is chunked', () => {
  localStorage.clear();
  localStorage.setItem('wb-peer-id', 'chunk-owner');
  resetState();
  state.persistable = true;
  setPersistKey('wb-elements-v2:chunk-owner');
  const p = bootNetwork('chunk-owner');

  state.elements = {
    IMG: {
      id: 'IMG', type: 'image', x: 0, y: 0, w: 100, h: 100, rev: 1,
      dataUrl: 'data:image/png;base64,' + 'A'.repeat(60000),
    },
    N: note('N', 1),
  };

  connectToPeer('peer-requester', true);
  const conn = p._conns.at(-1);
  conn.emit('open');
  conn._sent.length = 0;

  conn.emit('data', { t: 'request' });

  assert.equal(conn._sent.some(m => m.t === 'state'), false, 'no unchunked oversized state message');
  const chunks = conn._sent.filter(m => m.t === 'chunk');
  assert.ok(chunks.length > 1, `expected multiple chunks, got ${chunks.length}`);
  assert.equal(chunks.length, chunks[0].total);
  const raw = chunks.slice().sort((a, b) => a.idx - b.idx).map(c => c.data).join('');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.t, 'state');
  assert.equal(parsed.fullSync, true);
  assert.equal(parsed.elements.IMG.id, 'IMG');
  assert.equal(parsed.elements.N.id, 'N');
  state.elements = {};
});

test('versioned tombstones: stale upserts/fullSync rejected, higher rev undo accepted', () => {
  localStorage.clear();
  resetState();
  state.persistable = true;
  setPersistKey('wb-elements-v2:tomb-owner');
  const p = bootNetwork('tomb-owner');
  connectToPeer('tomb-peer', true);
  const conn = p._conns.at(-1);
  conn.emit('open');

  conn.emit('data', { t: 'upsert', el: note('X', 3) });
  assert.equal(state.elements.X.rev, 3);

  conn.emit('data', { t: 'delete', id: 'X', rev: 3 });
  assert.equal(state.elements.X, undefined, 'delete removes X');
  assert.equal(tombstones.get('X'), 3, 'tombstone records deletion rev');

  conn.emit('data', { t: 'upsert', el: note('X', 3) });
  assert.equal(state.elements.X, undefined, 'stale rev <= tombstone rejected');

  conn.emit('data', { t: 'upsert', el: note('X', 4) });
  assert.equal(state.elements.X && state.elements.X.rev, 4, 'higher-rev undo restore accepted');
  assert.equal(tombstones.has('X'), false, 'tombstone cleared by higher-rev upsert');

  conn.emit('data', { t: 'delete', id: 'X', rev: 4 });
  assert.equal(state.elements.X, undefined);

  conn.emit('data', {
    t: 'state', fullSync: true,
    tombstones: [['X', 4]],
    elements: { X: note('X', 4) },
  });
  assert.equal(state.elements.X, undefined, 'fullSync carries tombstone rev and blocks rev<=4');

  conn.emit('data', {
    t: 'state', fullSync: true,
    tombstones: [['X', 4]],
    elements: { X: note('X', 5) },
  });
  assert.equal(state.elements.X && state.elements.X.rev, 5, 'fullSync higher rev supersedes tombstone');
  assert.equal(tombstones.has('X'), false, 'tombstone cleared after fullSync merge wins');

  conn.emit('data', {
    t: 'state', fullSync: true,
    tombstones: ['Y'],
    elements: { Y: note('Y', 1) },
  });
  assert.equal(state.elements.Y, undefined, 'legacy string tombstone blocks rev 1');

  conn.emit('data', {
    t: 'state', fullSync: true,
    elements: { Y: note('Y', 2) },
  });
  assert.equal(state.elements.Y && state.elements.Y.rev, 2, 'rev 2 accepted past legacy tombstone');
  state.elements = {};
});

test('switching boards clears undo/redo history and tombstones so Ctrl+Z cannot clobber another board', () => {
  localStorage.clear();
  localStorage.setItem('wb-peer-id', 'own-leave');
  const own = { OWN: note('OWN', 1, { text: 'mine' }) };
  localStorage.setItem('wb-elements-v2:own-leave', JSON.stringify(own));
  resetState();
  state.persistable = true;
  setPersistKey('wb-elements-v2:own-leave');
  bootNetwork('own-leave');
  state.elements = JSON.parse(JSON.stringify(own));
  persist();

  // move to another UUID board and build up local history + tombstones there
  switchBoard('other-board');
  assert.equal(getRoomKey(), 'other-board');
  state.elements = { FOREIGN: note('FOREIGN', 1, { text: 'theirs' }) };
  pushUndo();
  upsert(note('FOREIGN2', 1), false);
  removeEl('FOREIGN', false);
  assert.ok(undoStack.length > 0);
  assert.ok(tombstones.size > 0);

  switchBoard('own-leave');
  assert.equal(getRoomKey(), 'own-leave');
  assert.equal(state.persistable, true);
  assert.equal(undoStack.length, 0, 'undoStack cleared on board switch');
  assert.equal(redoStack.length, 0, 'redoStack cleared on board switch');
  assert.equal(tombstones.size, 0, 'tombstones cleared on board switch');
  assert.ok(state.elements.OWN, 'own board restored');
  assert.equal(state.elements.FOREIGN, undefined);

  undo();
  redo();
  assert.deepEqual(Object.keys(state.elements), ['OWN'], 'undo/redo after switch do not resurrect other board');
  state.elements = {};
});

test('visiting an offline UUID stays on its local board (no rollback) and keeps local edits', () => {
  localStorage.clear();
  localStorage.setItem('wb-peer-id', 'own-recover');
  const own = { OWN: note('OWN', 1, { text: 'recover me' }) };
  localStorage.setItem('wb-elements-v2:own-recover', JSON.stringify(own));
  resetState();
  state.persistable = true;
  setPersistKey('wb-elements-v2:own-recover');
  const p = bootNetwork('own-recover');
  assert.equal(p.id, 'own-recover');
  state.elements = JSON.parse(JSON.stringify(own));
  persist();

  assert.equal(navigateToBoard('offline-room'), true);
  assert.equal(getNetworkState().boardId, 'offline-room');
  assert.equal(getNetworkState().hosting, false);
  assert.deepEqual(state.elements, {}, 'new local snapshot for the offline UUID');
  const gp = MockPeer.instances.at(-1);
  assert.match(gp.id, /^g-/);
  gp.emit('open', gp.id);
  assert.equal(gp._conns.at(-1).peer, 'offline-room');

  gp.emit('error', {
    type: 'peer-unavailable',
    message: 'Could not connect to peer offline-room',
    data: 'offline',
  });

  assert.equal(getNetworkState().boardId, 'offline-room', 'stays on the UUID board, no rollback');
  assert.equal(getNetworkState().connectedPeers.length, 0, 'dead connection dropped');
  assert.equal(state.persistable, true, 'local board remains editable/persistable');
  state.elements = { LOCAL: note('LOCAL', 1, { text: 'offline edit' }) };
  persist();
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:offline-room')).LOCAL.text, 'offline edit');
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:own-recover')).OWN.text, 'recover me',
    'own board snapshot untouched');
  state.elements = {};
});

test('first visit migrates legacy :default snapshot onto the own UUID key', () => {
  localStorage.clear();
  resetState();
  shim.window.location.hash = '';
  localStorage.setItem('wb-elements-v2:default', JSON.stringify({ D: note('D', 1, { text: 'drawn early' }) }));
  localStorage.setItem('wb-peer-id', 'fresh-peer-id');
  initNetwork();

  const moved = JSON.parse(localStorage.getItem('wb-elements-v2:fresh-peer-id'));
  assert.ok(moved && moved.D, 'elements migrated under the own UUID key');
  assert.equal(moved.D.text, 'drawn early');
  assert.equal(localStorage.getItem('wb-elements-v2:default'), null, 'default key cleaned up');
  assert.equal(localStorage.getItem('wb-peer-id'), 'fresh-peer-id');
  state.elements = {};
});

test('stale _isLiveMove rejected and live text/style updates applied', () => {
  localStorage.clear();
  resetState();
  state.persistable = true;
  setPersistKey('wb-elements-v2:live-owner');
  const p = bootNetwork('live-owner');
  connectToPeer('live-peer', true);
  const conn = p._conns.at(-1);
  conn.emit('open');

  conn.emit('data', { t: 'upsert', el: note('L', 5, { x: 10, y: 20, text: 'old', cid: 'a' }) });
  assert.equal(state.elements.L.x, 10);

  conn.emit('data', {
    t: 'upsert',
    el: note('L', 4, { x: 999, y: 999, text: 'stale', cid: 'a', _isLiveMove: true }),
  });
  assert.equal(state.elements.L.x, 10, 'stale live move rejected');
  assert.equal(state.elements.L.text, 'old');

  conn.emit('data', {
    t: 'upsert',
    el: note('L', 5, { x: 50, y: 60, text: 'typed', cid: 'a', _isLiveMove: true }),
  });
  assert.equal(state.elements.L.x, 50, 'live geometry applied');
  assert.equal(state.elements.L.text, 'typed', 'live text synced');
  state.elements = {};
});

test('toolbar sliders update tool defaults even without a selected element', async () => {
  const { initToolbar } = await import('../src/js/toolbar.js');
  resetState();
  state.persistable = false;
  state.selectedId = null;
  state.penSize = 4;
  state.noteFontSize = 16;
  for (const id of ['ctx-note', 'ctx-pen', 'ctx-connect', 'ctx-bar']) {
    shim.dom.getElementById(id).classList = { toggle() {}, add() {}, remove() {} };
  }
  initToolbar();

  const penSize = shim.dom.getElementById('pen-size');
  const penInputs = penSize._listeners.get('input');
  penInputs[penInputs.length - 1]({ target: { value: '12' } });
  assert.equal(state.penSize, 12, 'pen size updated with no selection');
  assert.equal(shim.dom.getElementById('pen-size-val').textContent, 12);

  const fs = shim.dom.getElementById('note-font-size');
  const fsInputs = fs._listeners.get('input');
  fsInputs[fsInputs.length - 1]({ target: { value: '50' } });
  assert.notEqual(state.noteFontSize, 16, 'note font size updated with no selection');
  assert.equal(shim.dom.getElementById('note-font-size-val').textContent, state.noteFontSize);
  state.persistable = true;
});

test('applyLiveMoveGeometry advances rev for a newer live packet and rejects stale ones', () => {
  const cur = { id: 'A', type: 'note', x: 0, y: 0, rev: 5, text: 'old' };
  assert.equal(applyLiveMoveGeometry(cur, { x: 10, y: 20, text: 'new', rev: 6 }), true);
  assert.equal(cur.rev, 6);
  assert.equal(cur.x, 10);
  assert.equal(cur.text, 'new');
  assert.equal(applyLiveMoveGeometry(cur, { x: 99, text: 'stale', rev: 5 }), false);
  assert.equal(cur.x, 10);
  assert.equal(cur.text, 'new');
});

test('bringToFront promotes an element sharing maxZ', () => {
  resetState();
  state.persistable = false;
  state.elements = {
    A: { ...note('A', 1), z: 5 },
    B: { ...note('B', 1), z: 5 },
  };
  bringToFront('A');
  assert.equal(state.elements.A.z, 6, 'A promoted above the shared maxZ layer');
  assert.equal(state.elements.B.z, 5);
  state.elements = {};
  state.persistable = true;
});

test('transparent GIF starts on a transparent canvas (alpha 0)', () => {
  // 1x1 GIF89a: red/green palette, frame 0 is a single transparent (index 1) pixel.
  const bytes = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    1, 0, 1, 0,
    0x80, 0, 0,
    255, 0, 0, 0, 255, 0,
    0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, 0x01, 0x00,
    0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00,
    0x02, 0x02, 0x4c, 0x01, 0x00,
    0x3b,
  ]);
  const gif = parseGif(bytes);
  assert.equal(gif.frames.length, 1);
  assert.deepEqual(Array.from(gif.frames[0]), [0, 0, 0, 0], 'transparent pixel is alpha 0');
});
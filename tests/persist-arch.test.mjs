/**
 * Persistence-architecture tests for UUID boards:
 *
 *   1. persist() is still gated by state.persistable (app always sets true now,
 *      but the primitive keeps its guard).
 *   2. Every board UUID owns one localStorage snapshot
 *      (`wb-elements-v2:<uuid>`): switching boards saves the old board and loads
 *      the target board's snapshot; both stay on disk independently.
 *   3. Network state (fullSync/upsert/delete) is persisted into the current
 *      UUID's local snapshot, because every board is a local board.
 *   4. state.__mut is bumped on structural changes (add/remove/re-z/undo/redo/
 *      fullSync) and NOT on in-place geometry edits, so renderer caches
 *      (sortedIds / contentBounds) can rely on it.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { shim } from './setup.mjs';
import { MockPeer } from './mock-peer.mjs';
import { initNetwork, connectToPeer, navigateToBoard, getNetworkState } from '../src/js/network.js';
import {
  state, persist, pushUndo, upsert, removeEl, bringToFront, undo, redo,
  setPersistKey, getRoomKey,
} from '../src/js/state.js';

/** Fire the most recently registered window 'hashchange' listener. */
function fireHashchange() {
  const handlers = shim.window._listeners.get('hashchange');
  assert.ok(handlers && handlers.length > 0, 'a hashchange listener must be registered');
  handlers[handlers.length - 1]();
}

function resetEnv() {
  localStorage.clear();
  state.elements = {};
  state.__mut = 0;
  state.selectedId = null;
  shim.window.location.hash = '';
}

test('persist() writes only while the canvas is persistable', () => {
  setPersistKey('wb-elements-v2:gate-test');
  localStorage.clear();
  state.persistable = true;
  state.elements = { A: { id: 'A', type: 'note', x: 1, y: 2, w: 10, h: 10 } };
  persist();
  const first = localStorage.getItem('wb-elements-v2:gate-test');
  assert.equal(first, JSON.stringify(state.elements), 'persistable=true → written');

  state.persistable = false;
  state.elements = {
    ...state.elements,
    B: { id: 'B', type: 'note', x: 3, y: 4, w: 10, h: 10 },
  };
  persist();
  assert.equal(
    localStorage.getItem('wb-elements-v2:gate-test'), first,
    'persistable=false → localStorage untouched'
  );

  state.elements = {};
  state.persistable = true;
});

test('__mut bumps on structural changes but not on in-place edits', () => {
  state.persistable = true;
  state.elements = {};
  state.__mut = 0; // counter is only read by renderer caches — safe to reset here
  const m0 = state.__mut;

  upsert({ id: 'A', type: 'note', x: 1, y: 2, w: 10, h: 10, rev: 0, z: 0 });
  assert.equal(state.__mut, m0 + 1, 'upsert (add) bumps');

  upsert({ id: 'A', type: 'note', x: 9, y: 2, w: 10, h: 10, rev: 0, z: 0 });
  assert.equal(state.__mut, m0 + 2, 'upsert (update same id) bumps');

  state.elements.A.x = 42; // live-drag style in-place edit
  assert.equal(state.__mut, m0 + 2, 'in-place geometry edit does NOT bump');

  bringToFront('A'); // already on top → early return
  assert.equal(state.__mut, m0 + 2, 'bringToFront with no z change does NOT bump');

  upsert({ id: 'B', type: 'note', x: 3, y: 4, w: 10, h: 10, rev: 0, z: 0 });
  assert.equal(state.__mut, m0 + 3, 'adding a second element bumps');

  state.elements.A.z = 5; // in-place re-z, committed later via upsert
  assert.equal(state.__mut, m0 + 3, 'in-place z edit does NOT bump');

  bringToFront('B'); // B is below A → z changes → upsert bumps
  assert.equal(state.__mut, m0 + 4, 'bringToFront with real z change bumps');

  removeEl('B');
  assert.equal(state.__mut, m0 + 5, 'removeEl bumps');

  pushUndo(); // no structural change
  assert.equal(state.__mut, m0 + 5, 'pushUndo does NOT bump');

  upsert({ id: 'C', type: 'note', x: 5, y: 6, w: 10, h: 10, rev: 0 });
  assert.equal(state.__mut, m0 + 6, 'upsert (add C) bumps');

  undo();
  assert.equal(state.__mut, m0 + 7, 'undo bumps (wholesale replacement)');

  redo();
  assert.equal(state.__mut, m0 + 8, 'redo bumps (wholesale replacement)');

  state.elements = {};
});

test('typing another UUID switches to that board, saving each board under its own key', () => {
  localStorage.clear();
  localStorage.setItem('wb-peer-id', 'own-1');
  shim.window.location.hash = '';
  initNetwork();
  const p = MockPeer.instances.at(-1);
  p.emit('open', 'own-1');
  assert.equal(state.persistable, true, 'own board is persistable');

  state.elements = { M: { id: 'M', type: 'note', x: 1, y: 2, w: 10, h: 10, text: 'mine', rev: 1 } };
  persist();

  navigateToBoard('friend-room-a');
  const st = getNetworkState();
  assert.equal(st.boardId, 'friend-room-a');
  assert.equal(st.hosting, false);
  assert.equal(getRoomKey(), 'friend-room-a', 'persistence key now points at the new UUID');
  assert.deepEqual(state.elements, {}, 'empty local board loaded for the new UUID');
  assert.equal(state.persistable, true, 'other UUID boards are local boards too');

  state.elements = { X: { id: 'X', type: 'note', x: 3, y: 4, w: 10, h: 10, text: 'theirs', rev: 1 } };
  persist();
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:friend-room-a')).X.text, 'theirs');
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:own-1')).M.text, 'mine', 'own snapshot untouched');

  navigateToBoard('own-1');
  assert.equal(state.elements.M.text, 'mine', 'returning to own UUID restores its own snapshot');
  assert.equal(getNetworkState().hosting, true);
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:friend-room-a')).X.text, 'theirs',
    'the other UUID board stays saved locally');
});

test('URL #uuid board is persistable and saves into its own UUID snapshot', () => {
  localStorage.clear();
  localStorage.setItem('wb-peer-id', 'own-2');
  shim.window.location.hash = '#friend-room-b';
  try {
    state.elements = {};
    initNetwork();
    const p = MockPeer.instances.at(-1);
    assert.equal(getNetworkState().boardId, 'friend-room-b');
    assert.equal(state.persistable, true, 'URL UUID board is a local board');
    assert.equal(p._conns.length, 0, 'no connection before the guest peer opens');
    p.emit('open', p.id);
    assert.equal(p._conns.at(-1).peer, 'friend-room-b', 'auto-connected to the URL UUID host');
    state.elements = { B: { id: 'B', type: 'note', x: 0, y: 0, w: 10, h: 10, rev: 1 } };
    persist();
    assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:friend-room-b')).B.id, 'B',
      'the visited board persists under its own UUID key');
    assert.equal(localStorage.getItem('wb-elements-v2:own-2'), null, 'own board untouched by visiting');
  } finally {
    shim.window.location.hash = '';
  }
});

test('received fullSync/upsert/delete persist into the current UUID snapshot', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-3');
  state.persistable = true;
  state.elements = {};
  initNetwork();
  const p = MockPeer.instances.at(-1);
  p.emit('open', 'own-3');
  connectToPeer('remote-5', true);
  const conn = p._conns.at(-1);
  conn.emit('open');

  const foreignNote = (id, text) =>
    ({ id, type: 'note', x: 1, y: 2, w: 10, h: 10, text, rev: 1, cid: 'remote-5' });
  const key = 'wb-elements-v2:own-3';
  const m0 = state.__mut;

  conn.emit('data', { t: 'state', fullSync: true, elements: { X: foreignNote('X', 'remote') } });
  assert.equal(state.elements.X.text, 'remote', 'fullSync content lands in memory');
  assert.equal(JSON.parse(localStorage.getItem(key)).X.text, 'remote',
    'fullSync content persists into this UUID board snapshot');
  assert.equal(state.__mut, m0 + 1, 'fullSync merge bumps __mut');

  conn.emit('data', { t: 'upsert', el: foreignNote('Y', 'remote2') });
  assert.equal(state.elements.Y.text, 'remote2', 'upsert content lands in memory');
  assert.equal(JSON.parse(localStorage.getItem(key)).Y.text, 'remote2', 'upsert persists');

  // bringToFront is broadcast as a plain upsert carrying a new z on an EXISTING
  // element — a winning replacement must invalidate the sortedIds cache too.
  conn.emit('data', { t: 'upsert', el: { ...foreignNote('Y', 'remote3'), rev: 2, z: 42 } });
  assert.equal(state.elements.Y.z, 42, 'remote re-z applied');
  assert.equal(state.__mut, m0 + 3, 'remote upsert carrying a z change bumps __mut');

  conn.emit('data', { t: 'delete', id: 'X' });
  assert.equal(state.elements.X, undefined, 'delete still applies in memory');
  assert.equal(JSON.parse(localStorage.getItem(key)).X, undefined, 'delete persists');
  assert.ok(JSON.parse(localStorage.getItem(key)).Y, 'other element survives');
});

test('hashchange: switching to #<uuid> swaps local snapshots; clearing the hash restores own canvas', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-room');
  initNetwork();
  const p = MockPeer.instances.at(-1);
  p.emit('open', 'own-room');
  assert.equal(state.persistable, true, 'own room is persistable');

  const mine = { M: { id: 'M', type: 'note', x: 10, y: 20, w: 30, h: 30, rev: 0 } };
  state.elements = mine;
  state.persistable = true;
  persist();
  const ownSnapshot = JSON.stringify(mine);
  assert.equal(localStorage.getItem('wb-elements-v2:own-room'), ownSnapshot, 'own canvas stored');

  // --- switch to another UUID board via hashchange -------------------------
  shim.window.location.hash = '#other-room';
  fireHashchange();
  assert.equal(getRoomKey(), 'other-room');
  assert.equal(state.persistable, true, 'other UUID boards are local boards too');
  assert.deepEqual(state.elements, {}, 'empty local snapshot loaded');
  assert.equal(localStorage.getItem('wb-elements-v2:other-room'), '{}', 'other board key materialized');
  assert.equal(
    localStorage.getItem('wb-elements-v2:own-room'), ownSnapshot,
    'own canvas is still intact under the own-room key'
  );

  // --- come back to own room (hash cleared → own UUID) --------------------
  shim.window.location.hash = '';
  fireHashchange();
  assert.equal(getRoomKey(), 'own-room');
  assert.deepEqual(state.elements, JSON.parse(ownSnapshot), 'own canvas loaded back');
  assert.equal(
    localStorage.getItem('wb-elements-v2:own-room'), ownSnapshot,
    'own canvas unchanged under the own-room key'
  );

  state.elements = {};
});
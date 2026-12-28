/**
 * UUID board address tests.
 *
 * Contract:
 *  - first visit generates a fixed UUID, stores it in `wb-peer-id`, hosts the
 *    PeerJS peer under that exact id, and shows it in the single address bar;
 *  - stored own UUID is reused on later visits;
 *  - a legacy `#room=<id>` / `#<uuid>` hash opens that UUID board locally and
 *    dials its host as a guest;
 *  - one address bar switches boards: current snapshot is saved under its UUID
 *    key, the target board is loaded from (or materialized at) its own key;
 *  - `+` creates a fresh UUID local board owned and hosted by this device;
 *  - unavailable-id retries then falls back to guest on the same UUID.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { shim } from './setup.mjs';
import { MockPeer } from './mock-peer.mjs';
import {
  initNetwork, navigateToBoard, switchBoard, getNetworkState,
} from '../src/js/network.js';
import {
  state, resetState, persist, getRoomKey,
} from '../src/js/state.js';
import {
  normalizeBoardInput, boardShareUrl, listLocalBoards, isMyBoard,
} from '../src/js/boards.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function resetEnv() {
  localStorage.clear();
  resetState();
  shim.window.location.hash = '';
  shim.dom.getElementById('body').children.length = 0;
}

function enableMockTimers(t, apis) {
  try {
    t.mock.timers.enable({ apis });
  } catch (_) {
    t.mock.timers.enable(apis);
  }
}

test('first visit generates a UUID, stores it, hosts that exact Peer id and shows it in the address bar', () => {
  resetEnv();
  initNetwork();

  const own = localStorage.getItem('wb-peer-id');
  assert.match(own, UUID_RE, 'own board UUID is generated and persisted on first visit');

  const p = MockPeer.instances.at(-1);
  assert.equal(p.id, own, 'the Peer is constructed with the own UUID');
  assert.equal(getNetworkState().hosting, true);
  assert.equal(getNetworkState().boardId, own);
  assert.equal(shim.dom.getElementById('board-address').value, own, 'address bar shows the own UUID');

  p.emit('open', own);
  assert.equal(localStorage.getItem('wb-peer-id'), own, 'own UUID unchanged after open');
  assert.equal(shim.dom.getElementById('board-address').value, own);
  assert.match(shim.dom.getElementById('board-status-dot').className, /ready/);
  persist(); // app.js also persists when materializing a fresh own board
  assert.ok(localStorage.getItem('wb-elements-v2:' + own), 'own board snapshot stored under its UUID key');
});

test('stored own UUID is reused across visits and never replaced by the open id', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'stored-room-1');
  initNetwork();

  const p = MockPeer.instances.at(-1);
  assert.equal(p.id, 'stored-room-1');
  p.emit('open', 'stored-room-1');
  assert.equal(localStorage.getItem('wb-peer-id'), 'stored-room-1');
  assert.equal(shim.dom.getElementById('board-address').value, 'stored-room-1');
});

test('legacy #room=<id> hash opens that UUID board as a local guest board and dials its host', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-1');
  shim.window.location.hash = '#room=target-room';
  try {
    initNetwork();
    const st = getNetworkState();
    assert.equal(st.boardId, 'target-room');
    assert.equal(st.hosting, false, 'foreign UUID board → guest');
    assert.equal(shim.dom.getElementById('board-address').value, 'target-room');
    assert.equal(state.persistable, true, 'every UUID board is locally persistable');

    const p = MockPeer.instances.at(-1);
    assert.match(p.id, /^g-/, 'guest connects with an ephemeral prefixed peer id, never the board UUID');
    p.emit('open', p.id);
    assert.equal(p._conns.length, 1, 'auto-connect to the board UUID host');
    assert.equal(p._conns[0].peer, 'target-room');
    persist(); // app.js materializes the snapshot when first visiting a UUID
    assert.equal(
      localStorage.getItem('wb-elements-v2:target-room'), '{}',
      'the visited board gets its own local snapshot key'
    );
  } finally {
    shim.window.location.hash = '';
  }
});

test('one address bar switches boards: Enter visits another UUID, both boards stay saved locally, returning hosts own UUID', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-uuid');
  initNetwork();
  let p = MockPeer.instances.at(-1);
  p.emit('open', 'own-uuid');

  const input = shim.dom.getElementById('board-address');
  input.value = 'friend-uuid';
  const keydown = input._listeners.get('keydown').at(-1);
  keydown({ key: 'Enter', preventDefault() {} });

  let st = getNetworkState();
  assert.equal(st.boardId, 'friend-uuid');
  assert.equal(st.hosting, false);
  assert.equal(input.value, 'friend-uuid', 'address bar shows the board just entered');
  assert.deepEqual(state.elements, {}, 'fresh local board starts empty');
  assert.equal(getRoomKey(), 'friend-uuid');
  assert.equal(localStorage.getItem('wb-elements-v2:friend-uuid'), '{}');

  // guest opens its peer and dials the board UUID host
  p = MockPeer.instances.at(-1);
  assert.match(p.id, /^g-/);
  p.emit('open', p.id);
  assert.equal(p._conns.at(-1).peer, 'friend-uuid');

  // edit the friend board → saved under its own UUID key
  state.elements = { F: { id: 'F', type: 'note', text: 'theirs', x: 0, y: 0, w: 10, h: 10, rev: 1 } };
  persist();

  // type the legacy '#room=' form of the own UUID to go back
  input.value = '#room=own-uuid';
  keydown({ key: 'Enter', preventDefault() {} });

  st = getNetworkState();
  assert.equal(st.boardId, 'own-uuid');
  assert.equal(st.hosting, true, 'own UUID is hosted again');
  assert.deepEqual(state.elements, {}, 'own board restored from its own key');
  p = MockPeer.instances.at(-1);
  assert.equal(p.id, 'own-uuid', 'hosting Peer uses the own UUID');
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:friend-uuid')).F.text, 'theirs');

  // own board content saved separately from the friend board
  state.elements = { O: { id: 'O', type: 'note', text: 'mine', x: 0, y: 0, w: 10, h: 10, rev: 1 } };
  persist();
  const boards = listLocalBoards('own-uuid');
  assert.equal(boards.length, 2, 'both UUID boards live side by side in localStorage');
  assert.equal(boards[0].id, 'own-uuid');
  assert.equal(boards[0].own, true);
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:own-uuid')).O.text, 'mine');
});

test('address input normalization: bare UUID, legacy #room=, full share URL, uppercase UUID; invalid rejected', () => {
  const uuid = 'abcdef12-3456-7890-abcd-ef1234567890';
  assert.equal(normalizeBoardInput(uuid), uuid);
  assert.equal(normalizeBoardInput('  #' + uuid.toUpperCase() + ' '), uuid, 'UUIDs are case-insensitive');
  assert.equal(normalizeBoardInput('#room=room-1'), 'room-1');
  assert.equal(normalizeBoardInput('https://hana-ame.github.io/realtime-whiteboard/#' + uuid), uuid);
  assert.equal(normalizeBoardInput('https://hana-ame.github.io/realtime-whiteboard/?room=abc'), 'abc');
  assert.equal(normalizeBoardInput('not a uuid!'), '');
  assert.equal(normalizeBoardInput(''), '');
  assert.equal(
    boardShareUrl('abc', { href: 'https://example.com/wb/?x=1#old' }),
    'https://example.com/wb/?x=1#abc'
  );
});

test('new-board button creates a fresh UUID local board owned & hosted by this device', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-uuid');
  initNetwork();
  let p = MockPeer.instances.at(-1);
  p.emit('open', 'own-uuid');

  const newBtn = shim.dom.getElementById('board-new-btn');
  newBtn._listeners.get('click').at(-1)();

  const st = getNetworkState();
  assert.match(st.boardId, UUID_RE, 'new board gets a fresh UUID');
  assert.notEqual(st.boardId, 'own-uuid');
  assert.equal(st.hosting, true, 'boards created here are hosted by this device');
  assert.equal(isMyBoard(st.boardId, 'own-uuid'), true);
  assert.equal(shim.dom.getElementById('board-address').value, st.boardId);
  assert.equal(localStorage.getItem('wb-elements-v2:' + st.boardId), '{}');
  p = MockPeer.instances.at(-1);
  assert.equal(p.id, st.boardId, 'hosting peer id equals the new board UUID');
});

test('unavailable-id retries, then falls back to guest on the same UUID (no modal, no new room id)', (t) => {
  enableMockTimers(t, ['setTimeout']);
  try {
    resetEnv();
    localStorage.setItem('wb-peer-id', 'taken-room');
    initNetwork();

    const p1 = MockPeer.instances.at(-1);
    assert.equal(p1.id, 'taken-room', 'first peer hosts the stored UUID');

    p1.emit('error', { type: 'unavailable-id', message: 'ID taken' });
    t.mock.timers.tick(1200);
    const p2 = MockPeer.instances.at(-1);
    assert.equal(p2.id, 'taken-room', 'retry 1 reuses the UUID');

    p2.emit('error', { type: 'unavailable-id', message: 'ID taken' });
    t.mock.timers.tick(1200);
    const p3 = MockPeer.instances.at(-1);
    assert.equal(p3.id, 'taken-room', 'retry 2 reuses the UUID');

    p3.emit('error', { type: 'unavailable-id', message: 'ID taken' });
    t.mock.timers.tick(1200);
    const p4 = MockPeer.instances.at(-1);
    assert.equal(p4.id, 'taken-room', 'retry 3 reuses the UUID');

    p4.emit('error', { type: 'unavailable-id', message: 'ID taken' });
    const p5 = MockPeer.instances.at(-1);
    assert.match(p5.id, /^g-/, 'after retries the tab joins the already-open UUID as a guest');
    assert.equal(getNetworkState().hosting, false);
    assert.equal(getNetworkState().boardId, 'taken-room', 'address stays the same fixed UUID');
    assert.equal(localStorage.getItem('wb-peer-id'), 'taken-room', 'own UUID is never overwritten');
    assert.equal(shim.dom.getElementById('body').children.length, 0, 'no room-conflict modal is shown');

    p5.emit('open', p5.id);
    assert.equal(p5._conns.at(-1).peer, 'taken-room', 'guest joins the other tab hosting the same UUID');
  } finally {
    t.mock.timers.reset();
  }
});

test.skip('modal interactive behaviour (BROWSER-ONLY)', () => {});
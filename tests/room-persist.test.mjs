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
  shim.dom.getElementById('board-tabs').innerHTML = '';
}

function tabEls() {
  return shim.dom.getElementById('board-tabs').children;
}
function tabIds() {
  return tabEls().map(t => t.dataset.boardId);
}
function tabActive() {
  return tabEls().filter(t => /\bactive\b/.test(t.className)).map(t => t.dataset.boardId);
}
function tabLabel(tab) {
  return tab.children.find(c => c.className === 'board-tab-label')?.textContent || '';
}
function tabCloseBtn(tab) {
  return tab.children.find(c => c.className === 'board-tab-close') || null;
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

test('UUID tabs: own board is the pinned first tab and cannot be closed', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-uuid');
  initNetwork();

  assert.deepEqual(tabIds(), ['own-uuid']);
  assert.deepEqual(tabActive(), ['own-uuid']);
  const [tab] = tabEls();
  assert.match(tab.className, /\bactive\b/);
  assert.match(tab.className, /\bown\b/);
  assert.equal(tabLabel(tab), 'own-uuid', 'tab label is the short UUID');
  assert.match(tab.title, /我的画板 · own-uuid/);
  assert.equal(tabCloseBtn(tab), null, 'own tab has no close button');
  assert.deepEqual(JSON.parse(localStorage.getItem('wb-open-tabs')), ['own-uuid']);
});

test('UUID tabs: + adds a new active tab, clicking a tab switches boards, labels are short UUIDs', () => {
  resetEnv();
  const own = '11111111-2222-4333-8444-555555555555';
  localStorage.setItem('wb-peer-id', own);
  initNetwork();
  const ownTab = tabEls()[0];
  ownTab._listeners.get('click').at(-1)({}); // already active → no-op
  assert.equal(getNetworkState().boardId, own);

  shim.dom.getElementById('board-new-btn')._listeners.get('click').at(-1)();
  const newId = getNetworkState().boardId;
  assert.deepEqual(tabIds(), [own, newId], 'own tab stays first, new board appends a tab');
  assert.deepEqual(tabActive(), [newId]);
  assert.equal(tabLabel(tabEls()[1]), newId.slice(0, 8), 'tab shows the short UUID');
  assert.ok(tabEls()[1].title.includes(newId), 'full UUID is in the tooltip');
  assert.equal(tabCloseBtn(tabEls()[0]), null);
  assert.ok(tabCloseBtn(tabEls()[1]), 'extra local boards get a close button');

  // leave content on the new board, then click the own tab
  state.elements = { N: { id: 'N', type: 'note', text: 'board two', x: 0, y: 0, w: 10, h: 10, rev: 1 } };
  persist();
  tabEls()[0]._listeners.get('click').at(-1)({});
  assert.equal(getNetworkState().boardId, own, 'clicking the own tab switches back');
  assert.deepEqual(tabActive(), [own]);
  assert.equal(shim.dom.getElementById('board-address').value, own);
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:' + newId)).N.text, 'board two', 'board two snapshot kept');
});

test('UUID tabs: closing the active tab switches to a neighbour and keeps the local snapshot', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-uuid');
  initNetwork();
  shim.dom.getElementById('board-new-btn')._listeners.get('click').at(-1)();
  const second = getNetworkState().boardId;
  state.elements = { S: { id: 'S', type: 'note', text: 'keep me', x: 0, y: 0, w: 10, h: 10, rev: 1 } };
  persist();
  navigateToBoard('friend-uuid');
  assert.deepEqual(tabIds(), ['own-uuid', second, 'friend-uuid']);
  assert.deepEqual(tabActive(), ['friend-uuid']);

  // close the active foreign tab → falls back to the tab on its left
  tabCloseBtn(tabEls()[2])._listeners.get('click').at(-1)({ stopPropagation() {} });
  assert.equal(getNetworkState().boardId, second, 'active close moves to the left neighbour');
  assert.deepEqual(tabIds(), ['own-uuid', second]);
  assert.deepEqual(tabActive(), [second]);

  // close the active second board → falls back to own, snapshot still on disk
  tabCloseBtn(tabEls()[1])._listeners.get('click').at(-1)({ stopPropagation() {} });
  assert.equal(getNetworkState().boardId, 'own-uuid');
  assert.deepEqual(tabIds(), ['own-uuid']);
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:' + second)).S.text, 'keep me',
    'closing a tab never deletes the local board snapshot');
  assert.ok(listLocalBoards('own-uuid').some(b => b.id === second), 'board remains in the local list');
  assert.equal(isMyBoard(second, 'own-uuid'), true, 'created board is still owned/hosted when reopened');
  assert.deepEqual(JSON.parse(localStorage.getItem('wb-open-tabs')), ['own-uuid']);

  // reopening by UUID brings the tab back, appended after own
  navigateToBoard(second);
  assert.deepEqual(tabIds(), ['own-uuid', second]);
  assert.deepEqual(tabActive(), [second]);
  assert.equal(JSON.parse(localStorage.getItem('wb-elements-v2:' + second)).S.text, 'keep me');
});

test('UUID tabs: closing an inactive tab keeps the current board and removes only that tab', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-uuid');
  initNetwork();
  shim.dom.getElementById('board-new-btn')._listeners.get('click').at(-1)();
  const second = getNetworkState().boardId;
  navigateToBoard('friend-uuid');
  assert.deepEqual(tabIds(), ['own-uuid', second, 'friend-uuid']);

  // closing the own tab is a no-op (pinned)
  const ownTab = tabEls()[0];
  assert.equal(tabCloseBtn(ownTab), null);
  navigateToBoard('friend-uuid'); // no-op same board

  // close inactive "second"
  const secondTab = tabEls()[1];
  tabCloseBtn(secondTab)._listeners.get('click').at(-1)({ stopPropagation() {} });
  assert.deepEqual(tabIds(), ['own-uuid', 'friend-uuid']);
  assert.equal(getNetworkState().boardId, 'friend-uuid', 'closing an inactive tab does not switch boards');
  assert.ok(localStorage.getItem('wb-elements-v2:' + second), 'closed board snapshot stays local');
});

test('UUID tabs: address bar visit adds a tab; first upgrade adopts existing local boards; closed tabs stay closed after reload', () => {
  resetEnv();
  localStorage.setItem('wb-peer-id', 'own-uuid');
  localStorage.setItem('wb-elements-v2:own-uuid', '{}');
  localStorage.setItem('wb-elements-v2:visited-board', '{}');
  localStorage.setItem('wb-elements-v2:mine-board', '{}');
  localStorage.setItem('wb-my-boards', JSON.stringify(['mine-board']));
  // no wb-open-tabs key yet → upgrade adopts every local board, own first, created before visited
  initNetwork();
  assert.deepEqual(tabIds(), ['own-uuid', 'mine-board', 'visited-board']);

  const input = shim.dom.getElementById('board-address');
  const keydown = input._listeners.get('keydown').at(-1);
  input.value = 'friend-uuid';
  keydown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(tabIds(), ['own-uuid', 'mine-board', 'visited-board', 'friend-uuid']);
  assert.deepEqual(tabActive(), ['friend-uuid'], 'visiting another UUID opens it as the active tab');

  // close the active friend tab, then reload: the closed tab must not be auto-adopted again
  const friendTab = tabEls().at(-1);
  tabCloseBtn(friendTab)._listeners.get('click').at(-1)({ stopPropagation() {} });
  assert.deepEqual(tabIds(), ['own-uuid', 'mine-board', 'visited-board']);
  assert.deepEqual(tabActive(), ['visited-board'], 'closing the active tab moves to its left neighbour');
  shim.window.location.hash = '';
  initNetwork();
  assert.deepEqual(tabIds(), ['own-uuid', 'mine-board', 'visited-board'], 'closed tab stays closed after reload');
  assert.deepEqual(tabActive(), ['own-uuid']);

  // stored open tabs survive reload and the hash board becomes the active tab
  localStorage.setItem('wb-open-tabs', JSON.stringify(['own-uuid', 'mine-board']));
  shim.window.location.hash = '#mine-board';
  try {
    initNetwork();
    assert.deepEqual(tabIds(), ['own-uuid', 'mine-board']);
    assert.deepEqual(tabActive(), ['mine-board']);
  } finally {
    shim.window.location.hash = '';
  }
});

test.skip('modal interactive behaviour (BROWSER-ONLY)', () => {});
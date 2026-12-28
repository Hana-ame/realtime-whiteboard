/**
 * PeerJS WebRTC P2P Mesh & UUID-Board Synchronization Layer
 *
 * Board addressing model:
 *   - Every board is a UUID. The URL hash is `#<uuid>`; localStorage keeps one
 *     snapshot per UUID (`wb-elements-v2:<uuid>`), so one browser can keep many
 *     local boards.
 *   - The user's own UUID is this browser's home board. Opening it hosts the
 *     PeerJS peer under that exact id, so others can visit it by typing the
 *     UUID in their address bar (or opening the share URL).
 *   - Opening any other UUID adds the tab as a guest: it connects to that
 *     UUID's host when online, merges state in both directions, and keeps
 *     working against its local snapshot when the host is offline.
 *   - One single address bar mirrors the current UUID: type another UUID (or
 *     paste a share URL) and press Enter to switch/visit; the copy button
 *     copies the share URL; the + button creates a fresh local board UUID.
 *
 * The mesh retains the previous reliability work: connection lifecycle guard,
 * BoundedSet deduplication, 48KB chunking, CRDT + tombstone merge, and
 * throttled cursor/element broadcasts.
 * @module network
 */

import { Peer } from 'peerjs';
import {
  state, peers, peerId, peerName, peerColor, persist, removeEl,
  setPersistKey, setSelfPeerId, tombstones, recordTombstone, clearHistory,
} from './state.js';
import {
  uuidv4, normalizeBoardInput, getOwnBoardId, getHashBoardId, setHashBoardId,
  boardStorageKey, readBoard, listLocalBoards, migrateLegacyBoard, boardShareUrl,
  isMyBoard, addMyBoard, addOpenTab, removeOpenTab, getOpenTabIds, ensureOpenTabs,
} from './boards.js';
import { uid, toast, deepCopy, BoundedSet } from './utils.js';
import { requestRender, clearImageCache, clearAllImageCache } from './renderer.js';
import { beats, sanitizeElement, mergeConcurrentDragProps, applyLiveMoveGeometry } from './crdt.js';
import { bus, EVENTS } from './events.js';

export const NET_STATUS = Object.freeze({
  CONNECTING: 'connecting',
  ONLINE_SOLO: 'online_solo',
  COLLABORATING: 'collaborating',
  RECONNECTING: 'reconnecting',
  OFFLINE: 'offline',
});

let peer = null;
let myId = null;            // our PeerJS id once open (own UUID when hosting, g-<uuid> as guest)
let ownBoardId = null;      // stable UUID of this browser's home board
let currentBoardId = null;  // UUID of the board currently open (#<uuid>)
let hosting = true;         // currentBoardId === ownBoardId (this tab is the host)
let netEpoch = 0;           // invalidates callbacks from a torn-down peer
let _offlineNotified = false;
const _timers = [];
const conns = {};
const seen = new BoundedSet(4000);
let lastCursor = 0;
const _bcache = {};

const STALE_CONN_MS = 20000;
const CHUNK_THRESHOLD = 48 * 1024; // 48 KB threshold for WebRTC DataChannel framing
const CHUNK_SIZE = 32 * 1024;      // 32 KB per chunk
const CHUNK_TTL_MS = 30000;
const incomingChunks = new Map();  // chunkId -> { parts: string[], received: number, total: number, ts: number }

// References to registered DOM/window listeners so repeated initNetwork() calls
// (e.g. in test suites) replace rather than stack duplicate handlers.
let _boundHashChange = null;
let _boundBeforeUnload = null;
let _boundAddressKeydown = null;
let _boundAddressFocus = null;
let _boundAddressChange = null;
let _boundCopyClick = null;
let _boundNewClick = null;

/**
 * Safely detach and close a connection, removing its entry from `conns` and `peers`.
 * Handles PeerJS 1.5.x quirk where `close()` on a never-opened connection does
 * not emit `'close'` and `peer-unavailable` does not clean up internal state.
 * @param {string} id
 */
function dropConn(id) {
  const c = conns[id];
  if (c) {
    c._detached = true;
    try { c.close(); } catch (e) {}
    delete conns[id];
  }
  if (peers[id]) delete peers[id];
  updateNetUI();
  updatePresence();
  requestRender();
}

function pruneStaleConns() {
  const now = Date.now();
  for (const id in conns) {
    if (!conns[id]._opened && now - (conns[id]._ts || now) > STALE_CONN_MS) {
      dropConn(id);
    }
  }
  for (const [cid, entry] of incomingChunks.entries()) {
    if (now - entry.ts > CHUNK_TTL_MS) {
      incomingChunks.delete(cid);
    }
  }
}

function notifyGuestOffline() {
  if (_offlineNotified) return;
  _offlineNotified = true;
  toast('对方不在线，已打开本地画板');
  updateNetUI();
}

/**
 * Connect to a remote peer ID
 * @param {string} remoteId
 * @param {boolean} [manual=false] Whether initiated directly by user action (toast on not-ready)
 */
export function connectToPeer(remoteId, manual = false) {
  if (!remoteId || remoteId === myId) return false;
  if (!peer || !myId || !peer.open) {
    if (manual) toast('网络服务尚未就绪');
    return false;
  }
  if (conns[remoteId] && !conns[remoteId]._opened) {
    dropConn(remoteId);
  }
  if (conns[remoteId]) return true;

  let c = null;
  try {
    c = peer.connect(remoteId, { reliable: true });
  } catch (e) {
    return false;
  }
  if (!c) return false;
  setupConn(c, true);
  updateNetUI();
  return true;
}

/**
 * Return current network diagnostics / status snapshot
 */
export function getNetworkState() {
  const openPeers = Object.keys(conns).filter(id => conns[id] && conns[id]._opened);
  return {
    myId,
    ownBoardId,
    boardId: currentBoardId,
    hosting,
    activeRoomId: hosting ? null : currentBoardId,
    connectedPeers: openPeers,
    signalingOpen: Boolean(peer && peer.open),
    persistable: state.persistable,
  };
}

function bootPeer(id, retries) {
  const epoch = netEpoch;
  let p;
  try {
    p = new Peer(id);
  } catch (e) {
    toast('无法创建网络连接');
    return;
  }
  peer = p;

  p.on('open', id2 => { if (epoch === netEpoch) onPeerOpen(id2); });

  p.on('connection', conn => { if (epoch === netEpoch) setupConn(conn, false); });

  p.on('error', err => {
    if (!err || epoch !== netEpoch) return;
    if (err.type === 'peer-unavailable') {
      const m = String(err.message || '').match(/peer ([\w.-]+)/);
      const target = m ? m[1] : currentBoardId;
      if (target) {
        const wasGuestHostLink = !hosting && target === currentBoardId;
        dropConn(target);
        if (wasGuestHostLink) notifyGuestOffline();
      }
      return;
    }
    if (err.type === 'unavailable-id') {
      try { p.destroy(); } catch (e) {}
      if (epoch !== netEpoch) return;
      if (retries > 0) {
        toast('画板 UUID 正在初始化，重试中…');
        setTimeout(() => {
          if (epoch === netEpoch) bootPeer(id, retries - 1);
        }, 1200);
      } else if (hosting) {
        // The same UUID is already hosted by another tab/window on this
        // machine: join it as a guest over the same address instead of
        // inventing a new room id.
        hosting = false;
        toast('此画板已在其他窗口在线，以访客身份加入');
        bootPeer('g-' + uuidv4(), 0);
      }
      return;
    }
    toast('网络提示: ' + err.type);
  });

  p.on('disconnected', () => {
    if (epoch === netEpoch && peer === p && !p.destroyed) {
      try { p.reconnect(); } catch (e) {}
    }
  });
  return p;
}

function onPeerOpen(id) {
  myId = id;
  setSelfPeerId(id);
  updateAddressBar();
  updateNetUI();
  broadcast({ t: 'presence', name: peerName, color: peerColor });

  if (hosting) {
    toast('已上线，把地址栏的 UUID 发给对方即可访问');
  } else {
    toast('正在访问画板…');
    connectToPeer(currentBoardId, true);
  }
}

/** Tear down the current PeerJS peer and all mesh connections. */
function teardownNetwork() {
  netEpoch++;
  for (const id of Object.keys(conns)) {
    const c = conns[id];
    if (!c) continue;
    c._detached = true;
    try { c.close(); } catch (e) {}
    delete conns[id];
  }
  for (const k of Object.keys(peers)) delete peers[k];
  if (peer) {
    const p = peer;
    peer = null;
    try { p.destroy(); } catch (e) {}
  }
  for (const t of _timers.splice(0)) {
    try { clearInterval(t); } catch (e) {}
  }
  myId = null;
  setSelfPeerId(null);
  incomingChunks.clear();
}

function bootForBoard() {
  if (hosting) {
    // Host the current board's UUID itself (own UUID, or a local board created here).
    bootPeer(currentBoardId, 3);
  } else {
    // A guest must not claim the board UUID itself; use an ephemeral prefixed id.
    bootPeer('g-' + uuidv4(), 0);
  }
}

/**
 * Switch to another UUID board: snapshot the current board, load (or create)
 * the target board's local snapshot, then host it (own UUID) or join as guest.
 * @param {string} rawId
 * @returns {boolean} whether the board changed
 */
export function switchBoard(rawId) {
  const nextId = normalizeBoardInput(rawId);
  if (!nextId || nextId === currentBoardId) return false;

  // 1) Snapshot the board we are leaving under its own UUID key.
  if (currentBoardId) persist();
  // 2) Drop the old peer graph; every board gets a fresh connection context.
  teardownNetwork();

  // 3) Route local storage to the new board and load (or create) its snapshot.
  currentBoardId = nextId;
  hosting = isMyBoard(nextId, ownBoardId);
  addOpenTab(nextId); // opening a board (new, visited or restored) shows it as a tab
  setPersistKey(boardStorageKey(nextId));
  state.persistable = true;
  const stored = readBoard(nextId);
  state.elements = stored || {};
  state.selectedId = null;
  state.selectedIds = new Set();
  state.hoverId = null;
  state.marquee = null;
  state.editingId = null;
  state.drag = null;
  state.connectFrom = null;
  state.__mut++;
  clearHistory();
  clearAllImageCache();
  persist(); // materialize a new local board so it appears in the address-bar list

  // 4) Keep URL hash + address bar in sync.
  if (getHashBoardId() !== nextId) setHashBoardId(nextId, false);
  _offlineNotified = false;
  updateAddressBar(true);
  updateNetUI();
  updatePresence();
  requestRender();

  // 5) Host our own UUID; otherwise connect as a guest to the UUID's host.
  bootForBoard();
  return true;
}

/**
 * Navigate to a board UUID (address bar Enter, new-board button, etc.).
 * Pushes a history entry so browser Back returns to the previous board.
 * @param {string} rawId
 */
export function navigateToBoard(rawId) {
  const id = normalizeBoardInput(rawId);
  if (!id || id === currentBoardId) return false;
  setHashBoardId(id, false); // push history entry (fires hashchange async; switch synchronously below)
  switchBoard(id);           // the later hashchange event sees currentBoardId === id and no-ops
  return true;
}

function commitAddressInput() {
  const input = document.getElementById('board-address');
  if (!input) return;
  const id = normalizeBoardInput(input.value);
  if (!id) {
    toast('请输入合法的画板 UUID');
    input.value = currentBoardId || '';
    return;
  }
  if (id === currentBoardId) {
    input.value = currentBoardId;
    return;
  }
  if (!navigateToBoard(id)) input.value = currentBoardId || '';
}

function refreshBoardList() {
  const list = document.getElementById('board-list');
  if (!list) return;
  const boards = listLocalBoards(ownBoardId);
  if (ownBoardId && !boards.some(b => b.own)) boards.unshift({ id: ownBoardId, count: 0, own: true });
  list.innerHTML = '';
  for (const b of boards) {
    const opt = document.createElement('option');
    opt.value = b.id;
    opt.label = b.own ? '我的画板' : b.mine ? `我的画板 · ${b.count} 个元素` : `${b.count} 个元素`;
    list.appendChild(opt);
  }
}

function updateAddressBar(force = false) {
  const input = document.getElementById('board-address');
  if (input) {
    if (force || document.activeElement !== input) input.value = currentBoardId || '';
  }
  refreshBoardList();
  refreshBoardTabs();
}

/**
 * Close a board tab. The own board tab is pinned. Closing any other tab only
 * removes it from the tab strip — its local snapshot stays on disk and can be
 * reopened from the address-bar list or by visiting its UUID again. Closing
 * the active tab moves to the neighbour on the right (or left / own board).
 * @param {string} id
 */
function closeBoardTab(id) {
  if (!id || id === ownBoardId) return;
  const before = getOpenTabIds();
  const idx = before.indexOf(id);
  const remaining = removeOpenTab(id);
  if (id === currentBoardId) {
    const nextIdx = Math.min(idx < 0 ? 0 : idx, Math.max(0, remaining.length - 1));
    const target = remaining[nextIdx] || ownBoardId;
    if (target && target !== currentBoardId) {
      navigateToBoard(target);
      return;
    }
  }
  refreshBoardTabs();
}

/**
 * Render the UUID tab strip under the topbar: one compact tab per open local
 * board, labelled with the short UUID (full UUID + board kind + element count
 * in the tooltip). Own board is pinned first, non-own tabs have a × close
 * button, and the active board is highlighted.
 */
function refreshBoardTabs() {
  const el = document.getElementById('board-tabs');
  if (!el) return;
  const tabs = ownBoardId ? ensureOpenTabs(ownBoardId, currentBoardId) : getOpenTabIds();
  el.innerHTML = '';
  for (const id of tabs) {
    const own = id === ownBoardId;
    const mine = isMyBoard(id, ownBoardId);
    const active = id === currentBoardId;
    const tab = document.createElement('div');
    tab.className = 'board-tab' + (active ? ' active' : '') + (own ? ' own' : '');
    tab.dataset.boardId = id;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
    tab.tabIndex = 0;
    const kind = own ? '我的画板' : mine ? '本地画板' : '访客画板';
    const setTabTitle = () => {
      const snap = readBoard(id);
      const count = snap ? Object.keys(snap).length : 0;
      tab.title = kind + ' · ' + id + ' · ' + count + ' 个元素';
    };
    setTabTitle();
    // Refresh the element count when hovered so it never stays stale while drawing.
    tab.addEventListener('mouseenter', setTabTitle);

    const dot = document.createElement('span');
    dot.className = 'board-tab-dot';
    tab.appendChild(dot);

    const label = document.createElement('span');
    label.className = 'board-tab-label';
    label.textContent = id.slice(0, 8);
    tab.appendChild(label);

    const activate = () => { if (id !== currentBoardId) navigateToBoard(id); };
    tab.addEventListener('click', activate);
    tab.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (e.preventDefault) e.preventDefault();
        activate();
      }
    });

    if (!own) {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'board-tab-close';
      close.textContent = '×';
      close.title = '关闭标签页（本地画板保留）';
      close.setAttribute('aria-label', '关闭标签页 ' + id.slice(0, 8));
      close.addEventListener('click', e => {
        if (e && e.stopPropagation) e.stopPropagation();
        closeBoardTab(id);
      });
      tab.appendChild(close);
    }
    el.appendChild(tab);
  }
  try {
    const activeTab = typeof el.querySelector === 'function' ? el.querySelector('.board-tab.active') : null;
    if (activeTab && typeof activeTab.scrollIntoView === 'function') {
      activeTab.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  } catch (_) {}
}

function bindBoardAddressUI() {
  const input = document.getElementById('board-address');
  if (input) {
    if (_boundAddressKeydown) input.removeEventListener('keydown', _boundAddressKeydown);
    _boundAddressKeydown = e => {
      if (e.key === 'Enter') {
        if (e.preventDefault) e.preventDefault();
        commitAddressInput();
      } else if (e.key === 'Escape') {
        input.value = currentBoardId || '';
        if (input.blur) input.blur();
      }
    };
    input.addEventListener('keydown', _boundAddressKeydown);

    if (_boundAddressFocus) input.removeEventListener('focus', _boundAddressFocus);
    _boundAddressFocus = () => {
      refreshBoardList();
      try { if (input.select) input.select(); } catch (e) {}
    };
    input.addEventListener('focus', _boundAddressFocus);

    if (_boundAddressChange) input.removeEventListener('change', _boundAddressChange);
    _boundAddressChange = () => commitAddressInput();
    input.addEventListener('change', _boundAddressChange);
  }

  const copyBtn = document.getElementById('board-copy-btn');
  if (copyBtn) {
    if (_boundCopyClick) copyBtn.removeEventListener('click', _boundCopyClick);
    _boundCopyClick = () => {
      const url = boardShareUrl(currentBoardId || ownBoardId);
      const clip = typeof navigator !== 'undefined' && navigator.clipboard;
      if (clip && clip.writeText) {
        clip.writeText(url).then(() => toast('已复制画板链接')).catch(() => toast(url));
      } else {
        toast(url);
      }
    };
    copyBtn.addEventListener('click', _boundCopyClick);
  }

  const newBtn = document.getElementById('board-new-btn');
  if (newBtn) {
    if (_boundNewClick) newBtn.removeEventListener('click', _boundNewClick);
    _boundNewClick = () => {
      const newId = uuidv4();
      addMyBoard(newId); // created here → this device hosts it when open
      if (navigateToBoard(newId)) toast('已新建本地画板 ' + newId.slice(0, 8));
    };
    newBtn.addEventListener('click', _boundNewClick);
  }
}

export function initNetwork() {
  teardownNetwork();
  seen.clear();
  incomingChunks.clear();
  _offlineNotified = false;

  ownBoardId = getOwnBoardId();
  const fromHash = getHashBoardId();
  currentBoardId = fromHash || ownBoardId;
  if (!fromHash) setHashBoardId(ownBoardId, true); // URL shows your own UUID from the first visit
  hosting = isMyBoard(currentBoardId, ownBoardId);
  setPersistKey(boardStorageKey(currentBoardId));
  state.persistable = true;
  if (hosting) migrateLegacyBoard(ownBoardId);
  ensureOpenTabs(ownBoardId, currentBoardId);

  updateAddressBar(true);

  if (_boundHashChange) window.removeEventListener('hashchange', _boundHashChange);
  _boundHashChange = () => {
    const fromUrl = getHashBoardId();
    if (!fromUrl) setHashBoardId(ownBoardId, true);
    const target = fromUrl || ownBoardId;
    if (target !== currentBoardId) switchBoard(target);
  };
  window.addEventListener('hashchange', _boundHashChange);

  bindBoardAddressUI();

  bootForBoard();

  _timers.push(setInterval(() => {
    if (peer && peer.open) {
      broadcast({ t: 'presence', name: peerName, color: peerColor });
    }
  }, 4000));

  if (_boundBeforeUnload) window.removeEventListener('beforeunload', _boundBeforeUnload);
  _boundBeforeUnload = () => {
    broadcast({ t: 'leave' });
    if (peer) try { peer.destroy(); } catch (e) {}
  };
  window.addEventListener('beforeunload', _boundBeforeUnload);

  _timers.push(setInterval(() => {
    const now = performance.now();
    let changed = false;
    for (const id in peers) {
      if (now - peers[id].last > 12000) {
        delete peers[id];
        changed = true;
      }
    }
    if (changed) {
      updatePresence();
      requestRender();
    }
    pruneStaleConns();
    // Guest: quietly retry the host UUID until it comes online.
    if (!hosting && peer && peer.open && myId && currentBoardId && currentBoardId !== myId && !conns[currentBoardId]) {
      connectToPeer(currentBoardId, false);
    }
  }, 5000));
}

function setupConn(conn, isInitiator = false) {
  const prev = conns[conn.peer];
  if (prev && prev !== conn) {
    prev._detached = true;
    if (!prev._opened) {
      try { prev.close(); } catch (e) {}
    }
  }

  conns[conn.peer] = conn;
  conn._opened = false;
  conn._detached = false;
  conn._ts = Date.now();

  conn.on('open', () => {
    if (conn._detached) return;
    conn._opened = true;
    if (!hosting && conn.peer === currentBoardId) {
      _offlineNotified = false;
      toast('已连接画板，实时同步中');
    }
    updateNetUI();

    const existingPeers = Object.keys(conns).filter(p => p !== conn.peer && conns[p]._opened);
    if (existingPeers.length > 0) {
      sendOnConn(conn, { t: 'peer_list', list: existingPeers });
    }

    if (isInitiator) {
      // Include our local snapshot so a board cached offline on this device
      // merges both ways when the host comes online again.
      sendOnConn(conn, {
        t: 'request',
        elements: state.elements,
        tombstones: Array.from(tombstones),
      });
    }
    broadcast({ t: 'presence', name: peerName, color: peerColor });
  });

  conn.on('data', m => {
    if (!m || conn._detached) return;
    if (m.t === 'chunk') {
      handleChunk(m, conn);
      return;
    }
    if (m.mid) {
      if (seen.has(m.mid)) return;
      seen.add(m.mid);
    }
    handleMsg(m, conn);
    relay(m, conn.peer);
  });

  conn.on('close', () => {
    if (conn._detached || (conns[conn.peer] && conns[conn.peer] !== conn)) return;
    const wasOpened = conn._opened;
    delete conns[conn.peer];
    delete peers[conn.peer];
    updateNetUI();
    updatePresence();
    requestRender();
    if (wasOpened && !hosting && conn.peer === currentBoardId) notifyGuestOffline();
  });

  conn.on('error', () => {
    if (conn._detached || (conns[conn.peer] && conns[conn.peer] !== conn)) return;
    if (!conn._opened) dropConn(conn.peer);
  });
}

function handleChunk(m, conn) {
  const { chunkId, idx, total, data } = m;
  if (!chunkId || typeof idx !== 'number' || typeof total !== 'number' || total <= 0 || total > 512) return;
  let entry = incomingChunks.get(chunkId);
  if (!entry) {
    entry = { parts: new Array(total), received: 0, total, ts: Date.now() };
    incomingChunks.set(chunkId, entry);
  }
  if (idx >= 0 && idx < total && entry.parts[idx] === undefined) {
    entry.parts[idx] = data;
    entry.received++;
    entry.ts = Date.now();
  }
  if (entry.received === entry.total) {
    incomingChunks.delete(chunkId);
    try {
      const fullMsg = JSON.parse(entry.parts.join(''));
      if (fullMsg.mid) {
        if (seen.has(fullMsg.mid)) return;
        seen.add(fullMsg.mid);
      }
      handleMsg(fullMsg, conn);
      relay(fullMsg, conn.peer);
    } catch (e) {}
  }
}

/**
 * Send a message over a single DataConnection, automatically chunking if the
 * serialized payload exceeds `CHUNK_THRESHOLD` (e.g. high-res base64 images).
 * Normal messages are passed directly as plain objects so mocks and small
 * messages incur zero serialization overhead.
 */
function sendOnConn(conn, msg) {
  if (!conn || !conn.open) return;
  try {
    // Serialize heavy payloads (any state sync/request snapshot, or an image
    // upsert) so chunking is decided by the real serialized size.
    const mightBeLarge =
      (msg.t === 'upsert' && msg.el && msg.el.type === 'image' && msg.el.dataUrl) ||
      msg.t === 'state' ||
      (msg.t === 'request' && msg.elements);

    if (mightBeLarge) {
      const raw = JSON.stringify(msg);
      if (raw.length > CHUNK_THRESHOLD) {
        const chunkId = uid();
        const total = Math.ceil(raw.length / CHUNK_SIZE);
        for (let i = 0; i < total; i++) {
          conn.send({
            t: 'chunk',
            chunkId,
            idx: i,
            total,
            data: raw.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
          });
        }
        return;
      }
    }
    conn.send(msg);
  } catch (e) {}
}

export function broadcast(msg) {
  msg.from = peerId;
  msg.pid = myId;
  sendLocal(msg);
}

function sendLocal(msg) {
  if (!msg.mid) msg.mid = uid();
  seen.add(msg.mid);
  for (const id in conns) {
    if (conns[id].open) {
      sendOnConn(conns[id], msg);
    }
  }
}

function relay(msg, exceptId) {
  for (const id in conns) {
    if (id !== exceptId && conns[id].open) {
      sendOnConn(conns[id], msg);
    }
  }
}

function applyRemoteTombstone(id, rev) {
  if (!id) return;
  const r = Math.max(1, Number(rev) || 0, tombstones.get(id) || 0);
  tombstones.set(id, r);
  const cur = state.elements[id];
  if (cur && (Number(cur.rev) || 0) <= r) {
    if (cur.type === 'image') clearImageCache(id);
    clearThrottled(id);
    delete state.elements[id];
    if (state.selectedId === id) state.selectedId = null;
    if (state.editingId === id) state.editingId = null;
  }
}

/** Merge a snapshot sent by a guest on connect (tombstones + elements). */
function mergeIncomingSnapshot(m) {
  if (Array.isArray(m.tombstones)) {
    for (const t of m.tombstones) {
      if (Array.isArray(t) && typeof t[0] === 'string' && t[0]) {
        applyRemoteTombstone(t[0], t[1]);
      } else if (typeof t === 'string' && t) {
        applyRemoteTombstone(t, 1);
      }
    }
  }
  const incoming = m.elements || {};
  for (const id in incoming) {
    const el = sanitizeElement(incoming[id], m.pid);
    if (!el) continue;
    const delRev = tombstones.get(id) || 0;
    if (delRev > 0 && (el.rev || 0) <= delRev) continue;
    const cur = state.elements[id];
    if (!cur || beats(el, cur)) {
      state.elements[id] = el;
      if (delRev > 0) tombstones.delete(id);
    }
  }
  state.__mut++;
  persist();
  requestRender();
}

function handleMsg(m, conn) {
  if (m.t === 'upsert') {
    const el = sanitizeElement(m.el, m.pid);
    if (!el) return;
    const delRev = tombstones.get(el.id) || 0;
    if (delRev > 0 && (el.rev || 0) <= delRev) return;
    const cur = state.elements[el.id];

    // If local user is dragging this exact element, accept concurrent style/text
    // updates while preserving local drag coordinates
    if (state.drag && state.drag.id === el.id) {
      if (mergeConcurrentDragProps(cur, el)) {
        if (delRev > 0 && (el.rev || 0) > delRev) tombstones.delete(el.id);
        persist();
        requestRender();
      }
      return;
    }

    // Preserve local cached dataUrl when receiving a stripped live-move frame
    if (cur && cur.type === 'image' && cur.dataUrl && !el.dataUrl) {
      el.dataUrl = cur.dataUrl;
    }

    if (!cur || el._isLiveMove || beats(el, cur)) {
      if (el._isLiveMove && cur) {
        if (!applyLiveMoveGeometry(cur, el)) return;
      } else {
        state.__mut++;
        state.elements[el.id] = el;
      }
      if (delRev > 0) tombstones.delete(el.id);
      if (!el._isLiveMove) persist();
      bus.emit(EVENTS.SELECTION_CHANGED, state.selectedId);
      requestRender();
    }
  } else if (m.t === 'delete') {
    if (m.id) {
      recordTombstone(m.id, m.rev || 0);
      if (state.elements[m.id]) {
        clearThrottled(m.id);
        removeEl(m.id, false);
        persist();
        requestRender();
      }
    }
  } else if (m.t === 'state') {
    if (Array.isArray(m.tombstones)) {
      for (const t of m.tombstones) {
        if (Array.isArray(t) && typeof t[0] === 'string' && t[0]) {
          applyRemoteTombstone(t[0], t[1]);
        } else if (typeof t === 'string' && t) {
          applyRemoteTombstone(t, 1);
        }
      }
    }
    if (m.fullSync) {
      const dragId = state.drag && state.drag.id;
      const dragPos = dragId && state.elements[dragId]
        ? { x: state.elements[dragId].x, y: state.elements[dragId].y, rotation: state.elements[dragId].rotation }
        : null;
      const incoming = m.elements || {};

      for (const id in state.elements) {
        const cur = state.elements[id];
        const inc = incoming[id];
        if (cur.type === 'image' && (!inc || (inc.rev || 0) >= (cur.rev || 0))) {
          clearImageCache(id);
        }
      }
      for (const id in incoming) {
        const el = sanitizeElement(incoming[id], m.pid);
        if (!el) continue;
        const delRev = tombstones.get(id) || 0;
        if (delRev > 0 && (el.rev || 0) <= delRev) continue;
        const cur = state.elements[id];
        if (!cur || beats(el, cur)) {
          state.elements[id] = el;
          if (delRev > 0) tombstones.delete(id);
        }
      }
      if (dragId && dragPos && state.elements[dragId]) {
        state.elements[dragId].x = dragPos.x;
        state.elements[dragId].y = dragPos.y;
        if (dragPos.rotation !== undefined) state.elements[dragId].rotation = dragPos.rotation;
      }
    } else {
      for (const id in m.elements) {
        const el = sanitizeElement(m.elements[id], m.pid);
        if (!el) continue;
        const delRev = tombstones.get(id) || 0;
        if (delRev > 0 && (el.rev || 0) <= delRev) continue;
        const cur = state.elements[id];
        if (!cur || beats(el, cur)) {
          state.elements[id] = el;
          if (delRev > 0) tombstones.delete(id);
        }
      }
    }
    state.__mut++;
    persist();
    requestRender();
  } else if (m.t === 'request') {
    // A peer asking for the board state may carry its own offline snapshot:
    // merge it first so both sides converge, then reply with the merged state.
    if (m.elements || m.tombstones) mergeIncomingSnapshot(m);
    const syncPayload = {
      t: 'state',
      elements: state.elements,
      tombstones: Array.from(tombstones),
      fullSync: true,
    };
    if (conn && conn.open) {
      sendOnConn(conn, syncPayload);
    } else {
      broadcast(syncPayload);
    }
  } else if (m.t === 'cursor') {
    const who = m.pid || m.from;
    if (!who) return;
    peers[who] = { name: m.name, color: m.color, cursor: { x: m.x, y: m.y }, last: performance.now() };
    updatePresence();
    requestRender();
  } else if (m.t === 'presence') {
    const who = m.pid || m.from;
    if (!who) return;
    if (!peers[who]) peers[who] = { name: m.name, color: m.color, last: performance.now() };
    else {
      peers[who].name = m.name;
      peers[who].color = m.color;
      peers[who].last = performance.now();
    }
    updatePresence();
  } else if (m.t === 'leave') {
    delete peers[m.pid || m.from];
    updatePresence();
    requestRender();
  } else if (m.t === 'peer_list' && Array.isArray(m.list)) {
    m.list.forEach(otherPeerId => {
      if (otherPeerId && otherPeerId !== myId && !conns[otherPeerId]) {
        connectToPeer(otherPeerId, false);
      }
    });
  }
}

export function broadcastCursor(wp) {
  const now = performance.now();
  if (now - lastCursor < 45) return;
  lastCursor = now;
  broadcast({ t: 'cursor', name: peerName, color: peerColor, x: wp.x, y: wp.y });
}

export function clearThrottled(id) {
  const c = _bcache[id];
  if (c) {
    if (c.timer) clearTimeout(c.timer);
    delete _bcache[id];
  }
}

export function broadcastThrottled(el) {
  if (!el || !el.id) return;
  const now = performance.now();
  let c = _bcache[el.id];
  if (!c) {
    _bcache[el.id] = c = { lastTime: 0, timer: null, payload: null };
  }

  let payload;
  if (el.type === 'image' && el.dataUrl) {
    payload = { ...el };
    delete payload.dataUrl;
    payload._isLiveMove = true;
  } else {
    payload = deepCopy(el);
    payload._isLiveMove = true;
  }
  c.payload = payload;

  const interval = 25;
  const elapsed = now - c.lastTime;

  if (elapsed >= interval) {
    c.lastTime = now;
    if (c.timer) {
      clearTimeout(c.timer);
      c.timer = null;
    }
    broadcast({ t: 'upsert', el: c.payload });
    c.payload = null;
  } else if (!c.timer) {
    c.timer = setTimeout(() => {
      c.timer = null;
      c.lastTime = performance.now();
      if (c.payload && state.elements[c.payload.id]) {
        broadcast({ t: 'upsert', el: c.payload });
        c.payload = null;
      }
    }, interval - elapsed);
  }
}

function updateNetUI() {
  const openCount = Object.keys(conns).filter(id => conns[id] && conns[id]._opened).length;
  const dot = document.getElementById('board-status-dot');
  if (dot) {
    let cls = 'wait';
    let tip = '正在连接…';
    if (!peer || !peer.open) {
      cls = 'wait';
      tip = '正在连接…';
    } else if (hosting) {
      if (openCount > 0) { cls = 'online'; tip = `在线协作 · ${openCount} 位访客`; }
      else { cls = 'ready'; tip = '在线 · 等待他人用此 UUID 访问'; }
    } else if (openCount > 0) {
      cls = 'online';
      tip = '已连接画板主人';
    } else {
      cls = 'wait';
      tip = '对方不在线或连接中 · 本地画板';
    }
    dot.className = 'board-dot ' + cls;
    dot.title = tip;
  }
  bus.emit(EVENTS.NET_STATUS, {
    peers: openCount,
    persistable: state.persistable,
    activeRoomId: hosting ? null : currentBoardId,
    boardId: currentBoardId,
    hosting,
  });
}

export function updatePresence() {
  const box = document.getElementById('avatars');
  if (!box) return;
  const ids = Object.keys(peers).filter(id => id !== myId);
  const all = [{ id: peerId, name: peerName, color: peerColor, self: true }, ...ids.map(id => ({ id, ...peers[id] }))];
  box.innerHTML = '';
  all.slice(0, 6).forEach(p => {
    const d = document.createElement('div');
    d.className = 'av';
    d.style.background = p.color;
    d.title = p.name + (p.self ? '（你）' : '');
    d.textContent = p.name.slice(-2);
    box.appendChild(d);
  });
  const countEl = document.getElementById('online-count');
  if (countEl) countEl.textContent = all.length + ' 人在线';
  bus.emit(EVENTS.PRESENCE_CHANGED, all);
}
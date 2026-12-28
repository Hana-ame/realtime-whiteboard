/**
 * Board identity & routing.
 *
 * A board is addressed by a stable UUID:
 *   - the browser URL hash is `#<uuid>`;
 *   - localStorage keeps one snapshot per board at `wb-elements-v2:<uuid>`;
 *   - the user's own UUID (persisted in `wb-peer-id`, the legacy key name) is
 *     the home board — when it is open, this tab hosts the PeerJS peer with
 *     that exact id so others can visit it by typing the UUID;
 *   - any other UUID that is typed in the address bar becomes a local board
 *     too (one snapshot per UUID), and joins its host live if one is online.
 *
 * @module boards
 */

export const BOARD_KEY_PREFIX = 'wb-elements-v2:';
export const OWN_BOARD_KEY = 'wb-peer-id';
export const MY_BOARDS_KEY = 'wb-my-boards';
export const OPEN_TABS_KEY = 'wb-open-tabs';
const BOARD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * RFC 4122 v4 UUID. Uses crypto.randomUUID when available (HTTPS / Node 19+),
 * with a getRandomValues fallback for insecure contexts.
 * @returns {string}
 */
export function uuidv4() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    try { return c.randomUUID(); } catch (_) {}
  }
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(b);
  } else {
    for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  }
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** @param {unknown} id */
export function isValidBoardId(id) {
  return typeof id === 'string' && BOARD_ID_RE.test(id);
}

/**
 * Normalize whatever the user typed in the address bar into a board UUID.
 * Accepts a bare UUID, `#<uuid>`, the legacy `#room=<id>` form, or a full
 * share URL (`https://host/#<uuid>`).
 * @param {unknown} raw
 * @returns {string} valid board id, or '' when invalid
 */
export function normalizeBoardInput(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const h = u.hash.replace(/^#/, '');
      if (h) s = h;
      else if (u.searchParams.get('room')) s = u.searchParams.get('room');
      else s = u.pathname.replace(/\/+$/, '').split('/').pop() || '';
    } catch (_) {}
  }
  try { s = decodeURIComponent(s); } catch (_) {}
  s = s.trim().replace(/^#/, '').replace(/^room=/, '').trim();
  if (UUID_RE.test(s)) s = s.toLowerCase();
  return isValidBoardId(s) ? s : '';
}

/**
 * Return this browser's own board UUID, generating and persisting one on the
 * first visit. `wb-peer-id` is the legacy key name and keeps existing boards
 * and peer ids intact across the upgrade.
 * @returns {string}
 */
export function getOwnBoardId() {
  let id = '';
  try { id = localStorage.getItem(OWN_BOARD_KEY) || ''; } catch (_) {}
  if (!isValidBoardId(id)) {
    id = uuidv4();
    try { localStorage.setItem(OWN_BOARD_KEY, id); } catch (_) {}
  }
  return id;
}

/**
 * UUIDs of extra local boards created on this device ("+" in the address bar).
 * The own UUID is always yours too; boards you merely visit are not listed.
 * A board is hosted by you when it is yours (own UUID or created here);
 * otherwise the tab joins as a guest.
 * @returns {string[]}
 */
export function getMyBoardIds() {
  try {
    const arr = JSON.parse(localStorage.getItem(MY_BOARDS_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter(isValidBoardId) : [];
  } catch (_) {
    return [];
  }
}

export function isMyBoard(id, ownId) {
  if (!isValidBoardId(id)) return false;
  if (id === ownId) return true;
  return getMyBoardIds().includes(id);
}

export function addMyBoard(id) {
  if (!isValidBoardId(id)) return;
  const list = getMyBoardIds();
  if (list.includes(id)) return;
  list.push(id);
  try { localStorage.setItem(MY_BOARDS_KEY, JSON.stringify(list)); } catch (_) {}
}

/* ── Open board tabs ──────────────────────────────────────────────────────
 * The tab strip is browser-like: it records which boards are currently open
 * as tabs, in order. The own board is pinned first and cannot be closed.
 * Closing a tab removes it from this list only — the local snapshot and the
 * "my boards" entry stay, so the board can be reopened from the address bar
 * list or by entering its UUID again.
 */

/** @returns {string[]} */
export function getOpenTabIds() {
  try {
    const raw = localStorage.getItem(OPEN_TABS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return [...new Set(arr.filter(isValidBoardId))];
  } catch (_) {
    return [];
  }
}

/** @param {string[]} ids */
export function setOpenTabIds(ids) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).filter(isValidBoardId))];
  try { localStorage.setItem(OPEN_TABS_KEY, JSON.stringify(clean)); } catch (_) {}
  return clean;
}

export function addOpenTab(id) {
  if (!isValidBoardId(id)) return getOpenTabIds();
  const tabs = getOpenTabIds();
  if (!tabs.includes(id)) {
    tabs.push(id);
    return setOpenTabIds(tabs);
  }
  return tabs;
}

export function removeOpenTab(id) {
  return setOpenTabIds(getOpenTabIds().filter(x => x !== id));
}

/**
 * Initialize the open-tab list for a page load: the own board stays pinned
 * first, the current board is always included, and on the very first run of
 * the feature (no `wb-open-tabs` key yet) every local board already saved on
 * this device is adopted as a tab so nothing disappears after the upgrade.
 * @param {string} ownId
 * @param {string} [currentId]
 * @returns {string[]}
 */
export function ensureOpenTabs(ownId, currentId) {
  let raw = null;
  try { raw = localStorage.getItem(OPEN_TABS_KEY); } catch (_) {}
  let tabs;
  if (raw == null) {
    tabs = listLocalBoards(ownId).map(b => b.id);
  } else {
    tabs = getOpenTabIds();
  }
  if (isValidBoardId(ownId)) tabs = [ownId, ...tabs.filter(id => id !== ownId)];
  if (isValidBoardId(currentId) && !tabs.includes(currentId)) tabs.push(currentId);
  return setOpenTabIds(tabs);
}

/** Board UUID encoded in the URL hash, or '' when the hash is absent/invalid. */
export function getHashBoardId() {
  const hash = (typeof window !== 'undefined' && window.location && window.location.hash) || '';
  return normalizeBoardInput(String(hash).replace(/^#/, ''));
}

/**
 * Reflect a board UUID in the URL hash.
 * `replace=true` updates the address bar without adding a history entry (and
 * is a no-op when history.replaceState is unavailable, e.g. the test shim).
 * @param {string} id
 * @param {boolean} [replace=false]
 */
export function setHashBoardId(id, replace = false) {
  if (!isValidBoardId(id) || typeof window === 'undefined' || !window.location) return;
  const target = '#' + id;
  if (window.location.hash === target) return;
  if (replace) {
    const hist = window.history;
    if (hist && typeof hist.replaceState === 'function') {
      try { hist.replaceState(null, '', window.location.pathname + window.location.search + target); } catch (_) {}
    }
    return;
  }
  window.location.hash = id;
}

export function boardStorageKey(id) {
  return BOARD_KEY_PREFIX + id;
}

/**
 * Read a board snapshot from localStorage. Returns null when the board has
 * never been saved on this device (as opposed to an empty board `{}`).
 * @param {string} id
 * @returns {Record<string, object>|null}
 */
export function readBoard(id) {
  try {
    const raw = localStorage.getItem(boardStorageKey(id));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

export function writeBoard(id, elements) {
  try {
    localStorage.setItem(boardStorageKey(id), JSON.stringify(elements || {}));
  } catch (_) {}
}

/**
 * One-time migration of the pre-UUID storage into the own board UUID:
 * `wb-elements-v2:default` (drawn while the old signaling id was still
 * connecting) and the v1 single-board key.
 * @param {string} ownId
 */
export function migrateLegacyBoard(ownId) {
  if (readBoard(ownId)) {
    try { localStorage.removeItem(BOARD_KEY_PREFIX + 'default'); } catch (_) {}
    return;
  }
  const def = readBoard('default');
  if (def) {
    writeBoard(ownId, def);
    try { localStorage.removeItem(BOARD_KEY_PREFIX + 'default'); } catch (_) {}
    return;
  }
  try {
    const rawV1 = localStorage.getItem('wb-elements-v1');
    if (rawV1) {
      const v1 = JSON.parse(rawV1);
      if (v1 && typeof v1 === 'object') writeBoard(ownId, v1);
      localStorage.removeItem('wb-elements-v1');
    }
  } catch (_) {}
}

/**
 * Every board saved on this device, own board first.
 * @param {string} ownId
 * @returns {{id: string, count: number, own: boolean}[]}
 */
export function listLocalBoards(ownId) {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(BOARD_KEY_PREFIX)) continue;
      const id = key.slice(BOARD_KEY_PREFIX.length);
      if (!isValidBoardId(id)) continue;
      const data = readBoard(id);
      const own = id === ownId;
      out.push({ id, count: data ? Object.keys(data).length : 0, own, mine: own || isMyBoard(id, ownId) });
    }
  } catch (_) {}
  out.sort((a, b) => (Number(b.own) - Number(a.own)) || (Number(b.mine) - Number(a.mine)) || (b.count - a.count) || a.id.localeCompare(b.id));
  return out;
}

/**
 * Shareable URL of a board: current URL with the hash replaced by `#<uuid>`.
 * @param {string} id
 * @param {Location} [loc]
 */
export function boardShareUrl(id, loc = (typeof window !== 'undefined' ? window.location : null)) {
  const href = (loc && loc.href) || '';
  try {
    const u = new URL(href);
    u.hash = '#' + id;
    return u.toString();
  } catch (_) {
    return '#' + id;
  }
}
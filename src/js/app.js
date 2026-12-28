/**
 * Main application entry point
 * @module app
 */

import { state, persist, setDeps, setPersistKey } from './state.js';
import {
  getOwnBoardId, getHashBoardId, setHashBoardId, boardStorageKey, readBoard, migrateLegacyBoard,
} from './boards.js';
import { initRenderer, resize, requestRender, clearImageCache } from './renderer.js';
import { initInteraction } from './interaction.js';
import { initEditor } from './editor.js';
import { initNetwork, updatePresence, broadcast } from './network.js';
import { initToolbar, updateZoomLabel, updateDeleteBtn, fitToContent } from './toolbar.js';

setDeps(broadcast, requestRender, clearImageCache, updateDeleteBtn);

function bootstrapStorage() {
  const ownId = getOwnBoardId();
  let boardId = getHashBoardId();
  if (!boardId) {
    boardId = ownId;
    setHashBoardId(ownId, true); // no-op in test shim; updates URL without history entry in browsers
  }
  if (boardId === ownId) migrateLegacyBoard(ownId);

  setPersistKey(boardStorageKey(boardId));
  state.persistable = true;

  const stored = readBoard(boardId);
  state.elements = stored || {};
  if (!stored) persist(); // materialize the board's local snapshot key
}

function load() {
  bootstrapStorage();

  initRenderer();
  initInteraction();
  initEditor();
  initToolbar();
  initNetwork();

  window.addEventListener('resize', resize);

  resize();
  // Keep the initial view identical to the "100%" reset: world origin centred.
  state.view.scale = 1;
  state.view.x = state.W / 2;
  state.view.y = state.H / 2;
  updateZoomLabel();
  updatePresence();

  if (Object.keys(state.elements).length > 0) {
    fitToContent();
  }
  requestRender();
}

load();

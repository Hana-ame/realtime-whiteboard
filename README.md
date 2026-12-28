# Realtime Whiteboard

A real-time collaborative whiteboard application built with HTML5 Canvas, WebRTC (PeerJS), and an optional headless Go room daemon.

**Live demo (GitHub Pages):** https://hana-ame.github.io/realtime-whiteboard/

## Features
- **Infinite Canvas**: Smooth panning, cursor-anchored zooming, viewport culling, and interactive minimap
- **Intuitive Controls & Multi-Select**: Wheel/two-finger scroll pans, `Ctrl/Cmd+wheel` (or pinch) zooms around the pointer; Select mode drags a marquee on blank canvas, `Shift+Click` adds/removes selection, `Ctrl+A` selects all, and selected groups can be moved, duplicated (`Ctrl+D`), deleted (`Del`), nudged with arrows (`Shift` = 10px) or re-layered (`]` / `[`) in one undo step. Double-click blank canvas creates a note; right-click opens context menus for elements or blank canvas
- **Rich Elements**: Sticky notes (customizable font size, background/text opacity, rotation), freehand strokes (with RDP point simplification), rotation-aware directional connections, and images/animated GIFs (pure-JS frame decoder)
- **Floating HUD Layout**: 48px collaboration topbar with one single address bar, a slim 34px UUID tab strip directly below it (one tab per open local board), bottom-center tool dock (Select / Hand | Note / Pen / Connect / Image), top-center context property pill (shows `已选 N 项` for multi-selection, fades out when empty), bottom-left zoom capsule with collapsible `?` shortcut help, and bottom-right minimap
- **Collaborative Undo / Redo & Duplication**: Incremental CRDT delta propagation on `Ctrl+Z` / `Ctrl+Y` and one-click element duplication (`Ctrl+D`)
- **UUID Board Address Bar (multi-board locally)**:
  - Every board is a UUID. The URL hash is `#<uuid>` and the single topbar address bar mirrors it: type or paste another UUID (or a full share URL) and press Enter to switch/visit; the copy button copies the share URL; `+` creates a fresh local board UUID
  - First visit generates this browser's own UUID (also the PeerJS id hosted when your own board is open), so others visit you by typing that fixed UUID
  - Every UUID has its own localStorage snapshot (`wb-elements-v2:<uuid>`), so a browser keeps many boards locally; visiting another UUID joins its host live when online, merges both ways on connect, and keeps working offline against the local snapshot
  - Boards created here (`+`) are hosted by this device when open; duplicate tabs of the same UUID automatically fall back to guest mode on the same address
  - **UUID tabs**: open boards show as compact tabs (short 8-char UUID label, full UUID + kind + element count in the tooltip) in a strip under the topbar; click a tab to switch, `+` (or visiting another UUID / share link) appends a tab, the own board is pinned first with no close button, and `×` on other tabs removes just the tab (the local snapshot and "my boards" entry are kept, so it can be reopened from the address-bar list). Open tabs persist in `wb-open-tabs`, and the first run after the upgrade adopts all local boards already stored on the device
- **Resilient P2P Sync**:
  - Deterministic `(rev, cid)` LWW-Element-Set conflict resolution and tombstone sync
  - Sliding-window FIFO message deduplication (`BoundedSet`)
  - Connection glare protection and transparent 48 KB WebRTC DataChannel chunking/reassembly

## Architecture Overview
- `src/js/app.js`: Application bootstrap and storage migration
- `src/js/boards.js`: UUID board identity & routing (`#<uuid>` hash, per-UUID local snapshots, own/created board lists, open-tab list `wb-open-tabs`, legacy migration)
- `src/js/events.js`: Synchronous `EventBus` decoupling state, renderer, toolbar, and network layers
- `src/js/crdt.js`: Deterministic `(rev, cid)` conflict resolution, live-drag property merging, and undo/redo state diffing
- `src/js/geometry.js`: Pure 2D spatial math, rotation-aware hit testing, handle layout, and stroke simplification
- `src/js/state.js`: Central state store, board-scoped persistence, and collaborative undo/redo stack
- `src/js/network.js`: PeerJS mesh & UUID board hosting/guest lifecycle (single address bar, chunking, tombstone sync)
- `src/js/renderer.js`: Viewport-culled HTML5 Canvas renderer, lazy image queue, and GIF frame animator
- `src/js/interaction.js`: Pointer, touch (pinch-to-zoom), and keyboard interaction state machine
- `src/js/toolbar.js`: Tool switcher, context-sensitive property bar, and zoom/history controls
- `src/js/editor.js`: Transparent in-place note text editor overlay
- `src/js/gif.js`: Pure-JS GIF89a LZW frame decoder
- `src/js/utils.js`: Coordinate transforms, `BoundedSet`, and utilities
- `room-go/`: Headless Go PeerJS/WebRTC room server with versioned tombstones and ring-buffer relay deduplication

## Setup & Testing

1. Install dependencies:
   ```bash
   npm install
   ```

2. Run regression & unit test suite:
   ```bash
   npm test
   ```

3. Start the development server:
   ```bash
   npm run dev
   ```

4. Build for production:
   ```bash
   npm run build
   ```

## Deployment

- Pushing to `master` (or running the **Deploy GitHub Pages** workflow manually) builds the app in GitHub Actions (`npm ci`, `npm test`, `npm run build`) and force-publishes the static `dist/` output to the `gh-pages` branch.
- GitHub Pages serves https://hana-ame.github.io/realtime-whiteboard/ from the root of `gh-pages`.
- The Go room server is built and released separately by `.github/workflows/release-room.yml`.

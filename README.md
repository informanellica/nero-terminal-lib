# nero-terminal-lib

Transport-agnostic terminal core, extracted from **nero-terminal**.

It splits a terminal into three reusable, decoupled pieces so the same core can
be embedded in Electron apps (e.g. **nero-file-transfer**,
**vanilla-closedcode**) without dragging along an HTTP/socket.io server.

```
src/
  backend/pty-host.js          PtyHost      — node-pty wrapper (spawn/write/resize/onData/onExit)
  frontend/terminal-view.mjs   TerminalView — xterm.js wrapper (open/write/onInput/fit)   [ESM]
  transport/
    electron-main.js           attachPtyToIpc()       main process: PtyHost <-> IPC
    electron-preload.js         exposeTerminalBridge() preload:      window.terminalAPI
    electron-renderer.mjs       connectViewToBridge()  renderer:     TerminalView <-> bridge  [ESM]
```

The core knows nothing about transport. `PtyHost` just emits bytes and accepts
input; `TerminalView` just renders bytes and reports keystrokes. An adapter
carries bytes between them — here, **Electron IPC** (the original repo used
socket.io; the same `PtyHost`/`TerminalView` could front a socket.io adapter
for the web build).

xterm and node-pty are **peer dependencies** — the host app owns their versions
and (for node-pty, a native module) the Electron ABI rebuild.

## Embedding in an Electron app

**main process**
```js
const { ipcMain, BrowserWindow } = require('electron');
const { PtyHost } = require('nero-terminal-lib/backend');
const { attachPtyToIpc } = require('nero-terminal-lib/main');

const pty = new PtyHost({ cols: 100, rows: 30 /*, shell, cwd, env */ });
const t = attachPtyToIpc({ ptyHost: pty, ipcMain, webContents: win.webContents });
// win.on('closed', () => t.dispose());
```

**preload.js**
```js
const { contextBridge, ipcRenderer } = require('electron');
const { exposeTerminalBridge } = require('nero-terminal-lib/preload');
exposeTerminalBridge({ contextBridge, ipcRenderer }); // -> window.terminalAPI
```

**renderer (ESM/bundler)**
```js
import { TerminalView } from 'nero-terminal-lib/frontend';
import { connectViewToBridge } from 'nero-terminal-lib/renderer';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';

const view = new TerminalView({ Terminal, FitAddon });
view.open(document.getElementById('terminal'));
view.fitOnWindowResize();
connectViewToBridge(view); // uses window.terminalAPI
```

Multiple terminals (tabs) in one window: pass a unique `id` to `new PtyHost`'s
`attachPtyToIpc({ id })`, the bridge calls, and `connectViewToBridge(view, undefined, id)`.

## Try it

```bash
npm install
npm run rebuild   # build node-pty against Electron's ABI (@electron/rebuild)
npm run example   # opens an Electron window with a live shell
```

Headless backend check (no GUI, uses your system Node's node-pty):

```bash
npm run smoke
```

Requirements: a working `node-pty` native build (build tools / @electron/rebuild)
and xterm. Wire protocol over IPC (default channel prefix `terminal`):

| direction        | channel            | payload                  |
|------------------|--------------------|--------------------------|
| renderer → main  | `terminal:input`   | `{id, data}`             |
| renderer → main  | `terminal:resize`  | `{id, cols, rows}`       |
| main → renderer  | `terminal:data`    | `{id, data}`             |
| main → renderer  | `terminal:exit`    | `{id, exitCode, signal}` |

## Electron gotchas (learned while verifying)

- **`webPreferences.sandbox: false`** is required if your preload `require()`s the
  `nero-terminal-lib/preload` helper — sandboxed preloads (the default since
  Electron 20) can only require `electron`. Alternatively, bundle your preload.
- **`ELECTRON_RUN_AS_NODE`**: if this env var is set in your shell, `electron`
  launches as plain Node and `app`/`BrowserWindow` are `undefined`. Unset it when
  running (`env -u ELECTRON_RUN_AS_NODE electron .`), as nero-file-transfer does.
- **node-pty native rebuild**: node-pty must be built for Electron's ABI
  (`npm run rebuild`). On Windows this needs the C++ build toolchain; the host
  app's existing build pipeline (file-transfer / closedcode both ship native
  modules) is the right place to own this.

## Verification status

- `npm run smoke` — **passing**: `PtyHost` spawns a real shell via node-pty, writes
  a command, and receives the echoed output (Node ABI).
- `npm run smoke:electron` — **passing**: full transport wiring inside a real
  Electron process (preload bridge → `window.terminalAPI`; renderer `TerminalView`
  + `connectViewToBridge` loaded as ESM; bidirectional IPC). Uses an injected fake
  PTY so it runs without the native Electron rebuild.

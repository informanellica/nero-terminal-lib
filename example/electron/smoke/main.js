'use strict';

/**
 * Electron transport smoke test (headless-friendly, no native build).
 *
 * Proves the whole library wiring runs inside a real Electron process:
 *   main: PtyHost(+fake pty) -> attachPtyToIpc
 *   preload: exposeTerminalBridge -> window.terminalAPI
 *   renderer: TerminalView + connectViewToBridge
 *   IPC: renderer input/resize -> main, and main data -> renderer
 *
 * The renderer reports PASS once it has both sent input to the PTY and
 * received the PTY's echoed token back. Exit 0 = pass, 1 = fail.
 */

const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { PtyHost } = require('../../../src/backend/pty-host');
const { attachPtyToIpc } = require('../../../src/transport/electron-main');
const fakePty = require('./fake-pty');

let win;
let bridge;
let resizeSeen = false;

function finish(ok, why) {
  console.log(ok ? `ELECTRON SMOKE PASS: ${why}` : `ELECTRON SMOKE FAIL: ${why}`);
  if (bridge) bridge.dispose();
  app.exit(ok ? 0 : 1);
}

app.whenReady().then(() => {
  win = new BrowserWindow({
    width: 800,
    height: 480,
    show: false, // headless: never present a window
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload requires the lib's electron-preload helper
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  // Inject the fake pty so no native build is required.
  const pty = new PtyHost({ pty: fakePty, cols: 80, rows: 24 });
  const origResize = pty.resize.bind(pty);
  pty.resize = (c, r) => { resizeSeen = true; return origResize(c, r); };

  win.webContents.on('console-message', (_e, level, message) => console.log(`[renderer] ${message}`));
  win.webContents.on('did-fail-load', (_e, code, desc, url) => console.log(`[did-fail-load] ${code} ${desc} ${url}`));
  win.webContents.on('preload-error', (_e, p, err) => console.log(`[preload-error] ${p} ${err && err.message}`));
  win.webContents.on('render-process-gone', (_e, d) => console.log(`[render-gone] ${JSON.stringify(d)}`));

  bridge = attachPtyToIpc({ ptyHost: pty, ipcMain, webContents: win.webContents });

  ipcMain.on('smoke:report', (_e, { ok, message }) => {
    finish(ok && resizeSeen, `${message}${resizeSeen ? '' : ' (but resize never reached main)'}`);
  });

  win.loadFile(path.join(__dirname, 'index.html'));
  setTimeout(() => finish(false, 'renderer did not report within 12s'), 12000);
});

app.on('window-all-closed', () => app.quit());

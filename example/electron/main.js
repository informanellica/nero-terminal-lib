'use strict';

const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { PtyHost } = require('../../src/backend/pty-host');
const { attachPtyToIpc } = require('../../src/transport/electron-main');

// SMOKE=1 makes the example self-verify and quit: it asserts the PTY produced
// output, then exits with code 0 (pass) or 1 (fail). Used for CI / headless-ish
// confirmation that the whole IPC round-trip is wired correctly.
const SMOKE = process.env.SMOKE === '1';

let win;
let bridge;

function createWindow() {
  win = new BrowserWindow({
    width: 900,
    height: 560,
    backgroundColor: '#000000',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // preload requires the lib's electron-preload helper
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  const pty = new PtyHost({ cols: 100, rows: 30 });

  if (SMOKE) {
    let got = '';
    let done = false;
    const finish = (ok, why) => {
      if (done) return;
      done = true;
      console.log(ok ? `SMOKE PASS: ${why}` : `SMOKE FAIL: ${why}`);
      app.exit(ok ? 0 : 1);
    };
    pty.on('data', (d) => {
      got += d;
      if (got.length > 0) finish(true, `pty produced ${got.length} bytes (pid ${pty.pid})`);
    });
    setTimeout(() => finish(false, 'no PTY output within 8s'), 8000);
  }

  bridge = attachPtyToIpc({ ptyHost: pty, ipcMain, webContents: win.webContents });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { if (bridge) bridge.dispose(); win = null; });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

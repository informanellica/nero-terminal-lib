'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { exposeTerminalBridge } = require('../../../src/transport/electron-preload');

// Real terminal bridge (window.terminalAPI) — the thing under test.
exposeTerminalBridge({ contextBridge, ipcRenderer });

// Test-only channel so the renderer can report PASS/FAIL back to main.
contextBridge.exposeInMainWorld('smoke', {
  report: (ok, message) => ipcRenderer.send('smoke:report', { ok, message }),
});

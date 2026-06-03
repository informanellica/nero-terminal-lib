'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { exposeTerminalBridge } = require('../../src/transport/electron-preload');

// Exposes window.terminalAPI to the renderer.
exposeTerminalBridge({ contextBridge, ipcRenderer });

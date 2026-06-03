'use strict';

/**
 * Electron preload helper.
 *
 * Exposes a minimal, serializable terminal API to the renderer over the
 * contextBridge so the renderer never touches ipcRenderer or Node directly
 * (contextIsolation: true, nodeIntegration: false — the secure default).
 *
 * Usage in your preload.js:
 *   const { contextBridge, ipcRenderer } = require('electron');
 *   const { exposeTerminalBridge } = require('nero-terminal-lib/preload');
 *   exposeTerminalBridge({ contextBridge, ipcRenderer });
 *
 * The renderer then sees `window.terminalAPI`.
 */

const DEFAULT_PREFIX = 'terminal';

/**
 * @param {object} deps
 * @param {Electron.ContextBridge} deps.contextBridge
 * @param {Electron.IpcRenderer} deps.ipcRenderer
 * @param {string} [deps.key]      global key on window (default 'terminalAPI')
 * @param {string} [deps.prefix]   channel prefix (must match the main side)
 */
function exposeTerminalBridge({ contextBridge, ipcRenderer, key = 'terminalAPI', prefix = DEFAULT_PREFIX }) {
  const ch = (kind) => `${prefix}:${kind}`;

  const api = {
    /** Send user keystrokes to the backend. */
    sendInput(data, id = 'default') {
      ipcRenderer.send(ch('input'), { id, data });
    },
    /** Notify the backend that the viewport changed. */
    resize(cols, rows, id = 'default') {
      ipcRenderer.send(ch('resize'), { id, cols, rows });
    },
    /** Subscribe to backend output. Returns an unsubscribe fn. */
    onData(cb, id = 'default') {
      const handler = (_evt, payload) => {
        if (payload && payload.id === id) cb(payload.data);
      };
      ipcRenderer.on(ch('data'), handler);
      return () => ipcRenderer.removeListener(ch('data'), handler);
    },
    /** Subscribe to shell exit. Returns an unsubscribe fn. */
    onExit(cb, id = 'default') {
      const handler = (_evt, payload) => {
        if (payload && payload.id === id) cb(payload);
      };
      ipcRenderer.on(ch('exit'), handler);
      return () => ipcRenderer.removeListener(ch('exit'), handler);
    },
  };

  contextBridge.exposeInMainWorld(key, api);
  return api;
}

module.exports = { exposeTerminalBridge, DEFAULT_PREFIX };

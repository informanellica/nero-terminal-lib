'use strict';

/**
 * Electron main-process transport.
 *
 * Bridges a PtyHost to a renderer over Electron IPC. One PtyHost per terminal;
 * pass a unique `id` when a window hosts more than one terminal (e.g. tabs).
 *
 * Wire protocol (channels are `${prefix}:${kind}`, default prefix 'terminal'):
 *   renderer -> main : input  {id, data}
 *                      resize {id, cols, rows}
 *   main -> renderer : data   {id, data}
 *                      exit   {id, exitCode, signal}
 */

const DEFAULT_PREFIX = 'terminal';

/**
 * @param {object} deps
 * @param {import('../backend/pty-host').PtyHost} deps.ptyHost
 * @param {Electron.IpcMain} deps.ipcMain
 * @param {Electron.WebContents} deps.webContents   target renderer
 * @param {string} [deps.id]        terminal id (default 'default')
 * @param {string} [deps.prefix]    channel prefix (default 'terminal')
 * @returns {{dispose: () => void}}
 */
function attachPtyToIpc({ ptyHost, ipcMain, webContents, id = 'default', prefix = DEFAULT_PREFIX }) {
  const ch = (kind) => `${prefix}:${kind}`;
  const forThis = (payload) => payload && payload.id === id;

  const onInput = (_evt, payload) => {
    if (forThis(payload)) ptyHost.write(payload.data);
  };
  const onResize = (_evt, payload) => {
    if (forThis(payload)) ptyHost.resize(payload.cols, payload.rows);
  };

  ipcMain.on(ch('input'), onInput);
  ipcMain.on(ch('resize'), onResize);

  const send = (kind, extra) => {
    if (!webContents.isDestroyed()) webContents.send(ch(kind), Object.assign({ id }, extra));
  };

  const offData = ptyHost.on('data', (data) => send('data', { data }));
  const offExit = ptyHost.on('exit', (e) => send('exit', e));

  ptyHost.start();

  return {
    dispose() {
      ipcMain.removeListener(ch('input'), onInput);
      ipcMain.removeListener(ch('resize'), onResize);
      offData();
      offExit();
      ptyHost.dispose();
    },
  };
}

module.exports = { attachPtyToIpc, DEFAULT_PREFIX };

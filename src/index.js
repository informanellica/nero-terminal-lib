'use strict';

/**
 * nero-terminal-lib — main (Node / Electron main process) entry point.
 *
 * The frontend (xterm) pieces ship as ESM and are imported via subpaths:
 *   import { TerminalView } from 'nero-terminal-lib/frontend';
 *   import { connectViewToBridge } from 'nero-terminal-lib/renderer';
 *
 * The preload helper is its own subpath:
 *   const { exposeTerminalBridge } = require('nero-terminal-lib/preload');
 */

const { PtyHost, DEFAULT_OPTIONS } = require('./backend/pty-host');
const { SshHost } = require('./backend/ssh-host');
const { attachPtyToIpc } = require('./transport/electron-main');

// PtyHost (local, node-pty) and SshHost (remote, ssh2) share one interface
// (start / on('data'|'exit') / write / resize / dispose / pid), so either can be
// passed as `ptyHost` to attachPtyToIpc.
module.exports = { PtyHost, SshHost, DEFAULT_OPTIONS, attachPtyToIpc };

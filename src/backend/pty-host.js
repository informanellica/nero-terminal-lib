'use strict';

/**
 * PtyHost — transport-agnostic wrapper around a PTY backend (node-pty).
 *
 * It knows nothing about how bytes reach the UI. It just:
 *   - spawns a shell process
 *   - emits 'data' when the shell produces output
 *   - accepts write() for user input
 *   - accepts resize() when the viewport changes
 *   - emits 'exit' when the shell ends
 *
 * The PTY implementation is injected (defaults to require('node-pty')) so the
 * same class works under Node, Electron's main process, or a test double.
 */

const DEFAULT_OPTIONS = {
  shell: process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || 'bash'),
  args: [],
  cwd: process.env.HOME || process.env.USERPROFILE || process.cwd(),
  env: undefined, // defaults to process.env
  name: 'xterm-256color',
  cols: 80,
  rows: 24,
};

class PtyHost {
  /**
   * @param {object} [options]
   * @param {string} [options.shell]    executable to spawn
   * @param {string[]} [options.args]   arguments to the shell
   * @param {string} [options.cwd]      working directory
   * @param {object} [options.env]      environment (defaults to process.env)
   * @param {string} [options.name]     TERM name reported to the shell
   * @param {number} [options.cols]
   * @param {number} [options.rows]
   * @param {object} [options.pty]      node-pty-compatible module (DI for tests)
   */
  constructor(options = {}) {
    this._options = Object.assign({}, DEFAULT_OPTIONS, options);
    this._pty = options.pty || require('node-pty');
    this._proc = null;
    this._listeners = { data: [], exit: [] };
    this._disposed = false;
  }

  /** Spawn the shell. Idempotent — a second call is a no-op. */
  start() {
    if (this._proc || this._disposed) return this;
    const o = this._options;
    this._proc = this._pty.spawn(o.shell, o.args, {
      name: o.name,
      cols: o.cols,
      rows: o.rows,
      cwd: o.cwd,
      env: o.env || process.env,
    });

    this._proc.onData((data) => this._emit('data', data));
    this._proc.onExit((e) => {
      const code = e && typeof e === 'object' ? e.exitCode : e;
      const signal = e && typeof e === 'object' ? e.signal : undefined;
      this._emit('exit', { exitCode: code, signal });
    });
    return this;
  }

  /** Subscribe. event is 'data' (string) or 'exit' ({exitCode, signal}). */
  on(event, cb) {
    if (!this._listeners[event]) throw new Error(`PtyHost: unknown event "${event}"`);
    this._listeners[event].push(cb);
    return () => this.off(event, cb);
  }

  off(event, cb) {
    const arr = this._listeners[event];
    if (!arr) return;
    const i = arr.indexOf(cb);
    if (i !== -1) arr.splice(i, 1);
  }

  /** Write user input into the shell. */
  write(data) {
    if (this._proc) this._proc.write(data);
  }

  /** Resize the PTY to match the UI viewport. */
  resize(cols, rows) {
    if (!this._proc) return;
    if (!cols || !rows || cols < 1 || rows < 1) return;
    this._options.cols = cols;
    this._options.rows = rows;
    try {
      this._proc.resize(cols, rows);
    } catch (_) {
      /* the process may have already exited */
    }
  }

  /** The underlying OS process id, or null. */
  get pid() {
    return this._proc ? this._proc.pid : null;
  }

  /** Kill the shell and release listeners. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this._proc) {
      try { this._proc.kill(); } catch (_) { /* already dead */ }
      this._proc = null;
    }
    this._listeners = { data: [], exit: [] };
  }

  _emit(event, payload) {
    for (const cb of this._listeners[event].slice()) {
      try { cb(payload); } catch (err) { /* a bad listener must not kill the PTY */ console.error(err); }
    }
  }
}

module.exports = { PtyHost, DEFAULT_OPTIONS };

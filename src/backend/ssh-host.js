'use strict';

/**
 * SshHost — an SSH-backed terminal session implementing the SAME interface as
 * PtyHost (start / on('data'|'exit') / write / resize / dispose / pid), so it
 * drops straight into the same Electron IPC bridge (attachPtyToIpc).
 *
 * Like PuTTY, missing credentials are prompted FOR IN THE TERMINAL: if no
 * username is configured it asks "login as:", and if there's no key/password it
 * asks for the password (input hidden). Server-driven keyboard-interactive
 * prompts are likewise echoed to the terminal and answered from typed input.
 *
 * ssh2 is a (lazy, optional) peer dependency, like node-pty for PtyHost.
 */

const DEFAULT_OPTIONS = {
  host: 'localhost',
  port: 22,
  username: undefined,
  password: undefined,
  privateKey: undefined,   // string or Buffer (PEM)
  passphrase: undefined,
  term: 'xterm-256color',
  cols: 80,
  rows: 24,
  x11: false,            // request X11 forwarding for the shell
  // Local X server to forward incoming X11 channels to. On Windows this TCP
  // endpoint is used (e.g. VcXsrv). On macOS/Linux the local X11 unix-domain
  // socket (XQuartz / native X) is preferred and these are only a fallback for
  // a remote or TCP-enabled X server. See {@link resolveX11Target}.
  x11Host: '127.0.0.1',  // local/remote X server host for TCP forwarding
  x11Port: 6000,         // 6000 + display number
  readyTimeout: 20000,
  keepaliveInterval: 15000,
};

/** @returns {boolean} whether `p` exists on disk (false on any error). */
function pathExists(p) {
  try { return require('fs').existsSync(p); } catch (_) { return false; }
}

/**
 * Map a `DISPLAY` value to a local X11 unix-domain socket path, or `null` if it
 * names a TCP/remote display.
 *   `:0` / `:0.0` / `unix:0`                       -> `/tmp/.X11-unix/X0`
 *   `/private/tmp/.../org.xquartz:0` (macOS launchd) -> that literal path
 *   `somehost:0` (real hostname)                   -> `null` (use TCP)
 * @param {string|undefined} display
 * @returns {string|null}
 */
function x11UnixSocketPath(display) {
  if (!display) return null;
  if (display[0] === '/') return display;            // launchd socket path (XQuartz)
  const m = /^([^:]*):(\d+)(?:\.\d+)?$/.exec(display);
  if (!m) return null;
  const host = m[1];
  if (host === '' || host === 'unix') return `/tmp/.X11-unix/X${m[2]}`;
  return null;                                       // remote/TCP host
}

/**
 * Decide where to forward an incoming X11 channel.
 * - Windows: a TCP X server (e.g. VcXsrv) on `x11Host:x11Port`.
 * - macOS / Linux: prefer the local X11 unix-domain socket (XQuartz on macOS,
 *   the native X server on Linux) derived from `$DISPLAY`, falling back to the
 *   well-known `/tmp/.X11-unix/X0`, then to TCP (`x11Host:x11Port`) for a remote
 *   or TCP-enabled X server.
 * @param {object} o  resolved session options (with x11Host / x11Port)
 * @returns {{type:'unix',path:string}|{type:'tcp',host:string,port:number}}
 */
function resolveX11Target(o) {
  if (process.platform !== 'win32') {
    const sock = x11UnixSocketPath(process.env.DISPLAY);
    if (sock && pathExists(sock)) return { type: 'unix', path: sock };
    if (pathExists('/tmp/.X11-unix/X0')) return { type: 'unix', path: '/tmp/.X11-unix/X0' };
  }
  return { type: 'tcp', host: o.x11Host, port: o.x11Port };
}

class SshHost {
  constructor(options = {}) {
    this._options = Object.assign({}, DEFAULT_OPTIONS, options);
    this._ssh2 = options.ssh2 || require('ssh2');
    this._conn = null;
    this._stream = null;
    this._listeners = { data: [], exit: [] };
    this._disposed = false;
    this._exited = false;
    this._lineResolve = null;   // active in-terminal line prompt
    this._lineBuf = '';
    this._lineEcho = true;
  }

  start() {
    if (this._conn || this._disposed) return this;
    this._begin().catch((e) => this._fail(e));
    return this;
  }

  // Collect any missing credentials in the terminal, then connect.
  async _begin() {
    const o = this._options;
    if (!o.username) {
      o.username = (await this._readLine('login as: ', true)).trim();
      if (this._disposed) return;
      if (!o.username) { this._fail(new Error('No username given')); return; }
    }
    if (!o.privateKey && !o.password) {
      o.password = await this._readLine(`${o.username}@${o.host}'s password: `, false);
      if (this._disposed) return;
    }
    this._connect();
  }

  _connect() {
    const o = this._options;
    const { Client } = this._ssh2;
    const conn = new Client();
    this._conn = conn;

    conn.on('ready', () => {
      const shellOpts = { term: o.term, cols: o.cols, rows: o.rows };
      if (o.x11) shellOpts.x11 = { single: false, screen: 0 };
      conn.shell(shellOpts, (err, stream) => {
        if (err) { this._fail(err); return; }
        this._stream = stream;
        stream.on('data', (d) => this._emit('data', d.toString('utf8')));
        if (stream.stderr) stream.stderr.on('data', (d) => this._emit('data', d.toString('utf8')));
        stream.on('close', () => this._end(0));
      });
    });

    // X11 forwarding: when the remote opens an X11 channel, pipe it to the local
    // X server. Windows uses a TCP server (e.g. VcXsrv); macOS/Linux use the
    // local X11 unix-domain socket (XQuartz / native X). Requires `x11: true`.
    if (o.x11) {
      conn.on('x11', (info, accept, reject) => {
        const net = require('net');
        const target = resolveX11Target(o);
        const xsock = target.type === 'unix'
          ? net.connect(target.path)
          : net.connect(target.port, target.host);
        xsock.on('connect', () => {
          const ch = accept();
          ch.pipe(xsock);
          xsock.pipe(ch);
        });
        xsock.on('error', (e) => {
          const where = target.type === 'unix' ? target.path : `${target.host}:${target.port}`;
          const hint = process.platform === 'darwin'
            ? ' — is XQuartz installed and running? See https://www.xquartz.org/'
            : ' — is a local X server running?';
          this._emit('data', `\r\n*** X11 forward failed: ${e.message} (${where})${hint} ***\r\n`);
          try { reject(); } catch (_) {}
        });
      });
    }

    conn.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
      this._answerPrompts(prompts, finish);
    });

    conn.on('error', (err) => this._fail(err));
    conn.on('end', () => this._end(0));
    conn.on('close', () => this._end(0));

    const auth = {
      host: o.host,
      port: o.port || 22,
      username: o.username,
      readyTimeout: o.readyTimeout,
      keepaliveInterval: o.keepaliveInterval,
      tryKeyboard: true,
    };
    if (o.privateKey) { auth.privateKey = o.privateKey; if (o.passphrase) auth.passphrase = o.passphrase; }
    if (o.password) auth.password = o.password;

    this._emit('data', `\r\nConnecting to ${o.host}:${auth.port} …\r\n`);
    try { conn.connect(auth); } catch (e) { this._fail(e); }
  }

  async _answerPrompts(prompts, finish) {
    const o = this._options;
    const answers = [];
    for (const p of prompts) {
      if (o.password && /password|passphrase/i.test(p.prompt)) answers.push(o.password);
      else answers.push(await this._readLine(p.prompt, !!p.echo));
      if (this._disposed) return;
    }
    finish(answers);
  }

  // Prompt in the terminal and resolve with the typed line.
  _readLine(prompt, echo) {
    return new Promise((resolve) => {
      this._emit('data', prompt);
      this._lineBuf = '';
      this._lineEcho = echo;
      this._lineResolve = resolve;
    });
  }

  _handleLineInput(data) {
    for (const ch of String(data)) {
      const code = ch.charCodeAt(0);
      if (ch === '\r' || ch === '\n') {
        this._emit('data', '\r\n');
        const line = this._lineBuf;
        this._lineBuf = '';
        const resolve = this._lineResolve;
        this._lineResolve = null;
        if (resolve) resolve(line);
        return;
      } else if (code === 127 || code === 8) { // DEL / Backspace
        if (this._lineBuf.length) { this._lineBuf = this._lineBuf.slice(0, -1); if (this._lineEcho) this._emit('data', '\b \b'); }
      } else if (code >= 32) {
        this._lineBuf += ch;
        if (this._lineEcho) this._emit('data', ch);
      }
    }
  }

  on(event, cb) {
    if (!this._listeners[event]) throw new Error(`SshHost: unknown event "${event}"`);
    this._listeners[event].push(cb);
    return () => this.off(event, cb);
  }
  off(event, cb) {
    const arr = this._listeners[event];
    if (!arr) return;
    const i = arr.indexOf(cb);
    if (i !== -1) arr.splice(i, 1);
  }

  write(data) {
    if (this._lineResolve) { this._handleLineInput(data); return; }
    if (this._stream) this._stream.write(data);
  }

  resize(cols, rows) {
    if (!cols || !rows) return;
    this._options.cols = cols; this._options.rows = rows;
    if (this._stream) { try { this._stream.setWindow(rows, cols, 0, 0); } catch (_) {} }
  }

  get pid() { return null; }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    if (this._lineResolve) { const r = this._lineResolve; this._lineResolve = null; r(''); }
    try { if (this._stream) this._stream.end(); } catch (_) {}
    try { if (this._conn) this._conn.end(); } catch (_) {}
    this._stream = null; this._conn = null;
    this._listeners = { data: [], exit: [] };
  }

  _fail(err) {
    this._emit('data', `\r\n*** ${err && err.message ? err.message : err} ***\r\n`);
    this._end(1);
  }

  _end(code) {
    if (this._exited) return;
    this._exited = true;
    this._emit('exit', { exitCode: code, signal: undefined });
  }

  _emit(event, payload) {
    for (const cb of this._listeners[event].slice()) {
      try { cb(payload); } catch (err) { console.error(err); }
    }
  }
}

module.exports = { SshHost, DEFAULT_OPTIONS };

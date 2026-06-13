'use strict';

/**
 * @file Generic X11 GUI backend: starts a virtual X display (Xvfb + openbox)
 * with an x11vnc bound to loopback on the SSH server, connects the in-house
 * {@link RfbClient} straight over a forwarded (direct-tcpip) SSH channel — no
 * local TCP listener at all — and bridges frames/input for {@link GuiSession}.
 * Any X11 application can then be launched onto the virtual display.
 *
 * Like the CDP backend, nothing is installed remotely: stock Xvfb / x11vnc /
 * openbox are exec'd (user-installed packages; see the preflight).
 *
 * Event surface:
 *   on('frame', { format:'rgba-rects', rects, w, h })
 *   on('state', { state, message })   starting | running | closed | error
 *
 * @module backend/gui-vnc-backend
 */

const { RfbClient, ENCODING_RAW, ENCODING_ZRLE } = require('./rfb-client');

/** X11 keysyms for the non-printable keys we forward (RFC 6143 / X11 keysymdef). */
const KEYSYMS = {
  Enter: 0xff0d, Backspace: 0xff08, Tab: 0xff09, Escape: 0xff1b,
  Insert: 0xff63, Delete: 0xffff, Home: 0xff50, End: 0xff57,
  PageUp: 0xff55, PageDown: 0xff56,
  ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  Shift: 0xffe1, Control: 0xffe3, Alt: 0xffe9, Meta: 0xffeb,
};
for (let i = 1; i <= 12; i++) KEYSYMS['F' + i] = 0xffbe + (i - 1);

/** Map a DOM `key` value to an X11 keysym, or null for keys we do not forward. */
function toKeysym(key) {
  if (KEYSYMS[key] !== undefined) return KEYSYMS[key];
  if (typeof key === 'string' && [...key].length === 1) {
    const cp = key.codePointAt(0);
    return cp < 0x100 ? cp : 0x01000000 + cp;
  }
  return null;
}

class VncBackend {
  /**
   * @param {object} opts
   * @param {import('ssh2').Client} opts.conn  ready ssh2 connection.
   * @param {number} opts.width @param {number} opts.height  virtual display size.
   * @param {string} [opts.command]  X11 app to launch onto the display (raw shell snippet;
   *   the SSH user already has full shell access, so this is not a privilege boundary).
   * @param {Array<string|number>} [opts.encodings]  e.g. ['zrle','raw'] — test hook.
   */
  constructor(opts) {
    this._o = opts;
    this._conn = opts.conn;
    this._listeners = { frame: [], state: [] };
    this._launchStream = null;
    this._rfb = null;
    this._closed = false;
    this._mask = 0;       // current pointer button mask
    // Randomised per session to avoid collisions with other displays/servers.
    this._display = 50 + Math.floor(Math.random() * 50);
    this._port = 15900 + Math.floor(Math.random() * 100);
  }

  on(event, cb) { (this._listeners[event] || (this._listeners[event] = [])).push(cb); return this; }
  _emit(event, payload) { for (const cb of (this._listeners[event] || []).slice()) { try { cb(payload); } catch (e) { console.error(e); } } }

  async start() {
    this._emit('state', { state: 'starting' });
    await this._preflight();
    this._launch();
    const stream = await this._connectRfb();      // retries while x11vnc starts up
    this._rfb = new RfbClient({ stream, encodings: mapEncodings(this._o.encodings) });
    this._rfb.on('close', () => { if (!this._closed) { this._emit('state', { state: 'closed' }); this.close(); } });
    this._rfb.on('rects', ({ rects }) => {
      this._emit('frame', { format: 'rgba-rects', rects, w: this._rfb.width, h: this._rfb.height });
    });
    await this._rfb.start();
    if (this._o.command) this._launchApp(this._o.command);
    this._emit('state', { state: 'running' });
  }

  _preflight() {
    return new Promise((resolve, reject) => {
      this._conn.exec('command -v Xvfb >/dev/null && command -v x11vnc >/dev/null && echo OK', (err, stream) => {
        if (err) { reject(err); return; }
        let out = '';
        stream.on('data', (d) => { out += d.toString('utf8'); });
        stream.stderr.on('data', () => {});
        stream.on('close', () => { if (/OK/.test(out)) resolve(); else reject(new Error('x11-missing')); });
      });
    });
  }

  /** Start Xvfb (+ openbox if present) and a loopback-only x11vnc, all tied to one exec. */
  _launch() {
    const d = this._display, w = this._o.width, h = this._o.height;
    const cmd =
      `D=:${d}; Xvfb $D -screen 0 ${w}x${h}x24 -nolisten tcp >/dev/null 2>&1 & XP=$!; ` +
      `sleep 0.7; command -v openbox >/dev/null && DISPLAY=$D openbox >/dev/null 2>&1 & ` +
      `x11vnc -display :${d} -rfbport ${this._port} -localhost -nopw -shared -forever -quiet >/dev/null 2>&1; kill $XP 2>/dev/null`;
    this._conn.exec(cmd, (err, stream) => {
      if (err) { this._emit('state', { state: 'error', message: err.message }); return; }
      this._launchStream = stream;
      stream.on('data', () => {});
      stream.stderr.on('data', () => {});
      stream.on('close', () => { if (!this._closed) { this._emit('state', { state: 'closed' }); this.close(); } });
    });
  }

  /** direct-tcpip channel to the remote x11vnc, retried while it boots. */
  _connectRfb() {
    const attempt = () => new Promise((resolve, reject) => {
      this._conn.forwardOut('127.0.0.1', 0, '127.0.0.1', this._port, (err, stream) => {
        if (err) reject(err); else resolve(stream);
      });
    });
    return new Promise(async (resolve, reject) => {
      for (let i = 0; i < 24; i++) {
        if (this._closed) { reject(new Error('closed')); return; }
        try { resolve(await attempt()); return; } catch (_) { /* not listening yet */ }
        await new Promise((r) => setTimeout(r, 500));
      }
      reject(new Error('x11vnc-timeout'));
    });
  }

  /** Launch an X11 app onto the virtual display, detached from the exec channel. */
  _launchApp(command) {
    const cmd = `export DISPLAY=:${this._display}; nohup ${command} >/dev/null 2>&1 &`;
    this._conn.exec(cmd, (err, stream) => {
      if (err || !stream) return;
      stream.on('data', () => {}); stream.stderr.on('data', () => {});
    });
  }

  /** Renderer painted the last update — ask the server for the next delta. */
  ackFrame() { if (this._rfb) this._rfb.requestUpdate(true); }

  input(msg) {
    if (!this._rfb || !msg) return;
    if (msg.type === 'pointer') {
      const bit = msg.button === 0 ? 1 : msg.button === 1 ? 2 : msg.button === 2 ? 4 : 0;
      if (msg.action === 'down') this._mask |= bit;
      else if (msg.action === 'up') this._mask &= ~bit;
      this._rfb.pointerEvent(this._mask, msg.x, msg.y);
    } else if (msg.type === 'wheel') {
      const bit = (msg.deltaY || 0) < 0 ? 8 : 16;     // 8 = wheel up, 16 = wheel down
      this._rfb.pointerEvent(this._mask | bit, msg.x, msg.y);
      this._rfb.pointerEvent(this._mask, msg.x, msg.y);
    } else if (msg.type === 'key') {
      const ks = toKeysym(msg.key);
      if (ks !== null) this._rfb.keyEvent(ks, msg.action === 'down');
    } else if (msg.type === 'text') {
      for (const ch of String(msg.text || '')) {
        const ks = toKeysym(ch);
        if (ks !== null) { this._rfb.keyEvent(ks, true); this._rfb.keyEvent(ks, false); }
      }
    }
  }

  /** The virtual display has a fixed size in this version (preset resolutions). */
  resize() {}
  navigate() {}

  close() {
    if (this._closed) return;
    this._closed = true;
    try { if (this._rfb) this._rfb.close(); } catch (_) {}
    try { if (this._launchStream) this._launchStream.close(); } catch (_) {}
    // Belt and braces: the exec close normally HUPs the session, but make sure
    // this session's Xvfb/x11vnc (keyed by our random display) are gone.
    try {
      this._conn.exec(`pkill -f 'x11vnc -display :${this._display} ' 2>/dev/null; pkill -f 'Xvfb :${this._display} ' 2>/dev/null; true`, (e, s) => {
        if (s) { s.on('data', () => {}); s.stderr.on('data', () => {}); }
      });
    } catch (_) {}
    this._rfb = null; this._launchStream = null;
  }
}

/** Accept ['zrle','raw'] / [16,0] / undefined and return RFB encoding numbers. */
function mapEncodings(list) {
  if (!list || !list.length) return [ENCODING_ZRLE, ENCODING_RAW];
  const m = { raw: ENCODING_RAW, zrle: ENCODING_ZRLE };
  return list.map((e) => (typeof e === 'number' ? e : m[String(e).toLowerCase()])).filter((e) => e !== undefined);
}

module.exports = { VncBackend };

'use strict';

/**
 * @file Generic X11 GUI backend: starts a virtual X display (Xvfb + openbox)
 * with an x11vnc bound to loopback on the SSH server, connects the in-house
 * {@link RfbClient} straight over a forwarded (direct-tcpip) SSH channel — no
 * local TCP listener at all — and bridges frames/input for {@link GuiSession}.
 * Any X11 application can then be launched onto the virtual display.
 *
 * The display number is claimed atomically on the remote (an mkdir lock + a
 * check that the X socket is free), so concurrent sessions never collide; the
 * chosen display/port and the Xvfb PID are reported back over the launch
 * channel and used for PID/port-scoped cleanup. Like the CDP backend, nothing
 * is installed remotely — stock Xvfb / x11vnc / openbox are exec'd.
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
};
for (let i = 1; i <= 12; i++) KEYSYMS['F' + i] = 0xffbe + (i - 1);

/** Modifier name -> X11 keysym (left variants), for syncing modifier state. */
const MOD_KEYSYM = { ctrl: 0xffe3, shift: 0xffe1, alt: 0xffe9, meta: 0xffeb };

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
    this._listeners = { frame: [], state: [], windows: [] };
    this._seamless = !!opts.seamless;
    this._launchStream = null;
    this._trackStream = null;
    this._rfb = null;
    this._closed = false;
    this._mask = 0;       // current pointer button mask
    this._display = null; // chosen on the remote
    this._port = null;
    this._xvfbPid = null;
    this._mods = { ctrl: false, shift: false, alt: false, meta: false };
  }

  on(event, cb) { (this._listeners[event] || (this._listeners[event] = [])).push(cb); return this; }
  _emit(event, payload) { for (const cb of (this._listeners[event] || []).slice()) { try { cb(payload); } catch (e) { console.error(e); } } }

  async start() {
    this._emit('state', { state: 'starting' });
    await this._preflight();
    await this._launch();                          // claims display/port on the remote
    const stream = await this._connectRfb();       // retries while x11vnc starts up
    this._rfb = new RfbClient({ stream, encodings: mapEncodings(this._o.encodings) });
    this._rfb.on('close', () => { if (!this._closed) { this._emit('state', { state: 'closed' }); this.close(); } });
    this._rfb.on('rects', ({ rects }) => {
      this._emit('frame', { format: 'rgba-rects', rects, w: this._rfb.width, h: this._rfb.height });
    });
    await this._rfb.start();
    if (this._o.command) this._launchApp(this._o.command);
    if (this._seamless) this._startTracker();
    // Report the chosen display so callers can point a shell's DISPLAY at it
    // (transparent "internal X11 forwarding": any X app the user runs appears here).
    this._emit('state', { state: 'running', display: this._display });
  }

  /** Ask the server for a full framebuffer repaint (e.g. when a new popup opens). */
  requestFull() { if (this._rfb) this._rfb.requestUpdate(false); }

  /**
   * Gracefully close a remote top-level window (so the app exits and its shell
   * command finishes) — used when the user closes its popup. WM_DELETE via
   * xdotool; falls back to killing the owning client if it lingers.
   * @param {string|number} id  the X window id from the tracker.
   */
  closeWindow(id) {
    if (this._closed || !/^\d+$/.test(String(id))) return;
    const d = this._display;
    // Synchronous (no backgrounding — a backgrounded killer can be SIGHUP'd when
    // the exec channel closes): try a graceful WM_DELETE, wait up to ~1s for the
    // app to exit, then force-kill the X client if it is still there.
    const script = [
      `export DISPLAY=:${d}`,
      `xdotool windowclose ${id} 2>/dev/null`,
      `for i in 1 2 3 4; do xdotool getwindowname ${id} >/dev/null 2>&1 || exit 0; sleep 0.25; done`,
      `xdotool windowkill ${id} 2>/dev/null; true`,
    ].join('; ');
    this._conn.exec(script, (e, s) => { if (s) { s.on('data', () => {}); s.stderr.on('data', () => {}); } });
  }

  /**
   * Watch top-level windows on the virtual display and emit 'windows' events
   * (for seamless per-window popups). Uses xdotool; the script is base64-piped
   * to sidestep nested-quote issues over the exec channel.
   */
  _startTracker() {
    const d = this._display;
    const script = [
      `export DISPLAY=:${d}`,
      'while :; do',
      // --name "." matches windows with a (non-empty) WM_NAME: the actual client
      // window, one per app — not the openbox frame or unnamed decoration windows.
      '  for id in $(xdotool search --onlyvisible --maxdepth 3 --name "." 2>/dev/null); do',
      '    g=$(xdotool getwindowgeometry --shell "$id" 2>/dev/null) || continue',
      '    eval "$g"',
      '    nm=$(xdotool getwindowname "$id" 2>/dev/null | tr "\\n\\t" "  ")',
      '    echo "W $WINDOW $X $Y $WIDTH $HEIGHT $nm"',
      '  done',
      '  echo "==="',
      '  sleep 0.5',
      'done',
    ].join('\n');
    const b64 = Buffer.from(script, 'utf8').toString('base64');
    this._conn.exec(`echo ${b64} | base64 -d | sh`, (err, stream) => {
      if (err || !stream) return;
      this._trackStream = stream;
      let buf = '';
      let batch = [];
      stream.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          if (line === '===') { this._emit('windows', batch); batch = []; continue; }
          const m = /^W (\w+) (-?\d+) (-?\d+) (\d+) (\d+) ?(.*)$/.exec(line);
          if (m) {
            const w = Number(m[4]); const h = Number(m[5]);
            const x = Number(m[2]); const y = Number(m[3]);
            // Skip the root/desktop-sized window and degenerate sizes.
            if (w > 8 && h > 8 && !(x === 0 && y === 0 && w >= this._o.width && h >= this._o.height)) {
              batch.push({ id: m[1], x, y, w, h, title: (m[6] || '').trim() || 'X11' });
            }
          }
        }
      });
      stream.stderr.on('data', () => {});
      stream.on('close', () => {});
    });
  }

  _preflight() {
    // Seamless per-window mode additionally needs xdotool (window tracking);
    // without it the desktop runs but no popups ever appear, so require it here
    // so a missing dependency surfaces as a clear error instead of silence.
    const need = ['Xvfb', 'x11vnc'].concat(this._seamless ? ['xdotool'] : []);
    const check = need.map((b) => `command -v ${b} >/dev/null`).join(' && ');
    return new Promise((resolve, reject) => {
      this._conn.exec(`${check} && echo OK`, (err, stream) => {
        if (err) { reject(err); return; }
        let out = '';
        stream.on('data', (d) => { out += d.toString('utf8'); });
        stream.stderr.on('data', () => {});
        stream.on('close', () => { if (/OK/.test(out)) resolve(); else reject(new Error('x11-missing')); });
      });
    });
  }

  /**
   * Atomically claim a free display (mkdir lock + free X socket), start Xvfb
   * (+ openbox) and a loopback-only x11vnc on port 5900+display, all tied to one
   * exec channel. Resolves once the chosen display/port are reported back.
   */
  _launch() {
    const w = this._o.width, h = this._o.height;
    // POSIX sh: claim a display 50..99 whose X socket is free and whose lockdir we can create.
    const script =
      'D=50; while [ $D -le 99 ]; do ' +
      'if [ ! -e /tmp/.X11-unix/X$D ] && mkdir /tmp/nero-gui-$D 2>/dev/null; then break; fi; D=$((D+1)); done; ' +
      'if [ $D -gt 99 ]; then echo NERO_GUI_ERR=nodisplay; exit 1; fi; ' +
      'P=$((5900+D)); ' +
      'Xvfb :$D -screen 0 ' + w + 'x' + h + 'x24 -nolisten tcp >/dev/null 2>&1 & XP=$!; ' +
      'sleep 0.7; ' +
      // Run openbox WITHOUT decorations so each window crops cleanly (placement
      // still works); harmless for the whole-desktop view too.
      'mkdir -p $HOME/.config/openbox 2>/dev/null; ' +
      'printf \'%s\' \'<?xml version="1.0"?><openbox_config xmlns="http://openbox.org/3.4/rc"><applications><application class="*"><decor>no</decor></application></applications></openbox_config>\' > $HOME/.config/openbox/rc.xml 2>/dev/null; ' +
      'command -v openbox >/dev/null && DISPLAY=:$D openbox >/dev/null 2>&1 & ' +
      'echo "NERO_GUI D=$D P=$P XP=$XP"; ' +
      'x11vnc -display :$D -rfbport $P -localhost -nopw -shared -forever -quiet >/dev/null 2>&1; ' +
      'rmdir /tmp/nero-gui-$D 2>/dev/null; kill $XP 2>/dev/null';
    return new Promise((resolve, reject) => {
      this._conn.exec(script, (err, stream) => {
        if (err) { reject(err); return; }
        this._launchStream = stream;
        let buf = '';
        let resolved = false;
        stream.on('data', (d) => {
          buf += d.toString('utf8');
          const m = buf.match(/NERO_GUI D=(\d+) P=(\d+) XP=(\d+)/);
          if (m && !resolved) {
            resolved = true;
            this._display = Number(m[1]); this._port = Number(m[2]); this._xvfbPid = Number(m[3]);
            resolve();
          } else if (/NERO_GUI_ERR=/.test(buf) && !resolved) {
            resolved = true; reject(new Error('x11-no-display'));
          }
        });
        stream.stderr.on('data', () => {});
        stream.on('close', () => {
          if (!resolved) { resolved = true; reject(new Error('x11-launch-failed')); }
          else if (!this._closed) { this._emit('state', { state: 'closed' }); this.close(); }
        });
        setTimeout(() => { if (!resolved) { resolved = true; reject(new Error('x11-launch-timeout')); } }, 12000);
      });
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

  /** Press/release modifier keysyms so they match `mods` (so Ctrl+C, capitals, etc. work). */
  _syncMods(mods) {
    const want = { ctrl: false, shift: false, alt: false, meta: false };
    for (const m of mods || []) if (m in want) want[m] = true;
    for (const m of Object.keys(want)) {
      if (want[m] !== this._mods[m]) { this._rfb.keyEvent(MOD_KEYSYM[m], want[m]); this._mods[m] = want[m]; }
    }
  }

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
      this._syncMods(msg.modifiers);
      // Standalone modifier keys are driven by _syncMods; don't double-send them.
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(msg.key)) return;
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
    try { if (this._trackStream) this._trackStream.close(); } catch (_) {}
    try { if (this._launchStream) this._launchStream.close(); } catch (_) {}
    // Closing the channel normally HUPs the launch shell (which then rmdir's the
    // lock and kills Xvfb). Belt-and-braces PID/port-scoped kill in case it does
    // not — keyed by the Xvfb PID and the unique rfbport, never by display alone.
    if (this._display != null && this._port != null) {
      try {
        const k = (this._xvfbPid ? `kill ${this._xvfbPid} 2>/dev/null; ` : '') +
          `pkill -f 'x11vnc -display :${this._display} -rfbport ${this._port} ' 2>/dev/null; ` +
          `rmdir /tmp/nero-gui-${this._display} 2>/dev/null; true`;
        this._conn.exec(k, (e, s) => { if (s) { s.on('data', () => {}); s.stderr.on('data', () => {}); } });
      } catch (_) {}
    }
    this._rfb = null; this._launchStream = null; this._trackStream = null;
  }
}

/** Accept ['zrle','raw'] / [16,0] / undefined and return RFB encoding numbers. */
function mapEncodings(list) {
  if (!list || !list.length) return [ENCODING_ZRLE, ENCODING_RAW];
  const m = { raw: ENCODING_RAW, zrle: ENCODING_ZRLE };
  return list.map((e) => (typeof e === 'number' ? e : m[String(e).toLowerCase()])).filter((e) => e !== undefined);
}

module.exports = { VncBackend };

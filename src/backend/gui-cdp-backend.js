'use strict';

/**
 * @file Chromium GUI backend over the Chrome DevTools Protocol (CDP).
 *
 * Launches a headless Chromium on the SSH server (loopback debugging port),
 * tunnels to it over the existing SSH connection ({@link createLocalTunnel}),
 * connects a minimal CDP-over-WebSocket client to the page target, streams the
 * page as JPEG frames (`Page.startScreencast`, with a `captureScreenshot`
 * polling fallback), and injects pointer/keyboard input. No code is installed
 * on the remote — only a stock Chromium is exec'd.
 *
 * Event surface (same on/_emit pattern as SshHost):
 *   on('frame', { data: Buffer, w, h })   a JPEG frame; ack via {@link ackFrame}
 *   on('state', { state, message })       starting | running | closed | error
 *
 * @module backend/gui-cdp-backend
 */

const http = require('http');
const { createLocalTunnel } = require('./ssh-tunnel');

const BROWSER_CANDIDATES = [
  'chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome',
];

/** CDP virtual-key data for non-printable keys we care about. */
const KEY_MAP = {
  Enter: { code: 'Enter', key: 'Enter', vk: 13 },
  Backspace: { code: 'Backspace', key: 'Backspace', vk: 8 },
  Tab: { code: 'Tab', key: 'Tab', vk: 9 },
  Escape: { code: 'Escape', key: 'Escape', vk: 27 },
  Delete: { code: 'Delete', key: 'Delete', vk: 46 },
  Insert: { code: 'Insert', key: 'Insert', vk: 45 },
  Home: { code: 'Home', key: 'Home', vk: 36 },
  End: { code: 'End', key: 'End', vk: 35 },
  PageUp: { code: 'PageUp', key: 'PageUp', vk: 33 },
  PageDown: { code: 'PageDown', key: 'PageDown', vk: 34 },
  ArrowLeft: { code: 'ArrowLeft', key: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', key: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', key: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', key: 'ArrowDown', vk: 40 },
};
for (let i = 1; i <= 12; i++) KEY_MAP['F' + i] = { code: 'F' + i, key: 'F' + i, vk: 111 + i };

const MOUSE_BUTTONS = ['left', 'middle', 'right'];

const MAX_FRAME_BYTES = 12 * 1024 * 1024;   // reject a screencast/screenshot frame larger than this

/** Allowed initial/navigation URL schemes (also stops a url being parsed as a Chromium flag). */
function safeUrl(url) {
  const u = String(url || 'about:blank');
  return /^(https?:\/\/|about:blank$|data:)/.test(u) ? u : 'about:blank';
}

function modifierBits(mods) {
  let m = 0;
  if (!mods) return m;
  if (mods.includes('alt')) m |= 1;
  if (mods.includes('ctrl')) m |= 2;
  if (mods.includes('meta')) m |= 4;
  if (mods.includes('shift')) m |= 8;
  return m;
}

class CdpBackend {
  /**
   * @param {object} opts
   * @param {import('ssh2').Client} opts.conn  ready ssh2 connection.
   * @param {number} opts.width @param {number} opts.height
   * @param {number} [opts.quality=60]  JPEG quality 0-100.
   * @param {string} [opts.url='about:blank']  initial URL.
   * @param {string[]} [opts.extraArgs]  extra chromium flags (e.g. ['--no-sandbox']).
   */
  constructor(opts) {
    this._o = opts;
    this._conn = opts.conn;
    this._listeners = { frame: [], state: [] };
    this._exec = null;        // ssh exec stream (browser lifecycle)
    this._tunnel = null;
    this._ws = null;
    this._cdpId = 0;
    this._pending = new Map();
    this._screencastSession = null;  // last unacked screencast sessionId
    this._fallbackTimer = null;
    this._fallbackPolling = false;
    this._closed = false;
    this._width = opts.width;
    this._height = opts.height;
  }

  on(event, cb) { (this._listeners[event] || (this._listeners[event] = [])).push(cb); return this; }
  _emit(event, payload) { for (const cb of (this._listeners[event] || []).slice()) { try { cb(payload); } catch (e) { console.error(e); } } }

  /** Launch + connect + begin streaming. Rejects on a fatal startup error. */
  async start() {
    this._emit('state', { state: 'starting' });
    const bin = await this._preflight();
    await this._launch(bin);
    this._tunnel = await createLocalTunnel({ conn: this._conn, dstPort: this._remotePort });
    const pageWs = await this._discoverPageTarget();
    await this._connectCdp(pageWs);
    await this._cdp('Page.enable');
    await this._startScreencast();
    this._armFallback();
    this._emit('state', { state: 'running' });
  }

  _preflight() {
    return new Promise((resolve, reject) => {
      const cmd = `command -v ${BROWSER_CANDIDATES.join(' ')} 2>/dev/null | head -n1`;
      this._conn.exec(cmd, (err, stream) => {
        if (err) { reject(err); return; }
        let out = '';
        stream.on('data', (d) => { out += d.toString('utf8'); });
        stream.stderr.on('data', () => {});
        stream.on('close', () => {
          const bin = out.trim().split('\n')[0].trim();
          if (bin) resolve(bin); else reject(new Error('browser-missing'));
        });
      });
    });
  }

  _launch(bin) {
    return new Promise((resolve, reject) => {
      const args = [
        '--headless=new', '--remote-debugging-port=0', '--remote-allow-origins=*',
        '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars',
        '--disable-dev-shm-usage',                 // containers often have a tiny /dev/shm
        '--user-data-dir=/tmp/nero-gui-$$',        // unique per launch ($$ = remote shell PID)
        `--window-size=${this._width},${this._height}`,
        ...(this._o.extraArgs || []),
        // `--` terminates flag parsing so the URL can never be read as a Chromium
        // flag (e.g. --gpu-launcher=...), and safeUrl restricts the scheme.
        '--', this._shellQuote(safeUrl(this._o.url)),
      ];
      const cmd = `${bin} ${args.join(' ')}`;
      this._conn.exec(cmd, (err, stream) => {
        if (err) { reject(err); return; }
        this._exec = stream;
        let buf = '';
        let resolved = false;
        const onErr = (d) => {
          buf += d.toString('utf8');
          const m = buf.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
          if (m && !resolved) { resolved = true; this._remotePort = Number(m[1]); resolve(m[0]); }
        };
        stream.stderr.on('data', onErr);
        stream.on('data', () => {});
        stream.on('close', () => {
          if (!resolved) { resolved = true; reject(new Error('browser-exited: ' + buf.slice(-200))); }
          else if (!this._closed) { this._emit('state', { state: 'closed' }); this.close(); }
        });
        setTimeout(() => { if (!resolved) { resolved = true; reject(new Error('browser-timeout')); } }, 12000);
      });
    });
  }

  /**
   * GET /json/list over the tunnel and return a page target's ws URL pointed at
   * the LOCAL tunnel port. Chromium derives `webSocketDebuggerUrl` from the
   * request Host header, so we both send `Host: 127.0.0.1:<tunnelPort>` and
   * rebuild the URL from the target id to be robust.
   */
  _discoverPageTarget() {
    const localHost = `127.0.0.1:${this._tunnel.port}`;
    return new Promise((resolve, reject) => {
      const req = http.get({
        host: '127.0.0.1', port: this._tunnel.port, path: '/json/list',
        headers: { Host: localHost, Accept: 'application/json' },
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          let list;
          try { list = JSON.parse(body); } catch (_) { reject(new Error('cdp-list-bad-json')); return; }
          const page = list.find((t) => t.type === 'page') || list[0];
          if (!page) { reject(new Error('cdp-no-page')); return; }
          const id = page.id || (page.webSocketDebuggerUrl || '').split('/devtools/page/')[1];
          if (!id) { reject(new Error('cdp-no-page-id')); return; }
          resolve(`ws://${localHost}/devtools/page/${id}`);
        });
      });
      req.on('error', reject);
      req.setTimeout(8000, () => req.destroy(new Error('cdp-list-timeout')));
    });
  }

  _connectCdp(wsUrl) {
    return new Promise((resolve, reject) => {
      const WebSocket = require('ws');
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 });
      this._ws = ws;
      ws.on('open', () => resolve());
      ws.on('error', (e) => { if (!this._ready) reject(e); });
      ws.on('close', () => { if (!this._closed) { this._emit('state', { state: 'closed' }); this.close(); } });
      ws.on('message', (data) => this._onCdpMessage(data));
      ws.once('open', () => { this._ready = true; });
    });
  }

  _onCdpMessage(data) {
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch (_) { return; }
    if (msg.id !== undefined && this._pending.has(msg.id)) {
      const { resolve, reject } = this._pending.get(msg.id);
      this._pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'cdp-error')); else resolve(msg.result);
      return;
    }
    if (msg.method === 'Page.screencastFrame') {
      this._fallbackPolling = false;          // real screencast works; cancel fallback
      if (this._fallbackTimer) { clearTimeout(this._fallbackTimer); this._fallbackTimer = null; }
      const p = msg.params;
      this._screencastSession = p.sessionId;  // ack held until ackFrame() -> backpressure
      // Guard the allocation: drop a frame whose base64 implies more than the cap.
      if (!p.data || p.data.length * 0.75 > MAX_FRAME_BYTES) { this.ackFrame(); return; }
      const md = p.metadata || {};
      this._emit('frame', {
        data: Buffer.from(p.data, 'base64'),
        w: md.deviceWidth || this._width,
        h: md.deviceHeight || this._height,
      });
    }
  }

  _cdp(method, params) {
    return new Promise((resolve, reject) => {
      if (!this._ws || this._ws.readyState !== 1) { reject(new Error('cdp-not-open')); return; }
      const id = ++this._cdpId;
      this._pending.set(id, { resolve, reject });
      this._ws.send(JSON.stringify({ id, method, params: params || {} }), (e) => {
        if (e) { this._pending.delete(id); reject(e); }
      });
    });
  }

  _startScreencast() {
    return this._cdp('Page.startScreencast', {
      format: 'jpeg', quality: this._o.quality || 60,
      maxWidth: this._width, maxHeight: this._height, everyNthFrame: 1,
    });
  }

  /** If no real screencast frame arrives soon, fall back to screenshot polling. */
  _armFallback() {
    this._fallbackTimer = setTimeout(() => {
      if (this._closed || this._screencastSession) return;
      this._fallbackPolling = true;
      this._pollScreenshot();
    }, 3000);
  }

  async _pollScreenshot() {
    while (this._fallbackPolling && !this._closed) {
      try {
        const r = await this._cdp('Page.captureScreenshot', { format: 'jpeg', quality: this._o.quality || 60 });
        if (r && r.data && r.data.length * 0.75 <= MAX_FRAME_BYTES) {
          this._emit('frame', { data: Buffer.from(r.data, 'base64'), w: this._width, h: this._height });
        }
      } catch (_) { /* ignore a single failed grab */ }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  /** Acknowledge the last screencast frame so Chromium sends the next one. */
  ackFrame() {
    if (this._screencastSession != null) {
      const sid = this._screencastSession;
      this._screencastSession = null;
      this._cdp('Page.screencastFrameAck', { sessionId: sid }).catch(() => {});
    }
  }

  navigate(url) {
    if (!/^(https?:\/\/|about:blank$|data:)/.test(String(url || ''))) return;
    this._cdp('Page.navigate', { url }).catch(() => {});
  }

  resize(width, height, dpr) {
    this._width = Math.max(1, Math.min(3840, Math.round(width)));
    this._height = Math.max(1, Math.min(2160, Math.round(height)));
    this._cdp('Emulation.setDeviceMetricsOverride', {
      width: this._width, height: this._height, deviceScaleFactor: dpr || 1, mobile: false,
    }).then(() => this._startScreencast()).catch(() => {});
  }

  input(msg) {
    if (!msg) return;
    if (msg.type === 'pointer') {
      const type = msg.action === 'down' ? 'mousePressed' : msg.action === 'up' ? 'mouseReleased' : 'mouseMoved';
      this._cdp('Input.dispatchMouseEvent', {
        type, x: Math.round(msg.x), y: Math.round(msg.y),
        button: MOUSE_BUTTONS[msg.button] || 'none',
        buttons: msg.buttons || 0, clickCount: type === 'mouseMoved' ? 0 : 1,
        modifiers: modifierBits(msg.modifiers),
      }).catch(() => {});
    } else if (msg.type === 'wheel') {
      this._cdp('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: Math.round(msg.x), y: Math.round(msg.y),
        deltaX: msg.deltaX || 0, deltaY: msg.deltaY || 0, modifiers: modifierBits(msg.modifiers),
      }).catch(() => {});
    } else if (msg.type === 'text') {
      this._cdp('Input.insertText', { text: msg.text || '' }).catch(() => {});
    } else if (msg.type === 'key') {
      const type = msg.action === 'down' ? 'keyDown' : 'keyUp';
      const mapped = KEY_MAP[msg.key] || KEY_MAP[msg.code];
      const printable = !mapped && typeof msg.key === 'string' && msg.key.length === 1;
      const ev = {
        type: printable && type === 'keyDown' ? 'keyDown' : type,
        modifiers: modifierBits(msg.modifiers),
        key: msg.key, code: msg.code,
      };
      if (mapped) { ev.windowsVirtualKeyCode = mapped.vk; ev.code = mapped.code; ev.key = mapped.key; }
      if (printable && type === 'keyDown') ev.text = msg.key;
      this._cdp('Input.dispatchKeyEvent', ev).catch(() => {});
    }
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this._fallbackPolling = false;
    if (this._fallbackTimer) { clearTimeout(this._fallbackTimer); this._fallbackTimer = null; }
    // Reject any in-flight CDP requests so awaiters (e.g. start()) never hang.
    for (const { reject } of this._pending.values()) { try { reject(new Error('cdp-closed')); } catch (_) {} }
    this._pending.clear();
    try { if (this._ws) this._ws.close(); } catch (_) {}
    try { if (this._exec) this._exec.close(); } catch (_) {}
    try { if (this._tunnel) this._tunnel.close(); } catch (_) {}
    this._ws = null; this._exec = null; this._tunnel = null;
  }

  /** Wrap a value in single quotes for a remote /bin/sh command line. */
  _shellQuote(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }
}

module.exports = { CdpBackend };

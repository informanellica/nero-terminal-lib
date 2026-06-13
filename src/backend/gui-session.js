'use strict';

/**
 * @file GuiSession — backend-agnostic coordinator for the "internal GUI display"
 * feature. It owns one GUI backend (Chromium/CDP today; a VNC backend can be
 * added later), assigns a monotonic sequence number to each frame, enforces
 * safety/perf limits (max frame size, max FPS via delayed frame-ack), reports
 * 1 Hz stats, and exposes a small event surface to the main process.
 *
 *   on('frame', { seq, data: Buffer, w, h, format })
 *   on('state', { state, message })   starting | running | closed | error
 *   on('stats', { fps, kbps })
 *
 * @module backend/gui-session
 */

const { CdpBackend } = require('./gui-cdp-backend');
const { VncBackend } = require('./gui-vnc-backend');

const MAX_FRAME_BYTES = 8 * 1024 * 1024;

class GuiSession {
  /**
   * @param {object} opts
   * @param {import('ssh2').Client} opts.connection  ready ssh2 connection (from SshHost.connection).
   * @param {'chromium'|'vnc'} [opts.backend='chromium']
   * @param {number} [opts.width=1280] @param {number} [opts.height=720]
   * @param {number} [opts.quality=60]  chromium: JPEG quality.
   * @param {number} [opts.maxFps=30]
   * @param {string} [opts.url='about:blank']  chromium: initial URL.
   * @param {string[]} [opts.extraArgs]  chromium: extra browser flags.
   * @param {string} [opts.command]  vnc: X11 app to launch onto the virtual display.
   * @param {Array<string|number>} [opts.encodings]  vnc: RFB encoding preference (test hook).
   */
  constructor(opts = {}) {
    this._opts = opts;
    this._listeners = { frame: [], state: [], stats: [], windows: [] };
    this._backend = null;
    this._seq = 0;
    this._maxFps = Math.max(1, Math.min(60, opts.maxFps || 30));
    this._lastAck = 0;
    this._ackTimer = null;
    this._closed = false;
    // 1 Hz stats counters
    this._frameCount = 0;
    this._byteCount = 0;
    this._statsTimer = null;
  }

  on(event, cb) { (this._listeners[event] || (this._listeners[event] = [])).push(cb); return this; }
  _emit(event, payload) { for (const cb of (this._listeners[event] || []).slice()) { try { cb(payload); } catch (e) { console.error(e); } } }

  /** Create the backend, start streaming, begin stats. Rejects on fatal startup error. */
  async open() {
    const o = this._opts;
    const backendOpts = {
      conn: o.connection,
      width: Math.max(1, Math.min(3840, o.width || 1280)),
      height: Math.max(1, Math.min(2160, o.height || 720)),
      quality: o.quality || 60,
      url: o.url || 'about:blank',
      extraArgs: o.extraArgs,
      command: o.command,
      encodings: o.encodings,
      seamless: o.seamless,
    };
    const kind = o.backend || 'chromium';
    if (kind === 'chromium') this._backend = new CdpBackend(backendOpts);
    else if (kind === 'vnc') this._backend = new VncBackend(backendOpts);
    else throw new Error('unsupported-backend');
    this._backend.on('state', (s) => this._emit('state', s));
    this._backend.on('frame', (f) => this._onBackendFrame(f));
    if (this._backend.on) this._backend.on('windows', (w) => this._emit('windows', w));
    try {
      await this._backend.start();
    } catch (e) {
      this._emit('state', { state: 'error', message: (e && e.message) || 'gui-open-failed' });
      throw e;
    }
    this._statsTimer = setInterval(() => {
      this._emit('stats', { fps: this._frameCount, kbps: Math.round(this._byteCount / 1024) });
      this._frameCount = 0; this._byteCount = 0;
    }, 1000);
  }

  _onBackendFrame(f) {
    if (this._closed || !f) return;
    const size = f.data ? f.data.length
      : Array.isArray(f.rects) ? f.rects.reduce((s, r) => s + (r.data ? r.data.length : 0), 0) : 0;
    if (!size || size > MAX_FRAME_BYTES) return;   // guard against decompression bombs
    this._frameCount++;
    this._byteCount += size;
    const seq = ++this._seq;
    this._emit('frame', { seq, format: f.format || 'jpeg', data: f.data, rects: f.rects, w: f.w, h: f.h });
  }

  /**
   * Renderer paint confirmation. Releases the backend's frame-ack (driving
   * Chromium to send the next frame), but no sooner than the max-FPS interval.
   * @param {number} _seq  echoed frame sequence (single frame is ever in flight).
   */
  ackFrame(_seq) {
    // Only one frame is ever in flight (backpressure), so coalesce: if an ack is
    // already scheduled, drop this one rather than letting timers pile up.
    if (this._closed || !this._backend || this._ackTimer) return;
    const minInterval = 1000 / this._maxFps;
    const now = Date.now();
    const wait = Math.max(0, minInterval - (now - this._lastAck));
    if (wait > 0) {
      this._lastAck = now + wait;   // reserve the slot so a racing ack can't bypass the throttle
      this._ackTimer = setTimeout(() => {
        this._ackTimer = null;
        if (this._closed || !this._backend) return;
        this._backend.ackFrame();
      }, wait);
    } else {
      this._lastAck = now;
      this._backend.ackFrame();
    }
  }

  input(msg) { if (this._backend) this._backend.input(msg); }
  resize(width, height, dpr) { if (this._backend) this._backend.resize(width, height, dpr); }
  navigate(url) { if (this._backend) this._backend.navigate(url); }
  /** Request a full framebuffer repaint (seamless: when a new window popup opens). */
  requestFull() { if (this._backend && this._backend.requestFull) this._backend.requestFull(); }
  /** Close a remote window by id (seamless: when the user closes its popup). */
  closeWindow(id) { if (this._backend && this._backend.closeWindow) this._backend.closeWindow(id); }
  /** @returns {'chromium'|'vnc'} */
  get backendKind() { return (this._opts.backend) || 'chromium'; }

  close() {
    if (this._closed) return;
    this._closed = true;
    if (this._statsTimer) { clearInterval(this._statsTimer); this._statsTimer = null; }
    if (this._ackTimer) { clearTimeout(this._ackTimer); this._ackTimer = null; }
    if (this._backend) { try { this._backend.close(); } catch (_) {} this._backend = null; }
    this._emit('state', { state: 'closed' });
  }
}

module.exports = { GuiSession };

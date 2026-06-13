'use strict';

/**
 * @file Minimal RFB (VNC, RFC 6143) client — just enough to drive an x11vnc
 * that is reached over an SSH channel: protocol 3.8, security type None (the
 * transport is the encrypted SSH tunnel), 32bpp little-endian true-colour
 * pixels, and the Raw + ZRLE encodings. Decoded rectangles are emitted as
 * RGBA buffers ready for `putImageData`. Implemented from the RFC — no code
 * from existing VNC clients (kept MPL/GPL-free on purpose).
 *
 * Hardened against a malformed/hostile server reachable on the forwarded port:
 * every server-controlled length and rectangle is bounded before allocation,
 * the ZRLE inflate output is capped (decompression-bomb guard), and a watchdog
 * fails the session if a framebuffer update stalls mid-decode (e.g. truncated
 * ZRLE) instead of hanging forever.
 *
 * Event surface (same on/_emit pattern as the other backends):
 *   on('rects', { rects: [{x, y, w, h, data: Buffer(RGBA)}] })  one FramebufferUpdate
 *   on('cut', text)      ServerCutText (latin-1)
 *   on('close', err?)    stream ended / protocol error
 *
 * @module backend/rfb-client
 */

const zlib = require('zlib');

const ENCODING_RAW = 0;
const ENCODING_ZRLE = 16;

// Hard caps against server-driven memory blow-ups.
const MAX_BUFFER = 96 * 1024 * 1024;   // transport / inflate-output backlog
const MAX_ZRLE_BLOCK = 32 * 1024 * 1024; // one rect's compressed ZRLE payload
const MAX_NAME = 4096;                  // desktop name
const MAX_CUTTEXT = 1 * 1024 * 1024;    // ServerCutText / failure reason
const DECODE_WATCHDOG_MS = 20000;       // a single FramebufferUpdate must finish within this

/** Await-able exact-byte-count reader over a push stream, with an optional cap. */
class ByteReader {
  constructor() {
    this._buf = Buffer.alloc(0);
    this._waiters = [];
    this._ended = false;
    this._err = null;
    this._max = 0;     // 0 = unbounded
  }
  setMax(n) { this._max = n; }
  feed(d) {
    this._buf = Buffer.concat([this._buf, d]);
    if (this._max && this._buf.length > this._max && !this._ended) {
      this.end(new Error('rfb-buffer-overflow'));
      return;
    }
    this._pump();
  }
  end(err) { this._ended = true; this._err = err || null; this._pump(); }
  /** @param {number} n @returns {Promise<Buffer>} exactly n bytes. */
  read(n) { return new Promise((res, rej) => { this._waiters.push({ n, res, rej }); this._pump(); }); }
  _pump() {
    while (this._waiters.length) {
      const w = this._waiters[0];
      if (this._buf.length >= w.n) {
        this._waiters.shift();
        const b = this._buf.subarray(0, w.n);
        this._buf = this._buf.subarray(w.n);
        w.res(b);
      } else if (this._ended) {
        this._waiters.shift();
        w.rej(this._err || new Error('rfb-stream-ended'));
      } else break;
    }
  }
}

class RfbClient {
  /**
   * @param {object} opts
   * @param {import('stream').Duplex} opts.stream  transport (an ssh2 forwardOut channel).
   * @param {number[]} [opts.encodings=[ZRLE, Raw]]  encodings in preference order.
   */
  constructor({ stream, encodings }) {
    this._stream = stream;
    this._encodings = encodings && encodings.length ? encodings : [ENCODING_ZRLE, ENCODING_RAW];
    this._listeners = { rects: [], cut: [], close: [] };
    this._r = new ByteReader();
    this._r.setMax(MAX_BUFFER);
    this._closed = false;
    this._watch = null;
    this.width = 0;
    this.height = 0;
    this.name = '';
    // ZRLE uses ONE zlib stream for the whole connection.
    this._inflate = zlib.createInflate();
    this._zr = new ByteReader();
    this._zr.setMax(MAX_BUFFER);
    this._inflate.on('data', (d) => this._zr.feed(d));
    this._inflate.on('error', (e) => this._fail(e));

    stream.on('data', (d) => this._r.feed(d));
    stream.on('close', () => { this._r.end(); if (!this._closed) this._fail(new Error('rfb-closed')); });
    stream.on('error', (e) => { this._r.end(e); if (!this._closed) this._fail(e); });
  }

  on(event, cb) { (this._listeners[event] || (this._listeners[event] = [])).push(cb); return this; }
  _emit(event, payload) { for (const cb of (this._listeners[event] || []).slice()) { try { cb(payload); } catch (e) { console.error(e); } } }

  /**
   * Run the handshake through ServerInit, configure pixel format + encodings,
   * request the first (full) update and start the message loop.
   * @returns {Promise<{width:number, height:number, name:string}>}
   */
  async start() {
    // ProtocolVersion
    const ver = (await this._r.read(12)).toString('latin1');
    if (!/^RFB \d{3}\.\d{3}\n$/.test(ver)) throw new Error('rfb-bad-version: ' + JSON.stringify(ver));
    this._stream.write(Buffer.from('RFB 003.008\n', 'latin1'));

    // Security: expect type None(1) to be offered (x11vnc -nopw over the SSH tunnel).
    const nTypes = (await this._r.read(1))[0];
    if (nTypes === 0) {
      const len = Math.min((await this._r.read(4)).readUInt32BE(0), MAX_CUTTEXT);
      const reason = (await this._r.read(len)).toString('latin1');
      throw new Error('rfb-refused: ' + reason);
    }
    const types = await this._r.read(nTypes);
    if (!types.includes(1)) throw new Error('rfb-no-none-security');
    this._stream.write(Buffer.from([1]));
    const secResult = (await this._r.read(4)).readUInt32BE(0);
    if (secResult !== 0) {
      const len = Math.min((await this._r.read(4)).readUInt32BE(0), MAX_CUTTEXT);
      const reason = (await this._r.read(len)).toString('latin1');
      throw new Error('rfb-auth-failed: ' + reason);
    }

    // ClientInit (shared) -> ServerInit
    this._stream.write(Buffer.from([1]));
    const si = await this._r.read(24);
    this.width = si.readUInt16BE(0);
    this.height = si.readUInt16BE(2);
    if (!this.width || !this.height || this.width > 8192 || this.height > 8192) {
      throw new Error('rfb-bad-framebuffer-size');
    }
    // Fail (don't clamp) on an oversized length: reading fewer bytes than the
    // server declared would leave the remainder in the stream and desync every
    // subsequent message.
    const nameLen = si.readUInt32BE(20);
    if (nameLen > MAX_NAME) throw new Error('rfb-name-too-long');
    this.name = (await this._r.read(nameLen)).toString('latin1');
    // Now that the framebuffer size is known, a single Raw rect is at most this big.
    this._r.setMax(Math.max(MAX_ZRLE_BLOCK, this.width * this.height * 4 + 65536));

    this._setPixelFormat();
    this._setEncodings();
    this.requestUpdate(false);   // first update: full framebuffer

    this._loop().catch((e) => this._fail(e));
    return { width: this.width, height: this.height, name: this.name };
  }

  /** 32bpp little-endian true-colour, depth 24, R<<16|G<<8|B (so CPIXEL = 3 bytes BGR). */
  _setPixelFormat() {
    const m = Buffer.alloc(20);
    m[0] = 0;                 // SetPixelFormat
    m[4] = 32;                // bits-per-pixel
    m[5] = 24;                // depth
    m[6] = 0;                 // big-endian flag
    m[7] = 1;                 // true-colour
    m.writeUInt16BE(255, 8);  // red max
    m.writeUInt16BE(255, 10); // green max
    m.writeUInt16BE(255, 12); // blue max
    m[14] = 16;               // red shift
    m[15] = 8;                // green shift
    m[16] = 0;                // blue shift
    this._stream.write(m);
  }

  _setEncodings() {
    const m = Buffer.alloc(4 + this._encodings.length * 4);
    m[0] = 2;                 // SetEncodings
    m.writeUInt16BE(this._encodings.length, 2);
    this._encodings.forEach((e, i) => m.writeInt32BE(e, 4 + i * 4));
    this._stream.write(m);
  }

  /** @param {boolean} incremental  false = full repaint, true = changes only. */
  requestUpdate(incremental) {
    if (this._closed) return;
    const m = Buffer.alloc(10);
    m[0] = 3;                 // FramebufferUpdateRequest
    m[1] = incremental ? 1 : 0;
    m.writeUInt16BE(0, 2); m.writeUInt16BE(0, 4);
    m.writeUInt16BE(this.width, 6); m.writeUInt16BE(this.height, 8);
    this._stream.write(m);
  }

  /** @param {number} mask  button bitmask (1=left 2=middle 4=right 8=wheel-up 16=wheel-down). */
  pointerEvent(mask, x, y) {
    if (this._closed) return;
    const m = Buffer.alloc(6);
    m[0] = 5; m[1] = mask & 0xff;
    m.writeUInt16BE(clamp(x, 0, this.width - 1), 2);
    m.writeUInt16BE(clamp(y, 0, this.height - 1), 4);
    this._stream.write(m);
  }

  /** @param {number} keysym  X11 keysym. @param {boolean} down */
  keyEvent(keysym, down) {
    if (this._closed) return;
    const m = Buffer.alloc(8);
    m[0] = 4; m[1] = down ? 1 : 0;
    m.writeUInt32BE(keysym >>> 0, 4);
    this._stream.write(m);
  }

  /** @param {string} text  latin-1 clipboard text for the server. */
  cutText(text) {
    if (this._closed) return;
    const data = Buffer.from(String(text), 'latin1');
    const m = Buffer.alloc(8);
    m[0] = 6; m.writeUInt32BE(data.length, 4);
    this._stream.write(Buffer.concat([m, data]));
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    if (this._watch) { clearTimeout(this._watch); this._watch = null; }
    try { this._stream.end(); } catch (_) {}
    try { this._inflate.destroy(); } catch (_) {}
    this._r.end(); this._zr.end();
  }

  _fail(err) {
    if (this._closed) return;
    this.close();
    this._emit('close', err);
  }

  // ---- server message loop -------------------------------------------------

  async _loop() {
    for (;;) {
      const t = (await this._r.read(1))[0];
      if (t === 0) await this._framebufferUpdate();
      else if (t === 1) {                       // SetColourMapEntries (unused with true-colour)
        const h = await this._r.read(5);
        const n = h.readUInt16BE(3);
        await this._r.read(n * 6);
      } else if (t === 2) { /* Bell — no payload */ }
      else if (t === 3) {                        // ServerCutText
        const h = await this._r.read(7);
        // Fail (don't clamp) on oversize: a short read would desync the stream.
        const len = h.readUInt32BE(3);
        if (len > MAX_CUTTEXT) throw new Error('rfb-cuttext-too-long');
        this._emit('cut', (await this._r.read(len)).toString('latin1'));
      } else throw new Error('rfb-unknown-message: ' + t);
    }
  }

  async _framebufferUpdate() {
    const h = await this._r.read(3);
    const n = h.readUInt16BE(1);
    // Watchdog: a started update must finish promptly; a truncated/garbage ZRLE
    // block would otherwise stall the read loop forever with no error.
    this._watch = setTimeout(() => this._fail(new Error('rfb-decode-timeout')), DECODE_WATCHDOG_MS);
    try {
      const rects = [];
      for (let i = 0; i < n; i++) {
        const rh = await this._r.read(12);
        const x = rh.readUInt16BE(0), y = rh.readUInt16BE(2);
        const w = rh.readUInt16BE(4), hh = rh.readUInt16BE(6);
        const enc = rh.readInt32BE(8);
        // Validate against the negotiated framebuffer BEFORE allocating.
        if (w <= 0 || hh <= 0 || x + w > this.width || y + hh > this.height) {
          throw new Error('rfb-rect-oob');
        }
        const rgba = Buffer.alloc(w * hh * 4);
        if (enc === ENCODING_RAW) await this._rawRect(w, hh, rgba);
        else if (enc === ENCODING_ZRLE) await this._zrleRect(w, hh, rgba);
        else throw new Error('rfb-unexpected-encoding: ' + enc);
        rects.push({ x, y, w, h: hh, data: rgba });
      }
      if (rects.length) this._emit('rects', { rects });
      // An empty update (n=0, server has no changes) carries nothing for the
      // renderer to ack, so re-arm the request here to keep the stream pumping.
      else this.requestUpdate(true);
    } finally {
      if (this._watch) { clearTimeout(this._watch); this._watch = null; }
    }
  }

  /** Raw: w*h 32-bit little-endian BGRX pixels. */
  async _rawRect(w, h, rgba) {
    const data = await this._r.read(w * h * 4);
    for (let i = 0, n = w * h; i < n; i++) {
      rgba[i * 4] = data[i * 4 + 2];      // R
      rgba[i * 4 + 1] = data[i * 4 + 1];  // G
      rgba[i * 4 + 2] = data[i * 4];      // B
      rgba[i * 4 + 3] = 255;
    }
  }

  /** ZRLE: zlib-compressed 64x64 tiles; CPIXEL = 3 bytes (B,G,R) for our format. */
  async _zrleRect(w, h, rgba) {
    const len = (await this._r.read(4)).readUInt32BE(0);
    if (len > MAX_ZRLE_BLOCK) throw new Error('rfb-zrle-block-too-large');
    this._inflate.write(await this._r.read(len));
    for (let ty = 0; ty < h; ty += 64) {
      const th = Math.min(64, h - ty);
      for (let tx = 0; tx < w; tx += 64) {
        const tw = Math.min(64, w - tx);
        await this._zrleTile(tx, ty, tw, th, w, rgba);
      }
    }
  }

  async _zrleTile(tx, ty, tw, th, rectW, rgba) {
    const zr = this._zr;
    const total = tw * th;
    const put = (i, b, g, r) => {
      const off = ((ty + (i / tw | 0)) * rectW + tx + (i % tw)) * 4;
      rgba[off] = r; rgba[off + 1] = g; rgba[off + 2] = b; rgba[off + 3] = 255;
    };
    const sub = (await zr.read(1))[0];

    if (sub === 0) {                                    // raw tile
      const d = await zr.read(total * 3);
      for (let i = 0; i < total; i++) put(i, d[i * 3], d[i * 3 + 1], d[i * 3 + 2]);
    } else if (sub === 1) {                             // solid colour
      const c = await zr.read(3);
      for (let i = 0; i < total; i++) put(i, c[0], c[1], c[2]);
    } else if (sub >= 2 && sub <= 16) {                 // packed palette
      const pal = await zr.read(sub * 3);
      const bits = sub === 2 ? 1 : sub <= 4 ? 2 : 4;
      const rowBytes = Math.ceil((tw * bits) / 8);
      const d = await zr.read(rowBytes * th);
      const mask = (1 << bits) - 1;
      for (let row = 0; row < th; row++) {
        for (let col = 0; col < tw; col++) {
          const bitPos = col * bits;
          const byte = d[row * rowBytes + (bitPos >> 3)];
          const shift = 8 - bits - (bitPos & 7);
          const idx = Math.min((byte >> shift) & mask, sub - 1);   // clamp to palette
          put(row * tw + col, pal[idx * 3], pal[idx * 3 + 1], pal[idx * 3 + 2]);
        }
      }
    } else if (sub === 128) {                           // plain RLE
      let i = 0;
      while (i < total) {
        const c = await zr.read(3);
        const run = await readRun(zr);
        for (let k = 0; k < run && i < total; k++, i++) put(i, c[0], c[1], c[2]);
      }
    } else if (sub >= 130) {                            // palette RLE
      const psize = sub - 128;
      const pal = await zr.read(psize * 3);
      let i = 0;
      while (i < total) {
        const ctrl = (await zr.read(1))[0];
        if (ctrl < 128) {                               // single pixel, palette index = ctrl
          const p = Math.min(ctrl, psize - 1) * 3;
          put(i++, pal[p], pal[p + 1], pal[p + 2]);
        } else {                                        // run of palette index = ctrl - 128
          const p = Math.min(ctrl - 128, psize - 1) * 3;
          const run = await readRun(zr);
          for (let k = 0; k < run && i < total; k++, i++) put(i, pal[p], pal[p + 1], pal[p + 2]);
        }
      }
    } else throw new Error('rfb-zrle-subencoding: ' + sub);
  }
}

/** RLE run length: bytes summed (each 255 continues), plus one. */
async function readRun(zr) {
  let run = 1, b;
  do { b = (await zr.read(1))[0]; run += b; } while (b === 255);
  return run;
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, Math.round(v || 0))); }

module.exports = { RfbClient, ENCODING_RAW, ENCODING_ZRLE };

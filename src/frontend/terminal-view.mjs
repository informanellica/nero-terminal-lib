/**
 * TerminalView — transport-agnostic wrapper around xterm.js for the renderer.
 *
 * It knows nothing about how bytes reach the backend. It just:
 *   - renders an xterm terminal into a DOM element
 *   - calls onInput(data) when the user types
 *   - calls onResize(cols, rows) when the viewport changes
 *   - exposes write(data) so incoming PTY output can be displayed
 *
 * xterm's Terminal and the fit addon are injected so this module never hard-
 * depends on how xterm is packaged in the host (npm/bundler, <script> globals,
 * Electron renderer, ...).
 */

export const DEFAULT_XTERM_OPTIONS = {
  cursorBlink: false,
  cursorStyle: 'block',
  fontFamily: 'Noto Sans Mono, Menlo, Consolas, monospace',
  fontSize: 14,
  theme: {
    background: '#000000',
    foreground: '#FFFFFF',
    cursor: '#00FF00',
  },
};

export class TerminalView {
  /**
   * @param {object} deps
   * @param {Function} deps.Terminal   xterm Terminal constructor
   * @param {Function} [deps.FitAddon] xterm fit addon constructor (enables fit())
   * @param {object} [deps.xtermOptions] options merged into DEFAULT_XTERM_OPTIONS
   */
  constructor({ Terminal, FitAddon, xtermOptions } = {}) {
    if (typeof Terminal !== 'function') {
      throw new Error('TerminalView requires an xterm `Terminal` constructor');
    }
    this._term = new Terminal(Object.assign({}, DEFAULT_XTERM_OPTIONS, xtermOptions));
    this._fitAddon = FitAddon ? new FitAddon() : null;
    if (this._fitAddon) this._term.loadAddon(this._fitAddon);

    this._inputCbs = [];
    this._resizeCbs = [];
    this._onWindowResize = null;

    this._term.onData((d) => this._inputCbs.forEach((cb) => cb(d)));
    this._term.onResize(({ cols, rows }) => this._resizeCbs.forEach((cb) => cb(cols, rows)));
  }

  /** Mount into a DOM element and fit it to the container. */
  open(element) {
    this._term.open(element);
    this.fit();
    return this;
  }

  /** Display backend output. */
  write(data) {
    this._term.write(data);
  }

  /** Register a callback for user keystrokes. Returns an unsubscribe fn. */
  onInput(cb) {
    this._inputCbs.push(cb);
    return () => {
      const i = this._inputCbs.indexOf(cb);
      if (i !== -1) this._inputCbs.splice(i, 1);
    };
  }

  /** Register a callback for terminal dimension changes (cols, rows). */
  onResize(cb) {
    this._resizeCbs.push(cb);
    return () => {
      const i = this._resizeCbs.indexOf(cb);
      if (i !== -1) this._resizeCbs.splice(i, 1);
    };
  }

  /** Re-fit to the container (no-op if no fit addon was provided). */
  fit() {
    if (this._fitAddon) {
      try { this._fitAddon.fit(); } catch (_) { /* element not measurable yet */ }
    }
  }

  /** Auto-fit when the window resizes. Returns an unsubscribe fn. */
  fitOnWindowResize(win = (typeof window !== 'undefined' ? window : null)) {
    if (!win) return () => {};
    this._onWindowResize = () => this.fit();
    win.addEventListener('resize', this._onWindowResize);
    return () => win.removeEventListener('resize', this._onWindowResize);
  }

  get cols() { return this._term.cols; }
  get rows() { return this._term.rows; }
  get term() { return this._term; }

  focus() { this._term.focus(); }

  dispose() {
    try { this._term.dispose(); } catch (_) { /* already gone */ }
    this._inputCbs = [];
    this._resizeCbs = [];
  }
}

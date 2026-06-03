/**
 * Electron renderer transport.
 *
 * Wires a TerminalView to the `window.terminalAPI` bridge exposed by
 * electron-preload's exposeTerminalBridge(). After this call the terminal is
 * fully interactive: keystrokes flow to the PTY and PTY output is rendered.
 *
 * @param {import('../frontend/terminal-view').TerminalView} view
 * @param {object} [bridge]  defaults to window.terminalAPI
 * @param {string} [id]      terminal id (must match the main side; default 'default')
 * @returns {{dispose: () => void}}
 */
export function connectViewToBridge(view, bridge = (typeof window !== 'undefined' ? window.terminalAPI : null), id = 'default') {
  if (!bridge) throw new Error('connectViewToBridge: no terminal bridge found (window.terminalAPI). Did the preload run?');

  const offInput = view.onInput((data) => bridge.sendInput(data, id));
  const offResize = view.onResize((cols, rows) => bridge.resize(cols, rows, id));
  const offData = bridge.onData((data) => view.write(data), id);
  const offExit = bridge.onExit ? bridge.onExit(() => {}, id) : () => {};

  // Push the initial size and nudge the shell to paint its first prompt.
  bridge.resize(view.cols, view.rows, id);
  bridge.sendInput('\n', id);

  return {
    dispose() {
      offInput();
      offResize();
      offData();
      offExit();
    },
  };
}

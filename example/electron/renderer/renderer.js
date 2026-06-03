import { TerminalView } from '../../../src/frontend/terminal-view.mjs';
import { connectViewToBridge } from '../../../src/transport/electron-renderer.mjs';

// xterm is loaded as UMD globals by index.html.
const Terminal = window.Terminal;
const FitAddon = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;

const view = new TerminalView({ Terminal, FitAddon });
view.open(document.getElementById('terminal'));
view.fitOnWindowResize();
view.focus();

// Connect to the PTY in the main process via window.terminalAPI (preload bridge).
connectViewToBridge(view);

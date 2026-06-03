import { TerminalView } from '../../../src/frontend/terminal-view.mjs';
import { connectViewToBridge } from '../../../src/transport/electron-renderer.mjs';

const TOKEN = 'SMOKE_TOKEN_OK';

try {
  const Terminal = window.Terminal;
  const FitAddon = (window.FitAddon && window.FitAddon.FitAddon) || window.FitAddon;

  const view = new TerminalView({ Terminal, FitAddon });
  view.open(document.getElementById('terminal'));

  // Watch the bridge directly to confirm main -> renderer delivery of PTY output.
  let reported = false;
  window.terminalAPI.onData((data) => {
    if (!reported && String(data).includes(TOKEN)) {
      reported = true;
      window.smoke.report(true, 'renderer drove input through IPC and received PTY echo');
    }
  });

  // This sends resize + input ('\n') to main, which makes the fake PTY echo TOKEN.
  connectViewToBridge(view);

  setTimeout(() => {
    if (!reported) window.smoke.report(false, 'no PTY echo received in renderer');
  }, 9000);
} catch (err) {
  window.smoke.report(false, 'renderer threw: ' + (err && err.message));
}

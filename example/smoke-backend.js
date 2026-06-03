'use strict';

/**
 * Headless backend smoke test — no Electron, no GUI.
 *
 * Verifies the transport-agnostic core: PtyHost spawns a real shell, echoes a
 * command we write into it, and reports the output back through on('data').
 * Run with `npm run smoke`. Exit code 0 = pass, 1 = fail.
 */

const { PtyHost } = require('../src/backend/pty-host');

const MARKER = 'nero_ok_' + process.pid;
const pty = new PtyHost({ cols: 80, rows: 24 });

let buf = '';
let done = false;

function finish(ok, why) {
  if (done) return;
  done = true;
  console.log(ok ? `SMOKE PASS: ${why}` : `SMOKE FAIL: ${why}`);
  pty.dispose();
  process.exit(ok ? 0 : 1);
}

pty.on('data', (d) => {
  buf += d;
  // The echoed command output should contain our marker.
  if (buf.includes(MARKER) && buf.indexOf(MARKER) !== buf.lastIndexOf(MARKER)) {
    finish(true, `shell echoed marker (pid ${pty.pid}, ${buf.length} bytes seen)`);
  }
});

pty.on('exit', (e) => finish(false, `shell exited early (code ${e.exitCode})`));

pty.start();
console.log(`spawned shell pid ${pty.pid}`);

// Ask the shell to print the marker, then quit.
const isWin = process.platform === 'win32';
pty.write(`echo ${MARKER}\r`);
setTimeout(() => pty.write(isWin ? 'exit\r' : 'exit\r'), 1500);

setTimeout(() => finish(false, 'no marker echoed within 8s'), 8000);

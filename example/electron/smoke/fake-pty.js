'use strict';

/**
 * A node-pty-compatible fake, used to prove the Electron transport wiring end
 * to end WITHOUT a native build. PtyHost accepts an injected `pty` module, so
 * this swaps in for require('node-pty') during the Electron smoke test.
 *
 * Behaviour: on the first input it receives (the renderer's initial '\n'
 * nudge), it echoes a unique token back as output. The renderer watches for
 * that token to confirm the full round-trip.
 */

const TOKEN = 'SMOKE_TOKEN_OK';

function makeDisposable(list, cb) {
  list.push(cb);
  return { dispose() { const i = list.indexOf(cb); if (i !== -1) list.splice(i, 1); } };
}

function spawn(_shell, _args, _opts) {
  const dataCbs = [];
  const exitCbs = [];
  let gotInput = false;

  return {
    pid: 4242,
    onData(cb) { return makeDisposable(dataCbs, cb); },
    onExit(cb) { return makeDisposable(exitCbs, cb); },
    write(data) {
      if (!gotInput) {
        gotInput = true;
        // Echo a token so the renderer can confirm main -> renderer delivery.
        const out = `${TOKEN}\r\n`;
        setTimeout(() => dataCbs.forEach((cb) => cb(out)), 0);
      }
    },
    resize() { /* recorded by the host via PtyHost.resize */ },
    kill() { exitCbs.forEach((cb) => cb({ exitCode: 0, signal: undefined })); },
  };
}

module.exports = { spawn, TOKEN };

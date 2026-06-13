'use strict';

/**
 * @file In-process SSH local port forward ("ssh -L" equivalent). Opens a
 * loopback TCP listener whose every accepted socket is piped through an ssh2
 * `forwardOut` (direct-tcpip) channel to a destination reachable from the SSH
 * server (typically `127.0.0.1:<port>` on the remote). This lets ordinary TCP
 * clients (a CDP WebSocket client, an RFB/VNC client) reach a remote service
 * over the existing SSH connection without exposing any port off-loopback and
 * without opening a new SSH connection.
 *
 * Both ends of every pairing are tracked and destroyed on teardown so forwarded
 * SSH channels do not accumulate on a long-lived shared connection.
 *
 * @module backend/ssh-tunnel
 */

const net = require('net');

/**
 * Create a loopback tunnel to `dstHost:dstPort` on the far side of `conn`.
 *
 * @param {object} opts
 * @param {import('ssh2').Client} opts.conn  a ready ssh2 client connection.
 * @param {string} [opts.dstHost='127.0.0.1']  destination host as seen by the SSH server.
 * @param {number} opts.dstPort                destination port as seen by the SSH server.
 * @returns {Promise<{port:number, close:function():void}>}
 *   resolves with the ephemeral local port (bound to 127.0.0.1) and a `close()`
 *   that tears down the listener and all live forwarded pairings.
 */
function createLocalTunnel({ conn, dstHost = '127.0.0.1', dstPort }) {
  return new Promise((resolve, reject) => {
    if (!conn) { reject(new Error('createLocalTunnel: no connection')); return; }
    if (!dstPort) { reject(new Error('createLocalTunnel: no dstPort')); return; }

    /** @type {Set<{sock: net.Socket, stream: ?import('stream').Duplex}>} */
    const pairs = new Set();
    let settled = false;   // startup promise settled (resolve/reject once)
    let disposed = false;  // teardown has run

    const destroyPair = (p) => {
      pairs.delete(p);
      try { p.sock.destroy(); } catch (_) {}
      try { if (p.stream) p.stream.destroy(); } catch (_) {}
    };

    const teardown = () => {
      if (disposed) return;
      disposed = true;
      for (const p of [...pairs]) destroyPair(p);
      pairs.clear();
      try { server.close(); } catch (_) {}
    };

    const server = net.createServer((sock) => {
      if (disposed) { try { sock.destroy(); } catch (_) {} return; }
      const pair = { sock, stream: null };
      pairs.add(pair);
      sock.on('error', () => destroyPair(pair));
      sock.on('close', () => destroyPair(pair));

      const srcPort = sock.remotePort || 0;
      conn.forwardOut('127.0.0.1', srcPort, dstHost, dstPort, (err, stream) => {
        if (err) { destroyPair(pair); return; }
        if (disposed) { try { stream.destroy(); } catch (_) {} destroyPair(pair); return; }
        pair.stream = stream;
        stream.on('error', () => destroyPair(pair));
        stream.on('close', () => destroyPair(pair));
        sock.pipe(stream);
        stream.pipe(sock);
      });
    });

    server.on('error', (e) => {
      if (!settled) { settled = true; teardown(); reject(e); }
      else teardown();   // a post-listen error (e.g. accept failure) -> full cleanup
    });

    // Port 0 -> OS picks an ephemeral port; bind to loopback only.
    server.listen(0, '127.0.0.1', () => {
      settled = true;
      const port = server.address().port;
      resolve({ port, close: teardown });
    });
  });
}

module.exports = { createLocalTunnel };

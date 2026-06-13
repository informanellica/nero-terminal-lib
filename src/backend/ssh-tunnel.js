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
 *   that tears down the listener and all live forwarded sockets.
 */
function createLocalTunnel({ conn, dstHost = '127.0.0.1', dstPort }) {
  return new Promise((resolve, reject) => {
    if (!conn) { reject(new Error('createLocalTunnel: no connection')); return; }
    if (!dstPort) { reject(new Error('createLocalTunnel: no dstPort')); return; }

    /** @type {Set<net.Socket>} */
    const sockets = new Set();
    let closed = false;

    const server = net.createServer((sock) => {
      if (closed) { sock.destroy(); return; }
      sockets.add(sock);
      const cleanup = () => {
        sockets.delete(sock);
        try { sock.destroy(); } catch (_) {}
      };
      sock.on('error', cleanup);
      sock.on('close', () => sockets.delete(sock));

      const srcPort = sock.remotePort || 0;
      conn.forwardOut('127.0.0.1', srcPort, dstHost, dstPort, (err, stream) => {
        if (err || closed) { cleanup(); return; }
        stream.on('error', cleanup);
        sock.pipe(stream);
        stream.pipe(sock);
      });
    });

    server.on('error', (e) => { if (!closed) { closed = true; reject(e); } });

    // Port 0 -> OS picks an ephemeral port; bind to loopback only.
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        port,
        close() {
          if (closed) return;
          closed = true;
          for (const s of sockets) { try { s.destroy(); } catch (_) {} }
          sockets.clear();
          try { server.close(); } catch (_) {}
        },
      });
    });
  });
}

module.exports = { createLocalTunnel };

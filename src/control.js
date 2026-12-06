// Local control socket for the running "watch" daemon.
//
//   serveControl()  Daemon side: listens on a Unix socket in the app folder and
//                   answers one JSON command per connection.
//   askDaemon()     CLI side: sends a command and returns the daemon's reply.
//
// The socket is private to the user (mode 0600) and also keeps a second daemon from starting.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { APP_DIR } from './config.js';

export const SOCKET = process.env.JPILOT_MAC_SYNC_SOCKET ?? path.join(APP_DIR, 'control.sock');

// macOS limits Unix socket paths to 103 bytes.
if (Buffer.byteLength(SOCKET) > 103) {
  throw new Error(`Control socket path is too long (${Buffer.byteLength(SOCKET)} bytes, max 103): ${SOCKET}\nSet JPILOT_MAC_SYNC_SOCKET to a shorter path.`);
}

const connect = () =>
  new Promise((resolve, reject) => {
    const sock = net.connect(SOCKET);
    sock.once('connect', () => resolve(sock));
    sock.once('error', reject);
  });

/** Send { cmd } to the running daemon. Rejects with a readable message if none is running. */
export async function askDaemon(cmd, args = {}) {
  let sock;
  try {
    sock = await connect();
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
      throw new Error('The jpilot-mac-sync daemon is not running. Start it with "jpilot-mac-sync watch" (or ./setup.sh --install-agent).');
    }
    throw err;
  }
  return new Promise((resolve, reject) => {
    let buf = '';
    sock.on('data', (d) => (buf += d));
    sock.on('error', reject);
    sock.on('end', () => {
      try {
        const reply = JSON.parse(buf);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.result);
      } catch {
        reject(new Error('The daemon sent an unreadable reply.'));
      }
    });
    sock.write(JSON.stringify({ cmd, ...args }) + '\n');
  });
}

/**
 * Listen for commands. handlers is { name: async (request) => result }.
 * Throws if another daemon already owns the socket. Returns a close() function.
 */
export async function serveControl(handlers, log) {
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(SOCKET)) {
    try {
      (await connect()).destroy();
      throw new Error('Another jpilot-mac-sync daemon is already running.');
    } catch (err) {
      if (err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') throw err;
      fs.rmSync(SOCKET, { force: true }); // left behind by a daemon that crashed
    }
  }

  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('error', () => {});
    sock.on('data', async (d) => {
      buf += d;
      if (!buf.includes('\n')) return;
      let reply;
      try {
        const req = JSON.parse(buf);
        const fn = handlers[req.cmd];
        if (!fn) throw new Error(`Unknown command "${req.cmd}". Known: ${Object.keys(handlers).join(', ')}.`);
        reply = { result: await fn(req) };
      } catch (err) {
        reply = { error: err.message };
      }
      // Close for certain once the reply is written: a client that waits for the end of the
      // reply (the J-Pilot plugin) must never be left waiting on a half-closed connection.
      sock.end(JSON.stringify(reply), () => sock.destroy());
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(SOCKET, resolve);
  });
  fs.chmodSync(SOCKET, 0o600);
  log.info(`Control socket: ${SOCKET}`);

  const close = () => {
    server.close();
    fs.rmSync(SOCKET, { force: true });
  };
  return close;
}

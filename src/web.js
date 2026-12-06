// Settings page for the running "watch" daemon.
//
//   serveWeb()  Daemon side: serves ui/index.html and a small JSON API on 127.0.0.1 only.
//
// Anything on this Mac can reach a localhost port, and so can web pages through
// the browser, so every request needs the access token (kept in the app folder,
// readable only by this user). "jpilot-mac-sync ui" opens the page with it; the page
// swaps it for a SameSite=Strict cookie. The Host header is checked against
// DNS rebinding, and changes also need a custom header, which a page on another
// site can't send without a CORS preflight that this server never approves.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { APP_DIR } from './config.js';

export const TOKEN_FILE = path.join(APP_DIR, 'ui-token');
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui', 'index.html');
const MAX_BODY = 16 * 1024 * 1024;

/** The access token: JPILOT_MAC_SYNC_UI_TOKEN if set, else one created on first use. */
export function uiToken() {
  const fromEnv = process.env.JPILOT_MAC_SYNC_UI_TOKEN?.trim();
  if (fromEnv) {
    if (fromEnv.length < 32 || !/^[0-9a-f]+$/.test(fromEnv)) throw new Error('JPILOT_MAC_SYNC_UI_TOKEN must be at least 32 hex characters (try: openssl rand -hex 24).');
    return fromEnv;
  }
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {
    /* create it below */
  }
  const t = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(APP_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
  return t;
}

const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookieToken = (req) => /(?:^|;\s*)jpilot_mac_sync=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';

/** Send JSON, or text when headers give a Content-Type. */
function send(res, status, body, headers = {}) {
  const json = !headers['Content-Type'];
  res.writeHead(status, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...(json ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    ...headers,
  });
  res.end(json ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Upload is too large (16 MB at most).'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Serve the page and the API. `routes` maps "METHOD /api/path" to
 * async ({ body, query, headers }) => result. JSON bodies arrive parsed; a route
 * named in `rawRoutes` gets the body as a Buffer instead.
 * Returns { url, close }.
 */
export async function serveWeb({ port, routes, rawRoutes = new Set(), log }) {
  const token = uiToken();
  const bind = '127.0.0.1';
  const hosts = new Set(['127.0.0.1', 'localhost']); // by name only, against DNS rebinding

  const server = http.createServer(async (req, res) => {
    try {
      if (!hosts.has((req.headers.host ?? '').replace(/:\d+$/, ''))) return send(res, 421, { error: 'Wrong host.' });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);

      if (req.method === 'GET' && url.pathname === '/') {
        const given = url.searchParams.get('token');
        if (given) {
          if (!same(given, token)) return send(res, 403, 'This link has expired. Run "jpilot-mac-sync ui" again.', { 'Content-Type': 'text/plain; charset=utf-8' });
          // Move the token out of the address bar and history into a cookie.
          return send(res, 303, '', {
            Location: '/',
            'Set-Cookie': `jpilot_mac_sync=${token}; HttpOnly; SameSite=Strict; Path=/`,
            'Content-Type': 'text/plain',
          });
        }
        if (!same(cookieToken(req), token)) {
          return send(res, 403, 'Open this page with "jpilot-mac-sync ui".', { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        return send(res, 200, fs.readFileSync(PAGE, 'utf8'), {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
      }

      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found.' });
      if (!same(cookieToken(req), token)) return send(res, 403, { error: 'Not signed in. Run "jpilot-mac-sync ui" again.' });
      if (req.method !== 'GET' && req.headers['x-jpilot-mac-sync'] !== '1') return send(res, 403, { error: 'Missing request header.' });

      const key = `${req.method} ${url.pathname}`;
      const route = routes[key];
      if (!route) return send(res, 404, { error: `No such API: ${key}` });
      let body;
      if (req.method !== 'GET') {
        const raw = await readBody(req);
        body = rawRoutes.has(key) ? raw : raw.length ? JSON.parse(raw.toString('utf8')) : {};
      }
      const result = await route({ body, query: Object.fromEntries(url.searchParams), headers: req.headers });
      send(res, 200, result ?? {});
    } catch (err) {
      send(res, err.status ?? 400, { error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', (err) =>
      reject(err.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use; set "palm.uiPort" to another port, or 0 to turn the settings page off.`) : err)
    );
    server.listen(port, bind, resolve);
  });
  const base = `http://127.0.0.1:${port}/`;
  log.info(`Settings page: run "jpilot-mac-sync ui" to open it (${base}).`);
  return { url: `${base}?token=${token}`, close: () => server.close() };
}

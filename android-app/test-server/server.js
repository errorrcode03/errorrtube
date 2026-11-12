#!/usr/bin/env node
/*
 * Isolated errorrTube test server for the Android WebView shell.
 *
 * This server is intentionally separate from the real errorrTube server:
 *   - no Google Drive access
 *   - no OAuth credentials
 *   - no real pairing store or user data
 *   - fake, generated media only
 *
 * Main HTTP server:   0.0.0.0:5055  (reachable from the emulator at 10.0.2.2)
 * Control server:     127.0.0.1:5056 (localhost only, test harness only)
 *
 * Nothing in this file writes outside android-app/test-server/.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MEDIA_DIR = path.join(ROOT, 'media');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'server.log');
const PORT = Number(process.env.ERRORRTUBE_TEST_PORT || 5055);
const CONTROL_PORT = Number(process.env.ERRORRTUBE_TEST_CONTROL_PORT || 5056);
const HTTPS_PORT = Number(process.env.ERRORRTUBE_TEST_HTTPS_PORT || 5443);
const COOKIE_NAME = 'errorrtube_device';
const COOKIE_MAX_AGE = 7 * 24 * 60 * 60;
const CODE_TTL_MS = 10 * 60 * 1000;
const VALID_MODES = new Set([
  'normal',
  'health-500',
  'health-429',
  'health-slow',
  'health-wrong-app',
  'claim-429',
  'claim-500',
  'claim-expired',
  'session-401',
  'page-500',
]);

fs.mkdirSync(LOG_DIR, { recursive: true });

let mainServer = null;

const state = {
  mode: 'normal',
  codes: new Map(), // code -> { expiresAt, used }
  devices: new Map(), // token -> { createdAt, revoked, expired }
  ranges: [], // { at, file, range, status }
};

function log(line) {
  const safe = String(line).replace(/[\r\n]+/g, ' ');
  const text = `${new Date().toISOString()} ${safe}\n`;
  try {
    fs.appendFileSync(LOG_FILE, text);
  } catch (_) {
    /* logging must never break a test */
  }
  process.stdout.write(text);
}

function json(res, status, body, extraHeaders) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(payload);
}

function html(res, status, body) {
  const payload = Buffer.from(body);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

function deviceFromRequest(req) {
  const token = parseCookies(req)[COOKIE_NAME];
  if (!token) return { token: null, device: null };
  return { token, device: state.devices.get(token) || null };
}

function sessionState(req) {
  const { token, device } = deviceFromRequest(req);
  if (!token) return { ok: false, reason: 'pairing_required' };
  if (!device) return { ok: false, reason: 'unknown_device' };
  if (device.revoked) return { ok: false, reason: 'revoked' };
  if (device.expired) return { ok: false, reason: 'expired' };
  return { ok: true, device };
}

function cookieHeader(token, secure) {
  const parts = [
    `${COOKIE_NAME}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${COOKIE_MAX_AGE}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function newPairCode() {
  return crypto.randomBytes(16).toString('hex');
}

function newDeviceToken() {
  return crypto.randomBytes(16).toString('hex');
}

function createPairCode() {
  const code = newPairCode();
  state.codes.set(code, { expiresAt: Date.now() + CODE_TTL_MS, used: false });
  return code;
}

function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function parseJsonBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function serveStaticFile(res, filePath, contentType) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    json(res, 404, { error: 'not_found' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

const MEDIA_TYPES = {
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
};

function serveMedia(req, res, relativeName) {
  const safeName = path.basename(relativeName);
  if (safeName !== relativeName) {
    json(res, 400, { error: 'bad_media_path' });
    return;
  }
  const ext = path.extname(safeName).toLowerCase();
  const contentType = MEDIA_TYPES[ext];
  if (!contentType) {
    json(res, 404, { error: 'unsupported_media' });
    return;
  }
  const filePath = path.join(MEDIA_DIR, safeName);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (_) {
    json(res, 404, { error: 'missing_media' });
    return;
  }

  const range = req.headers.range;
  let status = 200;
  let start = 0;
  let end = stat.size - 1;
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      json(res, 416, { error: 'bad_range' }, { 'Content-Range': `bytes */${stat.size}` });
      return;
    }
    if (match[1] === '' && match[2] === '') {
      json(res, 416, { error: 'bad_range' }, { 'Content-Range': `bytes */${stat.size}` });
      return;
    }
    if (match[1] === '') {
      const suffix = Number(match[2]);
      if (!Number.isFinite(suffix) || suffix <= 0) {
        json(res, 416, { error: 'bad_range' }, { 'Content-Range': `bytes */${stat.size}` });
        return;
      }
      start = Math.max(0, stat.size - suffix);
    } else {
      start = Number(match[1]);
    }
    if (match[2] !== '') end = Number(match[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= stat.size) {
      json(res, 416, { error: 'range_not_satisfiable' }, { 'Content-Range': `bytes */${stat.size}` });
      return;
    }
    end = Math.min(end, stat.size - 1);
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }

  headers['Content-Length'] = end - start + 1;
  res.writeHead(status, headers);
  state.ranges.push({
    at: new Date().toISOString(),
    file: safeName,
    range: range || null,
    status,
  });
  if (state.ranges.length > 200) state.ranges.shift();
  log(`MEDIA ${safeName} status=${status} range=${range ? 'yes' : 'no'} cookie=${deviceFromRequest(req).token ? 'yes' : 'no'}`);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

async function handleHandoffExchange(req, res, secure) {
  const body = await parseJsonBody(req);
  if (!body || typeof body.handoffCode !== 'string' || !/^[a-zA-Z0-9_-]{16,256}$/.test(body.handoffCode)) {
    json(res, 400, { error: 'Invalid or expired handoff code' });
    return;
  }
  const token = newDeviceToken();
  state.devices.set(token, {
    createdAt: Date.now(),
    revoked: false,
    expired: false,
  });
  log('HANDOFF exchange status=200 cookie=yes');
  json(res, 200, { success: true, account: { email: 'android-test@example.com' } }, {
    'Set-Cookie': cookieHeader(token, secure),
  });
}

async function handlePairClaim(req, res, secure) {
  if (state.mode === 'claim-429') {
    json(res, 429, { error: 'rate_limited' });
    return;
  }
  if (state.mode === 'claim-500') {
    json(res, 500, { error: 'server_error' });
    return;
  }
  if (state.mode === 'claim-expired') {
    json(res, 410, { error: 'expired' });
    return;
  }

  const body = await parseJsonBody(req);
  if (!body || typeof body.code !== 'string') {
    json(res, 400, { error: 'invalid_request' });
    return;
  }
  const code = body.code.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(code)) {
    json(res, 400, { error: 'invalid_code' });
    return;
  }
  const entry = state.codes.get(code);
  if (!entry) {
    json(res, 400, { error: 'invalid_code' });
    return;
  }
  if (entry.used) {
    json(res, 409, { error: 'already_used' });
    return;
  }
  if (entry.expiresAt < Date.now()) {
    entry.used = true;
    json(res, 410, { error: 'expired' });
    return;
  }

  entry.used = true;
  const token = newDeviceToken();
  state.devices.set(token, {
    createdAt: Date.now(),
    revoked: false,
    expired: false,
  });
  log(`PAIR claim status=200 cookie=yes`);
  json(res, 200, { paired: true }, { 'Set-Cookie': cookieHeader(token, secure) });
}

async function handleRequest(req, res, secure) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const cookiePresent = Boolean(deviceFromRequest(req).token);

  if (pathname === '/api/health') {
    if (state.mode === 'health-500') {
      json(res, 503, { app: 'errorrTube', ok: false, error: 'unavailable' });
      return;
    }
    if (state.mode === 'health-429') {
      json(res, 429, { app: 'errorrTube', ok: false, error: 'rate_limited' });
      return;
    }
    if (state.mode === 'health-wrong-app') {
      json(res, 200, { app: 'not-errorrtube', ok: true });
      return;
    }
    if (state.mode === 'health-slow') {
      setTimeout(() => {
        if (!res.writableEnded) json(res, 200, { app: 'errorrTube', ok: true, slow: true });
      }, 15000);
      return;
    }
    json(res, 200, { app: 'errorrTube', ok: true, test: true });
    return;
  }

  if (pathname === '/api/auth/handoff/exchange' && req.method === 'POST') {
    await handleHandoffExchange(req, res, secure);
    return;
  }

  if (pathname === '/api/pair/claim' && req.method === 'POST') {
    await handlePairClaim(req, res, secure);
    return;
  }

  if (pathname === '/api/session') {
    if (state.mode === 'session-401') {
      json(res, 401, { error: 'unauthorized' });
      return;
    }
    const session = sessionState(req);
    if (!session.ok) {
      json(res, 401, { paired: false, reason: session.reason });
      return;
    }
    json(res, 200, { paired: true, expiresIn: COOKIE_MAX_AGE });
    return;
  }

  if (pathname === '/api/pair/status') {
    const session = sessionState(req);
    json(res, 200, {
      paired: session.ok,
      reason: session.ok ? null : session.reason,
    });
    return;
  }

  if (pathname.startsWith('/api/video/')) {
    const session = sessionState(req);
    if (!session.ok) {
      json(res, 401, { error: session.reason });
      return;
    }
    serveMedia(req, res, decodeURIComponent(pathname.slice('/api/video/'.length)));
    return;
  }

  if (pathname === '/app.js') {
    serveStaticFile(res, path.join(PUBLIC_DIR, 'app.js'), 'application/javascript; charset=utf-8');
    return;
  }
  if (pathname === '/styles.css') {
    serveStaticFile(res, path.join(PUBLIC_DIR, 'styles.css'), 'text/css; charset=utf-8');
    return;
  }

  if (pathname === '/' || pathname === '/other') {
    if (state.mode === 'page-500') {
      html(res, 500, '<!doctype html><title>errorrTube</title><h1>Test server error</h1>');
      return;
    }
    const file = pathname === '/other' ? 'other.html' : 'index.html';
    serveStaticFile(res, path.join(PUBLIC_DIR, file), 'text/html; charset=utf-8');
    return;
  }

  json(res, 404, { error: 'not_found' });
  log(`REQ ${req.method} ${pathname} status=404 cookie=${cookiePresent ? 'yes' : 'no'}`);
}

function attachRequestLogging(server, secure) {
  server.on('request', (req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname === '/api/health' || pathname === '/api/session' || pathname === '/api/pair/claim') {
      res.on('finish', () => {
        log(`REQ ${req.method} ${pathname} status=${res.statusCode} cookie=${Boolean(deviceFromRequest(req).token) ? 'yes' : 'no'} tls=${secure ? 'yes' : 'no'}`);
      });
    }
  });
}

function startHttp() {
  const server = http.createServer((req, res) => {
    handleRequest(req, res, false).catch((error) => {
      log(`ERROR request status=500 message=${error.message}`);
      if (!res.headersSent) json(res, 500, { error: 'internal' });
      else res.destroy();
    });
  });
  attachRequestLogging(server, false);
  server.listen(PORT, '0.0.0.0', () => {
    log(`HTTP listening on 0.0.0.0:${PORT}`);
  });
  mainServer = server;
  return server;
}

function startHttps() {
  const certPath = path.join(ROOT, 'certs', 'server.crt');
  const keyPath = path.join(ROOT, 'certs', 'server.key');
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    log('HTTPS skipped: test-server/certs/server.crt and server.key not found');
    return null;
  }
  const server = https.createServer(
    {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath),
    },
    (req, res) => {
      handleRequest(req, res, true).catch((error) => {
        log(`ERROR https request status=500 message=${error.message}`);
        if (!res.headersSent) json(res, 500, { error: 'internal' });
        else res.destroy();
      });
    }
  );
  attachRequestLogging(server, true);
  server.listen(HTTPS_PORT, '0.0.0.0', () => {
    log(`HTTPS listening on 0.0.0.0:${HTTPS_PORT}`);
  });
  return server;
}

function startControl() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    try {
      if (req.method === 'POST' && url.pathname === '/new-pair') {
        const code = createPairCode();
        json(res, 200, { code });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/pause') {
        if (!mainServer) {
          json(res, 500, { error: 'no_http_server' });
          return;
        }
        log('CONTROL pause HTTP listener');
        try { mainServer.closeAllConnections?.(); } catch (_) {}
        mainServer.close(() => json(res, 200, { paused: true }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/resume') {
        if (!mainServer) {
          json(res, 500, { error: 'no_http_server' });
          return;
        }
        if (mainServer.listening) {
          json(res, 200, { resumed: true, already: true });
          return;
        }
        log('CONTROL resume HTTP listener');
        mainServer.listen(PORT, '0.0.0.0', () => json(res, 200, { resumed: true }));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/state') {
        json(res, 200, {
          mode: state.mode,
          codes: state.codes.size,
          devices: state.devices.size,
          ranges: state.ranges.slice(-10),
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/mode') {
        const body = await parseJsonBody(req);
        if (!body || !VALID_MODES.has(body.mode)) {
          json(res, 400, { error: 'bad_mode' });
          return;
        }
        state.mode = body.mode;
        log(`CONTROL mode=${state.mode}`);
        json(res, 200, { mode: state.mode });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/revoke') {
        let count = 0;
        for (const device of state.devices.values()) {
          if (!device.revoked) {
            device.revoked = true;
            count += 1;
          }
        }
        log(`CONTROL revoked=${count}`);
        json(res, 200, { revoked: count });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/expire') {
        let count = 0;
        for (const device of state.devices.values()) {
          if (!device.expired) {
            device.expired = true;
            count += 1;
          }
        }
        log(`CONTROL expired=${count}`);
        json(res, 200, { expired: count });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/reset') {
        state.mode = 'normal';
        state.codes.clear();
        state.devices.clear();
        state.ranges.length = 0;
        log('CONTROL reset');
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/ranges') {
        json(res, 200, { ranges: state.ranges });
        return;
      }
      json(res, 404, { error: 'not_found' });
    } catch (error) {
      json(res, 500, { error: 'control_error', message: error.message });
    }
  });
  server.listen(CONTROL_PORT, '127.0.0.1', () => {
    log(`CONTROL listening on 127.0.0.1:${CONTROL_PORT}`);
  });
  return server;
}

log('Starting isolated errorrTube test server');
mainServer = startHttp();
const httpsServer = startHttps();
startControl();

function shutdown(signal) {
  log(`Stopping test server (${signal})`);
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

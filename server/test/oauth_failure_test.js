'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER_ENTRY = path.join(__dirname, '../index.js');

// Nothing here talks to Google: each case is rejected before a token request.
// Run with `node test/oauth_failure_test.js` to match the other server suites.
function startServer({ port, dataDir, overrides }) {
  return spawn(process.execPath, [SERVER_ENTRY], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'true',
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
      GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock_client_secret',
      GOOGLE_REDIRECT_URI: `http://127.0.0.1:${port}/api/auth/google/callback`,
      TELEGRAM_BOT_TOKEN: '',
      REQUIRE_DEVICE_PAIRING: 'false',
      ...overrides
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function request(baseUrl, target) {
  return new Promise((resolve, reject) => {
    const url = new URL(target, baseUrl);
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'GET'
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function waitForHealth(baseUrl, proc) {
  let logs = '';
  proc.stdout.on('data', (d) => { logs += d.toString(); });
  proc.stderr.on('data', (d) => { logs += d.toString(); });
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await request(baseUrl, '/api/health');
      if (res.status === 200) return;
    } catch {}
  }
  throw new Error(`Server did not start.\n${logs}`);
}

const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function makeServer() {
  const port = 56400 + Math.floor(Math.random() * 900);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-oauth-test-'));
  tempDirs.push(dataDir);
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = startServer({ port, dataDir, overrides: {} });
  return { baseUrl, proc };
}

describe('Google OAuth failure handling', () => {
  it('a cancelled web sign-in returns to the site instead of a JSON error', async () => {
    const { baseUrl, proc } = makeServer();
    try {
      await waitForHealth(baseUrl, proc);
      const start = await request(baseUrl, '/api/auth/google?format=json');
      assert.equal(start.status, 200, start.body);
      const state = JSON.parse(start.body).state;
      assert.ok(state);

      // Google's consent screen reports a cancellation with the original state.
      const cancelled = await request(baseUrl, `/api/auth/google/callback?error=access_denied&state=${state}`);
      assert.equal(cancelled.status, 302, 'a cancelled sign-in must redirect back to the site');
      const location = new URL(String(cancelled.headers.location), baseUrl);
      assert.equal(location.origin, baseUrl);
      assert.equal(location.pathname, '/');
      assert.equal(location.searchParams.get('message'), 'Sign-in was cancelled');
    } finally {
      proc.kill();
    }
  });

  it('a cancelled Android sign-in returns to the app with its nonce', async () => {
    const { baseUrl, proc } = makeServer();
    try {
      await waitForHealth(baseUrl, proc);
      const nonce = 'abcdefghijklmnop1234';
      const start = await request(baseUrl, `/api/auth/google?format=json&client=android&app_nonce=${nonce}`);
      assert.equal(start.status, 200, start.body);
      const state = JSON.parse(start.body).state;
      assert.ok(state);

      const cancelled = await request(baseUrl, `/api/auth/google/callback?error=access_denied&state=${state}`);
      assert.equal(cancelled.status, 302);
      const location = new URL(String(cancelled.headers.location));
      assert.equal(location.protocol, 'errorrtube:');
      assert.equal(location.hostname, 'auth');
      assert.equal(location.pathname, '/callback');
      assert.equal(location.searchParams.get('error'), 'Sign-in was cancelled');
      assert.equal(location.searchParams.get('app_nonce'), nonce);
    } finally {
      proc.kill();
    }
  });

  it('a cancellation without a recognized state is still handled as a cancellation', async () => {
    const { baseUrl, proc } = makeServer();
    try {
      await waitForHealth(baseUrl, proc);
      const cancelled = await request(baseUrl, '/api/auth/google/callback?error=access_denied');
      assert.equal(cancelled.status, 302, cancelled.body);
      const location = new URL(String(cancelled.headers.location), baseUrl);
      assert.equal(location.searchParams.get('message'), 'Sign-in was cancelled');
    } finally {
      proc.kill();
    }
  });

  it('missing Google configuration refuses to start instead of failing at sign-in', async () => {
    const port = 57400 + Math.floor(Math.random() * 300);
    const baseUrl = `http://127.0.0.1:${port}`;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-oauth-test-'));
    tempDirs.push(dataDir);
    const proc = startServer({
      port,
      dataDir,
      overrides: { GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '' }
    });
    let logs = '';
    proc.stdout.on('data', (d) => { logs += d.toString(); });
    proc.stderr.on('data', (d) => { logs += d.toString(); });
    try {
      const exitCode = await new Promise((resolve) => {
        proc.on('exit', (code) => resolve(code));
        setTimeout(() => resolve(null), 15000);
      });
      assert.notEqual(exitCode, null, 'the server must not keep running without Google configuration');
      assert.match(logs, /GOOGLE_CLIENT_ID is required/);
      assert.match(logs, /GOOGLE_CLIENT_SECRET is required/);
      const health = await request(baseUrl, '/api/health').catch(() => null);
      assert.equal(health, null, 'no route may be reachable in the misconfigured state');
    } finally {
      proc.kill();
    }
  });
});

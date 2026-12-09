//
// server/test/watch_history_recent_test.js
//
// The account menu's History view is a rolling seven-day read of the existing
// per-account watch history:
// - only records with updatedAt inside the last seven days are returned
// - newest first, distinct by Drive file id, with persisted titles
// - account scope comes from the authenticated session, never a query parameter
// - legacy untitled records may be resolved through the authorized library
// - older history and playback progress stay stored (resume is unaffected)
// - the same account sees the same history from another device
// - signing out and choosing another account does not delete server data

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function createHttpClient(baseUrl, userAgent = '') {
  let cookies = {};

  function parseSetCookie(setCookieHeaders) {
    if (!setCookieHeaders) return;
    const headers = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    for (const header of headers) {
      const first = header.split(';')[0];
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      const expired = value === '' || /max-age=0/i.test(header);
      if (expired) delete cookies[name];
      else cookies[name] = value;
    }
  }

  function cookieHeader() {
    return Object.entries(cookies).map(([k, v]) => k + '=' + v).join('; ');
  }

  function request(method, reqPath, body = null) {
    return new Promise((resolve, reject) => {
      const url = new URL(reqPath, baseUrl);
      const headers = {};
      const existing = cookieHeader();
      if (existing) headers.Cookie = existing;
      if (userAgent) headers['User-Agent'] = userAgent;

      let payload = null;
      if (body !== null && body !== undefined) {
        payload = typeof body === 'string' ? body : JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          if (res.headers['set-cookie']) parseSetCookie(res.headers['set-cookie']);
          let json = null;
          try { json = JSON.parse(data); } catch {}
          resolve({ statusCode: res.statusCode, headers: res.headers, body: data, json });
        });
      });
      req.on('error', reject);
      if (payload !== null) req.write(payload);
      req.end();
    });
  }

  return {
    get: (p) => request('GET', p),
    post: (p, body) => request('POST', p, body),
    delete: () => Promise.resolve(),
    getCookies: () => ({ ...cookies })
  };
}

const PROFILES = {
  alice: { sub: 'google_sub_alice', email: 'alice@example.com', name: 'Alice Owner' },
  bob: { sub: 'google_sub_bob', email: 'bob@example.com', name: 'Bob Member' },
  charlie: { sub: 'google_sub_charlie', email: 'charlie@example.com', name: 'Charlie Member' }
};

const DRIVE_NAMES = {
  legacy_owner_file: 'Legacy Owner Video.mp4'
};

function createMockGoogleServer() {
  const metadataRequests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const grantType = params.get('grant_type');
        if (grantType === 'authorization_code') {
          const code = params.get('code') || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'mock_access_' + code,
            refresh_token: 'mock_refresh_' + code,
            expires_in: 3600,
            token_type: 'Bearer'
          }));
          return;
        }
        if (grantType === 'refresh_token') {
          const refreshToken = params.get('refresh_token') || '';
          const ownerSuffix = refreshToken.includes('alice') ? 'alice' : 'unknown';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'mock_refreshed_' + ownerSuffix + '_' + Date.now(),
            expires_in: 3600,
            token_type: 'Bearer'
          }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      });
      return;
    }

    if (url.pathname === '/userinfo' && req.method === 'GET') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const profileKey = Object.keys(PROFILES).find((key) => token.includes('_' + key));
      if (!profileKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
      const profile = PROFILES[profileKey];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sub: profile.sub,
        email: profile.email,
        email_verified: true,
        name: profile.name,
        picture: ''
      }));
      return;
    }

    if (url.pathname.startsWith('/drive/v3/files/') && req.method === 'GET') {
      const fileId = decodeURIComponent(url.pathname.slice('/drive/v3/files/'.length));
      metadataRequests.push(fileId);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: fileId, name: DRIVE_NAMES[fileId] || ('Drive video ' + fileId) }));
      return;
    }

    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [], nextPageToken: null }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  server.metadataRequests = metadataRequests;
  return server;
}

async function waitForServer(baseUrl, serverProc) {
  let output = '';
  if (serverProc?.stdout) serverProc.stdout.on('data', (d) => { output += d.toString(); });
  if (serverProc?.stderr) serverProc.stderr.on('data', (d) => { output += d.toString(); });
  for (let i = 0; i < 50; i++) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    try {
      const client = createHttpClient(baseUrl);
      const res = await client.get('/api/health');
      if (res.statusCode === 200 && res.json?.app === 'errorrTube') return;
    } catch {}
  }
  throw new Error('Server did not become healthy in time.\n' + output);
}

function startServer({ port, dataDir, mockGooglePort }) {
  return spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'true',
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: 'http://127.0.0.1:' + port,
      OWNER_EMAIL: 'alice@example.com',
      GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock_client_secret',
      GOOGLE_OAUTH_TOKEN_URL: 'http://127.0.0.1:' + mockGooglePort + '/token',
      GOOGLE_USERINFO_URL: 'http://127.0.0.1:' + mockGooglePort + '/userinfo',
      GOOGLE_REDIRECT_URI: 'http://127.0.0.1:' + port + '/api/auth/google/callback',
      GOOGLE_DRIVE_API_BASE: 'http://127.0.0.1:' + mockGooglePort + '/drive/v3',
      DEFAULT_FOLDER_ID: 'shared_library_root_folder',
      TOKEN_ENCRYPTION_KEY: 'test_watch_history_recent_encryption_key',
      ADMIN_TOKEN: '',
      TELEGRAM_BOT_TOKEN: '',
      REQUIRE_DEVICE_PAIRING: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

function stopServer(serverProc) {
  return new Promise((resolve) => {
    if (!serverProc || serverProc.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { serverProc.kill('SIGKILL'); } catch {}
      resolve();
    }, 5000);
    serverProc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { serverProc.kill('SIGTERM'); } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function signIn(client, profileKey, { invite = null } = {}) {
  const params = new URLSearchParams({ format: 'json' });
  if (invite) params.set('invite', invite);
  const start = await client.get('/api/auth/google?' + params.toString());
  assert.strictEqual(start.statusCode, 200, 'OAuth start failed: ' + start.body);
  const state = start.json?.state;
  assert(state, 'Expected OAuth state');
  const callback = await client.get('/api/auth/google/callback?code=' + encodeURIComponent(profileKey) + '&state=' + state);
  assert.strictEqual(callback.statusCode, 302, 'OAuth callback failed: ' + callback.body);
  return callback;
}

async function accountSession(client) {
  const res = await client.get('/api/session');
  assert.strictEqual(res.statusCode, 200, 'GET /api/session failed: ' + res.body);
  return res.json;
}

function entryIds(recent) {
  return (recent.json?.entries || []).map((entry) => entry.id);
}

function assertOnlyPrefix(entries, label, prefix) {
  for (const entry of entries) {
    assert(String(entry.id).startsWith(prefix), label + ' contains foreign history: ' + entry.id);
  }
}

async function run() {
  console.log('=============================================================');
  console.log('  errorrTube Seven-Day Watch History Verification');
  console.log('=============================================================\n');

  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-recent-history-'));
  const historyFile = path.join(tempDir, 'watch_history.json');
  const port = 58000 + Math.floor(Math.random() * 1500);
  const baseUrl = 'http://127.0.0.1:' + port;
  let server = startServer({ port, dataDir: tempDir, mockGooglePort });

  try {
    await waitForServer(baseUrl, server);

    console.log('Setup: owner, Bob, and Charlie sign in...');
    const owner = createHttpClient(baseUrl, 'Browser/Alice-PC');
    await signIn(owner, 'alice');
    const ownerSession = await accountSession(owner);
    assert.strictEqual(ownerSession.role, 'owner');
    const ownerId = ownerSession.accountId;
    assert(ownerId, 'Owner account id missing');

    const bobInvite = await owner.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    assert.strictEqual(bobInvite.statusCode, 200, bobInvite.body);
    const bobA = createHttpClient(baseUrl, 'Browser/Bob-Laptop');
    await signIn(bobA, 'bob', { invite: bobInvite.json.invite.code });
    const bobSession = await accountSession(bobA);
    assert.strictEqual(bobSession.role, 'member');
    const bobId = bobSession.accountId;
    assert(bobId && bobId !== ownerId);

    const bobB = createHttpClient(baseUrl, 'Browser/Bob-Phone');
    await signIn(bobB, 'bob');

    const charlieInvite = await owner.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    assert.strictEqual(charlieInvite.statusCode, 200, charlieInvite.body);
    const charlie = createHttpClient(baseUrl, 'Browser/Charlie-PC');
    await signIn(charlie, 'charlie', { invite: charlieInvite.json.invite.code });
    const charlieSession = await accountSession(charlie);
    const charlieId = charlieSession.accountId;
    assert(charlieId && charlieId !== bobId && charlieId !== ownerId);
    console.log('  \u2713 Three accounts signed in\n');

    console.log('Test 1: Playback progress persists a sanitized display title...');
    const firstPost = await bobA.post('/api/history', {
      fileId: 'bob_recent_file',
      currentTime: 120,
      duration: 600,
      progress: 20,
      watched: false,
      title: '  Bob\nRecent\tEpisode  '
    });
    assert.strictEqual(firstPost.statusCode, 200, firstPost.body);
    assert.strictEqual(firstPost.json.success, true);

    const firstRecent = await bobA.get('/api/history/recent');
    assert.strictEqual(firstRecent.statusCode, 200, firstRecent.body);
    assert.match(String(firstRecent.headers['cache-control'] || ''), /no-store/i);
    assert.deepStrictEqual(entryIds(firstRecent), ['bob_recent_file']);
    assert.strictEqual(firstRecent.json.entries[0].title, 'Bob Recent Episode');
    assert.strictEqual(firstRecent.json.entries[0].currentTime, 120);
    assert.strictEqual(firstRecent.json.entries[0].progress, 20);
    assert.strictEqual(firstRecent.json.windowDays, 7);
    assert.strictEqual(firstRecent.json.since, firstRecent.json.now - 7 * DAY_MS);

    const progressOnly = await bobA.post('/api/history', {
      fileId: 'bob_recent_file',
      currentTime: 300,
      duration: 600,
      progress: 50
    });
    assert.strictEqual(progressOnly.statusCode, 200, progressOnly.body);
    const afterProgress = await bobA.get('/api/history/recent');
    assert.strictEqual(afterProgress.json.entries[0].title, 'Bob Recent Episode', 'A progress-only update must not clear the stored title');
    assert.strictEqual(afterProgress.json.entries[0].currentTime, 300);

    const spoofed = await bobA.get('/api/history/recent?userEmail=charlie@example.com');
    assert.deepStrictEqual(entryIds(spoofed), ['bob_recent_file'], 'A query string must not select another account');
    console.log('  \u2713 Titles persist and account scope comes from the session\n');

    await new Promise((resolve) => setTimeout(resolve, 1200));
    await stopServer(server);
    assert(fs.existsSync(historyFile), 'watch_history.json must be written to DATA_DIR');

    const stored = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert(stored.accounts[bobId], 'Bob history must be stored under his account id');
    const now = Date.now();

    stored.accounts[bobId].bob_recent_file.updatedAt = now - 2 * HOUR_MS;
    stored.accounts[bobId].bob_six_day_file = {
      currentTime: 60,
      duration: 600,
      progress: 10,
      watched: false,
      updatedAt: now - 6 * DAY_MS,
      title: 'Bob Six Day Video'
    };
    stored.accounts[bobId].bob_untitled_file = {
      currentTime: 0,
      duration: 300,
      progress: 0,
      watched: false,
      updatedAt: now - 5 * HOUR_MS
    };
    stored.accounts[bobId].bob_old_file = {
      currentTime: 42,
      duration: 600,
      progress: 7,
      watched: false,
      updatedAt: now - 8 * DAY_MS,
      title: 'Too Old To Show'
    };
    stored.accounts[bobId].bob_future_file = {
      currentTime: 1,
      duration: 60,
      progress: 2,
      watched: false,
      updatedAt: now + 10 * 60 * 1000,
      title: 'Future Record'
    };

    stored.accounts[charlieId] = {};
    for (let i = 0; i < 105; i += 1) {
      stored.accounts[charlieId]['charlie_' + String(i).padStart(3, '0')] = {
        currentTime: 5,
        duration: 100,
        progress: 5,
        watched: false,
        updatedAt: now - HOUR_MS - i * 60 * 1000,
        title: 'Charlie Video ' + i
      };
    }

    stored.accounts[ownerId] = {
      legacy_owner_file: {
        currentTime: 10,
        duration: 100,
        progress: 10,
        watched: false,
        updatedAt: now - 3 * HOUR_MS
      },
      owner_old_file: {
        currentTime: 30,
        duration: 100,
        progress: 30,
        watched: false,
        updatedAt: now - 9 * DAY_MS,
        title: 'Old Owner Video'
      }
    };

    stored.global = {
      global_shared_file: {
        currentTime: 12,
        duration: 100,
        progress: 12,
        watched: false,
        updatedAt: now - 90 * 60 * 1000,
        title: 'Global Shared Video'
      }
    };
    fs.writeFileSync(historyFile, JSON.stringify(stored, null, 2), 'utf8');

    server = startServer({ port, dataDir: tempDir, mockGooglePort });
    await waitForServer(baseUrl, server);

    console.log('Test 2: The read model is rolling, newest-first, and account-scoped...');
    const bobAgain = createHttpClient(baseUrl, 'Browser/Bob-Tablet');
    await signIn(bobAgain, 'bob');
    const bobRecent = await bobAgain.get('/api/history/recent');
    assert.strictEqual(bobRecent.statusCode, 200, bobRecent.body);
    assert.match(String(bobRecent.headers['cache-control'] || ''), /no-store/i);
    assert.strictEqual(bobRecent.json.windowDays, 7);
    assert.strictEqual(bobRecent.json.since, bobRecent.json.now - 7 * DAY_MS);
    assert.deepStrictEqual(
      entryIds(bobRecent),
      ['bob_recent_file', 'bob_untitled_file', 'bob_six_day_file'],
      'Expected only Bob records inside the seven-day window, newest first: ' + bobRecent.body
    );
    assert.strictEqual(bobRecent.json.entries[0].title, 'Bob Recent Episode');
    assert.strictEqual(bobRecent.json.entries[0].currentTime, 300);
    assert.strictEqual(bobRecent.json.entries[0].progress, 50);
    assert.strictEqual(bobRecent.json.entries[1].title, '', 'A legacy untitled member record falls back safely');
    assert.strictEqual(bobRecent.json.entries[2].title, 'Bob Six Day Video');
    assert.strictEqual(bobRecent.json.truncated, false);
    for (const entry of bobRecent.json.entries) {
      assert(entry.updatedAt >= bobRecent.json.since, 'Entry older than the window: ' + JSON.stringify(entry));
      assert(entry.updatedAt <= bobRecent.json.now + 60 * 1000, 'Future entry leaked: ' + JSON.stringify(entry));
    }
    assertOnlyPrefix(bobRecent.json.entries, 'Bob history', 'bob_');
    assert.deepStrictEqual(entryIds(await bobAgain.get('/api/history/recent')), entryIds(bobRecent), 'Second read is stable');

    const bobOtherDevice = await bobB.get('/api/history/recent');
    assert.deepStrictEqual(entryIds(bobOtherDevice), entryIds(bobRecent), 'Same account syncs across devices');

    const bobSpoofed = await bobAgain.get('/api/history/recent?userEmail=charlie@example.com');
    assert.deepStrictEqual(entryIds(bobSpoofed), entryIds(bobRecent), 'userEmail cannot select another account');

    const charlieRecent = await charlie.get('/api/history/recent');
    assert.strictEqual(charlieRecent.statusCode, 200, charlieRecent.body);
    assert.strictEqual(charlieRecent.json.entries.length, 100, 'History view is capped at 100 rows');
    assert.strictEqual(charlieRecent.json.truncated, true);
    assert.strictEqual(charlieRecent.json.entries[0].id, 'charlie_000');
    assert(charlieRecent.json.entries.every((entry) => entry.id.startsWith('charlie_')));
    assertOnlyPrefix(charlieRecent.json.entries, 'Charlie history', 'charlie_');

    const unauthenticated = await createHttpClient(baseUrl).get('/api/history/recent');
    assert.strictEqual(unauthenticated.statusCode, 401, 'Unauthenticated history read must be rejected: ' + unauthenticated.body);
    console.log('  \u2713 Rolling window, order, cap, and account isolation verified\n');

    console.log('Test 3: Legacy titles resolve through the authorized library...');
    const ownerAgain = createHttpClient(baseUrl, 'Browser/Alice-Tablet');
    await signIn(ownerAgain, 'alice');
    const ownerRecent = await ownerAgain.get('/api/history/recent');
    assert.strictEqual(ownerRecent.statusCode, 200, ownerRecent.body);
    assert.deepStrictEqual(entryIds(ownerRecent), ['legacy_owner_file'], ownerRecent.body);
    assert.strictEqual(ownerRecent.json.entries[0].title, 'Legacy Owner Video');
    assert(mockGoogle.metadataRequests.includes('legacy_owner_file'), 'Expected an authorized Drive metadata lookup');
    console.log('  \u2713 Legacy record title resolved server-side\n');

    console.log('Test 4: Older history and resume progress stay stored...');
    const fullHistory = await bobAgain.get('/api/history');
    assert.strictEqual(fullHistory.statusCode, 200, fullHistory.body);
    assert(fullHistory.json.watchHistory.bob_old_file, 'The eight-day-old record must still be stored');
    assert.strictEqual(fullHistory.json.watchHistory.bob_old_file.currentTime, 42);
    assert.strictEqual(fullHistory.json.watchHistory.bob_old_file.progress, 7);
    assert(fullHistory.json.watchHistory.bob_future_file, 'A future-dated record must not be deleted either');
    console.log('  \u2713 The seven-day view does not delete or rewrite history\n');

    console.log('Test 5: Signing out and switching accounts preserves server data...');
    const logout = await bobAgain.post('/api/auth/logout');
    assert.strictEqual(logout.statusCode, 200, logout.body);
    const signedOutSession = await bobAgain.get('/api/session');
    assert.notStrictEqual(signedOutSession.json.isAuthenticated, true, 'Logout must end the browser session');

    const bobSwitched = createHttpClient(baseUrl, 'Browser/Bob-New-Session');
    await signIn(bobSwitched, 'bob');
    const switchedSession = await accountSession(bobSwitched);
    assert.strictEqual(switchedSession.accountId, bobId);
    assert.strictEqual(switchedSession.libraryAvailable, true, 'The shared library grant must survive sign-out');
    assert.deepStrictEqual(
      entryIds(await bobSwitched.get('/api/history/recent')),
      entryIds(bobRecent),
      'History must still be available after switching back to the same account'
    );

    await new Promise((resolve) => setTimeout(resolve, 1200));
    const afterSwitch = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
    assert(afterSwitch.accounts[bobId], 'Sign-out must not delete the account history bucket');
    assert(afterSwitch.accounts[bobId].bob_old_file, 'Sign-out must not delete older history');
    assert(afterSwitch.accounts[charlieId]['charlie_000'], 'One account signing out must not affect another');

    const accounts = await ownerAgain.get('/api/admin/accounts');
    assert.strictEqual(accounts.statusCode, 200, accounts.body);
    const bobAccount = (accounts.json.accounts || []).find((account) => account.id === bobId);
    assert(bobAccount, 'Bob account must still exist');
    assert.notStrictEqual(bobAccount.status, 'disabled', 'Sign-out must not disable the account');
    console.log('  \u2713 Sign-out is device-local; server data and the library survive\n');

    console.log('Test 6: Title input is sanitized and capped...');
    const longTitle = 'X'.repeat(400);
    const longPost = await bobSwitched.post('/api/history', {
      fileId: 'bob_untitled_file',
      currentTime: 12,
      duration: 300,
      progress: 4,
      title: longTitle
    });
    assert.strictEqual(longPost.statusCode, 200, longPost.body);
    const capped = await bobSwitched.get('/api/history/recent');
    const cappedEntry = capped.json.entries.find((entry) => entry.id === 'bob_untitled_file');
    assert.strictEqual(cappedEntry.title.length, 300);
    assert.strictEqual(cappedEntry.title, longTitle.slice(0, 300));
    await bobSwitched.post('/api/history', { fileId: 'bob_untitled_file', currentTime: 20, duration: 300, progress: 7, title: '   ' });
    const keptTitle = await bobSwitched.get('/api/history/recent');
    assert.strictEqual(keptTitle.json.entries.find((entry) => entry.id === 'bob_untitled_file').title, longTitle.slice(0, 300));
    console.log('  \u2713 Titles are trimmed, bounded, and never erased by a blank update\n');

    console.log('=============================================================');
    console.log('  All seven-day watch history checks passed');
    console.log('=============================================================');
  } finally {
    await stopServer(server);
    try { mockGoogle.close(); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

run().catch((err) => {
  console.error('\n\u2717 Seven-day watch history test failed:');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

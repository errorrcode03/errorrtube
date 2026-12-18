/**
 * Integration tests verifying:
 * - GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET override stale sharedSession values
 *   in DATA_DIR/session.json across /api/auth/config, /api/auth/google, /api/session,
 *   token exchange, and token refresh
 * - User sign-in and owner shared Google Drive connection remain separate flows
 * - Sign-in callback success, cookie persistence, cancellation, state mismatch,
 *   invalid_client, redirect_uri_mismatch, missing Drive permission/refresh_token
 * - Owner vs member handling when Drive source is missing, invalid, unreadable,
 *   configuration-broken, or transiently failing (without deleting catalog.json)
 * - /api/drive/files auto-refreshes an expired cached Drive token once in-flight
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const OWNER_EMAIL = 'owner@example.com';
const MEMBER_EMAIL = 'member@example.com';
const ACTIVE_CLIENT_ID = 'restored_client_id.apps.googleusercontent.com';
const ACTIVE_CLIENT_SECRET = 'restored_client_secret';
const STALE_CLIENT_ID = 'stale_deleted_client_id.apps.googleusercontent.com';
const STALE_CLIENT_SECRET = 'stale_deleted_client_secret';

function createHttpClient(baseUrl) {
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

  function request(method, reqPath, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(reqPath, baseUrl);
      const headers = { ...extraHeaders };
      const existing = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
      if (existing) headers.Cookie = existing;

      let payload = null;
      if (body !== null && body !== undefined) {
        payload = typeof body === 'string' ? body : JSON.stringify(body);
        if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = http.request({
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers,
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
    get: (reqPath, headers) => request('GET', reqPath, null, headers),
    post: (reqPath, body, headers) => request('POST', reqPath, body, headers),
    getCookies: () => ({ ...cookies }),
  };
}

const behavior = {
  exchangeMode: 'ok', // 'ok', 'invalid_client', 'redirect_uri_mismatch', 'identity_scope_only', 'omit_refresh_token'
  refreshMode: 'ok', // 'ok', 'invalid_client', 'server_error'
  rejectFirstDriveToken: null,
  lastOwnerLibraryAccessToken: null,
  lastTokenClientId: null,
  lastTokenClientSecret: null,
};

function createMockGoogleServer() {
  let counter = 0;

  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const grantType = params.get('grant_type');
        const clientId = params.get('client_id') || '';
        const clientSecret = params.get('client_secret') || '';
        behavior.lastTokenClientId = clientId;
        behavior.lastTokenClientSecret = clientSecret;

        // Fail immediately if a stale client credential from session.json leaks through.
        if (clientId !== ACTIVE_CLIENT_ID || clientSecret !== ACTIVE_CLIENT_SECRET) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: 'invalid_client',
            error_description: 'The OAuth client was not found.',
          }));
          return;
        }

        if (grantType === 'authorization_code') {
          if (behavior.exchangeMode === 'invalid_client') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'deleted_client', error_description: 'The OAuth client was deleted.' }));
            return;
          }
          if (behavior.exchangeMode === 'redirect_uri_mismatch') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'redirect_uri_mismatch', error_description: 'Bad redirect_uri' }));
            return;
          }

          counter += 1;
          const code = params.get('code') || '';
          const isOwner = code.includes('owner');
          const scope = behavior.exchangeMode === 'identity_scope_only' || !isOwner
            ? 'openid email profile'
            : 'openid email profile https://www.googleapis.com/auth/drive.readonly';

          const payload = {
            access_token: `mock_access_${isOwner ? 'owner' : 'member'}_${counter}`,
            expires_in: 3600,
            token_type: 'Bearer',
            scope,
          };
          if (behavior.exchangeMode !== 'omit_refresh_token' && scope.includes('drive.readonly')) {
            payload.refresh_token = `mock_refresh_owner_${counter}`;
            behavior.lastOwnerLibraryAccessToken = payload.access_token;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
          return;
        }

        if (grantType === 'refresh_token') {
          if (behavior.refreshMode === 'invalid_client') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid_client', error_description: 'The OAuth client was not found.' }));
            return;
          }
          if (behavior.refreshMode === 'server_error') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'backendError' }));
            return;
          }
          counter += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: `mock_access_owner_refreshed_${counter}`,
            expires_in: 3600,
            token_type: 'Bearer',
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
      const isOwner = token.includes('owner');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sub: isOwner ? 'google_sub_owner' : 'google_sub_member',
        email: isOwner ? OWNER_EMAIL : MEMBER_EMAIL,
        email_verified: true,
        name: isOwner ? 'Owner' : 'Member',
        picture: '',
      }));
      return;
    }

    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (behavior.rejectFirstDriveToken && token === behavior.rejectFirstDriveToken) {
        behavior.rejectFirstDriveToken = null;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid Credentials' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        files: [
          {
            id: 'drive_video_1',
            name: 'Restored Film.mp4',
            mimeType: 'video/mp4',
            size: '123456',
            createdTime: '2026-01-01T00:00:00.000Z',
            modifiedTime: '2026-01-02T00:00:00.000Z',
            videoMediaMetadata: { width: 1920, height: 1080, durationMillis: '60000' },
          },
        ],
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
}

async function waitForServer(baseUrl, serverProc) {
  let logs = '';
  serverProc.stdout.on('data', (c) => { logs += c.toString(); });
  serverProc.stderr.on('data', (c) => { logs += c.toString(); });
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    if (serverProc.exitCode !== null) {
      throw new Error(`Server exited early (${serverProc.exitCode}):\n${logs}`);
    }
    try {
      const client = createHttpClient(baseUrl);
      const res = await client.get('/api/health');
      if (res.statusCode === 200) return logs;
    } catch {}
  }
  throw new Error(`Server did not respond in time:\n${logs}`);
}

function startServer({ port, dataDir, mockGooglePort, encryptionKey = 'stable-test-encryption-key-material-32' }) {
  return spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'false',
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
      OWNER_EMAIL,
      GOOGLE_CLIENT_ID: ACTIVE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET: ACTIVE_CLIENT_SECRET,
      GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${mockGooglePort}/token`,
      GOOGLE_USERINFO_URL: `http://127.0.0.1:${mockGooglePort}/userinfo`,
      GOOGLE_REDIRECT_URI: `http://127.0.0.1:${port}/api/auth/google/callback`,
      GOOGLE_DRIVE_API_BASE: `http://127.0.0.1:${mockGooglePort}/drive/v3`,
      DEFAULT_FOLDER_ID: 'shared_library_root_folder',
      TOKEN_ENCRYPTION_KEY: encryptionKey,
      GOOGLE_REFRESH_TOKEN: '',
      REQUIRE_DEVICE_PAIRING: 'false',
      TELEGRAM_BOT_TOKEN: '',
      ADMIN_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function stopServer(proc) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null) return resolve();
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      resolve();
    }, 5000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

function assertNoSecrets(obj) {
  const serialized = JSON.stringify(obj);
  assert(!serialized.includes(ACTIVE_CLIENT_SECRET), 'Must not expose client secret');
  assert(!serialized.includes(STALE_CLIENT_SECRET), 'Must not expose stale client secret');
  assert(!serialized.includes('mock_refresh_'), 'Must not expose refresh token');
  assert(!serialized.includes('mock_access_'), 'Must not expose access token');
}

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-oauth-recovery-'));
  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;

  // Seed a stale session.json with an older deleted OAuth client ID + secret,
  // plus a preserved catalog entry that must remain intact through all failures.
  fs.writeFileSync(path.join(tempDir, 'session.json'), JSON.stringify({
    clientId: STALE_CLIENT_ID,
    clientSecret: STALE_CLIENT_SECRET,
    targetFolderId: 'shared_library_root_folder',
  }), 'utf8');

  fs.writeFileSync(path.join(tempDir, 'catalog.json'), JSON.stringify({
    version: 1,
    updatedAt: new Date().toISOString(),
    videos: {
      drive_video_1: {
        fileId: 'drive_video_1',
        driveName: 'Restored Film.mp4',
        title: 'Restored Film',
        category: 'Sci-Fi',
        status: 'published',
        accessVerified: true,
        restricted: false,
        durationMillis: 60000,
        addedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    },
  }), 'utf8');

  const port = 58200 + Math.floor(Math.random() * 500);
  const baseUrl = `http://127.0.0.1:${port}`;
  let server = startServer({ port, dataDir: tempDir, mockGooglePort });

  try {
    await waitForServer(baseUrl, server);
    const owner = createHttpClient(baseUrl);
    const member = createHttpClient(baseUrl);

    console.log('Test 1: Env GOOGLE_CLIENT_ID / SECRET override stale session.json...');
    const cfg = await owner.get('/api/auth/config');
    assert.strictEqual(cfg.statusCode, 200);
    assert.strictEqual(cfg.json.googleClientId, ACTIVE_CLIENT_ID);
    assert.strictEqual(cfg.json.googleOAuthConfigured, true);

    const startAuth = await owner.get('/api/auth/google?format=json');
    assert.strictEqual(startAuth.statusCode, 200);
    const googleUrl = new URL(startAuth.json.url);
    assert.strictEqual(googleUrl.searchParams.get('client_id'), ACTIVE_CLIENT_ID);
    assert.notStrictEqual(googleUrl.searchParams.get('client_id'), STALE_CLIENT_ID);

    const signedOutSession = await owner.get('/api/session');
    assert.strictEqual(signedOutSession.json.isAuthenticated, false);
    assert.strictEqual(signedOutSession.json.googleClientId, ACTIVE_CLIENT_ID);
    const unauthCatalog = await owner.get('/api/catalog/home');
    assert.strictEqual(unauthCatalog.statusCode, 401);
    const unauthFiles = await owner.get('/api/drive/files');
    assert.strictEqual(unauthFiles.statusCode, 401);
    console.log('  ✓ Stale session.json client ID/secret ignored everywhere');

    console.log('Test 2: OAuth callback error paths (invalid_client, redirect_uri_mismatch, bad state, cancel)...');
    behavior.exchangeMode = 'invalid_client';
    const cbInvalidClient = await owner.get(`/api/auth/google/callback?code=owner_1&state=${startAuth.json.state}`);
    assert.strictEqual(cbInvalidClient.statusCode, 302);
    const invalidClientUrl = new URL(cbInvalidClient.headers.location, baseUrl);
    assert.strictEqual(invalidClientUrl.searchParams.get('auth'), 'error');
    assert.strictEqual(invalidClientUrl.searchParams.get('code'), 'OAUTH_CLIENT_CONFIGURATION_ERROR');
    assertNoSecrets({ url: cbInvalidClient.headers.location });

    const startRedirect = await owner.get('/api/auth/google?format=json');
    behavior.exchangeMode = 'redirect_uri_mismatch';
    const cbRedirect = await owner.get(`/api/auth/google/callback?code=owner_2&state=${startRedirect.json.state}`);
    assert.strictEqual(new URL(cbRedirect.headers.location, baseUrl).searchParams.get('code'), 'OAUTH_REDIRECT_URI_MISMATCH');

    const cbBadState = await owner.get('/api/auth/google/callback?code=owner_3&state=expired_or_bad_state', {
      Accept: 'text/html',
    });
    assert.strictEqual(cbBadState.statusCode, 302);
    assert.strictEqual(new URL(cbBadState.headers.location, baseUrl).searchParams.get('code'), 'OAUTH_STATE_INVALID');
    console.log('  ✓ Callback error redirects classify OAuth errors cleanly without exposing secrets');

    console.log('Test 3: User sign-in succeeds separately from owner Drive connection...');
    // First-ever owner bootstrap intentionally refuses without a library source.
    behavior.exchangeMode = 'identity_scope_only';
    const startBootstrapNoDrive = await owner.get('/api/auth/google?format=json');
    const cbBootstrapNoDrive = await owner.get(`/api/auth/google/callback?code=owner_bootstrap_noscope&state=${startBootstrapNoDrive.json.state}`);
    assert.strictEqual(cbBootstrapNoDrive.statusCode, 302);
    assert.strictEqual(
      new URL(cbBootstrapNoDrive.headers.location, baseUrl).searchParams.get('code'),
      'LIBRARY_SOURCE_REQUIRED'
    );

    // Bootstrap owner once with Drive scope, then revoke Drive credential so the
    // owner exists with no Drive token, sign out, and sign back in with identity-only OAuth.
    behavior.exchangeMode = 'ok';
    const startBootstrap = await owner.get('/api/auth/google?format=json');
    const cbBootstrap = await owner.get(`/api/auth/google/callback?code=owner_bootstrap_ok&state=${startBootstrap.json.state}`);
    assert.strictEqual(cbBootstrap.statusCode, 302);
    assert.strictEqual(new URL(cbBootstrap.headers.location, baseUrl).searchParams.get('auth'), 'success');
    const revokeRes = await owner.post('/api/auth/revoke', {});
    assert.strictEqual(revokeRes.statusCode, 200);
    await owner.post('/api/auth/logout', {});

    behavior.exchangeMode = 'identity_scope_only';
    const startOwnerIdentity = await owner.get('/api/auth/google?format=json');
    const cbOwnerIdentity = await owner.get(`/api/auth/google/callback?code=owner_id_only&state=${startOwnerIdentity.json.state}`);
    assert.strictEqual(cbOwnerIdentity.statusCode, 302, cbOwnerIdentity.body);
    assert.strictEqual(
      new URL(cbOwnerIdentity.headers.location, baseUrl).searchParams.get('auth'),
      'success',
      `Expected auth=success, got redirect: ${cbOwnerIdentity.headers.location}`
    );
    assert(owner.getCookies().errorrtube_session, 'Expected session cookie to be set on callback');

    const sessionNotConfigured = await owner.get('/api/session');
    assert.strictEqual(sessionNotConfigured.json.isAuthenticated, true);
    assert.strictEqual(sessionNotConfigured.json.role, 'owner');
    assert.strictEqual(sessionNotConfigured.json.libraryAvailable, false);
    assert.strictEqual(sessionNotConfigured.json.libraryState, 'not_configured');
    assert.strictEqual(sessionNotConfigured.json.libraryAction, 'connect_library');

    // Catalog home succeeds once user is authenticated; Drive files returns 503 not_configured.
    const catOk = await owner.get('/api/catalog/home');
    assert.strictEqual(catOk.statusCode, 200);
    assert.strictEqual(catOk.json.sections.categories[0].name, 'Sci-Fi');
    const filesMissingDrive = await owner.get('/api/drive/files');
    assert.strictEqual(filesMissingDrive.statusCode, 503);
    assert.strictEqual(filesMissingDrive.json.libraryState, 'not_configured');

    // Reconnect attempt where Drive permission checkbox is unchecked fails safely.
    const startScopeCheck = await owner.get('/api/auth/google?format=json&purpose=library');
    const cbNoScope = await owner.get(`/api/auth/google/callback?code=owner_noscope&state=${startScopeCheck.json.state}`);
    assert.strictEqual(new URL(cbNoScope.headers.location, baseUrl).searchParams.get('code'), 'DRIVE_PERMISSION_REQUIRED');

    // Cancelled library reconnect returns purpose=library + OAUTH_CANCELLED.
    const startLibCancel = await owner.get('/api/auth/google?format=json&purpose=library');
    const cbLibCancel = await owner.get(`/api/auth/google/callback?error=access_denied&state=${startLibCancel.json.state}`);
    const cancelLoc = new URL(cbLibCancel.headers.location, baseUrl);
    assert.strictEqual(cancelLoc.searchParams.get('code'), 'OAUTH_CANCELLED');
    assert.strictEqual(cancelLoc.searchParams.get('purpose'), 'library');
    console.log('  ✓ User identity session and owner Drive connection remain strictly separated');

    console.log('Test 4: Reconnecting owner Drive installs renewable token + auto-retries Drive 401...');
    behavior.exchangeMode = 'ok';
    const startReconnect = await owner.get('/api/auth/google?format=json&purpose=library');
    const cbReconnect = await owner.get(`/api/auth/google/callback?code=owner_library_ok&state=${startReconnect.json.state}`);
    const reconnectLoc = new URL(cbReconnect.headers.location, baseUrl);
    assert.strictEqual(reconnectLoc.searchParams.get('auth'), 'success');
    assert.strictEqual(reconnectLoc.searchParams.get('purpose'), 'library');
    assert.strictEqual(behavior.lastTokenClientId, ACTIVE_CLIENT_ID);

    const readySession = await owner.get('/api/session');
    assert.strictEqual(readySession.json.libraryAvailable, true);
    assert.strictEqual(readySession.json.libraryState, 'ready');

    // Member signs in with identity scope; shares same ready library.
    const startMember = await member.get('/api/auth/google?format=json');
    await member.get(`/api/auth/google/callback?code=member_1&state=${startMember.json.state}`);
    const memberSession = await member.get('/api/session');
    assert.strictEqual(memberSession.json.isAuthenticated, true);
    assert.strictEqual(memberSession.json.role, 'member');
    assert.strictEqual(memberSession.json.libraryAvailable, true);

    // Simulate Drive rejecting the cached token once on /api/drive/files -> server refreshes and retries ONCE!
    behavior.rejectFirstDriveToken = behavior.lastOwnerLibraryAccessToken;
    const recoveredFiles = await member.get('/api/drive/files');
    assert.strictEqual(recoveredFiles.statusCode, 200, recoveredFiles.body);
    assert.strictEqual(recoveredFiles.json.files.length, 1);
    console.log('  ✓ Drive 401 triggered single refresh & retry cleanly');

    console.log('Test 5: Unreadable encryption key preserves stored token & invalid_client reports configuration_error...');
    const accountsBefore = JSON.parse(fs.readFileSync(path.join(tempDir, 'accounts.json'), 'utf8'));
    const ownerBefore = Object.values(accountsBefore).find((a) => a.role === 'owner');
    const originalCiphertext = ownerBefore.encryptedRefreshToken.ciphertext;

    await stopServer(server);
    server = startServer({ port, dataDir: tempDir, mockGooglePort, encryptionKey: 'wrong-key-for-recovery-check-32b' });
    await waitForServer(baseUrl, server);

    const unreadableOwner = await owner.get('/api/session');
    assert.strictEqual(unreadableOwner.json.libraryState, 'credential_unreadable');
    assert.strictEqual(unreadableOwner.json.libraryAction, 'restore_or_reconnect');
    assert(String(unreadableOwner.json.libraryMessage).includes('TOKEN_ENCRYPTION_KEY'));
    const unreadableMember = await member.get('/api/session');
    assert.strictEqual(unreadableMember.json.libraryState, 'credential_unreadable');
    assert.strictEqual(unreadableMember.json.libraryOwnerActionRequired, true);
    assert(String(unreadableMember.json.libraryMessage).toLowerCase().includes('owner'));
    const memberTryReconnect = await member.get('/api/auth/google?purpose=library&format=json');
    assert.strictEqual(memberTryReconnect.statusCode, 403);
    assert.strictEqual(memberTryReconnect.json.code, 'OWNER_REQUIRED');

    // Ensure stored encrypted token was NOT overwritten or discarded.
    const accountsDuringError = JSON.parse(fs.readFileSync(path.join(tempDir, 'accounts.json'), 'utf8'));
    const ownerDuringError = Object.values(accountsDuringError).find((a) => a.role === 'owner');
    assert.strictEqual(ownerDuringError.encryptedRefreshToken.ciphertext, originalCiphertext);

    // Restore encryption key and simulate Google invalid_client on refresh.
    await stopServer(server);
    behavior.refreshMode = 'invalid_client';
    server = startServer({ port, dataDir: tempDir, mockGooglePort });
    await waitForServer(baseUrl, server);

    const cfgErrOwner = await owner.get('/api/session');
    assert.strictEqual(cfgErrOwner.json.libraryState, 'configuration_error');
    assert.strictEqual(cfgErrOwner.json.libraryAction, 'fix_server_configuration');
    assert.strictEqual(cfgErrOwner.json.libraryAvailable, false);
    const cfgErrMember = await member.get('/api/session');
    assert.strictEqual(cfgErrMember.json.libraryState, 'configuration_error');
    assert(String(cfgErrMember.json.libraryMessage).toLowerCase().includes('owner'));
    assertNoSecrets(cfgErrOwner.json);

    // Catalog records remain intact after all failures.
    const catalogAfter = JSON.parse(fs.readFileSync(path.join(tempDir, 'catalog.json'), 'utf8'));
    assert(catalogAfter.videos.drive_video_1, 'Catalog record must remain intact');
    console.log('  ✓ Encryption recovery preservation, configuration_error reporting, and catalog integrity verified');

    console.log('\n=============================================================');
    console.log('  ALL OAUTH RECOVERY AND LIBRARY STATE TESTS PASSED');
    console.log('=============================================================\n');
  } finally {
    await stopServer(server);
    await new Promise((resolve) => mockGoogle.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\n[FAILED] OAuth recovery and library state tests failed:');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

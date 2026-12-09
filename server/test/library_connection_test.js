/**
 * Focused integration coverage for the owner-managed shared library credential:
 *
 * - an owner Drive grant is stored encrypted and the library works
 * - a later owner login with no new refresh_token preserves the stored token
 * - a later ordinary owner login cannot replace the library grant
 * - a normal owner login never caches an identity-only token for Drive
 * - the encrypted token still decrypts and refreshes after a server restart
 *   when DATA_DIR and the generated .secret.key persist
 * - a changed encryption key is reported as an unusable credential with owner
 *   guidance and without leaking secrets
 * - Google's confirmed invalid_grant is distinguished from a 5xx token-endpoint
 *   failure, and the transient case is not presented as a revoked grant
 * - members cannot start owner library reconnection or obtain owner credentials
 * - /api/session reports the real credential state, not merely token presence
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const OWNER_EMAIL = 'owner@example.com';
const MEMBER_EMAIL = 'member@example.com';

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

  function cookieHeader() {
    return Object.entries(cookies).map(([key, value]) => `${key}=${value}`).join('; ');
  }

  function request(method, reqPath, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(reqPath, baseUrl);
      const headers = { ...extraHeaders };
      const existing = cookieHeader();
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
    get: (reqPath, headers) => request('GET', reqPath, null, headers),
    post: (reqPath, body, headers) => request('POST', reqPath, body, headers),
    getCookies: () => ({ ...cookies })
  };
}

const behavior = {
  authCodeMode: 'library', // 'library' or 'identity'
  omitRefreshToken: false,
  refreshMode: 'ok', // 'ok', 'invalid_grant', 'server_error'
  refreshHits: 0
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

        if (grantType === 'authorization_code') {
          counter += 1;
          const code = params.get('code') || '';
          const isOwner = code.includes('owner');
          const identityOnly = !isOwner || behavior.authCodeMode === 'identity';
          const payload = {
            access_token: `mock_access_${isOwner ? 'owner' : 'member'}_${identityOnly ? 'identity' : 'library'}_${counter}`,
            expires_in: 3600,
            token_type: 'Bearer'
          };
          if (!behavior.omitRefreshToken) {
            payload.refresh_token = `mock_refresh_${isOwner ? 'owner' : 'member'}_${identityOnly ? 'identity' : 'library'}_${counter}`;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
          return;
        }

        if (grantType === 'refresh_token') {
          behavior.refreshHits += 1;
          if (behavior.refreshMode === 'invalid_grant') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              error: 'invalid_grant',
              error_description: 'Token has been expired or revoked.'
            }));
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
            access_token: `mock_access_owner_library_refresh_${counter}`,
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
      const isOwner = token.includes('owner');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sub: isOwner ? 'google_sub_owner' : 'google_sub_member',
        email: isOwner ? OWNER_EMAIL : MEMBER_EMAIL,
        email_verified: true,
        name: isOwner ? 'Owner' : 'Member',
        picture: ''
      }));
      return;
    }

    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!token.includes('owner')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Shared library requires the owner credential' } }));
        return;
      }
      // An identity-scoped token cannot read Drive. This mirrors the real cache
      // poisoning bug: a normal owner login must not be used for library calls.
      if (token.includes('identity')) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Request had insufficient authentication scopes.' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        files: [
          {
            id: 'library_video_1',
            name: 'Library Film.mp4',
            mimeType: 'video/mp4',
            size: '100000',
            createdTime: '2026-01-03T00:00:00.000Z',
            modifiedTime: '2026-01-04T00:00:00.000Z',
            videoMediaMetadata: { width: 1280, height: 720, durationMillis: '60000' }
          }
        ]
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
}

async function waitForServer(baseUrl, serverProc) {
  let stdout = '';
  let stderr = '';
  if (serverProc?.stdout) serverProc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  if (serverProc?.stderr) serverProc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (serverProc.exitCode !== null) {
      throw new Error(`Server exited before becoming healthy.\nStdout: ${stdout}\nStderr: ${stderr}`);
    }
    try {
      const client = createHttpClient(baseUrl);
      const res = await client.get('/api/health');
      if (res.statusCode === 200 && res.json?.app === 'errorrTube') return { stdout, stderr };
    } catch {}
  }
  throw new Error(`Server did not become healthy in time.\nStdout: ${stdout}\nStderr: ${stderr}`);
}

function startServer({ port, dataDir, mockGooglePort, encryptionKey = '' }) {
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    ACCOUNT_MODE: 'multi',
    REQUIRE_INVITE: 'false',
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
    OWNER_EMAIL,
    GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'mock_client_secret',
    GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${mockGooglePort}/token`,
    GOOGLE_USERINFO_URL: `http://127.0.0.1:${mockGooglePort}/userinfo`,
    GOOGLE_REDIRECT_URI: `http://127.0.0.1:${port}/api/auth/google/callback`,
    GOOGLE_DRIVE_API_BASE: `http://127.0.0.1:${mockGooglePort}/drive/v3`,
    DEFAULT_FOLDER_ID: 'shared_library_root_folder',
    REQUIRE_DEVICE_PAIRING: 'false',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_CHAT_ID: '',
    ADMIN_TOKEN: ''
  };
  // An empty string deliberately selects the generated DATA_DIR/.secret.key.
  env.TOKEN_ENCRYPTION_KEY = encryptionKey;
  env.GOOGLE_REFRESH_TOKEN = '';

  return spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env,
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

async function signIn(client, code, { purpose = null } = {}) {
  const params = new URLSearchParams({ format: 'json' });
  if (purpose) params.set('purpose', purpose);
  const start = await client.get(`/api/auth/google?${params.toString()}`);
  assert.strictEqual(start.statusCode, 200, `OAuth start failed: ${start.body}`);
  assert(start.json?.state, 'Expected an OAuth state');
  const callback = await client.get(`/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${start.json.state}`);
  return { start, callback, state: start.json.state };
}

function readOwnerRecord(dataDir) {
  const accounts = JSON.parse(fs.readFileSync(path.join(dataDir, 'accounts.json'), 'utf8'));
  const owner = Object.values(accounts).find((account) => account.role === 'owner');
  assert(owner, 'Expected an owner account on disk');
  assert(owner.encryptedRefreshToken?.ciphertext, 'Expected an encrypted owner refresh token');
  return owner;
}

function assertNoSecrets(payload, forbiddenValues = []) {
  const text = JSON.stringify(payload || {});
  assert(!text.includes('mock_refresh_'), 'Response must not contain a refresh token');
  assert(!text.includes('mock_access_'), 'Response must not contain an access token');
  assert(!text.includes('encryptedRefreshToken'), 'Response must not contain the encrypted token record');
  assert(!text.includes('"refreshToken"'), 'Response must not expose a refreshToken field');
  assert(!text.includes('"accessToken"'), 'Response must not expose an accessToken field');
  assert(!text.includes('"clientSecret"'), 'Response must not expose a clientSecret field');
  for (const value of forbiddenValues) {
    if (!value) continue;
    assert(!text.includes(value), 'Response leaked a private credential/key value');
  }
}

async function run() {
  console.log('=============================================================');
  console.log('  Shared Library Credential Durability Verification');
  console.log('=============================================================\n');

  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-library-'));
  const port = 59000 + Math.floor(Math.random() * 2000);
  const baseUrl = `http://127.0.0.1:${port}`;
  let server = startServer({ port, dataDir: tempDir, mockGooglePort });

  try {
    await waitForServer(baseUrl, server);

    // -------------------------------------------------------------
    // 1. First owner sign-in stores an encrypted Drive grant.
    // -------------------------------------------------------------
    console.log('Test 1: Owner Drive grant is stored and usable...');
    const owner = createHttpClient(baseUrl);
    behavior.authCodeMode = 'library';
    behavior.omitRefreshToken = false;
    const initialSignIn = await signIn(owner, 'owner');
    assert.strictEqual(initialSignIn.callback.statusCode, 302);
    assert(String(initialSignIn.callback.headers.location).includes('auth=success'));

    let session = await owner.get('/api/session');
    assert.strictEqual(session.json?.isAuthenticated, true);
    assert.strictEqual(session.json?.role, 'owner');
    assert.strictEqual(session.json?.libraryState, 'ready');
    assert.strictEqual(session.json?.libraryAvailable, true);
    assert.strictEqual(session.json?.librarySource, 'owner-account-refresh-token');
    assert.strictEqual(session.json?.hasToken, true);
    assertNoSecrets(session.json);

    let files = await owner.get('/api/drive/files');
    assert.strictEqual(files.statusCode, 200, files.body);
    assert.strictEqual(files.json.files.length, 1);

    const ownerRecord = readOwnerRecord(tempDir);
    const storedCiphertext = ownerRecord.encryptedRefreshToken.ciphertext;
    const storedAuthTag = ownerRecord.encryptedRefreshToken.authTag;
    assert(fs.existsSync(path.join(tempDir, '.secret.key')), 'Expected DATA_DIR/.secret.key');
    assert(
      !JSON.stringify(ownerRecord.encryptedRefreshToken).includes('mock_refresh_owner_library'),
      'Plaintext refresh token must not be on disk'
    );
    console.log('  ✓ Grant encrypted at rest; owner session reports a working library');

    // -------------------------------------------------------------
    // 2. A later owner login omitting refresh_token preserves the token.
    // -------------------------------------------------------------
    console.log('Test 2: Later owner login without a new refresh_token preserves the grant...');
    const ownerSecondLogin = createHttpClient(baseUrl);
    behavior.authCodeMode = 'identity';
    behavior.omitRefreshToken = true;
    await signIn(ownerSecondLogin, 'owner');

    const secondSession = await ownerSecondLogin.get('/api/session');
    assert.strictEqual(secondSession.json?.role, 'owner');
    assert.strictEqual(secondSession.json?.libraryState, 'ready');
    assert.strictEqual(secondSession.json?.libraryAvailable, true);
    assert.strictEqual(readOwnerRecord(tempDir).encryptedRefreshToken.ciphertext, storedCiphertext);

    // The identity-only login must not poison the Drive token cache.
    const filesAfterLogin = await ownerSecondLogin.get('/api/drive/files');
    assert.strictEqual(filesAfterLogin.statusCode, 200, filesAfterLogin.body);
    console.log('  ✓ Token preserved and identity-only login did not break Drive access');

    // -------------------------------------------------------------
    // 2b. Even if a later ordinary login returns some refresh token, it must
    //     not replace the owner library grant.
    // -------------------------------------------------------------
    console.log('Test 2b: Ordinary owner login cannot replace the library grant...');
    const ownerThirdLogin = createHttpClient(baseUrl);
    behavior.authCodeMode = 'identity';
    behavior.omitRefreshToken = false;
    await signIn(ownerThirdLogin, 'owner');
    const thirdSession = await ownerThirdLogin.get('/api/session');
    assert.strictEqual(thirdSession.json?.libraryState, 'ready');
    assert.strictEqual(readOwnerRecord(tempDir).encryptedRefreshToken.ciphertext, storedCiphertext);
    const filesAfterThirdLogin = await ownerThirdLogin.get('/api/drive/files');
    assert.strictEqual(filesAfterThirdLogin.statusCode, 200, filesAfterThirdLogin.body);
    console.log('  ✓ Only an owner library connect flow can replace the grant');

    // -------------------------------------------------------------
    // 3. Restart with the same DATA_DIR and generated key.
    // -------------------------------------------------------------
    console.log('Test 3: Stored token decrypts and refreshes after a restart...');
    await stopServer(server);
    server = startServer({ port, dataDir: tempDir, mockGooglePort });
    await waitForServer(baseUrl, server);

    const sessionAfterRestart = await owner.get('/api/session');
    assert.strictEqual(sessionAfterRestart.json?.isAuthenticated, true);
    assert.strictEqual(sessionAfterRestart.json?.libraryState, 'ready');
    assert.strictEqual(sessionAfterRestart.json?.libraryAvailable, true);
    assert.strictEqual(sessionAfterRestart.json?.hasToken, true);
    const filesAfterRestart = await owner.get('/api/drive/files');
    assert.strictEqual(filesAfterRestart.statusCode, 200, filesAfterRestart.body);
    console.log('  ✓ Persistent DATA_DIR + .secret.key preserved the library connection');

    // -------------------------------------------------------------
    // 4. A changed encryption key is unusable and clearly reported.
    // -------------------------------------------------------------
    console.log('Test 4: Changed encryption key is reported as unusable...');
    await stopServer(server);
    const changedKey = 'different_encryption_key_for_library_test';
    server = startServer({ port, dataDir: tempDir, mockGooglePort, encryptionKey: changedKey });
    await waitForServer(baseUrl, server);

    const unreadableSession = await owner.get('/api/session');
    assert.strictEqual(unreadableSession.json?.isAuthenticated, true);
    assert.strictEqual(unreadableSession.json?.libraryAvailable, false);
    assert.strictEqual(unreadableSession.json?.libraryState, 'credential_unreadable');
    assert.strictEqual(unreadableSession.json?.libraryOwnerActionRequired, true);
    assert.strictEqual(unreadableSession.json?.hasToken, false);
    assert(String(unreadableSession.json?.libraryMessage).toLowerCase().includes('decrypt'));
    assertNoSecrets(unreadableSession.json, [changedKey, storedCiphertext, storedAuthTag]);

    const unreadableFiles = await owner.get('/api/drive/files');
    assert.strictEqual(unreadableFiles.statusCode, 503, unreadableFiles.body);
    assert.strictEqual(unreadableFiles.json?.code, 'LIBRARY_SOURCE_UNAVAILABLE');
    assert.strictEqual(unreadableFiles.json?.libraryState, 'credential_unreadable');
    assertNoSecrets(unreadableFiles.json, [changedKey, storedCiphertext, storedAuthTag]);
    console.log('  ✓ Missing/changed key produces actionable owner guidance without secrets');

    // -------------------------------------------------------------
    // 5. Confirmed invalid_grant vs temporary Google failure.
    // -------------------------------------------------------------
    console.log('Test 5: Confirmed invalid_grant requires an owner reconnect...');
    await stopServer(server);
    behavior.refreshMode = 'invalid_grant';
    server = startServer({ port, dataDir: tempDir, mockGooglePort });
    await waitForServer(baseUrl, server);

    // Startup verification probes the stored owner token in the background so
    // /api/auth/config and /api/health report the real state right away.
    let authConfigAfterStart = null;
    for (let i = 0; i < 20; i += 1) {
      authConfigAfterStart = await owner.get('/api/auth/config');
      if (authConfigAfterStart.json?.libraryState === 'owner_reconnect_required') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.strictEqual(authConfigAfterStart.json?.libraryAvailable, false);
    assert.strictEqual(authConfigAfterStart.json?.libraryState, 'owner_reconnect_required');

    const revokedSession = await owner.get('/api/session');
    assert.strictEqual(revokedSession.json?.libraryAvailable, false);
    assert.strictEqual(revokedSession.json?.libraryState, 'owner_reconnect_required');
    assert.strictEqual(revokedSession.json?.libraryOwnerActionRequired, true);
    assert(String(revokedSession.json?.libraryMessage).toLowerCase().includes('reconnect'));
    assertNoSecrets(revokedSession.json);

    const revokedFiles = await owner.get('/api/drive/files');
    assert.strictEqual(revokedFiles.statusCode, 503, revokedFiles.body);
    assert.strictEqual(revokedFiles.json?.libraryState, 'owner_reconnect_required');
    console.log('  ✓ invalid_grant is distinguished as an owner reconnect condition');

    console.log('Test 5b: Members cannot reconnect the owner library or obtain its credential...');
    const member = createHttpClient(baseUrl);
    behavior.authCodeMode = 'identity';
    behavior.omitRefreshToken = true;
    await signIn(member, 'member');

    const memberSession = await member.get('/api/session');
    assert.strictEqual(memberSession.json?.role, 'member');
    assert.strictEqual(memberSession.json?.libraryState, 'owner_reconnect_required');
    assert(String(memberSession.json?.libraryMessage).toLowerCase().includes('owner must reconnect'));
    assertNoSecrets(memberSession.json);

    const memberReconnect = await member.get('/api/auth/google?purpose=library&format=json');
    assert.strictEqual(memberReconnect.statusCode, 403, memberReconnect.body);
    assert.strictEqual(memberReconnect.json?.code, 'OWNER_REQUIRED');

    const memberFiles = await member.get('/api/drive/files');
    assert.strictEqual(memberFiles.statusCode, 503, memberFiles.body);
    assert.strictEqual(memberFiles.json?.libraryState, 'owner_reconnect_required');
    assertNoSecrets(memberFiles.json);
    console.log('  ✓ Members only receive guidance; they cannot reconnect or read owner credentials');

    // -------------------------------------------------------------
    // 6. The owner reconnect flow installs a new working grant.
    // -------------------------------------------------------------
    console.log('Test 6: Owner reconnect installs a new working grant...');
    behavior.refreshMode = 'ok';
    behavior.authCodeMode = 'library';
    behavior.omitRefreshToken = false;
    const reconnect = await signIn(ownerSecondLogin, 'owner', { purpose: 'library' });
    assert.strictEqual(reconnect.callback.statusCode, 302);
    assert(String(reconnect.callback.headers.location).includes('auth=success'));
    assert(String(reconnect.start.json?.url).includes(`login_hint=${encodeURIComponent(OWNER_EMAIL)}`));

    const reconnectedSession = await ownerSecondLogin.get('/api/session');
    assert.strictEqual(reconnectedSession.json?.libraryState, 'ready');
    assert.strictEqual(reconnectedSession.json?.libraryAvailable, true);
    assert.strictEqual(reconnectedSession.json?.hasToken, true);
    const newRecord = readOwnerRecord(tempDir);
    assert.notStrictEqual(newRecord.encryptedRefreshToken.ciphertext, storedCiphertext);
    const filesAfterReconnect = await ownerSecondLogin.get('/api/drive/files');
    assert.strictEqual(filesAfterReconnect.statusCode, 200, filesAfterReconnect.body);
    console.log('  ✓ A single owner reconnect restores the library');

    // -------------------------------------------------------------
    // 7. A temporary token-endpoint failure must not be called revoked.
    // -------------------------------------------------------------
    console.log('Test 7: Transient Google token-endpoint failure is temporary, not revoked...');
    await stopServer(server);
    behavior.refreshMode = 'server_error';
    server = startServer({ port, dataDir: tempDir, mockGooglePort });
    await waitForServer(baseUrl, server);

    const transientSession = await ownerSecondLogin.get('/api/session');
    assert.strictEqual(transientSession.json?.libraryAvailable, false);
    assert.strictEqual(transientSession.json?.libraryState, 'temporary_unavailable');
    assert.strictEqual(transientSession.json?.libraryOwnerActionRequired, false);
    const transientMessage = String(transientSession.json?.libraryMessage).toLowerCase();
    assert(transientMessage.includes('temporar'), transientMessage);
    assert(!transientMessage.includes('revoked'), transientMessage);
    assertNoSecrets(transientSession.json);

    const transientFiles = await ownerSecondLogin.get('/api/drive/files');
    assert.strictEqual(transientFiles.statusCode, 503, transientFiles.body);
    assert.strictEqual(transientFiles.json?.libraryState, 'temporary_unavailable');
    assert.strictEqual(transientFiles.json?.libraryOwnerActionRequired, false);

    behavior.refreshMode = 'ok';
    const recoveredSession = await ownerSecondLogin.get('/api/session');
    assert.strictEqual(recoveredSession.json?.libraryState, 'ready');
    assert.strictEqual(recoveredSession.json?.libraryAvailable, true);
    const recoveredFiles = await ownerSecondLogin.get('/api/drive/files');
    assert.strictEqual(recoveredFiles.statusCode, 200, recoveredFiles.body);
    console.log('  ✓ Transient failures retry automatically without an owner reconnect');

    console.log('\n=============================================================');
    console.log('  ALL SHARED LIBRARY CREDENTIAL TESTS PASSED');
    console.log('=============================================================\n');
  } finally {
    await stopServer(server);
    await new Promise((resolve) => mockGoogle.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\n[FAILED] Shared library credential tests failed:');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

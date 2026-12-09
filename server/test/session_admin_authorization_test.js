/**
 * server/test/session_admin_authorization_test.js
 *
 * Connected-device and account-session administration must be owner/admin-only:
 * - a member can sign out of the device they are using (POST /api/auth/logout)
 * - a member cannot revoke any session, revoke other sessions, disable an
 *   account, revoke another account's sessions, or clear the shared library's
 *   Google Drive grant
 * - a member never receives device names, device/browser types, IP addresses,
 *   session identifiers, or login/last-seen timestamps from any API response
 * - the owner/admin can inspect the detailed device sessions of each account
 * - the owner/admin can revoke a member's sessions and disable the account
 * - tampering with accountId/sessionId/deviceId never widens access or scope
 * - admin account routes validate their identifiers
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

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
    delete: (p) => request('DELETE', p),
    getCookies: () => ({ ...cookies })
  };
}

const PROFILES = {
  alice: { sub: 'google_sub_alice', email: 'alice@example.com', name: 'Alice Owner' },
  bob: { sub: 'google_sub_bob', email: 'bob@example.com', name: 'Bob Member' },
  charlie: { sub: 'google_sub_charlie', email: 'charlie@example.com', name: 'Charlie Member' }
};

function createMockGoogleServer() {
  return http.createServer((req, res) => {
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

    if (url.pathname === '/drive/v3/files' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: [], nextPageToken: null }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
}

async function waitForServer(baseUrl, serverProc) {
  let output = '';
  if (serverProc?.stdout) serverProc.stdout.on('data', (d) => { output += d.toString(); });
  if (serverProc?.stderr) serverProc.stderr.on('data', (d) => { output += d.toString(); });
  for (let i = 0; i < 40; i++) {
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
      TOKEN_ENCRYPTION_KEY: 'test_session_admin_authorization_key_32b',
      ADMIN_TOKEN: '',
      TELEGRAM_BOT_TOKEN: '',
      REQUIRE_DEVICE_PAIRING: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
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

function assertAdminRequired(res, label) {
  assert.strictEqual(res.statusCode, 403, label + ' must return 403, got ' + res.statusCode + ' ' + res.body);
  assert.strictEqual(res.json?.code, 'ADMIN_REQUIRED', label + ' must return ADMIN_REQUIRED, got ' + res.body);
}

async function authenticated(client) {
  const res = await client.get('/api/session');
  return res.json?.isAuthenticated === true;
}

async function ownerDevices(client) {
  const res = await client.get('/api/auth/devices');
  assert.strictEqual(res.statusCode, 200, 'GET /api/auth/devices failed: ' + res.body);
  return res.json.devices;
}

async function memberDeviceSummary(client) {
  const res = await client.get('/api/auth/devices');
  assert.strictEqual(res.statusCode, 200, 'GET /api/auth/devices failed: ' + res.body);
  return res;
}

// Everything a member response must never contain.
const DEVICE_DETAIL_KEYS = [
  'devices',
  'sessionId',
  'deviceId',
  'deviceName',
  'deviceType',
  'userAgent',
  'ip',
  'createdAt',
  'lastUsedAt',
  'lastSeenAt',
  'expiresAt',
  'sessionExpiresAt',
  'tokenTimestamp'
];

function assertNoDeviceDetails(res, label) {
  const body = typeof res.body === 'string' ? res.body : JSON.stringify(res.body);
  for (const key of DEVICE_DETAIL_KEYS) {
    assert(
      !body.includes('"' + key + '"'),
      label + ' must not contain the "' + key + '" field, got ' + body
    );
  }
}

async function accountSessions(client, accountId) {
  return client.get('/api/admin/accounts/' + encodeURIComponent(accountId) + '/sessions');
}

async function run() {
  console.log('=============================================================');
  console.log('  errorrTube Session Administration Authorization Verification');
  console.log('=============================================================\n');

  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-session-admin-'));
  const port = 57000 + Math.floor(Math.random() * 2000);
  const baseUrl = 'http://127.0.0.1:' + port;
  const server = startServer({ port, dataDir: tempDir, mockGooglePort });

  try {
    await waitForServer(baseUrl, server);

    // ------------------------------------------------------------------
    // Setup: owner alice, member bob on two devices, member charlie.
    // ------------------------------------------------------------------
    console.log('Setup: owner and member sign-ins...');
    const owner1 = createHttpClient(baseUrl, 'Browser/Alice-PC');
    await signIn(owner1, 'alice');
    const ownerSession = await owner1.get('/api/session');
    assert.strictEqual(ownerSession.json.role, 'owner');
    assert.strictEqual(ownerSession.json.isAdmin, true);
    const ownerAccountId = ownerSession.json.accountId;
    const ownerSessionId = ownerSession.json.sessionId;
    assert(ownerAccountId && ownerSessionId, 'Owner session must expose account and session ids');

    const bobInvite = await owner1.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    assert.strictEqual(bobInvite.statusCode, 200, bobInvite.body);
    const bobA = createHttpClient(baseUrl, 'Browser/Bob-Laptop');
    await signIn(bobA, 'bob', { invite: bobInvite.json.invite.code });
    const bobB = createHttpClient(baseUrl, 'Browser/Bob-Phone');
    await signIn(bobB, 'bob');
    const bobSession = await bobA.get('/api/session');
    assert.strictEqual(bobSession.json.role, 'member');
    assert.strictEqual(bobSession.json.isAdmin, false);
    const bobAccountId = bobSession.json.accountId;
    assert(bobAccountId && bobAccountId !== ownerAccountId);
    assertNoDeviceDetails(bobSession, 'Member GET /api/session');

    // A member only learns that this device is signed in plus a generic count.
    const bobView = await memberDeviceSummary(bobA);
    assertNoDeviceDetails(bobView, 'Member GET /api/auth/devices');
    assert.strictEqual(bobView.json.devices, undefined, 'Members must not receive a devices array');
    assert.strictEqual(bobView.json.selfService.currentDeviceSignedIn, true);
    assert.strictEqual(bobView.json.selfService.otherSessionCount, 1, 'Bob has one other session');

    // The owner/admin gets the detailed rows for the accounts they manage.
    const bobDetail = await accountSessions(owner1, bobAccountId);
    assert.strictEqual(bobDetail.statusCode, 200, bobDetail.body);
    assert.strictEqual(bobDetail.json.sessions.length, 2, 'Bob must have two independent device sessions');
    const bobLaptop = bobDetail.json.sessions.find((s) => String(s.deviceName).includes('Bob-Laptop'));
    const bobPhone = bobDetail.json.sessions.find((s) => String(s.deviceName).includes('Bob-Phone'));
    assert(bobLaptop && bobPhone, 'Owner must see each device name: ' + bobDetail.body);
    for (const session of [bobLaptop, bobPhone]) {
      assert(typeof session.sessionId === 'string' && session.sessionId.length > 0, 'Expected a session id');
      assert(typeof session.deviceId === 'string' && session.deviceId.length > 0, 'Expected a device id');
      assert(session.deviceType, 'Expected a device type');
      assert(typeof session.ip === 'string' && session.ip.length > 0, 'Expected the login IP');
      assert(Number.isFinite(session.createdAt), 'Expected the login timestamp');
      assert(Number.isFinite(session.lastUsedAt), 'Expected the last-seen timestamp');
      assert(session.expiresAt === null || Number.isFinite(session.expiresAt), 'Expected the expiry timestamp');
      assert.strictEqual(session.isCurrent, false, 'A managed account session is not the owner current device');
    }
    assert.notStrictEqual(bobLaptop.sessionId, bobPhone.sessionId, 'Each device has its own session');

    // The owner current-device flag is scoped to the owner's own request.
    const ownerRows = await ownerDevices(owner1);
    const ownerCurrent = ownerRows.find((row) => row.isCurrent);
    assert(ownerCurrent, 'Owner must see the current device in the detailed list');
    assert.strictEqual(ownerCurrent.deviceName, 'Browser/Alice-PC');
    assert.strictEqual(ownerRows.filter((row) => row.isCurrent).length, 1);
    console.log('  ✓ Owner and member sessions established\n');

    // ------------------------------------------------------------------
    // 1. Members cannot revoke sessions, even by tampering with identifiers.
    // ------------------------------------------------------------------
    console.log('Test 1: A member cannot revoke a device session...');
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke', { sessionId: bobPhone.sessionId }),
      'member revoke by sessionId'
    );
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke', { deviceId: bobPhone.deviceId }),
      'member revoke by deviceId'
    );
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke', { sessionId: bobPhone.sessionId, deviceId: bobPhone.deviceId, accountId: bobAccountId }),
      'member revoke with own accountId'
    );
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke', { sessionId: ownerSessionId, deviceId: bobPhone.deviceId, accountId: ownerAccountId }),
      'member revoke with owner identifiers'
    );
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke', { sessionId: 42 }),
      'member revoke with malformed sessionId'
    );
    console.log('  ✓ Only an administrator can revoke a device session');

    console.log('Test 2: A member cannot revoke other sessions...');
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke-others'),
      'member revoke-others'
    );
    assertAdminRequired(
      await bobA.post('/api/auth/devices/revoke-others', { accountId: ownerAccountId }),
      'member revoke-others with owner accountId'
    );
    console.log('  ✓ Only an administrator can revoke other sessions');

    console.log('Test 3: A member cannot administer accounts...');
    assertAdminRequired(
      await bobA.post('/api/admin/accounts/status', { accountId: bobAccountId, status: 'disabled' }),
      'member disabling their own account'
    );
    assertAdminRequired(
      await bobA.post('/api/admin/accounts/status', { accountId: ownerAccountId, status: 'disabled' }),
      'member disabling the owner account'
    );
    assertAdminRequired(
      await bobA.post('/api/admin/accounts/revoke-sessions', { accountId: ownerAccountId }),
      'member revoking the owner sessions'
    );
    assertAdminRequired(
      await bobA.post('/api/admin/accounts/revoke-sessions', { accountId: bobAccountId }),
      'member revoking their own account sessions'
    );
    const memberAccountList = await bobA.get('/api/admin/accounts');
    assertAdminRequired(memberAccountList, 'member listing accounts');
    console.log('  ✓ Members cannot disable accounts or revoke account sessions');

    console.log('Test 3b: A member cannot read any account device details...');
    assertAdminRequired(
      await accountSessions(bobA, bobAccountId),
      'member reading their own account sessions'
    );
    assertAdminRequired(
      await accountSessions(bobA, ownerAccountId),
      'member reading the owner account sessions'
    );
    assertAdminRequired(
      await accountSessions(bobA, 'no-such-account'),
      'member reading an unknown account sessions'
    );
    assertAdminRequired(
      await accountSessions(bobB, bobAccountId),
      'second member device reading account sessions'
    );
    console.log('  ✓ The detailed device view is administrator-only');

    console.log('Test 4: A member cannot clear the shared Google Drive grant...');
    assertAdminRequired(await bobA.post('/api/auth/revoke'), 'member Drive OAuth revoke');
    assertAdminRequired(await bobA.delete('/api/session'), 'member legacy session delete');
    const libraryAfterAttempt = await bobA.get('/api/session');
    assert.strictEqual(libraryAfterAttempt.json.libraryAvailable, true, 'Shared library must stay connected');
    assert.strictEqual(libraryAfterAttempt.json.hasRefreshToken, false, 'Members never receive owner credentials');
    console.log('  ✓ Shared Drive OAuth revocation stays owner/admin-only');

    console.log('Test 5: Member attempts changed nothing...');
    assert.strictEqual(await authenticated(bobA), true, 'Current member session must survive');
    assert.strictEqual(await authenticated(bobB), true, 'Second member session must survive');
    assert.strictEqual(await authenticated(owner1), true, 'Owner session must survive');
    const bobAccountAfter = (await owner1.get('/api/admin/accounts')).json.accounts
      .find((account) => account.id === bobAccountId);
    assert.strictEqual(bobAccountAfter.status, 'active', 'Member account must stay active');
    assert.strictEqual(bobAccountAfter.sessionCount, 2, 'Member sessions must stay intact');
    console.log('  ✓ Denied member requests had no side effects\n');

    // ------------------------------------------------------------------
    // 2. Account scoping: the owner cannot reach another account's session
    //    through /api/auth/devices/revoke (account-scoped by design).
    // ------------------------------------------------------------------
    console.log('Test 6: Owner device revocation stays scoped to the owner account...');
    const crossAccount = await owner1.post('/api/auth/devices/revoke', { sessionId: bobLaptop.sessionId });
    assert.strictEqual(crossAccount.statusCode, 200);
    assert.strictEqual(crossAccount.json.revoked, false, 'A session from another account must not be revoked');
    assert.strictEqual(await authenticated(bobB), true, 'Bob session must survive cross-account revoke');
    console.log('  ✓ Cross-account session ids are rejected by account scoping');

    // ------------------------------------------------------------------
    // 3. Members keep self sign-out for the current device.
    // ------------------------------------------------------------------
    console.log('Test 7: A member signs out only the current device...');
    const selfLogout = await bobB.post('/api/auth/logout');
    assert.strictEqual(selfLogout.statusCode, 200, selfLogout.body);
    assert.strictEqual(await authenticated(bobB), false, 'The signed-out device must be unauthenticated');
    assert.strictEqual(await authenticated(bobA), true, 'Other member devices must stay signed in');
    // The owner detail reflects the sign-out while keeping the remaining device.
    const bobAfterLogout = await accountSessions(owner1, bobAccountId);
    assert.strictEqual(bobAfterLogout.statusCode, 200, bobAfterLogout.body);
    assert.strictEqual(bobAfterLogout.json.sessions.length, 1, 'Only the signed-out device is gone');
    assert(String(bobAfterLogout.json.sessions[0].deviceName).includes('Bob-Laptop'));
    console.log('  ✓ Self sign-out works and leaves other devices untouched\n');

    // ------------------------------------------------------------------
    // 4. Owner/admin session administration.
    // ------------------------------------------------------------------
    console.log('Test 8: The owner revokes a member account sessions...');
    const revokeBob = await owner1.post('/api/admin/accounts/revoke-sessions', { accountId: bobAccountId });
    assert.strictEqual(revokeBob.statusCode, 200, revokeBob.body);
    assert(revokeBob.json.revokedCount >= 1, 'Expected at least one revoked session');
    assert.strictEqual(await authenticated(bobA), false, 'Member sessions must be revoked');
    assert.strictEqual(await authenticated(owner1), true, 'Owner session must be unaffected');
    console.log('  ✓ Owner can revoke a member account sessions');

    const charlieInvite = await owner1.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    const charlie = createHttpClient(baseUrl);
    await signIn(charlie, 'charlie', { invite: charlieInvite.json.invite.code });
    const charlieSession = await charlie.get('/api/session');
    const charlieAccountId = charlieSession.json.accountId;
    assert.strictEqual(charlieSession.json.role, 'member');

    console.log('Test 9: The owner disables a member account and its sessions end...');
    const disableCharlie = await owner1.post('/api/admin/accounts/status', { accountId: charlieAccountId, status: 'disabled' });
    assert.strictEqual(disableCharlie.statusCode, 200, disableCharlie.body);
    assert.strictEqual(await authenticated(charlie), false, 'Disabled account sessions must be revoked');
    const charlieAccount = (await owner1.get('/api/admin/accounts')).json.accounts
      .find((account) => account.id === charlieAccountId);
    assert.strictEqual(charlieAccount.status, 'disabled');
    assert.strictEqual(charlieAccount.sessionCount, 0);
    console.log('  ✓ Disabling an account revokes its active sessions');

    console.log('Test 10: The owner can revoke other sessions and keep this one...');
    const owner2 = createHttpClient(baseUrl, 'Browser/Alice-Tablet');
    await signIn(owner2, 'alice');
    assert.strictEqual(await authenticated(owner2), true);
    const ownerRowsBefore = await ownerDevices(owner1);
    assert.strictEqual(ownerRowsBefore.length, 2, 'Owner sees both of their own devices');
    assert(ownerRowsBefore.some((row) => !row.isCurrent && row.deviceName === 'Browser/Alice-Tablet'));
    const revokeOthers = await owner1.post('/api/auth/devices/revoke-others');
    assert.strictEqual(revokeOthers.statusCode, 200, revokeOthers.body);
    assert(revokeOthers.json.revokedCount >= 1, 'Expected the second owner session to be revoked');
    assert.strictEqual(await authenticated(owner2), false, 'Other owner sessions must be revoked');
    assert.strictEqual(await authenticated(owner1), true, 'Current owner session must be kept');
    console.log('  ✓ Owner-only revoke-others keeps the current session\n');

    // ------------------------------------------------------------------
    // 5. Identifier validation on the admin routes.
    // ------------------------------------------------------------------
    console.log('Test 11: Admin routes validate supplied identifiers...');
    const badAccountType = await owner1.post('/api/admin/accounts/revoke-sessions', { accountId: 42 });
    assert.strictEqual(badAccountType.statusCode, 400, badAccountType.body);
    const missingAccount = await owner1.post('/api/admin/accounts/revoke-sessions', { accountId: 'no-such-account' });
    assert.strictEqual(missingAccount.statusCode, 404, missingAccount.body);
    const badStatusAccount = await owner1.post('/api/admin/accounts/status', { accountId: 42, status: 'disabled' });
    assert.strictEqual(badStatusAccount.statusCode, 400, badStatusAccount.body);
    const unknownStatusAccount = await owner1.post('/api/admin/accounts/status', { accountId: 'no-such-account', status: 'disabled' });
    assert.strictEqual(unknownStatusAccount.statusCode, 404, unknownStatusAccount.body);
    const unknownSessionsAccount = await accountSessions(owner1, 'no-such-account');
    assert.strictEqual(unknownSessionsAccount.statusCode, 404, unknownSessionsAccount.body);
    const disableOwner = await owner1.post('/api/admin/accounts/status', { accountId: ownerAccountId, status: 'disabled' });
    assert.strictEqual(disableOwner.statusCode, 400, 'The owner account cannot be disabled');
    const missingSession = await owner1.post('/api/auth/devices/revoke', {});
    assert.strictEqual(missingSession.statusCode, 400, missingSession.body);
    assert.strictEqual(missingSession.json.code, 'SESSION_ID_REQUIRED');
    const badSessionType = await owner1.post('/api/auth/devices/revoke', { sessionId: 42 });
    assert.strictEqual(badSessionType.statusCode, 400, badSessionType.body);
    assert.strictEqual(badSessionType.json.code, 'INVALID_SESSION_ID');
    const badDeviceType = await owner1.post('/api/auth/devices/revoke', { deviceId: { nested: true } });
    assert.strictEqual(badDeviceType.statusCode, 400, badDeviceType.body);
    assert.strictEqual(badDeviceType.json.code, 'INVALID_DEVICE_ID');
    console.log('  ✓ Invalid, missing, and protected identifiers are rejected\n');

    console.log('=============================================================');
    console.log('  All session administration authorization checks passed');
    console.log('=============================================================');
  } finally {
    try { server.kill('SIGKILL'); } catch {}
    try { mockGoogle.close(); } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}

run().catch((err) => {
  console.error('\n✗ Session administration authorization test failed:');
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});

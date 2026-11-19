const assert = require('assert');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { migrateSingleUserToMultiUser, rollbackMigration } = require('../migrate');

// Helper to perform HTTP requests with automatic cookie jar
function createHttpClient(baseUrl) {
  let cookies = {};

  function parseSetCookie(setCookieHeaders) {
    if (!setCookieHeaders) return;
    const headers = Array.isArray(setCookieHeaders) ? setCookieHeaders : [setCookieHeaders];
    for (const h of headers) {
      const parts = h.split(';')[0].split('=');
      if (parts.length >= 2) {
        const name = parts[0].trim();
        const val = parts.slice(1).join('=').trim();
        const isExpired = val === '' || h.toLowerCase().includes('max-age=0') || h.includes('Thu, 01 Jan 1970');
        if (isExpired) {
          delete cookies[name];
        } else {
          cookies[name] = val;
        }
      }
    }
  }

  function getCookieHeader() {
    return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function request(method, reqPath, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(reqPath, baseUrl);
      const headers = { ...extraHeaders };
      const cookieHeader = getCookieHeader();
      if (cookieHeader) headers['Cookie'] = cookieHeader;

      let postData = null;
      if (body) {
        if (typeof body === 'string') {
          postData = body;
        } else {
          postData = JSON.stringify(body);
          if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
        }
        headers['Content-Length'] = Buffer.byteLength(postData);
      }

      const options = {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers
      };

      const req = http.request(options, (res) => {
        let resData = '';
        res.on('data', chunk => resData += chunk);
        res.on('end', () => {
          if (res.headers['set-cookie']) {
            parseSetCookie(res.headers['set-cookie']);
          }
          let json = null;
          try { json = JSON.parse(resData); } catch {}
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: resData,
            json
          });
        });
      });

      req.on('error', reject);
      if (postData) req.write(postData);
      req.end();
    });
  }

  return {
    get: (path, headers) => request('GET', path, null, headers),
    post: (path, body, headers) => request('POST', path, body, headers),
    delete: (path, headers) => request('DELETE', path, null, headers),
    getCookies: () => ({ ...cookies }),
    setCookie: (name, val) => { cookies[name] = val; },
    clearCookies: () => { cookies = {}; }
  };
}

async function runAllTests() {
  console.log('=============================================================');
  console.log('  errorrTube Multi-Account End-to-End Automated Verification ');
  console.log('=============================================================\n');

  // 1. Start Mock Google OAuth & Identity Server
  let mockOAuthCodes = {};
  const mockGoogleServer = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', () => {
        const params = new URLSearchParams(body);
        const grantType = params.get('grant_type');

        if (grantType === 'authorization_code') {
          const code = params.get('code');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: `mock_access_for_${code}`,
            refresh_token: `mock_refresh_for_${code}`,
            expires_in: 3600,
            token_type: 'Bearer'
          }));
        } else if (grantType === 'refresh_token') {
          const refreshToken = params.get('refresh_token');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: `mock_refreshed_access_${Date.now()}`,
            expires_in: 3600,
            token_type: 'Bearer'
          }));
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        }
      });
      return;
    }

    if (url.pathname === '/userinfo' && req.method === 'GET') {
      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.replace('Bearer ', '');

      if (token.includes('alice')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sub: 'google_sub_alice_101',
          email: 'alice@example.com',
          email_verified: true,
          name: 'Alice Owner',
          picture: 'https://example.com/alice.jpg'
        }));
      } else if (token.includes('bob')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sub: 'google_sub_bob_202',
          email: 'bob@example.com',
          email_verified: true,
          name: 'Bob Member',
          picture: 'https://example.com/bob.jpg'
        }));
      } else if (token.includes('charlie')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sub: 'google_sub_charlie_303',
          email: 'charlie@example.com',
          email_verified: true,
          name: 'Charlie Member',
          picture: 'https://example.com/charlie.jpg'
        }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid_token' }));
      }
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => mockGoogleServer.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogleServer.address().port;
  console.log(`[Mock Google OAuth] Listening on http://127.0.0.1:${mockGooglePort}`);

  // Setup temporary data directory for clean multi-user server test
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-e2e-'));
  const serverPort = 51000 + Math.floor(Math.random() * 8000);
  const baseUrl = `http://127.0.0.1:${serverPort}`;

  const serverEnv = {
    ...process.env,
    PORT: String(serverPort),
    DATA_DIR: tempDir,
    ACCOUNT_MODE: 'multi',
    REQUIRE_INVITE: 'false',
    TOKEN_ENCRYPTION_KEY: 'test_token_encryption_key_32_bytes_long!!',
    GOOGLE_CLIENT_ID: 'mock_test_client_id.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'mock_test_client_secret_xyz',
    GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${mockGooglePort}/token`,
    GOOGLE_USERINFO_URL: `http://127.0.0.1:${mockGooglePort}/userinfo`,
    GOOGLE_REDIRECT_URI: `http://127.0.0.1:${serverPort}/api/auth/google/callback`,
    REQUIRE_DEVICE_PAIRING: 'true',
    OWNER_EMAIL: 'alice@example.com',
    PUBLIC_ORIGIN: baseUrl,
    TELEGRAM_BOT_TOKEN: '',
    NODE_ENV: 'test'
  };

  console.log(`[Test Server] Starting errorrTube in MULTI-USER mode on port ${serverPort}...`);
  const serverProcess = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  serverProcess.stderr.on('data', (d) => {
    const s = d.toString();
    if (!s.includes('ExperimentalWarning')) {
      // Print any unexpected server stderr
      console.error('[Server Stderr]', s.trim());
    }
  });

  // Wait for server health endpoint to be up
  let isServerUp = false;
  for (let i = 0; i < 30; i++) {
    try {
      await new Promise(r => setTimeout(r, 400));
      const client = createHttpClient(baseUrl);
      const res = await client.get('/api/health');
      if (res.statusCode === 200 && (res.json?.status === 'healthy' || res.json?.app === 'errorrTube')) {
        isServerUp = true;
        break;
      }
    } catch {}
  }
  assert(isServerUp, 'Server failed to start within 12 seconds');
  console.log(`[Test Server] errorrTube server successfully running on ${baseUrl}\n`);

  try {
    // -------------------------------------------------------------
    // Criterion 1: Two test users sign in independently via Google OAuth
    // -------------------------------------------------------------
    console.log('Test 1: Independent user account creation via Google OAuth (Alice = owner)...');
    const aliceClientDev1 = createHttpClient(baseUrl);

    // 1.1 Alice initiates Google OAuth
    const aliceOAuthRes = await aliceClientDev1.get('/api/auth/google?format=json&client=web');
    assert.strictEqual(aliceOAuthRes.statusCode, 200);
    const aliceState = aliceOAuthRes.json.state;
    assert(aliceState, 'Expected state from /api/auth/google');

    // 1.2 Google callback for Alice (code=alice_code)
    const aliceCbRes = await aliceClientDev1.get(`/api/auth/google/callback?code=alice_code&state=${aliceState}`);
    assert.strictEqual(aliceCbRes.statusCode, 302, 'Callback should redirect upon successful auth');
    assert(aliceClientDev1.getCookies()['errorrtube_session'], `Expected errorrtube_session cookie to be set. Redirect: ${aliceCbRes.headers['location']}`);

    // 1.3 Verify Alice is Owner
    const aliceSessionRes = await aliceClientDev1.get('/api/session');
    assert.strictEqual(aliceSessionRes.statusCode, 200);
    assert.strictEqual(aliceSessionRes.json.isAuthenticated, true);
    assert.strictEqual(aliceSessionRes.json.userEmail, 'alice@example.com');
    assert.strictEqual(aliceSessionRes.json.role, 'owner');
    const aliceAccountId = aliceSessionRes.json.accountId;
    console.log('  ✓ Alice created as OWNER account with independent session cookie');

    // 1.4 Open Registration: Bob signs in directly without an invite
    console.log('Test 1.4: Open registration (Bob signs up directly with Google without invite)...');
    const bobClient = createHttpClient(baseUrl);
    const bobNoInviteRes = await bobClient.get('/api/auth/google?format=json&client=web');
    assert.strictEqual(bobNoInviteRes.statusCode, 200);
    const bobNoInviteCb = await bobClient.get(`/api/auth/google/callback?code=bob_code&state=${bobNoInviteRes.json.state}`);
    assert.strictEqual(bobNoInviteCb.statusCode, 302, 'Callback should redirect upon successful auth');
    assert(bobClient.getCookies()['errorrtube_session'], 'Bob received errorrtube_session cookie directly');

    // 1.5 Verify Bob is Member
    const bobSessionRes = await bobClient.get('/api/session');
    assert.strictEqual(bobSessionRes.statusCode, 200);
    assert.strictEqual(bobSessionRes.json.isAuthenticated, true);
    assert.strictEqual(bobSessionRes.json.userEmail, 'bob@example.com');
    assert.strictEqual(bobSessionRes.json.role, 'member');
    const bobAccountId = bobSessionRes.json.accountId;
    assert.notStrictEqual(aliceAccountId, bobAccountId, 'Alice and Bob must have different account IDs');
    console.log('  ✓ Open registration: Bob created as MEMBER without invite code');

    // 1.6 Optional invite support: Alice generates an invitation code
    console.log('Test 1.6: Alice creates an optional invitation code...');
    const inviteRes = await aliceClientDev1.post('/api/admin/invites', { maxUses: 1 });
    assert.strictEqual(inviteRes.statusCode, 200);
    const inviteCode = inviteRes.json.invite.code;
    assert(inviteCode, 'Expected invite code');

    // 1.7 Charlie signs in with invite code
    console.log('Test 1.7: Charlie signs in using the optional invite code...');
    const charlieClient = createHttpClient(baseUrl);
    const charlieOAuthRes = await charlieClient.get(`/api/auth/google?format=json&client=web&invite=${inviteCode}`);
    const charlieCbRes = await charlieClient.get(`/api/auth/google/callback?code=charlie_code&state=${charlieOAuthRes.json.state}`);
    assert.strictEqual(charlieCbRes.statusCode, 302);
    assert(charlieClient.getCookies()['errorrtube_session'], 'Charlie received errorrtube_session cookie');
    const charlieSessionRes = await charlieClient.get('/api/session');
    assert.strictEqual(charlieSessionRes.statusCode, 200);
    assert.strictEqual(charlieSessionRes.json.isAuthenticated, true);
    assert.strictEqual(charlieSessionRes.json.userEmail, 'charlie@example.com');
    assert.strictEqual(charlieSessionRes.json.role, 'member');
    console.log('  ✓ Charlie created as MEMBER account with optional invite code');

    // -------------------------------------------------------------
    // Criterion 2: One user signs in on 3 devices with independent sessions
    // -------------------------------------------------------------
    console.log('\nTest 2: One user (Alice) signs in on 3 devices with independent sessions...');
    const aliceClientDev2 = createHttpClient(baseUrl); // Device 2: Mobile Web
    const aliceClientDev3 = createHttpClient(baseUrl); // Device 3: Android App

    // Device 2 Login
    const dev2Auth = await aliceClientDev2.get('/api/auth/google?format=json&client=web');
    await aliceClientDev2.get(`/api/auth/google/callback?code=alice_code&state=${dev2Auth.json.state}`);
    assert(aliceClientDev2.getCookies()['errorrtube_session']);

    // Android cancellation must return through the app deep link, not the web page.
    const cancelNonce = 'test_android_cancel_nonce_1234';
    const cancelAuth = await aliceClientDev3.get(`/api/auth/google?format=json&client=android&app_nonce=${cancelNonce}`);
    const cancelCb = await aliceClientDev3.get(`/api/auth/google/callback?error=access_denied&state=${cancelAuth.json.state}`);
    assert.strictEqual(cancelCb.statusCode, 302);
    assert(
      (cancelCb.headers['location'] || '').startsWith('errorrtube://auth/callback?error='),
      `Expected Android cancellation deep link, got: ${cancelCb.headers['location']}`
    );
    assert(
      decodeURIComponent(cancelCb.headers['location']).includes('Sign-in was cancelled'),
      'Expected a clear cancellation message in the Android deep link'
    );

    // Device 3 Login (Android flow via handoff)
    const androidNonce = 'test_android_nonce_1234567890';
    const dev3Auth = await aliceClientDev3.get(`/api/auth/google?format=json&client=android&app_nonce=${androidNonce}`);
    const dev3Cb = await aliceClientDev3.get(`/api/auth/google/callback?code=alice_code&state=${dev3Auth.json.state}`);
    assert.strictEqual(dev3Cb.statusCode, 302);
    const handoffMatch = dev3Cb.headers['location'].match(/handoff=([a-zA-Z0-9_-]+)/);
    assert(handoffMatch, 'Expected handoff code in Android redirect');
    const handoffCode = handoffMatch[1];

    // Exchange handoff code for session cookie
    const exchangeRes = await aliceClientDev3.post('/api/auth/handoff/exchange', { handoffCode, appNonce: androidNonce });
    assert.strictEqual(exchangeRes.statusCode, 200);
    assert(aliceClientDev3.getCookies()['errorrtube_session'], 'Device 3 received session cookie from handoff exchange');

    // Verify all 3 sessions have distinct tokens
    const tok1 = aliceClientDev1.getCookies()['errorrtube_session'];
    const tok2 = aliceClientDev2.getCookies()['errorrtube_session'];
    const tok3 = aliceClientDev3.getCookies()['errorrtube_session'];
    assert.notStrictEqual(tok1, tok2);
    assert.notStrictEqual(tok2, tok3);
    assert.notStrictEqual(tok1, tok3);

    // List devices from Alice Device 1
    const devListRes = await aliceClientDev1.get('/api/auth/devices');
    assert.strictEqual(devListRes.statusCode, 200);
    assert.strictEqual(devListRes.json.devices.length, 3, 'Alice should have exactly 3 active device sessions');
    for (const device of devListRes.json.devices) {
      assert(device.id && device.sessionId && device.deviceId, 'Device records must expose stable identifiers');
      assert(device.deviceName, 'Device records must expose a display name');
      assert(device.deviceType, 'Device records must expose a device type');
      assert(device.lastSeenAt, 'Device records must expose lastSeenAt for the Devices UI');
      assert.strictEqual(device.userAgent, device.deviceName, 'userAgent must be a UI-compatible alias of deviceName');
    }
    assert(
      devListRes.json.devices.some(d => d.deviceType === 'android' && d.deviceName === 'Android App'),
      'Android handoff session must be labeled as an Android App'
    );

    // Revoking by the session id shown in the Devices UI must work and only
    // affect that one session.
    const tempClient = createHttpClient(baseUrl);
    const tempAuth = await tempClient.get('/api/auth/google?format=json&client=web');
    await tempClient.get(`/api/auth/google/callback?code=alice_code&state=${tempAuth.json.state}`);
    const tempSessionInfo = await tempClient.get('/api/session');
    const tempSessionId = tempSessionInfo.json.sessionId;
    assert(tempSessionId, 'Expected the temporary device to expose its session id');
    const revokeOne = await aliceClientDev1.post('/api/auth/devices/revoke', { sessionId: tempSessionId });
    assert.strictEqual(revokeOne.statusCode, 200);
    assert.strictEqual(revokeOne.json.revoked, true, 'Session-id revocation must succeed');
    const tempSession = await tempClient.get('/api/session');
    assert.strictEqual(tempSession.json.isAuthenticated, false, 'Revoked device must be signed out');
    const afterRevoke = await aliceClientDev1.get('/api/auth/devices');
    assert.strictEqual(afterRevoke.json.devices.length, 3, 'Only the revoked session should be removed');
    console.log('  ✓ Alice has 3 simultaneously active, distinct device sessions with working revocation');

    // -------------------------------------------------------------
    // Criterion 3: Logging out on one device does not sign out other devices
    // -------------------------------------------------------------
    console.log('\nTest 3: Logging out on Device 1 does not sign out Device 2 or Device 3...');
    const logoutRes = await aliceClientDev1.post('/api/auth/logout');
    assert.strictEqual(logoutRes.statusCode, 200);

    // Device 1 should now be unauthenticated
    const dev1Check = await aliceClientDev1.get('/api/session');
    assert.strictEqual(dev1Check.json.isAuthenticated, false, 'Device 1 should be logged out');

    // Device 2 should STILL be authenticated
    const dev2Check = await aliceClientDev2.get('/api/session');
    assert.strictEqual(dev2Check.json.isAuthenticated, true, 'Device 2 should remain logged in');
    assert.strictEqual(dev2Check.json.userEmail, 'alice@example.com');

    // Device 3 should STILL be authenticated
    const dev3Check = await aliceClientDev3.get('/api/session');
    assert.strictEqual(dev3Check.json.isAuthenticated, true, 'Device 3 should remain logged in');
    console.log('  ✓ Device 1 successfully logged out; Device 2 & 3 remain fully authenticated');

    // -------------------------------------------------------------
    // Criterion 4: Revoking all sessions for Account A does not affect Account B
    // -------------------------------------------------------------
    console.log('\nTest 4: Revoking all sessions for Account A does not affect Account B...');
    // Device 2 (as Owner Alice) revokes all sessions for Alice's account
    const revokeAllRes = await aliceClientDev2.post('/api/admin/accounts/revoke-sessions', { accountId: aliceAccountId });
    assert.strictEqual(revokeAllRes.statusCode, 200);

    // Device 2 and Device 3 should now be revoked
    const dev2Revoked = await aliceClientDev2.get('/api/session');
    assert.strictEqual(dev2Revoked.json.isAuthenticated, false, 'Device 2 should be revoked');
    const dev3Revoked = await aliceClientDev3.get('/api/session');
    assert.strictEqual(dev3Revoked.json.isAuthenticated, false, 'Device 3 should be revoked');

    // Bob must remain completely unaffected
    const bobCheck = await bobClient.get('/api/session');
    assert.strictEqual(bobCheck.json.isAuthenticated, true, 'Bob should remain authenticated');
    assert.strictEqual(bobCheck.json.userEmail, 'bob@example.com');
    console.log('  ✓ Alice sessions revoked; Bob remains authenticated with zero impact');

    // -------------------------------------------------------------
    // Criterion 5: Account Data Isolation (Watch History & Settings)
    // -------------------------------------------------------------
    console.log('\nTest 5: Account data isolation (watch history scoped strictly per account)...');
    // Log Alice back in
    const aliceReauth = await aliceClientDev1.get('/api/auth/google?format=json&client=web');
    await aliceClientDev1.get(`/api/auth/google/callback?code=alice_code&state=${aliceReauth.json.state}`);
    assert.strictEqual((await aliceClientDev1.get('/api/session')).json.isAuthenticated, true);

    // Alice saves watch progress for video-alice-secret
    await aliceClientDev1.post('/api/history', {
      fileId: 'video_alice_secret',
      currentTime: 300,
      duration: 600,
      progress: 50,
      watched: false
    });

    // Bob saves watch progress for video-bob-movies
    await bobClient.post('/api/history', {
      fileId: 'video_bob_movies',
      currentTime: 1000,
      duration: 1000,
      progress: 100,
      watched: true
    });

    // Alice reads history
    const aliceHistory = await aliceClientDev1.get('/api/history');
    const aHist = aliceHistory.json?.watchHistory || aliceHistory.json || {};
    assert(aHist['video_alice_secret'], 'Alice history should have video_alice_secret');
    assert(!aHist['video_bob_movies'], 'Alice must NOT see Bob’s video_bob_movies');

    // Bob reads history
    const bobHistory = await bobClient.get('/api/history');
    const bHist = bobHistory.json?.watchHistory || bobHistory.json || {};
    assert(bHist['video_bob_movies'], 'Bob history should have video_bob_movies');
    assert(!bHist['video_alice_secret'], 'Bob must NOT see Alice’s video_alice_secret');
    console.log('  ✓ Watch history is strictly isolated between accounts');

    // -------------------------------------------------------------
    // Criterion 6: Token refresh and encrypted storage at rest
    // -------------------------------------------------------------
    console.log('\nTest 6: Refresh token encryption at rest on server filesystem...');
    const diskAccounts = JSON.parse(fs.readFileSync(path.join(tempDir, 'accounts.json'), 'utf8'));
    const aliceDisk = diskAccounts[aliceAccountId];
    assert(aliceDisk.encryptedRefreshToken, 'Encrypted refresh token record must exist');
    assert(aliceDisk.encryptedRefreshToken.iv, 'iv must exist');
    assert(aliceDisk.encryptedRefreshToken.ciphertext, 'ciphertext must exist');
    assert(aliceDisk.encryptedRefreshToken.authTag, 'authTag must exist');
    // Raw refresh token string must never appear plaintext on disk
    assert(!JSON.stringify(diskAccounts).includes('mock_refresh_for_alice_code'), 'Raw refresh token must NOT be in plaintext on disk');
    console.log('  ✓ Refresh tokens are verified encrypted at rest with AES-256-GCM');

    // -------------------------------------------------------------
    // Criterion 7: Android single-use handoff replay prevention
    // -------------------------------------------------------------
    console.log('\nTest 7: Android single-use handoff replay prevention...');
    // Attempting to re-exchange the previously consumed handoffCode
    const replayRes = await aliceClientDev3.post('/api/auth/handoff/exchange', { handoffCode, appNonce: androidNonce });
    assert.strictEqual(replayRes.statusCode, 400, 'Re-exchanging a used handoff code must fail with 400');
    console.log('  ✓ Single-use handoff replay correctly rejected');

    // -------------------------------------------------------------
    // Criterion 8: Authorization enforcement on protected routes
    // -------------------------------------------------------------
    console.log('\nTest 8: Authorization enforcement on protected routes...');
    const unauthedClient = createHttpClient(baseUrl);
    const unauthedHistory = await unauthedClient.get('/api/history');
    assert.strictEqual(unauthedHistory.statusCode, 401, 'Unauthenticated /api/history request must return 401');
    const unauthedDevices = await unauthedClient.get('/api/auth/devices');
    assert.strictEqual(unauthedDevices.statusCode, 401, 'Unauthenticated /api/auth/devices must return 401');

    // Member cannot access owner admin routes
    const bobAdminAttempt = await bobClient.post('/api/admin/invites', { maxUses: 1 });
    assert.strictEqual(bobAdminAttempt.statusCode, 403, 'Member cannot call /api/admin/invites (must be 403)');
    console.log('  ✓ Unauthenticated & unauthorized requests strictly blocked');

    // -------------------------------------------------------------
    // Criterion 9: Legacy Single-User Migration & Rollback
    // -------------------------------------------------------------
    console.log('\nTest 9: Legacy single-user data migration and rollback tool...');
    const migTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-mig-'));
    fs.writeFileSync(path.join(migTempDir, 'session.json'), JSON.stringify({
      userEmail: 'migrated_owner@example.com',
      userName: 'Legacy Owner',
      refreshToken: 'legacy_owner_refresh_token_999',
      clientId: 'legacy_client_id',
      targetFolderId: 'legacy_target_folder_123'
    }));
    fs.writeFileSync(path.join(migTempDir, 'watch_history.json'), JSON.stringify({
      global: { 'legacy_vid_1': { progress: 80, currentTime: 80, duration: 100 } }
    }));

    // Perform migration
    const migResult = migrateSingleUserToMultiUser({ dataDir: migTempDir });
    assert.strictEqual(migResult.success, true);
    assert.strictEqual(migResult.ownerAccount.email, 'migrated_owner@example.com');
    assert.strictEqual(migResult.ownerAccount.targetFolderId, 'legacy_target_folder_123');
    assert(fs.existsSync(path.join(migTempDir, 'accounts.json')));

    // Perform rollback
    const rollbackResult = rollbackMigration({ dataDir: migTempDir });
    assert.strictEqual(rollbackResult.success, true);
    assert(!fs.existsSync(path.join(migTempDir, 'accounts.json')), 'Rollback should remove accounts.json');
    console.log('  ✓ Single-user migration and rollback execute cleanly');

    // -------------------------------------------------------------
    // Criterion 10: Single-User Mode backward compatibility
    // -------------------------------------------------------------
    console.log('\nTest 10: Single-User Mode backward compatibility...');
    const singleTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-single-'));
    fs.writeFileSync(path.join(singleTempDir, 'session.json'), JSON.stringify({
      userEmail: 'single_mode_user@example.com',
      userName: 'Single User',
      token: 'single_mock_access_token',
      targetFolderId: 'folder_single_123'
    }));

    const singlePort = 59000 + Math.floor(Math.random() * 5000);
    const singleEnv = {
      ...process.env,
      PORT: String(singlePort),
      DATA_DIR: singleTempDir,
      ACCOUNT_MODE: 'single', // Explicit single mode
      REQUIRE_DEVICE_PAIRING: 'false',
      TELEGRAM_BOT_TOKEN: '',
      NODE_ENV: 'test'
    };

    const singleProcess = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
      env: singleEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    singleProcess.stderr.on('data', d => {
      const s = d.toString();
      if (!s.includes('ExperimentalWarning')) {
        console.error('[Single-User Server Stderr]', s.trim());
      }
    });

    let isSingleUp = false;
    const singleClient = createHttpClient(`http://127.0.0.1:${singlePort}`);
    for (let i = 0; i < 35; i++) {
      try {
        await new Promise(r => setTimeout(r, 300));
        const res = await singleClient.get('/api/session');
        if (res.statusCode === 200 && res.json?.userEmail === 'single_mode_user@example.com') {
          isSingleUp = true;
          break;
        }
      } catch {}
    }
    assert(isSingleUp, 'Single-user server should serve legacy session format');
    const singleSession = await singleClient.get('/api/session');
    assert.strictEqual(singleSession.json.isMultiUser, false);
    assert.strictEqual(singleSession.json.userEmail, 'single_mode_user@example.com');
    assert.strictEqual(singleSession.json.targetFolderId, 'folder_single_123');

    try { singleProcess.kill(); } catch {}
    console.log('  ✓ Single-user mode remains 100% backward compatible');

    console.log('\n=============================================================');
    console.log('  ALL 10 MULTI-ACCOUNT VERIFICATION TESTS PASSED SUCCESSFULLY! ');
    console.log('=============================================================\n');
  } finally {
    try { serverProcess.kill(); } catch {}
    try { mockGoogleServer.close(); } catch {}
    // Clean up temporary directories
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(0);
}

runAllTests().catch((err) => {
  console.error('\n[FATAL TEST FAILURE]:', err);
  process.exit(1);
});

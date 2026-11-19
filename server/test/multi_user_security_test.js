/**
 * server/test/multi_user_security_test.js
 *
 * End-to-end security regression suite for the invite-only multi-user product:
 * - atomic first-owner bootstrap
 * - invitations (expiry, use limits, email restriction, revocation, replay)
 * - no registration without an invite
 * - shared owner library root and member permission boundaries
 * - per-account favorites/preferences isolation
 * - protected media and admin routes
 * - Android handoff nonce binding, single-use exchange, and replay rejection
 * - CSRF/origin rejection for state-changing requests
 */

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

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
    return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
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
    get: (p, headers) => request('GET', p, null, headers),
    post: (p, body, headers) => request('POST', p, body, headers),
    put: (p, body, headers) => request('PUT', p, body, headers),
    delete: (p, headers) => request('DELETE', p, null, headers),
    getCookies: () => ({ ...cookies })
  };
}

const PROFILES = {
  alice: { sub: 'google_sub_alice', email: 'alice@example.com', name: 'Alice Owner' },
  bob: { sub: 'google_sub_bob', email: 'bob@example.com', name: 'Bob Member' },
  charlie: { sub: 'google_sub_charlie', email: 'charlie@example.com', name: 'Charlie Tester' },
  dave: { sub: 'google_sub_dave', email: 'dave@example.com', name: 'Dave Uninvited' },
  eric: { sub: 'google_sub_eric', email: 'eric@example.com', name: 'Eric Tester' }
};

function createMockGoogleServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (params.get('grant_type') === 'authorization_code') {
          const code = params.get('code') || '';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: `mock_access_${code}`,
            refresh_token: `mock_refresh_${code}`,
            expires_in: 3600,
            token_type: 'Bearer'
          }));
          return;
        }
        if (params.get('grant_type') === 'refresh_token') {
          const refreshToken = params.get('refresh_token') || '';
          const ownerSuffix = refreshToken.includes('alice') ? 'alice' : 'unknown';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: `mock_refreshed_${ownerSuffix}_${Date.now()}`,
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
      const profileKey = Object.keys(PROFILES).find((key) => token.includes(`_${key}`));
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
      const token = String(req.headers.authorization || '').replace(/^Bearers+/i, '');
      if (!token.includes('alice')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Shared library requires the owner credential' } }));
        return;
      }
      const files = [
        {
          id: 'folder_owner_movies',
          name: 'Owner Movies',
          mimeType: 'application/vnd.google-apps.folder',
          createdTime: '2026-01-01T00:00:00.000Z',
          modifiedTime: '2026-01-02T00:00:00.000Z'
        },
        {
          id: 'video_owner_1',
          name: 'Owner Film.mp4',
          mimeType: 'video/mp4',
          size: '100000',
          createdTime: '2026-01-03T00:00:00.000Z',
          modifiedTime: '2026-01-04T00:00:00.000Z',
          videoMediaMetadata: { width: 1280, height: 720, durationMillis: '60000' }
        },
        {
          id: 'subtitle_owner_1',
          name: 'Owner Film.en.vtt',
          mimeType: 'text/vtt',
          size: '120'
        }
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files }));
      return;
    }

    if (url.pathname.startsWith('/drive/v3/files/') && req.method === 'GET') {
      const fileId = decodeURIComponent(url.pathname.split('/').pop() || '');
      const token = String(req.headers.authorization || '').replace(/^Bearers+/i, '');
      if (!token.includes('alice')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Shared library requires the owner credential' } }));
        return;
      }
      if (url.searchParams.get('alt') === 'media') {
        const total = 100000;
        const range = req.headers.range;
        let start = 0;
        let end = total - 1;
        let status = 200;
        if (range) {
          const match = String(range).match(/^bytes=(\d+)-(\d*)$/);
          if (match) {
            start = parseInt(match[1], 10);
            end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
            status = 206;
          }
        }
        const length = end - start + 1;
        const headers = {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(length)
        };
        if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
        res.writeHead(status, headers);
        res.end(Buffer.alloc(length, 0x47));
        return;
      }
      const file = {
        id: fileId,
        name: fileId === 'subtitle_owner_1' ? 'Owner Film.en.vtt' : 'Owner Film.mp4',
        mimeType: fileId === 'subtitle_owner_1' ? 'text/vtt' : 'video/mp4',
        size: fileId === 'subtitle_owner_1' ? '120' : '100000',
        videoMediaMetadata: { width: 1280, height: 720, durationMillis: '60000' },
        capabilities: { canDownload: false }
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(file));
      return;
    }

    res.writeHead(404);
    res.end();
  });
}

async function waitForServer(baseUrl, serverProc = null) {
  let stderrOutput = '';
  if (serverProc?.stderr) {
    serverProc.stderr.on('data', (d) => { stderrOutput += d.toString(); });
  }
  let stdoutOutput = '';
  if (serverProc?.stdout) {
    serverProc.stdout.on('data', (d) => { stdoutOutput += d.toString(); });
  }
  for (let i = 0; i < 40; i++) {
    try {
      await new Promise((r) => setTimeout(r, 300));
      const client = createHttpClient(baseUrl);
      const res = await client.get('/api/health');
      if (res.statusCode === 200 && res.json?.app === 'errorrTube') return;
    } catch {}
  }
  throw new Error(`Server did not become healthy in time.\nStdout: ${stdoutOutput}\nStderr: ${stderrOutput}`);
}

function startServer({ port, dataDir, mockGooglePort, ownerEmail = 'alice@example.com' }) {
  return spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'true',
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
      OWNER_EMAIL: ownerEmail,
      GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock_client_secret',
      GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${mockGooglePort}/token`,
      GOOGLE_USERINFO_URL: `http://127.0.0.1:${mockGooglePort}/userinfo`,
      GOOGLE_REDIRECT_URI: `http://127.0.0.1:${port}/api/auth/google/callback`,
      GOOGLE_DRIVE_API_BASE: `http://127.0.0.1:${mockGooglePort}/drive/v3`,
      DEFAULT_FOLDER_ID: 'shared_library_root_folder',
      TOKEN_ENCRYPTION_KEY: 'test_multi_user_security_key_32_bytes!',
      TELEGRAM_BOT_TOKEN: '',
      REQUIRE_DEVICE_PAIRING: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

async function signIn(client, profileKey, { invite = null, androidNonce = null, clientType = null, appNonce = null } = {}) {
  const params = new URLSearchParams({ format: 'json' });
  const nativeClientType = clientType || (androidNonce ? 'android' : null);
  const nonce = appNonce || androidNonce;
  if (nativeClientType) params.set('client', nativeClientType);
  if (nonce) params.set('app_nonce', nonce);
  if (invite) params.set('invite', invite);
  const start = await client.get(`/api/auth/google?${params.toString()}`);
  assert.strictEqual(start.statusCode, 200, `OAuth start failed: ${start.body}`);
  const state = start.json?.state;
  assert(state, 'Expected OAuth state');
  const callback = await client.get(`/api/auth/google/callback?code=${encodeURIComponent(profileKey)}&state=${state}`);
  return { start, callback, state };
}

async function run() {
  console.log('=============================================================');
  console.log('  errorrTube Invite-Only Multi-User Security Verification');
  console.log('=============================================================\n');

  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-security-'));
  const port = 55000 + Math.floor(Math.random() * 3000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const server = startServer({ port, dataDir: tempDir, mockGooglePort });

  try {
    await waitForServer(baseUrl, server);

    // -------------------------------------------------------------
    // 1. Atomic owner bootstrap race: two first sign-ins in parallel.
    // -------------------------------------------------------------
    console.log('Test 1: Concurrent first sign-ins cannot both claim owner...');
    const raceAlice = createHttpClient(baseUrl);
    const raceBob = createHttpClient(baseUrl);
    const [aliceRace, bobRace] = await Promise.all([
      signIn(raceAlice, 'alice'),
      signIn(raceBob, 'bob')
    ]);
    const aliceSession = await raceAlice.get('/api/session');
    assert.strictEqual(aliceSession.json.role, 'owner');
    assert.strictEqual(aliceSession.json.userEmail, 'alice@example.com');
    assert.strictEqual(bobRace.callback.statusCode, 302);
    const bobRaceLocation = String(bobRace.callback.headers.location);
    assert(
      bobRaceLocation.includes('OWNER_BOOTSTRAP_REQUIRED') || bobRaceLocation.includes('INVITE_MISSING_CODE'),
      `The non-owner first sign-in must be rejected, got ${bobRaceLocation}`
    );
    const accountsAfterRace = JSON.parse(fs.readFileSync(path.join(tempDir, 'accounts.json'), 'utf8'));
    assert.strictEqual(Object.values(accountsAfterRace).filter((a) => a.role === 'owner').length, 1);
    assert.strictEqual(Object.values(accountsAfterRace).filter((a) => a.email === 'bob@example.com').length, 0);
    console.log('  ✓ Exactly one owner was created; the concurrent non-owner was rejected');

    // -------------------------------------------------------------
    // 2. Invitation required for registration; owner creates invites.
    // -------------------------------------------------------------
    console.log('Test 2: Registration without an invite is rejected...');
    const dave = createHttpClient(baseUrl);
    const daveNoInvite = await signIn(dave, 'dave');
    assert(String(daveNoInvite.callback.headers.location).includes('INVITE_MISSING_CODE'));
    const daveSession = await dave.get('/api/session');
    assert.strictEqual(daveSession.json.isAuthenticated, false);
    console.log('  ✓ Uninvited registration blocked');

    console.log('Test 3: Owner invite creation exposes status and share URL...');
    const created = await raceAlice.post('/api/admin/invites', {
      maxUses: 1,
      expiresInHours: 1,
      allowedEmail: '',
      note: 'security suite'
    });
    assert.strictEqual(created.statusCode, 200, created.body);
    assert(created.json.invite.code.startsWith('inv_'));
    assert(created.json.invite.shareUrl.includes('/?invite='));
    assert.strictEqual(created.json.invite.status, 'active');
    const inviteList = await raceAlice.get('/api/admin/invites');
    assert.strictEqual(inviteList.json.invites[0].status, 'active');
    console.log('  ✓ Owner can create and list invitations');

    // -------------------------------------------------------------
    // 3. Email restriction is enforced after Google returns identity.
    // -------------------------------------------------------------
    console.log('Test 4: Email-restricted invitations reject other accounts...');
    const restricted = await raceAlice.post('/api/admin/invites', {
      maxUses: 2,
      expiresInHours: 1,
      allowedEmail: 'charlie@example.com'
    });
    const restrictedCode = restricted.json.invite.code;
    const daveWrongEmail = await signIn(dave, 'dave', { invite: restrictedCode });
    assert(String(daveWrongEmail.callback.headers.location).includes('INVITE_EMAIL_MISMATCH'));
    const charlie = createHttpClient(baseUrl);
    const charlieOk = await signIn(charlie, 'charlie', { invite: restrictedCode });
    assert.strictEqual(charlieOk.callback.statusCode, 302);
    assert(charlie.getCookies()['errorrtube_session']);
    const charlieSession = await charlie.get('/api/session');
    assert.strictEqual(charlieSession.json.role, 'member');
    console.log('  ✓ Email restriction blocks other accounts and admits the invited account');

    // -------------------------------------------------------------
    // 4. Use limits and replay.
    // -------------------------------------------------------------
    console.log('Test 5: Single-use invitation cannot be replayed...');
    const singleUse = await raceAlice.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    const singleCode = singleUse.json.invite.code;
    const eric = createHttpClient(baseUrl);
    const ericSignup = await signIn(eric, 'eric', { invite: singleCode });
    assert.strictEqual(ericSignup.callback.statusCode, 302);
    const daveReplayStart = await dave.get(`/api/auth/google?format=json&invite=${encodeURIComponent(singleCode)}`);
    assert.strictEqual(daveReplayStart.statusCode, 403);
    assert.strictEqual(daveReplayStart.json.code, 'INVITE_EXHAUSTED');
    const daveStillOut = await dave.get('/api/session');
    assert.strictEqual(daveStillOut.json.isAuthenticated, false);
    console.log('  ✓ Exhausted invitation is rejected and does not create an account');

    // -------------------------------------------------------------
    // 5. Expiry and revocation.
    // -------------------------------------------------------------
    console.log('Test 6: Expired and revoked invitations are rejected...');
    const expiring = await raceAlice.post('/api/admin/invites', {
      maxUses: 1,
      expiresAt: Date.now() + 300
    });
    await new Promise((r) => setTimeout(r, 450));
    const expiredAttempt = await dave.get(`/api/auth/google?format=json&invite=${encodeURIComponent(expiring.json.invite.code)}`);
    assert.strictEqual(expiredAttempt.statusCode, 403);
    assert.strictEqual(expiredAttempt.json.code, 'INVITE_EXPIRED');

    const revocable = await raceAlice.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    const revoked = await raceAlice.delete(`/api/admin/invites/${encodeURIComponent(revocable.json.invite.code)}`);
    assert.strictEqual(revoked.statusCode, 200);
    const revokedAttempt = await dave.get(`/api/auth/google?format=json&invite=${encodeURIComponent(revocable.json.invite.code)}`);
    assert.strictEqual(revokedAttempt.statusCode, 403);
    assert.strictEqual(revokedAttempt.json.code, 'INVITE_INVALID_OR_REVOKED');
    console.log('  ✓ Expired and revoked invitations are rejected');

    // -------------------------------------------------------------
    // 6. Shared owner library root + member permission boundaries.
    // -------------------------------------------------------------
    console.log('Test 7: Shared library root and member permissions...');
    const bobInvite = await raceAlice.post('/api/admin/invites', { maxUses: 1, expiresInHours: 1 });
    const bob = createHttpClient(baseUrl);
    const bobSignup = await signIn(bob, 'bob', { invite: bobInvite.json.invite.code });
    assert.strictEqual(bobSignup.callback.statusCode, 302);
    const bobSession = await bob.get('/api/session');
    assert.strictEqual(bobSession.json.role, 'member');
    assert.strictEqual(bobSession.json.targetFolderId, 'shared_library_root_folder');
    assert.strictEqual(bobSession.json.libraryAvailable, true); // owner has a mock refresh token
    const aliceSession2 = await raceAlice.get('/api/session');
    assert.strictEqual(aliceSession2.json.targetFolderId, 'shared_library_root_folder');

    const bobTargetChange = await bob.put('/api/account/preferences', {
      targetFolderId: 'attacker-controlled-folder'
    });
    assert.strictEqual(bobTargetChange.statusCode, 403);
    const bobFavorites = await bob.put('/api/account/preferences', { favorites: ['bob_only_video'] });
    assert.strictEqual(bobFavorites.statusCode, 200);
    const alicePreferences = await raceAlice.get('/api/account/preferences');
    assert(!alicePreferences.json.preferences.favorites?.includes('bob_only_video'));
    const bobPreferences = await bob.get('/api/account/preferences');
    assert(bobPreferences.json.preferences.favorites.includes('bob_only_video'));
    console.log('  ✓ Members cannot repoint the library; favorites stay private');

    const anonymous = createHttpClient(baseUrl);
    console.log('Test 7b: Members stream the owner-managed shared catalog...');
    const bobLibrary = await bob.get('/api/drive/files');
    assert.strictEqual(bobLibrary.statusCode, 200, bobLibrary.body);
    const bobFileIds = (bobLibrary.json.files || []).map((file) => file.id);
    assert(bobFileIds.includes('video_owner_1'), 'Member should see the owner catalog');
    assert(!bobFileIds.includes('video_bob_private'), 'Member must not receive a personal Drive catalog');
    const aliceLibrary = await raceAlice.get('/api/drive/files');
    assert.strictEqual(aliceLibrary.statusCode, 200, aliceLibrary.body);
    assert.deepStrictEqual(
      (aliceLibrary.json.files || []).map((file) => file.id).sort(),
      (bobLibrary.json.files || []).map((file) => file.id).sort()
    );

    // Protected byte-range playback. The media request authenticates with the
    // HttpOnly session cookie, exactly like a browser <video> element.
    const rangeResponse = await bob.get('/api/stream/video_owner_1', { Range: 'bytes=0-9' });
    assert.strictEqual(rangeResponse.statusCode, 206, rangeResponse.body);
    assert.strictEqual(rangeResponse.headers['content-range'], 'bytes 0-9/100000');
    assert.strictEqual(rangeResponse.body.length, 10);

    const anonymousRange = await anonymous.get('/api/stream/video_owner_1', { Range: 'bytes=0-9' });
    assert.strictEqual(anonymousRange.statusCode, 401);
    const memberUnknownId = await bob.get('/api/drive/metadata/random_owner_drive_id');
    assert.strictEqual(memberUnknownId.statusCode, 403);
    console.log('  ✓ Member streams the shared catalog and arbitrary Drive IDs are rejected');

    // -------------------------------------------------------------
    // 7. Protected catalog/media and admin routes.
    // -------------------------------------------------------------
    console.log('Test 8: Signed-out media and admin routes are protected...');
    const protectedPaths = [
      '/api/demo/files',
      '/api/drive/files',
      '/api/history',
      '/api/account/preferences',
      '/api/auth/devices',
      '/api/stream/demo-big-buck-bunny'
    ];
    for (const route of protectedPaths) {
      const res = await anonymous.get(route, { Range: 'bytes=0-1' });
      assert.strictEqual(res.statusCode, 401, `${route} must return 401, got ${res.statusCode}`);
    }
    const anonymousAdmin = await anonymous.get('/api/admin/invites');
    assert.strictEqual(anonymousAdmin.statusCode, 403);
    const memberAdmin = await bob.get('/api/admin/invites');
    assert.strictEqual(memberAdmin.statusCode, 403);
    console.log('  ✓ Private media, history, devices, and admin routes reject unauthorized callers');

    console.log('Test 9: Owner account cannot be disabled and members cannot administer accounts...');
    const ownerId = aliceSession2.json.accountId;
    const disableOwner = await raceAlice.post('/api/admin/accounts/status', { accountId: ownerId, status: 'disabled' });
    assert.strictEqual(disableOwner.statusCode, 400);
    const bobDisable = await bob.post('/api/admin/accounts/status', { accountId: ownerId, status: 'disabled' });
    assert.strictEqual(bobDisable.statusCode, 403);
    console.log('  ✓ Owner-only administration is enforced');

    // -------------------------------------------------------------
    // 8. Android handoff binding, single-use exchange, replay.
    // -------------------------------------------------------------
    console.log('Test 10: Android handoff is nonce-bound, single-use, and replay-safe...');
    const android = createHttpClient(baseUrl);
    const nonce = 'test_android_nonce_0123456789ab';
    const androidStart = await signIn(android, 'alice', { androidNonce: nonce });
    assert.strictEqual(androidStart.callback.statusCode, 302, androidStart.callback.body);
    const location = androidStart.callback.headers.location;
    assert(location.startsWith('errorrtube://auth/callback?'));
    const handoffCode = new URL(location.replace('errorrtube://', 'https://')).searchParams.get('handoff');
    const returnedNonce = new URL(location.replace('errorrtube://', 'https://')).searchParams.get('app_nonce');
    assert(handoffCode, 'Expected handoff code');
    assert.strictEqual(returnedNonce, nonce);

    const wrongNonce = await android.post('/api/auth/handoff/exchange', {
      handoffCode,
      appNonce: 'wrong_android_nonce_0123456789'
    });
    assert.strictEqual(wrongNonce.statusCode, 400);
    // The mismatched attempt consumes the code, so even the correct nonce fails now.
    const afterWrong = await android.post('/api/auth/handoff/exchange', { handoffCode, appNonce: nonce });
    assert.strictEqual(afterWrong.statusCode, 400);

    const android2 = createHttpClient(baseUrl);
    const nonce2 = 'test_android_nonce_abcdef012345';
    const androidStart2 = await signIn(android2, 'alice', { androidNonce: nonce2 });
    const location2 = androidStart2.callback.headers.location;
    const handoff2 = new URL(location2.replace('errorrtube://', 'https://')).searchParams.get('handoff');
    const goodExchange = await android2.post('/api/auth/handoff/exchange', { handoffCode: handoff2, appNonce: nonce2 });
    assert.strictEqual(goodExchange.statusCode, 200, goodExchange.body);
    assert(android2.getCookies()['errorrtube_session']);
    const androidSession = await android2.get('/api/session');
    assert.strictEqual(androidSession.json.isAuthenticated, true);
    const replay = await android2.post('/api/auth/handoff/exchange', { handoffCode: handoff2, appNonce: nonce2 });
    assert.strictEqual(replay.statusCode, 400);
    console.log('  ✓ Android handoff rejects wrong nonce and replays; successful exchange creates a session');

    // -------------------------------------------------------------
    // 8b. Fire TV client handoff and device metadata.
    // -------------------------------------------------------------
    console.log('Test 10b: Fire TV sign-in uses firetv client, firetv callback, and Fire TV metadata...');
    const fireTv = createHttpClient(baseUrl);
    const fireTvNonce = 'test_firetv_nonce_0123456789';
    const fireTvStart = await signIn(fireTv, 'alice', { clientType: 'firetv', appNonce: fireTvNonce });
    assert.strictEqual(fireTvStart.callback.statusCode, 200, fireTvStart.callback.body);
    assert(fireTvStart.callback.body.includes('Open errorrTube Fire TV'));
    const fireTvReturnLink = fireTvStart.callback.body.match(/id="return-to-app" href="([^"]+)"/);
    assert(fireTvReturnLink, 'Expected a selectable Fire TV app return link');
    const fireTvCallback = new URL(fireTvReturnLink[1].replace(/&amp;/g, '&').replace('errorrtubetv://', 'https://'));
    const fireTvHandoff = fireTvCallback.searchParams.get('handoff');
    assert(fireTvHandoff, 'Expected Fire TV handoff code');
    assert.strictEqual(fireTvCallback.searchParams.get('app_nonce'), fireTvNonce);

    const pendingFireTvHandoff = await fireTv.post('/api/auth/handoff/pending', { appNonce: fireTvNonce });
    assert.strictEqual(pendingFireTvHandoff.statusCode, 200, pendingFireTvHandoff.body);
    assert.strictEqual(pendingFireTvHandoff.json.handoffCode, fireTvHandoff);
    assert.strictEqual(pendingFireTvHandoff.headers['cache-control'], 'no-store');
    const unmatchedFireTvHandoff = await fireTv.post('/api/auth/handoff/pending', {
      appNonce: 'different_firetv_nonce_0123456789'
    });
    assert.strictEqual(unmatchedFireTvHandoff.statusCode, 204);

    const fireTvExchange = await fireTv.post('/api/auth/handoff/exchange', {
      handoffCode: fireTvHandoff,
      appNonce: fireTvNonce
    });
    assert.strictEqual(fireTvExchange.statusCode, 200, fireTvExchange.body);
    assert(fireTv.getCookies()['errorrtube_session'], 'Expected a Fire TV session cookie');
    const consumedPendingHandoff = await fireTv.post('/api/auth/handoff/pending', { appNonce: fireTvNonce });
    assert.strictEqual(consumedPendingHandoff.statusCode, 204);
    const fireTvSession = await fireTv.get('/api/session');
    assert.strictEqual(fireTvSession.json.isAuthenticated, true);

    const fireTvDevices = await fireTv.get('/api/auth/devices');
    const currentFireTvDevice = fireTvDevices.json.devices.find((device) => device.isCurrent);
    assert(currentFireTvDevice, 'Expected the new Fire TV device session');
    assert.strictEqual(currentFireTvDevice.deviceType, 'firetv');
    assert.strictEqual(currentFireTvDevice.deviceName, 'Fire TV App');

    const fireTvReplay = await fireTv.post('/api/auth/handoff/exchange', {
      handoffCode: fireTvHandoff,
      appNonce: fireTvNonce
    });
    assert.strictEqual(fireTvReplay.statusCode, 400);

    // Early OAuth-start errors still echo the nonce so the app can bind the
    // error callback to this sign-in attempt and offer a retry.
    const fireTvError = createHttpClient(baseUrl);
    const fireTvErrorStart = await fireTvError.get(
      `/api/auth/google?client=firetv&app_nonce=${fireTvNonce}&invite=inv_missing_for_test`
    );
    assert.strictEqual(fireTvErrorStart.statusCode, 200);
    const fireTvErrorLink = fireTvErrorStart.body.match(/id="return-to-app" href="([^"]+)"/);
    assert(fireTvErrorLink, 'Expected a selectable return link for Fire TV sign-in errors');
    assert(fireTvErrorLink[1].startsWith('errorrtubetv://auth/callback?error='));
    assert(fireTvErrorLink[1].includes(`app_nonce=${fireTvNonce}`));
    console.log('  ✓ Fire TV handoff returns through a selectable app link, creates an authenticated session, and binds error callbacks');

    // -------------------------------------------------------------
    // 9. CSRF/origin validation for state-changing requests.
    // -------------------------------------------------------------
    console.log('Test 11: Cross-site state-changing requests are rejected...');
    const crossSite = await raceAlice.post('/api/admin/invites', { maxUses: 1 }, { Origin: 'https://evil.example' });
    assert.strictEqual(crossSite.statusCode, 403);
    const crossSiteFetch = await raceAlice.post('/api/admin/invites', { maxUses: 1 }, { 'Sec-Fetch-Site': 'cross-site' });
    assert.strictEqual(crossSiteFetch.statusCode, 403);
    console.log('  ✓ Origin and Sec-Fetch-Site checks block CSRF attempts');

    // -------------------------------------------------------------
    // 10. Configuration endpoint is public but contains no secrets.
    // -------------------------------------------------------------
    console.log('Test 12: Public auth configuration does not leak secrets...');
    const config = await anonymous.get('/api/auth/config');
    assert.strictEqual(config.statusCode, 200);
    assert.strictEqual(config.json.accountMode, 'multi');
    assert.strictEqual(config.json.inviteOnly, true);
    assert.strictEqual(config.json.hasOwner, true);
    assert(!JSON.stringify(config.json).toLowerCase().includes('secret'));
    assert(!JSON.stringify(config.json).includes('mock_refresh_'));
    console.log('  ✓ Public configuration exposes only non-secret capability flags');

    // -------------------------------------------------------------
    // 11. Open Registration mode (REQUIRE_INVITE=false) verification
    // -------------------------------------------------------------
    console.log('Test 13: Open registration mode allows any Google user to register without invite...');
    const openTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-open-sec-'));
    const openPort = 58000 + Math.floor(Math.random() * 2000);
    const openBaseUrl = `http://127.0.0.1:${openPort}`;
    const openServer = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
      env: {
        ...process.env,
        PORT: String(openPort),
        DATA_DIR: openTempDir,
        ACCOUNT_MODE: 'multi',
        REQUIRE_INVITE: 'false',
        NODE_ENV: 'test',
        PUBLIC_ORIGIN: openBaseUrl,
        OWNER_EMAIL: 'alice@example.com',
        GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com',
        GOOGLE_CLIENT_SECRET: 'mock_client_secret',
        GOOGLE_OAUTH_TOKEN_URL: `http://127.0.0.1:${mockGooglePort}/token`,
        GOOGLE_USERINFO_URL: `http://127.0.0.1:${mockGooglePort}/userinfo`,
        GOOGLE_REDIRECT_URI: `${openBaseUrl}/api/auth/google/callback`,
        GOOGLE_DRIVE_API_BASE: `http://127.0.0.1:${mockGooglePort}/drive/v3`,
        DEFAULT_FOLDER_ID: 'shared_library_root_folder',
        TOKEN_ENCRYPTION_KEY: 'test_multi_user_security_key_32_bytes!',
        TELEGRAM_BOT_TOKEN: '',
        REQUIRE_DEVICE_PAIRING: 'false'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
      await waitForServer(openBaseUrl, openServer);
      const openAlice = createHttpClient(openBaseUrl);
      const openDave = createHttpClient(openBaseUrl);

      // Owner bootstrap still works and protects owner role
      await signIn(openAlice, 'alice');
      const openAliceSession = await openAlice.get('/api/session');
      assert.strictEqual(openAliceSession.json.role, 'owner');

      // Dave registers directly WITHOUT an invite code
      const daveOpen = await signIn(openDave, 'dave');
      assert.strictEqual(daveOpen.callback.statusCode, 302);
      assert(openDave.getCookies()['errorrtube_session'], 'Dave received session cookie without invite');
      const daveOpenSession = await openDave.get('/api/session');
      assert.strictEqual(daveOpenSession.json.isAuthenticated, true);
      assert.strictEqual(daveOpenSession.json.role, 'member');
      assert.strictEqual(daveOpenSession.json.userEmail, 'dave@example.com');
      assert.strictEqual(daveOpenSession.json.isAdmin, false);

      // Dave cannot access admin routes
      const daveAdmin = await openDave.post('/api/admin/invites', { maxUses: 1 });
      assert.strictEqual(daveAdmin.statusCode, 403);

      console.log('  ✓ Open registration admits Google users without invites while keeping owner/admin controls strictly protected');
    } finally {
      try { openServer.kill(); } catch {}
      try { fs.rmSync(openTempDir, { recursive: true, force: true }); } catch {}
    }

    console.log('\n=============================================================');
    console.log('  ALL MULTI-USER SECURITY TESTS (INVITE-ONLY & OPEN) PASSED');
    console.log('=============================================================\n');
  } finally {
    try { server.kill(); } catch {}
    try { mockGoogle.close(); } catch {}
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(0);
}

run().catch((err) => {
  console.error('\n[FATAL SECURITY TEST FAILURE]:', err);
  process.exit(1);
});

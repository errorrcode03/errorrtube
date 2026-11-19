const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 5518;
const HOST = 'quick-tunnel-example.invalid';
const FILE_ID = 'demo-big-buck-bunny';
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-remote-auth-'));
fs.writeFileSync(path.join(testDataDir, 'session.json'), JSON.stringify({
  userEmail: 'test@example.invalid',
  accessToken: '', refreshToken: '', clientSecret: '', clientId: '', apiKey: '',
  targetFolderId: 'test-folder', tokenTimestamp: null
}));

const serverEnv = {
    ...process.env,
    PORT: String(PORT),
    NODE_ENV: 'production',
    ACCOUNT_MODE: 'single',
    DATA_DIR: testDataDir,
    GOOGLE_ACCESS_TOKEN: '',
    GOOGLE_REFRESH_TOKEN: '',
    GOOGLE_CLIENT_SECRET: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_API_KEY: '',
    ADMIN_TOKEN: '',
    CLOUDFLARE_URL: '',
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_CHAT_ID: ''
};

let child;
function startServer() {
  child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    cwd: __dirname,
    stdio: 'ignore',
    env: serverEnv
  });
}

startServer();

function request({ method = 'GET', path: requestPath, headers = {}, body, local = false, lan = false, remoteHost = HOST, origin = null }) {
  const commonHeaders = local ? { Host: `localhost:${PORT}` }
    : lan ? { Host: `192.168.1.20:${PORT}`, Origin: `http://192.168.1.20:${PORT}` }
      : {
        Host: remoteHost,
        'X-Forwarded-Host': remoteHost,
        'X-Forwarded-Proto': 'https',
        'CF-Ray': 'synthetic-test-ray',
        'CF-Connecting-IP': '203.0.113.22',
        Origin: origin || `https://${remoteHost}`
      };
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      method,
      path: requestPath,
      headers: { ...commonHeaders, ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
    req.setTimeout(12000, () => req.destroy(new Error('HTTP request timed out')));
    if (body !== undefined) {
      req.setHeader('Content-Type', 'application/json');
      req.end(JSON.stringify(body));
    } else req.end();
  });
}

function createBrowserContext({ lan = false, remoteHost = HOST, userAgent }) {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    request(options) {
      const headers = { ...(userAgent ? { 'User-Agent': userAgent } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(options.headers || {}) };
      return request({ ...options, lan, remoteHost, headers }).then(response => {
        const setCookie = response.headers['set-cookie']?.[0];
        if (setCookie) cookie = setCookie.split(';')[0];
        return response;
      });
    }
  };
}

async function waitForServer() {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (child.exitCode !== null) throw new Error(`Test server exited with code ${child.exitCode}`);
    try {
      const health = await request({ path: '/api/health', local: true });
      const data = JSON.parse(health.body.toString());
      if (health.status === 200 && data.remoteAuthorization === 'cookie-v1' && data.internalStreamProxy === 'process-token-v1') return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Test server did not start');
}

async function stopServer() {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function run() {
  await waitForServer();

  const unpairedPaths = [
    '/api/session',
    '/api/drive/files',
    `/api/drive/metadata/${FILE_ID}`,
    '/api/history',
    '/api/demo/files',
    '/api/demo/subtitles/en',
    '/api/folder-artwork?name=Demo',
    `/api/drive/thumbnail/${FILE_ID}`,
    `/api/stream/${FILE_ID}`
  ];
  for (const requestPath of unpairedPaths) {
    const response = await request({ path: requestPath });
    if (requestPath === '/api/session') {
      // The signed-out status endpoint is intentionally readable and returns
      // capability/profile flags only; it never exposes session content.
      assert.strictEqual(response.status, 200, 'unpaired /api/session must report signed out');
      const body = JSON.parse(response.body.toString());
      assert.strictEqual(body.isAuthenticated, false);
      assert.strictEqual(body.userEmail, '');
    } else {
      assert.strictEqual(response.status, 401, `unpaired remote GET ${requestPath} must be 401`);
    }
    assert.strictEqual(response.headers['access-control-allow-origin'], `https://${HOST}`);
  }
  const unpairedRange = await request({ path: `/api/stream/${FILE_ID}`, headers: { Range: 'bytes=0-15' } });
  assert.strictEqual(unpairedRange.status, 401, 'an unpaired native-media byte-range request is rejected');
  const remoteCannotGenerate = await request({ method: 'POST', path: '/api/pair/generate', body: { network: 'lan' } });
  assert.strictEqual(remoteCannotGenerate.status, 401, 'a remote browser cannot issue its own pairing link');
  const remoteCannotManage = await request({ path: '/api/pair/manage' });
  assert.strictEqual(remoteCannotManage.status, 401, 'pairing and device inventory are host-admin only');

  const noCustomAuthorization = await request({
    path: `/api/stream/${FILE_ID}`,
    headers: { Authorization: 'Bearer not-a-device-session' }
  });
  assert.strictEqual(noCustomAuthorization.status, 401, 'browser playback cannot depend on a custom Authorization header');

  const fakeDeviceToken = 'a'.repeat(64);
  const queryCredential = await request({ path: `/api/stream/${FILE_ID}?deviceToken=${fakeDeviceToken}` });
  assert.strictEqual(queryCredential.status, 401, 'device token in URL must not authorize');
  const headerCredential = await request({
    path: `/api/stream/${FILE_ID}`,
    headers: { 'X-Device-Token': fakeDeviceToken }
  });
  assert.strictEqual(headerCredential.status, 401, 'custom device-token header must not authorize media requests');

  const tunnelProxy = await request({ path: `/api/drive-stream-proxy/${FILE_ID}` });
  assert.strictEqual(tunnelProxy.status, 403, 'public tunnel must not reach the internal FFmpeg proxy');
  const localProxy = await request({ path: `/api/drive-stream-proxy/${FILE_ID}`, local: true });
  assert.strictEqual(localProxy.status, 403, 'unauthenticated local requests must not reach the internal FFmpeg proxy');
  const spoofedInternalProxy = await request({
    path: `/api/drive-stream-proxy/${FILE_ID}`,
    headers: { 'X-ErrorrTube-Internal': 'fake' },
    local: true
  });
  assert.strictEqual(spoofedInternalProxy.status, 403, 'caller-chosen internal proxy marker must not grant access');

  const network = await request({ path: '/api/network', local: true });
  assert.strictEqual(network.status, 200, 'host can inspect network and tunnel status');
  const networkData = JSON.parse(network.body.toString());
  assert.strictEqual(Object.hasOwn(networkData, 'pairCode'), false, 'status polling does not silently issue pairing links');
  assert.match(networkData.lanUrl, /^http:\/\//);

  const registerTunnel = await request({ method: 'POST', path: '/api/tunnel/register', local: true, body: { url: 'https://new-quick-tunnel.example.test' } });
  assert.strictEqual(registerTunnel.status, 200, 'host registers the latest tunnel URL');
  const latestNetwork = await request({ path: '/api/network', local: true });
  assert.strictEqual(JSON.parse(latestNetwork.body.toString()).cloudflareUrl, 'https://new-quick-tunnel.example.test');

  const lanLink = await request({ method: 'POST', path: '/api/pair/generate', local: true, body: { network: 'lan' } });
  const lanLinkData = JSON.parse(lanLink.body.toString());
  assert.strictEqual(lanLink.status, 200);
  assert.strictEqual(lanLinkData.expiresAt, null, 'QR claims have no fixed expiry during this server process');
  assert.strictEqual(lanLinkData.lifetime, 'until-server-shutdown');
  assert.match(lanLinkData.clientUrl, /#pair=[a-f0-9]{32}&network=lan$/i, 'pair code is kept in the URL fragment, not sent to web server logs');
  const pairCode = lanLinkData.pairCode;

  const remoteLink = await request({ method: 'POST', path: '/api/pair/generate', local: true, body: { network: 'remote' } });
  const remoteLinkData = JSON.parse(remoteLink.body.toString());
  assert.strictEqual(remoteLink.status, 200);
  assert.match(remoteLinkData.clientUrl, /^https:\/\/new-quick-tunnel\.example\.test\/#pair=.*&network=remote$/);
  assert.notStrictEqual(remoteLinkData.pairCode, pairCode, 'each browser link has a separate token');
  const pendingInventory = await request({ path: '/api/pair/manage', local: true });
  const pendingData = JSON.parse(pendingInventory.body.toString());
  assert.strictEqual(pendingData.pendingCount, 2);
  assert.strictEqual(JSON.stringify(pendingData).includes(pairCode), false, 'management view never returns pending credentials');

  const lanBrowser = createBrowserContext({ lan: true, userAgent: 'Phone Chrome profile A' });
  const claim = await lanBrowser.request({
    method: 'POST',
    path: '/api/pair/claim',
    body: { pairCode }
  });
  assert.strictEqual(claim.status, 200, 'LAN one-time pairing code should issue a session');
  const claimData = JSON.parse(claim.body.toString());
  assert.strictEqual(claimData.success, true);
  assert.strictEqual(Object.hasOwn(claimData, 'deviceToken'), false, 'raw device secret must never be returned to JS');
  const cookieHeader = claim.headers['set-cookie']?.[0] || '';
  assert.match(cookieHeader, /^errorrtube_device=[a-f0-9]{64};/i);
  assert.match(cookieHeader, /httponly/i);
  assert.doesNotMatch(cookieHeader, /secure/i, 'plain LAN HTTP cookie is not marked Secure');
  assert.match(cookieHeader, /samesite=lax/i);
  const cookie = lanBrowser.cookie;
  assert(cookie, 'browser profile persists the HttpOnly cookie returned from claim');

  const pairedLibrary = await lanBrowser.request({ path: '/api/drive/files' });
  assert.strictEqual(pairedLibrary.status, 200, 'LAN browser cookie authorizes the library API');
  const session = await lanBrowser.request({ path: '/api/session' });
  assert.strictEqual(session.status, 200, 'paired HttpOnly cookie should authorize API session');
  const sessionData = JSON.parse(session.body.toString());
  assert.strictEqual(sessionData.isPaired, true);
  for (const secretField of ['accessToken', 'refreshToken', 'apiKey', 'deviceToken']) {
    assert.strictEqual(Object.hasOwn(sessionData, secretField), false, `session must not return ${secretField}`);
  }

  const remoteBrowser = createBrowserContext({ remoteHost: 'new-quick-tunnel.example.test', userAgent: 'Phone Safari profile B' });
  const remoteClaim = await remoteBrowser.request({
    method: 'POST', path: '/api/pair/claim', body: { pairCode: remoteLinkData.pairCode },
  });
  assert.strictEqual(remoteClaim.status, 200, 'remote HTTPS one-time pairing works on the latest registered tunnel');
  const remoteCookieHeader = remoteClaim.headers['set-cookie']?.[0] || '';
  assert.match(remoteCookieHeader, /httponly/i);
  assert.match(remoteCookieHeader, /secure/i, 'HTTPS tunnel cookie is Secure');
  assert.match(remoteCookieHeader, /samesite=lax/i);
  const remoteCookie = remoteBrowser.cookie;
  assert.notStrictEqual(remoteCookie, cookie, 'separately issued links create independent browser sessions');
  const remoteStatus = await remoteBrowser.request({ path: '/api/session' });
  assert.strictEqual(remoteStatus.status, 200);
  assert.strictEqual(JSON.parse(remoteStatus.body.toString()).isPaired, true, 'follow-up same-host session confirms cookie access');
  const otherBrowserProfile = await request({ path: '/api/session', remoteHost: 'new-quick-tunnel.example.test' });
  assert.strictEqual(otherBrowserProfile.status, 200, 'another browser profile reports signed out');
  assert.strictEqual(JSON.parse(otherBrowserProfile.body.toString()).isPaired, false, 'another browser profile does not receive the paired profile cookie');
  const otherHostname = await request({ path: '/api/session', lan: true });
  assert.strictEqual(otherHostname.status, 200, 'the LAN hostname reports signed out');
  assert.strictEqual(JSON.parse(otherHostname.body.toString()).isPaired, false, 'the tunnel cookie does not authorize the LAN hostname');
  const remotePreflight = await request({ method: 'OPTIONS', path: '/api/stream/demo', remoteHost: 'new-quick-tunnel.example.test', headers: { Origin: 'https://new-quick-tunnel.example.test', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' } });
  assert.strictEqual(remotePreflight.status, 204);
  assert.strictEqual(remotePreflight.headers['access-control-allow-credentials'], 'true', 'HTTPS credentialed requests are allowed for current tunnel origin');

  const secondClaim = await request({ method: 'POST', path: '/api/pair/claim', body: { pairCode }, lan: true });
  assert.strictEqual(secondClaim.status, 400);
  assert.strictEqual(JSON.parse(secondClaim.body.toString()).code, 'PAIRING_LINK_USED', 'claim token rejects a second use');

  const ranges = [[0, 4095], [5242880, 5243903], [1024, 2047], [5242880, 5243903]];
  for (const [start, end] of ranges) {
    const response = await remoteBrowser.request({
      path: `/api/stream/${FILE_ID}`,
      headers: { Range: `bytes=${start}-${end}` }
    });
    assert.strictEqual(response.status, 206, `paired native-media range ${start}-${end} should be 206`);
    assert.strictEqual(response.headers['content-range'], `bytes ${start}-${end}/11053871`);
    assert.strictEqual(response.headers['content-length'], String(end - start + 1));
    assert.strictEqual(response.headers['accept-ranges'], 'bytes');
    assert.strictEqual(response.headers['x-accel-buffering'], 'no');
    assert.strictEqual(response.body.length, end - start + 1);
  }

  const malformedRange = await remoteBrowser.request({
    path: `/api/stream/${FILE_ID}`,
    headers: { Range: 'bytes=0-15,20-30' }
  });
  assert.strictEqual(malformedRange.status, 416, 'malformed multi-range requests must not become full responses');

  const invalidRange = await remoteBrowser.request({
    path: `/api/stream/${FILE_ID}`,
    headers: { Range: 'bytes=999999999-999999999' }
  });
  assert.strictEqual(invalidRange.status, 416, 'unsatisfiable seek range should return 416');
  assert.match(invalidRange.headers['content-range'], /^bytes \*\/\d+$/);

  const claimedInventory = await request({ path: '/api/pair/manage', local: true });
  const claimedDevices = JSON.parse(claimedInventory.body.toString()).devices;
  assert.strictEqual(claimedDevices.length, 2, 'two independent browser claims create two managed devices');
  const lanDevice = claimedDevices.find(device => device.deviceName.includes('profile A'));
  const remoteDevice = claimedDevices.find(device => device.deviceName.includes('profile B'));
  assert(lanDevice && remoteDevice);
  const revokeDevice = await request({ method: 'POST', path: '/api/pair/revoke-device', local: true, body: { deviceId: remoteDevice.id } });
  assert.strictEqual(JSON.parse(revokeDevice.body.toString()).revoked, true);
  const revokedStream = await remoteBrowser.request({ path: `/api/stream/${FILE_ID}`, headers: { Range: 'bytes=0-15' } });
  assert.strictEqual(revokedStream.status, 401, 'host can revoke an individual paired browser');
  const lanStillPaired = await lanBrowser.request({ path: '/api/session' });
  assert.strictEqual(lanStillPaired.status, 200, 'revoking one device does not revoke another paired device');

  const pendingForRevoke = await request({ method: 'POST', path: '/api/pair/generate', local: true, body: { network: 'lan' } });
  const pendingCode = JSON.parse(pendingForRevoke.body.toString()).pairCode;
  const revokePending = await request({ method: 'POST', path: '/api/pair/revoke-pending', local: true, body: {} });
  assert.strictEqual(JSON.parse(revokePending.body.toString()).revoked, 1);
  const revokedPendingClaim = await request({ method: 'POST', path: '/api/pair/claim', lan: true, body: { pairCode: pendingCode } });
  assert.strictEqual(JSON.parse(revokedPendingClaim.body.toString()).code, 'PAIRING_LINK_INVALID');

  const rateLimitResetLink = await request({ method: 'POST', path: '/api/pair/generate', local: true, body: { network: 'lan' } });
  const rateLimitResetCode = JSON.parse(rateLimitResetLink.body.toString()).pairCode;
  const resetClaim = await request({ method: 'POST', path: '/api/pair/claim', lan: true, body: { pairCode: rateLimitResetCode } });
  assert.strictEqual(resetClaim.status, 200, 'a successful claim clears prior failed-attempt counters');

  const failedAttemptCode = 'f'.repeat(32);
  for (let attempt = 0; attempt < 5; attempt++) {
    const invalid = await request({ method: 'POST', path: '/api/pair/claim', lan: true, body: { pairCode: failedAttemptCode } });
    assert.strictEqual(invalid.status, 400);
  }
  const rateLimited = await request({ method: 'POST', path: '/api/pair/claim', lan: true, body: { pairCode: failedAttemptCode } });
  assert.strictEqual(rateLimited.status, 429, 'repeated invalid claims are rate-limited');
  assert.strictEqual(JSON.parse(rateLimited.body.toString()).code, 'PAIRING_RATE_LIMITED');

  const oldOrigin = await request({ path: '/api/session', remoteHost: 'new-quick-tunnel.example.test', origin: 'https://previous-quick-tunnel.example.test', headers: { Cookie: remoteCookie } });
  assert.strictEqual(oldOrigin.status, 403, 'a changed tunnel hostname is not accepted as the current tunnel origin');
  const unregister = await request({ method: 'POST', path: '/api/tunnel/unregister', local: true, body: {} });
  assert.strictEqual(unregister.status, 200);
  const unavailable = await request({ method: 'POST', path: '/api/pair/generate', local: true, body: { network: 'remote' } });
  assert.strictEqual(unavailable.status, 409, 'a remote link cannot be created while the tunnel is unavailable');

  const pendingAcrossRestart = await request({ method: 'POST', path: '/api/pair/generate', local: true, body: { network: 'lan' } });
  const restartCode = JSON.parse(pendingAcrossRestart.body.toString()).pairCode;
  await stopServer();
  startServer();
  await waitForServer();
  const invalidAfterRestart = await request({ method: 'POST', path: '/api/pair/claim', lan: true, body: { pairCode: restartCode } });
  assert.strictEqual(JSON.parse(invalidAfterRestart.body.toString()).code, 'PAIRING_LINK_INVALID', 'server restart invalidates unclaimed in-memory links');
  const persistedLanSession = await lanBrowser.request({ path: '/api/session' });
  assert.strictEqual(persistedLanSession.status, 200, 'paired device session has its own seven-day lifetime and survives a server restart');

  console.log('Pairing flow passed (LAN and HTTPS cookies, session verification, API/range access, independent links, revocation, tunnel changes, rate limit, restart).');
}

run().catch(err => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
}).finally(async () => {
  await stopServer();
  fs.rmSync(testDataDir, { recursive: true, force: true });
});

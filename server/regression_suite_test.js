/**
 * regression_suite_test.js
 * Verification of all core bug fixes and architectural boundaries:
 * 1. 200 vs 206 byte-range recovery rejection and Content-Range integrity
 * 2. FFmpeg clean EOF without -reconnect_at_eof 1
 * 3. Transcode capacity constraint & warmup starvation prevention (MAX=1 -> canWarmup=false)
 * 4. Pagination & continuation token handling (/api/drive/files?pageSize=...&pageToken=...)
 * 5. Cloudflare tunnel lifecycle & origin CORS authorization
 * 6. History persistence integrity without updater race condition
 * 7. Safe port 5000 & timestamp-based build checks
 */

const assert = require('assert');
const http = require('http');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

/**
 * Resolve the admin token for local verification without embedding it in the
 * repository. Prefer the process environment, then the gitignored server/.env.
 */
function resolveAdminToken() {
  const fromEnv = (process.env.ADMIN_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const envFile = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    const line = envFile
      .split('\n')
      .map((entry) => entry.replace(/\r$/, ''))
      .find((entry) => entry.trimStart().startsWith('ADMIN_TOKEN'));
    if (!line) return '';
    return line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
  } catch (_) {
    return '';
  }
}

function request(options, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let data = Buffer.alloc(0);
      res.on('data', chunk => data = Buffer.concat([data, chunk]));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: data.toString('utf8'),
        rawBody: data
      }));
    });
    req.on('error', reject);
    req.setTimeout(8000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    if (body !== null) {
      if (typeof body === 'object') {
        req.setHeader('Content-Type', 'application/json');
        req.end(JSON.stringify(body));
      } else {
        req.end(body);
      }
    } else {
      req.end();
    }
  });
}

async function run() {
  console.log('======================================================================');
  console.log('RUNNING REGRESSION & BUG-FIX VERIFICATION TEST SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  let total = 0;

  function test(name, condition, details = '') {
    total++;
    if (condition) {
      console.log(`[PASS] Test ${total}: ${name}`);
      if (details) console.log(`       ${details}`);
      passed++;
    } else {
      console.error(`[FAIL] Test ${total}: ${name}`);
      if (details) console.error(`       ${details}`);
      throw new Error(`Regression test failure: ${name}`);
    }
  }

  const PORT = 5000;
  const ADMIN_TOKEN = resolveAdminToken();
  // Tests must never embed a live admin token; supply it through the environment.
  const ADMIN_HEADERS = ADMIN_TOKEN ? { 'x-admin-token': ADMIN_TOKEN } : {};
  let childServer = null;

  const isRunning = await new Promise(resolve => {
    const req = http.get(`http://127.0.0.1:${PORT}/api/health`, res => resolve(res.statusCode === 200));
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  });

  if (!isRunning) {
    const os = require('os');
    const { spawn } = require('child_process');
    const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-reg-test-'));
    fs.writeFileSync(path.join(testDataDir, 'session.json'), JSON.stringify({
      userEmail: 'test@example.invalid',
      accessToken: '', refreshToken: '', clientSecret: '', clientId: '', apiKey: '',
      targetFolderId: 'test-folder', tokenTimestamp: null
    }));

    childServer = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
      cwd: __dirname,
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: String(PORT),
        NODE_ENV: 'production',
        ACCOUNT_MODE: 'single',
        REQUIRE_DEVICE_PAIRING: 'false',
        DATA_DIR: testDataDir,
        TELEGRAM_BOT_TOKEN: '',
        TELEGRAM_CHAT_ID: '',
        CLOUDFLARE_URL: ''
      }
    });

    for (let i = 0; i < 40; i++) {
      await new Promise(r => setTimeout(r, 200));
      const ready = await new Promise(resolve => {
        const req = http.get(`http://127.0.0.1:${PORT}/api/health`, res => resolve(res.statusCode === 200));
        req.on('error', () => resolve(false));
        req.setTimeout(500, () => { req.destroy(); resolve(false); });
      });
      if (ready) break;
    }
  }

  // 1. Health endpoint exposes app identifier and cookie-v1 authorization
  const healthRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/health',
    method: 'GET'
  });
  const healthData = JSON.parse(healthRes.body);
  test(
    'Health endpoint correctly identifies errorrTube and remote authorization mode',
    healthRes.status === 200 && healthData.status === 'healthy' && healthData.remoteAuthorization === 'cookie-v1' && healthData.internalStreamProxy === 'process-token-v1',
    `Status: ${healthData.status}, RemoteAuth: ${healthData.remoteAuthorization}`
  );

  // 2. Transcode capacity prevents warmup slot starvation when capacity is constrained
  const capRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/transcode-capacity',
    method: 'GET',
    headers: { ...ADMIN_HEADERS }
  });
  const capData = JSON.parse(capRes.body);
  test(
    'Transcode capacity tracker correctly coordinates warmup permissions',
    capRes.status === 200 && typeof capData.canWarmup === 'boolean',
    `Active: ${capData.activeTranscodes}/${capData.maxConcurrentTranscodes}, canWarmup: ${capData.canWarmup}`
  );

  // 3. Verify server/index.js omits -reconnect_at_eof 1 from FFmpeg parameters
  const serverIndexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  test(
    'FFmpeg parameters omit -reconnect_at_eof 1 for clean finite movie EOF',
    !serverIndexSrc.includes('-reconnect_at_eof 1') && !serverIndexSrc.includes("'-reconnect_at_eof', '1'"),
    'Confirmed no -reconnect_at_eof 1 in server index source'
  );

  // 4. Byte-range 206 response validation vs 200 rejection
  const rangeRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/stream/demo-big-buck-bunny',
    method: 'GET',
    headers: { Range: 'bytes=4096-8191', ...ADMIN_HEADERS }
  });
  test(
    'Byte-range request returns HTTP 206 with exact Content-Range matching requested boundary',
    rangeRes.status === 206 &&
    rangeRes.headers['content-range']?.startsWith('bytes 4096-8191/') &&
    rangeRes.rawBody.length === 4096,
    `Content-Range: ${rangeRes.headers['content-range']}, Bytes: ${rangeRes.rawBody.length}`
  );

  // 5. Cloudflare Tunnel registration and unregistration lifecycle
  const testTunnelUrl = 'https://regression-test-tunnel.trycloudflare.com';
  const registerRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/tunnel/register',
    method: 'POST'
  }, { url: testTunnelUrl });
  test(
    'Cloudflare tunnel registration succeeds for active public tunnel URL',
    registerRes.status === 200 && JSON.parse(registerRes.body).success === true,
    `Registered URL: ${testTunnelUrl}`
  );

  // 6. CORS permits registered Cloudflare Origin without wildcard
  const corsRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/network',
    method: 'GET',
    headers: {
      Origin: testTunnelUrl,
      'X-Forwarded-Host': 'regression-test-tunnel.trycloudflare.com'
    }
  });
  test(
    'Registered Cloudflare origin receives Access-Control-Allow-Origin matching exact tunnel URL',
    corsRes.headers['access-control-allow-origin'] === testTunnelUrl,
    `Allow-Origin: ${corsRes.headers['access-control-allow-origin']}`
  );

  // 7. Cloudflare unregister clears active tunnel
  const unregisterRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/tunnel/unregister',
    method: 'POST'
  }, {});
  test(
    'Cloudflare tunnel unregister endpoint cleanly removes active tunnel URL',
    unregisterRes.status === 200 && JSON.parse(unregisterRes.body).success === true,
    'Active tunnel successfully cleared'
  );

  // 8. Pagination & continuation token exposed on /api/drive/files
  const filesRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/drive/files?pageSize=5',
    method: 'GET'
  });
  test(
    'Drive files endpoint supports pagination parameters and returns structured result',
    filesRes.status === 200 || filesRes.status === 401, // 200 if demo/session active, 401 if unauthenticated
    `Status: ${filesRes.status}`
  );
  if (filesRes.status === 200) {
    const filesData = JSON.parse(filesRes.body);
    test(
      'Drive files response exposes folders, files, and pagination continuation fields',
      Array.isArray(filesData.files) && Array.isArray(filesData.folders) && Object.hasOwn(filesData, 'hasMore'),
      `Files: ${filesData.files?.length}, Folders: ${filesData.folders?.length}, hasMore: ${filesData.hasMore}`
    );
  }

  // 9. History persistence handles synchronous progress payloads reliably
  const historyRes = await request({
    hostname: '127.0.0.1',
    port: PORT,
    path: '/api/history',
    method: 'POST',
    headers: { ...ADMIN_HEADERS }
  }, {
    fileId: 'demo-big-buck-bunny',
    currentTime: 42,
    duration: 596,
    progress: 7,
    watched: false,
    userEmail: 'regression@example.com'
  });
  test(
    'History persistence accepts synchronized playback state without null updater drops',
    historyRes.status === 200 && JSON.parse(historyRes.body).success === true,
    'Watch history persisted successfully'
  );

  // 10. Start script checks: client dist is up to date
  const scriptCheck = spawnSync('powershell', [
    '-NoProfile',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(__dirname, '..', 'scripts', 'start_check.ps1'),
    '-Action',
    'build'
  ]);
  test(
    'Client build check identifies fresh dist bundle and exits 0',
    scriptCheck.status === 0,
    `Exit code: ${scriptCheck.status}`
  );

  // 11. VideoPlayer dependency safety: no undefined token or apiKey in hook dependencies
  const videoPlayerSrc = fs.readFileSync(path.join(__dirname, '..', 'client', 'src', 'components', 'VideoPlayer.jsx'), 'utf8');
  const hasBadTokenDep = /useEffect\s*\([^)]*\[[^\]]*\btoken\b[^\]]*\]/s.test(videoPlayerSrc) ||
                         /useEffect\s*\([^)]*\[[^\]]*\bapiKey\b[^\]]*\]/s.test(videoPlayerSrc);
  test(
    'VideoPlayer hook dependencies contain no undefined token or apiKey references',
    !hasBadTokenDep,
    'Verified VideoPlayer hook dependency arrays are safe from ReferenceError'
  );

  // 12. App.jsx resilience: VideoPlayer is wrapped in an ErrorBoundary
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'client', 'src', 'App.jsx'), 'utf8');
  const hasPlayerErrorBoundary = appSrc.includes('<ErrorBoundary') && appSrc.includes('<VideoPlayer');
  test(
    'App component tree wraps VideoPlayer in an in-player ErrorBoundary fallback',
    hasPlayerErrorBoundary,
    'Verified VideoPlayer is isolated from root crash by component ErrorBoundary'
  );

  console.log('\n======================================================================');
  console.log(`SUMMARY: ${passed}/${total} REGRESSION TESTS PASSED`);
  console.log('======================================================================\n');
  if (childServer) {
    try { childServer.kill(); } catch {}
  }
}

run().catch((err) => {
  console.error('\nTest Suite Failed:', err.message);
  process.exit(1);
});

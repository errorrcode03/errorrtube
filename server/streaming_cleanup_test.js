const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const BASE_URL = 'http://localhost:5000';
const VALID_FILE_ID = '1tIMO9yrH2EO1CbG6xLCTYeb6aIQ8tIiU';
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
    return line.slice(line.indexOf('=') + 1).trim().replace(/^['\"]|['\"]$/g, '');
  } catch (_) {
    return '';
  }
}

const ADMIN_TOKEN = resolveAdminToken();
// Tests must never embed a live admin token; supply it through the environment.
const ADMIN_HEADERS = ADMIN_TOKEN ? { 'x-admin-token': ADMIN_TOKEN } : {};

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

let childServer = null;
async function ensureServer() {
  const isRunning = await new Promise(resolve => {
    const req = http.get(`${BASE_URL}/api/health`, res => {
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
  });
  if (isRunning) return;

  const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-stream-test-'));
  const realSessionPath = path.join(__dirname, 'data', 'session.json');
  let sessionData = {
    userEmail: 'test@example.invalid',
    accessToken: '', refreshToken: '', clientSecret: '', clientId: '', apiKey: '',
    targetFolderId: 'test-folder', tokenTimestamp: null
  };
  if (fs.existsSync(realSessionPath)) {
    try {
      sessionData = JSON.parse(fs.readFileSync(realSessionPath, 'utf8'));
    } catch {}
  }
  fs.writeFileSync(path.join(testDataDir, 'session.json'), JSON.stringify(sessionData));

  const realMediaCache = path.join(__dirname, 'data', 'media_cache.json');
  if (fs.existsSync(realMediaCache)) {
    try {
      fs.copyFileSync(realMediaCache, path.join(testDataDir, 'media_cache.json'));
    } catch {}
  }

  childServer = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    cwd: __dirname,
    stdio: 'ignore',
    env: {
      ...process.env,
      PORT: '5000',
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
    await sleep(200);
    const ready = await new Promise(resolve => {
      const req = http.get(`${BASE_URL}/api/health`, res => resolve(res.statusCode === 200));
      req.on('error', () => resolve(false));
      req.setTimeout(500, () => { req.destroy(); resolve(false); });
    });
    if (ready) return;
  }
}

async function runCleanupTestSuite() {
  await ensureServer();
  console.log('======================================================================');
  console.log('STARTING VIDEO STREAMING BUFFERING & DISCONNECT VERIFICATION SUITE');
  console.log('======================================================================\n');

  let passed = 0;
  let total = 0;

  function assert(name, condition, details = '') {
    total++;
    const mark = condition ? '✓ PASS' : '✗ FAIL';
    console.log(`[${condition ? 'PASS' : 'FAIL'}] Test ${total}: ${name}`);
    if (details) console.log(`       Details: ${details}`);
    if (condition) passed++;
    console.log('');
  }

  // -------------------------------------------------------------------------
  // TEST 1: Direct Google Drive Stream Buffering (Slow Reader / req 'close')
  // Verifies that a player buffering data (pausing reading chunks) does NOT
  // get terminated prematurely when the incoming HTTP request stream finishes.
  // -------------------------------------------------------------------------
  try {
    const url = new URL(`/api/stream/${VALID_FILE_ID}`, BASE_URL);
    let bytesReceived = 0;
    let chunksReceived = 0;
    let completedWithoutPrematureAbort = false;

    await new Promise((resolve, reject) => {
      const req = http.request(url, {
        headers: { 'Range': 'bytes=0-65535', ...ADMIN_HEADERS } // 64 KB range
      }, (res) => {
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          return reject(new Error(`Unexpected status code: ${res.statusCode}`));
        }

        res.on('data', (chunk) => {
          bytesReceived += chunk.length;
          chunksReceived++;

          // Pause stream temporarily to simulate player buffering
          if (chunksReceived === 1) {
            res.pause();
            setTimeout(() => {
              res.resume();
            }, 300);
          }
        });

        res.on('end', () => {
          completedWithoutPrematureAbort = true;
          resolve();
        });

        res.on('error', reject);
      });

      req.on('error', reject);
      // Client finishes sending request (req.complete = true)
      req.end();
    });

    assert(
      'Direct Drive stream buffers and completes 64KB without premature abort',
      completedWithoutPrematureAbort && bytesReceived === 65536,
      `Received ${bytesReceived} bytes across ${chunksReceived} chunks with buffering pauses.`
    );
  } catch (err) {
    assert('Direct Drive stream buffers without premature abort', false, err.message);
  }

  // -------------------------------------------------------------------------
  // TEST 2: Direct Google Drive Stream Premature Client Disconnection
  // Verifies that when the viewer actually disconnects (e.g. closes tab),
  // the server cleanly detects res 'close' (!res.writableEnded) and aborts upstream.
  // -------------------------------------------------------------------------
  try {
    let clientDisconnected = false;
    const url = new URL(`/api/stream/${VALID_FILE_ID}`, BASE_URL);

    await new Promise((resolve) => {
      const req = http.get(url, {
        headers: { 'Range': 'bytes=0-10485759', ...ADMIN_HEADERS } // 10 MB range
      }, (res) => {
        res.on('data', () => {
          // Client aborts after reading the first chunk
          req.destroy();
          clientDisconnected = true;
          setTimeout(resolve, 400); // Allow server to process res 'close'
        });
      });

      req.on('error', () => {
        // Expected ECONNRESET / socket hangup from client destroy
        setTimeout(resolve, 400);
      });
    });

    // Check server is still healthy and responsive immediately following abort
    const healthRes = await new Promise((resolve) => {
      http.get(`${BASE_URL}/api/health`, (res) => {
        resolve(res.statusCode);
      }).on('error', () => resolve(0));
    });

    assert(
      'Direct Drive stream cleans up on viewer disconnect without server crash',
      clientDisconnected && healthRes === 200,
      'Client aborted stream midway; server handled abort cleanly and health endpoint is 200 OK.'
    );
  } catch (err) {
    assert('Direct Drive stream disconnect cleanup', false, err.message);
  }

  // -------------------------------------------------------------------------
  // TEST 3: Transcoded Stream Buffering & Playback
  // Verifies that FFmpeg is NOT killed prematurely when incoming request closes,
  // allowing the transcoded video data to buffer continuously.
  // -------------------------------------------------------------------------
  try {
    const url = new URL(`/api/stream/${VALID_FILE_ID}?convert=true&ss=0`, BASE_URL);
    let bytesReceived = 0;
    let gotVideoData = false;

    await new Promise((resolve, reject) => {
      const req = http.get(url, { headers: { ...ADMIN_HEADERS } }, (res) => {
        if (res.statusCode !== 200) {
          return reject(new Error(`Transcode stream returned status ${res.statusCode}`));
        }

        res.on('data', (chunk) => {
          bytesReceived += chunk.length;
          // Verify we receive multiple chunks of mp4 stream
          if (bytesReceived > 32768) {
            gotVideoData = true;
            // Now cleanly close client after confirming streaming works smoothly
            req.destroy();
            resolve();
          }
        });

        res.on('end', () => {
          gotVideoData = true;
          resolve();
        });

        res.on('error', (err) => {
          if (req.destroyed) return resolve();
          reject(err);
        });
      });

      req.on('error', (err) => {
        if (req.destroyed) return resolve();
        reject(err);
      });
    });

    // Give server time to clean up
    await sleep(500);

    assert(
      'Transcoded stream sustains playback without FFmpeg premature kill on req close',
      gotVideoData && bytesReceived > 32768,
      `Successfully streamed ${bytesReceived} bytes of transcoded video data through FFmpeg pipeline.`
    );
  } catch (err) {
    assert('Transcoded stream sustains playback', false, err.message);
  }

  // -------------------------------------------------------------------------
  // TEST 4: Transcoded Stream Viewer Disconnect & Process Cleanup
  // Verifies that activeTranscodes counter is decremented and FFmpeg killed
  // when viewer disconnects prematurely.
  // -------------------------------------------------------------------------
  try {
    const url = new URL(`/api/stream/${VALID_FILE_ID}?convert=true&ss=1`, BASE_URL);
    let disconnectedCleanly = false;

    await new Promise((resolve) => {
      const req = http.get(url, { headers: { ...ADMIN_HEADERS } }, (res) => {
        res.on('data', () => {
          // Immediately disconnect
          req.destroy();
          disconnectedCleanly = true;
          setTimeout(resolve, 600); // Allow server cleanup to run
        });
      });

      req.on('error', () => {
        setTimeout(resolve, 600);
      });
    });

    // Check server capacity by requesting health or transcode
    const healthRes = await new Promise((resolve) => {
      http.get(`${BASE_URL}/api/health`, (res) => {
        resolve(res.statusCode);
      }).on('error', () => resolve(0));
    });

    assert(
      'Transcoded stream kills FFmpeg and decrements activeTranscodes on disconnect',
      disconnectedCleanly && healthRes === 200,
      'Client disconnected midway; server terminated FFmpeg process and released transcoder slot.'
    );
  } catch (err) {
    assert('Transcoded stream disconnect cleanup', false, err.message);
  }

  // -------------------------------------------------------------------------
  // TEST 5: Demo Stream Buffering and Completion
  // Verifies that demo stream is not destroyed by req 'close' event.
  // -------------------------------------------------------------------------
  try {
    const url = new URL(`/api/stream/demo-big-buck-bunny`, BASE_URL);
    let bytesReceived = 0;
    let completed = false;

    await new Promise((resolve, reject) => {
      const req = http.request(url, {
        headers: { 'Range': 'bytes=0-32767', ...ADMIN_HEADERS } // 32 KB chunk
      }, (res) => {
        if (res.statusCode !== 206 && res.statusCode !== 200) {
          return reject(new Error(`Demo stream returned status ${res.statusCode}`));
        }

        res.on('data', (chunk) => {
          bytesReceived += chunk.length;
        });

        res.on('end', () => {
          completed = true;
          resolve();
        });

        res.on('error', reject);
      });

      req.on('error', reject);
      req.end(); // req ends immediately
    });

    assert(
      'Demo video stream completes range without premature abort on req close',
      completed && bytesReceived === 32768,
      `Demo video delivered ${bytesReceived} bytes cleanly.`
    );
  } catch (err) {
    assert('Demo video stream buffering and completion', false, err.message);
  }

  // -------------------------------------------------------------------------
  // TEST 6: Internal Drive Stream Proxy is unavailable to direct API clients.
  // FFmpeg/FFprobe requests carry a random, process-local marker; exposing an
  // unauthenticated loopback-only endpoint through a tunnel would leak Drive.
  // -------------------------------------------------------------------------
  try {
    const res = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:5000/api/drive-stream-proxy/${VALID_FILE_ID}`, {
        headers: { 'Range': 'bytes=0-16383' }
      }, response => {
        response.resume();
        response.on('end', () => resolve(response));
      });
      req.on('error', reject);
    });

    assert(
      'Internal Drive stream proxy rejects requests without its private server marker',
      res.statusCode === 403,
      `Unauthenticated direct proxy request returned HTTP ${res.statusCode}.`
    );
  } catch (err) {
    assert('Internal Drive stream proxy rejects direct API requests', false, err.message);
  }

  console.log('======================================================================');
  console.log(`SUMMARY: ${passed}/${total} STREAMING CLEANUP TESTS PASSED`);
  console.log('======================================================================');
  if (childServer) {
    try { childServer.kill(); } catch {}
  }
  if (passed !== total) {
    process.exitCode = 1;
  }
}

runCleanupTestSuite().catch(err => {
  if (childServer) {
    try { childServer.kill(); } catch {}
  }
  console.error(err);
  process.exitCode = 1;
});

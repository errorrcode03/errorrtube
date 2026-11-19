const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 5522;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-apk-test-'));

const serverEnv = {
  ...process.env,
  PORT: String(PORT),
  NODE_ENV: 'development',
  ACCOUNT_MODE: 'single',
  PUBLIC_ORIGIN: 'https://errorrtube.in',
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

function request(urlPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: PORT,
      path: urlPath,
      method: 'GET'
    }, (res) => {
      let data = Buffer.alloc(0);
      res.on('data', chunk => { data = Buffer.concat([data, chunk]); });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: data.toString('utf8'),
        rawBody: data
      }));
    });
    req.on('error', reject);
    req.setTimeout(5000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    req.end();
  });
}

async function run() {
  console.log('Testing APK download endpoints on isolated server...');
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', d => process.stdout.write(d));
  child.stderr.on('data', d => process.stderr.write(d));

  try {
    // Wait for server ready
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try {
        const res = await request('/api/health');
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        await new Promise(r => setTimeout(r, 200));
      }
    }
    assert(ready, 'Server failed to start');

    // 1. Check APK status
    const statusRes = await request('/api/apk/status');
    assert.equal(statusRes.status, 200);
    const statusData = JSON.parse(statusRes.body);
    assert.equal(statusData.available, true);
    assert.equal(statusData.filename, 'errorrTube.apk');
    assert(statusData.size > 1000000, 'APK size should be valid');
    console.log('[PASS] /api/apk/status reports available APK:', statusData.size, 'bytes');

    // 2. Download APK via /api/download-apk
    const downloadRes = await request('/api/download-apk');
    assert.equal(downloadRes.status, 200);
    assert.equal(downloadRes.headers['content-type'], 'application/vnd.android.package-archive');
    assert(downloadRes.headers['content-disposition'].includes('errorrTube.apk'));
    assert(downloadRes.rawBody.length > 1000000, 'Downloaded APK content size matches');
    console.log('[PASS] /api/download-apk successfully returns APK file with correct headers');

    // 3. Download via /download/apk alias
    const aliasRes = await request('/download/apk');
    assert.equal(aliasRes.status, 200);
    assert.equal(aliasRes.headers['content-type'], 'application/vnd.android.package-archive');
    console.log('[PASS] /download/apk alias works');

    // 4. Download via /errorrtube.apk
    const directRes = await request('/errorrtube.apk');
    assert.equal(directRes.status, 200);
    assert(directRes.rawBody.length > 1000000);
    console.log('[PASS] /errorrtube.apk direct path works');

    console.log('\nAll APK download tests PASSED successfully!');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});

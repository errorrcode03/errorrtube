const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 5533;
const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-firetv-test-'));

const serverEnv = {
  ...process.env,
  PORT: String(PORT),
  NODE_ENV: 'development',
  ACCOUNT_MODE: 'multi',
  PUBLIC_ORIGIN: 'https://errorrtube.in',
  DATA_DIR: testDataDir,
  GOOGLE_ACCESS_TOKEN: '',
  GOOGLE_REFRESH_TOKEN: '',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
  GOOGLE_REDIRECT_URI: 'https://errorrtube.in/api/auth/google/callback',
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
  console.log('Testing Fire TV APK endpoints and OAuth isolation on isolated server...');
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', d => process.stdout.write(d));
  child.stderr.on('data', d => process.stderr.write(d));

  try {
    // Wait for server ready
    let ready = false;
    for (let i = 0; i < 25; i++) {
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

    // 1. Check Fire TV APK status endpoint
    const statusRes = await request('/api/firetv-apk/status');
    assert.equal(statusRes.status, 200);
    const statusData = JSON.parse(statusRes.body);
    assert.equal(typeof statusData.available, 'boolean');
    console.log('[PASS] /api/firetv-apk/status works. Currently available:', statusData.available);

    // 2. Fire TV APK download when file is missing returns clean 404 (not broken 500 or fallback to mobile APK)
    if (!statusData.available) {
      const missingRes = await request('/api/download-fire-tv-apk');
      assert.equal(missingRes.status, 404);
      const missingJson = JSON.parse(missingRes.body);
      assert.equal(missingJson.available, false);
      assert.ok(missingJson.error.includes('Fire TV APK is not available yet'));
      console.log('[PASS] /api/download-fire-tv-apk returns clean 404 with friendly message when APK not yet compiled');
    }

    // 3. Create dummy mock Fire TV APK in fire-tv-app/dist to verify download behavior
    const fireTvDistDir = path.join(__dirname, '../fire-tv-app/dist');
    fs.mkdirSync(fireTvDistDir, { recursive: true });
    const mockFireTvApk = path.join(fireTvDistDir, 'errorrtube-firetv.apk');
    const originalBackup = fs.existsSync(mockFireTvApk) ? fs.readFileSync(mockFireTvApk) : null;
    const mockContent = Buffer.from('MOCK_FIRE_TV_APK_CONTENT_' + Date.now());
    fs.writeFileSync(mockFireTvApk, mockContent);

    try {
      const statusRes2 = await request('/api/firetv-apk/status');
      assert.equal(statusRes2.status, 200);
      const statusData2 = JSON.parse(statusRes2.body);
      assert.equal(statusData2.available, true);
      assert.equal(statusData2.filename, 'errorrTube-fire-tv.apk');
      assert.equal(statusData2.size, mockContent.length);
      assert.equal(typeof statusData2.versionCode, 'number');
      assert.equal(typeof statusData2.sha256, 'string');
      assert.ok(statusData2.sha256.length === 64, 'sha256 should be 64-char hex');
      const expectedSha256 = require('crypto').createHash('sha256').update(mockContent).digest('hex');
      assert.equal(statusData2.sha256, expectedSha256);
      assert.equal(statusData2.downloadUrl, '/api/download-fire-tv-apk');
      console.log('[PASS] /api/firetv-apk/status detects Fire TV APK and exposes versionCode, sha256 and metadata');

      // Verify update endpoint alias
      const updateRes = await request('/api/firetv-apk/update');
      assert.equal(updateRes.status, 200);
      const updateData = JSON.parse(updateRes.body);
      assert.equal(updateData.sha256, expectedSha256);
      console.log('[PASS] /api/firetv-apk/update alias matches status endpoint');

      const downloadRes = await request('/api/download-fire-tv-apk');
      assert.equal(downloadRes.status, 200);
      assert.equal(downloadRes.headers['content-type'], 'application/vnd.android.package-archive');
      assert.ok(downloadRes.headers['content-disposition'].includes('errorrTube-fire-tv.apk'));
      assert.equal(downloadRes.rawBody.toString(), mockContent.toString());
      console.log('[PASS] /api/download-fire-tv-apk successfully streams Fire TV APK with distinct filename and headers');

      // 4. Verify alias /download/fire-tv-apk works
      const aliasRes = await request('/download/fire-tv-apk');
      assert.equal(aliasRes.status, 200);
      assert.equal(aliasRes.headers['content-type'], 'application/vnd.android.package-archive');
      console.log('[PASS] /download/fire-tv-apk alias works');

      // 4b. Verify direct clean root APK aliases (/firetv.apk, /errorrtube-firetv.apk, /tv.apk)
      for (const directPath of ['/firetv.apk', '/errorrtube-firetv.apk', '/tv.apk']) {
        const directRes = await request(directPath);
        assert.equal(directRes.status, 200, `Expected 200 for ${directPath}`);
        assert.equal(directRes.headers['content-type'], 'application/vnd.android.package-archive');
        assert.ok(directRes.headers['content-disposition'].includes('errorrTube-fire-tv.apk'));
        console.log(`[PASS] ${directPath} direct path works`);
      }
    } finally {
      // Restore or clean up mock file
      if (originalBackup) {
        fs.writeFileSync(mockFireTvApk, originalBackup);
      } else if (fs.existsSync(mockFireTvApk)) {
        fs.unlinkSync(mockFireTvApk);
      }
    }

    // 5. Verify existing Android download route /api/download-apk is untouched and independent
    const mobileStatusRes = await request('/api/apk/status');
    assert.equal(mobileStatusRes.status, 200);
    const mobileStatus = JSON.parse(mobileStatusRes.body);
    assert.equal(mobileStatus.filename, 'errorrTube.apk');
    console.log('[PASS] Existing /api/apk/status remains independent and serves errorrTube.apk');

    // 6. Test OAuth start endpoint for client=firetv
    const fireTvAuthRes = await request('/api/auth/google?client=firetv&app_nonce=0123456789abcdef0123456789&format=json');
    assert.equal(fireTvAuthRes.status, 200);
    const fireTvAuthData = JSON.parse(fireTvAuthRes.body);
    assert.equal(fireTvAuthData.clientType, 'firetv');
    assert.ok(fireTvAuthData.url.includes('accounts.google.com'));
    console.log('[PASS] /api/auth/google correctly tags clientType=firetv');

    // 7. Test OAuth start endpoint for client=android (must remain unchanged)
    const androidAuthRes = await request('/api/auth/google?client=android&app_nonce=0123456789abcdef0123456789&format=json');
    assert.equal(androidAuthRes.status, 200);
    const androidAuthData = JSON.parse(androidAuthRes.body);
    assert.equal(androidAuthData.clientType, 'android');
    console.log('[PASS] /api/auth/google remains 100% backward compatible with client=android');

    console.log('\nAll Fire TV APK server tests PASSED successfully!');
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
}

run().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});

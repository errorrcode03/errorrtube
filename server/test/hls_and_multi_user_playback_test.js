const http = require('http');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const AccountManager = require('../accountManager');

const PORT = 5025;
const BASE_URL = `http://127.0.0.1:${PORT}`;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function requestJson(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, data: body ? JSON.parse(body) : null, raw: body });
        } catch {
          resolve({ status: res.statusCode, headers: res.headers, data: null, raw: body });
        }
      });
    });
    req.on('error', reject);
    if (options.body) req.write(typeof options.body === 'string' ? options.body : JSON.stringify(options.body));
    req.end();
  });
}

function requestRaw(url, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, options, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        resolve({ status: res.statusCode, headers: res.headers, raw: body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function runTests() {
  console.log('=============================================================');
  console.log('  errorrTube HLS & Multi-User Playback Verification');
  console.log('=============================================================\n');

  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-playback-test-'));
  const sessionFile = path.join(testDir, 'session.json');
  const mediaCacheFile = path.join(testDir, 'media_cache.json');

  // Pre-seed owner and member account using AccountManager
  const accountManager = new AccountManager({ dataDir: testDir });
  const ownerResult = accountManager.registerAccount({
    googleSub: 'google_owner_id',
    email: 'owner@test.local',
    name: 'Owner',
    ownerEmail: 'owner@test.local',
    hasLibrarySource: true,
    requireInvite: false
  });
  const memberResult = accountManager.registerAccount({
    googleSub: 'google_member_id',
    email: 'tester@test.local',
    name: 'Test User',
    requireInvite: false
  });
  const memberSession = accountManager.createDeviceSession({
    accountId: memberResult.account.id,
    deviceName: 'iPad Safari Test',
    clientType: 'web'
  });
  const memberCookie = `errorrtube_session=${memberSession.rawToken}`;

  // Dummy session credentials for the owner's library
  fs.writeFileSync(sessionFile, JSON.stringify({
    userEmail: 'owner@test.local',
    accessToken: 'test-access-token',
    refreshToken: 'test-refresh-token',
    clientSecret: 'test-client-secret',
    clientId: 'test-client-id',
    apiKey: 'test-api-key',
    targetFolderId: 'test-folder-root'
  }));

  // Pre-seed media cache with a sample video file
  const testFileId = 'test_mkv_video_001';
  const cachedMediaInfo = {
    audioTracks: [{ trackIndex: 0, label: 'English • AAC (Stereo)', lang: 'eng', codec: 'AAC' }],
    videoCodec: 'h264',
    needsVideoTranscode: false,
    canDirectStream: false,
    duration: 3600.5,
    // Entries written by the server always carry the probed container; a cache
    // row without it comes from the pre-fix probe and is re-analysed.
    container: 'matroska,webm'
  };
  fs.writeFileSync(mediaCacheFile, JSON.stringify({
    [testFileId]: cachedMediaInfo
  }));

  const serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'production',
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'false',
      SHARED_LIBRARY_ALLOW_API_KEY: 'true',
      GOOGLE_API_KEY: 'test-api-key',
      DATA_DIR: testDir
    },
    stdio: 'ignore'
  });

  try {
    // Wait for server to boot
    let serverReady = false;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await requestJson(`${BASE_URL}/api/health`);
        if (res.status === 200) {
          serverReady = true;
          break;
        }
      } catch {}
      await sleep(200);
    }
    assert.ok(serverReady, 'Server failed to start');

    // -------------------------------------------------------------------------
    // TEST 1: Multi-User Audio Tracks Probe Cache Hit
    // Member account requesting audio tracks must immediately retrieve cached media info
    // without scoping cache miss or timeout.
    // -------------------------------------------------------------------------
    console.log('Test 1: Member account accesses shared media info cache without cache miss...');
    const trackRes = await requestJson(`${BASE_URL}/api/drive/audio-tracks/${testFileId}`, {
      headers: { Cookie: memberCookie }
    });
    assert.equal(trackRes.status, 200, `Expected 200, got ${trackRes.status}: ${trackRes.raw}`);
    assert.equal(trackRes.data.videoCodec, 'h264');
    assert.equal(trackRes.data.duration, 3600.5);
    console.log('  ✓ Shared media info and duration successfully retrieved by test member');

    // -------------------------------------------------------------------------
    // TEST 2: Demo Video HLS Manifest Generation
    // Must return valid HLS playlist (application/vnd.apple.mpegurl) with segments.
    // -------------------------------------------------------------------------
    console.log('Test 2: Demo video HLS manifest is delivered to Apple devices...');
    const demoHlsRes = await requestRaw(`${BASE_URL}/api/stream/demo-big-buck-bunny/hls.m3u8`, {
      headers: { Cookie: memberCookie }
    });
    assert.equal(demoHlsRes.status, 200, `Expected 200, got ${demoHlsRes.status}`);
    assert.ok(demoHlsRes.headers['content-type']?.includes('application/vnd.apple.mpegurl'), 'Incorrect Content-Type');
    assert.ok(demoHlsRes.raw.includes('#EXTM3U'), 'Missing #EXTM3U');
    assert.ok(demoHlsRes.raw.includes('#EXT-X-TARGETDURATION'), 'Missing TARGETDURATION');
    assert.ok(demoHlsRes.raw.includes('hls/0.ts'), 'Missing segment 0');
    console.log('  ✓ Demo video HLS manifest generated cleanly');

    // -------------------------------------------------------------------------
    // TEST 3: Cached Library Video HLS Manifest Generation with Known Duration
    // When duration is cached, HLS manifest must be built immediately.
    // -------------------------------------------------------------------------
    console.log('Test 3: Cached library video HLS manifest generated with cached duration...');
    const mkvHlsRes = await requestRaw(`${BASE_URL}/api/stream/${testFileId}/hls.m3u8`, {
      headers: { Cookie: memberCookie }
    });
    assert.equal(mkvHlsRes.status, 200, `Expected 200, got ${mkvHlsRes.status}: ${mkvHlsRes.raw}`);
    assert.ok(mkvHlsRes.raw.includes('#EXTM3U'), 'Missing #EXTM3U');
    assert.ok(mkvHlsRes.raw.includes('#EXT-X-TARGETDURATION'), 'Missing TARGETDURATION');
    assert.ok(mkvHlsRes.raw.includes('hls/0.ts'), 'Missing segment 0');
    console.log('  ✓ Pre-cached library video HLS manifest generated without probe timeout');

    // -------------------------------------------------------------------------
    // TEST 4: Client-Provided Duration (dur query param) Fast-Path
    // Video with client-provided duration parameter builds HLS manifest instantly.
    // -------------------------------------------------------------------------
    console.log('Test 4: Client duration parameter fast-path builds HLS manifest...');
    const durParamRes = await requestRaw(`${BASE_URL}/api/stream/${testFileId}/hls.m3u8?dur=1800&audioTrack=0`, {
      headers: { Cookie: memberCookie }
    });
    assert.equal(durParamRes.status, 200);
    assert.ok(durParamRes.raw.includes('#EXTM3U'));
    assert.ok(durParamRes.raw.includes('hls/0.ts'));
    console.log('  ✓ Client-provided dur query parameter fast-path validated');

    console.log('\n=============================================================');
    console.log('  ALL HLS & MULTI-USER PLAYBACK VERIFICATIONS PASSED');
    console.log('=============================================================');
  } finally {
    serverProc.kill('SIGKILL');
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {}
  }
}

runTests().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});

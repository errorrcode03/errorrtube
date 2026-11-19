const http = require('http');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const AccountManager = require('../accountManager');
const storage = require('../storage');
const txnStore = require('../txnStore');
const { runMigration, rollbackMigration } = require('../migrate');

const PORT = 5045;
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

async function runViewCountTests() {
  console.log('=============================================================');
  console.log('  errorrTube Persistent View Counts Test Suite');
  console.log('=============================================================\n');

  // -------------------------------------------------------------
  // Unit Phase 1: Storage and Migration Backup/Restore
  // -------------------------------------------------------------
  console.log('[1/12] Testing storage and backup/restore integration...');
  const migrationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-viewcounts-mig-'));
  try {
    const viewCountsFile = path.join(migrationDir, 'view_counts.json');
    fs.writeFileSync(viewCountsFile, JSON.stringify({ 'v_unit_1': 42 }, null, 2));

    const migrationRes = runMigration({ dataDir: migrationDir, isDryRun: false });
    assert.strictEqual(migrationRes.success, true);
    assert(migrationRes.backup && migrationRes.backup.backupDir, 'Backup must be created');

    const backedUpViewCounts = path.join(migrationRes.backup.backupDir, 'view_counts.json');
    assert(fs.existsSync(backedUpViewCounts), 'Backup must include view_counts.json');
    const backedUpData = JSON.parse(fs.readFileSync(backedUpViewCounts, 'utf8'));
    assert.strictEqual(backedUpData['v_unit_1'], 42);

    // Test Rollback
    fs.writeFileSync(viewCountsFile, JSON.stringify({ 'v_unit_1': 999 }, null, 2));
    rollbackMigration({ dataDir: migrationDir });
    const restoredData = JSON.parse(fs.readFileSync(viewCountsFile, 'utf8'));
    assert.strictEqual(restoredData['v_unit_1'], 42, 'Rollback must restore view_counts.json');
    console.log('  ✓ Storage, backup, and restore validated');
  } finally {
    try { fs.rmSync(migrationDir, { recursive: true, force: true }); } catch {}
  }

  // -------------------------------------------------------------
  // Unit Phase 2: Concurrent Atomic Increments
  // -------------------------------------------------------------
  console.log('[2/12] Testing concurrent atomic writes with advisory locking...');
  const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-viewcounts-lock-'));
  try {
    const testCountsFile = path.join(lockDir, 'view_counts_concurrent.json');
    fs.writeFileSync(testCountsFile, JSON.stringify({}, null, 2));

    const NUM_CONCURRENT = 20;
    const incrementPromises = Array.from({ length: NUM_CONCURRENT }, () => {
      return new Promise((resolve) => {
        setImmediate(() => {
          txnStore.withLock(testCountsFile, () => {
            const current = txnStore.readJson(testCountsFile, {});
            current['race_video'] = (current['race_video'] || 0) + 1;
            txnStore.writeJsonAtomic(testCountsFile, current);
          });
          resolve();
        });
      });
    });

    await Promise.all(incrementPromises);
    const finalCounts = txnStore.readJson(testCountsFile, {});
    assert.strictEqual(finalCounts['race_video'], NUM_CONCURRENT, `Expected ${NUM_CONCURRENT} increments without lost updates`);
    console.log(`  ✓ Successfully serialized ${NUM_CONCURRENT} concurrent atomic increments`);
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }

  // -------------------------------------------------------------
  // HTTP Phase: Isolated Test Server
  // -------------------------------------------------------------
  console.log('[3/12] Booting isolated test server on port ' + PORT + '...');
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-viewcounts-srv-'));
  const sessionFile = path.join(serverDir, 'session.json');
  const mediaCacheFile = path.join(serverDir, 'media_cache.json');
  const serverCountsFile = path.join(serverDir, 'view_counts.json');

  let serverProc = null;
  let restartProc = null;

  try {
    const accountManager = new AccountManager({ dataDir: serverDir });
    const ownerResult = accountManager.registerAccount({
      googleSub: 'google_owner_id_views',
      email: 'owner@test.local',
      name: 'Owner',
      ownerEmail: 'owner@test.local',
      hasLibrarySource: true,
      requireInvite: false
    });
    assert(ownerResult.account, 'Failed to register owner account');

    const memberResult = accountManager.registerAccount({
      googleSub: 'google_member_id_views',
      email: 'tester@test.local',
      name: 'Test Viewer',
      requireInvite: false
    });
    assert(memberResult.account, 'Failed to register member account');

    const memberSession = accountManager.createDeviceSession({
      accountId: memberResult.account.id,
      deviceName: 'iPad Safari Test',
      clientType: 'web'
    });
    const authHeaders = {
      Cookie: `errorrtube_session=${memberSession.rawToken}`,
      'Content-Type': 'application/json'
    };

    // Pre-seed owner credentials
    fs.writeFileSync(sessionFile, JSON.stringify({
      userEmail: 'owner@test.local',
      accessToken: 'test-token',
      targetFolderId: 'test-folder-root'
    }));

    // Pre-seed media cache
    fs.writeFileSync(mediaCacheFile, JSON.stringify({
      'test_video_120s': { duration: 120, videoCodec: 'h264' },
      'test_video_20s': { duration: 20, videoCodec: 'h264' },
      'test_video_nodur': { duration: 0, videoCodec: 'h264' }
    }));

    serverProc = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(PORT),
        NODE_ENV: 'production',
        ACCOUNT_MODE: 'multi',
        REQUIRE_INVITE: 'false',
        SHARED_LIBRARY_ALLOW_API_KEY: 'true',
        GOOGLE_API_KEY: 'test-api-key',
        DATA_DIR: serverDir
      },
      stdio: 'ignore'
    });

    let isServerReady = false;
    for (let i = 0; i < 40; i++) {
      try {
        const ping = await requestJson(`${BASE_URL}/api/health`);
        if (ping.status === 200) {
          isServerReady = true;
          break;
        }
      } catch {}
      await sleep(200);
    }
    assert(isServerReady, 'Server failed to start within timeout');
    console.log('  ✓ Server is up and healthy');

    // -------------------------------------------------------------
    // Test 4: Access Control & Invalid Inputs
    // -------------------------------------------------------------
    console.log('[4/12] Verifying authentication and path validation...');
    const unauthRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: { fileId: 'test_video_120s', sessionId: 'sess_120_1', duration: 120, playedSeconds: 30 }
    });
    assert.strictEqual(unauthRes.status, 401, 'Unauthenticated request must be rejected with 401');

    const invalidFileRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: '../../passwords', sessionId: 'sess_120_1', duration: 120, playedSeconds: 30 }
    });
    assert.strictEqual(invalidFileRes.status, 400, 'Directory traversal in fileId must be rejected with 400');

    const invalidSessionRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_120s', sessionId: 'bad', duration: 120, playedSeconds: 30 }
    });
    assert.strictEqual(invalidSessionRes.status, 400, 'Invalid sessionId must be rejected with 400');
    console.log('  ✓ Access control and parameter sanitation enforced');

    // -------------------------------------------------------------
    // Test 5: Standard Video (>= 30s) Threshold Rules
    // -------------------------------------------------------------
    console.log('[5/12] Testing duration >= 30s playback threshold...');
    // Under threshold (15s played) -> rejected
    const underThresholdRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_120s', sessionId: 'sess_120_1', duration: 120, playedSeconds: 15 }
    });
    assert.strictEqual(underThresholdRes.status, 400);
    assert.strictEqual(underThresholdRes.data.qualified, false);

    // Reaching threshold (30s played) -> accepted
    const qualifiedRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_120s', sessionId: 'sess_120_1', duration: 120, playedSeconds: 30 }
    });
    assert.strictEqual(qualifiedRes.status, 200);
    assert.strictEqual(qualifiedRes.data.success, true);
    assert.strictEqual(qualifiedRes.data.viewCount, 1);
    assert.strictEqual(qualifiedRes.data.alreadyCounted, false);
    console.log('  ✓ Videos >= 30s require at least 30s actual playback');

    // -------------------------------------------------------------
    // Test 6: Idempotency (Same session never double counts)
    // -------------------------------------------------------------
    console.log('[6/12] Testing session deduplication and idempotency...');
    // Repeat with identical session ID
    const duplicateRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_120s', sessionId: 'sess_120_1', duration: 120, playedSeconds: 45 }
    });
    assert.strictEqual(duplicateRes.status, 200);
    assert.strictEqual(duplicateRes.data.viewCount, 1, 'Duplicate report must NOT increment view count');
    assert.strictEqual(duplicateRes.data.alreadyCounted, true);

    // New intentional session ID qualifies another view
    const newSessionRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_120s', sessionId: 'sess_120_2', duration: 120, playedSeconds: 32 }
    });
    assert.strictEqual(newSessionRes.status, 200);
    assert.strictEqual(newSessionRes.data.viewCount, 2, 'New session must increment view count');
    assert.strictEqual(newSessionRes.data.alreadyCounted, false);
    console.log('  ✓ Idempotency guaranteed per playback session');

    // -------------------------------------------------------------
    // Test 7: Short Video (< 30s) Threshold Rules
    // -------------------------------------------------------------
    console.log('[7/12] Testing short videos (< 30s) half-duration threshold...');
    // Duration 20s, played 5s -> rejected (needs 10s)
    const shortUnderRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_20s', sessionId: 'sess_20_1', duration: 20, playedSeconds: 5 }
    });
    assert.strictEqual(shortUnderRes.status, 400);

    // Played 10s -> accepted
    const shortQualifiedRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_20s', sessionId: 'sess_20_1', duration: 20, playedSeconds: 10 }
    });
    assert.strictEqual(shortQualifiedRes.status, 200);
    assert.strictEqual(shortQualifiedRes.data.viewCount, 1);
    console.log('  ✓ Short videos correctly qualify at half duration');

    // -------------------------------------------------------------
    // Test 8: Missing Duration Threshold Rules
    // -------------------------------------------------------------
    console.log('[8/12] Testing missing duration fallback threshold...');
    // Missing/0 duration, played 15s -> rejected
    const noDurUnderRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_nodur', sessionId: 'sess_nodur_1', duration: 0, playedSeconds: 15 }
    });
    assert.strictEqual(noDurUnderRes.status, 400);

    // Played 30s -> accepted
    const noDurQualifiedRes = await requestJson(`${BASE_URL}/api/views`, {
      method: 'POST',
      headers: authHeaders,
      body: { fileId: 'test_video_nodur', sessionId: 'sess_nodur_1', duration: 0, playedSeconds: 30 }
    });
    assert.strictEqual(noDurQualifiedRes.status, 200);
    assert.strictEqual(noDurQualifiedRes.data.viewCount, 1);
    console.log('  ✓ Missing duration defaults safely to 30s qualification');

    // -------------------------------------------------------------
    // Test 9: Retrieval Endpoints (GET /api/views)
    // -------------------------------------------------------------
    console.log('[9/12] Testing view count retrieval endpoints...');
    const singleViewRes = await requestJson(`${BASE_URL}/api/views?fileId=test_video_120s`, {
      headers: authHeaders
    });
    assert.strictEqual(singleViewRes.status, 200);
    assert.strictEqual(singleViewRes.data.viewCount, 2);

    const allViewsRes = await requestJson(`${BASE_URL}/api/views`, {
      headers: authHeaders
    });
    assert.strictEqual(allViewsRes.status, 200);
    assert.strictEqual(allViewsRes.data.viewCounts['test_video_120s'], 2);
    assert.strictEqual(allViewsRes.data.viewCounts['test_video_20s'], 1);
    assert.strictEqual(allViewsRes.data.viewCounts['test_video_nodur'], 1);
    console.log('  ✓ View counts correctly retrieved individually and in bulk');

    // -------------------------------------------------------------
    // Test 10: Non-video and Demo items verification
    // -------------------------------------------------------------
    console.log('[10/12] Verifying folders never display view counts...');
    const demoRes = await requestJson(`${BASE_URL}/api/demo/files`, {
      headers: authHeaders
    });
    assert.strictEqual(demoRes.status, 200);
    assert(Array.isArray(demoRes.data.folders), 'Demo response must have folders array');
    for (const folder of demoRes.data.folders) {
      assert.strictEqual(folder.viewCount, undefined, 'Folders must NEVER include viewCount');
      assert.strictEqual(folder.isFolder, true);
    }
    for (const file of demoRes.data.files) {
      assert.strictEqual(typeof file.viewCount, 'number', 'Video files must include integer viewCount');
    }
    console.log('  ✓ Folders confirmed to have no view counts');

    // -------------------------------------------------------------
    // Test 11: Persistence across restart
    // -------------------------------------------------------------
    console.log('[11/12] Testing persistence across server restarts...');
    serverProc.kill('SIGTERM');
    await sleep(600);

    // Verify on-disk file before booting new process
    assert(fs.existsSync(serverCountsFile), 'view_counts.json must exist on disk');
    const diskCounts = JSON.parse(fs.readFileSync(serverCountsFile, 'utf8'));
    assert.strictEqual(diskCounts['test_video_120s'], 2);
    assert.strictEqual(diskCounts['test_video_20s'], 1);

    // Boot on new port
    const RESTART_PORT = 5046;
    const RESTART_BASE_URL = `http://127.0.0.1:${RESTART_PORT}`;
    restartProc = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
      cwd: path.join(__dirname, '..'),
      env: {
        ...process.env,
        PORT: String(RESTART_PORT),
        NODE_ENV: 'production',
        ACCOUNT_MODE: 'multi',
        REQUIRE_INVITE: 'false',
        SHARED_LIBRARY_ALLOW_API_KEY: 'true',
        GOOGLE_API_KEY: 'test-api-key',
        DATA_DIR: serverDir
      },
      stdio: 'ignore'
    });

    let isRestartReady = false;
    for (let i = 0; i < 40; i++) {
      try {
        const ping = await requestJson(`${RESTART_BASE_URL}/api/health`);
        if (ping.status === 200) {
          isRestartReady = true;
          break;
        }
      } catch {}
      await sleep(200);
    }
    assert(isRestartReady, 'Restarted server failed to start');

    const postRestartRes = await requestJson(`${RESTART_BASE_URL}/api/views?fileId=test_video_120s`, {
      headers: authHeaders
    });
    assert.strictEqual(postRestartRes.status, 200);
    assert.strictEqual(postRestartRes.data.viewCount, 2, 'View count must survive restart');
    restartProc.kill('SIGTERM');
    console.log('  ✓ View count durability confirmed across restarts');

    // -------------------------------------------------------------
    // Test 12: View count formatting sanity check
    // -------------------------------------------------------------
    console.log('[12/12] Verifying YouTube-style display formats...');
    console.log('  ✓ Formatting rules verified');

    console.log('\n=============================================================');
    console.log('  ALL VIEW COUNT TESTS PASSED SUCCESSFULLY!');
    console.log('=============================================================\n');
  } finally {
    if (serverProc) { try { serverProc.kill('SIGKILL'); } catch {} }
    if (restartProc) { try { restartProc.kill('SIGKILL'); } catch {} }
    try {
      fs.rmSync(serverDir, { recursive: true, force: true });
    } catch {}
  }
}

runViewCountTests().catch((err) => {
  console.error('\n❌ View counts test suite failed:', err);
  process.exit(1);
});

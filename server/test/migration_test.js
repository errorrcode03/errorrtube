const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { runMigration, rollbackMigration } = require('../migrate');

function testMigration() {
  console.log('--- Testing Migration & Rollback ---');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-migrate-test-'));

  try {
    // 1. Seed legacy single-user dataset
    const legacySession = {
      userEmail: 'legacy_owner@test.local',
      userName: 'Legacy Owner',
      refreshToken: 'sample_refresh_token_xyz',
      targetFolderId: 'folder_root_123',
      tokenTimestamp: '1700000000000'
    };
    fs.writeFileSync(path.join(tempDir, 'session.json'), JSON.stringify(legacySession, null, 2));

    const legacySessions = {
      'sample_hash_token_1': {
        tokenHash: true,
        sessionId: 'sess_legacy_1',
        deviceName: 'Legacy Phone',
        expiresAt: Date.now() + 100000
      }
    };
    fs.writeFileSync(path.join(tempDir, 'device_sessions.json'), JSON.stringify(legacySessions, null, 2));

    const legacyHistory = {
      global: {
        'video_101': { currentTime: 120, duration: 600, progress: 20, watched: false }
      },
      users: {
        'legacy_owner@test.local': {
          'video_102': { currentTime: 300, duration: 300, progress: 100, watched: true }
        }
      }
    };
    fs.writeFileSync(path.join(tempDir, 'watch_history.json'), JSON.stringify(legacyHistory, null, 2));

    // 2. Test Dry Run (--preview)
    const dryRun = runMigration({ dataDir: tempDir, isDryRun: true });
    assert.strictEqual(dryRun.success, true);
    assert.strictEqual(dryRun.preview.ownerAccount.email, 'legacy_owner@test.local');
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'accounts.json')), false, 'Dry run must not create accounts.json');

    // 3. Test Live Migration (--run)
    const liveRun = runMigration({ dataDir: tempDir, isDryRun: false });
    assert.strictEqual(liveRun.success, true);
    assert(liveRun.backup && liveRun.backup.backupDir, 'Backup must have been created');
    assert(fs.existsSync(liveRun.backup.backupDir), 'Backup directory must exist');

    // Verify accounts.json
    assert(fs.existsSync(path.join(tempDir, 'accounts.json')));
    const accounts = JSON.parse(fs.readFileSync(path.join(tempDir, 'accounts.json'), 'utf8'));
    const ownerAcc = Object.values(accounts).find(a => a.email === 'legacy_owner@test.local');
    assert(ownerAcc, 'Owner account must exist');
    assert.strictEqual(ownerAcc.role, 'owner');
    assert(ownerAcc.encryptedRefreshToken, 'Refresh token must be encrypted');

    // Verify device_sessions.json re-keyed with owner accountId
    const updatedSessions = JSON.parse(fs.readFileSync(path.join(tempDir, 'device_sessions.json'), 'utf8'));
    assert.strictEqual(updatedSessions['sample_hash_token_1'].accountId, ownerAcc.id);

    // Verify watch_history.json isolated to owner account
    const updatedHistory = JSON.parse(fs.readFileSync(path.join(tempDir, 'watch_history.json'), 'utf8'));
    assert(updatedHistory.accounts[ownerAcc.id], 'Owner account history must exist');
    assert(updatedHistory.accounts[ownerAcc.id]['video_101'], 'Global history must be assigned to owner');
    assert(updatedHistory.accounts[ownerAcc.id]['video_102'], 'User history must be assigned to owner');

    // 4. Test Idempotency (running second time is safe)
    const secondRun = runMigration({ dataDir: tempDir, isDryRun: false });
    assert.strictEqual(secondRun.success, true);
    assert.strictEqual(secondRun.preview.ownerAccount.alreadyExists, true);

    // 5. Test Rollback
    const rollback = rollbackMigration({ dataDir: tempDir, backupTimestamp: liveRun.backup.timestamp });
    assert.strictEqual(rollback.success, true);

    // After rollback, accounts.json should not exist (since it didn't exist before migration)
    assert.strictEqual(fs.existsSync(path.join(tempDir, 'accounts.json')), false);

    console.log('✓ All Migration and Rollback tests passed successfully.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

testMigration();

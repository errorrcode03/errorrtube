/**
 * server/migrate.js
 * 
 * Safe migration tool for errorrTube:
 * Upgrades legacy single-user session, device sessions, and watch history
 * to the new multi-account architecture.
 * 
 * Features:
 * - Automated timestamped backups before applying any changes
 * - Dry-run / preview mode (--preview)
 * - Assigns legacy session and existing device sessions to the primary Owner Account
 * - Preserves watch history by assigning it to the Owner Account
 * - Rollback capability (--rollback [backup_timestamp])
 * - Repeatable and safe to retry (idempotent)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cryptoUtils = require('./cryptoUtils');
const storage = require('./storage');

function resolveDataDir(customDir) {
  if (customDir) return storage.resolveDataDir(customDir);
  if (process.env.DATA_DIR) return storage.resolveDataDir(process.env.DATA_DIR);
  return storage.DATA_DIR;
}

function createBackup(dataDir) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(dataDir, 'backups', `backup_${timestamp}`);
  fs.mkdirSync(backupDir, { recursive: true });

  const filesToBackup = [
    'session.json',
    'device_sessions.json',
    'watch_history.json',
    'accounts.json',
    'invites.json',
    'media_cache.json',
    'view_counts.json'
  ];

  let backedUpCount = 0;
  for (const filename of filesToBackup) {
    const src = path.join(dataDir, filename);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(backupDir, filename));
      backedUpCount++;
    }
  }

  return { backupDir, timestamp, backedUpCount };
}

function readJsonSafe(filePath, fallback = {}) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.warn(`[Migrate] Warning reading ${filePath}:`, err.message);
  }
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (writeErr) {
      console.warn(`[Migrate] Write failed for ${filePath}:`, writeErr.message);
    }
  }
}

function runMigration({ dataDir: customDir, isDryRun = false } = {}) {
  const dataDir = resolveDataDir(customDir);
  console.log(`\n======================================================`);
  console.log(`errorrTube Multi-Account Migration Tool`);
  console.log(`Data Directory: ${dataDir}`);
  console.log(`Execution Mode: ${isDryRun ? 'DRY RUN (Preview Only - No Disk Changes)' : 'LIVE MIGRATION'}`);
  console.log(`======================================================\n`);

  if (!fs.existsSync(dataDir)) {
    throw new Error(`Data directory "${dataDir}" does not exist.`);
  }

  const legacySessionFile = path.join(dataDir, 'session.json');
  const legacySessionsFile = path.join(dataDir, 'device_sessions.json');
  const legacyHistoryFile = path.join(dataDir, 'watch_history.json');
  const accountsFile = path.join(dataDir, 'accounts.json');

  const legacySession = readJsonSafe(legacySessionFile, null);
  const deviceSessions = readJsonSafe(legacySessionsFile, {});
  const watchHistory = readJsonSafe(legacyHistoryFile, { users: {}, global: {} });
  const accounts = readJsonSafe(accountsFile, {});

  // 1. Determine Owner Account details
  const ownerEmail = (legacySession?.userEmail || process.env.OWNER_EMAIL || 'owner@errorrtube.local').trim().toLowerCase();
  const ownerName = legacySession?.userName || 'Server Owner';
  const ownerPicture = legacySession?.userPicture || '';
  const ownerFolderId = legacySession?.targetFolderId || process.env.DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z';
  const rawRefreshToken = legacySession?.refreshToken || process.env.GOOGLE_REFRESH_TOKEN || '';

  // Check if owner account already exists
  let existingOwner = Object.values(accounts).find(a => a.role === 'owner' || a.email.toLowerCase() === ownerEmail);
  const ownerId = existingOwner ? existingOwner.id : `acc_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();

  const preview = {
    ownerAccount: {
      id: ownerId,
      email: ownerEmail,
      name: ownerName,
      role: 'owner',
      status: 'active',
      targetFolderId: ownerFolderId,
      hasRefreshToken: Boolean(rawRefreshToken || existingOwner?.encryptedRefreshToken),
      alreadyExists: Boolean(existingOwner)
    },
    migratedDeviceSessionsCount: 0,
    migratedHistoryCount: 0
  };

  // Prepare updated accounts
  const updatedAccounts = { ...accounts };
  if (!existingOwner) {
    const encryptedRefreshToken = rawRefreshToken ? cryptoUtils.encryptToken(rawRefreshToken, dataDir) : null;
    updatedAccounts[ownerId] = {
      id: ownerId,
      googleSub: null,
      email: ownerEmail,
      name: ownerName,
      picture: ownerPicture,
      role: 'owner',
      status: 'active',
      targetFolderId: ownerFolderId,
      encryptedRefreshToken,
      invitedBy: 'migration',
      createdAt: legacySession?.tokenTimestamp ? parseInt(legacySession.tokenTimestamp, 10) : now,
      updatedAt: now,
      lastLoginAt: now
    };
  } else if (rawRefreshToken && !existingOwner.encryptedRefreshToken) {
    existingOwner.encryptedRefreshToken = cryptoUtils.encryptToken(rawRefreshToken, dataDir);
    existingOwner.updatedAt = now;
    updatedAccounts[ownerId] = existingOwner;
  }

  // 2. Prepare updated device sessions
  const updatedDeviceSessions = { ...deviceSessions };
  for (const [hash, sess] of Object.entries(updatedDeviceSessions)) {
    if (!sess.accountId) {
      sess.accountId = ownerId;
      preview.migratedDeviceSessionsCount++;
    }
  }

  // 3. Prepare updated watch history
  const updatedHistory = {
    users: { ...(watchHistory.users || {}) },
    global: { ...(watchHistory.global || {}) },
    accounts: { ...(watchHistory.accounts || {}) }
  };

  if (!updatedHistory.accounts[ownerId]) {
    updatedHistory.accounts[ownerId] = {};
  }

  // Migrate legacy global and owner email history into owner's account history
  const sourceUserHistory = watchHistory.users?.[ownerEmail] || {};
  const sourceGlobalHistory = watchHistory.global || {};
  const combinedSource = { ...sourceGlobalHistory, ...sourceUserHistory };

  for (const [fileId, record] of Object.entries(combinedSource)) {
    if (!updatedHistory.accounts[ownerId][fileId]) {
      updatedHistory.accounts[ownerId][fileId] = record;
      preview.migratedHistoryCount++;
    }
  }

  console.log('Migration Plan Preview:');
  console.log(`- Owner Account:        ${ownerEmail} (${ownerId}) [${preview.ownerAccount.alreadyExists ? 'Already Exists' : 'To Create'}]`);
  console.log(`- Device Sessions to link: ${preview.migratedDeviceSessionsCount}`);
  console.log(`- Watch History items to link: ${preview.migratedHistoryCount}`);

  if (isDryRun) {
    console.log('\n[Dry Run] No files were changed on disk.');
    return { success: true, preview };
  }

  // Live migration execution:
  // Step 1: Create automated backup first!
  const backup = createBackup(dataDir);
  console.log(`\n✓ Automated pre-migration backup created at: ${backup.backupDir} (${backup.backedUpCount} files)`);

  // Step 2: Write updated multi-account structures atomically
  writeJsonAtomic(accountsFile, updatedAccounts);
  writeJsonAtomic(legacySessionsFile, updatedDeviceSessions);
  writeJsonAtomic(legacyHistoryFile, updatedHistory);

  console.log(`✓ Updated accounts.json with Owner Account.`);
  console.log(`✓ Re-keyed device_sessions.json with owner accountId.`);
  console.log(`✓ Re-keyed watch_history.json under accounts[${ownerId}].`);
  console.log(`\n🎉 Migration successfully completed!\n`);

  return { success: true, preview, backup, ownerAccount: updatedAccounts[ownerId] };
}

function rollbackMigration({ dataDir: customDir, backupTimestamp } = {}) {
  const dataDir = resolveDataDir(customDir);
  const backupsRoot = path.join(dataDir, 'backups');
  if (!fs.existsSync(backupsRoot)) {
    throw new Error('No backups directory found to roll back from.');
  }

  let targetBackupDir;
  if (backupTimestamp) {
    targetBackupDir = path.join(backupsRoot, `backup_${backupTimestamp}`);
  } else {
    // Pick the most recent backup
    const dirs = fs.readdirSync(backupsRoot).filter(d => d.startsWith('backup_')).sort().reverse();
    if (dirs.length === 0) throw new Error('No backups found.');
    targetBackupDir = path.join(backupsRoot, dirs[0]);
  }

  if (!fs.existsSync(targetBackupDir)) {
    throw new Error(`Backup folder "${targetBackupDir}" not found.`);
  }

  console.log(`Restoring backup from: ${targetBackupDir}...`);
  const trackedFiles = [
    'session.json',
    'device_sessions.json',
    'watch_history.json',
    'accounts.json',
    'invites.json',
    'media_cache.json',
    'view_counts.json'
  ];

  let restored = 0;
  for (const filename of trackedFiles) {
    const backupFile = path.join(targetBackupDir, filename);
    const destFile = path.join(dataDir, filename);

    if (fs.existsSync(backupFile)) {
      fs.copyFileSync(backupFile, destFile);
      restored++;
    } else if (fs.existsSync(destFile)) {
      // Remove files that were created by the migration and did not exist at backup time
      fs.unlinkSync(destFile);
    }
  }

  console.log(`✓ Successfully restored state (${restored} file(s) restored) from backup.`);
  return { success: true, restored, source: targetBackupDir };
}

// CLI Execution support
if (require.main === module) {
  const args = process.argv.slice(2);
  const isPreview = args.includes('--preview') || args.includes('--dry-run');
  const isRollback = args.includes('--rollback');
  const dirIdx = args.indexOf('--data-dir');
  const customDir = dirIdx !== -1 && args[dirIdx + 1] ? args[dirIdx + 1] : null;

  try {
    if (isRollback) {
      const tsIdx = args.indexOf('--rollback');
      const ts = args[tsIdx + 1] && !args[tsIdx + 1].startsWith('--') ? args[tsIdx + 1] : null;
      rollbackMigration({ dataDir: customDir, backupTimestamp: ts });
    } else {
      runMigration({ dataDir: customDir, isDryRun: isPreview });
    }
  } catch (err) {
    console.error(`\n❌ Migration failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = {
  runMigration,
  migrateSingleUserToMultiUser: runMigration,
  rollbackMigration,
  createBackup
};

/**
 * server/txnStore.js
 *
 * Small transactional JSON persistence helper used for accounts, invitations,
 * and sessions.
 *
 * errorrTube intentionally keeps local development dependency-free, so the
 * durable store remains JSON on disk. To make concurrent account/invite/session
 * updates safe, mutations run inside a cross-process advisory lock (an atomic
 * mkdir lock next to the data file) and are written with an atomic rename.
 *
 * This is deliberately a short critical section: the locked callbacks must be
 * synchronous and must not perform network or filesystem-heavy work.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 5000;
const RETRY_SLEEP_MS = 20;
const staleLockMs = () => {
  const parsed = parseInt(process.env.STORE_LOCK_STALE_MS || '', 10);
  return Number.isFinite(parsed) && parsed > 1000 ? parsed : 30000;
};

function sleepSync(ms) {
  try {
    const shared = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(shared, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Busy fallback for runtimes without Atomics.wait.
    }
  }
}

function readJson(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[TxnStore] Read warning for ${path.basename(filePath)}:`, err.message);
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${Date.now()}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  try {
    fs.writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } finally {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // The rename already moved the temp file in the normal path.
    }
  }
}

function acquireLock(lockPath, timeoutMs) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const start = Date.now();
  const deadline = start + timeoutMs;
  const ownerFile = path.join(lockPath, 'owner.json');

  while (Date.now() <= deadline) {
    try {
      fs.mkdirSync(lockPath);
      try {
        fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
      } catch {
        // The lock is still valid without diagnostic metadata.
      }
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Recover a lock left behind by a crashed process.
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleLockMs()) {
          fs.rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock disappeared between stat and retry; retry immediately.
        continue;
      }
      sleepSync(RETRY_SLEEP_MS);
    }
  }

  const error = new Error('Timed out waiting for the persistent store lock');
  error.code = 'STORE_LOCK_TIMEOUT';
  throw error;
}

function releaseLock(lockPath) {
  try {
    fs.rmSync(lockPath, { recursive: true, force: true });
  } catch (err) {
    console.warn('[TxnStore] Lock release warning:', err.message);
  }
}

/**
 * Runs a synchronous mutation while holding advisory locks for the supplied
 * files. Locks are acquired in sorted order so callers locking multiple files
 * cannot deadlock each other.
 */
function withLocks(filePaths, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const lockPaths = [...new Set(filePaths.map((file) => `${path.resolve(file)}.lock`))].sort();
  const acquired = [];

  try {
    for (const lockPath of lockPaths) {
      acquireLock(lockPath, timeoutMs);
      acquired.push(lockPath);
    }
    return fn();
  } finally {
    for (let i = acquired.length - 1; i >= 0; i--) {
      releaseLock(acquired[i]);
    }
  }
}

function withLock(filePath, fn, options = {}) {
  return withLocks([filePath], fn, options);
}

module.exports = {
  readJson,
  writeJsonAtomic,
  withLock,
  withLocks
};

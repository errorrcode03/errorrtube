/**
 * server/processLock.js
 * 
 * Process singleton and coordination manager for errorrTube server & Telegram poller.
 * Ensures that concurrent launches of start.bat and start-cloudflare.bat cooperate
 * without spawning conflicting server processes or competing Telegram polling loops.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const storage = require('./storage');

const SERVER_LOCK_FILE = path.join(storage.DATA_DIR, 'server.lock');
const POLLER_LOCK_FILE = path.join(storage.DATA_DIR, 'telegram_poller.lock');
const TUNNEL_LOCK_FILE = path.join(storage.DATA_DIR, 'cloudflare_tunnel.lock');

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number' || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // Process exists but is owned by another user/elevated
  }
}

function probeHealth(port = 5000, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get({
      hostname: '127.0.0.1',
      port,
      path: '/api/health',
      timeout: timeoutMs
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve(parsed.app === 'errorrTube' ? parsed : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

let pollerLockHeldLocally = false;

const processLock = {
  SERVER_LOCK_FILE,
  POLLER_LOCK_FILE,
  TUNNEL_LOCK_FILE,

  isPidAlive,
  probeHealth,

  /**
   * Attempts to acquire the server lock for this process.
   * If another process is already healthy on this port, returns acquired: false with existing info.
   */
  async acquireServerLock(port = 5000) {
    let existing = null;
    try {
      if (fs.existsSync(SERVER_LOCK_FILE)) {
        existing = JSON.parse(fs.readFileSync(SERVER_LOCK_FILE, 'utf8'));
      }
    } catch {}

    if (existing && existing.pid && existing.pid !== process.pid) {
      if (isPidAlive(existing.pid)) {
        // Process is alive; verify if it is responding to health
        const health = await probeHealth(port, 1500);
        if (health) {
          return {
            acquired: false,
            existingPid: existing.pid,
            running: true,
            health
          };
        }
      }
      // Process is dead or unresponsive stale lock; reclaim
      try { fs.unlinkSync(SERVER_LOCK_FILE); } catch {}
    }

    // Write current lock
    const lockData = {
      pid: process.pid,
      port,
      startedAt: Date.now()
    };

    try {
      fs.writeFileSync(SERVER_LOCK_FILE, JSON.stringify(lockData, null, 2), 'utf8');
    } catch (err) {
      console.warn('[ProcessLock] Could not write server lock:', err.message);
    }

    const cleanup = () => {
      try {
        if (fs.existsSync(SERVER_LOCK_FILE)) {
          const current = JSON.parse(fs.readFileSync(SERVER_LOCK_FILE, 'utf8'));
          if (current.pid === process.pid) {
            fs.unlinkSync(SERVER_LOCK_FILE);
          }
        }
      } catch {}
    };

    process.on('exit', cleanup);
    process.on('SIGINT', cleanup);
    process.on('SIGTERM', cleanup);

    return { acquired: true, pid: process.pid };
  },

  releaseServerLock() {
    try {
      if (fs.existsSync(SERVER_LOCK_FILE)) {
        const current = JSON.parse(fs.readFileSync(SERVER_LOCK_FILE, 'utf8'));
        if (current.pid === process.pid) {
          fs.unlinkSync(SERVER_LOCK_FILE);
        }
      }
    } catch {}
  },

  /**
   * Attempts to acquire exclusive polling lock for the Telegram bot.
   */
  acquirePollerLock() {
    if (pollerLockHeldLocally) {
      return {
        acquired: false,
        existingPid: process.pid,
        reason: 'already_held_in_process'
      };
    }

    let existing = null;
    try {
      if (fs.existsSync(POLLER_LOCK_FILE)) {
        existing = JSON.parse(fs.readFileSync(POLLER_LOCK_FILE, 'utf8'));
      }
    } catch {}

    if (existing && existing.pid && existing.pid !== process.pid) {
      if (isPidAlive(existing.pid)) {
        return {
          acquired: false,
          existingPid: existing.pid,
          startedAt: existing.startedAt
        };
      }
      try { fs.unlinkSync(POLLER_LOCK_FILE); } catch {}
    }

    try {
      fs.writeFileSync(POLLER_LOCK_FILE, JSON.stringify({
        pid: process.pid,
        startedAt: Date.now()
      }, null, 2), 'utf8');
      pollerLockHeldLocally = true;
    } catch (err) {
      console.warn('[ProcessLock] Could not write poller lock:', err.message);
      return { acquired: false, reason: 'write_failed', error: err.message };
    }

    const cleanup = () => {
      try {
        if (pollerLockHeldLocally && fs.existsSync(POLLER_LOCK_FILE)) {
          const current = JSON.parse(fs.readFileSync(POLLER_LOCK_FILE, 'utf8'));
          if (current.pid === process.pid) {
            fs.unlinkSync(POLLER_LOCK_FILE);
          }
        }
      } catch {}
    };

    process.once('exit', cleanup);
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);

    return { acquired: true, pid: process.pid };
  },

  releasePollerLock() {
    pollerLockHeldLocally = false;
    try {
      if (fs.existsSync(POLLER_LOCK_FILE)) {
        const current = JSON.parse(fs.readFileSync(POLLER_LOCK_FILE, 'utf8'));
        if (current.pid === process.pid) {
          fs.unlinkSync(POLLER_LOCK_FILE);
        }
      }
    } catch {}
  },

  /**
   * Attempts to acquire exclusive lock for the Cloudflare tunnel launcher.
   */
  acquireTunnelLock() {
    let existing = null;
    try {
      if (fs.existsSync(TUNNEL_LOCK_FILE)) {
        existing = JSON.parse(fs.readFileSync(TUNNEL_LOCK_FILE, 'utf8'));
      }
    } catch {}

    if (existing && existing.pid && existing.pid !== process.pid) {
      if (isPidAlive(existing.pid)) {
        return {
          acquired: false,
          existingPid: existing.pid,
          startedAt: existing.startedAt
        };
      }
      try { fs.unlinkSync(TUNNEL_LOCK_FILE); } catch {}
    }

    try {
      fs.writeFileSync(TUNNEL_LOCK_FILE, JSON.stringify({
        pid: process.pid,
        startedAt: Date.now()
      }, null, 2), 'utf8');
    } catch {}

    return { acquired: true, pid: process.pid };
  },

  releaseTunnelLock() {
    try {
      if (fs.existsSync(TUNNEL_LOCK_FILE)) {
        const current = JSON.parse(fs.readFileSync(TUNNEL_LOCK_FILE, 'utf8'));
        if (current.pid === process.pid) {
          fs.unlinkSync(TUNNEL_LOCK_FILE);
        }
      }
    } catch {}
  }
};

module.exports = processLock;

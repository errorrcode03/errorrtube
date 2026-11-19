/**
 * errorrTube Persistent Storage Adapter
 * 
 * Provides safe, atomic persistence for durable runtime data (sessions, watch history)
 * and ephemeral caches (media probe cache).
 * 
 * Configurable via DATA_DIR environment variable.
 */

const fs = require('fs');
const path = require('path');

/**
 * Resolve DATA_DIR consistently. Relative values are anchored to the server
 * directory, not process.cwd(), so `node server/index.js` from the repo root
 * and `npm start` from server/ use the same durable data directory.
 */
function resolveDataDir(value) {
  return path.resolve(__dirname, value || 'data');
}

const DATA_DIR = resolveDataDir(process.env.DATA_DIR);

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn(`[Storage] Could not create DATA_DIR "${DATA_DIR}", falling back to __dirname:`, err.message);
  }
}

const resolvedDataDir = fs.existsSync(DATA_DIR) ? DATA_DIR : __dirname;

const SESSION_FILE = path.join(resolvedDataDir, 'session.json');
const HISTORY_FILE = path.join(resolvedDataDir, 'watch_history.json');
const MEDIA_CACHE_FILE = path.join(resolvedDataDir, 'media_cache.json');
const DEVICE_SESSIONS_FILE = path.join(resolvedDataDir, 'device_sessions.json');
const FOLDER_ARTWORK_FILE = path.join(resolvedDataDir, 'folder_artwork.json');
const SUBSCRIBERS_FILE = path.join(resolvedDataDir, 'telegram_subscribers.json');
const ACCOUNTS_FILE = path.join(resolvedDataDir, 'accounts.json');
const INVITES_FILE = path.join(resolvedDataDir, 'invites.json');
const VIEW_COUNTS_FILE = path.join(resolvedDataDir, 'view_counts.json');

// Legacy migration check: if files exist in server root but not in data directory, migrate them
function migrateLegacyFiles() {
  if (resolvedDataDir === __dirname) return;

  const legacySession = path.join(__dirname, 'session.json');
  const legacyHistory = path.join(__dirname, 'watch_history.json');
  const legacyMediaCache = path.join(__dirname, 'media_cache.json');
  const legacyViewCounts = path.join(__dirname, 'view_counts.json');

  if (fs.existsSync(legacySession) && !fs.existsSync(SESSION_FILE)) {
    try { fs.copyFileSync(legacySession, SESSION_FILE); } catch {}
  }
  if (fs.existsSync(legacyHistory) && !fs.existsSync(HISTORY_FILE)) {
    try { fs.copyFileSync(legacyHistory, HISTORY_FILE); } catch {}
  }
  if (fs.existsSync(legacyMediaCache) && !fs.existsSync(MEDIA_CACHE_FILE)) {
    try { fs.copyFileSync(legacyMediaCache, MEDIA_CACHE_FILE); } catch {}
  }
  if (fs.existsSync(legacyViewCounts) && !fs.existsSync(VIEW_COUNTS_FILE)) {
    try { fs.copyFileSync(legacyViewCounts, VIEW_COUNTS_FILE); } catch {}
  }
}

migrateLegacyFiles();

/**
 * Safely writes data atomically using a temporary file and rename.
 */
function atomicWriteJson(filePath, data) {
  const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    // If rename fails (e.g. cross-device link or windows lock), try direct write
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (writeErr) {
      console.warn(`[Storage] Failed to write file ${filePath}:`, writeErr.message);
    }
  }
}

module.exports = {
  DATA_DIR: resolvedDataDir,
  dataDir: resolvedDataDir,
  resolveDataDir,
  
  // Session Storage (Durable)
  loadSession() {
    try {
      if (fs.existsSync(SESSION_FILE)) {
        return JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[Storage] Session file read warning:', err.message);
    }
    return null;
  },

  saveSession(sessionData) {
    atomicWriteJson(SESSION_FILE, sessionData);
  },

  // Watch History Storage (Durable)
  loadWatchHistory() {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const data = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
        return {
          accounts: data.accounts || {},
          users: data.users || {},
          global: data.global || {}
        };
      }
    } catch (err) {
      console.warn('[Storage] Watch history file read warning:', err.message);
    }
    return { accounts: {}, users: {}, global: {} };
  },

  saveWatchHistory(historyData) {
    atomicWriteJson(HISTORY_FILE, historyData);
  },

  // Media Cache Storage (Ephemeral probe cache - can be rebuilt on-the-fly)
  loadMediaCache() {
    try {
      if (fs.existsSync(MEDIA_CACHE_FILE)) {
        return JSON.parse(fs.readFileSync(MEDIA_CACHE_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[Storage] Media cache read warning:', err.message);
    }
    return {};
  },

  saveMediaCache(cacheData) {
    atomicWriteJson(MEDIA_CACHE_FILE, cacheData);
  },

  // Paired Device Sessions Storage (Durable)
  loadDeviceSessions() {
    try {
      if (fs.existsSync(DEVICE_SESSIONS_FILE)) {
        return JSON.parse(fs.readFileSync(DEVICE_SESSIONS_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[Storage] Device sessions file read warning:', err.message);
    }
    return {};
  },

  saveDeviceSessions(sessionsData) {
    atomicWriteJson(DEVICE_SESSIONS_FILE, sessionsData);
  },

  // Dynamic Folder Artwork Cache (Durable)
  loadFolderArtwork() {
    try {
      if (fs.existsSync(FOLDER_ARTWORK_FILE)) {
        return JSON.parse(fs.readFileSync(FOLDER_ARTWORK_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[Storage] Folder artwork read warning:', err.message);
    }
    return {};
  },

  saveFolderArtwork(artworkData) {
    atomicWriteJson(FOLDER_ARTWORK_FILE, artworkData);
  },

  // Telegram Subscribers Storage (Durable)
  loadTelegramSubscribers() {
    try {
      if (fs.existsSync(SUBSCRIBERS_FILE)) {
        return JSON.parse(fs.readFileSync(SUBSCRIBERS_FILE, 'utf8'));
      }
    } catch (err) {
      console.warn('[Storage] Telegram subscribers file read warning:', err.message);
    }
    return {};
  },

  saveTelegramSubscribers(subscribersData) {
    atomicWriteJson(SUBSCRIBERS_FILE, subscribersData);
  },

  // View Counts Storage (Durable)
  VIEW_COUNTS_FILE,
  loadViewCounts() {
    try {
      if (fs.existsSync(VIEW_COUNTS_FILE)) {
        const data = JSON.parse(fs.readFileSync(VIEW_COUNTS_FILE, 'utf8'));
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          return data;
        }
      }
    } catch (err) {
      console.warn('[Storage] View counts file read warning:', err.message);
    }
    return {};
  },

  saveViewCounts(countsData) {
    atomicWriteJson(VIEW_COUNTS_FILE, countsData);
  }
};

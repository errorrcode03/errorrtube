/**
 * client/src/utils/storage.js
 * 
 * Safe local storage wrapper with memory fallback, JSON schema validation,
 * quota handling, and clean error recovery.
 * 
 * Prevents SecurityError, quota exceeded, or malformed data from crashing
 * the React application tree.
 */

class MemoryStorage {
  constructor() {
    this._data = new Map();
  }
  getItem(key) {
    return this._data.has(key) ? this._data.get(key) : null;
  }
  setItem(key, value) {
    this._data.set(String(key), String(value));
  }
  removeItem(key) {
    this._data.delete(String(key));
  }
  clear() {
    this._data.clear();
  }
  key(index) {
    return Array.from(this._data.keys())[index] || null;
  }
  get length() {
    return this._data.size;
  }
}

const memoryStore = new MemoryStorage();

function isLocalStorageAvailable() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    const testKey = '__errorrtube_storage_test__';
    window.localStorage.setItem(testKey, '1');
    window.localStorage.removeItem(testKey);
    return true;
  } catch {
    return false;
  }
}

const hasNativeStorage = isLocalStorageAvailable();

export const safeStorage = {
  isAvailable: hasNativeStorage,

  getItem(key, defaultValue = null) {
    try {
      if (hasNativeStorage) {
        const val = window.localStorage.getItem(key);
        return val !== null ? val : defaultValue;
      }
      const memVal = memoryStore.getItem(key);
      return memVal !== null ? memVal : defaultValue;
    } catch {
      return memoryStore.getItem(key) ?? defaultValue;
    }
  },

  setItem(key, value) {
    const stringVal = String(value);
    memoryStore.setItem(key, stringVal);
    if (!hasNativeStorage) return;
    try {
      window.localStorage.setItem(key, stringVal);
    } catch (err) {
      console.warn(`[Storage] Failed to setItem for key "${key}":`, err.message);
    }
  },

  removeItem(key) {
    memoryStore.removeItem(key);
    if (!hasNativeStorage) return;
    try {
      window.localStorage.removeItem(key);
    } catch (err) {
      console.warn(`[Storage] Failed to removeItem for key "${key}":`, err.message);
    }
  },

  getJSON(key, defaultValue = null, validator = null) {
    const raw = this.getItem(key, null);
    if (raw === null || raw === undefined || raw === '') return defaultValue;
    try {
      const parsed = JSON.parse(raw);
      if (typeof validator === 'function') {
        if (!validator(parsed)) {
          console.warn(`[Storage] Value for key "${key}" failed schema validation; using default.`);
          return defaultValue;
        }
      }
      return parsed !== null && parsed !== undefined ? parsed : defaultValue;
    } catch (err) {
      console.warn(`[Storage] JSON parse error for key "${key}":`, err.message);
      return defaultValue;
    }
  },

  setJSON(key, value) {
    try {
      const serialized = JSON.stringify(value);
      this.setItem(key, serialized);
    } catch (err) {
      console.warn(`[Storage] JSON stringify error for key "${key}":`, err.message);
    }
  },

  /**
   * Resets all app storage keys while keeping memory store consistent.
   * Cleans up both known keys and dynamically-prefixed cache keys.
   */
  clearAllAppData() {
    const knownKeys = [
      'drivestream_history',
      'drivestream_favorites',
      'drivestream_user',
      'drivestream_mode',
      'drivestream_folder_id',
      'drivestream_token',
      'drivestream_token_time',
      'drivestream_client_id',
      'drivestream_api_key',
      'errorrtube_autoplay',
      'errorrtube_sort',
      'errorrtube.playbackQuality',
      'errorrtube_admin_token',
      'drivestream_pwa_dismissed',
      'errorrtube_storage_version'
    ];

    knownKeys.forEach(k => this.removeItem(k));

    if (hasNativeStorage) {
      try {
        const keysToRemove = [];
        for (let i = 0; i < window.localStorage.length; i++) {
          const k = window.localStorage.key(i);
          // Both the underscore namespace (errorrtube_*) and the dotted one the
          // player uses (errorrtube.playbackQuality[:accountId]) are app data.
          if (k && (k.startsWith('errorrtube_') || k.startsWith('errorrtube.') || k.startsWith('drivestream_'))) {
            keysToRemove.push(k);
          }
        }
        keysToRemove.forEach(k => window.localStorage.removeItem(k));
      } catch (err) {
        console.warn('[Storage] Error during clearAllAppData:', err.message);
      }
    }
    memoryStore.clear();
  },

  /**
   * Runs schema migration on startup.
   * Validates existing entries and repairs malformed data without losing valid records.
   */
  migrateStorage() {
    try {
      // 1. Favorites must be an array
      const favs = this.getJSON('drivestream_favorites', null);
      if (favs !== null && !Array.isArray(favs)) {
        console.warn('[Storage Migration] Repairing non-array favorites to empty array.');
        this.setJSON('drivestream_favorites', []);
      }

      // 2. User must be a plain object with email or name, or null
      const user = this.getJSON('drivestream_user', null);
      if (user !== null && (typeof user !== 'object' || Array.isArray(user))) {
        console.warn('[Storage Migration] Repairing malformed user entry.');
        this.removeItem('drivestream_user');
      }

      // 3. Watch history must be a plain object
      const history = this.getJSON('drivestream_history', null);
      if (history !== null && (typeof history !== 'object' || Array.isArray(history))) {
        console.warn('[Storage Migration] Repairing malformed watch history entry.');
        this.setJSON('drivestream_history', {});
      }

      // 4. Sort must be one of the allowed library sort options. Shared with
      // utils/librarySort.js (LIBRARY_SORT_OPTIONS); string literals are used
      // because this module must stay dependency-free.
      const sort = this.getItem('errorrtube_sort', null);
      if (sort && !['date-desc', 'date-asc', 'name-asc', 'name-desc', 'unwatched-asc', 'unwatched-desc'].includes(sort)) {
        this.setItem('errorrtube_sort', 'date-desc');
      }

      // 4b. The unwatched orders were released with the Configuration page;
      // a persisted legacy 'date-*' value is still valid, only genuinely
      // unknown values are repaired above.

      // 5. Mark storage version
      this.setItem('errorrtube_storage_version', '2');
    } catch (err) {
      console.warn('[Storage Migration] Error during migration:', err.message);
    }
  }
};

// Run migration immediately on module load
safeStorage.migrateStorage();

export default safeStorage;

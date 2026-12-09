/**
 * server/thumbnail/thumbnailStore.js
 *
 * Durable metadata for generated thumbnails and the observed video catalog.
 *
 * Both files live in DATA_DIR and use server/txnStore.js for cross-process
 * advisory locking plus atomic writes. The stable video ID is always the key;
 * titles are descriptive metadata only and may repeat.
 */

const path = require('path');
const fs = require('fs');
const txnStore = require('../txnStore');

const STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSING: 'processing',
  READY: 'ready',
  FAILED: 'failed'
});

const VALID_ID = /^[A-Za-z0-9_-]{1,256}$/;

function isValidVideoId(videoId) {
  return typeof videoId === 'string' && VALID_ID.test(videoId);
}

function trimText(value, max = 1000) {
  return String(value || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function normalizeVideoRecord(video = {}, fallback = {}) {
  const id = String(video.id || video.videoId || fallback.id || '').trim();
  if (!isValidVideoId(id)) return null;
  return {
    id,
    name: trimText(video.name || video.title || fallback.name || '', 500),
    description: trimText(video.description || video.summary || fallback.description || '', 1000),
    category: trimText(video.category || video.collection || fallback.category || '', 200),
    mimeType: trimText(video.mimeType || fallback.mimeType || '', 120),
    size: Number(video.size) > 0 ? Number(video.size) : null,
    createdTime: trimText(video.createdTime || fallback.createdTime || '', 80),
    modifiedTime: trimText(video.modifiedTime || fallback.modifiedTime || '', 80),
    durationMillis: Number(video.videoMediaMetadata?.durationMillis || video.durationMillis || fallback.durationMillis) || null,
    width: Number(video.videoMediaMetadata?.width || video.width || fallback.width) || null,
    height: Number(video.videoMediaMetadata?.height || video.height || fallback.height) || null
  };
}

class ThumbnailStore {
  constructor({ dataDir, logger = console, clock = () => Date.now(), catalogDebounceMs = 750 } = {}) {
    if (!dataDir) throw new Error('dataDir is required for the thumbnail store');
    this.dataDir = dataDir;
    this.logger = logger;
    this.clock = clock;
    this.metadataPath = path.join(dataDir, 'video_thumbnails.json');
    this.catalogPath = path.join(dataDir, 'video_catalog.json');
    this.catalogDebounceMs = catalogDebounceMs;

    const loadedRecords = txnStore.readJson(this.metadataPath, {});
    this.records = loadedRecords && typeof loadedRecords === 'object' && !Array.isArray(loadedRecords)
      ? loadedRecords
      : {};

    const loadedCatalog = txnStore.readJson(this.catalogPath, {});
    this.catalog = loadedCatalog && typeof loadedCatalog === 'object' && !Array.isArray(loadedCatalog)
      ? loadedCatalog
      : {};

    this.metadataMtime = this.readMtime(this.metadataPath);
    this.lastRefreshCheck = 0;
    this.refreshIntervalMs = 1000;

    this.catalogTimer = null;
    this.catalogDirty = false;
  }

  readMtime(filePath) {
    try {
      return fs.statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  /**
   * Pick up records written by another process (for example the backfill CLI)
   * without re-reading the metadata file on every video-card describe call.
   */
  refreshIfStale() {
    const now = this.clock();
    if (now - this.lastRefreshCheck < this.refreshIntervalMs) return;
    this.lastRefreshCheck = now;
    const mtime = this.readMtime(this.metadataPath);
    if (!mtime || mtime === this.metadataMtime) return;
    const loaded = txnStore.readJson(this.metadataPath, {});
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
      this.records = loaded;
      this.metadataMtime = mtime;
    }
  }

  getThumbnail(videoId) {
    if (!isValidVideoId(videoId)) return null;
    this.refreshIfStale();
    const record = this.records[videoId];
    return record && typeof record === 'object' ? { ...record } : null;
  }

  getVideo(videoId) {
    if (!isValidVideoId(videoId)) return null;
    const video = this.catalog[videoId];
    return video && typeof video === 'object' ? { ...video } : null;
  }

  getCatalog() {
    this.refreshIfStale();
    return Object.values(this.catalog)
      .filter((video) => video && isValidVideoId(video.id))
      .map((video) => ({ ...video }));
  }

  isReady(videoId, storage) {
    const record = this.getThumbnail(videoId);
    if (!record || record.status !== STATUS.READY || !record.file) return false;
    return storage ? storage.exists(record.file) : true;
  }

  /**
   * Mutate one metadata record under the cross-process lock. The mutator must
   * be synchronous and must not perform network or heavy filesystem work.
   */
  updateRecord(videoId, mutator) {
    if (!isValidVideoId(videoId)) return null;
    return txnStore.withLock(this.metadataPath, () => {
      const current = txnStore.readJson(this.metadataPath, {});
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw new Error('Thumbnail metadata store is not an object');
      }
      const previous = current[videoId] && typeof current[videoId] === 'object' ? current[videoId] : {};
      const next = mutator({ ...previous }, this.clock()) || previous;
      current[videoId] = next;
      txnStore.writeJsonAtomic(this.metadataPath, current);
      this.records = current;
      this.metadataMtime = this.readMtime(this.metadataPath);
      return { ...next };
    });
  }

  markPending(videoId, video, extra = {}) {
    return this.updateRecord(videoId, (record, now) => ({
      ...record,
      videoId,
      title: trimText(video?.name || video?.title || record.title || '', 500),
      description: trimText(video?.description || record.description || '', 1000),
      category: trimText(video?.category || record.category || '', 200),
      status: STATUS.PENDING,
      reason: extra.reason || record.reason || 'queued',
      lastQueuedAt: now,
      updatedAt: now,
      createdAt: record.createdAt || now,
      attempts: Number(record.attempts) || 0
    }));
  }

  markProcessing(videoId, video, attempt, extra = {}) {
    return this.updateRecord(videoId, (record, now) => ({
      ...record,
      videoId,
      title: trimText(video?.name || video?.title || record.title || '', 500),
      description: trimText(video?.description || record.description || '', 1000),
      category: trimText(video?.category || record.category || '', 200),
      status: STATUS.PROCESSING,
      attempts: attempt,
      reason: extra.reason || record.reason || 'queued',
      lastAttemptAt: now,
      updatedAt: now,
      createdAt: record.createdAt || now,
      lastError: null,
      lastErrorCode: null
    }));
  }

  recordFailure(videoId, { error, attempts, nextRetryAt } = {}) {
    return this.updateRecord(videoId, (record, now) => {
      const failureCount = (Number(record.failureCount) || 0) + 1;
      return {
        ...record,
        status: STATUS.FAILED,
        attempts: Number(attempts) || Number(record.attempts) || 0,
        failureCount,
        nextRetryAt: nextRetryAt || null,
        lastError: trimText(error?.message || error || 'Thumbnail generation failed', 500),
        lastErrorCode: trimText(error?.code || 'THUMBNAIL_FAILED', 80),
        updatedAt: now
      };
    });
  }

  recordSuccess(videoId, { file, width, height, format, contentType, bytes, provider, model } = {}) {
    return this.updateRecord(videoId, (record, now) => ({
      ...record,
      status: STATUS.READY,
      file,
      width,
      height,
      format: format || 'webp',
      contentType: contentType || 'image/webp',
      bytes: Number(bytes) || null,
      provider: trimText(provider, 80),
      model: trimText(model, 120),
      attempts: 0,
      failureCount: 0,
      nextRetryAt: null,
      lastError: null,
      lastErrorCode: null,
      generatedAt: now,
      updatedAt: now,
      createdAt: record.createdAt || now
    }));
  }

  /**
   * Record newly observed library videos. Writes are debounced because listings
   * can contain hundreds of entries; the catalog is rebuildable from Drive.
   */
  upsertCatalog(videos = []) {
    let changed = false;
    const now = this.clock();
    for (const video of videos) {
      const normalized = normalizeVideoRecord(video);
      if (!normalized) continue;
      const previous = this.catalog[normalized.id];
      const comparable = ['name', 'description', 'category', 'mimeType', 'size', 'createdTime', 'modifiedTime', 'durationMillis', 'width', 'height'];
      const isDifferent = !previous || comparable.some((key) => String(previous[key] ?? '') !== String(normalized[key] ?? ''));
      if (!isDifferent) continue;
      this.catalog[normalized.id] = {
        ...previous,
        ...normalized,
        firstSeenAt: previous?.firstSeenAt || now,
        lastSeenAt: now
      };
      changed = true;
    }
    if (changed) this.scheduleCatalogFlush();
    return changed;
  }

  scheduleCatalogFlush() {
    this.catalogDirty = true;
    if (this.catalogTimer) return;
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = null;
      this.flushCatalog();
    }, this.catalogDebounceMs);
    if (typeof this.catalogTimer.unref === 'function') this.catalogTimer.unref();
  }

  flushCatalog() {
    if (!this.catalogDirty) return;
    try {
      txnStore.withLock(this.catalogPath, () => {
        txnStore.writeJsonAtomic(this.catalogPath, this.catalog);
      });
      this.catalogDirty = false;
    } catch (err) {
      this.logger?.warn?.(`[Thumbnails] Could not persist video catalog: ${err.message}`);
    }
  }

  stats() {
    const counts = { pending: 0, processing: 0, ready: 0, failed: 0, unknown: 0 };
    for (const record of Object.values(this.records)) {
      const status = record?.status;
      if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status] += 1;
      else counts.unknown += 1;
    }
    return {
      catalogSize: Object.keys(this.catalog).length,
      thumbnails: counts
    };
  }
}

module.exports = {
  STATUS,
  ThumbnailStore,
  isValidVideoId,
  normalizeVideoRecord
};

/**
 * server/thumbnail/service.js
 *
 * Orchestrates the thumbnail pipeline with clear separation:
 *   prompt.js        builds the creative prompt
 *   providers.js     calls the configured image provider
 *   imageStorage.js  validates, normalizes, and stores the final WebP
 *   thumbnailStore   persists job state and the observed video catalog
 *
 * The queue is in-process and intentionally non-blocking for API requests.
 * Successful output is idempotent: every video has one stable filename, so a
 * retry overwrites that file instead of creating a duplicate or orphan.
 */

const path = require('path');
const { buildPromptParts } = require('./prompt');
const { createImageProviderFromEnv } = require('./providers');
const { ThumbnailFileStorage } = require('./imageStorage');
const { ThumbnailStore, STATUS, isValidVideoId, normalizeVideoRecord } = require('./thumbnailStore');

const NON_RETRYABLE_CODES = new Set([
  'INVALID_IMAGE_TYPE',
  'INVALID_IMAGE_DATA',
  'INVALID_IMAGE_SIZE',
  'INVALID_IMAGE_DIMENSIONS',
  'INVALID_IMAGE_ASPECT',
  'INVALID_CONTENT_TYPE',
  'INVALID_OUTPUT',
  'INVALID_OUTPUT_FORMAT',
  'INVALID_OUTPUT_DIMENSIONS',
  'INVALID_PROMPT',
  'INVALID_PROVIDER_RESPONSE',
  'PROVIDER_NOT_CONFIGURED',
  'PROVIDER_REJECTED',
  'INVALID_VIDEO_ID'
]);

const TRANSIENT_STORAGE_CODES = new Set(['EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ETIMEDOUT', 'ECONNRESET']);

function clampInt(value, fallback, min, max) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function resolveThumbnailConfig(env = process.env) {
  return {
    enabled: !/^(0|false|no|off|disabled)$/i.test(String(env.THUMBNAIL_GENERATION_ENABLED || 'true').trim()),
    concurrency: clampInt(env.THUMBNAIL_CONCURRENCY, 1, 1, 4),
    maxAttempts: clampInt(env.THUMBNAIL_MAX_ATTEMPTS, 3, 1, 6),
    retryBaseMs: clampInt(env.THUMBNAIL_RETRY_BASE_MS, 2000, 0, 60000),
    retryMaxMs: clampInt(env.THUMBNAIL_RETRY_MAX_MS, 30000, 0, 300000),
    failureCooldownMs: clampInt(env.THUMBNAIL_FAILURE_COOLDOWN_MS, 15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
    maxFailureCooldownMs: clampInt(env.THUMBNAIL_MAX_FAILURE_COOLDOWN_MS, 24 * 60 * 60 * 1000, 1000, 7 * 24 * 60 * 60 * 1000),
    maxQueue: clampInt(env.THUMBNAIL_MAX_QUEUE, 2000, 1, 10000),
    processingStaleMs: clampInt(env.THUMBNAIL_PROCESSING_STALE_MS, 10 * 60 * 1000, 10000, 24 * 60 * 60 * 1000),
    webpQuality: clampInt(env.THUMBNAIL_WEBP_QUALITY, 82, 10, 100)
  };
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err) {
  if (!err) return 'Unknown thumbnail error';
  const message = typeof err.message === 'string' ? err.message : String(err);
  return message.slice(0, 500);
}

class ThumbnailService {
  constructor({
    dataDir,
    env = process.env,
    logger = console,
    provider,
    ffmpegPath,
    ffprobePath,
    clock = () => Date.now(),
    config
  } = {}) {
    this.config = { ...resolveThumbnailConfig(env), ...(config || {}) };
    this.logger = logger;
    this.clock = clock;
    this.provider = provider === undefined ? createImageProviderFromEnv(env, { logger }) : provider;
    this.store = new ThumbnailStore({ dataDir, logger, clock });
    this.storage = new ThumbnailFileStorage({
      dataDir,
      ffmpegPath,
      ffprobePath,
      quality: this.config.webpQuality,
      logger
    });

    this.queue = [];
    this.queuedIds = new Set();
    this.processingIds = new Set();
    this.active = 0;
    this.idleWaiters = [];
    this.stopped = false;
    this.warnedDisabled = false;
    this.lastErrorSummary = null;

    if (!this.provider && this.config.enabled) {
      this.logger?.info?.('[Thumbnails] No image provider configured; AI thumbnails will use the existing Drive/placeholder fallback.');
    }
  }

  get enabled() {
    return Boolean(this.config.enabled && this.provider);
  }

  get providerInfo() {
    return {
      configured: Boolean(this.provider),
      name: this.provider?.name || null,
      model: this.provider?.model || null
    };
  }

  getProviderStatus() {
    return {
      enabled: this.config.enabled,
      ...this.providerInfo
    };
  }

  /**
   * Public, safe metadata for the video listings. Never includes prompts,
   * provider responses, credentials, or filesystem paths.
   */
  describe(videoId) {
    if (!isValidVideoId(videoId)) return null;
    const record = this.store.getThumbnail(videoId);
    const fileAvailable = Boolean(record?.file) && this.storage.exists(record.file);

    if (fileAvailable) {
      const version = record.generatedAt || record.updatedAt || 0;
      return {
        status: STATUS.READY,
        url: `/api/drive/thumbnail/${encodeURIComponent(videoId)}?thumbnail=${encodeURIComponent(String(version))}`,
        width: record.width || 1920,
        height: record.height || 1080,
        format: record.format || 'webp',
        updatedAt: record.updatedAt || null,
        nextRetryAt: null
      };
    }

    // Queued/processing state lives in memory, so a listing does not need to
    // write a metadata record for every enqueued video before responding.
    if (this.processingIds.has(videoId)) {
      return { status: STATUS.PROCESSING, url: null, width: null, height: null, format: null, updatedAt: null, nextRetryAt: null };
    }
    if (this.queuedIds.has(videoId)) {
      return { status: STATUS.PENDING, url: null, width: null, height: null, format: null, updatedAt: null, nextRetryAt: null };
    }

    if (!record) return null;
    if (record.status === STATUS.PENDING || record.status === STATUS.PROCESSING || record.status === STATUS.FAILED) {
      return {
        status: record.status,
        url: null,
        width: null,
        height: null,
        format: null,
        updatedAt: record.updatedAt || null,
        nextRetryAt: record.nextRetryAt || null
      };
    }
    return null;
  }

  /**
   * Observe a batch of library videos. This is the automatic trigger for both
   * newly uploaded Drive videos and existing library content. The catalog is
   * updated immediately; generation is queued in the background.
   */
  observeVideos(videos = [], { category = '', reason = 'library-scan', enqueue = true } = {}) {
    const normalized = [];
    for (const video of Array.isArray(videos) ? videos : []) {
      const record = normalizeVideoRecord({ ...video, category: video?.category || category });
      if (record) normalized.push(record);
    }
    if (normalized.length > 0) this.store.upsertCatalog(normalized);

    // Listing access may be available to every account, while generation uses
    // the server owner's paid provider credentials. Keep observing member
    // listings for later owner backfills, but only enqueue when the caller is
    // authorized to spend that shared budget.
    if (!enqueue) {
      return { observed: normalized.length, queued: 0, skipped: normalized.length, reason: 'generation-not-authorized' };
    }

    if (!this.enabled) {
      if (!this.warnedDisabled && normalized.length > 0) {
        this.warnedDisabled = true;
        this.logger?.info?.('[Thumbnails] Observation recorded; automatic generation is disabled until a provider is configured.');
      }
      return { observed: normalized.length, queued: 0, skipped: normalized.length, reason: 'provider-unavailable' };
    }

    let queued = 0;
    for (const video of normalized) {
      const result = this.enqueue(video, { reason });
      if (result.queued) queued += 1;
    }
    if (queued > 0) {
      this.logger?.info?.(`[Thumbnails] Queued ${queued} thumbnail job(s) from ${reason}.`);
      this.schedulePump();
    }
    return { observed: normalized.length, queued, skipped: normalized.length - queued };
  }

  shouldEnqueue(video, { force = false } = {}) {
    if (!isValidVideoId(video?.id)) return { ok: false, reason: 'invalid-id' };
    if (!this.enabled) return { ok: false, reason: 'provider-unavailable' };
    if (this.queuedIds.has(video.id) || this.processingIds.has(video.id)) {
      return { ok: false, reason: 'in-progress' };
    }
    if (this.queue.length >= this.config.maxQueue) return { ok: false, reason: 'queue-full' };

    const record = this.store.getThumbnail(video.id);
    if (!force && record?.status === STATUS.READY && this.store.isReady(video.id, this.storage)) {
      return { ok: false, reason: 'ready' };
    }
    if (!force && record?.status === STATUS.PROCESSING) {
      const started = Number(record.lastAttemptAt) || 0;
      if (this.clock() - started < this.config.processingStaleMs) {
        return { ok: false, reason: 'processing' };
      }
    }
    if (!force && record?.status === STATUS.FAILED && Number(record.nextRetryAt) > this.clock()) {
      return { ok: false, reason: 'cooldown' };
    }
    return { ok: true };
  }

  enqueue(video, { force = false, reason = 'auto' } = {}) {
    const normalized = normalizeVideoRecord(video);
    if (!normalized) return { queued: false, reason: 'invalid-id' };

    const gate = this.shouldEnqueue(normalized, { force });
    if (!gate.ok) return { queued: false, reason: gate.reason };

    // Queue state is kept in memory so a listing with hundreds of new videos
    // does not perform hundreds of synchronous metadata writes before it can
    // respond. The first durable write happens when a worker starts the job.
    this.queue.push({ video: normalized, force: Boolean(force), reason });
    this.queuedIds.add(normalized.id);
    this.schedulePump();
    return { queued: true, videoId: normalized.id };
  }

  schedulePump() {
    if (this.stopped) return;
    setImmediate(() => this.pump());
  }

  pump() {
    if (this.stopped) return;
    while (this.active < this.config.concurrency && this.queue.length > 0) {
      const job = this.queue.shift();
      this.queuedIds.delete(job.video.id);
      this.processingIds.add(job.video.id);
      this.active += 1;
      this.processJob(job)
        .catch((err) => {
          this.logger?.error?.(`[Thumbnails] Unexpected worker error: ${errorMessage(err)}`);
        })
        .finally(() => {
          this.active -= 1;
          this.processingIds.delete(job.video.id);
          if (this.queue.length > 0) this.schedulePump();
          else this.notifyIfIdle();
        });
    }
    this.notifyIfIdle();
  }

  notifyIfIdle() {
    if (this.queue.length > 0 || this.active > 0) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  drain() {
    if (this.queue.length === 0 && this.active === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  isRetryable(err) {
    if (!err) return false;
    if (err.retryable === true) return true;
    if (err.retryable === false) return false;
    if (NON_RETRYABLE_CODES.has(err.code)) return false;
    if (TRANSIENT_STORAGE_CODES.has(err.code)) return true;
    // Unknown provider/network/storage failures are retried conservatively.
    return true;
  }

  retryDelay(attempt) {
    const base = this.config.retryBaseMs;
    const exponential = Math.min(this.config.retryMaxMs, base * Math.pow(2, Math.max(0, attempt - 1)));
    const jitter = exponential > 0 ? Math.floor(Math.random() * Math.min(1000, exponential * 0.25)) : 0;
    return exponential + jitter;
  }

  async processJob(job) {
    const { video } = job;
    const maxAttempts = Math.max(1, this.config.maxAttempts);
    let lastError = null;
    let attempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (this.stopped) break;
      attempts = attempt;
      try {
        this.store.markProcessing(video.id, video, attempt, { reason: job.reason });
        const parts = buildPromptParts(video);
        const generated = await this.provider.generate({ prompt: parts.prompt });
        const saved = await this.storage.normalizeAndCommit({
          buffer: generated.buffer,
          videoId: video.id,
          sourceContentType: generated.contentType,
          logger: this.logger
        });
        this.store.recordSuccess(video.id, {
          ...saved,
          provider: generated.provider || this.provider?.name,
          model: generated.model || this.provider?.model
        });
        this.lastErrorSummary = null;
        this.logger?.info?.(`[Thumbnails] Generated thumbnail for "${parts.title}" (${video.id}) via ${generated.provider || this.provider?.name || 'provider'}.`);
        return { ok: true, videoId: video.id, attempts };
      } catch (err) {
        lastError = err;
        const code = err?.code || 'THUMBNAIL_FAILED';
        this.logger?.warn?.(`[Thumbnails] Attempt ${attempt}/${maxAttempts} failed for ${video.id}: ${code} - ${errorMessage(err)}`);
        if (!this.isRetryable(err) || attempt >= maxAttempts) break;
        await sleep(this.retryDelay(attempt));
      }
    }

    try {
      const current = this.store.getThumbnail(video.id);
      const failureCount = (Number(current?.failureCount) || 0) + 1;
      const cooldown = Math.min(
        this.config.maxFailureCooldownMs,
        this.config.failureCooldownMs * Math.pow(2, Math.min(failureCount - 1, 10))
      );
      this.store.recordFailure(video.id, {
        error: lastError,
        attempts,
        nextRetryAt: this.clock() + cooldown
      });
    } catch (storeErr) {
      this.logger?.error?.(`[Thumbnails] Could not persist failure state for ${video.id}: ${storeErr.message}`);
    }

    this.lastErrorSummary = {
      videoId: video.id,
      code: lastError?.code || 'THUMBNAIL_FAILED',
      message: errorMessage(lastError),
      at: this.clock()
    };
    return { ok: false, videoId: video.id, attempts, error: this.lastErrorSummary };
  }

  /**
   * Queue missing thumbnails from the observed catalog. Resumable: a rerun
   * skips every video whose stable file is already present and valid.
   */
  backfill({ force = false, limit = 0, ids = null } = {}) {
    this.store.flushCatalog();
    if (!this.enabled) {
      return { queued: 0, skipped: 0, total: 0, reason: 'provider-unavailable', provider: this.getProviderStatus() };
    }

    let candidates;
    if (Array.isArray(ids) && ids.length > 0) {
      candidates = ids
        .filter((id) => isValidVideoId(id))
        .map((id) => this.store.getVideo(id) || { id, name: id });
    } else {
      candidates = this.store.getCatalog();
    }

    const max = Number(limit) > 0 ? Number(limit) : Infinity;
    let queued = 0;
    let skipped = 0;
    const queuedIds = [];
    for (const video of candidates) {
      if (queued >= max) break;
      if (!force && this.store.isReady(video.id, this.storage)) {
        skipped += 1;
        continue;
      }
      const result = this.enqueue(video, { force, reason: force ? 'backfill-force' : 'backfill' });
      if (result.queued) {
        queued += 1;
        queuedIds.push(video.id);
      } else {
        skipped += 1;
      }
    }
    if (queued > 0) this.schedulePump();
    return {
      queued,
      skipped,
      total: candidates.length,
      queuedIds,
      provider: this.getProviderStatus()
    };
  }

  getStatus() {
    return {
      enabled: this.config.enabled,
      provider: this.getProviderStatus(),
      queue: {
        waiting: this.queue.length,
        active: this.active,
        maxQueue: this.config.maxQueue,
        concurrency: this.config.concurrency
      },
      ...this.store.stats(),
      lastError: this.lastErrorSummary,
      storageDir: path.basename(this.storage.thumbnailsDir)
    };
  }

  /**
   * Used by the thumbnail route. Returns the absolute path only for a verified
   * stored file; the route is responsible for access control.
   */
  getServedFilePath(videoId) {
    if (!isValidVideoId(videoId)) return null;
    const record = this.store.getThumbnail(videoId);
    if (!record?.file) return null;
    const resolved = this.storage.resolveStoredFile(record.file);
    if (!resolved || !this.storage.exists(record.file)) return null;
    return { filePath: resolved, record };
  }

  shutdown() {
    this.stopped = true;
    this.queue.length = 0;
    this.queuedIds.clear();
    if (this.store.catalogTimer) {
      clearTimeout(this.store.catalogTimer);
      this.store.catalogTimer = null;
    }
    this.store.flushCatalog();
    this.notifyIfIdle();
  }
}

function createThumbnailService(options = {}) {
  return new ThumbnailService(options);
}

module.exports = {
  ThumbnailService,
  createThumbnailService,
  resolveThumbnailConfig,
  STATUS
};

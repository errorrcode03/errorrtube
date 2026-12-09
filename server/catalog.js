"use strict";

/**
 * server/catalog.js
 *
 * Structured, owner-managed video catalog persisted in DATA_DIR/catalog.json.
 *
 * The catalog stores only metadata keyed by the stable Google Drive file ID.
 * It never copies, moves, renames, or exposes video bytes and it never grants
 * library access: every read/stream still goes through the existing Drive
 * authorization path. Publication state (published / unlisted / draft) is an
 * editorial label; the only discovery boundary is the restricted multiverse
 * folder, and every other verified library video stays visible to members.
 *
 * Persistence mirrors the rest of errorrTube: JSON on disk, atomic rename,
 * and the cross-process advisory lock from txnStore for mutations. The first
 * load migrates the thumbnail service's legacy video_catalog.json (which has
 * no wrapper and no owner-editable fields) and stores a timestamped backup
 * before changing the schema.
 */

const fs = require('fs');
const path = require('path');
const txnStore = require('./txnStore');
const { suggestDisplayTitle, cleanFolderName } = require('./catalogTitle');

const CATALOG_VERSION = 1;
const CATALOG_FILENAME = 'catalog.json';
const LEGACY_CATALOG_FILENAME = 'video_catalog.json';
const STATUSES = ['published', 'unlisted', 'draft'];
const VALID_STATUS = new Set(STATUSES);

const LIMITS = {
  title: 200,
  description: 5000,
  category: 80,
  tags: 20,
  tag: 40,
  thumbnailUrl: 2048,
  entries: 100000,
  query: 120,
  pageSize: 60
};

class CatalogValidationError extends Error {
  constructor(message, field = '') {
    super(message);
    this.name = 'CatalogValidationError';
    this.field = field;
  }
}

class CatalogNotFoundError extends Error {
  constructor(fileId) {
    super(`Video ${fileId} is not in the catalog`);
    this.name = 'CatalogNotFoundError';
    this.fileId = fileId;
  }
}

function isValidFileId(fileId) {
  return typeof fileId === 'string' &&
    fileId.length > 0 &&
    fileId.length <= 256 &&
    !fileId.includes('/') &&
    !fileId.includes('\\');
}

function sanitizeText(value, maxLength) {
  if (value === null || value === undefined) return '';
  // Strip control characters while preserving newlines in descriptions.
  const text = String(value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return text.slice(0, maxLength);
}

function sanitizeSingleLine(value, maxLength) {
  return sanitizeText(value, maxLength).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
}

function normalizeTags(input) {
  const list = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(',')
      : [];
  const seen = new Set();
  const tags = [];
  for (const raw of list) {
    const tag = sanitizeSingleLine(raw, LIMITS.tag);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
    if (tags.length >= LIMITS.tags) break;
  }
  return tags;
}

function normalizeSubtitles(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Set();
  const subtitles = [];
  for (const raw of input) {
    if (!raw || !isValidFileId(raw.id) || seen.has(raw.id)) continue;
    seen.add(raw.id);
    subtitles.push({
      id: raw.id,
      name: sanitizeSingleLine(raw.name || '', 300),
      label: sanitizeSingleLine(raw.label || raw.lang || 'Subtitles', 80),
      lang: sanitizeSingleLine(raw.lang || 'en', 20),
      url: `/api/drive/subtitles/${raw.id}`
    });
    if (subtitles.length >= 50) break;
  }
  return subtitles;
}

function normalizeThumbnailOverride(value) {
  const raw = sanitizeSingleLine(value, LIMITS.thumbnailUrl);
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CatalogValidationError('Thumbnail override must be a valid http(s) URL.', 'thumbnailOverride');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new CatalogValidationError('Thumbnail override must use http or https.', 'thumbnailOverride');
  }
  return parsed.toString();
}

function toIso(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  const numeric = typeof value === 'number' ? value : NaN;
  const date = Number.isFinite(numeric) ? new Date(numeric) : new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return date.toISOString();
}

function toMillis(value, fallback = 0) {
  const number = typeof value === 'string' ? parseInt(value, 10) : Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function normalizeStatus(value, fallback = 'published') {
  return VALID_STATUS.has(value) ? value : fallback;
}

function isVideoMimeType(mimeType) {
  if (!mimeType) return true; // Drive listings occasionally omit the mime type
  return String(mimeType).toLowerCase().startsWith('video/');
}

function effectiveCategory(entry) {
  if (!entry) return '';
  return sanitizeSingleLine(entry.category || entry.suggestedCategory || '', LIMITS.category);
}

function categorySource(entry) {
  if (!entry) return 'none';
  if (entry.category) return 'owner';
  if (entry.suggestedCategory) return 'suggested';
  return 'none';
}

function buildEntryFromVideo(video, { nowIso, folderId = '', folderName = '', addedAt = null, mediaTitle = '', accessVerified = true, restricted = false }) {
  const driveName = sanitizeSingleLine(video.name || video.driveName || '', 400) || 'Untitled video';
  const cleanFolder = cleanFolderName(folderName);
  const suggestion = suggestDisplayTitle({ driveName, folderName: cleanFolder, mediaTitle });
  const durationMillis = toMillis(video.videoMediaMetadata?.durationMillis ?? video.durationMillis, 0);
  const width = toMillis(video.videoMediaMetadata?.width ?? video.width, 0);
  const height = toMillis(video.videoMediaMetadata?.height ?? video.height, 0);
  const discoveredAt = toIso(addedAt || video.createdTime, nowIso);
  return {
    fileId: video.id,
    driveName,
    mimeType: sanitizeSingleLine(video.mimeType || '', 120),
    size: toMillis(video.size, 0),
    driveCreatedTime: toIso(video.createdTime, null),
    driveModifiedTime: toIso(video.modifiedTime, null),
    title: suggestion.title,
    titleSource: 'suggested',
    titleConfidence: suggestion.confidence,
    titleNeedsReview: suggestion.needsReview,
    suggestedCategory: sanitizeSingleLine(suggestion.category || '', LIMITS.category),
    description: '',
    category: '',
    tags: [],
    thumbnailOverride: '',
    status: 'published',
    publishedAt: discoveredAt,
    addedAt: discoveredAt,
    createdAt: nowIso,
    updatedAt: nowIso,
    lastSeenAt: nowIso,
    durationMillis,
    width,
    height,
    folderId: sanitizeSingleLine(folderId, 256),
    folderName: cleanFolder,
    mediaTitle: sanitizeSingleLine(mediaTitle, 200),
    subtitles: normalizeSubtitles(video.subtitles),
    accessVerified: Boolean(accessVerified),
    restricted: Boolean(restricted)
  };
}

function serializeEntry(entry) {
  return {
    fileId: entry.fileId,
    driveName: entry.driveName,
    mimeType: entry.mimeType,
    size: entry.size,
    driveCreatedTime: entry.driveCreatedTime,
    driveModifiedTime: entry.driveModifiedTime,
    title: entry.title,
    titleSource: entry.titleSource,
    titleConfidence: entry.titleConfidence,
    titleNeedsReview: entry.titleNeedsReview,
    suggestedCategory: entry.suggestedCategory,
    description: entry.description,
    category: entry.category,
    tags: entry.tags,
    thumbnailOverride: entry.thumbnailOverride,
    status: entry.status,
    publishedAt: entry.publishedAt,
    addedAt: entry.addedAt,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    lastSeenAt: entry.lastSeenAt,
    durationMillis: entry.durationMillis,
    width: entry.width,
    height: entry.height,
    folderId: entry.folderId,
    folderName: entry.folderName,
    mediaTitle: entry.mediaTitle,
    subtitles: (entry.subtitles || []).map((subtitle) => ({ ...subtitle })),
    accessVerified: Boolean(entry.accessVerified),
    restricted: Boolean(entry.restricted)
  };
}

class CatalogService {
  constructor({
    dataDir,
    logger = console,
    now = () => Date.now(),
    saveDebounceMs = 500,
    catalogFilename = CATALOG_FILENAME,
    legacyFilename = LEGACY_CATALOG_FILENAME
  } = {}) {
    if (!dataDir) throw new Error('CatalogService requires dataDir');
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, catalogFilename);
    this.legacyPath = path.join(dataDir, legacyFilename);
    this.logger = logger;
    this.now = now;
    this.saveDebounceMs = Math.max(0, Number(saveDebounceMs) || 0);
    this.entries = new Map();
    this.updatedAt = null;
    this._dirty = false;
    this._saveTimer = null;
    this.loadInfo = { seeded: 0, migrated: false, backupPath: '', error: null };
    this._load();
  }

  _nowIso() {
    return new Date(this.now()).toISOString();
  }

  _readJsonFile(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) return null;
      return JSON.parse(raw);
    } catch (error) {
      return { __parseError: error };
    }
  }

  _backup(reason) {
    if (!fs.existsSync(this.filePath)) return '';
    const backupPath = `${this.filePath}.${reason}-backup-${Date.now()}.bak`;
    try {
      fs.copyFileSync(this.filePath, backupPath);
      return backupPath;
    } catch (error) {
      this.logger.warn('[Catalog] Could not create backup:', error.message);
      return '';
    }
  }

  _load() {
    const parsed = this._readJsonFile(this.filePath);
    if (parsed && parsed.__parseError) {
      this.loadInfo.error = parsed.__parseError.message;
      this.logger.warn('[Catalog] Existing catalog is unreadable; keeping a backup and reseeding:', parsed.__parseError.message);
      const backup = this._backup('corrupt');
      this.loadInfo.backupPath = backup;
      this.loadInfo.migrated = true;
      this._seedFromLegacy();
      this._persistNow();
      return;
    }

    if (!parsed) {
      this._seedFromLegacy();
      if (this.entries.size > 0) this._persistNow();
      return;
    }

    const version = Number(parsed.version);
    const rawVideos = parsed && typeof parsed === 'object' && parsed.videos && typeof parsed.videos === 'object'
      ? parsed.videos
      : null;

    if (!rawVideos) {
      this.logger.warn('[Catalog] Catalog file has an unexpected shape; keeping a backup and starting a fresh catalog.');
      this.loadInfo.backupPath = this._backup('shape');
      this.loadInfo.migrated = true;
      this._seedFromLegacy();
      this._persistNow();
      return;
    }

    if (version !== CATALOG_VERSION) {
      this.loadInfo.backupPath = this._backup('version');
      this.loadInfo.migrated = true;
    }

    let skipped = 0;
    for (const [fileId, raw] of Object.entries(rawVideos)) {
      if (!isValidFileId(fileId) || !raw || typeof raw !== 'object') {
        skipped += 1;
        continue;
      }
      let entry = null;
      try {
        entry = this._normalizeStoredEntry(raw, fileId);
      } catch (error) {
        entry = null;
      }
      if (!entry) {
        skipped += 1;
        continue;
      }
      this.entries.set(fileId, entry);
    }
    this.updatedAt = toIso(parsed.updatedAt, null);
    if (skipped > 0) {
      this.logger.warn(`[Catalog] Skipped ${skipped} invalid catalog record(s).`);
    }
    if (version !== CATALOG_VERSION) {
      this.logger.info(`[Catalog] Migrated catalog schema version ${version || 'legacy'} to ${CATALOG_VERSION}.`);
      this._persistNow();
    }
  }

  _normalizeStoredEntry(raw, fileId) {
    const nowIso = this._nowIso();
    const driveName = sanitizeSingleLine(raw.driveName || raw.name || '', 400);
    if (!driveName) return null;
    const title = sanitizeSingleLine(raw.title, LIMITS.title);
    const suggestion = suggestDisplayTitle({ driveName, folderName: raw.folderName, mediaTitle: raw.mediaTitle });
    const titleSource = raw.titleSource === 'owner' ? 'owner' : 'suggested';
    const finalTitle = titleSource === 'owner' && title ? title : (title || suggestion.title);
    const status = normalizeStatus(raw.status, 'published');
    const addedAt = toIso(raw.addedAt || raw.driveCreatedTime, nowIso);
    return {
      fileId,
      driveName,
      mimeType: sanitizeSingleLine(raw.mimeType || '', 120),
      size: toMillis(raw.size, 0),
      driveCreatedTime: toIso(raw.driveCreatedTime || raw.createdTime, null),
      driveModifiedTime: toIso(raw.driveModifiedTime || raw.modifiedTime, null),
      title: finalTitle || driveName,
      titleSource,
      titleConfidence: typeof raw.titleConfidence === 'number' ? raw.titleConfidence : suggestion.confidence,
      titleNeedsReview: titleSource === 'owner' ? false : Boolean(raw.titleNeedsReview ?? suggestion.needsReview),
      suggestedCategory: sanitizeSingleLine(raw.suggestedCategory || (titleSource === 'suggested' ? suggestion.category : ''), LIMITS.category),
      description: sanitizeText(raw.description, LIMITS.description),
      category: sanitizeSingleLine(raw.category, LIMITS.category),
      tags: normalizeTags(raw.tags),
      thumbnailOverride: normalizeThumbnailOverride(raw.thumbnailOverride || ''),
      status,
      publishedAt: toIso(raw.publishedAt, status === 'published' ? addedAt : null),
      addedAt,
      createdAt: toIso(raw.createdAt, nowIso),
      updatedAt: toIso(raw.updatedAt, nowIso),
      lastSeenAt: toIso(raw.lastSeenAt, null),
      durationMillis: toMillis(raw.durationMillis, 0),
      width: toMillis(raw.width, 0),
      height: toMillis(raw.height, 0),
      folderId: sanitizeSingleLine(raw.folderId, 256),
      folderName: cleanFolderName(raw.folderName) || sanitizeSingleLine(raw.folderName, 120),
      mediaTitle: sanitizeSingleLine(raw.mediaTitle, 200),
      subtitles: normalizeSubtitles(raw.subtitles),
      accessVerified: raw.accessVerified === true,
      restricted: raw.restricted === true
    };
  }

  _seedFromLegacy() {
    const legacy = this._readJsonFile(this.legacyPath);
    if (!legacy || legacy.__parseError) {
      if (legacy && legacy.__parseError) this.logger.warn('[Catalog] Legacy catalog is unreadable:', legacy.__parseError.message);
      return 0;
    }

    const records = Array.isArray(legacy)
      ? legacy
      : (Array.isArray(legacy.videos) ? legacy.videos : Object.entries(legacy).map(([id, value]) => ({ ...(value || {}), id: (value && value.id) || id })));
    const nowIso = this._nowIso();
    let seeded = 0;
    for (const record of records) {
      if (!record || !isValidFileId(record.id || record.fileId)) continue;
      const fileId = record.id || record.fileId;
      if (this.entries.has(fileId)) continue;
      if (this.entries.size >= LIMITS.entries) break;
      const discoveredAt = toIso(record.firstSeenAt, toIso(record.createdTime, nowIso));
      const entry = buildEntryFromVideo({
        id: fileId,
        name: record.name || record.driveName,
        mimeType: record.mimeType,
        size: record.size,
        createdTime: record.createdTime,
        modifiedTime: record.modifiedTime,
        videoMediaMetadata: {
          durationMillis: record.durationMillis,
          width: record.width,
          height: record.height
        }
      }, { nowIso, addedAt: discoveredAt, folderName: record.folderName || '', accessVerified: false, restricted: false });
      entry.createdAt = discoveredAt;
      entry.updatedAt = toIso(record.lastSeenAt, discoveredAt);
      entry.lastSeenAt = toIso(record.lastSeenAt, discoveredAt);
      entry.publishedAt = discoveredAt;
      entry.status = 'published';
      this.entries.set(fileId, entry);
      seeded += 1;
    }
    if (seeded > 0) {
      this.loadInfo.seeded = seeded;
      this.logger.info(`[Catalog] Seeded ${seeded} video record(s) from the legacy thumbnail catalog.`);
    }
    return seeded;
  }

  _scheduleSave() {
    this._dirty = true;
    if (this._saveTimer || this.saveDebounceMs === 0) {
      if (this.saveDebounceMs === 0) this.flush();
      return;
    }
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      try {
        this.flush();
      } catch (error) {
        this.logger.warn('[Catalog] Deferred persistence failed:', error.message);
      }
    }, this.saveDebounceMs);
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
  }

  _payload() {
    const videos = {};
    for (const [fileId, entry] of this.entries) {
      videos[fileId] = serializeEntry(entry);
    }
    return {
      version: CATALOG_VERSION,
      updatedAt: this._nowIso(),
      videos
    };
  }

  _persistNow() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    const payload = this._payload();
    txnStore.withLock(this.filePath, () => {
      txnStore.writeJsonAtomic(this.filePath, payload);
    });
    this.updatedAt = payload.updatedAt;
    this._dirty = false;
  }

  flush() {
    if (!this._dirty) return false;
    this._persistNow();
    return true;
  }

  stats() {
    let published = 0;
    let unlisted = 0;
    let draft = 0;
    let needsReview = 0;
    const categories = new Map();
    for (const entry of this.entries.values()) {
      if (entry.status === 'published') published += 1;
      else if (entry.status === 'unlisted') unlisted += 1;
      else draft += 1;
      if (entry.titleNeedsReview) needsReview += 1;
      const category = effectiveCategory(entry);
      if (category) categories.set(category, (categories.get(category) || 0) + 1);
    }
    return {
      total: this.entries.size,
      published,
      unlisted,
      draft,
      needsReview,
      categories: categories.size,
      updatedAt: this.updatedAt,
      version: CATALOG_VERSION,
      filePath: this.filePath,
      seededFromLegacy: this.loadInfo.seeded,
      migrated: this.loadInfo.migrated,
      backupPath: this.loadInfo.backupPath
    };
  }

  listFileIds() {
    return [...this.entries.keys()];
  }

  listEntries() {
    return [...this.entries.values()];
  }

  getEntry(fileId) {
    if (!isValidFileId(fileId)) return null;
    return this.entries.get(fileId) || null;
  }

  has(fileId) {
    return Boolean(this.getEntry(fileId));
  }

  toPublic(entry) {
    if (!entry) return null;
    return {
      fileId: entry.fileId,
      driveName: entry.driveName,
      title: entry.title,
      displayTitle: entry.title || entry.driveName,
      titleSource: entry.titleSource,
      titleConfidence: entry.titleConfidence,
      titleNeedsReview: entry.titleNeedsReview,
      description: entry.description,
      category: effectiveCategory(entry),
      categorySource: categorySource(entry),
      suggestedCategory: entry.suggestedCategory,
      tags: [...entry.tags],
      thumbnailOverride: entry.thumbnailOverride,
      status: entry.status,
      publishedAt: entry.publishedAt,
      addedAt: entry.addedAt,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      durationMillis: entry.durationMillis,
      width: entry.width,
      height: entry.height,
      folderId: entry.folderId,
      folderName: entry.folderName,
      driveCreatedTime: entry.driveCreatedTime,
      driveModifiedTime: entry.driveModifiedTime,
      subtitles: (entry.subtitles || []).map((subtitle) => ({ ...subtitle })),
      accessVerified: Boolean(entry.accessVerified),
      restricted: Boolean(entry.restricted)
    };
  }

  observeVideos(videos, { folderId = '', folderName = '', reason = 'listing', mediaTitleByFileId = null, accessVerified = true, restricted = false } = {}) {
    const nowIso = this._nowIso();
    const cleanFolder = cleanFolderName(folderName);
    let created = 0;
    let updated = 0;
    for (const video of Array.isArray(videos) ? videos : []) {
      if (!video || !isValidFileId(video.id) || video.isDemo) continue;
      if (!isVideoMimeType(video.mimeType)) continue;
      if (this.entries.size >= LIMITS.entries) break;
      const existing = this.entries.get(video.id);
      if (!existing) {
        const entry = buildEntryFromVideo(video, {
          nowIso,
          folderId,
          folderName: cleanFolder,
          mediaTitle: mediaTitleByFileId?.[video.id] || video.mediaTitle || '',
          accessVerified,
          restricted
        });
        this.entries.set(video.id, entry);
        created += 1;
        continue;
      }

      const previousName = existing.driveName;
      const driveName = sanitizeSingleLine(video.name || existing.driveName, 400);
      if (driveName && driveName !== existing.driveName) existing.driveName = driveName;
      if (video.mimeType) existing.mimeType = sanitizeSingleLine(video.mimeType, 120);
      if (video.size) existing.size = toMillis(video.size, existing.size);
      const durationMillis = toMillis(video.videoMediaMetadata?.durationMillis ?? video.durationMillis, 0);
      if (durationMillis > 0) existing.durationMillis = durationMillis;
      const width = toMillis(video.videoMediaMetadata?.width ?? video.width, 0);
      const height = toMillis(video.videoMediaMetadata?.height ?? video.height, 0);
      if (width > 0) existing.width = width;
      if (height > 0) existing.height = height;
      if (video.createdTime) existing.driveCreatedTime = toIso(video.createdTime, existing.driveCreatedTime);
      if (video.modifiedTime) existing.driveModifiedTime = toIso(video.modifiedTime, existing.driveModifiedTime);
      const folderChanged = Boolean(cleanFolder && cleanFolder !== existing.folderName);
      if (folderId) existing.folderId = sanitizeSingleLine(folderId, 256);
      if (cleanFolder) existing.folderName = cleanFolder;
      const mediaTitle = mediaTitleByFileId?.[video.id] || video.mediaTitle || '';
      if (mediaTitle) existing.mediaTitle = sanitizeSingleLine(mediaTitle, 200);
      if (Array.isArray(video.subtitles)) existing.subtitles = normalizeSubtitles(video.subtitles);

      if (existing.titleSource !== 'owner' && (driveName !== previousName || folderChanged)) {
        const suggestion = suggestDisplayTitle({
          driveName: existing.driveName,
          folderName: existing.folderName,
          mediaTitle: existing.mediaTitle
        });
        existing.title = suggestion.title;
        existing.titleConfidence = suggestion.confidence;
        existing.titleNeedsReview = suggestion.needsReview;
        existing.suggestedCategory = sanitizeSingleLine(suggestion.category || '', LIMITS.category);
      } else if (!existing.suggestedCategory && cleanFolder) {
        existing.suggestedCategory = sanitizeSingleLine(suggestDisplayTitle({
          driveName: existing.driveName,
          folderName: existing.folderName,
          mediaTitle: existing.mediaTitle
        }).category || '', LIMITS.category);
      }
      existing.accessVerified = Boolean(accessVerified);
      existing.restricted = Boolean(restricted);
      existing.lastSeenAt = nowIso;
      existing.updatedAt = nowIso;
      updated += 1;
    }
    if (created > 0 || updated > 0) {
      this._scheduleSave();
      if (reason) this.logger.debug?.(`[Catalog] Observed ${created} new / ${updated} known video(s) from ${reason}`);
    }
    return { created, updated, total: this.entries.size };
  }

  updateEntry(fileId, patch = {}, { actor = 'owner' } = {}) {
    const entry = this.getEntry(fileId);
    if (!entry) throw new CatalogNotFoundError(fileId);
    if (!patch || typeof patch !== 'object') {
      throw new CatalogValidationError('A JSON object of catalog fields is required.', 'body');
    }
    const nowIso = this._nowIso();
    let changed = false;

    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      const rawTitle = patch.title === null || patch.title === undefined ? '' : String(patch.title).trim();
      if (!rawTitle) {
        const suggestion = suggestDisplayTitle({
          driveName: entry.driveName,
          folderName: entry.folderName,
          mediaTitle: entry.mediaTitle
        });
        entry.title = suggestion.title;
        entry.titleSource = 'suggested';
        entry.titleConfidence = suggestion.confidence;
        entry.titleNeedsReview = suggestion.needsReview;
        if (!entry.category) entry.suggestedCategory = sanitizeSingleLine(suggestion.category || '', LIMITS.category);
      } else {
        const title = sanitizeSingleLine(rawTitle, LIMITS.title);
        if (!title) throw new CatalogValidationError('Title cannot be empty.', 'title');
        if (title.length > LIMITS.title) throw new CatalogValidationError(`Title must be ${LIMITS.title} characters or fewer.`, 'title');
        entry.title = title;
        entry.titleSource = 'owner';
        entry.titleNeedsReview = false;
        entry.titleConfidence = 1;
      }
      changed = true;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'description')) {
      const description = sanitizeText(patch.description, LIMITS.description);
      if (description.length > LIMITS.description) {
        throw new CatalogValidationError(`Description must be ${LIMITS.description} characters or fewer.`, 'description');
      }
      entry.description = description;
      changed = true;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'category')) {
      const category = sanitizeSingleLine(patch.category, LIMITS.category);
      if (String(patch.category || '').trim().length > LIMITS.category) {
        throw new CatalogValidationError(`Category must be ${LIMITS.category} characters or fewer.`, 'category');
      }
      entry.category = category;
      changed = true;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
      const rawTags = Array.isArray(patch.tags) ? patch.tags : (patch.tags === null ? [] : String(patch.tags).split(','));
      if (rawTags.length > LIMITS.tags) {
        throw new CatalogValidationError(`At most ${LIMITS.tags} tags are allowed.`, 'tags');
      }
      for (const tag of rawTags) {
        if (String(tag || '').trim().length > LIMITS.tag) {
          throw new CatalogValidationError(`Each tag must be ${LIMITS.tag} characters or fewer.`, 'tags');
        }
      }
      entry.tags = normalizeTags(rawTags);
      changed = true;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'thumbnailOverride')) {
      entry.thumbnailOverride = normalizeThumbnailOverride(patch.thumbnailOverride);
      changed = true;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
      if (!VALID_STATUS.has(patch.status)) {
        throw new CatalogValidationError(`Status must be one of: ${STATUSES.join(', ')}.`, 'status');
      }
      const previous = entry.status;
      entry.status = patch.status;
      if (patch.status === 'published' && !entry.publishedAt) {
        entry.publishedAt = nowIso;
      }
      if (patch.status === 'published' && previous !== 'published') {
        entry.publishedAt = nowIso;
      }
      changed = true;
    }

    if (Object.prototype.hasOwnProperty.call(patch, 'publishedAt')) {
      const publishedAt = patch.publishedAt ? toIso(patch.publishedAt, null) : null;
      if (patch.publishedAt && !publishedAt) {
        throw new CatalogValidationError('publishedAt must be an ISO date.', 'publishedAt');
      }
      entry.publishedAt = publishedAt;
      changed = true;
    }

    if (!changed) return this.toPublic(entry);
    entry.updatedAt = nowIso;
    if (actor) entry.lastEditedByRole = actor;
    this._scheduleSave();
    return this.toPublic(entry);
  }

  setStatus(fileId, status, options = {}) {
    return this.updateEntry(fileId, { status }, options);
  }

  // The restricted "multiverse" collection is the only discovery boundary.
  // Publication status is owner-facing metadata and must not hide a verified,
  // non-restricted video from members, so drafts and unlisted entries stay
  // visible everywhere the member library is browsable.
  _visibleForSearch(entry, { allowRestricted = false, includeUnverified = false } = {}) {
    if (!entry) return false;
    if (!allowRestricted && entry.restricted) return false;
    if (!includeUnverified && !entry.accessVerified) return false;
    return true;
  }

  _matchesQuery(entry, terms, rawQuery) {
    if (!terms.length) return true;
    const category = effectiveCategory(entry);
    const haystack = [
      entry.title,
      entry.driveName,
      entry.description,
      category,
      entry.tags.join(' '),
      String(entry.durationMillis || '')
    ].join(' ').toLowerCase();
    return terms.every((term) => haystack.includes(term));
  }

  _matchesDuration(entry, minDurationMillis, maxDurationMillis) {
    const duration = Number(entry.durationMillis) || 0;
    if (Number.isFinite(minDurationMillis) && minDurationMillis > 0) {
      if (duration <= 0 || duration < minDurationMillis) return false;
    }
    if (Number.isFinite(maxDurationMillis) && maxDurationMillis > 0) {
      if (duration <= 0 || duration > maxDurationMillis) return false;
    }
    return true;
  }

  _matchesAddedDate(entry, addedAfter, addedBefore) {
    const added = Date.parse(entry.addedAt || '') || 0;
    if (Number.isFinite(addedAfter) && addedAfter > 0 && added < addedAfter) return false;
    if (Number.isFinite(addedBefore) && addedBefore > 0 && added > addedBefore) return false;
    return true;
  }

  search({
    q = '',
    category = '',
    minDurationMillis = null,
    maxDurationMillis = null,
    addedAfter = null,
    addedBefore = null,
    sort = 'relevance',
    page = 1,
    pageSize = 24,
    includeDraft = false,
    allowRestricted = false,
    includeUnverified = false,
    viewCounts = {}
  } = {}) {
    const query = sanitizeSingleLine(q, LIMITS.query);
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    const normalizedCategory = sanitizeSingleLine(category, LIMITS.category).toLowerCase();
    const decodedMin = Number(minDurationMillis);
    const decodedMax = Number(maxDurationMillis);
    const after = Number(addedAfter);
    const before = Number(addedBefore);
    const safeMin = Number.isFinite(decodedMin) && decodedMin > 0 ? decodedMin : null;
    const safeMax = Number.isFinite(decodedMax) && decodedMax > 0 ? decodedMax : null;
    const safeAfter = Number.isFinite(after) && after > 0 ? after : null;
    const safeBefore = Number.isFinite(before) && before > 0 ? before : null;

    const candidates = [];
    for (const entry of this.entries.values()) {
      if (!this._visibleForSearch(entry, { includeDraft, allowRestricted, includeUnverified })) continue;
      if (!this._matchesQuery(entry, terms, query)) continue;
      if (!this._matchesDuration(entry, safeMin, safeMax)) continue;
      if (!this._matchesAddedDate(entry, safeAfter, safeBefore)) continue;
      candidates.push(entry);
    }

    const categoryCounts = new Map();
    for (const entry of candidates) {
      const name = effectiveCategory(entry);
      if (!name) continue;
      categoryCounts.set(name, (categoryCounts.get(name) || 0) + 1);
    }
    const categories = [...categoryCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 40);

    const filtered = normalizedCategory
      ? candidates.filter((entry) => effectiveCategory(entry).toLowerCase() === normalizedCategory)
      : candidates;

    const score = (entry) => {
      if (!query) return 0;
      const needle = query.toLowerCase();
      const title = entry.title.toLowerCase();
      let value = 0;
      if (title === needle) value += 100;
      else if (title.startsWith(needle)) value += 60;
      else if (title.includes(needle)) value += 40;
      if (entry.tags.some((tag) => tag.toLowerCase() === needle)) value += 30;
      if (effectiveCategory(entry).toLowerCase() === needle) value += 25;
      if (entry.driveName.toLowerCase().includes(needle)) value += 15;
      if (entry.description.toLowerCase().includes(needle)) value += 5;
      return value;
    };
    const scores = new Map();
    for (const entry of filtered) scores.set(entry.fileId, score(entry));
    const numericViews = (entry) => Number(viewCounts?.[entry.fileId]) || 0;
    const added = (entry) => Date.parse(entry.addedAt || entry.createdAt || '') || 0;
    const sorted = [...filtered].sort((a, b) => {
      switch (sort) {
        case 'newest':
          return added(b) - added(a) || a.title.localeCompare(b.title);
        case 'oldest':
          return added(a) - added(b) || a.title.localeCompare(b.title);
        case 'title-asc':
          return a.title.localeCompare(b.title);
        case 'title-desc':
          return b.title.localeCompare(a.title);
        case 'duration-asc':
          return (a.durationMillis || 0) - (b.durationMillis || 0) || a.title.localeCompare(b.title);
        case 'duration-desc':
          return (b.durationMillis || 0) - (a.durationMillis || 0) || a.title.localeCompare(b.title);
        case 'popular':
          return numericViews(b) - numericViews(a) || added(b) - added(a) || a.title.localeCompare(b.title);
        case 'relevance':
        default:
          return (scores.get(b.fileId) || 0) - (scores.get(a.fileId) || 0) ||
            added(b) - added(a) ||
            a.title.localeCompare(b.title);
      }
    });

    const safePageSize = Math.min(LIMITS.pageSize, Math.max(1, parseInt(pageSize, 10) || 24));
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const start = (safePage - 1) * safePageSize;
    const items = sorted.slice(start, start + safePageSize);
    return {
      query,
      filters: {
        category: normalizedCategory ? sanitizeSingleLine(category, LIMITS.category) : '',
        minDurationMillis: safeMin,
        maxDurationMillis: safeMax,
        addedAfter: safeAfter ? new Date(safeAfter).toISOString() : null,
        addedBefore: safeBefore ? new Date(safeBefore).toISOString() : null,
        sort
      },
      items: items.map((entry) => this.toPublic(entry)),
      categories,
      total: sorted.length,
      page: safePage,
      pageSize: safePageSize,
      hasMore: start + items.length < sorted.length
    };
  }

  related(fileId, { limit = 8, includeDraft = false, allowRestricted = false, includeUnverified = false } = {}) {
    const entry = this.getEntry(fileId);
    if (!entry) return [];
    const category = effectiveCategory(entry);
    const tags = new Set(entry.tags.map((tag) => tag.toLowerCase()));
    const scored = [];
    for (const candidate of this.entries.values()) {
      if (candidate.fileId === entry.fileId) continue;
      if (!this._visibleForSearch(candidate, { includeDraft, allowRestricted, includeUnverified })) continue;
      let score = 0;
      if (category && effectiveCategory(candidate).toLowerCase() === category.toLowerCase()) score += 8;
      for (const tag of candidate.tags) {
        if (tags.has(tag.toLowerCase())) score += 3;
      }
      if (entry.folderId && candidate.folderId && entry.folderId === candidate.folderId) score += 1;
      if (score <= 0) continue;
      scored.push({ candidate, score });
    }
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const bAdded = Date.parse(b.candidate.addedAt || '') || 0;
      const aAdded = Date.parse(a.candidate.addedAt || '') || 0;
      if (bAdded !== aAdded) return bAdded - aAdded;
      return a.candidate.title.localeCompare(b.candidate.title);
    });
    return scored.slice(0, Math.min(24, Math.max(1, limit))).map(({ candidate }) => this.toPublic(candidate));
  }

  home({ history = {}, viewCounts = {}, allowRestricted = false, includeUnverified = false, limit = 12 } = {}) {
    // Discovery surfaces every verified, non-restricted entry. Publication
    // status is only an owner label and no longer removes items from the home
    // rows; the restricted multiverse collection is still the sole boundary.
    const visible = [...this.entries.values()].filter((entry) => this._visibleForSearch(entry, {
      allowRestricted,
      includeUnverified
    }));
    const byAdded = (a, b) => (Date.parse(b.addedAt || '') || 0) - (Date.parse(a.addedAt || '') || 0) || a.title.localeCompare(b.title);
    const viewCountOf = (entry) => Number(viewCounts?.[entry.fileId]) || 0;

    const historyEntries = Object.entries(history || {})
      .filter(([fileId, record]) => record && typeof record === 'object' && this.has(fileId))
      .map(([fileId, record]) => ({ entry: this.entries.get(fileId), record }))
      .filter(({ record }) => {
        const duration = Number(record.duration) || 0;
        const current = Number(record.currentTime) || 0;
        const progress = Number(record.progress) || (duration > 0 ? (current / duration) * 100 : 0);
        return progress > 0 && progress < 90 && !record.watched;
      })
      .sort((a, b) => (Number(b.record.updatedAt) || 0) - (Number(a.record.updatedAt) || 0));

    const continueWatching = historyEntries
      .filter(({ entry }) => this._visibleForSearch(entry, { allowRestricted, includeUnverified }))
      .slice(0, limit)
      .map(({ entry }) => this.toPublic(entry));

    const recentlyAdded = [...visible].sort(byAdded).slice(0, limit).map((entry) => this.toPublic(entry));

    const popular = [...visible]
      .filter((entry) => viewCountOf(entry) > 0)
      .sort((a, b) => viewCountOf(b) - viewCountOf(a) || byAdded(a, b))
      .slice(0, limit)
      .map((entry) => this.toPublic(entry));

    const categoryCounts = new Map();
    for (const entry of visible) {
      const category = effectiveCategory(entry);
      if (!category) continue;
      categoryCounts.set(category, (categoryCounts.get(category) || 0) + 1);
    }
    const categories = [...categoryCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 12);

    // Deterministic "For You": score by the categories and tags of the most
    // recently watched titles. No model service, no randomness, and the
    // contributing basis is returned so the UI can explain the row.
    const basisCategories = new Map();
    const basisTags = new Map();
    const watchedIds = new Set(historyEntries.map(({ entry }) => entry.fileId));
    for (const { entry } of historyEntries.slice(0, 8)) {
      const category = effectiveCategory(entry);
      if (category) basisCategories.set(category, (basisCategories.get(category) || 0) + 1);
      for (const tag of entry.tags) {
        const key = tag.toLowerCase();
        basisTags.set(key, (basisTags.get(key) || 0) + 1);
      }
    }
    const topCategories = [...basisCategories.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
    const topTags = [...basisTags.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5);
    const forYouItems = [];
    if (topCategories.length > 0 || topTags.length > 0) {
      const scored = [];
      for (const entry of visible) {
        if (watchedIds.has(entry.fileId)) continue;
        let score = 0;
        const category = effectiveCategory(entry);
        const categoryHit = topCategories.find(([name]) => name.toLowerCase() === category.toLowerCase());
        if (categoryHit) score += 4 * categoryHit[1];
        for (const tag of entry.tags) {
          const tagHit = topTags.find(([name]) => name === tag.toLowerCase());
          if (tagHit) score += 2 * tagHit[1];
        }
        if (score <= 0) continue;
        scored.push({ entry, score });
      }
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return byAdded(a.entry, b.entry);
      });
      for (const { entry } of scored.slice(0, limit)) forYouItems.push(this.toPublic(entry));
    }
    const sourceEntry = historyEntries[0]?.entry || null;
    const forYou = {
      basis: (topCategories.length || topTags.length) ? {
        categories: topCategories.map(([name]) => name),
        tags: topTags.map(([name]) => name),
        sourceFileId: sourceEntry?.fileId || null,
        sourceTitle: sourceEntry?.title || null
      } : null,
      items: forYouItems
    };

    return {
      generatedAt: this._nowIso(),
      sections: {
        continueWatching,
        recentlyAdded,
        popular,
        categories,
        forYou
      }
    };
  }
}

function createCatalogService(options) {
  return new CatalogService(options);
}

module.exports = {
  CatalogService,
  createCatalogService,
  CatalogValidationError,
  CatalogNotFoundError,
  CATALOG_VERSION,
  STATUSES,
  LIMITS,
  isValidFileId,
  normalizeTags,
  effectiveCategory
};

/**
 * Focused unit tests for the structured video catalog.
 *
 * Covers migration/backup, validation, persistence, owner-only fields,
 * publication states, search filters/pagination, deterministic related
 * videos, and the home discovery model.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCatalogService, CatalogValidationError } = require('../catalog');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  ok ${name}`);
}

const BASE_TIME = Date.parse('2025-01-01T00:00:00.000Z');
let clockValue = BASE_TIME;
const clock = () => clockValue;
const tick = (minutes = 1) => { clockValue += minutes * 60 * 1000; };

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `errorrtube-catalog-${label}-`));
}

function video(id, name, { createdTime = '2024-01-01T00:00:00.000Z', durationMillis = 1200000, size = 1000 } = {}) {
  return {
    id,
    name,
    mimeType: 'video/mp4',
    size,
    createdTime,
    modifiedTime: createdTime,
    videoMediaMetadata: { durationMillis: String(durationMillis), width: 1280, height: 720 }
  };
}

function buildService(dir) {
  clockValue = BASE_TIME;
  return createCatalogService({ dataDir: dir, now: clock, saveDebounceMs: 0, logger: { info(){}, warn(){}, debug(){} } });
}

console.log('\nerrorrTube structured catalog\n');

// ---------------------------------------------------------------------------
// Ingest, suggestions, persistence
// ---------------------------------------------------------------------------
const dir = tempDir('core');
try {
  const catalog = buildService(dir);
  check('starts empty when there is no legacy catalog', () => {
    assert.strictEqual(catalog.stats().total, 0);
    assert.strictEqual(fs.existsSync(catalog.filePath), false);
  });

  catalog.observeVideos([
    video('v1', 'Shinchan S11E32 576p Multi Audio [Hindi-Tamil-Telugu].mkv', { createdTime: '2024-01-01T00:00:00.000Z', durationMillis: 1200000 }),
    video('v2', 'Crayon shin-chan E032.mkv', { createdTime: '2024-06-01T00:00:00.000Z', durationMillis: 600000 }),
    video('v3', 'The.Dark.Knight.2008.1080p.BluRay.x264.mkv', { createdTime: '2024-03-01T00:00:00.000Z', durationMillis: 9120000 }),
    video('v4', '1985513_480.mp4', { createdTime: '2024-02-01T00:00:00.000Z' }),
    video('v5', 'Cooking.Show.S01E01.mp4', { createdTime: '2024-08-01T00:00:00.000Z', durationMillis: 1500000 })
  ], { folderId: 'folder1', folderName: 'Shinchan', reason: 'test-listing' });
  catalog.flush();

  check('ingests videos with display titles and suggested categories', () => {
    assert.strictEqual(catalog.stats().total, 5);
    const entry = catalog.toPublic(catalog.getEntry('v1'));
    assert.strictEqual(entry.title, 'Shinchan S11E32');
    assert.strictEqual(entry.category, 'Shinchan');
    assert.strictEqual(entry.categorySource, 'suggested');
    assert.strictEqual(entry.status, 'published');
  });

  check('flags low-confidence filenames for owner review', () => {
    const entry = catalog.toPublic(catalog.getEntry('v4'));
    assert.strictEqual(entry.titleNeedsReview, true);
    assert.strictEqual(entry.title, '1985513_480.mp4');
  });

  check('writes a versioned, atomic catalog wrapper', () => {
    const raw = JSON.parse(fs.readFileSync(catalog.filePath, 'utf8'));
    assert.strictEqual(raw.version, 1);
    assert(raw.videos.v1);
    assert.strictEqual(raw.videos.v1.title, 'Shinchan S11E32');
  });

  check('reloads persisted records', () => {
    const reloaded = buildService(dir);
    assert.strictEqual(reloaded.stats().total, 5);
    assert.strictEqual(reloaded.getEntry('v1').title, 'Shinchan S11E32');
  });

  // Owner edits
  catalog.updateEntry('v1', { tags: ['shinchan', 'comedy', 'shinchan'] });
  catalog.updateEntry('v2', { tags: 'shinchan, comedy' });
  catalog.updateEntry('v5', { tags: ['comedy', 'food'] });
  catalog.updateEntry('v3', {
    title: 'The Dark Knight',
    description: 'Batman faces the Joker.',
    category: 'Movies',
    tags: ['action', 'dc'],
    status: 'unlisted'
  });
  catalog.updateEntry('v4', { title: 'Private Clip', status: 'draft' });
  catalog.flush();

  check('normalizes tags case-insensitively and de-duplicates', () => {
    assert.deepStrictEqual(catalog.getEntry('v1').tags, ['shinchan', 'comedy']);
    assert.deepStrictEqual(catalog.getEntry('v2').tags, ['shinchan', 'comedy']);
  });

  check('owner title overrides the suggestion and clears the review flag', () => {
    const entry = catalog.toPublic(catalog.getEntry('v3'));
    assert.strictEqual(entry.title, 'The Dark Knight');
    assert.strictEqual(entry.titleSource, 'owner');
    assert.strictEqual(entry.titleNeedsReview, false);
    assert.strictEqual(entry.category, 'Movies');
    assert.strictEqual(entry.categorySource, 'owner');
    assert.strictEqual(entry.status, 'unlisted');
    assert(entry.publishedAt);
  });

  check('later listings never overwrite owner metadata', () => {
    catalog.observeVideos([
      video('v3', 'Some.Renamed.File.2019.mkv', { durationMillis: 9120000 })
    ], { reason: 'relisting' });
    const entry = catalog.getEntry('v3');
    assert.strictEqual(entry.driveName, 'Some.Renamed.File.2019.mkv');
    assert.strictEqual(entry.title, 'The Dark Knight');
    assert.strictEqual(entry.category, 'Movies');
    assert.strictEqual(entry.description, 'Batman faces the Joker.');
    assert.strictEqual(entry.status, 'unlisted');
  });

  check('rejects invalid owner updates', () => {
    assert.throws(() => catalog.updateEntry('v1', { status: 'public' }), CatalogValidationError);
    assert.throws(() => catalog.updateEntry('v1', { thumbnailOverride: 'ftp://example.com/a.jpg' }), CatalogValidationError);
    assert.throws(() => catalog.updateEntry('v1', { tags: new Array(21).fill('x') }), CatalogValidationError);
    assert.throws(() => catalog.updateEntry('v1', { tags: ['x'.repeat(41)] }), CatalogValidationError);
    assert.throws(() => catalog.updateEntry('missing', { title: 'x' }));
  });

  check('clearing an owner title regenerates the suggestion', () => {
    catalog.updateEntry('v3', { title: '' });
    const entry = catalog.getEntry('v3');
    assert.strictEqual(entry.titleSource, 'suggested');
    assert.strictEqual(entry.title, 'Some Renamed File 2019');
    catalog.updateEntry('v3', { title: 'The Dark Knight' });
  });

  // -------------------------------------------------------------------------
  // Search
  // -------------------------------------------------------------------------
  check('searches title, description, category and tags', () => {
    assert.strictEqual(catalog.search({ q: 'shinchan' }).total, 2);
    assert.strictEqual(catalog.search({ q: 'joker' }).total, 1);
    assert.strictEqual(catalog.search({ q: 'movies' }).total, 1);
    assert.strictEqual(catalog.search({ q: 'food' }).total, 1);
    assert.strictEqual(catalog.search({ q: 'Dark Knight' }).total, 1);
  });

  check('verified drafts are searchable for members without an owner opt-in', () => {
    assert.strictEqual(catalog.search({ q: 'private' }).total, 1);
    assert.strictEqual(catalog.search({ q: 'private', includeDraft: true }).total, 1);
  });

  check('unlisted videos remain searchable and appear in discovery rows', () => {
    assert.strictEqual(catalog.search({ q: 'dark knight' }).total, 1);
    const home = catalog.home({ history: {}, viewCounts: {} });
    const ids = home.sections.recentlyAdded.map((item) => item.fileId);
    assert(ids.includes('v3'));
  });

  check('filters by category, duration and added date', () => {
    assert.strictEqual(catalog.search({ category: 'Shinchan' }).total, 1);
    assert.strictEqual(catalog.search({ minDurationMillis: 900000, maxDurationMillis: 2000000 }).total, 3);
    assert.strictEqual(catalog.search({ addedAfter: Date.parse('2024-05-01T00:00:00Z') }).total, 2);
  });

  check('paginates deterministically with a total', () => {
    const first = catalog.search({ pageSize: 2, page: 1, sort: 'newest' });
    const second = catalog.search({ pageSize: 2, page: 2, sort: 'newest' });
    const third = catalog.search({ pageSize: 2, page: 3, sort: 'newest' });
    assert.strictEqual(first.total, 5);
    assert.strictEqual(first.items.length, 2);
    assert.strictEqual(first.hasMore, true);
    assert.strictEqual(second.items.length, 2);
    assert.strictEqual(second.hasMore, true);
    assert.strictEqual(third.items.length, 1);
    assert.strictEqual(third.hasMore, false);
    assert.notStrictEqual(first.items[0].fileId, second.items[0].fileId);
  });

  check('returns deterministic category facets', () => {
    const facets = catalog.search({}).categories;
    const names = facets.map((facet) => facet.name);
    assert(names.includes('Shinchan'));
    assert(names.includes('Movies'));
  });

  // -------------------------------------------------------------------------
  // Related + home
  // -------------------------------------------------------------------------
  check('related videos are deterministic and driven by category/tags', () => {
    const first = catalog.related('v1', { limit: 5 });
    const second = catalog.related('v1', { limit: 5 });
    assert.deepStrictEqual(first.map((item) => item.fileId), second.map((item) => item.fileId));
    assert(first.length > 0);
    assert(first.every((item) => item.fileId !== 'v1'));
    assert(first.every((item) => item.accessVerified && !item.restricted));
  });

  check('home returns Continue Watching, Recently Added, Popular and categories', () => {
    const history = {
      v1: { currentTime: 300, duration: 1200, progress: 25, updatedAt: BASE_TIME },
      v3: { currentTime: 600, duration: 1200, progress: 50, updatedAt: BASE_TIME + 5000 },
      v2: { currentTime: 60, duration: 60, progress: 100, watched: true, updatedAt: BASE_TIME + 9000 }
    };
    const home = catalog.home({ history, viewCounts: { v1: 5, v2: 50, v3: 10 }, limit: 10 });
    assert.deepStrictEqual(home.sections.continueWatching.map((item) => item.fileId), ['v3', 'v1']);
    assert.strictEqual(home.sections.recentlyAdded[0].fileId, 'v5');
    assert.deepStrictEqual(home.sections.popular.map((item) => item.fileId), ['v2', 'v3', 'v1']);
    assert(home.sections.categories.some((category) => category.name === 'Shinchan'));
  });

  check('For You is explainable, deterministic and excludes watched videos', () => {
    const history = {
      v1: { currentTime: 300, duration: 1200, progress: 25, updatedAt: BASE_TIME }
    };
    const first = catalog.home({ history, viewCounts: {}, limit: 10 }).sections.forYou;
    const second = catalog.home({ history, viewCounts: {}, limit: 10 }).sections.forYou;
    assert.deepStrictEqual(first, second);
    assert.deepStrictEqual(first.basis.categories, ['Shinchan']);
    assert(!first.items.some((item) => item.fileId === 'v1'));
    assert(first.items.some((item) => item.fileId === 'v5'));
  });

  check('home includes verified drafts and unlisted videos in discovery', () => {
    const home = catalog.home({ history: {}, viewCounts: {} });
    const all = [...home.sections.recentlyAdded, ...home.sections.popular].map((item) => item.fileId);
    assert(all.includes('v3'));
    assert(all.includes('v4'));
  });

  check('search results survive a reload with owner edits intact', () => {
    const reloaded = buildService(dir);
    assert.strictEqual(reloaded.search({ q: 'food' }).items[0].fileId, 'v5');
    assert.strictEqual(reloaded.getEntry('v3').title, 'The Dark Knight');
    assert.strictEqual(reloaded.getEntry('v3').status, 'unlisted');
  });
} finally {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// ---------------------------------------------------------------------------
// Legacy migration and backups
// ---------------------------------------------------------------------------
const legacyDir = tempDir('legacy');
try {
  fs.writeFileSync(path.join(legacyDir, 'video_catalog.json'), JSON.stringify({
    legacy1: {
      id: 'legacy1',
      name: 'Shaun.The.Sheep.S02E20.720p.mkv',
      mimeType: 'video/x-matroska',
      size: 123456,
      createdTime: '2023-05-01T00:00:00.000Z',
      modifiedTime: '2023-05-02T00:00:00.000Z',
      durationMillis: 480000,
      width: 1280,
      height: 720,
      firstSeenAt: Date.parse('2024-04-01T00:00:00.000Z'),
      lastSeenAt: Date.parse('2024-04-02T00:00:00.000Z')
    },
    legacy2: { id: 'legacy2', name: '1985513_480.mp4', createdTime: '2023-06-01T00:00:00.000Z' }
  }, null, 2));

  const catalog = buildService(legacyDir);
  check('seeds from the legacy thumbnail catalog without modifying it', () => {
    assert.strictEqual(catalog.stats().total, 2);
    assert.strictEqual(catalog.stats().seededFromLegacy, 2);
    assert.strictEqual(catalog.getEntry('legacy1').title, 'Shaun The Sheep S02E20');
    assert.strictEqual(catalog.getEntry('legacy1').addedAt, '2024-04-01T00:00:00.000Z');
    assert.strictEqual(catalog.getEntry('legacy2').titleNeedsReview, true);
    assert(fs.existsSync(catalog.filePath));
  });

  check('a corrupt catalog is backed up and reseeded from legacy data', () => {
    fs.writeFileSync(path.join(legacyDir, 'catalog.json'), '{ definitely not json');
    const recovered = buildService(legacyDir);
    assert.strictEqual(recovered.stats().total, 2);
    assert(recovered.stats().backupPath);
    const backups = fs.readdirSync(legacyDir).filter((name) => name.includes('corrupt-backup'));
    assert(backups.length >= 1);
  });

  check('an older schema is backed up before migration', () => {
    const versionedDir = tempDir('version');
    try {
      fs.writeFileSync(path.join(versionedDir, 'catalog.json'), JSON.stringify({
        version: 0,
        videos: { old1: { fileId: 'old1', driveName: 'Old Movie 1999.mkv' } }
      }));
      const upgraded = buildService(versionedDir);
      assert.strictEqual(upgraded.stats().total, 1);
      assert(upgraded.stats().migrated);
      assert(upgraded.stats().backupPath);
      assert(fs.existsSync(upgraded.stats().backupPath));
      const payload = JSON.parse(fs.readFileSync(upgraded.filePath, 'utf8'));
      assert.strictEqual(payload.version, 1);
    } finally {
      try { fs.rmSync(versionedDir, { recursive: true, force: true }); } catch {}
    }
  });
} finally {
  try { fs.rmSync(legacyDir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${passed} catalog checks passed\n`);

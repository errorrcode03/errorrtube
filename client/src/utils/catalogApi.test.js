import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalogSearchParams, catalogItemToVideo, catalogItemsToVideos } from './catalogApi.js';

test('builds bounded catalog search params', () => {
  const params = buildCatalogSearchParams({
    query: '  alien  ',
    category: 'Sci-Fi',
    minDuration: 60,
    maxDuration: 7200,
    addedAfter: '2026-01-01',
    sort: 'newest',
    page: '3',
    pageSize: 999
  });
  assert.equal(params.get('q'), 'alien');
  assert.equal(params.get('category'), 'Sci-Fi');
  assert.equal(params.get('minDuration'), '60');
  assert.equal(params.get('maxDuration'), '7200');
  assert.equal(params.get('addedAfter'), '2026-01-01');
  assert.equal(params.get('sort'), 'newest');
  assert.equal(params.get('page'), '3');
  assert.equal(params.get('pageSize'), '60');
  assert.equal(params.has('includeDraft'), false);
});

test('omits empty filters and forwards the legacy includeDraft opt-in', () => {
  const params = buildCatalogSearchParams({ page: 0, pageSize: 0, includeDraft: true });
  assert.equal(params.get('page'), '1');
  assert.equal(params.get('pageSize'), '24');
  assert.equal(params.has('q'), false);
  assert.equal(params.has('category'), false);
  assert.equal(params.get('includeDraft'), '1');
});

test('maps catalog metadata without losing the Drive filename', () => {
  const video = catalogItemToVideo({
    fileId: 'abc_123',
    driveName: 'Movie.2024.1080p.x265-GROUP.mkv',
    title: 'Movie',
    displayTitle: 'Movie',
    description: 'A film',
    category: 'Drama',
    tags: ['space'],
    durationMillis: 5400000,
    viewCount: 7,
    thumbnailOverride: 'https://example.com/poster.jpg',
    subtitles: [{ id: 'sub1', lang: 'en' }]
  });
  assert.equal(video.id, 'abc_123');
  assert.equal(video.name, 'Movie.2024.1080p.x265-GROUP.mkv');
  assert.equal(video.displayTitle, 'Movie');
  assert.equal(video.category, 'Drama');
  assert.equal(video.videoMediaMetadata.durationMillis, 5400000);
  assert.equal(video.thumbnailOverride, 'https://example.com/poster.jpg');
  assert.equal(video.subtitles[0].id, 'sub1');
  assert.equal(video.viewCount, 7);
});

test('rejects malformed catalog records', () => {
  assert.equal(catalogItemToVideo(null), null);
  assert.equal(catalogItemToVideo({}), null);
  assert.deepEqual(catalogItemsToVideos([null, {}, { fileId: 'ok' }]).map((item) => item.id), ['ok']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIBRARY_SORT_OPTIONS,
  filterUnwatchedVideos,
  getUploadTimestampMs,
  isUnwatchedSort,
  sortItemsByOrder
} from './librarySort.js';
import { isVideoWatched } from './history.js';

function video(id, name, createdTime, extra = {}) {
  return { id, name, createdTime, ...extra };
}

function ids(items) {
  return items.map((item) => item.id);
}

test('the library exposes the two unwatched orders alongside the existing ones', () => {
  assert.deepEqual([...LIBRARY_SORT_OPTIONS], [
    'date-desc',
    'date-asc',
    'name-asc',
    'name-desc',
    'unwatched-asc',
    'unwatched-desc'
  ]);
  assert.equal(isUnwatchedSort('unwatched-asc'), true);
  assert.equal(isUnwatchedSort('unwatched-desc'), true);
  assert.equal(isUnwatchedSort('date-desc'), false);
  assert.equal(isUnwatchedSort('name-asc'), false);
});

test('Unwatched (Old to New) orders videos by Drive upload time ascending', () => {
  const files = [
    video('c', 'C.mp4', '2024-03-01T10:00:00Z'),
    video('a', 'A.mp4', '2023-01-15T08:30:00Z'),
    video('b', 'B.mp4', '2023-06-02T12:00:00Z')
  ];
  assert.deepEqual(ids(sortItemsByOrder(files, 'unwatched-asc')), ['a', 'b', 'c']);
});

test('Unwatched (New to Old) orders videos by Drive upload time descending', () => {
  const files = [
    video('c', 'C.mp4', '2024-03-01T10:00:00Z'),
    video('a', 'A.mp4', '2023-01-15T08:30:00Z'),
    video('b', 'B.mp4', '2023-06-02T12:00:00Z')
  ];
  assert.deepEqual(ids(sortItemsByOrder(files, 'unwatched-desc')), ['c', 'b', 'a']);
});

test('the unwatched orders use createdTime, never modifiedTime, as upload time', () => {
  const files = [
    // b was created later but modified earlier; modifiedTime must not win.
    video('a', 'A.mp4', '2024-01-01T00:00:00Z', { modifiedTime: '2020-01-01T00:00:00Z' }),
    video('b', 'B.mp4', '2022-01-01T00:00:00Z', { modifiedTime: '2025-06-01T00:00:00Z' })
  ];
  assert.deepEqual(ids(sortItemsByOrder(files, 'unwatched-asc')), ['b', 'a']);
  assert.deepEqual(ids(sortItemsByOrder(files, 'unwatched-desc')), ['a', 'b']);
  // Sanity: the plain date orders keep their historical createdTime-first
  // behavior (modifiedTime is only their fallback when createdTime is absent).
  assert.deepEqual(ids(sortItemsByOrder(files, 'date-asc')), ['b', 'a']);
});

test('getUploadTimestampMs reads createdTime and the catalog driveCreatedTime alias', () => {
  assert.equal(getUploadTimestampMs({ createdTime: '2024-03-01T10:00:00Z' }), Date.parse('2024-03-01T10:00:00Z'));
  assert.equal(getUploadTimestampMs({ driveCreatedTime: '2024-03-01T10:00:00Z' }), Date.parse('2024-03-01T10:00:00Z'));
  assert.equal(getUploadTimestampMs({ modifiedTime: '2024-03-01T10:00:00Z' }), 0);
  assert.equal(getUploadTimestampMs({}), 0);
  assert.equal(getUploadTimestampMs(null), 0);
  assert.equal(getUploadTimestampMs({ createdTime: 'not-a-date' }), 0);
});

test('missing upload timestamps sort deterministically with title then id tiebreakers', () => {
  const files = [
    video('z', 'Beta.mp4', '2024-05-01T00:00:00Z'),
    video('m', 'Alpha.mp4', null),
    video('k', 'Alpha.mp4', undefined),
    video('a', 'Alpha.mp4', 'invalid')
  ];
  const asc = sortItemsByOrder(files, 'unwatched-asc');
  // All missing-timestamp records (treated as 0) come first, ordered by title
  // then file id; timestamped records follow in upload order.
  assert.deepEqual(ids(asc), ['a', 'k', 'm', 'z']);
  const desc = sortItemsByOrder(files, 'unwatched-desc');
  // The title/id tiebreak stays ascending in both directions, so the result is
  // deterministic regardless of the chosen order.
  assert.deepEqual(ids(desc), ['z', 'a', 'k', 'm']);
  // The result is stable across repeated runs.
  assert.deepEqual(ids(sortItemsByOrder(files, 'unwatched-asc')), ids(asc));
});

test('equal upload timestamps break ties by title then file id', () => {
  const files = [
    video('id2', 'Same.mp4', '2024-01-01T00:00:00Z'),
    video('id1', 'Same.mp4', '2024-01-01T00:00:00Z'),
    video('id3', 'Aaah.mp4', '2024-01-01T00:00:00Z')
  ];
  assert.deepEqual(ids(sortItemsByOrder(files, 'unwatched-asc')), ['id3', 'id1', 'id2']);
});

test('unwatched orders never hide folders and keep them in matching upload order', () => {
  const items = [
    video('v2', 'Vid2.mp4', '2024-02-01T00:00:00Z'),
    { id: 'f1', name: 'Movies', isFolder: true, createdTime: '2023-02-01T00:00:00Z' },
    video('v1', 'Vid1.mp4', '2024-01-01T00:00:00Z'),
    { id: 'f2', name: 'Shows', isFolder: true, createdTime: '2023-01-01T00:00:00Z' }
  ];
  const asc = sortItemsByOrder(items, 'unwatched-asc');
  assert.deepEqual(ids(asc), ['f2', 'f1', 'v1', 'v2']);
  const desc = sortItemsByOrder(items, 'unwatched-desc');
  assert.deepEqual(ids(desc), ['f1', 'f2', 'v2', 'v1']);
  // Folders survive the sort regardless of watch-history shape.
  assert.equal(asc.filter((item) => item.isFolder).length, 2);
});

test('the existing sort options keep their exact previous behavior', () => {
  const files = [
    video('c', 'Cherry.mp4', '2024-03-01T00:00:00Z', { modifiedTime: '2024-01-01T00:00:00Z' }),
    video('a', 'Apple.mp4', '2024-01-01T00:00:00Z'),
    video('b', 'Banana.mp4', '2024-02-01T00:00:00Z')
  ];
  assert.deepEqual(ids(sortItemsByOrder(files, 'date-desc')), ['c', 'b', 'a']);
  assert.deepEqual(ids(sortItemsByOrder(files, 'date-asc')), ['a', 'b', 'c']);
  assert.deepEqual(ids(sortItemsByOrder(files, 'name-asc')), ['a', 'b', 'c']);
  assert.deepEqual(ids(sortItemsByOrder(files, 'name-desc')), ['c', 'b', 'a']);
  assert.deepEqual(ids(sortItemsByOrder(files, 'unknown-order')), ['c', 'b', 'a']);
  assert.deepEqual(sortItemsByOrder(null, 'unwatched-asc'), []);
  assert.deepEqual(sortItemsByOrder(undefined, 'date-desc'), []);
});

test('unwatched filtering uses the app-wide watched definition', () => {
  const files = [
    video('v1', 'V1.mp4', '2024-01-01T00:00:00Z'),
    video('v2', 'V2.mp4', '2024-02-01T00:00:00Z'),
    video('v3', 'V3.mp4', '2024-03-01T00:00:00Z'),
    video('v4', 'V4.mp4', '2024-04-01T00:00:00Z'),
    video('v5', 'V5.mp4', '2024-05-01T00:00:00Z')
  ];
  const history = {
    // Explicit watched flag.
    v1: { watched: true, progress: 40, currentTime: 100, duration: 300 },
    // >=90% progress threshold.
    v2: { watched: false, progress: 90, currentTime: 270, duration: 300 },
    // Within the final 15 seconds of a known duration.
    v3: { watched: false, progress: 50, currentTime: 286, duration: 300 },
    // Started but nowhere near finished: still unwatched.
    v4: { watched: false, progress: 25, currentTime: 75, duration: 300 }
  };
  const remaining = filterUnwatchedVideos(files, history);
  assert.deepEqual(ids(remaining), ['v4', 'v5']);
  for (const item of remaining) {
    assert.equal(isVideoWatched(history[item.id]), false);
  }
});

test('unwatched filtering is account-specific: only the provided map counts', () => {
  const files = [video('v1', 'V1.mp4', '2024-01-01T00:00:00Z'), video('v2', 'V2.mp4', '2024-02-01T00:00:00Z')];
  // Account A has finished v1; account B has never watched anything.
  const accountAHistory = { v1: { watched: true, progress: 100, currentTime: 300, duration: 300 } };
  const accountBHistory = {};
  assert.deepEqual(ids(filterUnwatchedVideos(files, accountAHistory)), ['v2']);
  assert.deepEqual(ids(filterUnwatchedVideos(files, accountBHistory)), ['v1', 'v2']);
  // No history at all (fresh account): everything is unwatched.
  assert.deepEqual(ids(filterUnwatchedVideos(files, null)), ['v1', 'v2']);
  assert.deepEqual(ids(filterUnwatchedVideos(files, undefined)), ['v1', 'v2']);
  // Entries must be looked up by the video's own id only; ids absent from the
  // current account's map can never be marked watched by another map.
  assert.deepEqual(ids(filterUnwatchedVideos(files, { v3: { watched: true } })), ['v1', 'v2']);
});

test('a persisted unwatched preference round-trips through validation', () => {
  // The stored preference values the client and server accept must be exactly
  // the UI labels' values (DriveContext + server ACCOUNT_SORT_OPTIONS).
  for (const value of ['unwatched-asc', 'unwatched-desc']) {
    assert.equal(LIBRARY_SORT_OPTIONS.includes(value), true);
    assert.equal(isUnwatchedSort(value), true);
    const sorted = sortItemsByOrder(
      [video('a', 'A.mp4', '2024-01-02T00:00:00Z'), video('b', 'B.mp4', '2024-01-01T00:00:00Z')],
      value
    );
    assert.equal(sorted.length, 2);
  }
});

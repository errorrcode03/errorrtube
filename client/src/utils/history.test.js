import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HISTORY_WINDOW_DAYS,
  buildHistoryPlaybackVideo,
  filterRecentHistory,
  formatWatchTime,
  getHistoryWindowStart,
  getWatchProgressLabel,
  getWatchProgressPercent,
  groupHistoryByDay,
  normalizeHistoryEntry,
  toLocalDateKey
} from './history.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 5, 10, 15, 0, 0).getTime();

function entry(id, hoursAgo, extra = {}) {
  return {
    id,
    title: 'Video ' + id,
    currentTime: 30,
    duration: 300,
    progress: 10,
    watched: false,
    updatedAt: NOW - hoursAgo * 60 * 60 * 1000,
    ...extra
  };
}

test('seven-day window is rolling and inclusive at the boundary', () => {
  assert.equal(getHistoryWindowStart(NOW), NOW - HISTORY_WINDOW_DAYS * DAY_MS);
  const inside = filterRecentHistory([
    entry('recent', 1),
    { ...entry('edge', 0), updatedAt: NOW - 7 * DAY_MS },
    { ...entry('old', 0), updatedAt: NOW - 7 * DAY_MS - 1 },
    { ...entry('future', 0), updatedAt: NOW + 5 * 60 * 1000 }
  ], NOW);
  assert.deepEqual(inside.map((item) => item.id), ['recent', 'edge']);
});

test('history is newest-first, distinct by file id, and malformed rows are dropped', () => {
  const filtered = filterRecentHistory([
    entry('a', 30),
    entry('b', 2),
    entry('a', 1, { title: 'Newest A', progress: 55 }),
    { id: '', updatedAt: NOW },
    { id: 'no-time', updatedAt: 0 },
    null,
    { id: 'bad', updatedAt: 'yesterday' }
  ], NOW);
  assert.deepEqual(filtered.map((item) => item.id), ['a', 'b']);
  assert.equal(filtered[0].title, 'Newest A');
  assert.equal(filtered[0].progress, 55);
});

test('records are clamped and titles are normalized without losing playback fields', () => {
  const normalized = normalizeHistoryEntry({
    id: '  file-1  ',
    title: '   A   Very\nLong   Title  ',
    currentTime: -10,
    duration: 'abc',
    progress: 140,
    watched: false,
    updatedAt: NOW
  });
  assert.equal(normalized.id, 'file-1');
  assert.equal(normalized.title, 'A Very Long Title');
  assert.equal(normalized.currentTime, 0);
  assert.equal(normalized.duration, 0);
  assert.equal(normalized.progress, 100);
  assert.equal(normalized.updatedAt, NOW);
});

test('local calendar grouping labels Today, Yesterday, and older dates', () => {
  const groups = groupHistoryByDay([
    entry('today-late', 1),
    entry('today-early', 6),
    { ...entry('yesterday', 0), updatedAt: new Date(2026, 5, 9, 20, 30).getTime() },
    { ...entry('older', 0), updatedAt: new Date(2026, 5, 7, 12, 0).getTime() }
  ], NOW);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].heading, 'Today');
  assert.equal(groups[0].key, toLocalDateKey(NOW));
  assert.deepEqual(groups[0].entries.map((item) => item.id), ['today-late', 'today-early']);
  assert.equal(groups[1].heading, 'Yesterday');
  assert.equal(groups[2].heading, 'Sun, Jun 7');
  assert.deepEqual(groups[2].entries.map((item) => item.id), ['older']);
});

test('progress labels describe completion and partial progress', () => {
  assert.equal(getWatchProgressPercent({ watched: true, progress: 12 }), 100);
  assert.equal(getWatchProgressLabel({ watched: true }), 'Watched');
  assert.equal(getWatchProgressLabel({ progress: 42 }), '42% watched');
  assert.equal(getWatchProgressLabel({ progress: 0 }), 'Not started');
  assert.equal(getWatchProgressLabel({ progress: 120 }), 'Watched');
  assert.equal(getWatchProgressPercent(null), 0);
});

test('a history item reopens through the existing player with its file id and duration', () => {
  const video = buildHistoryPlaybackVideo(entry('video-9', 2, { title: 'Episode 9', duration: 754 }));
  assert.equal(video.id, 'video-9');
  assert.equal(video.name, 'Episode 9');
  assert.equal(video.videoMediaMetadata.durationMillis, 754000);
  assert.equal(buildHistoryPlaybackVideo({ id: '', updatedAt: NOW }), null);
  assert.equal(buildHistoryPlaybackVideo(entry('no-title', 1, { title: '   ' })).name, 'Untitled video');
});

test('watch times are localized and never throw', () => {
  assert.equal(formatWatchTime('nope'), '');
  assert.match(formatWatchTime(NOW), /\d/);
});

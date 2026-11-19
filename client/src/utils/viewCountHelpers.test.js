import test from 'node:test';
import assert from 'node:assert/strict';
import { isViewQualified, formatExactViewCount, formatViewCount } from './viewCountHelpers.js';

test('isViewQualified - videos >= 30s require at least 30s playback', () => {
  // Duration: 120s
  assert.equal(isViewQualified({ playedSeconds: 0, duration: 120 }), false);
  assert.equal(isViewQualified({ playedSeconds: 15, duration: 120 }), false);
  assert.equal(isViewQualified({ playedSeconds: 29.4, duration: 120 }), false);
  assert.equal(isViewQualified({ playedSeconds: 29.5, duration: 120 }), true);
  assert.equal(isViewQualified({ playedSeconds: 30, duration: 120 }), true);
  assert.equal(isViewQualified({ playedSeconds: 45, duration: 120 }), true);
});

test('isViewQualified - short videos (<30s) require at least half duration', () => {
  // Duration: 20s -> threshold: 10s (with 0.5s tolerance = 9.5s)
  assert.equal(isViewQualified({ playedSeconds: 5, duration: 20 }), false);
  assert.equal(isViewQualified({ playedSeconds: 9.4, duration: 20 }), false);
  assert.equal(isViewQualified({ playedSeconds: 9.5, duration: 20 }), true);
  assert.equal(isViewQualified({ playedSeconds: 10, duration: 20 }), true);

  // Duration: 10s -> threshold: 5s
  assert.equal(isViewQualified({ playedSeconds: 2, duration: 10 }), false);
  assert.equal(isViewQualified({ playedSeconds: 4.4, duration: 10 }), false);
  assert.equal(isViewQualified({ playedSeconds: 4.5, duration: 10 }), true);
  assert.equal(isViewQualified({ playedSeconds: 5, duration: 10 }), true);
});

test('isViewQualified - missing or unknown duration requires 30s playback', () => {
  assert.equal(isViewQualified({ playedSeconds: 10, duration: 0 }), false);
  assert.equal(isViewQualified({ playedSeconds: 10, duration: null }), false);
  assert.equal(isViewQualified({ playedSeconds: 10, duration: undefined }), false);
  assert.equal(isViewQualified({ playedSeconds: 29.5, duration: null }), true);
  assert.equal(isViewQualified({ playedSeconds: 30, duration: 0 }), true);
});

test('formatExactViewCount - formats exact counts with delimiter', () => {
  assert.equal(formatExactViewCount(0), '0 views');
  assert.equal(formatExactViewCount(1), '1 view');
  assert.equal(formatExactViewCount(2), '2 views');
  assert.equal(formatExactViewCount(999), '999 views');
  assert.equal(formatExactViewCount(1000), '1,000 views');
  assert.equal(formatExactViewCount(1234567), '1,234,567 views');
  assert.equal(formatExactViewCount(null), '0 views');
  assert.equal(formatExactViewCount(-5), '0 views');
});

test('formatViewCount - compact formatting', () => {
  assert.equal(formatViewCount(0), '0 views');
  assert.equal(formatViewCount(1), '1 view');
  assert.equal(formatViewCount(999), '999 views');
  assert.equal(formatViewCount(1000), '1K views');
  assert.equal(formatViewCount(1200), '1.2K views');
  assert.equal(formatViewCount(9900), '9.9K views');
  assert.equal(formatViewCount(10000), '10K views');
  assert.equal(formatViewCount(15400), '15K views');
  assert.equal(formatViewCount(100000), '100K views');
  assert.equal(formatViewCount(1200000), '1.2M views');
  assert.equal(formatViewCount(25000000), '25M views');
  assert.equal(formatViewCount(1500000000), '1.5B views');

  // Exact mode when compact is false
  assert.equal(formatViewCount(1200, { compact: false }), '1,200 views');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackDiagnostics, sanitizeUrl } from './playbackDiagnostics.js';

test('sanitizeUrl strips sensitive query params and tokens', () => {
  const dirty = 'https://example.com/api/stream?fileId=123&token=SECRET_JWT_TOKEN&key=AIza123';
  const clean = sanitizeUrl(dirty);
  assert.ok(!clean.includes('SECRET_JWT_TOKEN'));
  assert.ok(!clean.includes('AIza123'));
  assert.ok(clean.includes('REDACTED'));
  assert.ok(clean.includes('/api/stream'));
});

test('diagnostics tracks startup, first frame, rebuffer and seek latency accurately', () => {
  let virtualTime = 1000;
  const metrics = [];
  const diag = createPlaybackDiagnostics({
    now: () => virtualTime,
    onMetric: (name, payload) => metrics.push({ name, payload })
  });

  diag.recordLoadStart('vid-1');
  virtualTime += 150;
  diag.recordFirstFrame();

  virtualTime += 100;
  diag.recordPlaying();

  const snap1 = diag.getSnapshot();
  assert.equal(snap1.firstFrameMs, 150);
  assert.equal(snap1.startupMs, 250);
  assert.equal(snap1.rebufferCount, 0);

  // Playback stalls during active playing
  virtualTime += 500;
  diag.recordWaiting();
  assert.equal(diag.getSnapshot().rebufferCount, 1);

  // Playback resumes
  virtualTime += 80;
  diag.recordPlaying();
  assert.equal(diag.getSnapshot().totalRebufferDurationMs, 80);

  // User pauses, then waiting fires (e.g. background fetch) -> should NOT count as rebuffer
  diag.recordPause();
  diag.recordWaiting();
  assert.equal(diag.getSnapshot().rebufferCount, 1, 'pause prevents rebuffer count increment');

  // Seek operation
  virtualTime += 200;
  diag.recordSeekStart();
  diag.recordWaiting(); // waiting during seek should NOT increment stall count
  assert.equal(diag.getSnapshot().rebufferCount, 1);

  virtualTime += 65;
  diag.recordSeekEnd();
  assert.equal(diag.getSnapshot().lastSeekLatencyMs, 65);
  assert.equal(diag.getSnapshot().seekCount, 1);
});

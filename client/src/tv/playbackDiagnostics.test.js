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

test('diagnostics tracks streamMode, dimensions, error sanitization, and video quality (fps & dropped frames)', () => {
  let virtualTime = 1000;
  const metrics = [];
  const diag = createPlaybackDiagnostics({
    now: () => virtualTime,
    onMetric: (name, payload) => metrics.push({ name, payload })
  });

  diag.recordLoadStart('vid-2');

  // Stream mode
  diag.setStreamMode('converted-progressive');
  assert.equal(diag.getSnapshot().streamMode, 'converted-progressive');
  diag.setStreamMode('invalid-mode');
  assert.equal(diag.getSnapshot().streamMode, 'direct');

  // Dimensions
  diag.recordDimensions(1920, 1080);
  assert.equal(diag.getSnapshot().videoWidth, 1920);
  assert.equal(diag.getSnapshot().videoHeight, 1080);

  // Error recording with token sanitization
  diag.recordError({
    code: 'MEDIA_ERR_DECODE',
    message: 'Failed to decode https://host/stream?token=SECRET_AUTH_KEY'
  });
  const snapError = diag.getSnapshot().lastError;
  assert.equal(snapError.code, 'MEDIA_ERR_DECODE');
  assert.ok(!snapError.message.includes('SECRET_AUTH_KEY'));
  assert.ok(snapError.message.includes('REDACTED'));

  // Video quality & FPS measurement
  let totalFrames = 0;
  let droppedFrames = 0;
  const mockVideoEl = {
    videoWidth: 1920,
    videoHeight: 1080,
    getVideoPlaybackQuality: () => ({
      totalVideoFrames: totalFrames,
      droppedVideoFrames: droppedFrames
    })
  };

  diag.updateVideoQuality(mockVideoEl);
  assert.equal(diag.getSnapshot().fps, 0);

  // 1000ms later, 30 frames delivered, 1 dropped
  virtualTime += 1000;
  totalFrames = 30;
  droppedFrames = 1;
  diag.updateVideoQuality(mockVideoEl);

  const qualitySnap = diag.getSnapshot();
  assert.equal(qualitySnap.fps, 30);
  assert.equal(qualitySnap.droppedFrames, 1);
  assert.equal(qualitySnap.totalFrames, 30);
});

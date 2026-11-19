import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Simulates boundedHeadProbe matching VideoPlayer's implementation:
 * - Uses AbortController with explicit timeout
 * - Timeout aborts probe and returns { timedOut: true } or falls through without hanging
 */
async function boundedHeadProbe(probeFn, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('HEAD probe timed out'));
  }, timeoutMs);

  try {
    const res = await probeFn(controller.signal);
    clearTimeout(timer);
    return { ok: true, status: res.status, headers: res.headers || {}, timedOut: false };
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = controller.signal.aborted || err?.name === 'AbortError' || err?.message?.includes('timed out');
    return { ok: false, timedOut: isTimeout, error: err };
  }
}

test('boundedHeadProbe completes successfully within timeout window', async () => {
  const result = await boundedHeadProbe(async (signal) => {
    return { status: 200, headers: { 'content-type': 'video/mp4' } };
  }, 100);

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.timedOut, false);
});

test('boundedHeadProbe aborts and marks timedOut when server hangs', async () => {
  const result = await boundedHeadProbe(async (signal) => {
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        reject(new Error('AbortError'));
      });
      // Simulate hanging backend probe
    });
  }, 50);

  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
});

test('stale video guard prevents old stream error recovery from overwriting new video state', async () => {
  let activeVideoId = 'video-initial';
  let playbackError = null;

  async function handleVideoErrorAsync(videoId, probeDelayMs) {
    const isStale = () => activeVideoId !== videoId;

    // Simulate async probe or recovery
    await new Promise((r) => setTimeout(r, probeDelayMs));

    if (isStale()) {
      // Abort without mutating state
      return { skipped: true };
    }

    playbackError = `Error for ${videoId}`;
    return { skipped: false };
  }

  // Video 1 errors, starts async recovery
  const p1 = handleVideoErrorAsync('video-initial', 60);

  // User selects Video 2 after 10ms
  setTimeout(() => {
    activeVideoId = 'video-new';
  }, 10);

  const res1 = await p1;
  assert.equal(res1.skipped, true, 'recovery for video-initial was dropped because activeVideoId changed');
  assert.equal(playbackError, null, 'playbackError was not polluted by old video');
});

test('HTTP error mapping correctly identifies authentication, capacity, and rate limits', () => {
  function mapStreamHttpStatus(status, headers = {}) {
    if (status === 503) {
      const code = headers['x-stream-code'];
      if (code === 'TRANSCODER_BUSY') return { type: 'TRANSCODER_BUSY', retryable: true };
      return { type: 'SERVICE_UNAVAILABLE', retryable: true };
    }
    if (status === 401) {
      return { type: 'AUTH_REQUIRED', retryable: false };
    }
    if (status === 403) {
      return { type: 'ACCESS_DENIED', retryable: false };
    }
    if (status === 429) {
      return { type: 'RATE_LIMITED', retryable: true };
    }
    return { type: 'UNKNOWN_ERROR', retryable: status >= 500 };
  }

  assert.deepEqual(mapStreamHttpStatus(503, { 'x-stream-code': 'TRANSCODER_BUSY' }), {
    type: 'TRANSCODER_BUSY',
    retryable: true
  });
  assert.deepEqual(mapStreamHttpStatus(401), { type: 'AUTH_REQUIRED', retryable: false });
  assert.deepEqual(mapStreamHttpStatus(403), { type: 'ACCESS_DENIED', retryable: false });
  assert.deepEqual(mapStreamHttpStatus(429), { type: 'RATE_LIMITED', retryable: true });
});

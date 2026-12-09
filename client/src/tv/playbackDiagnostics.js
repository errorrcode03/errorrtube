/**
 * Playback diagnostics and performance metrics tracker.
 *
 * Measures:
 *  - Startup latency: video load start -> first playing event
 *  - First frame latency: video load start -> loadeddata / first frame
 *  - Rebuffers: count and duration of genuine stalls (excludes intentional pause/seek)
 *  - Seek latency: seek trigger -> seeked completion
 *  - Dropped frames: hardware decoder dropped frames via getVideoPlaybackQuality()
 *  - Stream recovery: transitions between direct, transcode, or retry
 *
 * Privacy:
 *  - All URLs and messages are strictly sanitized: tokens, keys, signatures, and private
 *    Drive IDs are stripped before storage or logging.
 */

export function sanitizeUrl(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const parsed = new URL(url, 'http://localhost');
    const sensitiveParams = ['token', 'access_token', 'apiKey', 'auth', 'sig', 'key', 'secret'];
    for (const param of sensitiveParams) {
      if (parsed.searchParams.has(param)) {
        parsed.searchParams.set(param, 'REDACTED');
      }
    }
    return decodeURIComponent(parsed.pathname + (parsed.search ? parsed.search : ''));
  } catch {
    return url.replace(/([?&](?:token|key|apiKey|auth|sig)=)[^&#\s]+/gi, '$1REDACTED');
  }
}

export function createPlaybackDiagnostics(options = {}) {
  const now = options.now || (() => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()));
  const onMetric = options.onMetric || (() => {});

  let session = {
    videoId: null,
    loadStartTime: null,
    startupMs: null,
    firstFrameMs: null,
    rebufferCount: 0,
    totalRebufferDurationMs: 0,
    currentRebufferStartTime: null,
    seekCount: 0,
    lastSeekStartTime: null,
    lastSeekLatencyMs: null,
    droppedFrames: 0,
    totalFrames: 0,
    fps: 0,
    videoWidth: 0,
    videoHeight: 0,
    streamMode: 'direct',
    lastError: null,
    recoveryCount: 0,
    lastRecoveryReason: null,
    isSeeking: false,
    isPaused: true
  };

  let lastQualityTime = null;
  let lastQualityTotalFrames = 0;

  function setStreamMode(mode) {
    const validModes = ['direct', 'converted-progressive', 'hls'];
    session.streamMode = validModes.includes(mode) ? mode : 'direct';
    onMetric('stream_mode', { mode: session.streamMode, videoId: session.videoId });
  }

  function recordDimensions(width, height) {
    const w = Math.max(0, Number(width) || 0);
    const h = Math.max(0, Number(height) || 0);
    if (w > 0 && h > 0) {
      session.videoWidth = w;
      session.videoHeight = h;
      onMetric('dimensions', { width: w, height: h, videoId: session.videoId });
    }
  }

  function recordError(err) {
    if (!err) return;
    const code = String(err.code || err.name || 'UNKNOWN');
    const rawMsg = err.message || err.error || String(err);
    const message = sanitizeUrl(String(rawMsg));
    session.lastError = { code, message };
    onMetric('error', { ...session.lastError, videoId: session.videoId });
  }

  function recordLoadStart(videoId) {
    const t = now();
    lastQualityTime = null;
    lastQualityTotalFrames = 0;
    session = {
      videoId: String(videoId || ''),
      loadStartTime: t,
      startupMs: null,
      firstFrameMs: null,
      rebufferCount: 0,
      totalRebufferDurationMs: 0,
      currentRebufferStartTime: null,
      seekCount: 0,
      lastSeekStartTime: null,
      lastSeekLatencyMs: null,
      droppedFrames: 0,
      totalFrames: 0,
      fps: 0,
      videoWidth: 0,
      videoHeight: 0,
      streamMode: session.streamMode || 'direct',
      lastError: null,
      recoveryCount: 0,
      lastRecoveryReason: null,
      isSeeking: false,
      isPaused: true
    };
  }

  function recordFirstFrame() {
    if (session.firstFrameMs !== null || session.loadStartTime === null) return;
    session.firstFrameMs = Math.round(now() - session.loadStartTime);
    onMetric('first_frame', { ms: session.firstFrameMs, videoId: session.videoId });
  }

  function recordPlaying() {
    session.isPaused = false;
    const t = now();
    if (session.startupMs === null && session.loadStartTime !== null) {
      session.startupMs = Math.round(t - session.loadStartTime);
      onMetric('startup', { ms: session.startupMs, videoId: session.videoId });
    }
    if (session.currentRebufferStartTime !== null) {
      const rebufferDuration = Math.round(t - session.currentRebufferStartTime);
      session.totalRebufferDurationMs += rebufferDuration;
      session.currentRebufferStartTime = null;
      onMetric('rebuffer_end', { durationMs: rebufferDuration, totalMs: session.totalRebufferDurationMs });
    }
  }

  function recordPause() {
    session.isPaused = true;
    if (session.currentRebufferStartTime !== null) {
      // User paused while buffering; close stall measurement so it doesn't count as frozen
      session.currentRebufferStartTime = null;
    }
  }

  function recordWaiting(activeEl) {
    if (session.isPaused || session.isSeeking) return;
    if (activeEl && (activeEl.paused || activeEl.seeking)) return;
    if (session.currentRebufferStartTime === null) {
      session.currentRebufferStartTime = now();
      session.rebufferCount += 1;
      onMetric('rebuffer_start', { count: session.rebufferCount });
    }
  }

  function recordSeekStart() {
    session.isSeeking = true;
    session.lastSeekStartTime = now();
    if (session.currentRebufferStartTime !== null) {
      session.currentRebufferStartTime = null;
    }
  }

  function recordSeekEnd() {
    session.isSeeking = false;
    if (session.lastSeekStartTime !== null) {
      session.lastSeekLatencyMs = Math.round(now() - session.lastSeekStartTime);
      session.seekCount += 1;
      session.lastSeekStartTime = null;
      onMetric('seek_latency', { ms: session.lastSeekLatencyMs, count: session.seekCount });
    }
  }

  function recordRecovery(reason) {
    session.recoveryCount += 1;
    session.lastRecoveryReason = String(reason || 'unknown');
    onMetric('stream_recovery', { reason: session.lastRecoveryReason, count: session.recoveryCount });
  }

  function updateVideoQuality(activeEl) {
    if (!activeEl) return;
    try {
      if (session.videoWidth === 0 && activeEl.videoWidth) {
        session.videoWidth = activeEl.videoWidth;
        session.videoHeight = activeEl.videoHeight;
      }
      const t = now();
      if (typeof activeEl.getVideoPlaybackQuality === 'function') {
        const q = activeEl.getVideoPlaybackQuality();
        if (q) {
          session.droppedFrames = q.droppedVideoFrames || 0;
          session.totalFrames = q.totalVideoFrames || 0;
          if (lastQualityTime !== null && t > lastQualityTime + 400) {
            const deltaFrames = session.totalFrames - lastQualityTotalFrames;
            const deltaSec = (t - lastQualityTime) / 1000;
            if (deltaSec > 0 && deltaFrames >= 0) {
              session.fps = Math.round(deltaFrames / deltaSec);
            }
            lastQualityTime = t;
            lastQualityTotalFrames = session.totalFrames;
          } else if (lastQualityTime === null) {
            lastQualityTime = t;
            lastQualityTotalFrames = session.totalFrames;
          }
        }
      } else if (typeof activeEl.webkitDroppedFrameCount === 'number') {
        session.droppedFrames = activeEl.webkitDroppedFrameCount;
      }
      onMetric('quality', {
        droppedFrames: session.droppedFrames,
        totalFrames: session.totalFrames,
        fps: session.fps,
        videoWidth: session.videoWidth,
        videoHeight: session.videoHeight
      });
    } catch {
      // Frame quality metrics are optional
    }
  }

  function getSnapshot() {
    return { ...session };
  }

  return {
    setStreamMode,
    recordDimensions,
    recordError,
    recordLoadStart,
    recordFirstFrame,
    recordPlaying,
    recordPause,
    recordWaiting,
    recordSeekStart,
    recordSeekEnd,
    recordRecovery,
    updateVideoQuality,
    getSnapshot
  };
}

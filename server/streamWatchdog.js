'use strict';

/**
 * Shared streaming watchdogs.
 *
 * Both delivery paths can silently hang forever:
 *  - a converted FFmpeg pipe that emits its first media bytes and then stops,
 *  - a direct upstream request that never returns response headers, or returns
 *    a body that stops producing bytes.
 *
 * These helpers are intentionally dependency-free so the timeouts and the
 * byte-range recovery rules can be covered by unit tests without spawning a
 * real HTTP server or FFmpeg.
 */

const DEFAULTS = {
  // No media bytes from FFmpeg for this long after the response started.
  ffmpegInactivityMs: 15000,
  // How long to wait for upstream response headers before giving up.
  upstreamHeaderMs: 15000,
  // No upstream body bytes for this long -> treat as a stall.
  upstreamStallMs: 15000,
  // Byte-range resume attempts inside one client request.
  maxUpstreamRecoveryAttempts: 3
};

const MIN_TIMEOUT_MS = 250;

function positiveInt(value, fallback, min = MIN_TIMEOUT_MS) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

/**
 * Resolve the streaming timeouts from the environment. Every value has a
 * clearly named override and a bounded default.
 */
function resolveStreamTimeouts(env = process.env) {
  const source = env || {};
  return {
    ffmpegInactivityMs: positiveInt(source.FFMPEG_INACTIVITY_TIMEOUT_MS, DEFAULTS.ffmpegInactivityMs),
    upstreamHeaderMs: positiveInt(source.STREAM_UPSTREAM_HEADER_TIMEOUT_MS, DEFAULTS.upstreamHeaderMs),
    upstreamStallMs: positiveInt(source.STREAM_UPSTREAM_STALL_TIMEOUT_MS, DEFAULTS.upstreamStallMs),
    maxUpstreamRecoveryAttempts: positiveInt(source.STREAM_UPSTREAM_MAX_RECOVERY_ATTEMPTS, DEFAULTS.maxUpstreamRecoveryAttempts, 1)
  };
}

/**
 * Build the byte range for a transparent upstream resume.
 *
 * Returns `null` when the offset cannot be expressed safely - when neither the
 * end of the requested range nor the total file size is known. A range guard
 * is what keeps recovery bounded: without a known expected length there is
 * nothing to validate the resumed response against, so the caller must fail
 * the stream instead of guessing a range or retrying blindly.
 *
 * `remaining` is the number of bytes still expected from the current client
 * request (not necessarily the rest of the file).
 */
function buildResumeRange({ rangeStart = 0, bytesDelivered = 0, rangeEnd = null, totalSize = null } = {}) {
  const start = Number(rangeStart);
  const delivered = Number(bytesDelivered);
  const total = Number(totalSize);

  if (!Number.isFinite(start) || start < 0) return null;
  if (!Number.isFinite(delivered) || delivered < 0) return null;

  const resumeStart = start + delivered;
  const knownTotal = Number.isFinite(total) && total > 0 ? total : null;
  const requestedEnd = Number.isFinite(Number(rangeEnd)) && rangeEnd !== null ? Number(rangeEnd) : null;

  if (knownTotal === null && requestedEnd === null) return null;
  if (knownTotal !== null && resumeStart >= knownTotal) return null;

  let resumeEnd;
  if (requestedEnd !== null && requestedEnd >= resumeStart) {
    resumeEnd = knownTotal !== null ? Math.min(requestedEnd, knownTotal - 1) : requestedEnd;
  } else if (knownTotal !== null) {
    resumeEnd = knownTotal - 1;
  } else {
    return null;
  }

  const remaining = resumeEnd - resumeStart + 1;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;

  return {
    header: `bytes=${resumeStart}-${resumeEnd}`,
    start: resumeStart,
    end: resumeEnd,
    remaining,
    total: knownTotal
  };
}

/**
 * True when a resumed response is an exact continuation of what was already
 * delivered. Anything else (a full 200, a shifted range, an unknown length)
 * would corrupt the response the browser is decoding.
 */
function validateResumeResponse({ status, contentRange, contentLength, expectedStart, expectedRemaining, expectedTotal } = {}) {
  if (Number(status) !== 206) return false;
  if (!Number.isFinite(Number(expectedStart)) || !Number.isFinite(Number(expectedRemaining))) return false;
  if (Number(expectedRemaining) <= 0) return false;

  const match = typeof contentRange === 'string'
    ? contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i)
    : null;
  if (!match) return false;

  const returnedStart = Number.parseInt(match[1], 10);
  const returnedEnd = Number.parseInt(match[2], 10);
  const returnedTotal = match[3] === '*' ? null : Number.parseInt(match[3], 10);
  if (!Number.isFinite(returnedStart) || !Number.isFinite(returnedEnd)) return false;
  if (returnedStart !== Number(expectedStart)) return false;
  if (returnedEnd < returnedStart) return false;
  if (returnedEnd - returnedStart + 1 !== Number(expectedRemaining)) return false;

  if (Number.isFinite(Number(expectedTotal)) && Number(expectedTotal) > 0 && returnedTotal !== Number(expectedTotal)) return false;

  if (contentLength !== undefined && contentLength !== null && contentLength !== '') {
    const length = Number(contentLength);
    if (!Number.isFinite(length) || length !== Number(expectedRemaining)) return false;
  }

  return true;
}

/**
 * A one-shot watchdog that is re-armed every time activity happens. It never
 * runs after `stop()`, which is what prevents a killed process from timing out
 * again while the caller is cleaning up.
 */
function createInactivityWatchdog({
  timeoutMs,
  onTimeout,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  const delay = positiveInt(timeoutMs, DEFAULTS.ffmpegInactivityMs, 1);
  let timer = null;
  let stopped = false;
  let timeouts = 0;

  const clear = () => {
    if (timer) {
      clearTimer(timer);
      timer = null;
    }
  };

  const arm = () => {
    clear();
    if (stopped) return;
    timer = setTimer(() => {
      timer = null;
      if (stopped) return;
      timeouts += 1;
      stopped = true;
      onTimeout();
    }, delay);
  };

  return {
    start: arm,
    bump: arm,
    stop: () => {
      stopped = true;
      clear();
    },
    get active() {
      return timer !== null;
    },
    get timeouts() {
      return timeouts;
    },
    get timeoutMs() {
      return delay;
    }
  };
}

module.exports = {
  DEFAULTS,
  resolveStreamTimeouts,
  buildResumeRange,
  validateResumeResponse,
  createInactivityWatchdog
};

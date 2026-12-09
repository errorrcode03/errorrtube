/**
 * Bounded stall-recovery policy for the video player.
 *
 * A stall is one uninterrupted run of "no media data arriving while the user
 * wants to play". Inside a stall episode the player may reopen the stream a
 * small, fixed number of times. Only two things end an episode:
 *
 *  - playback demonstrably resumes (the playhead advances past the stall
 *    position), or
 *  - a deliberate user action (seek, retry, track switch, pause, new video)
 *    starts a new episode.
 *
 * Internal recovery seeks must never reset the attempt budget themselves;
 * that is what allowed a permanently broken converted stream to retry forever
 * while the spinner stayed up.
 */

export const STALL_RECOVERY_MAX_ATTEMPTS = 3;
export const STALL_RECOVERY_BASE_DELAY_MS = 3500;
export const STALL_RECOVERY_ATTEMPT_DELAY_MS = 2500;
export const STALL_RECOVERY_MAX_DELAY_MS = 10000;
// Extra short re-checks while our own recovery seek is still resolving. These
// never consume an attempt, but they are capped by the caller so a hung seek
// still terminates.
export const STALL_RECOVERY_RECHECK_MS = 1500;
export const STALL_RECOVERY_MAX_RECHECKS = 2;
export const STALL_STARTUP_GRACE_MS = 10000;
export const STALL_PROGRESS_GRACE_MS = 4000;
export const STALL_MAX_GRACE_MS = 12000;
export const STALL_MAX_PROGRESS_RECHECKS = 6;
// How far the playhead must move before we believe media is really advancing.
export const STALL_RESUME_ADVANCE_SECONDS = 0.25;

export const STALLED_ERROR_CODE = 'STREAM_STALLED';

/**
 * Back off slightly on each attempt but stay inside a bounded window, so the
 * first retry is quick and a repeated stall does not hammer the host.
 */
export function stallRecoveryDelayMs(attempt) {
  const normalized = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(
    STALL_RECOVERY_MAX_DELAY_MS,
    STALL_RECOVERY_BASE_DELAY_MS + normalized * STALL_RECOVERY_ATTEMPT_DELAY_MS
  );
}

export function createStallRecoveryState({ maxAttempts = STALL_RECOVERY_MAX_ATTEMPTS } = {}) {
  return {
    maxAttempts: Number.isFinite(maxAttempts) && maxAttempts > 0
      ? Math.floor(maxAttempts)
      : STALL_RECOVERY_MAX_ATTEMPTS,
    // Bumped on every transition that invalidates an in-flight timer. Timers
    // capture the nonce they were armed with and bail out when it changed.
    nonce: 0,
    episode: 0,
    attempts: 0,
    stalledAt: null,
    awaitingResume: false,
    terminal: false
  };
}

function bump(state) {
  state.nonce += 1;
  return state.nonce;
}

/**
 * Start a fresh recovery episode. Used by user-initiated seeks/retries and by
 * confirmed playback resumption - never by an internal recovery retry.
 */
export function beginRecoveryEpisode(state, { stalledAt = null, reason = 'user' } = {}) {
  state.episode += 1;
  state.attempts = 0;
  state.awaitingResume = false;
  state.terminal = false;
  state.stalledAt = Number.isFinite(stalledAt) ? stalledAt : null;
  state.reason = reason;
  bump(state);
  return state;
}

/** Record where the stream last stalled without touching the budget. */
export function noteStalledPosition(state, { stalledAt } = {}) {
  if (Number.isFinite(stalledAt)) state.stalledAt = stalledAt;
  return state.stalledAt;
}

export function isStallRecoveryExhausted(state) {
  return state.attempts >= state.maxAttempts;
}

/**
 * Reserve the next recovery attempt for the current episode.
 *
 * Returns `{ attempt, delayMs, nonce }`, or `null` when the budget is spent -
 * the caller must then surface the terminal STREAM_STALLED error instead of
 * reconnecting again.
 */
export function nextRecoveryAttempt(state, { stalledAt = null } = {}) {
  if (Number.isFinite(stalledAt)) state.stalledAt = stalledAt;
  if (isStallRecoveryExhausted(state)) {
    state.terminal = true;
    state.awaitingResume = false;
    bump(state);
    return null;
  }
  state.attempts += 1;
  state.awaitingResume = true;
  state.terminal = false;
  return {
    attempt: state.attempts,
    maxAttempts: state.maxAttempts,
    delayMs: stallRecoveryDelayMs(state.attempts),
    nonce: bump(state)
  };
}

/** Mark the in-flight recovery source as no longer pending (e.g. it errored). */
export function settleRecoveryAttempt(state) {
  if (!state.awaitingResume) return false;
  state.awaitingResume = false;
  bump(state);
  return true;
}

/**
 * Only real playhead movement proves playback recovered. `play`, `playing`,
 * `canplay` and `progress` events all fire for a stream that buffers and then
 * dies again, so they must not reset the budget on their own.
 */
export function confirmPlaybackResumed(
  state,
  currentTime,
  { epsilon = STALL_RESUME_ADVANCE_SECONDS, stalledAt = null } = {}
) {
  if (state.terminal) return false;
  const observed = Number(currentTime);
  if (!Number.isFinite(observed)) return false;
  const baseline = Number.isFinite(stalledAt)
    ? stalledAt
    : state.stalledAt;

  if (Number.isFinite(baseline) && observed - baseline > epsilon) {
    beginRecoveryEpisode(state, { stalledAt: null, reason: 'resumed' });
    return true;
  }
  return false;
}

export const STALL_SWEEP = {
  STALE: 'stale',
  PAUSED: 'paused',
  RESUMED: 'resumed',
  RECHECK: 'recheck',
  RETRY: 'retry',
  TERMINAL: 'terminal'
};

/**
 * Where to reconnect from. The small forward nudge avoids landing exactly on
 * the fragment the source got stuck on.
 */
export function recoveryRetryPosition(position, duration) {
  const base = Number.isFinite(position) && position > 0 ? position : 0;
  const total = Number.isFinite(duration) ? duration : 0;
  return total > 1
    ? Math.min(base + 0.15, total - 0.2)
    : base + 0.15;
}

/**
 * One watchdog sweep of the current stall episode. This is the single place
 * that decides whether a stall is over, still loading, worth another bounded
 * reconnect, or terminal - so direct and converted streams share one policy.
 *
 * Returns `{ action }`:
 *  - `stale`    - no usable position, ignore
 *  - `paused`   - deliberate pause, end the episode
 *  - `resumed`  - real playhead movement, budget already reset
 *  - `recheck`  - our replacement request is still resolving
 *  - `retry`    - reconnect from `retryPosition` (budget consumed)
 *  - `terminal` - budget exhausted, surface STREAM_STALLED
 */
export function evaluateStallSweep(state, {
  position,
  duration = 0,
  readyState = 4,
  seeking = false,
  paused = false,
  rechecks = 0
} = {}) {
  if (paused) return { action: STALL_SWEEP.PAUSED };
  if (!Number.isFinite(position)) return { action: STALL_SWEEP.STALE };

  if (confirmPlaybackResumed(state, position)) {
    return { action: STALL_SWEEP.RESUMED, position };
  }

  if (
    isStallRecoveryPending(state) &&
    rechecks < STALL_RECOVERY_MAX_RECHECKS &&
    (seeking || readyState < 2)
  ) {
    return { action: STALL_SWEEP.RECHECK, position, rechecks: rechecks + 1 };
  }

  const budget = nextRecoveryAttempt(state, { stalledAt: position });
  if (!budget) {
    return { action: STALL_SWEEP.TERMINAL, position, maxAttempts: state.maxAttempts };
  }

  return {
    action: STALL_SWEEP.RETRY,
    position,
    attempt: budget.attempt,
    maxAttempts: budget.maxAttempts,
    delayMs: budget.delayMs,
    retryPosition: recoveryRetryPosition(position, duration)
  };
}

/**
 * A short buffer hiccup, an intentional pause or a user seek is not a stall.
 * Clearing only the spinner must not throw away the attempt budget of an
 * in-flight recovery, so those callers use `settleRecoveryAttempt`/episode
 * resets explicitly instead of this helper.
 */
export function isStallRecoveryPending(state) {
  return Boolean(state.awaitingResume) && !state.terminal;
}

/**
 * Prevents the watchdog from aborting a healthy stream while FFmpeg is still
 * starting up or while media bytes are actively arriving (`progress` events).
 */
export function shouldDeferStallSweep({
  isConverted = false,
  readyState = 0,
  sourceElapsedMs = 0,
  sinceLastProgressMs = Infinity,
  stallElapsedMs = 0,
  graceRechecks = 0
} = {}) {
  if (graceRechecks >= STALL_MAX_PROGRESS_RECHECKS) return false;
  if (stallElapsedMs >= STALL_MAX_GRACE_MS) return false;
  if (isConverted && readyState === 0 && sourceElapsedMs < STALL_STARTUP_GRACE_MS) {
    return true;
  }
  if (sinceLastProgressMs < STALL_PROGRESS_GRACE_MS) {
    return true;
  }
  return false;
}

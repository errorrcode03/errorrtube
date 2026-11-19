import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStallRecoveryState,
  beginRecoveryEpisode,
  noteStalledPosition,
  evaluateStallSweep,
  confirmPlaybackResumed,
  settleRecoveryAttempt,
  isStallRecoveryPending,
  recoveryRetryPosition,
  stallRecoveryDelayMs,
  STALL_RECOVERY_MAX_ATTEMPTS,
  STALL_RESUME_ADVANCE_SECONDS,
  STALL_SWEEP,
  STALLED_ERROR_CODE
} from './stallRecovery.js';

/**
 * Mirrors the player watchdog: one sweep per timer tick. The player only
 * performs side effects for the returned action; all of the bounded-retry
 * policy lives in the module under test.
 */
function runStallEpisode({
  duration = 600,
  startPosition = 120,
  playheadOnRetry = (decision) => decision.retryPosition,
  advancesAfterRetries = Infinity,
  maxSweeps = 40
}) {
  const state = createStallRecoveryState();
  const observed = {
    attempts: [],
    recoveryPositions: [],
    spinner: true,
    error: null,
    isLoading: true,
    playhead: startPosition,
    sweeps: 0
  };

  let rechecks = 0;
  for (let sweep = 0; sweep < maxSweeps; sweep += 1) {
    if (observed.error) break;
    observed.sweeps += 1;

    const decision = evaluateStallSweep(state, {
      position: observed.playhead,
      duration,
      readyState: observed.isLoading ? 1 : 4,
      seeking: observed.isLoading,
      paused: false,
      rechecks
    });

    switch (decision.action) {
      case STALL_SWEEP.STALE:
        assert.fail('player must always have a usable position in this scenario');
        break;
      case STALL_SWEEP.PAUSED:
        observed.spinner = false;
        return observed;
      case STALL_SWEEP.RESUMED:
        observed.isLoading = false;
        observed.spinner = false;
        return observed;
      case STALL_SWEEP.RECHECK:
        rechecks = decision.rechecks;
        continue;
      case STALL_SWEEP.TERMINAL:
        observed.error = { code: STALLED_ERROR_CODE, position: decision.position };
        observed.isLoading = false;
        observed.spinner = false;
        return observed;
      case STALL_SWEEP.RETRY: {
        rechecks = 0;
        observed.attempts.push(decision.attempt);
        observed.recoveryPositions.push(decision.retryPosition);
        observed.isLoading = true;
        observed.spinner = true;
        // The browser re-opens the media request at the retry position. A
        // stream that never resumes stays there; a healthy one plays on.
        observed.playhead = playheadOnRetry(decision);
        if (observed.attempts.length >= advancesAfterRetries) {
          observed.playhead += 5;
        }
        break;
      }
      default:
        assert.fail(`unexpected decision ${decision.action}`);
    }
  }
  return observed;
}

test('1. a converted stream that never resumes retries a bounded number of times, then shows STREAM_STALLED with the spinner stopped', () => {
  const result = runStallEpisode({ startPosition: 187.4 });

  assert.deepEqual(result.attempts, [1, 2, 3]);
  assert.equal(result.attempts.length, STALL_RECOVERY_MAX_ATTEMPTS);
  assert.equal(result.error.code, STALLED_ERROR_CODE);
  // The reconnect nudge accumulates slightly, but the saved position is kept.
  assert.ok(Math.abs(result.error.position - 187.4) < 1, `expected ~187.4s, got ${result.error.position}`);
  assert.equal(result.spinner, false);
  assert.equal(result.isLoading, false);
  assert.ok(result.sweeps <= 15, 'the stall must terminate quickly, not loop forever');
});

test('2. a converted stream that resumes after a retry reconnects from the saved position and only then resets the budget', () => {
  const result = runStallEpisode({
    startPosition: 300,
    // The first retry reconnects at the saved position and the stream plays on.
    advancesAfterRetries: 1
  });

  assert.equal(result.attempts.length, 1);
  // Reconnects from the saved playback position (~300s), not from 0.
  assert.ok(Math.abs(result.recoveryPositions[0] - 300) < 1, `expected ~300s, got ${result.recoveryPositions[0]}`);
  assert.equal(result.error, null);
  assert.equal(result.spinner, false);
});

test('converted recovery keeps the retry count while the replacement request is still loading', () => {
  const state = createStallRecoveryState();
  const first = evaluateStallSweep(state, { position: 42, duration: 600, readyState: 1, seeking: true });
  assert.equal(first.action, STALL_SWEEP.RETRY);
  assert.equal(first.attempt, 1);

  // Metadata has not arrived yet: re-check without burning an attempt.
  const second = evaluateStallSweep(state, { position: 42, duration: 600, readyState: 0, seeking: true, rechecks: 0 });
  assert.equal(second.action, STALL_SWEEP.RECHECK);
  assert.equal(state.attempts, 1);

  // Re-checks are capped, so a hung request still reaches a bounded outcome.
  const capped = evaluateStallSweep(state, { position: 42, duration: 600, readyState: 0, seeking: true, rechecks: 2 });
  assert.equal(capped.action, STALL_SWEEP.RETRY);
  assert.equal(capped.attempt, 2);
});

test('3. a direct stream stall recovers from the saved byte offset and keeps the attempt count per episode', () => {
  const state = createStallRecoveryState();
  const position = 512.75;
  noteStalledPosition(state, { stalledAt: position });

  const decision = evaluateStallSweep(state, { position, duration: 1200, readyState: 2, seeking: false });
  assert.equal(decision.action, STALL_SWEEP.RETRY);
  assert.equal(decision.attempt, 1);
  // Direct recovery restarts just after the stall offset, so the restored
  // playhead lands on the saved position instead of 0.
  assert.ok(decision.retryPosition > position && decision.retryPosition - position < 1);

  assert.equal(confirmPlaybackResumed(state, position + 0.1), false, 'a 0.1s difference is not proof of playback');
  assert.equal(state.attempts, 1, 'the attempt count survives until playback really advances');
  assert.equal(confirmPlaybackResumed(state, position + 1.5), true, 'real progress resets the budget');
  assert.equal(state.attempts, 0);
  assert.equal(state.episode, 1, 'confirmed resumption opens the next episode');
});

test('4. internal recovery seeks never reset the attempt budget; a user seek starts a new episode', () => {
  const state = createStallRecoveryState();
  const a = evaluateStallSweep(state, { position: 10, duration: 600, readyState: 4 });
  const b = evaluateStallSweep(state, { position: 10, duration: 600, readyState: 4 });
  const c = evaluateStallSweep(state, { position: 10, duration: 600, readyState: 4 });
  assert.deepEqual([a.attempt, b.attempt, c.attempt], [1, 2, 3]);

  // An internal retry (what performSeek(recovery) used to do) must not clear it.
  const stillBounded = evaluateStallSweep(state, { position: 10, duration: 600, readyState: 4 });
  assert.equal(stillBounded.action, STALL_SWEEP.TERMINAL);
  assert.equal(stillBounded.maxAttempts, STALL_RECOVERY_MAX_ATTEMPTS);

  // A user seek is a clear new playback action and reopens the budget.
  beginRecoveryEpisode(state, { stalledAt: 90, reason: 'user-seek' });
  const afterUserSeek = evaluateStallSweep(state, { position: 90, duration: 600, readyState: 4 });
  assert.equal(afterUserSeek.action, STALL_SWEEP.RETRY);
  assert.equal(afterUserSeek.attempt, 1);
});

test('5a. a short buffering event (playhead keeps moving) is not a terminal stall', () => {
  const state = createStallRecoveryState();
  const first = evaluateStallSweep(state, { position: 75, duration: 600, readyState: 2 });
  assert.equal(first.action, STALL_SWEEP.RETRY);
  assert.equal(state.attempts, 1);

  // Buffered data arrives and playback continues: no terminal error.
  const resolved = evaluateStallSweep(state, { position: 76, duration: 600, readyState: 4 });
  assert.equal(resolved.action, STALL_SWEEP.RESUMED);
  assert.equal(state.terminal, false);
  assert.equal(state.attempts, 0);
});

test('5b. a user pause is not a stall and cancels recovery without an error', () => {
  const state = createStallRecoveryState();
  const decision = evaluateStallSweep(state, { position: 88, duration: 600, readyState: 1, paused: true });
  assert.equal(decision.action, STALL_SWEEP.PAUSED);
  assert.equal(state.attempts, 0);
  assert.equal(state.terminal, false);
});

test('5c. a user seek does not consume the stall budget or raise an error once playback resumes', () => {
  const state = createStallRecoveryState();
  // A user seek is handled before the watchdog is armed; a sweep that races
  // with it must not treat the `seeking` state as a failed internal retry.
  const decision = evaluateStallSweep(state, { position: 220, duration: 600, readyState: 1, seeking: true });
  assert.equal(decision.action, STALL_SWEEP.RETRY);
  assert.equal(state.terminal, false);
  assert.equal(state.attempts, 1);

  // Playback resumes after the seek: budget resets only then.
  assert.equal(confirmPlaybackResumed(state, 221.5), true);
  assert.equal(state.attempts, 0);
  assert.equal(state.terminal, false);
});

test('6a. normal playback never enters a stall episode', () => {
  const state = createStallRecoveryState();
  assert.equal(confirmPlaybackResumed(state, 10), false);
  assert.equal(confirmPlaybackResumed(state, 40), false);
  assert.equal(state.attempts, 0);
  assert.equal(state.episode, 0);
  assert.equal(state.terminal, false);
  assert.equal(isStallRecoveryPending(state), false);
});

test('6b. normal playback is untouched by retry timing helpers', () => {
  assert.equal(stallRecoveryDelayMs(0), 3500);
  assert.equal(stallRecoveryDelayMs(1), 6000);
  assert.equal(stallRecoveryDelayMs(2), 8500);
  assert.equal(stallRecoveryDelayMs(99), 10000, 'delay is capped');
  assert.equal(recoveryRetryPosition(0, 0), 0.15);
  assert.equal(recoveryRetryPosition(599.95, 600), 599.8, 'never past the media end');
  assert.ok(STALL_RESUME_ADVANCE_SECONDS > 0);
});

test('settling a failed recovery attempt keeps the attempt budget intact', () => {
  const state = createStallRecoveryState();
  evaluateStallSweep(state, { position: 5, duration: 600, readyState: 1 });
  assert.equal(isStallRecoveryPending(state), true);

  assert.equal(settleRecoveryAttempt(state), true);
  assert.equal(isStallRecoveryPending(state), false);
  assert.equal(state.attempts, 1, 'a failed source must not refund the attempt');
  assert.equal(settleRecoveryAttempt(state), false);
});

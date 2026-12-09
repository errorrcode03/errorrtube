/**
 * Focused regression coverage for streaming watchdogs:
 *
 * - FFmpeg emits initial media bytes and then stops: the attempt is terminated
 *   within the configured inactivity window, the response is failed, and the
 *   terminal callback releases the transcode slot.
 * - FFmpeg never produces media bytes: startup timeout only (retryable), no
 *   terminal callback, no half-sent response.
 * - A healthy progressive response still completes normally.
 * - Upstream byte-range recovery resumes at the exact delivered offset, and an
 *   unknown content length never produces an invalid range or a blind retry.
 * - The timeouts are configurable and bounded.
 */

const assert = require('assert');
const { EventEmitter } = require('events');

const {
  resolveStreamTimeouts,
  buildResumeRange,
  validateResumeResponse,
  createInactivityWatchdog,
  attachBackpressureAwareUpstream,
  DEFAULTS
} = require('../streamWatchdog');
const { runProgressiveAttempt } = require('../progressiveTranscode');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createFakeSpawn() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stdout.paused = false;
  proc.stdout.pause = () => { proc.stdout.paused = true; };
  proc.stdout.resume = () => { proc.stdout.paused = false; };
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.killSignal = null;
  proc.kill = (signal) => {
    proc.killed = true;
    proc.killSignal = signal;
    return true;
  };
  const calls = { count: 0, command: null, args: null };
  const spawn = (command, args) => {
    calls.count += 1;
    calls.command = command;
    calls.args = args;
    return proc;
  };
  return { proc, spawn, calls };
}

function createFakeResponse() {
  const res = new EventEmitter();
  res.headers = {};
  res.statusCode = 0;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.chunks = [];
  res.status = (code) => { res.statusCode = code; return res; };
  res.setHeader = (name, value) => { res.headers[String(name).toLowerCase()] = value; return res; };
  res.getHeader = (name) => res.headers[String(name).toLowerCase()];
  res.flushHeaders = () => { res.headersSent = true; };
  res.write = (chunk) => {
    res.headersSent = true;
    res.chunks.push(Buffer.from(chunk));
    return true;
  };
  res.end = () => { res.writableEnded = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

// Minimal fragmented-MP4 header: 'ftyp' at offset 4 plus an 'moof' box.
const MEDIA_HEADER = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x6f, 0x6f, 0x66
]);

async function testProgressiveInactivityTerminatesAndReleasesSlot() {
  const { proc, spawn, calls } = createFakeSpawn();
  const res = createFakeResponse();
  const terminal = [];
  let activeSlots = 1;
  const startedAt = Date.now();

  const promise = runProgressiveAttempt({
    command: 'fake-ffmpeg',
    args: ['-i', 'input'],
    res,
    spawn,
    startupTimeoutMs: 2000,
    inactivityTimeoutMs: 80,
    onTerminal: (result) => {
      terminal.push(result);
      activeSlots = Math.max(0, activeSlots - 1);
    }
  });

  assert.strictEqual(calls.count, 1, 'FFmpeg must be spawned once');
  assert.strictEqual(calls.command, 'fake-ffmpeg', 'the configured command must be used');

  // Initial media bytes arrive, then FFmpeg goes silent forever.
  proc.stdout.emit('data', MEDIA_HEADER);
  assert.strictEqual(res.headersSent, true, 'headers must be committed once media bytes arrive');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.headers['content-type'], 'video/mp4');
  assert.strictEqual(res.headers['x-errorrtube-transcode-mode'], 'progressive');
  assert.strictEqual(res.chunks.length, 1, 'the initial bytes must reach the client');

  const result = await promise;
  const elapsed = Date.now() - startedAt;

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'ffmpeg-inactivity');
  assert.strictEqual(result.headersSent, true, 'the failure happened after the response started');
  assert.strictEqual(proc.killed, true, 'the silent FFmpeg process must be killed');
  assert.strictEqual(proc.killSignal, 'SIGKILL');
  assert.strictEqual(res.destroyed, true, 'the failed stream must be closed so the browser can recover');
  assert.strictEqual(activeSlots, 0, 'the transcode slot must be released');
  assert.strictEqual(terminal.length, 1, 'onTerminal must run exactly once');
  assert.ok(elapsed >= 80, `must wait for the configured inactivity window (waited ${elapsed}ms)`);
  assert.ok(elapsed < 1000, `must not hang past the inactivity window (waited ${elapsed}ms)`);
}

async function testProgressiveStartupTimeoutStaysRetryable() {
  const { proc, spawn } = createFakeSpawn();
  const res = createFakeResponse();
  let terminalCalls = 0;

  const promise = runProgressiveAttempt({
    command: 'fake-ffmpeg',
    args: [],
    res,
    spawn,
    startupTimeoutMs: 60,
    inactivityTimeoutMs: 80,
    onTerminal: () => { terminalCalls += 1; }
  });

  const result = await promise;

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'startup-timeout');
  assert.strictEqual(result.headersSent, undefined, 'no response has started yet');
  assert.strictEqual(res.headersSent, false, 'no headers must be sent before media bytes arrive');
  assert.strictEqual(proc.killed, true);
  assert.strictEqual(terminalCalls, 0, 'a pre-header failure stays retryable (encoder fallback)');
}

async function testProgressiveHealthyStreamCompletes() {
  const { proc, spawn } = createFakeSpawn();
  const res = createFakeResponse();

  const promise = runProgressiveAttempt({
    command: 'fake-ffmpeg',
    args: [],
    res,
    spawn,
    startupTimeoutMs: 500,
    inactivityTimeoutMs: 80,
    onTerminal: () => assert.fail('a successful stream must not release through the terminal path')
  });

  proc.stdout.emit('data', MEDIA_HEADER);
  proc.stdout.emit('data', Buffer.from([1, 2, 3, 4]));
  proc.emit('close', 0);

  const result = await promise;
  assert.deepStrictEqual(result, { ok: true });
  assert.strictEqual(res.writableEnded, true, 'a clean finish ends the response');
  assert.strictEqual(res.destroyed, false);
  assert.strictEqual(res.chunks.length, 2);
  assert.strictEqual(proc.killed, false, 'a completed FFmpeg process must not be killed');
}

function testDirectResumeRangeKeepsByteOffset() {
  const total = 10_000_000;

  // Client requested the whole file, 1 MiB already reached the browser.
  const resume = buildResumeRange({ rangeStart: 0, bytesDelivered: 1_048_576, rangeEnd: total - 1, totalSize: total });
  assert.strictEqual(resume.header, `bytes=1048576-${total - 1}`);
  assert.strictEqual(resume.remaining, total - 1_048_576);

  // The resumed response is an exact continuation: accepted, position kept.
  assert.strictEqual(validateResumeResponse({
    status: 206,
    contentRange: `bytes 1048576-${total - 1}/${total}`,
    contentLength: String(total - 1_048_576),
    expectedStart: resume.start,
    expectedRemaining: resume.remaining,
    expectedTotal: total
  }), true);

  // A full 200 or a shifted range would corrupt the media response.
  assert.strictEqual(validateResumeResponse({
    status: 200,
    contentRange: `bytes 0-${total - 1}/${total}`,
    contentLength: String(total),
    expectedStart: resume.start,
    expectedRemaining: resume.remaining,
    expectedTotal: total
  }), false);
  assert.strictEqual(validateResumeResponse({
    status: 206,
    contentRange: `bytes 0-${total - 1}/${total}`,
    contentLength: String(total),
    expectedStart: resume.start,
    expectedRemaining: resume.remaining,
    expectedTotal: total
  }), false);
  assert.strictEqual(validateResumeResponse({
    status: 206,
    contentRange: `bytes 1048576-${total - 1}/${total}`,
    contentLength: '123',
    expectedStart: resume.start,
    expectedRemaining: resume.remaining,
    expectedTotal: total
  }), false);

  // A bounded partial request never resumes past its own end.
  const partial = buildResumeRange({ rangeStart: 1000, bytesDelivered: 500, rangeEnd: 2000, totalSize: total });
  assert.strictEqual(partial.header, 'bytes=1500-2000');
  assert.strictEqual(partial.remaining, 501);
}

function testUnknownLengthNeverBuildsRange() {
  // Unknown total and unknown range end: refuse to build a range, so the
  // gateway fails the stream instead of retrying without a bound.
  assert.strictEqual(buildResumeRange({ rangeStart: 0, bytesDelivered: 4096, rangeEnd: null, totalSize: null }), null);
  assert.strictEqual(buildResumeRange({ rangeStart: 0, bytesDelivered: 4096, rangeEnd: undefined, totalSize: 0 }), null);
  assert.strictEqual(buildResumeRange({ rangeStart: 0, bytesDelivered: 4096, rangeEnd: NaN, totalSize: NaN }), null);

  // Everything was already delivered: nothing to resume.
  assert.strictEqual(buildResumeRange({ rangeStart: 0, bytesDelivered: 500, rangeEnd: 499, totalSize: 500 }), null);
  assert.strictEqual(buildResumeRange({ rangeStart: 0, bytesDelivered: 500, rangeEnd: null, totalSize: 500 }), null);

  // A known range end is enough to build a validatable continuation even when
  // the upstream did not report the file size.
  const ranged = buildResumeRange({ rangeStart: 0, bytesDelivered: 100, rangeEnd: 999, totalSize: null });
  assert.strictEqual(ranged.header, 'bytes=100-999');
  assert.strictEqual(ranged.remaining, 900);
  assert.strictEqual(validateResumeResponse({
    status: 206,
    contentRange: 'bytes 100-999/*',
    contentLength: '900',
    expectedStart: ranged.start,
    expectedRemaining: ranged.remaining,
    expectedTotal: null
  }), true);
}

async function testInactivityWatchdogResetsAndStops() {
  let fired = 0;
  const watchdog = createInactivityWatchdog({ timeoutMs: 50, onTimeout: () => { fired += 1; } });
  watchdog.start();
  await sleep(25);
  watchdog.bump();
  await sleep(35);
  assert.strictEqual(fired, 0, 'activity must reset the inactivity window');
  await sleep(60);
  assert.strictEqual(fired, 1, 'the watchdog fires once after real inactivity');
  assert.strictEqual(watchdog.timeouts, 1);
  assert.strictEqual(watchdog.active, false);

  const second = createInactivityWatchdog({ timeoutMs: 40, onTimeout: () => { fired += 1; } });
  second.start();
  second.stop();
  await sleep(80);
  assert.strictEqual(fired, 1, 'a stopped watchdog never fires');

  // Backpressure pauses the timer without stopping it; draining re-arms it.
  const third = createInactivityWatchdog({ timeoutMs: 50, onTimeout: () => { fired += 1; } });
  third.start();
  third.pause();
  await sleep(90);
  assert.strictEqual(fired, 1, 'a paused watchdog must not count backpressure as inactivity');
  third.resume();
  await sleep(80);
  assert.strictEqual(fired, 2, 'draining resumes the inactivity window');
}

function testStreamTimeoutsAreConfigurableAndBounded() {
  const defaults = resolveStreamTimeouts({});
  assert.strictEqual(defaults.ffmpegInactivityMs, DEFAULTS.ffmpegInactivityMs);
  assert.strictEqual(defaults.upstreamHeaderMs, DEFAULTS.upstreamHeaderMs);
  assert.strictEqual(defaults.upstreamStallMs, DEFAULTS.upstreamStallMs);
  assert.strictEqual(defaults.backpressureMs, DEFAULTS.backpressureMs);
  assert.strictEqual(defaults.maxUpstreamRecoveryAttempts, DEFAULTS.maxUpstreamRecoveryAttempts);

  const configured = resolveStreamTimeouts({
    FFMPEG_INACTIVITY_TIMEOUT_MS: '9000',
    STREAM_UPSTREAM_HEADER_TIMEOUT_MS: '4000',
    STREAM_UPSTREAM_STALL_TIMEOUT_MS: '12000',
    STREAM_BACKPRESSURE_TIMEOUT_MS: '60000',
    STREAM_UPSTREAM_MAX_RECOVERY_ATTEMPTS: '2'
  });
  assert.strictEqual(configured.ffmpegInactivityMs, 9000);
  assert.strictEqual(configured.upstreamHeaderMs, 4000);
  assert.strictEqual(configured.upstreamStallMs, 12000);
  assert.strictEqual(configured.backpressureMs, 60000);
  assert.strictEqual(configured.maxUpstreamRecoveryAttempts, 2);

  const invalid = resolveStreamTimeouts({
    FFMPEG_INACTIVITY_TIMEOUT_MS: 'not-a-number',
    STREAM_UPSTREAM_HEADER_TIMEOUT_MS: '-5',
    STREAM_UPSTREAM_STALL_TIMEOUT_MS: '0',
    STREAM_BACKPRESSURE_TIMEOUT_MS: '0',
    STREAM_UPSTREAM_MAX_RECOVERY_ATTEMPTS: '0'
  });
  assert.strictEqual(invalid.ffmpegInactivityMs, DEFAULTS.ffmpegInactivityMs);
  assert.strictEqual(invalid.upstreamHeaderMs, DEFAULTS.upstreamHeaderMs);
  assert.strictEqual(invalid.upstreamStallMs, DEFAULTS.upstreamStallMs);
  assert.strictEqual(invalid.backpressureMs, DEFAULTS.backpressureMs);
  assert.strictEqual(invalid.maxUpstreamRecoveryAttempts, DEFAULTS.maxUpstreamRecoveryAttempts);
}

async function testProgressiveBackpressureDoesNotTriggerInactivity() {
  const { proc, spawn } = createFakeSpawn();
  const res = createFakeResponse();
  res.write = (chunk) => {
    res.headersSent = true;
    res.chunks.push(Buffer.from(chunk));
    return false;
  };

  const promise = runProgressiveAttempt({
    command: 'fake-ffmpeg',
    args: [],
    res,
    spawn,
    startupTimeoutMs: 500,
    inactivityTimeoutMs: 40,
    backpressureTimeoutMs: 500,
    onTerminal: () => assert.fail('backpressure alone must not release the transcode slot')
  });

  proc.stdout.emit('data', MEDIA_HEADER);
  await sleep(120);
  assert.strictEqual(proc.killed, false, 'a paused response must not be treated as FFmpeg inactivity');
  assert.strictEqual(proc.stdout.paused, true, 'stdout pauses while the client is not reading');

  res.emit('drain');
  assert.strictEqual(proc.stdout.paused, false, 'draining resumes stdout');
  proc.stdout.emit('data', Buffer.from([1, 2, 3]));
  proc.emit('close', 0);

  const result = await promise;
  assert.deepStrictEqual(result, { ok: true });
}

async function testProgressiveBackpressureTimeoutIsBounded() {
  const { proc, spawn } = createFakeSpawn();
  const res = createFakeResponse();
  res.write = () => { res.headersSent = true; return false; };

  const promise = runProgressiveAttempt({
    command: 'fake-ffmpeg',
    args: [],
    res,
    spawn,
    startupTimeoutMs: 500,
    inactivityTimeoutMs: 1000,
    backpressureTimeoutMs: 50
  });

  proc.stdout.emit('data', MEDIA_HEADER);
  const result = await promise;
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'client-backpressure-timeout');
  assert.strictEqual(proc.killed, true, 'a client that never drains eventually releases the slot');
}

async function testUpstreamPumpPausesStallWatchdogOnBackpressure() {
  const upstream = new EventEmitter();
  upstream.paused = false;
  upstream.pause = () => { upstream.paused = true; };
  upstream.resume = () => { upstream.paused = false; };

  const res = createFakeResponse();
  let allowWrite = false;
  res.writableNeedDrain = false;
  res.write = (chunk) => {
    res.chunks.push(Buffer.from(chunk));
    res.writableNeedDrain = !allowWrite;
    return allowWrite;
  };

  let stalls = 0;
  let ends = 0;
  const pump = attachBackpressureAwareUpstream({
    upstreamStream: upstream,
    res,
    stallTimeoutMs: 45,
    onStall: () => { stalls += 1; },
    onEnd: () => { ends += 1; },
    onError: (err) => assert.fail(`unexpected error: ${err.message}`)
  });

  // First chunk triggers downstream backpressure: upstream must pause and the
  // stall watchdog must not fire even after 120ms (> 45ms stall window).
  upstream.emit('data', Buffer.from('chunk-1'));
  assert.strictEqual(upstream.paused, true);
  assert.strictEqual(pump.backpressured, true);
  await sleep(120);
  assert.strictEqual(stalls, 0, 'downstream backpressure must not be reported as an upstream stall');

  // Once the client drains, upstream resumes and a genuine stall (no data) is
  // detected within the configured stall window.
  allowWrite = true;
  res.writableNeedDrain = false;
  res.emit('drain');
  assert.strictEqual(upstream.paused, false);
  assert.strictEqual(pump.backpressured, false);
  await sleep(90);
  assert.strictEqual(stalls, 1, 'real upstream inactivity after drain must trigger stall recovery');
  assert.strictEqual(ends, 0);
}

async function testUpstreamPumpStartsPausedWhenResponseNeedsDrain() {
  const upstream = new EventEmitter();
  upstream.paused = false;
  upstream.pause = () => { upstream.paused = true; };
  upstream.resume = () => { upstream.paused = false; };

  const res = createFakeResponse();
  res.writableNeedDrain = true;

  let stalls = 0;
  let ends = 0;
  const pump = attachBackpressureAwareUpstream({
    upstreamStream: upstream,
    res,
    stallTimeoutMs: 40,
    onStall: () => { stalls += 1; },
    onEnd: () => { ends += 1; },
    onError: (err) => assert.fail(`unexpected error: ${err.message}`)
  });

  assert.strictEqual(upstream.paused, true, 'recovery stream must start paused while response still needs drain');
  assert.strictEqual(pump.backpressured, true);
  await sleep(90);
  assert.strictEqual(stalls, 0);

  res.writableNeedDrain = false;
  res.emit('drain');
  assert.strictEqual(upstream.paused, false);
  upstream.emit('end');
  assert.strictEqual(ends, 1);
  assert.strictEqual(stalls, 0);
}

async function testProgressiveBackpressureLoggingIsThrottled() {
  const originalLog = console.log;
  const capturedLogs = [];
  console.log = (...args) => { capturedLogs.push(args.join(' ')); };

  try {
    // 1. Brief backpressure/drain cycles (< backpressureLogDelayMs) stay silent.
    {
      const { proc, spawn } = createFakeSpawn();
      const res = createFakeResponse();
      res.write = () => { res.headersSent = true; return false; };

      const promise = runProgressiveAttempt({
        command: 'fake-ffmpeg',
        args: [],
        res,
        spawn,
        startupTimeoutMs: 500,
        inactivityTimeoutMs: 500,
        backpressureTimeoutMs: 1000,
        backpressureLogDelayMs: 80
      });

      proc.stdout.emit('data', MEDIA_HEADER);
      await sleep(15);
      res.emit('drain');
      proc.emit('close', 0);
      await promise;

      const spamLines = capturedLogs.filter((line) => line.includes('Client backpressure') || line.includes('Client drained'));
      assert.strictEqual(spamLines.length, 0, 'brief backpressure must not spam console logs');
    }

    // 2. Sustained backpressure (>= backpressureLogDelayMs) logs once on pause and once on drain.
    {
      const { proc, spawn } = createFakeSpawn();
      const res = createFakeResponse();
      res.write = () => { res.headersSent = true; return false; };

      const promise = runProgressiveAttempt({
        command: 'fake-ffmpeg',
        args: [],
        res,
        spawn,
        startupTimeoutMs: 500,
        inactivityTimeoutMs: 500,
        backpressureTimeoutMs: 1000,
        backpressureLogDelayMs: 25
      });

      proc.stdout.emit('data', MEDIA_HEADER);
      await sleep(50);
      res.emit('drain');
      proc.emit('close', 0);
      await promise;

      const bpLogs = capturedLogs.filter((line) => line.includes('Client backpressure'));
      const drainLogs = capturedLogs.filter((line) => line.includes('Client drained'));
      assert.strictEqual(bpLogs.length, 1, 'sustained backpressure logs once');
      assert.strictEqual(drainLogs.length, 1, 'draining after logged backpressure logs once');
    }
  } finally {
    console.log = originalLog;
  }
}

async function runTests() {
  console.log('--- Streaming watchdog & recovery regression tests ---');
  await testProgressiveInactivityTerminatesAndReleasesSlot();
  console.log('[PASS] FFmpeg inactivity ends the stream and releases the transcode slot');
  await testProgressiveStartupTimeoutStaysRetryable();
  console.log('[PASS] FFmpeg startup timeout stays retryable and sends no headers');
  await testProgressiveHealthyStreamCompletes();
  console.log('[PASS] healthy progressive stream still completes');
  await testProgressiveBackpressureDoesNotTriggerInactivity();
  console.log('[PASS] backpressure pauses the inactivity watchdog and draining resumes it');
  await testProgressiveBackpressureTimeoutIsBounded();
  console.log('[PASS] a client that never drains is bounded by the backpressure timeout');
  await testUpstreamPumpPausesStallWatchdogOnBackpressure();
  console.log('[PASS] upstream Drive pump pauses stall watchdog during client backpressure');
  await testUpstreamPumpStartsPausedWhenResponseNeedsDrain();
  console.log('[PASS] upstream Drive pump stays paused when recovery starts under backpressure');
  await testProgressiveBackpressureLoggingIsThrottled();
  console.log('[PASS] progressive backpressure logging is throttled to sustained pauses');
  testDirectResumeRangeKeepsByteOffset();
  console.log('[PASS] direct stream resumes from the delivered byte offset');
  testUnknownLengthNeverBuildsRange();
  console.log('[PASS] unknown content length never builds an invalid range');
  await testInactivityWatchdogResetsAndStops();
  console.log('[PASS] inactivity watchdog resets on activity and stops cleanly');
  testStreamTimeoutsAreConfigurableAndBounded();
  console.log('[PASS] stream timeouts are configurable and bounded');
  console.log('All streaming watchdog tests passed.\n');
}

runTests().catch((err) => {
  console.error('Streaming watchdog tests failed:', err);
  process.exitCode = 1;
});

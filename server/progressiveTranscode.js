'use strict';

/**
 * Progressive (single-request) FFmpeg piping for converted playback.
 *
 * The important invariant: once the media response has started, a silent
 * FFmpeg process must not keep the HTTP response open forever. An inactivity
 * watchdog kills the process and closes the response so the browser sees a
 * failed media request and can recover (or report it), and so the caller can
 * release the transcode slot.
 */

const { createInactivityWatchdog } = require('./streamWatchdog');

const DEFAULT_STARTUP_TIMEOUT_MS = 15000;
const DEFAULT_INACTIVITY_TIMEOUT_MS = 15000;
const MIN_MEDIA_HEADER_BYTES = 12;
const LARGE_HEADER_BUFFER_BYTES = 262144;
const INVALID_HEADER_BUFFER_BYTES = 65536;
const STDERR_TAIL_BYTES = 16384;

/**
 * Run one FFmpeg attempt into the response.
 *
 * Resolves `{ ok: true }` on success, or
 * `{ ok: false, reason, stderr, clientGone?, headersSent? }` on failure.
 * Before headers are sent the caller may still retry (e.g. a hardware encoder
 * fallback); after headers are sent the result is terminal, and `onTerminal`
 * is invoked so the caller can kill the process and release its slot.
 */
function runProgressiveAttempt({
  command,
  args,
  res,
  spawn,
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  inactivityTimeoutMs = DEFAULT_INACTIVITY_TIMEOUT_MS,
  onSpawn,
  onStderr,
  onTerminal
}) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, reason: 'spawn-error', stderr: err.message });
      return;
    }
    if (onSpawn) onSpawn(proc);

    let startupBuffer = Buffer.alloc(0);
    let committed = false;
    let stderr = '';
    let settled = false;
    let inactivity = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      if (inactivity) inactivity.stop();
      res.removeListener('close', onResClose);
      if (onTerminal && !result.ok && (result.clientGone || result.headersSent)) {
        try { onTerminal(result); } catch {}
      }
      resolve(result);
    };

    const kill = () => {
      try { proc.kill('SIGKILL'); } catch {}
    };

    const onResClose = () => {
      if (!res.writableEnded) {
        kill();
        finish({ ok: false, reason: 'client-closed', clientGone: true });
      }
    };
    res.on('close', onResClose);

    const startupTimer = setTimeout(() => {
      if (committed || settled) return;
      kill();
      finish({ ok: false, reason: 'startup-timeout', stderr });
    }, startupTimeoutMs);

    const commitHeaders = () => {
      if (committed || settled) return;
      committed = true;
      clearTimeout(startupTimer);
      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'none');
      res.setHeader('Cache-Control', 'no-cache, no-store');
      res.setHeader('X-ErrorrTube-Transcode-Mode', 'progressive');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      // The response is now open: start the inactivity watchdog before the
      // first bytes go out, so a silent FFmpeg cannot hold the stream open.
      inactivity.start();

      if (startupBuffer.length > 0) {
        const pending = startupBuffer;
        startupBuffer = Buffer.alloc(0);
        try {
          if (!res.write(pending)) {
            proc.stdout.pause();
            res.once('drain', () => proc.stdout.resume());
          }
        } catch {
          kill();
          finish({ ok: false, reason: 'client-closed', clientGone: true });
        }
      }
    };

    inactivity = createInactivityWatchdog({
      timeoutMs: inactivityTimeoutMs,
      onTimeout: () => {
        console.warn(`[Stream] FFmpeg produced no output for ${inactivityTimeoutMs}ms; terminating the converted stream.`);
        kill();
        // Settle first so the response teardown cannot be mistaken for the
        // browser closing the request.
        finish({ ok: false, reason: 'ffmpeg-inactivity', stderr, headersSent: committed });
        if (committed && !res.writableEnded) {
          try { res.destroy(); } catch {}
        }
      }
    });

    proc.stdout.on('data', (chunk) => {
      if (settled) return;
      if (!committed) {
        startupBuffer = Buffer.concat([startupBuffer, chunk]);
        if (startupBuffer.length >= MIN_MEDIA_HEADER_BYTES) {
          const ftypIndex = startupBuffer.indexOf('ftyp');
          const hasMediaBox = startupBuffer.indexOf('moof') >= 0 || startupBuffer.indexOf('mdat') >= 0;
          if (ftypIndex >= 4 && ftypIndex <= 8 && (hasMediaBox || startupBuffer.length >= LARGE_HEADER_BUFFER_BYTES)) {
            commitHeaders();
          } else if (ftypIndex < 0 && startupBuffer.length > INVALID_HEADER_BUFFER_BYTES) {
            kill();
            finish({ ok: false, reason: 'invalid-media-header', stderr });
          }
        }
        return;
      }
      // Output bytes are the only activity that proves FFmpeg is still alive.
      inactivity.bump();
      try {
        if (!res.write(chunk)) {
          proc.stdout.pause();
          res.once('drain', () => proc.stdout.resume());
        }
      } catch {
        kill();
        finish({ ok: false, reason: 'client-closed', clientGone: true });
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-STDERR_TAIL_BYTES);
      if (onStderr) onStderr(chunk.toString());
    });
    proc.on('error', (err) => finish({ ok: false, reason: 'spawn-error', stderr: err.message }));
    proc.on('close', (code) => {
      if (settled) return;
      if (!committed) {
        finish({ ok: false, reason: `exit-${code}`, stderr });
        return;
      }
      if (code === 0) {
        finish({ ok: true });
        try { res.end(); } catch {}
      } else {
        // Headers already went out; close the failed stream so the browser can
        // report and recover instead of waiting on a dead response.
        finish({ ok: false, reason: `exit-${code}`, stderr, headersSent: true });
        try { res.destroy(); } catch {}
      }
    });
  });
}

module.exports = {
  runProgressiveAttempt,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_INACTIVITY_TIMEOUT_MS
};

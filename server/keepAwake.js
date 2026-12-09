/**
 * server/keepAwake.js
 *
 * Starts a small Windows helper process that holds a process-scoped
 * SetThreadExecutionState request for the lifetime of the calling Node
 * process. The helper exits when its parent exits, and the parent also kills
 * it on normal shutdown, startup failure, SIGINT, and SIGTERM.
 *
 * This does not modify the Windows power plan, timeout settings, registry, or
 * lock-screen policy. On non-Windows platforms it is a no-op.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

let keepAwakeChild = null;
let keepAwakeStarted = false;
let keepAwakeConfirmed = false;
let lifecycleInstalled = false;
let stopping = false;

function startKeepAwake() {
  if (process.platform !== 'win32') return false;
  if (keepAwakeStarted) return true;

  const scriptPath = path.join(__dirname, '..', 'scripts', 'keep-awake.ps1');
  if (!fs.existsSync(scriptPath)) {
    console.warn('[KeepAwake] Helper script not found; display/system sleep prevention is disabled.');
    return false;
  }

  keepAwakeStarted = true;
  stopping = false;

  try {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden',
      '-File', scriptPath,
      '-ParentPid', String(process.pid)
    ], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false
    });

    let stdoutBuffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      if (lines.some((line) => line.trim() === 'ERRORRTUBE_KEEP_AWAKE_ACTIVE') && keepAwakeChild === child) {
        keepAwakeConfirmed = true;
        console.log(`[KeepAwake] Display and system sleep prevention active (helper PID ${child.pid || 'unknown'}).`);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const message = chunk.trim();
      if (message) console.warn('[KeepAwake] Windows keep-awake helper:', message);
    });

    child.on('error', (err) => {
      console.warn('[KeepAwake] Could not start Windows keep-awake helper:', err.message);
      if (keepAwakeChild === child) {
        keepAwakeChild = null;
        keepAwakeStarted = false;
        keepAwakeConfirmed = false;
      }
    });

    child.on('exit', (code) => {
      if (keepAwakeChild === child) {
        const wasConfirmed = keepAwakeConfirmed;
        keepAwakeChild = null;
        keepAwakeStarted = false;
        keepAwakeConfirmed = false;
        if (!stopping) {
          const state = wasConfirmed ? 'exited unexpectedly' : 'exited before confirming the power request';
          console.warn(`[KeepAwake] Windows keep-awake helper ${state} (code ${code}).`);
        }
      }
    });

    child.unref();
    child.stdout.unref?.();
    child.stderr.unref?.();
    keepAwakeChild = child;
    console.log(`[KeepAwake] Starting Windows keep-awake helper (PID ${child.pid || 'unknown'}).`);
    return true;
  } catch (err) {
    keepAwakeStarted = false;
    keepAwakeConfirmed = false;
    console.warn('[KeepAwake] Could not start Windows keep-awake helper:', err.message);
    return false;
  }
}

function stopKeepAwake() {
  if (!keepAwakeStarted && !keepAwakeChild) return;
  stopping = true;
  keepAwakeStarted = false;
  keepAwakeConfirmed = false;

  const child = keepAwakeChild;
  keepAwakeChild = null;
  if (child && child.pid) {
    try { child.kill(); } catch {}
  }
}

function installKeepAwakeLifecycle() {
  if (lifecycleInstalled) return;
  lifecycleInstalled = true;

  process.once('exit', stopKeepAwake);
  process.once('SIGINT', stopKeepAwake);
  process.once('SIGTERM', stopKeepAwake);
}

module.exports = {
  startKeepAwake,
  stopKeepAwake,
  installKeepAwakeLifecycle
};

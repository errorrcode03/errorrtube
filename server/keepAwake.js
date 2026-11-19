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
      stdio: 'ignore',
      detached: false
    });

    child.on('error', (err) => {
      console.warn('[KeepAwake] Could not start Windows keep-awake helper:', err.message);
      if (keepAwakeChild === child) {
        keepAwakeChild = null;
        keepAwakeStarted = false;
      }
    });

    child.on('exit', (code) => {
      if (keepAwakeChild === child) {
        keepAwakeChild = null;
        keepAwakeStarted = false;
        if (!stopping && code !== 0) {
          console.warn(`[KeepAwake] Windows keep-awake helper exited unexpectedly (code ${code}).`);
        }
      }
    });

    child.unref();
    keepAwakeChild = child;
    console.log(`[KeepAwake] Display and system sleep prevention active (helper PID ${child.pid || 'unknown'}).`);
    return true;
  } catch (err) {
    keepAwakeStarted = false;
    console.warn('[KeepAwake] Could not start Windows keep-awake helper:', err.message);
    return false;
  }
}

function stopKeepAwake() {
  if (!keepAwakeStarted && !keepAwakeChild) return;
  stopping = true;
  keepAwakeStarted = false;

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

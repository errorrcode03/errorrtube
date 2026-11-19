/**
 * cloudflare-tunnel.js
 * 
 * Production-Grade Cloudflare Quick Tunnel Supervisor & Telegram Notifier.
 * Features:
 * - Singleton process guard & stale process tree cleanup
 * - Zero IPv6 localhost resolution failures (binds strictly to 127.0.0.1)
 * - HTTP/2 TCP multiplexing + IPv4 edge routing for maximum streaming reliability
 * - Automatic dynamic URL tracking & server re-registration on edge reconnection
 * - Resilient self-healing supervisor loop with exponential backoff on dropouts
 * - Proactive health watchdog to detect and heal zombie tunnels
 * - Clean process shutdown and tunnel unregistration
 */

const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');
const axios = require('axios');
const processLock = require('./processLock');
const { startKeepAwake, stopKeepAwake, installKeepAwakeLifecycle } = require('./keepAwake');

function sanitizeForLog(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/ya29\.[a-zA-Z0-9_\-]+/g, 'ya29.[REDACTED]')
    .replace(/AIza[a-zA-Z0-9_\-]+/g, 'AIza[REDACTED]')
    .replace(/([?&](token|apiKey|key|pair|deviceToken|adminToken)=)[^&\s"']+/gi, '$1[REDACTED]');
}

// Load environment variables from server/.env
const envPath = fs.existsSync(path.join(__dirname, '.env'))
  ? path.join(__dirname, '.env')
  : path.join(__dirname, '../server/.env');

require('dotenv').config({ path: envPath });

const PORT = process.env.PORT || 5000;

function findCloudflaredExecutable() {
  const commonPaths = [
    'cloudflared',
    'cloudflared.exe',
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
    path.join(process.env.USERPROFILE || '', 'scoop\\shims\\cloudflared.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'cloudflared\\cloudflared.exe')
  ];

  for (const p of commonPaths) {
    if (fs.existsSync(p)) return p;
  }
  return 'cloudflared';
}

function cleanupOrphanedQuickTunnels() {
  if (process.platform !== 'win32') return;
  try {
    // Only terminate orphaned quick tunnels that have '--url' in their command line.
    // Never terminate named tunnels or the Windows background service (--token-file).
    const cmd = `powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name = 'cloudflared.exe'\\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*--url*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`;
    execSync(cmd, { stdio: 'ignore', timeout: 5000 });
  } catch {}
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${proc.pid} /T /F`, { stdio: 'ignore', timeout: 4000 });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    try { proc.kill('SIGINT'); } catch {}
  }
}

async function registerWithServer(cloudflareUrl) {
  try {
    const headers = {};
    if (process.env.ADMIN_TOKEN) headers['x-admin-token'] = process.env.ADMIN_TOKEN;
    const response = await axios.post(`http://127.0.0.1:${PORT}/api/tunnel/register`, { url: cloudflareUrl }, { headers, timeout: 15000 });
    return response.data;
  } catch (err) {
    const status = err.response?.status;
    const message = err.response?.data?.message || err.response?.data?.error || err.message;
    console.warn(`[Tunnel] Server registration failed${status ? ` (HTTP ${status})` : ''}: ${message}`);
    return null;
  }
}

async function unregisterTunnel() {
  try {
    const headers = {};
    if (process.env.ADMIN_TOKEN) headers['x-admin-token'] = process.env.ADMIN_TOKEN;
    await axios.post(`http://127.0.0.1:${PORT}/api/tunnel/unregister`, {}, { headers, timeout: 3000 });
    console.log('[Tunnel] Cleanly unregistered active tunnel from streaming server.');
  } catch {}
}

async function getServerStatus() {
  try {
    const res = await axios.get(`http://127.0.0.1:${PORT}/api/health`, { timeout: 2000 });
    return res.status === 200 ? res.data : null;
  } catch {
    return null;
  }
}

async function waitForSecureServer(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await getServerStatus();
    if (status?.remoteAuthorization === 'cookie-v1' && status?.internalStreamProxy === 'process-token-v1') return status;
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return null;
}

let isShuttingDown = false;
let currentTunnelUrl = null;
let activeTunnelProc = null;
let watchdogInterval = null;
let consecutiveWatchdogFailures = 0;
let restartAttempts = 0;
let restartTimer = null;

function startWatchdog() {
  if (watchdogInterval) clearInterval(watchdogInterval);
  watchdogInterval = setInterval(async () => {
    if (isShuttingDown || !currentTunnelUrl) return;

    try {
      const res = await axios.get(`${currentTunnelUrl}/api/health`, {
        timeout: 8000,
        headers: { 'Cache-Control': 'no-cache' }
      });
      if (res.status === 200 && res.data?.app === 'errorrTube') {
        consecutiveWatchdogFailures = 0;
      } else {
        consecutiveWatchdogFailures++;
      }
    } catch (err) {
      consecutiveWatchdogFailures++;
      console.warn(`[Tunnel Watchdog] Public health probe failed (${consecutiveWatchdogFailures}/3): ${err.message}`);
    }

    if (consecutiveWatchdogFailures >= 3) {
      console.error('[Tunnel Watchdog] Cloudflare Tunnel failed 3 consecutive health probes. Auto-recovering tunnel process...');
      consecutiveWatchdogFailures = 0;
      if (activeTunnelProc) {
        killProcessTree(activeTunnelProc);
      }
    }
  }, 30000);
  if (watchdogInterval.unref) watchdogInterval.unref();
}

let wasRateLimited = false;

function spawnTunnelProcess() {
  if (isShuttingDown) return;

  const cloudflaredPath = findCloudflaredExecutable();
  console.log(`[Status] Launching Cloudflare Tunnel using: ${cloudflaredPath}...`);

  const namedToken = (process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();
  const configuredUrl = (process.env.CLOUDFLARE_URL || '').trim().replace(/\/+$/, '');
  const configuredProtocol = (process.env.CLOUDFLARE_TUNNEL_PROTOCOL || 'http2').trim().toLowerCase();
  const tunnelProtocol = ['http2', 'quic'].includes(configuredProtocol) ? configuredProtocol : 'http2';

  // Default to HTTP/2 over TCP. The host logs showed `http2: stream closed`
  // alongside normal app request/response pairs, which is consistent with the
  // browser aborting a media request (seek/stop) rather than the tunnel
  // terminating a valid stream. Keep the default, but allow QUIC when a host's
  // logs show otherwise-valid media responses being cut off by the tunnel.
  console.log(`[Status] Cloudflare tunnel transport protocol: ${tunnelProtocol} (override with CLOUDFLARE_TUNNEL_PROTOCOL=http2|quic).`);

  let args;
  if (namedToken) {
    console.log('[Status] Using configured Cloudflare Named Tunnel token (production mode, zero rate limits).');
    args = [
      'tunnel',
      '--no-autoupdate',
      '--edge-ip-version', '4',
      '--protocol', tunnelProtocol,
      'run',
      '--token', namedToken
    ];
  } else {
    // Tunnel configuration for maximum stability:
    // 1. --protocol http2 (default): HTTP/2 multiplexing over TCP eliminates UDP packet drops.
    //    Set CLOUDFLARE_TUNNEL_PROTOCOL=quic only when correlated logs show the
    //    tunnel closing otherwise-valid media responses.
    // 2. --edge-ip-version 4: Restricts Cloudflare edge traffic to IPv4 (avoids erratic IPv6 ISP peering)
    // 3. --retries 10: Aggressive edge reconnects on network jitter
    // 4. --no-autoupdate: Prevents unexpected update attempts while streaming
    // 5. --url http://127.0.0.1:${PORT}: Strict IPv4 loopback eliminates Windows localhost [::1] 502s
    args = [
      'tunnel',
      '--protocol', tunnelProtocol,
      '--edge-ip-version', '4',
      '--retries', '10',
      '--no-autoupdate',
      '--url', `http://127.0.0.1:${PORT}`
    ];
  }

  const tunnel = spawn(cloudflaredPath, args, {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  activeTunnelProc = tunnel;

  if (namedToken && configuredUrl && currentTunnelUrl !== configuredUrl) {
    currentTunnelUrl = configuredUrl;
    restartAttempts = 0;
    consecutiveWatchdogFailures = 0;
    console.log('\n======================================================================');
    console.log('🎉 CLOUDFLARE PERMANENT NAMED TUNNEL ACTIVE:');
    console.log(`👉  ${currentTunnelUrl}`);
    console.log('======================================================================\n');
    registerWithServer(currentTunnelUrl).then((result) => {
      if (!result?.registered) {
        console.error('[Tunnel] Server did not register this tunnel.');
        return;
      }
      const delivery = result.telegram || {};
      console.log(`[Telegram] Tunnel registered. Delivery succeeded for ${delivery.succeeded || 0}/${delivery.attempted || 0} approved recipient(s).`);
    });
  }

  function parseOutput(data) {
    const rawText = data.toString();
    // Cloudflare Tunnel logs routine client-side media seeks/cancellations (error code 0 = NO_ERROR) as ERR.
    // Suppress benign remote stream cancellations with error code 0 so they don't pollute the host console.
    if (rawText.includes('canceled by remote with error code 0') || rawText.includes('context canceled')) {
      return;
    }
    const text = sanitizeForLog(rawText);
    process.stdout.write(text);

    if (/status\s*429|rate\s*limit/i.test(rawText)) {
      wasRateLimited = true;
    }

    // Continuous URL detection: catch both initial URL and any new URL assigned on reconnect.
    // Cloudflare logs requests to internal infrastructure like https://api.trycloudflare.com.
    // Ensure we only extract genuine assigned Quick Tunnel URLs and exclude internal API hostnames.
    const matches = text.matchAll(/https:\/\/([a-zA-Z0-9-]+)\.trycloudflare\.com/gi);
    for (const match of matches) {
      const subdomain = match[1].toLowerCase();
      if (['api', 'www', 'admin', 'dash', 'help'].includes(subdomain)) continue;
      const detectedUrl = `https://${subdomain}.trycloudflare.com`;
      if (detectedUrl !== currentTunnelUrl) {
        currentTunnelUrl = detectedUrl;
        restartAttempts = 0;
        consecutiveWatchdogFailures = 0;

        console.log('\n======================================================================');
        console.log('🎉 CLOUDFLARE REMOTE URL GENERATED / UPDATED:');
        console.log(`👉  ${currentTunnelUrl}`);
        console.log('======================================================================\n');
        console.log('Registering tunnel with the server; approved Telegram subscribers receive private pairing links.');

        registerWithServer(currentTunnelUrl).then((result) => {
          if (!result?.registered) {
            console.error('[Tunnel] Server did not register this tunnel.');
            return;
          }
          const delivery = result.telegram || {};
          console.log(`[Telegram] Tunnel registered. Delivery succeeded for ${delivery.succeeded || 0}/${delivery.attempted || 0} approved recipient(s).`);
          if (delivery.readinessReason && delivery.readinessReason !== 'ready') {
            console.log(`[Telegram] Note: ${delivery.readinessReason} (${delivery.message || 'no delivery'})`);
          }
          if (delivery.failed?.length) console.warn(`[Telegram] ${delivery.failed.length} recipient(s) failed; see server logs for per-chat diagnostics.`);
          console.log('\n💡 Keep this window OPEN while streaming remotely.');
          console.log('   The tunnel supervisor will automatically auto-recover from any network disconnects.');
          console.log('   Press Ctrl+C to stop the tunnel.\n');
        });
      }
    }
  }

  tunnel.stdout.on('data', parseOutput);
  tunnel.stderr.on('data', parseOutput);

  tunnel.on('error', (err) => {
    console.error(`\n❌ [Cloudflare Error] Could not launch cloudflared: ${err.message}`);
    console.log('   Make sure cloudflared is installed or in your system PATH.');
  });

  tunnel.on('exit', async (code) => {
    activeTunnelProc = null;
    if (isShuttingDown) return;

    console.warn(`\n[Tunnel] Cloudflare tunnel process exited (exit code: ${code}). Initiating auto-recovery...`);
    if (currentTunnelUrl) {
      await unregisterTunnel();
      currentTunnelUrl = null;
    }

    restartAttempts++;
    let delayMs = Math.min(2000 * Math.pow(1.5, restartAttempts - 1), 20000);
    if (wasRateLimited) {
      delayMs = 180000;
      console.warn(`[Tunnel] Cloudflare Quick Tunnel API returned HTTP 429 (rate-limited).`);
      console.warn(`[Tunnel] Pausing auto-recovery for 3 minutes to allow Cloudflare's IP rate-limit window to reset...`);
      console.warn(`[Tunnel] Tip: For 100% uptime with zero rate limits, add CLOUDFLARE_TUNNEL_TOKEN to server/.env`);
      wasRateLimited = false;
    } else {
      console.log(`[Tunnel] Reconnecting in ${(delayMs / 1000).toFixed(1)}s (recovery attempt ${restartAttempts})...`);
    }

    restartTimer = setTimeout(() => {
      if (!isShuttingDown) {
        spawnTunnelProcess();
      }
    }, delayMs);
  });
}

async function startTunnel() {
  console.log('======================================================================');
  console.log('🎬 errorrTube Cloudflare Tunnel Supervisor & Telegram Notifier');
  console.log('======================================================================\n');

  // 1. Process singleton lock check
  const lock = processLock.acquireTunnelLock();
  if (!lock.acquired) {
    console.warn(`[Tunnel] Another cloudflare-tunnel process (PID ${lock.existingPid}) is already running.`);
    console.log('Exiting duplicate launcher to prevent URL conflicts.');
    process.exit(0);
  }

  installKeepAwakeLifecycle();
  startKeepAwake();

  // 2. Clean up any orphaned quick-tunnel processes from previous crashes
  cleanupOrphanedQuickTunnels();

  // 3. Ensure local server is healthy and running
  let secureStatus = await getServerStatus();
  if (!secureStatus) {
    let lockData = null;
    try {
      if (fs.existsSync(processLock.SERVER_LOCK_FILE)) {
        lockData = JSON.parse(fs.readFileSync(processLock.SERVER_LOCK_FILE, 'utf8'));
      }
    } catch {}

    if (lockData && lockData.pid && processLock.isPidAlive(lockData.pid)) {
      console.log(`[Status] Detected starting errorrTube server (PID ${lockData.pid}). Waiting for it to become ready...`);
      secureStatus = await waitForSecureServer(25000);
    }
  }

  if (!secureStatus) {
    const distHtml = path.join(__dirname, '../client/dist/index.html');
    if (!fs.existsSync(distHtml)) {
      console.log(`[Status] errorrTube server on port ${PORT} is not detected. Building the current client first...`);
      const build = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], {
        cwd: path.join(__dirname, '..'),
        stdio: 'inherit'
      });
      const buildExit = await new Promise(resolve => build.once('exit', code => resolve(code ?? 1)));
      if (buildExit !== 0) {
        console.error('[Tunnel] Client build failed; no public tunnel was started.');
        stopKeepAwake();
        processLock.releaseTunnelLock();
        process.exitCode = 1;
        return;
      }
    }

    console.log(`[Status] Starting the streaming server on port ${PORT}...`);
    const serverProc = spawn(process.execPath, ['index.js'], {
      cwd: __dirname,
      stdio: 'inherit',
      detached: true,
      env: process.env
    });
    serverProc.unref();
    secureStatus = await waitForSecureServer(30000);
  }

  if (secureStatus?.remoteAuthorization !== 'cookie-v1' || secureStatus?.internalStreamProxy !== 'process-token-v1') {
    console.error(`[Tunnel] Refusing to expose port ${PORT}: its server does not advertise the current secure authorization protocol.`);
    console.error('[Tunnel] Stop the old server process, rebuild with start.bat, and retry. No tunnel was created.');
    stopKeepAwake();
    processLock.releaseTunnelLock();
    process.exitCode = 1;
    return;
  }
  console.log(`[Status] Verified current cookie-auth server (uptime ${secureStatus.uptime}s).`);

  // 4. Start watchdog and spawn initial tunnel process
  startWatchdog();
  spawnTunnelProcess();

  // 5. Register shutdown handlers
  const cleanup = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    if (restartTimer) clearTimeout(restartTimer);
    if (watchdogInterval) clearInterval(watchdogInterval);

    console.log('\n[Status] Stopping Cloudflare tunnel...');
    stopKeepAwake();
    if (activeTunnelProc) {
      killProcessTree(activeTunnelProc);
      activeTunnelProc = null;
    }
    await unregisterTunnel();
    processLock.releaseTunnelLock();
    process.exit(0);
  };

  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('exit', () => {
    stopKeepAwake();
    if (activeTunnelProc) {
      killProcessTree(activeTunnelProc);
    }
    processLock.releaseTunnelLock();
  });
}

startTunnel();

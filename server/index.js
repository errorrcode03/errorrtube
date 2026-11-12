const express = require('express');
const cors = require('cors');
const axios = require('axios');
const qrcode = require('qrcode');
const os = require('os');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;
const envPath = fs.existsSync(path.join(__dirname, '.env'))
  ? path.join(__dirname, '.env')
  : path.join(process.cwd(), '.env');
require('dotenv').config({ path: envPath });

// High-performance connection pooling agents to eliminate repeated TCP/TLS handshakes to Google Drive
const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 120000,
  maxSockets: 128,
  maxFreeSockets: 64,
  timeout: 60000,
  noDelay: true
});

const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 120000,
  maxSockets: 128,
  maxFreeSockets: 64,
  timeout: 60000,
  noDelay: true
});

// Media responses can pause while Drive or the network refills its buffer.
// Keep their sockets independent from the API agents' inactivity timeout.
const streamingHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 120000,
  maxSockets: 128,
  maxFreeSockets: 64,
  noDelay: true
});

const streamingHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 120000,
  maxSockets: 128,
  maxFreeSockets: 64,
  noDelay: true
});

function closeFailedStreamResponse(res) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    // Force the browser to see a failed media request and run its recovery path.
    res.destroy();
  } else {
    res.status(502).end();
  }
}

axios.defaults.httpsAgent = sharedHttpsAgent;
axios.defaults.httpAgent = sharedHttpAgent;

const storage = require('./storage');
const folderArtwork = require('./folderArtwork');
const telegramBot = require('./telegramBot');
const PairingTokenRegistry = require('./pairingTokens');
const processLock = require('./processLock');
const cryptoUtils = require('./cryptoUtils');
const AccountManager = require('./accountManager');
const { createAuthMiddleware } = require('./authMiddleware');

const accountManager = new AccountManager({
  dataDir: storage.DATA_DIR,
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY
});

const isMultiUserMode = () => (process.env.ACCOUNT_MODE || 'multi').toLowerCase() !== 'single';

function sanitizeForLog(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/ya29\.[a-zA-Z0-9_\-]+/g, 'ya29.[REDACTED]')
    .replace(/AIza[a-zA-Z0-9_\-]+/g, 'AIza[REDACTED]')
    .replace(/key=[^&\s"']+/g, 'key=[REDACTED]')
    .replace(/client_secret=[^&\s"']+/g, 'client_secret=[REDACTED]')
    .replace(/refresh_token=[^&\s"']+/g, 'refresh_token=[REDACTED]')
    .replace(/pair(=|Code=)[a-zA-Z0-9_\-]+/g, '$1[REDACTED]')
    .replace(/(deviceToken|sessionToken)=[a-zA-Z0-9_\-]+/g, '$1=[REDACTED]');
}

function loadMediaCache() {
  try {
    const data = storage.loadMediaCache();
    return new Map(Object.entries(data));
  } catch (err) {
    console.warn('[Media Cache] Read warning:', err.message);
  }
  return new Map();
}

const audioTrackCache = new Map();
const mediaInfoCache = loadMediaCache();
const inFlightProbes = new Map();
const expiredTokens = new Set();
const fileSizeCache = new Map();

function getScopedCacheKey(req, fileId) {
  if (isMultiUserMode() && req && req.accountId) {
    return `${req.accountId}:${fileId}`;
  }
  return fileId;
}

let mediaCacheSaveTimeout = null;
function saveMediaCacheDebounced() {
  if (mediaCacheSaveTimeout) clearTimeout(mediaCacheSaveTimeout);
  mediaCacheSaveTimeout = setTimeout(() => {
    try {
      const obj = Object.fromEntries(mediaInfoCache.entries());
      storage.saveMediaCache(obj);
    } catch (writeErr) {
      console.warn('[Media Cache] Save warning:', writeErr.message);
    }
  }, 1000);
}

// Hardware video encoder detection for near-instant zero-lag transcoding when needed
let hardwareVideoEncoder = 'libx264';
try {
  execFile(ffmpegPath, ['-encoders'], (err, stdout) => {
    if (!err && stdout) {
      if (stdout.includes('h264_mf')) {
        hardwareVideoEncoder = 'h264_mf';
        console.log('[Hardware Video] Windows Media Foundation hardware encoder (h264_mf) active.');
      } else if (stdout.includes('h264_qsv')) {
        hardwareVideoEncoder = 'h264_qsv';
        console.log('[Hardware Video] Intel QuickSync hardware encoder (h264_qsv) active.');
      } else if (stdout.includes('h264_nvenc')) {
        hardwareVideoEncoder = 'h264_nvenc';
        console.log('[Hardware Video] NVIDIA NVENC hardware encoder (h264_nvenc) active.');
      }
    }
  });
} catch {}

process.on('uncaughtException', (err) => {
  if (err.code === 'EPIPE' || err.code === 'ECONNRESET' || err.code === 'ERR_STREAM_PREMATURE_CLOSE') {
    return;
  }
  if (err.code === 'EADDRINUSE') {
    console.error(`\n[FATAL ERROR] Port ${PORT} is already in use by another process. Exiting.\n`);
    process.exit(1);
  }
  console.warn('Uncaught exception intercepted:', err.message);
});
process.on('unhandledRejection', (reason) => {
  console.warn('Unhandled rejection intercepted:', reason?.message || reason);
});

// OAuth 2.0 State Storage for CSRF Protection (10-minute TTL)
const oauthStates = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [state, createdAt] of oauthStates.entries()) {
    if (now - createdAt > 10 * 60 * 1000) oauthStates.delete(state);
  }
}, 15 * 60 * 1000);

// Video Metadata Memory Cache (5-minute TTL)
const metadataCache = new Map();
const METADATA_TTL_MS = 5 * 60 * 1000;

// Structured Error Mapper: Returns predictable API responses without leaking secrets or tokens
function mapDriveError(err, context = 'drive_operation') {
  const status = err.response?.status;
  const googleErr = err.response?.data?.error;
  const googleMessage = typeof googleErr === 'string' ? googleErr : (googleErr?.message || err.message || '');
  const reason = googleErr?.errors?.[0]?.reason || '';

  // Structured server log without credentials
  console.error(`[Drive API Error] context="${context}" status=${status || 'NETWORK_ERR'} reason="${reason || 'none'}" msg="${googleMessage.replace(/key=[^&]+/, 'key=[REDACTED]')}"`);

  if (status === 401 || reason === 'authError' || googleMessage.toLowerCase().includes('invalid authentication') || googleMessage.toLowerCase().includes('invalid_grant')) {
    return {
      status: 401,
      body: {
        code: 'UNAUTHORIZED',
        error: 'Authentication failed or token expired',
        message: 'Your Google Drive session has expired. Please sign in again.'
      }
    };
  }

  if (status === 403) {
    if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'dailyLimitExceeded' || googleMessage.toLowerCase().includes('rate limit')) {
      return {
        status: 429,
        body: {
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Google Drive API quota reached',
          message: 'Google Drive rate limit reached. Please wait a moment before trying again.'
        }
      };
    }
    return {
      status: 403,
      body: {
        code: 'FORBIDDEN',
        error: 'Access denied to Google Drive resource',
        message: 'You do not have permission to view or stream this video file.'
      }
    };
  }

  if (status === 404) {
    return {
      status: 404,
      body: {
        code: 'NOT_FOUND',
        error: 'Video file not found',
        message: 'The requested video file or folder does not exist on Google Drive.'
      }
    };
  }

  if (status === 416) {
    return {
      status: 416,
      body: {
        code: 'RANGE_NOT_SATISFIABLE',
        error: 'Range Not Satisfiable'
      }
    };
  }

  if (err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN') {
    return {
      status: 502,
      body: {
        code: 'UPSTREAM_NETWORK_ERROR',
        error: 'Failed to connect to Google Drive servers',
        message: 'Network connection error while reaching Google Drive. Please verify your internet connection.'
      }
    };
  }

  return {
    status: (status && status >= 400 && status < 600) ? status : 500,
    body: {
      code: 'INTERNAL_ERROR',
      error: 'Google Drive operation encountered an error',
      message: 'An unexpected error occurred while communicating with Google Drive.'
    }
  };
}

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 5000;
const internalStreamToken = crypto.randomBytes(32).toString('hex');

const DEFAULT_FOLDER_ID = process.env.DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z';
const DEVICE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const ADMIN_TOKEN = (process.env.ADMIN_TOKEN || '').trim();

// --------------------------------------------------------------------------
// Lightweight Cookie Parser & Client IP Detection
// --------------------------------------------------------------------------
function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return cookies;
  const parts = cookieHeader.split(';');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    if (eqIdx !== -1) {
      const key = part.slice(0, eqIdx).trim();
      const val = part.slice(eqIdx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function getClientIp(req) {
  // Forwarded IP headers are informational only. Cloudflare and other proxies
  // can supply them, but an arbitrary caller must never gain authorization by
  // spoofing one.
  return req.socket?.remoteAddress || req.ip || '';
}

function isLocalhostIp(ip) {
  if (!ip) return false;
  const normalized = String(ip).toLowerCase().replace(/^::ffff:/, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function isDirectLocalRequest(req) {
  const hostname = String(req.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  // cloudflared also connects over loopback. Proxy markers can only deny local
  // access; they must never grant it, regardless of the public tunnel hostname.
  const hasProxyHeaders = Boolean(
    req.headers['cf-ray'] || req.headers['cf-connecting-ip'] ||
    req.headers['x-forwarded-host'] || req.headers['x-forwarded-for'] ||
    req.headers['x-forwarded-proto']
  );
  return !hasProxyHeaders && isLocalhostIp(getClientIp(req)) && ['localhost', '127.0.0.1', '::1'].includes(hostname);
}

function isTrustedInternalLoopbackRequest(req) {
  const hostname = String(req.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return isLocalhostIp(getClientIp(req)) && ['localhost', '127.0.0.1', '::1'].includes(hostname) &&
    req.headers['x-errorrtube-internal'] === internalStreamToken &&
    !req.headers['cf-ray'] && !req.headers['cf-connecting-ip'];
}

function isHttpsRequest(req) {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (proto === 'https') return true;
  if (req.headers['cf-visitor'] && String(req.headers['cf-visitor']).includes('https')) return true;
  if (req.headers['cf-ray']) return true;
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').toLowerCase();
  if (host.endsWith('.trycloudflare.com') || host.endsWith('.cloudflare.com')) return true;
  return false;
}

function hashDeviceToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

// --------------------------------------------------------------------------
// Expiring, One-Time Mobile Pairing & Scoped Device Session Engine
// --------------------------------------------------------------------------
let persistentDeviceSessions = {};
try {
  const storedDeviceSessions = storage.loadDeviceSessions() || {};
  // Migrate legacy plaintext device tokens to hashed storage.
  for (const [storedKey, storedSession] of Object.entries(storedDeviceSessions)) {
    const rawToken = storedSession?.token || storedKey;
    if (typeof rawToken !== 'string' || !rawToken) continue;
    const session = {
      ...storedSession,
      tokenHash: true,
      deviceId: storedSession.deviceId || crypto.randomBytes(12).toString('hex')
    };
    delete session.token;
    const sessionKey = storedSession?.tokenHash ? storedKey : hashDeviceToken(rawToken);
    persistentDeviceSessions[sessionKey] = session;
  }
  if (Object.values(storedDeviceSessions).some(session => !session?.tokenHash || session?.token || !session?.deviceId)) {
    storage.saveDeviceSessions(persistentDeviceSessions);
  }
} catch (err) {
  console.warn('[Storage] Device sessions load warning:', err.message);
  persistentDeviceSessions = {};
}

function saveDeviceSessionsNow() {
  try {
    storage.saveDeviceSessions(persistentDeviceSessions);
  } catch (err) {
    console.warn('[Storage] Device sessions save warning:', err.message);
  }
}

// Pending links live only in this process. Unclaimed links are invalidated on
// shutdown/restart, while paired device sessions have their own seven-day TTL.
const pairingRegistry = new PairingTokenRegistry();
const pairingTokens = pairingRegistry.tokens;
const createPairingToken = (ttlMs, metadata) => pairingRegistry.create(ttlMs, metadata);

// Rate limiting & brute-force lockout for pairing attempts (Max 5 attempts / 10 mins)
// ip -> { attempts: number, lockedUntil: number }
const pairingRateLimits = new Map();

// Periodic cleanup of expired pairing tokens and rate limit locks
setInterval(() => {
  const now = Date.now();
  pairingRegistry.prune(now);
  for (const [ip, limit] of pairingRateLimits.entries()) {
    if (now > limit.lockedUntil && now - (limit.lastAttemptAt || now) > 10 * 60 * 1000) pairingRateLimits.delete(ip);
  }
  while (pairingRateLimits.size > 10000) pairingRateLimits.delete(pairingRateLimits.keys().next().value);
}, 60 * 1000);

function getDeviceTokenFromRequest(req) {
  // Native media elements cannot set custom Authorization headers. A same-origin
  // HttpOnly cookie is sent automatically on every stream and Range request.
  // Never accept device credentials in query strings or caller-controlled headers.
  return parseCookies(req.headers?.cookie)['errorrtube_device'] || null;
}

function isAuthorizedDeviceOrLocal(req) {
  if (isMultiUserMode()) {
    if (req.account && req.session) {
      return {
        authorized: true,
        isDevice: true,
        isMultiUser: true,
        userEmail: req.account.email,
        accountId: req.account.id,
        isAdmin: req.account.role === 'owner'
      };
    }
    return { authorized: false, isMultiUser: true };
  }

  if (process.env.REQUIRE_DEVICE_PAIRING === 'false') {
    return { authorized: true, isDevice: true, isPublic: true, userEmail: sharedSession.userEmail };
  }

  if (isDirectLocalRequest(req)) {
    return { authorized: true, isLocalhost: true, userEmail: sharedSession.userEmail };
  }

  // Media elements automatically send same-origin cookies on initial and Range
  // requests. Never accept a URL token, Google token, or public API key as a
  // device authorization proof.
  const deviceToken = getDeviceTokenFromRequest(req);
  const session = deviceToken && persistentDeviceSessions[hashDeviceToken(deviceToken)];
  if (session && (!session.expiresAt || session.expiresAt > Date.now())) {
    session.lastUsedAt = Date.now();
    return { authorized: true, isDevice: true, userEmail: session.userEmail || sharedSession.userEmail };
  }

  if (session) {
    delete persistentDeviceSessions[hashDeviceToken(deviceToken)];
    saveDeviceSessionsNow();
  }

  return { authorized: false };
}

function requireDeviceOrLocal(req, res) {
  if (isAuthorizedDeviceOrLocal(req).authorized) return true;
  res.setHeader('Cache-Control', 'no-store');
  const code = isMultiUserMode() ? 'AUTHENTICATION_REQUIRED' : 'DEVICE_PAIRING_REQUIRED';
  res.setHeader('X-ErrorrTube-Auth-Error', code);
  res.status(401).json({
    code,
    error: isMultiUserMode() ? 'Authentication required' : 'Unauthorized device',
    message: isMultiUserMode()
      ? 'Please sign in with Google to access your library.'
      : 'This browser is not paired with the host. Open the host app and scan its one-time pairing QR code.'
  });
  return false;
}

function requireHostAdmin(req, res, next) {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const supplied = req.headers['x-admin-token'] || bearerToken;
  if (ADMIN_TOKEN && supplied === ADMIN_TOKEN) return next();

  // Direct loopback calls originating from the host machine (e.g. tunnel manager, local console)
  if (isDirectLocalRequest(req)) return next();

  if (isMultiUserMode()) {
    if (req.account && req.account.role === 'owner') return next();
    return res.status(403).json({ code: 'ADMIN_REQUIRED', error: 'Host administrator authorization required' });
  }

  return res.status(401).json({ code: 'HOST_ADMIN_REQUIRED', error: 'Host administrator authorization required' });
}

// Configurable Origin Policy for Production and Local LAN/VPN
const rawOrigins = process.env.ALLOWED_ORIGINS || '';
const allowedOriginsList = rawOrigins
  .split(',')
  .map(o => o.trim())
  .filter(Boolean);

function isPrivateOrLocalIp(hostname) {
  if (!hostname) return true;
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
  if (hostname.endsWith('.ts.net')) return true;
  return false;
}

const corsAllowedHeaders = 'Content-Type, Authorization, Range, x-admin-token';
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) return next();

  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return res.status(403).json({ error: 'Invalid request origin' });
  }

  // Same-origin APIs work for any tunnel hostname. Cross-origin access is only
  // enabled for exact ALLOWED_ORIGINS entries or the active registered Cloudflare tunnel.
  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const forwardedProto = String(req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http')).split(',')[0].trim().toLowerCase();
  // Match the browser URL against Host or X-Forwarded-Host from reverse proxies
  const sameOrigin = (
    (parsedOrigin.host.toLowerCase() === String(req.headers.host || '').toLowerCase() && parsedOrigin.protocol === `${forwardedProto}:`) ||
    (forwardedHost && parsedOrigin.host.toLowerCase() === forwardedHost.toLowerCase() && parsedOrigin.protocol === `${forwardedProto}:`)
  );
  let activeCloudflareOrigin = null;
  if (activeCloudflareUrl) {
    try { activeCloudflareOrigin = new URL(activeCloudflareUrl).origin.toLowerCase(); } catch {}
  }
  const isRegisteredCloudflare = Boolean(activeCloudflareOrigin && parsedOrigin.origin.toLowerCase() === activeCloudflareOrigin);
  const isCloudflareTunnel = Boolean(
    req.headers['cf-ray'] &&
    (parsedOrigin.hostname.endsWith('.trycloudflare.com') || parsedOrigin.hostname.endsWith('.cloudflare.com'))
  );
  const explicitlyAllowed = allowedOriginsList.includes(origin) || allowedOriginsList.includes(parsedOrigin.origin) || isRegisteredCloudflare || isCloudflareTunnel;

  const localDevOrigin = process.env.NODE_ENV !== 'production' &&
    ['localhost:5173', '127.0.0.1:5173', '[::1]:5173'].includes(parsedOrigin.host.toLowerCase());
  if (!sameOrigin && !explicitlyAllowed && !localDevOrigin) {
    return res.status(403).json({ error: 'Cross-origin request blocked. Use the site’s same-origin API or configure an exact ALLOWED_ORIGINS entry.' });
  }

  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', corsAllowedHeaders);
    return res.status(204).end();
  }
  next();
});

// Production Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON payload' });
  }
  next(err);
});

// Authenticated Account & Session context middleware
app.use((req, res, next) => {
  if (typeof authMiddleware?.authContext === 'function') {
    return authMiddleware.authContext(req, res, next);
  }
  next();
});

// Permanent Watch History Store - survives server restarts, session clearing, and re-logins
function loadWatchHistory() {
  try {
    const data = storage.loadWatchHistory();
    return {
      users: data.users || {},
      global: data.global || {},
      accounts: data.accounts || {}
    };
  } catch (err) {
    console.warn('[Storage] Watch history load warning:', err.message);
    return { users: {}, global: {}, accounts: {} };
  }
}

let persistentHistory = loadWatchHistory();
let historySaveTimeout = null;

function saveWatchHistoryNow() {
  try {
    storage.saveWatchHistory(persistentHistory);
  } catch (writeErr) {
    console.warn('[Storage] Watch history save warning:', writeErr.message);
  }
}

function saveWatchHistoryDebounced() {
  if (historySaveTimeout) clearTimeout(historySaveTimeout);
  historySaveTimeout = setTimeout(() => {
    saveWatchHistoryNow();
  }, 800);
}

// Persist history and stop Telegram's long poller on graceful shutdown.
let shutdownStarted = false;
async function shutdown(code = 0) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  saveWatchHistoryNow();
  try { await telegramBot.stop(); } catch (err) { console.warn('[TelegramBot] Shutdown warning:', err.message); }
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 5000).unref();
}
process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });

// Merges watch records ensuring "watched" tag is permanently sticky once reached
function mergeWatchRecord(existing = {}, incoming = {}) {
  const wasWatched = Boolean(
    existing.watched ||
    (existing.progress >= 90) ||
    (existing.duration > 0 && existing.currentTime >= existing.duration - 15)
  );

  const duration = incoming.duration || existing.duration || 0;
  const currentTime = incoming.currentTime !== undefined ? incoming.currentTime : (existing.currentTime || 0);

  const calculatedProgress = incoming.progress !== undefined
    ? incoming.progress
    : (duration > 0 ? Math.min(100, Math.round((currentTime / duration) * 100)) : (existing.progress || 0));

  const isNowWatched = Boolean(
    wasWatched ||
    incoming.watched ||
    calculatedProgress >= 90 ||
    (duration > 0 && currentTime >= duration - 15)
  );

  return {
    currentTime,
    duration,
    progress: isNowWatched ? 100 : Math.max(existing.progress || 0, calculatedProgress),
    watched: isNowWatched,
    updatedAt: Math.max(existing.updatedAt || 0, incoming.updatedAt || 0, Date.now())
  };
}

function getWatchHistoryForEmail(email) {
  const normEmail = (email || '').trim().toLowerCase();
  const userHist = normEmail && persistentHistory.users[normEmail] ? persistentHistory.users[normEmail] : {};
  const combined = { ...persistentHistory.global };
  for (const [id, item] of Object.entries(userHist)) {
    combined[id] = mergeWatchRecord(combined[id] || {}, item);
  }
  return combined;
}

function loadSession() {
  try {
    let data = storage.loadSession();
    if (!data?.userEmail) {
      try {
        const legacyPath = path.join(__dirname, 'session.json');
        if (fs.existsSync(legacyPath)) {
          const legacyData = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
          if (legacyData?.userEmail) {
            data = Object.assign({}, legacyData, data || {}, {
              userEmail: legacyData.userEmail,
              userName: legacyData.userName || data?.userName,
              userPicture: legacyData.userPicture || data?.userPicture
            });
          }
        }
      } catch {}
    }
    if (data) {
      const email = (data.userEmail || '').trim().toLowerCase();
      const combinedHistory = getWatchHistoryForEmail(email);

      // Check if tokenTimestamp is older than 60 minutes (Google OAuth tokens expire in 1 hr)
      const tokenAge = data.tokenTimestamp ? (Date.now() - parseInt(data.tokenTimestamp, 10)) : Infinity;
      const isExpiredByTime = tokenAge > 60 * 60 * 1000;
      const accessToken = (!isExpiredByTime && data.accessToken) ? data.accessToken : '';

      return {
        accessToken: accessToken || process.env.GOOGLE_ACCESS_TOKEN || '',
        refreshToken: data.refreshToken || process.env.GOOGLE_REFRESH_TOKEN || '',
        clientSecret: data.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '',
        clientId: data.clientId || process.env.GOOGLE_CLIENT_ID || '',
        apiKey: data.apiKey || process.env.GOOGLE_API_KEY || '',
        targetFolderId: data.targetFolderId || DEFAULT_FOLDER_ID,
        userEmail: data.userEmail || 'sayanmistri420@gmail.com',
        userName: data.userName || 'Sayan Mistri',
        userPicture: data.userPicture || '',
        tokenTimestamp: accessToken ? data.tokenTimestamp : null,
        watchHistory: combinedHistory,
        updatedAt: data.updatedAt || null
      };
    }
  } catch (err) {
    console.warn('[Storage] Session read warning:', err.message);
  }
  return {
    accessToken: process.env.GOOGLE_ACCESS_TOKEN || '',
    refreshToken: process.env.GOOGLE_REFRESH_TOKEN || '',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    clientId: process.env.GOOGLE_CLIENT_ID || '',
    apiKey: process.env.GOOGLE_API_KEY || '',
    targetFolderId: DEFAULT_FOLDER_ID,
    userEmail: 'sayanmistri420@gmail.com',
    userName: 'Sayan Mistri',
    userPicture: '',
    tokenTimestamp: null,
    watchHistory: getWatchHistoryForEmail(''),
    updatedAt: null
  };
}

let sharedSession = loadSession();
let tokenRefreshPromise = null;

const authMiddleware = createAuthMiddleware({
  accountManager,
  googleClientId: () => sharedSession.clientId || process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: () => sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '',
  isMultiUserMode,
  adminToken: () => ADMIN_TOKEN
});

async function refreshAccessTokenWithGoogle() {
  if (tokenRefreshPromise) return tokenRefreshPromise;

  const refreshToken = sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN;
  const clientSecret = sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET;
  const clientId = sharedSession.clientId || process.env.GOOGLE_CLIENT_ID;

  if (!refreshToken || !clientSecret || !clientId) {
    return null;
  }

  tokenRefreshPromise = (async () => {
    try {
      const params = new URLSearchParams();
      params.append('client_id', clientId);
      params.append('client_secret', clientSecret);
      params.append('refresh_token', refreshToken);
      params.append('grant_type', 'refresh_token');

      const tokenRes = await axios.post('https://oauth2.googleapis.com/token', params.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });

      if (tokenRes.data?.access_token) {
        sharedSession.accessToken = tokenRes.data.access_token;
        sharedSession.tokenTimestamp = Date.now().toString();
        sharedSession.updatedAt = new Date().toISOString();
        saveSession();
        console.log('Backend successfully refreshed Google OAuth access token using refresh_token');
        return tokenRes.data.access_token;
      }
    } catch (err) {
      console.warn('Backend refresh_token exchange failed:', err.response?.data || err.message);
      return null;
    }
  })();

  try {
    return await tokenRefreshPromise;
  } finally {
    tokenRefreshPromise = null;
  }
}

function saveSession() {
  try {
    storage.saveSession(sharedSession);
  } catch (err) {
    console.warn('[Storage] Session save warning:', err.message);
  }
}

function getLocalIp(customInterfaces = null) {
  if (process.env.HOST_IP?.trim()) return process.env.HOST_IP.trim();
  if (process.env.LAN_IP?.trim()) return process.env.LAN_IP.trim();

  const interfaces = customInterfaces || os.networkInterfaces();
  const candidates = [];

  const virtualPattern = /vethernet|virtualbox|vmnet|docker|tailscale|zerotier|wsl|tap|tun|wireguard|vpn|hyper-v|host-only/i;
  const preferredNamePattern = /wi-fi|wifi|wlan|ethernet|eth|en\d/i;

  for (const [name, addrs] of Object.entries(interfaces || {})) {
    if (!Array.isArray(addrs)) continue;
    const isVirtual = virtualPattern.test(name);
    const isPreferredName = preferredNamePattern.test(name);

    for (const iface of addrs) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      const addr = iface.address;
      if (!addr || addr.startsWith('127.') || addr.startsWith('169.254.')) continue;

      let score = 0;
      if (!isVirtual) score += 50;
      if (isPreferredName) score += 30;
      if (addr.startsWith('192.168.')) score += 20;
      else if (addr.startsWith('10.')) score += 15;
      else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(addr)) score += 10;

      candidates.push({ address: addr, score, name });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0].address;
  }

  return 'localhost';
}

let activeCloudflareUrl = (process.env.CLOUDFLARE_URL || '').trim().replace(/\/+$/, '');

telegramBot.init({
  botToken: process.env.TELEGRAM_BOT_TOKEN,
  adminChatId: process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID,
  getLocalIp,
  getPort: () => PORT,
  getActiveCloudflareUrl: () => activeCloudflareUrl || null,
  createPairingToken,
  revokeTelegramChat,
  revokeTelegramPairingTokens,
  getDeviceCount: () => Object.keys(persistentDeviceSessions).length
});

async function sendTelegramStartupNotification() {
  if (!telegramBot.isPolling) return { attempted: 0, succeeded: 0, failed: [], results: [] };
  return telegramBot.notifyStartup();
}

function revokeTelegramPairingTokens(chatId) {
  pairingRegistry.revokeTelegramChat(chatId);
}

function revokeTelegramChat(chatId) {
  const id = String(chatId);
  revokeTelegramPairingTokens(id);
  let changed = false;
  for (const [key, session] of Object.entries(persistentDeviceSessions)) {
    if (String(session.telegramChatId || '') === id) {
      delete persistentDeviceSessions[key];
      changed = true;
    }
  }
  if (changed) saveDeviceSessionsNow();
}

// Generate crisp SVG video poster if Google Drive thumbnail is pending or missing
function getPlaceholderSvg(title, extension = 'VIDEO') {
  const cleanTitle = (title || 'Video')
    .replace(/[<>&"']/g, '')
    .substring(0, 32);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <rect width="640" height="360" fill="#121212"/>
    <defs>
      <linearGradient id="grad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#1c1c1c" />
        <stop offset="100%" stop-color="#0a0a0a" />
      </linearGradient>
    </defs>
    <rect width="640" height="360" fill="url(#grad)"/>
    <rect x="24" y="24" width="60" height="24" rx="6" fill="#dc2626"/>
    <text x="54" y="40" fill="#ffffff" font-family="system-ui, sans-serif" font-size="11" font-weight="bold" text-anchor="middle">${extension.toUpperCase()}</text>
    <circle cx="320" cy="155" r="38" fill="#181818" stroke="#333333" stroke-width="2"/>
    <polygon points="314,142 334,155 314,168" fill="#dc2626"/>
    <text x="320" y="235" fill="#f5f5f5" font-family="system-ui, sans-serif" font-size="16" font-weight="bold" text-anchor="middle">${cleanTitle}</text>
    <text x="320" y="260" fill="#737373" font-family="system-ui, sans-serif" font-size="12" text-anchor="middle">errorrTube Video Stream</text>
  </svg>`;
}

// Sample WebVTT subtitles
const SAMPLE_SUBTITLES = {
  en: `WEBVTT\n\n1\n00:00:02.000 --> 00:00:06.000\n[Gentle morning forest breeze whispers]\n\n2\n00:00:08.500 --> 00:00:12.500\nA beautiful morning in the forest glade.\n\n3\n00:00:15.000 --> 00:00:19.000\nBig Buck wakes up to greet his woodland companions.\n`,
  es: `WEBVTT\n\n1\n00:00:02.000 --> 00:00:06.000\n[Suave brisa matutina en el bosque]\n\n2\n00:00:08.500 --> 00:00:12.500\nUna hermosa mañana en el claro del bosque.\n`,
  fr: `WEBVTT\n\n1\n00:00:02.000 --> 00:00:06.000\n[Douce brise matinale dans la forêt]\n\n2\n00:00:08.500 --> 00:00:12.500\nUn beau matin dans la clairière de la forêt.\n`,
  hi: `WEBVTT\n\n1\n00:00:02.000 --> 00:00:06.000\n[जंगल में सुबह की ठंडी हवा चल रही है]\n\n2\n00:00:08.500 --> 00:00:12.500\nजंगल के इस मैदान में एक बेहद खूबसूरत सुबह।\n`
};

const DEMO_FOLDERS = [
  {
    id: 'demo-folder-blender',
    name: 'Blender Open Animation Movies',
    mimeType: 'application/vnd.google-apps.folder',
    createdTime: new Date(Date.now() - 3600000 * 12).toISOString(),
    modifiedTime: new Date(Date.now() - 3600000 * 12).toISOString(),
    isFolder: true,
    itemCount: 4
  }
];

const DEMO_VIDEOS = [
  {
    id: 'demo-big-buck-bunny',
    name: 'Big Buck Bunny (Animation Movie)',
    size: 11053871,
    mimeType: 'video/mp4',
    createdTime: new Date(Date.now() - 3600000 * 24).toISOString(),
    modifiedTime: new Date(Date.now() - 3600000 * 24).toISOString(),
    thumbnailLink: 'https://images.unsplash.com/photo-1578632767115-351597cf2477?w=600&auto=format&fit=crop&q=80',
    videoMediaMetadata: { width: 1280, height: 720, durationMillis: '33000' },
    streamUrl: 'https://media.w3.org/2010/05/bunny/trailer.mp4',
    isDemo: true,
    isFolder: false,
    description: 'Open-source 3D animated film with multilingual subtitle support.',
    subtitles: [
      { lang: 'en', label: 'English [CC]', url: '/api/demo/subtitles/en' },
      { lang: 'es', label: 'Spanish (Español)', url: '/api/demo/subtitles/es' },
      { lang: 'fr', label: 'French (Français)', url: '/api/demo/subtitles/fr' },
      { lang: 'hi', label: 'Hindi (हिन्दी)', url: '/api/demo/subtitles/hi' }
    ],
    audioTracks: [
      { id: 'orig', label: 'Original Audio (Stereo)', language: 'en' },
      { id: 'commentary', label: 'Director Commentary', language: 'en' }
    ]
  },
  {
    id: 'demo-sintel',
    name: 'Sintel - The Durian Project',
    size: 4372373,
    mimeType: 'video/mp4',
    modifiedTime: new Date(Date.now() - 3600000 * 48).toISOString(),
    thumbnailLink: 'https://images.unsplash.com/photo-1534447677768-be436bb09401?w=600&auto=format&fit=crop&q=80',
    videoMediaMetadata: { width: 1280, height: 720, durationMillis: '52000' },
    streamUrl: 'https://media.w3.org/2010/05/sintel/trailer.mp4',
    isDemo: true,
    isFolder: false,
    description: 'Fantasy adventure exploring courage, loyalty, and seeking what was lost.',
    subtitles: [
      { lang: 'en', label: 'English [CC]', url: '/api/demo/subtitles/en' },
      { lang: 'es', label: 'Spanish (Español)', url: '/api/demo/subtitles/es' },
      { lang: 'fr', label: 'French (Français)', url: '/api/demo/subtitles/fr' },
      { lang: 'hi', label: 'Hindi (हिन्दी)', url: '/api/demo/subtitles/hi' }
    ],
    audioTracks: [
      { id: 'orig', label: 'Original 5.1 Surround', language: 'en' }
    ]
  },
  {
    id: 'demo-tears-of-steel',
    name: 'Oceans (Nature Documentary)',
    size: 23014356,
    mimeType: 'video/mp4',
    createdTime: new Date(Date.now() - 3600000 * 72).toISOString(),
    modifiedTime: new Date(Date.now() - 3600000 * 72).toISOString(),
    thumbnailLink: 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=600&auto=format&fit=crop&q=80',
    videoMediaMetadata: { width: 1280, height: 720, durationMillis: '47000' },
    streamUrl: 'https://vjs.zencdn.net/v/oceans.mp4',
    isDemo: true,
    isFolder: false,
    description: 'High-definition underwater exploration video.',
    subtitles: [
      { lang: 'en', label: 'English [CC]', url: '/api/demo/subtitles/en' }
    ],
    audioTracks: [
      { id: 'orig', label: 'Original Audio', language: 'en' }
    ]
  },
  {
    id: 'demo-elephants-dream',
    name: 'Blooming Flower (Macro 4K)',
    size: 1128375,
    mimeType: 'video/mp4',
    createdTime: new Date(Date.now() - 3600000 * 96).toISOString(),
    modifiedTime: new Date(Date.now() - 3600000 * 96).toISOString(),
    thumbnailLink: 'https://images.unsplash.com/photo-1509198397868-475647b2a1e5?w=600&auto=format&fit=crop&q=80',
    videoMediaMetadata: { width: 1920, height: 1080, durationMillis: '5000' },
    streamUrl: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
    isDemo: true,
    isFolder: false,
    description: 'High quality macro time-lapse of blooming flower.',
    subtitles: [
      { lang: 'en', label: 'English [CC]', url: '/api/demo/subtitles/en' }
    ],
    audioTracks: [
      { id: 'orig', label: 'Original Audio', language: 'en' }
    ]
  }
];

function srtToVtt(srtContent) {
  let vtt = "WEBVTT\n\n";
  vtt += srtContent
    .replace(/\r\n|\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return vtt;
}

// 1. Health & Server Info (Sanitized for monitoring, no secrets or session details)
app.get('/api/health', (req, res) => {
  const telegramStatus = typeof telegramBot.getStatus === 'function' ? telegramBot.getStatus() : null;
  res.json({
    app: 'errorrTube',
    status: 'healthy',
    remoteAuthorization: 'cookie-v1',
    internalStreamProxy: 'process-token-v1',
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    tunnel: {
      active: Boolean(activeCloudflareUrl),
      url: activeCloudflareUrl || null
    },
    telegram: telegramStatus ? {
      configured: telegramStatus.configured,
      polling: telegramStatus.isPolling,
      readinessReason: telegramStatus.readinessReason,
      ownerInitiated: telegramStatus.ownerInitiated,
      approvedRecipientsCount: telegramStatus.approvedRecipientsCount,
      pendingRecipientsCount: telegramStatus.pendingRecipientsCount
    } : null,
    transcode: {
      active: activeTranscodes,
      max: MAX_CONCURRENT_TRANSCODES,
      available: Math.max(0, MAX_CONCURRENT_TRANSCODES - activeTranscodes),
      canWarmup: MAX_CONCURRENT_TRANSCODES > 1 && activeTranscodes < (MAX_CONCURRENT_TRANSCODES - 1)
    }
  });
});

app.get('/api/transcode-capacity', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  res.json({
    activeTranscodes,
    maxConcurrentTranscodes: MAX_CONCURRENT_TRANSCODES,
    availableTranscodes: Math.max(0, MAX_CONCURRENT_TRANSCODES - activeTranscodes),
    canWarmup: MAX_CONCURRENT_TRANSCODES > 1 && activeTranscodes < (MAX_CONCURRENT_TRANSCODES - 1)
  });
});

// 2. Local Network Detection & One-Time QR Pairing
app.get('/api/network', requireHostAdmin, (req, res) => {
  try {
    const ip = getLocalIp();
    const clientDist = path.join(__dirname, '../client/dist');
    const isProd = fs.existsSync(clientDist);
    const clientPort = process.env.CLIENT_PORT || (isProd ? PORT : 5000);
    const lanUrl = `http://${ip}:${clientPort}`;

    res.json({
      ip,
      clientPort,
      serverPort: PORT,
      lanUrl,
      cloudflareUrl: activeCloudflareUrl || null,
      hasSession: Boolean(
        sharedSession.accessToken ||
        sharedSession.apiKey ||
        ((sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN) &&
          (sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET) &&
          (sharedSession.clientId || process.env.GOOGLE_CLIENT_ID))
      ),
      targetFolderId: sharedSession.targetFolderId,
      sessionUser: sharedSession.userEmail || null
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to read network status' });
  }
});

// Register or update active Cloudflare tunnel URL and push to Telegram
app.post('/api/tunnel/register', requireHostAdmin, async (req, res) => {
  const { url } = req.body || {};
  if (!url) {
    activeCloudflareUrl = '';
    console.log('[Cloudflare Tunnel] Tunnel URL cleared (unregistered).');
    return res.json({ success: true, registered: false, activeCloudflareUrl: null });
  }
  let parsedUrl;
  try { parsedUrl = new URL(url); } catch { return res.status(400).json({ error: 'Valid https:// URL required' }); }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
    return res.status(400).json({ error: 'Valid HTTPS tunnel origin without credentials, query, or fragment required' });
  }
  const tunnelHostname = parsedUrl.hostname.toLowerCase();
  if (['api.trycloudflare.com', 'www.trycloudflare.com', 'admin.trycloudflare.com', 'dash.trycloudflare.com'].includes(tunnelHostname)) {
    return res.status(400).json({ error: 'Cloudflare internal infrastructure hostname cannot be registered as a tunnel URL' });
  }

  const normalizedUrl = url.trim().replace(/\/+$/, '');
  if (activeCloudflareUrl === normalizedUrl) {
    return res.json({ success: true, registered: true, duplicate: true, activeCloudflareUrl, telegram: { attempted: 0, succeeded: 0, duplicate: true, failed: [] } });
  }
  activeCloudflareUrl = normalizedUrl;
  console.log('[Cloudflare Tunnel] Registered/updated the active remote URL.');
  const telegram = telegramBot.isPolling
    ? await telegramBot.broadcastCloudflareUrl(activeCloudflareUrl)
    : { attempted: 0, succeeded: 0, failed: [], error: 'Telegram bot is not initialized' };
  res.json({ success: true, registered: true, activeCloudflareUrl, telegram });
});

// Explicit endpoint to unregister tunnel when shutting down
app.post('/api/tunnel/unregister', requireHostAdmin, (req, res) => {
  activeCloudflareUrl = '';
  console.log('[Cloudflare Tunnel] Remote tunnel unregistered.');
  res.json({ success: true, registered: false, activeCloudflareUrl: null });
});

// Explicit endpoint to send current streaming link (LAN or Cloudflare) to Telegram
app.post('/api/telegram/send-link', requireHostAdmin, async (req, res) => {
  const requestedUrl = req.body?.url;
  if (requestedUrl) {
    let parsed;
    try { parsed = new URL(requestedUrl); } catch { return res.status(400).json({ error: 'Invalid link URL' }); }
    const active = activeCloudflareUrl ? new URL(activeCloudflareUrl) : null;
    if (parsed.origin !== active?.origin) return res.status(400).json({ error: 'Only the currently registered tunnel can be delivered.' });
  }
  if (!telegramBot.isPolling) {
    return res.status(503).json({ registered: Boolean(activeCloudflareUrl), delivered: false, message: 'Telegram bot is not initialized; no message was sent.' });
  }
  const baseUrl = activeCloudflareUrl || `http://${getLocalIp()}:${PORT}/`;
  const delivery = await telegramBot.sendCurrentLinks(baseUrl);
  const delivered = delivery.succeeded > 0;
  res.status(delivered ? 200 : 503).json({ registered: Boolean(activeCloudflareUrl), delivered, delivery });
});

// Query tunnel status
app.get('/api/tunnel/status', requireHostAdmin, (req, res) => {
  const tgStatus = typeof telegramBot.getStatus === 'function' ? telegramBot.getStatus() : null;
  res.json({
    active: Boolean(activeCloudflareUrl),
    cloudflareUrl: activeCloudflareUrl || null,
    hasTelegram: Boolean(tgStatus?.isPolling),
    telegram: tgStatus
  });
});

// Host-only inventory and revocation controls. Pending token values are never
// returned by this endpoint; only the intentional generate-link response shows one.
app.get('/api/pair/manage', requireHostAdmin, (req, res) => {
  const now = Date.now();
  pairingRegistry.prune(now);
  const pending = [...pairingTokens.values()].map(record => ({
    source: record.source,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    telegramChatId: record.source === 'telegram' ? record.chatId : null
  }));
  const devices = Object.values(persistentDeviceSessions).map(session => ({
    id: session.deviceId,
    deviceName: session.deviceName || 'Browser',
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
    userEmail: session.userEmail || ''
  }));
  res.setHeader('Cache-Control', 'no-store');
  res.json({ pendingCount: pending.length, pending, devices, maxOutstanding: pairingRegistry.maxOutstanding });
});

app.post('/api/pair/revoke-pending', requireHostAdmin, (req, res) => {
  res.json({ success: true, revoked: pairingRegistry.revokeAll() });
});

app.post('/api/pair/revoke-device', requireHostAdmin, (req, res) => {
  const deviceId = req.body?.deviceId;
  if (typeof deviceId !== 'string' || !deviceId) return res.status(400).json({ error: 'deviceId is required' });
  let revoked = false;
  for (const [key, session] of Object.entries(persistentDeviceSessions)) {
    if (session.deviceId === deviceId) {
      delete persistentDeviceSessions[key];
      revoked = true;
    }
  }
  if (revoked) saveDeviceSessionsNow();
  res.json({ success: true, revoked });
});

// Query detailed Telegram bot readiness and subscribers status
app.get('/api/telegram/status', requireHostAdmin, (req, res) => {
  res.json(typeof telegramBot.getStatus === 'function' ? telegramBot.getStatus() : { isPolling: false, configured: false });
});

// Approve a subscriber
app.post('/api/telegram/approve', requireHostAdmin, async (req, res) => {
  const { chatId } = req.body || {};
  if (!chatId) return res.status(400).json({ error: 'chatId is required' });
  const result = telegramBot.approveSubscriber(chatId);
  if (!result.success) {
    return res.status(404).json(result);
  }
  res.json(result);
});

// Revoke a subscriber
app.post('/api/telegram/revoke', requireHostAdmin, (req, res) => {
  const { chatId } = req.body || {};
  if (!chatId) return res.status(400).json({ error: 'chatId is required' });
  const result = telegramBot.revokeSubscriber(chatId);
  if (!result.success) {
    return res.status(404).json(result);
  }
  res.json(result);
});

// Explicit pairing generation endpoint
app.post('/api/pair/generate', requireHostAdmin, async (req, res) => {
  let pairCode = null;
  try {
    const requestedNetwork = req.body?.network === 'remote' ? 'remote' : 'lan';
    if (requestedNetwork === 'remote' && !activeCloudflareUrl) {
      return res.status(409).json({ code: 'TUNNEL_UNAVAILABLE', error: 'The remote tunnel is not currently registered.' });
    }
    pairCode = createPairingToken(null, {
      source: 'qr',
      ip: getClientIp(req)
    });
    if (!pairCode) {
      return res.status(429).json({ code: 'PAIRING_LIMIT_REACHED', error: 'Too many unused pairing links are outstanding. Revoke pending links or claim one before creating another.' });
    }

    const ip = getLocalIp();
    const clientDist = path.join(__dirname, '../client/dist');
    const isProd = fs.existsSync(clientDist);
    const clientPort = process.env.CLIENT_PORT || (isProd ? PORT : 5000);
    const baseUrl = requestedNetwork === 'remote' ? activeCloudflareUrl : `http://${ip}:${clientPort}`;
    const link = new URL(baseUrl);
    link.hash = new URLSearchParams({ pair: pairCode, network: requestedNetwork }).toString();
    const clientUrl = link.toString();

    const qrCodeDataUrl = await qrcode.toDataURL(clientUrl, {
      margin: 2,
      width: 280,
      color: {
        dark: '#0f172a',
        light: '#ffffff'
      }
    });

    res.json({
      success: true,
      pairCode,
      network: requestedNetwork,
      clientUrl,
      qrCodeDataUrl,
      expiresAt: null,
      lifetime: 'until-server-shutdown'
    });
  } catch (err) {
    if (pairCode) pairingRegistry.revoke(pairCode);
    res.status(500).json({ error: 'Failed to generate pairing link' });
  }
});

// Claim pairing code from phone browser
app.post('/api/pair/claim', (req, res) => {
  const clientIp = getClientIp(req);
  const now = Date.now();

  // Rate limiting / brute-force protection
  const rl = pairingRateLimits.get(clientIp) || { attempts: 0, lockedUntil: 0 };
  if (now < rl.lockedUntil) {
    const waitSec = Math.ceil((rl.lockedUntil - now) / 1000);
    return res.status(429).json({
      code: 'PAIRING_RATE_LIMITED',
      error: `Too many failed pairing attempts. Please wait ${waitSec} seconds.`
    });
  }

  const { pairCode } = req.body || {};
  if (!pairCode || typeof pairCode !== 'string' || !/^[a-fA-F0-9]{32}$/.test(pairCode)) {
    rl.attempts++;
    rl.lastAttemptAt = now;
    if (rl.attempts >= 5) {
      rl.lockedUntil = now + 10 * 60 * 1000;
    }
    pairingRateLimits.set(clientIp, rl);
    return res.status(400).json({ code: 'PAIRING_LINK_INVALID', error: 'This pairing link is invalid. Request a new link from the host.' });
  }

  const consumed = pairingRegistry.consume(pairCode, now);
  if (!consumed.ok) {
    rl.attempts++;
    rl.lastAttemptAt = now;
    if (rl.attempts >= 5) rl.lockedUntil = now + 10 * 60 * 1000;
    pairingRateLimits.set(clientIp, rl);
    const reason = consumed.reason;
    const code = reason === 'used' ? 'PAIRING_LINK_USED' : reason === 'expired' ? 'PAIRING_LINK_EXPIRED' : 'PAIRING_LINK_INVALID';
    const message = reason === 'used'
      ? 'This pairing link has already been used. Request a new link from the host.'
      : reason === 'expired'
        ? 'This pairing link has expired. Request a new link from the host.'
        : 'This pairing link is invalid. Request a new link from the host.';
    return res.status(400).json({ code, error: message });
  }
  const { record } = consumed;
  pairingRateLimits.delete(clientIp);

  const deviceToken = crypto.randomBytes(32).toString('hex');
  const userAgent = req.headers['user-agent'] || 'Mobile Browser';

  const expiresAt = now + DEVICE_SESSION_TTL_MS;
  persistentDeviceSessions[hashDeviceToken(deviceToken)] = {
    tokenHash: true,
    deviceId: crypto.randomBytes(12).toString('hex'),
    createdAt: now,
    lastUsedAt: now,
    expiresAt,
    userEmail: sharedSession.userEmail || '',
    deviceName: userAgent.slice(0, 100),
    telegramChatId: record.source === 'telegram' ? record.chatId : null
  };
  saveDeviceSessionsNow();

  // The browser's native media element sends this cookie on every initial and
  // Range request. The credential is never returned to JavaScript.
  res.cookie('errorrtube_device', deviceToken, {
    path: '/',
    maxAge: expiresAt - now,
    sameSite: 'lax',
    httpOnly: true,
    secure: isHttpsRequest(req)
  });

  console.log(`[Mobile Pairing] Device paired successfully from ${clientIp}`);

  res.json({
    success: true,
    expiresAt,
    userEmail: sharedSession.userEmail,
    userName: sharedSession.userName,
    userPicture: sharedSession.userPicture,
    targetFolderId: sharedSession.targetFolderId || DEFAULT_FOLDER_ID
  });
});

// Unpair device
app.post('/api/pair/unpair', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const devToken = getDeviceTokenFromRequest(req);
  if (devToken) {
    delete persistentDeviceSessions[hashDeviceToken(devToken)];
    saveDeviceSessionsNow();
  }
  res.clearCookie('errorrtube_device', { path: '/', sameSite: 'lax', httpOnly: true, secure: isHttpsRequest(req) });
  res.json({ success: true, message: 'Device unpaired successfully' });
});

function getGoogleRedirectUri(req) {
  if (process.env.GOOGLE_REDIRECT_URI) return process.env.GOOGLE_REDIRECT_URI.trim();
  const rawHost = req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`;
  const host = rawHost.startsWith('127.0.0.1') ? rawHost.replace('127.0.0.1', 'localhost') : rawHost;
  const hostDomain = host.split(':')[0].toLowerCase();

  // If request arrives via Cloudflare tunnel or any public HTTPS remote proxy, redirect URI MUST be https://
  if (isHttpsRequest(req) || req.headers['cf-ray'] || hostDomain.endsWith('.trycloudflare.com') || hostDomain.endsWith('.cloudflare.com')) {
    return `https://${host}/api/auth/google/callback`;
  }

  // Pure direct local requests to localhost / 127.0.0.1 (direct browser on host machine without proxy)
  if (isDirectLocalRequest(req) && ['localhost', '127.0.0.1', '::1'].includes(hostDomain)) {
    return `http://${host}/api/auth/google/callback`;
  }

  if (activeCloudflareUrl) {
    try {
      const parsed = new URL(activeCloudflareUrl);
      return `${parsed.origin}/api/auth/google/callback`;
    } catch {}
  }

  if (['localhost', '127.0.0.1'].includes(hostDomain)) {
    return `http://${host}/api/auth/google/callback`;
  }

  if (host && !host.startsWith('192.168.') && !host.startsWith('10.') && !host.startsWith('172.') && !host.includes(':')) {
    return `https://${host}/api/auth/google/callback`;
  }
  return null;
}

// 2.5. OAuth 2.0 Backend Authorization Code Flow
app.get('/api/auth/google', (req, res, next) => {
  if (!isMultiUserMode()) {
    return requireHostAdmin(req, res, next);
  }
  next();
}, (req, res) => {
  const clientId = sharedSession.clientId || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '';
  if (!clientId) {
    return res.status(500).json({ error: 'GOOGLE_CLIENT_ID not configured on server' });
  }
  if (!clientSecret) {
    return res.status(503).json({
      code: 'SERVER_OAUTH_NOT_CONFIGURED',
      error: 'Save your Google OAuth Client Secret in Settings before connecting with automatic renewal.'
    });
  }
  const redirectUri = getGoogleRedirectUri(req);
  if (!redirectUri) {
    if (activeCloudflareUrl) {
      // When accessed via a private LAN IP while the Cloudflare tunnel is running,
      // transition the user to the active tunnel origin where Google OAuth can complete.
      const queryStr = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      return res.redirect(`${activeCloudflareUrl.replace(/\/+$/, '')}/api/auth/google${queryStr}`);
    }
    const errMsg = 'Google OAuth does not allow private LAN IPs (192.168.x.x). Start start-cloudflare.bat and sign in using your HTTPS Cloudflare link.';
    if (req.headers.accept && req.headers.accept.includes('text/html')) {
      return res.redirect(`/?auth=error&message=${encodeURIComponent(errMsg)}`);
    }
    return res.status(400).json({
      code: 'OAUTH_REDIRECT_URI_REQUIRED',
      error: errMsg
    });
  }

  const clientType = req.query.client === 'android' ? 'android' : 'web';
  const inviteCode = req.query.invite || null;
  const state = crypto.randomBytes(32).toString('hex');
  const pkce = cryptoUtils.generatePkcePair();

  oauthStates.set(state, {
    createdAt: Date.now(),
    redirectUri,
    clientType,
    inviteCode,
    codeVerifier: pkce.codeVerifier
  });

  const scopes = [
    'https://www.googleapis.com/auth/drive.readonly',
    'openid',
    'email',
    'profile'
  ].join(' ');

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.append('client_id', clientId);
  authUrl.searchParams.append('redirect_uri', redirectUri);
  authUrl.searchParams.append('response_type', 'code');
  authUrl.searchParams.append('scope', scopes);
  authUrl.searchParams.append('access_type', 'offline');
  authUrl.searchParams.append('prompt', 'consent');
  authUrl.searchParams.append('state', state);
  authUrl.searchParams.append('code_challenge', pkce.codeChallenge || pkce.challenge);
  authUrl.searchParams.append('code_challenge_method', pkce.codeChallengeMethod || 'S256');

  if (req.query.format === 'json') {
    return res.json({ url: authUrl.toString(), state });
  }
  res.redirect(authUrl.toString());
});

app.get('/api/auth/google/callback', async (req, res) => {
  const { code, state, error: authError, error_description } = req.query;

  const hasState = Boolean(state && oauthStates.has(state));
  const oauthState = hasState ? oauthStates.get(state) : null;
  const isAndroidFlow = oauthState?.clientType === 'android';

  const redirectAuthError = (message) => {
    const errParam = encodeURIComponent(message || 'Google sign-in failed');
    if (isAndroidFlow) {
      return res.redirect(`errorrtube://auth/callback?error=${errParam}`);
    }
    return res.redirect(`/?auth=error&message=${errParam}`);
  };

  // Google cancellation and consent errors include the original state. Route
  // Android users back to the app instead of stranding them in the browser.
  if (authError) {
    if (hasState) oauthStates.delete(state);
    console.warn(`[OAuth 2.0] Authorization denied: ${authError} - ${error_description || ''}`);
    const message = authError === 'access_denied'
      ? 'Sign-in was cancelled'
      : (error_description || authError);
    return redirectAuthError(message);
  }

  if (!hasState) {
    console.warn('[OAuth 2.0] CSRF State validation failed: missing or unrecognized state.');
    return res.status(400).json({ error: 'CSRF validation failed: invalid state parameter' });
  }

  oauthStates.delete(state);
  const stateAge = Date.now() - oauthState.createdAt;
  const callbackUri = getGoogleRedirectUri(req);
  if (!callbackUri || callbackUri !== oauthState.redirectUri) {
    return redirectAuthError('OAuth redirect URI changed during authorization. Start sign-in again from the registered host.');
  }
  if (stateAge > 10 * 60 * 1000) {
    return redirectAuthError('OAuth state has expired. Please initiate login again.');
  }

  if (!code) {
    return redirectAuthError('Missing authorization code in callback');
  }

  const clientId = sharedSession.clientId || process.env.GOOGLE_CLIENT_ID || '';
  const clientSecret = sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = callbackUri;

  try {
    const tokenParams = new URLSearchParams();
    tokenParams.append('code', code);
    tokenParams.append('client_id', clientId);
    if (clientSecret) tokenParams.append('client_secret', clientSecret);
    tokenParams.append('redirect_uri', redirectUri);
    tokenParams.append('grant_type', 'authorization_code');
    if (oauthState?.codeVerifier) {
      tokenParams.append('code_verifier', oauthState.codeVerifier);
    }

    const tokenUrl = process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token';
    const tokenRes = await axios.post(tokenUrl, tokenParams.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    const tokenData = tokenRes.data;
    if (!tokenData?.access_token) {
      throw new Error('Google OAuth response did not contain an access_token');
    }

    // Retrieve user profile
    let userSub = '';
    let userEmail = '';
    let userName = '';
    let userPicture = '';
    try {
      const userinfoUrl = process.env.GOOGLE_USERINFO_URL || 'https://www.googleapis.com/oauth2/v3/userinfo';
      const userRes = await axios.get(userinfoUrl, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` }
      });
      userSub = userRes.data?.sub || '';
      userEmail = (userRes.data?.email || '').trim().toLowerCase();
      userName = userRes.data?.name || userEmail.split('@')[0];
      userPicture = userRes.data?.picture || '';
    } catch (userErr) {
      console.warn('[OAuth 2.0] Could not fetch userinfo profile:', userErr.message);
    }

    // MULTI-ACCOUNT MODE HANDLER
    if (isMultiUserMode()) {
      if (!userEmail) {
        throw new Error('Could not determine user email from Google Profile');
      }

      let account = accountManager.getAccountByGoogleSub(userSub) || accountManager.getAccountByEmail(userEmail);

      if (account) {
        if (account.status === 'disabled') {
          const errParam = encodeURIComponent('This account has been disabled by an administrator.');
          if (oauthState.clientType === 'android') {
            return res.redirect(`errorrtube://auth/callback?error=${errParam}`);
          }
          return res.redirect(`/?auth=error&message=${errParam}`);
        }

        accountManager.updateAccount(account.id, {
          name: userName,
          picture: userPicture,
          googleSub: userSub,
          lastLoginAt: Date.now(),
          ...(tokenData.refresh_token ? { refreshToken: tokenData.refresh_token } : {})
        });
        account = accountManager.getAccountById(account.id);
      } else {
        const allAccounts = accountManager.listAccounts();
        const isFirstAccount = allAccounts.length === 0;

        if (!isFirstAccount && process.env.REQUIRE_INVITE !== 'false') {
          const inviteValid = accountManager.validateInvite(oauthState.inviteCode);
          if (!inviteValid.valid) {
            const inviteMessage = {
              expired: 'Invite code expired. Ask the owner for a new invite link.',
              exhausted: 'Invite code has already been used. Ask the owner for a new invite link.',
              email_mismatch: 'This invite is for a different Google account.',
              invalid_or_revoked: 'Invite code is invalid or was revoked.',
              missing_code: 'A valid invite code is required for registration.'
            }[inviteValid.reason] || 'A valid invite code is required for registration.';
            const errParam = encodeURIComponent(inviteMessage);
            if (oauthState.clientType === 'android') {
              return res.redirect(`errorrtube://auth/callback?error=${errParam}`);
            }
            return res.redirect(`/?auth=error&message=${errParam}`);
          }
          accountManager.consumeInvite(oauthState.inviteCode, userEmail);
        }

        if (!tokenData.refresh_token) {
          const errParam = encodeURIComponent('Google did not issue an offline refresh token. Remove this app from your Google Account security permissions and connect again.');
          if (oauthState.clientType === 'android') {
            return res.redirect(`errorrtube://auth/callback?error=${errParam}`);
          }
          return res.redirect(`/?auth=error&message=${errParam}`);
        }

        account = accountManager.createAccount({
          googleSub: userSub,
          email: userEmail,
          name: userName,
          picture: userPicture,
          refreshToken: tokenData.refresh_token,
          role: isFirstAccount ? 'owner' : 'member'
        });
      }

      // Cache the access token in memory
      authMiddleware.setCachedAccessToken(account.id, tokenData.access_token, (tokenData.expires_in || 3600) * 1000);

      // Create durable device session
      const userAgent = req.headers['user-agent'] || 'Browser';
      const clientIp = getClientIp(req);
      const deviceType = oauthState.clientType === 'android' ? 'android' : 'web';
      const sessionRecord = accountManager.createDeviceSession(account.id, {
        deviceName: deviceType === 'android' ? 'Android App' : userAgent,
        userAgent,
        ipAddress: clientIp,
        deviceType
      });

      // Android flow: handoff code returned via custom deep link
      if (oauthState.clientType === 'android') {
        const handoff = accountManager.createHandoff(account.id, sessionRecord.rawToken);
        const handoffCode = handoff.handoffCode || handoff;
        console.log(`[OAuth 2.0] Multi-account sign-in handoff created for Android user: ${account.email}`);
        return res.redirect(`errorrtube://auth/callback?handoff=${encodeURIComponent(handoffCode)}`);
      }

      // Web flow: Set HttpOnly session cookie
      res.cookie('errorrtube_session', sessionRecord.rawToken, {
        path: '/',
        maxAge: DEVICE_SESSION_TTL_MS,
        sameSite: 'lax',
        httpOnly: true,
        secure: isHttpsRequest(req)
      });

      console.log(`[OAuth 2.0] Multi-account sign-in success: ${account.email} (${sessionRecord.sessionId})`);
      return res.redirect('/?auth=success');
    }

    // SINGLE-USER LEGACY HANDLER
    const existingEmail = (sharedSession.userEmail || '').trim().toLowerCase();
    const authorizedEmail = (userEmail || '').trim().toLowerCase();
    const refreshToken = tokenData.refresh_token || (
      existingEmail && existingEmail === authorizedEmail
        ? (sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN || '')
        : ''
    );
    if (!refreshToken) {
      throw new Error('Google did not issue an offline refresh token. Remove this app from your Google Account and connect again.');
    }

    sharedSession.accessToken = tokenData.access_token;
    sharedSession.refreshToken = refreshToken;
    sharedSession.tokenTimestamp = Date.now().toString();
    sharedSession.userEmail = userEmail;
    sharedSession.userName = userName;
    sharedSession.userPicture = userPicture;
    sharedSession.updatedAt = new Date().toISOString();
    saveSession();

    console.log(`[OAuth 2.0] Authorization complete for user: ${userEmail || 'authenticated user'}`);
    res.redirect('/?auth=success');
  } catch (exchangeErr) {
    console.error('[OAuth 2.0] Token exchange error:', exchangeErr.stack || exchangeErr.message);
    const errParam = encodeURIComponent(exchangeErr.message || 'Token exchange failed');
    if (oauthState?.clientType === 'android') {
      return res.redirect(`errorrtube://auth/callback?error=${errParam}`);
    }
    res.redirect(`/?auth=error&message=${errParam}`);
  }
});

// Single-use handoff exchange endpoint for Android Custom Tabs / system browser return
app.post('/api/auth/handoff/exchange', (req, res) => {
  const { handoffCode } = req.body || {};
  if (!handoffCode || typeof handoffCode !== 'string') {
    return res.status(400).json({ error: 'Missing handoffCode' });
  }

  const handoff = accountManager.consumeHandoff(handoffCode);
  if (!handoff) {
    return res.status(400).json({ error: 'Invalid or expired handoff code' });
  }

  const account = accountManager.getAccountById(handoff.accountId);
  if (!account || account.status === 'disabled') {
    return res.status(403).json({ error: 'Account disabled or not found' });
  }

  // Issue server-validated HttpOnly session cookie into Android WebView CookieManager
  res.cookie('errorrtube_session', handoff.sessionToken, {
    path: '/',
    maxAge: DEVICE_SESSION_TTL_MS,
    sameSite: 'lax',
    httpOnly: true,
    secure: isHttpsRequest(req)
  });

  res.json({
    success: true,
    account: {
      id: account.id,
      email: account.email,
      name: account.name,
      picture: account.picture,
      role: account.role
    }
  });
});

// Explicit user logout
app.post('/api/auth/logout', (req, res) => {
  if (isMultiUserMode()) {
    const cookies = authMiddleware.parseCookies(req.headers?.cookie);
    const sessionToken = cookies['errorrtube_session'] || cookies['errorrtube_device'];
    if (sessionToken) {
      accountManager.revokeSession(sessionToken);
    }
    res.clearCookie('errorrtube_session', { path: '/', sameSite: 'lax', httpOnly: true, secure: isHttpsRequest(req) });
    res.clearCookie('errorrtube_device', { path: '/', sameSite: 'lax', httpOnly: true, secure: isHttpsRequest(req) });
    return res.json({ success: true, message: 'Logged out successfully' });
  }

  const devToken = getDeviceTokenFromRequest(req);
  if (devToken) {
    delete persistentDeviceSessions[hashDeviceToken(devToken)];
    saveDeviceSessionsNow();
  }
  res.clearCookie('errorrtube_device', { path: '/', sameSite: 'lax', httpOnly: true, secure: isHttpsRequest(req) });
  res.json({ success: true, message: 'Logged out successfully' });
});

// Device sessions management for authenticated user
app.get('/api/auth/devices', authMiddleware.requireAuth, (req, res) => {
  if (isMultiUserMode() && req.accountId) {
    const currentSessionId = req.session?.sessionId;
    const sessions = accountManager.listSessionsForAccount(req.accountId).map(s => ({
      id: s.sessionId,
      sessionId: s.sessionId,
      deviceId: s.deviceId,
      deviceName: s.deviceName,
      deviceType: s.clientType,
      userAgent: s.deviceName,
      ip: s.ip,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      lastSeenAt: s.lastUsedAt,
      expiresAt: s.expiresAt,
      isCurrent: Boolean(currentSessionId && currentSessionId === s.sessionId)
    }));
    return res.json({ success: true, devices: sessions });
  }
  res.json({ success: true, devices: [] });
});

app.post('/api/auth/devices/revoke', authMiddleware.requireAuth, (req, res) => {
  const { sessionId, deviceId } = req.body || {};
  if (!sessionId && !deviceId) {
    return res.status(400).json({ error: 'sessionId or deviceId required' });
  }

  if (isMultiUserMode() && req.accountId) {
    let revoked = sessionId
      ? accountManager.revokeSessionById(req.accountId, sessionId)
      : false;
    if (!revoked && deviceId) {
      revoked = accountManager.revokeDeviceById(req.accountId, deviceId);
    }
    const revokingCurrent = Boolean(
      req.session && (
        (sessionId && req.session.sessionId === sessionId) ||
        (deviceId && req.session.deviceId === deviceId)
      )
    );
    if (revokingCurrent) {
      res.clearCookie('errorrtube_session', { path: '/', sameSite: 'lax', httpOnly: true, secure: isHttpsRequest(req) });
    }
    return res.json({ success: true, revoked, signedOutCurrentDevice: revokingCurrent });
  }
  res.json({ success: false });
});

// Admin accounts management
app.get('/api/admin/accounts', authMiddleware.requireAdmin, (req, res) => {
  if (isMultiUserMode()) {
    const accounts = accountManager.listAccounts().map(acc => {
      const sessions = accountManager.listSessionsForAccount(acc.id);
      return {
        id: acc.id,
        email: acc.email,
        name: acc.name,
        picture: acc.picture,
        role: acc.role,
        status: acc.status,
        createdAt: acc.createdAt,
        lastLoginAt: acc.lastLoginAt,
        sessionCount: sessions.length
      };
    });
    return res.json({ success: true, accounts });
  }
  res.json({ success: true, accounts: [] });
});

app.post('/api/admin/accounts/status', authMiddleware.requireAdmin, (req, res) => {
  const { accountId, status } = req.body || {};
  if (!accountId || !['active', 'disabled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid accountId or status' });
  }
  const acc = accountManager.getAccountById(accountId);
  if (!acc) return res.status(404).json({ error: 'Account not found' });
  if (acc.role === 'owner' && status === 'disabled') {
    return res.status(400).json({ error: 'Cannot disable the owner account' });
  }
  accountManager.setAccountStatus(accountId, status);
  if (status === 'disabled') {
    accountManager.revokeAllSessionsForAccount(accountId);
  }
  res.json({ success: true, accountId, status });
});

app.post('/api/admin/accounts/revoke-sessions', authMiddleware.requireAdmin, (req, res) => {
  const { accountId } = req.body || {};
  if (!accountId) return res.status(400).json({ error: 'accountId required' });
  const count = accountManager.revokeAllSessionsForAccount(accountId);
  res.json({ success: true, revokedCount: count });
});

app.get('/api/admin/invites', authMiddleware.requireAdmin, (req, res) => {
  res.json({ success: true, invites: accountManager.listInvites() });
});

app.post('/api/admin/invites', authMiddleware.requireAdmin, (req, res) => {
  const { maxUses, expiresAt } = req.body || {};
  const invite = accountManager.createInvite({
    createdBy: req.userEmail || 'admin',
    maxUses: Number(maxUses) || 1,
    expiresAt: expiresAt ? Number(expiresAt) : null
  });
  res.json({ success: true, invite });
});

app.delete('/api/admin/invites/:code', authMiddleware.requireAdmin, (req, res) => {
  const revoked = accountManager.revokeInvite(req.params.code);
  res.json({ success: true, revoked });
});

app.post('/api/auth/refresh', (req, res, next) => {
  if (!requireDeviceOrLocal(req, res)) return;
  next();
}, async (req, res) => {
  const newAccessToken = await refreshAccessTokenWithGoogle();
  if (newAccessToken) {
    return res.json({
      success: true,
      message: 'Access token renewed successfully',
      userEmail: sharedSession.userEmail
    });
  }
  return res.status(401).json({
    code: 'REFRESH_FAILED',
    error: 'Failed to renew access token. Please re-authenticate.'
  });
});

app.post('/api/auth/revoke', requireHostAdmin, async (req, res) => {
  const tokenToRevoke = sharedSession.refreshToken || sharedSession.accessToken;
  if (tokenToRevoke) {
    try {
      await axios.post(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`, null, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
      console.log('[OAuth 2.0] Token successfully revoked with Google');
    } catch (revokeErr) {
      console.warn('[OAuth 2.0] Upstream token revoke warning:', revokeErr.response?.data?.error || revokeErr.message);
    }
  }

  sharedSession.accessToken = '';
  sharedSession.refreshToken = '';
  sharedSession.tokenTimestamp = null;
  sharedSession.userEmail = '';
  sharedSession.userName = '';
  sharedSession.userPicture = '';
  sharedSession.updatedAt = new Date().toISOString();
  saveSession();

  res.json({ success: true, message: 'Google Drive authorization revoked successfully' });
});

// 3. Shared Session (Sanitized for client consumption - never leaks raw tokens or secrets)
app.get('/api/session', async (req, res) => {
  if (isMultiUserMode()) {
    if (req.account && req.session) {
      let activeToken = await authMiddleware.getAccountAccessToken(req.rawAccount);
      const isOwner = req.account.role === 'owner';
      const userHistory = (persistentHistory.accounts && persistentHistory.accounts[req.account.id]) || {};
      return res.json({
        isAuthenticated: true,
        isMultiUser: true,
        isPaired: true,
        isLocalhost: isDirectLocalRequest(req),
        hasToken: Boolean(activeToken),
        hasOAuth: Boolean(activeToken),
        hasApiKey: false,
        hasRefreshToken: Boolean(req.rawAccount?.encryptedRefreshToken),
        canRefreshOAuth: true,
        targetFolderId: req.account.folderSettings?.targetFolderId || DEFAULT_FOLDER_ID,
        userEmail: req.account.email,
        userName: req.account.name,
        userPicture: req.account.picture,
        role: req.account.role,
        isAdmin: isOwner,
        accountId: req.account.id,
        deviceId: req.session.deviceId,
        sessionId: req.session.sessionId,
        tokenTimestamp: req.session.createdAt,
        updatedAt: req.account.updatedAt,
        googleClientId: sharedSession.clientId || process.env.GOOGLE_CLIENT_ID || '',
        watchHistory: userHistory
      });
    }

    return res.json({
      isAuthenticated: false,
      isMultiUser: true,
      isPaired: false,
      isLocalhost: isDirectLocalRequest(req),
      hasToken: false,
      hasOAuth: false,
      hasApiKey: false,
      hasRefreshToken: false,
      canRefreshOAuth: false,
      targetFolderId: DEFAULT_FOLDER_ID,
      userEmail: '',
      userName: '',
      userPicture: '',
      role: '',
      isAdmin: false,
      accountId: null,
      deviceId: null,
      googleClientId: sharedSession.clientId || process.env.GOOGLE_CLIENT_ID || '',
      watchHistory: {}
    });
  }

  if (!requireDeviceOrLocal(req, res)) return;
  const authState = isAuthorizedDeviceOrLocal(req);
  let activeToken = (sharedSession.accessToken && !expiredTokens.has(sharedSession.accessToken)) ? sharedSession.accessToken : '';
  const refreshToken = sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN || '';
  const clientSecret = sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '';
  const clientId = sharedSession.clientId || process.env.GOOGLE_CLIENT_ID || '';
  const tokenAge = sharedSession.tokenTimestamp
    ? Date.now() - parseInt(sharedSession.tokenTimestamp, 10)
    : Infinity;

  if (authState.authorized && refreshToken && clientSecret && clientId && (!activeToken || tokenAge > 50 * 60 * 1000)) {
    const renewedToken = await refreshAccessTokenWithGoogle();
    if (renewedToken) activeToken = renewedToken;
  }

  const hasAuth = Boolean(activeToken || sharedSession.apiKey);
  res.json({
    isAuthenticated: hasAuth,
    isMultiUser: false,
    isPaired: Boolean(authState.isDevice),
    isLocalhost: Boolean(authState.isLocalhost),
    hasToken: hasAuth,
    hasOAuth: Boolean(activeToken),
    hasApiKey: Boolean(sharedSession.apiKey),
    hasRefreshToken: Boolean(refreshToken),
    canRefreshOAuth: Boolean(clientId && clientSecret),
    targetFolderId: sharedSession.targetFolderId || DEFAULT_FOLDER_ID,
    userEmail: activeToken ? sharedSession.userEmail : (authState.authorized ? (authState.userEmail || sharedSession.userEmail || '') : ''),
    userName: activeToken ? sharedSession.userName : (authState.authorized ? (sharedSession.userName || '') : ''),
    userPicture: activeToken ? sharedSession.userPicture : (authState.authorized ? (sharedSession.userPicture || '') : ''),
    tokenTimestamp: activeToken ? sharedSession.tokenTimestamp : null,
    updatedAt: sharedSession.updatedAt,
    googleClientId: clientId,
    watchHistory: getWatchHistoryForEmail(sharedSession.userEmail)
  });
});

app.post('/api/session', (req, res, next) => {
  if (isMultiUserMode()) {
    if (!req.account) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const { targetFolderId, watchHistory } = req.body;
    if (targetFolderId && typeof targetFolderId === 'string') {
      accountManager.updateAccount(req.account.id, {
        folderSettings: {
          ...(req.account.folderSettings || {}),
          targetFolderId: targetFolderId.trim()
        }
      });
    }
    if (watchHistory && typeof watchHistory === 'object') {
      if (!persistentHistory.accounts) persistentHistory.accounts = {};
      if (!persistentHistory.accounts[req.account.id]) persistentHistory.accounts[req.account.id] = {};
      for (const [fileId, item] of Object.entries(watchHistory)) {
        const mergedItem = mergeWatchRecord(persistentHistory.accounts[req.account.id][fileId] || {}, item);
        persistentHistory.accounts[req.account.id][fileId] = mergedItem;
      }
      saveWatchHistoryDebounced();
    }
    const acc = accountManager.getAccountById(req.account.id);
    return res.json({
      success: true,
      message: 'Account settings saved',
      targetFolderId: acc?.folderSettings?.targetFolderId || DEFAULT_FOLDER_ID,
      watchHistory: persistentHistory.accounts?.[req.account.id] || {}
    });
  }

  requireHostAdmin(req, res, next);
}, (req, res) => {
  const {
    token,
    apiKey,
    targetFolderId,
    userEmail,
    userName,
    userPicture,
    refreshToken,
    clientSecret,
    clientId,
    tokenTimestamp,
    watchHistory
  } = req.body;

  const effectiveEmail = (userEmail || sharedSession.userEmail || '').trim().toLowerCase();
  const previousEmail = (sharedSession.userEmail || '').trim().toLowerCase();
  const accountChanged = Boolean(effectiveEmail && previousEmail && effectiveEmail !== previousEmail);

  // Merge incoming watchHistory into permanent store
  if (watchHistory && typeof watchHistory === 'object') {
    for (const [fileId, item] of Object.entries(watchHistory)) {
      const mergedItem = mergeWatchRecord(
        (effectiveEmail && persistentHistory.users[effectiveEmail]?.[fileId]) || persistentHistory.global[fileId] || {},
        item
      );
      if (effectiveEmail) {
        if (!persistentHistory.users[effectiveEmail]) persistentHistory.users[effectiveEmail] = {};
        persistentHistory.users[effectiveEmail][fileId] = mergedItem;
      }
      persistentHistory.global[fileId] = mergedItem;
    }
    saveWatchHistoryDebounced();
  }

  const syncedWatchHistory = getWatchHistoryForEmail(effectiveEmail);

  let newAccessToken = sharedSession.accessToken;
  if (token === '' || token === null) {
    newAccessToken = '';
  } else if (token && !expiredTokens.has(token)) {
    newAccessToken = token;
    expiredTokens.delete(token);
  }

  sharedSession = {
    accessToken: newAccessToken,
    refreshToken: refreshToken !== undefined ? refreshToken : (accountChanged ? '' : sharedSession.refreshToken),
    clientSecret: clientSecret !== undefined ? clientSecret : sharedSession.clientSecret,
    clientId: clientId !== undefined ? clientId : sharedSession.clientId,
    apiKey: apiKey !== undefined ? apiKey : sharedSession.apiKey,
    targetFolderId: targetFolderId || sharedSession.targetFolderId || DEFAULT_FOLDER_ID,
    userEmail: newAccessToken ? (userEmail || sharedSession.userEmail) : '',
    userName: newAccessToken ? (userName || sharedSession.userName) : '',
    userPicture: newAccessToken ? (userPicture || sharedSession.userPicture) : '',
    tokenTimestamp: newAccessToken ? (tokenTimestamp || sharedSession.tokenTimestamp || Date.now().toString()) : null,
    watchHistory: syncedWatchHistory,
    updatedAt: new Date().toISOString()
  };

  saveSession();
  console.log('Synced Google Drive session to disk. Mobile Wi-Fi ready:', sharedSession.userEmail || (sharedSession.apiKey ? 'Public API Key' : 'Active session'));

  res.json({
    success: true,
    message: 'Session synced with local server',
    watchHistory: syncedWatchHistory,
    canRefreshOAuth: Boolean((sharedSession.clientId || process.env.GOOGLE_CLIENT_ID) && (sharedSession.clientSecret || process.env.GOOGLE_CLIENT_SECRET))
  });
});

// Dedicated endpoints for syncing Watch History & "Already Watched" status
// Supports cross-device synchronization for the same Gmail account
app.get('/api/history', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;

  if (isMultiUserMode()) {
    const accountId = req.accountId;
    const accountHistory = (persistentHistory.accounts && persistentHistory.accounts[accountId]) || {};
    return res.json({
      success: true,
      watchHistory: accountHistory,
      userEmail: req.userEmail
    });
  }

  // Authoritative email bound to the server's session, rejecting spoofed email queries from LAN clients
  const sessionEmail = (sharedSession.userEmail || '').trim().toLowerCase();
  const reqEmail = (req.query.userEmail || req.query.email || '').trim().toLowerCase();
  const effectiveEmail = sessionEmail || reqEmail || '';
  res.json({
    success: true,
    watchHistory: getWatchHistoryForEmail(effectiveEmail),
    userEmail: effectiveEmail
  });
});

app.post('/api/history', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId, currentTime, duration, progress, watched, userEmail } = req.body || {};
  if (!fileId || typeof fileId !== 'string' || fileId.length > 256 || fileId.includes('/') || fileId.includes('\\')) {
    return res.status(400).json({ error: 'Missing or invalid fileId' });
  }

  const safeCurrentTime = Number.isFinite(Number(currentTime)) ? Math.max(0, Number(currentTime)) : 0;
  const safeDuration = Number.isFinite(Number(duration)) ? Math.max(0, Number(duration)) : 0;
  const safeProgress = Number.isFinite(Number(progress)) ? Math.max(0, Math.min(100, Math.round(Number(progress)))) : 0;
  const safeWatched = Boolean(watched || safeProgress >= 90 || (safeDuration > 0 && safeCurrentTime >= safeDuration - 15));

  if (isMultiUserMode()) {
    const accountId = req.accountId;
    if (!persistentHistory.accounts) persistentHistory.accounts = {};
    if (!persistentHistory.accounts[accountId]) persistentHistory.accounts[accountId] = {};

    const existingItem = persistentHistory.accounts[accountId][fileId] || {};
    const updatedRecord = mergeWatchRecord(existingItem, {
      currentTime: safeCurrentTime,
      duration: safeDuration,
      progress: safeWatched ? 100 : safeProgress,
      watched: safeWatched
    });

    persistentHistory.accounts[accountId][fileId] = updatedRecord;
    saveWatchHistoryDebounced();

    return res.json({
      success: true,
      userEmail: req.userEmail,
      watchHistory: persistentHistory.accounts[accountId],
      record: updatedRecord
    });
  }

  // Authoritative email bound to the server's session, rejecting spoofed email bodies from LAN clients
  const authState = isAuthorizedDeviceOrLocal(req);
  const sessionEmail = (authState.userEmail || sharedSession.userEmail || '').trim().toLowerCase();
  const reqEmail = (userEmail || req.query.userEmail || '').trim().toLowerCase();
  const effectiveEmail = (authState.isAdmin && reqEmail) ? reqEmail : (sessionEmail || '');

  const existingItem = (effectiveEmail && persistentHistory.users[effectiveEmail]?.[fileId]) ||
    persistentHistory.global[fileId] ||
    sharedSession.watchHistory?.[fileId] ||
    {};

  const updatedRecord = mergeWatchRecord(existingItem, {
    currentTime: safeCurrentTime,
    duration: safeDuration,
    progress: safeWatched ? 100 : safeProgress,
    watched: safeWatched
  });

  // Permanently save under the Gmail user account
  if (effectiveEmail) {
    if (!persistentHistory.users[effectiveEmail]) {
      persistentHistory.users[effectiveEmail] = {};
    }
    persistentHistory.users[effectiveEmail][fileId] = updatedRecord;
  }

  // Also maintain global history for fallback/general view
  persistentHistory.global[fileId] = updatedRecord;

  // Keep sharedSession watchHistory updated
  if (!sharedSession.watchHistory) {
    sharedSession.watchHistory = {};
  }
  sharedSession.watchHistory[fileId] = updatedRecord;

  saveWatchHistoryDebounced();
  saveSession();

  res.json({
    success: true,
    userEmail: effectiveEmail,
    watchHistory: getWatchHistoryForEmail(effectiveEmail),
    record: updatedRecord
  });
});

app.delete('/api/session', requireHostAdmin, (req, res) => {
  const currentGlobalHistory = getWatchHistoryForEmail('');
  sharedSession = {
    accessToken: '',
    refreshToken: '',
    clientSecret: '',
    apiKey: process.env.GOOGLE_API_KEY || '',
    targetFolderId: DEFAULT_FOLDER_ID,
    userEmail: '',
    userName: '',
    userPicture: '',
    tokenTimestamp: null,
    watchHistory: currentGlobalHistory,
    updatedAt: null
  };

  saveSession();
  res.json({ success: true, message: 'Google Drive session logged out locally' });
});

// 4. Demo Videos & Subtitles
app.get('/api/demo/files', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  res.json({
    folders: DEMO_FOLDERS,
    files: DEMO_VIDEOS
  });
});

app.get('/api/demo/subtitles/:lang', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { lang } = req.params;
  const content = SAMPLE_SUBTITLES[lang] || SAMPLE_SUBTITLES.en;
  res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
  res.send(content);
});

const DEFAULT_ROOT_FOLDERS = [
  { id: '1QitZHIUY-G3-2ojvRcBJ5g12-fdtuohE', name: 'Berlin', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-01T00:00:00.000Z', modifiedTime: '2026-01-01T00:00:00.000Z' },
  { id: '1shJC6tm3IrwuNB7bp3rSlIG2xwZ7Lpbk', name: 'Bollywood', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-01T00:00:00.000Z', modifiedTime: '2026-01-01T00:00:00.000Z' },
  { id: '1WnNXuHQnYoEQkzrhjFMNKUTwwnwdR31R', name: 'Multiverse', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-02T00:00:00.000Z', modifiedTime: '2026-01-02T00:00:00.000Z' },
  { id: '1ekPC2TqGoI38ciX2A-ZDyac47rT96fN0', name: 'Farzi', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-03T00:00:00.000Z', modifiedTime: '2026-01-03T00:00:00.000Z' },
  { id: '1r1ljt9Ps0dK6rQFyB1fCN7a228sM0ppl', name: 'Alice in Broderland', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-04T00:00:00.000Z', modifiedTime: '2026-01-04T00:00:00.000Z' },
  { id: '1QR8ZEsSK0bq1QLJjKXtpA2HF0MYR0FFz', name: 'Kaala Paani', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-05T00:00:00.000Z', modifiedTime: '2026-01-05T00:00:00.000Z' },
  { id: '17Xl9tMAN8DeN3PFINmBs6hF-_0nfVaHY', name: 'Panchyat', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-06T00:00:00.000Z', modifiedTime: '2026-01-06T00:00:00.000Z' },
  { id: '120vGtVXq9Rp4_I-A5XKrsyUiUCHEgD6V', name: 'TypeWriter', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-07T00:00:00.000Z', modifiedTime: '2026-01-07T00:00:00.000Z' },
  { id: '1QoK7KRLsevIkR08QaU3EBaohc_2PfM3m', name: 'MirzaPur', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-08T00:00:00.000Z', modifiedTime: '2026-01-08T00:00:00.000Z' },
  { id: '19f2R7i0KHlgc5qBr2cPJNmJshmox6pZ3', name: 'Dark', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-09T00:00:00.000Z', modifiedTime: '2026-01-09T00:00:00.000Z' },
  { id: '18EF4rX_P7KZhGT_YfGcI9DsObk0wais3', name: 'Kota Factory', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-10T00:00:00.000Z', modifiedTime: '2026-01-10T00:00:00.000Z' },
  { id: '1YaIFidijW-SMhnO3_ymoogIANxXHiuw7', name: 'The Family Man', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-11T00:00:00.000Z', modifiedTime: '2026-01-11T00:00:00.000Z' },
  { id: '1jugxQHawXv68Ua5fk_3cvHlTMO_4Gu0c', name: 'Hollywood', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-12T00:00:00.000Z', modifiedTime: '2026-01-12T00:00:00.000Z' },
  { id: '1vwvGRXn2IH-de5blTZsL6C-Y-zB9wE5h', name: 'Cartoons ', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-13T00:00:00.000Z', modifiedTime: '2026-01-13T00:00:00.000Z' },
  { id: '1zslepY58impfz9BcJe2JyeuR1kN701p4', name: 'Marvel Movies', mimeType: 'application/vnd.google-apps.folder', isFolder: true, createdTime: '2026-01-14T00:00:00.000Z', modifiedTime: '2026-01-14T00:00:00.000Z' }
];

// 5. Google Drive Files & Folders (Strictly Separated: Folders as Folders, Videos as Videos)
app.get('/api/drive/files', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;

  let token = null;
  let apiKey = null;
  let folderId = req.query.folderId;

  if (isMultiUserMode()) {
    if (!req.account) {
      return res.status(401).json({
        error: 'Not authenticated with Google Drive',
        sessionExpired: true,
        message: 'Sign in with your Google account to access your library.'
      });
    }
    token = await authMiddleware.getAccountAccessToken(req.rawAccount);
    if (!token) {
      return res.status(401).json({
        error: 'Google Drive session expired',
        sessionExpired: true,
        message: 'Your Google Drive connection has expired. Please sign in again.'
      });
    }
    const userTargetFolderId = req.account.folderSettings?.targetFolderId || DEFAULT_FOLDER_ID;
    folderId = folderId || userTargetFolderId;
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
    folderId = folderId || sharedSession.targetFolderId;
  }

  const search = req.query.search;
  const isRoot = !folderId || folderId === 'root' || folderId === (isMultiUserMode() ? (req.account?.folderSettings?.targetFolderId || DEFAULT_FOLDER_ID) : sharedSession.targetFolderId) || folderId === DEFAULT_FOLDER_ID;

  if (!token && !apiKey) {
    if (isRoot) {
      return res.json({
        folders: DEFAULT_ROOT_FOLDERS.map(f => folderArtwork.attachFolderArtwork(f)),
        files: [],
        sessionExpired: true,
        message: 'Google login needed. Showing library folders.'
      });
    }
    return res.status(401).json({
      error: 'Not authenticated with Google Drive',
      sessionExpired: true,
      message: 'Sign in with Google or enter your access token/API key in settings.'
    });
  }

  // Handle root when using API key only (Google Drive rejects 'root' with API keys)
  let effectiveFolderId = folderId;
  if ((!effectiveFolderId || effectiveFolderId === 'root') && !token && apiKey) {
    effectiveFolderId = sharedSession.targetFolderId || DEFAULT_FOLDER_ID;
  }

  const queryParts = ['trashed = false'];

  if (effectiveFolderId && effectiveFolderId !== 'root') {
    queryParts.push(`'${effectiveFolderId}' in parents`);
  }

  if (search && search.trim()) {
    queryParts.push(`name contains '${search.trim().replace(/'/g, "\\'")}'`);
  }

  const q = queryParts.join(' and ');
  const incomingPageToken = typeof req.query.pageToken === 'string' && req.query.pageToken.trim() ? req.query.pageToken.trim() : null;
  const requestedPageSize = Math.min(1000, Math.max(10, parseInt(req.query.pageSize, 10) || (incomingPageToken ? 200 : 1000)));
  const isSinglePage = Boolean(incomingPageToken || req.query.pageSize || req.query.paginate === 'true');

  try {
    let allItems = [];
    let pageToken = incomingPageToken;
    let pageCount = 0;
    const MAX_PAGES = isSinglePage ? 1 : 10;
    let useToken = Boolean(token);

    try {
      do {
        const requestParams = {
          q,
          fields: 'nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime, thumbnailLink, videoMediaMetadata, iconLink, webViewLink, capabilities(canDownload), permissions(role, type))',
          orderBy: 'folder, modifiedTime desc',
          pageSize: isSinglePage ? requestedPageSize : 1000,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true
        };
        if (pageToken) requestParams.pageToken = pageToken;
        if (apiKey) requestParams.key = apiKey;

        const requestHeaders = {};
        if (useToken && token) requestHeaders.Authorization = `Bearer ${token}`;

        const driveRes = await axios.get('https://www.googleapis.com/drive/v3/files', {
          headers: requestHeaders,
          params: requestParams
        });

        const pageFiles = driveRes.data.files || [];
        allItems = allItems.concat(pageFiles);
        pageToken = driveRes.data.nextPageToken || null;
        pageCount++;
      } while (pageToken && pageCount < MAX_PAGES);
    } catch (reqErr) {
      const isAuthErr = reqErr.response?.status === 401 ||
        String(reqErr.response?.data?.error?.message || '').toLowerCase().includes('invalid authentication credentials') ||
        String(reqErr.response?.data?.error?.message || '').toLowerCase().includes('invalid_grant');

      if (isAuthErr && useToken && apiKey) {
        console.log('Google Drive files request failed with OAuth token (401), automatically retrying with Public API Key...');
        if (rawToken) expiredTokens.add(rawToken);
        if (token) expiredTokens.add(token);
        if (sharedSession.accessToken) {
          sharedSession.accessToken = '';
          saveSession();
        }
        useToken = false;
        allItems = [];
        pageToken = incomingPageToken;
        pageCount = 0;

        do {
          const retryParams = {
            q,
            fields: 'nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime, thumbnailLink, videoMediaMetadata, iconLink, webViewLink, capabilities(canDownload), permissions(role, type))',
            orderBy: 'folder, modifiedTime desc',
            pageSize: isSinglePage ? requestedPageSize : 1000,
            supportsAllDrives: true,
            includeItemsFromAllDrives: true,
            key: apiKey
          };
          if (pageToken) retryParams.pageToken = pageToken;

          const retryRes = await axios.get('https://www.googleapis.com/drive/v3/files', {
            params: retryParams
          });

          const pageFiles = retryRes.data.files || [];
          allItems = allItems.concat(pageFiles);
          pageToken = retryRes.data.nextPageToken || null;
          pageCount++;
        } while (pageToken && pageCount < MAX_PAGES);
      } else {
        throw reqErr;
      }
    }

    // 1. Separate folders (MIME type 'application/vnd.google-apps.folder')
    const folders = allItems
      .filter(f => f.mimeType === 'application/vnd.google-apps.folder')
      .map(f => folderArtwork.attachFolderArtwork({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        createdTime: f.createdTime,
        modifiedTime: f.modifiedTime,
        isFolder: true
      }));

    // 2. Separate subtitle files (.srt, .vtt)
    const subFiles = allItems.filter(f => f.name.endsWith('.srt') || f.name.endsWith('.vtt'));

    // 3. Separate video files only (exclude folders and subtitle files)
    const videoExtensions = ['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.3gp', '.ts', '.wmv'];
    const videos = allItems
      .filter(f => {
        if (f.mimeType === 'application/vnd.google-apps.folder') return false;
        if (f.name.endsWith('.srt') || f.name.endsWith('.vtt')) return false;

        const isVideoMime = f.mimeType && f.mimeType.startsWith('video/');
        const hasVideoExt = videoExtensions.some(ext => f.name.toLowerCase().endsWith(ext));
        return isVideoMime || hasVideoExt;
      })
      .map(video => {
        const baseName = video.name.replace(/\.[^/.]+$/, '').toLowerCase();
        const matchedSubs = subFiles.filter(sub => {
          const subBase = sub.name.replace(/\.[^/.]+$/, '').toLowerCase();
          return subBase.includes(baseName) || baseName.includes(subBase);
        }).map(sub => {
          let label = 'Subtitles';
          let lang = 'en';
          if (/\b(es|esp|spanish)\b/i.test(sub.name)) { label = 'Spanish'; lang = 'es'; }
          else if (/\b(fr|french)\b/i.test(sub.name)) { label = 'French'; lang = 'fr'; }
          else if (/\b(hi|hindi)\b/i.test(sub.name)) { label = 'Hindi'; lang = 'hi'; }
          else if (/\b(de|german)\b/i.test(sub.name)) { label = 'German'; lang = 'de'; }
          else if (/\b(en|eng|english)\b/i.test(sub.name)) { label = 'English'; lang = 'en'; }
          else { label = sub.name; }

          return {
            id: sub.id,
            name: sub.name,
            label,
            lang,
            url: `/api/drive/subtitles/${sub.id}`
          };
        });

        return {
          ...video,
          isFolder: false,
          subtitles: matchedSubs,
          mediaInfo: mediaInfoCache.get(video.id) || null
        };
      });

    // Deduplicate folders and videos by ID
    const seenFolderIds = new Set();
    const dedupedFolders = folders.filter(f => {
      if (!f.id || seenFolderIds.has(f.id)) return false;
      seenFolderIds.add(f.id);
      return true;
    });

    const seenVideoIds = new Set();
    const dedupedVideos = videos.filter(v => {
      if (!v.id || seenVideoIds.has(v.id)) return false;
      seenVideoIds.add(v.id);
      return true;
    });

    dedupedVideos.forEach(v => {
      if (v.id && v.size) {
        fileSizeCache.set(v.id, parseInt(v.size, 10));
      }
    });

    res.json({
      folders: dedupedFolders,
      files: dedupedVideos,
      nextPageToken: pageToken || null,
      hasMore: Boolean(pageToken),
      sessionExpired: false
    });
  } catch (err) {
    const status = err.response?.status || 500;
    const rawMsg = err.response?.data?.error?.message || err.message;
    const isExpired = status === 401 || rawMsg.includes('invalid authentication credentials') || rawMsg.includes('invalid_grant');
    let userMsg = rawMsg;

    if (isExpired) {
      if (rawToken) expiredTokens.add(rawToken);
      if (token) expiredTokens.add(token);
      if (sharedSession.accessToken && (sharedSession.accessToken === token || expiredTokens.has(sharedSession.accessToken))) {
        sharedSession.accessToken = '';
        saveSession();
      }
      userMsg = 'Your Google Drive session has expired (Google access tokens last 1 hour). Please reconnect in the app or use an API Key.';
    } else {
      console.error('Google Drive files API error:', err.response?.data || err.message);
    }

    if (isExpired && sharedSession.refreshToken) {
      console.log('Access token expired, attempting backend auto-refresh using refresh_token...');
      const newToken = await refreshAccessTokenWithGoogle();
      if (newToken) {
        return res.redirect(req.originalUrl);
      }
    }

    if (!isExpired && (rawMsg.includes('has not been used in project') || rawMsg.includes('accessNotConfigured') || rawMsg.includes('it is disabled'))) {
      userMsg = 'The Google Drive API is not enabled in your Google Cloud Project. Please click the Enable link below to activate it (takes 5 seconds): https://console.cloud.google.com/apis/library/drive.googleapis.com';
    }

    if (isRoot) {
      return res.json({
        folders: DEFAULT_ROOT_FOLDERS.map(f => folderArtwork.attachFolderArtwork(f)),
        files: [],
        sessionExpired: isExpired,
        message: userMsg
      });
    }

    return res.status(status).json({
      error: isExpired ? 'Google Drive session expired' : 'Failed to retrieve files from Google Drive',
      sessionExpired: isExpired,
      details: userMsg
    });
  }
});

// 5.5. Google Drive Video Metadata Endpoint (with 5-minute memory cache & download capability validation)
app.get('/api/drive/metadata/:fileId', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  if (!fileId || typeof fileId !== 'string' || fileId.includes('/') || fileId.includes('\\') || fileId.length > 256) {
    return res.status(400).json({ code: 'INVALID_FILE_ID', error: 'Invalid fileId format' });
  }

  // Handle Demo videos
  if (fileId.startsWith('demo-')) {
    const demo = DEMO_VIDEOS.find(d => d.id === fileId);
    if (!demo) return res.status(404).json({ code: 'NOT_FOUND', error: 'Demo video not found' });
    return res.json({
      id: demo.id,
      name: demo.name,
      mimeType: demo.mimeType,
      size: demo.size,
      capabilities: { canDownload: true },
      permissions: [{ role: 'reader', type: 'anyone' }],
      videoMediaMetadata: demo.videoMediaMetadata,
      thumbnailLink: demo.thumbnailLink
    });
  }

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    if (req.account) {
      token = await authMiddleware.getAccountAccessToken(req.rawAccount);
    }
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
  }

  if (!token && !apiKey) {
    return res.status(401).json({ code: 'UNAUTHORIZED', error: 'Authentication required' });
  }

  // Check in-memory metadata cache with scoped key
  const scopedKey = getScopedCacheKey(req, fileId);
  const cached = metadataCache.get(scopedKey);
  if (cached && (Date.now() - cached.timestamp < METADATA_TTL_MS)) {
    return res.json(cached.data);
  }

  try {
    const fields = 'id, name, mimeType, size, createdTime, modifiedTime, thumbnailLink, videoMediaMetadata, capabilities(canDownload), permissions(role, type)';
    const params = {
      fields,
      supportsAllDrives: true
    };
    if (apiKey) params.key = apiKey;

    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;

    let metaRes;
    try {
      metaRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
        headers,
        params,
        httpsAgent: sharedHttpsAgent,
        httpAgent: sharedHttpAgent
      });
    } catch (apiErr) {
      if (apiErr.response?.status === 401 && apiKey && token) {
        metaRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
          params,
          httpsAgent: sharedHttpsAgent,
          httpAgent: sharedHttpAgent
        });
      } else {
        throw apiErr;
      }
    }

    const data = metaRes.data;
    if (data.size) {
      fileSizeCache.set(scopedKey, parseInt(data.size, 10));
    }
    metadataCache.set(scopedKey, { data, timestamp: Date.now() });
    res.json(data);
  } catch (err) {
    const mapped = mapDriveError(err, `get_metadata:${fileId}`);
    res.status(mapped.status).json(mapped.body);
  }
});

// In-memory cache for resolved Drive thumbnail links to prevent rate-limit 429 errors
const resolvedThumbCache = new Map();

// 6. Thumbnail Proxy Endpoint (Solves 403 Forbidden for Private Drive Video Thumbnails)
app.get('/api/drive/thumbnail/:fileId', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    if (req.account) {
      token = await authMiddleware.getAccountAccessToken(req.rawAccount);
    }
  } else {
    token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    apiKey = sharedSession.apiKey;
  }

  // Handle Demo videos
  if (fileId.startsWith('demo-')) {
    const demo = DEMO_VIDEOS.find(d => d.id === fileId);
    if (demo && demo.thumbnailLink) {
      try {
        const thumbRes = await axios.get(demo.thumbnailLink, { responseType: 'stream' });
        res.setHeader('Content-Type', thumbRes.headers['content-type'] || 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return thumbRes.data.pipe(res);
      } catch {
        res.setHeader('Content-Type', 'image/svg+xml');
        return res.send(getPlaceholderSvg(demo.name, 'MP4'));
      }
    }
  }

  if (!token && !apiKey) {
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.send(getPlaceholderSvg('Drive Video', 'VIDEO'));
  }

  try {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;

    const scopedKey = getScopedCacheKey(req, fileId);
    let thumbUrl = req.query.thumbUrl || resolvedThumbCache.get(scopedKey);
    let fileName = req.query.name || 'Video';

    // If thumbnail URL not provided by client, query Google Drive metadata
    if (!thumbUrl) {
      const metaParams = {
        fields: 'id, name, thumbnailLink, mimeType',
        supportsAllDrives: true
      };
      if (apiKey) metaParams.key = apiKey;

      let metaRes;
      try {
        metaRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
          headers,
          params: metaParams
        });
      } catch (metaErr) {
        if (metaErr.response?.status === 401 && apiKey && token) {
          metaRes = await axios.get(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
            params,
            headers: {}
          });
        } else {
          throw metaErr;
        }
      }

      const file = metaRes.data;
      thumbUrl = file.thumbnailLink;
      fileName = file.name || fileName;
      if (thumbUrl) {
        resolvedThumbCache.set(scopedKey, thumbUrl);
      }
    }

    if (!thumbUrl) {
      res.setHeader('Content-Type', 'image/svg+xml');
      return res.send(getPlaceholderSvg(fileName, fileName.split('.').pop() || 'MP4'));
    }

    // Replace default small =s220 with crisp high-res =s640
    const highResThumb = thumbUrl.replace(/=s\d+/, '=s640');

    // Fetch the actual image using authorization token, with fallback to public request if token fails
    let imageRes;
    try {
      imageRes = await axios.get(highResThumb, {
        headers,
        responseType: 'stream',
        timeout: 8000
      });
    } catch (thumbErr) {
      if (headers.Authorization) {
        try {
          imageRes = await axios.get(highResThumb, {
            responseType: 'stream',
            timeout: 8000
          });
        } catch {
          throw thumbErr;
        }
      } else {
        throw thumbErr;
      }
    }

    res.setHeader('Content-Type', imageRes.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    imageRes.data.pipe(res);
  } catch (err) {
    // Graceful fallback to SVG poster
    const fallbackTitle = req.query.name || 'Video Stream';
    res.setHeader('Content-Type', 'image/svg+xml');
    res.send(getPlaceholderSvg(fallbackTitle, fallbackTitle.split('.').pop() || 'MP4'));
  }
});

// 7. Subtitle conversion & streaming endpoint
app.get('/api/drive/subtitles/:fileId', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    if (req.account) {
      token = await authMiddleware.getAccountAccessToken(req.rawAccount);
    }
  } else {
    token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    apiKey = sharedSession.apiKey;
  }

  if (!token && !apiKey) {
    return res.status(401).send('Missing authorization for subtitle stream');
  }

  try {
    let driveUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
    if (apiKey) driveUrl += `&key=${apiKey}`;

    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;

    let subRes;
    try {
      subRes = await axios.get(driveUrl, { headers, responseType: 'text' });
    } catch (subErr) {
      if (subErr.response?.status === 401 && apiKey && token) {
        subRes = await axios.get(driveUrl, { responseType: 'text' });
      } else {
        throw subErr;
      }
    }
    let text = subRes.data;

    if (!text.startsWith('WEBVTT')) {
      text = srtToVtt(text);
    }

    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.send(text);
  } catch (err) {
    console.error('Subtitle fetch error:', err.message);
    res.status(500).send('Error streaming subtitle');
  }
});

// 8. Google Drive Folders Listing
app.get('/api/drive/folders', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  let token = null;
  let apiKey = null;
  let defaultFolder = DEFAULT_FOLDER_ID;

  if (isMultiUserMode()) {
    if (req.account) {
      token = await authMiddleware.getAccountAccessToken(req.rawAccount);
      defaultFolder = req.account.folderSettings?.targetFolderId || DEFAULT_FOLDER_ID;
    }
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
    defaultFolder = sharedSession.targetFolderId || DEFAULT_FOLDER_ID;
  }

  let parentId = req.query.parentId || defaultFolder;
  if (parentId === 'root' && !token && apiKey) {
    parentId = defaultFolder;
  }

  if (!token && !apiKey) {
    return res.status(401).json({ error: 'Not authenticated with Google Drive' });
  }

  try {
    const queryParts = [
      `'${parentId}' in parents`,
      "mimeType = 'application/vnd.google-apps.folder'",
      'trashed = false'
    ];
    const search = String(req.query.search || '').trim();
    if (search) {
      queryParts.push(`name contains '${search.replace(/'/g, "\\'")}'`);
    }
    const q = queryParts.join(' and ');
    const listAllFolders = async (headers, key) => {
      const allFolders = [];
      let pageToken = null;

      do {
        const requestParams = {
          q,
          fields: 'nextPageToken, files(id, name, createdTime, modifiedTime)',
          orderBy: 'name',
          pageSize: 1000,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true
        };
        if (pageToken) requestParams.pageToken = pageToken;
        if (key) requestParams.key = key;

        const driveRes = await axios.get('https://www.googleapis.com/drive/v3/files', {
          headers,
          params: requestParams
        });

        allFolders.push(...(driveRes.data.files || []));
        pageToken = driveRes.data.nextPageToken || null;
      } while (pageToken);

      return allFolders;
    };

    const requestHeaders = {};
    if (token) requestHeaders.Authorization = `Bearer ${token}`;

    let allFolders;
    try {
      allFolders = await listAllFolders(requestHeaders, apiKey);
    } catch (driveErr) {
      if (driveErr.response?.status !== 401 || !apiKey) throw driveErr;

      if (rawToken) expiredTokens.add(rawToken);
      if (token) expiredTokens.add(token);
      if (sharedSession.accessToken) {
        sharedSession.accessToken = '';
        saveSession();
      }
      allFolders = await listAllFolders({}, apiKey);
    }

    const formattedFolders = allFolders.map(f => folderArtwork.attachFolderArtwork(f));
    res.json({ folders: formattedFolders });
  } catch (err) {
    const status = err.response?.status || 500;
    res.status(status).json({
      error: 'Failed to retrieve folders from Google Drive',
      details: err.response?.data?.error?.message || err.message
    });
  }
});

// Dynamic Internet 4K/Full HD Folder Artwork Endpoint (Automatic Wallpaper Assignment)
app.get('/api/folder-artwork', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const name = req.query.name;
  if (!name) return res.status(400).json({ error: 'Folder name is required' });
  try {
    const url = await folderArtwork.getOrFetchFolderArtwork(name);
    const attribution = folderArtwork.getFolderArtworkAttribution(name);
    res.json({
      name,
      url,
      proxiedUrl: `/api/folder-artwork/image?name=${encodeURIComponent(name)}`,
      attribution
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to resolve folder artwork', details: err.message });
  }
});

// Streaming proxy for folder artwork (prevents CORS & hotlink blocking)
app.get('/api/folder-artwork/image', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  folderArtwork.handleArtworkImageStream(req, res);
});
app.get('/api/drive/folder-artwork/image', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  folderArtwork.handleArtworkImageStream(req, res);
});

// --------------------------------------------------------------------------
// Robust HTTP Byte-Range Parser, Forwarder & Resilient Upstream Recovery Engine
// --------------------------------------------------------------------------
function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  const match = trimmed.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return { invalid: true };

  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) return { invalid: true };

  let start = null;
  let end = null;

  if (!startStr && endStr) {
    const suffix = parseInt(endStr, 10);
    if (isNaN(suffix) || suffix <= 0) return { invalid: true };
    if (totalSize !== null && totalSize !== undefined) {
      start = Math.max(0, totalSize - suffix);
      end = totalSize - 1;
    } else {
      return { suffixLength: suffix };
    }
  } else if (startStr && !endStr) {
    start = parseInt(startStr, 10);
    if (isNaN(start) || start < 0) return { invalid: true };
    if (totalSize !== null && totalSize !== undefined) {
      if (start >= totalSize) return { unsatisfiable: true };
      end = totalSize - 1;
    }
  } else {
    start = parseInt(startStr, 10);
    end = parseInt(endStr, 10);
    if (isNaN(start) || isNaN(end) || start < 0 || start > end) return { invalid: true };
    if (totalSize !== null && totalSize !== undefined) {
      if (start >= totalSize) return { unsatisfiable: true };
      end = Math.min(end, totalSize - 1);
    }
  }

  return { start, end };
}

async function fetchFromDriveWithAuthFallback({ driveUrl, headers, abortSignal, apiKey, token }) {
  const reqHeaders = { ...headers };
  if (token && !expiredTokens.has(token)) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }

  try {
    return await axios({
      method: 'get',
      url: driveUrl,
      headers: reqHeaders,
      responseType: 'stream',
      httpsAgent: streamingHttpsAgent,
      httpAgent: streamingHttpAgent,
      decompress: false,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 0,
      signal: abortSignal
    });
  } catch (err) {
    const isAuthErr = err.response?.status === 401 || err.response?.status === 403;
    if (isAuthErr && token) {
      expiredTokens.add(token);
      if (sharedSession.accessToken === token) {
        sharedSession.accessToken = null;
        saveSession();
      }
    }
    if (isAuthErr && apiKey) {
      const cleanHeaders = { ...headers };
      delete cleanHeaders.Authorization;
      const keyUrl = driveUrl.includes('key=') ? driveUrl : `${driveUrl}&key=${apiKey}`;
      return await axios({
        method: 'get',
        url: keyUrl,
        headers: cleanHeaders,
        responseType: 'stream',
        httpsAgent: streamingHttpsAgent,
        httpAgent: streamingHttpAgent,
        decompress: false,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: 0,
        signal: abortSignal
      });
    }
    throw err;
  }
}

async function streamMediaWithUpstreamRecovery({ fileId, req, res, driveUrl, apiKey, token, isInternalProxy = false }) {
  const rawRange = req.headers.range;
  const knownSize = fileSizeCache.get(fileId);

  // Validate range if client sent Range header
  if (rawRange) {
    const parsed = parseByteRange(rawRange, knownSize);
    if (parsed?.invalid || parsed?.unsatisfiable) {
      const totalStr = knownSize ? String(knownSize) : '*';
      res.setHeader('Content-Range', `bytes */${totalStr}`);
      res.setHeader('Accept-Ranges', 'bytes');
      return res.status(416).end();
    }
  }

  const validatorHeaders = {};
  ['if-range', 'if-match', 'if-none-match', 'if-modified-since'].forEach(h => {
    if (req.headers[h]) validatorHeaders[h] = req.headers[h];
  });

  let isTerminated = false;
  let activeUpstreamStream = null;
  let activeAbortController = new AbortController();
  let stallTimeoutTimer = null;
  let bytesDelivered = 0;
  let totalExpectedBytes = null;
  let streamRangeStart = 0;
  let streamRangeEnd = null;
  let cachedTotalSize = knownSize || null;
  let recoveryAttempts = 0;
  const MAX_RECOVERY_ATTEMPTS = 3;
  const STALL_TIMEOUT_MS = 15000;

  const cleanup = () => {
    if (isTerminated) return;
    isTerminated = true;
    if (stallTimeoutTimer) {
      clearTimeout(stallTimeoutTimer);
      stallTimeoutTimer = null;
    }
    try { activeAbortController.abort(); } catch {}
    if (activeUpstreamStream) {
      try { activeUpstreamStream.unpipe(res); } catch {}
      try { activeUpstreamStream.destroy(); } catch {}
      activeUpstreamStream = null;
    }
  };

  res.on('close', () => {
    if (!res.writableEnded) cleanup();
  });
  res.on('error', cleanup);

  function pumpUpstream(upstreamStream) {
    activeUpstreamStream = upstreamStream;

    const resetStallWatchdog = () => {
      if (stallTimeoutTimer) clearTimeout(stallTimeoutTimer);
      if (isTerminated || res.writableEnded || res.destroyed) return;
      stallTimeoutTimer = setTimeout(() => {
        console.warn(`[Stream Gateway] Upstream stall detected after ${bytesDelivered} bytes for ${fileId}; attempting seamless range recovery.`);
        handleStreamBreakage(new Error('Upstream stalled'));
      }, STALL_TIMEOUT_MS);
    };

    resetStallWatchdog();

    upstreamStream.on('data', (chunk) => {
      bytesDelivered += chunk.length;
      resetStallWatchdog();
    });

    upstreamStream.on('end', () => {
      if (stallTimeoutTimer) clearTimeout(stallTimeoutTimer);
      if (isTerminated || res.writableEnded || res.destroyed) return;

      if (totalExpectedBytes !== null && bytesDelivered < totalExpectedBytes) {
        console.warn(`[Stream Gateway] Upstream ended prematurely (${bytesDelivered}/${totalExpectedBytes} bytes) for ${fileId}; attempting recovery.`);
        handleStreamBreakage(new Error('Premature EOF'));
      } else {
        cleanup();
        try { res.end(); } catch {}
      }
    });

    upstreamStream.on('error', (err) => {
      if (stallTimeoutTimer) clearTimeout(stallTimeoutTimer);
      if (isTerminated || res.writableEnded || res.destroyed) return;
      console.warn(`[Stream Gateway] Upstream error for ${fileId}: ${err.message}; attempting recovery.`);
      handleStreamBreakage(err);
    });

    upstreamStream.pipe(res, { end: false });
  }

  async function handleStreamBreakage(err) {
    if (isTerminated || res.writableEnded || res.destroyed) return;
    if (stallTimeoutTimer) {
      clearTimeout(stallTimeoutTimer);
      stallTimeoutTimer = null;
    }

    if (activeUpstreamStream) {
      try { activeUpstreamStream.unpipe(res); } catch {}
      try { activeUpstreamStream.destroy(); } catch {}
      activeUpstreamStream = null;
    }
    try { activeAbortController.abort(); } catch {}

    if (recoveryAttempts < MAX_RECOVERY_ATTEMPTS && totalExpectedBytes !== null && bytesDelivered < totalExpectedBytes) {
      recoveryAttempts++;
      const resumeStart = streamRangeStart + bytesDelivered;
      const resumeEnd = (streamRangeEnd !== null && streamRangeEnd !== undefined)
        ? streamRangeEnd
        : (cachedTotalSize ? cachedTotalSize - 1 : '');
      const resumeRangeHeader = `bytes=${resumeStart}-${resumeEnd}`;

      console.log(`[Stream Gateway] Transparent recovery attempt ${recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS} for ${fileId} at ${resumeRangeHeader}`);

      try {
        activeAbortController = new AbortController();
        const resumeHeaders = {
          'Accept-Encoding': 'identity',
          'Range': resumeRangeHeader,
          ...validatorHeaders
        };
        const resumeRes = await fetchFromDriveWithAuthFallback({
          driveUrl,
          headers: resumeHeaders,
          abortSignal: activeAbortController.signal,
          apiKey,
          token
        });

        if (resumeRes?.status === 206) {
          const actualRange = resumeRes.headers['content-range'];
          const expectedRange = actualRange && actualRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
          const returnedStart = expectedRange ? parseInt(expectedRange[1], 10) : NaN;
          const returnedEnd = expectedRange ? parseInt(expectedRange[2], 10) : NaN;
          const returnedTotal = expectedRange && expectedRange[3] !== '*' ? parseInt(expectedRange[3], 10) : null;
          const expectedStart = streamRangeStart + bytesDelivered;
          const expectedRemaining = totalExpectedBytes - bytesDelivered;
          const returnedLength = Number(resumeRes.headers['content-length']);
          const expectedEnd = streamRangeEnd;
          const actualLength = Number.isFinite(returnedStart) && Number.isFinite(returnedEnd)
            ? returnedEnd - returnedStart + 1
            : NaN;
          const validResume = Number.isFinite(returnedStart) && returnedStart === expectedStart &&
            Number.isFinite(returnedEnd) && (!Number.isFinite(expectedEnd) || returnedEnd === expectedEnd) &&
            (!cachedTotalSize || returnedTotal === cachedTotalSize) &&
            Number.isFinite(expectedRemaining) && expectedRemaining > 0 &&
            actualLength === expectedRemaining &&
            (!Number.isFinite(returnedLength) || returnedLength === expectedRemaining);
          if (validResume) {
            totalExpectedBytes = bytesDelivered + expectedRemaining;
            streamRangeEnd = returnedEnd;
            pumpUpstream(resumeRes.data);
            return;
          }
          resumeRes.data.destroy();
          console.warn(`[Stream Gateway] Rejected mismatched recovery range for ${fileId}; expected bytes=${expectedStart}-..., received=${actualRange || 'missing'}.`);
        } else if (resumeRes?.status === 200) {
          // Once any response bytes reached the client, a complete 200 cannot be
          // appended. Fail the stream and let the browser issue a fresh request.
          resumeRes.data.destroy();
          console.warn(`[Stream Gateway] Rejected full 200 recovery response after ${bytesDelivered} bytes for ${fileId}.`);
        }
      } catch (recErr) {
        console.warn(`[Stream Gateway] Recovery attempt ${recoveryAttempts} failed:`, recErr.message);
      }
    }

    closeFailedStreamResponse(res);
  }

  try {
    const initialHeaders = {
      'Accept-Encoding': 'identity',
      ...validatorHeaders
    };
    if (rawRange) {
      initialHeaders['Range'] = rawRange;
    }

    const driveRes = await fetchFromDriveWithAuthFallback({
      driveUrl,
      headers: initialHeaders,
      abortSignal: activeAbortController.signal,
      apiKey,
      token
    });

    const contentRange = driveRes.headers['content-range'];
    if (contentRange) {
      const match = contentRange.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/);
      if (match) {
        streamRangeStart = parseInt(match[1], 10);
        streamRangeEnd = parseInt(match[2], 10);
        if (match[3] !== '*') {
          cachedTotalSize = parseInt(match[3], 10);
          fileSizeCache.set(fileId, cachedTotalSize);
        }
      }
    } else if (driveRes.headers['content-length'] && driveRes.status === 200) {
      cachedTotalSize = parseInt(driveRes.headers['content-length'], 10);
      fileSizeCache.set(fileId, cachedTotalSize);
      streamRangeStart = 0;
      streamRangeEnd = cachedTotalSize - 1;
    }

    if (driveRes.headers['content-length']) {
      totalExpectedBytes = parseInt(driveRes.headers['content-length'], 10);
    }

    res.status(driveRes.status);
    ['content-range', 'content-length', 'content-type', 'accept-ranges', 'etag', 'last-modified'].forEach(h => {
      if (driveRes.headers[h]) res.setHeader(h, driveRes.headers[h]);
    });
    res.setHeader('Accept-Ranges', 'bytes');
    if (!res.getHeader('Content-Type')) {
      res.setHeader('Content-Type', 'video/mp4');
    }
    if (!isInternalProxy) {
      res.setHeader('Cache-Control', 'private, max-age=3600, no-transform');
    }

    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    pumpUpstream(driveRes.data);
  } catch (err) {
    if (axios.isCancel(err) || err.name === 'CanceledError' || req.destroyed || res.destroyed) return;
    if (res.headersSent) {
      try { res.end(); } catch {}
      return;
    }
    if (err.response?.status === 416) {
      const upstreamContentRange = err.response.headers?.['content-range'] || `bytes */${cachedTotalSize || '*'}`;
      res.setHeader('Content-Range', upstreamContentRange);
      res.setHeader('Accept-Ranges', 'bytes');
      return res.status(416).end();
    }
    if (isInternalProxy) {
      const status = err.response?.status || 500;
      try { res.status(status).end(); } catch {}
      return;
    }
    const mapped = mapDriveError(err, `stream_proxy:${fileId}`);
    try {
      res.status(mapped.status).json(mapped.body);
    } catch {}
  }
}

// 8.4. Google Drive Stream Proxy Endpoint (Passes Range cleanly to Google Drive with Persistent Keep-Alive)
app.get('/api/drive-stream-proxy/:fileId', async (req, res) => {
  if (!isTrustedInternalLoopbackRequest(req)) {
    return res.status(403).json({ error: 'Forbidden', message: 'Internal stream proxy is restricted to direct host loopback requests.' });
  }

  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }

  const { fileId } = req.params;
  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (rawToken && !expiredTokens.has(rawToken)) {
      token = rawToken;
    } else if (req.headers['x-account-id']) {
      const account = accountManager.getAccountById(req.headers['x-account-id']);
      if (account) {
        token = await authMiddleware.getAccountAccessToken(account);
      }
    }
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;

    if (!token && sharedSession.refreshToken) {
      try {
        const refreshed = await refreshAccessTokenWithGoogle();
        if (refreshed) token = refreshed;
      } catch (e) {
        console.warn('Auto-refresh token in drive-stream-proxy failed:', e.message);
      }
    }
  }

  const range = req.headers['range'];

  // Handle Demo videos proxy for internal converter/probe
  if (fileId.startsWith('demo-')) {
    const demo = DEMO_VIDEOS.find(d => d.id === fileId);
    if (!demo) return res.status(404).json({ error: 'Not Found', message: 'Demo video not found' });

    const demoHeaders = {};
    if (range) demoHeaders['Range'] = range;

    const abortController = new AbortController();
    let isDemoProxyCleaned = false;
    let activeDemoProxyStream = null;

    const cleanupDemoProxy = () => {
      if (isDemoProxyCleaned) return;
      isDemoProxyCleaned = true;
      abortController.abort();
      if (activeDemoProxyStream) {
        try { activeDemoProxyStream.destroy(); } catch {}
      }
    };

    res.on('close', () => {
      if (!res.writableEnded) cleanupDemoProxy();
    });
    res.on('error', cleanupDemoProxy);

    try {
      const demoRes = await axios({
        method: 'get',
        url: demo.streamUrl,
        headers: demoHeaders,
        responseType: 'stream',
        httpsAgent: streamingHttpsAgent,
        httpAgent: streamingHttpAgent,
        timeout: 0,
        signal: abortController.signal
      });

      activeDemoProxyStream = demoRes.data;
      res.status(demoRes.status);
      ['content-range', 'content-length', 'content-type', 'accept-ranges'].forEach(h => {
        if (demoRes.headers[h]) res.setHeader(h, demoRes.headers[h]);
      });
      res.setHeader('Accept-Ranges', 'bytes');
      activeDemoProxyStream.on('error', () => {
        cleanupDemoProxy();
        closeFailedStreamResponse(res);
      });
      return activeDemoProxyStream.pipe(res);
    } catch (err) {
      if (axios.isCancel(err) || res.destroyed) return;
      if (!res.headersSent) res.status(502).send('Error proxying demo stream');
      return;
    }
  }

  if (!token && !apiKey) {
    return res.status(401).send('Missing Google Drive Authorization Token or API Key');
  }

  let driveUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
  if (apiKey) driveUrl += `&key=${apiKey}`;

  return streamMediaWithUpstreamRecovery({
    fileId,
    req,
    res,
    driveUrl,
    apiKey,
    token,
    isInternalProxy: true
  });
});

// 8.5. Multi-Audio Tracks Probe Endpoint
app.get('/api/drive/audio-tracks/:fileId', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  const scopedKey = getScopedCacheKey(req, fileId);

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    if (req.account) {
      token = await authMiddleware.getAccountAccessToken(req.rawAccount);
    }
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
  }

  const cachedMediaInfo = mediaInfoCache.get(scopedKey);
  if (cachedMediaInfo && cachedMediaInfo.videoCodec && cachedMediaInfo.videoCodec !== 'unknown') {
    return res.json(cachedMediaInfo);
  }
  if (cachedMediaInfo) {
    // Older probe failures were cached as unknown media and could mask a later
    // successful probe after Drive credentials became available.
    mediaInfoCache.delete(scopedKey);
    audioTrackCache.delete(scopedKey);
    saveMediaCacheDebounced();
  }

  // If another probe is already running for this fileId (e.g. background pre-probe), await it
  if (inFlightProbes.has(scopedKey)) {
    try {
      const data = await inFlightProbes.get(scopedKey);
      return res.json(data);
    } catch {}
  }

  // Handle Demo videos
  if (fileId.startsWith('demo-')) {
    const demo = DEMO_VIDEOS.find(d => d.id === fileId);
    const demoTracks = demo?.audioTracks || [{ id: 'orig', label: 'Default Audio (Stereo)', language: 'en' }];
    const demoDuration = demo?.videoMediaMetadata?.durationMillis
      ? parseInt(demo.videoMediaMetadata.durationMillis, 10) / 1000
      : null;
    const demoData = {
      audioTracks: demoTracks.map((t, idx) => ({
        trackIndex: idx,
        label: t.label || `Track ${idx + 1}`,
        lang: t.language || 'en',
        codec: 'AAC'
      })),
      videoCodec: 'h264',
      needsVideoTranscode: false,
      canDirectStream: true,
      duration: (Number.isFinite(demoDuration) && demoDuration > 0) ? demoDuration : null
    };
    mediaInfoCache.set(scopedKey, demoData);
    return res.json(demoData);
  }

  const defaultFallback = {
    audioTracks: [
      { trackIndex: 0, label: 'Track 1 (Universal Stereo AAC Converter)', lang: 'und', codec: 'AAC' }
    ],
    videoCodec: 'unknown',
    needsVideoTranscode: false,
    canDirectStream: false,
    duration: null
  };

  if ((!token || expiredTokens.has(token)) && !apiKey) {
    return res.json(defaultFallback);
  }

  const probePromise = new Promise((resolve) => {
    try {
      // Check if authoritative Google Drive metadata is already cached
      const cachedDriveMeta = metadataCache.get(scopedKey)?.data;
      const cachedMetaDuration = cachedDriveMeta?.videoMediaMetadata?.durationMillis
        ? parseInt(cachedDriveMeta.videoMediaMetadata.durationMillis, 10) / 1000
        : null;
      const authDuration = (Number.isFinite(cachedMetaDuration) && cachedMetaDuration > 0) ? cachedMetaDuration : null;

      const proxyProbeUrl = `http://127.0.0.1:${PORT}/api/drive-stream-proxy/${fileId}`;
      const probeHeaders = [`X-ErrorrTube-Internal: ${internalStreamToken}`];
      if (token) probeHeaders.push(`Authorization: Bearer ${token}`);
      if (req.accountId) probeHeaders.push(`X-Account-Id: ${req.accountId}`);

      const args = [
        '-v', 'error',
        '-probesize', '524288',
        '-analyzeduration', '500000',
        '-show_entries', 'stream=index,codec_type,codec_name,channels,channel_layout,duration:format=duration:stream_tags=language,title',
        '-of', 'json',
        '-headers', probeHeaders.join('\r\n') + '\r\n',
        proxyProbeUrl
      ];

      execFile(ffprobePath, args, { timeout: 10000 }, (err, stdout) => {
        if (err) {
          const errMsg = String(err.message || '');
          if (token && (errMsg.includes('401') || errMsg.includes('403') || errMsg.includes('Forbidden') || errMsg.includes('Unauthorized'))) {
            expiredTokens.add(token);
            if (!isMultiUserMode() && sharedSession.accessToken === token) {
              sharedSession.accessToken = null;
              saveSession();
            }
          }
          const fallbackData = { ...defaultFallback, duration: authDuration };
          return resolve(fallbackData);
        }

        try {
          const data = JSON.parse(stdout);
          const streams = data.streams || [];
          const audioStreams = streams.filter(s => s.codec_type === 'audio');
          const videoStream = streams.find(s => s.codec_type === 'video');
          const videoCodec = (videoStream?.codec_name || '').toLowerCase();

          // Codecs that cannot be rendered natively in web browsers and cause black screen (audio only):
          // Note: HEVC/H.265 is supported natively by modern Chrome (107+), Safari, Edge, Android & iOS!
          const unsupportedVideoCodecs = ['mpeg4', 'msmpeg4', 'msmpeg4v2', 'msmpeg4v3', 'wmv3', 'vc1', 'mjpeg', 'vp6', 'flv1'];
          const needsVideoTranscode = unsupportedVideoCodecs.includes(videoCodec);

          const formatName = (data.format?.format_name || '').toLowerCase();
          const reqFileName = (req.query.name || cachedDriveMeta?.name || '').toLowerCase();
          const isMkvOrUnsupportedExt = reqFileName.endsWith('.mkv') || reqFileName.endsWith('.avi') || reqFileName.endsWith('.wmv') || reqFileName.endsWith('.flv') || reqFileName.endsWith('.ts');

          // Direct browser containers: MP4/MOV or WebM (if VP8/VP9/AV1). MKV with H.264/HEVC cannot be demuxed directly by HTML5 <video> in browsers.
          const isDirectContainer = !isMkvOrUnsupportedExt && (formatName.includes('mp4') || formatName.includes('mov') || (formatName.includes('matroska,webm') && ['vp8', 'vp9', 'av1'].includes(videoCodec)));

          const tracks = audioStreams.map((s, idx) => {
            const rawLang = (s.tags?.language || '').toLowerCase();
            let langName = '';
            if (rawLang === 'hin' || rawLang === 'hindi') langName = 'Hindi';
            else if (rawLang === 'eng' || rawLang === 'english') langName = 'English';
            else if (rawLang === 'tam' || rawLang === 'tamil') langName = 'Tamil';
            else if (rawLang === 'tel' || rawLang === 'telugu') langName = 'Telugu';
            else if (rawLang === 'ben' || rawLang === 'bengali') langName = 'Bengali';
            else if (rawLang === 'spa' || rawLang === 'spanish') langName = 'Spanish';
            else if (rawLang === 'fre' || rawLang === 'fra' || rawLang === 'french') langName = 'French';
            else if (rawLang === 'ger' || rawLang === 'deu' || rawLang === 'german') langName = 'German';
            else if (rawLang === 'jpn' || rawLang === 'japanese') langName = 'Japanese';
            else langName = s.tags?.title || `Audio Track ${idx + 1}`;

            const codec = (s.codec_name || 'audio').toUpperCase();
            const layout = s.channel_layout || (s.channels === 6 ? '5.1' : (s.channels === 1 ? 'Mono' : 'Stereo'));

            return {
              trackIndex: idx,
              streamIndex: s.index,
              codec: s.codec_name,
              channels: s.channels,
              layout,
              lang: rawLang || 'und',
              title: s.tags?.title || langName,
              label: `${langName} • ${codec} (${layout} → Stereo AAC)`
            };
          });

          if (tracks.length === 0) {
            tracks.push({
              trackIndex: 0,
              label: 'Track 1 (Universal Stereo AAC Converter)',
              lang: 'und',
              codec: 'AAC'
            });
          }

          const browserDirectAudioCodecs = ['aac', 'mp3', 'opus', 'vorbis', 'flac'];
          const firstAudio = audioStreams[0];
          const hasDirectAudio = audioStreams.length === 0 || (firstAudio && browserDirectAudioCodecs.includes((firstAudio.codec_name || '').toLowerCase()) && (firstAudio.channels || 2) <= 2);
          const canDirectStream = isDirectContainer && !needsVideoTranscode && hasDirectAudio;

          let duration = authDuration;
          if (!duration) {
            const formatDur = parseFloat(data.format?.duration);
            if (Number.isFinite(formatDur) && formatDur > 0) {
              duration = formatDur;
            } else {
              const streamWithDur = streams.find(s => Number.isFinite(parseFloat(s.duration)) && parseFloat(s.duration) > 0);
              if (streamWithDur) {
                duration = parseFloat(streamWithDur.duration);
              }
            }
          }

          const mediaData = { audioTracks: tracks, videoCodec, needsVideoTranscode, canDirectStream, duration: duration || null };
          audioTrackCache.set(scopedKey, tracks);
          mediaInfoCache.set(scopedKey, mediaData);
          saveMediaCacheDebounced();
          resolve(mediaData);
        } catch {
          const fallbackData = { ...defaultFallback, duration: authDuration };
          resolve(fallbackData);
        }
      });
    } catch (err) {
      resolve(defaultFallback);
    }
  });

  inFlightProbes.set(scopedKey, probePromise);
  try {
    const finalResult = await probePromise;
    res.json(finalResult);
  } finally {
    inFlightProbes.delete(scopedKey);
  }
});

// Concurrency Limiter for Active Transcoding Sessions
const MAX_CONCURRENT_TRANSCODES = parseInt(process.env.MAX_CONCURRENT_TRANSCODES || '3', 10);
let activeTranscodes = 0;

// 9. Video Streaming Gateway with HTTP 206 Partial Content & Multi-Audio Converter
app.use('/api/stream', (req, res, next) => {
  const range = req.headers.range || '-';
  const authKind = req.headers.cookie?.includes('errorrtube_device=') ? 'device-cookie' : (req.headers.authorization ? 'authorization-header' : 'none');
  const fileId = req.path.split('/').pop();
  console.log(`[Stream Request] method=${req.method} file=${fileId} range="${range}" auth=${authKind} host="${req.headers['x-forwarded-host'] || req.headers.host || ''}" origin="${req.headers.origin || ''}"`);
  res.on('finish', () => console.log(`[Stream Response] status=${res.statusCode} file=${fileId} range="${range}" content-range="${res.getHeader('Content-Range') || '-'}" content-length="${res.getHeader('Content-Length') || '-'}" accept-ranges="${res.getHeader('Accept-Ranges') || '-'}`));
  next();
});

app.head('/api/stream/:fileId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return res.status(400).end();

  let driveUrl;
  let apiKey = null;
  let token = null;
  if (fileId.startsWith('demo-')) {
    const demo = DEMO_VIDEOS.find(item => item.id === fileId);
    if (!demo) return res.status(404).end();
    driveUrl = demo.streamUrl;
    apiKey = null;
    token = null;
  } else {
    if (isMultiUserMode()) {
      if (req.account) {
        token = await authMiddleware.getAccountAccessToken(req.rawAccount);
      }
    } else {
      apiKey = sharedSession.apiKey;
      token = sharedSession.accessToken && !expiredTokens.has(sharedSession.accessToken) ? sharedSession.accessToken : null;
      if (!token && !apiKey && sharedSession.refreshToken) token = await refreshAccessTokenWithGoogle();
    }
    if (!token && !apiKey) {
      res.setHeader('X-ErrorrTube-Auth-Error', 'DRIVE_SESSION_REQUIRED');
      return res.status(401).json({ code: 'DRIVE_SESSION_REQUIRED', message: 'Google Drive authentication required.' });
    }
    driveUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
    if (apiKey) driveUrl += `&key=${apiKey}`;
  }

  const abortController = new AbortController();
  let probeStream;
  try {
    const upstream = await fetchFromDriveWithAuthFallback({
      driveUrl,
      headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' },
      abortSignal: abortController.signal,
      apiKey,
      token
    });
    probeStream = upstream.data;
    ['content-range', 'accept-ranges', 'content-type'].forEach(header => {
      if (upstream.headers[header]) res.setHeader(header, upstream.headers[header]);
    });
    res.setHeader('Accept-Ranges', upstream.headers['accept-ranges'] || 'bytes');
    probeStream.destroy();
    return res.status(upstream.status).end();
  } catch (err) {
    if (probeStream) probeStream.destroy();
    if (err.response?.status === 416) {
      res.setHeader('Content-Range', err.response.headers?.['content-range'] || 'bytes */*');
      return res.status(416).end();
    }
    const mapped = mapDriveError(err, `stream_probe:${fileId}`);
    if (mapped.status === 401) res.setHeader('X-ErrorrTube-Auth-Error', 'GOOGLE_DRIVE_AUTH_REQUIRED');
    return res.status(mapped.status).json(mapped.body);
  } finally {
    abortController.abort();
  }
});

app.get('/api/stream/:fileId', async (req, res) => {
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  // Keep reverse proxies from buffering movie responses to disk before
  // forwarding them to the browser.
  res.setHeader('X-Accel-Buffering', 'no');

  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }

  const { fileId } = req.params;
  if (!fileId || typeof fileId !== 'string' || fileId.length > 256 || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) {
    return res.status(400).json({ error: 'Invalid fileId', message: 'The requested fileId is invalid.' });
  }

  // Native media requests authenticate through the same HttpOnly cookie as APIs.
  if (!requireDeviceOrLocal(req, res)) return;

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    if (req.account) {
      token = await authMiddleware.getAccountAccessToken(req.rawAccount);
    }
  } else {
    token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    apiKey = sharedSession.apiKey;

    // Auto-refresh token if needed before Google Drive stream
    if ((!token || expiredTokens.has(token)) && sharedSession.refreshToken) {
      try {
        const refreshed = await refreshAccessTokenWithGoogle();
        if (refreshed) token = refreshed;
      } catch (e) {
        console.warn('Auto-refresh token during stream setup failed:', e.message);
      }
    }
  }
  const range = req.headers.range;

  // Audio Transcoder / Converter Mode
  const shouldConvert = req.query.convert === 'true' || req.query.audioTrack !== undefined;
  const audioTrack = Math.max(0, parseInt(req.query.audioTrack || '0', 10) || 0);
  const rawSs = parseFloat(req.query.ss || '0');
  const ss = (Number.isFinite(rawSs) && rawSs > 0) ? rawSs : 0;
  const rawBoost = parseFloat(req.query.boost || '1.0');
  const boost = (Number.isFinite(rawBoost) && rawBoost >= 0.1 && rawBoost <= 3.0) ? rawBoost : 1.0;
  const rawDelay = parseFloat(req.query.audioDelay || '0');
  const audioDelay = (Number.isFinite(rawDelay) && Math.abs(rawDelay) <= 10) ? rawDelay : 0;

  // Demo Video Stream (Direct stream mode only; converted mode falls through to FFmpeg pipeline below)
  if (fileId.startsWith('demo-') && !shouldConvert) {
    const demo = DEMO_VIDEOS.find(d => d.id === fileId);
    if (!demo) return res.status(404).json({ error: 'Not Found', message: 'Demo video not found' });

    if (range) {
      const parsed = parseByteRange(range, demo.size);
      if (parsed?.invalid) {
        res.setHeader('Content-Range', `bytes */${demo.size}`);
        return res.status(416).end();
      }
    }

    try {
      const axiosHeaders = {};
      if (range) axiosHeaders['Range'] = range;

      const abortController = new AbortController();
      let isDemoCleaned = false;
      let activeDemoStream = null;

      const cleanupDemoStream = () => {
        if (isDemoCleaned) return;
        isDemoCleaned = true;
        abortController.abort();
        if (activeDemoStream) {
          try { activeDemoStream.destroy(); } catch {}
        }
      };

      res.on('close', () => {
        if (!res.writableEnded) {
          cleanupDemoStream();
        }
      });
      res.on('error', () => {
        cleanupDemoStream();
      });

      const streamRes = await axios({
        method: 'get',
        url: demo.streamUrl,
        headers: axiosHeaders,
        responseType: 'stream',
        httpsAgent: streamingHttpsAgent,
        httpAgent: streamingHttpAgent,
        timeout: 0,
        signal: abortController.signal
      });

      activeDemoStream = streamRes.data;

      const forwardHeaders = ['content-range', 'content-length', 'content-type', 'accept-ranges'];
      forwardHeaders.forEach(h => {
        if (streamRes.headers[h]) res.setHeader(h, streamRes.headers[h]);
      });
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Cache-Control', 'private, max-age=3600, no-transform');
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'video/mp4');
      }

      res.status(streamRes.status);
      activeDemoStream.on('error', () => {
        cleanupDemoStream();
        closeFailedStreamResponse(res);
      });
      activeDemoStream.pipe(res);
      return;
    } catch (err) {
      if (axios.isCancel(err) || res.destroyed) return;
      if (err.response?.status === 416) {
        res.setHeader('Content-Range', `bytes */${demo.size}`);
        return res.status(416).end();
      }
      console.error('Demo video stream error:', err.message);
      if (!res.headersSent) {
        return res.status(502).json({
          error: 'Demo stream error',
          message: 'Unable to stream demo video: ' + (err.response?.statusText || err.message)
        });
      }
      return;
    }
  }

  // Google Drive Video Stream credentials check (not required for demo videos)
  if (!fileId.startsWith('demo-') && !token && !apiKey) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-ErrorrTube-Auth-Error', 'DRIVE_SESSION_REQUIRED');
    return res.status(401).json({
      code: 'DRIVE_SESSION_REQUIRED',
      error: 'Missing Drive Credentials',
      message: 'Not authenticated with Google Drive. Please sign in.'
    });
  }

  try {
    let driveUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`;
    if (apiKey) driveUrl += `&key=${apiKey}`;

    const fileName = (req.query.name || '').toLowerCase();
    const isAviByName = fileName.endsWith('.avi') || fileName.endsWith('.wmv');
    const cachedMedia = mediaInfoCache.get(getScopedCacheKey(req, fileId));
    const isLegacyUnsupported = cachedMedia && ['mpeg4', 'msmpeg4', 'msmpeg4v2', 'msmpeg4v3', 'wmv3', 'vc1', 'flv1'].includes(cachedMedia.videoCodec);
    const shouldTranscodeVideo = req.query.transcodeVideo === 'true' || isAviByName || isLegacyUnsupported;
    const isHevc = (cachedMedia?.videoCodec === 'hevc') || fileName.includes('x265') || fileName.includes('hevc') || fileName.includes('10bit');

    // ----------------------------------------------------------------------------------
    // ON-THE-FLY MULTI-AUDIO & VIDEO CONVERTER (Instant Direct Remux + Stereo Downmixing)
    // ----------------------------------------------------------------------------------
    if (shouldConvert) {
      const isWarmup = req.query.isWarmup === 'true';
      // Background warmup must reserve at least 1 slot for active user playback
      const maxAllowed = isWarmup ? Math.max(0, MAX_CONCURRENT_TRANSCODES - 1) : MAX_CONCURRENT_TRANSCODES;
      if (activeTranscodes >= maxAllowed) {
        return res.status(503).json({
          error: 'Transcoder capacity reached',
          message: isWarmup
            ? 'Background transcode warmup skipped to reserve capacity for active playback.'
            : `Maximum concurrent transcodes (${MAX_CONCURRENT_TRANSCODES}) reached. Please retry shortly or use direct stream.`,
          activeTranscodes,
          maxConcurrentTranscodes: MAX_CONCURRENT_TRANSCODES,
          isWarmup
        });
      }
      activeTranscodes++;
      const ffmpegArgs = [
        '-probesize', '1048576',
        '-analyzeduration', '1000000',
        '-fflags', '+fastseek+genpts+discardcorrupt',
        '-reconnect', '1',
        '-reconnect_streamed', '1',
        '-reconnect_delay_max', '2'
      ];

      // Place -ss BEFORE -i with -noaccurate_seek so audio & video seek to the exact same keyframe
      let effectiveSs = ss;
      if (cachedMedia?.duration && effectiveSs >= cachedMedia.duration) {
        effectiveSs = Math.max(0, cachedMedia.duration - 2);
      } else if (effectiveSs > 86400 * 2) {
        effectiveSs = 0;
      }

      if (effectiveSs > 0) {
        ffmpegArgs.push('-ss', effectiveSs.toString(), '-noaccurate_seek');
      }

      const proxyInputUrl = `http://127.0.0.1:${PORT}/api/drive-stream-proxy/${fileId}`;
      const ffmpegHeaders = [`X-ErrorrTube-Internal: ${internalStreamToken}`];
      if (token) ffmpegHeaders.push(`Authorization: Bearer ${token}`);
      if (req.accountId) ffmpegHeaders.push(`X-Account-Id: ${req.accountId}`);

      ffmpegArgs.push(
        '-headers', ffmpegHeaders.join('\r\n') + '\r\n',
        '-i', proxyInputUrl,
        '-map', '0:v:0',
        '-map', `0:a:${audioTrack}?`,
        '-sn',
        '-dn'
      );

      // VIDEO: If explicitly requested or legacy codec, transcode; otherwise REMUX with 0% CPU for instant load!
      if (shouldTranscodeVideo) {
        console.log(`[Stream] Transcoding visual frames to H.264 for file: ${fileId} (${fileName || 'legacy/unsupported'}) using encoder: ${hardwareVideoEncoder}`);
        if (hardwareVideoEncoder === 'h264_mf') {
          ffmpegArgs.push(
            '-c:v', 'h264_mf',
            '-scenario', 'live_streaming',
            '-rate_control', 'ld_vbr',
            '-g', '48',
            '-b:v', '4000k',
            '-pix_fmt', 'yuv420p'
          );
        } else if (hardwareVideoEncoder === 'h264_qsv') {
          ffmpegArgs.push(
            '-c:v', 'h264_qsv',
            '-preset', 'veryfast',
            '-g', '48',
            '-global_quality', '25',
            '-pix_fmt', 'nv12'
          );
        } else if (hardwareVideoEncoder === 'h264_nvenc') {
          ffmpegArgs.push(
            '-c:v', 'h264_nvenc',
            '-preset', 'p1',
            '-tune', 'ull',
            '-g', '48',
            '-cq', '26',
            '-pix_fmt', 'yuv420p'
          );
        } else {
          ffmpegArgs.push(
            '-c:v', 'libx264',
            '-preset', 'ultrafast',
            '-tune', 'zerolatency',
            '-g', '48',
            '-keyint_min', '24',
            '-threads', '0',
            '-crf', '26',
            '-pix_fmt', 'yuv420p'
          );
        }
      } else {
        // Instant Zero-Latency Remux: Keep original video untouched without slow re-encoding!
        ffmpegArgs.push('-c:v', 'copy');
        if (isHevc) {
          ffmpegArgs.push('-tag:v', 'hvc1');
        }
      }

      // AUDIO: Transcode to clean 2-channel stereo AAC
      ffmpegArgs.push(
        '-c:a', 'aac',
        '-ac', '2',
        '-b:a', '192k'
      );

      // Audio filters for sync correction
      const afFilters = [];

      // Apply audio delay/advance for lip-sync calibration
      if (audioDelay !== 0) {
        // Positive = delay audio (audio plays later), Negative = advance audio (audio plays earlier)
        const delayMs = Math.round(audioDelay * 1000);
        if (delayMs > 0) {
          afFilters.push(`adelay=${delayMs}|${delayMs}`);
        } else {
          // For negative delay (advance), trim the beginning of audio
          afFilters.push(`atrim=start=${Math.abs(audioDelay)}`);
          afFilters.push('asetpts=PTS-STARTPTS');
        }
      }

      // Frame-accurate async resampling: locks audio PTS directly to video PTS
      afFilters.push('aresample=async=1');

      if (boost > 1) {
        afFilters.push(`volume=${boost}`);
      }

      ffmpegArgs.push('-af', afFilters.join(','));

      ffmpegArgs.push(
        '-flush_packets', '1',
        '-max_muxing_queue_size', '4096',
        '-avoid_negative_ts', 'make_zero',
        '-muxpreload', '0',
        '-muxdelay', '0',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-frag_duration', '1000000',
        '-f', 'mp4',
        'pipe:1'
      );

      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'none');
      res.setHeader('Cache-Control', 'no-cache, no-store');
      if (typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }

      const ffmpegProc = spawn(ffmpegPath, ffmpegArgs, {
        stdio: ['ignore', 'pipe', 'pipe']
      });

      ffmpegProc.on('error', (err) => {
        console.warn('FFmpeg process error:', err.message);
        if (!res.headersSent && !res.destroyed) {
          try { res.status(500).send('FFmpeg stream error'); } catch {}
        }
      });

      ffmpegProc.stdout.on('error', () => {});
      ffmpegProc.stderr.on('error', () => {});
      res.on('error', () => {});

      let isCleanedUp = false;
      const cleanup = () => {
        if (isCleanedUp) return;
        isCleanedUp = true;
        activeTranscodes = Math.max(0, activeTranscodes - 1);
        try { ffmpegProc.stdout.unpipe(res); } catch {}
        try { ffmpegProc.stdout.destroy(); } catch {}
        try { ffmpegProc.stderr.destroy(); } catch {}
        try { ffmpegProc.kill('SIGKILL'); } catch {}
      };

      res.on('close', () => {
        if (!res.writableEnded) {
          cleanup();
        }
      });
      res.on('finish', cleanup);

      ffmpegProc.on('close', (code) => {
        cleanup();
        if (!res.writableEnded) {
          if (code === 0) {
            try { res.end(); } catch {}
          } else {
            closeFailedStreamResponse(res);
          }
        }
      });

      // Let the process close handler decide whether this was EOF or a failed input.
      ffmpegProc.stdout.pipe(res, { end: false });

      ffmpegProc.stderr.on('data', (d) => {
        const errText = d.toString();
        if (errText.includes('401 Unauthorized') && token) {
          expiredTokens.add(token);
        }
      });
      return;
    }

    // Direct Stream Proxy (Respects HTTP Range RFC 7233 & Google Drive streaming semantics with seamless recovery)
    return streamMediaWithUpstreamRecovery({
      fileId,
      req,
      res,
      driveUrl,
      apiKey,
      token,
      isInternalProxy: false
    });
  } catch (err) {
    if (axios.isCancel(err) || err.name === 'CanceledError' || req.destroyed || res.destroyed) {
      return;
    }

    if (res.headersSent) {
      try { res.end(); } catch {}
      return;
    }

    const mapped = mapDriveError(err, `stream_proxy:${fileId}`);
    try {
      res.status(mapped.status).json(mapped.body);
    } catch {}
  }
});

// Catch-all Error Handling Middleware
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error('[Unhandled Express Error]:', err.message);
  res.status(err.status || 500).json({
    error: 'Internal server error',
    message: err.message || 'An unexpected error occurred'
  });
});

// 10. Serve static client build if present
const clientDistPath = path.join(__dirname, '../client/dist');
if (fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
}

// Start Express server with singleton lock and explicit error trapping
async function startServer() {
  const lock = await processLock.acquireServerLock(PORT);
  if (!lock.acquired) {
    console.log(`\n[Singleton] Existing errorrTube server is already active and healthy on port ${PORT} (PID ${lock.existingPid}).`);
    console.log(`[Singleton] Cooperating with active server; exiting duplicate process without disruption.\n`);
    process.exit(0);
  }

  const server = app.listen(PORT, () => {
    const ip = getLocalIp();
    console.log(`\n=============================================================`);
    console.log(`errorrTube Production Video Streamer Started`);
    console.log(`Mode:                   ${process.env.NODE_ENV === 'production' ? 'Production (Single-User Self-Hosted)' : 'Development / Private LAN'}`);
    console.log(`Data Directory:         ${storage.DATA_DIR}`);
    console.log(`Admin Auth:             ${ADMIN_TOKEN ? 'PROTECTED (ADMIN_TOKEN configured)' : 'Private LAN mode'}`);
    console.log(`Max Active Transcodes:  ${MAX_CONCURRENT_TRANSCODES}`);
    console.log(`Target Folder ID:       ${DEFAULT_FOLDER_ID}`);
    if (process.env.REQUIRE_DEVICE_PAIRING === 'false') {
      console.log(`Device Pairing:         DISABLED (Public / Any Device Access Allowed)`);
    } else {
      console.log(`Device Pairing:         ENABLED (Requires QR code / Telegram pairing link)`);
    }
    console.log(`Local Access URL:       http://localhost:${PORT}`);
    console.log(`LAN / Wi-Fi Access:     http://${ip}:${PORT}`);
    if (process.env.ALLOWED_ORIGINS) {
      console.log(`Allowed Origins:        ${process.env.ALLOWED_ORIGINS}`);
    }
    console.log(`=============================================================\n`);
    if (telegramBot.isPolling) {
      void sendTelegramStartupNotification();
    } else if (telegramBot.botToken) {
      void telegramBot.start().then((started) => {
        if (started) void sendTelegramStartupNotification();
      }).catch((err) => console.error('[TelegramBot] Failed to start polling:', err.message));
    }
  });

  server.on('error', (err) => {
    processLock.releaseServerLock();
    if (err.code === 'EADDRINUSE') {
      console.error(`\n[FATAL ERROR] Port ${PORT} is already in use by another process.`);
      console.error(`A server instance is already running on port ${PORT}, or another application is occupying it.`);
      console.error(`To fix: Stop the existing process, or configure a different PORT in server/.env.\n`);
      process.exit(1);
    } else {
      console.error(`\n[FATAL ERROR] Server failed to start:`, err.message);
      process.exit(1);
    }
  });

  const cleanShutdown = () => {
    try { server.close(); } catch {}
    processLock.releaseServerLock();
  };
  process.on('SIGINT', cleanShutdown);
  process.on('SIGTERM', cleanShutdown);

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer, getLocalIp };

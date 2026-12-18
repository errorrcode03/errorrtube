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
const txnStore = require('./txnStore');
const folderArtwork = require('./folderArtwork');
const { createThumbnailService } = require('./thumbnail');
const telegramBot = require('./telegramBot');
const PairingTokenRegistry = require('./pairingTokens');
const processLock = require('./processLock');
const cryptoUtils = require('./cryptoUtils');
const AccountManager = require('./accountManager');
const { createAuthMiddleware, classifyRefreshFailure } = require('./authMiddleware');
const { createLibraryConnection } = require('./libraryConnection');
const { createCatalogService, CatalogValidationError, CatalogNotFoundError } = require('./catalog');
const { createCatalogBackfill } = require('./catalogBackfill');
const { startKeepAwake, stopKeepAwake, installKeepAwakeLifecycle } = require('./keepAwake');
const { buildResumeRange, validateResumeResponse, resolveStreamTimeouts, attachBackpressureAwareUpstream } = require('./streamWatchdog');
const { runProgressiveAttempt } = require('./progressiveTranscode');
const {
  resolveMaxOutputBitrateKbps,
  estimateBitrateKbps,
  bitrateCeilingForDimensions,
  outputDimensionsForBitrate,
  outputDimensionsForQuality,
  maxQualityHeightForBitrate,
  planVideoDelivery,
  availableQualityTiers,
  QUALITY_TIERS
} = require('./streamBitrate');

const accountManager = new AccountManager({
  dataDir: storage.DATA_DIR,
  tokenEncryptionKey: process.env.TOKEN_ENCRYPTION_KEY
});

// AI-generated thumbnails are stored under DATA_DIR/thumbnails and keyed by
// the stable Google Drive file ID. Generation runs in a background queue so a
// library listing (or a future upload hook) never waits for the provider.
const thumbnailService = createThumbnailService({
  dataDir: storage.DATA_DIR,
  logger: console,
  ffmpegPath,
  ffprobePath
});

// Owner-managed structured catalog. Metadata only: it never copies video bytes
// and never grants access. See server/catalog.js for the schema and migration.
const catalogService = createCatalogService({
  dataDir: storage.DATA_DIR,
  logger: console
});

const isMultiUserMode = () => (process.env.ACCOUNT_MODE || 'multi').toLowerCase() !== 'single';
const isProduction = () => (process.env.NODE_ENV || '').toLowerCase() === 'production';
const REQUIRE_INVITE = (process.env.REQUIRE_INVITE || 'false').toLowerCase() === 'true';

const catalogBackfill = createCatalogBackfill({
 catalog: catalogService,
 listFolder: listDriveFolderForBackfill,
 logger: console,
 onObserved: ({ files, restricted }) => {
  if (restricted) return;
  for (const file of files) {
   rememberLibraryFile(file.id);
   for (const subtitle of file.subtitles || []) rememberLibraryFile(subtitle.id);
  }
 }
});
const GOOGLE_DRIVE_API_BASE = (process.env.GOOGLE_DRIVE_API_BASE || 'https://www.googleapis.com/drive/v3').replace(/\/+$/, '');

const PUBLIC_ORIGIN = (() => {
  const configured = (process.env.PUBLIC_ORIGIN || process.env.PRODUCTION_ORIGIN || '').trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol !== 'https:' && isProduction()) return '';
      return parsed.origin;
    } catch {
      return '';
    }
  }
  return isProduction() ? 'https://errorrtube.in' : '';
})();
const COOKIE_DOMAIN = (process.env.COOKIE_DOMAIN || '').trim();
const COOKIE_SECURE_MODE = (process.env.COOKIE_SECURE || 'auto').toLowerCase();
const OWNER_EMAIL = (process.env.OWNER_EMAIL || '').trim().toLowerCase();
const OWNER_BOOTSTRAP_CODE = (process.env.OWNER_BOOTSTRAP_CODE || '').trim();
const ALLOW_OPEN_OWNER_BOOTSTRAP = (process.env.ALLOW_OPEN_OWNER_BOOTSTRAP || '').toLowerCase() === 'true';
const SHARED_LIBRARY_ALLOW_API_KEY = (process.env.SHARED_LIBRARY_ALLOW_API_KEY || '').toLowerCase() === 'true';

function publicBaseUrl() {
  return PUBLIC_ORIGIN || activeCloudflareUrl || '';
}

function trustedOriginSet() {
  const origins = new Set();
  if (PUBLIC_ORIGIN) origins.add(PUBLIC_ORIGIN);
  for (const origin of allowedOriginsList) {
    try { origins.add(new URL(origin).origin); } catch {}
  }
  if (activeCloudflareUrl) {
    try { origins.add(new URL(activeCloudflareUrl).origin); } catch {}
  }
  if (!isProduction()) {
    origins.add('http://localhost:5000');
    origins.add('http://127.0.0.1:5000');
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }
  return origins;
}

function sanitizeForLog(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/ya29\.[a-zA-Z0-9_\-]+/g, 'ya29.[REDACTED]')
    .replace(/AIza[a-zA-Z0-9_\-]+/g, 'AIza[REDACTED]')
    .replace(/key=[^&\s"']+/g, 'key=[REDACTED]')
    .replace(/client_secret=[^&\s"']+/g, 'client_secret=[REDACTED]')
    .replace(/refresh_token=[^&\s"']+/g, 'refresh_token=[REDACTED]')
    .replace(/(?:^|[?&#;\s])(code|invite|handoff|state|access_token|id_token)=([^&\s"']+)/gi, '$1=[REDACTED]')
    .replace(/(errorrtube_(?:session|device))=[^;\s"']+/gi, '$1=[REDACTED]')
    .replace(/(x-admin-token|authorization):\s*[^\r\n]+/gi, '$1: [REDACTED]')
    .replace(/pair(=|Code=)[a-zA-Z0-9_\-]+/g, '$1[REDACTED]')
    .replace(/(deviceToken|sessionToken|handoffCode)=[a-zA-Z0-9_\-]+/g, '$1=[REDACTED]');
}

function logInfo(message) {
  console.log(sanitizeForLog(String(message)));
}

function logWarn(message, extra) {
  console.warn(sanitizeForLog(String(message)), extra ? sanitizeForLog(String(extra)) : '');
}

function logError(message, extra) {
  console.error(sanitizeForLog(String(message)), extra ? sanitizeForLog(String(extra)) : '');
}

// --------------------------------------------------------------------------
// Small in-memory rate limiter for sensitive account endpoints.
// --------------------------------------------------------------------------
function createRateLimiter({ windowMs, max, name }) {
  const buckets = new Map();
  return function rateLimit(req, res, next) {
    const now = Date.now();
    // Cloudflare supplies the real client IP. Only trust it when the request
    // also carries Cloudflare's ray header; direct callers cannot spoof it into
    // an authorization decision (this limiter is denial-of-service only).
    const cfIp = req.headers['cf-ray'] ? String(req.headers['cf-connecting-ip'] || '').trim() : '';
    const key = `${name}:${cfIp || getClientIp(req) || 'unknown'}`;
    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count++;
    if (bucket.count > max) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.setHeader('Cache-Control', 'no-store');
      return res.status(429).json({
        code: 'RATE_LIMITED',
        error: 'Too many requests',
        message: `Too many attempts. Please wait ${retryAfter} seconds and try again.`,
        retryAfter
      });
    }
    if (buckets.size > 20000) {
      for (const [bucketKey, value] of buckets.entries()) {
        if (now >= value.resetAt) buckets.delete(bucketKey);
      }
    }
    next();
  };
}

const authStartLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 40, name: 'auth-start' });
const authCallbackLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 40, name: 'auth-callback' });
const handoffLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 30, name: 'handoff' });
const adminWriteLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60, name: 'admin-write' });
const sessionActionLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 60, name: 'session-action' });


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
const streamDurationCache = new Map();

for (const [fileId, info] of mediaInfoCache.entries()) {
  if (info && info.duration > 0) {
    streamDurationCache.set(fileId, info.duration);
  }
}

function getScopedCacheKey(req, fileId) {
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
const forcedVideoEncoder = String(process.env.VIDEO_ENCODER || '').trim().toLowerCase();
if (['h264_mf', 'h264_qsv', 'h264_nvenc', 'libx264'].includes(forcedVideoEncoder)) {
  hardwareVideoEncoder = forcedVideoEncoder;
  console.log(`[Hardware Video] Encoder explicitly selected: ${hardwareVideoEncoder}.`);
} else try {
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
  for (const [state, entry] of oauthStates.entries()) {
    const createdAt = typeof entry === 'number' ? entry : entry?.createdAt;
    if (!createdAt || now - createdAt > 10 * 60 * 1000) oauthStates.delete(state);
  }
}, 15 * 60 * 1000);

// Video Metadata Memory Cache (5-minute TTL)
const metadataCache = new Map();
const METADATA_TTL_MS = 5 * 60 * 1000;

// Google Drive 403 reasons that describe a real authorization/credential problem.
// Quota and per-file permission failures must not discard a still-valid access
// token: refreshing it would only add OAuth traffic without fixing the cause.
const DRIVE_NON_AUTH_FAILURE_REASONS = new Set([
  'dailyLimitExceeded',
  'downloadQuotaExceeded',
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'insufficientFilePermissions',
  'appNotAuthorizedToFile',
  'cannotDownloadFile',
  'cannotDownloadAbusiveFile'
]);

function normalizeDriveReason(value) {
  return String(value || '').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 96);
}

function normalizeDriveMessage(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'string' ? value : String(value);
  return sanitizeForLog(text)
    .replace(/https?:\/\/[^\s"']+/g, '[drive-url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

function extractDriveErrorPayload(payload, fallbackMessage = '') {
  let parsed = payload;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = null; }
  } else if (Buffer.isBuffer(parsed)) {
    try { parsed = JSON.parse(parsed.toString('utf8')); } catch { parsed = null; }
  }

  const googleErr = parsed && typeof parsed === 'object' ? parsed.error : null;
  const googleMessage = typeof googleErr === 'string'
    ? googleErr
    : (googleErr && typeof googleErr.message === 'string' ? googleErr.message : fallbackMessage);
  const reason = googleErr && Array.isArray(googleErr.errors) && googleErr.errors[0]
    ? googleErr.errors[0].reason
    : '';
  return {
    reason: normalizeDriveReason(reason),
    message: normalizeDriveMessage(googleMessage)
  };
}

// Error bodies from a streaming axios request are themselves Readables. Read a
// bounded prefix so the Google reason is available to the error mapper without
// buffering a whole media response or leaking credentials into logs.
function readStreamPrefix(stream, maxBytes = 16384, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let timer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { stream.removeListener?.('data', onData); } catch {}
      try { stream.removeListener?.('end', finish); } catch {}
      try { stream.removeListener?.('error', finish); } catch {}
      try { if (stream && !stream.destroyed) stream.destroy(); } catch {}
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const remaining = maxBytes - size;
      if (remaining <= 0) return finish();
      if (buffer.length >= remaining) {
        chunks.push(buffer.subarray(0, remaining));
        size = maxBytes;
        return finish();
      }
      chunks.push(buffer);
      size += buffer.length;
    };

    stream.on('data', onData);
    stream.once('end', finish);
    stream.once('error', finish);
    timer = setTimeout(finish, timeoutMs);
    if (timer.unref) timer.unref();
  });
}

async function captureDriveErrorDetails(err) {
  if (err?.driveErrorDetails) return err.driveErrorDetails;

  const responseData = err?.response?.data;
  let payload = responseData;
  if (responseData && typeof responseData === 'object' && typeof responseData.pipe === 'function') {
    payload = await readStreamPrefix(responseData);
  }

  const extracted = extractDriveErrorPayload(payload, err?.message || '');
  const details = {
    status: err?.response?.status || null,
    reason: extracted.reason,
    message: extracted.message
  };
  if (err && typeof err === 'object') err.driveErrorDetails = details;
  return details;
}

function shouldInvalidateDriveToken(status, reason) {
  if (status === 401) return true;
  if (status !== 403) return false;
  const normalized = normalizeDriveReason(reason);
  if (!normalized) return true;
  return !DRIVE_NON_AUTH_FAILURE_REASONS.has(normalized);
}

// Structured Error Mapper: Returns predictable API responses without leaking secrets or tokens
function mapDriveError(err, context = 'drive_operation') {
  const status = err.response?.status;
  const details = err.driveErrorDetails || {};
  const rawGoogleErr = err.response?.data?.error;
  const rawGoogleMessage = typeof rawGoogleErr === 'string'
    ? rawGoogleErr
    : (rawGoogleErr?.message || err.message || '');
  const googleMessage = normalizeDriveMessage(details.message || rawGoogleMessage);
  const reason = normalizeDriveReason(details.reason || rawGoogleErr?.errors?.[0]?.reason || '');

  // Structured server log without credentials
  console.error(`[Drive API Error] context="${context}" status=${status || 'NETWORK_ERR'} reason="${reason || 'none'}" msg="${googleMessage.replace(/key=[^&]+/, 'key=[REDACTED]')}"`);

  if (status === 401 || reason === 'authError' || googleMessage.toLowerCase().includes('invalid authentication') || googleMessage.toLowerCase().includes('invalid_grant')) {
    return {
      status: 401,
      body: {
        code: 'UNAUTHORIZED',
        error: 'Authentication failed or token expired',
        message: 'Google Drive authentication expired. The library owner must reconnect Drive, then retry playback.',
        ...(reason ? { reason, upstreamStatus: status || 401 } : {})
      }
    };
  }

  if (status === 403) {
    if (reason === 'downloadQuotaExceeded') {
      return {
        status: 429,
        body: {
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Google Drive download quota reached',
          message: 'Google Drive has exhausted its download quota for this file or the owner account. Wait for Google to reset the quota, then retry.',
          reason,
          upstreamStatus: 403
        }
      };
    }
    if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'dailyLimitExceeded' || googleMessage.toLowerCase().includes('rate limit')) {
      return {
        status: 429,
        body: {
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Google Drive API quota reached',
          message: 'Google Drive rate limit reached. Please wait a moment before trying again.',
          reason: reason || null,
          upstreamStatus: 403
        }
      };
    }
    if (reason === 'insufficientFilePermissions' || reason === 'appNotAuthorizedToFile' ||
        reason === 'cannotDownloadFile' || reason === 'cannotDownloadAbusiveFile') {
      return {
        status: 403,
        body: {
          code: 'DRIVE_PERMISSION_DENIED',
          error: 'Google Drive denied media access',
          message: reason === 'cannotDownloadAbusiveFile'
            ? 'Google Drive flagged this file as abusive and blocked the download. The library owner must review the file in Drive.'
            : 'The shared Drive credential cannot download this file. The library owner must restore download permission or reconnect Drive.',
          reason,
          upstreamStatus: 403
        }
      };
    }
    return {
      status: 403,
      body: {
        code: 'FORBIDDEN',
        error: 'Access denied to Google Drive resource',
        message: 'You do not have permission to view or stream this video file.',
        ...(reason ? { reason, upstreamStatus: 403 } : {})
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
app.disable('x-powered-by');
const PORT = process.env.PORT || 5000;
const internalStreamToken = crypto.randomBytes(32).toString('hex');

const DEFAULT_FOLDER_ID = process.env.DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z';
const PERMANENT_COOKIE_MAX_AGE_MS = 100 * 365.25 * 24 * 60 * 60 * 1000; // ~100 years (browser permanent)
const DEVICE_SESSION_TTL_MS = PERMANENT_COOKIE_MAX_AGE_MS;
const ACCOUNT_SORT_OPTIONS = new Set(['date-desc', 'date-asc', 'name-asc', 'name-desc', 'unwatched-asc', 'unwatched-desc']);

function getSharedLibraryFolderId() {
  if (!isMultiUserMode()) {
    return sharedSession?.targetFolderId || DEFAULT_FOLDER_ID;
  }
  const owner = accountManager.getOwnerAccount();
  return owner?.folderSettings?.targetFolderId || owner?.targetFolderId ||
    process.env.DEFAULT_FOLDER_ID || DEFAULT_FOLDER_ID;
}

function getAccountPreferences(account) {
  const saved = account?.preferences && typeof account.preferences === 'object'
    ? account.preferences
    : {};
  const sharedFolderId = getSharedLibraryFolderId();
  const accountFolderId = saved.targetFolderId || account?.folderSettings?.targetFolderId || account?.targetFolderId || sharedFolderId;
  return {
    favorites: Array.isArray(saved.favorites) ? saved.favorites : null,
    sortBy: ACCOUNT_SORT_OPTIONS.has(saved.sortBy) ? saved.sortBy : null,
    autoPlayNext: typeof saved.autoPlayNext === 'boolean' ? saved.autoPlayNext : null,
    // The catalog is owner-managed. Members cannot repoint the shared library.
    targetFolderId: account?.role === 'owner' ? accountFolderId : sharedFolderId
  };
}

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

function inspectInternalLoopbackRequest(req, expectedToken = internalStreamToken) {
  const hostname = String(req.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const hostHeader = String(req.headers?.host || '').replace(/[^A-Za-z0-9.:\[\]-]/g, '').slice(0, 120);
  const internalHeader = req.headers?.['x-errorrtube-internal'];
  const clientLoopback = isLocalhostIp(getClientIp(req));
  const hostnameTrusted = ['localhost', '127.0.0.1', '::1'].includes(hostname);
  const internalHeaderPresent = typeof internalHeader === 'string' && internalHeader.length > 0;
  const internalHeaderMatches = internalHeader === expectedToken;
  const cloudflareProxied = Boolean(req.headers?.['cf-ray'] || req.headers?.['cf-connecting-ip']);
  // Any forwarding header means this request traversed a proxy. The internal
  // token alone must not turn a public request into a trusted loopback one.
  const proxyHeadersPresent = Boolean(
    req.headers?.['cf-ray'] || req.headers?.['cf-connecting-ip'] ||
    req.headers?.['x-forwarded-host'] || req.headers?.['x-forwarded-for'] ||
    req.headers?.['x-forwarded-proto']
  );
  return {
    trusted: clientLoopback && hostnameTrusted && internalHeaderMatches && !proxyHeadersPresent,
    clientLoopback,
    hostname: hostname || '-',
    hostHeader: hostHeader || '-',
    hostnameTrusted,
    internalHeaderPresent,
    internalHeaderMatches,
    cloudflareProxied,
    proxyHeadersPresent
  };
}

function isTrustedInternalLoopbackRequest(req) {
  return inspectInternalLoopbackRequest(req).trusted;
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

function shouldSecureCookie(req) {
  if (COOKIE_SECURE_MODE === 'true') return true;
  if (COOKIE_SECURE_MODE === 'false') return false;
  return isHttpsRequest(req);
}

function sessionCookieOptions(req, maxAgeMs = DEVICE_SESSION_TTL_MS) {
  const options = {
    path: '/',
    maxAge: maxAgeMs,
    sameSite: 'lax',
    httpOnly: true,
    secure: shouldSecureCookie(req)
  };
  if (COOKIE_DOMAIN) options.domain = COOKIE_DOMAIN;
  return options;
}

function setSessionCookie(req, res, token) {
  res.cookie('errorrtube_session', token, sessionCookieOptions(req));
}

function clearSessionCookie(req, res) {
  const options = {
    path: '/',
    sameSite: 'lax',
    httpOnly: true,
    secure: shouldSecureCookie(req)
  };
  if (COOKIE_DOMAIN) options.domain = COOKIE_DOMAIN;
  res.clearCookie('errorrtube_session', options);
  res.clearCookie('errorrtube_device', options);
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
      deviceId: storedSession.deviceId || crypto.randomBytes(12).toString('hex'),
      expiresAt: null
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

// The host admin token is the documented break-glass credential. Keep one
// comparison helper so device authorization, shared-library access and catalog
// administration cannot drift apart.
function getSuppliedAdminToken(req) {
  const authHeader = req?.headers?.authorization;
  const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!req?.headers) return null;
  return req.headers['x-admin-token'] || bearerToken || null;
}

function hasValidAdminToken(req) {
  return Boolean(ADMIN_TOKEN && getSuppliedAdminToken(req) === ADMIN_TOKEN);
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
    if (hasValidAdminToken(req)) {
      return {
        authorized: true,
        isAdmin: true,
        isMultiUser: true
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
  if (session) {
    if (session.expiresAt && session.expiresAt <= Date.now()) {
      session.expiresAt = null;
      saveDeviceSessionsNow();
    }
    session.lastUsedAt = Date.now();
    return { authorized: true, isDevice: true, userEmail: session.userEmail || sharedSession.userEmail };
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

// Session administration (revoking other devices, disabling accounts) belongs to
// the administrator: the owner account or a holder of the host admin token.
// Single-user installs have no multi-account session model, so these routes keep
// their previous behaviour there.
function requireSessionAdmin(req, res, next) {
  if (!isMultiUserMode()) return next();
  return authMiddleware.requireAdmin(req, res, next);
}

// The owner's shared-library credentials (Google OAuth grant, legacy drive
// session) must stay owner/admin-only. requireHostAdmin intentionally trusts
// direct loopback calls, which in multi-user mode would let a member browsing
// from the host machine disconnect the shared library, so multi-user mode uses
// the account-aware admin check instead.
function requireSharedLibraryAdmin(req, res, next) {
  if (isMultiUserMode()) return authMiddleware.requireAdmin(req, res, next);
  return requireHostAdmin(req, res, next);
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
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Retry-After, X-ErrorrTube-Error-Code, X-ErrorrTube-Error-Message, X-ErrorrTube-Upstream-Status, X-ErrorrTube-Drive-Reason');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', corsAllowedHeaders);
    return res.status(204).end();
  }
  next();
});

// Reject cross-site state-changing requests. SameSite=Lax cookies already keep
// browsers from attaching session cookies to cross-site POSTs, and this guard
// additionally validates any Origin/Referer/Sec-Fetch-Site metadata we receive.
app.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (!req.path.startsWith('/api')) return next();

  const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') {
    return res.status(403).json({ code: 'CROSS_SITE_REQUEST_BLOCKED', error: 'Cross-site state-changing request blocked' });
  }

  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;
  let sourceOrigin = null;
  if (originHeader) {
    try { sourceOrigin = new URL(originHeader).origin; } catch {
      return res.status(403).json({ code: 'INVALID_ORIGIN', error: 'Invalid request origin' });
    }
  } else if (refererHeader) {
    try { sourceOrigin = new URL(refererHeader).origin; } catch {}
  }

  if (sourceOrigin) {
    const trusted = trustedOriginSet();
    const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const forwardedProto = String(req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http')).split(',')[0].trim().toLowerCase();
    const sameHostOrigin = forwardedHost && sourceOrigin === `${forwardedProto}://${forwardedHost}`;
    if (!trusted.has(sourceOrigin) && !sameHostOrigin) {
      return res.status(403).json({ code: 'UNTRUSTED_ORIGIN', error: 'State-changing request origin is not trusted' });
    }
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
  stopKeepAwake();
  saveWatchHistoryNow();
  try { await telegramBot.stop(); } catch (err) { console.warn('[TelegramBot] Shutdown warning:', err.message); }
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 5000).unref();
}
process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });

// Global View Counts Persistence & Idempotent Session Tracking
function loadViewCounts() {
  try {
    return storage.loadViewCounts() || {};
  } catch (err) {
    console.warn('[Storage] View counts load warning:', err.message);
    return {};
  }
}

let persistentViewCounts = loadViewCounts();

function recordViewCountIncrement(fileId) {
  return txnStore.withLock(storage.VIEW_COUNTS_FILE, () => {
    const counts = storage.loadViewCounts() || {};
    const current = (typeof counts[fileId] === 'number' && Number.isFinite(counts[fileId])) ? counts[fileId] : 0;
    const next = current + 1;
    counts[fileId] = next;
    storage.saveViewCounts(counts);
    persistentViewCounts[fileId] = next;
    return next;
  });
}

const MAX_SESSION_CACHE = 10000;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const processedViewSessions = new Map(); // key = `${fileId}:${sessionId}` -> timestamp

function cleanOldSessions() {
  const now = Date.now();
  for (const [key, timestamp] of processedViewSessions.entries()) {
    if (now - timestamp > SESSION_TTL_MS) {
      processedViewSessions.delete(key);
    }
  }
}

const viewRateLimiter = new Map();
function isViewRateLimited(ip) {
  const now = Date.now();
  const timestamps = viewRateLimiter.get(ip) || [];
  const recent = timestamps.filter(t => now - t < 60000);
  if (recent.length >= 60) return true;
  recent.push(now);
  viewRateLimiter.set(ip, recent);
  return false;
}

// Watch records are keyed by file id and carry only playback state, so the
// History screen also stores a safe display title. It is normalized here and
// never used for authorization.
function sanitizeHistoryTitle(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

// Merges watch records ensuring "watched" tag is permanently sticky once reached.
// `touch: false` keeps the stored activity timestamp intact for bulk merges
// (history sync) instead of pretending every merge was a new playback.
function mergeWatchRecord(existing = {}, incoming = {}, { touch = true } = {}) {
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

  // Display metadata is optional and additive: older records stay playable
  // (and resumable) exactly as before, and a later merge never erases a title
  // recorded by an earlier playback.
  const title = sanitizeHistoryTitle(incoming.title) || sanitizeHistoryTitle(existing.title);

  return {
    currentTime,
    duration,
    progress: isNowWatched ? 100 : Math.max(existing.progress || 0, calculatedProgress),
    watched: isNowWatched,
    updatedAt: Math.max(existing.updatedAt || 0, incoming.updatedAt || 0, touch ? Date.now() : 0),
    ...(title ? { title } : {})
  };
}

function getWatchHistoryForEmail(email) {
  const normEmail = (email || '').trim().toLowerCase();
  const userHist = normEmail && persistentHistory.users[normEmail] ? persistentHistory.users[normEmail] : {};
  const combined = { ...persistentHistory.global };
  for (const [id, item] of Object.entries(userHist)) {
    combined[id] = mergeWatchRecord(combined[id] || {}, item, { touch: false });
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
        clientSecret: data.clientSecret || '',
        clientId: data.clientId || '',
        apiKey: data.apiKey || process.env.GOOGLE_API_KEY || '',
        targetFolderId: data.targetFolderId || DEFAULT_FOLDER_ID,
        userEmail: data.userEmail || 'sayan2003mistri@gmail.com',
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
    clientSecret: '',
    clientId: '',
    apiKey: process.env.GOOGLE_API_KEY || '',
    targetFolderId: DEFAULT_FOLDER_ID,
    userEmail: 'sayan2003mistri@gmail.com',
    userName: 'Sayan Mistri',
    userPicture: '',
    tokenTimestamp: null,
    watchHistory: getWatchHistoryForEmail(''),
    updatedAt: null
  };
}

let sharedSession = loadSession();
let tokenRefreshPromise = null;

/**
 * Resolves the active Google OAuth client ID and secret.
 * Environment configuration (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET) is
 * always authoritative over legacy values persisted in data/session.json, and a
 * secret saved for a different client ID is never paired with an env client ID.
 */
function getActiveGoogleOAuthClient() {
  const envClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const envClientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
  const savedClientId = String(sharedSession?.clientId || '').trim();
  const savedClientSecret = String(sharedSession?.clientSecret || '').trim();

  if (envClientId || envClientSecret) {
    const sameSavedClient = Boolean(envClientId && savedClientId && savedClientId === envClientId);
    const canUseSavedId = !isMultiUserMode() && !envClientId && Boolean(savedClientId);
    const canUseSavedSecret = !isMultiUserMode() && !envClientSecret && (sameSavedClient || (!envClientId && Boolean(savedClientSecret)));
    return {
      clientId: envClientId || (canUseSavedId ? savedClientId : ''),
      clientSecret: envClientSecret || (canUseSavedSecret ? savedClientSecret : ''),
      source: 'env'
    };
  }

  return {
    clientId: savedClientId,
    clientSecret: savedClientSecret,
    source: savedClientId || savedClientSecret ? 'session' : 'none'
  };
}

const authMiddleware = createAuthMiddleware({
  accountManager,
  googleClientId: () => getActiveGoogleOAuthClient().clientId,
  googleClientSecret: () => getActiveGoogleOAuthClient().clientSecret,
  isMultiUserMode,
  adminToken: () => ADMIN_TOKEN
});

// --------------------------------------------------------------------------
// Shared owner-managed library credentials
// --------------------------------------------------------------------------
// In multi-user mode the catalog belongs to the owner. Testers authenticate as
// themselves but never receive, store, or exercise the owner's Drive grant.
function getOwnerAccountForLibrary() {
  try {
    return accountManager.getOwnerAccount();
  } catch {
    return null;
  }
}

const libraryConnection = createLibraryConnection({
  accountManager,
  authMiddleware,
  isMultiUserMode,
  allowApiKey: SHARED_LIBRARY_ALLOW_API_KEY,
  getOAuthClient: () => getActiveGoogleOAuthClient()
});

function getLibrarySourceStatus() {
  if (!isMultiUserMode()) {
    const oauthClient = getActiveGoogleOAuthClient();
    const available = Boolean(sharedSession.accessToken || sharedSession.apiKey || (sharedSession.refreshToken && oauthClient.clientId && oauthClient.clientSecret));
    return {
      available,
      canRefresh: Boolean(sharedSession.refreshToken && oauthClient.clientId && oauthClient.clientSecret),
      kind: sharedSession.refreshToken ? 'owner-refresh-token' : (sharedSession.apiKey ? 'api-key' : 'none'),
      state: available ? 'ready' : 'not_configured',
      hasStoredToken: Boolean(sharedSession.refreshToken),
      ownerActionRequired: false,
      action: 'none',
      ownerMessage: available ? 'Single-user Drive access is connected.' : 'Connect Google Drive in Settings.',
      memberMessage: available ? 'Shared library is available.' : 'The host has not connected Google Drive yet.'
    };
  }
  return libraryConnection.getStatus();
}

async function getLibraryAccessToken() {
  if (!isMultiUserMode()) {
    if (sharedSession.accessToken && !expiredTokens.has(sharedSession.accessToken)) {
      return sharedSession.accessToken;
    }
    if (sharedSession.refreshToken) return refreshAccessTokenWithGoogle();
    return null;
  }

  return libraryConnection.getAccessToken();
}

// Role-appropriate, non-secret guidance for a failed library request.
function getLibraryGuidance(req, fallbackMessage = 'The owner library source is not connected.') {
  const status = getLibrarySourceStatus();
  const isOwner = !isMultiUserMode() || req?.account?.role === 'owner';
  return {
    status,
    state: status.state || 'not_configured',
    action: status.action || 'none',
    ownerActionRequired: Boolean(status.ownerActionRequired),
    message: (isOwner ? status.ownerMessage : status.memberMessage) || fallbackMessage
  };
}

async function getSharedLibraryCredentials() {
  const token = await getLibraryAccessToken();
  const apiKey = !token && SHARED_LIBRARY_ALLOW_API_KEY ? (process.env.GOOGLE_API_KEY || null) : null;
  return { token, apiKey };
}

function invalidateLibraryToken() {
  if (isMultiUserMode()) {
    libraryConnection.invalidateAccessToken();
    return;
  }
  authMiddleware.clearCachedAccessToken('env-library');
  const owner = getOwnerAccountForLibrary();
  if (owner?.id) authMiddleware.clearCachedAccessToken(owner.id);
}

// Only IDs discovered through this server's authenticated catalog listing may
// be streamed or inspected by a member. This prevents a tester from using a
// guessed Drive file/folder ID against the owner's credential.
const discoveredLibraryFolderIds = new Set();
const discoveredLibraryFileIds = new Set();
discoveredLibraryFolderIds.add(DEFAULT_FOLDER_ID);
for (const fileId of mediaInfoCache.keys()) {
  discoveredLibraryFileIds.add(fileId);
}
// Catalog entries are only seeded after this server verified them through an
// authenticated Drive listing (or the owner-run backfill). Legacy thumbnail
// catalog records and the restricted multiverse tree are never seeded: they
// must not become streamable merely because they appear in catalog storage.
for (const entry of catalogService.listEntries()) {
  if (!entry.accessVerified || entry.restricted) continue;
  discoveredLibraryFileIds.add(entry.fileId);
  for (const subtitle of entry.subtitles || []) {
    if (subtitle && subtitle.id) discoveredLibraryFileIds.add(subtitle.id);
  }
}

function rememberLibraryFolder(folderId) {
  if (typeof folderId === 'string' && folderId) discoveredLibraryFolderIds.add(folderId);
}

function rememberLibraryFile(fileId) {
  if (typeof fileId === 'string' && fileId) discoveredLibraryFileIds.add(fileId);
}

function canAccessLibraryFile(req, fileId) {
  if (!isMultiUserMode()) return true;
  if (hasValidAdminToken(req)) return true;
  if (req?.account?.role === 'owner') return true;
 if (discoveredLibraryFileIds.has(fileId) || mediaInfoCache.has(fileId)) return true;
 // A catalog backfill verifies files through an authenticated Drive listing,
 // but it runs after startup. Consult the persisted verification flag so a
 // member can play a result immediately without restarting the server. The
 // restricted multiverse tree is still excluded and checked separately.
 const catalogEntry = catalogService.getEntry(fileId);
 return Boolean(catalogEntry && catalogEntry.accessVerified && !catalogEntry.restricted);
}

function canAccessLibraryFolder(req, folderId) {
  if (!isMultiUserMode()) return true;
  if (hasValidAdminToken(req)) return true;
  if (!req?.account) return false;
  if (req.account.role === 'owner') return true;
  return discoveredLibraryFolderIds.has(folderId);
}

// --------------------------------------------------------------------------
// Restricted "multiverse" collection
// --------------------------------------------------------------------------
// Only this Google account may discover or play anything in the Drive folder
// named "multiverse". The identity comes from the trusted server-side session
// (req.account in multi-user mode, the OAuth-bound shared session in legacy
// single-user mode) - never from a request body, query string, or client role.
const MULTIVERSE_FOLDER_NAME = 'multiverse';
// Existing folder ID, kept as a fast path. Name detection also protects the
// folder if Drive returns a different ID for the same collection.
const MULTIVERSE_FOLDER_ID = '1WnNXuHQnYoEQkzrhjFMNKUTwwnwdR31R';
const MULTIVERSE_ALLOWED_EMAILS = new Set([
  'sayanmistri@gmail.com',
  'sayan2003mistri@gmail.com'
]);
const MULTIVERSE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const MULTIVERSE_ACCESS_CACHE_TTL_MS = 5 * 60 * 1000;
const MULTIVERSE_ACCESS_CACHE_MAX = 5000;
const protectedMultiverseIds = new Set([MULTIVERSE_FOLDER_ID]);
const multiverseAccessCache = new Map();

// Discovery is global to the server (one shared library, one owner-managed
// catalog), so an owner browsing an arbitrary folder must not silently make
// that folder or its videos member-visible. Only listings inside the configured
// shared-library root contribute to the discovered-ID set and the catalog.
const SHARED_LIBRARY_SCOPE_CACHE_TTL_MS = 5 * 60 * 1000;
const SHARED_LIBRARY_SCOPE_CACHE_MAX = 5000;
const sharedLibraryScopeCache = new Map();

async function isWithinSharedLibraryRoot(folderId, credentials = null) {
  if (!isMultiUserMode()) return true;
  if (typeof folderId !== 'string' || !folderId || folderId === 'root') return true;
  const rootFolderId = getSharedLibraryFolderId();
  if (!rootFolderId) return false;
  if (folderId === rootFolderId) return true;

  const cached = sharedLibraryScopeCache.get(folderId);
  if (cached && cached.expiresAt > Date.now() && cached.rootId === rootFolderId) return cached.inside;

  const creds = credentials || await getDriveAccessCredentials();
  if (!creds.token && !creds.apiKey) return false;

  const visited = [];
  const seen = new Set();
  let currentId = folderId;
  let inside = false;
  let complete = false;

  while (currentId && !seen.has(currentId)) {
    if (currentId === rootFolderId) {
      inside = true;
      complete = true;
      break;
    }
    seen.add(currentId);
    visited.push(currentId);
    const meta = await fetchDriveAccessMetadata(currentId, creds);
    if (!meta) break;
    currentId = Array.isArray(meta.parents) && meta.parents.length ? meta.parents[0] : null;
  }
  if (!currentId) complete = true;

  if (complete) {
    const expiresAt = Date.now() + SHARED_LIBRARY_SCOPE_CACHE_TTL_MS;
    for (const id of visited) {
      sharedLibraryScopeCache.set(id, { inside, expiresAt, rootId: rootFolderId });
      while (sharedLibraryScopeCache.size > SHARED_LIBRARY_SCOPE_CACHE_MAX) {
        sharedLibraryScopeCache.delete(sharedLibraryScopeCache.keys().next().value);
      }
    }
  }
  return inside;
}

function normalizeAccountEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function getAuthenticatedEmail(req) {
  if (isMultiUserMode()) return normalizeAccountEmail(req?.account?.email);
  return normalizeAccountEmail(sharedSession?.userEmail);
}

function isMultiverseAllowed(req) {
  // The account role is authoritative: whenever the deployment designates an
  // owner (for example through a different OWNER_EMAIL), that owner keeps the
  // full library including the restricted collection.
  if (req?.account && req.account.role === 'owner') return true;
  if (hasValidAdminToken(req)) return true;
  return MULTIVERSE_ALLOWED_EMAILS.has(getAuthenticatedEmail(req));
}

function isMultiverseFolderName(name) {
  return normalizeAccountEmail(name) === MULTIVERSE_FOLDER_NAME;
}

function markMultiverseProtected(id) {
  if (typeof id === 'string' && id) {
    protectedMultiverseIds.add(id);
    multiverseAccessCache.set(id, { protected: true, expiresAt: Infinity });
  }
}

function sendMultiverseDenied(res) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(403).json({
    code: 'MULTIVERSE_ACCESS_DENIED',
    error: 'Access denied',
    message: 'This collection is restricted to an authorized account.'
  });
}

async function getDriveAccessCredentials() {
  if (isMultiUserMode()) return getSharedLibraryCredentials();
  let token = sharedSession.accessToken && !expiredTokens.has(sharedSession.accessToken)
    ? sharedSession.accessToken
    : null;
  if (!token && sharedSession.refreshToken) {
    try {
      token = await refreshAccessTokenWithGoogle();
    } catch {}
  }
  return { token, apiKey: sharedSession.apiKey || null };
}

async function fetchDriveAccessMetadata(fileId, { token, apiKey } = {}) {
  const params = {
    fields: 'id,name,mimeType,parents,trashed',
    supportsAllDrives: true
  };
  if (apiKey) params.key = apiKey;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    const response = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
      headers,
      params,
      timeout: 8000
    });
    return response.data || null;
  } catch (err) {
    if (err.response?.status === 401 && token && apiKey) {
      try {
        const retry = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
          params: { ...params, key: apiKey },
          timeout: 8000
        });
        return retry.data || null;
      } catch {}
    }
    return null;
  }
}

async function isMultiverseProtectedId(req, assetId, credentials = null) {
  if (typeof assetId !== 'string' || !assetId) return false;
  if (protectedMultiverseIds.has(assetId)) return true;

  const cached = multiverseAccessCache.get(assetId);
  if (cached && cached.expiresAt > Date.now()) return cached.protected;

  const creds = credentials || await getDriveAccessCredentials();
  if (!creds.token && !creds.apiKey) return false;

  const visited = new Set();
  let fetchFailed = false;
  const walk = async (id) => {
    if (!id || visited.has(id)) return false;
    visited.add(id);
    if (protectedMultiverseIds.has(id)) return true;

    const known = multiverseAccessCache.get(id);
    if (known && known.expiresAt > Date.now()) return known.protected;

    const meta = await fetchDriveAccessMetadata(id, creds);
    if (!meta) {
      fetchFailed = true;
      return false;
    }
    if (meta.mimeType === MULTIVERSE_FOLDER_MIME && isMultiverseFolderName(meta.name)) {
      markMultiverseProtected(id);
      return true;
    }

    for (const parentId of Array.isArray(meta.parents) ? meta.parents : []) {
      if (await walk(parentId)) return true;
    }
    return false;
  };

  const isProtected = await walk(assetId);
  if (!fetchFailed) {
    const expiresAt = Date.now() + MULTIVERSE_ACCESS_CACHE_TTL_MS;
    for (const id of visited) {
      multiverseAccessCache.set(id, { protected: isProtected || protectedMultiverseIds.has(id), expiresAt });
    }
    while (multiverseAccessCache.size > MULTIVERSE_ACCESS_CACHE_MAX) {
      multiverseAccessCache.delete(multiverseAccessCache.keys().next().value);
    }
  }
  return isProtected;
}

async function canAccessMultiverseAsset(req, res, assetId, credentials = null) {
  if (isMultiverseAllowed(req)) return true;
  if (!(await isMultiverseProtectedId(req, assetId, credentials))) return true;
  sendMultiverseDenied(res);
  return false;
}

// The discovered-ID guard is the existing library boundary. The one exception
// is a direct link to restricted content opened by the one allowed account;
// that account may open the folder or a video before the catalog listing has
// remembered its ID. The multiverse check still runs afterwards for everyone.
async function canAccessLibraryFileOrAllowedMultiverse(req, fileId, credentials = null) {
  if (canAccessLibraryFile(req, fileId)) return true;
  if (!isMultiUserMode()) return true;
  return isMultiverseAllowed(req) && await isMultiverseProtectedId(req, fileId, credentials);
}

async function canAccessLibraryFolderOrAllowedMultiverse(req, folderId, credentials = null) {
  if (canAccessLibraryFolder(req, folderId)) return true;
  if (!isMultiUserMode()) return true;
  return isMultiverseAllowed(req) && await isMultiverseProtectedId(req, folderId, credentials);
}

// The restricted collection is hidden everywhere except from the allowed
// host accounts, which see it alongside every other folder. There is no
// "Multiverse only" root view: hiding the rest of the library from the host
// account was never intended.
function filterMultiverseFolders(req, folders) {
  if (!Array.isArray(folders)) return [];
  for (const folder of folders) {
    if (folder && folder.id && isMultiverseFolderName(folder.name)) markMultiverseProtected(folder.id);
  }
  if (isMultiverseAllowed(req)) return folders;
  return folders.filter(folder => !(
    folder &&
    (protectedMultiverseIds.has(folder.id) || isMultiverseFolderName(folder.name))
  ));
}

async function refreshAccessTokenWithGoogle() {
  if (tokenRefreshPromise) return tokenRefreshPromise;

  const refreshToken = sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN;
  const { clientId, clientSecret } = getActiveGoogleOAuthClient();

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
      const { reason, status } = classifyRefreshFailure(err);
      logWarn(`Backend refresh_token exchange failed: ${reason}${status ? ` (HTTP ${status})` : ''}`);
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
  getActiveCloudflareUrl: () => {
    // When permanent public origin is configured, Cloudflare tunnel links are turned off
    if (PUBLIC_ORIGIN && isMultiUserMode()) return null;
    return activeCloudflareUrl || null;
  },
  getPublicOrigin: () => PUBLIC_ORIGIN,
  isOpenRegistration: () => isMultiUserMode() && !REQUIRE_INVITE,
  isMultiUser: () => isMultiUserMode(),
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
  return folderArtwork.generateEntertainmentSvg(title, extension);
}

function isTrustedDriveThumbnailUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    const isGoogleImageHost = hostname === 'drive.google.com' ||
      hostname === 'googleusercontent.com' || hostname.endsWith('.googleusercontent.com') ||
      hostname === 'googleapis.com' || hostname.endsWith('.googleapis.com');
    return url.protocol === 'https:' && (!url.port || url.port === '443') && isGoogleImageHost;
  } catch {
    return false;
  }
}

// Attach safe thumbnail metadata to a video record. The client uses the URL
// only when a verified 1920x1080 WebP exists; otherwise it keeps using the
// existing Drive proxy/placeholder path.
function attachThumbnailInfo(video) {
  if (!video || !video.id) return video;
  const info = thumbnailService.describe(video.id);
  if (info) video.aiThumbnail = info;
  return video;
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
  res.json({
    app: 'errorrTube',
    status: 'healthy',
    remoteAuthorization: 'cookie-v1',
    internalStreamProxy: 'process-token-v1',
    auth: {
      accountMode: isMultiUserMode() ? 'multi' : 'single',
      inviteOnly: isMultiUserMode() && REQUIRE_INVITE,
      ownerConfigured: Boolean(getOwnerAccountForLibrary()),
      libraryAvailable: getLibrarySourceStatus().available,
      libraryState: getLibrarySourceStatus().state
    },
    uptime: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    tunnel: {
      active: Boolean(activeCloudflareUrl)
    },
    transcode: {
      active: activeTranscodes,
      max: MAX_CONCURRENT_TRANSCODES,
      available: Math.max(0, MAX_CONCURRENT_TRANSCODES - activeTranscodes),
      canWarmup: canWarmupNow()
    }
  });
});

app.get('/api/transcode-capacity', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  res.json({
    activeTranscodes,
    maxConcurrentTranscodes: MAX_CONCURRENT_TRANSCODES,
    availableTranscodes: Math.max(0, MAX_CONCURRENT_TRANSCODES - activeTranscodes),
    canWarmup: canWarmupNow()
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
      hasSession: isMultiUserMode() ? getLibrarySourceStatus().available : Boolean(
        sharedSession.accessToken ||
        sharedSession.apiKey ||
        ((sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN) &&
          getActiveGoogleOAuthClient().clientSecret &&
          getActiveGoogleOAuthClient().clientId)
      ),
      targetFolderId: isMultiUserMode() ? getSharedLibraryFolderId() : sharedSession.targetFolderId,
      sessionUser: isMultiUserMode() ? (req.account?.email || null) : (sharedSession.userEmail || null),
      accountMode: isMultiUserMode() ? 'multi' : 'single',
      requireInvite: isMultiUserMode() ? REQUIRE_INVITE : false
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

// Helper to ensure only properly signed release APKs are offered for download or updates.
// Rejects debug APKs (by filename and by certificate inspection) and unsigned release builds.
function isReleaseApk(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  const basename = path.basename(filePath).toLowerCase();
  if (basename.includes('debug') || basename.includes('unsigned')) {
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return false;

    // Reject debug certificates by checking for Android debug certificate markers in the APK
    const readSize = Math.min(stat.size, 4 * 1024 * 1024);
    const fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.alloc(readSize);
    fs.readSync(fd, buffer, 0, readSize, 0);
    fs.closeSync(fd);

    if (buffer.includes('Android Debug') || buffer.includes('CN=Android Debug')) {
      console.warn(`[APK Selection] Rejected debug-signed artifact: ${filePath}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[APK Selection] Error inspecting artifact ${filePath}:`, err.message);
    return false;
  }
}

// Public Android APK Download & Status Endpoints
function findApkFile() {
  const candidatePaths = [
    path.join(__dirname, '../client/public/errorrtube.apk'),
    path.join(__dirname, '../client/dist/errorrtube.apk'),
    path.join(__dirname, '../android-app/app/build/outputs/apk/release/app-release.apk')
  ];
  for (const p of candidatePaths) {
    if (isReleaseApk(p)) {
      return p;
    }
  }
  return null;
}

app.get(['/api/download-apk', '/download/apk', '/download/errorrtube.apk', '/errorrtube.apk'], (req, res, next) => {
  const apkPath = findApkFile();
  if (apkPath) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    return res.download(apkPath, 'errorrTube.apk', (err) => {
      if (err && !res.headersSent) {
        console.error('[APK Download] Failed to transmit APK:', err.message);
        res.status(500).json({ error: 'Failed to download APK file' });
      }
    });
  }
  next();
});

app.get('/api/apk/status', (req, res) => {
  const apkPath = findApkFile();
  if (apkPath) {
    try {
      const stat = fs.statSync(apkPath);
      return res.json({
        available: true,
        filename: 'errorrTube.apk',
        size: stat.size,
        updatedAt: stat.mtime
      });
    } catch {
      return res.json({ available: false });
    }
  }
  res.json({ available: false });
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
  if (isMultiUserMode()) {
    return res.status(410).json({
      code: 'PAIRING_DISABLED',
      error: 'Browser pairing is not used in multi-user mode',
      message: 'Sign in directly with your invited Google account. Open your errorrTube invitation link.'
    });
  }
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

  const expiresAt = null; // Permanent session (no expiry)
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
  res.cookie('errorrtube_device', deviceToken, sessionCookieOptions(req));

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
  const configured = (process.env.GOOGLE_REDIRECT_URI || '').trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol !== 'https:' && isProduction()) return null;
      if (parsed.pathname !== '/api/auth/google/callback') return null;
      return parsed.toString();
    } catch {
      return null;
    }
  }

  // Production uses the canonical public origin. Never derive the trusted OAuth
  // callback from an untrusted Host header.
  if (PUBLIC_ORIGIN) {
    return `${PUBLIC_ORIGIN}/api/auth/google/callback`;
  }
  if (isProduction()) return null;

  const rawHost = String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${PORT}`).split(',')[0].trim();
  const host = rawHost.startsWith('127.0.0.1') ? rawHost.replace('127.0.0.1', 'localhost') : rawHost;
  const hostDomain = host.split(':')[0].toLowerCase();

  if (!['localhost', '127.0.0.1', '::1'].includes(hostDomain)) {
    // Development tunnels must be explicitly configured with GOOGLE_REDIRECT_URI
    // rather than trusting their changing Host header.
    return null;
  }
  return `http://${host}/api/auth/google/callback`;
}

// 2.5. OAuth 2.0 Backend Authorization Code Flow
function hasDriveReadScope(scopeValue) {
  if (typeof scopeValue !== 'string' || !scopeValue.trim()) return true;
  const scopes = scopeValue.trim().split(/\s+/);
  return scopes.some((s) =>
    s === 'https://www.googleapis.com/auth/drive.readonly' ||
    s === 'https://www.googleapis.com/auth/drive'
  );
}

function classifyOAuthTokenExchangeError(err) {
  const status = err?.response?.status || null;
  const rawError = err?.response?.data?.error;
  const googleError = typeof rawError === 'string'
    ? rawError
    : (rawError && typeof rawError === 'object' ? String(rawError.status || rawError.code || '') : '');
  const normalized = googleError.toLowerCase();
  const description = String(
    err?.response?.data?.error_description ||
    (rawError && typeof rawError === 'object' ? rawError.message : '') ||
    ''
  ).toLowerCase();

  if (
    normalized === 'invalid_client' ||
    normalized === 'unauthorized_client' ||
    normalized === 'deleted_client' ||
    normalized === 'disabled_client' ||
    description.includes('oauth client was not found') ||
    description.includes('oauth client was deleted')
  ) {
    return {
      code: 'OAUTH_CLIENT_CONFIGURATION_ERROR',
      message: 'Google rejected the server’s OAuth client configuration. Ask the owner to verify GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.'
    };
  }
  if (normalized === 'redirect_uri_mismatch' || description.includes('redirect_uri_mismatch')) {
    return {
      code: 'OAUTH_REDIRECT_URI_MISMATCH',
      message: 'Google rejected the OAuth redirect URL. Verify the authorized redirect URI matches this site.'
    };
  }
  if (normalized === 'invalid_grant') {
    return {
      code: 'OAUTH_CODE_EXPIRED',
      message: 'The Google sign-in authorization expired or was already used. Please try signing in again.'
    };
  }
  if (!err?.response || status === 429 || status >= 500) {
    return {
      code: 'OAUTH_UPSTREAM_UNAVAILABLE',
      message: 'Google’s sign-in service could not be reached right now. Please try again shortly.'
    };
  }
  return {
    code: 'TOKEN_EXCHANGE_FAILED',
    message: 'Google sign-in failed during token exchange. Please try again.'
  };
}

app.get('/api/auth/config', (req, res) => {
  const owner = getOwnerAccountForLibrary();
  const library = getLibrarySourceStatus();
  const { clientId, clientSecret } = getActiveGoogleOAuthClient();
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    app: 'errorrTube',
    accountMode: isMultiUserMode() ? 'multi' : 'single',
    inviteOnly: isMultiUserMode() && REQUIRE_INVITE,
    requiresInvite: isMultiUserMode() && REQUIRE_INVITE,
    ownerSetupRequired: isMultiUserMode() && !owner,
    hasOwner: Boolean(owner),
    libraryAvailable: library.available,
    librarySource: library.kind,
    libraryState: library.state,
    libraryHasStoredToken: Boolean(library.hasStoredToken),
    libraryAction: library.action,
    libraryMessage: library.memberMessage,
    googleClientId: clientId,
    googleOAuthConfigured: Boolean(clientId && clientSecret),
    oauthRedirectConfigured: Boolean(getGoogleRedirectUri(req)),
    publicOrigin: PUBLIC_ORIGIN || null
  });
});

app.get('/api/auth/google', authStartLimiter, (req, res, next) => {
  if (!isMultiUserMode()) {
    return requireHostAdmin(req, res, next);
  }
  next();
}, (req, res) => {
  const { clientId, clientSecret } = getActiveGoogleOAuthClient();
  const isJson = req.query.format === 'json';
  const clientType = req.query.client === 'android' ? 'android' : 'web';
  const appNonce = typeof req.query.app_nonce === 'string' ? req.query.app_nonce.trim().slice(0, 128) : '';
  // Echo a well-formed nonce on early native-client failures so the app can
  // bind the error callback to the sign-in attempt that it started.
  const nonceQuery = /^[A-Za-z0-9_-]{16,128}$/.test(appNonce)
    ? `&app_nonce=${encodeURIComponent(appNonce)}`
    : '';

  const fail = (status, code, message) => {
    if (isJson) return res.status(status).json({ code, error: message });
    if (clientType === 'android') {
      return res.redirect(`errorrtube://auth/callback?error=${encodeURIComponent(message)}${nonceQuery}`);
    }
    return res.redirect(`/?auth=error&message=${encodeURIComponent(message)}`);
  };

  if (!clientId) {
    return fail(500, 'GOOGLE_CLIENT_ID_MISSING', 'Google sign-in is not configured on this server.');
  }
  if (!clientSecret) {
    return fail(503, 'GOOGLE_CLIENT_SECRET_MISSING', 'Google sign-in is not configured on this server.');
  }

  const redirectUri = getGoogleRedirectUri(req);
  if (!redirectUri) {
    return fail(400, 'OAUTH_REDIRECT_URI_REQUIRED',
      'Google sign-in is not configured for this address. Open https://errorrtube.in or ask the owner to configure the canonical OAuth callback.');
  }

  const ownerExists = Boolean(getOwnerAccountForLibrary());
  const inviteCode = typeof req.query.invite === 'string' ? req.query.invite.trim().slice(0, 256) : '';
  const purpose = req.query.purpose === 'library' ? 'library' : 'login';

  if (clientType === 'android' && !/^[A-Za-z0-9_-]{16,128}$/.test(appNonce)) {
    return fail(400, 'APP_NONCE_REQUIRED',
      'The client app must include a login nonce so the sign-in result can be bound to this login attempt. Update the app and try again.');
  }

  // Only the owner may reconnect the shared library source. A member must never
  // be able to trigger a new owner Drive grant, even when using a local/LAN
  // browser. Before the first owner exists, the one-time owner bootstrap may
  // request the Drive scope. This query only changes the requested Google scope;
  // it can never grant a role.
  if (purpose === 'library') {
    const authorized = !ownerExists || req.account?.role === 'owner';
    if (!authorized) {
      return fail(403, 'OWNER_REQUIRED', 'Only the owner can reconnect the shared library source.');
    }
  }

  // The Drive/offline grant is requested only for the owner's library connect
  // flow (including the first-owner bootstrap). A later ordinary owner login
  // uses identity scopes only and must not replace the stored library grant.
  const libraryGrant = purpose === 'library' || !ownerExists;

  // Fail fast on obviously unusable invitations. Email restrictions are
  // validated after Google returns the verified identity.
  if (ownerExists && inviteCode && REQUIRE_INVITE) {
    const inviteCheck = accountManager.validateInvite(inviteCode);
    if (!inviteCheck.valid && inviteCheck.reason !== 'email_required') {
      return fail(403, `INVITE_${String(inviteCheck.reason).toUpperCase()}`, accountManager._inviteMessage(inviteCheck.reason));
    }
  }

  const needsDriveScope = libraryGrant;
  const scopes = needsDriveScope
    ? ['https://www.googleapis.com/auth/drive.readonly', 'openid', 'email', 'profile'].join(' ')
    : 'openid email profile';

  const state = crypto.randomBytes(32).toString('hex');
  const pkce = cryptoUtils.generatePkcePair();

  oauthStates.set(state, {
    createdAt: Date.now(),
    redirectUri,
    clientType,
    inviteCode: inviteCode || null,
    appNonce,
    purpose,
    libraryGrant,
    codeVerifier: pkce.codeVerifier
  });

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.append('client_id', clientId);
  authUrl.searchParams.append('redirect_uri', redirectUri);
  authUrl.searchParams.append('response_type', 'code');
  authUrl.searchParams.append('scope', scopes);
  if (needsDriveScope) {
    authUrl.searchParams.append('access_type', 'offline');
    authUrl.searchParams.append('prompt', 'consent');
    if (purpose === 'library' && req.account?.email) {
      authUrl.searchParams.append('login_hint', req.account.email);
    }
  } else {
    authUrl.searchParams.append('prompt', 'select_account');
  }
  authUrl.searchParams.append('state', state);
  authUrl.searchParams.append('include_granted_scopes', 'true');
  authUrl.searchParams.append('code_challenge', pkce.codeChallenge || pkce.challenge);
  authUrl.searchParams.append('code_challenge_method', pkce.codeChallengeMethod || 'S256');

  if (isJson) {
    return res.json({ url: authUrl.toString(), state, clientType, purpose });
  }
  res.redirect(authUrl.toString());
});

app.get('/api/auth/google/callback', authCallbackLimiter, async (req, res) => {
  const { code, state, error: authError, error_description } = req.query;

  const hasState = Boolean(state && oauthStates.has(state));
  const oauthState = hasState ? oauthStates.get(state) : null;
  const isAndroidFlow = oauthState?.clientType === 'android';

  const redirectAuthError = (message, code = 'OAUTH_ERROR') => {
    const errParam = encodeURIComponent(message || 'Google sign-in failed');
    const codeParam = encodeURIComponent(code);
    const nonceQuery = oauthState?.appNonce ? `&app_nonce=${encodeURIComponent(oauthState.appNonce)}` : '';
    const purposeQuery = oauthState?.purpose === 'library' ? '&purpose=library' : '';
    if (isAndroidFlow) {
      return res.redirect(`errorrtube://auth/callback?error=${errParam}&code=${codeParam}${nonceQuery}`);
    }
    return res.status(302).redirect(`/?auth=error&code=${codeParam}${purposeQuery}&message=${errParam}`);
  };

  // Google cancellation and consent errors include the original state. Route
  // Android users back to the app instead of stranding them in the browser.
  if (authError) {
    if (hasState) oauthStates.delete(state);
    console.warn(`[OAuth 2.0] Authorization denied: ${authError} - ${error_description || ''}`);
    const isCancelled = authError === 'access_denied';
    const message = isCancelled
      ? 'Sign-in was cancelled'
      : (error_description || authError);
    return redirectAuthError(message, isCancelled ? 'OAUTH_CANCELLED' : 'OAUTH_ERROR');
  }

  if (!hasState) {
    console.warn('[OAuth 2.0] CSRF State validation failed: missing or unrecognized state.');
    const accept = String(req.headers.accept || '').toLowerCase();
    if (accept.includes('application/json') && !accept.includes('text/html')) {
      return res.status(400).json({ code: 'OAUTH_STATE_INVALID', error: 'CSRF validation failed: invalid state parameter' });
    }
    return redirectAuthError('Sign-in state expired or was invalid. Please try signing in again.', 'OAUTH_STATE_INVALID');
  }

  oauthStates.delete(state);
  const stateAge = Date.now() - oauthState.createdAt;
  const callbackUri = getGoogleRedirectUri(req);
  if (!callbackUri || callbackUri !== oauthState.redirectUri) {
    return redirectAuthError('OAuth redirect URI changed during authorization. Start sign-in again from the registered host.');
  }
  if (stateAge > 10 * 60 * 1000) {
    return redirectAuthError('OAuth state has expired. Please initiate login again.', 'OAUTH_STATE_INVALID');
  }

  if (!code) {
    return redirectAuthError('Missing authorization code in callback');
  }

  const { clientId, clientSecret } = getActiveGoogleOAuthClient();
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

    // Retrieve and verify the Google identity. Only Google's stable subject and
    // verified email are used; no client-supplied identity is trusted.
    let userSub = '';
    let userEmail = '';
    let userName = '';
    let userPicture = '';
    let emailVerified = false;
    try {
      const userinfoUrl = process.env.GOOGLE_USERINFO_URL || 'https://www.googleapis.com/oauth2/v3/userinfo';
      const userRes = await axios.get(userinfoUrl, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
        timeout: 10000
      });
      userSub = String(userRes.data?.sub || '').trim();
      userEmail = String(userRes.data?.email || '').trim().toLowerCase();
      userName = userRes.data?.name || userEmail.split('@')[0];
      userPicture = userRes.data?.picture || '';
      emailVerified = userRes.data?.email_verified === true || userRes.data?.email_verified === 'true';
    } catch (userErr) {
      logWarn('[OAuth 2.0] Could not fetch userinfo profile:', userErr.message);
    }

    if (!userSub || !userEmail) {
      return redirectAuthError('Google did not return a usable account identity. Please try again.', 'GOOGLE_IDENTITY_MISSING');
    }
    if (!emailVerified) {
      return redirectAuthError('Google has not verified this email address. Verify it in your Google Account and try again.', 'GOOGLE_EMAIL_UNVERIFIED');
    }

    // MULTI-ACCOUNT MODE HANDLER
    if (isMultiUserMode()) {
      // Only the owner's library connect flow (including first-owner bootstrap)
      // may store or replace the shared Drive refresh token. A later ordinary
      // owner login, or a member login, must preserve the existing credential.
      const libraryGrant = Boolean(oauthState.libraryGrant);
      const grantedDriveScope = hasDriveReadScope(tokenData.scope);

      if (oauthState.purpose === 'library' && !grantedDriveScope) {
        logWarn('[OAuth 2.0] Owner library reconnect did not grant Google Drive scope.');
        return redirectAuthError(
          'Google Drive read-only access was not granted. Approve the Google Drive permission when reconnecting.',
          'DRIVE_PERMISSION_REQUIRED'
        );
      }

      const existingOwner = getOwnerAccountForLibrary();
      if (oauthState.purpose === 'library' && existingOwner) {
        const matchesOwner = Boolean(
          (existingOwner.googleSub && existingOwner.googleSub === userSub) ||
          (existingOwner.email && normalizeAccountEmail(existingOwner.email) === userEmail)
        );
        if (!matchesOwner) {
          logWarn(`[OAuth 2.0] Library reconnect attempted with non-owner Google account (${userEmail}).`);
          return redirectAuthError(
            'Sign in with the configured library owner Google account to reconnect Google Drive.',
            'OWNER_ACCOUNT_MISMATCH'
          );
        }
      }

      const refreshTokenForAccount = (libraryGrant && grantedDriveScope) ? (tokenData.refresh_token || null) : null;
      let account;
      try {
        const registration = accountManager.registerAccount({
          googleSub: userSub,
          email: userEmail,
          name: userName,
          picture: userPicture,
          refreshToken: refreshTokenForAccount,
          inviteCode: oauthState.inviteCode || null,
          requireInvite: REQUIRE_INVITE,
          ownerEmail: OWNER_EMAIL || null,
          ownerBootstrapCode: OWNER_BOOTSTRAP_CODE || null,
          allowOpenOwnerBootstrap: ALLOW_OPEN_OWNER_BOOTSTRAP,
          hasLibrarySource: getLibrarySourceStatus().available
        });
        account = registration.account;
        if (registration.created) {
          logInfo(`[OAuth 2.0] New ${registration.role} account created (${account.email})`);
        }
      } catch (regErr) {
        const message = regErr.message || 'Account registration failed';
        logWarn(`[OAuth 2.0] Registration rejected: ${regErr.code || 'ERROR'}`);
        return redirectAuthError(message, regErr.code || 'REGISTRATION_FAILED');
      }

      if (!account) {
        return redirectAuthError('Account could not be loaded after sign-in.', 'ACCOUNT_LOAD_FAILED');
      }
      if (account.status === 'disabled') {
        return redirectAuthError('This account has been disabled by an administrator.', 'ACCOUNT_DISABLED');
      }

      // Defense in depth: a non-owner must never keep a Drive grant from a
      // library-purpose OAuth state, even if roles changed while the state was
      // in flight. Only the owner account stores the shared library token.
      if (account.role !== 'owner' && refreshTokenForAccount) {
        try {
          accountManager.updateAccount(account.id, { refreshToken: null });
        } catch (tokenErr) {
          logWarn('[OAuth 2.0] Could not clear non-owner library token:', tokenErr.message);
        }
      }

      // A new owner library grant was stored by registerAccount inside its
      // lock. Clear any previous invalid_grant state so the refreshed token is
      // used immediately. A normal login with no new grant changes nothing.
      if (account.role === 'owner' && libraryGrant && grantedDriveScope && tokenData.refresh_token) {
        libraryConnection.recordCredentialUpdated();
      }

      // Only cache an owner access token that was obtained with the Drive
      // library scope. A normal owner login requests identity scopes only;
      // caching that token here used to poison the library cache and made Drive
      // requests fail until it expired. Clearing the cache on a normal login
      // forces the next library request to renew a Drive-scoped token from the
      // preserved refresh token.
      if (account.role === 'owner' && libraryGrant && grantedDriveScope && tokenData.access_token) {
        authMiddleware.setCachedAccessToken(account.id, tokenData.access_token, (tokenData.expires_in || 3600) * 1000);
      } else if (account.role === 'owner') {
        authMiddleware.clearCachedAccessToken(account.id);
      }

      const userAgent = req.headers['user-agent'] || 'Browser';
      const clientIp = getClientIp(req);
      const deviceType = oauthState.clientType === 'android' ? 'android' : 'web';
      const deviceName = deviceType === 'android' ? 'Android App' : userAgent;
      const sessionRecord = accountManager.createDeviceSession({
        accountId: account.id,
        deviceName,
        userAgent,
        ipAddress: clientIp,
        deviceType
      });

      if (oauthState.clientType === 'android') {
        const handoff = accountManager.createHandoff({
          accountId: account.id,
          sessionToken: sessionRecord.rawToken,
          appNonce: oauthState.appNonce || null,
          clientType: oauthState.clientType
        });
        logInfo(`[OAuth 2.0] android handoff created for ${account.email}`);
        const nonceQuery = oauthState.appNonce ? `&app_nonce=${encodeURIComponent(oauthState.appNonce)}` : '';
        const callbackUrl = `errorrtube://auth/callback?handoff=${encodeURIComponent(handoff.handoffCode)}${nonceQuery}`;
        return res.redirect(callbackUrl);
      }

      setSessionCookie(req, res, sessionRecord.rawToken);
      if (oauthState.purpose === 'library' && account.role === 'owner' && !tokenData.refresh_token) {
        const verifiedToken = await getLibraryAccessToken();
        if (!verifiedToken) {
          return redirectAuthError(
            'Google did not return an offline Drive refresh token. Revoke prior app access in your Google Account permissions or try Reconnect owner Google Drive again.',
            'DRIVE_REFRESH_TOKEN_MISSING'
          );
        }
      }
      logInfo(`[OAuth 2.0] Multi-account sign-in success: ${account.email}`);
      return res.redirect(oauthState.purpose === 'library' ? '/?auth=success&purpose=library' : '/?auth=success');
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
    const classified = classifyOAuthTokenExchangeError(exchangeErr);
    logWarn(`[OAuth 2.0] Token exchange failed: code=${classified.code} status=${exchangeErr?.response?.status || 'NETWORK_ERR'}`);
    return redirectAuthError(classified.message, classified.code);
  }
});

// Single-use handoff exchange endpoint for Android Custom Tabs / system browser return
app.post('/api/auth/handoff/exchange', handoffLimiter, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { handoffCode, appNonce } = req.body || {};
  if (!handoffCode || typeof handoffCode !== 'string' || handoffCode.length > 256) {
    return res.status(400).json({ code: 'HANDOFF_REQUIRED', error: 'Missing handoffCode' });
  }

  const handoff = accountManager.consumeHandoff(handoffCode, typeof appNonce === 'string' ? appNonce : null);
  if (!handoff) {
    return res.status(400).json({ code: 'HANDOFF_INVALID', error: 'Invalid, expired, or already-used sign-in handoff' });
  }

  const account = accountManager.getAccountById(handoff.accountId);
  if (!account || account.status !== 'active') {
    return res.status(403).json({ code: 'ACCOUNT_DISABLED', error: 'Account disabled or not found' });
  }

  setSessionCookie(req, res, handoff.sessionToken);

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
app.post('/api/auth/logout', sessionActionLimiter, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (isMultiUserMode()) {
    const cookies = authMiddleware.parseCookies(req.headers?.cookie);
    const sessionToken = cookies['errorrtube_session'] || cookies['errorrtube_device'];
    if (sessionToken) {
      // Only the current session is revoked. Other browsers and app logins stay signed in.
      accountManager.revokeSession(sessionToken);
    }
    clearSessionCookie(req, res);
    return res.json({ success: true, message: 'Logged out of this device' });
  }

  const devToken = getDeviceTokenFromRequest(req);
  if (devToken) {
    delete persistentDeviceSessions[hashDeviceToken(devToken)];
    saveDeviceSessionsNow();
  }
  res.clearCookie('errorrtube_device', { path: '/', sameSite: 'lax', httpOnly: true, secure: isHttpsRequest(req) });
  res.json({ success: true, message: 'Logged out successfully' });
});

// Device-session rows are administrator evidence: names, browser/OS types,
// addresses, identifiers, and timestamps reveal who signs in from where. Only
// the owner/admin receives them (see also
// GET /api/admin/accounts/:accountId/sessions).
function serializeDeviceSession(session, currentSessionId) {
  return {
    id: session.sessionId,
    sessionId: session.sessionId,
    deviceId: session.deviceId,
    deviceName: session.deviceName,
    deviceType: session.clientType,
    userAgent: session.deviceName,
    ip: session.ip,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    lastSeenAt: session.lastUsedAt,
    expiresAt: session.expiresAt,
    isCurrent: Boolean(currentSessionId && currentSessionId === session.sessionId)
  };
}

// Device sessions for the signed-in account. A member only learns that this
// device is signed in and how many other sessions exist: no device name, type,
// user agent, IP address, session identifier, or timestamp is ever serialized
// into a member response. The owner/admin keeps the detailed rows.
app.get('/api/auth/devices', authMiddleware.requireAuth, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isMultiUserMode() || !req.accountId) {
    return res.json({ success: true, devices: [] });
  }

  const currentSessionId = req.session?.sessionId;
  const sessions = accountManager.listSessionsForAccount(req.accountId);

  if (req.account?.role !== 'owner') {
    const otherSessionCount = sessions.filter(
      (session) => !(currentSessionId && session.sessionId === currentSessionId)
    ).length;
    return res.json({
      success: true,
      selfService: {
        currentDeviceSignedIn: Boolean(currentSessionId),
        otherSessionCount
      }
    });
  }

  return res.json({
    success: true,
    devices: sessions.map((session) => serializeDeviceSession(session, currentSessionId))
  });
});

// Administrator-only: revoking a connected device ends another login, so it is
// never available to a member. Members sign out the device they are using via
// POST /api/auth/logout instead.
app.post('/api/auth/devices/revoke', sessionActionLimiter, authMiddleware.requireAuth, requireSessionAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { sessionId, deviceId } = req.body || {};
  if (!sessionId && !deviceId) {
    return res.status(400).json({ code: 'SESSION_ID_REQUIRED', error: 'sessionId or deviceId required' });
  }
  if (sessionId && typeof sessionId !== 'string') {
    return res.status(400).json({ code: 'INVALID_SESSION_ID', error: 'sessionId must be a string' });
  }
  if (deviceId && typeof deviceId !== 'string') {
    return res.status(400).json({ code: 'INVALID_DEVICE_ID', error: 'deviceId must be a string' });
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
      clearSessionCookie(req, res);
    }
    return res.json({ success: true, revoked, signedOutCurrentDevice: revokingCurrent });
  }
  res.json({ success: false });
});

// Revoke every other session while keeping the current browser/app signed in.
app.post('/api/auth/devices/revoke-others', sessionActionLimiter, authMiddleware.requireAuth, requireSessionAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isMultiUserMode() || !req.accountId) {
    return res.status(404).json({ code: 'NOT_MULTI_USER', error: 'Session management is available in multi-user mode.' });
  }
  const cookies = authMiddleware.parseCookies(req.headers?.cookie);
  const currentRawToken = cookies['errorrtube_session'] || cookies['errorrtube_device'] || null;
  const revokedCount = accountManager.revokeAllSessionsForAccount(req.accountId, currentRawToken);
  return res.json({ success: true, revokedCount, currentSessionKept: true });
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
  res.setHeader('Cache-Control', 'no-store');
  const { accountId, status } = req.body || {};
  if (typeof accountId !== 'string' || !accountId.trim() || !['active', 'disabled'].includes(status)) {
    return res.status(400).json({ code: 'INVALID_ACCOUNT_REQUEST', error: 'Invalid accountId or status' });
  }
  const acc = accountManager.getAccountById(accountId.trim());
  if (!acc) return res.status(404).json({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
  if (acc.role === 'owner' && status === 'disabled') {
    return res.status(400).json({ code: 'OWNER_ACCOUNT_PROTECTED', error: 'Cannot disable the owner account' });
  }
  accountManager.setAccountStatus(acc.id, status);
  if (status === 'disabled') {
    // Disabling an account must also drop every live session it holds.
    accountManager.revokeAllSessionsForAccount(acc.id);
  }
  res.json({ success: true, accountId: acc.id, status });
});

app.post('/api/admin/accounts/revoke-sessions', authMiddleware.requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { accountId } = req.body || {};
  if (typeof accountId !== 'string' || !accountId.trim()) {
    return res.status(400).json({ code: 'INVALID_ACCOUNT_ID', error: 'accountId required' });
  }
  const acc = accountManager.getAccountById(accountId.trim());
  if (!acc) return res.status(404).json({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });
  const count = accountManager.revokeAllSessionsForAccount(acc.id);
  res.json({ success: true, accountId: acc.id, revokedCount: count });
});

// Administrator-only: the detailed device/session view for a managed account.
// Members never reach this route (requireAdmin), even with their own account id,
// so one member can never read another member's device details.
app.get('/api/admin/accounts/:accountId/sessions', authMiddleware.requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!isMultiUserMode()) {
    return res.status(404).json({ code: 'NOT_MULTI_USER', error: 'Session management is available in multi-user mode.' });
  }
  const requestedId = typeof req.params.accountId === 'string' ? req.params.accountId.trim() : '';
  if (!requestedId || requestedId.length > 200) {
    return res.status(400).json({ code: 'INVALID_ACCOUNT_ID', error: 'accountId required' });
  }
  const account = accountManager.getAccountById(requestedId);
  if (!account) return res.status(404).json({ code: 'ACCOUNT_NOT_FOUND', error: 'Account not found' });

  const currentSessionId = req.session?.sessionId;
  const sessions = accountManager.listSessionsForAccount(account.id)
    .map((session) => serializeDeviceSession(session, currentSessionId));
  return res.json({
    success: true,
    account: {
      id: account.id,
      email: account.email,
      name: account.name,
      role: account.role,
      status: account.status,
      sessionCount: sessions.length
    },
    sessions
  });
});

function getInviteBaseUrl(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  if (activeCloudflareUrl) {
    try { return new URL(activeCloudflareUrl).origin; } catch {}
  }
  if (isDirectLocalRequest(req)) return `http://localhost:${PORT}`;
  const forwardedProto = String(req.headers['x-forwarded-proto'] || (req.secure ? 'https' : 'http')).split(',')[0].trim().toLowerCase();
  const forwardedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (forwardedHost) return `${forwardedProto}://${forwardedHost}`;
  return '';
}

function withInviteShareUrl(req, invite) {
  const base = getInviteBaseUrl(req);
  const now = Date.now();
  const isExpired = Boolean(invite.expiresAt && invite.expiresAt <= now);
  const isExhausted = (Number(invite.usesCount) || 0) >= (Number(invite.maxUses) || 1);
  const status = invite.revoked ? 'revoked' : isExpired ? 'expired' : isExhausted ? 'used' : 'active';
  return {
    ...invite,
    isExpired,
    isExhausted,
    isRevoked: Boolean(invite.revoked),
    status,
    shareUrl: base ? `${base}/?invite=${encodeURIComponent(invite.code)}` : null
  };
}

app.get('/api/admin/invites', authMiddleware.requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const invites = accountManager.listInvites().map((invite) => withInviteShareUrl(req, invite));
  res.json({ success: true, invites, inviteOnly: REQUIRE_INVITE });
});

// AI thumbnail administration. These routes are host/owner-only and expose no
// provider credentials, prompts, or filesystem paths.
app.get('/api/admin/thumbnails/status', requireHostAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, ...thumbnailService.getStatus() });
});

app.post('/api/admin/thumbnails/backfill', requireHostAdmin, (req, res) => {
  const force = req.body?.force === true;
  const requestedLimit = parseInt(req.body?.limit, 10);
  const limit = Number.isFinite(requestedLimit) ? Math.min(10000, Math.max(0, requestedLimit)) : 0;
  const ids = Array.isArray(req.body?.ids)
    ? req.body.ids.filter((id) => typeof id === 'string').slice(0, 500)
    : null;
  const result = thumbnailService.backfill({ force, limit, ids });
  res.status(202).json({ success: true, ...result });
});

// Safe upload/ingest hook: after an uploader has created a video in Drive, it
// can report the stable Drive ID and metadata here so thumbnail generation
// starts immediately instead of waiting for the next library listing.
app.post('/api/admin/thumbnails/enqueue', requireHostAdmin, (req, res) => {
  const video = req.body?.video || req.body;
  const videoId = typeof video?.id === 'string' ? video.id : '';
  if (!videoId || !/^[A-Za-z0-9_-]{1,256}$/.test(videoId)) {
    return res.status(400).json({ code: 'INVALID_VIDEO_ID', error: 'A valid stable video id is required' });
  }
  const result = thumbnailService.enqueue({
    id: videoId,
    name: typeof video?.name === 'string' ? video.name : '',
    description: typeof video?.description === 'string' ? video.description : '',
    category: typeof video?.category === 'string' ? video.category : ''
  }, { force: req.body?.force === true, reason: 'upload-hook' });
  res.status(result.queued ? 202 : 200).json({ success: result.queued, ...result });
});

app.post('/api/admin/invites', adminWriteLimiter, authMiddleware.requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const allowedEmail = typeof body.allowedEmail === 'string' ? body.allowedEmail.trim() : '';
  const note = typeof body.note === 'string' ? body.note.trim() : '';

  let expiresAt = null;
  if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
    expiresAt = Number(body.expiresAt);
  } else if (body.expiresInHours !== undefined && body.expiresInHours !== '') {
    const hours = Number(body.expiresInHours);
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90) {
      return res.status(400).json({ code: 'INVALID_EXPIRY', error: 'expiresInHours must be between 0 and 2160.' });
    }
    expiresAt = Date.now() + hours * 60 * 60 * 1000;
  } else if (body.ttlMs !== undefined && body.ttlMs !== '') {
    const ttlMs = Number(body.ttlMs);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      return res.status(400).json({ code: 'INVALID_EXPIRY', error: 'ttlMs must be a positive number.' });
    }
    expiresAt = Date.now() + ttlMs;
  }

  const maxUses = body.maxUses === undefined || body.maxUses === '' ? 1 : Number(body.maxUses);
  if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 10000) {
    return res.status(400).json({ code: 'INVALID_MAX_USES', error: 'maxUses must be between 1 and 10000.' });
  }

  if (allowedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(allowedEmail)) {
    return res.status(400).json({ code: 'INVALID_INVITE_EMAIL', error: 'allowedEmail must be a valid email address.' });
  }

  try {
    const invite = accountManager.createInvite({
      createdBy: req.userEmail || req.account?.email || 'owner',
      allowedEmail: allowedEmail || null,
      expiresAt,
      maxUses: Math.floor(maxUses),
      note
    });
    res.json({ success: true, invite: withInviteShareUrl(req, invite) });
  } catch (err) {
    res.status(err.status || 400).json({ code: err.code || 'INVITE_CREATE_FAILED', error: err.message || 'Failed to create invitation' });
  }
});

app.delete('/api/admin/invites/:code', adminWriteLimiter, authMiddleware.requireAdmin, (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const code = String(req.params.code || '');
  if (!/^inv_[a-f0-9]{24,128}$/i.test(code)) {
    return res.status(400).json({ code: 'INVALID_INVITE_CODE', error: 'Invalid invitation code.' });
  }
  const revoked = accountManager.revokeInvite(code);
  if (!revoked) return res.status(404).json({ code: 'INVITE_NOT_FOUND', error: 'Invitation not found.' });
  res.json({ success: true, revoked: true });
});

app.post('/api/auth/refresh', (req, res, next) => {
  if (!requireDeviceOrLocal(req, res)) return;
  next();
}, async (req, res) => {
  if (isMultiUserMode()) {
    const token = await getLibraryAccessToken();
    if (token) {
      return res.json({
        success: true,
        message: 'Shared library access token is ready',
        userEmail: req.userEmail || ''
      });
    }
    const guidance = getLibraryGuidance(req);
    return res.status(503).json({
      code: 'LIBRARY_SOURCE_UNAVAILABLE',
      error: 'The owner library source is not connected.',
      message: guidance.message,
      libraryState: guidance.state,
      libraryAction: guidance.action,
      libraryOwnerActionRequired: guidance.ownerActionRequired
    });
  }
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

// Revoking the shared Google Drive grant clears the owner's credentials, so it
// stays owner/admin-only in multi-user mode.
app.post('/api/auth/revoke', requireSharedLibraryAdmin, async (req, res) => {
  let tokenToRevoke = sharedSession.refreshToken || sharedSession.accessToken;
  const owner = isMultiUserMode() ? getOwnerAccountForLibrary() : null;
  if (owner) {
    const inspected = accountManager.getDecryptedRefreshTokenDetailed(owner.id);
    if (inspected?.token) {
      tokenToRevoke = inspected.token;
    } else {
      const cached = authMiddleware.getCachedAccessToken(owner.id);
      if (cached?.accessToken) tokenToRevoke = cached.accessToken;
    }
  }

  const shouldRevokeUpstream = !process.env.GOOGLE_OAUTH_TOKEN_URL || Boolean(process.env.GOOGLE_OAUTH_REVOKE_URL);
  const revokeEndpoint = process.env.GOOGLE_OAUTH_REVOKE_URL || 'https://oauth2.googleapis.com/revoke';
  if (tokenToRevoke && shouldRevokeUpstream) {
    try {
      await axios.post(`${revokeEndpoint}?token=${encodeURIComponent(tokenToRevoke)}`, null, {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 5000
      });
      console.log('[OAuth 2.0] Token successfully revoked with Google');
    } catch (revokeErr) {
      console.warn('[OAuth 2.0] Upstream token revoke warning:', revokeErr.response?.data?.error || revokeErr.message);
    }
  }

  if (owner) {
    accountManager.updateAccount(owner.id, { refreshToken: null });
    authMiddleware.clearCachedAccessToken(owner.id);
    libraryConnection.recordCredentialUpdated();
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
    res.setHeader('Cache-Control', 'no-store');
    if (req.account && req.session) {
      // Attempt renewal first so the status reflects the credential the server
      // can actually use, not merely the presence of an encrypted record.
      const activeToken = await getLibraryAccessToken();
      const libraryStatus = getLibrarySourceStatus();
      const isOwner = req.account.role === 'owner';
      const userHistory = (persistentHistory.accounts && persistentHistory.accounts[req.account.id]) || {};
      const preferences = getAccountPreferences(req.account);
      return res.json({
        isAuthenticated: true,
        isMultiUser: true,
        isPaired: true,
        isLocalhost: isDirectLocalRequest(req),
        hasToken: Boolean(activeToken),
        hasOAuth: Boolean(activeToken),
        hasApiKey: false,
        hasRefreshToken: Boolean(req.rawAccount?.encryptedRefreshToken),
        canRefreshOAuth: Boolean(libraryStatus.canRefresh),
        libraryAvailable: libraryStatus.available,
        librarySource: libraryStatus.kind,
        libraryState: libraryStatus.state,
        libraryHasStoredToken: Boolean(libraryStatus.hasStoredToken),
        libraryOwnerActionRequired: Boolean(libraryStatus.ownerActionRequired),
        libraryAction: libraryStatus.action,
        libraryMessage: isOwner ? libraryStatus.ownerMessage : libraryStatus.memberMessage,
        inviteOnly: REQUIRE_INVITE,
        ownerSetupRequired: !getOwnerAccountForLibrary(),
        targetFolderId: preferences.targetFolderId,
        preferences,
        userEmail: req.account.email,
        userName: req.account.name,
        userPicture: req.account.picture,
        role: req.account.role,
        isAdmin: isOwner,
        isOwner,
        accountId: req.account.id,
        // Session identifiers and login timestamps are operator evidence, not
        // member-facing data. The owner/admin still receives them.
        ...(isOwner ? {
          deviceId: req.session.deviceId,
          sessionId: req.session.sessionId,
          sessionExpiresAt: req.session.expiresAt,
          tokenTimestamp: req.session.createdAt
        } : {}),
        updatedAt: req.account.updatedAt,
        googleClientId: getActiveGoogleOAuthClient().clientId,
        watchHistory: userHistory
      });
    }

    const libraryStatus = getLibrarySourceStatus();
    return res.json({
      isAuthenticated: false,
      isMultiUser: true,
      isPaired: false,
      isLocalhost: isDirectLocalRequest(req),
      hasToken: false,
      hasOAuth: false,
      hasApiKey: false,
      hasRefreshToken: false,
      canRefreshOAuth: Boolean(libraryStatus.canRefresh),
      libraryAvailable: libraryStatus.available,
      librarySource: libraryStatus.kind,
      libraryState: libraryStatus.state,
      libraryHasStoredToken: Boolean(libraryStatus.hasStoredToken),
      libraryOwnerActionRequired: Boolean(libraryStatus.ownerActionRequired),
      libraryAction: libraryStatus.action,
      libraryMessage: libraryStatus.memberMessage,
      inviteOnly: REQUIRE_INVITE,
      ownerSetupRequired: !getOwnerAccountForLibrary(),
      targetFolderId: getSharedLibraryFolderId(),
      userEmail: '',
      userName: '',
      userPicture: '',
      role: '',
      isAdmin: false,
      isOwner: false,
      accountId: null,
      deviceId: null,
      sessionId: null,
      googleClientId: getActiveGoogleOAuthClient().clientId,
      watchHistory: {}
    });
  }

  const activeOAuth = getActiveGoogleOAuthClient();
  const authState = isAuthorizedDeviceOrLocal(req);
  if (!authState.authorized) {
    return res.json({
      isAuthenticated: false,
      isMultiUser: false,
      isPaired: false,
      isLocalhost: false,
      hasToken: false,
      hasOAuth: false,
      hasApiKey: false,
      hasRefreshToken: false,
      canRefreshOAuth: false,
      targetFolderId: DEFAULT_FOLDER_ID,
      userEmail: '',
      userName: '',
      userPicture: '',
      tokenTimestamp: null,
      updatedAt: sharedSession.updatedAt,
      googleClientId: activeOAuth.clientId,
      watchHistory: {}
    });
  }

  let activeToken = (sharedSession.accessToken && !expiredTokens.has(sharedSession.accessToken)) ? sharedSession.accessToken : '';
  const refreshToken = sharedSession.refreshToken || process.env.GOOGLE_REFRESH_TOKEN || '';
  const clientSecret = activeOAuth.clientSecret;
  const clientId = activeOAuth.clientId;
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
      return res.status(401).json({ code: 'AUTHENTICATION_REQUIRED', error: 'Authentication required' });
    }
    const { targetFolderId, watchHistory } = req.body;
    if (targetFolderId && typeof targetFolderId === 'string') {
      if (req.account.role !== 'owner') {
        return res.status(403).json({ code: 'OWNER_REQUIRED', error: 'Only the owner can change the shared library folder.' });
      }
      accountManager.updateAccount(req.account.id, {
        targetFolderId: targetFolderId.trim(),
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
        const mergedItem = mergeWatchRecord(persistentHistory.accounts[req.account.id][fileId] || {}, item, { touch: false });
        persistentHistory.accounts[req.account.id][fileId] = mergedItem;
      }
      saveWatchHistoryDebounced();
    }
    const acc = accountManager.getAccountById(req.account.id);
    return res.json({
      success: true,
      message: 'Account settings saved',
      targetFolderId: getAccountPreferences(acc).targetFolderId,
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
        item,
        { touch: false }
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

  const activeOAuth = getActiveGoogleOAuthClient();
  res.json({
    success: true,
    message: 'Session synced with local server',
    watchHistory: syncedWatchHistory,
    canRefreshOAuth: Boolean(activeOAuth.clientId && activeOAuth.clientSecret)
  });
});

app.get('/api/account/preferences', authMiddleware.requireAuth, (req, res) => {
  if (!isMultiUserMode() || !req.account) {
    return res.status(404).json({ error: 'Account preferences are available in multi-user mode.' });
  }
  return res.json({ success: true, preferences: getAccountPreferences(req.account) });
});

app.put('/api/account/preferences', authMiddleware.requireAuth, (req, res) => {
  if (!isMultiUserMode() || !req.account) {
    return res.status(404).json({ error: 'Account preferences are available in multi-user mode.' });
  }

  const input = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const current = getAccountPreferences(req.account);
  const has = (key) => Object.prototype.hasOwnProperty.call(input, key);

  let favorites = current.favorites || [];
  if (has('favorites')) {
    if (!Array.isArray(input.favorites) || input.favorites.length > 5000 ||
        input.favorites.some(id => typeof id !== 'string' || !id.trim() || id.trim().length > 256)) {
      return res.status(400).json({ error: 'favorites must be an array of up to 5,000 valid file IDs.' });
    }
    favorites = [...new Set(input.favorites.map(id => id.trim()))];
  }

  let sortBy = current.sortBy || 'date-desc';
  if (has('sortBy')) {
    if (!ACCOUNT_SORT_OPTIONS.has(input.sortBy)) {
      return res.status(400).json({ error: 'Invalid sortBy preference.' });
    }
    sortBy = input.sortBy;
  }

  let autoPlayNext = current.autoPlayNext ?? true;
  if (has('autoPlayNext')) {
    if (typeof input.autoPlayNext !== 'boolean') {
      return res.status(400).json({ error: 'autoPlayNext must be a boolean.' });
    }
    autoPlayNext = input.autoPlayNext;
  }

  let targetFolderId = current.targetFolderId;
  if (has('targetFolderId')) {
    if (typeof input.targetFolderId !== 'string' || !input.targetFolderId.trim() || input.targetFolderId.trim().length > 256) {
      return res.status(400).json({ error: 'targetFolderId must be a valid folder ID.' });
    }
    if (input.targetFolderId.trim() !== current.targetFolderId && req.account.role !== 'owner') {
      return res.status(403).json({ code: 'OWNER_REQUIRED', error: 'Only the owner can change the shared library folder.' });
    }
    targetFolderId = input.targetFolderId.trim();
  }

  const preferences = { favorites, sortBy, autoPlayNext, targetFolderId };
  const account = accountManager.updateAccount(req.account.id, {
    preferences,
    targetFolderId,
    folderSettings: {
      ...(req.account.folderSettings || {}),
      targetFolderId
    }
  });

  return res.json({
    success: true,
    preferences: getAccountPreferences(account)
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

// ---------------------------------------------------------------------------
// Recent watch history (last seven rolling days)
// ---------------------------------------------------------------------------
// A dedicated read model for the account menu's History screen. It filters the
// existing per-account records by their stored `updatedAt`, never by aggregate
// view counts, and resolves a display title for records created before titles
// were persisted using the same authorized shared-library credentials as
// /api/drive/metadata/:fileId. Old records stay stored; this endpoint is a view.
const RECENT_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RECENT_HISTORY_MAX_ENTRIES = 100;
const RECENT_HISTORY_TITLE_LOOKUPS = 24;
const RECENT_HISTORY_TITLE_CONCURRENCY = 4;
const RECENT_HISTORY_TITLE_DEADLINE_MS = 6000;

function isValidHistoryFileId(fileId) {
  return typeof fileId === 'string' &&
    fileId.length > 0 &&
    fileId.length <= 256 &&
    !fileId.includes('/') &&
    !fileId.includes('\\');
}

function buildRecentHistoryEntries(history, now, windowMs = RECENT_HISTORY_WINDOW_MS) {
  const since = now - windowMs;
  const entries = [];
  for (const [fileId, record] of Object.entries(history || {})) {
    if (!isValidHistoryFileId(fileId) || !record || typeof record !== 'object') continue;
    const updatedAt = Number(record.updatedAt);
    // A small forward tolerance absorbs device clock skew, but a record from
    // the future is not part of "the seven days before now".
    if (!Number.isFinite(updatedAt) || updatedAt < since || updatedAt > now + 60 * 1000) continue;
    const duration = Number.isFinite(Number(record.duration)) ? Math.max(0, Number(record.duration)) : 0;
    const currentTime = Number.isFinite(Number(record.currentTime)) ? Math.max(0, Number(record.currentTime)) : 0;
    const progress = Number.isFinite(Number(record.progress))
      ? Math.max(0, Math.min(100, Math.round(Number(record.progress))))
      : 0;
    entries.push({
      id: fileId,
      title: sanitizeHistoryTitle(record.title),
      currentTime,
      duration,
      progress,
      watched: Boolean(record.watched || progress >= 90),
      updatedAt
    });
  }
  entries.sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
  return entries;
}

async function getHistoryMetadataCredentials(req) {
  if (isMultiUserMode()) {
    return getSharedLibraryCredentials();
  }
  const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
  const token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
  return { token, apiKey: sharedSession.apiKey || null };
}

async function fetchHistoryFileMetadata(fileId, credentials, timeoutMs) {
  const cached = metadataCache.get(fileId);
  if (cached && (Date.now() - cached.timestamp < METADATA_TTL_MS)) {
    return cached.data;
  }
  const params = { fields: 'id, name', supportsAllDrives: true };
  if (credentials.apiKey) params.key = credentials.apiKey;
  const headers = {};
  if (credentials.token) headers.Authorization = `Bearer ${credentials.token}`;
  const response = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
    headers,
    params,
    timeout: Math.max(1000, timeoutMs)
  });
  metadataCache.set(fileId, { data: response.data, timestamp: Date.now() });
  return response.data;
}

// Drive file names include a video extension; the library strips it for display,
// so history titles resolved from Drive metadata match the rest of the product.
function stripMediaFileExtension(value) {
  return String(value || '').replace(/\.(mp4|m4v|mkv|webm|mov|avi|wmv|flv|mpg|mpeg|ts|m2ts)$/i, '');
}

// Resolve titles only for legacy records that predate title persistence. The
// work is bounded (count, concurrency, and a total deadline) so history reads
// stay fast even when Drive is slow or unavailable.
async function fillMissingHistoryTitles(req, entries) {
  const missing = entries.filter((entry) => !entry.title).slice(0, RECENT_HISTORY_TITLE_LOOKUPS);
  if (!missing.length) return;

  let credentials;
  try {
    credentials = await getHistoryMetadataCredentials(req);
  } catch {
    return;
  }
  if (!credentials || (!credentials.token && !credentials.apiKey)) return;

  const deadline = Date.now() + RECENT_HISTORY_TITLE_DEADLINE_MS;
  let cursor = 0;
  const worker = async () => {
    while (cursor < missing.length && Date.now() < deadline) {
      const entry = missing[cursor];
      cursor += 1;
      try {
        if (!(await canAccessLibraryFileOrAllowedMultiverse(req, entry.id))) continue;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const metadata = await fetchHistoryFileMetadata(entry.id, credentials, remaining);
        const title = sanitizeHistoryTitle(stripMediaFileExtension(metadata?.name));
        if (title) entry.title = title;
      } catch {
        // Leave the title empty; the client renders a safe fallback.
      }
    }
  };

  const workers = Math.min(RECENT_HISTORY_TITLE_CONCURRENCY, missing.length);
  await Promise.all(Array.from({ length: workers }, worker));
}

// Seven rolling days of the authenticated account's own watch history,
// newest activity first. Account scope always comes from the session.
app.get('/api/history/recent', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');

  const now = Date.now();
  let history = {};
  if (isMultiUserMode()) {
    history = (persistentHistory.accounts && persistentHistory.accounts[req.accountId]) || {};
  } else {
    const sessionEmail = (sharedSession.userEmail || '').trim().toLowerCase();
    const requestedEmail = String(req.query.userEmail || req.query.email || '').trim().toLowerCase();
    history = getWatchHistoryForEmail(sessionEmail || requestedEmail);
  }

  const all = buildRecentHistoryEntries(history, now);
  const entries = all.slice(0, RECENT_HISTORY_MAX_ENTRIES);
  await fillMissingHistoryTitles(req, entries);

  return res.json({
    success: true,
    windowDays: 7,
    since: now - RECENT_HISTORY_WINDOW_MS,
    now,
    entries,
    truncated: all.length > entries.length
  });
});

app.post('/api/history', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId, currentTime, duration, progress, watched, userEmail, title } = req.body || {};
  if (!fileId || typeof fileId !== 'string' || fileId.length > 256 || fileId.includes('/') || fileId.includes('\\')) {
    return res.status(400).json({ error: 'Missing or invalid fileId' });
  }
  const safeTitle = sanitizeHistoryTitle(title);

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
      watched: safeWatched,
      title: safeTitle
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
    watched: safeWatched,
    title: safeTitle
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

// Video View Counts Endpoints
app.get('/api/views', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;

  const { fileId } = req.query;
  if (fileId) {
    if (typeof fileId !== 'string' || fileId.length > 256 || fileId.includes('/') || fileId.includes('\\')) {
      return res.status(400).json({ error: 'Invalid fileId' });
    }
    if (!canAccessLibraryFile(req, fileId)) {
      return res.status(403).json({ error: 'Forbidden or inaccessible video' });
    }
    return res.json({
      success: true,
      fileId,
      viewCount: (typeof persistentViewCounts[fileId] === 'number') ? persistentViewCounts[fileId] : 0
    });
  }

  return res.json({
    success: true,
    viewCounts: persistentViewCounts
  });
});

app.post('/api/views', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;

  const clientIp = req.ip || req.connection?.remoteAddress || 'unknown';
  if (isViewRateLimited(clientIp)) {
    return res.status(429).json({ error: 'Too many view count requests. Please try again later.' });
  }

  const { fileId, sessionId, duration, playedSeconds } = req.body || {};
  if (!fileId || typeof fileId !== 'string' || fileId.length > 256 || fileId.includes('/') || fileId.includes('\\')) {
    return res.status(400).json({ error: 'Missing or invalid fileId' });
  }

  // Validate that the video ID is an accessible video in the library
  if (!canAccessLibraryFile(req, fileId)) {
    return res.status(403).json({ error: 'Forbidden or inaccessible video' });
  }

  if (!sessionId || typeof sessionId !== 'string' || sessionId.length < 5 || sessionId.length > 128 || !/^[a-zA-Z0-9_\-.:]+$/.test(sessionId)) {
    return res.status(400).json({ error: 'Missing or invalid sessionId' });
  }

  const safeDuration = Number.isFinite(Number(duration)) ? Math.max(0, Number(duration)) : 0;
  const safePlayedSeconds = Number.isFinite(Number(playedSeconds)) ? Math.max(0, Number(playedSeconds)) : 0;

  // Qualification rules:
  // - Duration >= 30s: requires at least 30s of actual playback (tolerance to 29.5s for timer interval quantization)
  // - Duration < 30s (and > 0): requires at least half of duration (tolerance duration / 2 - 0.5s)
  // - Duration unavailable (0): requires at least 30s (29.5s)
  const isQualified = (safeDuration > 0 && safeDuration < 30)
    ? (safePlayedSeconds >= ((safeDuration / 2) - 0.5))
    : (safePlayedSeconds >= 29.5);

  if (!isQualified) {
    return res.status(400).json({ error: 'Playback threshold not met', qualified: false });
  }

  const sessionKey = `${fileId}:${sessionId}`;
  if (processedViewSessions.has(sessionKey)) {
    return res.json({
      success: true,
      fileId,
      viewCount: (typeof persistentViewCounts[fileId] === 'number') ? persistentViewCounts[fileId] : 0,
      alreadyCounted: true
    });
  }

  const updatedCount = recordViewCountIncrement(fileId);
  processedViewSessions.set(sessionKey, Date.now());
  if (processedViewSessions.size > MAX_SESSION_CACHE) {
    cleanOldSessions();
    if (processedViewSessions.size > MAX_SESSION_CACHE) {
      const oldestKey = processedViewSessions.keys().next().value;
      processedViewSessions.delete(oldestKey);
    }
  }

  return res.json({
    success: true,
    fileId,
    viewCount: updatedCount,
    alreadyCounted: false
  });
});

app.delete('/api/session', requireSharedLibraryAdmin, (req, res) => {
  const currentGlobalHistory = getWatchHistoryForEmail('');
  sharedSession = {
    accessToken: '',
    refreshToken: '',
    clientId: '',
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
    files: DEMO_VIDEOS.map(v => attachThumbnailInfo({
      ...v,
      viewCount: (typeof persistentViewCounts[v.id] === 'number') ? persistentViewCounts[v.id] : 0
    }))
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
  let rawToken = null;

  if (isMultiUserMode()) {
    if (!req.account) {
      return res.status(401).json({
        code: 'AUTHENTICATION_REQUIRED',
        error: 'Not authenticated',
        sessionExpired: true,
        message: 'Sign in with Google to access the shared library.'
      });
    }
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
    if (!token && !apiKey) {
      const guidance = getLibraryGuidance(req);
      return res.status(503).json({
        code: 'LIBRARY_SOURCE_UNAVAILABLE',
        error: 'Shared library source unavailable',
        sessionExpired: false,
        libraryAvailable: Boolean(guidance.status?.available),
        message: guidance.message,
        libraryState: guidance.state,
        libraryAction: guidance.action,
        libraryOwnerActionRequired: guidance.ownerActionRequired
      });
    }
    const sharedFolderId = getSharedLibraryFolderId();
    rememberLibraryFolder(sharedFolderId);
    if (folderId && folderId !== 'root') {
      const requestedFolder = String(folderId);
      if (!(await canAccessLibraryFolderOrAllowedMultiverse(req, requestedFolder, { token, apiKey }))) {
        return res.status(403).json({
          code: 'LIBRARY_FOLDER_NOT_AUTHORIZED',
          error: 'Folder is not part of the shared library',
          message: 'Open folders from the shared library instead of using an arbitrary folder ID.'
        });
      }
    } else {
      folderId = sharedFolderId;
    }
  } else {
    rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
    folderId = folderId || sharedSession.targetFolderId;
  }

  const search = req.query.search;
  const isRoot = !folderId || folderId === 'root' || folderId === (isMultiUserMode() ? getSharedLibraryFolderId() : sharedSession.targetFolderId) || folderId === DEFAULT_FOLDER_ID;

  if (!token && !apiKey) {
    if (isRoot) {
      return res.json({
        folders: filterMultiverseFolders(req, DEFAULT_ROOT_FOLDERS.map(f => folderArtwork.attachFolderArtwork(f))),
        files: [],
        nextPageToken: null,
        hasMore: false,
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

  const listingCredentials = { token, apiKey };
  const requestedFolderIsMultiverse = effectiveFolderId && effectiveFolderId !== 'root'
    ? await isMultiverseProtectedId(req, effectiveFolderId, listingCredentials)
    : false;
  if (requestedFolderIsMultiverse && !isMultiverseAllowed(req)) {
    return sendMultiverseDenied(res);
  }
  const requestedFolderInsideLibrary = isMultiUserMode()
    ? await isWithinSharedLibraryRoot(effectiveFolderId, listingCredentials)
    : true;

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

    const fetchDriveFilesPages = async (authToken, allowApiKey = true) => {
      const collected = [];
      let nextToken = incomingPageToken;
      let count = 0;
      do {
        const requestParams = {
          q,
          fields: 'nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime, thumbnailLink, videoMediaMetadata, iconLink, webViewLink, capabilities(canDownload), permissions(role, type))',
          orderBy: 'folder, modifiedTime desc',
          pageSize: isSinglePage ? requestedPageSize : 1000,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true
        };
        if (nextToken) requestParams.pageToken = nextToken;
        if (allowApiKey && apiKey) requestParams.key = apiKey;

        const requestHeaders = {};
        if (authToken) requestHeaders.Authorization = `Bearer ${authToken}`;

        const driveRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files`, {
          headers: requestHeaders,
          params: requestParams
        });

        const pageFiles = driveRes.data.files || [];
        collected.push(...pageFiles);
        nextToken = driveRes.data.nextPageToken || null;
        count++;
      } while (nextToken && count < MAX_PAGES);
      return { items: collected, nextToken, count };
    };

    try {
      const result = await fetchDriveFilesPages(useToken && token ? token : null, true);
      allItems = result.items;
      pageToken = result.nextToken;
      pageCount = result.count;
    } catch (reqErr) {
      const isAuthErr = reqErr.response?.status === 401 ||
        String(reqErr.response?.data?.error?.message || '').toLowerCase().includes('invalid authentication credentials') ||
        String(reqErr.response?.data?.error?.message || '').toLowerCase().includes('invalid_grant');

      if (isAuthErr && useToken && isMultiUserMode()) {
        if (rawToken) expiredTokens.add(rawToken);
        if (token) expiredTokens.add(token);
        invalidateLibraryToken();
        const refreshedToken = await getLibraryAccessToken();
        if (refreshedToken && refreshedToken !== token) {
          token = refreshedToken;
          rawToken = refreshedToken;
          const retryResult = await fetchDriveFilesPages(refreshedToken, true);
          allItems = retryResult.items;
          pageToken = retryResult.nextToken;
          pageCount = retryResult.count;
        } else {
          throw reqErr;
        }
      } else if (isAuthErr && useToken && apiKey && !isMultiUserMode()) {
        console.log('Google Drive files request failed with OAuth token (401), automatically retrying with Public API Key...');
        if (rawToken) expiredTokens.add(rawToken);
        if (token) expiredTokens.add(token);
        if (sharedSession.accessToken) {
          sharedSession.accessToken = '';
          saveSession();
        }
        useToken = false;
        const retryResult = await fetchDriveFilesPages(null, true);
        allItems = retryResult.items;
        pageToken = retryResult.nextToken;
        pageCount = retryResult.count;
      } else {
        throw reqErr;
      }
    }

    // Register any restricted collection returned by this trusted listing and
    // remember every child when the listing itself is the restricted folder.
    for (const item of allItems) {
      if (item?.mimeType === MULTIVERSE_FOLDER_MIME && isMultiverseFolderName(item.name)) {
        markMultiverseProtected(item.id);
      }
    }
    if (requestedFolderIsMultiverse) {
      allItems.forEach(item => { if (item?.id) markMultiverseProtected(item.id); });
    }

    // 1. Separate folders (MIME type 'application/vnd.google-apps.folder')
    const mappedFolders = allItems
      .filter(f => f.mimeType === MULTIVERSE_FOLDER_MIME)
      .map(f => folderArtwork.attachFolderArtwork({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        createdTime: f.createdTime,
        modifiedTime: f.modifiedTime,
        isFolder: true
      }));
    const folders = filterMultiverseFolders(req, mappedFolders);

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

        const cachedInfo = mediaInfoCache.get(video.id) || null;
        const metaDuration = Number(video.videoMediaMetadata?.durationMillis) / 1000;
        const durationSeconds = Number.isFinite(metaDuration) && metaDuration > 0
          ? metaDuration
          : (Number(cachedInfo?.duration) > 0 ? Number(cachedInfo.duration) : null);
        const bitrateKbps = Number(cachedInfo?.bitrateKbps) > 0
          ? Math.round(Number(cachedInfo.bitrateKbps))
          : estimateBitrateKbps({ sizeBytes: video.size, durationSeconds });
        const width = Number(cachedInfo?.width) || Number(video.videoMediaMetadata?.width) || 0;
        const height = Number(cachedInfo?.height) || Number(video.videoMediaMetadata?.height) || 0;
        const deliveryCeilingKbps = bitrateCeilingForDimensions(width, height, STREAM_MAX_OUTPUT_BITRATE_KBPS);
        const fitsDeliveryCeiling = bitrateKbps === null || bitrateKbps <= deliveryCeilingKbps * 1.05;
        let mediaInfo = cachedInfo
          ? {
            ...cachedInfo,
            bitrateKbps: cachedInfo.bitrateKbps || bitrateKbps,
            deliveryCeilingKbps,
            maxOutputBitrateKbps: STREAM_MAX_OUTPUT_BITRATE_KBPS,
            qualityLevels: availableQualityTiers(width, height, STREAM_MAX_OUTPUT_BITRATE_KBPS),
            canDirectStream: Boolean(cachedInfo.canDirectStream) && fitsDeliveryCeiling
          }
          : null;
        if (!mediaInfo && !fitsDeliveryCeiling) {
          // Start the player in converted mode before its first direct range
          // request can fill the client buffer at an undeliverable bitrate.
          mediaInfo = {
            audioTracks: [],
            videoCodec: 'unknown',
            needsVideoTranscode: false,
            canDirectStream: false,
            duration: durationSeconds,
            width,
            height,
            bitrateKbps,
            deliveryCeilingKbps,
            maxOutputBitrateKbps: STREAM_MAX_OUTPUT_BITRATE_KBPS,
            qualityLevels: availableQualityTiers(width, height, STREAM_MAX_OUTPUT_BITRATE_KBPS)
          };
        }

        return {
          ...video,
          isFolder: false,
          subtitles: matchedSubs,
          mediaInfo,
          viewCount: (typeof persistentViewCounts[video.id] === 'number') ? persistentViewCounts[video.id] : 0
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
      if (v.id && v.videoMediaMetadata?.durationMillis) {
        const durSec = parseInt(v.videoMediaMetadata.durationMillis, 10) / 1000;
        if (Number.isFinite(durSec) && durSec > 0) {
          streamDurationCache.set(v.id, durSec);
        }
      }
      if (v.id) {
        metadataCache.set(v.id, { data: v, timestamp: Date.now() });
      }
    });

    // Remember the catalog graph so members can only open folders and media
    // that an authenticated listing under the shared root actually returned.
    if (requestedFolderInsideLibrary) {
      if (effectiveFolderId && effectiveFolderId !== 'root') rememberLibraryFolder(effectiveFolderId);
      dedupedFolders.forEach(folder => rememberLibraryFolder(folder.id));
      dedupedVideos.forEach(video => {
        rememberLibraryFile(video.id);
        if (Array.isArray(video.subtitles)) {
          video.subtitles.forEach(subtitle => rememberLibraryFile(subtitle.id));
        }
      });
      // Subtitle files can land on a later Drive page than their video, so
      // remember every returned subtitle independently of page-local matching.
      subFiles.forEach(subtitle => rememberLibraryFile(subtitle.id));
    }

    // Catalog every video this authenticated listing returned. `accessVerified`
    // records that this server saw the file through Drive; `restricted` keeps the
    // multiverse collection out of member-facing catalog surfaces.
    if (!search && dedupedVideos.length && requestedFolderInsideLibrary) {
      try {
        catalogService.observeVideos(dedupedVideos, {
          folderId: requestedFolderIsMultiverse ? effectiveFolderId : (isRoot ? '' : effectiveFolderId),
          folderName: requestedFolderIsMultiverse ? MULTIVERSE_FOLDER_NAME : '',
          reason: 'drive-listing',
          accessVerified: true,
          restricted: Boolean(requestedFolderIsMultiverse)
        });
      } catch (catalogErr) {
        console.warn('[Catalog] Could not observe listing:', catalogErr.message);
      }
    }

    // Newly uploaded Drive videos appear in this listing. Observe them after the
    // listing has succeeded so thumbnail generation never delays the response.
    // The same hook catalogs existing library videos for resumable backfills.
    // In multi-user mode, only the owner may start paid image-generation jobs.
    try {
      if (requestedFolderInsideLibrary) {
        thumbnailService.observeVideos(dedupedVideos, {
          reason: 'drive-listing',
          enqueue: !isMultiUserMode() || req.account?.role === 'owner'
        });
      }
    } catch (thumbErr) {
      console.warn('[Thumbnails] Could not observe listing:', thumbErr.message);
    }
    dedupedVideos.forEach(attachThumbnailInfo);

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
      userMsg = 'The owner library credential expired or was revoked. The owner must reconnect Google Drive in errorrTube.';
    } else {
      logError('Google Drive files API error:', err.response?.data ? JSON.stringify(err.response.data) : err.message);
    }

    if (isMultiUserMode()) {
      if (isExpired) {
        // Drop the rejected access token and try one renewal so the next
        // request can succeed. A confirmed invalid_grant is recorded by the
        // library connection; a transient failure remains temporary.
        invalidateLibraryToken();
        await getLibraryAccessToken();
      } else {
        await captureDriveErrorDetails(err);
      }
      const guidance = getLibraryGuidance(req);
      const driveRejectedToken = isExpired && guidance.state === 'ready';
      const state = driveRejectedToken ? 'temporary_unavailable' : guidance.state;
      const message = driveRejectedToken
        ? (req.account?.role === 'owner'
          ? 'Google Drive rejected the current access token. The server will renew it and retry automatically. No reconnection is needed unless this repeats.'
          : 'The shared library is temporarily unavailable. Please try again shortly.')
        : guidance.message;
      if (isExpired) {
        return res.status(503).json({
          code: 'LIBRARY_SOURCE_UNAVAILABLE',
          error: 'Shared library source unavailable',
          sessionExpired: false,
          libraryAvailable: false,
          libraryState: state,
          libraryAction: guidance.action,
          libraryOwnerActionRequired: guidance.ownerActionRequired,
          message
        });
      }
      const mapped = mapDriveError(err, 'drive_files_list');
      return res.status(mapped.status).json({
        ...mapped.body,
        code: mapped.body.code || 'DRIVE_LIST_FAILED',
        sessionExpired: false,
        libraryAvailable: Boolean(guidance.status.available),
        libraryState: guidance.state,
        libraryAction: guidance.action,
        libraryOwnerActionRequired: guidance.ownerActionRequired
      });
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
        folders: filterMultiverseFolders(req, DEFAULT_ROOT_FOLDERS.map(f => folderArtwork.attachFolderArtwork(f))),
        files: [],
        nextPageToken: null,
        hasMore: false,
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
    return res.json(attachThumbnailInfo({
      id: demo.id,
      name: demo.name,
      mimeType: demo.mimeType,
      size: demo.size,
      capabilities: { canDownload: true },
      permissions: [{ role: 'reader', type: 'anyone' }],
      videoMediaMetadata: demo.videoMediaMetadata,
      thumbnailLink: demo.thumbnailLink
    }));
  }

  if (!(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) {
    return res.status(403).json({ code: 'LIBRARY_FILE_NOT_AUTHORIZED', error: 'File is not part of the shared library' });
  }
  if (!(await canAccessMultiverseAsset(req, res, fileId))) return;

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
  }

  if (!token && !apiKey) {
    const guidance = isMultiUserMode() ? getLibraryGuidance(req) : null;
    return res.status(isMultiUserMode() ? 503 : 401).json({
      code: isMultiUserMode() ? 'LIBRARY_SOURCE_UNAVAILABLE' : 'UNAUTHORIZED',
      error: isMultiUserMode() ? 'Shared library source unavailable' : 'Authentication required',
      ...(guidance ? {
        message: guidance.message,
        libraryState: guidance.state,
        libraryAction: guidance.action,
        libraryOwnerActionRequired: guidance.ownerActionRequired
      } : {})
    });
  }

  // Check in-memory metadata cache with scoped key
  const scopedKey = getScopedCacheKey(req, fileId);
  const cached = metadataCache.get(scopedKey);
  if (cached && (Date.now() - cached.timestamp < METADATA_TTL_MS)) {
    return res.json(attachThumbnailInfo({ ...cached.data }));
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
      metaRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${fileId}`, {
        headers,
        params,
        httpsAgent: sharedHttpsAgent,
        httpAgent: sharedHttpAgent
      });
    } catch (apiErr) {
      if (apiErr.response?.status === 401 && apiKey && token) {
        metaRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${fileId}`, {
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
    res.json(attachThumbnailInfo({ ...data }));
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
  if (typeof fileId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(fileId)) {
    return res.status(400).json({ code: 'INVALID_FILE_ID', error: 'Invalid fileId format' });
  }
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) {
    return res.status(403).json({ code: 'LIBRARY_FILE_NOT_AUTHORIZED', error: 'File is not part of the shared library' });
  }
  if (!fileId.startsWith('demo-') && !(await canAccessMultiverseAsset(req, res, fileId))) return;

  // Prefer the validated AI-generated 1920x1080 WebP. The version query is
  // stable per generation, so the immutable response is cached until a forced
  // regeneration replaces the file. If no thumbnail exists, continue with the
  // existing Drive image / entertainment artwork / SVG placeholder fallbacks.
  const generatedThumbnail = thumbnailService.getServedFilePath(fileId);
  if (generatedThumbnail) {
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(generatedThumbnail.filePath);
  }

  // While a job is queued, keep fallback images short-lived so a later page
  // load picks up the generated WebP instead of a day-old cached fallback.
  const pendingThumbnail = thumbnailService.describe(fileId);
  const fallbackCacheControl = pendingThumbnail &&
    (pendingThumbnail.status === 'pending' || pendingThumbnail.status === 'processing')
    ? 'private, max-age=30'
    : null;

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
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
        res.setHeader('Cache-Control', fallbackCacheControl || 'private, max-age=86400');
        return thumbRes.data.pipe(res);
      } catch {
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', fallbackCacheControl || 'no-store');
        return res.send(getPlaceholderSvg(demo.name, 'MP4'));
      }
    }
  }

  if (!token && !apiKey) {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', fallbackCacheControl || 'no-store');
    return res.send(getPlaceholderSvg('Drive Video', 'VIDEO'));
  }

  try {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;

    const scopedKey = getScopedCacheKey(req, fileId);
    // Never accept a thumbnail URL from the caller: the Drive bearer token
    // below is owner-scoped in multi-user mode and must not reach an arbitrary
    // host supplied in a query string.
    let thumbUrl = resolvedThumbCache.get(scopedKey);
    if (!isTrustedDriveThumbnailUrl(thumbUrl)) thumbUrl = null;
    let fileName = 'Video';

    // If the server has not cached a trusted Google thumbnail URL yet, query
    // Google Drive metadata and validate its URL before using the owner token.
    if (!thumbUrl) {
      const metaParams = {
        fields: 'id, name, thumbnailLink, mimeType',
        supportsAllDrives: true
      };
      if (apiKey) metaParams.key = apiKey;

      let metaRes;
      try {
        metaRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${fileId}`, {
          headers,
          params: metaParams
        });
      } catch (metaErr) {
        if (metaErr.response?.status === 401 && apiKey && token) {
          metaRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${fileId}`, {
            params: metaParams,
            headers: {}
          });
        } else {
          throw metaErr;
        }
      }

      const file = metaRes.data;
      thumbUrl = isTrustedDriveThumbnailUrl(file.thumbnailLink) ? file.thumbnailLink : null;
      fileName = file.name || fileName;
      if (thumbUrl) {
        resolvedThumbCache.set(scopedKey, thumbUrl);
      }
    }

    if (!thumbUrl) {
      // Auto-resolve entertainment thumbnail for movie/cartoon/webseries title if available
      const cleanVideoTitle = fileName
        .replace(/\.[a-zA-Z0-9]+$/, '')
        .replace(/\b(1080p|720p|4k|2160p|hevc|x264|x265|bluray|web-dl|hdrip|aac|dvdrip|remux)\b/gi, '')
        .replace(/\b(s\d{1,2}e\d{1,2}|season\s*\d+|episode\s*\d+|ep\s*\d+|part\s*\d+|vol\s*\d+|all episodes|horror episodes|complete|dubbed)\b/gi, '')
        .replace(/[._-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (cleanVideoTitle.length >= 2) {
        try {
          const entUrl = await folderArtwork.getOrFetchFolderArtwork(cleanVideoTitle);
          if (entUrl) {
            const streamRes = await axios.get(entUrl, {
              responseType: 'stream',
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
              },
              timeout: 6000
            });
            res.setHeader('Content-Type', streamRes.headers['content-type'] || 'image/jpeg');
            res.setHeader('Cache-Control', fallbackCacheControl || 'public, max-age=604800, immutable');
            return streamRes.data.pipe(res);
          }
        } catch {}
      }

      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', fallbackCacheControl || 'no-store');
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
        timeout: 8000,
        maxRedirects: 0
      });
    } catch (thumbErr) {
      if (headers.Authorization) {
        try {
          imageRes = await axios.get(highResThumb, {
            responseType: 'stream',
            timeout: 8000,
            maxRedirects: 0
          });
        } catch {
          throw thumbErr;
        }
      } else {
        throw thumbErr;
      }
    }

    res.setHeader('Content-Type', imageRes.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', fallbackCacheControl || 'private, max-age=86400');
    imageRes.data.pipe(res);
  } catch (err) {
    // Graceful fallback to SVG poster
    const fallbackTitle = 'Video Stream';
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', fallbackCacheControl || 'no-store');
    res.send(getPlaceholderSvg(fallbackTitle, fallbackTitle.split('.').pop() || 'MP4'));
  }
});

// 7. Subtitle conversion & streaming endpoint
app.get('/api/drive/subtitles/:fileId', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  if (!(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) {
    return res.status(403).json({ code: 'LIBRARY_FILE_NOT_AUTHORIZED', error: 'Subtitle is not part of the shared library' });
  }
  if (!(await canAccessMultiverseAsset(req, res, fileId))) return;
  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
  } else {
    token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    apiKey = sharedSession.apiKey;
  }

  if (!token && !apiKey) {
    const guidance = isMultiUserMode() ? getLibraryGuidance(req) : null;
    return res.status(isMultiUserMode() ? 503 : 401).json({
      code: isMultiUserMode() ? 'LIBRARY_SOURCE_UNAVAILABLE' : 'UNAUTHORIZED',
      error: isMultiUserMode() ? 'Shared library source unavailable' : 'Missing authorization for subtitle stream',
      ...(guidance ? {
        message: guidance.message,
        libraryState: guidance.state,
        libraryAction: guidance.action,
        libraryOwnerActionRequired: guidance.ownerActionRequired
      } : {})
    });
  }

  try {
    let driveUrl = `${GOOGLE_DRIVE_API_BASE}/files/${fileId}?alt=media&supportsAllDrives=true`;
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
    if (!req.account) return res.status(401).json({ code: 'AUTHENTICATION_REQUIRED', error: 'Authentication required' });
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
    defaultFolder = getSharedLibraryFolderId();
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
  if (isMultiUserMode()) rememberLibraryFolder(defaultFolder);

  if (isMultiUserMode() && !(await canAccessLibraryFolderOrAllowedMultiverse(req, parentId, { token, apiKey }))) {
    return res.status(403).json({ code: 'LIBRARY_FOLDER_NOT_AUTHORIZED', error: 'Folder is not part of the shared library' });
  }

  const folderCredentials = { token, apiKey };
  const parentIsMultiverse = await isMultiverseProtectedId(req, parentId, folderCredentials);
  if (parentIsMultiverse && !isMultiverseAllowed(req)) {
    return sendMultiverseDenied(res);
  }
  const parentInsideLibrary = isMultiUserMode()
    ? await isWithinSharedLibraryRoot(parentId, folderCredentials)
    : true;

  if (!token && !apiKey) {
    const guidance = isMultiUserMode() ? getLibraryGuidance(req) : null;
    return res.status(isMultiUserMode() ? 503 : 401).json({
      code: isMultiUserMode() ? 'LIBRARY_SOURCE_UNAVAILABLE' : 'UNAUTHORIZED',
      error: isMultiUserMode() ? 'Shared library source unavailable' : 'Not authenticated with Google Drive',
      ...(guidance ? {
        libraryAvailable: Boolean(guidance.status?.available),
        message: guidance.message,
        libraryState: guidance.state,
        libraryAction: guidance.action,
        libraryOwnerActionRequired: guidance.ownerActionRequired
      } : {})
    });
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

        const driveRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files`, {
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
      const isAuthErr = driveErr.response?.status === 401 ||
        String(driveErr.response?.data?.error?.message || '').toLowerCase().includes('invalid authentication credentials') ||
        String(driveErr.response?.data?.error?.message || '').toLowerCase().includes('invalid_grant');

      if (isAuthErr && token && isMultiUserMode()) {
        if (rawToken) expiredTokens.add(rawToken);
        expiredTokens.add(token);
        invalidateLibraryToken();
        const refreshedToken = await getLibraryAccessToken();
        if (refreshedToken && refreshedToken !== token) {
          token = refreshedToken;
          rawToken = refreshedToken;
          allFolders = await listAllFolders({ Authorization: `Bearer ${refreshedToken}` }, apiKey);
        } else {
          throw driveErr;
        }
      } else if (!isMultiUserMode() && driveErr.response?.status === 401 && apiKey) {
        if (rawToken) expiredTokens.add(rawToken);
        if (token) expiredTokens.add(token);
        if (sharedSession.accessToken) {
          sharedSession.accessToken = '';
          saveSession();
        }
        allFolders = await listAllFolders({}, apiKey);
      } else {
        throw driveErr;
      }
    }

    for (const folder of allFolders) {
      if (folder && folder.id && isMultiverseFolderName(folder.name)) markMultiverseProtected(folder.id);
    }
    if (parentIsMultiverse) {
      allFolders.forEach(folder => { if (folder?.id) markMultiverseProtected(folder.id); });
    }
    const formattedFolders = filterMultiverseFolders(req, allFolders.map(f => folderArtwork.attachFolderArtwork(f)));
    if (parentInsideLibrary) {
      if (parentId && parentId !== 'root') rememberLibraryFolder(parentId);
      formattedFolders.forEach(folder => rememberLibraryFolder(folder.id));
    }
    res.json({ folders: formattedFolders });
  } catch (err) {
    if (isMultiUserMode()) {
      const status = err.response?.status || 500;
      const rawMsg = String(err.response?.data?.error?.message || err.message || '').toLowerCase();
      const isExpired = status === 401 || rawMsg.includes('invalid authentication credentials') || rawMsg.includes('invalid_grant');
      if (isExpired) {
        if (rawToken) expiredTokens.add(rawToken);
        if (token) expiredTokens.add(token);
        invalidateLibraryToken();
        await getLibraryAccessToken();
        const guidance = getLibraryGuidance(req);
        const driveRejectedToken = guidance.state === 'ready';
        const state = driveRejectedToken ? 'temporary_unavailable' : guidance.state;
        const message = driveRejectedToken
          ? (req.account?.role === 'owner'
            ? 'Google Drive rejected the current access token. The server will renew it and retry automatically. No reconnection is needed unless this repeats.'
            : 'The shared library is temporarily unavailable. Please try again shortly.')
          : guidance.message;
        return res.status(503).json({
          code: 'LIBRARY_SOURCE_UNAVAILABLE',
          error: 'Shared library source unavailable',
          sessionExpired: false,
          libraryAvailable: false,
          libraryState: state,
          libraryAction: guidance.action,
          libraryOwnerActionRequired: guidance.ownerActionRequired,
          message
        });
      }
      await captureDriveErrorDetails(err);
      const mapped = mapDriveError(err, 'drive_folders_list');
      return res.status(mapped.status).json(mapped.body);
    }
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
  if (isMultiverseFolderName(name) && !isMultiverseAllowed(req)) return sendMultiverseDenied(res);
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
  if (isMultiverseFolderName(req.query.name) && !isMultiverseAllowed(req)) return sendMultiverseDenied(res);
  folderArtwork.handleArtworkImageStream(req, res);
});
app.get('/api/drive/folder-artwork/image', (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  if (isMultiverseFolderName(req.query.name) && !isMultiverseAllowed(req)) return sendMultiverseDenied(res);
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

  // A cached size can be missing, zero or NaN (Drive omits `size` for some
  // files). Treat anything non-finite as "total size unknown" instead of
  // producing NaN offsets in validation and recovery range headers.
  const total = (Number.isFinite(totalSize) && totalSize > 0) ? totalSize : null;

  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) return { invalid: true };

  let start = null;
  let end = null;

  if (!startStr && endStr) {
    const suffix = parseInt(endStr, 10);
    if (isNaN(suffix) || suffix <= 0) return { invalid: true };
    if (total !== null) {
      start = Math.max(0, total - suffix);
      end = total - 1;
    } else {
      return { suffixLength: suffix };
    }
  } else if (startStr && !endStr) {
    start = parseInt(startStr, 10);
    if (isNaN(start) || start < 0) return { invalid: true };
    if (total !== null) {
      if (start >= total) return { unsatisfiable: true };
      end = total - 1;
    }
  } else {
    start = parseInt(startStr, 10);
    end = parseInt(endStr, 10);
    if (isNaN(start) || isNaN(end) || start < 0 || start > end) return { invalid: true };
    if (total !== null) {
      if (start >= total) return { unsatisfiable: true };
      end = Math.min(end, total - 1);
    }
  }

  return { start, end };
}

async function fetchFromDriveWithAuthFallback({ driveUrl, headers, abortSignal, apiKey, token, onTokenRefreshed = null }) {
  let attemptedToken = token && !expiredTokens.has(token) ? token : null;

  const requestDrive = (accessToken) => {
    const requestHeaders = { ...headers };
    if (accessToken) requestHeaders.Authorization = `Bearer ${accessToken}`;
    return axios({
      method: 'get',
      url: driveUrl,
      headers: requestHeaders,
      responseType: 'stream',
      httpsAgent: streamingHttpsAgent,
      httpAgent: streamingHttpAgent,
      decompress: false,
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      timeout: 0,
      signal: abortSignal
    });
  };

  let failure;
  try {
    return await requestDrive(attemptedToken);
  } catch (err) {
    failure = err;
  }

  // Streaming axios errors expose the Google JSON as a Readable response body.
  // Capture only a bounded, sanitized prefix so the real Drive reason is known.
  let details = await captureDriveErrorDetails(failure);
  let status = failure?.response?.status;
  let authLike = status === 401 || (status === 403 && shouldInvalidateDriveToken(status, details.reason));

  if (authLike && attemptedToken) {
    logWarn(`[Drive Auth] Drive rejected the stream credential (status=${status || 'NETWORK_ERR'} reason="${details.reason || 'none'}" msg="${details.message || ''}"); invalidating the cached library token and retrying once.`);
    expiredTokens.add(attemptedToken);
    // In multi-user mode the owner library maintains a separate access-token
    // cache. Without this invalidation a rejected token stayed "valid" in that
    // cache and every later playback request reused it until the process was
    // restarted, which made the whole library unstreamable.
    invalidateLibraryToken();
    if (sharedSession.accessToken === attemptedToken) {
      sharedSession.accessToken = null;
      saveSession();
    }

    try {
      const refreshedToken = isMultiUserMode()
        ? await libraryConnection.getAccessToken()
        : (sharedSession.refreshToken ? await refreshAccessTokenWithGoogle() : null);
      if (refreshedToken && refreshedToken !== attemptedToken) {
        attemptedToken = refreshedToken;
        try {
          const refreshedResponse = await requestDrive(refreshedToken);
          if (typeof onTokenRefreshed === 'function') {
            try { onTokenRefreshed(refreshedToken); } catch {}
          }
          logInfo('[Drive Auth] Refreshed library credential accepted for the stream retry.');
          return refreshedResponse;
        } catch (retryErr) {
          failure = retryErr;
          details = await captureDriveErrorDetails(retryErr);
          status = retryErr?.response?.status;
          authLike = status === 401 || (status === 403 && shouldInvalidateDriveToken(status, details.reason));
          if (authLike) {
            expiredTokens.add(refreshedToken);
            // Do not leave the just-rejected replacement token in the owner
            // library cache; otherwise every subsequent request would ignore
            // it and call Drive without Authorization.
            invalidateLibraryToken();
          }
        }
      }
    } catch (refreshErr) {
      logWarn(`[Drive Auth] Access-token refresh failed while recovering a rejected stream credential: ${refreshErr.message}`);
    }
  }

  if ((status === 401 || status === 403) && apiKey) {
    const cleanHeaders = { ...headers };
    delete cleanHeaders.Authorization;
    const keyUrl = driveUrl.includes('key=') ? driveUrl : `${driveUrl}&key=${apiKey}`;
    try {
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
    } catch (keyErr) {
      await captureDriveErrorDetails(keyErr);
      throw keyErr;
    }
  }

  throw failure;
}

async function streamMediaWithUpstreamRecovery({ fileId, req, res, driveUrl, apiKey, token, isInternalProxy = false }) {
  const STREAM_TIMEOUTS = resolveStreamTimeouts(process.env);
  const rawRange = req.headers.range;
  const cachedSize = fileSizeCache.get(fileId);
  const knownSize = Number.isFinite(cachedSize) && cachedSize > 0 ? cachedSize : null;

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
  let activeUpstreamPump = null;
  let activeAbortController = new AbortController();
  let headerTimeoutTimer = null;
  let headerTimedOut = false;
  let bytesDelivered = 0;
  let totalExpectedBytes = null;
  let streamRangeStart = 0;
  let streamRangeEnd = null;
  let cachedTotalSize = knownSize || null;
  let recoveryAttempts = 0;
  // If the first request refreshes an expired owner token, range recovery must
  // reuse the replacement rather than retrying the rejected credential.
  let activeDriveToken = token;
  const rememberRefreshedToken = (nextToken) => {
    if (nextToken) activeDriveToken = nextToken;
  };
  const MAX_RECOVERY_ATTEMPTS = STREAM_TIMEOUTS.maxUpstreamRecoveryAttempts;
  const STALL_TIMEOUT_MS = STREAM_TIMEOUTS.upstreamStallMs;
  const HEADER_TIMEOUT_MS = STREAM_TIMEOUTS.upstreamHeaderMs;

  const clearHeaderTimeout = () => {
    if (headerTimeoutTimer) {
      clearTimeout(headerTimeoutTimer);
      headerTimeoutTimer = null;
    }
  };

  // A request that never returns upstream headers must not wait forever: the
  // stall watchdog only starts once a body stream exists.
  const armHeaderTimeout = (label) => {
    clearHeaderTimeout();
    headerTimedOut = false;
    headerTimeoutTimer = setTimeout(() => {
      headerTimeoutTimer = null;
      if (isTerminated || res.writableEnded || res.destroyed) return;
      headerTimedOut = true;
      console.warn(`[Stream Gateway] Upstream ${label} sent no response headers within ${HEADER_TIMEOUT_MS}ms for ${fileId}; aborting request.`);
      try { activeAbortController.abort(); } catch {}
    }, HEADER_TIMEOUT_MS);
  };

  const cleanup = () => {
    if (isTerminated) return;
    isTerminated = true;
    clearHeaderTimeout();
    if (activeUpstreamPump) {
      activeUpstreamPump.stop();
      activeUpstreamPump = null;
    }
    try { activeAbortController.abort(); } catch {}
    if (activeUpstreamStream) {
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
    if (activeUpstreamPump) {
      activeUpstreamPump.stop();
      activeUpstreamPump = null;
    }

    activeUpstreamPump = attachBackpressureAwareUpstream({
      upstreamStream,
      res,
      stallTimeoutMs: STALL_TIMEOUT_MS,
      isAborted: () => isTerminated || res.writableEnded || res.destroyed,
      onBytes: (count) => {
        bytesDelivered += count;
      },
      onStall: () => {
        console.warn(`[Stream Gateway] Upstream stall detected after ${bytesDelivered} bytes for ${fileId}; attempting seamless range recovery.`);
        handleStreamBreakage(new Error('Upstream stalled'));
      },
      onEnd: () => {
        if (isTerminated || res.writableEnded || res.destroyed) return;
        if (totalExpectedBytes !== null && bytesDelivered < totalExpectedBytes) {
          console.warn(`[Stream Gateway] Upstream ended prematurely (${bytesDelivered}/${totalExpectedBytes} bytes) for ${fileId}; attempting recovery.`);
          handleStreamBreakage(new Error('Premature EOF'));
        } else {
          cleanup();
          try { res.end(); } catch {}
        }
      },
      onError: (err) => {
        if (isTerminated || res.writableEnded || res.destroyed) return;
        console.warn(`[Stream Gateway] Upstream error for ${fileId}: ${err.message}; attempting recovery.`);
        handleStreamBreakage(err);
      }
    });
  }

  async function handleStreamBreakage(err) {
    if (isTerminated || res.writableEnded || res.destroyed) return;
    clearHeaderTimeout();
    if (activeUpstreamPump) {
      activeUpstreamPump.stop();
      activeUpstreamPump = null;
    }

    if (activeUpstreamStream) {
      try { activeUpstreamStream.destroy(); } catch {}
      activeUpstreamStream = null;
    }
    try { activeAbortController.abort(); } catch {}

    // Only a range whose end (or the file size) is known can be validated as a
    // continuation. With an unknown length we fail the stream instead of
    // building an open-ended range and retrying without a bound.
    const resume = buildResumeRange({
      rangeStart: streamRangeStart,
      bytesDelivered,
      rangeEnd: streamRangeEnd,
      totalSize: cachedTotalSize
    });

    if (recoveryAttempts < MAX_RECOVERY_ATTEMPTS && resume) {
      recoveryAttempts++;
      const resumeRangeHeader = resume.header;

      console.log(`[Stream Gateway] Transparent recovery attempt ${recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS} for ${fileId} at ${resumeRangeHeader}`);

      try {
        activeAbortController = new AbortController();
        armHeaderTimeout(`recovery request ${recoveryAttempts}`);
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
          token: activeDriveToken,
          onTokenRefreshed: rememberRefreshedToken
        });
        clearHeaderTimeout();
        upstreamFailureByFile.delete(fileId);

        const validResume = validateResumeResponse({
          status: resumeRes?.status,
          contentRange: resumeRes?.headers?.['content-range'],
          contentLength: resumeRes?.headers?.['content-length'],
          expectedStart: resume.start,
          expectedRemaining: resume.remaining,
          expectedTotal: cachedTotalSize
        });

        if (validResume) {
          totalExpectedBytes = bytesDelivered + resume.remaining;
          streamRangeEnd = resume.end;
          pumpUpstream(resumeRes.data);
          return;
        }

        if (resumeRes?.data) {
          try { resumeRes.data.destroy(); } catch {}
        }
        if (resumeRes?.status === 206) {
          console.warn(`[Stream Gateway] Rejected mismatched recovery range for ${fileId}; expected bytes=${resume.start}-${resume.end}, received=${resumeRes.headers?.['content-range'] || 'missing'}.`);
        } else if (resumeRes?.status === 200) {
          // Once any response bytes reached the client, a complete 200 cannot be
          // appended. Fail the stream and let the browser issue a fresh request.
          console.warn(`[Stream Gateway] Rejected full 200 recovery response after ${bytesDelivered} bytes for ${fileId}.`);
        } else {
          console.warn(`[Stream Gateway] Recovery response was unusable (status ${resumeRes?.status ?? 'unknown'}) for ${fileId}.`);
        }
      } catch (recErr) {
        clearHeaderTimeout();
        console.warn(`[Stream Gateway] Recovery attempt ${recoveryAttempts} failed:`, recErr.message);
      }
    } else if (!resume) {
      console.warn(`[Stream Gateway] No valid resume range for ${fileId} (delivered ${bytesDelivered} bytes, unknown length); closing the failed stream.`);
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

    armHeaderTimeout('request');
    const driveRes = await fetchFromDriveWithAuthFallback({
      driveUrl,
      headers: initialHeaders,
      abortSignal: activeAbortController.signal,
      apiKey,
      token: activeDriveToken,
      onTokenRefreshed: rememberRefreshedToken
    });
    clearHeaderTimeout();
    upstreamFailureByFile.delete(fileId);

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
    clearHeaderTimeout();
    if (headerTimedOut) {
      // Our own header watchdog aborted the request; answer the browser instead
      // of leaving the media request hanging without headers.
      const timeoutFailure = {
        status: 504,
        code: 'UPSTREAM_TIMEOUT',
        error: 'Upstream timeout',
        message: 'The upstream video source did not respond in time. Retry playback.'
      };
      recordUpstreamFailureForFile(fileId, timeoutFailure);
      applyStreamFailureHeaders(res, timeoutFailure);
      if (isInternalProxy) {
        try { if (!res.headersSent) res.status(504).json({ code: timeoutFailure.code, error: timeoutFailure.error, message: timeoutFailure.message }); } catch {}
        return;
      }
      try {
        if (!res.headersSent) {
          res.status(504).json({
            code: timeoutFailure.code,
            error: timeoutFailure.error,
            message: timeoutFailure.message
          });
        }
      } catch {}
      return;
    }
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
    const mapped = mapDriveError(err, `${isInternalProxy ? 'internal_stream_proxy' : 'stream_proxy'}:${fileId}`);
    const failure = {
      status: mapped.status,
      code: mapped.body.code,
      error: mapped.body.error,
      message: mapped.body.message,
      ...(mapped.body.reason ? { reason: mapped.body.reason } : {}),
      ...(mapped.body.upstreamStatus ? { upstreamStatus: mapped.body.upstreamStatus } : {})
    };
    recordUpstreamFailureForFile(fileId, failure);
    applyStreamFailureHeaders(res, failure);
    if (mapped.status === 401) res.setHeader('X-ErrorrTube-Auth-Error', 'GOOGLE_DRIVE_AUTH_REQUIRED');
    try {
      res.status(mapped.status).json(mapped.body);
    } catch {}
  }
}

// 8.4. Google Drive Stream Proxy Endpoint (Passes Range cleanly to Google Drive with Persistent Keep-Alive)
app.get('/api/drive-stream-proxy/:fileId', async (req, res) => {
  const trust = inspectInternalLoopbackRequest(req);
  if (!trust.trusted) {
    // This route is the hop between FFmpeg and Google Drive. Distinguish a
    // local authorization rejection from an upstream Drive failure: without
    // this line both appeared to the player as an unexplained 403.
    logWarn(`[Internal Stream Proxy Denied] file=${req.params?.fileId || '-'} clientLoopback=${trust.clientLoopback} host=${trust.hostname} hostTrusted=${trust.hostnameTrusted} internalHeaderPresent=${trust.internalHeaderPresent} internalHeaderMatches=${trust.internalHeaderMatches} cloudflareProxied=${trust.cloudflareProxied} proxyHeadersPresent=${trust.proxyHeadersPresent} hostHeader="${trust.hostHeader}"`);
    const failure = {
      status: 403,
      code: 'INTERNAL_PROXY_DENIED',
      error: 'Forbidden',
      message: 'The server\'s internal media proxy rejected the stream request. Check that the local loopback host and internal stream header reach the same server process.'
    };
    // The outer converted stream only sees FFmpeg's "403 Forbidden". Keep the
    // local denial so the player receives the real, distinguishable cause.
    recordUpstreamFailureForFile(req.params?.fileId, failure);
    applyStreamFailureHeaders(res, failure);
    return res.status(403).json({
      code: failure.code,
      error: failure.error,
      message: failure.message
    });
  }

  if (req.socket && typeof req.socket.setNoDelay === 'function') {
    req.socket.setNoDelay(true);
  }

  const { fileId } = req.params;
  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : await getLibraryAccessToken();
    if (!token) apiKey = SHARED_LIBRARY_ALLOW_API_KEY ? (process.env.GOOGLE_API_KEY || null) : null;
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

  let driveUrl = `${GOOGLE_DRIVE_API_BASE}/files/${fileId}?alt=media&supportsAllDrives=true`;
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
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) {
    return res.status(403).json({ code: 'LIBRARY_FILE_NOT_AUTHORIZED', error: 'File is not part of the shared library' });
  }
  if (!fileId.startsWith('demo-') && !(await canAccessMultiverseAsset(req, res, fileId))) return;
  const scopedKey = getScopedCacheKey(req, fileId);

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
  } else {
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    token = (rawToken && !expiredTokens.has(rawToken)) ? rawToken : null;
    apiKey = sharedSession.apiKey;
  }

  const cachedMediaInfo = mediaInfoCache.get(fileId) || (scopedKey && mediaInfoCache.get(scopedKey));
  const hasDeliveryMetadata = cachedMediaInfo &&
    Object.prototype.hasOwnProperty.call(cachedMediaInfo, 'bitrateKbps') &&
    Object.prototype.hasOwnProperty.call(cachedMediaInfo, 'deliveryCeilingKbps');
  // `container` is only present on probes performed with the corrected
  // -show_entries list. Cached records written before that fix always claimed
  // canDirectStream=false, so they must be re-probed instead of reused.
  // A record that claims direct-play but predates the bitrate ceiling must also
  // be re-probed; otherwise a high-bitrate source stays advertised as direct.
  const needsDeliveryRecheck = Boolean(cachedMediaInfo?.canDirectStream) && !hasDeliveryMetadata;
  if (cachedMediaInfo && cachedMediaInfo.videoCodec && cachedMediaInfo.videoCodec !== 'unknown' && cachedMediaInfo.container && !needsDeliveryRecheck) {
    if (!cachedMediaInfo.duration) {
      const dur = streamDurationCache.get(fileId) ||
        (metadataCache.get(fileId)?.data?.videoMediaMetadata?.durationMillis ? parseInt(metadataCache.get(fileId).data.videoMediaMetadata.durationMillis, 10) / 1000 : null);
      if (dur > 0) {
        cachedMediaInfo.duration = dur;
        streamDurationCache.set(fileId, dur);
      }
    }
    return res.json(cachedMediaInfo);
  }
  if (cachedMediaInfo) {
    // Older probe failures were cached as unknown media and could mask a later
    // successful probe after Drive credentials became available.
    mediaInfoCache.delete(fileId);
    if (scopedKey) mediaInfoCache.delete(scopedKey);
    audioTrackCache.delete(fileId);
    if (scopedKey) audioTrackCache.delete(scopedKey);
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
      container: 'mov,mp4,m4a,3gp,3g2,mj2',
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
        // format=format_name is required: isDirectContainer below reads
        // data.format.format_name. Without it every probe reported
        // canDirectStream=false, so even a plain H.264/AAC MP4 was forced
        // through FFmpeg (slow start, no browser byte-range seeking, every
        // seek re-buffered from scratch).
        '-show_entries', 'stream=index,codec_type,codec_name,channels,channel_layout,duration,width,height:format=format_name,duration,bit_rate:stream_tags=language,title',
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
          // An allowlist is used instead of a growing blacklist: anything the browser cannot
          // decode (mpeg1/mpeg2, mpeg4/divx, wmv, vc1, theora, rv, h263, flv, mjpeg, ...) must
          // be re-encoded, otherwise the remuxed stream plays silent/black or fails outright.
          const needsVideoTranscode = Boolean(videoStream) && !BROWSER_PLAYABLE_VIDEO_CODECS.includes(videoCodec);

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

          const width = Number(videoStream?.width) || 0;
          const height = Number(videoStream?.height) || 0;
          const formatBitrateKbps = parseFloat(data.format?.bit_rate) > 0
            ? Math.round(parseFloat(data.format.bit_rate) / 1000)
            : null;
          const bitrateKbps = formatBitrateKbps || estimateBitrateKbps({
            sizeBytes: fileSizeCache.get(fileId),
            durationSeconds: duration
          });
          const deliveryCeilingKbps = bitrateCeilingForDimensions(width, height, STREAM_MAX_OUTPUT_BITRATE_KBPS);
          // A source that cannot fit the host's delivery ceiling must go
          // through the bitrate-aware converter instead of a direct range
          // stream that will drain the client buffer.
          const fitsDeliveryCeiling = bitrateKbps === null || bitrateKbps <= deliveryCeilingKbps * 1.05;
          const canDirectStream = isDirectContainer && !needsVideoTranscode && hasDirectAudio && fitsDeliveryCeiling;

          const mediaData = {
            audioTracks: tracks,
            videoCodec,
            needsVideoTranscode,
            canDirectStream,
            duration: duration || null,
            container: formatName || 'unknown',
            width,
            height,
            bitrateKbps,
            deliveryCeilingKbps,
            maxOutputBitrateKbps: STREAM_MAX_OUTPUT_BITRATE_KBPS,
            // The exact manual tiers this host can deliver for this source, so
            // the player never offers a label the server cannot honor.
            qualityLevels: availableQualityTiers(width, height, STREAM_MAX_OUTPUT_BITRATE_KBPS)
          };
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

// Codecs no browser can decode inside <video>. Shared by the probe endpoint and
// the stream route so a remux never ships an undecodable video track.
const BROWSER_PLAYABLE_VIDEO_CODECS = ['h264', 'hevc', 'vp8', 'vp9', 'av1'];

// Legacy containers whose video track is practically never browser-decodable.
// Used before a probe exists so the first attempt already re-encodes instead
// of remuxing an undecodable track and having the player recover afterwards.
const VIDEO_TRANSCODE_CONTAINERS = [
  '.avi', '.wmv', '.asf', '.mpg', '.mpeg', '.mpe', '.m2v', '.vob',
  '.ogv', '.ogm', '.rm', '.rmvb', '.divx', '.flv', '.evo'
];

// Concurrency Limiter for Active Transcoding Sessions
const MAX_CONCURRENT_TRANSCODES = Math.max(1, parseInt(process.env.MAX_CONCURRENT_TRANSCODES || '3', 10) || 3);
const TRANSCODE_QUEUE_WAIT_MS = Math.max(0, parseInt(process.env.TRANSCODE_QUEUE_WAIT_MS || '8000', 10) || 0);
const TRANSCODE_RETRY_AFTER_SEC = Math.max(1, parseInt(process.env.TRANSCODE_RETRY_AFTER_SEC || '5', 10) || 5);
const HLS_SEGMENT_SECONDS = Math.max(2, parseInt(process.env.HLS_SEGMENT_SECONDS || '6', 10) || 6);
const HLS_MAX_SEGMENT_BYTES = Math.max(1024 * 1024, parseInt(process.env.HLS_MAX_SEGMENT_BYTES || String(64 * 1024 * 1024), 10) || (64 * 1024 * 1024));
// Home-host delivery ceiling. Default is deliberately below a typical home
// upload rate observed during debugging; operators on faster links should
// raise it to ~70-80% of their measured upload bandwidth.
const STREAM_MAX_OUTPUT_BITRATE_KBPS = resolveMaxOutputBitrateKbps(process.env);
const FFMPEG_STARTUP_TIMEOUT_MS = Math.max(1000, parseInt(process.env.FFMPEG_STARTUP_TIMEOUT_MS || '15000', 10) || 15000);
// A converted response that stops producing bytes must not stay open forever.
const FFMPEG_INACTIVITY_TIMEOUT_MS = Math.max(1000, parseInt(process.env.FFMPEG_INACTIVITY_TIMEOUT_MS || '15000', 10) || 15000);
const FFMPEG_BACKPRESSURE_TIMEOUT_MS = Math.max(5000, parseInt(process.env.STREAM_BACKPRESSURE_TIMEOUT_MS || '120000', 10) || 120000);
const STREAM_FAILURE_TTL_MS = 90 * 1000;

let activeTranscodes = 0;
const activeTranscodeSessions = new Set();
const transcodeWaiters = [];
const streamFailureRegistry = new Map();
// FFmpeg can only report "Server returned 403 Forbidden" for the loopback
// proxy. Keep the proxy's mapped Drive failure briefly so the outer converted
// stream can return the real cause instead of a generic TRANSCODE_FAILED 502.
const upstreamFailureByFile = new Map();
const UPSTREAM_FAILURE_TTL_MS = 30 * 1000;
const inFlightBitrateMetadata = new Map();

function recordUpstreamFailureForFile(fileId, failure) {
  if (!fileId || !failure) return;
  upstreamFailureByFile.set(fileId, { ...failure, at: Date.now() });
  if (upstreamFailureByFile.size > 100) {
    const now = Date.now();
    for (const [entryKey, entry] of upstreamFailureByFile.entries()) {
      if (now - entry.at > UPSTREAM_FAILURE_TTL_MS) upstreamFailureByFile.delete(entryKey);
    }
  }
}

function getRecentUpstreamFailureForFile(fileId) {
  const entry = upstreamFailureByFile.get(fileId);
  if (!entry) return null;
  if (Date.now() - entry.at > UPSTREAM_FAILURE_TTL_MS) {
    upstreamFailureByFile.delete(fileId);
    return null;
  }
  return entry;
}

function getTranscodeCapacity() {
  return {
    activeTranscodes,
    maxConcurrentTranscodes: MAX_CONCURRENT_TRANSCODES,
    availableTranscodes: Math.max(0, MAX_CONCURRENT_TRANSCODES - activeTranscodes),
    canWarmup: canWarmupNow()
  };
}

function canWarmupNow() {
  // A background warmup shares the host's upload and Drive throughput with
  // active playback. On a constrained link, starting it while any stream is
  // running is enough to drain the active client buffer, so only warm when the
  // host is idle. This keeps the feature without letting it starve playback.
  return MAX_CONCURRENT_TRANSCODES > 1 && activeTranscodes === 0;
}

function grantTranscodeSlot(isWarmup, metadata = null) {
  activeTranscodes++;
  const session = {
    id: crypto.randomBytes(6).toString('hex'),
    isWarmup: Boolean(isWarmup),
    mode: metadata?.mode || null,
    fileId: metadata?.fileId || null,
    replacementKey: metadata?.replacementKey || null,
    startedAt: Date.now(),
    cancel: null
  };
  activeTranscodeSessions.add(session);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeTranscodeSessions.delete(session);
    activeTranscodes = Math.max(0, activeTranscodes - 1);
    drainTranscodeWaiters();
  };

  return { ok: true, session, release };
}

function drainTranscodeWaiters() {
  while (transcodeWaiters.length > 0 && activeTranscodes < MAX_CONCURRENT_TRANSCODES) {
    const waiter = transcodeWaiters.shift();
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(grantTranscodeSlot(false, waiter.meta || null));
  }
}

function resolveProgressiveReplacementKey(req, fileId) {
  if (req?.query?.isWarmup === 'true') return null;
  const rawPid = typeof req?.query?.pid === 'string' && /^[a-zA-Z0-9_\-]{4,64}$/.test(req.query.pid)
    ? req.query.pid
    : '';
  let sessionKey = '';
  if (isMultiUserMode() && req?.session?.id) {
    sessionKey = `s:${req.session.id}`;
  } else {
    const deviceToken = getDeviceTokenFromRequest(req);
    if (deviceToken) sessionKey = `d:${hashDeviceToken(deviceToken)}`;
  }
  if (!sessionKey && !rawPid) return null;
  return `${sessionKey || 'local'}|${fileId}|${rawPid || '*'}`;
}

async function acquireTranscodeSlot({ isWarmup = false, waitMs = 0, mode = null, fileId = null, replacementKey = null } = {}) {
  const slotMeta = { mode, fileId, replacementKey };
  if (isWarmup) {
    // A warmup is background work. It must never share the host with an
    // active playback transcode, otherwise both compete for the same upload
    // and Drive throughput and the stream the user is watching buffers.
    if (activeTranscodes > 0) {
      return { ok: false, reason: 'foreground-active', ...getTranscodeCapacity() };
    }
    return grantTranscodeSlot(true, slotMeta);
  }

  // A seek, retry, or track switch from the same player/session supersedes its
  // earlier progressive stream immediately even if a reverse proxy delays close.
  if (replacementKey) {
    const superseded = [...activeTranscodeSessions]
      .filter(session => !session.isWarmup && session.mode === 'progressive' && session.replacementKey === replacementKey);
    for (const oldSession of superseded) {
      console.log(`[Transcode] Replacing superseded progressive session ${oldSession.id} for ${fileId || 'stream'}.`);
      try { oldSession.cancel?.('superseded-by-newer-request'); } catch {}
    }
  }

  if (activeTranscodes < MAX_CONCURRENT_TRANSCODES) {
    return grantTranscodeSlot(false, slotMeta);
  }

  // Foreground playback outranks background warmups. Cancel the newest warmup
  // so a Play request does not wait behind a preload that nobody is watching.
  const warmups = [...activeTranscodeSessions]
    .filter(session => session.isWarmup)
    .sort((a, b) => b.startedAt - a.startedAt);
  if (warmups.length > 0) {
    console.log(`[Transcode] Preempting background warmup ${warmups[0].id} for foreground playback.`);
    try { warmups[0].cancel?.('preempted-by-playback'); } catch {}
  }

  if (waitMs <= 0) {
    return { ok: false, reason: 'capacity', ...getTranscodeCapacity() };
  }

  const granted = await new Promise((resolve) => {
    const waiter = { resolve, timer: null, meta: slotMeta };
    waiter.timer = setTimeout(() => {
      const index = transcodeWaiters.indexOf(waiter);
      if (index >= 0) transcodeWaiters.splice(index, 1);
      resolve(null);
    }, waitMs);
    transcodeWaiters.push(waiter);
    // A preempted warmup may have released its slot before this waiter was queued.
    drainTranscodeWaiters();
  });

  if (granted) return granted;
  return { ok: false, reason: 'capacity', ...getTranscodeCapacity() };
}

function sendTranscodeCapacityError(res, { isWarmup = false, retryAfter = TRANSCODE_RETRY_AFTER_SEC } = {}) {
  const capacity = getTranscodeCapacity();
  const message = isWarmup
    ? 'Background transcode warmup skipped to reserve capacity for active playback.'
    : `The host transcoder is busy (${capacity.activeTranscodes}/${capacity.maxConcurrentTranscodes} slots in use). Retry in ${retryAfter} seconds.`;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Retry-After', String(retryAfter));
  res.setHeader('X-ErrorrTube-Error-Code', isWarmup ? 'WARMUP_SKIPPED' : 'TRANSCODER_BUSY');
  res.setHeader('X-ErrorrTube-Error-Message', message);
  try {
    return res.status(503).json({
      code: isWarmup ? 'WARMUP_SKIPPED' : 'TRANSCODER_BUSY',
      error: isWarmup ? 'Warmup skipped' : 'Transcoder busy',
      message,
      retryAfter,
      ...capacity,
      isWarmup
    });
  } catch {
    return;
  }
}

function getStreamFailureKey(req, fileId, mode = 'auto') {
  const scope = getScopedCacheKey(req, fileId);
  const isConvert = req.query.convert === 'true' ||
    req.query.audioTrack !== undefined ||
    req.query.transcodeVideo === 'true' ||
    getRequestedQualityHeight(req) > 0;
  const kind = mode === 'hls' ? 'hls' : (isConvert ? 'convert' : 'direct');
  const parts = [scope, kind, req.query.audioTrack || '', req.query.transcodeVideo || '', req.query.maxBitrate ? String(getRequestedOutputBitrateKbps(req)) : '', getRequestedQualityHeight(req) ? String(getRequestedQualityHeight(req)) : ''];
  // HLS manifest and segment requests must share one failure record so the
  // player's diagnostic HEAD can see a segment failure.
  if (kind !== 'hls') parts.push(req.query.ss || '');
  return parts.join('|');
}

function recordStreamFailure(key, info) {
  streamFailureRegistry.set(key, { ...info, at: Date.now() });
  if (streamFailureRegistry.size > 200) {
    const now = Date.now();
    for (const [entryKey, entry] of streamFailureRegistry.entries()) {
      if (now - entry.at > STREAM_FAILURE_TTL_MS) streamFailureRegistry.delete(entryKey);
    }
  }
}

function getRecentStreamFailure(key) {
  const entry = streamFailureRegistry.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > STREAM_FAILURE_TTL_MS) {
    streamFailureRegistry.delete(key);
    return null;
  }
  return entry;
}

function clearStreamFailure(key) {
  streamFailureRegistry.delete(key);
}

function applyStreamFailureHeaders(res, failure) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-ErrorrTube-Error-Code', failure.code || 'STREAM_FAILED');
  // HTTP header values cannot carry arbitrary Unicode. Keep the JSON body's
  // original message, but send a safe Latin-1/ASCII diagnostic header.
  const headerMessage = normalizeDriveMessage(failure.message)
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
  res.setHeader('X-ErrorrTube-Error-Message', headerMessage || 'The stream could not be started.');
  if (failure.upstreamStatus) {
    res.setHeader('X-ErrorrTube-Upstream-Status', String(failure.upstreamStatus));
  }
  if (failure.reason) res.setHeader('X-ErrorrTube-Drive-Reason', normalizeDriveReason(failure.reason));
  if (failure.retryAfter) res.setHeader('Retry-After', String(failure.retryAfter));
}

function resolvePlaybackFailureFromUpstream(fileId, fallbackFailure) {
  const upstream = getRecentUpstreamFailureForFile(fileId);
  if (!upstream || !upstream.status || upstream.status < 400) return fallbackFailure;
  const detail = upstream.reason ? ` (HTTP ${upstream.status} ${upstream.reason})` : ` (HTTP ${upstream.status})`;
  return {
    status: upstream.status,
    code: upstream.code || fallbackFailure.code,
    error: upstream.error || fallbackFailure.error,
    // The upstream message already describes the actionable condition. Do not
    // replace it with FFmpeg's unhelpful "Server returned 403 Forbidden".
    message: upstream.message || `The video source rejected playback${detail}.`,
    ...(upstream.reason ? { reason: upstream.reason } : {}),
    upstreamStatus: upstream.upstreamStatus || upstream.status,
    ...(upstream.retryAfter ? { retryAfter: upstream.retryAfter } : {})
  };
}

function sanitizeFfmpegDiagnostic(text) {
  if (!text) return '';
  const cleaned = sanitizeForLog(String(text))
    .replace(/https?:\/\/[^\s"']+/g, '[internal-url]')
    .replace(/Authorization:\s*[^\r\n]+/gi, 'Authorization: [REDACTED]')
    .replace(/X-ErrorrTube-Internal:\s*[^\r\n]+/gi, 'X-ErrorrTube-Internal: [REDACTED]')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = cleaned.split(/(?=\[|Error|Invalid|Failed|Unable|Conversion|Could not)/i).filter(Boolean);
  const useful = parts.filter(part => /error|invalid|failed|unable|conversion|could not|encoder|codec|stream|input|output/i.test(part));
  const selected = (useful.length ? useful : parts).slice(-3).join(' ');
  return selected.slice(0, 500);
}

function buildFfmpegInputArgs({ fileId, token, accountId, audioTrack, ss, accurateSeek = false }) {
  const args = [
    '-probesize', '1048576',
    '-analyzeduration', '1000000',
    '-fflags', '+fastseek+genpts+discardcorrupt',
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_delay_max', '2'
  ];

  if (ss > 0) {
    args.push('-ss', String(ss));
    if (!accurateSeek) args.push('-noaccurate_seek');
  }

  const proxyInputUrl = `http://127.0.0.1:${PORT}/api/drive-stream-proxy/${fileId}`;
  const ffmpegHeaders = [`X-ErrorrTube-Internal: ${internalStreamToken}`];
  if (token) ffmpegHeaders.push(`Authorization: Bearer ${token}`);
  if (accountId) ffmpegHeaders.push(`X-Account-Id: ${accountId}`);

  args.push(
    '-headers', ffmpegHeaders.join('\r\n') + '\r\n',
    '-i', proxyInputUrl,
    // Optional specifiers: a file with no video track (or no audio track)
    // must still play instead of failing with "Stream map matches no streams".
    '-map', '0:v:0?',
    '-map', `0:a:${audioTrack}?`,
    '-sn',
    '-dn'
  );
  return args;
}

function levelForDimensions(width, height) {
  const longest = Math.max(Number(width) || 0, Number(height) || 0);
  if (!longest) return '4.1';
  if (longest >= 3000) return '5.1';
  if (longest >= 1800) return '4.1';
  return '4.0';
}

function buildVideoEncoderArgs(encoder, { forHls = false, targetKbps = null, width = 0, height = 0, scaleWidth = 0, scaleHeight = 0 } = {}) {
  // H.264 encoders require even dimensions. Some source files (for example
  // 853x480) are odd-sized and otherwise fail before producing any packets.
  const outputWidth = Number(scaleWidth) > 0 ? Math.round(Number(scaleWidth)) : 0;
  const outputHeight = Number(scaleHeight) > 0 ? Math.round(Number(scaleHeight)) : 0;
  const evenDimensions = outputWidth && outputHeight
    ? ['-vf', `scale=${outputWidth}:${outputHeight}`]
    : ['-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2'];
  const requested = Number(targetKbps);
  const capKbps = Number.isFinite(requested) && requested > 0 ? Math.round(requested) : null;
  const rateArgs = capKbps ? ['-maxrate', `${capKbps}k`, '-bufsize', `${capKbps * 2}k`] : [];
  const level = levelForDimensions(outputWidth || width, outputHeight || height);
  const profileArgs = forHls
    ? ['-profile:v', 'main', '-level', level]
    : ['-profile:v', 'high', '-level', level];

  if (encoder === 'h264_mf') {
    // Media Foundation rejects the -profile option, so limit it through the
    // rate control target and its own VBV bounds instead.
    return [
      ...evenDimensions,
      '-c:v', 'h264_mf',
      // Do not set -scenario/-rate_control on the Media Foundation encoder.
      // On the Windows host used here those options either emit no packets at
      // all (live_streaming) or stall after ~20s (ld_vbr/cbr). The default
      // rate-control path plus an explicit -b:v/-maxrate ceiling starts in a
      // few seconds and keeps producing packets.
      '-b:v', `${capKbps || 4000}k`,
      ...rateArgs,
      '-pix_fmt', 'yuv420p'
    ];
  }
  if (encoder === 'h264_qsv') {
    return [
      ...evenDimensions,
      '-c:v', 'h264_qsv',
      '-preset', 'veryfast',
      '-g', '48',
      '-global_quality', '25',
      ...rateArgs,
      '-pix_fmt', 'nv12',
      ...profileArgs
    ];
  }
  if (encoder === 'h264_nvenc') {
    return [
      ...evenDimensions,
      '-c:v', 'h264_nvenc',
      '-preset', 'p1',
      '-tune', 'ull',
      '-g', '48',
      '-cq', '26',
      ...rateArgs,
      '-pix_fmt', 'yuv420p',
      ...profileArgs
    ];
  }
  return [
    ...evenDimensions,
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-tune', 'zerolatency',
    '-g', '48',
    '-keyint_min', '24',
    '-threads', '0',
    '-crf', '26',
    ...rateArgs,
    '-pix_fmt', 'yuv420p',
    ...profileArgs
  ];
}

function buildAudioEncoderArgs() {
  return ['-c:a', 'aac', '-ac', '2', '-b:a', '192k'];
}

function buildAudioFilters({ boost, audioDelay, keepInputStart = false }) {
  const filters = [];
  if (audioDelay !== 0) {
    const delayMs = Math.round(audioDelay * 1000);
    if (delayMs > 0) {
      // `all=1` delays every channel uniformly (mono, stereo, 5.1/7.1) before
      // downmixing so center dialogue stays aligned with L/R.
      filters.push(`adelay=${delayMs}:all=1`);
    } else if (delayMs < 0) {
      filters.push(`atrim=start=${Math.abs(audioDelay)}`);
      filters.push('asetpts=PTS-STARTPTS');
    }
  }
  // Keep converted audio on the input timestamp clock. The old async=1 limit
  // allowed only one sample/second of correction, which is too small to fix
  // drift in sources with imperfect timestamps. first_pts=0 also makes a late
  // audio start explicit so the video and audio retain their relative offset.
  //
  // Exception: a stream-copy seek keeps the pre-seek keyframe segment in the
  // copied video, and the input-shifted audio for that segment carries a
  // negative PTS. first_pts=0 would DROP those samples, so the accurately
  // trimmed audio and the copied video would disagree by the whole keyframe
  // gap (fixed lip-sync desync after every converted seek/resume). There the
  // audio must keep its input start so both streams shift together at the
  // muxer.
  filters.push(keepInputStart ? 'aresample=async=1000' : 'aresample=async=1000:first_pts=0');
  if (boost > 1) filters.push(`volume=${boost}`);
  return filters;
}

function buildProgressiveArgs({ fileId, token, accountId, audioTrack, ss, boost, audioDelay, shouldTranscodeVideo, isHevc, encoder, targetKbps = null, width = 0, height = 0, scaleWidth = 0, scaleHeight = 0 }) {
  // Seek accuracy depends on whether the video is decoded:
  // - Transcoded video is decoded frame by frame, so accurate seek can discard
  //   the pre-seek keyframe segment and output time 0 is the requested ss.
  // - Stream-copied video cannot discard anything: it starts at the previous
  //   keyframe (ss - keyframeGap) no matter what. The audio must then keep the
  //   same pre-seek segment (-noaccurate_seek, and no first_pts=0 trim in
  //   buildAudioFilters). Trimming audio to ss while the video still carries
  //   the pre-keyframe frames shifted the lips by the whole keyframe gap —
  //   the fixed A/V desync reported on converted APK playback after a seek
  //   or resume. Both streams then shift together at the muxer instead.
  const args = buildFfmpegInputArgs({ fileId, token, accountId, audioTrack, ss, accurateSeek: shouldTranscodeVideo });

  if (shouldTranscodeVideo) {
    args.push(
      ...buildVideoEncoderArgs(encoder, { forHls: false, targetKbps, width, height, scaleWidth, scaleHeight }),
      '-fps_mode:v', 'passthrough'
    );
  } else {
    // Do not add dump_extra here. It injects Annex-B parameter sets into each
    // copied H.264 packet, and the fragmented MP4 muxer then emits invalid NAL
    // sizes; browsers download bytes but cannot decode a frame (readyState
    // stays at HAVE_METADATA and playback stalls). The MP4 muxer writes the
    // extradata itself, so a plain stream copy is correct.
    args.push('-c:v', 'copy');
    if (isHevc) args.push('-tag:v', 'hvc1');
  }

  args.push(...buildAudioEncoderArgs());
  const filters = buildAudioFilters({ boost, audioDelay, keepInputStart: !shouldTranscodeVideo && ss > 0 });
  if (filters.length) args.push('-af', filters.join(','));

  args.push(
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
  return args;
}

function buildHlsSegmentArgs({ fileId, token, accountId, audioTrack, start, duration, tsOffset, boost, audioDelay, encoder, targetKbps = null, width = 0, height = 0, scaleWidth = 0, scaleHeight = 0 }) {
  const args = buildFfmpegInputArgs({ fileId, token, accountId, audioTrack, ss: start, accurateSeek: true });
  args.push('-t', String(duration));
  // HLS segments are always H.264/AAC so iPad Safari has one predictable
  // delivery format, even when the source video could be copied.
  args.push(
    ...buildVideoEncoderArgs(encoder, { forHls: true, targetKbps, width, height, scaleWidth, scaleHeight }),
    '-fps_mode:v', 'passthrough'
  );
  args.push(...buildAudioEncoderArgs());
  const filters = buildAudioFilters({ boost, audioDelay });
  if (filters.length) args.push('-af', filters.join(','));
  args.push(
    '-muxpreload', '0',
    '-muxdelay', '0',
    '-output_ts_offset', String(tsOffset),
    '-f', 'mpegts',
    'pipe:1'
  );
  return args;
}

function runFfmpegToBuffer(args, { maxBytes, validate, timeoutMs = 30000, onSpawn, onStderr, res } = {}) {
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, reason: 'spawn-error', stderr: err.message });
      return;
    }
    if (onSpawn) onSpawn(proc);

    const chunks = [];
    let size = 0;
    let stderr = '';
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (res) res.removeListener('close', onResClose);
      resolve(result);
    };
    const kill = () => {
      try { proc.kill('SIGKILL'); } catch {}
    };
    const onResClose = () => {
      if (res && !res.writableEnded) {
        kill();
        finish({ ok: false, reason: 'client-closed', clientGone: true });
      }
    };
    if (res) res.on('close', onResClose);

    const timer = setTimeout(() => {
      kill();
      finish({ ok: false, reason: 'timeout', stderr });
    }, timeoutMs);

    proc.stdout.on('data', (chunk) => {
      if (settled) return;
      if (size + chunk.length > maxBytes) {
        kill();
        finish({ ok: false, reason: 'too-large', stderr });
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-16384);
      if (onStderr) onStderr(chunk.toString());
    });
    proc.on('error', (err) => finish({ ok: false, reason: 'spawn-error', stderr: err.message }));
    proc.on('close', (code) => {
      if (settled) return;
      const buffer = Buffer.concat(chunks);
      if (code === 0 && buffer.length > 0 && (!validate || validate(buffer))) {
        finish({ ok: true, buffer });
      } else {
        finish({ ok: false, reason: `exit-${code}`, stderr, buffer });
      }
    });
  });
}


async function resolveStreamCredentials(req) {
  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
  } else {
    token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || sharedSession.accessToken;
    apiKey = sharedSession.apiKey;
    if ((!token || expiredTokens.has(token)) && sharedSession.refreshToken) {
      try {
        const refreshed = await refreshAccessTokenWithGoogle();
        if (refreshed) token = refreshed;
      } catch (e) {
        console.warn('Auto-refresh token during stream setup failed:', e.message);
      }
    }
  }

  return { token, apiKey };
}

async function probeMediaDuration({ req, fileId, token }) {
  const queryDur = parseFloat(req?.query?.dur || req?.query?.duration || '0');
  if (Number.isFinite(queryDur) && queryDur > 0) {
    streamDurationCache.set(fileId, queryDur);
    return queryDur;
  }

  const cachedDuration = streamDurationCache.get(fileId);
  if (cachedDuration > 0) return cachedDuration;

  const cached = mediaInfoCache.get(fileId);
  if (cached?.duration > 0) {
    streamDurationCache.set(fileId, cached.duration);
    return cached.duration;
  }

  const meta = metadataCache.get(fileId)?.data;
  const metaDuration = meta?.videoMediaMetadata?.durationMillis
    ? parseInt(meta.videoMediaMetadata.durationMillis, 10) / 1000
    : 0;
  if (Number.isFinite(metaDuration) && metaDuration > 0) {
    streamDurationCache.set(fileId, metaDuration);
    return metaDuration;
  }

  if (fileId.startsWith('demo-')) {
    const demo = DEMO_VIDEOS.find(item => item.id === fileId);
    const demoDuration = demo?.videoMediaMetadata?.durationMillis
      ? parseInt(demo.videoMediaMetadata.durationMillis, 10) / 1000
      : 0;
    return Number.isFinite(demoDuration) && demoDuration > 0 ? demoDuration : 0;
  }

  // Fast lightweight Drive API metadata lookup for video duration before resorting to proxy probe
  if (!fileId.startsWith('demo-') && (token || sharedSession.apiKey)) {
    try {
      const metaHeaders = {};
      if (token) metaHeaders.Authorization = `Bearer ${token}`;
      const metaParams = { fields: 'videoMediaMetadata(durationMillis)', supportsAllDrives: true };
      if (sharedSession.apiKey) metaParams.key = sharedSession.apiKey;
      const metaRes = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${fileId}`, {
        headers: metaHeaders,
        params: metaParams,
        timeout: 5000
      });
      const driveDur = metaRes.data?.videoMediaMetadata?.durationMillis
        ? parseInt(metaRes.data.videoMediaMetadata.durationMillis, 10) / 1000
        : 0;
      if (Number.isFinite(driveDur) && driveDur > 0) {
        streamDurationCache.set(fileId, driveDur);
        return driveDur;
      }
    } catch {
      // Fall through to ffprobe proxy probe
    }
  }

  const headers = [`X-ErrorrTube-Internal: ${internalStreamToken}`];
  if (token) headers.push(`Authorization: Bearer ${token}`);
  if (req?.accountId) headers.push(`X-Account-Id: ${req.accountId}`);
  const proxyUrl = `http://127.0.0.1:${PORT}/api/drive-stream-proxy/${fileId}`;

  return await new Promise((resolve) => {
    execFile(ffprobePath, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      '-headers', headers.join('\r\n') + '\r\n',
      proxyUrl
    ], { timeout: 10000 }, (err, stdout) => {
      if (err) return resolve(0);
      const duration = parseFloat(String(stdout).trim());
      if (Number.isFinite(duration) && duration > 0) {
        streamDurationCache.set(fileId, duration);
        resolve(duration);
      } else {
        resolve(0);
      }
    });
  });
}

async function resolveSourcePlaybackInfo({ fileId, token = null, apiKey = null, cachedMedia = null } = {}) {
  const cachedMeta = metadataCache.get(fileId)?.data;
  let sizeBytes = Number(fileSizeCache.get(fileId)) || Number(cachedMeta?.size) || null;
  let durationSeconds = Number(cachedMedia?.duration) > 0
    ? Number(cachedMedia.duration)
    : (Number(streamDurationCache.get(fileId)) > 0
      ? Number(streamDurationCache.get(fileId))
      : (Number(cachedMeta?.videoMediaMetadata?.durationMillis) > 0
        ? Number(cachedMeta.videoMediaMetadata.durationMillis) / 1000
        : null));
  let width = Number(cachedMedia?.width) || Number(cachedMeta?.videoMediaMetadata?.width) || 0;
  let height = Number(cachedMedia?.height) || Number(cachedMeta?.videoMediaMetadata?.height) || 0;
  let bitrateKbps = Number(cachedMedia?.bitrateKbps) > 0 ? Math.round(Number(cachedMedia.bitrateKbps)) : null;

  if ((!bitrateKbps || !width || !height) && (token || apiKey)) {
    let pending = inFlightBitrateMetadata.get(fileId);
    if (!pending) {
      const params = {
        fields: 'id,name,size,videoMediaMetadata(durationMillis,width,height)',
        supportsAllDrives: true
      };
      if (apiKey) params.key = apiKey;
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      pending = axios.get(`${GOOGLE_DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`, {
        headers,
        params,
        httpsAgent: sharedHttpsAgent,
        httpAgent: sharedHttpAgent,
        timeout: 5000
      }).then((response) => response.data || null).catch(() => null).finally(() => {
        inFlightBitrateMetadata.delete(fileId);
      });
      inFlightBitrateMetadata.set(fileId, pending);
    }
    const metadata = await pending;
    if (metadata) {
      metadataCache.set(fileId, { data: metadata, timestamp: Date.now() });
      if (Number(metadata.size) > 0) {
        sizeBytes = Number(metadata.size);
        fileSizeCache.set(fileId, sizeBytes);
      }
      const metaDuration = Number(metadata.videoMediaMetadata?.durationMillis) / 1000;
      if (Number.isFinite(metaDuration) && metaDuration > 0) {
        durationSeconds = metaDuration;
        streamDurationCache.set(fileId, metaDuration);
      }
      width = width || Number(metadata.videoMediaMetadata?.width) || 0;
      height = height || Number(metadata.videoMediaMetadata?.height) || 0;
    }
  }

  bitrateKbps = bitrateKbps || estimateBitrateKbps({ sizeBytes, durationSeconds });
  return { bitrateKbps, width, height, durationSeconds, sizeBytes };
}

function getRequestedOutputBitrateKbps(req) {
  const parsed = Number.parseFloat(req?.query?.maxBitrate);
  if (!Number.isFinite(parsed) || parsed <= 0) return STREAM_MAX_OUTPUT_BITRATE_KBPS;
  return Math.min(STREAM_MAX_OUTPUT_BITRATE_KBPS, Math.max(400, Math.round(parsed)));
}

/**
 * A manual Quality choice arrives as quality=720. Only exact offered tiers
 * are honored; anything else falls back to Auto instead of inventing a size.
 */
function getRequestedQualityHeight(req) {
  const parsed = Number.parseInt(req?.query?.quality, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  const tier = QUALITY_TIERS.find((entry) => entry.maxHeight === parsed);
  return tier ? tier.maxHeight : 0;
}

function buildHlsManifest({ duration, ss, audioTrack, transcodeVideo, boost, audioDelay, isWarmup, maxBitrate = null, qualityHeight = 0 }) {
  const start = Math.max(0, Math.min(ss, Math.max(0, duration - 0.05)));
  const remaining = Math.max(0.5, duration - start);
  const segmentCount = Math.max(1, Math.ceil(remaining / HLS_SEGMENT_SECONDS));

  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-TARGETDURATION:${Math.ceil(HLS_SEGMENT_SECONDS + 1)}`,
    '#EXT-X-MEDIA-SEQUENCE:0'
  ];

  const baseParams = new URLSearchParams();
  baseParams.set('audioTrack', String(audioTrack));
  baseParams.set('base', start.toFixed(3));
  if (transcodeVideo) baseParams.set('transcodeVideo', 'true');
  if (boost > 1) baseParams.set('boost', String(boost));
  if (audioDelay !== 0) baseParams.set('audioDelay', String(audioDelay));
  if (isWarmup) baseParams.set('isWarmup', 'true');
  if (Number.isFinite(Number(maxBitrate)) && Number(maxBitrate) > 0) baseParams.set('maxBitrate', String(Math.round(Number(maxBitrate))));
  if (Number.isFinite(Number(qualityHeight)) && Number(qualityHeight) > 0) baseParams.set('quality', String(Math.round(Number(qualityHeight))));

  for (let index = 0; index < segmentCount; index++) {
    const segmentStart = start + index * HLS_SEGMENT_SECONDS;
    const segmentDuration = Math.min(HLS_SEGMENT_SECONDS, duration - segmentStart);
    if (segmentDuration <= 0.05) break;
    const params = new URLSearchParams(baseParams);
    params.set('start', segmentStart.toFixed(3));
    params.set('dur', segmentDuration.toFixed(3));
    lines.push(`#EXTINF:${segmentDuration.toFixed(3)},`);
    lines.push(`hls/${index}.ts?${params.toString()}`);
  }

  lines.push('#EXT-X-ENDLIST');
  return lines.join('\n') + '\n';
}

async function handleConvertedHead(req, res, fileId, mode) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Retry-After, X-ErrorrTube-Error-Code, X-ErrorrTube-Error-Message, X-ErrorrTube-Upstream-Status, X-ErrorrTube-Drive-Reason, X-ErrorrTube-Transcode-Mode');

  if (!fileId.startsWith('demo-')) {
    let credentials;
    try {
      credentials = await resolveStreamCredentials(req);
    } catch (err) {
      res.setHeader('X-ErrorrTube-Error-Code', 'AUTH_CHECK_FAILED');
      res.setHeader('X-ErrorrTube-Error-Message', 'The host could not verify Google Drive credentials.');
      return res.status(500).end();
    }
    if (!credentials.token && !credentials.apiKey) {
      res.setHeader('X-ErrorrTube-Auth-Error', 'DRIVE_SESSION_REQUIRED');
      res.setHeader('X-ErrorrTube-Error-Code', 'DRIVE_SESSION_REQUIRED');
      res.setHeader('X-ErrorrTube-Error-Message', 'Google Drive authentication required.');
      return res.status(401).end();
    }
  }

  const key = getStreamFailureKey(req, fileId, mode);
  const recentFailure = getRecentStreamFailure(key);
  if (recentFailure) {
    applyStreamFailureHeaders(res, recentFailure);
    return res.status(recentFailure.status || 502).end();
  }

  // HLS manifests do not consume a transcode slot; only the segment requests
  // do. Do not reject a manifest HEAD just because playback slots are busy.
  if (mode !== 'hls') {
    const capacity = getTranscodeCapacity();
    if (capacity.activeTranscodes >= capacity.maxConcurrentTranscodes) {
      const message = `The host transcoder is busy (${capacity.activeTranscodes}/${capacity.maxConcurrentTranscodes} slots in use). Retry in ${TRANSCODE_RETRY_AFTER_SEC} seconds.`;
      res.setHeader('Retry-After', String(TRANSCODE_RETRY_AFTER_SEC));
      res.setHeader('X-ErrorrTube-Error-Code', 'TRANSCODER_BUSY');
      res.setHeader('X-ErrorrTube-Error-Message', message);
      return res.status(503).end();
    }
  }

  res.setHeader('Content-Type', mode === 'hls' ? 'application/vnd.apple.mpegurl' : 'video/mp4');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('X-ErrorrTube-Transcode-Mode', mode);
  return res.status(200).end();
}

async function streamConvertedProgressive({ req, res, fileId, token, apiKey = null, audioTrack, ss, boost, audioDelay, shouldTranscodeVideo, isHevc, cachedMedia, isWarmup, qualityHeight = null }) {
  const key = getStreamFailureKey(req, fileId, 'convert');
  const replacementKey = resolveProgressiveReplacementKey(req, fileId);
  const slot = await acquireTranscodeSlot({
    isWarmup,
    waitMs: isWarmup ? 0 : TRANSCODE_QUEUE_WAIT_MS,
    mode: 'progressive',
    fileId,
    replacementKey
  });

  if (!slot.ok) {
    if (!isWarmup) {
      recordStreamFailure(key, {
        status: 503,
        code: 'TRANSCODER_BUSY',
        message: `The host transcoder is busy (${slot.activeTranscodes}/${slot.maxConcurrentTranscodes} slots in use). Retry in ${TRANSCODE_RETRY_AFTER_SEC} seconds.`,
        retryAfter: TRANSCODE_RETRY_AFTER_SEC
      });
    }
    return sendTranscodeCapacityError(res, { isWarmup });
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    slot.release();
  };

  let currentProc = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (currentProc) {
      try { currentProc.stdout?.destroy(); } catch {}
      try { currentProc.stderr?.destroy(); } catch {}
      try { currentProc.kill('SIGKILL'); } catch {}
    }
    release();
  };

  const onResClose = () => {
    if (!res.writableEnded) cleanup();
  };
  res.on('close', onResClose);
  res.on('error', cleanup);
  res.on('finish', cleanup);

  slot.session.cancel = (reason) => {
    console.log(`[Transcode] Cancelling progressive session ${slot.session.id}: ${reason || 'preempted'}.`);
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      try { res.destroy(); } catch {}
    }
  };

  if (res.destroyed) {
    cleanup();
    return;
  }

  try {
    let effectiveSs = ss;
    if (cachedMedia?.duration && effectiveSs >= cachedMedia.duration) {
      effectiveSs = Math.max(0, cachedMedia.duration - 2);
    } else if (effectiveSs > 86400 * 2) {
      effectiveSs = 0;
    }

    const sourceInfo = await resolveSourcePlaybackInfo({ fileId, token, apiKey, cachedMedia });
    if (cleaned || res.destroyed) return;
    const sourceBitrateKbps = sourceInfo.bitrateKbps;
    const sourceWidth = sourceInfo.width;
    const sourceHeight = sourceInfo.height;
    const delivery = planVideoDelivery({
      sourceBitrateKbps,
      width: sourceWidth,
      height: sourceHeight,
      maxOutputKbps: getRequestedOutputBitrateKbps(req),
      forceTranscode: shouldTranscodeVideo,
      qualityHeight: qualityHeight || 0
    });
    const encodeVideo = shouldTranscodeVideo || (
      Boolean(sourceWidth && sourceHeight) && delivery.mode === 'transcode'
    );
    const targetKbps = delivery.targetKbps;
    const outputSize = !encodeVideo
      ? { width: 0, height: 0 }
      : (qualityHeight
        ? outputDimensionsForQuality(sourceWidth, sourceHeight, qualityHeight)
        : outputDimensionsForBitrate(sourceWidth, sourceHeight, targetKbps));

    if (shouldTranscodeVideo) {
      console.log(`[Stream] Transcoding visual frames to H.264 for file: ${fileId} using encoder: ${hardwareVideoEncoder} at ${targetKbps || 'automatic'} kbps (${delivery.reason}).`);
    } else if (qualityHeight) {
      console.log(`[Stream] Re-encoding ${fileId} at the requested quality (${outputSize.height || qualityHeight}p, ${targetKbps} kbps).`);
    } else if (encodeVideo) {
      console.log(`[Stream] Re-encoding ${fileId} from ~${sourceBitrateKbps} kbps to ${targetKbps} kbps so playback fits the delivery ceiling (${delivery.ceilingKbps} kbps).`);
    }

    const encoders = encodeVideo
      ? (hardwareVideoEncoder !== 'libx264' ? [hardwareVideoEncoder, 'libx264'] : ['libx264'])
      : [null];
    let lastFailure = null;

    for (const encoder of encoders) {
      if (cleaned) return;
      const args = buildProgressiveArgs({
        fileId,
        token,
        accountId: req.accountId,
        audioTrack,
        ss: effectiveSs,
        boost,
        audioDelay,
        shouldTranscodeVideo: encodeVideo,
        isHevc,
        encoder,
        targetKbps,
        width: outputSize.width || sourceWidth,
        height: outputSize.height || sourceHeight,
        scaleWidth: outputSize.width,
        scaleHeight: outputSize.height
      });

      const result = await runProgressiveAttempt({
        command: ffmpegPath,
        args,
        res,
        spawn,
        onSpawn: (proc) => { currentProc = proc; },
        onStderr: (text) => {
          if (token && text.includes('401 Unauthorized')) expiredTokens.add(token);
        },
        startupTimeoutMs: FFMPEG_STARTUP_TIMEOUT_MS,
        inactivityTimeoutMs: FFMPEG_INACTIVITY_TIMEOUT_MS,
        backpressureTimeoutMs: FFMPEG_BACKPRESSURE_TIMEOUT_MS,
        // A terminal attempt must release its transcode slot immediately, even
        // while the response teardown is still in flight.
        onTerminal: () => cleanup()
      });

      if (result.ok) {
        clearStreamFailure(key);
        return;
      }

      lastFailure = result;
      if (result.clientGone || cleaned || res.destroyed) return;

      if (res.headersSent) {
        const message = sanitizeFfmpegDiagnostic(result.stderr) || `FFmpeg stopped after the media response started (${result.reason || 'unknown'}).`;
        console.warn(`[Stream] Converted stream ended for ${fileId} (${result.reason || 'unknown'}): ${message}`);
        recordStreamFailure(key, { status: 502, code: 'TRANSCODE_FAILED', message });
        cleanup();
        return;
      }

      if (encoder && encoder !== 'libx264') {
        console.warn(`[Stream] Encoder ${encoder} failed for ${fileId}; retrying with software libx264. ${sanitizeFfmpegDiagnostic(result.stderr)}`);
      }
    }

    if (cleaned || res.destroyed) return;

    const message = sanitizeFfmpegDiagnostic(lastFailure?.stderr) ||
      `FFmpeg could not start the converted stream (${lastFailure?.reason || 'unknown'}).`;
    const failure = resolvePlaybackFailureFromUpstream(fileId, {
      status: 502,
      code: 'TRANSCODE_FAILED',
      error: 'Transcode failed',
      message
    });
    recordStreamFailure(key, failure);
    applyStreamFailureHeaders(res, failure);
    if (!res.headersSent) {
      try {
        res.status(failure.status).json({
          code: failure.code,
          error: failure.error,
          message: failure.message,
          ...(failure.reason ? { reason: failure.reason } : {}),
          ...(failure.upstreamStatus ? { upstreamStatus: failure.upstreamStatus } : {})
        });
      } catch {}
    }
  } finally {
    cleanup();
    res.removeListener('close', onResClose);
  }
}

// 9. Video Streaming Gateway with HTTP 206 Partial Content & Multi-Audio Converter
app.use('/api/stream', async (req, res, next) => {
  const range = req.headers.range || '-';
  const authKind = (req.headers.cookie?.includes('errorrtube_session=') || req.headers.cookie?.includes('errorrtube_device=')) ? 'session-cookie' : (req.headers.authorization ? 'authorization-header' : 'none');
  const fileId = req.path.split('/').pop();
  console.log(`[Stream Request] method=${req.method} file=${fileId} range="${range}" auth=${authKind} host="${req.headers['x-forwarded-host'] || req.headers.host || ''}" origin="${req.headers.origin || ''}"`);
  res.on('finish', () => console.log(`[Stream Response] status=${res.statusCode} file=${fileId} range="${range}" content-range="${res.getHeader('Content-Range') || '-'}" content-length="${res.getHeader('Content-Length') || '-'}" accept-ranges="${res.getHeader('Accept-Ranges') || '-'}`));

  const requestedFileId = req.path.split('/').filter(Boolean)[0] || '';
  if (requestedFileId && !requestedFileId.startsWith('demo-') && isAuthorizedDeviceOrLocal(req).authorized && !isMultiverseAllowed(req)) {
    try {
      if (!(await canAccessMultiverseAsset(req, res, requestedFileId))) return;
    } catch (err) {
      if (protectedMultiverseIds.has(requestedFileId)) return sendMultiverseDenied(res);
      console.warn('[Multiverse] Stream access check warning:', err.message);
    }
  }
  next();
});

app.head('/api/stream/:fileId/hls.m3u8', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return res.status(400).end();
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) return res.status(403).end();
  return handleConvertedHead(req, res, fileId, 'hls');
});

app.head('/api/stream/:fileId', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return res.status(400).end();
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) return res.status(403).end();

  // A converted GET can fail before the browser receives any media. The
  // player's diagnostic HEAD must report that real failure (or current
  // capacity), not probe the original Drive source and return a misleading 206.
  const requestsConversion = req.query.convert === 'true' ||
    req.query.audioTrack !== undefined ||
    req.query.transcodeVideo === 'true' ||
    getRequestedQualityHeight(req) > 0;
  if (requestsConversion) {
    return handleConvertedHead(req, res, fileId, 'convert');
  }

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
      const library = await getSharedLibraryCredentials();
      token = library.token;
      apiKey = library.apiKey;
    } else {
      apiKey = sharedSession.apiKey;
      token = sharedSession.accessToken && !expiredTokens.has(sharedSession.accessToken) ? sharedSession.accessToken : null;
      if (!token && !apiKey && sharedSession.refreshToken) token = await refreshAccessTokenWithGoogle();
    }
    if (!token && !apiKey) {
      res.setHeader('X-ErrorrTube-Auth-Error', isMultiUserMode() ? 'LIBRARY_SOURCE_UNAVAILABLE' : 'DRIVE_SESSION_REQUIRED');
      const guidance = isMultiUserMode() ? getLibraryGuidance(req) : null;
      return res.status(isMultiUserMode() ? 503 : 401).json({
        code: isMultiUserMode() ? 'LIBRARY_SOURCE_UNAVAILABLE' : 'DRIVE_SESSION_REQUIRED',
        message: guidance ? guidance.message : 'Google Drive authentication required.',
        ...(guidance ? {
          libraryState: guidance.state,
          libraryAction: guidance.action,
          libraryOwnerActionRequired: guidance.ownerActionRequired
        } : {})
      });
    }
    driveUrl = `${GOOGLE_DRIVE_API_BASE}/files/${fileId}?alt=media&supportsAllDrives=true`;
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
    upstreamFailureByFile.delete(fileId);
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
    const failure = {
      status: mapped.status,
      code: mapped.body.code,
      error: mapped.body.error,
      message: mapped.body.message,
      ...(mapped.body.reason ? { reason: mapped.body.reason } : {}),
      ...(mapped.body.upstreamStatus ? { upstreamStatus: mapped.body.upstreamStatus } : {})
    };
    recordUpstreamFailureForFile(fileId, failure);
    applyStreamFailureHeaders(res, failure);
    if (mapped.status === 401) res.setHeader('X-ErrorrTube-Auth-Error', 'GOOGLE_DRIVE_AUTH_REQUIRED');
    return res.status(mapped.status).json(mapped.body);
  } finally {
    abortController.abort();
  }
});

// Authenticated HLS manifest for iPad Safari. Manifest and segment URLs stay
// on the same origin and use the existing paired-device cookie.
app.get('/api/stream/:fileId/hls.m3u8', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Retry-After, X-ErrorrTube-Error-Code, X-ErrorrTube-Error-Message, X-ErrorrTube-Upstream-Status, X-ErrorrTube-Drive-Reason, X-ErrorrTube-Transcode-Mode');
  if (!requireDeviceOrLocal(req, res)) return;

  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return res.status(400).end();
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) return res.status(403).end();

  const key = getStreamFailureKey(req, fileId, 'hls');
  const { token, apiKey } = await resolveStreamCredentials(req);
  if (res.destroyed) return;
  if (!fileId.startsWith('demo-') && !token && !apiKey) {
    res.setHeader('X-ErrorrTube-Auth-Error', 'DRIVE_SESSION_REQUIRED');
    const guidance = getLibraryGuidance(req);
    return res.status(503).json({
      code: 'LIBRARY_SOURCE_UNAVAILABLE',
      message: guidance.message,
      libraryState: guidance.state,
      libraryAction: guidance.action,
      libraryOwnerActionRequired: guidance.ownerActionRequired
    });
  }

  const duration = await probeMediaDuration({ req, fileId, token });
  if (res.destroyed) return;
  if (!(duration > 0)) {
    const failure = resolvePlaybackFailureFromUpstream(fileId, {
      status: 502,
      code: 'HLS_DURATION_UNAVAILABLE',
      error: 'HLS unavailable',
      message: 'The host could not determine this video\'s duration for HLS playback.'
    });
    recordStreamFailure(key, failure);
    applyStreamFailureHeaders(res, failure);
    return res.status(failure.status).json({
      code: failure.code,
      error: failure.error,
      message: failure.message,
      ...(failure.reason ? { reason: failure.reason } : {}),
      ...(failure.upstreamStatus ? { upstreamStatus: failure.upstreamStatus } : {})
    });
  }

  const audioTrack = Math.max(0, parseInt(req.query.audioTrack || '0', 10) || 0);
  const rawSs = parseFloat(req.query.ss || '0');
  const ss = (Number.isFinite(rawSs) && rawSs > 0) ? rawSs : 0;
  const rawBoost = parseFloat(req.query.boost || '1.0');
  const boost = (Number.isFinite(rawBoost) && rawBoost >= 0.1 && rawBoost <= 3.0) ? rawBoost : 1.0;
  const rawDelay = parseFloat(req.query.audioDelay || '0');
  const audioDelay = (Number.isFinite(rawDelay) && Math.abs(rawDelay) <= 10) ? rawDelay : 0;
  const transcodeVideo = req.query.transcodeVideo === 'true';
  const isWarmup = req.query.isWarmup === 'true';

  const manifest = buildHlsManifest({
    duration,
    ss,
    audioTrack,
    transcodeVideo,
    boost,
    audioDelay,
    isWarmup,
    maxBitrate: req.query.maxBitrate ? getRequestedOutputBitrateKbps(req) : null,
    qualityHeight: getRequestedQualityHeight(req)
  });

  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('X-ErrorrTube-Transcode-Mode', 'hls');
  return res.status(200).send(manifest);
});

app.head('/api/stream/:fileId/hls/:segment', async (req, res) => {
  if (!requireDeviceOrLocal(req, res)) return;
  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return res.status(400).end();
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) return res.status(403).end();
  // A segment HEAD must not start an FFmpeg process just to discover it exists.
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'video/mp2t');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('X-ErrorrTube-Transcode-Mode', 'hls');
  return res.status(200).end();
});

app.get('/api/stream/:fileId/hls/:segment', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Retry-After, X-ErrorrTube-Error-Code, X-ErrorrTube-Error-Message, X-ErrorrTube-Upstream-Status, X-ErrorrTube-Drive-Reason, X-ErrorrTube-Transcode-Mode');
  if (!requireDeviceOrLocal(req, res)) return;

  const { fileId } = req.params;
  if (!fileId || !/^[a-zA-Z0-9_\-]+$/.test(fileId)) return res.status(400).end();
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) return res.status(403).end();

  const start = parseFloat(req.query.start);
  const duration = parseFloat(req.query.dur);
  const base = parseFloat(req.query.base || '0');
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0 || duration > 60) {
    return res.status(400).json({ code: 'INVALID_HLS_SEGMENT', error: 'Invalid HLS segment range' });
  }
  const tsOffset = Math.max(0, start - (Number.isFinite(base) ? base : 0));

  const key = getStreamFailureKey(req, fileId, 'hls');
  const { token, apiKey } = await resolveStreamCredentials(req);
  if (res.destroyed) return;
  if (!fileId.startsWith('demo-') && !token && !apiKey) {
    res.setHeader('X-ErrorrTube-Auth-Error', 'DRIVE_SESSION_REQUIRED');
    return res.status(401).json({ code: 'DRIVE_SESSION_REQUIRED', message: 'Google Drive authentication required.' });
  }

  const audioTrack = Math.max(0, parseInt(req.query.audioTrack || '0', 10) || 0);
  const rawBoost = parseFloat(req.query.boost || '1.0');
  const boost = (Number.isFinite(rawBoost) && rawBoost >= 0.1 && rawBoost <= 3.0) ? rawBoost : 1.0;
  const rawDelay = parseFloat(req.query.audioDelay || '0');
  const audioDelay = (Number.isFinite(rawDelay) && Math.abs(rawDelay) <= 10) ? rawDelay : 0;
  const isWarmup = req.query.isWarmup === 'true';
  const qualityHeight = getRequestedQualityHeight(req);

  const cachedMedia = mediaInfoCache.get(fileId) || mediaInfoCache.get(getScopedCacheKey(req, fileId));
  const sourceInfo = await resolveSourcePlaybackInfo({
    fileId,
    token,
    apiKey,
    cachedMedia: cachedMedia ? { ...cachedMedia, duration: cachedMedia.duration || duration } : { duration }
  });
  const delivery = planVideoDelivery({
    sourceBitrateKbps: sourceInfo.bitrateKbps,
    width: sourceInfo.width,
    height: sourceInfo.height,
    maxOutputKbps: getRequestedOutputBitrateKbps(req),
    forceTranscode: true,
    qualityHeight
  });
  const outputSize = qualityHeight
    ? outputDimensionsForQuality(sourceInfo.width, sourceInfo.height, qualityHeight)
    : outputDimensionsForBitrate(sourceInfo.width, sourceInfo.height, delivery.targetKbps);

  const slot = await acquireTranscodeSlot({
    isWarmup,
    waitMs: isWarmup ? 0 : TRANSCODE_QUEUE_WAIT_MS
  });

  if (!slot.ok) {
    if (!isWarmup) {
      recordStreamFailure(key, {
        status: 503,
        code: 'TRANSCODER_BUSY',
        message: `The host transcoder is busy (${slot.activeTranscodes}/${slot.maxConcurrentTranscodes} slots in use). Retry in ${TRANSCODE_RETRY_AFTER_SEC} seconds.`,
        retryAfter: TRANSCODE_RETRY_AFTER_SEC
      });
    }
    return sendTranscodeCapacityError(res, { isWarmup });
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    slot.release();
  };

  let currentProc = null;
  let cancelled = false;
  slot.session.cancel = (reason) => {
    cancelled = true;
    console.log(`[Transcode] Cancelling HLS segment session ${slot.session.id}: ${reason || 'preempted'}.`);
    try { currentProc?.kill('SIGKILL'); } catch {}
  };

  if (res.destroyed) {
    release();
    return;
  }
  if (cancelled) {
    release();
    return sendTranscodeCapacityError(res, { isWarmup });
  }

  try {
    const encoders = hardwareVideoEncoder !== 'libx264'
      ? [hardwareVideoEncoder, 'libx264']
      : ['libx264'];
    let lastFailure = null;

    for (const encoder of encoders) {
      if (cancelled) {
        return sendTranscodeCapacityError(res, { isWarmup });
      }
      const args = buildHlsSegmentArgs({
        fileId,
        token,
        accountId: req.accountId,
        audioTrack,
        start,
        duration,
        tsOffset,
        boost,
        audioDelay,
        encoder,
        targetKbps: delivery.targetKbps,
        width: outputSize.width || sourceInfo.width,
        height: outputSize.height || sourceInfo.height,
        scaleWidth: outputSize.width,
        scaleHeight: outputSize.height
      });

      const result = await runFfmpegToBuffer(args, {
        maxBytes: HLS_MAX_SEGMENT_BYTES,
        validate: (buffer) => buffer[0] === 0x47,
        timeoutMs: Math.max(15000, Math.ceil(duration * 4000)),
        onSpawn: (proc) => { currentProc = proc; },
        onStderr: (text) => {
          if (token && text.includes('401 Unauthorized')) expiredTokens.add(token);
        },
        res
      });

      if (result.ok) {
        clearStreamFailure(key);
        res.setHeader('Content-Type', 'video/mp2t');
        res.setHeader('Accept-Ranges', 'none');
        res.setHeader('Cache-Control', 'private, max-age=60');
        res.setHeader('X-ErrorrTube-Transcode-Mode', 'hls');
        try {
          return res.status(200).send(result.buffer);
        } catch {
          return;
        }
      }

      lastFailure = result;
      if (result.clientGone || res.destroyed) return;

      if (encoder !== 'libx264') {
        console.warn(`[HLS] Encoder ${encoder} failed for ${fileId}; retrying with software libx264. ${sanitizeFfmpegDiagnostic(result.stderr)}`);
      }
    }

    const message = sanitizeFfmpegDiagnostic(lastFailure?.stderr) ||
      `FFmpeg could not produce an HLS segment (${lastFailure?.reason || 'unknown'}).`;
    const failure = resolvePlaybackFailureFromUpstream(fileId, {
      status: 502,
      code: 'TRANSCODE_FAILED',
      error: 'Transcode failed',
      message
    });
    recordStreamFailure(key, failure);
    applyStreamFailureHeaders(res, failure);
    try {
      return res.status(failure.status).json({
        code: failure.code,
        error: failure.error,
        message: failure.message,
        ...(failure.reason ? { reason: failure.reason } : {}),
        ...(failure.upstreamStatus ? { upstreamStatus: failure.upstreamStatus } : {})
      });
    } catch {
      return;
    }
  } finally {
    release();
  }
});


// ---------------------------------------------------------------------------
// Structured catalog API (metadata only; playback access stays in /api/stream)
// ---------------------------------------------------------------------------
function isCatalogOwnerRequest(req) {
 if (!isMultiUserMode()) return true;
 if (req?.account && req.account.role === 'owner') return true;
 if (hasValidAdminToken(req)) return true;
 return isDirectLocalRequest(req);
}

function getCatalogVisibility(req) {
 const owner = isCatalogOwnerRequest(req);
 return {
 owner,
 allowRestricted: owner || isMultiverseAllowed(req),
 includeUnverified: owner,
 includeDraft: owner
 };
}

function decorateCatalogItem(entry) {
 if (!entry) return null;
 return {
 ...entry,
 thumbnailUrl: entry.thumbnailOverride || `/api/drive/thumbnail/${encodeURIComponent(entry.fileId)}`,
 viewCount: (typeof persistentViewCounts[entry.fileId] === 'number') ? persistentViewCounts[entry.fileId] : 0,
 streamUrl: `/api/stream/${encodeURIComponent(entry.fileId)}`
 };
}

function catalogEntryToPlayerVideo(entry) {
 const video = {
 id: entry.fileId,
 name: entry.driveName || entry.title,
 displayTitle: entry.title,
 catalogTitle: entry.title,
 description: entry.description,
 category: entry.category,
 tags: entry.tags,
 status: entry.status,
 mimeType: entry.mimeType,
 size: entry.size,
 videoMediaMetadata: {
 durationMillis: entry.durationMillis || 0,
 width: entry.width || 0,
 height: entry.height || 0
 },
 subtitles: (entry.subtitles || []).map((subtitle) => ({
 id: subtitle.id,
 name: subtitle.name || subtitle.label || 'Subtitles',
 label: subtitle.label || subtitle.name || 'Subtitles',
 lang: subtitle.lang || 'en',
 url: subtitle.url || `/api/drive/subtitles/${encodeURIComponent(subtitle.id)}`
 })),
 thumbnailOverride: entry.thumbnailOverride || null,
 isDemo: entry.fileId.startsWith('demo-')
 };
 if (entry.thumbnailOverride) video.thumbnailLink = entry.thumbnailOverride;
 return attachThumbnailInfo(video);
}

function demoCatalogEntry(demo) {
 const durationMillis = Number(demo.videoMediaMetadata?.durationMillis) || 0;
 return {
 fileId: demo.id,
 driveName: demo.name,
 title: demo.name,
 displayTitle: demo.name,
 titleSource: 'suggested',
 titleConfidence: 1,
 titleNeedsReview: false,
 description: demo.description || '',
 category: 'Open Movies',
 categorySource: 'suggested',
 suggestedCategory: 'Open Movies',
 tags: ['demo', 'open-source'],
 thumbnailOverride: demo.thumbnailLink || null,
 status: 'published',
 publishedAt: demo.createdTime || demo.modifiedTime || null,
 addedAt: demo.createdTime || demo.modifiedTime || null,
 createdAt: demo.createdTime || demo.modifiedTime || null,
 updatedAt: demo.modifiedTime || demo.createdTime || null,
 durationMillis,
 width: Number(demo.videoMediaMetadata?.width) || 0,
 height: Number(demo.videoMediaMetadata?.height) || 0,
 folderId: 'demo-folder-blender',
 folderName: 'Blender Open Animation Movies',
 subtitles: (demo.subtitles || []).map((subtitle) => ({ ...subtitle })),
 accessVerified: true,
 restricted: false,
 isDemo: true
 };
}

function getRequestWatchHistory(req) {
 if (isMultiUserMode()) {
 return (persistentHistory.accounts && persistentHistory.accounts[req.account?.id]) || {};
 }
 return getWatchHistoryForEmail(normalizeAccountEmail(sharedSession?.userEmail));
}

async function listDriveFolderForBackfill(folderId) {
 if (typeof folderId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(folderId)) {
 throw new Error('Invalid Drive folder ID.');
 }
 const library = await getSharedLibraryCredentials();
 if (!library.token && !library.apiKey) {
 throw new Error('The shared library source is unavailable.');
 }
 const items = [];
 let pageToken = null;
 let pages = 0;
 do {
 const params = {
 q: `'${folderId}' in parents and trashed = false`,
 fields: 'nextPageToken, files(id, name, mimeType, size, createdTime, modifiedTime, videoMediaMetadata, thumbnailLink, capabilities(canDownload))',
 pageSize: 1000,
 supportsAllDrives: true,
 includeItemsFromAllDrives: true
 };
 if (pageToken) params.pageToken = pageToken;
 if (library.apiKey) params.key = library.apiKey;
 const headers = library.token ? { Authorization: `Bearer ${library.token}` } : {};
 const response = await axios.get(`${GOOGLE_DRIVE_API_BASE}/files`, { headers, params });
 items.push(...(response.data?.files || []));
 pageToken = response.data?.nextPageToken || null;
 pages += 1;
 } while (pageToken && pages < 20);
 return {
 folders: items.filter((item) => item.mimeType === MULTIVERSE_FOLDER_MIME).map((item) => ({
 id: item.id,
 name: item.name || '',
 restricted: isMultiverseFolderName(item.name) || protectedMultiverseIds.has(item.id)
 })),
 files: items.filter((item) => item.mimeType !== MULTIVERSE_FOLDER_MIME)
 };
}

app.get('/api/catalog/watch/:fileId', async (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 const { fileId } = req.params;
 if (!fileId || !/^[A-Za-z0-9_-]{1,256}$/.test(fileId)) {
 return res.status(400).json({ code: 'INVALID_FILE_ID', error: 'Invalid fileId format' });
 }
 const visibility = getCatalogVisibility(req);
 if (fileId.startsWith('demo-')) {
 const demo = DEMO_VIDEOS.find((item) => item.id === fileId);
 if (!demo) return res.status(404).json({ code: 'NOT_FOUND', error: 'Demo video not found' });
 const entry = demoCatalogEntry(demo);
 const related = DEMO_VIDEOS
 .filter((item) => item.id !== fileId)
 .slice(0, 6)
 .map((item) => decorateCatalogItem(demoCatalogEntry(item)));
 return res.json({
 catalog: decorateCatalogItem(entry),
 video: catalogEntryToPlayerVideo(entry),
 related,
 viewCount: persistentViewCounts[fileId] || 0
 });
 }
 if (!(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) {
 return res.status(403).json({ code: 'LIBRARY_FILE_NOT_AUTHORIZED', error: 'File is not part of the shared library' });
 }
 const entry = catalogService.getEntry(fileId);
 if (!entry) {
 return res.status(404).json({ code: 'CATALOG_ENTRY_NOT_FOUND', error: 'This video is not in the catalog yet.', message: 'The library owner can refresh the catalog or run a backfill.' });
 }
 if (!visibility.allowRestricted && entry.restricted) {
 return res.status(404).json({ code: 'CATALOG_ENTRY_NOT_FOUND', error: 'Video not found.' });
 }
 if (!visibility.includeUnverified && !entry.accessVerified) {
 return res.status(404).json({ code: 'CATALOG_ENTRY_NOT_FOUND', error: 'Video not found.' });
 }
 const related = catalogService.related(fileId, {
 limit: 8,
 includeDraft: visibility.includeDraft,
 allowRestricted: visibility.allowRestricted,
 includeUnverified: visibility.includeUnverified
 }).map(decorateCatalogItem);
 return res.json({
 catalog: decorateCatalogItem(entry),
 video: catalogEntryToPlayerVideo(entry),
 related,
 viewCount: (typeof persistentViewCounts[fileId] === 'number') ? persistentViewCounts[fileId] : 0
 });
});

app.get('/api/catalog/search', (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 const visibility = getCatalogVisibility(req);
 const minSeconds = Number(req.query.minDuration);
 const maxSeconds = Number(req.query.maxDuration);
 const result = catalogService.search({
 q: req.query.q,
 category: req.query.category,
 minDurationMillis: Number.isFinite(minSeconds) && minSeconds > 0 ? minSeconds * 1000 : null,
 maxDurationMillis: Number.isFinite(maxSeconds) && maxSeconds > 0 ? maxSeconds * 1000 : null,
 addedAfter: req.query.addedAfter ? Date.parse(req.query.addedAfter) : null,
 addedBefore: req.query.addedBefore ? Date.parse(req.query.addedBefore) : null,
 sort: req.query.sort,
 page: req.query.page,
 pageSize: req.query.pageSize,
 includeDraft: visibility.includeDraft && req.query.includeDraft === '1',
 allowRestricted: visibility.allowRestricted,
 includeUnverified: visibility.includeUnverified,
 viewCounts: persistentViewCounts
 });
 result.items = result.items.map(decorateCatalogItem);
 return res.json(result);
});

app.get('/api/catalog/home', (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 const visibility = getCatalogVisibility(req);
 const data = catalogService.home({
 history: getRequestWatchHistory(req),
 viewCounts: persistentViewCounts,
 allowRestricted: visibility.allowRestricted,
 includeUnverified: visibility.includeUnverified,
 limit: 12
 });
 const sections = data.sections || {};
 const decorateList = (items) => (Array.isArray(items) ? items : []).map(decorateCatalogItem);
 return res.json({
 ...data,
 sections: {
 continueWatching: decorateList(sections.continueWatching),
 recentlyAdded: decorateList(sections.recentlyAdded),
 popular: decorateList(sections.popular),
 categories: Array.isArray(sections.categories) ? sections.categories : [],
 forYou: {
 basis: sections.forYou?.basis || null,
 items: decorateList(sections.forYou?.items)
 }
 }
 });
});

app.get('/api/catalog/stats', (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 requireSharedLibraryAdmin(req, res, () => {
 res.json({ ...catalogService.stats(), backfill: catalogBackfill.getStatus() });
 });
});

app.post('/api/catalog/backfill', (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 requireSharedLibraryAdmin(req, res, () => {
 const rootFolderId = getSharedLibraryFolderId();
 const requested = typeof req.body?.rootFolderId === 'string' ? req.body.rootFolderId.trim() : '';
 if (requested && requested !== rootFolderId) {
 return res.status(400).json({ code: 'INVALID_ROOT_FOLDER', error: 'Backfill is limited to the shared library folder.' });
 }
 const started = catalogBackfill.start({ rootFolderId });
 if (!started.started) {
 return res.status(409).json({ code: 'BACKFILL_NOT_STARTED', reason: started.reason, backfill: started.status });
 }
 return res.status(202).json({ success: true, backfill: started.status });
 });
});

app.get('/api/catalog/backfill', (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 requireSharedLibraryAdmin(req, res, () => {
 res.json({ backfill: catalogBackfill.getStatus() });
 });
});

app.put('/api/catalog/:fileId', (req, res) => {
 if (!requireDeviceOrLocal(req, res)) return;
 requireSharedLibraryAdmin(req, res, () => {
 const { fileId } = req.params;
 if (!fileId || !/^[A-Za-z0-9_-]{1,256}$/.test(fileId)) {
 return res.status(400).json({ code: 'INVALID_FILE_ID', error: 'Invalid fileId format' });
 }
 const patch = {};
 for (const key of ['title', 'description', 'category', 'tags', 'thumbnailOverride', 'status', 'publishedAt']) {
 if (req.body && Object.prototype.hasOwnProperty.call(req.body, key)) patch[key] = req.body[key];
 }
 try {
 const updated = catalogService.updateEntry(fileId, patch, { actor: 'owner' });
 return res.json({ success: true, catalog: decorateCatalogItem(updated) });
 } catch (error) {
 if (error instanceof CatalogValidationError) {
 return res.status(400).json({ code: 'CATALOG_VALIDATION_FAILED', error: error.message, field: error.field || null });
 }
 if (error instanceof CatalogNotFoundError) {
 return res.status(404).json({ code: 'CATALOG_ENTRY_NOT_FOUND', error: 'Video not found in the catalog.' });
 }
 console.warn('[Catalog] Update failed:', error.message);
 return res.status(500).json({ code: 'CATALOG_UPDATE_FAILED', error: 'Could not update the catalog entry.' });
 }
 });
});

app.get('/api/stream/:fileId', async (req, res) => {
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, Retry-After, X-ErrorrTube-Error-Code, X-ErrorrTube-Error-Message, X-ErrorrTube-Upstream-Status, X-ErrorrTube-Drive-Reason, X-ErrorrTube-Transcode-Mode');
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
  if (!fileId.startsWith('demo-') && !(await canAccessLibraryFileOrAllowedMultiverse(req, fileId))) {
    return res.status(403).json({ code: 'LIBRARY_FILE_NOT_AUTHORIZED', error: 'File is not part of the shared library' });
  }

  let token = null;
  let apiKey = null;

  if (isMultiUserMode()) {
    const library = await getSharedLibraryCredentials();
    token = library.token;
    apiKey = library.apiKey;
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
  const shouldConvert = req.query.convert === 'true' || req.query.audioTrack !== undefined || getRequestedQualityHeight(req) > 0;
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
    let driveUrl = `${GOOGLE_DRIVE_API_BASE}/files/${fileId}?alt=media&supportsAllDrives=true`;
    if (apiKey) driveUrl += `&key=${apiKey}`;

    const fileName = (req.query.name || '').toLowerCase();
    const isAviByName = VIDEO_TRANSCODE_CONTAINERS.some(ext => fileName.endsWith(ext));
    const cachedMedia = mediaInfoCache.get(getScopedCacheKey(req, fileId));
    const isLegacyUnsupported = Boolean(cachedMedia && cachedMedia.videoCodec &&
      !BROWSER_PLAYABLE_VIDEO_CODECS.includes(cachedMedia.videoCodec));
    const shouldTranscodeVideo = req.query.transcodeVideo === 'true' || isAviByName || isLegacyUnsupported;
    const isHevc = (cachedMedia?.videoCodec === 'hevc') || fileName.includes('x265') || fileName.includes('hevc') || fileName.includes('10bit');

    // ----------------------------------------------------------------------------------
    // ON-THE-FLY MULTI-AUDIO & VIDEO CONVERTER (Instant Direct Remux + Stereo Downmixing)
    // ----------------------------------------------------------------------------------
    if (shouldConvert) {
      const isWarmup = req.query.isWarmup === 'true';
      return streamConvertedProgressive({
        req,
        res,
        fileId,
        token,
        apiKey,
        audioTrack,
        ss,
        boost,
        audioDelay,
        shouldTranscodeVideo,
        isHevc,
        cachedMedia,
        isWarmup,
        qualityHeight: getRequestedQualityHeight(req)
      });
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
    const failure = {
      status: mapped.status,
      code: mapped.body.code,
      error: mapped.body.error,
      message: mapped.body.message,
      ...(mapped.body.reason ? { reason: mapped.body.reason } : {}),
      ...(mapped.body.upstreamStatus ? { upstreamStatus: mapped.body.upstreamStatus } : {})
    };
    recordUpstreamFailureForFile(fileId, failure);
    applyStreamFailureHeaders(res, failure);
    if (mapped.status === 401) res.setHeader('X-ErrorrTube-Auth-Error', 'GOOGLE_DRIVE_AUTH_REQUIRED');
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
// The bundled multiverse folder thumbnail is a static asset, so it needs its
// own server-side gate before the static file handler sees the request.
app.get('/folder-thumbs/multiverse.jpg', (req, res, next) => {
  if (isMultiverseAllowed(req)) return next();
  res.setHeader('Cache-Control', 'no-store');
  return res.status(404).end();
});
if (fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
}

// Start Express server with singleton lock and explicit error trapping
function validateProductionConfiguration() {
  const problems = [];
  const warnings = [];

  if (!isMultiUserMode()) {
    if (isProduction()) {
      warnings.push('ACCOUNT_MODE=single is a legacy mode and does not provide the invited multi-user experience.');
    }
    return { problems, warnings };
  }

  const activeOAuth = getActiveGoogleOAuthClient();
  if (!activeOAuth.clientId) {
    problems.push('GOOGLE_CLIENT_ID is required for multi-user Google sign-in.');
  }
  if (!activeOAuth.clientSecret) {
    problems.push('GOOGLE_CLIENT_SECRET is required for multi-user Google sign-in.');
  }
  const envClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const savedClientId = String(sharedSession?.clientId || '').trim();
  if (envClientId && savedClientId && envClientId !== savedClientId) {
    warnings.push('server/data/session.json contains an older Google OAuth clientId; ignoring it in favor of GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET from environment configuration.');
  }
  if (envClientId && !String(process.env.GOOGLE_CLIENT_SECRET || '').trim() && String(sharedSession?.clientSecret || '').trim()) {
    warnings.push('GOOGLE_CLIENT_ID is set in the environment without GOOGLE_CLIENT_SECRET; ignoring any legacy saved clientSecret in session.json so mismatched credentials cannot be paired.');
  }

  const configuredRedirect = (process.env.GOOGLE_REDIRECT_URI || '').trim();
  if (configuredRedirect) {
    try {
      const parsed = new URL(configuredRedirect);
      if (parsed.pathname !== '/api/auth/google/callback') {
        problems.push('GOOGLE_REDIRECT_URI must end with /api/auth/google/callback.');
      }
      if (isProduction() && parsed.protocol !== 'https:') {
        problems.push('GOOGLE_REDIRECT_URI must use HTTPS in production.');
      }
      if (PUBLIC_ORIGIN && parsed.origin !== PUBLIC_ORIGIN) {
        problems.push('GOOGLE_REDIRECT_URI origin must match PUBLIC_ORIGIN.');
      }
    } catch {
      problems.push('GOOGLE_REDIRECT_URI is not a valid URL.');
    }
  }

  if (isProduction()) {
    if (!PUBLIC_ORIGIN || !PUBLIC_ORIGIN.startsWith('https://')) {
      problems.push('PUBLIC_ORIGIN (or PRODUCTION_ORIGIN) must be an explicit https:// origin in production.');
    }
    if (ALLOW_OPEN_OWNER_BOOTSTRAP) {
      problems.push('ALLOW_OPEN_OWNER_BOOTSTRAP=true is unsafe in production. Configure OWNER_EMAIL or OWNER_BOOTSTRAP_CODE instead.');
    }
  }

  const owner = getOwnerAccountForLibrary();
  if (!owner) {
    const hasBootstrap = Boolean(OWNER_EMAIL || OWNER_BOOTSTRAP_CODE || (!isProduction() && ALLOW_OPEN_OWNER_BOOTSTRAP));
    if (!hasBootstrap) {
      problems.push('No owner account exists and first-owner setup is not configured. Set OWNER_EMAIL (recommended) or OWNER_BOOTSTRAP_CODE before starting production.');
    }
  }

  const library = getLibrarySourceStatus();
  if (owner && !library.available) {
    warnings.push(`The owner account exists but the shared library is not usable (${library.state || 'unavailable'}). ${library.ownerMessage || 'The owner must reconnect Google Drive or configure GOOGLE_REFRESH_TOKEN.'}`);
  }

  return { problems, warnings };
}

async function startServer() {
  const validation = validateProductionConfiguration();
  for (const warning of validation.warnings) console.warn(`[Config] WARNING: ${warning}`);
  if (validation.problems.length > 0) {
    console.error('\n[FATAL CONFIGURATION ERROR] Multi-user authentication is not safely configured:');
    for (const problem of validation.problems) console.error(`  - ${problem}`);
    console.error('\nFix server/.env (see server/.env.example and README.md) and restart. Refusing to start in an unsafe state.\n');
    process.exit(1);
  }

  const lock = await processLock.acquireServerLock(PORT);
  if (!lock.acquired) {
    console.log(`\n[Singleton] Existing errorrTube server is already active and healthy on port ${PORT} (PID ${lock.existingPid}).`);
    console.log(`[Singleton] Cooperating with active server; exiting duplicate process without disruption.\n`);
    process.exit(0);
  }

  installKeepAwakeLifecycle();

  const server = app.listen(PORT, () => {
    if (!shutdownStarted) startKeepAwake();
    const ip = getLocalIp();
    console.log(`\n=============================================================`);
    console.log(`errorrTube Production Video Streamer Started`);
    console.log(`Mode:                   ${isMultiUserMode() ? 'Multi-user (invite-only)' : 'Legacy single-user'} / ${isProduction() ? 'production' : 'development'}`);
    console.log(`Data Directory:         ${storage.DATA_DIR}`);
    console.log(`Public Origin:          ${PUBLIC_ORIGIN || '(not configured)'}`);
    console.log(`Owner Account:          ${getOwnerAccountForLibrary()?.email || 'NOT CONFIGURED'}`);
    console.log(`Registration:           ${isMultiUserMode() ? (REQUIRE_INVITE ? 'INVITE REQUIRED' : 'OPEN REGISTRATION') : 'n/a'}`);
    const libraryStartupStatus = getLibrarySourceStatus();
    console.log(`Library Source:         ${libraryStartupStatus.kind} (${libraryStartupStatus.state})`);
    console.log(`Admin Auth:             ${ADMIN_TOKEN ? 'ADMIN_TOKEN configured' : 'Owner session only'}`);
    console.log(`Max Active Transcodes:  ${MAX_CONCURRENT_TRANSCODES}`);
    const thumbnailStatus = thumbnailService.getProviderStatus();
    console.log(`AI Thumbnails:          ${thumbnailStatus.enabled ? (thumbnailStatus.configured ? `${thumbnailStatus.name} (${thumbnailStatus.model})` : 'enabled, provider not configured') : 'disabled'}`);
    console.log(`Target Folder ID:       ${getSharedLibraryFolderId()}`);
    if (isMultiUserMode()) {
      console.log(`Device Pairing:         Disabled for library access (direct Google sign-in)`);
    } else if (process.env.REQUIRE_DEVICE_PAIRING === 'false') {
      console.log(`Device Pairing:         DISABLED (Public / Any Device Access Allowed)`);
    } else {
      console.log(`Device Pairing:         ENABLED (Requires QR code / Telegram pairing link)`);
    }
    if (PUBLIC_ORIGIN) {
      console.log(`Permanent Domain:       ${PUBLIC_ORIGIN} (Stream from anywhere - no LAN required)`);
    }
    console.log(`Local Access URL:       http://localhost:${PORT}`);
    if (!PUBLIC_ORIGIN) {
      console.log(`LAN / Wi-Fi Access:     http://${ip}:${PORT}`);
    }
 if (process.env.ALLOWED_ORIGINS) {
 console.log(`Allowed Origins: ${process.env.ALLOWED_ORIGINS}`);
 }
 if (isMultiUserMode() && !libraryStartupStatus.available) {
 console.warn(`[Config] The owner library source is unavailable (${libraryStartupStatus.state}). ${libraryStartupStatus.ownerMessage}`);
 }
 if (isMultiUserMode() && libraryStartupStatus.hasStoredToken && libraryStartupStatus.available) {
 // Verify the stored owner refresh token right away so /api/health,
 // /api/auth/config, and unauthenticated /api/session immediately report
 // an expired or revoked grant instead of waiting for the first user request.
      void getLibraryAccessToken().catch(() => {});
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
    stopKeepAwake();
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
 stopKeepAwake();
 try { catalogBackfill.cancel(); } catch {}
 try { catalogService.flush(); } catch {}
 try { thumbnailService.shutdown(); } catch {}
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

module.exports = {
  app,
  startServer,
  getLocalIp,
  __test: {
    buildVideoEncoderArgs,
    buildAudioFilters,
    buildProgressiveArgs,
    buildHlsSegmentArgs,
    buildHlsManifest,
    levelForDimensions,
    getRequestedOutputBitrateKbps,
    getRequestedQualityHeight,
    resolveProgressiveReplacementKey,
    inspectInternalLoopbackRequest,
    shouldInvalidateDriveToken,
    extractDriveErrorPayload,
    captureDriveErrorDetails,
    mapDriveError,
    applyStreamFailureHeaders,
    streamMediaWithUpstreamRecovery,
    recordUpstreamFailureForFile,
    getRecentUpstreamFailureForFile,
    resolvePlaybackFailureFromUpstream,
    getActiveGoogleOAuthClient,
    classifyOAuthTokenExchangeError
  }
};

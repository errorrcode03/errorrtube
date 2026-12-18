/**
 * server/authMiddleware.js
 * 
 * Authentication and authorization middleware for multi-account errorrTube:
 * - Validates HttpOnly session cookies (errorrtube_session)
 * - Resolves authenticated Account and DeviceSession
 * - Server-side per-account Google token refresh with stampede protection
 * - Enforces account status checks and role-based admin access
 * - Backwards-compatible fallback for single-user mode
 */

const axios = require('axios');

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

function classifyRefreshFailure(err) {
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

  // A confirmed invalid_grant means Google has revoked or expired the grant.
  // Anything without a response (DNS, timeout, socket reset), a 429, or a 5xx
  // is temporary and must not be presented as a disconnected owner credential.
  if (normalized === 'invalid_grant') {
    return { reason: 'invalid_grant', permanent: true, status };
  }
  if (
    normalized === 'invalid_client' ||
    normalized === 'unauthorized_client' ||
    normalized === 'deleted_client' ||
    normalized === 'disabled_client' ||
    description.includes('oauth client was not found') ||
    description.includes('oauth client was deleted')
  ) {
    return { reason: 'client_configuration', permanent: true, status };
  }
  if (!err?.response) {
    return { reason: 'network_error', permanent: false, status };
  }
  if (status === 429) {
    return { reason: 'rate_limited', permanent: false, status };
  }
  if (status >= 500) {
    return { reason: 'google_service_error', permanent: false, status };
  }
  return { reason: 'refresh_failed', permanent: false, status };
}

function createAuthMiddleware({ accountManager, googleClientId, googleClientSecret, isMultiUserMode = () => true, adminToken = '' }) {
  // In-memory per-account token cache: accountId -> { accessToken, expiresAt }
  const accessTokenCache = new Map();
  // Stampede protection: cacheKey -> Promise<refresh result>
  const refreshPromises = new Map();

  function getCachedAccessToken(cacheKey) {
    const key = String(cacheKey || 'library');
    const cached = accessTokenCache.get(key);
    if (cached && cached.accessToken && cached.expiresAt > Date.now() + 60 * 1000) {
      return cached;
    }
    return null;
  }

  /**
   * Exchanges a refresh token for an access token and reports a structured
   * outcome. The caller can distinguish a revoked grant from a temporary
   * token-endpoint failure without ever seeing the refresh token.
   */
  async function refreshAccessToken({ cacheKey = 'library', refreshToken, clientId, clientSecret } = {}) {
    const key = String(cacheKey || 'library');
    const cached = getCachedAccessToken(key);
    if (cached) {
      return { ok: true, accessToken: cached.accessToken, expiresAt: cached.expiresAt, cached: true };
    }

    if (refreshPromises.has(key)) {
      return refreshPromises.get(key);
    }

    const effectiveClientId = clientId || googleClientId();
    const effectiveClientSecret = clientSecret || googleClientSecret();

    if (!refreshToken) {
      return { ok: false, reason: 'missing_refresh_token', permanent: false, status: null };
    }
    if (!effectiveClientId || !effectiveClientSecret) {
      return { ok: false, reason: 'missing_client_config', permanent: true, status: null };
    }

    const refreshPromise = (async () => {
      try {
        const params = new URLSearchParams();
        params.append('client_id', effectiveClientId);
        params.append('client_secret', effectiveClientSecret);
        params.append('refresh_token', refreshToken);
        params.append('grant_type', 'refresh_token');

        const tokenUrl = process.env.GOOGLE_OAUTH_TOKEN_URL || 'https://oauth2.googleapis.com/token';
        const tokenRes = await axios.post(tokenUrl, params.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 10000
        });

        if (tokenRes.data?.access_token) {
          const newTok = tokenRes.data.access_token;
          const expiresIn = (tokenRes.data.expires_in || 3600) * 1000;
          const expiresAt = Date.now() + expiresIn;
          accessTokenCache.set(key, { accessToken: newTok, expiresAt });
          return { ok: true, accessToken: newTok, expiresAt, cached: false };
        }
        return { ok: false, reason: 'empty_token_response', permanent: false, status: tokenRes.status || null };
      } catch (err) {
        const failure = classifyRefreshFailure(err);
        const statusSuffix = failure.status ? ` (HTTP ${failure.status})` : '';
        console.warn(`[AuthMiddleware] Token refresh failed for ${key}: ${failure.reason}${statusSuffix}`);
        return { ok: false, ...failure };
      } finally {
        refreshPromises.delete(key);
      }
    })();

    refreshPromises.set(key, refreshPromise);
    return refreshPromise;
  }

  // Backwards-compatible token-or-null helper for existing callers.
  async function getRefreshTokenAccessToken(cacheKey, refreshToken, clientIdOverride, clientSecretOverride) {
    const result = await refreshAccessToken({
      cacheKey,
      refreshToken,
      clientId: clientIdOverride,
      clientSecret: clientSecretOverride
    });
    return result.ok ? result.accessToken : null;
  }

  async function getAccountAccessToken(account) {
    if (!account) return null;
    const refreshToken = accountManager.getDecryptedRefreshToken(account);
    if (!refreshToken) return null;
    return getRefreshTokenAccessToken(account.id, refreshToken);
  }

  function resolveSession(req) {
    const cookies = parseCookies(req.headers?.cookie);
    // Priority: errorrtube_session (multi-account cookie), fallback to errorrtube_device
    const sessionToken = cookies['errorrtube_session'] || cookies['errorrtube_device'] || null;
    if (!sessionToken) return null;

    return accountManager.validateSession(sessionToken);
  }

  function authContext(req, res, next) {
    const multi = typeof isMultiUserMode === 'function' ? isMultiUserMode() : Boolean(isMultiUserMode);
    if (!multi) {
      // In single-user mode, skip multi-account context
      return next();
    }

    const validated = resolveSession(req);
    if (validated) {
      req.session = validated.session;
      req.account = validated.account;
      req.rawAccount = validated.rawAccount;
      req.accountId = validated.account.id;
      req.userEmail = validated.account.email;
    } else {
      req.session = null;
      req.account = null;
      req.rawAccount = null;
      req.accountId = null;
      req.userEmail = null;
    }

    next();
  }

  function requireAuth(req, res, next) {
    const multi = typeof isMultiUserMode === 'function' ? isMultiUserMode() : Boolean(isMultiUserMode);
    if (!multi) {
      return next();
    }

    if (req.account && req.session) {
      return next();
    }

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-ErrorrTube-Auth-Error', 'AUTHENTICATION_REQUIRED');
    return res.status(401).json({
      code: 'AUTHENTICATION_REQUIRED',
      error: 'Authentication required',
      message: 'Please sign in to access your errorrTube library.'
    });
  }

  function requireAdmin(req, res, next) {
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
    const suppliedToken = req.headers['x-admin-token'] || bearerToken;
    const configuredAdminToken = typeof adminToken === 'function' ? adminToken() : adminToken;

    if (configuredAdminToken && suppliedToken === configuredAdminToken) {
      return next();
    }

    if (req.account && req.account.role === 'owner') {
      return next();
    }

    return res.status(403).json({
      code: 'ADMIN_REQUIRED',
      error: 'Administrator authorization required'
    });
  }

  return {
    parseCookies,
    resolveSession,
    authContext,
    requireAuth,
    requireAdmin,
    getAccountAccessToken,
    getRefreshTokenAccessToken,
    refreshAccessToken,
    getCachedAccessToken,
    setCachedAccessToken(accountId, token, expiresInMs = 3600000) {
      accessTokenCache.set(accountId, {
        accessToken: token,
        expiresAt: Date.now() + expiresInMs
      });
    },
    clearCachedAccessToken(accountId) {
      accessTokenCache.delete(accountId);
    }
  };
}

module.exports = {
  parseCookies,
  createAuthMiddleware,
  classifyRefreshFailure
};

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

function createAuthMiddleware({ accountManager, googleClientId, googleClientSecret, isMultiUserMode = () => true, adminToken = '' }) {
  // In-memory per-account token cache: accountId -> { accessToken, expiresAt }
  const accessTokenCache = new Map();
  // Stampede protection: accountId -> Promise<accessToken>
  const refreshPromises = new Map();

  async function getAccountAccessToken(account) {
    if (!account) return null;
    const cached = accessTokenCache.get(account.id);
    const now = Date.now();
    // Use cached token if valid for at least 60 more seconds
    if (cached && cached.accessToken && cached.expiresAt > now + 60 * 1000) {
      return cached.accessToken;
    }

    if (refreshPromises.has(account.id)) {
      return refreshPromises.get(account.id);
    }

    const refreshToken = accountManager.getDecryptedRefreshToken(account);
    const clientId = googleClientId();
    const clientSecret = googleClientSecret();

    if (!refreshToken || !clientId || !clientSecret) {
      return null;
    }

    const refreshPromise = (async () => {
      try {
        const params = new URLSearchParams();
        params.append('client_id', clientId);
        params.append('client_secret', clientSecret);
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
          accessTokenCache.set(account.id, {
            accessToken: newTok,
            expiresAt: Date.now() + expiresIn
          });
          return newTok;
        }
      } catch (err) {
        console.warn(`[AuthMiddleware] Token refresh failed for account ${account.email}:`, err.response?.data || err.message);
        return null;
      } finally {
        refreshPromises.delete(account.id);
      }
    })();

    refreshPromises.set(account.id, refreshPromise);
    return refreshPromise;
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
  createAuthMiddleware
};

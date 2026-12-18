/**
 * server/libraryConnection.js
 *
 * Tracks the owner-managed shared-library credential independently from an
 * account login. A stored encrypted refresh token is not treated as a usable
 * library connection until it can be decrypted with the current DATA_DIR key.
 *
 * The state names are intentionally stable so the client can distinguish:
 * - a real owner grant revocation/expiry (the owner must reconnect), from
 * - a temporary Google/network failure (retry automatically), from
 * - a server encryption-key/configuration problem.
 *
 * This module never returns or logs refresh tokens, access tokens, client
 * secrets, ciphertext, or private Drive URLs.
 */

const crypto = require('crypto');
const { classifyRefreshFailure } = require('./authMiddleware');

const LIBRARY_STATES = Object.freeze({
  READY: 'ready',
  NOT_CONFIGURED: 'not_configured',
  TEMPORARY_UNAVAILABLE: 'temporary_unavailable',
  OWNER_RECONNECT_REQUIRED: 'owner_reconnect_required',
  CREDENTIAL_UNREADABLE: 'credential_unreadable',
  CONFIGURATION_ERROR: 'configuration_error',
  API_KEY: 'api_key'
});

const LIBRARY_ACTIONS = Object.freeze({
  NONE: 'none',
  CONNECT: 'connect_library',
  RECONNECT: 'reconnect_library',
  RESTORE_KEY: 'restore_or_reconnect',
  FIX_CONFIGURATION: 'fix_server_configuration',
  RETRY: 'retry_later'
});

function guidanceFor(state, reason) {
  switch (state) {
    case LIBRARY_STATES.READY:
      return {
        action: LIBRARY_ACTIONS.NONE,
        ownerActionRequired: false,
        ownerMessage: 'The shared library is connected. The server renews Google Drive access automatically.',
        memberMessage: 'Shared library is available.'
      };
    case LIBRARY_STATES.API_KEY:
      return {
        action: LIBRARY_ACTIONS.NONE,
        ownerActionRequired: false,
        ownerMessage: 'The shared library is using the configured public API key.',
        memberMessage: 'Shared library is available.'
      };
    case LIBRARY_STATES.TEMPORARY_UNAVAILABLE:
      return {
        action: LIBRARY_ACTIONS.RETRY,
        ownerActionRequired: false,
        ownerMessage: 'Google’s token service could not be reached, so the shared library is temporarily unavailable. The server will retry automatically; no reconnection is needed unless this continues.',
        memberMessage: 'The shared library is temporarily unavailable. Please try again shortly.'
      };
    case LIBRARY_STATES.OWNER_RECONNECT_REQUIRED:
      return {
        action: LIBRARY_ACTIONS.RECONNECT,
        ownerActionRequired: true,
        ownerMessage: 'The owner’s Google Drive grant has expired or was revoked. If this server uses GOOGLE_REFRESH_TOKEN, replace that server-side value and restart; otherwise sign in as the owner and use Settings → Library Source → Reconnect owner Google Drive. Members cannot reconnect it.',
        memberMessage: 'The owner must reconnect Google Drive before the shared library is available.'
      };
    case LIBRARY_STATES.CREDENTIAL_UNREADABLE:
      return {
        action: LIBRARY_ACTIONS.RESTORE_KEY,
        ownerActionRequired: true,
        ownerMessage: 'The stored Google Drive credential cannot be decrypted. TOKEN_ENCRYPTION_KEY may have changed, or DATA_DIR/.secret.key is missing. Restore the original encryption key and DATA_DIR, or reconnect Google Drive as the owner.',
        memberMessage: 'The shared library credential is unusable. The owner must restore the server encryption key or reconnect Google Drive.'
      };
    case LIBRARY_STATES.CONFIGURATION_ERROR:
      return {
        action: LIBRARY_ACTIONS.FIX_CONFIGURATION,
        ownerActionRequired: true,
        ownerMessage: 'The server’s Google OAuth client configuration is incomplete or rejected by Google, so Drive access cannot be renewed. Fix GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET on the server, then reconnect if needed.',
        memberMessage: 'The shared library is not configured correctly on the server. Ask the owner to fix it.'
      };
    case LIBRARY_STATES.NOT_CONFIGURED:
    default:
      return {
        action: LIBRARY_ACTIONS.CONNECT,
        ownerActionRequired: true,
        ownerMessage: 'No shared library credential is connected. Sign in as the owner and use Settings → Library Source → Reconnect owner Google Drive, or configure GOOGLE_REFRESH_TOKEN on the server.',
        memberMessage: 'The owner has not connected the shared library yet.'
      };
  }
}

function createLibraryConnection({
  accountManager,
  authMiddleware,
  isMultiUserMode,
  allowApiKey = false,
  getOAuthClient = () => ({}),
  getEnv = () => process.env,
  now = () => Date.now(),
  logger = console
} = {}) {
  // Last observed refresh outcome for the currently stored credential. It is
  // process-local: after a restart the credential is re-inspected and refreshed.
  let lastFailure = null;
  let lastReadyAt = null;

  // Avoid writing the same decryption warning on every status/session request.
  let decryptCache = { recordKey: null, result: null };

  function envValue(name) {
    const env = getEnv() || {};
    return typeof env[name] === 'string' ? env[name].trim() : '';
  }

  function getOwner() {
    try {
      return accountManager.getOwnerAccount();
    } catch {
      return null;
    }
  }

  function getClientConfig() {
    const client = getOAuthClient() || {};
    const envClientId = envValue('GOOGLE_CLIENT_ID');
    const envClientSecret = envValue('GOOGLE_CLIENT_SECRET');
    const providedId = typeof client.clientId === 'string' ? client.clientId.trim() : '';
    const providedSecret = typeof client.clientSecret === 'string' ? client.clientSecret.trim() : '';

    // Environment credentials take precedence over legacy saved values, and a
    // secret from a different saved client ID is never paired with envClientId.
    if (envClientId || envClientSecret) {
      const sameClient = Boolean(envClientId && providedId && providedId === envClientId);
      return {
        clientId: envClientId || providedId,
        clientSecret: envClientSecret || (sameClient || !envClientId ? providedSecret : '')
      };
    }

    return {
      clientId: providedId,
      clientSecret: providedSecret
    };
  }

  function inspectionRecordKey(record) {
    return crypto.createHash('sha256')
      .update(String(record.iv || ''))
      .update(':')
      .update(String(record.authTag || ''))
      .update(':')
      .update(String(record.ciphertext || ''))
      .digest('hex');
  }

  function inspectOwnerCredential(owner) {
    if (!owner || !owner.encryptedRefreshToken) {
      return { present: false, usable: false, token: null, reason: 'missing_token' };
    }
    const recordKey = inspectionRecordKey(owner.encryptedRefreshToken);
    if (decryptCache.recordKey === recordKey) return decryptCache.result;

    const detail = accountManager.getDecryptedRefreshTokenDetailed(owner);
    const result = {
      present: true,
      usable: Boolean(detail.ok),
      token: detail.ok ? detail.token : null,
      reason: detail.reason || null
    };
    decryptCache = { recordKey, result };
    return result;
  }

  function recordFailure(state, reason, permanent) {
    const previousKey = lastFailure ? `${lastFailure.state}:${lastFailure.reason}` : null;
    lastFailure = {
      state,
      reason: reason || 'unknown',
      permanent: Boolean(permanent),
      at: now()
    };
    const nextKey = `${state}:${lastFailure.reason}`;
    if (nextKey !== previousKey && logger && typeof logger.warn === 'function') {
      // State and reason only: never log the credential, ciphertext, or response body.
      logger.warn(`[Library] credential state: ${state} (${lastFailure.reason})`);
    }
  }

  function clearFailure() {
    lastFailure = null;
    lastReadyAt = now();
  }

  function failureState() {
    return lastFailure ? lastFailure.state : LIBRARY_STATES.READY;
  }

  function buildStatus({ state, kind, hasStoredToken, ownerId, reason = null }) {
    const guidance = guidanceFor(state, reason);
    const available = state === LIBRARY_STATES.READY || state === LIBRARY_STATES.API_KEY;
    const canRefresh = Boolean(
      kind !== 'none' &&
      kind !== 'api-key' &&
      (available || state === LIBRARY_STATES.TEMPORARY_UNAVAILABLE)
    );
    return {
      available,
      canRefresh,
      kind,
      state,
      hasStoredToken: Boolean(hasStoredToken),
      ownerId: ownerId || null,
      reason: reason || null,
      lastFailure: lastFailure ? { state: lastFailure.state, reason: lastFailure.reason, at: lastFailure.at } : null,
      lastCheckedAt: lastFailure?.at || lastReadyAt || null,
      action: guidance.action,
      ownerActionRequired: guidance.ownerActionRequired,
      ownerMessage: guidance.ownerMessage,
      memberMessage: guidance.memberMessage
    };
  }

  function getStatus() {
    const owner = getOwner();
    const ownerId = owner?.id || null;
    const envRefreshToken = envValue('GOOGLE_REFRESH_TOKEN');
    const client = getClientConfig();

    if (envRefreshToken) {
      const hasClientConfig = Boolean(client.clientId && client.clientSecret);
      return buildStatus({
        kind: 'environment-refresh-token',
        hasStoredToken: true,
        ownerId,
        state: hasClientConfig ? failureState() : LIBRARY_STATES.CONFIGURATION_ERROR,
        reason: hasClientConfig ? (lastFailure?.reason || null) : 'missing_client_config'
      });
    }

    if (owner?.encryptedRefreshToken) {
      const inspection = inspectOwnerCredential(owner);
      if (!inspection.usable) {
        return buildStatus({
          kind: 'owner-account-refresh-token',
          hasStoredToken: true,
          ownerId,
          state: LIBRARY_STATES.CREDENTIAL_UNREADABLE,
          reason: inspection.reason
        });
      }
      const hasClientConfig = Boolean(client.clientId && client.clientSecret);
      if (!hasClientConfig) {
        return buildStatus({
          kind: 'owner-account-refresh-token',
          hasStoredToken: true,
          ownerId,
          state: LIBRARY_STATES.CONFIGURATION_ERROR,
          reason: 'missing_client_config'
        });
      }
      return buildStatus({
        kind: 'owner-account-refresh-token',
        hasStoredToken: true,
        ownerId,
        state: failureState(),
        reason: lastFailure?.reason || null
      });
    }

    if (allowApiKey && envValue('GOOGLE_API_KEY')) {
      return buildStatus({
        kind: 'api-key',
        hasStoredToken: false,
        ownerId,
        state: LIBRARY_STATES.API_KEY
      });
    }

    return buildStatus({
      kind: 'none',
      hasStoredToken: false,
      ownerId,
      state: LIBRARY_STATES.NOT_CONFIGURED,
      reason: owner ? 'no_owner_credential' : 'no_owner'
    });
  }

  async function getAccessToken() {
    if (typeof isMultiUserMode === 'function' && !isMultiUserMode()) {
      return null;
    }

    const envRefreshToken = envValue('GOOGLE_REFRESH_TOKEN');
    const owner = getOwner();
    const client = getClientConfig();
    let cacheKey = null;
    let refreshToken = null;

    if (envRefreshToken) {
      cacheKey = 'env-library';
      refreshToken = envRefreshToken;
    } else {
      if (!owner) return null;
      const inspection = inspectOwnerCredential(owner);
      if (!inspection.present) return null;
      if (!inspection.usable) {
        recordFailure(LIBRARY_STATES.CREDENTIAL_UNREADABLE, inspection.reason, true);
        return null;
      }
      cacheKey = owner.id;
      refreshToken = inspection.token;
    }

    if (!client.clientId || !client.clientSecret) {
      recordFailure(LIBRARY_STATES.CONFIGURATION_ERROR, 'missing_client_config', true);
      return null;
    }

    // A cached, still-valid access token is a usable library credential even if
    // the refresh token was revoked a few minutes ago. Do not discard it early.
    const cached = typeof authMiddleware.getCachedAccessToken === 'function'
      ? authMiddleware.getCachedAccessToken(cacheKey)
      : null;
    if (cached?.accessToken) {
      if (!lastFailure) lastReadyAt = now();
      return cached.accessToken;
    }

    // A confirmed invalid_grant will not recover without an owner reconnect (or
    // a new GOOGLE_REFRESH_TOKEN + restart). Avoid hammering Google on each page.
    if (lastFailure?.permanent && lastFailure.reason === 'invalid_grant') {
      return null;
    }

    const result = await authMiddleware.refreshAccessToken({
      cacheKey,
      refreshToken,
      clientId: client.clientId,
      clientSecret: client.clientSecret
    });

    if (result?.ok) {
      clearFailure();
      return result.accessToken;
    }

    const failure = result || classifyRefreshFailure(new Error('empty refresh result'));
    const reason = failure.reason || 'refresh_failed';
    if (reason === 'invalid_grant') {
      recordFailure(LIBRARY_STATES.OWNER_RECONNECT_REQUIRED, reason, true);
    } else if (reason === 'missing_client_config' || reason === 'client_configuration') {
      recordFailure(LIBRARY_STATES.CONFIGURATION_ERROR, reason, true);
    } else if (reason === 'missing_refresh_token') {
      recordFailure(LIBRARY_STATES.NOT_CONFIGURED, reason, false);
    } else {
      recordFailure(LIBRARY_STATES.TEMPORARY_UNAVAILABLE, reason, false);
    }
    return null;
  }

  function invalidateAccessToken() {
    const owner = getOwner();
    if (typeof authMiddleware.clearCachedAccessToken === 'function') {
      authMiddleware.clearCachedAccessToken('env-library');
      if (owner?.id) authMiddleware.clearCachedAccessToken(owner.id);
    }
  }

  /**
   * Called only after an owner library (re)connect stored a new refresh token.
   * It clears a previous invalid_grant state so the next request uses the new
   * credential instead of remaining stuck as "reconnect required".
   */
  function recordCredentialUpdated() {
    clearFailure();
    decryptCache = { recordKey: null, result: null };
    invalidateAccessToken();
  }

  return {
    getStatus,
    getAccessToken,
    invalidateAccessToken,
    recordCredentialUpdated
  };
}

module.exports = {
  LIBRARY_STATES,
  LIBRARY_ACTIONS,
  guidanceFor,
  createLibraryConnection
};

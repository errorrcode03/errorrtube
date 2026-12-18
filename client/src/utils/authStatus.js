/**
 * Helpers for separating user Google authentication from the owner-managed
 * shared Google Drive library state in the client UI.
 */

const RECONNECT_LIBRARY_ACTIONS = new Set([
  'reconnect_library',
  'connect_library',
  'restore_or_reconnect',
]);

/**
 * Parses URL query parameters returned by /api/auth/google/callback without
 * dropping unrelated query params when cleaning the address bar.
 */
export function parseAuthCallbackSearch(search = '') {
  const raw = typeof search === 'string' ? search : '';
  const params = new URLSearchParams(raw);
  const authResult = (params.get('auth') || '').trim();
  const authCode = (params.get('code') || '').trim();
  const authMessage = (params.get('message') || '').trim();
  const authPurpose = (params.get('purpose') || '').trim();
  const deviceToken = (params.get('deviceToken') || '').trim();

  params.delete('auth');
  params.delete('code');
  params.delete('message');
  params.delete('purpose');
  params.delete('deviceToken');

  const remaining = params.toString();
  return {
    hasAuth: Boolean(authResult),
    authResult,
    authCode,
    authMessage,
    authPurpose,
    deviceToken,
    cleanSearch: remaining ? `?${remaining}` : '',
  };
}

/**
 * Returns a safe, actionable message when Google OAuth or owner Drive
 * reconnection is cancelled or fails.
 */
export function formatOAuthCallbackError(authCode = '', authMessage = '', options = {}) {
  const code = String(authCode || '').trim();
  const message = String(authMessage || '').trim();
  const isLibraryFlow = Boolean(options.isLibraryFlow || options.authPurpose === 'library');
  const isSignedIn = Boolean(options.isSignedIn);

  if (code === 'OAUTH_CANCELLED') {
    if (isLibraryFlow || isSignedIn) {
      return 'Google Drive authorization was cancelled before completion. Your previous library settings were left unchanged.';
    }
    return 'Google sign-in was cancelled. Click Sign in with Google whenever you are ready to try again.';
  }
  if (code === 'OAUTH_CLIENT_CONFIGURATION_ERROR') {
    return 'Google rejected the server’s OAuth client configuration (invalid or mismatched GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). Update server/.env with the active OAuth client credentials and restart the server.';
  }
  if (code === 'OAUTH_REDIRECT_URI_MISMATCH') {
    return 'Google rejected the callback URL (redirect_uri_mismatch). Verify that Google Cloud Console lists this deployment’s exact /api/auth/google/callback URI.';
  }
  if (code === 'OAUTH_STATE_INVALID') {
    return 'This Google authorization attempt expired or could not be verified. Start a fresh sign-in and complete it in the same browser session.';
  }
  if (code === 'DRIVE_PERMISSION_REQUIRED') {
    return message || 'Google Drive read-only permission was not granted. Reconnect Google Drive as the owner and allow read-only Drive access.';
  }
  if (code === 'DRIVE_REFRESH_TOKEN_MISSING') {
    return message || 'Google did not issue an offline Drive refresh token. Revoke previous app access in your Google Account or approve full consent, then reconnect.';
  }
  if (code === 'OWNER_ACCOUNT_MISMATCH') {
    return message || 'Only the configured owner Google account can reconnect the shared library. Sign in with the owner Google account and try again.';
  }
  if (code === 'OAUTH_UPSTREAM_UNAVAILABLE') {
    return message || 'Google sign-in is temporarily unreachable. Check network connectivity and try again shortly.';
  }
  if (code === 'LIBRARY_SOURCE_REQUIRED') {
    return message || 'First-time owner setup requires Google Drive read-only permission (or GOOGLE_REFRESH_TOKEN configured on the server). Approve Drive access and try again.';
  }
  if (code === 'OWNER_BOOTSTRAP_REQUIRED' || code === 'ACCOUNT_DISABLED' || code === 'GOOGLE_EMAIL_UNVERIFIED' || code === 'GOOGLE_IDENTITY_MISSING') {
    return message || 'This Google account cannot access the server right now.';
  }
  if (code.startsWith('INVITE_')) {
    return message || 'A valid invite code from the library owner is required to join.';
  }
  if (code === 'TOKEN_EXCHANGE_FAILED') {
    return message || 'Could not complete Google OAuth token exchange. Check the server OAuth client configuration and try again.';
  }
  return message || 'Google authentication failed. Please try again.';
}

/**
 * True only when the client knows the user session is allowed to request
 * authenticated discovery or shared Drive endpoints.
 */
export function shouldLoadAuthenticatedLibrary({
  isMultiUser = false,
  sessionChecked = false,
  user = null,
} = {}) {
  if (!isMultiUser) return true;
  return Boolean(sessionChecked && user);
}

/**
 * Computes safe role-aware UI state for shared library errors without exposing
 * tokens, secrets, stack traces, or owner recovery controls to members.
 */
export function getLibraryErrorMeta({
  isMultiUser = false,
  userRole = '',
  libraryAvailable = true,
  libraryState = 'unknown',
  libraryAction = 'none',
  libraryMessage = '',
  error = '',
} = {}) {
  const isOwner = userRole === 'owner';
  const showReconnectButton = Boolean(
    isMultiUser &&
    isOwner &&
    !libraryAvailable &&
    RECONNECT_LIBRARY_ACTIONS.has(libraryAction)
  );
  const showEncryptionRecoveryHint = Boolean(
    isMultiUser &&
    isOwner &&
    libraryState === 'credential_unreadable'
  );

  let title = isMultiUser ? 'Shared library temporarily unavailable' : 'Google Drive connection error';
  if (isMultiUser) {
    if (libraryState === 'configuration_error') {
      title = 'Server OAuth configuration error';
    } else if (libraryState === 'credential_unreadable') {
      title = 'Stored Google Drive credential cannot be decrypted';
    } else if (libraryState === 'owner_reconnect_required') {
      title = 'Owner Google Drive reconnection required';
    } else if (libraryState === 'not_configured') {
      title = 'Shared Google Drive library not connected';
    }
  }

  let fallbackMessage = 'The shared library is temporarily unavailable. Please try again shortly.';
  if (isMultiUser) {
    if (libraryState === 'configuration_error') {
      fallbackMessage = isOwner
        ? 'The server Google OAuth client configuration is incomplete or invalid. Verify GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET match in server/.env, restart the server, then reconnect Google Drive if needed.'
        : 'The shared library is temporarily unavailable because the server configuration needs owner attention.';
    } else if (libraryState === 'credential_unreadable') {
      fallbackMessage = isOwner
        ? 'The stored owner Google Drive credential cannot be decrypted with the active encryption key. Restore TOKEN_ENCRYPTION_KEY (or DATA_DIR/.secret.key), or use Settings -> Library Source -> Reconnect owner Google Drive.'
        : 'The shared library is temporarily unavailable. The owner must restore or reconnect the shared Google Drive source.';
    } else if (libraryState === 'owner_reconnect_required') {
      fallbackMessage = isOwner
        ? 'Your Google Drive library grant expired or was revoked. Use Reconnect owner Google Drive to restore library access. Your account session stays signed in.'
        : 'The library owner needs to reconnect Google Drive before the shared library can load.';
    } else if (libraryState === 'not_configured') {
      fallbackMessage = isOwner
        ? 'User sign-in is active, but no owner Google Drive source is connected yet. Connect Google Drive in Settings -> Library Source.'
        : 'The shared library has not been connected by the owner yet.';
    }
  } else {
    fallbackMessage = 'Could not load videos from Google Drive. Please check your connection and try again.';
  }

  return {
    title,
    message: libraryMessage || error || fallbackMessage,
    showReconnectButton,
    showEncryptionRecoveryHint,
    isOwner,
  };
}

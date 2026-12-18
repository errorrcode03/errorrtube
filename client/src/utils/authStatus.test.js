import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatOAuthCallbackError,
  getLibraryErrorMeta,
  parseAuthCallbackSearch,
  shouldLoadAuthenticatedLibrary,
} from './authStatus.js';

test('parseAuthCallbackSearch extracts OAuth params while preserving unrelated query params', () => {
  const parsed = parseAuthCallbackSearch('?foo=1&auth=error&code=OAUTH_CANCELLED&purpose=library&message=Sign-in+was+cancelled&bar=2');
  assert.equal(parsed.hasAuth, true);
  assert.equal(parsed.authResult, 'error');
  assert.equal(parsed.authCode, 'OAUTH_CANCELLED');
  assert.equal(parsed.authPurpose, 'library');
  assert.equal(parsed.authMessage, 'Sign-in was cancelled');
  assert.equal(parsed.cleanSearch, '?foo=1&bar=2');

  const none = parseAuthCallbackSearch('?folder=abc');
  assert.equal(none.hasAuth, false);
  assert.equal(none.cleanSearch, '?folder=abc');
});

test('formatOAuthCallbackError returns actionable non-leaking messages for cancellations and failures', () => {
  const cancelledLogin = formatOAuthCallbackError('OAUTH_CANCELLED', 'Sign-in was cancelled', { isSignedIn: false });
  assert.match(cancelledLogin, /cancelled/i);
  assert.match(cancelledLogin, /Sign in with Google/i);

  const cancelledLibrary = formatOAuthCallbackError('OAUTH_CANCELLED', 'cancelled', { isSignedIn: true, authPurpose: 'library' });
  assert.match(cancelledLibrary, /Google Drive authorization was cancelled/i);
  assert.doesNotMatch(cancelledLibrary, /secret|token/i);

  const clientCfg = formatOAuthCallbackError('OAUTH_CLIENT_CONFIGURATION_ERROR', '');
  assert.match(clientCfg, /GOOGLE_CLIENT_ID/);
  assert.match(clientCfg, /GOOGLE_CLIENT_SECRET/);

  const redirectErr = formatOAuthCallbackError('OAUTH_REDIRECT_URI_MISMATCH', '');
  assert.match(redirectErr, /\/api\/auth\/google\/callback/);

  const scopeErr = formatOAuthCallbackError('DRIVE_PERMISSION_REQUIRED', '');
  assert.match(scopeErr, /read-only/i);

  const missingRefresh = formatOAuthCallbackError('DRIVE_REFRESH_TOKEN_MISSING', '');
  assert.match(missingRefresh, /refresh token/i);

  const libReq = formatOAuthCallbackError('LIBRARY_SOURCE_REQUIRED', '');
  assert.match(libReq, /GOOGLE_REFRESH_TOKEN/);

  const expiredState = formatOAuthCallbackError('OAUTH_STATE_INVALID', '');
  assert.match(expiredState, /expired/i);
});

test('shouldLoadAuthenticatedLibrary blocks multi-user discovery/library calls before session confirmation', () => {
  assert.equal(shouldLoadAuthenticatedLibrary({ isMultiUser: true, sessionChecked: false, user: null }), false);
  assert.equal(shouldLoadAuthenticatedLibrary({ isMultiUser: true, sessionChecked: true, user: null }), false);
  assert.equal(shouldLoadAuthenticatedLibrary({ isMultiUser: true, sessionChecked: false, user: { id: 'acc_1' } }), false);
  assert.equal(shouldLoadAuthenticatedLibrary({ isMultiUser: true, sessionChecked: true, user: { id: 'acc_1' } }), true);
  assert.equal(shouldLoadAuthenticatedLibrary({ isMultiUser: false, sessionChecked: false, user: null }), true);
});

test('getLibraryErrorMeta separates owner recovery actions from member guidance', () => {
  const ownerExpired = getLibraryErrorMeta({
    isMultiUser: true,
    userRole: 'owner',
    libraryAvailable: false,
    libraryState: 'owner_reconnect_required',
    libraryAction: 'reconnect_library',
  });
  assert.equal(ownerExpired.showReconnectButton, true);
  assert.equal(ownerExpired.showEncryptionRecoveryHint, false);

  const memberExpired = getLibraryErrorMeta({
    isMultiUser: true,
    userRole: 'member',
    libraryAvailable: false,
    libraryState: 'owner_reconnect_required',
    libraryAction: 'none',
  });
  assert.equal(memberExpired.showReconnectButton, false);
  assert.equal(memberExpired.showEncryptionRecoveryHint, false);
  assert.match(memberExpired.message, /owner/i);

  const ownerUnreadable = getLibraryErrorMeta({
    isMultiUser: true,
    userRole: 'owner',
    libraryAvailable: false,
    libraryState: 'credential_unreadable',
    libraryAction: 'restore_or_reconnect',
  });
  assert.equal(ownerUnreadable.showReconnectButton, true);
  assert.equal(ownerUnreadable.showEncryptionRecoveryHint, true);
  assert.match(ownerUnreadable.message, /TOKEN_ENCRYPTION_KEY/);

  const memberUnreadable = getLibraryErrorMeta({
    isMultiUser: true,
    userRole: 'member',
    libraryAvailable: false,
    libraryState: 'credential_unreadable',
    libraryAction: 'none',
  });
  assert.equal(memberUnreadable.showReconnectButton, false);
  assert.equal(memberUnreadable.showEncryptionRecoveryHint, false);

  const ownerCfgError = getLibraryErrorMeta({
    isMultiUser: true,
    userRole: 'owner',
    libraryAvailable: false,
    libraryState: 'configuration_error',
    libraryAction: 'fix_server_configuration',
  });
  assert.equal(ownerCfgError.showReconnectButton, false);
  assert.match(ownerCfgError.title, /configuration/i);
});

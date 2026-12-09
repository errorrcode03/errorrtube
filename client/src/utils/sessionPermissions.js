/**
 * Session-administration permissions for the Settings modal.
 *
 * The library owner is the only administrator. A member may always sign out of
 * the device they are using, but revoking a session (their own other devices or
 * anyone else's) is an administrator action. The server enforces the same rule;
 * these helpers only keep the rendered controls in sync, so they are unit tested
 * instead of relying on DOM tests for a modal.
 */

export const ADMIN_ROLE = 'owner';

export function normalizeRole(role) {
  return typeof role === 'string' ? role.trim().toLowerCase() : '';
}

/** True only for the owner account (the app's administrator role). */
export function canRevokeSessions(role) {
  return normalizeRole(role) === ADMIN_ROLE;
}

/**
 * Which control a session row renders:
 *   'sign-out' — sign out of the device in use (available to every member)
 *   'revoke'   — administrator-only removal of a session
 *   null       — no control (a member looking at another device)
 */
export function getSessionRowAction(role, isCurrent) {
  if (isCurrent) return 'sign-out';
  return canRevokeSessions(role) ? 'revoke' : null;
}

export function getSessionRowLabel(action) {
  if (action === 'sign-out') return 'Sign out';
  if (action === 'revoke') return 'Revoke';
  return '';
}

/** The "sign out other sessions" shortcut is administrator-only too. */
export function canSignOutOtherSessions(role) {
  return canRevokeSessions(role);
}

/**
 * Detailed device/session rows (device name, browser/OS type, IP address,
 * session identifiers, login and last-seen timestamps) are administrator-only.
 * The server omits them from member responses; this keeps the UI in sync.
 */
export function canViewSessionDetails(role) {
  return canRevokeSessions(role);
}

/**
 * Generic, non-identifying status text for a member's Devices screen. It never
 * mentions a device name, type, IP address, user agent, session id, or time.
 */
export function getMemberDeviceSummary(summary) {
  const currentDeviceSignedIn = summary?.currentDeviceSignedIn === true;
  const rawOtherCount = Number(summary?.otherSessionCount);
  const otherSessionCount = Number.isFinite(rawOtherCount) && rawOtherCount > 0
    ? Math.floor(rawOtherCount)
    : 0;

  let others;
  if (otherSessionCount === 0) others = 'No other sessions are active';
  else if (otherSessionCount === 1) others = '1 other session is active';
  else others = `${otherSessionCount} other sessions are active`;

  return {
    currentDevice: currentDeviceSignedIn ? 'This device is signed in' : 'This device is not signed in',
    others
  };
}


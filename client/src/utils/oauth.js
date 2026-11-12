/**
 * Shared Google OAuth URL helpers.
 *
 * The owner generates invite links as `/?invite=<code>`. Any sign-in entry
 * point must forward that code to `/api/auth/google`, because the server reads
 * it from the OAuth request query before the Google redirect.
 */

export function normalizeInviteCode(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

export function getInviteCodeFromSearch(search) {
  try {
    const params = new URLSearchParams(search || '');
    return normalizeInviteCode(params.get('invite') || '');
  } catch {
    return '';
  }
}

export function buildGoogleAuthUrl(serverUrl, { inviteCode = '' } = {}) {
  const base = serverUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  const url = new URL('/api/auth/google', base);
  const invite = normalizeInviteCode(inviteCode);
  if (invite) {
    url.searchParams.set('invite', invite);
  }
  return url.toString();
}

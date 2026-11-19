/**
 * Shared Google OAuth URL helpers.
 *
 * The owner generates invite links as `/?invite=<code>`. Any sign-in entry
 * point must forward that code to `/api/auth/google`, because the server reads
 * it from the OAuth request query before the Google redirect.
 */

export function normalizeInviteCode(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  // Accept either a raw invitation code or a pasted invitation link.
  if (/[?&#]invite=/i.test(trimmed) || /^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed, typeof window !== 'undefined' ? window.location.origin : 'https://errorrtube.in');
      const queryValue = url.searchParams.get('invite');
      if (queryValue) return queryValue.trim();
      const hash = new URLSearchParams(url.hash.replace(/^#/, ''));
      const hashValue = hash.get('invite');
      if (hashValue) return hashValue.trim();
    } catch {
      // Fall through to the raw value.
    }
  }
  return trimmed;
}

export function getInviteCodeFromSearch(search) {
  try {
    const params = new URLSearchParams(search || '');
    return normalizeInviteCode(params.get('invite') || '');
  } catch {
    return '';
  }
}

export function buildGoogleAuthUrl(serverUrl, { inviteCode = '', client = '', purpose = '' } = {}) {
  const base = serverUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  const url = new URL('/api/auth/google', base);
  const invite = normalizeInviteCode(inviteCode);
  if (invite) {
    url.searchParams.set('invite', invite);
  }
  if (client === 'android' || client === 'firetv') url.searchParams.set('client', client);
  if (purpose === 'library') url.searchParams.set('purpose', 'library');
  return url.toString();
}

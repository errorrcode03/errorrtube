export const GOOGLE_ACCOUNT_URL = 'https://myaccount.google.com/';

// Initials fallback for a missing or broken profile image. Prefers the real
// display name, then the email local part; never returns more than two glyphs.
export function getInitials(name, email) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanEmail = typeof email === 'string' ? email.trim() : '';
  let source = cleanName;
  if (!source && cleanEmail) {
    const at = cleanEmail.indexOf('@');
    source = at > 0 ? cleanEmail.slice(0, at) : cleanEmail;
    source = source.replace(/[._-]+/g, ' ');
  }
  const words = source.split(/\s+/).filter(Boolean);
  let letters = '';
  if (words.length >= 2) {
    letters = `${Array.from(words[0])[0] || ''}${Array.from(words[words.length - 1])[0] || ''}`;
  } else if (words.length === 1) {
    letters = Array.from(words[0])[0] || '';
  }
  const initials = letters.toLocaleUpperCase();
  return initials || 'U';
}

// The avatar popover action list, in display order. Each entry carries only
// presentation metadata; handlers are wired by the component.
export function getAccountMenuItems({ isMultiUser = false } = {}) {
  const items = [
    { id: 'google-account', label: 'Google Account', kind: 'external-link', href: GOOGLE_ACCOUNT_URL },
    { id: 'history', label: 'History', kind: 'action' }
  ];
  if (isMultiUser) {
    items.push({ id: 'switch-account', label: 'Switch account', kind: 'action' });
  }
  items.push({ id: 'sign-out', label: 'Sign out', kind: 'action' });
  return items;
}

// Canonical watch URLs are tiny and framework-free: errorrTube has no router,
// so App and the player coordinate through the History API directly.
const WATCH_PATH_RE = /^\/watch\/([A-Za-z0-9_-]{1,256})\/?$/;
const WATCH_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;

export function parseWatchPath(pathname) {
  if (typeof pathname !== 'string') return null;
  const match = WATCH_PATH_RE.exec(pathname);
  return match ? match[1] : null;
}

export function isValidWatchId(fileId) {
  return typeof fileId === 'string' && WATCH_ID_RE.test(fileId);
}

export function buildWatchPath(fileId) {
  return isValidWatchId(fileId) ? `/watch/${fileId}` : '/';
}

export function buildHomePath() {
  return '/';
}

export function isWatchPath(pathname) {
  return parseWatchPath(pathname) !== null;
}

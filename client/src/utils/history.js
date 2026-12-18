export const HISTORY_WINDOW_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function safeTimestamp(value) {
  const ts = Number(value);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

function safeTitle(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 300);
}

// Start of the rolling seven-day window (inclusive).
export function getHistoryWindowStart(now = Date.now(), days = HISTORY_WINDOW_DAYS) {
  const base = Number.isFinite(now) ? now : Date.now();
  const span = Number.isFinite(days) && days > 0 ? days : HISTORY_WINDOW_DAYS;
  return base - span * DAY_MS;
}

// Normalize a server record into the History row shape. Malformed values are
// clamped instead of trusted, so a bad record can never break the screen.
export function normalizeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (typeof entry.id !== 'string' || !entry.id.trim() || entry.id.length > 256) return null;
  const duration = Number(entry.duration);
  const currentTime = Number(entry.currentTime);
  const progress = Number(entry.progress);
  const updatedAt = safeTimestamp(entry.updatedAt);
  if (!updatedAt) return null;
  return {
    id: entry.id.trim(),
    title: safeTitle(entry.title),
    currentTime: Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0,
    duration: Number.isFinite(duration) ? Math.max(0, duration) : 0,
    progress: Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : 0,
    watched: Boolean(entry.watched),
    updatedAt
  };
}

// Rolling seven days, distinct videos, newest activity first.
export function filterRecentHistory(entries, now = Date.now()) {
  const base = Number.isFinite(now) ? now : Date.now();
  const since = getHistoryWindowStart(base);
  const latestById = new Map();
  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = normalizeHistoryEntry(raw);
    if (!entry) continue;
    if (entry.updatedAt < since || entry.updatedAt > base + 60 * 1000) continue;
    const existing = latestById.get(entry.id);
    if (!existing || entry.updatedAt > existing.updatedAt) latestById.set(entry.id, entry);
  }
  return Array.from(latestById.values()).sort((a, b) => (b.updatedAt - a.updatedAt) || a.id.localeCompare(b.id));
}

export function toLocalDateKey(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Local calendar date heading: Today, Yesterday, then a stable short date.
export function formatHistoryDayHeading(timestamp, now = Date.now()) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const today = new Date(now);
  if (Number.isNaN(today.getTime())) return '';
  const key = toLocalDateKey(timestamp);
  if (key === toLocalDateKey(now)) return 'Today';
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (key === toLocalDateKey(yesterday.getTime())) return 'Yesterday';
  const base = `${WEEKDAYS[date.getDay()]}, ${MONTHS[date.getMonth()]} ${date.getDate()}`;
  return date.getFullYear() === today.getFullYear() ? base : `${base}, ${date.getFullYear()}`;
}

export function groupHistoryByDay(entries, now = Date.now()) {
  const groups = [];
  const indexByKey = new Map();
  for (const entry of filterRecentHistory(entries, now)) {
    const key = toLocalDateKey(entry.updatedAt);
    if (!indexByKey.has(key)) {
      indexByKey.set(key, groups.length);
      groups.push({ key, heading: formatHistoryDayHeading(entry.updatedAt, now), entries: [] });
    }
    groups[indexByKey.get(key)].entries.push(entry);
  }
  return groups;
}

export function formatWatchTime(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function getWatchProgressPercent(record) {
  if (!record || typeof record !== 'object') return 0;
  if (record.watched) return 100;
  const progress = Number(record.progress);
  if (!Number.isFinite(progress)) return 0;
  return Math.max(0, Math.min(100, Math.round(progress)));
}

/**
 * The app-wide definition of "watched" for badges, the Continue tab and the
 * Unwatched library sorts: explicitly marked watched, at least 90% progress,
 * or within the final 15 seconds of the video. Always evaluate the CURRENT
 * account's own record — another account's history must never mark a video
 * watched for this user.
 */
export function isVideoWatched(record) {
  if (!record || typeof record !== 'object') return false;
  return Boolean(
    record.watched ||
    record.progress >= 90 ||
    (record.duration > 0 && record.currentTime >= record.duration - 15)
  );
}

export function getWatchProgressLabel(record) {
  const percent = getWatchProgressPercent(record);
  if (percent >= 100) return 'Watched';
  if (percent <= 0) return 'Not started';
  return `${percent}% watched`;
}

// Reopen a history row through the existing player: it only needs the file id
// and a display name; stream metadata is resolved by the server as usual.
export function buildHistoryPlaybackVideo(entry) {
  const normalized = normalizeHistoryEntry(entry);
  if (!normalized) return null;
  const video = { id: normalized.id, name: normalized.title || 'Untitled video' };
  if (normalized.duration > 0) {
    video.videoMediaMetadata = { durationMillis: Math.round(normalized.duration * 1000) };
  }
  return video;
}

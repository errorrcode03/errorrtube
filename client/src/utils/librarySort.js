/**
 * Library sort orders shared by the desktop <select>, the TV cycle button,
 * the stored per-account preference, and the server's preference validation.
 *
 * `unwatched-asc` / `unwatched-desc` show only videos the current account has
 * not watched (the app-wide watched definition in utils/history.js), ordered
 * by the video's Google Drive upload timestamp (createdTime). Folders have no
 * watch history, so they are never hidden by these orders — they keep the
 * matching upload-time ordering instead.
 */

import { isVideoWatched } from './history.js';

export const LIBRARY_SORT_OPTIONS = Object.freeze([
  'date-desc',
  'date-asc',
  'name-asc',
  'name-desc',
  'unwatched-asc',
  'unwatched-desc'
]);

/**
 * The single source of sort-choice metadata for every UI surface that offers
 * the library sort: the VideoGrid <select> (longLabel), the TV cycle button
 * (label), and the Configuration page (label + longLabel). Keep the exact
 * unwatched label strings stable — they are user-facing contract.
 */
export const LIBRARY_SORT_CHOICES = Object.freeze([
  Object.freeze({ value: 'date-desc', label: 'Newest', longLabel: 'Date Added (Newest)' }),
  Object.freeze({ value: 'date-asc', label: 'Oldest', longLabel: 'Date Added (Oldest)' }),
  Object.freeze({ value: 'name-asc', label: 'A \u2192 Z', longLabel: 'Title (A - Z)' }),
  Object.freeze({ value: 'name-desc', label: 'Z \u2192 A', longLabel: 'Title (Z - A)' }),
  Object.freeze({ value: 'unwatched-asc', label: 'Unwatched \u2192', longLabel: 'Unwatched (Old to New)' }),
  Object.freeze({ value: 'unwatched-desc', label: '\u2190 Unwatched', longLabel: 'Unwatched (New to Old)' })
]);

const UNWATCHED_SORTS = new Set(['unwatched-asc', 'unwatched-desc']);

export function isUnwatchedSort(sortOrder) {
  return UNWATCHED_SORTS.has(sortOrder);
}

/**
 * Keep only videos the current account has NOT watched. `watchHistory` must be
 * the current account's own history map (keyed by Drive file ID); a video with
 * no entry in that map is unwatched, so another account's history can never
 * hide a video from this user. Folders are not videos and are not passed here.
 */
export function filterUnwatchedVideos(files, watchHistory) {
  return (Array.isArray(files) ? files : []).filter((video) => {
    if (!video || !video.id) return false;
    return !isVideoWatched(watchHistory?.[video.id]);
  });
}

/**
 * The video's Google Drive upload timestamp in milliseconds, or 0 when the
 * record has no valid `createdTime`. Deliberately never falls back to
 * `modifiedTime`: a later edit must not reorder the library as if it were a
 * new upload. Catalog-serialized records expose the same instant as
 * `driveCreatedTime`.
 */
export function getUploadTimestampMs(video) {
  if (!video || typeof video !== 'object') return 0;
  const raw = video.createdTime ?? video.driveCreatedTime;
  if (typeof raw !== 'string' && typeof raw !== 'number') return 0;
  const parsed = typeof raw === 'number' ? raw : Date.parse(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function byUploadTime(a, b, direction) {
  const timeA = getUploadTimestampMs(a);
  const timeB = getUploadTimestampMs(b);
  if (timeA !== timeB) return direction === 'asc' ? timeA - timeB : timeB - timeA;
  // Stable secondary ordering for identical or missing upload timestamps:
  // title first, then the Drive file ID as the final tiebreaker.
  const titleA = String(a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true, sensitivity: 'base' });
  if (titleA !== 0) return titleA;
  return String(a.id ?? '').localeCompare(String(b.id ?? ''));
}

function byName(a, b, direction) {
  return direction === 'asc'
    ? (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' })
    : (b.name || '').localeCompare(a.name || '', undefined, { numeric: true, sensitivity: 'base' });
}

function byDriveDate(a, b, direction) {
  // Existing behavior for the plain date orders: upload time, with the
  // modified time as the listing's fallback exactly as before.
  const timeA = new Date(a.createdTime || a.modifiedTime || 0).getTime();
  const timeB = new Date(b.createdTime || b.modifiedTime || 0).getTime();
  return direction === 'asc' ? timeA - timeB : timeB - timeA;
}

/**
 * Pure sort used by DriveContext. Callers filter unwatched videos upstream
 * (VideoGrid) using the current account's watch history; folders pass through
 * untouched and keep a deterministic upload-time order under the unwatched
 * sorts so they are never accidentally hidden.
 */
export function sortItemsByOrder(items, sortOrder = 'date-desc') {
  const safeItems = Array.isArray(items) ? [...items] : [];
  switch (sortOrder) {
    case 'name-asc':
      return safeItems.sort((a, b) => byName(a, b, 'asc'));
    case 'name-desc':
      return safeItems.sort((a, b) => byName(a, b, 'desc'));
    case 'date-asc':
      return safeItems.sort((a, b) => byDriveDate(a, b, 'asc'));
    case 'unwatched-asc':
    case 'unwatched-desc': {
      const direction = sortOrder === 'unwatched-asc' ? 'asc' : 'desc';
      return safeItems.sort((a, b) => {
        // Folders (no watch history) keep the matching upload-time ordering.
        const folderA = a?.isFolder === true;
        const folderB = b?.isFolder === true;
        if (folderA !== folderB) return folderA ? -1 : 1;
        return byUploadTime(a, b, direction);
      });
    }
    case 'date-desc':
    default:
      return safeItems.sort((a, b) => byDriveDate(a, b, 'desc'));
  }
}

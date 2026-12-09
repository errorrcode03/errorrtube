import { getServerUrl } from './helpers.js';

export class CatalogApiError extends Error {
  constructor(message, status = 0, code = '') {
    super(message);
    this.name = 'CatalogApiError';
    this.status = status;
    this.code = code;
  }
}

async function request(path, options = {}) {
  const response = await fetch(`${getServerUrl()}${path}`, {
    credentials: 'same-origin',
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    throw new CatalogApiError(
      payload?.message || payload?.error || `Catalog request failed (${response.status})`,
      response.status,
      payload?.code || ''
    );
  }
  return payload;
}

export function buildCatalogSearchParams({
  query = '',
  category = '',
  minDuration = '',
  maxDuration = '',
  addedAfter = '',
  addedBefore = '',
  sort = 'relevance',
  page = 1,
  pageSize = 24,
  includeDraft = false
} = {}) {
  const params = new URLSearchParams();
  if (String(query || '').trim()) params.set('q', String(query).trim());
  if (String(category || '').trim()) params.set('category', String(category).trim());
  if (minDuration !== '' && minDuration !== null && minDuration !== undefined) params.set('minDuration', String(minDuration));
  if (maxDuration !== '' && maxDuration !== null && maxDuration !== undefined) params.set('maxDuration', String(maxDuration));
  if (addedAfter) params.set('addedAfter', String(addedAfter));
  if (addedBefore) params.set('addedBefore', String(addedBefore));
  if (sort) params.set('sort', String(sort));
  params.set('page', String(Math.max(1, parseInt(page, 10) || 1)));
  params.set('pageSize', String(Math.min(60, Math.max(1, parseInt(pageSize, 10) || 24))));
  if (includeDraft) params.set('includeDraft', '1');
  return params;
}

export async function fetchWatchPage(fileId) {
  return request(`/api/catalog/watch/${encodeURIComponent(fileId)}`);
}

export async function fetchCatalogHome() {
  return request('/api/catalog/home');
}

export async function searchCatalog(options = {}) {
  return request(`/api/catalog/search?${buildCatalogSearchParams(options).toString()}`);
}

export async function updateCatalogEntry(fileId, patch) {
  return request(`/api/catalog/${encodeURIComponent(fileId)}`, {
    method: 'PUT',
    body: JSON.stringify(patch)
  });
}

export async function fetchCatalogStats() {
  return request('/api/catalog/stats');
}

export async function startCatalogBackfill() {
  return request('/api/catalog/backfill', { method: 'POST', body: '{}' });
}

export async function fetchCatalogBackfill() {
  return request('/api/catalog/backfill');
}

// Convert a catalog record into the shape the existing video cards and
// player already understand. `name` stays the Drive filename so codec and
// extension detection keep working; `displayTitle` is presentation only.
export function catalogItemToVideo(item) {
  if (!item || !item.fileId) return null;
  const durationMillis = Number(item.durationMillis) || 0;
  return {
    id: item.fileId,
    name: item.driveName || item.title || item.fileId,
    displayTitle: item.displayTitle || item.title || item.driveName || item.fileId,
    catalogTitle: item.title || '',
    description: item.description || '',
    category: item.category || '',
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    status: item.status || 'published',
    mimeType: item.mimeType || 'video/mp4',
    size: Number(item.size) || 0,
    videoMediaMetadata: {
      durationMillis,
      width: Number(item.width) || 0,
      height: Number(item.height) || 0
    },
    createdTime: item.driveCreatedTime || item.addedAt || item.createdAt || null,
    modifiedTime: item.driveModifiedTime || item.updatedAt || null,
    thumbnailOverride: item.thumbnailOverride || null,
    thumbnailUrl: item.thumbnailUrl || null,
    subtitles: Array.isArray(item.subtitles) ? item.subtitles.map((subtitle) => ({ ...subtitle })) : [],
    viewCount: Number(item.viewCount) || 0,
    catalog: item,
    isDemo: String(item.fileId).startsWith('demo-')
  };
}

export function catalogItemsToVideos(items) {
  return (Array.isArray(items) ? items : []).map(catalogItemToVideo).filter(Boolean);
}

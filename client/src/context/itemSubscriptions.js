// Narrowed subscription registries for per-item rendering optimization
export const itemWatchListeners = new Map(); // fileId -> Set<() => void>
export const itemFavoriteListeners = new Map(); // fileId -> Set<() => void>
export const itemViewCountListeners = new Map(); // fileId -> Set<() => void>

export const activeWatchHistoryRef = { current: {} };
export const activeFavoritesRef = { current: [] };
export const activeViewCountsRef = { current: {} };

export function subscribeItemWatch(fileId, callback) {
  if (!itemWatchListeners.has(fileId)) itemWatchListeners.set(fileId, new Set());
  itemWatchListeners.get(fileId).add(callback);
  return () => {
    const set = itemWatchListeners.get(fileId);
    if (set) {
      set.delete(callback);
      if (set.size === 0) itemWatchListeners.delete(fileId);
    }
  };
}

export function subscribeItemFavorite(fileId, callback) {
  if (!itemFavoriteListeners.has(fileId)) itemFavoriteListeners.set(fileId, new Set());
  itemFavoriteListeners.get(fileId).add(callback);
  return () => {
    const set = itemFavoriteListeners.get(fileId);
    if (set) {
      set.delete(callback);
      if (set.size === 0) itemFavoriteListeners.delete(fileId);
    }
  };
}

export function subscribeItemViewCount(fileId, callback) {
  if (!itemViewCountListeners.has(fileId)) itemViewCountListeners.set(fileId, new Set());
  itemViewCountListeners.get(fileId).add(callback);
  return () => {
    const set = itemViewCountListeners.get(fileId);
    if (set) {
      set.delete(callback);
      if (set.size === 0) itemViewCountListeners.delete(fileId);
    }
  };
}

export function notifyItemWatch(fileId) {
  itemWatchListeners.get(fileId)?.forEach((fn) => fn());
}

export function notifyItemFavorite(fileId) {
  itemFavoriteListeners.get(fileId)?.forEach((fn) => fn());
}

export function notifyItemViewCount(fileId) {
  itemViewCountListeners.get(fileId)?.forEach((fn) => fn());
}

import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import axios from 'axios';
import { getServerUrl, mergeWatchHistories } from '../utils/helpers';
import { LIBRARY_SORT_OPTIONS, sortItemsByOrder } from '../utils/librarySort';
import safeStorage from '../utils/storage';
import { buildGoogleAuthUrl, getInviteCodeFromSearch, normalizeInviteCode } from '../utils/oauth';
import { startNativeSignIn } from '../utils/nativeAuth';
import { clearAudioLanguagePreference, clearSessionMediaInfo } from '../utils/audioPreference';
import {
  formatOAuthCallbackError,
  parseAuthCallbackSearch,
  shouldLoadAuthenticatedLibrary
} from '../utils/authStatus';

import {
  subscribeItemWatch,
  subscribeItemFavorite,
  subscribeItemViewCount,
  notifyItemWatch,
  notifyItemFavorite,
  notifyItemViewCount,
  activeWatchHistoryRef,
  activeFavoritesRef,
  activeViewCountsRef
} from './itemSubscriptions';

export {
  subscribeItemWatch,
  subscribeItemFavorite,
  subscribeItemViewCount
};

/**
 * Narrowed hook: subscribes only to changes for a specific video's watch history item.
 * Prevents periodic playback timeupdates from re-rendering the whole library.
 */
export function useVideoWatchHistory(fileId) {
  const subscribe = useCallback((onStoreChange) => {
    return subscribeItemWatch(fileId, onStoreChange);
  }, [fileId]);

  const getSnapshot = useCallback(() => {
    return activeWatchHistoryRef.current?.[fileId] || null;
  }, [fileId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Narrowed hook: subscribes only to whether a specific video is favorited.
 * Returns a stable boolean so components update only when their own favorite status changes.
 */
export function useIsVideoFavorite(fileId) {
  const subscribe = useCallback((onStoreChange) => {
    return subscribeItemFavorite(fileId, onStoreChange);
  }, [fileId]);

  const getSnapshot = useCallback(() => {
    return Array.isArray(activeFavoritesRef.current) && activeFavoritesRef.current.includes(fileId);
  }, [fileId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * Narrowed hook: subscribes only to view count changes for a specific video.
 */
export function useVideoViewCount(fileId) {
  const subscribe = useCallback((onStoreChange) => {
    return subscribeItemViewCount(fileId, onStoreChange);
  }, [fileId]);

  const getSnapshot = useCallback(() => {
    return activeViewCountsRef.current?.[fileId] ?? null;
  }, [fileId]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const DEFAULT_TARGET_FOLDER_ID = import.meta.env?.VITE_DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z';
const DEFAULT_GOOGLE_CLIENT_ID = import.meta.env?.VITE_GOOGLE_CLIENT_ID || '';
const DEFAULT_API_KEY = import.meta.env?.VITE_GOOGLE_API_KEY || '';
const ACCOUNT_PREFERENCE_SORTS = LIBRARY_SORT_OPTIONS;

function getAccountPreferencesStorageKey(accountId) {
  return `errorrtube_preferences_${accountId}`;
}

const PENDING_INVITE_SESSION_KEY = 'errorrtube_pending_invite';

function readSessionString(key) {
  try {
    return window.sessionStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeSessionString(key, value) {
  try {
    if (value) window.sessionStorage.setItem(key, value);
    else window.sessionStorage.removeItem(key);
  } catch {}
}

function initialInviteCode() {
  const fromUrl = getInviteCodeFromSearch(window.location.search);
  return fromUrl || readSessionString(PENDING_INVITE_SESSION_KEY);
}

function readInitialAccountPreferences() {
  const cachedMultiUser = safeStorage.getJSON('drivestream_multiuser', true, (v) => typeof v === 'boolean');
  if (cachedMultiUser) return null;
  const cachedUser = safeStorage.getJSON('drivestream_user', null, (value) => value && typeof value === 'object');
  if (!cachedUser?.id) return null;
  return safeStorage.getJSON(getAccountPreferencesStorageKey(cachedUser.id), null, (value) =>
    value && typeof value === 'object' && !Array.isArray(value)
  );
}

const DriveContext = createContext(null);

export function DriveProvider({ children }) {
  const [initialAccountPreferences] = useState(readInitialAccountPreferences);
  const isProductionDomain = typeof window !== 'undefined' && (
    window.location.hostname === 'errorrtube.in' || window.location.hostname.endsWith('.errorrtube.in')
  );
  const initialMultiUser = isProductionDomain ? true : safeStorage.getJSON('drivestream_multiuser', true, (v) => typeof v === 'boolean');
  const [mode, setMode] = useState(() => safeStorage.getItem('drivestream_mode', 'drive'));
  const [token, setToken] = useState(() => (initialMultiUser ? '' : safeStorage.getItem('drivestream_token', '')));
  const [serverOAuthSession, setServerOAuthSession] = useState(false);
  const [apiKey, setApiKey] = useState(() => (initialMultiUser ? '' : safeStorage.getItem('drivestream_api_key', DEFAULT_API_KEY)));
  const [googleClientId, setGoogleClientId] = useState(
    () => safeStorage.getItem('drivestream_client_id', DEFAULT_GOOGLE_CLIENT_ID)
  );
  const [targetFolderId, setTargetFolderId] = useState(
    () => (initialMultiUser ? DEFAULT_TARGET_FOLDER_ID : (initialAccountPreferences?.targetFolderId || safeStorage.getItem('drivestream_folder_id', DEFAULT_TARGET_FOLDER_ID)))
  );

  const [user, setUser] = useState(() => {
    if (initialMultiUser) return null;
    return safeStorage.getJSON('drivestream_user', null, (v) => v && typeof v === 'object' && !Array.isArray(v) && (typeof v.email === 'string' || typeof v.name === 'string'));
  });

  const [isMultiUser, setIsMultiUser] = useState(() => initialMultiUser);
  const [userRole, setUserRole] = useState('');
  const [activeSessions, setActiveSessions] = useState([]);
  // Members receive a generic self-service summary instead of device rows.
  const [deviceSummary, setDeviceSummary] = useState(null);
  const [invites, setInvites] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [inviteCode, setInviteCodeState] = useState(initialInviteCode);
  const [authConfig, setAuthConfig] = useState(null);
  const [authExpired, setAuthExpired] = useState(false);
  const [sessionChecked, setSessionChecked] = useState(false);
  const [sessionError, setSessionError] = useState(null);
  const [authError, setAuthError] = useState(null);
  const clearAuthError = useCallback(() => setAuthError(null), []);
  const userRef = useRef(user);
  useEffect(() => { userRef.current = user; }, [user]);
  const [libraryAvailable, setLibraryAvailable] = useState(true);
  const [libraryState, setLibraryState] = useState('unknown');
  const [libraryMessage, setLibraryMessage] = useState('');
  const [libraryOwnerActionRequired, setLibraryOwnerActionRequired] = useState(false);
  const [libraryAction, setLibraryAction] = useState('none');

  // Keep the UI aligned with the server's actual credential state. A stored
  // but undecryptable/revoked owner token must not be shown as "Connected".
  const applyLibraryStatus = useCallback((data) => {
    if (!data || typeof data !== 'object') return;
    if (typeof data.libraryAvailable === 'boolean') setLibraryAvailable(data.libraryAvailable);
    if (typeof data.libraryState === 'string') setLibraryState(data.libraryState);
    if (typeof data.libraryMessage === 'string') setLibraryMessage(data.libraryMessage);
    if (typeof data.libraryOwnerActionRequired === 'boolean') setLibraryOwnerActionRequired(data.libraryOwnerActionRequired);
    if (typeof data.libraryAction === 'string') setLibraryAction(data.libraryAction);
  }, []);

  const refreshLibraryStatus = useCallback(async () => {
    try {
      const res = await axios.get(`${getServerUrl()}/api/session`, { withCredentials: true });
      applyLibraryStatus(res.data);
      return res.data;
    } catch {
      return null;
    }
  }, [applyLibraryStatus]);

  const reconnectLibrary = useCallback(() => {
    setAuthError(null);
    const url = buildGoogleAuthUrl(getServerUrl(), { purpose: 'library' });
    window.location.assign(url);
  }, []);

  const setInviteCode = useCallback((value) => {
    const normalized = normalizeInviteCode(value);
    setInviteCodeState(normalized);
    writeSessionString(PENDING_INVITE_SESSION_KEY, normalized);
  }, []);

  const [deviceToken, setDeviceToken] = useState('');
  const [isPaired, setIsPaired] = useState(false);
  const [pairingState, setPairingState] = useState(() => {
    const hostname = window.location.hostname;
    return (['localhost', '127.0.0.1'].includes(hostname) || initialMultiUser) ? 'idle' : 'checking';
  });
  const pairingInProgressRef = useRef(false);

  const [adminToken, setAdminTokenState] = useState(() => safeStorage.getItem('errorrtube_admin_token', ''));
  const updateAdminToken = (t) => {
    const val = (t || '').trim();
    setAdminTokenState(val);
    if (val) {
      safeStorage.setItem('errorrtube_admin_token', val);
    } else {
      safeStorage.removeItem('errorrtube_admin_token');
    }
  };

  const [, setTokenTimestamp] = useState(
    () => safeStorage.getItem('drivestream_token_time', '')
  );
  const isRefreshingRef = useRef(false);
  const silentRenewalFailedRef = useRef(false);

  const [files, setFiles] = useState([]);
  const [folders, setFolders] = useState([]);
  const [nextPageToken, setNextPageToken] = useState(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [viewCounts, setViewCounts] = useState({});
  const viewCountsRef = useRef({});

  // Sort/filter preference: 'date-desc' | 'date-asc' | 'name-asc' | 'name-desc' |
  // 'unwatched-asc' (Unwatched, oldest upload first) | 'unwatched-desc' (Unwatched, newest upload first)
  const [sortBy, setSortByState] = useState(() => {
    const val = initialAccountPreferences?.sortBy || safeStorage.getItem('errorrtube_sort', 'date-desc');
    return LIBRARY_SORT_OPTIONS.includes(val) ? val : 'date-desc';
  });

  const setSortBy = (val) => {
    if (!ACCOUNT_PREFERENCE_SORTS.includes(val)) return;
    setSortByState(val);
  };

  // Pure, shared ordering (see utils/librarySort.js). Unwatched sorts only
  // reorder here; the unwatched filtering itself happens on the video list in
  // VideoGrid using the current account's own watch history.
  const sortItems = useCallback((items, sortOrder = sortBy) => {
    return sortItemsByOrder(items, sortOrder);
  }, [sortBy]);

  const sortedFiles = useMemo(() => sortItems(files, sortBy), [files, sortBy, sortItems]);
  const sortedFolders = useMemo(() => sortItems(folders, sortBy), [folders, sortBy, sortItems]);
  const [folderStack, setFolderStack] = useState([
    { id: targetFolderId, name: 'Shared Video Folder' }
  ]);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState('');
  const inFlightAbortRef = useRef(null);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery.trim());
    }, 300);
    return () => clearTimeout(handler);
  }, [searchQuery]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [isSessionExpired, setIsSessionExpired] = useState(false);

  const [networkInfo, setNetworkInfo] = useState(null);
  const [activeVideo, setActiveVideo] = useState(null);
  const [isMobileQRModalOpen, setIsMobileQRModalOpen] = useState(false);
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isPlayerMinimized, setIsPlayerMinimized] = useState(false);

  // In-app non-blocking toast notifications
  const [toasts, setToasts] = useState([]);
  const showToast = useCallback((message, type = 'info') => {
    const id = Date.now() + Math.random().toString(36).substring(2, 7);
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
  }, []);

  const dismissToast = useCallback((id) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Watch history and progress (persisted permanently with sticky watched status)
  const [watchHistory, setWatchHistory] = useState(() => {
    if (initialMultiUser) return {};
    const saved = safeStorage.getJSON('drivestream_history', {}, (v) => v && typeof v === 'object' && !Array.isArray(v));
    return mergeWatchHistories({}, saved);
  });

  // Seven-day history read model for the account menu (server-scoped).
  const [recentHistory, setRecentHistory] = useState([]);
  const [recentHistoryStatus, setRecentHistoryStatus] = useState('idle');
  const [recentHistoryTruncated, setRecentHistoryTruncated] = useState(false);

  // Favorites (strictly guaranteed to be an array)
  const [favorites, setFavorites] = useState(() => {
    if (initialMultiUser) return [];
    if (Array.isArray(initialAccountPreferences?.favorites)) return initialAccountPreferences.favorites;
    return safeStorage.getJSON('drivestream_favorites', [], (v) => Array.isArray(v));
  });

  const currentFolder = folderStack[folderStack.length - 1];
  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const isDriveConnected = Boolean(token || serverOAuthSession || apiKey);

  const watchHistoryRef = useRef(watchHistory);
  const historySaveTimerRef = useRef(null);

  // Keep narrowed subscriber registries synced with current references
  activeWatchHistoryRef.current = watchHistoryRef.current;
  activeFavoritesRef.current = favorites;
  activeViewCountsRef.current = viewCountsRef.current;

  useEffect(() => {
    activeFavoritesRef.current = favorites;
  }, [favorites]);

  useEffect(() => {
    activeViewCountsRef.current = viewCounts;
  }, [viewCounts]);

  const flushWatchHistoryToStorage = useCallback((historyObj) => {
    if (historySaveTimerRef.current) {
      clearTimeout(historySaveTimerRef.current);
      historySaveTimerRef.current = null;
    }
    safeStorage.setJSON('drivestream_history', historyObj || watchHistoryRef.current);
  }, []);

  // Debounced persistence to avoid repeated whole-history serialization on hot playback paths
  useEffect(() => {
    watchHistoryRef.current = watchHistory;
    activeWatchHistoryRef.current = watchHistory;
    if (historySaveTimerRef.current) clearTimeout(historySaveTimerRef.current);
    historySaveTimerRef.current = setTimeout(() => {
      historySaveTimerRef.current = null;
      safeStorage.setJSON('drivestream_history', watchHistory);
    }, 1500);

    return () => {
      if (historySaveTimerRef.current) {
        clearTimeout(historySaveTimerRef.current);
        historySaveTimerRef.current = null;
      }
    };
  }, [watchHistory]);

  // Flush on page unload so no progress is lost
  useEffect(() => {
    const handleBeforeUnload = () => {
      flushWatchHistoryToStorage(watchHistoryRef.current);
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [flushWatchHistoryToStorage]);

  useEffect(() => {
    safeStorage.setItem('drivestream_mode', mode);
  }, [mode]);

  // Device authorization is HttpOnly-cookie-only so native media requests and
  // all API requests share the same credential without exposing it to JS.
  useEffect(() => {
    const interceptor = axios.interceptors.request.use((config) => {
      config.withCredentials = true;
      // Explicit same-origin signal for state-changing API requests. The server
      // also validates Origin/Referer and relies on SameSite=Lax cookies.
      config.headers = config.headers || {};
      if (typeof config.headers.set === 'function') {
        config.headers.set('X-ErrorrTube-CSRF', '1');
      } else {
        config.headers['X-ErrorrTube-CSRF'] = '1';
      }
      return config;
    });
    return () => axios.interceptors.request.eject(interceptor);
  }, []);

  // Autoplay next video preference (persisted to safeStorage)
  const [autoPlayNext, setAutoPlayNextState] = useState(() => {
    if (typeof initialAccountPreferences?.autoPlayNext === 'boolean') return initialAccountPreferences.autoPlayNext;
    return safeStorage.getJSON('errorrtube_autoplay', true, (v) => typeof v === 'boolean');
  });

  const setAutoPlayNext = (val) => {
    setAutoPlayNextState(val);
  };

  const toggleAutoPlayNext = () => {
    setAutoPlayNextState(prev => {
      return !prev;
    });
  };

  const [preferencesReadyAccountId, setPreferencesReadyAccountId] = useState('');
  const preferencesReadyAccountRef = useRef('');
  const preferencesDirtyRef = useRef(false);
  const preferenceSaveTimerRef = useRef(null);
  const accountPreferencesRef = useRef({ favorites, sortBy, autoPlayNext, targetFolderId });

  useEffect(() => {
    accountPreferencesRef.current = { favorites, sortBy, autoPlayNext, targetFolderId };
  }, [favorites, sortBy, autoPlayNext, targetFolderId]);

  const persistAccountPreferences = useCallback(async (accountId, preferences) => {
    try {
      await axios.put(`${getServerUrl()}/api/account/preferences`, preferences, { withCredentials: true });
      if (preferencesReadyAccountRef.current === accountId &&
          JSON.stringify(accountPreferencesRef.current) === JSON.stringify(preferences)) {
        preferencesDirtyRef.current = false;
        safeStorage.removeItem('drivestream_favorites');
        safeStorage.removeItem('errorrtube_sort');
        safeStorage.removeItem('errorrtube_autoplay');
        safeStorage.removeItem('drivestream_folder_id');
      }
      return true;
    } catch (err) {
      console.warn('Could not sync account preferences:', err.message);
      return false;
    }
  }, []);

  // Legacy mode keeps preferences in this browser. Multi-user mode keeps an
  // account-scoped local cache and saves the authoritative copy on the server.
  useEffect(() => {
    const preferences = { favorites, sortBy, autoPlayNext, targetFolderId };
    if (!isMultiUser) {
      safeStorage.setJSON('drivestream_favorites', favorites);
      safeStorage.setItem('errorrtube_sort', sortBy);
      safeStorage.setJSON('errorrtube_autoplay', autoPlayNext);
      safeStorage.setItem('drivestream_folder_id', targetFolderId);
      return;
    }

    if (!user?.id) return;
    safeStorage.setJSON(getAccountPreferencesStorageKey(user.id), preferences);
    if (!serverOAuthSession || preferencesReadyAccountId !== user.id || preferencesReadyAccountRef.current !== user.id) return;

    preferencesDirtyRef.current = true;
    if (preferenceSaveTimerRef.current) clearTimeout(preferenceSaveTimerRef.current);
    preferenceSaveTimerRef.current = setTimeout(() => {
      preferenceSaveTimerRef.current = null;
      persistAccountPreferences(user.id, preferences);
    }, 400);

    return () => {
      if (preferenceSaveTimerRef.current) {
        clearTimeout(preferenceSaveTimerRef.current);
        preferenceSaveTimerRef.current = null;
      }
    };
  }, [favorites, sortBy, autoPlayNext, targetFolderId, isMultiUser, user?.id, serverOAuthSession, preferencesReadyAccountId, persistAccountPreferences]);

  const updateClientId = (id) => {
    setGoogleClientId(id);
    safeStorage.setItem('drivestream_client_id', id);
  };

  const updateApiKey = (key) => {
    setApiKey(key);
    safeStorage.setItem('drivestream_api_key', key);
  };

  const updateTargetFolder = (fId) => {
    setTargetFolderId(fId);
    setFolderStack([{ id: fId, name: 'Shared Video Folder' }]);
  };

  const applyAccountPreferences = useCallback((accountId, remotePreferences, serverTargetFolderId, currentAccountId) => {
    if (!accountId) return;

    const current = accountPreferencesRef.current;
    if (preferencesReadyAccountRef.current && preferencesReadyAccountRef.current !== accountId && preferenceSaveTimerRef.current) {
      clearTimeout(preferenceSaveTimerRef.current);
      preferenceSaveTimerRef.current = null;
    }
    if (preferencesReadyAccountRef.current && preferencesReadyAccountRef.current !== accountId) {
      preferencesDirtyRef.current = false;
    }
    const cached = safeStorage.getJSON(getAccountPreferencesStorageKey(accountId), null, (value) =>
      value && typeof value === 'object' && !Array.isArray(value)
    );
    const fallbackSource = cached || (currentAccountId && currentAccountId !== accountId
      ? { favorites: [], sortBy: 'date-desc', autoPlayNext: true, targetFolderId: DEFAULT_TARGET_FOLDER_ID }
      : current);
    const fallback = {
      favorites: Array.isArray(fallbackSource.favorites) ? fallbackSource.favorites : [],
      sortBy: ACCOUNT_PREFERENCE_SORTS.includes(fallbackSource.sortBy) ? fallbackSource.sortBy : 'date-desc',
      autoPlayNext: typeof fallbackSource.autoPlayNext === 'boolean' ? fallbackSource.autoPlayNext : true,
      targetFolderId: fallbackSource.targetFolderId || DEFAULT_TARGET_FOLDER_ID
    };
    const server = remotePreferences && typeof remotePreferences === 'object' ? remotePreferences : {};
    const next = {
      favorites: Array.isArray(server.favorites) ? server.favorites : fallback.favorites,
      sortBy: ACCOUNT_PREFERENCE_SORTS.includes(server.sortBy) ? server.sortBy : fallback.sortBy,
      autoPlayNext: typeof server.autoPlayNext === 'boolean' ? server.autoPlayNext : fallback.autoPlayNext,
      targetFolderId: server.targetFolderId || serverTargetFolderId || fallback.targetFolderId || DEFAULT_TARGET_FOLDER_ID
    };

    accountPreferencesRef.current = next;
    if (JSON.stringify(current.favorites) !== JSON.stringify(next.favorites)) setFavorites(next.favorites);
    if (current.sortBy !== next.sortBy) setSortByState(next.sortBy);
    if (current.autoPlayNext !== next.autoPlayNext) setAutoPlayNextState(next.autoPlayNext);
    if (current.targetFolderId !== next.targetFolderId) {
      setTargetFolderId(next.targetFolderId);
      setFolderStack([{ id: next.targetFolderId, name: 'Shared Video Folder' }]);
    }

    preferencesReadyAccountRef.current = accountId;
    setPreferencesReadyAccountId(accountId);
  }, []);

  // Wait for Google Identity Services SDK to load in browser
  const waitForGoogleSDK = useCallback(() => {
    return new Promise((resolve) => {
      if (window.google?.accounts?.oauth2) return resolve(true);
      let count = 0;
      const interval = setInterval(() => {
        count++;
        if (window.google?.accounts?.oauth2) {
          clearInterval(interval);
          resolve(true);
        } else if (count >= 25) {
          clearInterval(interval);
          resolve(false);
        }
      }, 150);
    });
  }, []);

  // Sync token to local backend server
  const syncTokenWithServer = useCallback(async (newToken, userInfo) => {
    try {
      const storedAdminToken = safeStorage.getItem('errorrtube_admin_token', '');
      const headers = storedAdminToken ? { 'x-admin-token': storedAdminToken } : {};
      await axios.post(`${getServerUrl()}/api/session`, {
        token: newToken,
        clientId: googleClientId,
        targetFolderId,
        userEmail: userInfo?.email || '',
        userName: userInfo?.name || '',
        userPicture: userInfo?.picture || '',
        tokenTimestamp: safeStorage.getItem('drivestream_token_time', Date.now().toString())
      }, { headers });
      setServerOAuthSession(Boolean(newToken));
      console.log('Synced Google Drive session with local LAN server');
    } catch (err) {
      console.warn('Could not sync token with server:', err.message);
    }
  }, [targetFolderId, googleClientId]);

  // Silently renew access token in background: checks backend refresh token first, then falls back to GIS
  const refreshTokenSilently = useCallback(async (isInteractive = false) => {
    if (isRefreshingRef.current) return false;

    // 1. First attempt: check if server has a permanent refresh_token configured (works on both PC & mobile!)
    try {
      const serverRes = await axios.post(`${getServerUrl()}/api/auth/refresh`);
      if (serverRes.data?.success) {
        console.log('Token successfully renewed via backend refresh_token!');
        setToken('');
        setServerOAuthSession(true);
        safeStorage.removeItem('drivestream_token');
        const sessionRes = await axios.get(`${getServerUrl()}/api/session`);
        const sessionData = sessionRes.data || {};
        if (sessionData.userEmail) {
          const syncedUser = {
            email: sessionData.userEmail,
            name: sessionData.userName || sessionData.userEmail,
            picture: sessionData.userPicture || ''
          };
          setUser(syncedUser);
          safeStorage.setJSON('drivestream_user', syncedUser);
        }
        if (sessionData.tokenTimestamp) {
          setTokenTimestamp(sessionData.tokenTimestamp);
          safeStorage.setItem('drivestream_token_time', sessionData.tokenTimestamp);
        }
        setIsSessionExpired(false);
        setError(null);
        return true;
      }
    } catch {}

    // Multi-user sessions are cookie-authenticated; the server refreshes the
    // shared owner library token itself. Never fall back to browser GIS tokens.
    if (isMultiUser) return false;
    if (!isLocalhost) return false;
    if (isInteractive) {
      silentRenewalFailedRef.current = false;
    } else if (silentRenewalFailedRef.current) {
      return false;
    }

    const ready = await waitForGoogleSDK();
    if (!ready || !googleClientId) {
      return false;
    }

    const savedUser = user || safeStorage.getJSON('drivestream_user', null, (v) => v && typeof v === 'object');

    if (!savedUser?.email && !isInteractive) {
      return false;
    }

    isRefreshingRef.current = true;

    return new Promise((resolve) => {
      try {
        const client = window.google.accounts.oauth2.initTokenClient({
          client_id: googleClientId,
          scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email',
          callback: async (response) => {
            isRefreshingRef.current = false;
            if (response.access_token) {
              silentRenewalFailedRef.current = false;
              const newAccessToken = response.access_token;
              console.log('Google token renewed seamlessly in background');
              setToken(newAccessToken);
              setServerOAuthSession(true);
              safeStorage.setItem('drivestream_token', newAccessToken);
              const now = Date.now().toString();
              setTokenTimestamp(now);
              safeStorage.setItem('drivestream_token_time', now);
              setIsSessionExpired(false);
              setError(null);

              let updatedUser = savedUser;
              if (!savedUser) {
                try {
                  const userRes = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
                    headers: { Authorization: `Bearer ${newAccessToken}` }
                  });
                  updatedUser = userRes.data;
                  setUser(updatedUser);
                  safeStorage.setJSON('drivestream_user', updatedUser);
                } catch (e) {
                  console.warn('Could not fetch user profile details:', e.message);
                }
              }

              await syncTokenWithServer(newAccessToken, updatedUser);
              resolve(true);
            } else {
              console.warn('Google token renewal returned non-token response:', response);
              resolve(false);
            }
          },
          error_callback: (err) => {
            isRefreshingRef.current = false;
            console.warn('Google token renewal error callback:', err);
            resolve(false);
          }
        });

        // Prompt '' suppresses consent screen and account chooser if previously granted
        const reqConfig = isInteractive
          ? (savedUser?.email ? { prompt: '', hint: savedUser.email } : { prompt: 'select_account' })
          : { prompt: '', hint: savedUser?.email || '' };

        client.requestAccessToken(reqConfig);
      } catch (err) {
        isRefreshingRef.current = false;
        console.warn('Failed to invoke Google token request:', err);
        resolve(false);
      }
    });
  }, [isLocalhost, isMultiUser, googleClientId, user, waitForGoogleSDK, syncTokenWithServer]);

  // Sync session & credentials from PC server over local Wi-Fi or Tailscale VPN
  const syncWithHost = useCallback(async (isManual = false) => {
    try {
      const sessionRes = await axios.get(`${getServerUrl()}/api/session`, { withCredentials: true });
      const data = sessionRes.data;
      setSessionError(null);

      if (typeof data.isMultiUser === 'boolean') {
        setIsMultiUser(data.isMultiUser);
        safeStorage.setJSON('drivestream_multiuser', data.isMultiUser);
      }

      if (data.isMultiUser) {
        setIsMultiUser(true);
        setUserRole(data.role || '');
        if (data.googleClientId) {
          setGoogleClientId(data.googleClientId);
        }
        if (data.isAuthenticated) {
          const previousAccountId = userRef.current?.id || '';
          if (previousAccountId && data.accountId && previousAccountId !== data.accountId) {
            clearAudioLanguagePreference();
            clearSessionMediaInfo();
          }
          const syncedUser = {
            id: data.accountId,
            email: data.userEmail,
            name: data.userName || data.userEmail,
            picture: data.userPicture || '',
            role: data.role || 'member'
          };
          setUser(syncedUser);
          safeStorage.setJSON('drivestream_user', syncedUser);
          setServerOAuthSession(true);
          setIsPaired(true);
          setPairingState('paired');
          setUserRole(data.role || '');
          setAuthExpired(false);
          applyLibraryStatus(data);
          // Multi-user mode never uses browser-stored Google tokens or the
          // server admin token. Purge any legacy values left by older builds.
          safeStorage.removeItem('drivestream_token');
          safeStorage.removeItem('drivestream_token_time');
          safeStorage.removeItem('drivestream_api_key');
          safeStorage.removeItem('errorrtube_admin_token');
          setToken('');
          setApiKey('');
          if (data.accountId) setInviteCode('');
          setSearchQuery('');
          setActiveVideo(null);
          setIsPlayerMinimized(false);
          setNextPageToken(null);
          setHasMore(false);
          applyAccountPreferences(data.accountId, data.preferences, data.targetFolderId, previousAccountId);
          if (data.watchHistory && typeof data.watchHistory === 'object') {
            setWatchHistory(data.watchHistory);
            flushWatchHistoryToStorage(data.watchHistory);
          }
          setIsSessionExpired(false);
          setError(null);
          return {
            success: true,
            user: data.userEmail,
            isPaired: true,
            libraryAvailable: Boolean(data.libraryAvailable),
            libraryState: data.libraryState || 'unknown',
            libraryMessage: data.libraryMessage || ''
          };
        } else {
          // Multi-user sign-out/session revocation must not leave another
          // account's library, history, or favorites visible in this app.
          clearAudioLanguagePreference();
          clearSessionMediaInfo();
          const hadAccountScopedIdentity = Boolean(userRef.current?.id);
          setUser(null);
          setUserRole('');
          setToken('');
          setApiKey('');
          setFiles([]);
          setFolders([]);
          setNextPageToken(null);
          setHasMore(false);
          setWatchHistory({});
          if (hadAccountScopedIdentity) {
            setFavorites([]);
            setSortByState('date-desc');
            setAutoPlayNextState(true);
            setTargetFolderId(DEFAULT_TARGET_FOLDER_ID);
            accountPreferencesRef.current = {
              favorites: [],
              sortBy: 'date-desc',
              autoPlayNext: true,
              targetFolderId: DEFAULT_TARGET_FOLDER_ID
            };
          }
          preferencesReadyAccountRef.current = '';
          setPreferencesReadyAccountId('');
          setActiveSessions([]);
          setDeviceSummary(null);
          setInvites([]);
          setAccounts([]);
          setActiveVideo(null);
          setIsPlayerMinimized(false);
          setSearchQuery('');
          if (hadAccountScopedIdentity) setFolderStack([{ id: DEFAULT_TARGET_FOLDER_ID, name: 'Shared Video Folder' }]);
          setError(null);
          safeStorage.removeItem('drivestream_user');
          safeStorage.removeItem('drivestream_token');
          safeStorage.removeItem('drivestream_token_time');
          safeStorage.removeItem('drivestream_api_key');
          safeStorage.removeItem('drivestream_history');
          if (hadAccountScopedIdentity) safeStorage.removeItem('drivestream_favorites');
          setServerOAuthSession(false);
          setIsPaired(false);
          setPairingState('idle');
          setAuthExpired(false);
          applyLibraryStatus(data);
          return {
            success: false,
            isMultiUser: true,
            libraryAvailable: Boolean(data.libraryAvailable),
            libraryState: data.libraryState || 'unknown',
            libraryMessage: data.libraryMessage || ''
          };
        }
      }

      if (data.isPaired) {
        setIsPaired(true);
        setPairingState('paired');
      }

      if (data.isPaired || data.isLocalhost || data.isAuthenticated || data.hasToken || data.hasOAuth || data.hasApiKey) {
        console.log('Auto-synced session from local server');
        setServerOAuthSession(Boolean(data.hasOAuth));
        if (data.googleClientId) {
          setGoogleClientId(data.googleClientId);
          safeStorage.setItem('drivestream_client_id', data.googleClientId);
        }
        // API keys remain host-side and are never returned to remote clients.
        if (data.targetFolderId) {
          setTargetFolderId(data.targetFolderId);
        }
        if (data.tokenTimestamp) {
          setTokenTimestamp(data.tokenTimestamp);
          safeStorage.setItem('drivestream_token_time', data.tokenTimestamp);
        }
        if (data.userEmail) {
          const syncedUser = {
            email: data.userEmail,
            name: data.userName || data.userEmail,
            picture: data.userPicture || ''
          };
          setUser(syncedUser);
          safeStorage.setJSON('drivestream_user', syncedUser);
        }
        if (data.watchHistory && typeof data.watchHistory === 'object') {
          setWatchHistory(prev => {
            const merged = mergeWatchHistories(prev, data.watchHistory);
            flushWatchHistoryToStorage(merged);
            return merged;
          });
        }
        setIsSessionExpired(false);
        setError(null);
        return { success: true, user: data.userEmail, isPaired: data.isPaired };
      } else {
        setServerOAuthSession(false);
        if (!isLocalhost && !data.isPaired) {
          clearAudioLanguagePreference();
          clearSessionMediaInfo();
          setIsPaired(false);
          setPairingState('unpaired');
          setIsSessionExpired(false);
          setError('This browser is not paired with the host. On the host PC, open Stream on Mobile and scan the current pairing QR code.');
        }
        if (isManual) {
          if (!isLocalhost && !data.isPaired) {
            return {
              success: false,
              message: 'This mobile device is not paired with the host PC. Please scan the QR code on your PC to pair.'
            };
          }
          return {
            success: false,
            message: 'PC server is not connected to Google Drive yet. Please open errorrTube on your PC (http://localhost:5000 or http://localhost:5173) and click "Connect Drive" first.'
          };
        }
      }
    } catch (err) {
      console.warn('Could not sync with host server:', err.message);
      if (isMultiUser || isProductionDomain) {
        setSessionError('Could not verify your session with the server. Check your connection and try again.');
        return { success: false, sessionError: true };
      }
      if (!isLocalhost && !pairingInProgressRef.current && !isMultiUser && !isProductionDomain) {
        const needsPairing = err.response?.status === 401 && err.response?.data?.code === 'DEVICE_PAIRING_REQUIRED';
        if (needsPairing) {
          setIsPaired(false);
          setPairingState('unpaired');
        } else {
          const isQuickTunnel = window.location.hostname.endsWith('.trycloudflare.com');
          setPairingState(isQuickTunnel ? 'tunnel-unavailable' : 'server-unreachable');
        }
      }
      if (isManual) {
        return {
          success: false,
          message: `Cannot reach PC server at ${getServerUrl()}. Make sure your phone and PC are connected to the same Wi-Fi router or Tailscale VPN.`
        };
      }
    } finally {
      setSessionChecked(true);
    }
    return { success: false };
  }, [isLocalhost, isMultiUser, isProductionDomain, applyAccountPreferences, setInviteCode, applyLibraryStatus]);

  // Automatic one-time QR pair code claim on mobile (legacy single-user only).
  useEffect(() => {
    if (isMultiUser) return;
    const params = new URLSearchParams(window.location.search);
    const originalHash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    const hashParams = new URLSearchParams(originalHash);
    const pairCode = params.get('pair') || params.get('pairCode') || hashParams.get('pair') || hashParams.get('pairCode');
    const pairingNetwork = hashParams.get('network') || params.get('network');
    if (pairCode) {
      pairingInProgressRef.current = true;
      setPairingState('claiming');
      setIsPaired(false);
      // Remove the bearer link from the address bar before making any requests.
      params.delete('pair');
      params.delete('pairCode');
      params.delete('network');
      hashParams.delete('pair');
      hashParams.delete('pairCode');
      hashParams.delete('network');
      const newSearch = params.toString() ? `?${params.toString()}` : '';
      const newHash = hashParams.toString() ? `#${hashParams.toString()}` : '';
      const cleanUrl = `${window.location.pathname}${newSearch}${newHash}`;
      window.history.replaceState({}, document.title, cleanUrl);

      axios.post(`${getServerUrl()}/api/pair/claim`, { pairCode }, { withCredentials: true })
        .then(async (res) => {
          if (res.data?.success) {
            // A successful claim response alone does not prove this browser
            // accepted the HttpOnly cookie. Verify it from this same origin.
            const status = await axios.get(`${getServerUrl()}/api/session`, { withCredentials: true });
            if (!status.data?.isPaired) {
              const verificationError = new Error('The browser did not confirm its paired device cookie.');
              verificationError.code = 'PAIRING_COOKIE_NOT_CONFIRMED';
              throw verificationError;
            }
            setDeviceToken('');
            setIsPaired(true);
            setPairingState('paired');
            if (res.data.userEmail) {
              const syncedUser = {
                email: res.data.userEmail,
                name: res.data.userName || res.data.userEmail,
                picture: res.data.userPicture || ''
              };
              setUser(syncedUser);
              safeStorage.setJSON('drivestream_user', syncedUser);
            }
            showToast('This browser is paired with the host.', 'success');
            setError(null);
          }
        })
        .catch((err) => {
          const code = err.response?.data?.code || err.code;
          const isTunnelTarget = pairingNetwork === 'remote' || window.location.hostname.endsWith('.trycloudflare.com');
          let nextState = 'failed';
          if (code === 'PAIRING_LINK_USED') nextState = 'used';
          else if (code === 'PAIRING_LINK_EXPIRED') nextState = 'expired';
          else if (code === 'PAIRING_LINK_INVALID') nextState = 'invalid';
          else if (!err.response) nextState = isTunnelTarget ? 'tunnel-unavailable' : 'server-unreachable';
          setPairingState(nextState);
          const errMsg = err.response?.data?.error || err.message;
          setIsPaired(false);
          setError(`Pairing required: ${errMsg}`);
          showToast(`Pairing failed: ${errMsg}`, 'error');
        })
        .finally(() => {
          pairingInProgressRef.current = false;
        });
    }
  }, [isMultiUser, showToast, syncWithHost]);

  // On PC: automatically sync existing localStorage credentials & history to the backend server
  useEffect(() => {
    if (isLocalhost && !isMultiUser && (token || apiKey)) {
      const storedAdminToken = safeStorage.getItem('errorrtube_admin_token', '');
      const headers = storedAdminToken ? { 'x-admin-token': storedAdminToken } : {};
      axios.post(`${getServerUrl()}/api/session`, {
        token,
        clientId: googleClientId,
        apiKey,
        targetFolderId,
        userEmail: user?.email || '',
        userName: user?.name || '',
        userPicture: user?.picture || '',
        tokenTimestamp: safeStorage.getItem('drivestream_token_time', Date.now().toString()),
        watchHistory: watchHistoryRef.current
      }, { headers }).then(() => {
        console.log('Pushed PC credentials to local server session');
      }).catch(err => console.warn('Could not push PC session:', err.message));
    }
  }, [isLocalhost, token, apiKey, googleClientId, targetFolderId, user]);

  // Synchronize watch history for the same Gmail account across mobile and laptop
  useEffect(() => {
    const syncGmailHistory = () => {
      if (isMultiUser && user?.id && preferencesReadyAccountRef.current === user.id) {
        if (preferencesDirtyRef.current) {
          if (!preferenceSaveTimerRef.current) {
            persistAccountPreferences(user.id, { ...accountPreferencesRef.current });
          }
        } else {
          axios.get(`${getServerUrl()}/api/account/preferences`, { withCredentials: true })
            .then((res) => {
              if (res.data?.preferences && preferencesReadyAccountRef.current === user.id &&
                  !preferenceSaveTimerRef.current && !preferencesDirtyRef.current) {
                applyAccountPreferences(user.id, res.data.preferences, res.data.preferences.targetFolderId, user.id);
              }
            })
            .catch(() => {});
        }
      }

      const userEmail = user?.email || (() => {
        try {
          return safeStorage.getJSON('drivestream_user', null)?.email || '';
        } catch {
          return '';
        }
      })();

      const query = userEmail ? `?userEmail=${encodeURIComponent(userEmail)}` : '';
      axios.get(`${getServerUrl()}/api/history${query}`, { withCredentials: true })
        .then((res) => {
          if (res.data?.watchHistory && typeof res.data.watchHistory === 'object') {
            setWatchHistory((prev) => {
              const merged = mergeWatchHistories(prev, res.data.watchHistory);
              flushWatchHistoryToStorage(merged);
              return merged;
            });
          }
        })
        .catch(() => {});
    };

    syncGmailHistory();

    const onFocus = () => syncGmailHistory();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        syncGmailHistory();
      }
    };

    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = setInterval(syncGmailHistory, 15000);

    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(interval);
    };
  }, [user, isMultiUser, applyAccountPreferences, persistAccountPreferences]);

  // Fetch local network info and QR code from server
  const fetchNetworkInfo = useCallback(async () => {
    if (isMultiUser && userRole !== 'owner') return null;
    try {
      const headers = adminToken && !isMultiUser ? { 'x-admin-token': adminToken } : {};
      const res = await axios.get(`${getServerUrl()}/api/network`, { headers });
      setNetworkInfo(res.data);

      if (!token && res.data.hasSession) {
        await syncWithHost();
      }
      return res.data;
    } catch (err) {
      console.warn('Network info unavailable or server offline:', err.message);
      return null;
    }
  }, [token, syncWithHost, adminToken, isMultiUser, userRole]);

  useEffect(() => {
    syncWithHost();
    fetchNetworkInfo();
  }, [syncWithHost, fetchNetworkInfo]);

  // Periodic Auto-Sync on Mobile (every 3 seconds when not paired and not logged in)
  useEffect(() => {
    if (isMultiUser || isLocalhost || token || isPaired || pairingState === 'claiming') return;

    const interval = setInterval(async () => {
      const res = await syncWithHost();
      if (res.success) {
        console.log('Mobile paired with PC Google Drive session!');
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [isMultiUser, isLocalhost, token, isPaired, pairingState, syncWithHost]);

  // Proactive background auto-renew: check every 5 minutes
  // If the token is older than 40 minutes, silently refresh it so it never expires!
  useEffect(() => {
    if (!isLocalhost || isMultiUser) return;

    const interval = setInterval(async () => {
      // Do not attempt renewal if using API key mode or if renewal failed previously
      if (!token || silentRenewalFailedRef.current) return;

      const savedUser = user || safeStorage.getJSON('drivestream_user', null);
      if (!savedUser?.email) return;

      const savedTime = safeStorage.getItem('drivestream_token_time', '');
      const age = savedTime ? Date.now() - parseInt(savedTime, 10) : Infinity;

      if (age > 40 * 60 * 1000) {
        console.log('Background timer: Proactively renewing Google token to prevent expiration');
        await refreshTokenSilently(false);
      }
    }, 5 * 60 * 1000);

    return () => clearInterval(interval);
  }, [isMultiUser, isLocalhost, user, token, refreshTokenSilently]);

  // On mount and when tab becomes active again: check token age and renew if needed
  useEffect(() => {
    if (!isLocalhost || isMultiUser) return;

    const checkAndRenew = async () => {
      if (!token || silentRenewalFailedRef.current) return;

      const savedUser = user || safeStorage.getJSON('drivestream_user', null);
      if (!savedUser?.email) return;

      const savedTime = safeStorage.getItem('drivestream_token_time', '');
      const age = savedTime ? Date.now() - parseInt(savedTime, 10) : Infinity;

      if (age > 45 * 60 * 1000) {
        console.log('App active: Silently refreshing token on focus/mount');
        await refreshTokenSilently(false);
      }
    };

    checkAndRenew();

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        checkAndRenew();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [isMultiUser, isLocalhost, user, token, refreshTokenSilently]);

  const handleSessionExpired = useCallback(async (hadUser = false) => {
    setAuthExpired(Boolean(hadUser));
    setFiles([]);
    setFolders([]);
    setNextPageToken(null);
    setHasMore(false);
    setError(hadUser ? 'Your session has expired or was revoked. Sign in again to continue.' : null);
    await syncWithHost(false);
  }, [syncWithHost]);

  // Fetch files and folders with silent auto-recovery & request cancellation
  const loadContent = useCallback(async function fetchContent(bypassAutoRefresh = false) {
    // Abort previous in-flight request to avoid race conditions
    if (inFlightAbortRef.current) {
      try { inFlightAbortRef.current.abort(); } catch {}
    }

    if (!shouldLoadAuthenticatedLibrary({ isMultiUser, sessionChecked, user })) {
      setFiles([]);
      setFolders([]);
      setNextPageToken(null);
      setHasMore(false);
      setError(null);
      setLoading(false);
      return;
    }

    const abortController = new AbortController();
    inFlightAbortRef.current = abortController;

    setLoading(true);
    setError(null);

    const serverUrl = getServerUrl();
    const folderId = currentFolder?.id || targetFolderId;

    // Check if token is expired before sending request - only if a token currently exists and is approaching 50 minutes
    if (!bypassAutoRefresh && isLocalhost && !isMultiUser && token && !silentRenewalFailedRef.current) {
      const savedUser = user || safeStorage.getJSON('drivestream_user', null);
      const savedTime = safeStorage.getItem('drivestream_token_time', '');
      const age = savedTime ? Date.now() - parseInt(savedTime, 10) : 0;

      if (savedUser?.email && age > 50 * 60 * 1000) {
        console.log('Token older than 50 minutes. Performing proactive renewal...');
        const refreshed = await refreshTokenSilently(false);
        if (refreshed) {
          return;
        }
      }
    }

    try {
      const activeTok = safeStorage.getItem('drivestream_token', '') || token;
      const headers = {};
      if (activeTok && isLocalhost && !isMultiUser) headers.Authorization = `Bearer ${activeTok}`;

      const params = {
        folderId,
        search: debouncedSearchQuery
      };
      if (apiKey && isLocalhost && !isMultiUser) params.apiKey = apiKey;

      const filesRes = await axios.get(`${serverUrl}/api/drive/files`, {
        headers,
        params,
        withCredentials: true,
        signal: abortController.signal
      });

      const driveFolders = filesRes.data?.folders || [];
      const driveFiles = filesRes.data?.files || [];
      const hasContent = driveFiles.length > 0 || driveFolders.length > 0;

      if (filesRes.data?.sessionExpired) {
        if (!isMultiUser && !bypassAutoRefresh && (isLocalhost || token) && !silentRenewalFailedRef.current) {
          console.log('Session expired notice received. Attempting silent renewal...');
          const renewed = await refreshTokenSilently(false);
          if (renewed) {
            return fetchContent(true);
          }
        }
        setToken('');
        setServerOAuthSession(false);
        safeStorage.removeItem('drivestream_token');

        if (isMultiUser) {
          setIsSessionExpired(false);
          setLibraryAvailable(false);
          if (filesRes.data?.libraryState) setLibraryState(filesRes.data.libraryState);
          if (filesRes.data?.libraryMessage) setLibraryMessage(filesRes.data.libraryMessage);
          if (typeof filesRes.data?.libraryOwnerActionRequired === 'boolean') setLibraryOwnerActionRequired(filesRes.data.libraryOwnerActionRequired);
          if (filesRes.data?.libraryAction) setLibraryAction(filesRes.data.libraryAction);
          setError(filesRes.data?.message || 'The owner library source is unavailable. Ask the owner to reconnect Google Drive.');
        } else if (apiKey && hasContent) {
          setIsSessionExpired(false);
          setError(null);
        } else {
          setIsSessionExpired(true);
          setError(
            !isLocalhost && isPaired
              ? 'The host PC is not connected to Google Drive. Please log in to Google Drive on the host PC.'
              : (filesRes.data?.message || 'Your Google Drive session has expired. Click below to reconnect.')
          );
        }
      } else {
        setIsSessionExpired(false);
        if (isMultiUser) {
          setLibraryAvailable(true);
          setLibraryState('ready');
          setLibraryMessage('');
          setLibraryOwnerActionRequired(false);
          setLibraryAction('none');
        }
        setError(null);
      }

      setFiles(driveFiles);
      setFolders(driveFolders);
      setNextPageToken(filesRes.data?.nextPageToken || null);
      setHasMore(Boolean(filesRes.data?.hasMore));
    } catch (err) {
      if (axios.isCancel(err) || err.name === 'CanceledError') {
        return; // In-flight request was superseded by a newer request
      }
      console.error('Failed to load Google Drive content:', err);
      const responseCode = err.response?.data?.code;
      const isAuthRequired = err.response?.status === 401 && !responseCode?.startsWith('INVITE_') && responseCode !== 'DEVICE_PAIRING_REQUIRED';
      const isPairingRequired = err.response?.status === 401 && responseCode === 'DEVICE_PAIRING_REQUIRED';
      const isExpired = (err.response?.status === 401 && !isPairingRequired) || err.response?.data?.sessionExpired;

      if (isMultiUser && isAuthRequired) {
        await handleSessionExpired(Boolean(userRef.current?.id));
        return;
      }

      if (isMultiUser && (responseCode === 'LIBRARY_SOURCE_UNAVAILABLE' || err.response?.data?.libraryState)) {
        setFiles([]);
        setFolders([]);
        setNextPageToken(null);
        setHasMore(false);
        setLibraryAvailable(Boolean(err.response?.data?.libraryAvailable));
        if (err.response?.data?.libraryState) setLibraryState(err.response.data.libraryState);
        if (err.response?.data?.libraryMessage || err.response?.data?.message) {
          setLibraryMessage(err.response.data.libraryMessage || err.response.data.message);
        }
        if (typeof err.response?.data?.libraryOwnerActionRequired === 'boolean') {
          setLibraryOwnerActionRequired(err.response.data.libraryOwnerActionRequired);
        }
        if (err.response?.data?.libraryAction) setLibraryAction(err.response.data.libraryAction);
        setError(err.response?.data?.message || 'The owner library source is unavailable.');
        return;
      }

      if (isMultiUser && responseCode === 'LIBRARY_FOLDER_NOT_AUTHORIZED') {
        setFolderStack([{ id: targetFolderId, name: 'Shared Video Folder' }]);
        setError('That folder is not part of the shared library. Returning to the library root.');
        return;
      }

      if (!isMultiUser && isExpired && !bypassAutoRefresh && (isLocalhost || token) && !silentRenewalFailedRef.current) {
        console.log('Received 401 error. Attempting silent renewal and auto-retry...');
        const renewed = await refreshTokenSilently(false);
        if (renewed) {
          return fetchContent(true);
        }
      }

      if (isPairingRequired) {
        setIsSessionExpired(false);
        setIsPaired(false);
        setError('This browser is not paired with the host. Sign in to Drive on the host PC, then open Stream on Mobile there and scan a fresh QR code.');
      } else if (isExpired && !isLocalhost && !apiKey) {
        console.log('Remote device received a Drive authorization 401: syncing the signed-in host session...');
        const syncRes = await syncWithHost(false);
        if (syncRes?.success) {
          return fetchContent(true);
        }
      }

      if (isExpired) {
        setToken('');
        setServerOAuthSession(false);
        safeStorage.removeItem('drivestream_token');
        if (!apiKey) {
          setIsSessionExpired(true);
          setError(
            !isLocalhost && isPaired
              ? 'The host PC is not connected to Google Drive. Please log in to Google Drive on the host PC.'
              : 'Your Google Drive session has expired. Click below to reconnect.'
          );
        } else {
          setIsSessionExpired(false);
          setError(err.response?.data?.details || err.message);
        }
      } else if (!err.response || err.response.status >= 502) {
        setError('Cannot reach the errorrTube server (it may be offline or restarting). Make sure the server is running on the host PC, then retry.');
      } else {
        const rawDetails = err.response?.data?.message || err.response?.data?.details || err.response?.data?.error || err.message;
        setError(rawDetails || 'Error accessing Google Drive folder.');
      }
    } finally {
      if (!abortController.signal.aborted) {
        setLoading(false);
      }
    }
  }, [token, apiKey, currentFolder?.id, targetFolderId, debouncedSearchQuery, isLocalhost, isPaired, isMultiUser, sessionChecked, user, refreshTokenSilently, syncWithHost, handleSessionExpired]);

  // Incremental loading for large libraries
  const loadMoreContent = useCallback(async () => {
    if (loadingMore || !nextPageToken || loading) return;
    if (!shouldLoadAuthenticatedLibrary({ isMultiUser, sessionChecked, user })) return;

    setLoadingMore(true);
    const serverUrl = getServerUrl();
    const folderId = currentFolder?.id || targetFolderId;
    const activeTok = safeStorage.getItem('drivestream_token', '') || token;
    const headers = {};
    if (activeTok && isLocalhost && !isMultiUser) headers.Authorization = `Bearer ${activeTok}`;

    const params = {
      folderId,
      search: debouncedSearchQuery,
      pageToken: nextPageToken
    };
    if (apiKey && isLocalhost && !isMultiUser) params.apiKey = apiKey;

    try {
      const res = await axios.get(`${serverUrl}/api/drive/files`, {
        headers,
        params,
        withCredentials: true
      });

      const newFiles = res.data?.files || [];
      const newFolders = res.data?.folders || [];

      setFiles((prev) => {
        const seen = new Set(prev.map((f) => f.id));
        const added = newFiles.filter((f) => f.id && !seen.has(f.id));
        return [...prev, ...added];
      });

      setFolders((prev) => {
        const seen = new Set(prev.map((f) => f.id));
        const added = newFolders.filter((f) => f.id && !seen.has(f.id));
        return [...prev, ...added];
      });

      setNextPageToken(res.data?.nextPageToken || null);
      setHasMore(Boolean(res.data?.hasMore));
    } catch (err) {
      console.warn('Failed to load more Google Drive content:', err.message);
      const responseCode = err.response?.data?.code;
      if (isMultiUser && err.response?.status === 401 && responseCode !== 'DEVICE_PAIRING_REQUIRED') {
        await handleSessionExpired(Boolean(userRef.current?.id));
        return;
      }
      if (isMultiUser && (responseCode === 'LIBRARY_SOURCE_UNAVAILABLE' || err.response?.data?.libraryState)) {
        applyLibraryStatus(err.response.data);
        setError(err.response?.data?.message || 'The shared library is temporarily unavailable.');
      }
      showToast('Could not load additional items: ' + (err.response?.data?.message || err.message), 'error');
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, nextPageToken, loading, currentFolder?.id, targetFolderId, token, isLocalhost, isMultiUser, sessionChecked, user, debouncedSearchQuery, apiKey, showToast, handleSessionExpired, applyLibraryStatus]);

  useEffect(() => {
    loadContent();
  }, [loadContent]);

  // Resolve an invite from the URL first, then from the short-lived
  // sessionStorage entry. The server validates the code as part of account
  // creation, so this value is only a hint and never an authorization proof.
  const resolveInviteCode = useCallback(() => {
    return normalizeInviteCode(getInviteCodeFromSearch(window.location.search) || inviteCode || readSessionString(PENDING_INVITE_SESSION_KEY));
  }, [inviteCode]);

  // Capture the invitation, then remove the bearer code from the address bar so
  // it is not retained in browser history or shared screenshots.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const inviteParam = getInviteCodeFromSearch(window.location.search);
    if (!inviteParam) return;
    if (inviteParam !== inviteCode) {
      setInviteCode(inviteParam);
      showToast('Invitation ready. Sign in with the invited Google account to continue.', 'info');
    }
    params.delete('invite');
    const cleanSearch = params.toString() ? `?${params.toString()}` : '';
    window.history.replaceState({}, document.title, `${window.location.pathname}${cleanSearch}${window.location.hash}`);
  }, [inviteCode, setInviteCode, showToast]);

  // Load the public authentication configuration so the sign-in screen can
  // explain owner setup, invite-only registration, and library availability.
  useEffect(() => {
    axios.get(`${getServerUrl()}/api/auth/config`, { withCredentials: true })
      .then((res) => {
        if (res.data && typeof res.data === 'object') {
          setAuthConfig(res.data);
          applyLibraryStatus(res.data);
        }
      })
      .catch(() => {});
  }, [applyLibraryStatus]);

  // Handle the return from Google's server-side authorization-code flow.
  useEffect(() => {
    const parsed = parseAuthCallbackSearch(window.location.search);
    if (!parsed.hasAuth) return;

    window.history.replaceState({}, document.title, `${window.location.pathname}${parsed.cleanSearch}${window.location.hash}`);

    if (parsed.authResult === 'success') {
      setToken('');
      safeStorage.removeItem('drivestream_token');
      safeStorage.removeItem('drivestream_token_time');
      setInviteCode('');
      setAuthError(null);
      syncWithHost(false).then((result) => {
        if (result.success) {
          setServerOAuthSession(true);
          setIsSessionExpired(false);
          setAuthExpired(false);
          setError(null);
          if (parsed.authPurpose === 'library') {
            if (result.libraryAvailable) {
              showToast('Owner Google Drive library reconnected.', 'success');
            } else {
              const libraryErr = result.libraryMessage || 'Google account verified, but the shared Google Drive connection is still unavailable.';
              setAuthError(libraryErr);
              showToast(libraryErr, 'error');
            }
          } else {
            showToast(result.libraryAvailable ? 'Signed in. Loading the shared library…' : 'Signed in to errorrTube.', result.libraryAvailable ? 'success' : 'info');
          }
        } else {
          const msg = result.sessionError
            ? 'Google sign-in completed, but verifying your server session failed. Check your connection and retry.'
            : 'Google sign-in completed, but your browser did not receive an active session cookie. Verify HTTPS/cookie settings and try again.';
          setAuthError(msg);
          showToast(msg, 'error');
        }
      });
    } else {
      const message = formatOAuthCallbackError(parsed.authCode, parsed.authMessage, {
        isSignedIn: Boolean(userRef.current),
        authPurpose: parsed.authPurpose
      });
      setAuthError(message);
      showToast(message, 'error');
    }
  }, [setInviteCode, showToast, syncWithHost]);

  // Google OAuth Login Handler
  const handleGoogleLogin = async (inviteOverride = '') => {
    silentRenewalFailedRef.current = false;
    const effectiveInvite = normalizeInviteCode(inviteOverride) || resolveInviteCode();
    if (effectiveInvite) setInviteCode(effectiveInvite);

    // If running inside the Android app, invoke its Custom Tabs Google OAuth
    // flow directly. It hands the one-time result back to this app's WebView
    // cookie store instead of the browser's.
    if (typeof window !== 'undefined' && startNativeSignIn(effectiveInvite || '', window)) {
      return;
    }

    // Multi-user mode always uses the server-side authorization-code flow with
    // a Google-hosted consent screen. No Google token is handled by this page.
    if (isMultiUser) {
      setAuthError(null);
      setError(null);
      try {
        const configRes = await axios.get(`${getServerUrl()}/api/auth/config`, { withCredentials: true, timeout: 6000 });
        if (configRes.data && typeof configRes.data === 'object') {
          setAuthConfig(configRes.data);
          applyLibraryStatus(configRes.data);
          if (configRes.data.googleOAuthConfigured === false) {
            const msg = 'Google sign-in is not configured on this server (missing GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET).';
            setAuthError(msg);
            showToast(msg, 'error');
            return;
          }
          if (configRes.data.oauthRedirectConfigured === false) {
            const msg = 'Server Google OAuth redirect URI configuration does not match the active origin.';
            setAuthError(msg);
            showToast(msg, 'error');
            return;
          }
        }
      } catch (err) {
        const message = err.response?.status >= 500
          ? 'The errorrTube server cannot start Google sign-in right now. Try again shortly.'
          : 'Could not reach the errorrTube server. Check your connection and try again.';
        setAuthError(message);
        showToast(message, 'error');
        return;
      }
      const url = buildGoogleAuthUrl(getServerUrl(), {
        inviteCode: effectiveInvite
      });
      window.location.assign(url);
      return;
    }

    if (!isLocalhost) {
      const res = await syncWithHost(true);
      if (res.success) {
        showToast('Connected to the host library.', 'success');
        return;
      }
      setError(
        res.message ||
        'This browser is not paired with the host. On the host PC, open Stream on Mobile and create a new remote pairing link for this browser.'
      );
      return;
    }

    let supportsPersistentOAuth = false;
    try {
      const sessionRes = await axios.get(`${getServerUrl()}/api/session`, { withCredentials: true });
      supportsPersistentOAuth = Boolean(sessionRes.data?.canRefreshOAuth);
    } catch (err) {
      console.warn('Could not check server-side Google OAuth configuration:', err.message);
    }

    if (supportsPersistentOAuth) {
      setToken('');
      setServerOAuthSession(false);
      safeStorage.removeItem('drivestream_token');
      safeStorage.removeItem('drivestream_token_time');
      window.location.assign(buildGoogleAuthUrl(getServerUrl(), {
        inviteCode: resolveInviteCode()
      }));
      return;
    }

    const ready = await waitForGoogleSDK();
    if (!ready || !googleClientId) {
      setIsSettingsModalOpen(true);
      return;
    }

    const savedUser = user || safeStorage.getJSON('drivestream_user', null);
    if (savedUser?.email) {
      const silentSuccess = await refreshTokenSilently(true);
      if (silentSuccess) {
        loadContent();
        return;
      }
    }

    try {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: googleClientId,
        scope: 'https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email',
        callback: async (response) => {
          if (response.access_token) {
            const accessToken = response.access_token;
            setToken(accessToken);
            safeStorage.setItem('drivestream_token', accessToken);
            const now = Date.now().toString();
            setTokenTimestamp(now);
            safeStorage.setItem('drivestream_token_time', now);

            let userInfo = null;
            try {
              const userRes = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { Authorization: `Bearer ${accessToken}` }
              });
              userInfo = userRes.data;
              setUser(userInfo);
              safeStorage.setJSON('drivestream_user', userInfo);
            } catch (e) {
              console.warn('Could not fetch user profile details:', e.message);
            }

            await syncTokenWithServer(accessToken, userInfo);
            setMode('drive');
            setIsSessionExpired(false);
            setError(null);
            showToast('Connected. Add the Google OAuth Client Secret in Settings to enable automatic renewal.', 'info');
            loadContent();
          } else if (response.error) {
            setError(`Google Sign-In failed: ${response.error}`);
          }
        }
      });

      client.requestAccessToken({ prompt: 'select_account', hint: savedUser?.email || '' });
    } catch (err) {
      console.warn('Google login failed:', err);
      setIsSettingsModalOpen(true);
    }
  };

  // Direct manual token setting
  const setManualAccessToken = async (manualToken) => {
    const cleanToken = manualToken.trim();
    setToken(cleanToken);
    setServerOAuthSession(Boolean(cleanToken));
    safeStorage.setItem('drivestream_token', cleanToken);
    const now = Date.now().toString();
    setTokenTimestamp(now);
    safeStorage.setItem('drivestream_token_time', now);
    if (cleanToken) {
      await syncTokenWithServer(cleanToken, { email: 'OAuth Token' });
      setMode('drive');
      setError(null);
    }
  };

  // Unpair device from host PC
  const unpairDevice = async () => {
    clearAudioLanguagePreference();
    clearSessionMediaInfo();
    try {
      await axios.post(`${getServerUrl()}/api/pair/unpair`, {}, { withCredentials: true });
    } catch (e) {
      console.warn('Unpair request error:', e.message);
    }
    setDeviceToken('');
    setIsPaired(false);
    safeStorage.removeItem('errorrtube_device_token');
    showToast('Device unpaired from host PC', 'info');
  };

  // Disconnect Google Account (clears OAuth session while preserving Public API Key mode)
  const disconnectGoogleAccount = async () => {
    clearAudioLanguagePreference();
    clearSessionMediaInfo();
    if (isMultiUser) {
      return logout();
    }
    setToken('');
    setServerOAuthSession(false);
    setUser(null);
    safeStorage.removeItem('drivestream_token');
    safeStorage.removeItem('drivestream_token_time');
    safeStorage.removeItem('drivestream_user');
    setIsSessionExpired(false);
    silentRenewalFailedRef.current = true;
    try {
      const storedAdminToken = safeStorage.getItem('errorrtube_admin_token', '');
      await axios.post(`${getServerUrl()}/api/session`, {
        token: '',
        refreshToken: '',
        apiKey,
        userEmail: '',
        userName: '',
        userPicture: ''
      }, {
        headers: storedAdminToken ? { 'x-admin-token': storedAdminToken } : {}
      });
    } catch {}
    loadContent(true);
  };

  // Logout (clears session and cookie)
  const logout = async () => {
    clearAudioLanguagePreference();
    clearSessionMediaInfo();
    if (isMultiUser && user?.id && preferencesReadyAccountRef.current === user.id && preferencesDirtyRef.current) {
      if (preferenceSaveTimerRef.current) {
        clearTimeout(preferenceSaveTimerRef.current);
        preferenceSaveTimerRef.current = null;
      }
      await persistAccountPreferences(user.id, { ...accountPreferencesRef.current });
    }
    try {
      await axios.post(`${getServerUrl()}/api/auth/logout`, {}, { withCredentials: true });
    } catch {}
    setToken('');
    setServerOAuthSession(false);
    setApiKey('');
    setUser(null);
    setUserRole('');
    setIsPaired(false);
    setFiles([]);
    setFolders([]);
    setNextPageToken(null);
    setHasMore(false);
    setWatchHistory({});
    setFavorites([]);
    setSortByState('date-desc');
    setAutoPlayNextState(true);
    setTargetFolderId(DEFAULT_TARGET_FOLDER_ID);
    accountPreferencesRef.current = {
      favorites: [],
      sortBy: 'date-desc',
      autoPlayNext: true,
      targetFolderId: DEFAULT_TARGET_FOLDER_ID
    };
    preferencesReadyAccountRef.current = '';
    preferencesDirtyRef.current = false;
    setPreferencesReadyAccountId('');
    setActiveSessions([]);
    setDeviceSummary(null);
    setInvites([]);
    setAccounts([]);
    setActiveVideo(null);
    setIsPlayerMinimized(false);
    setSearchQuery('');
    setFolderStack([{ id: DEFAULT_TARGET_FOLDER_ID, name: 'Shared Video Folder' }]);
    setIsSessionExpired(false);
    setAuthExpired(false);
    setSessionError(null);
    setAuthError(null);
    setError(null);
    setIsHistoryOpen(false);
    setRecentHistory([]);
    setRecentHistoryTruncated(false);
    setRecentHistoryStatus('idle');
    setInviteCode('');
    safeStorage.removeItem('drivestream_token');
    safeStorage.removeItem('drivestream_token_time');
    safeStorage.removeItem('drivestream_api_key');
    safeStorage.removeItem('drivestream_user');
    safeStorage.removeItem('drivestream_history');
    safeStorage.removeItem('drivestream_favorites');
    safeStorage.removeItem('errorrtube_invite_code');
    silentRenewalFailedRef.current = true;
    if (!isMultiUser) {
      try {
        const storedAdminToken = safeStorage.getItem('errorrtube_admin_token', '');
        const headers = storedAdminToken ? { 'x-admin-token': storedAdminToken } : {};
        await axios.delete(`${getServerUrl()}/api/session`, { headers });
      } catch {}
    }
    showToast('Signed out of this device', 'info');
    await syncWithHost(false);
  };

  // Switch account: end this browser session (reusing the existing logout
  // path, which clears history, favorites, preferences, and cached account
  // details), then start the existing Google sign-in flow so another account
  // can be chosen. Server-side account data, saved watch history, and the
  // shared Google Drive grant are intentionally untouched.
  const authActionsRef = useRef({ logout: null, handleGoogleLogin: null, isMultiUser: false });
  useEffect(() => {
    authActionsRef.current = { logout, handleGoogleLogin, isMultiUser };
  });
  const switchAccount = useCallback(async () => {
    const actions = authActionsRef.current;
    if (!actions.isMultiUser || !actions.logout || !actions.handleGoogleLogin) return;
    await actions.logout();
    await actions.handleGoogleLogin('');
  }, []);

  // Multi-device and invite management methods
  const fetchDevices = useCallback(async () => {
    try {
      const res = await axios.get(`${getServerUrl()}/api/auth/devices`, { withCredentials: true });
      // Members get only a generic summary; the owner/admin also gets device rows.
      setActiveSessions(Array.isArray(res.data?.devices) ? res.data.devices : []);
      setDeviceSummary(res.data?.selfService && typeof res.data.selfService === 'object'
        ? res.data.selfService
        : null);
      return res.data?.devices || [];
    } catch (err) {
      console.warn('Could not fetch connected devices:', err.message);
      return [];
    }
  }, []);

  // Seven rolling days of this account's watch history, newest first. The
  // server scopes the read to the authenticated account; no email is sent.
  const fetchRecentHistory = useCallback(async () => {
    setRecentHistoryStatus('loading');
    try {
      const res = await axios.get(`${getServerUrl()}/api/history/recent`, { withCredentials: true });
      setRecentHistory(Array.isArray(res.data?.entries) ? res.data.entries : []);
      setRecentHistoryTruncated(Boolean(res.data?.truncated));
      setRecentHistoryStatus('ready');
    } catch (err) {
      setRecentHistory([]);
      setRecentHistoryTruncated(false);
      setRecentHistoryStatus('error');
      console.warn('Could not load recent watch history:', err.message);
    }
  }, []);

  // Owner/admin only: detailed session rows for an account they manage.
  const fetchAccountSessions = useCallback(async (accountId) => {
    if (!accountId) return null;
    try {
      const res = await axios.get(
        `${getServerUrl()}/api/admin/accounts/${encodeURIComponent(accountId)}/sessions`,
        { withCredentials: true }
      );
      return res.data?.sessions ? res.data : null;
    } catch (err) {
      showToast('Failed to load device sessions: ' + (err.response?.data?.error || err.message), 'error');
      return null;
    }
  }, [showToast]);

  const revokeDevice = useCallback(async (sessionId) => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/auth/devices/revoke`, { sessionId }, { withCredentials: true });
      if (res.data?.success) {
        setActiveSessions(prev => prev.filter(s => s.id !== sessionId));
        if (res.data?.signedOutCurrentDevice) {
          // The current session cookie was cleared server-side. Reload so the
          // React tree mounts signed out and drops all account-scoped UI.
          showToast('Signed out of this device', 'info');
          window.location.assign(`${window.location.origin}/`);
          return true;
        }
        showToast('Device session revoked', 'info');
      }
      return res.data?.success;
    } catch (err) {
      showToast('Failed to revoke device: ' + (err.response?.data?.error || err.message), 'error');
      return false;
    }
  }, [showToast]);

  const revokeOtherDevices = useCallback(async () => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/auth/devices/revoke-others`, {}, { withCredentials: true });
      if (res.data?.success) {
        setActiveSessions(prev => prev.filter(s => s.isCurrent));
        showToast(`Signed out ${res.data.revokedCount || 0} other session(s)`, 'info');
      }
      return res.data?.success;
    } catch (err) {
      showToast('Failed to sign out other sessions: ' + (err.response?.data?.error || err.message), 'error');
      return false;
    }
  }, [showToast]);

  const fetchInvites = useCallback(async () => {
    try {
      const res = await axios.get(`${getServerUrl()}/api/admin/invites`, { withCredentials: true });
      if (res.data?.invites) setInvites(res.data.invites);
      return res.data?.invites || [];
    } catch (err) {
      console.warn('Failed to fetch invites:', err.message);
      return [];
    }
  }, []);

  const createInvite = useCallback(async ({ maxUses, expiresAt, expiresInHours, allowedEmail, note } = {}) => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/admin/invites`, {
        maxUses,
        expiresAt,
        expiresInHours,
        allowedEmail: allowedEmail || undefined,
        note: note || undefined
      }, { withCredentials: true });
      if (res.data?.invite) {
        setInvites(prev => [res.data.invite, ...prev.filter((item) => item.code !== res.data.invite.code)]);
        showToast('Invitation created', 'success');
      }
      return res.data?.invite;
    } catch (err) {
      showToast('Failed to create invite: ' + (err.response?.data?.error || err.message), 'error');
      return null;
    }
  }, [showToast]);

  const revokeInvite = useCallback(async (code) => {
    try {
      const res = await axios.delete(`${getServerUrl()}/api/admin/invites/${encodeURIComponent(code)}`, { withCredentials: true });
      if (res.data?.success) {
        setInvites(prev => prev.filter(i => i.code !== code));
        showToast('Invite revoked', 'info');
      }
      return res.data?.success;
    } catch (err) {
      showToast('Failed to revoke invite: ' + (err.response?.data?.error || err.message), 'error');
      return false;
    }
  }, [showToast]);

  const fetchAccounts = useCallback(async () => {
    try {
      const res = await axios.get(`${getServerUrl()}/api/admin/accounts`, { withCredentials: true });
      if (res.data?.accounts) setAccounts(res.data.accounts);
      return res.data?.accounts || [];
    } catch (err) {
      console.warn('Failed to fetch accounts:', err.message);
      return [];
    }
  }, []);

  const setAccountStatus = useCallback(async (accountId, status) => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/admin/accounts/status`, { accountId, status }, { withCredentials: true });
      if (res.data?.success) {
        setAccounts(prev => prev.map(a => a.id === accountId ? { ...a, status } : a));
        showToast(`Account status updated to ${status}`, 'info');
      }
      return res.data?.success;
    } catch (err) {
      showToast('Failed to update account: ' + (err.response?.data?.error || err.message), 'error');
      return false;
    }
  }, [showToast]);

  const revokeAccountSessions = useCallback(async (accountId) => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/admin/accounts/revoke-sessions`, { accountId }, { withCredentials: true });
      if (res.data?.success) {
        showToast(`Revoked ${res.data.revokedCount} device sessions`, 'info');
        fetchAccounts();
      }
      return res.data?.success;
    } catch (err) {
      showToast('Failed to revoke sessions: ' + (err.response?.data?.error || err.message), 'error');
      return false;
    }
  }, [showToast, fetchAccounts]);

  const navigateToFolder = (folder) => {
    setFolderStack((prev) => [...prev, folder]);
    setSearchQuery('');
  };

  const navigateBreadcrumb = (index) => {
    setFolderStack((prev) => prev.slice(0, index + 1));
    setSearchQuery('');
  };

  const lastHistoryPostRef = useRef({});
  const lastStateUpdateRef = useRef({});

  const updateWatchHistory = useCallback((fileId, currentTime, duration, forceImmediate = false) => {
    if (!fileId || !duration) return;
    const rawProgress = Math.min(100, Math.round((currentTime / duration) * 100));

    // Synchronously compute from ref to avoid updater closure race conditions and null reads
    const prevItem = watchHistoryRef.current?.[fileId] || {};
    const isWatched = Boolean(
      prevItem.watched ||
      rawProgress >= 90 ||
      (duration > 0 && currentTime >= duration - 15)
    );

    // Persist a display title with the playback progress so History can render
    // this video later even when its folder is no longer loaded. The title is
    // display-only; it never selects the file or grants access.
    const currentTitle = (activeVideo && activeVideo.id === fileId && typeof activeVideo.name === 'string')
      ? activeVideo.name.replace(/\s+/g, ' ').trim().slice(0, 300)
      : '';
    const title = currentTitle || (typeof prevItem.title === 'string' ? prevItem.title : '');

    const updatedItem = {
      currentTime,
      duration,
      progress: isWatched ? 100 : Math.max(prevItem.progress || 0, rawProgress),
      watched: isWatched,
      updatedAt: Date.now(),
      ...(title ? { title } : {})
    };

    // Update refs immediately
    watchHistoryRef.current = {
      ...watchHistoryRef.current,
      [fileId]: updatedItem
    };
    activeWatchHistoryRef.current = watchHistoryRef.current;

    // Direct narrowed subscriber notification: only the card matching fileId updates its progress!
    notifyItemWatch(fileId);

    const now = Date.now();
    const lastStateUpdate = lastStateUpdateRef.current[fileId] || 0;
    const isFullscreenPlaying = Boolean(activeVideo && !isPlayerMinimized);

    // Suppress broad state re-rendering while fullscreen video is playing over the library.
    // If watched status triggers or forceImmediate is true, update state and flush to storage.
    const shouldUpdateReactState = forceImmediate || isWatched || (!isFullscreenPlaying && (now - lastStateUpdate > 4000));

    if (shouldUpdateReactState) {
      lastStateUpdateRef.current[fileId] = now;
      setWatchHistory({ ...watchHistoryRef.current });
      if (forceImmediate || isWatched) {
        flushWatchHistoryToStorage(watchHistoryRef.current);
      }
    }

    const lastPost = lastHistoryPostRef.current[fileId] || 0;
    const isSignificant = forceImmediate || (rawProgress >= 90) || (now - lastPost > 3500);

    if (isSignificant && updatedItem) {
      lastHistoryPostRef.current[fileId] = now;
      const userEmail = user?.email || (() => {
        try {
          return safeStorage.getJSON('drivestream_user', null)?.email || '';
        } catch {
          return '';
        }
      })();

      axios.post(`${getServerUrl()}/api/history`, {
        fileId,
        currentTime: updatedItem.currentTime,
        duration: updatedItem.duration,
        progress: updatedItem.progress,
        watched: updatedItem.watched,
        title,
        userEmail
      }, { withCredentials: true }).catch(() => {});
    }
  }, [user, activeVideo, isPlayerMinimized, flushWatchHistoryToStorage]);

  // When returning to library from fullscreen player, sync watchHistory state if dirty
  const prevActiveVideoRef = useRef(activeVideo);
  const prevPlayerMinimizedRef = useRef(isPlayerMinimized);
  useEffect(() => {
    const wasFullscreen = Boolean(prevActiveVideoRef.current && !prevPlayerMinimizedRef.current);
    const isFullscreen = Boolean(activeVideo && !isPlayerMinimized);
    if (wasFullscreen && !isFullscreen) {
      setWatchHistory({ ...watchHistoryRef.current });
      flushWatchHistoryToStorage(watchHistoryRef.current);
    }
    prevActiveVideoRef.current = activeVideo;
    prevPlayerMinimizedRef.current = isPlayerMinimized;
  }, [activeVideo, isPlayerMinimized, flushWatchHistoryToStorage]);

  const toggleFavorite = useCallback((fileId) => {
    const currentFavs = activeFavoritesRef.current || [];
    const isFav = currentFavs.includes(fileId);
    const nextFavs = isFav ? currentFavs.filter((id) => id !== fileId) : [...currentFavs, fileId];
    activeFavoritesRef.current = nextFavs;
    setFavorites(nextFavs);
    notifyItemFavorite(fileId);
    showToast(isFav ? 'Removed from favorites' : 'Added to favorites', 'info');
  }, [showToast]);

  const clearExpiredToken = useCallback(() => {
    setToken('');
    setServerOAuthSession(false);
    safeStorage.removeItem('drivestream_token');
    const savedUser = user || safeStorage.getJSON('drivestream_user', null);
    syncTokenWithServer('', savedUser);
  }, [user, syncTokenWithServer]);

  // Synchronize viewCounts map whenever catalog files change
  useEffect(() => {
    if (!files || files.length === 0) return;
    let changed = false;
    const nextCounts = { ...viewCountsRef.current };
    const changedIds = [];
    for (const f of files) {
      if (f && f.id && typeof f.viewCount === 'number') {
        if (nextCounts[f.id] !== f.viewCount) {
          nextCounts[f.id] = f.viewCount;
          changed = true;
          changedIds.push(f.id);
        }
      }
    }
    if (changed) {
      viewCountsRef.current = nextCounts;
      activeViewCountsRef.current = nextCounts;
      setViewCounts(nextCounts);
      for (const id of changedIds) {
        notifyItemViewCount(id);
      }
    }
  }, [files]);

  const recordView = useCallback(async (fileId, sessionId, duration, playedSeconds) => {
    if (!fileId || !sessionId) return;
    try {
      const res = await axios.post(`${getServerUrl()}/api/views`, {
        fileId,
        sessionId,
        duration,
        playedSeconds
      }, { withCredentials: true });

      if (res.data?.success && typeof res.data.viewCount === 'number') {
        const updatedCount = res.data.viewCount;
        viewCountsRef.current = {
          ...viewCountsRef.current,
          [fileId]: updatedCount
        };
        activeViewCountsRef.current = viewCountsRef.current;
        setViewCounts((prev) => ({
          ...prev,
          [fileId]: updatedCount
        }));
        notifyItemViewCount(fileId);
        setFiles((prev) =>
          prev.map((f) => (f.id === fileId ? { ...f, viewCount: updatedCount } : f))
        );
      }
    } catch {
      // Non-blocking catch for background view recording
    }
  }, []);

  const contextValue = useMemo(() => ({
    mode,
    setMode,
    token,
    serverOAuthSession,
    isDriveConnected,
    clearExpiredToken,
    apiKey,
    updateApiKey,
    targetFolderId,
    updateTargetFolder,
    user,
    googleClientId,
    updateClientId,
    handleGoogleLogin,
    refreshTokenSilently,
    setManualAccessToken,
    syncWithHost,
    isLocalhost,
    deviceToken,
    isPaired,
    pairingState,
    unpairDevice,
    logout,
    disconnectGoogleAccount,
    isMultiUser,
    userRole,
    activeSessions,
    deviceSummary,
    fetchDevices,
    fetchAccountSessions,
    revokeDevice,
    revokeOtherDevices,
    inviteCode,
    setInviteCode,
    authConfig,
    authExpired,
    sessionChecked,
    sessionError,
    authError,
    clearAuthError,
    handleSessionExpired,
    libraryAvailable,
    libraryState,
    libraryMessage,
    libraryOwnerActionRequired,
    libraryAction,
    reconnectLibrary,
    refreshLibraryStatus,
    invites,
    fetchInvites,
    createInvite,
    revokeInvite,
    accounts,
    fetchAccounts,
    setAccountStatus,
    revokeAccountSessions,
    files: sortedFiles,
    rawFiles: files,
    folders: sortedFolders,
    rawFolders: folders,
    sortBy,
    setSortBy,
    sortItems,
    folderStack,
    currentFolder,
    navigateToFolder,
    navigateBreadcrumb,
    searchQuery,
    setSearchQuery,
    loading,
    error,
    isSessionExpired,
    refresh: loadContent,
    nextPageToken,
    hasMore,
    loadingMore,
    loadMoreContent,
    networkInfo,
    fetchNetworkInfo,
    activeVideo,
    setActiveVideo,
    watchHistory,
    updateWatchHistory,
    recentHistory,
    recentHistoryStatus,
    recentHistoryTruncated,
    fetchRecentHistory,
    viewCounts,
    recordView,
    favorites,
    toggleFavorite,
    isMobileQRModalOpen,
    setIsMobileQRModalOpen,
    isSettingsModalOpen,
    setIsSettingsModalOpen,
    isHistoryOpen,
    setIsHistoryOpen,
    switchAccount,
    adminToken,
    updateAdminToken,
    autoPlayNext,
    toggleAutoPlayNext,
    setAutoPlayNext,
    isPlayerMinimized,
    setIsPlayerMinimized,
    toasts,
    showToast,
    dismissToast
  }), [
    mode, token, serverOAuthSession, isDriveConnected, clearExpiredToken, apiKey, targetFolderId, user,
    googleClientId, updateClientId, handleGoogleLogin, refreshTokenSilently, setManualAccessToken, syncWithHost, isLocalhost,
    deviceToken, isPaired, pairingState, unpairDevice, logout, disconnectGoogleAccount, isMultiUser, userRole,
    activeSessions, deviceSummary, fetchDevices, fetchAccountSessions, revokeDevice, revokeOtherDevices, inviteCode, authConfig, authExpired,
    sessionChecked, sessionError, authError, clearAuthError, handleSessionExpired,
    libraryAvailable, libraryState, libraryMessage, libraryOwnerActionRequired, libraryAction,
    reconnectLibrary, refreshLibraryStatus,
    invites, fetchInvites, createInvite, revokeInvite, accounts, fetchAccounts, setAccountStatus,
    revokeAccountSessions, sortedFiles, files, sortedFolders, folders, sortBy, sortItems, folderStack, currentFolder,
    searchQuery, loading, error, isSessionExpired, loadContent, nextPageToken, hasMore, loadingMore, loadMoreContent,
    networkInfo, fetchNetworkInfo, activeVideo, watchHistory, updateWatchHistory, recentHistory, recentHistoryStatus,
    recentHistoryTruncated, fetchRecentHistory, viewCounts, recordView, favorites,
    toggleFavorite, isMobileQRModalOpen, isSettingsModalOpen, isHistoryOpen, switchAccount, adminToken, autoPlayNext,
    isPlayerMinimized, toasts, showToast, dismissToast
  ]);

  return (
    <DriveContext.Provider value={contextValue}>
      {children}
    </DriveContext.Provider>
  );
}

export function useDrive() {
  const context = useContext(DriveContext);
  if (!context) {
    throw new Error('useDrive must be used within a DriveProvider');
  }
  return context;
}

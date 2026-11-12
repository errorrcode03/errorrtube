import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import axios from 'axios';
import { getServerUrl, mergeWatchHistories } from '../utils/helpers';
import safeStorage from '../utils/storage';
import { buildGoogleAuthUrl, getInviteCodeFromSearch, normalizeInviteCode } from '../utils/oauth';

const DEFAULT_TARGET_FOLDER_ID = import.meta.env?.VITE_DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z';
const DEFAULT_GOOGLE_CLIENT_ID = import.meta.env?.VITE_GOOGLE_CLIENT_ID || '';
const DEFAULT_API_KEY = import.meta.env?.VITE_GOOGLE_API_KEY || '';

const DriveContext = createContext(null);

export function DriveProvider({ children }) {
  const [mode, setMode] = useState(() => safeStorage.getItem('drivestream_mode', 'drive'));
  const [token, setToken] = useState(() => safeStorage.getItem('drivestream_token', ''));
  const [serverOAuthSession, setServerOAuthSession] = useState(false);
  const [apiKey, setApiKey] = useState(() => safeStorage.getItem('drivestream_api_key', DEFAULT_API_KEY));
  const [googleClientId, setGoogleClientId] = useState(
    () => safeStorage.getItem('drivestream_client_id', DEFAULT_GOOGLE_CLIENT_ID)
  );
  const [targetFolderId, setTargetFolderId] = useState(
    () => safeStorage.getItem('drivestream_folder_id', DEFAULT_TARGET_FOLDER_ID)
  );

  const [user, setUser] = useState(() => {
    return safeStorage.getJSON('drivestream_user', null, (v) => v && typeof v === 'object' && !Array.isArray(v) && (typeof v.email === 'string' || typeof v.name === 'string'));
  });

  const [isMultiUser, setIsMultiUser] = useState(() => {
    return safeStorage.getJSON('drivestream_multiuser', true, (v) => typeof v === 'boolean');
  });
  const [userRole, setUserRole] = useState('');
  const [activeSessions, setActiveSessions] = useState([]);
  const [invites, setInvites] = useState([]);
  const [accounts, setAccounts] = useState([]);

  const [deviceToken, setDeviceToken] = useState('');
  const [isPaired, setIsPaired] = useState(false);
  const [pairingState, setPairingState] = useState(() => {
    const hostname = window.location.hostname;
    return ['localhost', '127.0.0.1'].includes(hostname) ? 'idle' : 'checking';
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

  // Sort by filter preference: 'date-desc' (newest upload) | 'date-asc' (oldest upload) | 'name-asc' (A-Z) | 'name-desc' (Z-A)
  const [sortBy, setSortByState] = useState(() => {
    const val = safeStorage.getItem('errorrtube_sort', 'date-desc');
    return ['date-desc', 'date-asc', 'name-asc', 'name-desc'].includes(val) ? val : 'date-desc';
  });

  const setSortBy = (val) => {
    setSortByState(val);
    safeStorage.setItem('errorrtube_sort', val);
  };

  const sortItems = useCallback((items, sortOrder = sortBy) => {
    return [...(items || [])].sort((a, b) => {
      if (sortOrder === 'name-asc') {
        return (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' });
      }
      if (sortOrder === 'name-desc') {
        return (b.name || '').localeCompare(a.name || '', undefined, { numeric: true, sensitivity: 'base' });
      }
      if (sortOrder === 'date-asc') {
        const timeA = new Date(a.createdTime || a.modifiedTime || 0).getTime();
        const timeB = new Date(b.createdTime || b.modifiedTime || 0).getTime();
        return timeA - timeB;
      }
      // Default: 'date-desc' (Upload date newest first)
      const timeA = new Date(a.createdTime || a.modifiedTime || 0).getTime();
      const timeB = new Date(b.createdTime || b.modifiedTime || 0).getTime();
      return timeB - timeA;
    });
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
    const saved = safeStorage.getJSON('drivestream_history', {}, (v) => v && typeof v === 'object' && !Array.isArray(v));
    return mergeWatchHistories({}, saved);
  });

  // Favorites (strictly guaranteed to be an array)
  const [favorites, setFavorites] = useState(() => {
    return safeStorage.getJSON('drivestream_favorites', [], (v) => Array.isArray(v));
  });

  const currentFolder = folderStack[folderStack.length - 1];
  const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  const isDriveConnected = Boolean(token || serverOAuthSession || apiKey);

  const watchHistoryRef = useRef(watchHistory);
  const historySaveTimerRef = useRef(null);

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
    safeStorage.setJSON('drivestream_favorites', favorites);
  }, [favorites]);

  useEffect(() => {
    safeStorage.setItem('drivestream_mode', mode);
  }, [mode]);

  useEffect(() => {
    safeStorage.setItem('drivestream_folder_id', targetFolderId);
  }, [targetFolderId]);

  // Device authorization is HttpOnly-cookie-only so native media requests and
  // all API requests share the same credential without exposing it to JS.
  useEffect(() => {
    const interceptor = axios.interceptors.request.use((config) => {
      config.withCredentials = true;
      return config;
    });
    return () => axios.interceptors.request.eject(interceptor);
  }, []);

  // Autoplay next video preference (persisted to safeStorage)
  const [autoPlayNext, setAutoPlayNextState] = useState(() => {
    return safeStorage.getJSON('errorrtube_autoplay', true, (v) => typeof v === 'boolean');
  });

  const setAutoPlayNext = (val) => {
    setAutoPlayNextState(val);
    safeStorage.setJSON('errorrtube_autoplay', val);
  };

  const toggleAutoPlayNext = () => {
    setAutoPlayNextState(prev => {
      const nextVal = !prev;
      safeStorage.setJSON('errorrtube_autoplay', nextVal);
      return nextVal;
    });
  };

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
  }, [isLocalhost, googleClientId, user, waitForGoogleSDK, syncTokenWithServer]);

  // Sync session & credentials from PC server over local Wi-Fi or Tailscale VPN
  const syncWithHost = useCallback(async (isManual = false) => {
    try {
      const sessionRes = await axios.get(`${getServerUrl()}/api/session`, { withCredentials: true });
      const data = sessionRes.data;

      if (typeof data.isMultiUser === 'boolean') {
        setIsMultiUser(data.isMultiUser);
        safeStorage.setJSON('drivestream_multiuser', data.isMultiUser);
      }

      if (data.isMultiUser) {
        setIsMultiUser(true);
        setUserRole(data.role || '');
        if (data.isAuthenticated) {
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
          setSearchQuery('');
          setActiveVideo(null);
          setIsPlayerMinimized(false);
          setNextPageToken(null);
          setHasMore(false);
          if (data.targetFolderId) {
            setTargetFolderId(data.targetFolderId);
            setFolderStack([{ id: data.targetFolderId, name: 'Shared Video Folder' }]);
          } else {
            setFolderStack([{ id: DEFAULT_TARGET_FOLDER_ID, name: 'Shared Video Folder' }]);
          }
          if (data.watchHistory && typeof data.watchHistory === 'object') {
            setWatchHistory(data.watchHistory);
            flushWatchHistoryToStorage(data.watchHistory);
          }
          setIsSessionExpired(false);
          setError(null);
          return { success: true, user: data.userEmail, isPaired: true };
        } else {
          // Multi-user sign-out/session revocation must not leave another
          // account's library, history, or favorites visible in this app.
          setUser(null);
          setUserRole('');
          setToken('');
          setApiKey('');
          setFiles([]);
          setFolders([]);
          setNextPageToken(null);
          setHasMore(false);
          setWatchHistory({});
          setFavorites([]);
          setActiveSessions([]);
          setInvites([]);
          setAccounts([]);
          setActiveVideo(null);
          setIsPlayerMinimized(false);
          setSearchQuery('');
          setFolderStack([{ id: DEFAULT_TARGET_FOLDER_ID, name: 'Shared Video Folder' }]);
          setError(null);
          safeStorage.removeItem('drivestream_user');
          safeStorage.removeItem('drivestream_token');
          safeStorage.removeItem('drivestream_token_time');
          safeStorage.removeItem('drivestream_api_key');
          safeStorage.removeItem('drivestream_history');
          safeStorage.removeItem('drivestream_favorites');
          setServerOAuthSession(false);
          setIsPaired(false);
          setPairingState('unpaired');
          return { success: false, isMultiUser: true };
        }
      }

      if (data.isPaired) {
        setIsPaired(true);
        setPairingState('paired');
      }

      if (data.isPaired || data.isLocalhost || data.isAuthenticated || data.hasToken || data.hasOAuth || data.hasApiKey) {
        console.log('Auto-synced session from local server');
        setServerOAuthSession(Boolean(data.hasOAuth));
        if (data.googleClientId && !googleClientId) {
          setGoogleClientId(data.googleClientId);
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
      if (!isLocalhost && !pairingInProgressRef.current) {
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
    }
    return { success: false };
  }, [googleClientId, isLocalhost]);

  // Automatic one-time QR pair code claim on mobile
  useEffect(() => {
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
  }, [showToast, syncWithHost]);

  // On PC: automatically sync existing localStorage credentials & history to the backend server
  useEffect(() => {
    if (isLocalhost && (token || apiKey)) {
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
  }, [user]);

  // Fetch local network info and QR code from server
  const fetchNetworkInfo = useCallback(async () => {
    try {
      const headers = adminToken ? { 'x-admin-token': adminToken } : {};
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
  }, [token, syncWithHost, adminToken]);

  useEffect(() => {
    syncWithHost();
    fetchNetworkInfo();
  }, [syncWithHost, fetchNetworkInfo]);

  // Periodic Auto-Sync on Mobile (every 3 seconds when not paired and not logged in)
  useEffect(() => {
    if (isLocalhost || token || isPaired || pairingState === 'claiming') return;

    const interval = setInterval(async () => {
      const res = await syncWithHost();
      if (res.success) {
        console.log('Mobile paired with PC Google Drive session!');
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [isLocalhost, token, isPaired, pairingState, syncWithHost]);

  // Proactive background auto-renew: check every 5 minutes
  // If the token is older than 40 minutes, silently refresh it so it never expires!
  useEffect(() => {
    if (!isLocalhost) return;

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
  }, [isLocalhost, user, token, refreshTokenSilently]);

  // On mount and when tab becomes active again: check token age and renew if needed
  useEffect(() => {
    if (!isLocalhost) return;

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
  }, [isLocalhost, user, token, refreshTokenSilently]);

  // Fetch files and folders with silent auto-recovery & request cancellation
  const loadContent = useCallback(async function fetchContent(bypassAutoRefresh = false) {
    // Abort previous in-flight request to avoid race conditions
    if (inFlightAbortRef.current) {
      try { inFlightAbortRef.current.abort(); } catch {}
    }
    const abortController = new AbortController();
    inFlightAbortRef.current = abortController;

    setLoading(true);
    setError(null);

    const serverUrl = getServerUrl();
    const folderId = currentFolder?.id || targetFolderId;

    // Check if token is expired before sending request - only if a token currently exists and is approaching 50 minutes
    if (!bypassAutoRefresh && isLocalhost && token && !silentRenewalFailedRef.current) {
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
      if (activeTok && isLocalhost) headers.Authorization = `Bearer ${activeTok}`;

      const params = {
        folderId,
        search: debouncedSearchQuery
      };
      if (apiKey && isLocalhost) params.apiKey = apiKey;

      const filesRes = await axios.get(`${serverUrl}/api/drive/files`, {
        headers,
        params,
        signal: abortController.signal
      });

      const driveFolders = filesRes.data?.folders || [];
      const driveFiles = filesRes.data?.files || [];
      const hasContent = driveFiles.length > 0 || driveFolders.length > 0;

      if (filesRes.data?.sessionExpired) {
        if (!bypassAutoRefresh && (isLocalhost || token) && !silentRenewalFailedRef.current) {
          console.log('Session expired notice received. Attempting silent renewal...');
          const renewed = await refreshTokenSilently(false);
          if (renewed) {
            return fetchContent(true);
          }
        }
        setToken('');
        setServerOAuthSession(false);
        safeStorage.removeItem('drivestream_token');

        if (apiKey && hasContent) {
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
      const isPairingRequired = err.response?.status === 401 && err.response?.data?.code === 'DEVICE_PAIRING_REQUIRED';
      const isExpired = (err.response?.status === 401 && !isPairingRequired) || err.response?.data?.sessionExpired;

      if (isExpired && !bypassAutoRefresh && (isLocalhost || token) && !silentRenewalFailedRef.current) {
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
      } else {
        const rawDetails = err.response?.data?.details || err.message;
        setError(rawDetails || 'Error accessing Google Drive folder.');
      }
    } finally {
      if (!abortController.signal.aborted) {
        setLoading(false);
      }
    }
  }, [token, apiKey, currentFolder?.id, targetFolderId, debouncedSearchQuery, isLocalhost, isPaired, user, refreshTokenSilently, syncWithHost]);

  // Incremental loading for large libraries
  const loadMoreContent = useCallback(async () => {
    if (loadingMore || !nextPageToken || loading) return;

    setLoadingMore(true);
    const serverUrl = getServerUrl();
    const folderId = currentFolder?.id || targetFolderId;
    const activeTok = safeStorage.getItem('drivestream_token', '') || token;
    const headers = {};
    if (activeTok && isLocalhost) headers.Authorization = `Bearer ${activeTok}`;

    const params = {
      folderId,
      search: debouncedSearchQuery,
      pageToken: nextPageToken
    };
    if (apiKey && isLocalhost) params.apiKey = apiKey;

    try {
      const res = await axios.get(`${serverUrl}/api/drive/files`, {
        headers,
        params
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
      showToast('Could not load additional items: ' + (err.response?.data?.message || err.message), 'error');
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, nextPageToken, loading, currentFolder?.id, targetFolderId, token, isLocalhost, debouncedSearchQuery, apiKey, showToast]);

  useEffect(() => {
    loadContent();
  }, [loadContent]);

  // Resolve an invite from the current URL first, then from the short-lived
  // storage entry. This keeps the code available when the auth query string
  // changes during navigation without putting it in app preferences.
  const resolveInviteCode = useCallback(() => {
    const fromUrl = getInviteCodeFromSearch(window.location.search);
    if (fromUrl) return fromUrl;
    return normalizeInviteCode(safeStorage.getItem('errorrtube_invite_code', ''));
  }, []);

  // Handle invite parameter on page load
  useEffect(() => {
    const inviteParam = getInviteCodeFromSearch(window.location.search);
    if (!inviteParam) return;
    const previous = normalizeInviteCode(safeStorage.getItem('errorrtube_invite_code', ''));
    safeStorage.setItem('errorrtube_invite_code', inviteParam);
    if (previous !== inviteParam) {
      showToast('Invite code applied! Sign in with Google to create your account.', 'info');
    }
  }, [showToast]);

  // Handle the return from Google's server-side authorization-code flow.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authResult = params.get('auth');
    if (!authResult) return;

    const authMessage = params.get('message');
    params.delete('auth');
    params.delete('message');
    const cleanSearch = params.toString() ? `?${params.toString()}` : '';
    window.history.replaceState({}, document.title, `${window.location.pathname}${cleanSearch}${window.location.hash}`);

    if (authResult === 'success') {
      setToken('');
      safeStorage.removeItem('drivestream_token');
      safeStorage.removeItem('drivestream_token_time');
      safeStorage.removeItem('errorrtube_invite_code');
      syncWithHost(false).then((result) => {
        if (result.success) {
          setServerOAuthSession(true);
          setIsSessionExpired(false);
          setError(null);
          showToast('Google Drive connected. The server will renew the session automatically.', 'success');
          loadContent();
        } else {
          showToast('Google sign-in completed, but the server session could not be loaded.', 'error');
        }
      });
    } else {
      showToast(authMessage ? `Google sign-in failed: ${authMessage}` : 'Google sign-in failed. Please try again.', 'error');
    }
  }, [loadContent, showToast, syncWithHost]);

  // Google OAuth Login Handler
  const handleGoogleLogin = async () => {
    silentRenewalFailedRef.current = false;
    if (isMultiUser || !isLocalhost) {
      window.location.assign(buildGoogleAuthUrl(getServerUrl(), {
        inviteCode: resolveInviteCode()
      }));
      return;
    }

    // Remote browsers authenticate by pairing with the already signed-in host.
    // GIS JavaScript origins and backend OAuth redirects must be pre-registered;
    // an ephemeral Quick Tunnel host cannot safely bypass those checks.
    if (!isLocalhost) {
      const res = await syncWithHost(true);
      if (res.success) {
        showToast('Connected to PC Google Drive session!', 'success');
        return;
      }
      setError(
        res.message ||
        'Remote sign-in requires a paired browser. Sign in on the host PC first, then open the host app’s pairing QR code. For direct remote OAuth, configure a stable named tunnel and register its exact Google JavaScript origin and redirect URI.'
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
    setActiveSessions([]);
    setInvites([]);
    setAccounts([]);
    setActiveVideo(null);
    setIsPlayerMinimized(false);
    setSearchQuery('');
    setFolderStack([{ id: DEFAULT_TARGET_FOLDER_ID, name: 'Shared Video Folder' }]);
    setIsSessionExpired(false);
    setError(null);
    safeStorage.removeItem('drivestream_token');
    safeStorage.removeItem('drivestream_token_time');
    safeStorage.removeItem('drivestream_api_key');
    safeStorage.removeItem('drivestream_user');
    safeStorage.removeItem('drivestream_history');
    safeStorage.removeItem('drivestream_favorites');
    safeStorage.removeItem('errorrtube_invite_code');
    silentRenewalFailedRef.current = true;
    try {
      const storedAdminToken = safeStorage.getItem('errorrtube_admin_token', '');
      const headers = storedAdminToken ? { 'x-admin-token': storedAdminToken } : {};
      await axios.delete(`${getServerUrl()}/api/session`, { headers });
    } catch {}
    showToast('Signed out successfully', 'info');
    await syncWithHost(false);
  };

  // Multi-device and invite management methods
  const fetchDevices = useCallback(async () => {
    try {
      const res = await axios.get(`${getServerUrl()}/api/auth/devices`, { withCredentials: true });
      if (res.data?.devices) {
        setActiveSessions(res.data.devices);
      }
      return res.data?.devices || [];
    } catch (err) {
      console.warn('Could not fetch connected devices:', err.message);
      return [];
    }
  }, []);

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

  const createInvite = useCallback(async ({ maxUses, expiresAt } = {}) => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/admin/invites`, { maxUses, expiresAt }, { withCredentials: true });
      if (res.data?.invite) {
        setInvites(prev => [res.data.invite, ...prev]);
        showToast('Invite link generated', 'success');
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

    const updatedItem = {
      currentTime,
      duration,
      progress: isWatched ? 100 : Math.max(prevItem.progress || 0, rawProgress),
      watched: isWatched,
      updatedAt: Date.now()
    };

    // Update ref immediately
    watchHistoryRef.current = {
      ...watchHistoryRef.current,
      [fileId]: updatedItem
    };

    const now = Date.now();
    const lastStateUpdate = lastStateUpdateRef.current[fileId] || 0;
    const shouldUpdateReactState = forceImmediate || isWatched || (now - lastStateUpdate > 4000);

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
        userEmail
      }, { withCredentials: true }).catch(() => {});
    }
  }, [user, flushWatchHistoryToStorage]);

  const toggleFavorite = (fileId) => {
    setFavorites((prev) => {
      const isFav = prev.includes(fileId);
      showToast(isFav ? 'Removed from favorites' : 'Added to favorites', 'info');
      return isFav ? prev.filter((id) => id !== fileId) : [...prev, fileId];
    });
  };

  const clearExpiredToken = useCallback(() => {
    setToken('');
    setServerOAuthSession(false);
    safeStorage.removeItem('drivestream_token');
    const savedUser = user || safeStorage.getJSON('drivestream_user', null);
    syncTokenWithServer('', savedUser);
  }, [user, syncTokenWithServer]);

  return (
    <DriveContext.Provider
      value={{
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
        fetchDevices,
        revokeDevice,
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
        favorites,
        toggleFavorite,
        isMobileQRModalOpen,
        setIsMobileQRModalOpen,
        isSettingsModalOpen,
        setIsSettingsModalOpen,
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
      }}
    >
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

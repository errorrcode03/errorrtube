import React, { useState, useEffect, useRef } from 'react';
import axios from 'axios';
import { getServerUrl } from '../utils/helpers';
import { useDrive } from '../context/DriveContext';
import {
  X,
  Settings,
  Check,
  Info,
  Folder,
  ShieldCheck,
  Smartphone,
  Users,
  Key,
  Trash2,
  Plus,
  RefreshCw,
  Copy,
  Download,
  User,
  LogIn,
  LogOut,
  Clock,
  Mail,
 Database
} from 'lucide-react';
import { useTvTrap } from '../tv/TvProvider';
import CatalogAdminPanel from './CatalogAdminPanel';
import {
  canRevokeSessions,
  canSignOutOtherSessions,
  canViewSessionDetails,
  getMemberDeviceSummary,
  getSessionRowAction,
  getSessionRowLabel
} from '../utils/sessionPermissions';

export default function SettingsModal() {
  const {
    isSettingsModalOpen,
    setIsSettingsModalOpen,
    googleClientId,
    updateClientId,
    token,
    serverOAuthSession,
    user,
    disconnectGoogleAccount,
    apiKey,
    updateApiKey,
    targetFolderId,
    updateTargetFolder,
    setManualAccessToken,
    networkInfo,
    autoPlayNext,
    toggleAutoPlayNext,
    adminToken,
    updateAdminToken,
    showToast,
    handleGoogleLogin,
    isMultiUser,
    userRole,
    activeSessions,
    deviceSummary,
    fetchDevices,
    fetchAccountSessions,
    revokeDevice,
    invites,
    fetchInvites,
    createInvite,
    revokeInvite,
    accounts,
    fetchAccounts,
    setAccountStatus,
    revokeAccountSessions,
    revokeOtherDevices,
    logout,
    libraryAvailable,
    libraryState,
    libraryMessage,
    libraryOwnerActionRequired,
    libraryAction,
    reconnectLibrary,
    refreshLibraryStatus
  } = useDrive();

  const [inputClientId, setInputClientId] = useState(googleClientId || '');
  const [inputApiKey, setInputApiKey] = useState(apiKey || '');
  const [inputFolderId, setInputFolderId] = useState(targetFolderId || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z');
  const [inputToken, setInputToken] = useState('');
  const [inputRefreshToken, setInputRefreshToken] = useState('');
  const [inputClientSecret, setInputClientSecret] = useState('');
  const [inputAdminToken, setInputAdminToken] = useState(adminToken || '');
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [serverOAuthReady, setServerOAuthReady] = useState(false);
  const [activeTab, setActiveTab] = useState('folder');
  const [newInviteMaxUses, setNewInviteMaxUses] = useState(1);
  const [newInviteEmail, setNewInviteEmail] = useState('');
  const [newInviteExpiryHours, setNewInviteExpiryHours] = useState(168);
  const [newInviteNote, setNewInviteNote] = useState('');
  const [createdInviteUrl, setCreatedInviteUrl] = useState('');
  const [copiedCode, setCopiedCode] = useState('');
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [loadingAdmin, setLoadingAdmin] = useState(false);
  const [openAccountSessions, setOpenAccountSessions] = useState({});
  const [loadingAccountSessions, setLoadingAccountSessions] = useState('');

  // Keep members on an account-safe tab and never show owner-only settings.
  useEffect(() => {
    if (!isMultiUser) return;
    const ownerTabs = new Set(['folder', 'oauth', 'catalog', 'apikey', 'network', 'security', 'admin']);
    if (userRole !== 'owner' && ownerTabs.has(activeTab)) {
      setActiveTab('account');
    }
  }, [isMultiUser, userRole, activeTab]);

  useEffect(() => {
    if (isSettingsModalOpen && activeTab === 'devices' && isMultiUser) {
      setLoadingDevices(true);
      fetchDevices().finally(() => setLoadingDevices(false));
    }
  }, [isSettingsModalOpen, activeTab, isMultiUser, fetchDevices]);

  useEffect(() => {
    if (isSettingsModalOpen && activeTab === 'admin' && isMultiUser && userRole === 'owner') {
      setLoadingAdmin(true);
      // Fresh account data means any expanded device detail is stale.
      setOpenAccountSessions({});
      Promise.all([fetchInvites(), fetchAccounts()]).finally(() => setLoadingAdmin(false));
    }
  }, [isSettingsModalOpen, activeTab, isMultiUser, userRole, fetchInvites, fetchAccounts]);

  useEffect(() => {
    if (!isSettingsModalOpen) return;
    if (isMultiUser && userRole === 'owner' && !libraryAvailable) {
      setActiveTab('oauth');
    }
    if (isMultiUser) {
      refreshLibraryStatus().then((sessionData) => {
        setServerOAuthReady(Boolean(sessionData?.canRefreshOAuth));
      });
    } else {
      axios.get(`${getServerUrl()}/api/session`)
        .then((res) => setServerOAuthReady(Boolean(res.data?.canRefreshOAuth)))
        .catch(() => setServerOAuthReady(false));
    }
  }, [isSettingsModalOpen, isMultiUser, userRole, libraryAvailable, refreshLibraryStatus]);

  useEffect(() => {
    if (!isSettingsModalOpen) return;
    window.history.pushState({ modal: 'settings' }, '', '#settings');

    const onPop = () => {
      setIsSettingsModalOpen(false);
    };

    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      if (window.location.hash === '#settings') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    };
  }, [isSettingsModalOpen, setIsSettingsModalOpen]);

  const dialogRef = useRef(null);
  const handleClose = () => {
    if (window.location.hash === '#settings') {
      window.history.back();
    } else {
      setIsSettingsModalOpen(false);
    }
  };

  // Session administration is owner-only. Members keep the self sign-out action
  // for the device they are using; the server rejects everything else.
  const isSessionAdmin = canRevokeSessions(userRole);
  const showSignOutOthers = canSignOutOtherSessions(userRole);
  const canSeeDeviceDetails = canViewSessionDetails(userRole);
  const memberDeviceStatus = getMemberDeviceSummary(deviceSummary);
  const signOutThisDevice = async () => {
    await logout();
    handleClose();
  };

  // Owner/admin: expand one managed account's detailed session rows.
  const toggleAccountSessions = async (accountId) => {
    if (openAccountSessions[accountId]) {
      setOpenAccountSessions((prev) => {
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      return;
    }
    setLoadingAccountSessions(accountId);
    const data = await fetchAccountSessions(accountId);
    setLoadingAccountSessions('');
    if (data) {
      setOpenAccountSessions((prev) => ({ ...prev, [accountId]: data.sessions }));
    }
  };

  // Trap D-pad focus inside the settings dialog and restore the opener on close.
  useTvTrap(dialogRef, Boolean(isSettingsModalOpen), handleClose);

  if (!isSettingsModalOpen) return null;

  const handleSaveAll = async (e) => {
    e.preventDefault();
    if (inputFolderId.trim()) updateTargetFolder(inputFolderId.trim());
    if (inputClientId.trim()) updateClientId(inputClientId.trim());
    if (inputApiKey.trim()) updateApiKey(inputApiKey.trim());
    if (inputToken.trim()) setManualAccessToken(inputToken.trim());
    updateAdminToken(inputAdminToken.trim());

    if (inputRefreshToken.trim() || inputClientSecret.trim()) {
      const headers = inputAdminToken.trim() ? { 'x-admin-token': inputAdminToken.trim() } : {};
      try {
        const res = await axios.post(`${getServerUrl()}/api/session`, {
          refreshToken: inputRefreshToken.trim() || undefined,
          clientSecret: inputClientSecret.trim() || undefined,
          clientId: inputClientId.trim() || undefined
        }, { headers });
        setServerOAuthReady(Boolean(res.data?.canRefreshOAuth));
      } catch (err) {
        console.warn('Could not save permanent credentials to server:', err.message);
        showToast('Could not save Google OAuth settings. Check the admin token and try again.', 'error');
      }
    }

    setSavedSuccess(true);
    if (showToast) showToast('Configuration saved successfully to local server', 'success');
    setTimeout(() => setSavedSuccess(false), 2000);
  };

  const copyText = async (text, label = 'Copied') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCode(label);
      showToast(`${label} copied to clipboard`, 'success');
      setTimeout(() => setCopiedCode(''), 2000);
    } catch {
      showToast('Clipboard access was blocked. Select and copy the text manually.', 'error');
    }
  };

  const copyInviteLink = (invite) => {
    const link = invite?.shareUrl || `${window.location.origin}/?invite=${encodeURIComponent(invite?.code || '')}`;
    return copyText(link, 'Invite link');
  };

  const inviteStatusMeta = (invite) => {
    if (invite.status === 'revoked' || invite.revoked) return { label: 'Revoked', cls: 'bg-rose-950/70 text-rose-300 border-rose-800/50' };
    if (invite.status === 'expired' || invite.isExpired) return { label: 'Expired', cls: 'bg-amber-950/70 text-amber-300 border-amber-800/50' };
    if (invite.status === 'used' || invite.isExhausted) return { label: 'Used', cls: 'bg-rf-raised text-rf-muted border-rf-line' };
    return { label: 'Active', cls: 'bg-emerald-950/70 text-emerald-300 border-emerald-800/50' };
  };

  const handleLibraryReconnect = () => {
    reconnectLibrary();
  };

  const libraryStatusLabel = (() => {
    if (libraryAvailable || libraryState === 'ready' || libraryState === 'api_key') return 'Connected';
    if (libraryState === 'temporary_unavailable') return 'Temporarily unavailable';
    if (libraryState === 'owner_reconnect_required') return 'Reconnect required';
    if (libraryState === 'credential_unreadable') return 'Credential unusable';
    if (libraryState === 'configuration_error') return 'Server configuration error';
    return 'Not connected';
  })();

  const libraryStatusTone = (() => {
    if (libraryAvailable || libraryState === 'ready' || libraryState === 'api_key') {
      return 'border-emerald-800/50 bg-[#0d1410] text-emerald-200/90';
    }
    if (libraryState === 'temporary_unavailable') {
      return 'border-amber-800/50 bg-[#17140c] text-amber-200/90';
    }
    return 'border-rose-800/50 bg-[#180d0d] text-rose-200/90';
  })();

  const libraryGuidance = libraryMessage || (libraryOwnerActionRequired
    ? 'The owner must reconnect Google Drive before the shared library is available.'
    : '');
  const canReconnectLibrary = isMultiUser && userRole === 'owner';
  const multiLibraryHealthy = isMultiUser && (libraryAvailable || libraryState === 'ready' || libraryState === 'api_key');
  const connectionHealthy = isMultiUser ? multiLibraryHealthy : serverOAuthReady;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      ref={dialogRef}
      data-tv-scope="settings-dialog"
      className="tv-safe-overlay fixed inset-0 z-50 bg-rf-page flex items-center justify-center p-4"
    >
      <div className="bg-rf-surface border border-rf-line rounded-2xl max-w-xl w-full overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="p-4 border-b border-rf-line flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-rf-accent/10 text-rf-accent border border-rf-accent/30">
              <Settings className="w-5 h-5" />
            </div>
            <div>
              <h3 id="settings-modal-title" className="text-base font-black text-rf-ink">errorrTube Configuration</h3>
              <p className="text-xs text-rf-muted">{isMultiUser ? 'Account, shared library & sessions' : 'Folder ID, Google Drive Auth & LAN Network'}</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            aria-label="Close settings"
            className="p-1.5 rounded-lg text-rf-muted hover:text-rf-ink hover:bg-rf-raised transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Selection */}
        <div className="flex border-b border-rf-line bg-rf-page px-5 pt-3 gap-3 text-xs font-bold overflow-x-auto">
          {(!isMultiUser || userRole === 'owner') && (
            <button
              onClick={() => setActiveTab('folder')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
                activeTab === 'folder'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              {isMultiUser ? 'Shared Library' : 'Target Folder'}
            </button>
          )}
          {(!isMultiUser || userRole === 'owner') && (
            <button
              onClick={() => setActiveTab('oauth')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
                activeTab === 'oauth'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              {isMultiUser ? 'Library Source' : 'Google Sign-In (OAuth)'}
            </button>
          )}
          {!isMultiUser && (
            <button
              onClick={() => setActiveTab('apikey')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
                activeTab === 'apikey'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              Public Folder (API Key)
            </button>
          )}
          <button
            onClick={() => setActiveTab('playback')}
              data-tv-autofocus
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'playback'
                ? 'border-rf-accent/30 text-rf-accent'
                : 'border-transparent text-rf-muted hover:text-rf-ink'
            }`}
          >
            Playback & Autoplay
          </button>
          {!isMultiUser && (
            <button
              onClick={() => setActiveTab('network')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
                activeTab === 'network'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              Local Server Info
            </button>
          )}
          {!isMultiUser && (
            <button
              onClick={() => setActiveTab('security')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
                activeTab === 'security'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              Security
            </button>
          )}
          {isMultiUser && (
            <button
              onClick={() => setActiveTab('account')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap flex items-center gap-1.5 ${
                activeTab === 'account'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              <User className="w-3.5 h-3.5" />
              <span>Account</span>
            </button>
          )}
          {isMultiUser && (
            <button
              onClick={() => setActiveTab('devices')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap flex items-center gap-1.5 ${
                activeTab === 'devices'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              <Smartphone className="w-3.5 h-3.5" />
              <span>Devices</span>
            </button>
          )}
          {isMultiUser && userRole === 'owner' && (
            <button
              onClick={() => setActiveTab('admin')}
              data-tv-autofocus
              className={`pb-3 border-b-2 transition-all whitespace-nowrap flex items-center gap-1.5 ${
                activeTab === 'admin'
                  ? 'border-rf-accent/30 text-rf-accent'
                  : 'border-transparent text-rf-muted hover:text-rf-ink'
              }`}
            >
              <Users className="w-3.5 h-3.5" />
 <span>Admin & Invites</span>
 </button>
 )}
 {(!isMultiUser || userRole === 'owner') && (
 <button
 onClick={() => setActiveTab('catalog')}
 className={`pb-3 border-b-2 transition-all whitespace-nowrap flex items-center gap-1.5 ${
 activeTab === 'catalog'
 ? 'border-rf-accent/30 text-rf-accent'
 : 'border-transparent text-rf-muted hover:text-rf-ink'
 }`}
 >
 <Database className="w-3.5 h-3.5" />
 <span>Catalog</span>
 </button>
 )}
        </div>

        {/* Body */}
        <div className="p-6 flex-1 overflow-y-auto">
          {savedSuccess && (
            <div className="mb-4 p-3 bg-rf-accent/10 border border-rf-accent/30 rounded-xl text-rf-accent/80 text-xs flex items-center gap-2">
              <Check className="w-4 h-4 text-rf-accent" />
              <span>Settings saved! Reloading video library...</span>
            </div>
          )}

          {/* TAB: Target Folder */}
          {activeTab === 'folder' && (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-rf-muted mb-1.5 flex items-center gap-1.5">
                  <Folder className="w-3.5 h-3.5 text-rf-accent" />
                  Google Drive Target Folder ID:
                </label>
                <input
                  type="text"
                  value={inputFolderId}
                  onChange={(e) => setInputFolderId(e.target.value)}
                  placeholder="1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z"
                  className="w-full bg-rf-page text-xs rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-accent font-mono focus:outline-none focus:border-rf-accent"
                />
                <p className="text-[11px] text-rf-muted mt-1.5">
                  Your folder link is pre-loaded: <span className="font-mono text-rf-muted">1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z</span>
                </p>
              </div>

              <div className="bg-rf-surface border border-rf-line rounded-xl p-4 text-xs text-rf-muted space-y-2">
                <div className="font-bold text-rf-ink">{isMultiUser ? 'Shared library' : 'How to stream this folder:'}</div>
                {isMultiUser ? (
                  <div className="space-y-1.5 text-rf-muted text-[11px]">
                    <div>• All invited users browse this owner-managed folder. Testers cannot change it.</div>
                    <div>• Subfolders and videos are discovered through the authenticated catalog; arbitrary Drive IDs are rejected.</div>
                    <div>• The owner’s Drive credential stays server-side and is never shared with browsers or the Android APK.</div>
                  </div>
                ) : (
                  <div className="space-y-1.5 text-rf-muted text-[11px]">
                    <div>
                      • <strong>Shared folder ("Anyone with link can view"):</strong> Enter a free Google API Key in the <em>Public Folder (API Key)</em> tab. Zero login required!
                    </div>
                    <div>
                      • <strong>Private folder:</strong> Use <em>Google Sign-In (OAuth)</em>.
                    </div>
                  </div>
                )}
              </div>

              <button
                onClick={handleSaveAll}
                className="w-full py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-colors"
              >
                Save Folder Setting
              </button>
            </div>
          )}

          {/* TAB: Google OAuth */}
          {activeTab === 'oauth' && (
            <div className="space-y-4">
              <div className={`p-3 border rounded-xl text-xs flex flex-col gap-2 ${connectionHealthy ? 'bg-[#111c13] border-[#1d3b23] text-emerald-300' : 'bg-[#17140c] border-[#3d3217] text-amber-300'}`}>
                <div className="flex items-center gap-2">
                  <ShieldCheck className={`w-4 h-4 flex-shrink-0 ${connectionHealthy ? 'text-emerald-400' : 'text-amber-400'}`} />
                  <span className="font-bold">{isMultiUser ? (multiLibraryHealthy ? 'Library connection healthy' : libraryStatusLabel) : (serverOAuthReady ? 'Automatic renewal is ready' : 'Set up automatic renewal')}</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  {isMultiUser
                    ? (multiLibraryHealthy
                      ? 'The shared library is connected with the owner’s Google Drive grant. Testers sign in with their own Google account for identity only and never receive this credential.'
                      : (libraryGuidance || 'The shared library is not currently usable. Only the owner can reconnect it.'))
                    : serverOAuthReady
                      ? 'Connect below. The server will store the offline refresh token and renew Google access in the background.'
                      : 'Google access tokens expire after about one hour. Enter your OAuth Client ID and Client Secret below, save, then connect to give the server an offline refresh token.'}
                </p>
                <div className="flex items-center gap-2 mt-1">
                  <button
                    type="button"
                    onClick={isMultiUser ? handleLibraryReconnect : handleGoogleLogin}
                    disabled={isMultiUser ? (libraryState === 'configuration_error' || !serverOAuthReady) : !serverOAuthReady}
                    className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-emerald-600 enabled:hover:bg-emerald-500 disabled:bg-rf-raised disabled:text-rf-muted/80 text-rf-ink font-bold text-xs transition-colors shadow-md text-center"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    {isMultiUser
                      ? (libraryState === 'configuration_error' || !serverOAuthReady ? 'Fix server OAuth configuration first' : 'Reconnect owner Google Drive')
                      : (serverOAuthReady ? 'Connect with automatic renewal' : 'Save credentials below to enable')}
                  </button>
                  {isMultiUser && (
                    <button
                      type="button"
                      onClick={() => refreshLibraryStatus()}
                      title="Refresh shared library connection status"
                      aria-label="Refresh shared library connection status"
                      className="p-2 rounded-lg bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-muted hover:text-rf-ink transition-colors"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {isMultiUser && (
                <div className={`rounded-xl border p-3 text-[11px] leading-relaxed ${libraryStatusTone}`}>
                  <div>
                    Library status: <strong>{libraryStatusLabel}</strong>. Only the owner account can reconnect the shared library source. Google OAuth client credentials, refresh tokens, and Drive URLs stay on the server and are never sent to testers.
                  </div>
                  {libraryGuidance && (
                    <div className="mt-1.5">
                      {libraryGuidance}
                    </div>
                  )}
                  {canReconnectLibrary && libraryState === 'configuration_error' && (
                    <div className="mt-1.5">
                      Check <code className="text-rf-ink">GOOGLE_CLIENT_ID</code> and <code className="text-rf-ink">GOOGLE_CLIENT_SECRET</code> in <code className="text-rf-ink">server/.env</code> (and confirm an older value in <code className="text-rf-ink">server/data/session.json</code> does not mismatch), then restart the server before reconnecting.
                    </div>
                  )}
                  {canReconnectLibrary && libraryAction === 'restore_or_reconnect' && (
                    <div className="mt-1.5">
                      Restore the original <code className="text-rf-ink">TOKEN_ENCRYPTION_KEY</code> and <code className="text-rf-ink">DATA_DIR</code> first if possible. Reconnecting creates a new Drive grant and cannot decrypt the old credential.
                    </div>
                  )}
                </div>
              )}

              {!isMultiUser && (
              <div className="p-3 rounded-xl bg-[#17140c] border border-[#3d3217] text-[11px] text-amber-200 leading-relaxed">
                <strong>Google OAuth origin and redirect rules:</strong> For browser Google Identity Services, register the exact local site under <em>Authorized JavaScript origins</em>. For server sign-in, register <code>http://localhost:5000/api/auth/google/callback</code> under <em>Authorized redirect URIs</em>. Google validates both exactly. A changing Cloudflare Quick Tunnel hostname cannot be reliably pre-registered; sign in on the host PC and pair remote browsers. For direct remote OAuth, use a stable named tunnel and register its exact HTTPS origin and callback URI. The server will not bypass Google validation.
              </div>
              )}

              {!isMultiUser && (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-bold text-rf-muted mb-1.5">
                    Google OAuth Client ID:
                  </label>
                  <input
                    type="text"
                    placeholder="562111348778-fssj2h4jjsaujlc7u574aao1vghmo3dl.apps.googleusercontent.com"
                    value={inputClientId}
                    onChange={(e) => setInputClientId(e.target.value)}
                    className="w-full bg-rf-page text-xs rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-ink font-mono focus:outline-none focus:border-rf-accent"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-rf-muted mb-1.5">
                    Or Paste OAuth Access Token Directly:
                  </label>
                  <textarea
                    rows={2}
                    placeholder="ya29.a0AfH6S..."
                    value={inputToken}
                    onChange={(e) => setInputToken(e.target.value)}
                    className="w-full bg-rf-page text-xs rounded-xl p-2.5 border border-rf-line text-rf-ink font-mono focus:outline-none focus:border-rf-accent"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-rf-muted mb-1.5">
                    Optional: Google OAuth Refresh Token (Headless 24/7):
                  </label>
                  <input
                    type="password"
                    placeholder="1//04..."
                    value={inputRefreshToken}
                    onChange={(e) => setInputRefreshToken(e.target.value)}
                    className="w-full bg-rf-page text-xs rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-ink font-mono focus:outline-none focus:border-rf-accent"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-rf-muted mb-1.5">
                    Google OAuth Client Secret (required for automatic renewal):
                  </label>
                  <input
                    type="password"
                    placeholder="GOCSPX-..."
                    value={inputClientSecret}
                    onChange={(e) => setInputClientSecret(e.target.value)}
                    className="w-full bg-rf-page text-xs rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-ink font-mono focus:outline-none focus:border-rf-accent"
                  />
                </div>
                <button
                  onClick={handleSaveAll}
                  className="px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-colors"
                >
                  Save OAuth Settings
                </button>
              </div>
              )}

              {!isMultiUser && (
              <div className="bg-rf-surface border border-rf-line rounded-xl p-4 text-xs text-rf-muted space-y-2">
                <div className="font-bold text-rf-ink flex items-center gap-1.5">
                  <Info className="w-4 h-4 text-rf-accent" />
                  <span>Test User Note:</span>
                </div>
                <p className="text-rf-muted text-[11px]">
                  Ensure your Gmail address is added under <strong>Test Users</strong> in Google Cloud Console.
                </p>
              </div>
              )}
            </div>
          )}

          {/* TAB: API Key */}
          {activeTab === 'apikey' && (
            <div className="space-y-4">
              <p className="text-xs text-rf-muted leading-relaxed">
                If your folder is set to <em>"Anyone with the link can view"</em> on Google Drive, enter an API Key to stream without logging in!
              </p>

              <div>
                <label className="block text-xs font-bold text-rf-muted mb-1.5">
                  Google API Key:
                </label>
                <input
                  type="text"
                  placeholder="AIzaSyB..."
                  value={inputApiKey}
                  onChange={(e) => setInputApiKey(e.target.value)}
                  className="w-full bg-rf-page text-xs rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-ink font-mono focus:outline-none focus:border-rf-accent"
                />
              </div>

              {apiKey && (
                <div className="p-3 bg-[#111c13] border border-[#1d3b23] rounded-xl text-emerald-300 text-xs flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
                    <span>Public API Key is active — Zero login required!</span>
                  </div>
                  {(token || serverOAuthSession) && (
                    <button
                      type="button"
                      onClick={disconnectGoogleAccount}
                      className="px-2.5 py-1 bg-rf-accent/10 border border-rf-accent/40 text-rf-accent/80 hover:text-rf-ink rounded-lg text-[11px] font-semibold whitespace-nowrap"
                    >
                      Clear OAuth
                    </button>
                  )}
                </div>
              )}

              <button
                onClick={handleSaveAll}
                className="w-full py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-colors"
              >
                Save API Key
              </button>
            </div>
          )}

          {/* TAB: Playback & Autoplay */}
          {activeTab === 'playback' && (
            <div className="space-y-4">
              <div className="bg-rf-surface border border-rf-line rounded-2xl p-4 flex items-center justify-between">
                <div>
                  <div className="text-sm font-bold text-rf-ink flex items-center gap-2">
                    <span>Autoplay Next Video</span>
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                        autoPlayNext
                          ? 'bg-rf-accent/10 text-rf-accent border border-rf-accent/30'
                          : 'bg-rf-surface text-rf-muted border border-rf-line'
                      }`}
                    >
                      {autoPlayNext ? 'ON' : 'OFF'}
                    </span>
                  </div>
                  <p className="text-xs text-rf-muted mt-1">
                    When a video ends, automatically play the next video in the folder playlist seamlessly without any popup message.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={toggleAutoPlayNext}
                  className={`w-11 h-6 flex items-center rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ml-4 ${
                    autoPlayNext ? 'bg-rf-accent/10' : 'bg-rf-raised'
                  }`}
                  title={`Toggle Autoplay: currently ${autoPlayNext ? 'ON' : 'OFF'}`}
                >
                  <div
                    className={`bg-rf-ink w-5 h-5 rounded-full transition-transform duration-200 shadow-md ${
                      autoPlayNext ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              <div className="bg-rf-surface border border-rf-line rounded-xl p-3.5 text-xs text-rf-muted space-y-1.5">
                <div className="text-rf-muted font-semibold">Video Player Autoplay Features:</div>
                <div>• In the video player: tap the <strong>Autoplay</strong> toggle in the bottom control bar or top header (Shift + A).</div>
                <div>• Skip immediately to next video: click next button or press <kbd className="px-1.5 py-0.5 bg-rf-surface border border-rf-line rounded text-rf-ink font-mono text-[11px]">N</kbd>.</div>
              </div>
            </div>
          )}

          {/* TAB: Local Network */}
          {activeTab === 'network' && (
            <div className="space-y-3 text-xs">
              <div className="bg-rf-page p-4 rounded-xl border border-rf-line space-y-2.5">
                <div className="flex items-center justify-between text-rf-muted">
                  <span className="text-rf-muted">Local Wi-Fi IP:</span>
                  <span className="font-mono text-rf-accent font-bold">{networkInfo?.ip || 'Detecting...'}</span>
                </div>
                <div className="flex items-center justify-between text-rf-muted">
                  <span className="text-rf-muted">Streaming Server Port:</span>
                  <span className="font-mono text-rf-ink">5000</span>
                </div>
                <div className="flex items-center justify-between text-rf-muted">
                  <span className="text-rf-muted">Client Web App Port:</span>
                  <span className="font-mono text-rf-ink">{networkInfo?.clientPort || 5000}</span>
                </div>
                <div className="flex items-center justify-between text-rf-muted">
                  <span className="text-rf-muted">Target Folder ID:</span>
                  <span className="font-mono text-rf-accent">{targetFolderId}</span>
                </div>
                <div className="pt-2.5 border-t border-rf-line flex items-center justify-between">
                  <div>
                    <span className="text-rf-ink font-semibold block text-xs">errorrTube for Android</span>
                    <span className="text-rf-muted/80 text-[11px]">Native app with hardware acceleration & QR pairing</span>
                  </div>
                  <a
                    href="/api/download-apk"
                    download="errorrTube.apk"
                    className="px-3 py-1.5 rounded-lg bg-rf-accent hover:bg-rf-accent/85 text-rf-ink font-bold text-xs inline-flex items-center gap-1.5 transition-colors"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download APK</span>
                  </a>
                </div>
              </div>
            </div>
          )}

          {/* TAB: Security & Admin */}
          {activeTab === 'security' && (
            <div className="space-y-4 text-xs">
              <div className="bg-rf-surface border border-rf-line rounded-xl p-3.5 space-y-2">
                <div className="text-rf-ink font-bold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-rf-accent" />
                  <span>{isMultiUser ? 'Deployment Mode: Production Multi-User (errorrtube.in)' : 'Deployment Mode: Private Single-User Self-Hosted'}</span>
                </div>
                <p className="text-rf-muted text-[11px] leading-relaxed">
                  {isMultiUser
                    ? 'errorrTube is deployed on https://errorrtube.in. Users sign in securely with Google accounts without needing LAN or pairing. Google Drive owner credentials remain isolated on the server.'
                    : 'errorrTube is configured for self-hosted streaming. Google Drive tokens and credentials stay securely stored on your local server filesystem and are never exposed in public URLs.'}
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-rf-muted mb-1.5">
                  Server Admin Token (Optional):
                </label>
                <input
                  type="password"
                  placeholder="Set if ADMIN_TOKEN is active in server/.env"
                  value={inputAdminToken}
                  onChange={(e) => setInputAdminToken(e.target.value)}
                  className="w-full bg-rf-page text-xs rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-ink font-mono focus:outline-none focus:border-rf-accent"
                />
                <p className="text-[11px] text-rf-muted mt-1">
                  Required only if you configured <code className="text-rf-muted">ADMIN_TOKEN</code> on your server to restrict settings modifications and session revocation.
                </p>
              </div>

              <button
                onClick={handleSaveAll}
                className="w-full py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-colors"
              >
                Save Security Settings
              </button>
            </div>
          )}

          {/* TAB: Account */}
          {activeTab === 'account' && isMultiUser && !user && (
            <div className="bg-rf-page border border-rf-line rounded-xl p-5 text-center space-y-3 text-xs">
              <div className="font-bold text-sm text-rf-ink">Not signed in</div>
              <p className="text-rf-muted leading-relaxed">
                Sign in with your Google account to create an app session on this device. User login is separate from the owner’s shared Google Drive connection.
              </p>
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  handleGoogleLogin('');
                }}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink font-bold transition-colors cursor-pointer"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Sign in with Google</span>
              </button>
            </div>
          )}

          {activeTab === 'account' && isMultiUser && user && (
            <div className="space-y-4 text-xs">
              <div className="bg-rf-surface border border-rf-line rounded-xl p-4 flex items-center gap-3">
                {user?.picture ? (
                  <img src={user.picture} alt="" className="w-12 h-12 rounded-full border border-rf-accent/40 object-cover" />
                ) : (
                  <div className="w-12 h-12 rounded-full bg-rf-accent/10 border border-rf-accent/40 text-rf-accent/80 flex items-center justify-center text-lg font-black">
                    {(user?.name || user?.email || 'U')[0]?.toUpperCase()}
                  </div>
                )}
                <div className="min-w-0 flex-1">
                  <div className="font-bold text-rf-ink truncate">{user?.name || user?.email}</div>
                  <div className="text-rf-muted font-mono truncate">{user?.email}</div>
                  <div className="mt-1 flex items-center gap-2">
                    <span className={`text-[10px] px-1.5 py-0.2 rounded font-bold uppercase ${
                      userRole === 'owner'
                        ? 'bg-rf-accent/10 text-rf-accent border border-rf-accent/40'
                        : 'bg-rf-raised text-rf-muted'
                    }`}>
                      {userRole || 'member'}
                    </span>
                    <span className="text-[10px] text-rf-muted/80">
                      {libraryAvailable ? 'Shared library available' : `Library source: ${libraryStatusLabel.toLowerCase()}`}
                    </span>
                  </div>
                </div>
              </div>

              {!libraryAvailable && libraryGuidance && (
                <div className="rounded-xl border border-amber-800/40 bg-[#17140c] p-3 text-[11px] text-amber-200/90 leading-relaxed">
                  {libraryGuidance}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={signOutThisDevice}
                  className="px-3 py-2 rounded-xl bg-rf-accent/10 hover:bg-rf-accent/15 border border-rf-accent/40 text-rf-accent/80 font-semibold flex items-center justify-center gap-1.5 transition-colors"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Sign out of this device</span>
                </button>
                {showSignOutOthers && (
                  <button
                    type="button"
                    onClick={() => revokeOtherDevices()}
                    className="px-3 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-ink font-semibold flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    <span>Sign out other sessions</span>
                  </button>
                )}
              </div>

              <div className="flex items-center justify-between pt-2">
                <div>
                  <h4 className="text-xs font-bold text-rf-ink">Your active sessions</h4>
                  <p className="text-[11px] text-rf-muted">
                    {isSessionAdmin
                      ? 'Each browser or app login is separate and revocable.'
                      : 'Only the library owner can revoke sessions. You can sign out of this device.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => { setLoadingDevices(true); fetchDevices().finally(() => setLoadingDevices(false)); }}
                  className="p-1.5 rounded-lg bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink"
                  title="Refresh sessions"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingDevices ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <div className="space-y-2 max-h-[260px] overflow-y-auto pr-1">
                {!canSeeDeviceDetails ? (
                  <div className="p-3 bg-rf-page rounded-xl border border-rf-line space-y-1.5">
                    <div className="font-semibold text-rf-ink flex items-center gap-2">
                      <Smartphone className="w-3.5 h-3.5 text-rf-muted" />
                      {memberDeviceStatus.currentDevice}
                    </div>
                    <div className="text-[11px] text-rf-muted/80">
                      {memberDeviceStatus.others}
                    </div>
                    <p className="text-[11px] text-rf-muted/80 leading-relaxed pt-1">
                      Device details are visible to the library owner only.
                    </p>
                  </div>
                ) : activeSessions.length === 0 ? (
                  <div className="p-4 text-center bg-rf-page rounded-xl border border-rf-line text-rf-muted/80">
                    {loadingDevices ? 'Loading sessions…' : 'No active sessions found.'}
                  </div>
                ) : activeSessions.map((session) => {
                  const rowAction = getSessionRowAction(userRole, session.isCurrent);
                  return (
                    <div key={session.id} className="p-3 bg-rf-page rounded-xl border border-rf-line flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-semibold text-rf-ink truncate flex items-center gap-2">
                          {session.deviceType === 'android' ? 'Android App' : 'Web Browser'}
                          {session.isCurrent && <span className="text-[10px] bg-emerald-950/80 text-emerald-400 border border-emerald-800/40 px-1.5 py-0.2 rounded font-bold">This device</span>}
                        </div>
                        <div className="text-[11px] text-rf-muted/80 font-mono truncate">
                          {session.ip || 'unknown IP'} · {session.lastSeenAt ? new Date(session.lastSeenAt).toLocaleString() : 'now'}
                        </div>
                      </div>
                      {rowAction && (
                        <button
                          type="button"
                          onClick={() => (rowAction === 'sign-out' ? signOutThisDevice() : revokeDevice(session.id))}
                          className="px-2.5 py-1 rounded-lg bg-rf-accent/10 hover:bg-rf-accent/15 border border-rf-accent/40 text-rf-accent/80 text-[11px] font-semibold shrink-0"
                          title={rowAction === 'sign-out' ? 'Sign out of this device' : 'Revoke this session'}
                        >
                          {getSessionRowLabel(rowAction)}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {userRole === 'owner' && (
                <div className="rounded-xl border border-rf-line bg-rf-page p-3 text-[11px] text-rf-muted leading-relaxed">
                  As the owner, you can create invitations and manage accounts in <strong className="text-rf-ink">Admin &amp; Invites</strong>. The shared library uses your Google Drive connection; testers never receive or control it.
                </div>
              )}
            </div>
          )}

          {/* TAB: Devices */}
          {activeTab === 'devices' && isMultiUser && !user && (
            <div className="bg-rf-page border border-rf-line rounded-xl p-5 text-center space-y-3 text-xs">
              <div className="font-bold text-sm text-rf-ink">Sign in to view device sessions</div>
              <p className="text-rf-muted leading-relaxed">
                Device sessions are available once your browser is signed in.
              </p>
              <button
                type="button"
                onClick={() => {
                  handleClose();
                  handleGoogleLogin('');
                }}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink font-bold transition-colors cursor-pointer"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Sign in with Google</span>
              </button>
            </div>
          )}

          {activeTab === 'devices' && (!isMultiUser || user) && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h4 className="text-xs font-bold text-rf-ink flex items-center gap-1.5">
                    <Smartphone className="w-3.5 h-3.5 text-rf-accent" />
                    Connected Devices & Sessions
                  </h4>
                  <p className="text-[11px] text-rf-muted">
                    {isSessionAdmin
                      ? 'Each device receives its own independently revocable session.'
                      : 'Only the library owner can revoke sessions. You can sign out of this device.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setLoadingDevices(true);
                    fetchDevices().finally(() => setLoadingDevices(false));
                  }}
                  className="p-1.5 rounded-lg bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink transition-colors"
                  title="Refresh device sessions"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingDevices ? 'animate-spin' : ''}`} />
                </button>
              </div>

              {!canSeeDeviceDetails ? (
                <div className="p-4 bg-rf-page rounded-xl border border-rf-line space-y-2.5">
                  <div className="flex items-center gap-2 text-xs font-semibold text-rf-ink">
                    <Smartphone className="w-3.5 h-3.5 text-rf-muted" />
                    {memberDeviceStatus.currentDevice}
                  </div>
                  <div className="text-[11px] text-rf-muted/80">
                    {memberDeviceStatus.others}
                  </div>
                  <p className="text-[11px] text-rf-muted/80 leading-relaxed">
                    Device names, types, addresses, and activity times are visible to the library owner only.
                  </p>
                  <button
                    type="button"
                    onClick={signOutThisDevice}
                    className="px-2.5 py-1 rounded-lg bg-rf-accent/10 hover:bg-rf-accent/15 border border-rf-accent/40 text-rf-accent/80 text-[11px] font-semibold flex items-center gap-1"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>Sign out of this device</span>
                  </button>
                </div>
              ) : activeSessions.length === 0 ? (
                <div className="p-6 text-center bg-rf-page rounded-xl border border-rf-line text-rf-muted/80 text-xs">
                  {loadingDevices ? 'Loading active sessions...' : 'No other devices currently connected.'}
                </div>
              ) : (
                <div className="space-y-2 max-h-[360px] overflow-y-auto pr-1">
                  {activeSessions.map((session) => {
                    const rowAction = getSessionRowAction(userRole, session.isCurrent);
                    return (
                    <div
                      key={session.id}
                      className="p-3 bg-rf-page rounded-xl border border-rf-line flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold text-rf-ink truncate max-w-[200px]">
                            {session.deviceType === 'android' ? 'Android App' :
                              session.userAgent ? (
                                session.userAgent.includes('errorrTubeAndroid') ? 'Android App' :
                                session.userAgent.includes('Mobile') ? 'Mobile Browser' :
                                session.userAgent.includes('Windows') ? 'Windows PC' :
                                session.userAgent.includes('Mac') ? 'Mac' :
                                session.userAgent.includes('Linux') ? 'Linux' : 'Web Browser'
                              ) : 'Unknown Device'}
                          </span>
                          {session.isCurrent && (
                            <span className="text-[10px] bg-emerald-950/80 text-emerald-400 border border-emerald-800/40 px-1.5 py-0.2 rounded font-bold">
                              This Device
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-rf-muted/80 mt-0.5 flex items-center gap-2 font-mono">
                          <span>IP: {session.ip || 'Unknown'}</span>
                          <span>•</span>
                          <span>Active: {session.lastSeenAt ? new Date(session.lastSeenAt).toLocaleDateString() : 'Now'}</span>
                        </div>
                      </div>

                      {rowAction && (
                        <button
                          type="button"
                          onClick={() => (rowAction === 'sign-out' ? signOutThisDevice() : revokeDevice(session.id))}
                          className="px-2.5 py-1 rounded-lg bg-rf-accent/10 hover:bg-rf-accent/15 border border-rf-accent/40 text-rf-accent/80 text-xs font-semibold transition-colors shrink-0 flex items-center gap-1"
                          title={rowAction === 'sign-out' ? 'Sign out of this device' : 'Revoke device session'}
                        >
                          <Trash2 className="w-3 h-3 text-rf-accent" />
                          <span>{getSessionRowLabel(rowAction)}</span>
                        </button>
                      )}
                    </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* TAB: Admin & Invites */}
          {activeTab === 'admin' && (
            <div className="space-y-5 text-xs max-h-[460px] overflow-y-auto pr-1">
              {/* Generate Invite Section */}
              <div className="bg-rf-surface border border-rf-line rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-bold text-rf-ink flex items-center gap-1.5">
                    <Key className="w-3.5 h-3.5 text-rf-accent" />
                    <span>Create User Invite</span>
                  </div>
                  <span className="text-[10px] text-rf-muted bg-rf-surface px-2 py-0.5 rounded">
                    Invite-Only Mode
                  </span>
                </div>
                <p className="text-[11px] text-rf-muted leading-relaxed">
                  Create invitation links for testers. The tester opens the link, signs in with their own Google account, and gains access to the owner-managed shared library. Invitations are validated and consumed on the server.
                </p>

                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-1 text-[11px] text-rf-muted">
                    Max uses
                    <input
                      type="number"
                      min="1"
                      max="10000"
                      value={newInviteMaxUses}
                      onChange={(e) => setNewInviteMaxUses(Math.max(1, parseInt(e.target.value) || 1))}
                      className="bg-rf-page border border-rf-line rounded-lg px-2.5 py-1.5 text-rf-ink font-bold focus:outline-none focus:border-rf-accent"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[11px] text-rf-muted">
                    Expires in (hours)
                    <input
                      type="number"
                      min="1"
                      max="2160"
                      value={newInviteExpiryHours}
                      onChange={(e) => setNewInviteExpiryHours(Math.max(1, parseInt(e.target.value) || 168))}
                      className="bg-rf-page border border-rf-line rounded-lg px-2.5 py-1.5 text-rf-ink font-bold focus:outline-none focus:border-rf-accent"
                    />
                  </label>
                </div>

                <label className="flex flex-col gap-1 text-[11px] text-rf-muted">
                  Restrict to email (optional)
                  <input
                    type="email"
                    value={newInviteEmail}
                    onChange={(e) => setNewInviteEmail(e.target.value)}
                    placeholder="tester@gmail.com"
                    className="bg-rf-page border border-rf-line rounded-lg px-2.5 py-1.5 text-rf-ink placeholder-rf-muted/60 focus:outline-none focus:border-rf-accent"
                  />
                </label>

                <label className="flex flex-col gap-1 text-[11px] text-rf-muted">
                  Note (optional)
                  <input
                    type="text"
                    maxLength="200"
                    value={newInviteNote}
                    onChange={(e) => setNewInviteNote(e.target.value)}
                    placeholder="e.g. Family tester"
                    className="bg-rf-page border border-rf-line rounded-lg px-2.5 py-1.5 text-rf-ink placeholder-rf-muted/60 focus:outline-none focus:border-rf-accent"
                  />
                </label>

                <button
                  type="button"
                  onClick={async () => {
                    const inv = await createInvite({
                      maxUses: newInviteMaxUses,
                      expiresInHours: newInviteExpiryHours,
                      allowedEmail: newInviteEmail.trim() || undefined,
                      note: newInviteNote.trim() || undefined
                    });
                    if (inv?.code) {
                      const url = inv.shareUrl || `${window.location.origin}/?invite=${inv.code}`;
                      setCreatedInviteUrl(url);
                      setNewInviteEmail('');
                      setNewInviteNote('');
                    }
                  }}
                  className="w-full py-2 px-3 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink font-bold transition-colors flex items-center justify-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Create invitation</span>
                </button>

                {createdInviteUrl && (
                  <div className="p-2.5 bg-rf-page rounded-xl border border-rf-accent/40 flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-rf-accent/80 truncate">
                      {createdInviteUrl}
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText(createdInviteUrl, 'Invite link')}
                      className="px-2 py-1 rounded bg-rf-surface hover:bg-rf-raised text-rf-ink text-[11px] font-semibold shrink-0 flex items-center gap-1"
                    >
                      {copiedCode === 'Invite link' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedCode === 'Invite link' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                )}

                {/* Invites List */}
                <div className="space-y-1.5 pt-2 border-t border-rf-line">
                  <div className="font-semibold text-rf-muted text-[11px] flex items-center justify-between">
                    <span>Invitations ({invites.length})</span>
                    <button
                      type="button"
                      onClick={fetchInvites}
                      className="text-rf-muted/80 hover:text-rf-ink"
                      title="Refresh invites"
                    >
                      <RefreshCw className="w-3 h-3" />
                    </button>
                  </div>
                  {invites.length === 0 ? (
                    <div className="text-[11px] text-rf-muted/80 py-1">No invitations yet</div>
                  ) : (
                    invites.map((inv) => {
                      const meta = inviteStatusMeta(inv);
                      const expired = inv.status === 'expired' || inv.isExpired;
                      const used = inv.status === 'used' || inv.isExhausted;
                      const revoked = inv.status === 'revoked' || inv.revoked;
                      return (
                        <div key={inv.code} className="p-2.5 bg-rf-page rounded-lg border border-rf-line space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className={`text-[10px] px-1.5 py-0.2 rounded font-bold border ${meta.cls}`}>{meta.label}</span>
                              <span className="font-mono text-rf-muted truncate">…{String(inv.code).slice(-10)}</span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {!revoked && !expired && !used && (
                                <button
                                  type="button"
                                  onClick={() => copyInviteLink(inv)}
                                  className="text-rf-muted hover:text-rf-ink p-1"
                                  title="Copy invitation link"
                                >
                                  <Copy className="w-3 h-3" />
                                </button>
                              )}
                              {!revoked && (
                                <button
                                  type="button"
                                  onClick={() => revokeInvite(inv.code)}
                                  className="text-rf-accent hover:text-rf-accent p-1"
                                  title="Revoke invitation"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-rf-muted/80">
                            <span className="inline-flex items-center gap-1">
                              <Users className="w-3 h-3" /> {inv.usesCount ?? 0}/{inv.maxUses} uses
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" /> {inv.expiresAt ? new Date(inv.expiresAt).toLocaleString() : 'no expiry'}
                            </span>
                            {inv.allowedEmail && (
                              <span className="inline-flex items-center gap-1 truncate">
                                <Mail className="w-3 h-3" /> {inv.allowedEmail}
                              </span>
                            )}
                            {inv.note && <span className="truncate">“{inv.note}”</span>}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Registered Accounts Section */}
              <div className="bg-rf-surface border border-rf-line rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-bold text-rf-ink flex items-center gap-1.5">
                    <Users className="w-3.5 h-3.5 text-rf-accent" />
                    <span>Registered Accounts ({accounts.length})</span>
                  </div>
                  <button
                    type="button"
                    onClick={fetchAccounts}
                    className="p-1 rounded bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink transition-colors"
                    title="Refresh accounts"
                  >
                    <RefreshCw className={`w-3 h-3 ${loadingAdmin ? 'animate-spin' : ''}`} />
                  </button>
                </div>

                <div className="space-y-2">
                  {accounts.map((acc) => {
                    const isSelf = user?.email && acc.email.toLowerCase() === user.email.toLowerCase();
                    const isAccDisabled = acc.status === 'disabled';
                    return (
                      <div
                        key={acc.id}
                        className="p-3 bg-rf-page rounded-xl border border-rf-line space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-bold text-rf-ink truncate flex items-center gap-2">
                              <span>{acc.name || acc.email}</span>
                              <span className={`text-[10px] px-1.5 py-0.2 rounded font-bold uppercase ${
                                acc.role === 'owner'
                                  ? 'bg-rf-accent/10 text-rf-accent border border-rf-accent/40'
                                  : 'bg-rf-raised text-rf-muted'
                              }`}>
                                {acc.role}
                              </span>
                              <span className={`text-[10px] px-1.5 py-0.2 rounded font-bold uppercase ${
                                isAccDisabled
                                  ? 'bg-amber-950/80 text-amber-400 border border-amber-800/40'
                                  : 'bg-emerald-950/80 text-emerald-400 border border-emerald-800/40'
                              }`}>
                                {acc.status}
                              </span>
                            </div>
                            <div className="text-[11px] text-rf-muted/80 font-mono truncate">
                              {acc.email} • {acc.sessionCount || 0} active device(s)
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 pt-1 border-t border-rf-line">
                          {!isSelf && (
                            <button
                              type="button"
                              onClick={() => setAccountStatus(acc.id, isAccDisabled ? 'active' : 'disabled')}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition-colors ${
                                isAccDisabled
                                  ? 'bg-emerald-950/40 hover:bg-emerald-950/80 text-emerald-300 border-emerald-900/40'
                                  : 'bg-amber-950/40 hover:bg-amber-950/80 text-amber-300 border-amber-900/40'
                              }`}
                            >
                              {isAccDisabled ? 'Activate Account' : 'Disable Account'}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => revokeAccountSessions(acc.id)}
                            className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-rf-surface hover:bg-rf-raised text-rf-muted border border-rf-line transition-colors"
                          >
                            Revoke All Sessions
                          </button>
                          <button
                            type="button"
                            onClick={() => toggleAccountSessions(acc.id)}
                            className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-rf-surface hover:bg-rf-raised text-rf-muted border border-rf-line transition-colors"
                            aria-expanded={Boolean(openAccountSessions[acc.id])}
                            disabled={loadingAccountSessions === acc.id}
                          >
                            {loadingAccountSessions === acc.id
                              ? 'Loading…'
                              : openAccountSessions[acc.id] ? 'Hide devices' : 'View devices'}
                          </button>
                        </div>

                        {/* Administrator-only device detail for this managed account. */}
                        {openAccountSessions[acc.id] && (
                          <div className="space-y-1.5">
                            {openAccountSessions[acc.id].length === 0 ? (
                              <div className="text-[11px] text-rf-muted/80 px-1">No active sessions.</div>
                            ) : openAccountSessions[acc.id].map((session) => (
                              <div
                                key={session.id}
                                className="p-2 rounded-lg bg-rf-page border border-rf-line text-[11px] text-rf-muted space-y-0.5"
                              >
                                <div className="font-semibold text-rf-ink truncate" title={session.deviceName}>
                                  {session.deviceName || 'Unknown device'}
                                  {session.isCurrent && (
                                    <span className="ml-2 text-[10px] bg-emerald-950/80 text-emerald-400 border border-emerald-800/40 px-1.5 py-0.2 rounded font-bold uppercase">
                                      this device
                                    </span>
                                  )}
                                </div>
                                <div className="font-mono truncate">
                                  type: {session.deviceType || 'unknown'} · IP: {session.ip || 'unknown'}
                                </div>
                                <div className="font-mono truncate">
                                  signed in: {session.createdAt ? new Date(session.createdAt).toLocaleString() : 'unknown'}
                                  {' · '}last seen: {session.lastSeenAt ? new Date(session.lastSeenAt).toLocaleString() : 'unknown'}
                                </div>
                                <div className="font-mono truncate">
                                  expires: {session.expiresAt ? new Date(session.expiresAt).toLocaleString() : 'never'}
                                  {' · '}device id: {session.deviceId || 'unknown'}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
 )}

 {/* TAB: Catalog (owner only) */}
 {activeTab === 'catalog' && (!isMultiUser || userRole === 'owner') && (
 <CatalogAdminPanel />
 )}
 </div>

 {/* Footer */}
        <div className="p-4 bg-rf-page border-t border-rf-line flex justify-end">
          <button
            onClick={() => setIsSettingsModalOpen(false)}
            className="px-5 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-ink text-xs font-semibold transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

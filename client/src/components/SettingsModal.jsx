import React, { useState, useEffect } from 'react';
import axios from 'axios';
import { getServerUrl } from '../utils/helpers';
import { useDrive } from '../context/DriveContext';
import {
  X,
  Settings,
  Check,
  Info,
  Folder,
  ShieldCheck
} from 'lucide-react';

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
    handleGoogleLogin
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

  useEffect(() => {
    if (!isSettingsModalOpen) return;
    axios.get(`${getServerUrl()}/api/session`)
      .then((res) => setServerOAuthReady(Boolean(res.data?.canRefreshOAuth)))
      .catch(() => setServerOAuthReady(false));
  }, [isSettingsModalOpen]);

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

  if (!isSettingsModalOpen) return null;

  const handleClose = () => {
    if (window.location.hash === '#settings') {
      window.history.back();
    } else {
      setIsSettingsModalOpen(false);
    }
  };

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

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      className="fixed inset-0 z-50 bg-[#080808]/90 flex items-center justify-center p-4"
    >
      <div className="bg-[#121212] border border-[#222222] rounded-2xl max-w-lg w-full overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="p-4 border-b border-[#1f1f1f] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-[#1e0f0f] text-[#dc2626] border border-[#3d1616]">
              <Settings className="w-5 h-5" />
            </div>
            <div>
              <h3 id="settings-modal-title" className="text-base font-black text-white">errorrTube Configuration</h3>
              <p className="text-xs text-neutral-400">Folder ID, Google Drive Auth & LAN Network</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            aria-label="Close settings"
            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-[#1a1a1a] transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Selection */}
        <div className="flex border-b border-[#1f1f1f] bg-[#0c0c0c] px-5 pt-3 gap-3 text-xs font-bold overflow-x-auto">
          <button
            onClick={() => setActiveTab('folder')}
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'folder'
                ? 'border-[#dc2626] text-[#dc2626]'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Target Folder
          </button>
          <button
            onClick={() => setActiveTab('oauth')}
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'oauth'
                ? 'border-[#dc2626] text-[#dc2626]'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Google Sign-In (OAuth)
          </button>
          <button
            onClick={() => setActiveTab('apikey')}
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'apikey'
                ? 'border-[#dc2626] text-[#dc2626]'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Public Folder (API Key)
          </button>
          <button
            onClick={() => setActiveTab('playback')}
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'playback'
                ? 'border-[#dc2626] text-[#dc2626]'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Playback & Autoplay
          </button>
          <button
            onClick={() => setActiveTab('network')}
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'network'
                ? 'border-[#dc2626] text-[#dc2626]'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Local Server Info
          </button>
          <button
            onClick={() => setActiveTab('security')}
            className={`pb-3 border-b-2 transition-all whitespace-nowrap ${
              activeTab === 'security'
                ? 'border-[#dc2626] text-[#dc2626]'
                : 'border-transparent text-neutral-400 hover:text-white'
            }`}
          >
            Security & Admin
          </button>
        </div>

        {/* Body */}
        <div className="p-6">
          {savedSuccess && (
            <div className="mb-4 p-3 bg-[#1e0f0f] border border-[#3d1616] rounded-xl text-red-200 text-xs flex items-center gap-2">
              <Check className="w-4 h-4 text-[#dc2626]" />
              <span>Settings saved! Reloading video library...</span>
            </div>
          )}

          {/* TAB: Target Folder */}
          {activeTab === 'folder' && (
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-neutral-300 mb-1.5 flex items-center gap-1.5">
                  <Folder className="w-3.5 h-3.5 text-[#dc2626]" />
                  Google Drive Target Folder ID:
                </label>
                <input
                  type="text"
                  value={inputFolderId}
                  onChange={(e) => setInputFolderId(e.target.value)}
                  placeholder="1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z"
                  className="w-full bg-[#0a0a0a] text-xs rounded-xl px-3.5 py-2.5 border border-[#222222] text-[#dc2626] font-mono focus:outline-none focus:border-[#dc2626]"
                />
                <p className="text-[11px] text-neutral-400 mt-1.5">
                  Your folder link is pre-loaded: <span className="font-mono text-neutral-300">1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z</span>
                </p>
              </div>

              <div className="bg-[#141414] border border-[#222222] rounded-xl p-4 text-xs text-neutral-300 space-y-2">
                <div className="font-bold text-white">How to stream this folder:</div>
                <div className="space-y-1.5 text-neutral-400 text-[11px]">
                  <div>
                    • <strong>Shared folder ("Anyone with link can view"):</strong> Enter a free Google API Key in the <em>Public Folder (API Key)</em> tab. Zero login required!
                  </div>
                  <div>
                    • <strong>Private folder:</strong> Use <em>Google Sign-In (OAuth)</em>.
                  </div>
                </div>
              </div>

              <button
                onClick={handleSaveAll}
                className="w-full py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors"
              >
                Save Folder Setting
              </button>
            </div>
          )}

          {/* TAB: Google OAuth */}
          {activeTab === 'oauth' && (
            <div className="space-y-4">
              <div className={`p-3 border rounded-xl text-xs flex flex-col gap-2 ${serverOAuthReady ? 'bg-[#111c13] border-[#1d3b23] text-emerald-300' : 'bg-[#17140c] border-[#3d3217] text-amber-300'}`}>
                <div className="flex items-center gap-2">
                  <ShieldCheck className={`w-4 h-4 flex-shrink-0 ${serverOAuthReady ? 'text-emerald-400' : 'text-amber-400'}`} />
                  <span className="font-bold">{serverOAuthReady ? 'Automatic renewal is ready' : 'Set up automatic renewal'}</span>
                </div>
                <p className="text-[11px] leading-relaxed">
                  {serverOAuthReady
                    ? 'Connect below. The server will store the offline refresh token and renew Google access in the background.'
                    : 'Google access tokens expire after about one hour. Enter your OAuth Client ID and Client Secret below, save, then connect to give the server an offline refresh token.'}
                </p>
                <button
                  type="button"
                  onClick={handleGoogleLogin}
                  disabled={!serverOAuthReady}
                  className="mt-1 inline-flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-emerald-600 enabled:hover:bg-emerald-500 disabled:bg-neutral-800 disabled:text-neutral-500 text-white font-bold text-xs transition-colors shadow-md text-center"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  {serverOAuthReady ? 'Connect with automatic renewal' : 'Save credentials below to enable'}
                </button>
              </div>

              <div className="p-3 rounded-xl bg-[#17140c] border border-[#3d3217] text-[11px] text-amber-200 leading-relaxed">
                <strong>Google OAuth origin and redirect rules:</strong> For browser Google Identity Services, register the exact local site under <em>Authorized JavaScript origins</em>. For server sign-in, register <code>http://localhost:5000/api/auth/google/callback</code> under <em>Authorized redirect URIs</em>. Google validates both exactly. A changing Cloudflare Quick Tunnel hostname cannot be reliably pre-registered; sign in on the host PC and pair remote browsers. For direct remote OAuth, use a stable named tunnel and register its exact HTTPS origin and callback URI. The server will not bypass Google validation.
              </div>

              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-bold text-neutral-300 mb-1.5">
                    Google OAuth Client ID:
                  </label>
                  <input
                    type="text"
                    placeholder="1055156763404-iqfilae93iilp80uo35kepc68dnrrta9.apps.googleusercontent.com"
                    value={inputClientId}
                    onChange={(e) => setInputClientId(e.target.value)}
                    className="w-full bg-[#0a0a0a] text-xs rounded-xl px-3.5 py-2.5 border border-[#222222] text-neutral-200 font-mono focus:outline-none focus:border-[#dc2626]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-neutral-300 mb-1.5">
                    Or Paste OAuth Access Token Directly:
                  </label>
                  <textarea
                    rows={2}
                    placeholder="ya29.a0AfH6S..."
                    value={inputToken}
                    onChange={(e) => setInputToken(e.target.value)}
                    className="w-full bg-[#0a0a0a] text-xs rounded-xl p-2.5 border border-[#222222] text-neutral-200 font-mono focus:outline-none focus:border-[#dc2626]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-neutral-300 mb-1.5">
                    Optional: Google OAuth Refresh Token (Headless 24/7):
                  </label>
                  <input
                    type="password"
                    placeholder="1//04..."
                    value={inputRefreshToken}
                    onChange={(e) => setInputRefreshToken(e.target.value)}
                    className="w-full bg-[#0a0a0a] text-xs rounded-xl px-3.5 py-2.5 border border-[#222222] text-neutral-200 font-mono focus:outline-none focus:border-[#dc2626]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-neutral-300 mb-1.5">
                    Google OAuth Client Secret (required for automatic renewal):
                  </label>
                  <input
                    type="password"
                    placeholder="GOCSPX-..."
                    value={inputClientSecret}
                    onChange={(e) => setInputClientSecret(e.target.value)}
                    className="w-full bg-[#0a0a0a] text-xs rounded-xl px-3.5 py-2.5 border border-[#222222] text-neutral-200 font-mono focus:outline-none focus:border-[#dc2626]"
                  />
                </div>
                <button
                  onClick={handleSaveAll}
                  className="px-4 py-2 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors"
                >
                  Save OAuth Settings
                </button>
              </div>

              <div className="bg-[#141414] border border-[#222222] rounded-xl p-4 text-xs text-neutral-300 space-y-2">
                <div className="font-bold text-white flex items-center gap-1.5">
                  <Info className="w-4 h-4 text-[#dc2626]" />
                  <span>Test User Note:</span>
                </div>
                <p className="text-neutral-400 text-[11px]">
                  Ensure your Gmail address is added under <strong>Test Users</strong> in Google Cloud Console.
                </p>
              </div>
            </div>
          )}

          {/* TAB: API Key */}
          {activeTab === 'apikey' && (
            <div className="space-y-4">
              <p className="text-xs text-neutral-300 leading-relaxed">
                If your folder is set to <em>"Anyone with the link can view"</em> on Google Drive, enter an API Key to stream without logging in!
              </p>

              <div>
                <label className="block text-xs font-bold text-neutral-300 mb-1.5">
                  Google API Key:
                </label>
                <input
                  type="text"
                  placeholder="AIzaSyB..."
                  value={inputApiKey}
                  onChange={(e) => setInputApiKey(e.target.value)}
                  className="w-full bg-[#0a0a0a] text-xs rounded-xl px-3.5 py-2.5 border border-[#222222] text-neutral-200 font-mono focus:outline-none focus:border-[#dc2626]"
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
                      className="px-2.5 py-1 bg-red-950/60 border border-red-800/60 text-red-300 hover:text-white rounded-lg text-[11px] font-semibold whitespace-nowrap"
                    >
                      Clear OAuth
                    </button>
                  )}
                </div>
              )}

              <button
                onClick={handleSaveAll}
                className="w-full py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors"
              >
                Save API Key
              </button>
            </div>
          )}

          {/* TAB: Playback & Autoplay */}
          {activeTab === 'playback' && (
            <div className="space-y-4">
              <div className="bg-[#141414] border border-[#222222] rounded-2xl p-4 flex items-center justify-between">
                <div>
                  <div className="text-sm font-bold text-white flex items-center gap-2">
                    <span>Autoplay Next Video</span>
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                        autoPlayNext
                          ? 'bg-red-950/80 text-[#dc2626] border border-[#521717]'
                          : 'bg-[#222] text-neutral-400 border border-[#333]'
                      }`}
                    >
                      {autoPlayNext ? 'ON' : 'OFF'}
                    </span>
                  </div>
                  <p className="text-xs text-neutral-400 mt-1">
                    When a video ends, automatically play the next video in the folder playlist seamlessly without any popup message.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={toggleAutoPlayNext}
                  className={`w-11 h-6 flex items-center rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ml-4 ${
                    autoPlayNext ? 'bg-[#dc2626]' : 'bg-[#333]'
                  }`}
                  title={`Toggle Autoplay: currently ${autoPlayNext ? 'ON' : 'OFF'}`}
                >
                  <div
                    className={`bg-white w-5 h-5 rounded-full transition-transform duration-200 shadow-md ${
                      autoPlayNext ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              <div className="bg-[#101010] border border-[#1f1f1f] rounded-xl p-3.5 text-xs text-neutral-400 space-y-1.5">
                <div className="text-neutral-300 font-semibold">Video Player Autoplay Features:</div>
                <div>• In the video player: tap the <strong>Autoplay</strong> toggle in the bottom control bar or top header (Shift + A).</div>
                <div>• Skip immediately to next video: click next button or press <kbd className="px-1.5 py-0.5 bg-[#222] border border-[#333] rounded text-neutral-200 font-mono text-[11px]">N</kbd>.</div>
              </div>
            </div>
          )}

          {/* TAB: Local Network */}
          {activeTab === 'network' && (
            <div className="space-y-3 text-xs">
              <div className="bg-[#0a0a0a] p-4 rounded-xl border border-[#222222] space-y-2.5">
                <div className="flex items-center justify-between text-neutral-300">
                  <span className="text-neutral-400">Local Wi-Fi IP:</span>
                  <span className="font-mono text-[#dc2626] font-bold">{networkInfo?.ip || 'Detecting...'}</span>
                </div>
                <div className="flex items-center justify-between text-neutral-300">
                  <span className="text-neutral-400">Streaming Server Port:</span>
                  <span className="font-mono text-neutral-200">5000</span>
                </div>
                <div className="flex items-center justify-between text-neutral-300">
                  <span className="text-neutral-400">Client Web App Port:</span>
                  <span className="font-mono text-neutral-200">{networkInfo?.clientPort || 5000}</span>
                </div>
                <div className="flex items-center justify-between text-neutral-300">
                  <span className="text-neutral-400">Target Folder ID:</span>
                  <span className="font-mono text-[#dc2626]">{targetFolderId}</span>
                </div>
              </div>
            </div>
          )}

          {/* TAB: Security & Admin */}
          {activeTab === 'security' && (
            <div className="space-y-4 text-xs">
              <div className="bg-[#121212] border border-[#222] rounded-xl p-3.5 space-y-2">
                <div className="text-white font-bold flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4 text-[#dc2626]" />
                  <span>Deployment Mode: Private Single-User Self-Hosted</span>
                </div>
                <p className="text-neutral-400 text-[11px] leading-relaxed">
                  errorrTube is designed for private home use via LAN or Tailscale VPN. Google Drive tokens and credentials stay securely stored on your local server filesystem and are never exposed in public URLs.
                </p>
              </div>

              <div>
                <label className="block text-xs font-bold text-neutral-300 mb-1.5">
                  Server Admin Token (Optional):
                </label>
                <input
                  type="password"
                  placeholder="Set if ADMIN_TOKEN is active in server/.env"
                  value={inputAdminToken}
                  onChange={(e) => setInputAdminToken(e.target.value)}
                  className="w-full bg-[#0a0a0a] text-xs rounded-xl px-3.5 py-2.5 border border-[#222222] text-neutral-200 font-mono focus:outline-none focus:border-[#dc2626]"
                />
                <p className="text-[11px] text-neutral-400 mt-1">
                  Required only if you configured <code className="text-neutral-300">ADMIN_TOKEN</code> on your server to restrict settings modifications and session revocation.
                </p>
              </div>

              <button
                onClick={handleSaveAll}
                className="w-full py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors"
              >
                Save Security Settings
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-[#0a0a0a] border-t border-[#1f1f1f] flex justify-end">
          <button
            onClick={() => setIsSettingsModalOpen(false)}
            className="px-5 py-2 rounded-xl bg-[#1c1c1c] hover:bg-[#262626] text-neutral-200 text-xs font-semibold transition-colors"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

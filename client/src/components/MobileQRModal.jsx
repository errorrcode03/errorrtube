import React, { useState, useEffect, useCallback, useRef } from 'react';
import axios from 'axios';
import { useDrive } from '../context/DriveContext';
import { getServerUrl } from '../utils/helpers';
import { getPairingCodePreview } from '../utils/pairingState';
import { useTvTrap } from '../tv/TvProvider';
import {
  X,
  Smartphone,
  Copy,
  Check,
  Wifi,
  ShieldCheck,
  RefreshCw,
  Send,
  Globe,
  Monitor,
  Download
} from 'lucide-react';

function hostAdminHeaders(adminToken) {
  return adminToken ? { 'x-admin-token': adminToken } : {};
}

export default function MobileQRModal() {
  const { isMobileQRModalOpen, setIsMobileQRModalOpen, networkInfo, token, apiKey, showToast, fetchNetworkInfo, adminToken } = useDrive();
  const [copied, setCopied] = useState(false);
  const [copiedLocalhost, setCopiedLocalhost] = useState(false);
  const [copiedRemote, setCopiedRemote] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSendingTelegram, setIsSendingTelegram] = useState(false);
  const dialogRef = useRef(null);
  const [pairingLink, setPairingLink] = useState(null);
  const [targetNetwork, setTargetNetwork] = useState('lan');
  const [linkError, setLinkError] = useState('');
  const [deviceAccess, setDeviceAccess] = useState(null);
  const [isManaging, setIsManaging] = useState(false);
  const [revokingId, setRevokingId] = useState('');
  const refreshDeviceAccess = useCallback(async () => {
    setIsManaging(true);
    try {
      const res = await axios.get(`${getServerUrl()}/api/pair/manage`, { headers: hostAdminHeaders(adminToken) });
      setDeviceAccess(res.data);
    } catch {
      setDeviceAccess(null);
    } finally {
      setIsManaging(false);
    }
  }, [adminToken]);

  const createPairingLink = useCallback(async (network = 'lan') => {
    setIsRefreshing(true);
    setLinkError('');
    try {
      const res = await axios.post(`${getServerUrl()}/api/pair/generate`, { network }, { headers: hostAdminHeaders(adminToken) });
      setPairingLink(res.data);
      setCopied(false);
      setTargetNetwork(network);
      await refreshDeviceAccess();
      return res.data;
    } catch (err) {
      setPairingLink(null);
      setLinkError(err.response?.data?.error || 'Could not create a pairing link. Open the app on the host PC and try again.');
      return null;
    } finally {
      setIsRefreshing(false);
    }
  }, [adminToken, refreshDeviceAccess]);

  // Refresh network and pairing code when modal opens
  useEffect(() => {
    if (!isMobileQRModalOpen) return;
    window.history.pushState({ modal: 'qr' }, '', '#qr');

    let cancelled = false;
    Promise.resolve(fetchNetworkInfo?.()).then((info) => {
      if (cancelled) return;
      void createPairingLink(info?.cloudflareUrl ? 'remote' : 'lan');
      void refreshDeviceAccess();
    });

    const onPop = () => {
      setIsMobileQRModalOpen(false);
    };

    window.addEventListener('popstate', onPop);
    return () => {
      cancelled = true;
      window.removeEventListener('popstate', onPop);
      if (window.location.hash === '#qr') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    };
  }, [isMobileQRModalOpen, setIsMobileQRModalOpen, fetchNetworkInfo, createPairingLink, refreshDeviceAccess]);

  const handleClose = () => {
    if (window.location.hash === '#qr') {
      window.history.back();
    } else {
      setIsMobileQRModalOpen(false);
    }
  };

  // Trap remote focus in the QR dialog; Back/Escape returns to the opener.
  useTvTrap(dialogRef, Boolean(isMobileQRModalOpen), handleClose);

  if (!isMobileQRModalOpen) return null;

  const localhostUrl = `http://localhost:${networkInfo?.clientPort || networkInfo?.serverPort || 5000}`;
  const pairingUrl = pairingLink?.clientUrl || '';
  const currentTunnelUrl = pairingLink?.network === 'remote' && pairingUrl
    ? new URL(pairingUrl).origin
    : networkInfo?.cloudflareUrl;

  const copyToClipboard = () => {
    if (!pairingUrl) return;
    navigator.clipboard.writeText(pairingUrl).then(() => {
      setCopied(true);
      if (showToast) showToast('Pairing link copied to clipboard!', 'success');
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const revokePendingLinks = async () => {
    try {
      const res = await axios.post(`${getServerUrl()}/api/pair/revoke-pending`, {}, { headers: hostAdminHeaders(adminToken) });
      setPairingLink(null);
      await refreshDeviceAccess();
      if (showToast) showToast(`${res.data.revoked} unused pairing link(s) revoked.`, 'success');
    } catch (err) {
      if (showToast) showToast(err.response?.data?.error || 'Could not revoke pending links.', 'error');
    }
  };

  const revokeDevice = async (deviceId) => {
    if (!deviceId) return;
    setRevokingId(deviceId);
    try {
      await axios.post(`${getServerUrl()}/api/pair/revoke-device`, { deviceId }, { headers: hostAdminHeaders(adminToken) });
      await refreshDeviceAccess();
      if (showToast) showToast('Device access revoked.', 'success');
    } catch (err) {
      if (showToast) showToast(err.response?.data?.error || 'Could not revoke device access.', 'error');
    } finally {
      setRevokingId('');
    }
  };

  const handleSendToTelegram = async () => {
    if (isSendingTelegram) return;
    setIsSendingTelegram(true);
    try {
      const targetUrl = currentTunnelUrl || pairingUrl;
      const res = await axios.post(`${getServerUrl()}/api/telegram/send-link`, {
        url: targetUrl
      }, { headers: hostAdminHeaders(adminToken) });
      if (res.data?.registered && res.data?.delivered) {
        const result = res.data.delivery;
        if (showToast) showToast(`Link registered and delivered to ${result.succeeded} approved Telegram recipient(s).`, 'success');
      } else if (res.data?.registered) {
        if (showToast) showToast('Tunnel registered, but no approved Telegram recipient received the link.', 'error');
      } else if (showToast) {
        showToast('Could not register or deliver the tunnel link.', 'error');
      }
    } catch (err) {
      if (showToast) showToast(err.response?.data?.message || err.response?.data?.error || 'Failed to send to Telegram', 'error');
    } finally {
      setIsSendingTelegram(false);
    }
  };

  const hasSession = Boolean(token || apiKey || networkInfo?.hasSession);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-modal-title"
      ref={dialogRef}
      data-tv-scope="qr-dialog"
      className="tv-safe-overlay fixed inset-0 z-50 bg-[#080808]/90 flex items-center justify-center p-4"
    >
      <div className="bg-[#121212] border border-[#222222] rounded-2xl max-w-md w-full max-h-[92vh] overflow-y-auto shadow-2xl">
        {/* Modal Header */}
        <div className="p-4 border-b border-[#1f1f1f] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-[#1e0f0f] text-[#dc2626] border border-[#3d1616]">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h3 id="qr-modal-title" className="text-base font-black text-white">Stream on Mobile</h3>
              <p className="text-xs text-neutral-400">Android & iOS Secure QR Pairing</p>
            </div>
          </div>
          <button
            onClick={handleClose}
            aria-label="Close mobile QR modal"
            className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-[#1a1a1a] transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 flex flex-col items-center text-center">
          {hasSession ? (
            <div className="w-full p-2.5 bg-[#122315] border border-[#1b3d22] rounded-xl text-emerald-300 text-xs flex items-center justify-center gap-2 mb-4">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
              <span>Host PC is ready. Scan to stream immediately on your phone!</span>
            </div>
          ) : (
            <div className="w-full p-2.5 bg-[#251515] border border-[#3d1b1b] rounded-xl text-amber-300 text-xs flex items-center justify-center gap-2 mb-4">
              <span className="w-2 h-2 rounded-full bg-amber-500" />
              <span>Click "Connect Drive" on this PC first so your phone has a session to stream.</span>
            </div>
          )}

          {/* 1. Host PC Localhost Link */}
          <div className="w-full bg-[#16161c] border border-[#262633] rounded-xl p-3 text-left mb-3">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-bold text-neutral-200 flex items-center gap-1.5">
                <Monitor className="w-3.5 h-3.5 text-neutral-400" />
                1. Localhost Link (Host PC)
              </span>
              <span className="text-[10px] text-neutral-400 bg-neutral-900 border border-neutral-700 px-1.5 py-0.5 rounded font-mono">
                Host PC only
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 bg-[#0c0c0e] border border-[#1f1f28] rounded-lg px-2.5 py-1.5 text-xs font-mono">
              <span className="text-neutral-300 truncate" title={localhostUrl}>{localhostUrl}</span>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(localhostUrl);
                  setCopiedLocalhost(true);
                  if (showToast) showToast('Localhost link copied!', 'success');
                  setTimeout(() => setCopiedLocalhost(false), 2000);
                }}
                className="flex items-center gap-1 px-2 py-0.5 rounded bg-[#222] hover:bg-[#333] text-neutral-200 text-[10px] font-bold transition-colors shrink-0"
              >
                {copiedLocalhost ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                <span>{copiedLocalhost ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
            <p className="text-[10px] text-neutral-400 mt-1">Open only on this PC. On phones or other devices, localhost points to the device itself.</p>
          </div>

          {/* 2. Remote Link (Cloudflare Quick Tunnel) */}
          <div className="w-full bg-[#16161c] border border-[#262633] rounded-xl p-3 text-left mb-4">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[11px] font-bold text-neutral-200 flex items-center gap-1.5">
                <Globe className="w-3.5 h-3.5 text-sky-400" />
                2. Remote Link (Cloudflare Quick Tunnel)
              </span>
              {currentTunnelUrl ? (
                <span className="text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/30 px-1.5 py-0.5 rounded-full uppercase tracking-wider flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                  Online
                </span>
              ) : (
                <span className="text-[10px] text-neutral-400 bg-neutral-900 border border-neutral-700 px-1.5 py-0.5 rounded font-mono">
                  Offline
                </span>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 bg-[#0c0c0e] border border-[#1f1f28] rounded-lg px-2.5 py-1.5 text-xs font-mono">
              <span className={`truncate ${currentTunnelUrl ? 'text-sky-300' : 'text-neutral-500'}`} title={currentTunnelUrl || undefined}>
                {currentTunnelUrl || 'Tunnel offline (run start-cloudflare.bat)'}
              </span>
              {currentTunnelUrl && (
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(currentTunnelUrl);
                    setCopiedRemote(true);
                    if (showToast) showToast('Remote link copied!', 'success');
                    setTimeout(() => setCopiedRemote(false), 2000);
                  }}
                  className="flex items-center gap-1 px-2 py-0.5 rounded bg-sky-950 hover:bg-sky-900 border border-sky-800 text-sky-200 text-[10px] font-bold transition-colors shrink-0"
                >
                  {copiedRemote ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedRemote ? 'Copied' : 'Copy'}</span>
                </button>
              )}
            </div>
            <p className="text-[10px] text-neutral-400 mt-1">Shows the active tunnel URL. Updates automatically on tunnel restart without a custom domain.</p>
          </div>

          {/* 3. Device Pairing Link & QR Code */}
          <div className="w-full text-left mb-2">
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-bold text-neutral-200 flex items-center gap-1.5">
                <Smartphone className="w-3.5 h-3.5 text-red-500" />
                3. Device Pairing Link & QR Code
              </span>
              <span className="text-[10px] text-red-400 bg-red-950/60 border border-red-900/40 px-1.5 py-0.5 rounded font-bold">
                Single-Use Token
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2 w-full mb-3">
            <button
              type="button"
              onClick={() => void createPairingLink('lan')}
              disabled={isRefreshing}
              className={`py-2 px-3 rounded-xl border text-xs font-bold transition-colors disabled:opacity-50 ${targetNetwork === 'lan' ? 'bg-[#321313] border-[#6b2222] text-white' : 'bg-[#111116] border-[#292936] text-neutral-300'}`}
            >
              Home Wi-Fi link
            </button>
            <button
              type="button"
              onClick={() => void createPairingLink('remote')}
              disabled={isRefreshing || !networkInfo?.cloudflareUrl}
              title={networkInfo?.cloudflareUrl ? 'Create a link for the current registered tunnel' : 'Start the tunnel first'}
              className={`py-2 px-3 rounded-xl border text-xs font-bold transition-colors disabled:opacity-40 ${targetNetwork === 'remote' ? 'bg-[#142333] border-[#1d3d5e] text-sky-200' : 'bg-[#111116] border-[#292936] text-neutral-300'}`}
            >
              Current remote tunnel
            </button>
          </div>

          <div className="bg-white p-3 rounded-2xl mb-3 relative group">
            {pairingLink?.qrCodeDataUrl ? (
              <img
                src={pairingLink.qrCodeDataUrl}
                alt="Scan to pair mobile device"
                className="w-56 h-56 rounded-lg object-contain"
              />
            ) : (
              <div className="w-56 h-56 flex flex-col items-center justify-center text-neutral-400 text-xs">
                <Wifi className="w-8 h-8 animate-pulse text-[#dc2626] mb-2" />
                <span>Generating Secure QR Code...</span>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void createPairingLink(targetNetwork)}
            disabled={isRefreshing}
            className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors disabled:opacity-50 mb-3"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {isRefreshing ? 'Creating separate device link…' : 'Create another device link'}
          </button>
          {linkError && <p role="alert" className="w-full text-left text-xs text-amber-300 mb-3">{linkError}</p>}

          <p className="text-xs text-neutral-300 font-medium mb-1">
            Scan with Android app or open in your mobile browser to pair with the host library.
          </p>
          <div className="w-full flex items-center justify-center gap-1.5 text-[11px] text-neutral-400 mb-3">
            <span>Need the Android app?</span>
            <a
              href="/api/download-apk"
              download="errorrTube.apk"
              className="text-red-400 hover:text-red-300 underline font-medium inline-flex items-center gap-1"
            >
              <Download className="w-3 h-3" />
              <span>Download APK</span>
            </a>
          </div>

          <div className="w-full flex items-center bg-[#0a0a0a] border border-[#222222] rounded-xl px-3 py-2 text-xs mb-3 justify-between" title={pairingUrl || undefined}>
            <span className="min-w-0 mr-2 text-left">
              <span className="block truncate font-mono text-[#dc2626]">{pairingUrl ? new URL(pairingUrl).origin : 'Create a link from the host app'}</span>
              {pairingLink && <span className="block mt-1 font-mono text-neutral-400">{getPairingCodePreview(pairingLink)} · {pairingLink.network}</span>}
            </span>
            <button
              type="button"
              onClick={copyToClipboard}
              disabled={!pairingUrl}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#dc2626] hover:bg-[#b91c1c] text-white transition-colors flex-shrink-0 font-bold disabled:opacity-50"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-white" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? 'Copied' : 'Copy'}</span>
            </button>
          </div>

          <div className="w-full p-3 bg-[#211a10] border border-amber-800/40 rounded-xl text-left text-[11px] text-amber-100/90 mb-4 space-y-1.5">
            <p><strong>Link:</strong> usable until this server stops or restarts. The server must stay running while it is claimed.</p>
            <p><strong>Device session:</strong> permanent once paired and separate from the link. It belongs to the browser profile and hostname that claimed it.</p>
            <p><strong>Keep it private:</strong> anyone who gets an unused link could claim it first. Creating another link does not invalidate earlier links.</p>
          </div>

          {/* Send to Telegram Action */}
          <button
            onClick={handleSendToTelegram}
            disabled={isSendingTelegram}
            className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-[#229ED9] hover:bg-[#1d8bc0] text-white text-xs font-bold transition-all shadow-md hover:shadow-cyan-900/30 mb-4 disabled:opacity-50 cursor-pointer"
          >
            <Send className={`w-3.5 h-3.5 ${isSendingTelegram ? 'animate-bounce' : ''}`} />
            <span>{isSendingTelegram ? 'Sending to Telegram...' : '📲 Send Link to My Telegram'}</span>
          </button>

          <div className="w-full bg-[#161616] border border-[#242424] rounded-xl p-4 text-left space-y-2.5 text-xs text-neutral-300 mb-4">
            <div className="flex items-start gap-2.5">
              <span className="w-5 h-5 rounded-full bg-[#200f0f] text-[#dc2626] font-bold flex items-center justify-center text-[10px] flex-shrink-0 mt-0.5 border border-[#3b1212]">
                1
              </span>
              <span>For Home Wi-Fi, connect the phone and PC to a network that can reach the PC. Open the LAN link above; <strong>localhost means the phone itself</strong>.</span>
            </div>
            <div className="flex items-start gap-2.5">
              <span className="w-5 h-5 rounded-full bg-[#200f0f] text-[#dc2626] font-bold flex items-center justify-center text-[10px] flex-shrink-0 mt-0.5 border border-[#3b1212]">
                2
              </span>
              <span>For remote use, the tunnel must be running. Open the current registered tunnel link. A stopped Quick Tunnel or changed random hostname makes old remote URLs unreachable.</span>
            </div>
            <div className="flex items-start gap-2.5">
              <span className="w-5 h-5 rounded-full bg-[#200f0f] text-[#dc2626] font-bold flex items-center justify-center text-[10px] flex-shrink-0 mt-0.5 border border-[#3b1212]">
                3
              </span>
              <span>Claim in the same browser profile and at the same LAN or remote hostname you will use for playback. Another browser, incognito profile, or hostname needs its own link.</span>
            </div>
            <div className="flex items-start gap-2.5">
              <span className="w-5 h-5 rounded-full bg-[#200f0f] text-[#dc2626] font-bold flex items-center justify-center text-[10px] flex-shrink-0 mt-0.5 border border-[#3b1212]">
                4
              </span>
              <span>If you claimed it in the wrong browser, request a new link here or ask an approved Telegram user to send a fresh <strong>/link</strong>. A named tunnel or domain keeps the remote address stable.</span>
            </div>
          </div>

          <div className="w-full bg-[#111116] border border-[#292936] rounded-xl p-4 text-left">
            <div className="flex items-center justify-between gap-3 mb-2">
              <div>
                <h4 className="text-xs font-bold text-white">Paired devices and pending links</h4>
                <p className="text-[10px] text-neutral-400">Revoke access here. Pending links are listed without showing their codes.</p>
              </div>
              <button onClick={() => void refreshDeviceAccess()} disabled={isManaging} className="text-[10px] text-sky-300 disabled:opacity-50">
                {isManaging ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            {deviceAccess ? (
              <>
                <div className="flex items-center justify-between text-[11px] text-neutral-300 border-t border-[#292936] py-2">
                  <span>{deviceAccess.pendingCount} unused link(s) · {deviceAccess.devices?.length || 0} paired device(s)</span>
                  <button onClick={revokePendingLinks} disabled={!deviceAccess.pendingCount} className="text-red-300 disabled:opacity-40">Revoke links</button>
                </div>
                {deviceAccess.devices?.map((device) => (
                  <div key={device.id} className="flex items-center justify-between gap-3 border-t border-[#292936] py-2 text-[10px]">
                    <span className="min-w-0 text-neutral-300 truncate" title={device.deviceName}>{device.deviceName} · {device.expiresAt ? `expires ${new Date(device.expiresAt).toLocaleDateString()}` : 'permanent session'}</span>
                    <button onClick={() => void revokeDevice(device.id)} disabled={revokingId === device.id} className="text-red-300 disabled:opacity-40 shrink-0">
                      {revokingId === device.id ? 'Revoking…' : 'Revoke'}
                    </button>
                  </div>
                ))}
              </>
            ) : (
              <p className="text-[10px] text-neutral-400 border-t border-[#292936] pt-2">Open this panel on the host PC or provide its admin token to manage access.</p>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="p-4 bg-[#0e0e0e] border-t border-[#1f1f1f] flex items-center justify-between text-xs text-neutral-400">
          <div className="flex items-center gap-1.5 text-neutral-400">
            <ShieldCheck className="w-4 h-4 text-[#dc2626]" />
            <span>One-use private link • Permanent device session</span>
          </div>
          <button
            onClick={handleClose}
            className="px-4 py-1.5 rounded-lg bg-[#1c1c1c] hover:bg-[#262626] border border-[#2a2a2a] text-neutral-200 transition-colors font-medium"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

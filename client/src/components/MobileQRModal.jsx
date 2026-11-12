import React, { useState, useEffect, useCallback } from 'react';
import axios from 'axios';
import { useDrive } from '../context/DriveContext';
import { getServerUrl } from '../utils/helpers';
import { getPairingCodePreview } from '../utils/pairingState';
import {
  X,
  Smartphone,
  Copy,
  Check,
  Wifi,
  ShieldCheck,
  RefreshCw,
  Send,
  Globe
} from 'lucide-react';

function hostAdminHeaders(adminToken) {
  return adminToken ? { 'x-admin-token': adminToken } : {};
}

export default function MobileQRModal() {
  const { isMobileQRModalOpen, setIsMobileQRModalOpen, networkInfo, token, apiKey, showToast, fetchNetworkInfo, adminToken } = useDrive();
  const [copied, setCopied] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isSendingTelegram, setIsSendingTelegram] = useState(false);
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

  if (!isMobileQRModalOpen) return null;

  const handleClose = () => {
    if (window.location.hash === '#qr') {
      window.history.back();
    } else {
      setIsMobileQRModalOpen(false);
    }
  };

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
      className="fixed inset-0 z-50 bg-[#080808]/90 flex items-center justify-center p-4"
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

          <div className="grid grid-cols-2 gap-2 w-full mb-3">
            <button
              onClick={() => void createPairingLink('lan')}
              disabled={isRefreshing}
              className={`py-2 px-3 rounded-xl border text-xs font-bold transition-colors disabled:opacity-50 ${targetNetwork === 'lan' ? 'bg-[#321313] border-[#6b2222] text-white' : 'bg-[#111116] border-[#292936] text-neutral-300'}`}
            >
              Home Wi-Fi link
            </button>
            <button
              onClick={() => void createPairingLink('remote')}
              disabled={isRefreshing || !networkInfo?.cloudflareUrl}
              title={networkInfo?.cloudflareUrl ? 'Create a link for the current registered tunnel' : 'Start the tunnel first'}
              className={`py-2 px-3 rounded-xl border text-xs font-bold transition-colors disabled:opacity-40 ${targetNetwork === 'remote' ? 'bg-[#142333] border-[#1d3d5e] text-sky-200' : 'bg-[#111116] border-[#292936] text-neutral-300'}`}
            >
              Current remote tunnel
            </button>
          </div>

          <button
            onClick={() => void createPairingLink(targetNetwork)}
            disabled={isRefreshing}
            className="w-full flex items-center justify-center gap-2 py-2 px-3 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors disabled:opacity-50 mb-3"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            {isRefreshing ? 'Creating separate device link…' : 'Create another device link'}
          </button>
          {linkError && <p role="alert" className="w-full text-left text-xs text-amber-300 mb-3">{linkError}</p>}

          <p className="text-xs text-neutral-300 font-medium mb-3">
            Scan or open this link in the exact browser profile you plan to use for playback.
          </p>

          {currentTunnelUrl && (
            <div className="w-full p-2.5 bg-[#142333] border border-[#1d3d5e] rounded-xl text-sky-300 text-xs flex items-center justify-between gap-2 mb-3 shadow-inner">
              <div className="flex items-center gap-1.5 truncate text-left">
                <Globe className="w-4 h-4 text-sky-400 flex-shrink-0 animate-pulse" />
                <div className="truncate">
                  <span className="font-semibold block text-[11px] text-sky-200">Cloudflare Remote Active</span>
                  <span className="text-[10px] text-sky-400 truncate block">{currentTunnelUrl}</span>
                </div>
              </div>
              <span className="text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/30 px-2 py-0.5 rounded-full uppercase tracking-wider flex-shrink-0">
                Remote
              </span>
            </div>
          )}

          <div className="w-full flex items-center bg-[#0a0a0a] border border-[#222222] rounded-xl px-3 py-2 text-xs mb-3 justify-between" title={pairingUrl || undefined}>
            <span className="min-w-0 mr-2 text-left">
              <span className="block truncate font-mono text-[#dc2626]">{pairingUrl ? new URL(pairingUrl).origin : 'Create a link from the host app'}</span>
              {pairingLink && <span className="block mt-1 font-mono text-neutral-400">{getPairingCodePreview(pairingLink)} · {pairingLink.network}</span>}
            </span>
            <button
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
            <p><strong>Device session:</strong> lasts 7 days after pairing and is separate from the link. It belongs to the browser profile and hostname that claimed it.</p>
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
                    <span className="min-w-0 text-neutral-300 truncate" title={device.deviceName}>{device.deviceName} · expires {new Date(device.expiresAt).toLocaleDateString()}</span>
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
            <span>One-use private link • 7-day device session</span>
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

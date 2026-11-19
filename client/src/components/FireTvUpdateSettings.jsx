import React, { useState, useEffect, useRef } from 'react';
import { RefreshCw, Download, CheckCircle, AlertTriangle, ShieldCheck, FileDown, ExternalLink } from 'lucide-react';
import { useTv } from '../tv/TvProvider';
import { isInsideFireTvApp } from '../utils/fireTvDetection';
import { getServerUrl } from '../utils/helpers';

const getFireTvHost = () => {
  if (typeof window === 'undefined') return null;
  return window.ErrorrTubeFireTVHost || window.ErrorrTubeTvRemote || null;
};

export default function FireTvUpdateSettings() {
  const { isTv } = useTv();
  const [installedVersion, setInstalledVersion] = useState({
    versionCode: 5,
    versionName: '1.3.1-firetv',
    applicationId: 'com.errorrtube.firetv'
  });
  const [updateStatus, setUpdateStatus] = useState({
    state: 'idle', // 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'ready_to_install' | 'needs_permission' | 'installing' | 'up_to_date' | 'error'
    info: null,
    progress: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    message: ''
  });

  const isNativeApp = typeof window !== 'undefined' && isInsideFireTvApp(window);

  useEffect(() => {
    // Read installed version from native bridge if available
    const host = getFireTvHost();
    if (host?.getInstalledVersion) {
      try {
        const raw = host.getInstalledVersion();
        const parsed = JSON.parse(raw);
        if (parsed && parsed.versionCode) {
          setInstalledVersion(parsed);
        }
      } catch {}
    }
  }, []);

  useEffect(() => {
    const handleStatusEvent = (e) => {
      const detail = e.detail;
      if (!detail) return;
      const state = detail.state;
      if (state === 'available') {
        setUpdateStatus({
          state: 'available',
          info: {
            versionCode: detail.versionCode,
            versionName: detail.versionName,
            downloadUrl: detail.downloadUrl,
            required: Boolean(detail.required),
            sha256: detail.sha256,
            releaseNotes: detail.releaseNotes,
            size: detail.size
          },
          progress: 0,
          downloadedBytes: 0,
          totalBytes: detail.size || 0,
          message: ''
        });
      } else if (state === 'up_to_date') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'up_to_date',
          message: 'Your Fire TV app is up to date!'
        }));
      } else if (state === 'downloading') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'downloading',
          progress: Number(detail.progress) || 0,
          downloadedBytes: Number(detail.bytesRead ?? detail.downloaded) || 0,
          totalBytes: Number(detail.totalBytes ?? detail.total) || prev.totalBytes
        }));
      } else if (state === 'verifying') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'verifying',
          message: 'Verifying package checksum and APK signature...'
        }));
      } else if (state === 'ready_to_install') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'ready_to_install',
          message: 'Update verified and ready to install.'
        }));
      } else if (state === 'needs_permission' || state === 'permission_required') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'needs_permission',
          message: 'Android requires enabling "Install Unknown Apps" for ErrorrTube Fire TV in Settings -> My Fire TV -> Developer Options.'
        }));
      } else if (state === 'cancelled') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'idle',
          progress: 0,
          downloadedBytes: 0,
          message: 'Update download cancelled.'
        }));
      } else if (state === 'installing') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'installing',
          message: 'Starting Android package installer...'
        }));
      } else if (state === 'error') {
        setUpdateStatus(prev => ({
          ...prev,
          state: 'error',
          message: detail.message || 'An error occurred during update check or download.'
        }));
      }
    };

    window.addEventListener('errorrtube:tv-update-status', handleStatusEvent);
    return () => {
      window.removeEventListener('errorrtube:tv-update-status', handleStatusEvent);
    };
  }, []);

  const handleCheckUpdate = async (force = true) => {
    setUpdateStatus(prev => ({ ...prev, state: 'checking', message: 'Checking server for latest Fire TV update...' }));

    // Try native bridge first
    const host = getFireTvHost();
    if (host?.checkForUpdate) {
      try {
        host.checkForUpdate(force);
        return;
      } catch {}
    }

    // Web fallback query
    try {
      const res = await fetch(`${getServerUrl()}/api/firetv-apk/update`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && Number.isFinite(data.versionCode) && data.versionCode > installedVersion.versionCode) {
        setUpdateStatus({
          state: 'available',
          info: {
            versionCode: data.versionCode,
            versionName: data.versionName,
            downloadUrl: data.downloadUrl ? (data.downloadUrl.startsWith('http') ? data.downloadUrl : `${getServerUrl()}${data.downloadUrl}`) : `${getServerUrl()}/download/firetv.apk`,
            required: Boolean(data.required),
            sha256: data.sha256,
            releaseNotes: data.releaseNotes,
            size: data.size
          },
          progress: 0,
          downloadedBytes: 0,
          totalBytes: data.size || 0,
          message: ''
        });
      } else {
        setUpdateStatus({
          state: 'up_to_date',
          info: null,
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          message: 'You have the latest version installed.'
        });
      }
    } catch (err) {
      setUpdateStatus({
        state: 'error',
        info: null,
        progress: 0,
        downloadedBytes: 0,
        totalBytes: 0,
        message: 'Could not reach update server. Check network connectivity.'
      });
    }
  };

  const handleStartDownload = () => {
    const host = getFireTvHost();
    if (host?.startUpdateDownload) {
      setUpdateStatus(prev => ({ ...prev, state: 'downloading', progress: 0 }));
      host.startUpdateDownload();
    } else {
      // Fallback: trigger standard browser download
      window.location.href = updateStatus.info?.downloadUrl || `${getServerUrl()}/download/firetv.apk`;
    }
  };

  const handleCancelDownload = () => {
    const host = getFireTvHost();
    if (host?.cancelUpdateDownload) {
      host.cancelUpdateDownload();
    }
    setUpdateStatus(prev => ({ ...prev, state: 'idle', progress: 0 }));
  };

  const handleInstall = () => {
    const host = getFireTvHost();
    if (host?.installUpdate) {
      host.installUpdate();
    }
  };

  const formatMb = (bytes) => {
    if (!bytes || bytes <= 0) return '0 MB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  };

  return (
    <section
      aria-label="Fire TV App Updates"
      className="mt-5 rounded-xl border border-[#242434] bg-[#0d0d12] p-4 text-xs text-neutral-200"
      data-tv-scope="firetv-update-settings"
    >
      <div className="flex items-center justify-between pb-3 border-b border-[#20202e] mb-3">
        <div className="flex items-center gap-2">
          <Download className="w-4 h-4 text-[#dc2626]" />
          <h4 className="font-bold text-white text-xs uppercase tracking-wider">
            Fire TV App Updates
          </h4>
        </div>
        <span className="text-[11px] font-mono text-neutral-400">
          Installed: v{installedVersion.versionName} (Build {installedVersion.versionCode})
        </span>
      </div>

      <p className="text-[11px] text-neutral-400 leading-snug mb-3">
        Check for newer builds and install APK updates directly from inside the app with package verification.
      </p>

      {/* State: Idle / Up to date */}
      {updateStatus.state === 'idle' && (
        <div className="flex items-center justify-between gap-3 bg-[#13131c] p-3 rounded-lg border border-[#222230]">
          <span className="text-neutral-300 text-[11px]">Check for newer version on server:</span>
          <button
            type="button"
            onClick={() => handleCheckUpdate(true)}
            className="px-3.5 py-1.5 rounded-lg bg-[#dc2626] hover:bg-[#b91c1c] text-white font-semibold text-xs transition-colors cursor-pointer flex items-center gap-1.5 shadow-sm shadow-red-950/40"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Check for Update</span>
          </button>
        </div>
      )}

      {/* State: Checking */}
      {updateStatus.state === 'checking' && (
        <div className="flex items-center gap-2.5 p-3 rounded-lg bg-[#13131c] border border-[#222230] text-neutral-300 text-[11px]">
          <RefreshCw className="w-4 h-4 text-[#dc2626] animate-spin shrink-0" />
          <span>{updateStatus.message}</span>
        </div>
      )}

      {/* State: Up to date */}
      {updateStatus.state === 'up_to_date' && (
        <div className="flex items-center justify-between gap-3 bg-[#13131c] p-3 rounded-lg border border-[#222230]">
          <div className="flex items-center gap-2 text-emerald-400 text-[11px]">
            <CheckCircle className="w-4 h-4 shrink-0" />
            <span>{updateStatus.message}</span>
          </div>
          <button
            type="button"
            onClick={() => handleCheckUpdate(true)}
            className="px-3 py-1 rounded-lg bg-[#1f1f2b] hover:bg-[#28283a] text-neutral-300 text-[11px] font-medium transition-colors cursor-pointer"
          >
            Check Again
          </button>
        </div>
      )}

      {/* State: Available */}
      {updateStatus.state === 'available' && updateStatus.info && (
        <div className="bg-[#151522] border border-[#303048] rounded-xl p-3.5 space-y-2.5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="font-bold text-white text-xs">New Update Available!</span>
              <span className="text-[10px] font-mono bg-red-950/80 text-[#dc2626] border border-[#521717] px-2 py-0.5 rounded font-bold">
                v{updateStatus.info.versionName} (Build {updateStatus.info.versionCode})
              </span>
            </div>
            {updateStatus.info.required && (
              <span className="text-[10px] font-bold bg-amber-950/80 text-amber-400 border border-amber-800 px-2 py-0.5 rounded">
                Required Update
              </span>
            )}
          </div>

          {updateStatus.info.releaseNotes && (
            <p className="text-[11px] text-neutral-300 bg-black/40 p-2.5 rounded-lg border border-white/5 whitespace-pre-wrap">
              {updateStatus.info.releaseNotes}
            </p>
          )}

          <div className="flex items-center justify-between text-[11px] text-neutral-400">
            <span>Size: {formatMb(updateStatus.info.size)}</span>
            {updateStatus.info.sha256 && (
              <span className="font-mono text-[10px] text-neutral-500">
                SHA-256: {updateStatus.info.sha256.slice(0, 12)}...
              </span>
            )}
          </div>

          <div className="flex items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={handleStartDownload}
              className="flex-1 py-2 rounded-lg bg-[#dc2626] hover:bg-[#b91c1c] text-white font-bold text-xs transition-colors cursor-pointer flex items-center justify-center gap-2 shadow-lg shadow-red-950/50"
            >
              <Download className="w-4 h-4" />
              <span>Download & Install</span>
            </button>
            <a
              href={`${getServerUrl()}/download/firetv.apk`}
              download="errorrtube-firetv.apk"
              className="px-3 py-2 rounded-lg bg-[#20202e] hover:bg-[#2b2b3e] text-neutral-300 text-xs font-medium transition-colors flex items-center gap-1.5"
            >
              <FileDown className="w-3.5 h-3.5" />
              <span>Manual APK</span>
            </a>
          </div>
        </div>
      )}

      {/* State: Downloading */}
      {updateStatus.state === 'downloading' && (
        <div className="bg-[#151522] border border-[#303048] rounded-xl p-3.5 space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold text-neutral-200">
            <span>Downloading Update...</span>
            <span className="font-mono text-[#dc2626]">{updateStatus.progress}%</span>
          </div>
          <div className="w-full h-2 bg-[#222234] rounded-full overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-red-600 to-rose-500 transition-all duration-200"
              style={{ width: `${Math.max(2, Math.min(100, updateStatus.progress))}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px] text-neutral-400">
            <span>{formatMb(updateStatus.downloadedBytes)} / {formatMb(updateStatus.totalBytes)}</span>
            <button
              type="button"
              onClick={handleCancelDownload}
              className="text-neutral-400 hover:text-white underline text-[11px] cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* State: Verifying */}
      {updateStatus.state === 'verifying' && (
        <div className="flex items-center gap-2.5 p-3 rounded-lg bg-[#13131c] border border-[#222230] text-neutral-300 text-[11px]">
          <ShieldCheck className="w-4 h-4 text-emerald-400 animate-pulse shrink-0" />
          <span>{updateStatus.message}</span>
        </div>
      )}

      {/* State: Ready to Install */}
      {updateStatus.state === 'ready_to_install' && (
        <div className="bg-[#151522] border border-emerald-900/60 rounded-xl p-3.5 space-y-2.5">
          <div className="flex items-center gap-2 text-emerald-400 font-semibold text-xs">
            <CheckCircle className="w-4 h-4" />
            <span>Update Verified and Ready</span>
          </div>
          <p className="text-[11px] text-neutral-300">
            The package checksum and signature were verified successfully. Press Install to launch the package installer.
          </p>
          <button
            type="button"
            onClick={handleInstall}
            className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs transition-colors cursor-pointer flex items-center justify-center gap-2 shadow-lg shadow-emerald-950/40"
          >
            <span>Launch Package Installer</span>
          </button>
        </div>
      )}

      {/* State: Needs Permission */}
      {updateStatus.state === 'needs_permission' && (
        <div className="bg-[#211616] border border-amber-900/60 rounded-xl p-3.5 space-y-2">
          <div className="flex items-center gap-2 text-amber-400 font-semibold text-xs">
            <AlertTriangle className="w-4 h-4" />
            <span>Permission Required</span>
          </div>
          <p className="text-[11px] text-neutral-300 leading-snug">
            {updateStatus.message}
          </p>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleInstall}
              className="flex-1 py-1.5 rounded-lg bg-[#dc2626] hover:bg-[#b91c1c] text-white font-semibold text-xs cursor-pointer"
            >
              Resume Install
            </button>
            <a
              href={`${getServerUrl()}/download/firetv.apk`}
              download="errorrtube-firetv.apk"
              className="px-3 py-1.5 rounded-lg bg-[#2a2a3a] text-neutral-300 text-xs"
            >
              Manual Download
            </a>
          </div>
        </div>
      )}

      {/* State: Error */}
      {updateStatus.state === 'error' && (
        <div className="bg-[#1d1212] border border-red-900/50 rounded-xl p-3 space-y-2">
          <div className="flex items-center gap-2 text-rose-400 font-semibold text-xs">
            <AlertTriangle className="w-4 h-4" />
            <span>Update Error</span>
          </div>
          <p className="text-[11px] text-neutral-300">{updateStatus.message}</p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => handleCheckUpdate(true)}
              className="px-3 py-1.5 rounded-lg bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-semibold cursor-pointer"
            >
              Retry
            </button>
            <a
              href={`${getServerUrl()}/download/firetv.apk`}
              download="errorrtube-firetv.apk"
              className="px-3 py-1.5 rounded-lg bg-[#20202e] hover:bg-[#2b2b3e] text-neutral-300 text-xs font-medium flex items-center gap-1.5"
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>Manual APK Download</span>
            </a>
          </div>
        </div>
      )}
    </section>
  );
}

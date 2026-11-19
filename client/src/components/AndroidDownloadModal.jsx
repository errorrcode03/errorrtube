import React, { useState, useEffect, useCallback, useRef } from 'react';
import { X, Download, Zap, Globe, Headphones, Check, Sparkles, Smartphone } from 'lucide-react';
import logoImg from '../assets/logo.png';
import { safeStorage } from '../utils/storage';
import { useDrive } from '../context/DriveContext';
import { isAndroidUserAgent, isInsideNativeApp, shouldShowAndroidDownloadPopup } from '../utils/androidDetection';
import { isFireTvUserAgent } from '../utils/fireTvDetection';
import { useTvTrap } from '../tv/TvProvider';
import { getServerUrl } from '../utils/helpers';

export { isAndroidUserAgent, isInsideNativeApp, shouldShowAndroidDownloadPopup };

const DISMISSED_SESSION_KEY = 'errorrtube_apk_dismissed_session';
const DISMISSED_PERMANENT_KEY = 'errorrtube_apk_dismissed_permanent_v2';

export default function AndroidDownloadModal() {
  const { showToast } = useDrive();
  const [isOpen, setIsOpen] = useState(false);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [hasDownloaded, setHasDownloaded] = useState(false);
  const dialogRef = useRef(null);

  const dismissModal = useCallback(() => {
    try {
      sessionStorage.setItem(DISMISSED_SESSION_KEY, 'true');
      if (dontShowAgain) {
        safeStorage.setItem(DISMISSED_PERMANENT_KEY, 'true');
      }
    } catch {
      // Ignore storage errors
    }
    setIsOpen(false);
  }, [dontShowAgain]);

  useTvTrap(dialogRef, isOpen, dismissModal);

  useEffect(() => {
    // Listen for manual trigger from other components
    const handleManualOpen = () => {
      setIsOpen(true);
    };
    window.addEventListener('open-android-download-modal', handleManualOpen);
    window.openAndroidDownloadModal = () => setIsOpen(true);

    // Automatic detection for Android devices visiting via web browser (excluding Fire TV)
    const isAndroid = isAndroidUserAgent();
    const isNative = isInsideNativeApp();
    const isFireTv = isFireTvUserAgent();

    if (isAndroid && !isNative && !isFireTv) {
      const dismissedSession = sessionStorage.getItem(DISMISSED_SESSION_KEY);
      const dismissedPermanent = safeStorage.getItem(DISMISSED_PERMANENT_KEY);

      if (!dismissedSession && !dismissedPermanent) {
        // Small delay so page renders smoothly first
        const timer = setTimeout(() => {
          setIsOpen(true);
        }, 600);
        return () => {
          clearTimeout(timer);
          window.removeEventListener('open-android-download-modal', handleManualOpen);
          delete window.openAndroidDownloadModal;
        };
      }
    }

    return () => {
      window.removeEventListener('open-android-download-modal', handleManualOpen);
      delete window.openAndroidDownloadModal;
    };
  }, []);

  const handleDismiss = () => {
    try {
      sessionStorage.setItem(DISMISSED_SESSION_KEY, 'true');
      if (dontShowAgain) {
        safeStorage.setItem(DISMISSED_PERMANENT_KEY, 'true');
      }
    } catch {
      // Ignore storage errors
    }
    setIsOpen(false);
  };

  const handleDownloadClick = () => {
    setHasDownloaded(true);
    if (showToast) {
      showToast('Downloading updated errorrTube APK...', 'success');
    }
    try {
      sessionStorage.setItem(DISMISSED_SESSION_KEY, 'true');
      if (dontShowAgain) {
        safeStorage.setItem(DISMISSED_PERMANENT_KEY, 'true');
      }
    } catch {
      // Ignore storage errors
    }
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="apk-modal-title"
      ref={dialogRef}
      data-tv-scope="android-download-dialog"
      className="tv-safe-overlay fixed inset-0 z-50 bg-black/85 backdrop-blur-sm flex items-center justify-center p-4 transition-all"
    >
      {/* Click outside to dismiss */}
      <div
        className="fixed inset-0"
        aria-hidden="true"
        onClick={handleDismiss}
      />

      {/* Modal Dialog Card */}
      <div className="relative z-10 w-full max-w-sm sm:max-w-md bg-[#0e0e12] border border-[#2a2a35] rounded-3xl p-6 sm:p-7 shadow-2xl text-center overflow-hidden">
        {/* Subtle Ambient Red Glow */}
        <div
          aria-hidden="true"
          className="absolute -top-12 left-1/2 -translate-x-1/2 w-48 h-28 bg-red-600/25 rounded-full blur-2xl pointer-events-none"
        />

        {/* Close Button */}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Close download popup"
          className="absolute top-4 right-4 p-2 rounded-xl text-neutral-400 hover:text-white hover:bg-white/5 transition-colors cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Top Graphic Icon */}
        <div className="relative mx-auto mb-3.5 w-16 h-16 rounded-2xl overflow-hidden border border-red-900/40 flex items-center justify-center shadow-lg shadow-red-950/40">
          <img src={logoImg} alt="errorrTube" className="w-full h-full object-cover" />
          <span className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-red-600 text-white flex items-center justify-center shadow-md">
            <Download className="w-3.5 h-3.5 stroke-[2.5]" />
          </span>
        </div>

        {/* Update Badge */}
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-950/70 border border-red-800/50 text-[11px] font-semibold text-red-300 mb-2 shadow-inner">
          <Sparkles className="w-3.5 h-3.5 text-red-400" />
          <span>New Update Available • v1.1</span>
        </div>

        {/* Title & Description */}
        <h3 id="apk-modal-title" className="text-xl font-bold text-white tracking-tight">
          Download Updated errorrTube for Android
        </h3>
        <p className="text-xs sm:text-sm text-neutral-400 mt-2 leading-relaxed">
          Stream directly from <strong className="text-neutral-200">https://errorrtube.in</strong> from anywhere on mobile data or Wi-Fi without needing LAN or browser pairing.
        </p>

        {/* Feature Highlights */}
        <div className="mt-4 mb-5 space-y-2 text-left bg-[#14141a] border border-[#22222d] rounded-2xl p-3.5">
          <div className="flex items-center gap-2.5 text-xs text-neutral-300">
            <div className="w-6 h-6 rounded-lg bg-red-950/60 border border-red-900/40 flex items-center justify-center text-red-400 shrink-0">
              <Globe className="w-3.5 h-3.5" />
            </div>
            <span>Connect anywhere without LAN via errorrtube.in</span>
          </div>
          <div className="flex items-center gap-2.5 text-xs text-neutral-300">
            <div className="w-6 h-6 rounded-lg bg-red-950/60 border border-red-900/40 flex items-center justify-center text-red-400 shrink-0">
              <Zap className="w-3.5 h-3.5" />
            </div>
            <span>Hardware-accelerated 4K/1080p playback & multi-audio</span>
          </div>
          <div className="flex items-center gap-2.5 text-xs text-neutral-300">
            <div className="w-6 h-6 rounded-lg bg-red-950/60 border border-red-900/40 flex items-center justify-center text-red-400 shrink-0">
              <Smartphone className="w-3.5 h-3.5" />
            </div>
            <span>Direct Google sign-in with your personal history & progress</span>
          </div>
          <div className="flex items-center gap-2.5 text-xs text-neutral-300">
            <div className="w-6 h-6 rounded-lg bg-red-950/60 border border-red-900/40 flex items-center justify-center text-red-400 shrink-0">
              <Headphones className="w-3.5 h-3.5" />
            </div>
            <span>Background audio & lockscreen media controls</span>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="space-y-2.5">
          <a
            href={`${getServerUrl()}/api/download-apk`}
            download="errorrTube.apk"
            onClick={handleDownloadClick}
            className="w-full py-3.5 px-5 rounded-2xl bg-gradient-to-r from-red-600 to-red-700 hover:from-red-500 hover:to-red-600 text-white font-bold text-sm flex items-center justify-center gap-2.5 shadow-lg shadow-red-950/60 hover:scale-[1.01] active:scale-[0.99] transition-all cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>{hasDownloaded ? 'Download Again (Updated APK • 4.5 MB)' : 'Download Updated APK (v1.1 • 4.5 MB)'}</span>
          </a>

          <button
            type="button"
            onClick={handleDismiss}
            className="w-full py-2.5 px-4 rounded-xl bg-transparent hover:bg-white/5 text-neutral-400 hover:text-neutral-200 text-xs font-medium transition-colors cursor-pointer"
          >
            Continue in Browser
          </button>
        </div>

        {/* Don't show again checkbox */}
        <div className="mt-4 flex items-center justify-center gap-2 text-neutral-500 text-[11px]">
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(e) => setDontShowAgain(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-[#333] bg-[#1a1a20] accent-red-600 cursor-pointer"
            />
            <span>Don't show this popup again</span>
          </label>
        </div>

        {hasDownloaded && (
          <div className="mt-3 py-2 px-3 bg-emerald-950/40 border border-emerald-900/40 rounded-xl text-[11px] text-emerald-400 flex items-center justify-center gap-1.5 animate-in fade-in">
            <Check className="w-3.5 h-3.5" />
            <span>Updated APK downloaded! Tap the notification to install or update the app.</span>
          </div>
        )}
      </div>
    </div>
  );
}

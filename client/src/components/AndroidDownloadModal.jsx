import React, { useState, useEffect, useCallback, useRef } from 'react';
import { X, Download, Zap, Globe, Headphones, Check, Sparkles, Smartphone } from 'lucide-react';
import logoImg from '../assets/logo.png';
import { safeStorage } from '../utils/storage';
import { useDrive } from '../context/DriveContext';
import { isAndroidUserAgent, isInsideNativeApp, shouldShowAndroidDownloadPopup } from '../utils/androidDetection';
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
      data-nosnippet
      data-tv-scope="android-download-dialog"
      className="fixed inset-0 z-50 bg-rf-page/85 backdrop-blur-sm flex items-center justify-center p-4 transition-all"
    >
      {/* Click outside to dismiss */}
      <div
        className="fixed inset-0"
        aria-hidden="true"
        onClick={handleDismiss}
      />

      {/* Modal Dialog Card */}
      <div className="relative z-10 w-full max-w-sm sm:max-w-md bg-rf-surface border border-rf-line rounded-3xl p-6 sm:p-7 shadow-2xl text-center overflow-hidden">
        {/* Subtle Ambient Red Glow */}
        <div
          aria-hidden="true"
          className="absolute -top-12 left-1/2 -translate-x-1/2 w-48 h-28 bg-rf-accent/25 rounded-full blur-2xl pointer-events-none"
        />

        {/* Close Button */}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Close download popup"
          className="absolute top-4 right-4 p-2 rounded-xl text-rf-muted hover:text-rf-ink hover:bg-rf-ink/5 transition-colors cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Top Graphic Icon */}
        <div className="relative mx-auto mb-3.5 w-16 h-16 rounded-2xl overflow-hidden border border-rf-accent/40 flex items-center justify-center shadow-lg shadow-rf-accent/20">
          <img src={logoImg} alt="errorrTube" className="w-full h-full object-cover" />
          <span className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-rf-accent text-rf-ink flex items-center justify-center shadow-md">
            <Download className="w-3.5 h-3.5 stroke-[2.5]" />
          </span>
        </div>

        {/* Update Badge */}
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rf-accent/10 border border-rf-accent/40 text-[11px] font-semibold text-rf-accent/80 mb-2 shadow-inner">
          <Sparkles className="w-3.5 h-3.5 text-rf-accent" />
          <span>New Update Available • v1.1</span>
        </div>

        {/* Title & Description */}
        <h3 id="apk-modal-title" className="text-xl font-bold text-rf-ink tracking-tight">
          errorrTube for Android
        </h3>
        <p className="text-xs sm:text-sm text-rf-muted mt-2 leading-relaxed">
          Install the native Android app for mobile streaming.
        </p>

        {/* Feature Highlights */}
        <div className="mt-4 mb-5 space-y-2 text-left bg-rf-surface border border-rf-line rounded-2xl p-3.5">
          <div className="flex items-center gap-2.5 text-xs text-rf-muted">
            <div className="w-6 h-6 rounded-lg bg-rf-accent/10 border border-rf-accent/40 flex items-center justify-center text-rf-accent shrink-0">
              <Globe className="w-3.5 h-3.5" />
            </div>
            <span>Watch directly on errorrtube.in</span>
          </div>
          <div className="flex items-center gap-2.5 text-xs text-rf-muted">
            <div className="w-6 h-6 rounded-lg bg-rf-accent/10 border border-rf-accent/40 flex items-center justify-center text-rf-accent shrink-0">
              <Zap className="w-3.5 h-3.5" />
            </div>
            <span>Hardware-accelerated 4K/1080p playback & multi-audio</span>
          </div>
          <div className="flex items-center gap-2.5 text-xs text-rf-muted">
            <div className="w-6 h-6 rounded-lg bg-rf-accent/10 border border-rf-accent/40 flex items-center justify-center text-rf-accent shrink-0">
              <Smartphone className="w-3.5 h-3.5" />
            </div>
            <span>Direct Google sign-in with your personal history & progress</span>
          </div>
          <div className="flex items-center gap-2.5 text-xs text-rf-muted">
            <div className="w-6 h-6 rounded-lg bg-rf-accent/10 border border-rf-accent/40 flex items-center justify-center text-rf-accent shrink-0">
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
            className="w-full py-3.5 px-5 rounded-2xl bg-gradient-to-r from-rf-accent to-rf-accent/70 hover:from-rf-accent hover:to-rf-accent/80 text-rf-ink font-bold text-sm flex items-center justify-center gap-2.5 shadow-lg shadow-rf-accent/20 hover:scale-[1.01] active:scale-[0.99] transition-all cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>{hasDownloaded ? 'Download Again (Updated APK • 4.5 MB)' : 'Download Updated APK (v1.1 • 4.5 MB)'}</span>
          </a>

          <button
            type="button"
            onClick={handleDismiss}
            className="w-full py-2.5 px-4 rounded-xl bg-transparent hover:bg-rf-ink/5 text-rf-muted hover:text-rf-ink text-xs font-medium transition-colors cursor-pointer"
          >
            Continue in Browser
          </button>
        </div>

        {/* Don't show again checkbox */}
        <div className="mt-4 flex items-center justify-center gap-2 text-rf-muted/80 text-[11px]">
          <label className="flex items-center gap-2 cursor-pointer select-text">
            <input
              type="checkbox"
              checked={dontShowAgain}
              onChange={(e) => setDontShowAgain(e.target.checked)}
              className="w-3.5 h-3.5 rounded border-rf-line bg-rf-surface accent-red-600 cursor-pointer"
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

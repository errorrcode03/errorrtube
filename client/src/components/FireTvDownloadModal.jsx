import React, { useState, useEffect, useRef } from 'react';
import { X, Download, Tv, AlertTriangle, Check, Info, HelpCircle } from 'lucide-react';
import logoImg from '../assets/logo.png';
import { useDrive } from '../context/DriveContext';
import {
  isVegaUserAgent,
  getFireTvDetails,
  isInsideFireTvApp
} from '../utils/fireTvDetection';
import { useTvTrap } from '../tv/TvProvider';
import { getServerUrl } from '../utils/helpers';

const DISMISSED_SESSION_KEY = 'errorrtube_firetv_dismissed_session';

export default function FireTvDownloadModal() {
  const { showToast } = useDrive();
  const [isOpen, setIsOpen] = useState(false);
  const [hasDownloaded, setHasDownloaded] = useState(false);
  const [apkStatus, setApkStatus] = useState({ checked: false, available: true, size: null });
  const [showInstallHelp, setShowInstallHelp] = useState(false);

  const downloadBtnRef = useRef(null);
  const modalRef = useRef(null);

  // Remote focus is trapped in the dialog and restored to the opener on close.
  useTvTrap(modalRef, isOpen, () => {
    try {
      sessionStorage.setItem(DISMISSED_SESSION_KEY, 'true');
    } catch {
      // Ignore storage errors
    }
    setIsOpen(false);
  });

  const fireTvDetails = typeof navigator !== 'undefined'
    ? getFireTvDetails(navigator.userAgent)
    : { isFireTv: false, isVega: false, modelCode: null, modelName: null };

  const isVega = fireTvDetails.isVega;
  const isFireTv = fireTvDetails.isFireTv;

  useEffect(() => {
    // Check Fire TV APK availability from server status endpoint
    fetch(`${getServerUrl()}/api/firetv-apk/status`)
      .then(res => res.json())
      .then(data => {
        setApkStatus({
          checked: true,
          available: Boolean(data?.available),
          size: data?.size ? (data.size / (1024 * 1024)).toFixed(1) + ' MB' : null
        });
      })
      .catch(() => {
        // If status fails, assume route is accessible or let user try
        setApkStatus({ checked: true, available: true, size: null });
      });

    // Manual open listeners
    const handleManualOpen = () => {
      setIsOpen(true);
    };
    window.addEventListener('open-firetv-download-modal', handleManualOpen);
    window.openFireTvDownloadModal = () => setIsOpen(true);

    // Automatic detection for Fire TV and Vega OS web visitors
    const isNative = isInsideFireTvApp();

    if ((isFireTv || isVega) && !isNative) {
      const dismissedSession = sessionStorage.getItem(DISMISSED_SESSION_KEY);
      if (!dismissedSession) {
        const timer = setTimeout(() => {
          setIsOpen(true);
        }, 600);
        return () => {
          clearTimeout(timer);
          window.removeEventListener('open-firetv-download-modal', handleManualOpen);
          delete window.openFireTvDownloadModal;
        };
      }
    }

    return () => {
      window.removeEventListener('open-firetv-download-modal', handleManualOpen);
      delete window.openFireTvDownloadModal;
    };
  }, [isFireTv, isVega]);

  // Focus the primary action button when modal opens for D-pad remote friendliness
  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => {
        if (downloadBtnRef.current) {
          downloadBtnRef.current.focus();
        }
      }, 100);

      // Keyboard listener for Fire TV remote (Back button / Escape key)
      const handleKeyDown = (e) => {
        if (e.key === 'Escape' || e.keyCode === 27 || e.keyCode === 4) {
          handleDismiss();
        }
      };
      window.addEventListener('keydown', handleKeyDown);

      return () => {
        clearTimeout(timer);
        window.removeEventListener('keydown', handleKeyDown);
      };
    }
  }, [isOpen]);

  const handleDismiss = () => {
    try {
      sessionStorage.setItem(DISMISSED_SESSION_KEY, 'true');
    } catch {
      // Ignore storage errors
    }
    setIsOpen(false);
  };

  const handleDownloadClick = () => {
    setHasDownloaded(true);
    if (showToast) {
      showToast('Downloading errorrTube for Fire TV APK...', 'success');
    }
    try {
      sessionStorage.setItem(DISMISSED_SESSION_KEY, 'true');
    } catch {
      // Ignore storage errors
    }
  };

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="firetv-modal-title"
      ref={modalRef}
      data-tv-scope="firetv-download-dialog"
      className="tv-safe-overlay fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-4 sm:p-6 transition-all"
    >
      {/* Click outside to dismiss */}
      <div
        className="fixed inset-0"
        aria-hidden="true"
        onClick={handleDismiss}
      />

      {/* Modal Dialog Card */}
      <div className="relative z-10 w-full max-w-lg bg-[#0e0e14] border-2 border-red-700/60 rounded-3xl p-6 sm:p-8 shadow-2xl text-center overflow-hidden">
        {/* TV Glow Accent */}
        <div
          aria-hidden="true"
          className="absolute -top-16 left-1/2 -translate-x-1/2 w-64 h-32 bg-red-600/30 rounded-full blur-3xl pointer-events-none"
        />

        {/* Close Button (Focusable with remote) */}
        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Close Fire TV popup"
          tabIndex={0}
          className="absolute top-4 right-4 p-2.5 rounded-xl text-neutral-400 hover:text-white hover:bg-white/10 focus:ring-2 focus:ring-red-500 focus:outline-none transition-all cursor-pointer"
        >
          <X className="w-5 h-5" />
        </button>

        {/* Top Graphic Icon */}
        <div className="relative mx-auto mb-3.5 w-16 h-16 rounded-2xl overflow-hidden border border-red-900/60 flex items-center justify-center shadow-lg shadow-red-950/50 bg-[#16161f]">
          <img src={logoImg} alt="errorrTube" className="w-full h-full object-cover" />
          <span className="absolute -bottom-1 -right-1 w-6 h-6 rounded-full bg-red-600 text-white flex items-center justify-center shadow-md">
            <Tv className="w-3.5 h-3.5 stroke-[2.5]" />
          </span>
        </div>

        {/* Detected Device Badge */}
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-950/80 border border-red-700/70 text-xs font-semibold text-red-300 mb-2.5">
          <Tv className="w-3.5 h-3.5 text-red-400" />
          <span>{fireTvDetails.modelName || 'Amazon Fire TV Edition'}</span>
        </div>

        {/* VEGA OS SPECIAL COMPATIBILITY NOTICE */}
        {isVega ? (
          <div className="space-y-4">
            <h3 id="firetv-modal-title" className="text-xl sm:text-2xl font-black text-white tracking-tight">
              Amazon Vega OS Detected
            </h3>
            <div className="bg-amber-950/40 border border-amber-800/60 rounded-2xl p-4 text-left text-xs sm:text-sm text-amber-200 space-y-2">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-white">Android APKs are not supported on Vega OS.</p>
                  <p className="mt-1 text-amber-300/90 text-xs leading-relaxed">
                    This device runs Amazon's web-first microkernel operating system (Vega OS) rather than Android-based Fire OS. Standard Android packages (.apk) cannot run here and require a separate Vega application package (.vpkg).
                  </p>
                </div>
              </div>
            </div>
            <p className="text-xs sm:text-sm text-neutral-300 leading-relaxed">
              You can enjoy full video streaming right now in this browser window with no app installation needed.
            </p>
            <button
              type="button"
              ref={downloadBtnRef}
              onClick={handleDismiss}
              tabIndex={0}
              className="w-full py-3.5 px-5 rounded-2xl bg-red-600 hover:bg-red-500 focus:ring-4 focus:ring-red-400 focus:outline-none text-white font-bold text-sm transition-all cursor-pointer"
            >
              Continue on website
            </button>
          </div>
        ) : (
          /* STANDARD FIRE OS FIRE TV MODAL */
          <div className="space-y-4">
            <h3 id="firetv-modal-title" className="text-xl sm:text-2xl font-black text-white tracking-tight">
              errorrTube for Fire TV
            </h3>
            <p className="text-xs sm:text-sm text-neutral-300 leading-relaxed">
              Get the dedicated 10-foot television experience with Fire TV remote D-pad navigation, hardware-accelerated playback, and couch-friendly controls.
            </p>

            {/* Feature Highlights */}
            <div className="text-left bg-[#13131c] border border-[#222230] rounded-2xl p-4 space-y-2.5 text-xs text-neutral-300">
              <div className="flex items-center gap-2.5">
                <div className="w-6 h-6 rounded-lg bg-red-950/70 border border-red-800/50 flex items-center justify-center text-red-400 shrink-0 font-bold text-[11px]">
                  TV
                </div>
                <span>Full D-Pad remote control (Play/Pause, 10s Seek, Subtitles & Audio)</span>
              </div>
              <div className="flex items-center gap-2.5">
                <div className="w-6 h-6 rounded-lg bg-red-950/70 border border-red-800/50 flex items-center justify-center text-red-400 shrink-0">
                  <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                </div>
                <span>Landscape-optimized 10-foot UI designed for your living room</span>
              </div>
            </div>

            {/* Important Installation Guidance Warning */}
            <div className="bg-neutral-900/90 border border-neutral-700/60 rounded-2xl p-3.5 text-left text-[11px] sm:text-xs text-neutral-300 space-y-1.5">
              <div className="flex items-start gap-2">
                <Info className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
                <div>
                  <strong className="text-white">Installation note:</strong> Downloading an APK does not install it automatically.
                  <p className="mt-1 text-neutral-400">
                    On Fire TV Stick, use the free <strong className="text-neutral-200">Downloader</strong> app from the Amazon Appstore or a File Manager with <em>Install Unknown Apps</em> enabled to open and install the APK.
                  </p>
                </div>
              </div>
            </div>

            {/* Primary Action Buttons */}
            <div className="space-y-2.5 pt-1">
              {apkStatus.available ? (
                <a
                  ref={downloadBtnRef}
                  href={`${getServerUrl()}/api/download-fire-tv-apk`}
                  download="errorrTube-fire-tv.apk"
                  onClick={handleDownloadClick}
                  tabIndex={0}
                  className="w-full py-4 px-5 rounded-2xl bg-gradient-to-r from-red-600 to-red-700 hover:from-red-500 hover:to-red-600 focus:ring-4 focus:ring-red-400 focus:outline-none text-white font-bold text-sm sm:text-base flex items-center justify-center gap-2.5 shadow-xl shadow-red-950/70 hover:scale-[1.01] active:scale-[0.99] transition-all cursor-pointer"
                >
                  <Download className="w-5 h-5" />
                  <span>
                    {hasDownloaded
                      ? 'Download Again (Fire TV APK)'
                      : `Download Fire TV APK ${apkStatus.size ? `(${apkStatus.size})` : ''}`}
                  </span>
                </a>
              ) : (
                <div className="p-3.5 bg-neutral-900 border border-neutral-700 rounded-2xl text-xs text-neutral-400">
                  Fire TV APK is being prepared by server administrator.
                </div>
              )}

              <button
                type="button"
                onClick={handleDismiss}
                tabIndex={0}
                className="w-full py-2.5 px-4 rounded-xl bg-transparent hover:bg-white/5 focus:ring-2 focus:ring-neutral-400 focus:outline-none text-neutral-400 hover:text-neutral-200 text-xs font-medium transition-colors cursor-pointer"
              >
                Continue on website
              </button>
            </div>

            {/* Downloader App Help Toggle */}
            <div className="pt-2 border-t border-neutral-800/80">
              <button
                type="button"
                onClick={() => setShowInstallHelp(!showInstallHelp)}
                tabIndex={0}
                className="text-[11px] text-red-400 hover:text-red-300 focus:underline focus:outline-none inline-flex items-center gap-1 cursor-pointer"
              >
                <HelpCircle className="w-3.5 h-3.5" />
                <span>{showInstallHelp ? 'Hide installation steps' : 'How do I install on Fire TV Stick?'}</span>
              </button>

              {showInstallHelp && (
                <ol className="mt-3 text-left text-[11px] text-neutral-400 bg-black/40 border border-neutral-800 rounded-xl p-3 space-y-1.5 list-decimal list-inside">
                  <li>Install the free <strong>Downloader</strong> app from Amazon Appstore.</li>
                  <li>In Fire TV <strong>Settings → My Fire TV → Developer Options</strong>, turn <em>Install unknown apps</em> <strong>ON</strong> for Downloader.</li>
                  <li>In Downloader, type <code className="text-red-400">https://errorrtube.in/firetv.apk</code> (or <code className="text-red-400">https://errorrtube.in/errorrtube-firetv.apk</code>) and click Go.</li>
                  <li>Downloader downloads the APK and immediately opens the <strong>Install</strong> prompt.</li>
                </ol>
              )}
            </div>

            {hasDownloaded && (
              <div className="py-2.5 px-3.5 bg-emerald-950/50 border border-emerald-900/60 rounded-xl text-xs text-emerald-400 flex items-center justify-center gap-2 animate-in fade-in">
                <Check className="w-4 h-4" />
                <span>Fire TV APK downloaded! Open in Downloader or your file manager to install.</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

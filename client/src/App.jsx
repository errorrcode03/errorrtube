import React from 'react';
import { DriveProvider, useDrive } from './context/DriveContext';
import { TvProvider, useTv } from './tv/TvProvider';
import Navbar from './components/Navbar';
import VideoGrid from './components/VideoGrid';
import VideoPlayer from './components/VideoPlayer';
import ErrorBoundary from './components/ErrorBoundary';
import MobileQRModal from './components/MobileQRModal';
import SettingsModal from './components/SettingsModal';
import PWAInstallBanner from './components/PWAInstallBanner';
import AndroidDownloadModal from './components/AndroidDownloadModal';
import FireTvDownloadModal from './components/FireTvDownloadModal';
import ToastContainer from './components/Toast';
import logoImg from './assets/logo.png';
import { getServerUrl } from './utils/helpers';
import { Wifi, ShieldCheck, Film, Smartphone, Tv } from 'lucide-react';

function AppContent() {
  const {
    activeVideo,
    setActiveVideo,
    networkInfo,
    isMultiUser,
    setIsMobileQRModalOpen,
    isPlayerMinimized,
    setIsPlayerMinimized,
    toasts,
    dismissToast
  } = useDrive();
  const { isTv } = useTv();

  // While the full-screen player owns the screen, the library behind it must not
  // be reachable by remote focus, screen readers or the tab order.
  const playerOwnsScreen = Boolean(activeVideo) && !isPlayerMinimized;

  return (
    <div
      data-tv-root="true"
      data-tv-scope="root"
      className="min-h-screen bg-[#070709] text-neutral-100 flex flex-col selection:bg-red-600 selection:text-white font-sans antialiased"
    >
      <div inert={playerOwnsScreen ? true : undefined} className="flex min-h-screen flex-col">
        {/* Primary Cinema Top Navigation */}
        <Navbar />

        {/* Main Library Browsing Area */}
        <main
          id="main-content"
          className={`flex-1 transition-all duration-300 ${activeVideo && isPlayerMinimized ? 'pb-24 sm:pb-28' : ''}`}
        >
          <VideoGrid
            onPlayVideo={(video) => {
              setActiveVideo(video);
              setIsPlayerMinimized(false);
            }}
          />
        </main>

        {/* Quiet Cinema Footer */}
        <footer className="border-t border-[#181822] bg-[#050507] py-6 sm:py-8 px-4 sm:px-6 lg:px-8 mt-12 sm:mt-16 text-xs text-neutral-500">
          <div className={`max-w-[1920px] mx-auto ${isTv ? 'tv-safe-inline' : ''}`}>
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4 sm:gap-6">
              <div className="flex items-center gap-2.5 select-none">
                <img
                  src={logoImg}
                  alt="errorrTube"
                  className="h-6 sm:h-7 w-6 sm:w-7 rounded-lg object-contain opacity-90 drop-shadow-[0_2px_10px_rgba(220,38,38,0.25)]"
                />
                <span className="font-black text-sm tracking-tight text-white">
                  errorr<span className="text-red-500">Tube</span>
                </span>
                <span className="text-neutral-700" aria-hidden="true">•</span>
                <span className="text-neutral-400 font-medium">Personal Cinema & Video Library</span>
              </div>

              <div data-tv-scope="footer" className="flex flex-wrap items-center justify-center gap-4 text-[11px] text-neutral-400">
                {!isMultiUser && networkInfo?.ip && (
                  <button
                    type="button"
                    onClick={() => setIsMobileQRModalOpen(true)}
                    className="flex items-center gap-1.5 text-neutral-400 hover:text-red-400 transition-colors cursor-pointer"
                    title="Click to view QR code for mobile streaming"
                  >
                    <Wifi className="w-3.5 h-3.5 text-red-500" />
                    <span>LAN Host: <span className="font-mono text-neutral-300">{networkInfo.ip}</span></span>
                  </button>
                )}
                <span className="hidden sm:inline text-neutral-700" aria-hidden="true">•</span>
                <a
                  href={`${getServerUrl()}/api/download-apk`}
                  download="errorrTube.apk"
                  className="flex items-center gap-1.5 text-neutral-400 hover:text-red-400 transition-colors cursor-pointer"
                  title="Download errorrTube Android App (APK)"
                >
                  <Smartphone className="w-3.5 h-3.5 text-red-500" />
                  <span>Android App (.apk)</span>
                </a>
                <span className="hidden sm:inline text-neutral-700" aria-hidden="true">•</span>
                <a
                  href={`${getServerUrl()}/api/download-fire-tv-apk`}
                  download="errorrTube-fire-tv.apk"
                  className="flex items-center gap-1.5 text-neutral-400 hover:text-red-400 transition-colors cursor-pointer"
                  title="Download errorrTube for Amazon Fire TV (APK)"
                >
                  <Tv className="w-3.5 h-3.5 text-red-500" />
                  <span>Fire TV App (.apk)</span>
                </a>
                <span className="hidden sm:inline text-neutral-700" aria-hidden="true">•</span>
                <div className="flex items-center gap-1.5 text-neutral-500 font-medium">
                  <ShieldCheck className="w-3.5 h-3.5 text-neutral-400" />
                  <span>Direct Drive Stream • Zero Subscriptions</span>
                </div>
              </div>
            </div>

            <p className="mt-5 border-t border-[#181822] pt-3 text-center text-[10px] sm:text-[11px] text-neutral-600">
              Developer reference: <a href="mailto:sayan2003mistri@gmail.com" className="text-neutral-500 hover:text-neutral-300 transition-colors">sayan2003mistri@gmail.com</a>
            </p>
          </div>
        </footer>
      </div>

      {/* Fullscreen & Minimized Video Player */}
      {activeVideo && (
        <ErrorBoundary
          key={activeVideo.id}
          fallback={({ error, resetError }) => (
            <div className="tv-safe-overlay fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center p-4">
              <div className="max-w-md w-full bg-[#121212] border border-[#2a1616] rounded-2xl p-6 shadow-2xl text-center">
                <div className="w-12 h-12 rounded-2xl bg-[#200f0f] border border-[#3b1515] text-[#dc2626] flex items-center justify-center mx-auto mb-4">
                  <Film className="w-6 h-6 stroke-[1.8]" />
                </div>
                <h2 className="text-lg font-bold text-white mb-2">Video Player Error</h2>
                <p className="text-xs text-neutral-400 mb-4 leading-relaxed">
                  The video player encountered an unexpected error while playing this title. You can retry or return to your library.
                </p>
                {error && (
                  <div className="bg-[#080808] border border-[#222222] rounded-xl p-3 mb-5 text-left overflow-auto max-h-24">
                    <p className="text-xs font-mono text-[#dc2626] font-semibold break-words">{error.toString()}</p>
                  </div>
                )}
                <div className="flex items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => resetError()}
                    className="px-4 py-2 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-colors cursor-pointer"
                  >
                    Retry Playback
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveVideo(null);
                      setIsPlayerMinimized(false);
                    }}
                    className="px-4 py-2 rounded-xl bg-[#1c1c1c] hover:bg-[#262626] text-neutral-300 hover:text-white border border-[#2e2e2e] text-xs font-medium transition-colors cursor-pointer"
                  >
                    Close Player
                  </button>
                </div>
              </div>
            </div>
          )}
        >
          <VideoPlayer
            video={activeVideo}
            onClose={() => {
              setActiveVideo(null);
              setIsPlayerMinimized(false);
            }}
          />
        </ErrorBoundary>
      )}

      {/* Global In-App Modals & Dialogs */}
      <MobileQRModal />
      <SettingsModal />
      <PWAInstallBanner />
      <AndroidDownloadModal />
      <FireTvDownloadModal />

      {/* Non-blocking Toast Notification Stack */}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export default function App() {
  return (
    <DriveProvider>
      <TvProvider>
        <AppContent />
      </TvProvider>
    </DriveProvider>
  );
}

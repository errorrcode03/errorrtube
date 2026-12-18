import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DriveProvider, useDrive } from './context/DriveContext';
import { TvProvider } from './tv/TvProvider';
import Navbar from './components/Navbar';
import VideoGrid from './components/VideoGrid';
import VideoPlayer from './components/VideoPlayer';
import WatchPage from './components/WatchPage';
import DiscoveryHome from './components/DiscoveryHome';
import ConfigurationPage from './components/ConfigurationPage';
import CatalogSearch from './components/CatalogSearch';
import ErrorBoundary from './components/ErrorBoundary';
import MobileQRModal from './components/MobileQRModal';
import SettingsModal from './components/SettingsModal';
import HistoryModal from './components/HistoryModal';
import PWAInstallBanner from './components/PWAInstallBanner';
import AndroidDownloadModal from './components/AndroidDownloadModal';
import ToastContainer from './components/Toast';
import logoImg from './assets/logo.png';
import { getServerUrl } from './utils/helpers';
import { isConfigurationHash, resolvePrimaryView } from './utils/configuration';
import { parseWatchPath, buildWatchPath } from './utils/watchRoute';
import { catalogItemToVideo } from './utils/catalogApi';
import { Wifi, ShieldCheck, Film, Smartphone } from 'lucide-react';

// A direct hit on /watch/:id has no in-app history behind it. Seed a home
// entry first so Back, the player's close path and the watch page all have a
// safe place to return to. A module guard keeps StrictMode/HMR from pushing
// the same entry twice.
let watchBootstrapComplete = false;
function bootstrapWatchRoute() {
 const current = parseWatchPath(window.location.pathname);
 if (!current) return null;
 if (!watchBootstrapComplete) {
  watchBootstrapComplete = true;
  window.history.replaceState({ errorrTubeRoot: true }, '', '/');
  window.history.pushState({ errorrTubeWatch: current }, '', buildWatchPath(current));
 }
 return current;
}

function AppContent() {
 const {
 activeVideo,
 setActiveVideo,
    networkInfo,
    isMultiUser,
    setIsMobileQRModalOpen,
    isPlayerMinimized,
    setIsPlayerMinimized,
    isHistoryOpen,
    toasts,
 dismissToast,
 searchQuery,
 setSearchQuery,
 folderStack,
 userRole,
 sessionChecked,
 user,
 libraryAvailable,
 handleSessionExpired,
 handleGoogleLogin
} = useDrive();

// While the full-screen player owns the screen, the library behind it must not
// be reachable by remote focus, screen readers or the tab order.
const playerOwnsScreen = Boolean(activeVideo) && !isPlayerMinimized;
// Both the full-screen player and the History section own the screen while
// open; everything behind them stays out of focus and the tab order.
const overlayOwnsScreen = playerOwnsScreen || isHistoryOpen;
 const isCatalogOwner = !isMultiUser || userRole === 'owner';
 const atLibraryRoot = folderStack.length <= 1;
const [watchRouteId, setWatchRouteId] = useState(() => bootstrapWatchRoute());
// Dedicated Configuration page. Hash-routed like the #settings modal so a
// refresh or a shared link restores the page and browser Back returns to the
// library.
const [configurationOpen, setConfigurationOpen] = useState(() => isConfigurationHash(window.location.hash));
// The Configuration page is a top-level destination, so it wins over search
// and watch routes while open; closing it reveals the previous surface.
const primaryView = resolvePrimaryView({ configurationOpen, watchRouteId, searchQuery });
// Whether this session pushed a history entry for the page; a direct hit on
// #configuration has no entry behind it, so closing must not history.back() off-site.
const configurationEntryPushedRef = useRef(false);

const openConfiguration = useCallback(() => {
 if (!isConfigurationHash(window.location.hash)) {
  window.history.pushState({ errorrTubeConfiguration: true }, '', '#configuration');
  configurationEntryPushedRef.current = true;
 }
 setConfigurationOpen(true);
 window.scrollTo({ top: 0, behavior: 'auto' });
}, []);

const closeConfiguration = useCallback(() => {
 if (configurationEntryPushedRef.current && window.location.hash === '#configuration') {
  window.history.back(); // popstate listener flips the state.
  return;
 }
 if (isConfigurationHash(window.location.hash)) {
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
 }
 configurationEntryPushedRef.current = false;
 setConfigurationOpen(false);
}, []);

const openVideo = useCallback((video) => {
 if (!video || !video.id) return;
 const path = buildWatchPath(video.id);
 if (window.location.pathname !== path) {
  window.history.pushState({ errorrTubeWatch: video.id }, '', path);
 }
 setWatchRouteId(video.id);
 setActiveVideo(video);
 setIsPlayerMinimized(false);
}, [setActiveVideo, setIsPlayerMinimized]);

const openRelated = useCallback((catalogItem) => {
 const video = catalogItemToVideo(catalogItem);
 if (video) openVideo(video);
}, [openVideo]);

const goHome = useCallback(() => {
 if (window.location.pathname !== '/') {
  window.history.pushState({ errorrTubeRoot: true }, '', '/');
 }
 setWatchRouteId(null);
 setActiveVideo(null);
 setIsPlayerMinimized(false);
}, [setActiveVideo, setIsPlayerMinimized]);

const clearSearchAndGoHome = useCallback(() => {
 setSearchQuery('');
 goHome();
}, [goHome, setSearchQuery]);

// Browser Back/Forward updates the page. It never auto-opens the player: only
// an explicit card/Play action starts playback, so a restored tab cannot
// surprise the viewer with audio. The player owns its own #player popstate.
useEffect(() => {
 const onPopState = () => {
  const nextId = parseWatchPath(window.location.pathname);
  setWatchRouteId(nextId);
  setConfigurationOpen(isConfigurationHash(window.location.hash));
  if (!nextId && !isConfigurationHash(window.location.hash) && window.location.hash !== '#settings') {
   setActiveVideo(null);
   setIsPlayerMinimized(false);
  }
  if (!isConfigurationHash(window.location.hash)) {
   configurationEntryPushedRef.current = false;
  }
 };
 window.addEventListener('popstate', onPopState);
 return () => window.removeEventListener('popstate', onPopState);
}, [setActiveVideo, setIsPlayerMinimized]);


  return (
    <div
      data-tv-root="true"
      data-tv-scope="root"
      className="min-h-screen bg-rf-page text-rf-ink flex flex-col selection:bg-rf-accent selection:text-rf-ink font-sans antialiased"
    >
      <div inert={overlayOwnsScreen ? true : undefined} className="flex min-h-screen flex-col">
        {/* Primary Cinema Top Navigation */}
        <Navbar
          configurationOpen={configurationOpen}
          onToggleConfiguration={() => (configurationOpen ? closeConfiguration() : openConfiguration())}
        />

        {/* Main Library Browsing Area */}
        <main
          id="main-content"
          className={`flex-1 transition-all duration-300 ${activeVideo && isPlayerMinimized ? 'pb-24 sm:pb-28' : ''}`}
        >
{primaryView === 'configuration' ? (
 <ConfigurationPage onBack={closeConfiguration} />
) : primaryView === 'watch' ? (
 <WatchPage
 fileId={watchRouteId}
 isOwner={isCatalogOwner}
 onPlay={openVideo}
 onBack={goHome}
 onSelectRelated={openRelated}
 onSignIn={() => handleGoogleLogin('')}
 />
 ) : primaryView === 'search' ? (
 <CatalogSearch
 query={searchQuery}
 onPlayVideo={openVideo}
 onClearSearch={clearSearchAndGoHome}
 isOwner={isCatalogOwner}
 />
 ) : (
 <>
 {atLibraryRoot && (!isMultiUser || (sessionChecked && user)) && (
 <div className="max-w-[1920px] mx-auto px-3.5 sm:px-6 lg:px-8 pt-5 sm:pt-8">
 <DiscoveryHome
  onPlayVideo={openVideo}
  isMultiUser={isMultiUser}
  sessionChecked={sessionChecked}
  user={user}
  libraryAvailable={libraryAvailable}
  onAuthExpired={handleSessionExpired}
 />
 </div>
 )}
 <VideoGrid onPlayVideo={openVideo} />
 </>
 )}
        </main>

        {/* Quiet Cinema Footer */}
        <footer data-nosnippet className="border-t border-rf-line bg-rf-page py-6 sm:py-8 px-4 sm:px-6 lg:px-8 mt-12 sm:mt-16 text-xs text-rf-muted/80">
          <div className="max-w-[1920px] mx-auto">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4 sm:gap-6">
              <div className="flex items-center gap-2.5 select-none">
                <img
                  src={logoImg}
                  alt="errorrTube"
                  className="h-6 sm:h-7 w-6 sm:w-7 rounded-lg object-contain opacity-90 drop-shadow-[0_2px_10px_rgba(240,68,82,0.20)]"
                />
                <span className="font-black text-sm tracking-tight text-rf-ink">
                  errorr<span className="text-rf-accent">Tube</span>
                </span>
                <span className="text-rf-muted/40" aria-hidden="true">•</span>
                <span className="text-rf-muted font-medium">Personal Cinema & Video Library</span>
              </div>

              <div data-tv-scope="footer" className="flex flex-wrap items-center justify-center gap-4 text-[11px] text-rf-muted">
                {!isMultiUser && networkInfo?.ip && (
                  <button
                    type="button"
                    onClick={() => setIsMobileQRModalOpen(true)}
                    className="flex items-center gap-1.5 text-rf-muted hover:text-rf-accent transition-colors cursor-pointer"
                    title="Click to view QR code for mobile streaming"
                  >
                    <Wifi className="w-3.5 h-3.5 text-rf-accent" />
                    <span>LAN Host: <span className="font-mono text-rf-muted">{networkInfo.ip}</span></span>
                  </button>
                )}
                <span className="hidden sm:inline text-rf-muted/40" aria-hidden="true">•</span>
                <a
                  href={`${getServerUrl()}/api/download-apk`}
                  download="errorrTube.apk"
                  className="flex items-center gap-1.5 text-rf-muted hover:text-rf-accent transition-colors cursor-pointer"
                  title="Download errorrTube Android App (APK)"
                >
                  <Smartphone className="w-3.5 h-3.5 text-rf-accent" />
                  <span>Android App (.apk)</span>
                </a>
                <span className="hidden sm:inline text-rf-muted/40" aria-hidden="true">•</span>
                <div className="flex items-center gap-1.5 text-rf-muted/80 font-medium">
                  <ShieldCheck className="w-3.5 h-3.5 text-rf-muted" />
                  <span>Direct Drive Stream • Zero Subscriptions</span>
                </div>
              </div>
            </div>

            <p className="mt-5 border-t border-rf-line pt-3 text-center text-[10px] sm:text-[11px] text-rf-muted/60">
              Developer reference: <a href="mailto:sayan2003mistri@gmail.com" className="text-rf-muted/80 hover:text-rf-ink transition-colors">sayan2003mistri@gmail.com</a>
            </p>
          </div>
        </footer>
      </div>

      {/* Fullscreen & Minimized Video Player */}
      {activeVideo && (
        <ErrorBoundary
          key={activeVideo.id}
          fallback={({ error, resetError }) => (
            <div className="fixed inset-0 z-50 bg-rf-page/90 backdrop-blur-md flex items-center justify-center p-4">
              <div className="max-w-md w-full bg-rf-surface border border-rf-accent/30 rounded-2xl p-6 shadow-2xl text-center">
                <div className="w-12 h-12 rounded-2xl bg-rf-accent/10 border border-rf-accent/30 text-rf-accent flex items-center justify-center mx-auto mb-4">
                  <Film className="w-6 h-6 stroke-[1.8]" />
                </div>
                <h2 className="text-lg font-bold text-rf-ink mb-2">Video Player Error</h2>
                <p className="text-xs text-rf-muted mb-4 leading-relaxed">
                  The video player encountered an unexpected error while playing this title. You can retry or return to your library.
                </p>
                {error && (
                  <div className="bg-rf-page border border-rf-line rounded-xl p-3 mb-5 text-left overflow-auto max-h-24">
                    <p className="text-xs font-mono text-rf-accent font-semibold break-words">{error.toString()}</p>
                  </div>
                )}
                <div className="flex items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={() => resetError()}
                    className="px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-colors cursor-pointer"
                  >
                    Retry Playback
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setActiveVideo(null);
                      setIsPlayerMinimized(false);
                    }}
                    className="px-4 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink border border-rf-line text-xs font-medium transition-colors cursor-pointer"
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
      <HistoryModal />
      <PWAInstallBanner />
      <AndroidDownloadModal />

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

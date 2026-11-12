import React, { useState, useMemo, useRef, useEffect } from 'react';
import { useDrive } from '../context/DriveContext';
import VideoCard from './VideoCard';
import FolderCard from './FolderCard';
import FolderBreadcrumb from './FolderBreadcrumb';
import FeaturedHero from './FeaturedHero';
import { getPairingNotice } from '../utils/pairingState';
import {
  Film,
  HardDrive,
  RefreshCw,
  AlertCircle,
  Star,
  Clock,
  LogIn,
  Layers,
  ArrowUpDown,
  SearchX,
  ShieldCheck
} from 'lucide-react';

function VirtualizedGrid({
  items,
  renderItem,
  itemKey = (item) => item.id,
  estimatedRowHeight = 310,
  overscanRows = 4,
  minItemsForVirtualization = 48,
  className = "grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 min-[1900px]:grid-cols-6 gap-4 sm:gap-5 lg:gap-6"
}) {
  const containerRef = useRef(null);
  const measurerRef = useRef(null);
  const [measuredRowHeight, setMeasuredRowHeight] = useState(0);
  const [containerTop, setContainerTop] = useState(0);

  const [columns, setColumns] = useState(() => {
    if (typeof window === 'undefined') return 4;
    const w = window.innerWidth;
    if (w < 640) return 1;
    if (w < 768) return 2;
    if (w < 1024) return 3;
    if (w < 1536) return 4;
    if (w < 1900) return 5;
    return 6;
  });

  const [scrollY, setScrollY] = useState(() => (typeof window !== 'undefined' ? window.scrollY : 0));
  const [viewportHeight, setViewportHeight] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 800));

  const updateContainerTop = React.useCallback(() => {
    if (containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      setContainerTop(rect.top + window.scrollY);
    }
  }, []);

  useEffect(() => {
    let ticking = false;
    const handleScroll = () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          setScrollY(window.scrollY);
          ticking = false;
        });
        ticking = true;
      }
    };

    const handleResize = () => {
      const w = window.innerWidth;
      let cols = 1;
      if (w >= 1900) cols = 6;
      else if (w >= 1536) cols = 5;
      else if (w >= 1024) cols = 4;
      else if (w >= 768) cols = 3;
      else if (w >= 640) cols = 2;
      setColumns(cols);
      setViewportHeight(window.innerHeight);
      updateContainerTop();
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize);
    updateContainerTop();

    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
    };
  }, [updateContainerTop]);

  // Dynamically measure actual rendered card height to prevent spacer mismatch
  useEffect(() => {
    if (measurerRef.current) {
      const h = measurerRef.current.offsetHeight;
      if (h > 60 && Math.abs(h - measuredRowHeight) > 6) {
        setMeasuredRowHeight(h);
      }
    }
  });

  // For collections below threshold, render standard stable grid without spacer calculations
  if (items.length <= Math.max(columns * 6, minItemsForVirtualization)) {
    return (
      <div className={className}>
        {items.map((item, idx) => (
          <React.Fragment key={itemKey(item) || idx}>
            {renderItem(item, idx)}
          </React.Fragment>
        ))}
      </div>
    );
  }

  const rowHeight = measuredRowHeight || estimatedRowHeight;
  const totalRows = Math.ceil(items.length / columns);
  const containerOffsetTop = containerTop || (containerRef.current ? containerRef.current.getBoundingClientRect().top + scrollY : 0);

  const relativeScroll = Math.max(0, scrollY - containerOffsetTop);
  const startRow = Math.max(0, Math.floor(relativeScroll / rowHeight) - overscanRows);
  const endRow = Math.min(
    totalRows,
    Math.ceil((relativeScroll + viewportHeight) / rowHeight) + overscanRows
  );

  const startIndex = startRow * columns;
  const endIndex = Math.min(items.length, endRow * columns);

  const topSpacerHeight = startRow * rowHeight;
  const bottomSpacerHeight = Math.max(0, (totalRows - endRow) * rowHeight);

  const visibleItems = items.slice(startIndex, endIndex);

  return (
    <div ref={containerRef} className="relative w-full">
      {topSpacerHeight > 0 && (
        <div style={{ height: `${topSpacerHeight}px` }} aria-hidden="true" />
      )}
      <div className={className}>
        {visibleItems.map((item, idx) => (
          <div
            key={itemKey(item) || (startIndex + idx)}
            ref={idx === 0 ? measurerRef : undefined}
          >
            {renderItem(item, startIndex + idx)}
          </div>
        ))}
      </div>
      {bottomSpacerHeight > 0 && (
        <div style={{ height: `${bottomSpacerHeight}px` }} aria-hidden="true" />
      )}
    </div>
  );
}

export default function VideoGrid({ onPlayVideo }) {
  const {
    files,
    folders,
    navigateToFolder,
    loading,
    error,
    refresh,
    nextPageToken,
    hasMore,
    loadingMore,
    loadMoreContent,
    token,
    isDriveConnected,
    isPaired,
    pairingState,
    apiKey,
    handleGoogleLogin,
    syncWithHost,
    isLocalhost,
    isSessionExpired,
    setIsSettingsModalOpen,
    networkInfo,
    searchQuery,
    setSearchQuery,
    watchHistory,
    favorites,
    sortBy,
    setSortBy,
    sortItems,
    showToast,
    isMultiUser,
    user
  } = useDrive();

  const [activeTab, setActiveTab] = useState('all');
  const sentinelRef = useRef(null);
  const pairingNotice = getPairingNotice(pairingState, networkInfo?.lanUrl);

  useEffect(() => {
    if (!hasMore || loadingMore || !sentinelRef.current) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          loadMoreContent();
        }
      },
      { rootMargin: '300px' }
    );
    observer.observe(sentinelRef.current);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, loadMoreContent]);

  const continueCount = useMemo(() => {
    return (files || []).filter((video) => {
      const hist = watchHistory?.[video.id];
      const isWatched = Boolean(
        hist && (hist.watched || hist.progress >= 90 || (hist.duration > 0 && hist.currentTime >= hist.duration - 15))
      );
      return hist && hist.progress > 0 && !isWatched;
    }).length;
  }, [files, watchHistory]);

  const favoritesCount = useMemo(() => {
    const safeFavs = Array.isArray(favorites) ? favorites : [];
    return (files || []).filter((video) => safeFavs.includes(video.id)).length;
  }, [files, favorites]);

  const filteredFolders = useMemo(() => {
    return (folders || []).filter((f) => {
      if (!searchQuery) return true;
      return (f.name || '').toLowerCase().includes(searchQuery.toLowerCase());
    });
  }, [folders, searchQuery]);

  const filteredFiles = useMemo(() => {
    const safeFavs = Array.isArray(favorites) ? favorites : [];
    return (files || []).filter((video) => {
      if (activeTab === 'continue') {
        const hist = watchHistory?.[video.id];
        const isWatched = Boolean(
          hist && (hist.watched || hist.progress >= 90 || (hist.duration > 0 && hist.currentTime >= hist.duration - 15))
        );
        return hist && hist.progress > 0 && !isWatched;
      }
      if (activeTab === 'favorites') {
        return safeFavs.includes(video.id);
      }
      return true;
    });
  }, [files, activeTab, watchHistory, favorites]);

  const sortedFolders = sortItems ? sortItems(filteredFolders, sortBy) : filteredFolders;
  const sortedFiles = sortItems ? sortItems(filteredFiles, sortBy) : filteredFiles;

  const hasAnyItems = sortedFolders.length > 0 || sortedFiles.length > 0;

  return (
    <div className="max-w-[1920px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-8">
      {/* Folder Navigation Trail */}
      <FolderBreadcrumb />

      {/* Restrained Cinematic Featured Spotlight (Only appears if a genuine video candidate exists) */}
      {!loading && (
        <FeaturedHero onPlayVideo={onPlayVideo} activeTab={activeTab} />
      )}

      {/* Library Controls Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 sm:gap-5 mb-6 sm:mb-8">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            <HardDrive className="w-5 h-5 text-red-500 shrink-0" />
            <span>Library Collection</span>
            <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-[#121217] text-neutral-300 font-mono font-medium border border-[#232330] shrink-0">
              {sortedFiles.length} {sortedFiles.length === 1 ? 'video' : 'videos'}
              {sortedFolders.length > 0 && ` • ${sortedFolders.length} ${sortedFolders.length === 1 ? 'collection' : 'collections'}`}
            </span>
          </h1>
          <p className="text-xs sm:text-sm text-neutral-400 mt-0.5">
            Personal high-definition streaming directly from Google Drive
          </p>
        </div>

        {/* Tab Filters, Sort & Refresh */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:pb-0 no-scrollbar max-w-full sm:flex-wrap">
          {/* Segmented Filter Chips */}
          <div className="flex items-center bg-[#101015] p-1 rounded-xl border border-[#20202c] text-xs font-semibold shrink-0">
            <button
              type="button"
              onClick={() => setActiveTab('all')}
              className={`px-3 py-1.5 rounded-lg transition-all whitespace-nowrap flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'all'
                  ? 'bg-[#dc2626] text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <span>All</span>
              <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${activeTab === 'all' ? 'bg-black/30 text-white' : 'bg-[#181822] text-neutral-400'}`}>
                {files.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('continue')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer ${
                activeTab === 'continue'
                  ? 'bg-[#dc2626] text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>Continue</span>
              {continueCount > 0 && (
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${activeTab === 'continue' ? 'bg-black/30 text-white' : 'bg-[#181822] text-neutral-400'}`}>
                  {continueCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('favorites')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer ${
                activeTab === 'favorites'
                  ? 'bg-[#dc2626] text-white shadow-sm'
                  : 'text-neutral-400 hover:text-white'
              }`}
            >
              <Star className="w-3.5 h-3.5 shrink-0" />
              <span>Favorites</span>
              {favoritesCount > 0 && (
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${activeTab === 'favorites' ? 'bg-black/30 text-white' : 'bg-[#181822] text-neutral-400'}`}>
                  {favoritesCount}
                </span>
              )}
            </button>
          </div>

          {/* Sort By Option */}
          <div className="flex items-center gap-1.5 bg-[#101015] px-2.5 py-1.5 rounded-xl border border-[#20202c] hover:border-[#303040] transition-colors shrink-0">
            <ArrowUpDown className="w-3.5 h-3.5 text-red-500 shrink-0" />
            <label htmlFor="sort-select" className="text-xs text-neutral-400 font-medium hidden sm:inline whitespace-nowrap">Sort:</label>
            <select
              id="sort-select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              aria-label="Sort library files"
              className="bg-transparent text-xs font-semibold text-neutral-200 hover:text-white focus:outline-none cursor-pointer pr-1"
            >
              <option value="date-desc" className="bg-[#101015] text-neutral-200">Date Added (Newest)</option>
              <option value="date-asc" className="bg-[#101015] text-neutral-200">Date Added (Oldest)</option>
              <option value="name-asc" className="bg-[#101015] text-neutral-200">Title (A - Z)</option>
              <option value="name-desc" className="bg-[#101015] text-neutral-200">Title (Z - A)</option>
            </select>
          </div>

          {/* Refresh Library */}
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            title="Refresh Google Drive files"
            aria-label="Refresh library"
            className="p-2 rounded-xl bg-[#101015] hover:bg-[#161620] text-neutral-400 hover:text-white border border-[#20202c] transition-colors disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-red-500' : ''}`} />
          </button>
        </div>
      </div>

      {/* Legacy Host-Pairing Notice (Only shown in single-user mode for un-paired remote browsers) */}
      {!isMultiUser && !isLocalhost && !isPaired && !loading && (
        <section role={pairingState === 'claiming' || pairingState === 'checking' ? 'status' : 'alert'} aria-live="polite" className="bg-[#160d0d] border border-red-800/50 rounded-3xl p-6 text-center max-w-xl mx-auto my-6 shadow-2xl">
          <div className="w-12 h-12 rounded-2xl bg-red-950/70 border border-red-800/50 text-red-400 flex items-center justify-center mx-auto mb-3">
            {pairingState === 'claiming' || pairingState === 'checking'
              ? <RefreshCw className="w-6 h-6 animate-spin" />
              : <ShieldCheck className="w-6 h-6" />}
          </div>
          <h2 className="text-base sm:text-lg font-bold text-white mb-1.5">{pairingNotice.title}</h2>
          <p className="text-xs sm:text-sm text-neutral-300 leading-relaxed">{pairingNotice.message}</p>
          {!pairingNotice.busy && !['server-unreachable', 'tunnel-unavailable'].includes(pairingState) && (
            <p className="text-[11px] text-neutral-400 mt-3">The unused link stays valid only while the host server remains running. After pairing, this browser’s device session lasts 7 days.</p>
          )}
        </section>
      )}

      {/* Disconnected Drive / Sign-In State */}
      {(!isDriveConnected || (isMultiUser && !user)) && !loading && !hasAnyItems && (
        <section aria-label="Connect Google Drive" className="bg-[#0f0f14] border border-[#242432] rounded-3xl p-6 sm:p-10 text-center max-w-xl mx-auto my-10 shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-red-950/60 border border-red-800/40 text-red-400 flex items-center justify-center mx-auto mb-4">
            <HardDrive className="w-7 h-7" />
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-white mb-2">
            {isMultiUser ? 'Sign In to errorrTube' : (isLocalhost ? 'Connect Your Personal Drive' : 'Sync Phone with PC Library')}
          </h2>
          {isMultiUser ? (
            <p className="text-xs sm:text-sm text-neutral-400 mb-6 leading-relaxed">
              Sign into errorrTube with your Google Account to stream your personal Google Drive video library directly to this device with high fidelity.
            </p>
          ) : isLocalhost ? (
            <p className="text-xs sm:text-sm text-neutral-400 mb-6 leading-relaxed">
              Connect your Google Drive to stream your private movie and video library directly over local Wi-Fi with high fidelity and zero cloud fees.
            </p>
          ) : (
            <div className="bg-[#14141a] border border-[#262634] rounded-2xl p-4 text-left my-4 text-xs text-neutral-300 space-y-2.5">
              <div className="font-bold text-xs uppercase tracking-wider text-red-400 flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-red-500" />
                Two-step mobile sync:
              </div>
              <div className="flex items-start gap-2.5 text-neutral-300">
                <span className="w-4 h-4 rounded-full bg-red-600 text-white flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">1</span>
                <span>On your PC, open <strong className="text-white font-mono bg-black/60 px-1.5 py-0.5 rounded">http://localhost:5000</strong> and sign into Google Drive.</span>
              </div>
              <div className="flex items-start gap-2.5 text-neutral-300">
                <span className="w-4 h-4 rounded-full bg-red-600 text-white flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">2</span>
                <span>Then tap <strong>"Sync with PC Session"</strong> below to stream seamlessly!</span>
              </div>
            </div>
          )}
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 mt-4">
            {(isMultiUser || isLocalhost) ? (
              <button
                type="button"
                onClick={handleGoogleLogin}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-lg shadow-red-950/40 cursor-pointer"
              >
                <LogIn className="w-4 h-4" />
                <span>Sign in with Google</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={async () => {
                  const res = await syncWithHost(true);
                  if (res.success) {
                    showToast('Successfully paired with PC Google Drive session!', 'success');
                  } else if (res.message) {
                    showToast(res.message, 'error');
                  }
                }}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-lg shadow-red-950/40 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Sync with PC Session</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsSettingsModalOpen(true)}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-[#14141b] hover:bg-[#1c1c26] border border-[#262634] text-neutral-300 text-xs sm:text-sm font-medium transition-colors cursor-pointer"
            >
              Configure Settings
            </button>
          </div>
        </section>
      )}

      {/* Session Expired Notice */}
      {isSessionExpired && !apiKey && (
        <section aria-label="Session Expired" className="bg-[#160d0d] border border-red-800/50 rounded-3xl p-6 sm:p-8 text-center max-w-xl mx-auto my-6 shadow-2xl">
          <div className="w-12 h-12 rounded-2xl bg-red-950/70 border border-red-800/50 text-red-400 flex items-center justify-center mx-auto mb-3">
            <RefreshCw className="w-6 h-6" />
          </div>
          <h2 className="text-base sm:text-lg font-bold text-white mb-1.5">
            Google Session Expired
          </h2>
          <p className="text-xs sm:text-sm text-neutral-300 mb-5 leading-relaxed">
            Google access tokens expire after 1 hour for security. Click below to refresh your connection and resume instant playback.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            {(isMultiUser || isLocalhost) ? (
              <button
                type="button"
                onClick={handleGoogleLogin}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-md shadow-red-950/40 cursor-pointer"
              >
                <LogIn className="w-4 h-4" />
                <span>Reconnect Google Account</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={async () => {
                  const res = await syncWithHost(true);
                  if (res.success) {
                    showToast('Successfully paired with PC Google Drive session!', 'success');
                  } else if (res.message) {
                    showToast(res.message, 'error');
                  }
                }}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-md shadow-red-950/40 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Sync with PC Session</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsSettingsModalOpen(true)}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-[#14141b] hover:bg-[#1c1c26] border border-[#262634] text-neutral-300 text-xs sm:text-sm font-medium transition-colors cursor-pointer"
            >
              Settings
            </button>
          </div>
        </section>
      )}

      {/* Upstream Error Notice */}
      {error && !isSessionExpired && (
        <div role="alert" className="bg-[#180e0e] border border-red-900/40 text-rose-200 rounded-2xl p-4 mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-red-500 shrink-0 mt-0.5" />
            <div className="text-xs sm:text-sm">
              <div className="font-semibold text-rose-300">Google Drive Notice</div>
              <div className="text-neutral-300 mt-0.5">{error}</div>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
            {error.includes('Google Drive API') && (
              <a
                href="https://console.cloud.google.com/apis/library/drive.googleapis.com"
                target="_blank"
                rel="noreferrer"
                className="px-3.5 py-1.5 bg-[#dc2626] hover:bg-[#b91c1c] rounded-lg text-xs font-bold text-white transition-colors"
              >
                Enable Drive API
              </a>
            )}
            <button
              type="button"
              onClick={refresh}
              className="px-3 py-1.5 bg-[#251010] hover:bg-[#321515] rounded-lg text-xs font-semibold text-white transition-colors cursor-pointer"
            >
              Retry
            </button>
          </div>
        </div>
      )}

      {/* Calm Skeleton Loading States */}
      {loading && (
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 min-[1900px]:grid-cols-6 gap-4 sm:gap-5 lg:gap-6">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((i) => (
            <div
              key={i}
              className="bg-[#0e0e13] border border-[#1b1b24] rounded-2xl overflow-hidden flex flex-col"
            >
              <div className="relative aspect-video w-full bg-[#08080b] overflow-hidden">
                <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/[0.04] to-transparent animate-shimmer" />
                <div className="absolute top-2.5 left-2.5 w-12 h-4 rounded-md bg-[#16161f]" />
                <div className="absolute bottom-2.5 right-2.5 w-14 h-4 rounded-md bg-[#16161f]" />
              </div>
              <div className="p-3.5 space-y-3 flex-1 flex flex-col justify-between">
                <div className="space-y-2">
                  <div className="h-4 bg-[#181822] rounded w-4/5" />
                  <div className="h-3 bg-[#13131b] rounded w-3/5" />
                </div>
                <div className="pt-2 border-t border-[#181822] flex items-center justify-between">
                  <div className="h-3 bg-[#15151e] rounded w-12" />
                  <div className="h-3 bg-[#15151e] rounded w-16" />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && !hasAnyItems && (
        <div className="text-center py-16 px-4">
          <div className="w-16 h-16 rounded-2xl bg-[#101015] text-neutral-500 flex items-center justify-center mx-auto mb-4 border border-[#20202c]">
            {searchQuery ? <SearchX className="w-8 h-8" /> : (isMultiUser && !user) ? <LogIn className="w-8 h-8 text-red-500" /> : <Film className="w-8 h-8" />}
          </div>
          <h3 className="text-base font-semibold text-neutral-200 mb-1">
            {searchQuery
              ? `No files matching "${searchQuery}"`
              : (isMultiUser && !user)
                ? 'Sign in to access your video library'
                : 'This directory has no video files'}
          </h3>
          <p className="text-xs text-neutral-400 max-w-sm mx-auto mb-4">
            {searchQuery
              ? 'Try searching with a different keyword, or clear the search input to view all files.'
              : (isMultiUser && !user)
                ? 'Connect your personal Google account to start streaming your private Google Drive videos.'
                : 'Add videos (.mp4, .mkv, .webm, .mov) or subdirectories to your Google Drive folder.'}
          </p>
          {searchQuery ? (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              className="px-4 py-2 rounded-xl bg-[#14141b] hover:bg-[#1a1a24] text-xs font-semibold text-neutral-200 border border-[#262634] transition-colors cursor-pointer"
            >
              Clear Search
            </button>
          ) : (isMultiUser && !user) ? (
            <button
              type="button"
              onClick={handleGoogleLogin}
              className="px-6 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs sm:text-sm font-bold inline-flex items-center gap-2 shadow-lg shadow-red-950/40 transition-all cursor-pointer"
            >
              <LogIn className="w-4 h-4" />
              <span>Sign in with Google</span>
            </button>
          ) : null}
        </div>
      )}

      {/* Folders Section (Collections) */}
      {!loading && sortedFolders.length > 0 && (
        <section aria-label="Collections and Folders" className="mb-8 sm:mb-10">
          <div className="flex items-center gap-2 mb-3.5">
            <Layers className="w-4 h-4 text-red-500" />
            <h2 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-neutral-300">
              Collections ({sortedFolders.length})
            </h2>
          </div>
          <VirtualizedGrid
            items={sortedFolders}
            estimatedRowHeight={290}
            minItemsForVirtualization={48}
            renderItem={(folder) => (
              <FolderCard
                key={folder.id}
                folder={folder}
                onNavigate={navigateToFolder}
              />
            )}
          />
        </section>
      )}

      {/* Videos Section */}
      {!loading && sortedFiles.length > 0 && (
        <section aria-label="Videos in Library">
          {sortedFolders.length > 0 && (
            <div className="flex items-center gap-2 mb-3.5">
              <Film className="w-4 h-4 text-red-500" />
              <h2 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-neutral-300">
                Videos ({sortedFiles.length})
              </h2>
            </div>
          )}
          <VirtualizedGrid
            items={sortedFiles}
            estimatedRowHeight={310}
            renderItem={(video) => (
              <VideoCard
                key={video.id}
                video={video}
                onPlay={onPlayVideo}
              />
            )}
          />

          {/* Continuation & Pagination State */}
          {hasMore && (
            <div className="flex flex-col items-center justify-center my-8 gap-3">
              <button
                type="button"
                onClick={loadMoreContent}
                disabled={loadingMore}
                className="px-6 py-3 rounded-2xl bg-[#14141d] hover:bg-[#1e1e2c] border border-[#262638] hover:border-[#383850] text-neutral-200 hover:text-white font-semibold text-sm transition-all flex items-center gap-2.5 shadow-lg disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${loadingMore ? 'animate-spin text-red-500' : 'text-neutral-400'}`} />
                <span>{loadingMore ? 'Loading more videos...' : 'Load More Videos'}</span>
              </button>
              <p className="text-xs text-neutral-500 font-mono">
                Loaded {sortedFiles.length} items • More items available in this folder
              </p>
              <div ref={sentinelRef} className="h-4 w-full" aria-hidden="true" />
            </div>
          )}
        </section>
      )}

      {/* When folder has subfolders but 0 direct videos */}
      {!loading && sortedFolders.length > 0 && sortedFiles.length === 0 && (
        <div className="text-center py-8 px-4 bg-[#0e0e13]/60 border border-[#1b1b24] rounded-2xl">
          <p className="text-xs text-neutral-400">
            No video files directly in this directory level. Click any collection above to browse its videos.
          </p>
        </div>
      )}
    </div>
  );
}

import React, { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import { useDrive } from '../context/DriveContext';
import { useTv } from '../tv/TvProvider';
import VideoCard from './VideoCard';
import FolderCard from './FolderCard';
import FolderBreadcrumb from './FolderBreadcrumb';
import FeaturedHero from './FeaturedHero';
import { getPairingNotice } from '../utils/pairingState';
import { getLibraryErrorMeta } from '../utils/authStatus';
import { isUnwatchedSort, LIBRARY_SORT_CHOICES as SORT_OPTIONS } from '../utils/librarySort';
import { isVideoWatched } from '../utils/history';
import {
  shouldMeasureGridLayout,
  measureRowStrideFromHeights,
  computeVirtualWindow
} from '../utils/virtualGridMetrics';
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

/** Sort choices come from utils/librarySort.js (LIBRARY_SORT_CHOICES) so the
 * library control, the Configuration page and the stored preference all use
 * the exact same values and labels. `longLabel` fills the desktop <select>;
 * `label` drives the TV cycle button, since a native select popup cannot be
 * reached by a TV remote. */

function computeColumns(width) {
  if (typeof width !== 'number') return 4;
  if (width >= 1900) return 6;
  if (width >= 1536) return 5;
  if (width >= 1024) return 4;
  if (width >= 768) return 3;
  if (width >= 640) return 2;
  return 1;
}

/** Waits for a grid item to render without polling the whole document. */
function waitForGridItem(gridElement, index, callback, timeoutMs = 400) {
  const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const attempt = () => {
    const found = gridElement.querySelector(`[data-tv-index="${index}"]`);
    if (found) {
      callback(found);
      return;
    }
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - started > timeoutMs) {
      callback(null);
      return;
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(attempt);
    else setTimeout(attempt, 16);
  };
  attempt();
}

function VirtualizedGrid({
  items,
  renderItem,
  itemKey = (item) => item.id,
  estimatedRowHeight = 310,
  overscanRows = 3,
  minItemsForVirtualization = 48,
  className = "grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-5 min-[1900px]:grid-cols-6 gap-4 sm:gap-5 lg:gap-6",
  gridRef,
  scopeName,
  tvKind = 'videos'
}) {
  const containerRef = useRef(null);
  const itemsGridRef = useRef(null);
  const lastMeasuredLayoutRef = useRef({ width: 0, columns: 0, height: 0 });
  const { engine, isTv } = useTv();
  const [measuredRowHeight, setMeasuredRowHeight] = useState(0);
  const [containerTop, setContainerTop] = useState(0);

  const [columns, setColumns] = useState(() => {
    if (typeof window === 'undefined') return 4;
    return computeColumns(window.innerWidth);
  });

  const [scrollY, setScrollY] = useState(() => (typeof window !== 'undefined' ? window.scrollY : 0));
  const [viewportHeight, setViewportHeight] = useState(() => (typeof window !== 'undefined' ? window.innerHeight : 800));

  // Mirrors used by the scroll handler so it can decide whether the rendered
  // row window actually changed without depending on render closures.
  const containerTopRef = useRef(0);
  const viewportHeightRef = useRef(viewportHeight);
  const windowRangeRef = useRef({ first: -1, last: -1 });

  // Refs mirror render state so the imperative TV controller never needs to be
  // re-registered (and focus never jumps) when the grid re-renders.
  const columnsRef = useRef(columns);
  const itemsRef = useRef(items);
  const rowHeightRef = useRef(estimatedRowHeight);
  columnsRef.current = columns;
  itemsRef.current = items;
  viewportHeightRef.current = viewportHeight;
  containerTopRef.current = containerTop;

  const updateContainerTop = useCallback(() => {
    if (containerRef.current) {
      const rect = containerRef.current.getBoundingClientRect();
      const nextTop = rect.top + window.scrollY;
      setContainerTop((previous) => (Math.abs(previous - nextTop) <= 0.5 ? previous : nextTop));
    }
  }, []);

  /**
   * Commit a scroll position only when the visible row range crosses a
   * boundary. Scrolling previously re-rendered the whole grid on every frame
   * even though the same rows stayed on screen.
   */
  const syncScrollWindow = useCallback(() => {
    const height = rowHeightRef.current || estimatedRowHeight;
    const columnsNow = columnsRef.current || 1;
    const { startRow: first, endRow: last } = computeVirtualWindow({
      scrollY: window.scrollY,
      containerTop: containerTopRef.current,
      viewportHeight: viewportHeightRef.current,
      rowHeight: height,
      columns: columnsNow,
      totalItems: itemsRef.current.length,
      overscanRows
    });
    const previous = windowRangeRef.current;
    if (previous.first === first && previous.last === last) return;
    windowRangeRef.current = { first, last };
    setScrollY(window.scrollY);
  }, [estimatedRowHeight, overscanRows]);

  useEffect(() => {
    let ticking = false;
    const handleScroll = () => {
      if (!ticking) {
        window.requestAnimationFrame(() => {
          syncScrollWindow();
          ticking = false;
        });
        ticking = true;
      }
    };

    const handleResize = () => {
      const cols = computeColumns(window.innerWidth);
      setColumns(cols);
      setViewportHeight(window.innerHeight);
      windowRangeRef.current = { first: -1, last: -1 };
      updateContainerTop();
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    window.addEventListener('resize', handleResize);

    return () => {
      window.removeEventListener('scroll', handleScroll);
      window.removeEventListener('resize', handleResize);
    };
  }, [syncScrollWindow, updateContainerTop]);

  const rowHeight = measuredRowHeight || estimatedRowHeight;
  rowHeightRef.current = rowHeight;

  const isVirtualized = items.length > Math.max(columns * 6, minItemsForVirtualization);

  // Measure the rendered row stride once per layout width/column change via
  // ResizeObserver on the persistent grid element rather than a ref callback
  // on the shifting first visible card. Measuring visibleItems[0] synchronously
  // during ref attachment caused a React #185 feedback loop whenever mixed card
  // heights caused startRow to oscillate across a row boundary.
  useEffect(() => {
    if (!isVirtualized || typeof ResizeObserver === 'undefined') {
      lastMeasuredLayoutRef.current = { width: 0, columns: 0, height: 0 };
      return undefined;
    }
    const gridEl = itemsGridRef.current;
    if (!gridEl) return undefined;

    const measure = () => {
      const width = gridEl.clientWidth;
      if (!shouldMeasureGridLayout({ width, columns, lastMeasured: lastMeasuredLayoutRef.current })) {
        return;
      }
      const heights = Array.from(gridEl.children, (child) => child.offsetHeight);
      const style = typeof window !== 'undefined' ? window.getComputedStyle(gridEl) : null;
      const rowGap = style ? (parseFloat(style.rowGap) || 0) : 0;
      const nextHeight = measureRowStrideFromHeights(heights, columns, rowGap);
      if (nextHeight <= 0) return;

      lastMeasuredLayoutRef.current = { width, columns, height: nextHeight };
      setMeasuredRowHeight((previous) => (Math.abs(nextHeight - previous) <= 6 ? previous : nextHeight));
    };

    const observer = new ResizeObserver(measure);
    observer.observe(gridEl);
    return () => observer.disconnect();
  }, [isVirtualized, columns]);

  // The grid's document offset only changes when content above it reflows.
  // Reading it in a layout effect keeps the render path free of
  // getBoundingClientRect() calls, which forced a synchronous layout whenever
  // the scroll window re-rendered.
  useLayoutEffect(() => {
    updateContainerTop();
  }, [updateContainerTop, isVirtualized, items.length, columns, viewportHeight]);

  // Re-anchor the rendered window when the grid's offset above the fold or
  // layout geometry changes (hero image load, folder breadcrumb, resize).
  useLayoutEffect(() => {
    windowRangeRef.current = { first: -1, last: -1 };
    syncScrollWindow();
  }, [containerTop, measuredRowHeight, columns, viewportHeight, syncScrollWindow]);

  // Attach the element that remote focus treats as the grid boundary.
  const setGridElement = useCallback((node) => {
    if (gridRef) gridRef.current = node;
  }, [gridRef]);

  /**
   * Imperative API consumed by the TV focus engine when D-pad movement targets
   * a row that is outside the rendered window. It scrolls instantly, lets the
   * grid render that row, and only then focuses the card.
   */
  useEffect(() => {
    if (!isTv || !engine) return undefined;
    const gridElement = containerRef.current;
    if (!gridElement) return undefined;
    const gridApi = engine();
    if (!gridApi) return undefined;

    const controller = {
      get columns() {
        return columnsRef.current;
      },
      get count() {
        return itemsRef.current.length;
      },
      ensureIndexVisible(index, done) {
        const node = containerRef.current;
        if (!node) {
          done?.({ element: null });
          return;
        }
        const grid = node.closest('[data-tv-grid]') || node;
        const existing = grid.querySelector(`[data-tv-index="${index}"]`);
        if (existing) {
          done?.({ element: existing });
          return;
        }
        gridApi.pendingGridMoves = (gridApi.pendingGridMoves || 0) + 1;
        const finish = (element) => {
          gridApi.pendingGridMoves = Math.max(0, (gridApi.pendingGridMoves || 1) - 1);
          done?.({ element });
        };
        const cols = columnsRef.current;
        const row = Math.floor(index / cols);
        const height = rowHeightRef.current;
        const rect = grid.getBoundingClientRect();
        const absoluteTop = rect.top + window.scrollY;
        const targetY = absoluteTop + row * height;
        const headerOffset = gridApi.headerOffset?.() || 0;
        const desired = Math.max(0, targetY - headerOffset - Math.min(160, window.innerHeight * 0.18));
        const needsScroll = targetY < window.scrollY + headerOffset || targetY + height > window.scrollY + window.innerHeight;
        if (needsScroll && Math.abs(window.scrollY - desired) > 4) {
          window.scrollBy({ top: desired - window.scrollY, behavior: 'auto' });
        }
        waitForGridItem(grid, index, finish);
      }
    };
    return gridApi.registerGrid(gridElement, controller);
  }, [isTv, engine, isVirtualized, items.length]);

  // For collections below the threshold, render a standard stable grid without
  // spacer calculations; virtualization only exists for large libraries.
  if (!isVirtualized) {
    return (
      <div
        ref={(node) => {
          containerRef.current = node;
          setGridElement(node);
        }}
        data-tv-grid={tvKind}
        data-tv-scope={scopeName}
        className={className}
      >
        {items.map((item, idx) => (
          <React.Fragment key={itemKey(item) || idx}>
            {renderItem(item, idx)}
          </React.Fragment>
        ))}
      </div>
    );
  }

  const {
    startIndex,
    endIndex,
    topSpacerHeight,
    bottomSpacerHeight
  } = computeVirtualWindow({
    scrollY,
    containerTop,
    viewportHeight,
    rowHeight,
    columns,
    totalItems: items.length,
    overscanRows
  });

  const visibleItems = items.slice(startIndex, endIndex);

  return (
    <div
      ref={(node) => {
        containerRef.current = node;
        setGridElement(node);
      }}
      data-tv-grid={tvKind}
      data-tv-scope={scopeName}
      className="relative w-full"
    >
      {topSpacerHeight > 0 && (
        <div style={{ height: `${topSpacerHeight}px` }} aria-hidden="true" />
      )}
      <div ref={itemsGridRef} className={className}>
        {visibleItems.map((item, idx) => (
          <div key={itemKey(item) || (startIndex + idx)}>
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
    user,
    userRole,
    inviteCode,
    setInviteCode,
    authConfig,
    authExpired,
    sessionChecked,
    sessionError,
    authError,
    clearAuthError,
    libraryAvailable,
    libraryState,
    libraryMessage,
    libraryOwnerActionRequired,
    libraryAction,
    reconnectLibrary
  } = useDrive();
  const { isTv, engine } = useTv();

  const isProductionHost = typeof window !== 'undefined' && (
    window.location.hostname === 'errorrtube.in' || window.location.hostname.endsWith('.errorrtube.in')
  );
  const isMultiUserEffective = isMultiUser || isProductionHost;

  const [activeTab, setActiveTab] = useState('all');
  const [inviteInput, setInviteInput] = useState(inviteCode || '');
  const sentinelRef = useRef(null);
  const videosGridRef = useRef(null);
  const pendingPaginationFocusRef = useRef(-1);
  const pairingNotice = getPairingNotice(pairingState, networkInfo?.lanUrl);

  useEffect(() => {
    setInviteInput(inviteCode || '');
  }, [inviteCode]);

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
      return hist && hist.progress > 0 && !isVideoWatched(hist);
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
    const unwatchedSort = isUnwatchedSort(sortBy);
    return (files || []).filter((video) => {
      if (activeTab === 'continue') {
        const hist = watchHistory?.[video.id];
        return hist && hist.progress > 0 && !isVideoWatched(hist);
      }
      if (activeTab === 'favorites') {
        return safeFavs.includes(video.id);
      }
      // The Unwatched orders show only videos the CURRENT account has not
      // watched, using this account's own watch history and the app-wide
      // watched definition (watched flag, >=90% progress, or the final 15s).
      // Folders never appear here, so no folder can be hidden for lacking a
      // watch-history entry.
      if (unwatchedSort) {
        return !isVideoWatched(watchHistory?.[video.id]);
      }
      return true;
    });
  }, [files, activeTab, watchHistory, favorites, sortBy]);

  const sortedFolders = sortItems ? sortItems(filteredFolders, sortBy) : filteredFolders;
  const sortedFiles = sortItems ? sortItems(filteredFiles, sortBy) : filteredFiles;

  const hasAnyItems = sortedFolders.length > 0 || sortedFiles.length > 0;
  const showSignedOutGate = isMultiUserEffective && !user;
  const showCheckingSession = showSignedOutGate && !sessionChecked;
  const libraryMeta = getLibraryErrorMeta({
    isMultiUser: isMultiUserEffective,
    userRole,
    libraryAvailable,
    libraryState,
    libraryAction,
    libraryMessage,
    error
  });

  // Remote pagination: load more, then put focus on the first newly appended
  // card instead of leaving it on a button far above the new content.
  const handleLoadMore = useCallback(() => {
    pendingPaginationFocusRef.current = sortedFiles.length;
    loadMoreContent();
  }, [loadMoreContent, sortedFiles.length]);

  useEffect(() => {
    if (!isTv || loadingMore) return;
    const target = pendingPaginationFocusRef.current;
    if (target < 0 || sortedFiles.length <= target) return;
    pendingPaginationFocusRef.current = -1;
    const gridApi = engine();
    const grid = videosGridRef.current;
    if (!gridApi || !grid) return;
    gridApi.focusGridIndex(grid, target);
  }, [isTv, loadingMore, sortedFiles.length, engine]);

  return (
    <div data-tv-scope="library" className={`max-w-[1920px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-8`}>
      {/* Folder Navigation Trail */}
      {!showSignedOutGate && <FolderBreadcrumb />}

      {/* Restrained Cinematic Featured Spotlight (Only appears if a genuine video candidate exists) */}
      {!showSignedOutGate && !loading && (
        <FeaturedHero onPlayVideo={onPlayVideo} activeTab={activeTab} />
      )}

      {/* Library Controls Bar */}
      {!showSignedOutGate && (
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 sm:gap-5 mb-6 sm:mb-8">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-rf-ink flex items-center gap-2.5">
            <HardDrive className="w-5 h-5 text-rf-accent shrink-0" />
            <span>Library Collection</span>
            <span className="text-[11px] px-2.5 py-0.5 rounded-full bg-rf-surface text-rf-muted font-mono font-medium border border-rf-line shrink-0">
              {loading
                ? 'Loading…'
                : (error || (isMultiUserEffective && !libraryAvailable && !hasAnyItems))
                  ? 'Unavailable'
                  : (
                    <>
                      {sortedFiles.length} {sortedFiles.length === 1 ? 'video' : 'videos'}
                      {sortedFolders.length > 0 && ` • ${sortedFolders.length} ${sortedFolders.length === 1 ? 'collection' : 'collections'}`}
                    </>
                  )}
            </span>
          </h1>
          <p className="text-xs sm:text-sm text-rf-muted mt-0.5">
            Personal high-definition streaming directly from Google Drive
          </p>
        </div>

        {/* Tab Filters, Sort & Refresh */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:pb-0 no-scrollbar max-w-full sm:flex-wrap" data-tv-scope="filters">
          {/* Segmented Filter Chips */}
          <div className="flex items-center bg-rf-surface p-1 rounded-xl border border-rf-line text-xs font-semibold shrink-0" data-tv-wrap="horizontal">
            <button
              type="button"
              onClick={() => setActiveTab('all')}
              aria-pressed={activeTab === 'all'}
              className={`px-3 py-1.5 rounded-lg transition-all whitespace-nowrap flex items-center gap-1.5 cursor-pointer ${
                activeTab === 'all'
                  ? 'bg-rf-accent text-rf-ink shadow-sm'
                  : 'text-rf-muted hover:text-rf-ink'
              }`}
            >
              <span>All</span>
              <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${activeTab === 'all' ? 'bg-rf-page/30 text-rf-ink' : 'bg-rf-surface text-rf-muted'}`}>
                {files.length}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('continue')}
              aria-pressed={activeTab === 'continue'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer ${
                activeTab === 'continue'
                  ? 'bg-rf-accent text-rf-ink shadow-sm'
                  : 'text-rf-muted hover:text-rf-ink'
              }`}
            >
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>Continue</span>
              {continueCount > 0 && (
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${activeTab === 'continue' ? 'bg-rf-page/30 text-rf-ink' : 'bg-rf-surface text-rf-muted'}`}>
                  {continueCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('favorites')}
              aria-pressed={activeTab === 'favorites'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg transition-all whitespace-nowrap cursor-pointer ${
                activeTab === 'favorites'
                  ? 'bg-rf-accent text-rf-ink shadow-sm'
                  : 'text-rf-muted hover:text-rf-ink'
              }`}
            >
              <Star className="w-3.5 h-3.5 shrink-0" />
              <span>Favorites</span>
              {favoritesCount > 0 && (
                <span className={`text-[10px] px-1.5 py-0.2 rounded-full font-mono ${activeTab === 'favorites' ? 'bg-rf-page/30 text-rf-ink' : 'bg-rf-surface text-rf-muted'}`}>
                  {favoritesCount}
                </span>
              )}
            </button>
          </div>

          {/* Sort By Option */}
          <div className="flex items-center gap-1.5 bg-rf-surface px-2.5 py-1.5 rounded-xl border border-rf-line hover:border-rf-accent/40 transition-colors shrink-0">
            <ArrowUpDown className="w-3.5 h-3.5 text-rf-accent shrink-0" />
            <label htmlFor="sort-select" className={`text-xs text-rf-muted font-medium whitespace-nowrap ${isTv ? 'hidden' : 'hidden sm:inline'}`}>Sort:</label>
            {isTv ? (
              <button
                type="button"
                onClick={() => {
                  const index = SORT_OPTIONS.findIndex((option) => option.value === sortBy);
                  const next = SORT_OPTIONS[(index + 1) % SORT_OPTIONS.length];
                  setSortBy(next.value);
                }}
                aria-label={`Sort library: ${SORT_OPTIONS.find((option) => option.value === sortBy)?.label || 'Date added, newest first'}. Activate to change.`}
                className="bg-transparent text-xs font-semibold text-rf-ink hover:text-rf-ink cursor-pointer pr-1 whitespace-nowrap"
              >
                {SORT_OPTIONS.find((option) => option.value === sortBy)?.label || 'Newest'}
              </button>
            ) : (
              <select
                id="sort-select"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value)}
                aria-label="Sort library files"
                className="bg-transparent text-xs font-semibold text-rf-ink hover:text-rf-ink focus:outline-none cursor-pointer pr-1"
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value} className="bg-rf-surface text-rf-ink">
                    {option.longLabel}
                  </option>
                ))}
              </select>
            )}
          </div>

          {/* Refresh Library */}
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            title="Refresh Google Drive files"
            aria-label="Refresh library"
            className="p-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink border border-rf-line transition-colors disabled:opacity-50 shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-rf-accent' : ''}`} />
          </button>
        </div>
      </div>
      )}

      {/* Legacy Host-Pairing Notice (Only shown in single-user mode for un-paired remote browsers) */}
      {!isMultiUserEffective && !isLocalhost && !isPaired && !loading && (
        <section role={pairingState === 'claiming' || pairingState === 'checking' ? 'status' : 'alert'} aria-live="polite" className="bg-[#160d0d] border border-rf-accent/40 rounded-3xl p-6 text-center max-w-xl mx-auto my-6 shadow-2xl">
          <div className="w-12 h-12 rounded-2xl bg-rf-accent/10 border border-rf-accent/40 text-rf-accent flex items-center justify-center mx-auto mb-3">
            {pairingState === 'claiming' || pairingState === 'checking'
              ? <RefreshCw className="w-6 h-6 animate-spin" />
              : <ShieldCheck className="w-6 h-6" />}
          </div>
          <h2 className="text-base sm:text-lg font-bold text-rf-ink mb-1.5">{pairingNotice.title}</h2>
          <p className="text-xs sm:text-sm text-rf-muted leading-relaxed">{pairingNotice.message}</p>
          {!pairingNotice.busy && !['server-unreachable', 'tunnel-unavailable'].includes(pairingState) && (
            <p className="text-[11px] text-rf-muted mt-3">The unused link stays valid only while the host server remains running. After pairing, this browser’s device session is permanent.</p>
          )}
        </section>
      )}

      {/* Multi-user initial session verification state */}
      {showCheckingSession && !loading && (
        <section data-nosnippet aria-label="Checking session" className="bg-rf-surface border border-rf-line rounded-3xl p-6 sm:p-10 text-center max-w-xl mx-auto my-10 shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-rf-accent/10 border border-rf-accent/40 text-rf-accent flex items-center justify-center mx-auto mb-4">
            <RefreshCw className="w-7 h-7 animate-spin" />
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-rf-ink mb-2">Checking your session</h2>
          <p className="text-xs sm:text-sm text-rf-muted leading-relaxed">
            Verifying your account session and shared library status with the server…
          </p>
        </section>
      )}

      {/* Multi-user sign-in / invitation gate */}
      {isMultiUserEffective && !user && sessionChecked && !loading && (
        <section data-nosnippet aria-label="Sign in to errorrTube" className="bg-rf-surface border border-rf-line rounded-3xl p-6 sm:p-10 text-center max-w-xl mx-auto my-10 shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-rf-accent/10 border border-rf-accent/40 text-rf-accent flex items-center justify-center mx-auto mb-4">
            <ShieldCheck className="w-7 h-7" />
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-rf-ink mb-2">
            {authConfig?.ownerSetupRequired ? 'Owner setup required' : authExpired ? 'Your session expired' : 'Sign in to errorrTube'}
          </h2>
          <p className="text-xs sm:text-sm text-rf-muted mb-5 leading-relaxed">
            {authConfig?.ownerSetupRequired
              ? 'The server owner must complete first-time Google sign-in before others can stream. If you are the owner, sign in with the Google account configured on the server.'
              : authExpired
                ? 'Your browser session was revoked or expired. Sign in again to continue. Other devices stay signed in.'
                : authConfig?.requiresInvite
                  ? 'Sign in with your invited Google account to access the shared video library.'
                  : 'Sign in directly with your Google account to access the shared video library. Each user has their own private watch history and preferences.'}
          </p>

          {authError && (
            <div role="alert" className="mb-4 rounded-xl border border-rf-accent/50 bg-[#180e0e] px-3.5 py-2.5 text-left text-xs text-rose-200 flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-rf-accent shrink-0 mt-0.5" />
                <span>{authError}</span>
              </div>
              <button
                type="button"
                onClick={clearAuthError}
                className="text-[11px] font-semibold text-rf-muted hover:text-rf-ink shrink-0 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {sessionError && (
            <div role="alert" className="mb-4 rounded-xl border border-amber-700/60 bg-amber-950/30 px-3.5 py-2.5 text-left text-xs text-amber-200 flex items-center justify-between gap-3">
              <span>{sessionError}</span>
              <button
                type="button"
                onClick={() => syncWithHost(true)}
                className="px-2.5 py-1 rounded-lg bg-amber-600/30 hover:bg-amber-600/50 text-[11px] font-semibold text-amber-100 shrink-0 cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          {authConfig && authConfig.googleOAuthConfigured === false && (
            <div className="mb-4 rounded-xl border border-amber-800/50 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
              Google sign-in is not configured on this server yet. Set matching GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in server configuration and restart.
            </div>
          )}

          {authConfig && authConfig.googleOAuthConfigured !== false && authConfig.oauthRedirectConfigured === false && (
            <div className="mb-4 rounded-xl border border-amber-800/50 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
              Server OAuth redirect URI configuration does not match the active origin. Check PUBLIC_ORIGIN and GOOGLE_REDIRECT_URI.
            </div>
          )}

          {!libraryAvailable && libraryState !== 'unknown' && (
            <div className="mb-4 rounded-xl border border-amber-800/50 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
              {libraryMessage || 'The owner’s shared Google Drive library is not connected yet. Sign in first; only the owner can connect or repair the shared Drive source.'}
            </div>
          )}

          {authConfig?.requiresInvite && (
            <div className="mb-4 text-left">
              <label htmlFor="invite-code-input" className="block text-[11px] font-bold uppercase tracking-wider text-rf-muted mb-1.5">
                Invitation link or code (optional)
              </label>
              <input
                id="invite-code-input"
                type="text"
                value={inviteInput}
                onChange={(event) => {
                  const value = event.target.value;
                  setInviteInput(value);
                  setInviteCode(value);
                }}
                placeholder="https://errorrtube.in/?invite=… or inv_…"
                autoComplete="off"
                spellCheck="false"
                className="w-full bg-rf-page text-xs sm:text-sm rounded-xl px-3.5 py-2.5 border border-rf-line text-rf-ink placeholder-rf-muted/60 focus:outline-none focus:border-rf-accent focus:ring-1 focus:ring-rf-accent/60"
              />
            </div>
          )}

          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 mt-5">
            <button
              type="button"
              onClick={() => handleGoogleLogin(inviteInput)}
              disabled={authConfig?.googleOAuthConfigured === false}
              className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 disabled:opacity-50 disabled:cursor-not-allowed text-rf-ink text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-lg shadow-rf-accent/20 cursor-pointer"
            >
              <LogIn className="w-4 h-4" />
              <span>Sign in with Google</span>
            </button>
            <button
              type="button"
              onClick={() => setIsSettingsModalOpen(true)}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-muted text-xs sm:text-sm font-medium transition-colors cursor-pointer"
            >
              Account &amp; sessions
            </button>
          </div>
        </section>
      )}

      {/* Legacy single-user Drive / pairing state */}
      {!isMultiUserEffective && !isDriveConnected && !loading && !hasAnyItems && (
        <section aria-label="Connect Google Drive" className="bg-rf-surface border border-rf-line rounded-3xl p-6 sm:p-10 text-center max-w-xl mx-auto my-10 shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-rf-accent/10 border border-rf-accent/40 text-rf-accent flex items-center justify-center mx-auto mb-4">
            <HardDrive className="w-7 h-7" />
          </div>
          <h2 className="text-lg sm:text-xl font-bold text-rf-ink mb-2">
            {isLocalhost ? 'Connect Your Personal Drive' : 'Sync Phone with PC Library'}
          </h2>
          {isLocalhost ? (
            <p className="text-xs sm:text-sm text-rf-muted mb-6 leading-relaxed">
              Connect your Google Drive to stream your private movie and video library directly over local Wi-Fi with high fidelity and zero cloud fees.
            </p>
          ) : (
            <div className="bg-rf-surface border border-rf-line rounded-2xl p-4 text-left my-4 text-xs text-rf-muted space-y-2.5">
              <div className="font-bold text-xs uppercase tracking-wider text-rf-accent flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-rf-accent" />
                Two-step mobile sync:
              </div>
              <div className="flex items-start gap-2.5 text-rf-muted">
                <span className="w-4 h-4 rounded-full bg-rf-accent text-rf-ink flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">1</span>
                <span>On your PC, open <strong className="text-rf-ink font-mono bg-rf-page/60 px-1.5 py-0.5 rounded">http://localhost:5000</strong> and sign into Google Drive.</span>
              </div>
              <div className="flex items-start gap-2.5 text-rf-muted">
                <span className="w-4 h-4 rounded-full bg-rf-accent text-rf-ink flex items-center justify-center font-bold text-[10px] shrink-0 mt-0.5">2</span>
                <span>Then tap <strong>"Sync with PC Session"</strong> below to stream seamlessly!</span>
              </div>
            </div>
          )}
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 mt-4">
            {isLocalhost ? (
              <button
                type="button"
                onClick={handleGoogleLogin}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-lg shadow-rf-accent/20 cursor-pointer"
              >
                <LogIn className="w-4 h-4" />
                <span>Connect Google Drive</span>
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
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-lg shadow-rf-accent/20 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Sync with PC Session</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsSettingsModalOpen(true)}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-muted text-xs sm:text-sm font-medium transition-colors cursor-pointer"
            >
              Configure Settings
            </button>
          </div>
        </section>
      )}

      {/* Session Expired Notice */}
      {isSessionExpired && !apiKey && (
        <section aria-label="Session Expired" className="bg-[#160d0d] border border-rf-accent/40 rounded-3xl p-6 sm:p-8 text-center max-w-xl mx-auto my-6 shadow-2xl">
          <div className="w-12 h-12 rounded-2xl bg-rf-accent/10 border border-rf-accent/40 text-rf-accent flex items-center justify-center mx-auto mb-3">
            <RefreshCw className="w-6 h-6" />
          </div>
          <h2 className="text-base sm:text-lg font-bold text-rf-ink mb-1.5">
            Google Session Expired
          </h2>
          <p className="text-xs sm:text-sm text-rf-muted mb-5 leading-relaxed">
            Google access tokens expire after 1 hour for security. Click below to refresh your connection and resume instant playback.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            {(isMultiUser || isLocalhost) ? (
              <button
                type="button"
                onClick={handleGoogleLogin}
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-md shadow-rf-accent/20 cursor-pointer"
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
                className="w-full sm:w-auto px-6 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs sm:text-sm font-bold flex items-center justify-center gap-2 transition-all shadow-md shadow-rf-accent/20 cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" />
                <span>Sync with PC Session</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setIsSettingsModalOpen(true)}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-muted text-xs sm:text-sm font-medium transition-colors cursor-pointer"
            >
              Settings
            </button>
          </div>
        </section>
      )}

      {/* Signed-in Auth / Reconnect Callback Notice */}
      {!showSignedOutGate && authError && (
        <div role="alert" className="bg-[#180e0e] border border-rf-accent/40 text-rose-200 rounded-2xl p-4 mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-rf-accent shrink-0 mt-0.5" />
            <div className="text-xs sm:text-sm">
              <div className="font-semibold text-rose-300">Google Authorization Notice</div>
              <div className="text-rf-muted mt-0.5">{authError}</div>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-auto shrink-0">
            {isMultiUserEffective && userRole === 'owner' && (
              <button
                type="button"
                onClick={reconnectLibrary}
                className="px-3 py-1.5 bg-rf-accent hover:bg-rf-accent/85 rounded-lg text-xs font-semibold text-rf-ink transition-colors cursor-pointer"
              >
                Reconnect Google Drive
              </button>
            )}
            <button
              type="button"
              onClick={clearAuthError}
              className="px-3 py-1.5 bg-rf-raised hover:bg-rf-surface border border-rf-line rounded-lg text-xs font-medium text-rf-muted hover:text-rf-ink transition-colors cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Upstream Error Notice */}
      {!showSignedOutGate && error && !isSessionExpired && (
        <div role="alert" className="bg-[#180e0e] border border-rf-accent/40 text-rose-200 rounded-2xl p-4 mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-lg">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-rf-accent shrink-0 mt-0.5" />
            <div className="text-xs sm:text-sm">
              <div className="font-semibold text-rose-300">{libraryMeta.title}</div>
              <div className="text-rf-muted mt-0.5">{libraryMeta.message}</div>
              {libraryMeta.showEncryptionRecoveryHint && (
                <div className="text-[11px] text-amber-200/90 mt-1.5">
                  To recover the existing grant without losing it, verify <code>TOKEN_ENCRYPTION_KEY</code> (or <code>DATA_DIR/.secret.key</code>) and restart the server, or reconnect Google Drive to issue a new encrypted refresh token.
                </div>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 self-end sm:self-auto shrink-0">
            {libraryMeta.showReconnectButton && (
              <button
                type="button"
                onClick={reconnectLibrary}
                className="px-3.5 py-1.5 bg-rf-accent hover:bg-rf-accent/85 rounded-lg text-xs font-bold text-rf-ink inline-flex items-center gap-1.5 transition-colors cursor-pointer shadow-md shadow-rf-accent/20"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Reconnect Google Drive</span>
              </button>
            )}
            {isMultiUserEffective && userRole === 'owner' && !libraryAvailable && (
              <button
                type="button"
                onClick={() => setIsSettingsModalOpen(true)}
                className="px-3 py-1.5 bg-rf-raised hover:bg-rf-raised border border-rf-line rounded-lg text-xs font-semibold text-rf-ink transition-colors cursor-pointer"
              >
                Open Settings
              </button>
            )}
            {error.includes('Google Drive API') && (
              <a
                href="https://console.cloud.google.com/apis/library/drive.googleapis.com"
                target="_blank"
                rel="noreferrer"
                className="px-3.5 py-1.5 bg-rf-accent hover:bg-rf-accent/85 rounded-lg text-xs font-bold text-rf-ink transition-colors"
              >
                Enable Drive API
              </a>
            )}
            <button
              type="button"
              onClick={refresh}
              className="px-3 py-1.5 bg-rf-accent hover:bg-rf-accent/85 rounded-lg text-xs font-semibold text-rf-ink transition-colors cursor-pointer"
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
              className="bg-rf-surface border border-rf-line rounded-2xl overflow-hidden flex flex-col"
            >
              <div className="relative aspect-video w-full bg-rf-page overflow-hidden">
                <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/[0.04] to-transparent animate-shimmer" />
                <div className="absolute top-2.5 left-2.5 w-12 h-4 rounded-md bg-rf-surface" />
                <div className="absolute bottom-2.5 right-2.5 w-14 h-4 rounded-md bg-rf-surface" />
              </div>
              <div className="p-3.5 space-y-3 flex-1 flex flex-col justify-between">
                <div className="space-y-2">
                  <div className="h-4 bg-rf-surface rounded w-4/5" />
                  <div className="h-3 bg-rf-surface rounded w-3/5" />
                </div>
                <div className="pt-2 border-t border-rf-line flex items-center justify-between">
                  <div className="h-3 bg-rf-surface rounded w-12" />
                  <div className="h-3 bg-rf-surface rounded w-16" />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!showSignedOutGate && !loading && !error && !isSessionExpired && !hasAnyItems && (isMultiUserEffective ? Boolean(user) : (isDriveConnected && (isLocalhost || isPaired))) && (
        <div className="text-center py-16 px-4">
          <div className="w-16 h-16 rounded-2xl bg-rf-surface text-rf-muted/80 flex items-center justify-center mx-auto mb-4 border border-rf-line">
            {searchQuery ? <SearchX className="w-8 h-8" /> : <Film className="w-8 h-8" />}
          </div>
          <h3 className="text-base font-semibold text-rf-ink mb-1">
            {searchQuery
              ? `No files matching "${searchQuery}"`
              : 'This directory has no video files'}
          </h3>
          <p className="text-xs text-rf-muted max-w-sm mx-auto mb-4">
            {searchQuery
              ? 'Try searching with a different keyword, or clear the search input to view all files.'
              : 'Add videos (.mp4, .mkv, .webm, .mov) or subdirectories to your Google Drive folder.'}
          </p>
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              data-tv-autofocus="true"
              className="px-4 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-xs font-semibold text-rf-ink border border-rf-line transition-colors cursor-pointer"
            >
              Clear Search
            </button>
          )}
        </div>
      )}

      {/* Folders Section (Collections) */}
      {!loading && sortedFolders.length > 0 && (
        <section aria-label="Collections and Folders" data-tv-scope="collections" className="mb-8 sm:mb-10">
          <div className="flex items-center gap-2 mb-3.5">
            <Layers className="w-4 h-4 text-rf-accent" />
            <h2 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-rf-muted">
              Collections ({sortedFolders.length})
            </h2>
          </div>
          <VirtualizedGrid
            items={sortedFolders}
            estimatedRowHeight={290}
            minItemsForVirtualization={48}
            scopeName="collections-grid"
            tvKind="collections"
            renderItem={(folder, index) => (
              <FolderCard
                key={folder.id}
                folder={folder}
                tvIndex={index}
                onNavigate={navigateToFolder}
              />
            )}
          />
        </section>
      )}

      {/* Videos Section */}
      {!loading && sortedFiles.length > 0 && (
        <section aria-label="Videos in Library" data-tv-scope="videos">
          {sortedFolders.length > 0 && (
            <div className="flex items-center gap-2 mb-3.5">
              <Film className="w-4 h-4 text-rf-accent" />
              <h2 className="text-xs sm:text-sm font-bold uppercase tracking-wider text-rf-muted">
                Videos ({sortedFiles.length})
              </h2>
            </div>
          )}
          <VirtualizedGrid
            items={sortedFiles}
            estimatedRowHeight={310}
            gridRef={videosGridRef}
            scopeName="videos-grid"
            tvKind="videos"
            renderItem={(video, index) => (
              <VideoCard
                key={video.id}
                video={video}
                tvIndex={index}
                onPlay={onPlayVideo}
              />
            )}
          />

          {/* Continuation & Pagination State */}
          {hasMore && (
            <div className="flex flex-col items-center justify-center my-8 gap-3">
              <button
                type="button"
                onClick={handleLoadMore}
                disabled={loadingMore}
                data-tv-pagination="true"
                className="px-6 py-3 rounded-2xl bg-rf-surface hover:bg-rf-raised border border-rf-line hover:border-rf-accent/40 text-rf-ink hover:text-rf-ink font-semibold text-sm transition-all flex items-center gap-2.5 shadow-lg disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${loadingMore ? 'animate-spin text-rf-accent' : 'text-rf-muted'}`} />
                <span>{loadingMore ? 'Loading more videos...' : 'Load More Videos'}</span>
              </button>
              <p className="text-xs text-rf-muted/80 font-mono">
                Loaded {sortedFiles.length} items • More items available in this folder
              </p>
              <div ref={sentinelRef} className="h-4 w-full" aria-hidden="true" />
            </div>
          )}
        </section>
      )}

      {/* When folder has subfolders but 0 direct videos */}
      {!loading && sortedFolders.length > 0 && sortedFiles.length === 0 && (
        <div className="text-center py-8 px-4 bg-rf-surface border border-rf-line rounded-2xl">
          <p className="text-xs text-rf-muted">
            No video files directly in this directory level. Click any collection above to browse its videos.
          </p>
        </div>
      )}
    </div>
  );
}

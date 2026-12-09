import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDrive } from '../context/DriveContext';
import { useTvTrap } from '../tv/TvProvider';
import { buildVideoThumbnailUrl } from '../utils/helpers';
import {
  buildHistoryPlaybackVideo,
  formatWatchTime,
  getWatchProgressLabel,
  getWatchProgressPercent,
  groupHistoryByDay
} from '../utils/history';
import { ArrowLeft, Check, Clock3, Film, History as HistoryIcon, Play, RefreshCw, TriangleAlert } from 'lucide-react';

function HistoryThumbnail({ fileId }) {
  const [failed, setFailed] = useState(false);
  const url = buildVideoThumbnailUrl({ id: fileId });

  if (!url || failed) {
    return (
      <div className="absolute inset-0 flex items-center justify-center bg-rf-surface">
        <Film className="w-6 h-6 text-rf-muted/40" aria-hidden="true" />
      </div>
    );
  }

  return (
    <img
      src={url}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className="absolute inset-0 h-full w-full object-cover"
    />
  );
}

function HistoryRow({ entry, onPlay }) {
  const percent = getWatchProgressPercent(entry);
  const title = entry.title || 'Untitled video';

  return (
    <button
      type="button"
      onClick={() => onPlay(entry)}
      data-tv-item-id={`history-${entry.id}`}
      aria-label={`Play ${title}, ${getWatchProgressLabel(entry)}`}
      className="group flex w-full items-stretch gap-3 rounded-2xl border border-transparent p-2 text-left transition-colors hover:border-rf-accent/40 hover:bg-rf-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 focus-visible:border-transparent sm:gap-4"
    >
      <div className="relative aspect-video w-32 shrink-0 overflow-hidden rounded-xl bg-rf-surface sm:w-44 md:w-52">
        <HistoryThumbnail fileId={entry.id} />
        <div className="absolute inset-x-0 bottom-0 h-1 bg-rf-ink/20">
          <div className="h-full bg-rf-accent" style={{ width: `${percent}%` }} />
        </div>
        {entry.watched && (
          <span className="absolute right-1.5 top-1.5 inline-flex items-center gap-1 rounded-md bg-rf-page/75 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300 backdrop-blur-sm">
            <Check className="w-3 h-3" aria-hidden="true" />
            Watched
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1 py-0.5">
        <p className="line-clamp-2 break-words text-sm font-semibold leading-snug text-rf-ink">{title}</p>
        <p className="mt-1 text-[11px] text-rf-muted sm:text-xs">
          {formatWatchTime(entry.updatedAt)}
          <span className="mx-1.5 text-rf-muted/60" aria-hidden="true">•</span>
          {getWatchProgressLabel(entry)}
        </p>
        <span className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-rf-accent opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100">
          <Play className="w-3 h-3 fill-current" aria-hidden="true" />
          Play
        </span>
      </div>
    </button>
  );
}

export default function HistoryModal() {
  const {
    isHistoryOpen,
    setIsHistoryOpen,
    recentHistory,
    recentHistoryStatus,
    recentHistoryTruncated,
    fetchRecentHistory,
    setActiveVideo,
    setIsPlayerMinimized
  } = useDrive();
  const dialogRef = useRef(null);
  const closeButtonRef = useRef(null);

  const close = useCallback((restoreFocus = false) => {
    if (window.location.hash === '#history') {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    setIsHistoryOpen(false);
    if (restoreFocus) {
      setTimeout(() => {
        const trigger = document.getElementById('account-menu-trigger');
        if (trigger) trigger.focus({ preventScroll: true });
      }, 0);
    }
  }, [setIsHistoryOpen]);

  useEffect(() => {
    if (!isHistoryOpen) return undefined;
    fetchRecentHistory();
    window.history.pushState({ modal: 'history' }, '', '#history');

    const onPopState = () => setIsHistoryOpen(false);
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(true);
      }
    };
    const focusTimer = setTimeout(() => closeButtonRef.current?.focus(), 30);

    window.addEventListener('popstate', onPopState);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('popstate', onPopState);
      document.removeEventListener('keydown', onKeyDown);
      if (window.location.hash === '#history') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    };
  }, [isHistoryOpen, fetchRecentHistory, setIsHistoryOpen, close]);

  useTvTrap(dialogRef, Boolean(isHistoryOpen), () => close(true));

  const groups = groupHistoryByDay(recentHistory);

  const handlePlay = (entry) => {
    const video = buildHistoryPlaybackVideo(entry);
    if (!video) return;
    close();
    setActiveVideo(video);
    setIsPlayerMinimized(false);
  };

  if (!isHistoryOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="history-title"
      ref={dialogRef}
      data-tv-scope="history"
      className="fixed inset-0 z-[60] flex flex-col bg-rf-page"
    >
      <header className="border-b border-rf-line bg-rf-page px-3.5 py-3 backdrop-blur-xl sm:px-6">
        <div className="mx-auto flex max-w-4xl items-center gap-3">
          <button
            ref={closeButtonRef}
            type="button"
            onClick={() => close(true)}
            aria-label="Close watch history"
            className="rounded-xl border border-rf-line bg-rf-surface p-2 text-rf-muted transition-colors hover:border-rf-accent/40 hover:text-rf-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80"
          >
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <div className="min-w-0 flex-1">
            <h2 id="history-title" className="flex items-center gap-2 text-base font-black text-rf-ink sm:text-lg">
              <HistoryIcon className="h-4 w-4 text-rf-accent" aria-hidden="true" />
              Watch history
            </h2>
            <p className="truncate text-[11px] text-rf-muted sm:text-xs">Videos you watched in the last 7 days</p>
          </div>
          <button
            type="button"
            onClick={fetchRecentHistory}
            disabled={recentHistoryStatus === 'loading'}
            aria-label="Refresh watch history"
            title="Refresh watch history"
            className="rounded-xl border border-rf-line bg-rf-surface p-2 text-rf-muted transition-colors hover:border-rf-accent/40 hover:text-rf-ink disabled:cursor-wait disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80"
          >
            <RefreshCw className={`h-4 w-4 ${recentHistoryStatus === 'loading' ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto overscroll-contain px-3.5 py-5 sm:px-6">
        <div className="mx-auto max-w-4xl">
          {(recentHistoryStatus === 'loading' || recentHistoryStatus === 'idle') && (
            <div role="status" aria-live="polite" className="space-y-3">
              <span className="sr-only">Loading watch history</span>
              {[0, 1, 2, 3].map((row) => (
                <div key={row} className="flex animate-pulse items-center gap-3 rounded-2xl p-2 sm:gap-4">
                  <div className="aspect-video w-32 shrink-0 rounded-xl bg-rf-surface sm:w-44 md:w-52" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="h-3.5 w-3/4 rounded bg-rf-surface" />
                    <div className="h-3 w-1/3 rounded bg-rf-surface" />
                  </div>
                </div>
              ))}
            </div>
          )}

          {recentHistoryStatus === 'error' && (
            <div role="alert" className="mx-auto mt-10 max-w-md rounded-2xl border border-rose-900/40 bg-[#150c0d] p-6 text-center">
              <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-rose-900/40 bg-rose-950/50 text-rose-400">
                <TriangleAlert className="h-6 w-6" aria-hidden="true" />
              </div>
              <h3 className="text-base font-bold text-rf-ink">Could not load your watch history</h3>
              <p className="mt-1 text-xs leading-relaxed text-rf-muted">
                Check your connection and try again. Your saved playback progress is not affected.
              </p>
              <button
                type="button"
                onClick={fetchRecentHistory}
                className="mt-4 rounded-xl bg-rf-accent px-4 py-2 text-xs font-bold text-rf-ink transition-colors hover:bg-rf-accent/85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent"
              >
                Try again
              </button>
            </div>
          )}

          {recentHistoryStatus === 'ready' && groups.length === 0 && (
            <div className="mx-auto mt-10 max-w-md rounded-2xl border border-rf-line bg-rf-surface p-8 text-center">
              <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-rf-line bg-rf-surface text-rf-muted">
                <Clock3 className="h-7 w-7" aria-hidden="true" />
              </div>
              <h3 className="text-base font-bold text-rf-ink">No watched videos yet</h3>
              <p className="mt-2 text-xs leading-relaxed text-rf-muted">
                Videos you watch will appear here. This view shows the last seven days of your activity.
              </p>
              <button
                type="button"
                onClick={() => close(true)}
                className="mt-5 rounded-xl border border-rf-line bg-rf-surface px-4 py-2 text-xs font-bold text-rf-ink transition-colors hover:border-rf-accent/50 hover:text-rf-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80"
              >
                Browse library
              </button>
            </div>
          )}

          {recentHistoryStatus === 'ready' && groups.map((group) => (
            <section key={group.key} className="mb-7">
              <h3 className="mb-2.5 text-[11px] font-bold uppercase tracking-[0.14em] text-rf-muted">{group.heading}</h3>
              <ul className="space-y-1.5">
                {group.entries.map((entry) => (
                  <li key={entry.id}>
                    <HistoryRow entry={entry} onPlay={handlePlay} />
                  </li>
                ))}
              </ul>
            </section>
          ))}

          {recentHistoryStatus === 'ready' && recentHistoryTruncated && (
            <p className="mt-2 text-center text-[11px] text-rf-muted/80">
              Showing your 100 most recent videos from the last seven days.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, Play, Calendar, Tag, Folder, Eye, Pencil,
  AlertTriangle, RefreshCw, Film, LogIn
} from 'lucide-react';
import { formatDuration, formatDate, getServerUrl } from '../utils/helpers';
import { formatViewCount } from '../utils/viewCountHelpers';
import { fetchWatchPage, catalogItemsToVideos } from '../utils/catalogApi';
import VideoCard from './VideoCard';
import CatalogEditModal from './CatalogEditModal';

function thumbnailSrc(catalog) {
 if (!catalog) return '';
 const raw = catalog.thumbnailUrl || (catalog.thumbnailOverride ? catalog.thumbnailOverride : '');
 if (!raw) return '';
  return /^https?:\/\//i.test(raw) ? raw : `${getServerUrl()}${raw}`;
}

function MetaPill({ icon: Icon, children }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-rf-muted">
      <Icon className="w-3.5 h-3.5 text-rf-muted/80" aria-hidden="true" />
      {children}
    </span>
  );
}

function WatchSkeleton() {
  return (
    <div className="max-w-[1500px] mx-auto px-3.5 sm:px-6 lg:px-8 py-6 sm:py-10 animate-pulse" aria-busy="true" aria-label="Loading video details">
      <div className="h-4 w-28 rounded bg-rf-surface mb-5" />
      <div className="aspect-video w-full rounded-2xl bg-rf-surface border border-rf-line" />
      <div className="mt-6 h-7 w-2/3 max-w-xl rounded bg-rf-surface" />
      <div className="mt-3 h-4 w-1/2 max-w-md rounded bg-rf-surface" />
      <div className="mt-6 h-24 w-full rounded-2xl bg-rf-surface" />
    </div>
  );
}

export default function WatchPage({ fileId, isOwner = false, onPlay, onBack, onSelectRelated, onSignIn }) {
  const [status, setStatus] = useState('loading');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [editOpen, setEditOpen] = useState(false);
  const mountedRef = useRef(true);
  const loadRef = useRef(null);

  const load = useCallback(async () => {
    if (!fileId) return;
    const controller = new AbortController();
    loadRef.current?.abort?.();
    loadRef.current = controller;
    setStatus('loading');
    setError(null);
    try {
      const payload = await fetchWatchPage(fileId);
      if (controller.signal.aborted || !mountedRef.current) return;
      setData(payload);
      setStatus('ready');
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current) return;
      setError(err);
      setStatus('error');
    }
  }, [fileId]);

  useEffect(() => {
    mountedRef.current = true;
    setData(null);
    setEditOpen(false);
    load();
    return () => {
      mountedRef.current = false;
      loadRef.current?.abort?.();
    };
  }, [load]);

  const catalog = data?.catalog || null;
  const video = data?.video || null;
  const related = useMemo(() => catalogItemsToVideos(data?.related), [data?.related]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const previous = document.title;
    if (catalog?.title) document.title = `${catalog.title} · errorrTube`;
    return () => { document.title = previous; };
  }, [catalog?.title]);

  const handlePlay = useCallback(() => {
    if (video) onPlay?.(video);
  }, [onPlay, video]);

  const image = thumbnailSrc(catalog);
  const duration = catalog?.durationMillis ? formatDuration(catalog.durationMillis) : '';
  const published = catalog?.publishedAt || catalog?.addedAt;
  const views = formatViewCount(data?.viewCount || catalog?.viewCount || 0, { compact: true });

  if (status === 'loading') return <WatchSkeleton />;

  if (status === 'error' || !catalog || !video) {
    const authRequired = error?.status === 401;
    const unavailable = error?.status === 403 || error?.status === 404;
    return (
      <section data-tv-scope="watch" className="max-w-2xl mx-auto px-4 py-16 sm:py-24 text-center">
        <div className="w-14 h-14 rounded-2xl bg-[#180f0f] border border-rf-accent/30 text-rf-accent flex items-center justify-center mx-auto mb-5">
          <AlertTriangle className="w-7 h-7" aria-hidden="true" />
        </div>
        <h1 className="text-xl sm:text-2xl font-bold text-rf-ink">
          {authRequired ? 'Sign in required' : unavailable ? 'This video is not available' : 'Could not load this video'}
        </h1>
        <p className="mt-2 text-sm text-rf-muted leading-relaxed">
          {authRequired
            ? 'Your browser session is not signed in. Sign in with Google to load this video and access the shared library.'
            : unavailable
              ? 'It may be unlisted, still a draft, removed from the library, or outside your library access.'
              : (error?.message || 'The catalog could not be reached. Check your connection and try again.')}
        </p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          {authRequired && typeof onSignIn === 'function' ? (
            <button type="button" onClick={onSignIn} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-sm font-semibold cursor-pointer">
              <LogIn className="w-4 h-4" aria-hidden="true" /> Sign in with Google
            </button>
          ) : (
            <button type="button" onClick={load} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-sm font-semibold cursor-pointer">
              <RefreshCw className="w-4 h-4" aria-hidden="true" /> Retry
            </button>
          )}
          <button type="button" onClick={onBack} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-rf-ink text-sm font-medium cursor-pointer">
            <ArrowLeft className="w-4 h-4" aria-hidden="true" /> Back to library
          </button>
        </div>
      </section>
    );
  }

  return (
    <section data-tv-scope="watch" className="max-w-[1500px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-8">
      <div className="flex items-center justify-between gap-3 mb-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-medium text-rf-muted hover:text-rf-ink transition-colors cursor-pointer rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent/80 px-1 py-1"
          aria-label="Back to library"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          Library
        </button>
        {isOwner && (
          <button
            type="button"
            onClick={() => setEditOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rf-surface hover:bg-rf-raised border border-rf-line text-xs font-semibold text-rf-ink cursor-pointer"
          >
            <Pencil className="w-3.5 h-3.5" aria-hidden="true" /> Edit metadata
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-6 xl:gap-8 items-start">
        <div className="min-w-0">
          <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-rf-line bg-rf-page group">
            {image ? (
              <img src={image} alt="" className="absolute inset-0 w-full h-full object-cover opacity-80" loading="eager" decoding="async" />
            ) : (
              <div className="absolute inset-0 flex items-center justify-center text-rf-muted/40"><Film className="w-16 h-16" aria-hidden="true" /></div>
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-rf-page/85 via-rf-page/30 to-rf-page/25" />
            <button
              type="button"
              onClick={handlePlay}
              className="absolute inset-0 flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-rf-accent/80"
              aria-label={`Play ${catalog.title}`}
            >
              <span className="w-16 h-16 sm:w-20 sm:h-20 rounded-full bg-rf-accent hover:bg-rf-accent/85 text-rf-ink flex items-center justify-center shadow-2xl shadow-black/60 transition-transform duration-200 group-hover:scale-105">
                <Play className="w-7 h-7 sm:w-8 sm:h-8 fill-rf-ink translate-x-0.5" aria-hidden="true" />
              </span>
            </button>
            {duration && (
              <span className="absolute bottom-3 right-3 px-2 py-1 rounded-md bg-rf-page/85 text-[11px] font-mono text-rf-ink border border-rf-line">{duration}</span>
            )}
          </div>

          <div className="mt-5 sm:mt-6">
            <div className="flex flex-wrap items-center gap-2 mb-2">
              {catalog.status && catalog.status !== 'published' && isOwner && (
                <span className="px-2 py-0.5 rounded-md text-[10px] font-black uppercase tracking-wider bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  {catalog.status === 'draft' ? 'Draft preview' : 'Unlisted'}
                </span>
              )}
              {catalog.category && (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-rf-surface text-rf-muted border border-rf-line">{catalog.category}</span>
              )}
            </div>
            <h1 className="text-xl sm:text-2xl lg:text-3xl font-bold tracking-tight text-rf-ink leading-tight break-words">{catalog.title || catalog.displayTitle}</h1>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 mt-3">
              <MetaPill icon={Eye}>{views}</MetaPill>
              {published && <MetaPill icon={Calendar}>{formatDate(published)}</MetaPill>}
              {catalog.folderName && <MetaPill icon={Folder}>{catalog.folderName}</MetaPill>}
              {catalog.titleNeedsReview && isOwner && (
                <span className="inline-flex items-center gap-1 text-[11px] text-amber-300"><AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" /> Title needs review</span>
              )}
            </div>
            <div className="mt-4 rounded-2xl bg-rf-surface border border-rf-line px-4 py-3.5">
              <p className="text-sm text-rf-muted leading-relaxed whitespace-pre-line break-words">
                {catalog.description || 'No description yet.'}
              </p>
              {Array.isArray(catalog.tags) && catalog.tags.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 mt-3.5">
                  <Tag className="w-3.5 h-3.5 text-rf-muted/80" aria-hidden="true" />
                  {catalog.tags.map((tag) => (
                    <span key={tag} className="px-2 py-0.5 rounded-full text-[11px] bg-rf-surface text-rf-muted border border-rf-line">{tag}</span>
                  ))}
                </div>
              )}
            </div>
            <div className="mt-4">
              <button type="button" onClick={handlePlay} className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-sm font-bold cursor-pointer">
                <Play className="w-4 h-4 fill-rf-ink" aria-hidden="true" /> Play video
              </button>
            </div>
          </div>
        </div>

        <aside className="min-w-0" aria-label="Related videos">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-bold text-rf-ink tracking-tight">Related videos</h2>
            <span className="text-[11px] text-rf-muted/80">{related.length}</span>
          </div>
          {related.length === 0 ? (
            <p className="text-xs text-rf-muted/80 leading-relaxed rounded-xl border border-rf-line bg-rf-surface p-4">No related videos share this title's category, tags, or folder yet.</p>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-1 gap-3" data-tv-scope="related">
              {related.map((item, index) => (
                <VideoCard key={item.id} video={item} tvIndex={index} onPlay={() => onSelectRelated?.(item.catalog)} />
              ))}
            </div>
          )}
        </aside>
      </div>

      {editOpen && (
        <CatalogEditModal
          entry={catalog}
          onClose={() => setEditOpen(false)}
          onSaved={() => { setEditOpen(false); load(); }}
        />
      )}
    </section>
  );
}

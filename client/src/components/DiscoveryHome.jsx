import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Loader2, RefreshCw, Sparkles, Flame, Clock3, PlusCircle, Compass } from 'lucide-react';
import { fetchCatalogHome, searchCatalog, catalogItemsToVideos } from '../utils/catalogApi';
import { shouldLoadAuthenticatedLibrary } from '../utils/authStatus';
import VideoCard from './VideoCard';

function SectionRow({ title, subtitle, icon: Icon, items, onPlayVideo, startIndex = 0 }) {
  if (!items || items.length === 0) return null;
  return (
    <section className="mb-7 sm:mb-9" data-tv-scope="discovery-row">
      <div className="flex items-end justify-between gap-3 mb-3">
        <div>
          <h2 className="flex items-center gap-2 text-base sm:text-lg font-bold tracking-tight text-rf-ink">
            {Icon && <Icon className="w-5 h-5 text-rf-accent" aria-hidden="true" />}
            {title}
          </h2>
          {subtitle && <p className="text-[11px] sm:text-xs text-rf-muted/80 mt-0.5">{subtitle}</p>}
        </div>
        <ChevronRight className="w-4 h-4 text-rf-muted/60 shrink-0" aria-hidden="true" />
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3 sm:gap-4">
        {items.map((video, index) => (
          <VideoCard
            key={video.id}
            video={video}
            tvIndex={startIndex + index}
            onPlay={() => onPlayVideo(video)}
          />
        ))}
      </div>
    </section>
  );
}

function HomeSkeleton() {
  return (
    <div className="mb-8 animate-pulse" aria-busy="true" aria-label="Loading discovery">
      <div className="h-5 w-40 rounded bg-rf-surface mb-3" />
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="aspect-video rounded-2xl bg-rf-surface border border-rf-line" />
        ))}
      </div>
    </div>
  );
}

export default function DiscoveryHome({
  onPlayVideo,
  isMultiUser = false,
  sessionChecked = true,
  user = null,
  libraryAvailable = true,
  onAuthExpired = null,
}) {
  const canLoadDiscovery = shouldLoadAuthenticatedLibrary({ isMultiUser, sessionChecked, user });
  const [status, setStatus] = useState(canLoadDiscovery ? 'loading' : 'idle');
  const [sections, setSections] = useState(null);
  const [error, setError] = useState('');
  const [category, setCategory] = useState('');
  const [categoryItems, setCategoryItems] = useState([]);
  const [categoryStatus, setCategoryStatus] = useState('idle');
  const [categoryError, setCategoryError] = useState('');
  const mountedRef = useRef(true);
  const categoryRequestRef = useRef(0);

  const load = useCallback(async () => {
    if (!canLoadDiscovery) {
      setSections(null);
      setError('');
      setCategory('');
      setCategoryItems([]);
      setCategoryStatus('idle');
      setStatus('idle');
      return;
    }
    setStatus('loading');
    setError('');
    try {
      const payload = await fetchCatalogHome();
      if (!mountedRef.current) return;
      setSections(payload?.sections || null);
      setStatus('ready');
    } catch (err) {
      if (!mountedRef.current) return;
      if (err?.status === 401) {
        setSections(null);
        setStatus('idle');
        onAuthExpired?.(Boolean(user));
        return;
      }
      setError(err?.message || 'Could not load discovery sections.');
      setStatus('error');
    }
  }, [canLoadDiscovery, onAuthExpired, user]);

  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => { mountedRef.current = false; };
  }, [load]);

  const browseCategory = useCallback(async (name) => {
    if (!canLoadDiscovery) return;
    if (!name) {
      setCategory('');
      setCategoryItems([]);
      setCategoryStatus('idle');
      return;
    }
    const requestId = ++categoryRequestRef.current;
    setCategory(name);
    setCategoryStatus('loading');
    setCategoryError('');
    try {
      const result = await searchCatalog({ category: name, page: 1, pageSize: 12, sort: 'newest' });
      if (!mountedRef.current || requestId !== categoryRequestRef.current) return;
      setCategoryItems(catalogItemsToVideos(result?.items));
      setCategoryStatus('ready');
    } catch (err) {
      if (!mountedRef.current || requestId !== categoryRequestRef.current) return;
      if (err?.status === 401) {
        onAuthExpired?.(Boolean(user));
        return;
      }
      setCategoryError(err?.message || 'Could not load this category.');
      setCategoryStatus('error');
    }
  }, [canLoadDiscovery, onAuthExpired, user]);

  if (!canLoadDiscovery || status === 'idle') return null;
  if (status === 'loading') return <HomeSkeleton />;
  if (status === 'error') {
    return (
      <div className="mb-6 rounded-xl border border-rf-line bg-rf-surface px-4 py-3 flex flex-wrap items-center justify-between gap-3" role="status">
        <p className="text-xs text-rf-muted">
          Discovery is unavailable right now.{libraryAvailable ? ' The library below still works.' : ''} {error}
        </p>
        <button type="button" onClick={load} className="inline-flex items-center gap-1.5 text-xs font-semibold text-rf-accent hover:text-rf-accent cursor-pointer">
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Retry
        </button>
      </div>
    );
  }

  const continueWatching = catalogItemsToVideos(sections?.continueWatching);
  const recentlyAdded = catalogItemsToVideos(sections?.recentlyAdded);
  const popular = catalogItemsToVideos(sections?.popular);
  const forYou = catalogItemsToVideos(sections?.forYou?.items);
  const categories = Array.isArray(sections?.categories) ? sections.categories : [];
  const basis = sections?.forYou?.basis;

  if (!continueWatching.length && !recentlyAdded.length && !popular.length && !forYou.length && !categories.length) {
    return null;
  }

  const basisText = basis
    ? [
        basis.sourceTitle ? `Because you watched ${basis.sourceTitle}` : 'Based on your recent viewing',
        basis.categories?.length ? `Categories: ${basis.categories.join(', ')}` : '',
        basis.tags?.length ? `Tags: ${basis.tags.join(', ')}` : ''
      ].filter(Boolean).join(' · ')
    : '';

  return (
    <div className="mb-2" data-tv-scope="discovery">
      <SectionRow title="Continue Watching" icon={Clock3} items={continueWatching} onPlayVideo={onPlayVideo} startIndex={0} />
      <SectionRow title="Recently Added" icon={PlusCircle} items={recentlyAdded} onPlayVideo={onPlayVideo} startIndex={20} />
      <SectionRow title="Popular" subtitle="Most viewed in this library" icon={Flame} items={popular} onPlayVideo={onPlayVideo} startIndex={40} />
      <SectionRow title="For You" subtitle={basisText || 'Picked from categories and tags you watch'} icon={Sparkles} items={forYou} onPlayVideo={onPlayVideo} startIndex={60} />

      {categories.length > 0 && (
        <section className="mb-4" aria-labelledby="browse-categories-title">
          <h2 id="browse-categories-title" className="flex items-center gap-2 text-base sm:text-lg font-bold tracking-tight text-rf-ink mb-3">
            <Compass className="w-5 h-5 text-rf-accent" aria-hidden="true" /> Browse by Category
          </h2>
          <div className="flex flex-wrap gap-2">
            {categories.map((item) => (
              <button
                key={item.name}
                type="button"
                onClick={() => browseCategory(item.name)}
                aria-pressed={category === item.name}
                className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors cursor-pointer ${
                  category === item.name
                    ? 'bg-rf-accent border-rf-accent text-rf-ink'
                    : 'bg-rf-surface border-rf-line text-rf-muted hover:border-rf-accent/50 hover:text-rf-ink'
                }`}
              >
                {item.name} <span className="opacity-60 font-mono">{item.count}</span>
              </button>
            ))}
            {category && (
              <button type="button" onClick={() => browseCategory('')} className="px-3 py-1.5 rounded-full text-xs font-medium border border-rf-line text-rf-muted hover:text-rf-ink cursor-pointer">
                Clear
              </button>
            )}
          </div>

          {category && (
            <div className="mt-4" aria-live="polite">
              {categoryStatus === 'loading' && (
                <p className="flex items-center gap-2 text-xs text-rf-muted py-6"><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading {category}…</p>
              )}
              {categoryStatus === 'error' && (
                <p className="text-xs text-rf-accent/80 py-3">{categoryError}</p>
              )}
              {categoryStatus === 'ready' && (
                categoryItems.length === 0 ? (
                  <p className="text-xs text-rf-muted/80 py-3">No published videos in {category} yet.</p>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3 sm:gap-4">
                    {categoryItems.map((video, index) => (
                      <VideoCard key={video.id} video={video} tvIndex={80 + index} onPlay={() => onPlayVideo(video)} />
                    ))}
                  </div>
                )
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

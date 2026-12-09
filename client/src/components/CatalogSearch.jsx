import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search, SlidersHorizontal, X, Loader2, RefreshCw, ChevronDown, Film } from 'lucide-react';
import { searchCatalog } from '../utils/catalogApi';
import { catalogItemsToVideos } from '../utils/catalogApi';
import VideoCard from './VideoCard';

const DURATION_OPTIONS = [
  { value: '', label: 'Any duration' },
  { value: 'short', label: 'Under 4 minutes' },
  { value: 'medium', label: '4–20 minutes' },
  { value: 'long', label: 'Over 20 minutes' }
];

const ADDED_OPTIONS = [
  { value: '', label: 'Any time' },
  { value: 'week', label: 'Added this week' },
  { value: 'month', label: 'Added this month' },
  { value: 'year', label: 'Added this year' }
];

const SORT_OPTIONS = [
  { value: 'relevance', label: 'Best match' },
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'popular', label: 'Most viewed' },
  { value: 'duration-desc', label: 'Longest first' },
  { value: 'title-asc', label: 'Title A–Z' }
];

function addedAfterFor(value) {
  if (!value) return '';
  const date = new Date();
  if (value === 'week') date.setDate(date.getDate() - 7);
  else if (value === 'month') date.setMonth(date.getMonth() - 1);
  else if (value === 'year') date.setFullYear(date.getFullYear() - 1);
  else return '';
  return date.toISOString();
}

function durationRange(value) {
  if (value === 'short') return { minDuration: '', maxDuration: 240 };
  if (value === 'medium') return { minDuration: 240, maxDuration: 1200 };
  if (value === 'long') return { minDuration: 1200, maxDuration: '' };
  return { minDuration: '', maxDuration: '' };
}

export default function CatalogSearch({ query, onPlayVideo, onClearSearch, isOwner = false }) {
 const [params, setParams] = useState({
  q: String(query || '').trim(),
  category: '',
  duration: '',
  added: '',
  sort: 'relevance',
  page: 1,
  reload: 0
 });
 const { q, category, duration, added, sort, page } = params;
 const [items, setItems] = useState([]);
 const [facets, setFacets] = useState([]);
 const [total, setTotal] = useState(0);
 const [status, setStatus] = useState('loading');
 const [error, setError] = useState('');
 const [loadingMore, setLoadingMore] = useState(false);
 const requestRef = useRef(0);
 const mountedRef = useRef(true);

 useEffect(() => {
  const timer = setTimeout(() => {
   const nextQuery = String(query || '').trim();
   setParams((previous) => (previous.q === nextQuery ? previous : { ...previous, q: nextQuery, page: 1 }));
  }, 260);
  return () => clearTimeout(timer);
 }, [query]);

 useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

 // Query, filters and page live in one object so a filter change and its page
 // reset happen atomically: no stale page request can race the new search.
 useEffect(() => {
  const requestId = ++requestRef.current;
  const isFirstPage = page === 1;
  if (isFirstPage) {
   setStatus('loading');
   setError('');
   setItems([]);
  } else {
   setLoadingMore(true);
  }

  const range = durationRange(duration);
  searchCatalog({
   query: q,
   category,
   minDuration: range.minDuration,
   maxDuration: range.maxDuration,
   addedAfter: addedAfterFor(added),
   sort,
   page,
   pageSize: 24,
   includeDraft: Boolean(isOwner)
  }).then((result) => {
   if (!mountedRef.current || requestId !== requestRef.current) return;
   const nextItems = catalogItemsToVideos(result?.items);
   setItems((previous) => (isFirstPage ? nextItems : [...previous, ...nextItems]));
   setTotal(Number(result?.total) || 0);
   if (Array.isArray(result?.categories)) setFacets(result.categories);
   setStatus('ready');
   setError('');
  }).catch((err) => {
   if (!mountedRef.current || requestId !== requestRef.current) return;
   setError(err?.message || 'Search failed. Try again.');
   if (isFirstPage) setStatus('error');
  }).finally(() => {
   if (!mountedRef.current || requestId !== requestRef.current) return;
   setLoadingMore(false);
  });
 }, [params, isOwner]);

 const updateParam = useCallback((key, value) => {
  setParams((previous) => ({ ...previous, [key]: value, page: 1 }));
 }, []);

 const hasMore = items.length < total;
 const hasFilters = Boolean(category || duration || added || sort !== 'relevance');
 const clearFilters = useCallback(() => {
  setParams((previous) => ({ ...previous, category: '', duration: '', added: '', sort: 'relevance', page: 1 }));
 }, []);



  const summary = useMemo(() => {
    if (status === 'loading') return 'Searching the shared library…';
    if (total === 0) return q ? `No matches for “${q}”` : 'No videos match these filters';
    return `${total.toLocaleString()} ${total === 1 ? 'result' : 'results'}${q ? ` for “${q}”` : ''}`;
  }, [status, total, q]);

  return (
    <section data-tv-scope="search" className="max-w-[1920px] mx-auto px-3.5 sm:px-6 lg:px-8 py-5 sm:py-8">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-rf-ink flex items-center gap-2.5">
            <Search className="w-5 h-5 text-rf-accent" aria-hidden="true" />
            {q ? 'Search' : 'Browse all videos'}
          </h1>
          <p className="text-xs sm:text-sm text-rf-muted mt-0.5" aria-live="polite">{summary}</p>
          <p className="text-[11px] text-rf-muted/80 mt-1">Searching every video you can access, not only the open folder.</p>
        </div>
        <button type="button" onClick={onClearSearch} className="self-start sm:self-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rf-surface hover:bg-rf-raised border border-rf-line text-xs font-medium text-rf-muted cursor-pointer">
          <X className="w-3.5 h-3.5" aria-hidden="true" /> Back to home
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-rf-line bg-rf-surface p-2.5 sm:p-3 mb-5">
        <SlidersHorizontal className="w-4 h-4 text-rf-muted/80 ml-1" aria-hidden="true" />
        <label className="sr-only" htmlFor="catalog-filter-category">Category</label>
        <div className="relative">
          <select id="catalog-filter-category" value={category} onChange={(e) => updateParam('category', e.target.value)} className="appearance-none rounded-lg bg-rf-surface border border-rf-line pl-3 pr-8 py-1.5 text-xs text-rf-ink cursor-pointer focus:outline-none focus:ring-2 focus:ring-rf-accent/60">
            <option value="">All categories</option>
            {facets.map((facet) => (
              <option key={facet.name} value={facet.name}>{facet.name} ({facet.count})</option>
            ))}
          </select>
          <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-rf-muted/80 pointer-events-none" aria-hidden="true" />
        </div>
        <label className="sr-only" htmlFor="catalog-filter-duration">Duration</label>
        <div className="relative">
          <select id="catalog-filter-duration" value={duration} onChange={(e) => updateParam('duration', e.target.value)} className="appearance-none rounded-lg bg-rf-surface border border-rf-line pl-3 pr-8 py-1.5 text-xs text-rf-ink cursor-pointer focus:outline-none focus:ring-2 focus:ring-rf-accent/60">
            {DURATION_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-rf-muted/80 pointer-events-none" aria-hidden="true" />
        </div>
        <label className="sr-only" htmlFor="catalog-filter-added">Added date</label>
        <div className="relative">
          <select id="catalog-filter-added" value={added} onChange={(e) => updateParam('added', e.target.value)} className="appearance-none rounded-lg bg-rf-surface border border-rf-line pl-3 pr-8 py-1.5 text-xs text-rf-ink cursor-pointer focus:outline-none focus:ring-2 focus:ring-rf-accent/60">
            {ADDED_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-rf-muted/80 pointer-events-none" aria-hidden="true" />
        </div>
        <label className="sr-only" htmlFor="catalog-filter-sort">Sort</label>
        <div className="relative sm:ml-auto">
          <select id="catalog-filter-sort" value={sort} onChange={(e) => updateParam('sort', e.target.value)} className="appearance-none rounded-lg bg-rf-surface border border-rf-line pl-3 pr-8 py-1.5 text-xs text-rf-ink cursor-pointer focus:outline-none focus:ring-2 focus:ring-rf-accent/60">
            {SORT_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <ChevronDown className="absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-rf-muted/80 pointer-events-none" aria-hidden="true" />
        </div>
        {hasFilters && (
          <button type="button" onClick={clearFilters} className="text-[11px] font-semibold text-rf-accent hover:text-rf-accent px-2 py-1 cursor-pointer">Reset filters</button>
        )}
      </div>

      {status === 'loading' && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3 sm:gap-4 animate-pulse" aria-busy="true" aria-label="Loading search results">
          {Array.from({ length: 12 }).map((_, index) => (
            <div key={index} className="aspect-video rounded-2xl bg-rf-surface border border-rf-line" />
          ))}
        </div>
      )}

      {status === 'error' && (
        <div className="rounded-2xl border border-rf-accent/40 bg-rf-accent/10 px-5 py-8 text-center">
          <p className="text-sm text-rf-accent/80">{error}</p>
          <button type="button" onClick={() => setParams((previous) => ({ ...previous, page: 1, reload: previous.reload + 1 }))} className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rf-accent hover:bg-rf-accent/85 text-xs font-semibold text-rf-ink cursor-pointer">
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Try again
          </button>
        </div>
      )}

      {status === 'ready' && items.length === 0 && (
        <div className="rounded-2xl border border-rf-line bg-rf-surface px-5 py-12 text-center">
          <Film className="w-8 h-8 text-rf-muted/60 mx-auto mb-3" aria-hidden="true" />
          <h2 className="text-base font-semibold text-rf-ink">Nothing matched</h2>
          <p className="text-xs text-rf-muted mt-1">Try a shorter title, a category, or clear the filters.</p>
          {hasFilters && <button type="button" onClick={clearFilters} className="mt-4 px-3 py-1.5 rounded-lg bg-rf-raised border border-rf-line text-xs font-semibold text-rf-ink cursor-pointer">Clear filters</button>}
        </div>
      )}

      {items.length > 0 && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3 sm:gap-4">
            {items.map((video, index) => (
              <VideoCard key={video.id} video={video} tvIndex={index} onPlay={() => onPlayVideo(video)} />
            ))}
          </div>
          <div className="flex flex-col items-center gap-2 mt-7">
            {error && <p className="text-xs text-rf-accent/80" role="alert">{error}</p>}
            {hasMore ? (
              <button type="button" onClick={() => setParams((previous) => ({ ...previous, page: previous.page + 1 }))} disabled={loadingMore} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-xs font-semibold text-rf-ink disabled:opacity-60 cursor-pointer">
                {loadingMore && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                {loadingMore ? 'Loading…' : 'Load more results'}
              </button>
            ) : (
              <p className="text-[11px] text-rf-muted/80">Showing all {total} results</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}

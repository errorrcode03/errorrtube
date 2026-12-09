import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Database, RefreshCw, Loader2, Pencil, ExternalLink, AlertTriangle, PlayCircle, CheckCircle2, UploadCloud } from 'lucide-react';
import { useDrive } from '../context/DriveContext';
import { fetchCatalogStats, fetchCatalogBackfill, startCatalogBackfill, searchCatalog, updateCatalogEntry } from '../utils/catalogApi';
import CatalogEditModal from './CatalogEditModal';

function StatCard({ label, value, tone = 'neutral' }) {
  const tones = {
    neutral: 'text-rf-ink',
    good: 'text-emerald-300',
    warn: 'text-amber-300',
    red: 'text-rf-accent/80'
  };
  return (
    <div className="rounded-xl border border-rf-line bg-rf-surface px-3 py-2.5">
      <p className="text-[10px] uppercase tracking-wider font-semibold text-rf-muted/80">{label}</p>
      <p className={`mt-0.5 text-lg font-bold font-mono ${tones[tone] || tones.neutral}`}>{value}</p>
    </div>
  );
}

export default function CatalogAdminPanel() {
  const { setIsSettingsModalOpen, showToast } = useDrive();
  const [stats, setStats] = useState(null);
  const [status, setStatus] = useState('loading');
  const [error, setError] = useState('');
  const [reviewItems, setReviewItems] = useState([]);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [editing, setEditing] = useState(null);
  const [starting, setStarting] = useState(false);
  const [quickBusy, setQuickBusy] = useState('');
  const mountedRef = useRef(true);

  const loadStats = useCallback(async () => {
    setStatus('loading');
    setError('');
    try {
      const data = await fetchCatalogStats();
      if (!mountedRef.current) return;
      setStats(data);
      setStatus('ready');
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err?.message || 'Catalog is unavailable.');
      setStatus('error');
    }
  }, []);

  const loadReviewQueue = useCallback(async () => {
    setReviewLoading(true);
    try {
      const result = await searchCatalog({ sort: 'newest', page: 1, pageSize: 60, includeDraft: true });
      if (!mountedRef.current) return;
      const items = (result?.items || []).filter((item) => item.titleNeedsReview || item.status !== 'published');
      setReviewItems(items.slice(0, 12));
    } catch {
      if (mountedRef.current) setReviewItems([]);
    } finally {
      if (mountedRef.current) setReviewLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    loadStats();
    loadReviewQueue();
    return () => { mountedRef.current = false; };
  }, [loadStats, loadReviewQueue]);

  // Poll only while a walk is active; the status endpoint does not list Drive.
  useEffect(() => {
    if (stats?.backfill?.state !== 'running') return undefined;
    let cancelled = false;
    let timer = null;
    const tick = async () => {
      try {
        const payload = await fetchCatalogBackfill();
        if (cancelled || !mountedRef.current) return;
        setStats((previous) => previous ? { ...previous, backfill: payload.backfill } : previous);
        if (payload.backfill?.state === 'running') {
          timer = setTimeout(tick, 2500);
        } else {
          loadStats();
          loadReviewQueue();
        }
      } catch {
        if (!cancelled) timer = setTimeout(tick, 4000);
      }
    };
    timer = setTimeout(tick, 1500);
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [stats?.backfill?.state, loadStats, loadReviewQueue]);

  const startBackfill = async () => {
    if (starting) return;
    setStarting(true);
    setError('');
    try {
      const payload = await startCatalogBackfill();
      setStats((previous) => previous ? { ...previous, backfill: payload.backfill } : previous);
      showToast?.('Catalog backfill started. Videos stay watchable while it runs.', 'success');
    } catch (err) {
      setError(err?.message || 'Could not start the catalog backfill.');
    } finally {
      setStarting(false);
    }
  };

  const toggleStatus = async (item) => {
    if (quickBusy) return;
    setQuickBusy(item.fileId);
    try {
      await updateCatalogEntry(item.fileId, { status: item.status === 'published' ? 'unlisted' : 'published' });
      await Promise.all([loadStats(), loadReviewQueue()]);
      showToast?.(item.status === 'published' ? 'Moved to unlisted.' : 'Published.', 'success');
    } catch (err) {
      showToast?.(err?.message || 'Could not change publication status.', 'error');
    } finally {
      setQuickBusy('');
    }
  };

  const openWatchPage = (fileId) => {
    setIsSettingsModalOpen(false);
    window.history.pushState({ errorrTubeWatch: fileId }, '', `/watch/${fileId}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  if (status === 'loading' && !stats) {
    return <div className="py-10 flex items-center justify-center gap-2 text-xs text-rf-muted"><Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Loading catalog statistics…</div>;
  }

  if (status === 'error' && !stats) {
    return (
      <div className="rounded-xl border border-rf-accent/40 bg-rf-accent/10 px-4 py-4">
        <p className="text-sm text-rf-accent/80">{error || 'Catalog is unavailable.'}</p>
        <button type="button" onClick={loadStats} className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-rf-accent/80 hover:text-rf-accent/80 cursor-pointer"><RefreshCw className="w-3.5 h-3.5" /> Retry</button>
      </div>
    );
  }

  const backfill = stats?.backfill || {};
  const running = backfill.state === 'running';

  return (
    <div className="space-y-5" data-tv-scope="catalog-admin">
      <div className="rounded-xl border border-rf-line bg-rf-surface px-4 py-3.5">
        <div className="flex items-start gap-3">
          <Database className="w-5 h-5 text-rf-accent mt-0.5 shrink-0" aria-hidden="true" />
          <div>
            <h3 className="text-sm font-bold text-rf-ink">Structured video catalog</h3>
            <p className="text-[11px] text-rf-muted mt-1 leading-relaxed">
              Metadata is stored on this server. Titles are suggested from clean filenames, folders and embedded media metadata; Drive filenames and file IDs are never changed. Edits and publication controls are owner-only.
            </p>
            {stats?.filePath && <p className="text-[10px] font-mono text-rf-muted/60 mt-1.5 break-all">{stats.filePath}</p>}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
        <StatCard label="Catalog videos" value={stats?.total ?? '—'} />
        <StatCard label="Published" value={stats?.published ?? '—'} tone="good" />
        <StatCard label="Unlisted" value={stats?.unlisted ?? '—'} tone="warn" />
        <StatCard label="Drafts" value={stats?.draft ?? '—'} />
        <StatCard label="Titles to review" value={stats?.needsReview ?? '—'} tone={stats?.needsReview ? 'warn' : 'neutral'} />
        <StatCard label="Categories" value={stats?.categories ?? '—'} />
      </div>

      <div className="rounded-xl border border-rf-line bg-rf-surface px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-rf-ink">Library title backfill</h3>
            <p className="text-[11px] text-rf-muted mt-0.5">Lists the existing shared library (metadata only) and fills missing catalog titles. Safe to run repeatedly.</p>
          </div>
          <button
            type="button"
            onClick={startBackfill}
            disabled={starting || running}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rf-accent hover:bg-rf-accent/85 disabled:opacity-60 text-xs font-bold text-rf-ink cursor-pointer"
          >
            {starting || running ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <UploadCloud className="w-3.5 h-3.5" aria-hidden="true" />}
            {running ? 'Running…' : starting ? 'Starting…' : 'Run backfill'}
          </button>
        </div>
        <div className="mt-3 grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px]" aria-live="polite">
          <span className="text-rf-muted/80">State <b className="text-rf-ink font-mono">{backfill.state || 'idle'}</b></span>
          <span className="text-rf-muted/80">Folders <b className="text-rf-ink font-mono">{backfill.foldersVisited || 0}</b></span>
          <span className="text-rf-muted/80">Videos <b className="text-rf-ink font-mono">{backfill.videosSeen || 0}</b></span>
          <span className="text-rf-muted/80">Created <b className="text-rf-ink font-mono">{backfill.created || 0}</b></span>
          <span className="text-rf-muted/80">Updated <b className="text-rf-ink font-mono">{backfill.updated || 0}</b></span>
        </div>
        {backfill.truncated && <p className="mt-2 text-[11px] text-amber-300">The walk hit its safety bound. Run it again to continue from the current catalog state.</p>}
        {Array.isArray(backfill.errors) && backfill.errors.length > 0 && <p className="mt-2 text-[11px] text-amber-300">{backfill.errors.length} folder(s) could not be listed; everything else was saved.</p>}
        {error && <p className="mt-2 text-[11px] text-rf-accent/80" role="alert">{error}</p>}
      </div>

      <div className="rounded-xl border border-rf-line bg-rf-surface px-4 py-3.5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-rf-ink flex items-center gap-1.5"><AlertTriangle className="w-4 h-4 text-amber-400" aria-hidden="true" /> Review queue</h3>
            <p className="text-[11px] text-rf-muted mt-0.5">Low-confidence titles and unpublished entries. Nothing was renamed in Drive.</p>
          </div>
          <button type="button" onClick={loadReviewQueue} disabled={reviewLoading} className="p-1.5 rounded-lg text-rf-muted hover:text-rf-ink hover:bg-rf-raised disabled:opacity-50 cursor-pointer" aria-label="Refresh review queue">
            <RefreshCw className={`w-4 h-4 ${reviewLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>
        {reviewLoading && reviewItems.length === 0 ? (
          <p className="mt-3 text-xs text-rf-muted/80">Loading…</p>
        ) : reviewItems.length === 0 ? (
          <p className="mt-3 flex items-center gap-1.5 text-xs text-emerald-300"><CheckCircle2 className="w-4 h-4" aria-hidden="true" /> No titles need review and no drafts are waiting.</p>
        ) : (
          <ul className="mt-3 divide-y divide-rf-line">
            {reviewItems.map((item) => (
              <li key={item.fileId} className="py-2.5 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-rf-ink truncate">{item.title}</p>
                  <p className="text-[10px] text-rf-muted/80 truncate">{item.driveName}</p>
                </div>
                <span className={`self-start px-1.5 py-0.5 rounded text-[9px] font-black uppercase tracking-wide ${item.status === 'draft' ? 'bg-amber-500/15 text-amber-300' : item.status === 'unlisted' ? 'bg-rf-muted/15 text-rf-muted' : 'bg-emerald-500/15 text-emerald-300'}`}>{item.status}</span>
                <div className="flex items-center gap-1 shrink-0">
                  <button type="button" onClick={() => toggleStatus(item)} disabled={Boolean(quickBusy)} className="px-2 py-1 rounded-md border border-rf-line bg-rf-surface hover:bg-rf-raised text-[10px] font-semibold text-rf-muted disabled:opacity-50 cursor-pointer">
                    {item.status === 'published' ? 'Unpublish' : 'Publish'}
                  </button>
                  <button type="button" onClick={() => setEditing(item)} className="p-1.5 rounded-md border border-rf-line bg-rf-surface hover:bg-rf-raised text-rf-muted cursor-pointer" aria-label={`Edit ${item.title}`}><Pencil className="w-3.5 h-3.5" aria-hidden="true" /></button>
                  <button type="button" onClick={() => openWatchPage(item.fileId)} className="p-1.5 rounded-md border border-rf-line bg-rf-surface hover:bg-rf-raised text-rf-muted cursor-pointer" aria-label={`Open ${item.title}`}><ExternalLink className="w-3.5 h-3.5" aria-hidden="true" /></button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <button type="button" onClick={() => { setIsSettingsModalOpen(false); showToast?.('Open any video card or watch page to edit its metadata.', 'info'); }} className="mt-3 inline-flex items-center gap-1.5 text-[11px] text-rf-accent hover:text-rf-accent cursor-pointer"><PlayCircle className="w-3.5 h-3.5" aria-hidden="true" /> Open a watch page to edit</button>
      </div>

      {editing && (
        <CatalogEditModal
          entry={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); loadStats(); loadReviewQueue(); showToast?.('Catalog metadata saved.', 'success'); }}
        />
      )}
    </div>
  );
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X, Save, Loader2, AlertTriangle, Info } from 'lucide-react';
import { updateCatalogEntry } from '../utils/catalogApi';

function toLocalInput(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInput(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export default function CatalogEditModal({ entry, onClose, onSaved }) {
  const dialogRef = useRef(null);
  const titleRef = useRef(null);
  const [title, setTitle] = useState(entry?.title || '');
  const [description, setDescription] = useState(entry?.description || '');
  const [category, setCategory] = useState(entry?.category || '');
  const [tags, setTags] = useState((entry?.tags || []).join(', '));
  const [thumbnailOverride, setThumbnailOverride] = useState(entry?.thumbnailOverride || '');
  const [status, setStatus] = useState(entry?.status || 'published');
  const [publishedAt, setPublishedAt] = useState(toLocalInput(entry?.publishedAt));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const close = useCallback(() => {
    if (saving) return;
    onClose?.();
  }, [onClose, saving]);

  useEffect(() => {
    const timer = setTimeout(() => titleRef.current?.focus(), 30);
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [close]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (saving || !entry?.fileId) return;
    setError('');
    const trimmedThumbnail = thumbnailOverride.trim();
    if (trimmedThumbnail && !/^https?:\/\//i.test(trimmedThumbnail)) {
      setError('Thumbnail override must be a full http:// or https:// URL.');
      return;
    }
    setSaving(true);
    try {
      await updateCatalogEntry(entry.fileId, {
        title: title.trim(),
        description,
        category: category.trim(),
        tags,
        thumbnailOverride: trimmedThumbnail,
        status,
        publishedAt: fromLocalInput(publishedAt)
      });
      onSaved?.();
    } catch (err) {
      setError(err?.message || 'Could not save catalog changes.');
    } finally {
      setSaving(false);
    }
  };

  const fieldClass = 'w-full rounded-xl bg-rf-surface border border-rf-line px-3 py-2 text-sm text-rf-ink placeholder:text-rf-muted/60 focus:outline-none focus:ring-2 focus:ring-rf-accent/60';
  const labelClass = 'block text-[11px] font-semibold uppercase tracking-wider text-rf-muted mb-1.5';

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start sm:items-center justify-center overflow-y-auto bg-rf-page/75 backdrop-blur-sm p-3 sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="catalog-edit-title"
      ref={dialogRef}
      onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}
    >
      <form onSubmit={handleSubmit} className="w-full max-w-2xl rounded-2xl border border-rf-line bg-rf-surface shadow-2xl">
        <div className="flex items-start justify-between gap-3 px-4 sm:px-6 py-4 border-b border-rf-line">
          <div>
            <h2 id="catalog-edit-title" className="text-base font-bold text-rf-ink">Edit catalog metadata</h2>
            <p className="text-[11px] text-rf-muted/80 mt-0.5 break-all">{entry?.driveName || entry?.fileId}</p>
          </div>
          <button type="button" onClick={close} className="p-1.5 rounded-lg text-rf-muted hover:text-rf-ink hover:bg-rf-raised cursor-pointer" aria-label="Close catalog editor">
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="px-4 sm:px-6 py-4 grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="sm:col-span-2">
            <label htmlFor="catalog-title" className={labelClass}>Display title</label>
            <input id="catalog-title" ref={titleRef} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={300} className={fieldClass} placeholder={entry?.driveName || 'Title'} />
            {entry?.titleNeedsReview && (
              <p className="mt-1.5 flex items-start gap-1.5 text-[11px] text-amber-300">
                <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                The suggested title is low confidence. Confirm or edit it. The Drive filename is never renamed.
              </p>
            )}
          </div>

          <div className="sm:col-span-2">
            <label htmlFor="catalog-description" className={labelClass}>Description</label>
            <textarea id="catalog-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={4} maxLength={5000} className={`${fieldClass} resize-y`} placeholder="What is this video about?" />
          </div>

          <div>
            <label htmlFor="catalog-category" className={labelClass}>Category</label>
            <input id="catalog-category" value={category} onChange={(e) => setCategory(e.target.value)} maxLength={80} list="catalog-category-suggestions" className={fieldClass} placeholder={entry?.suggestedCategory || 'e.g. Movies'} />
            <datalist id="catalog-category-suggestions">
              {entry?.suggestedCategory && <option value={entry.suggestedCategory} />}
            </datalist>
          </div>

          <div>
            <label htmlFor="catalog-tags" className={labelClass}>Tags (comma separated)</label>
            <input id="catalog-tags" value={tags} onChange={(e) => setTags(e.target.value)} className={fieldClass} placeholder="action, 2024, animation" />
          </div>

          <div className="sm:col-span-2">
            <label htmlFor="catalog-thumbnail" className={labelClass}>Thumbnail override URL</label>
            <input id="catalog-thumbnail" value={thumbnailOverride} onChange={(e) => setThumbnailOverride(e.target.value)} className={fieldClass} placeholder="https://example.com/poster.jpg" inputMode="url" />
            <p className="mt-1 text-[11px] text-rf-muted/80">Leave blank to use the generated thumbnail. Playback never depends on this image.</p>
          </div>

          <div>
            <label htmlFor="catalog-status" className={labelClass}>Publication status</label>
            <select id="catalog-status" value={status} onChange={(e) => setStatus(e.target.value)} className={fieldClass}>
              <option value="published">Published — discovery and search</option>
              <option value="unlisted">Unlisted — editorial label</option>
              <option value="draft">Draft — editorial label</option>
            </select>
          </div>

          <div>
            <label htmlFor="catalog-published" className={labelClass}>Publication date</label>
            <input id="catalog-published" type="datetime-local" value={publishedAt} onChange={(e) => setPublishedAt(e.target.value)} className={fieldClass} />
          </div>

          <div className="sm:col-span-2 flex items-start gap-2 rounded-xl border border-rf-line bg-rf-surface px-3 py-2.5">
            <Info className="w-4 h-4 text-rf-muted/80 mt-0.5 shrink-0" aria-hidden="true" />
            <p className="text-[11px] text-rf-muted leading-relaxed">
              Publication status is an editorial label. It never makes a Drive file public, changes Drive permissions, or bypasses the library access checks used by the player. Members can see and play every verified video except the restricted multiverse collection.
            </p>
          </div>

          {error && (
            <div role="alert" className="sm:col-span-2 rounded-xl border border-rf-accent/40 bg-rf-accent/10 px-3 py-2 text-xs text-rf-accent/80">{error}</div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 px-4 sm:px-6 py-4 border-t border-rf-line">
          <button type="button" onClick={close} disabled={saving} className="px-4 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised border border-rf-line text-sm font-medium text-rf-muted disabled:opacity-50 cursor-pointer">Cancel</button>
          <button type="submit" disabled={saving} className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 disabled:opacity-60 text-sm font-bold text-rf-ink cursor-pointer">
            {saving ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Save className="w-4 h-4" aria-hidden="true" />}
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  );
}

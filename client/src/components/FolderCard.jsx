import React, { useEffect, useState, useMemo, memo } from 'react';
import { formatDate } from '../utils/helpers';
import { findFolderThumbnail, getFolderThumbnail, getCachedFolderArtwork, generateFolderSvg } from '../utils/folderThumbnails';
import { Folder, ChevronRight, FolderOpen, Layers } from 'lucide-react';

function FolderCardComponent({ folder, onNavigate, tvIndex }) {
  const [imgError, setImgError] = useState(false);
  const cachedArtwork = useMemo(() => getCachedFolderArtwork(folder.name), [folder.name]);
  const defaultThumb = useMemo(() => getFolderThumbnail(folder.name, folder.artworkUrl), [folder.name, folder.artworkUrl]);

  const [thumbnail, setThumbnail] = useState(() => (cachedArtwork ? cachedArtwork.url : defaultThumb));
  const [imageCredit, setImageCredit] = useState(() => cachedArtwork);

  useEffect(() => {
    if (cachedArtwork) return;

    let isCurrentFolder = true;

    findFolderThumbnail(folder.name, folder.artworkUrl).then((artwork) => {
      if (isCurrentFolder && artwork) {
        setThumbnail(typeof artwork === 'string' ? artwork : artwork.url);
        if (typeof artwork !== 'string' && artwork.sourceUrl && artwork.attribution) {
          setImageCredit(artwork);
        }
      }
    });

    return () => { isCurrentFolder = false; };
  }, [folder.name, folder.artworkUrl, cachedArtwork]);

  return (
    <article
      role="button"
      tabIndex={0}
      data-tv-index={tvIndex}
      data-tv-item-id={folder.id}
      aria-label={`Open folder collection ${folder.name}`}
      onClick={() => onNavigate(folder)}
      onKeyDown={(e) => {
        // Nested links/buttons (image credit) own their own Enter key.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onNavigate(folder);
        }
      }}
      className="group relative bg-[#0e0e13] hover:bg-[#14141b] border border-[#1b1b24] hover:border-red-600/50 rounded-2xl overflow-hidden cursor-pointer transition-all duration-200 hover:-translate-y-1 hover:shadow-xl hover:shadow-black/70 flex flex-col focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
    >
      {/* Artwork Frame - Strict aspect-video matching VideoCard */}
      <div className="relative aspect-video w-full bg-[#08080b] overflow-hidden flex items-center justify-center select-none">
        <img
          src={!imgError ? thumbnail : generateFolderSvg(folder.name)}
          alt={folder.name}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-500 ease-out"
          onError={() => setImgError(true)}
        />

        {/* Cinematic Vignette */}
        <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-black/30 to-black/25 pointer-events-none" />

        {/* Top Badges (Matches VideoCard) */}
        <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5 z-10 pointer-events-none">
          <span className="px-2 py-0.5 rounded-md bg-black/85 backdrop-blur-md text-[10px] font-bold tracking-wider text-red-400 border border-red-900/40 uppercase flex items-center gap-1 font-mono shadow-sm">
            <Layers className="w-3 h-3 text-red-500" /> COLLECTION
          </span>
          <span className="px-1.5 py-0.5 rounded-md bg-black/85 backdrop-blur-md text-[9px] font-bold tracking-wider text-amber-400 border border-amber-500/30 uppercase font-mono shadow-sm">
            4K UHD
          </span>
        </div>

        {imageCredit && (
          <a
            href={imageCredit.sourceUrl}
            target="_blank"
            rel="noreferrer"
            title={`${imageCredit.attribution}${imageCredit.licenseUrl ? ` · ${imageCredit.licenseUrl}` : ''}`}
            aria-label={`Image credit: ${imageCredit.attribution}`}
            onClick={(event) => event.stopPropagation()}
            className="absolute top-2.5 right-2.5 z-20 rounded-md bg-black/80 px-2 py-1 text-[9px] font-medium text-white/90 hover:text-white border border-white/15"
          >
            Image credit
          </a>
        )}

        {/* Bottom Banner on Poster */}
        <div className="absolute bottom-2.5 left-3 right-3 flex items-center justify-between pointer-events-none z-10">
          <span className="text-xs font-bold text-white truncate drop-shadow-md tracking-wide">
            {folder.name}
          </span>
        </div>

        {/* Hover Action Overlay */}
        <div className="absolute inset-0 bg-black/45 opacity-0 group-hover:opacity-100 transition-opacity duration-200 flex items-center justify-center backdrop-blur-[1px] pointer-events-none">
          <div className="px-3.5 py-1.5 rounded-xl bg-[#dc2626] text-white text-xs font-bold flex items-center gap-1.5 transform group-hover:scale-105 transition-transform duration-200 shadow-xl shadow-red-950/60">
            <FolderOpen className="w-3.5 h-3.5" />
            <span>Open Collection</span>
            <ChevronRight className="w-3 h-3" />
          </div>
        </div>
      </div>

      {/* Info Card Content */}
      <div className="p-3.5 flex flex-col justify-between flex-1 gap-2.5">
        <div>
          <h3
            className="text-xs sm:text-sm font-semibold text-neutral-200 group-hover:text-white line-clamp-2 transition-colors duration-150 leading-snug tracking-tight"
            title={folder.name}
          >
            {folder.name}
          </h3>
          <p className="text-[11px] text-neutral-500 line-clamp-1 mt-1 font-normal">
            Collection • Select to browse videos
          </p>
        </div>

        <div className="flex items-center justify-between text-[11px] text-neutral-400 font-medium pt-2 border-t border-[#1a1a24] tabular-nums">
          <span className="text-red-400 font-semibold flex items-center gap-1.5">
            <Folder className="w-3 h-3" /> Folder
          </span>
          <span className="text-neutral-500">{formatDate(folder.createdTime || folder.modifiedTime) || 'Folder'}</span>
        </div>
      </div>
    </article>
  );
}

export default memo(FolderCardComponent, (prev, next) => {
  return prev.folder.id === next.folder.id &&
    prev.folder.name === next.folder.name &&
    prev.tvIndex === next.tvIndex;
});

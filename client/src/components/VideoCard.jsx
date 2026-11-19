import React, { useState, memo } from 'react';
import { useDrive, useVideoWatchHistory, useIsVideoFavorite, useVideoViewCount } from '../context/DriveContext';
import { formatBytes, formatDuration, formatDate, getServerUrl } from '../utils/helpers';
import { formatViewCount, formatExactViewCount } from '../utils/viewCountHelpers';
import { Play, Film, Star, Clock, Check, Eye } from 'lucide-react';

function VideoCardComponent({ video, onPlay, tvIndex }) {
  const { toggleFavorite } = useDrive();
  const historyItem = useVideoWatchHistory(video.id);
  const isFavorite = useIsVideoFavorite(video.id);
  const specificViewCount = useVideoViewCount(video.id);
  const [imageError, setImageError] = useState(false);

  const isWatched = Boolean(
    historyItem && (historyItem.watched || historyItem.progress >= 90 || (historyItem.duration > 0 && historyItem.currentTime >= historyItem.duration - 15))
  );

  // Extract extension and resolution tags from filename
  const fileNameLower = (video.name || '').toLowerCase();
  const extensionMatch = (video.name || '').match(/\.([a-zA-Z0-9]+)$/);
  const extension = extensionMatch ? extensionMatch[1].toUpperCase() : 'VIDEO';

  let resolutionBadge = null;
  if (fileNameLower.includes('2160p') || fileNameLower.includes('4k')) {
    resolutionBadge = '4K';
  } else if (fileNameLower.includes('1080p') || fileNameLower.includes('fhd')) {
    resolutionBadge = '1080P';
  } else if (fileNameLower.includes('720p') || fileNameLower.includes('hd')) {
    resolutionBadge = '720P';
  }

  const isHevc = fileNameLower.includes('x265') || fileNameLower.includes('hevc') || fileNameLower.includes('10bit');
  const durationMillis = video.videoMediaMetadata?.durationMillis;
  const duration = durationMillis ? formatDuration(durationMillis) : null;

  // View count calculation
  const effectiveViewCount = typeof specificViewCount === 'number'
    ? specificViewCount
    : (typeof video.viewCount === 'number' ? video.viewCount : 0);
  const formattedViews = formatViewCount(effectiveViewCount, { compact: true });
  const exactViews = formatExactViewCount(effectiveViewCount);

  // Build thumbnail proxy URL (server manages Drive authentication securely)
  const serverUrl = getServerUrl();
  const queryParams = [];
  if (video.thumbnailLink) queryParams.push(`thumbUrl=${encodeURIComponent(video.thumbnailLink)}`);
  if (video.name) queryParams.push(`name=${encodeURIComponent(video.name)}`);

  const thumbnailProxyUrl = `${serverUrl}/api/drive/thumbnail/${video.id}${
    queryParams.length > 0 ? `?${queryParams.join('&')}` : ''
  }`;

  return (
    <article
      role="button"
      tabIndex={0}
      data-tv-index={tvIndex}
      data-tv-item-id={video.id}
      aria-label={`Play ${video.name} - ${exactViews}`}
      onClick={() => onPlay(video)}
      onKeyDown={(e) => {
        // Only the card itself may launch playback. A nested control (favorite,
        // a future menu button) handles its own Enter key and must never start
        // the video as a side effect.
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPlay(video);
        }
      }}
      className="group relative bg-[#0e0e13] hover:bg-[#14141b] border border-[#1b1b24] hover:border-red-600/50 rounded-2xl overflow-hidden cursor-pointer transition-all duration-200 hover:-translate-y-1 hover:shadow-xl hover:shadow-black/70 flex flex-col focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
    >
      {/* Thumbnail Frame (Strict 16:9 Aspect Ratio) */}
      <div className="relative aspect-video w-full bg-[#08080b] overflow-hidden flex items-center justify-center select-none">
        {!imageError ? (
          <img
            src={thumbnailProxyUrl}
            alt={video.name}
            loading="lazy"
            decoding="async"
            className="w-full h-full object-cover transition-transform duration-500 ease-out group-hover:scale-[1.03]"
            onError={() => setImageError(true)}
          />
        ) : (
          <div className="flex flex-col items-center justify-center text-neutral-600 gap-2 p-4 text-center">
            <Film className="w-9 h-9 stroke-[1.2] text-neutral-600" />
            <span className="text-[10px] font-mono tracking-wider text-neutral-500 font-semibold">{extension}</span>
          </div>
        )}

        {/* Cinematic Vignette */}
        <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-black/20 pointer-events-none" />

        {/* Hover Play Button Overlay */}
        <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity duration-200 flex items-center justify-center backdrop-blur-[1px] pointer-events-none">
          <div className="w-11 h-11 rounded-full bg-[#dc2626] text-white flex items-center justify-center transform group-hover:scale-110 transition-transform duration-200 shadow-xl shadow-red-950/60">
            <Play className="w-4 h-4 fill-white translate-x-0.5" />
          </div>
        </div>

        {/* Top Badges (Format & Resolution) */}
        <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5 z-10 pointer-events-none">
          <span className="px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-md text-[10px] font-bold tracking-wider text-neutral-300 border border-white/10 uppercase font-mono shadow-sm">
            {extension}
          </span>
          {resolutionBadge && (
            <span className="px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-md text-[10px] font-bold text-amber-300 border border-amber-500/20 font-mono shadow-sm">
              {resolutionBadge}
            </span>
          )}
          {isHevc && (
            <span className="hidden sm:inline-block px-1.5 py-0.5 rounded-md bg-black/80 backdrop-blur-md text-[10px] font-bold text-rose-300 border border-rose-500/20 font-mono shadow-sm">
              HEVC
            </span>
          )}
        </div>

        {/* Top Right Badges: Watched Status & Favorite Button */}
        <div className="absolute top-2.5 right-2.5 flex items-center gap-1.5 z-10">
          {isWatched && (
            <span className="px-2 py-0.5 rounded-md bg-[#dc2626] text-white text-[10px] font-black tracking-wider uppercase flex items-center gap-1 shadow-md shadow-red-950/50">
              <Check className="w-3 h-3 stroke-[3]" />
              WATCHED
            </span>
          )}

          <button
            type="button"
            aria-label={isFavorite ? `Remove ${video.name} from favorites` : `Add ${video.name} to favorites`}
            onClick={(e) => {
              e.stopPropagation();
              toggleFavorite(video.id);
            }}
            onKeyDown={(e) => {
              // Keep the card's keyboard handler out of the favorite action.
              e.stopPropagation();
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                toggleFavorite(video.id);
              }
            }}
            className={`p-1.5 rounded-full transition-all duration-150 cursor-pointer ${
              isFavorite
                ? 'bg-[#dc2626] text-white shadow-md shadow-red-950/50 scale-105'
                : 'bg-black/75 hover:bg-black text-neutral-400 hover:text-white backdrop-blur-md border border-white/10'
            }`}
            title={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
          >
            <Star className={`w-3.5 h-3.5 ${isFavorite ? 'fill-white stroke-white' : ''}`} />
          </button>
        </div>

        {/* View Count Badge on Thumbnail (Label) */}
        <div
          title={exactViews}
          className="absolute bottom-2.5 left-2.5 px-2 py-0.5 rounded-md bg-black/85 backdrop-blur-md text-[10px] font-mono font-medium text-neutral-200 border border-white/10 flex items-center gap-1 shadow-sm tabular-nums pointer-events-none"
        >
          <Eye className="w-3 h-3 text-neutral-400" />
          <span>{formattedViews}</span>
        </div>

        {/* Duration Badge */}
        {duration && (
          <div className="absolute bottom-2.5 right-2.5 px-2 py-0.5 rounded-md bg-black/85 backdrop-blur-md text-[10px] font-mono font-medium text-neutral-200 border border-white/10 flex items-center gap-1 shadow-sm tabular-nums pointer-events-none">
            <Clock className="w-3 h-3 text-neutral-400" />
            {duration}
          </div>
        )}

        {/* Continue Watching Progress Bar */}
        {historyItem && historyItem.progress > 0 && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-black/80 z-20 overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-red-600 to-rose-500 transition-all duration-300"
              style={{ width: `${isWatched ? 100 : Math.min(100, historyItem.progress)}%` }}
            />
          </div>
        )}
      </div>

      {/* Card Info Content */}
      <div className="p-3.5 flex flex-col justify-between flex-1 gap-2.5">
        <div>
          <h3
            className="text-xs sm:text-sm font-semibold text-neutral-200 group-hover:text-white line-clamp-2 transition-colors duration-150 leading-snug tracking-tight"
            title={video.name}
          >
            {video.name}
          </h3>
          {video.description && (
            <p className="text-[11px] text-neutral-500 line-clamp-1 mt-1 font-normal">
              {video.description}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between text-[11px] text-neutral-400 font-medium pt-2 border-t border-[#1a1a24] tabular-nums">
          <div className="flex items-center gap-1.5 font-mono text-neutral-400">
            <span>{formatBytes(video.size)}</span>
            <span className="text-neutral-600">•</span>
            <span
              title={exactViews}
              className="text-neutral-400 hover:text-neutral-300 flex items-center gap-1"
            >
              <Eye className="w-3 h-3 text-neutral-500" />
              <span>{formattedViews}</span>
            </span>
          </div>
          {isWatched ? (
            <span className="text-red-400 font-bold flex items-center gap-1 text-[11px]">
              <Check className="w-3 h-3 stroke-[2.5]" /> Watched
            </span>
          ) : historyItem && historyItem.progress > 0 ? (
            <span className="text-neutral-400 font-mono text-[11px] font-semibold">
              {historyItem.progress}% watched
            </span>
          ) : (
            <span className="text-neutral-500">{formatDate(video.createdTime || video.modifiedTime)}</span>
          )}
        </div>
      </div>
    </article>
  );
}

export default memo(VideoCardComponent, (prev, next) => {
  if (prev.video.id !== next.video.id) return false;
  if (prev.video.name !== next.video.name) return false;
  if (prev.video.size !== next.video.size) return false;
  if (prev.video.viewCount !== next.video.viewCount) return false;
  if (prev.tvIndex !== next.tvIndex) return false;
  return true;
});

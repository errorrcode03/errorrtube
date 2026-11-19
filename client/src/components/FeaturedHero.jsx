import React, { useState } from 'react';
import { useDrive } from '../context/DriveContext';
import { formatBytes, formatDuration, getServerUrl } from '../utils/helpers';
import { formatViewCount, formatExactViewCount } from '../utils/viewCountHelpers';
import { Play, Star, Clock, Check, HardDrive, Sparkles, Eye } from 'lucide-react';

export default function FeaturedHero({ onPlayVideo, activeTab = 'all' }) {
  const {
    files = [],
    watchHistory = {},
    favorites = [],
    toggleFavorite,
    searchQuery,
    folderStack = [],
    token,
    apiKey,
    viewCounts
  } = useDrive();

  const [imgError, setImgError] = useState(false);

  // If user is actively searching or browsing non-all tabs without candidates, omit hero to prioritize scanability
  if (searchQuery && searchQuery.trim().length > 0) return null;
  if (activeTab === 'favorites' && (!Array.isArray(favorites) || favorites.length === 0)) return null;
  if (!files || files.length === 0) return null;

  // 1. Prioritize a genuine continue-watching item
  const continueItems = files.filter((v) => {
    const hist = watchHistory?.[v.id];
    const isWatched = Boolean(
      hist && (hist.watched || hist.progress >= 90 || (hist.duration > 0 && hist.currentTime >= hist.duration - 15))
    );
    return hist && hist.progress > 0 && !isWatched;
  });

  let featuredVideo = null;
  let isContinueWatching = false;

  if (continueItems.length > 0) {
    // Pick the most recently updated continue-watching item
    continueItems.sort((a, b) => {
      const timeA = watchHistory?.[a.id]?.updatedAt || 0;
      const timeB = watchHistory?.[b.id]?.updatedAt || 0;
      return timeB - timeA;
    });
    featuredVideo = continueItems[0];
    isContinueWatching = true;
  } else if (activeTab === 'all' && folderStack.length <= 1) {
    // At library root, feature the first real video in the collection
    featuredVideo = files[0];
    isContinueWatching = false;
  }

  // If no suitable real candidate, move directly into the library
  if (!featuredVideo) return null;

  const historyItem = watchHistory?.[featuredVideo.id];
  const isFavorite = Array.isArray(favorites) && favorites.includes(featuredVideo.id);

  // Extract real metadata
  const fileNameLower = (featuredVideo.name || '').toLowerCase();
  let resolutionBadge = null;
  if (fileNameLower.includes('2160p') || fileNameLower.includes('4k')) resolutionBadge = '4K Ultra HD';
  else if (fileNameLower.includes('1080p') || fileNameLower.includes('fhd')) resolutionBadge = '1080p FHD';
  else if (fileNameLower.includes('720p') || fileNameLower.includes('hd')) resolutionBadge = '720p HD';

  const isHevc = fileNameLower.includes('x265') || fileNameLower.includes('hevc') || fileNameLower.includes('10bit');
  const durationMillis = featuredVideo.videoMediaMetadata?.durationMillis;
  const duration = durationMillis ? formatDuration(durationMillis) : null;

  // View count calculation for featured hero
  const effectiveHeroViews = typeof viewCounts?.[featuredVideo.id] === 'number'
    ? viewCounts[featuredVideo.id]
    : (typeof featuredVideo.viewCount === 'number' ? featuredVideo.viewCount : 0);
  const formattedHeroViewsCompact = formatViewCount(effectiveHeroViews, { compact: true });
  const exactHeroViews = formatExactViewCount(effectiveHeroViews);

  // Build thumbnail proxy URL (server manages Drive authentication securely)
  const serverUrl = getServerUrl();
  const queryParams = [];
  if (featuredVideo.thumbnailLink) queryParams.push(`thumbUrl=${encodeURIComponent(featuredVideo.thumbnailLink)}`);
  if (featuredVideo.name) queryParams.push(`name=${encodeURIComponent(featuredVideo.name)}`);

  const thumbnailProxyUrl = `${serverUrl}/api/drive/thumbnail/${featuredVideo.id}${
    queryParams.length > 0 ? `?${queryParams.join('&')}` : ''
  }`;

  return (
    <section
      data-tv-scope="hero"
      aria-label={`Featured video: ${featuredVideo.name} - ${exactHeroViews}`}
      className="relative mb-8 sm:mb-10 rounded-2xl sm:rounded-3xl overflow-hidden border border-[#1f1f28] bg-[#0c0c10] shadow-2xl shadow-black/80 group"
    >
      {/* Background Artwork Frame */}
      <div className="relative w-full h-[280px] sm:h-[340px] md:h-[400px] lg:h-[440px] overflow-hidden select-none">
        {!imgError ? (
          <img
            src={thumbnailProxyUrl}
            alt={featuredVideo.name}
            loading="lazy"
            decoding="async"
            className="w-full h-full object-cover object-center filter brightness-[0.72] transform group-hover:scale-[1.02] transition-transform duration-700 ease-out"
            onError={() => setImgError(true)}
          />
        ) : (
          <div className="w-full h-full bg-gradient-to-br from-[#181822] via-[#0f0f14] to-[#070709] flex items-center justify-center">
            <HardDrive className="w-16 h-16 text-neutral-800" />
          </div>
        )}

        {/* Sophisticated Layered Cinema Vignettes */}
        <div className="absolute inset-0 bg-gradient-to-t from-[#070709] via-[#070709]/60 to-transparent pointer-events-none" />
        <div className="absolute inset-0 bg-gradient-to-r from-[#070709] via-[#070709]/80 sm:via-[#070709]/60 to-transparent pointer-events-none" />
      </div>

      {/* Content Overlay */}
      <div className="absolute inset-0 p-5 sm:p-8 md:p-10 flex flex-col justify-end max-w-3xl z-10 pointer-events-none">
        <div className="pointer-events-auto space-y-3 sm:space-y-4">
          {/* Tag Pill */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold tracking-wider uppercase font-mono bg-red-950/70 border border-red-800/40 text-red-300 backdrop-blur-md shadow-sm">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
              {isContinueWatching ? 'Continue Watching' : 'Spotlight in Library'}
            </span>

            {resolutionBadge && (
              <span className="px-2.5 py-0.5 rounded-md text-[11px] font-bold font-mono bg-black/80 border border-amber-500/30 text-amber-300 backdrop-blur-md">
                {resolutionBadge}
              </span>
            )}

            {isHevc && (
              <span className="hidden sm:inline-block px-2.5 py-0.5 rounded-md text-[11px] font-bold font-mono bg-black/80 border border-rose-500/30 text-rose-300 backdrop-blur-md">
                HEVC 10-Bit
              </span>
            )}

            {/* View Count Tag Pill (Label) */}
            <span
              title={exactHeroViews}
              className="px-2.5 py-0.5 rounded-md text-[11px] font-bold font-mono bg-black/80 border border-white/20 text-neutral-300 backdrop-blur-md flex items-center gap-1.5 shadow-sm"
            >
              <Eye className="w-3 h-3 text-neutral-400" />
              <span>{formattedHeroViewsCompact}</span>
            </span>
          </div>

          {/* Actual Video Title */}
          <h2
            className="text-xl sm:text-2xl md:text-3xl lg:text-4xl font-extrabold text-white tracking-tight line-clamp-2 leading-tight drop-shadow-md"
            title={featuredVideo.name}
          >
            {featuredVideo.name}
          </h2>

          {/* Genuine Metadata */}
          <div className="flex flex-wrap items-center gap-3 text-xs sm:text-sm text-neutral-300 font-medium tabular-nums">
            {duration && (
              <span className="flex items-center gap-1.5 text-neutral-200">
                <Clock className="w-3.5 h-3.5 text-neutral-400" />
                {duration}
              </span>
            )}

            {featuredVideo.size && (
              <>
                <span className="text-neutral-600">•</span>
                <span className="font-mono text-neutral-300">{formatBytes(featuredVideo.size)}</span>
              </>
            )}

            <span className="text-neutral-600">•</span>
            <span
              title={exactHeroViews}
              className="text-neutral-300 font-medium flex items-center gap-1.5"
            >
              <Eye className="w-3.5 h-3.5 text-neutral-400" />
              <span>{exactHeroViews}</span>
            </span>

            {historyItem && historyItem.progress > 0 && (
              <>
                <span className="text-neutral-600">•</span>
                <span className="text-red-400 font-semibold font-mono">
                  {historyItem.progress}% completed
                </span>
              </>
            )}
          </div>

          {/* Watch Progress Bar for Continue Watching */}
          {historyItem && historyItem.progress > 0 && (
            <div className="w-full max-w-md h-1.5 bg-neutral-800/90 rounded-full overflow-hidden border border-white/5">
              <div
                className="h-full bg-gradient-to-r from-red-600 to-rose-500 transition-all duration-300"
                style={{ width: `${Math.min(100, historyItem.progress)}%` }}
              />
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => onPlayVideo(featuredVideo)}
              aria-label={`Play ${featuredVideo.name}`}
              className="px-5 sm:px-6 py-2.5 sm:py-3 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs sm:text-sm font-bold flex items-center gap-2 shadow-xl shadow-red-950/40 hover:shadow-red-900/50 hover:scale-[1.02] active:scale-[0.98] transition-all cursor-pointer"
            >
              <Play className="w-4 h-4 fill-white translate-x-0.5" />
              <span>{isContinueWatching ? 'Resume Playback' : 'Play Video'}</span>
            </button>

            <button
              type="button"
              onClick={() => toggleFavorite(featuredVideo.id)}
              aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
              className={`px-4 sm:px-5 py-2.5 sm:py-3 rounded-xl border text-xs sm:text-sm font-semibold flex items-center gap-2 transition-all cursor-pointer backdrop-blur-md ${
                isFavorite
                  ? 'bg-red-950/40 border-red-600/50 text-red-300 hover:bg-red-950/60'
                  : 'bg-black/60 hover:bg-black/80 border-[#2b2b38] text-neutral-200 hover:text-white'
              }`}
            >
              <Star className={`w-4 h-4 ${isFavorite ? 'fill-red-400 text-red-400' : 'text-neutral-400'}`} />
              <span className="hidden sm:inline">{isFavorite ? 'Favorited' : 'Add to Favorites'}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * View count formatting and qualification helpers for errorrTube
 */

/**
 * Determines whether the playback meets the qualification threshold.
 * - Videos with known duration >= 30s: at least 30s of actual playback
 * - Videos with known duration < 30s: at least half of duration played
 * - Duration unavailable: at least 30s of actual playback
 * A tolerance of 0.5s is allowed for timer quantization.
 */
export function isViewQualified({ playedSeconds, duration }) {
  const played = Number.isFinite(Number(playedSeconds)) ? Math.max(0, Number(playedSeconds)) : 0;
  const dur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 0;

  if (dur > 0 && dur < 30) {
    return played >= ((dur / 2) - 0.5);
  }
  return played >= 29.5;
}

/**
 * Returns formatted YouTube-style view count strings.
 * E.g.:
 * - formatExactViewCount(0) => "0 views"
 * - formatExactViewCount(1) => "1 view"
 * - formatExactViewCount(1234) => "1,234 views"
 */
export function formatExactViewCount(count) {
  const num = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;
  if (num === 1) return '1 view';
  return `${num.toLocaleString('en-US')} views`;
}

/**
 * Returns YouTube-style view count strings, with optional compact notation for badges/cards.
 * E.g.:
 * - compact=true, 950 => "950 views"
 * - compact=true, 1250 => "1.2K views"
 * - compact=true, 15400 => "15K views"
 * - compact=true, 1200000 => "1.2M views"
 */
export function formatViewCount(count, { compact = true } = {}) {
  const num = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;

  if (!compact || num < 1000) {
    return formatExactViewCount(num);
  }

  if (num < 1000000) {
    const val = num < 10000 ? (num / 1000).toFixed(1) : Math.floor(num / 1000).toString();
    return `${val.replace(/\.0$/, '')}K views`;
  }

  if (num < 1000000000) {
    const val = num < 10000000 ? (num / 1000000).toFixed(1) : Math.floor(num / 1000000).toString();
    return `${val.replace(/\.0$/, '')}M views`;
  }

  const val = (num / 1000000000).toFixed(1).replace(/\.0$/, '');
  return `${val}B views`;
}

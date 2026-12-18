import { normalizeAudioDelay } from './audioDelay.js';
import { isDirectTrackId } from './audioLanguage.js';

// Dynamic server URL based on current host (supports both localhost on PC and LAN IP on mobile)
export function getServerUrl() {
  // Optional chain: outside Vite (plain node --test runs) import.meta.env is
  // undefined, and the dev-origin shortcut is irrelevant there anyway.
  if (import.meta.env?.DEV) return window.location.origin;
  if (typeof window !== 'undefined' && window.location) {
    // Production (including HTTPS tunnel hosts) serves the app and API from
    // the same origin. Keep Vite's separate dev-server routing for local dev.
    if (window.location.protocol === 'https:' || window.location.port === '5000' || !window.location.port) {
      return window.location.origin;
    }
    const hostname = window.location.hostname || 'localhost';
    return `http://${hostname}:5000`;
  }
  return 'http://localhost:5000';
}

// Convert bytes to human readable format (MB, GB)
export function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

// Convert seconds or milliseconds to HH:MM:SS
export function formatDuration(secondsOrMillis) {
  if (!secondsOrMillis) return '00:00';
  let totalSec = typeof secondsOrMillis === 'string' ? parseFloat(secondsOrMillis) : Number(secondsOrMillis);
  if (!Number.isFinite(totalSec) || totalSec <= 0) return '00:00';
  // If it's milliseconds from Google Drive metadata
  if (totalSec > 100000) {
    totalSec = Math.floor(totalSec / 1000);
  }
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = Math.floor(totalSec % 60);

  if (hrs > 0) {
    return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
  }
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

// Format ISO date string to readable format
export function formatDate(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}

// Safely merge two watch history maps while permanently preserving "watched: true" status
export function mergeWatchHistories(base = {}, incoming = {}) {
  const merged = { ...base };
  for (const [fileId, inc] of Object.entries(incoming || {})) {
    const cur = merged[fileId];
    if (!cur) {
      const isWatched = Boolean(
        inc?.watched ||
        inc?.progress >= 90 ||
        (inc?.duration > 0 && inc?.currentTime >= inc.duration - 15)
      );
      merged[fileId] = {
        ...inc,
        progress: isWatched ? 100 : (inc?.progress || 0),
        watched: isWatched,
        updatedAt: inc?.updatedAt || Date.now()
      };
    } else {
      const isWatched = Boolean(
        cur?.watched ||
        inc?.watched ||
        cur?.progress >= 90 ||
        inc?.progress >= 90 ||
        (cur?.duration > 0 && cur?.currentTime >= cur.duration - 15) ||
        (inc?.duration > 0 && inc?.currentTime >= inc.duration - 15)
      );
      const useIncomingTime = (inc?.updatedAt || 0) >= (cur?.updatedAt || 0);
      const title = (typeof inc?.title === 'string' && inc.title.trim())
        ? inc.title
        : (typeof cur?.title === 'string' ? cur.title : '');
      merged[fileId] = {
        currentTime: useIncomingTime ? inc.currentTime : cur.currentTime,
        duration: inc?.duration || cur?.duration || 0,
        progress: isWatched ? 100 : Math.max(cur?.progress || 0, inc?.progress || 0),
        watched: isWatched,
        updatedAt: Math.max(cur?.updatedAt || 0, inc?.updatedAt || 0, Date.now()),
        ...(title ? { title } : {})
      };
    }
  }
  return merged;
}

// Containers that HTML5 <video> cannot demux at all. These must go through the
// server remuxer instead of a direct byte-range request.
const UNSUPPORTED_CONTAINERS = [
  '.mkv', '.avi', '.wmv', '.flv', '.ts', '.3gp',
  '.mpg', '.mpeg', '.mpe', '.m2ts', '.mts', '.m2v', '.vob',
  '.asf', '.rm', '.rmvb', '.ogv', '.ogm', '.divx', '.evo'
];

// Determine if a video can be natively direct-streamed via HTTP 206 byte-ranges without server transcoding
export function canDirectStream(fileNameOrVideo) {
  if (!fileNameOrVideo) return true;
  if (typeof fileNameOrVideo === 'object') {
    if (fileNameOrVideo.mediaInfo && typeof fileNameOrVideo.mediaInfo.canDirectStream === 'boolean') {
      return fileNameOrVideo.mediaInfo.canDirectStream;
    }
    return canDirectStream(fileNameOrVideo.name);
  }
  const name = String(fileNameOrVideo).toLowerCase();
  // Containers unsupported natively by browsers in standard HTML5 <video src>:
  return !UNSUPPORTED_CONTAINERS.some(ext => name.endsWith(ext));
}

// Containers whose video track is essentially never browser-decodable, so the
// visual frames must be re-encoded to H.264 instead of only being remuxed.
const TRANSCODE_CONTAINERS = [
  '.avi', '.wmv', '.asf', '.mpg', '.mpeg', '.mpe', '.m2v', '.vob',
  '.ogv', '.ogm', '.rm', '.rmvb', '.divx', '.flv', '.evo'
];

// Determine if video visual frames need transcoding (legacy/incompatible codecs only)
export function needsVideoTranscode(fileNameOrVideo) {
  if (!fileNameOrVideo) return false;
  if (typeof fileNameOrVideo === 'object') {
    if (fileNameOrVideo.mediaInfo && typeof fileNameOrVideo.mediaInfo.needsVideoTranscode === 'boolean') {
      return fileNameOrVideo.mediaInfo.needsVideoTranscode;
    }
    return needsVideoTranscode(fileNameOrVideo.name);
  }
  const name = String(fileNameOrVideo).toLowerCase();
  return TRANSCODE_CONTAINERS.some(ext => name.endsWith(ext)) ||
    name.includes('xvid') || name.includes('divx') || name.includes('mpeg4') || name.includes('h263');
}

// iPadOS reports a desktop Mac user agent, so touch points are required to
// distinguish an iPad from a real Mac. All Apple iOS / iPadOS browsers (Safari,
// Chrome CriOS, Firefox FxiOS, Edge EdgiOS) use Apple WebKit & AVPlayer media engine,
// which requires HLS for converted streams because progressive chunked MP4 is unsupported.
export function isAppleMobileDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIOS;
}

export function isAppleMobileSafari() {
  return isAppleMobileDevice();
}

let nativeHlsSupport = null;
export function supportsNativeHls() {
  if (nativeHlsSupport !== null) return nativeHlsSupport;
  if (typeof document === 'undefined') return false;
  try {
    const probe = document.createElement('video');
    nativeHlsSupport = Boolean(probe.canPlayType('application/vnd.apple.mpegurl'));
  } catch {
    nativeHlsSupport = false;
  }
  return nativeHlsSupport;
}

export function shouldUseHlsForConversion() {
  return isAppleMobileDevice() && supportsNativeHls();
}

/**
 * Best-effort client bandwidth hint. WebView/Android/TV browsers may omit the
 * Network Information API, in which case the server's own delivery ceiling is
 * the only bound. The 70% factor leaves room for protocol overhead and jitter.
 */
export function getClientMaxBitrateKbps(nav = (typeof navigator !== 'undefined' ? navigator : null)) {
  if (!nav) return null;
  const connection = nav.connection || nav.mozConnection || nav.webkitConnection;
  if (connection?.saveData) return 800;
  const downlink = Number(connection?.downlink);
  if (!Number.isFinite(downlink) || downlink <= 0) return null;
  return Math.round(Math.min(8000, Math.max(400, downlink * 1000 * 0.7)));
}

// Build the server-proxied thumbnail URL for a video card, hero, or poster.
// When the server has a validated AI-generated 1920x1080 WebP it returns a
// versioned URL; otherwise this keeps the existing Drive thumbnail proxy path
// (which itself falls back to artwork/SVG while generation is pending).
export function buildVideoThumbnailUrl(video) {
  if (!video || !video.id) return '';
// The owner can pin an external poster in the catalog. It is validated by
// the server and only replaces the artwork; playback still uses `id`.
const override = video.thumbnailOverride || video.catalog?.thumbnailOverride;
if (typeof override === 'string' && /^https?:\/\//i.test(override)) {
return override;
}
  const serverUrl = getServerUrl();
  const aiUrl = video.aiThumbnail?.url;
  if (typeof aiUrl === 'string' && aiUrl) {
    return aiUrl.startsWith('http') ? aiUrl : `${serverUrl}${aiUrl}`;
  }

  return `${serverUrl}/api/drive/thumbnail/${encodeURIComponent(video.id)}`;
}

// Presentation title for catalog items. Playback, codec detection and stream
// selection must keep using `name` (the Drive filename); only the UI uses this.
export function getVideoDisplayTitle(video) {
 if (!video) return '';
 const candidate = video.displayTitle || video.catalogTitle || video.catalog?.title;
 if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
 return typeof video.name === 'string' ? video.name : '';
}

// Unified stream URL builder with consistent auth, tokens, range vs convert query parameters
export function buildStreamUrl(videoObj, options = {}) {
  if (!videoObj || !videoObj.id) return '';

  const {
    track = 'direct',
    ss = 0,
    boostVal = 1,
    // Audio/video offset in SECONDS; positive delays the audio, negative
    // advances it. Normalized here so every caller (quality change, track
    // switch, recovery retry, handoff) serializes the same value once.
    delayVal = 0,
    transcodeVid = false,
    isWarmup = false,
    playerId = ''
  } = options;
  const audioDelay = normalizeAudioDelay(delayVal);
  const requestedTrack = typeof track === 'string' ? track.trim() : track;

  const q = [];
  if (videoObj.name) q.push(`name=${encodeURIComponent(videoObj.name)}`);
  // Drive credentials and device authorization stay server-side / in cookies;
  // neither secrets nor bearer credentials belong in media URLs or logs.
  if (isWarmup) q.push('isWarmup=true');

  const rawDur = options.dur || (videoObj.videoMediaMetadata?.durationMillis
    ? parseInt(videoObj.videoMediaMetadata.durationMillis, 10) / 1000
    : (videoObj.duration > 0 ? videoObj.duration : 0));
  if (rawDur > 0) {
    q.push(`dur=${Math.round(rawDur * 100) / 100}`);
  }

  // A direct passthrough is only possible for the original audio with no
  // offset; anything else needs the converter.
  const needsConversion = requestedTrack !== 'direct' || transcodeVid || boostVal > 1 || audioDelay !== 0;
  if (needsConversion) {
    q.push('convert=true');
    // The server maps this id with `-map 0:a:<n>`; a missing or malformed
    // track id must never turn into audioTrack=NaN, which silently plays track
    // 0 (the original language) after a language switch.
    q.push(`audioTrack=${requestedTrack === 'direct' ? '0' : (Number.isInteger(Number(requestedTrack)) && Number(requestedTrack) >= 0 ? String(Number(requestedTrack)) : '0')}`);
    if (transcodeVid) {
      q.push('transcodeVideo=true');
    }
    if (ss > 0) {
      q.push(`ss=${Math.round(ss * 100) / 100}`);
    }
    if (boostVal > 1) {
      q.push(`boost=${boostVal}`);
    }
    if (audioDelay !== 0) {
      q.push(`audioDelay=${audioDelay}`);
    }
    // An explicit quality tier (manual Quality selection) becomes the output
    // ceiling and must reach HLS manifests and segment requests as well; Auto
    // keeps the bandwidth guess so the server's own policy still decides.
    const clientMaxBitrateKbps = options.maxBitrateKbps || getClientMaxBitrateKbps();
    if (clientMaxBitrateKbps) {
      q.push(`maxBitrate=${clientMaxBitrateKbps}`);
    }
    if (options.qualityHeight > 0) {
      // The server scales the encode to this tier, so the label is real.
      q.push(`quality=${Math.round(options.qualityHeight)}`);
    }
    if (playerId && !isWarmup && !shouldUseHlsForConversion()) {
      q.push(`pid=${encodeURIComponent(playerId)}`);
    }
  }

  const qs = q.length ? `?${q.join('&')}` : '';
  if (needsConversion && shouldUseHlsForConversion()) {
    // Same-origin authenticated HLS manifest. Apple WebKit requests the segments
    // relative to this URL, so the paired-device cookie is sent automatically.
    return `${getServerUrl()}/api/stream/${videoObj.id}/hls.m3u8${qs}`;
  }
  return `${getServerUrl()}/api/stream/${videoObj.id}${qs}`;
}

/**
 * Computes the single consistent initial playback plan used by both initial
 * render and mount effects so the player never starts one request and aborts it
 * immediately with a duplicate load.
 *
 * `options.preferredTrackId` is the audio track chosen from the session's
 * preferred language (or the file's original track). A numeric track id is a
 * converted stream, which is only possible when the source is convertible;
 * otherwise the plan stays on the direct passthrough.
 */
export function resolveInitialStreamPlan(targetVideo, historyMap, playerId = '', options = {}) {
  const rawMetaDur = targetVideo?.videoMediaMetadata?.durationMillis
    ? parseInt(targetVideo.videoMediaMetadata.durationMillis, 10) / 1000
    : 0;
  const metaDur = Number.isFinite(rawMetaDur) && rawMetaDur > 0 ? rawMetaDur : 0;
  const resumeProgress = historyMap?.[targetVideo?.id];
  const initialResumeTime = (resumeProgress && resumeProgress.currentTime > 5 && (!metaDur || resumeProgress.currentTime < metaDur - 10))
    ? resumeProgress.currentTime
    : 0;
  // A saved manual quality must be in effect from the very first request. It
  // forces the converted path until the user returns to Auto.
  const qualityHeight = Number(options.qualityHeight) > 0 ? Math.round(Number(options.qualityHeight)) : 0;
  const wantsQuality = qualityHeight > 0;
  const transcodeNeeded = needsVideoTranscode(targetVideo) || wantsQuality;
  const directPossible = canDirectStream(targetVideo) && !wantsQuality && !transcodeNeeded;
  const audioDelay = normalizeAudioDelay(options.audioDelay);
  const preferredTrack = options.preferredTrackId;
  const hasPreferredTrack = preferredTrack != null && !isDirectTrackId(preferredTrack);

  // Direct passthrough plays the file's original first track. Keep it when
  // that track already satisfies the session preference and no conversion
  // (container, codec, quality tier, or A/V delay) is required; otherwise
  // request the converted stream for the resolved track index.
  let initialTrack;
  if (hasPreferredTrack) {
    if (options.preferredIsOriginalTrack && directPossible && audioDelay === 0) {
      initialTrack = 'direct';
    } else {
      initialTrack = String(preferredTrack);
    }
  } else {
    initialTrack = (directPossible && audioDelay === 0) ? 'direct' : '0';
  }

  const converted = initialTrack !== 'direct' || !directPossible || transcodeNeeded || audioDelay !== 0;
  const isWarmup = Boolean(options.isWarmup);
  const url = buildStreamUrl(targetVideo, {
    track: initialTrack,
    ss: converted ? initialResumeTime : 0,
    boostVal: 1,
    // Direct playback cannot carry an offset and the server only applies it to
    // a converted stream, so only that path serializes it.
    delayVal: converted ? audioDelay : 0,
    transcodeVid: transcodeNeeded,
    isWarmup,
    playerId,
    maxBitrateKbps: options.qualityKbps || null,
    qualityHeight
  });
  return { metaDur, initialResumeTime, directPossible, transcodeNeeded, initialTrack, converted, url, qualityHeight, audioDelay };
}


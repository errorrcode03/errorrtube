// Dynamic server URL based on current host (supports both localhost on PC and LAN IP on mobile)
export function getServerUrl() {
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
      merged[fileId] = {
        currentTime: useIncomingTime ? inc.currentTime : cur.currentTime,
        duration: inc?.duration || cur?.duration || 0,
        progress: isWatched ? 100 : Math.max(cur?.progress || 0, inc?.progress || 0),
        watched: isWatched,
        updatedAt: Math.max(cur?.updatedAt || 0, inc?.updatedAt || 0, Date.now())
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

// Unified stream URL builder with consistent auth, tokens, range vs convert query parameters
export function buildStreamUrl(videoObj, options = {}) {
  if (!videoObj || !videoObj.id) return '';

  const {
    track = 'direct',
    ss = 0,
    boostVal = 1,
    delayVal = 0,
    transcodeVid = false,
    isWarmup = false
  } = options;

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

  if (track === 'direct' && !transcodeVid && boostVal <= 1 && delayVal === 0) {
    // Direct range stream without FFmpeg conversion (native HTTP 206 byte ranges)
  } else {
    q.push('convert=true');
    q.push(`audioTrack=${track === 'direct' ? '0' : track}`);
    if (transcodeVid) {
      q.push('transcodeVideo=true');
    }
    if (ss > 0) {
      q.push(`ss=${Math.round(ss * 100) / 100}`);
    }
    if (boostVal > 1) {
      q.push(`boost=${boostVal}`);
    }
    if (delayVal !== 0) {
      q.push(`audioDelay=${delayVal}`);
    }
  }

  const qs = q.length ? `?${q.join('&')}` : '';
  const needsConversion = !(track === 'direct' && !transcodeVid && boostVal <= 1 && delayVal === 0);
  if (needsConversion && shouldUseHlsForConversion()) {
    // Same-origin authenticated HLS manifest. Apple WebKit requests the segments
    // relative to this URL, so the paired-device cookie is sent automatically.
    return `${getServerUrl()}/api/stream/${videoObj.id}/hls.m3u8${qs}`;
  }
  return `${getServerUrl()}/api/stream/${videoObj.id}${qs}`;
}


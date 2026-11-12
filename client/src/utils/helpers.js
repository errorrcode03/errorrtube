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
  if (name.endsWith('.mkv') || name.endsWith('.avi') || name.endsWith('.wmv') || name.endsWith('.flv') || name.endsWith('.ts') || name.endsWith('.3gp')) {
    return false;
  }
  return true;
}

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
  return name.endsWith('.avi') || name.endsWith('.wmv') || name.includes('xvid') || name.includes('divx') || name.includes('mpeg4');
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
  return `${getServerUrl()}/api/stream/${videoObj.id}${qs}`;
}


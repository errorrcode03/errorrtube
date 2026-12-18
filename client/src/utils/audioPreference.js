/**
 * Session-scoped preferred audio language and probed media-info cache.
 *
 * When the viewer picks an audio language, that choice follows them to every
 * later video (manual next, autoplay, playlist/folder navigation, search,
 * discovery, watch page, history) for as long as the app or website stays open
 * — and then disappears.
 *
 * Lifecycle:
 * - Both values live in closure variables of this module, i.e. in JavaScript
 *   memory owned by the current document. Nothing is written to localStorage,
 *   sessionStorage, IndexedDB, cookies or the account profile, so it is not a
 *   permanent user preference and is never synced between devices or users.
 * - Browser / PWA: the document (and this module instance) is destroyed when the
 *   tab/PWA window closes or reloads, so the preference ends with the session.
 * - Android WebView (the APK): MainActivity hosts one WebView; the preference
 *   survives in-app navigation, onPause/onResume backgrounding, and rotation,
 *   and resets when the WebView is destroyed, the OS kills the process, the
 *   user signs out/switches accounts/reconnects/changes server (which reloads
 *   the origin), or onRenderProcessGone reloads the page.
 * - Explicit in-app session ends (sign-out, account switch, unpair, disconnect,
 *   or session expiration/revocation in DriveContext) call
 *   `clearAudioLanguagePreference()`, which also clears the session media-info
 *   cache so another account never inherits stale probes.
 *
 * Only a language *identity* is stored: the normalized code, its primary
 * subtag, the normalized language name (when known or explicit), display label,
 * and provenance. Track indices are never used to match tracks across files.
 */

const PREFERENCE_VERSION = 1;

let currentPreference = null;
const sessionMediaInfoCache = new Map();

/**
 * Parse a normalized language descriptor (see audioLanguage.js) such as
 * `{ code: 'en', base: 'en', name: 'english' }`.
 */
function toLanguageIdentity(descriptor) {
  if (!descriptor || typeof descriptor !== 'object') return null;
  const code = typeof descriptor.code === 'string' && descriptor.code && descriptor.code !== 'und'
    ? descriptor.code
    : null;
  const base = typeof descriptor.base === 'string' && descriptor.base ? descriptor.base : null;
  const name = typeof descriptor.name === 'string' && descriptor.name && descriptor.name !== 'unknown'
    ? descriptor.name
    : null;
  if (!code && !base && !name) return null;
  return { code, base, name };
}

function sameIdentity(a, b) {
  if (!a || !b) return false;
  return a.code === b.code && a.base === b.base && a.name === b.name;
}

/**
 * Record the viewer's preferred audio language for this session.
 * Returns the stored preference, or the previous one when `language` carries no
 * usable identity (an "und" track must not erase the preference).
 */
export function setAudioLanguagePreference(language, meta = {}) {
  const identity = toLanguageIdentity(language);
  if (!identity) return currentPreference ? { ...currentPreference } : null;

  const next = {
    version: PREFERENCE_VERSION,
    ...identity,
    rawCode: typeof language?.rawCode === 'string'
      ? language.rawCode
      : (identity.code || identity.base || ''),
    display: typeof language?.display === 'string' && language.display
      ? language.display
      : (identity.name || identity.code || identity.base || ''),
    source: {
      videoId: meta.videoId != null ? String(meta.videoId) : null,
      trackId: meta.trackId != null ? String(meta.trackId) : null,
      // Informational only. Resolution never relies on an index.
      trackIndex: Number.isInteger(meta.trackIndex) ? meta.trackIndex : null
    },
    updatedAt: Date.now()
  };

  // Re-picking the same language refreshes provenance; picking a different one
  // replaces it. Either way there is exactly one session preference.
  currentPreference = sameIdentity(currentPreference, next)
    ? { ...next, updatedAt: Date.now() }
    : next;
  return { ...currentPreference };
}

/** The current session preference, or null when none is active. */
export function getAudioLanguagePreference() {
  return currentPreference ? { ...currentPreference } : null;
}

export function hasAudioLanguagePreference() {
  return currentPreference !== null;
}

/**
 * End the preference. Called on explicit session ends and account switches.
 * (Does not clear cached media probes unless `clearSessionMediaInfo` is called.)
 */
export function clearAudioLanguagePreference() {
  const had = currentPreference;
  currentPreference = null;
  return had !== null;
}

/**
 * Session-scoped media-info cache shared across VideoPlayer mounts so
 * pre-probing `nextVideo` during playback or warmup avoids an extra restart on
 * handoff even when ErrorBoundary/key remounts VideoPlayer.
 */
export function getSessionMediaInfo(videoId) {
  if (!videoId) return null;
  return sessionMediaInfoCache.get(String(videoId)) || null;
}

export function setSessionMediaInfo(videoId, mediaInfo) {
  if (!videoId || !mediaInfo || typeof mediaInfo !== 'object') return;
  sessionMediaInfoCache.set(String(videoId), mediaInfo);
}

export function clearSessionMediaInfo() {
  sessionMediaInfoCache.clear();
}

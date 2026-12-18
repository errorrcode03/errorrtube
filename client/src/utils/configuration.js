/**
 * Pure model for the dedicated Configuration page: the navigation route, the
 * visible section/option catalog, and how each control persists through the
 * app's EXISTING preference stores.
 *
 * The page component (components/ConfigurationPage.jsx) renders exactly what
 * this module declares, so the option list, labels and persistence wiring are
 * unit-testable without a DOM.
 *
 * Persistence contract (no second preference store is introduced):
 * - Library sort -> DriveContext `sortBy`/`setSortBy`, which flows through the
 *   existing per-account preference persistence (server account preferences +
 *   local mirror). Values are the shared LIBRARY_SORT_OPTIONS.
 * - Playback quality -> the player's own `errorrtube.playbackQuality` storage
 *   (utils/videoQuality.js storeQuality/resolveInitialQuality). The player
 *   reads it when a video opens and writes when its in-player quality menu is
 *   used; in multi-user mode the key is account-scoped so the default cannot
 *   leak between accounts.
 * - Auto-play next -> the existing account `autoPlayNext` preference via
 *   DriveContext.
 * - Audio boost and audio/language tracks are per-playback player controls,
 *   not app preferences: they are surfaced here as pointers to the player's
 *   settings menu so the page never creates a conflicting preference.
 */

import { LIBRARY_SORT_CHOICES, LIBRARY_SORT_OPTIONS } from './librarySort.js';
import { QUALITY_AUTO, QUALITY_LEVELS, qualityLevelForLabel, storeQuality, resolveInitialQuality } from './videoQuality.js';

export const CONFIGURATION_HASH = '#configuration';

/** True when the browser location hash selects the Configuration page. */
export function isConfigurationHash(hash) {
  if (typeof hash !== 'string') return false;
  return hash.split('?')[0] === CONFIGURATION_HASH;
}

/**
 * Which primary surface App renders. The dedicated Configuration page is a
 * top-level destination: choosing it from the navbar must open it even while a
 * search query or a watch route is active (closing it returns to that surface
 * through browser history). Keeping this decision pure makes the precedence
 * testable and stops the page from being silently shadowed by search results.
 */
export function resolvePrimaryView({ configurationOpen = false, watchRouteId = null, searchQuery = '' } = {}) {
  if (configurationOpen) return 'configuration';
  if (watchRouteId) return 'watch';
  if (typeof searchQuery === 'string' && searchQuery.trim()) return 'search';
  return 'library';
}

/** Sections rendered at the top of the page, in order. */
export function configurationSections() {
  return [
    { id: 'library', label: 'Library' },
    { id: 'playback', label: 'Playback' }
  ];
}

/**
 * The visible Library choices. Exactly the shared library sort catalog: the
 * existing orders stay available and the two unwatched orders use their exact
 * user-facing labels. The unwatched descriptions document the app-wide rules
 * (current account's watch history, Drive upload time ordering).
 */
export function librarySortChoices() {
  return LIBRARY_SORT_CHOICES.map((choice) => ({
    ...choice,
    description: isUnwatchedChoice(choice.value)
      ? 'Only videos this account has not watched, ordered by their Google Drive upload time (never modified time).'
      : ''
  }));
}

function isUnwatchedChoice(value) {
  return value === 'unwatched-asc' || value === 'unwatched-desc';
}

/**
 * A Configuration page sort choice is only offered when the underlying sort
 * engine accepts its value — the page can never drift from the library's
 * actual sorting behavior or the server's preference validation.
 */
export function isOfferableSortChoice(value) {
  return LIBRARY_SORT_OPTIONS.includes(value);
}

/**
 * Playback quality choices for the page: the player's own tiers. The player
 * may disable individual tiers per video (source resolution, host ceiling),
 * but the stored default is always one of these labels.
 */
export function playbackQualityChoices() {
  return [
    {
      id: QUALITY_AUTO,
      label: 'Auto',
      description: 'Adaptive: matches the stream to the connection automatically.'
    },
    ...QUALITY_LEVELS.map((level) => ({
      id: level.label,
      label: level.label,
      description: `Re-encodes at up to ${level.maxBitrateKbps} kbps (max ${level.maxHeight}p).`
    }))
  ];
}

/**
 * Validate + persist a playback quality choice through the player's own
 * storage. Unknown labels are rejected so the stored value always matches a
 * tier the player can resolve again on the next video.
 */
export function persistPlaybackQuality(
  value,
  storage = (typeof window !== 'undefined' ? window.localStorage : null),
  accountId = ''
) {
  if (value !== QUALITY_AUTO && !qualityLevelForLabel(value)) return null;
  storeQuality(value, storage, accountId);
  return value;
}

/** The saved default quality the player will use for the next video. */
export function readPlaybackQuality(
  storage = (typeof window !== 'undefined' ? window.localStorage : null),
  accountId = ''
) {
  return resolveInitialQuality(storage, accountId);
}

/**
 * Playback controls that exist only inside a running player session (they
 * depend on the video being played and its probed tracks). The Configuration
 * page shows these as pointers, not as second preferences.
 */
export function inPlaybackControls() {
  return [
    {
      id: 'audio-boost',
      label: 'Audio boost',
      description: 'Boost dialogue 1x/1.5x/2x while a video plays: player settings menu \u2192 Boost. Direct streams amplify in place; converted streams switch the server-side boost while keeping position and play state.'
    },
    {
      id: 'audio-language',
      label: 'Audio track / language',
      description: 'Pick a language track (or the original Direct Stream) while a video plays: player settings menu \u2192 Audio. Your selection, position and play/pause state are preserved across the switch.'
    },
    {
      id: 'quality-live',
      label: 'Quality (live)',
      description: 'Change quality during playback from the player settings menu \u2192 Quality; the video, position and play state are preserved. The default tier saved above applies to the next video you open.'
    }
  ];
}

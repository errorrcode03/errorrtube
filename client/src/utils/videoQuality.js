/**
 * YouTube-style quality choices for converted playback.
 *
 * Quality is a delivery-quality tier, not a second copy of the file: the
 * server re-encodes the request down to the tier's bitrate ceiling (and
 * resolution cap) through the same `maxBitrate` parameter it already applies
 * to Auto. Choosing "720p" therefore really changes the delivered bytes on
 * a converted stream, and Auto keeps the adaptive/default behavior.
 *
 * The tiers mirror `server/streamBitrate.js`. Keep both lists in sync: the
 * server re-clamps every request against its configured ceiling, and the
 * client must never offer a label the host cannot deliver.
 */

export const QUALITY_AUTO = 'auto';

// Ascending ceilings, so the first tier that fits a request wins.
export const QUALITY_LEVELS = Object.freeze([
  Object.freeze({ label: '480p', maxBitrateKbps: 900, maxHeight: 480 }),
  Object.freeze({ label: '720p', maxBitrateKbps: 2000, maxHeight: 720 }),
  Object.freeze({ label: '1080p', maxBitrateKbps: 4000, maxHeight: 1080 }),
  Object.freeze({ label: '1440p', maxBitrateKbps: 7000, maxHeight: 1440 }),
  Object.freeze({ label: '2160p', maxBitrateKbps: 12000, maxHeight: 2160 })
]);

export const MIN_QUALITY_BITRATE_KBPS = 400;
export const QUALITY_TOLERANCE_RATIO = 1.05;

const PLAYBACK_QUALITY_STORAGE_KEY = 'errorrtube.playbackQuality';

/**
 * Existing quality preference storage. In multi-user mode the key is scoped to
 * the signed-in account so one account's saved default cannot leak into
 * another account on the same browser; single-user/anonymous playback keeps
 * using the original global key for backward compatibility.
 */
export function playbackQualityStorageKey(accountId) {
  const id = typeof accountId === 'string' ? accountId.trim() : '';
  return id ? `${PLAYBACK_QUALITY_STORAGE_KEY}:${id}` : PLAYBACK_QUALITY_STORAGE_KEY;
}

function positiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

export function qualityLevelForLabel(label) {
  return QUALITY_LEVELS.find((level) => level.label === label) || null;
}

/**
 * Largest tier the source itself can feed. A 480p source cannot produce a
 * 720p stream, so higher tiers are not offered for it.
 */
export function sourceTopLevelLabel(height) {
  const sourceHeight = positiveNumber(height);
  if (!sourceHeight) return null;
  let label = null;
  for (const level of QUALITY_LEVELS) {
    if (level.maxHeight <= sourceHeight + 24) label = level.label;
  }
  return label;
}

/**
 * Highest frame height the host can render for a given bitrate ceiling.
 * Mirrors server/streamBitrate.js; above 2 Mbps the source size is kept.
 */
export function maxQualityHeightForBitrate(kbps) {
  const rate = positiveNumber(kbps);
  if (!rate) return 720;
  if (rate <= 900) return 480;
  if (rate <= 2000) return 720;
  return Infinity;
}

export function formatSourceQuality(height) {
  const sourceHeight = positiveNumber(height);
  if (!sourceHeight) return null;
  return `${Math.round(sourceHeight)}p source`;
}

/**
 * Why manual quality cannot be offered for this item, or null when any
 * requested tier can be delivered.
 */
export function qualityUnsupportedReason({ fileType, canDirectPlay, serverMaxBitrateKbps } = {}) {
  if (fileType === 'image' || fileType === 'audio') return `Quality selection is not available for ${fileType} items.`;
  if (!positiveNumber(serverMaxBitrateKbps)) {
    return 'This server did not report its quality range, so only Auto is available.';
  }
  // A direct passthrough of the original file can only ever be the source
  // quality; the selected audio track decides whether conversion is in play.
  if (canDirectPlay === false) {
    return 'The current stream is a direct passthrough of the original file. Switch to a converted audio track or enable video compatibility to change quality.';
  }
  if (serverMaxBitrateKbps <= MIN_QUALITY_BITRATE_KBPS) {
    return 'The host delivery ceiling is too low for manual quality tiers.';
  }
  return null;
}

/**
 * Build the Quality menu. `canConvert` false means the current stream is a
 * direct passthrough of the source file: every manual tier is shown but
 * disabled with a reason, because the server cannot re-encode that stream
 * without moving to the converted path.
 */
export function buildQualityOptions({
  canConvert = true,
  sourceHeight = 0,
  serverMaxBitrateKbps = null,
  sourceBitrateKbps = null,
  fileType = 'video'
} = {}) {
  const auto = {
    id: QUALITY_AUTO,
    label: 'Auto',
    badge: canConvert ? 'Adaptive' : 'Direct',
    description: canConvert
      ? 'Matches the stream to the connection automatically.'
      : 'Plays the original source stream without re-encoding.',
    maxBitrateKbps: null,
    maxHeight: null,
    effectiveMaxBitrateKbps: positiveNumber(serverMaxBitrateKbps) ? Math.round(Number(serverMaxBitrateKbps)) : null,
    disabled: false,
    reason: ''
  };

  const unsupported = qualityUnsupportedReason({ fileType, canDirectPlay: canConvert, serverMaxBitrateKbps });
  const serverCeiling = positiveNumber(serverMaxBitrateKbps);
  const sourceRate = positiveNumber(sourceBitrateKbps);
  const sourceHeightValue = positiveNumber(sourceHeight);
  const topLabel = sourceTopLevelLabel(sourceHeight);
  const topIndex = topLabel ? QUALITY_LEVELS.findIndex((level) => level.label === topLabel) : -1;

  const manual = QUALITY_LEVELS.map((level, index) => {
    const base = {
      id: level.label,
      label: level.label,
      badge: sourceRate ? `~${Math.round(Math.min(sourceRate, level.maxBitrateKbps))} kbps` : '',
      description: `Re-encodes the stream at up to ${level.maxBitrateKbps} kbps.`,
      maxBitrateKbps: level.maxBitrateKbps,
      maxHeight: level.maxHeight,
      effectiveMaxBitrateKbps: null,
      disabled: true,
      reason: ''
    };
    if (unsupported) return { ...base, reason: unsupported };
    // Until the server has probed the file there is no honest resolution to
    // put on a tier, so only Auto is selectable.
    if (!sourceHeightValue) return { ...base, reason: 'Source resolution is still being measured.' };
    if (topIndex < 0 || index > topIndex) {
      return { ...base, reason: 'Not offered: the source is smaller than this tier.' };
    }
    const effectiveKbps = serverCeiling ? Math.min(level.maxBitrateKbps, serverCeiling) : level.maxBitrateKbps;
    // At a low ceiling the host re-encodes smaller than this label, so do
    // not offer a resolution the delivered stream cannot actually keep.
    if (level.maxHeight > maxQualityHeightForBitrate(effectiveKbps)) {
      return { ...base, reason: `The host can deliver at most ${maxQualityHeightForBitrate(effectiveKbps)}p at this rate.` };
    }
    if (serverCeiling && level.maxBitrateKbps <= serverCeiling * QUALITY_TOLERANCE_RATIO) {
      return { ...base, disabled: false, effectiveMaxBitrateKbps: Math.round(Math.min(level.maxBitrateKbps, serverCeiling)) };
    }
    // The host cannot stream this tier at its full rate, but it can still
    // produce a capped rendition, so the label still changes the stream.
    if (serverCeiling && serverCeiling > MIN_QUALITY_BITRATE_KBPS) {
      return {
        ...base,
        disabled: false,
        effectiveMaxBitrateKbps: Math.round(serverCeiling),
        badge: `capped at ${Math.round(serverCeiling)} kbps`
      };
    }
    return { ...base, reason: 'The host cannot deliver this quality.' };
  });

  return { options: [auto, ...manual], disabled: Boolean(unsupported), reason: unsupported || '' };
}

export function isQualityAvailable(options, id) {
  if (id === QUALITY_AUTO) return true;
  const option = (options || []).find((entry) => entry.id === id);
  return Boolean(option && !option.disabled);
}

/**
 * The tier Auto is currently delivering, for the "Auto (720p)" subtitle.
 * Derived from the measured stream height, never assumed.
 */
export function autoTierLabel(videoHeight) {
  const height = positiveNumber(videoHeight);
  if (!height) return null;
  const rounded = Math.round(height);
  // Encoders often land a few pixels off the nominal tier; snap only when
  // the measurement is genuinely that tier, otherwise report the real size.
  const tier = QUALITY_LEVELS.find((level) => Math.abs(level.maxHeight - rounded) <= 24);
  return tier ? tier.label : `${rounded}p`;
}

/** Button caption: Auto keeps a compact live tier hint, manual shows the tier. */
export function qualityButtonLabel({ quality } = {}) {
  if (!quality || quality === QUALITY_AUTO) return 'Auto';
  return quality;
}

export function resolveInitialQuality(
  storage = (typeof window !== 'undefined' ? window.localStorage : null),
  accountId = ''
) {
  if (!storage || typeof storage.getItem !== 'function') return QUALITY_AUTO;
  try {
    const stored = storage.getItem(playbackQualityStorageKey(accountId));
    if (!stored) return QUALITY_AUTO;
    return qualityLevelForLabel(stored) ? stored : QUALITY_AUTO;
  } catch {
    return QUALITY_AUTO;
  }
}

export function storeQuality(
  quality,
  storage = (typeof window !== 'undefined' ? window.localStorage : null),
  accountId = ''
) {
  if (!storage || typeof storage.setItem !== 'function') return;
  try {
    storage.setItem(playbackQualityStorageKey(accountId), quality === QUALITY_AUTO ? QUALITY_AUTO : String(quality));
  } catch {}
}

/**
 * Plan one quality switch without touching the DOM.
 *
 * Returns the new URL, the converted-timeline offset the new source starts
 * at, whether the source should keep playing, and whether the logical
 * playback position is preserved by the new request.
 */
export function planQualitySwitch({
  buildUrl,
  position = 0,
  playing = false,
  converted = false,
  wasConverted = false,
  targetKbps = null,
  qualityHeight = null,
  isHls = false
} = {}) {
  const safePosition = Number.isFinite(position) && position > 0 ? position : 0;
  // A converted request accepts a ceiling; Auto passes none so the server
  // keeps deciding the rate exactly as before.
  const url = buildUrl({
    converted,
    ss: safePosition,
    maxBitrateKbps: Number.isFinite(targetKbps) && targetKbps > 0 ? Math.round(Math.min(targetKbps, 12000)) : null,
    qualityHeight: Number.isFinite(qualityHeight) && qualityHeight > 0 ? Math.round(qualityHeight) : null
  });
  return {
    url,
    seekOffset: converted ? safePosition : 0,
    shouldPlay: Boolean(playing),
    preservesPosition: converted || wasConverted,
    // HLS playlists start at the requested offset, so an element start still
    // needs the offset added back on loadedmetadata (see the player).
    startsAtOffset: Boolean(converted && isHls)
  };
}

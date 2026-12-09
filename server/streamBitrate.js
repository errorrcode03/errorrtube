'use strict';

/**
 * Bitrate planning for converted playback.
 *
 * The host is usually a home PC: Google Drive download throughput and the WAN
 * upload to a remote client are both finite and can be much lower than a
 * source file's average bitrate. Stream copy is still preferred, but when the
 * source bitrate is above what the host can actually deliver, remuxing it at
 * the original rate only guarantees that the client buffer drains again.
 *
 * These helpers are pure so the policy can be tested without FFmpeg or Drive.
 */

const DEFAULT_MAX_OUTPUT_BITRATE_KBPS = 2000;
const MIN_OUTPUT_BITRATE_KBPS = 400;
const MAX_OUTPUT_BITRATE_KBPS = 12000;

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function finitePositive(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

/**
 * Resolve the operator-configured delivery ceiling. This should be set to
 * roughly 70-80% of the host's measured upload bandwidth, leaving headroom for
 * Drive download jitter, audio, and container overhead.
 */
function resolveMaxOutputBitrateKbps(env = process.env) {
  const parsed = Number.parseInt(env?.STREAM_MAX_OUTPUT_BITRATE_KBPS, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_MAX_OUTPUT_BITRATE_KBPS;
  return clampNumber(parsed, MIN_OUTPUT_BITRATE_KBPS, MAX_OUTPUT_BITRATE_KBPS);
}

/**
 * Estimate average source bitrate from the Drive file size and duration.
 * Returns null when either value is unknown; callers then keep the existing
 * copy/direct behavior instead of guessing.
 */
function estimateBitrateKbps({ sizeBytes, durationSeconds } = {}) {
  const size = finitePositive(sizeBytes);
  const duration = finitePositive(durationSeconds);
  if (!size || !duration) return null;
  return Math.round((size * 8) / duration / 1000);
}

/**
 * A conservative per-resolution ceiling. Small screens do not need the full
 * host ceiling, and a 1080p transcode at a low rate should not spend bits on
 * pixels the client cannot show.
 */
function bitrateCeilingForDimensions(width, height, maxOutputKbps) {
  const max = finitePositive(maxOutputKbps) || DEFAULT_MAX_OUTPUT_BITRATE_KBPS;
  const w = finitePositive(width) || 0;
  const h = finitePositive(height) || 0;
  // Without dimensions there is no basis for a smaller tier; use the full
  // configured ceiling rather than silently downshifting to the smallest one.
  if (!w && !h) return Math.round(max);
  const longest = Math.max(w, h);

  let tier;
  if (longest >= 3000) tier = 6000;
  else if (longest >= 1800) tier = 2000;
  else if (longest >= 1200) tier = 1600;
  else if (longest >= 800) tier = 1100;
  else tier = 800;

  return Math.round(Math.min(tier, max));
}

/**
 * Delivery-quality tiers offered by the player's Quality menu. A tier is a
 * request for "at most this rate", never a promise of a second encode: the
 * server still clamps every tier to the host ceiling below. Keep in sync with
 * client/src/utils/videoQuality.js.
 */
const QUALITY_TIERS = Object.freeze([
  Object.freeze({ label: '480p', maxBitrateKbps: 900, maxHeight: 480 }),
  Object.freeze({ label: '720p', maxBitrateKbps: 2000, maxHeight: 720 }),
  Object.freeze({ label: '1080p', maxBitrateKbps: 4000, maxHeight: 1080 }),
  Object.freeze({ label: '1440p', maxBitrateKbps: 7000, maxHeight: 1440 }),
  Object.freeze({ label: '2160p', maxBitrateKbps: 12000, maxHeight: 2160 })
]);

/**
 * Tiers the host can actually deliver at a source's resolution, with the rate
 * each one will really use (`effectiveKbps`) and whether that is the tier's
 * full rate or the host ceiling. The UI renders exactly this list.
 */
function maxQualityHeightForBitrate(kbps) {
  const rate = finitePositive(kbps);
  if (!rate) return 720;
  if (rate <= 900) return 480;
  if (rate <= 2000) return 720;
  return Infinity;
}

function availableQualityTiers(width, height, maxOutputKbps) {
  const ceiling = finitePositive(maxOutputKbps) || DEFAULT_MAX_OUTPUT_BITRATE_KBPS;
  const sourceHeight = finitePositive(height) || 0;
  return QUALITY_TIERS
    .filter((tier) => sourceHeight > 0 && tier.maxHeight <= sourceHeight + 24)
    .filter((tier) => {
      const effectiveKbps = Math.min(tier.maxBitrateKbps, ceiling);
      return tier.maxHeight <= maxQualityHeightForBitrate(effectiveKbps);
    })
    .map((tier) => {
      const effectiveKbps = Math.round(Math.min(tier.maxBitrateKbps, ceiling));
      return {
        label: tier.label,
        maxBitrateKbps: tier.maxBitrateKbps,
        maxHeight: tier.maxHeight,
        effectiveKbps,
        capped: effectiveKbps < tier.maxBitrateKbps,
        // Below the usable floor the host cannot stream this tier at all.
        available: effectiveKbps >= MIN_OUTPUT_BITRATE_KBPS
      };
    });
}

function evenDimension(value) {
  const rounded = Math.max(2, Math.round(value));
  return rounded % 2 === 0 ? rounded : rounded - 1;
}

/**
 * Pick an output size appropriate for the planned bitrate. A 1080p frame at
 * 1.5-2 Mbps is both expensive to encode on a CPU-only fallback and soft on a
 * TV; 720p at the same rate is sharper per bit and leaves upload headroom.
 * Returns { width: 0, height: 0 } when the source size is unknown.
 */
function outputDimensionsForBitrate(width, height, targetKbps) {
  const w = finitePositive(width);
  const h = finitePositive(height);
  const rate = finitePositive(targetKbps);
  if (!w || !h) return { width: 0, height: 0 };

  let maxHeight = 0;
  if (rate && rate <= 900) maxHeight = 480;
  else if (rate && rate <= 2000) maxHeight = 720;

  if (!maxHeight || h <= maxHeight) {
    return { width: evenDimension(w), height: evenDimension(h) };
  }

  const scale = maxHeight / h;
  return { width: evenDimension(w * scale), height: evenDimension(maxHeight) };
}

/**
 * Output size for an explicitly requested quality tier. Unlike
 * outputDimensionsForBitrate this never downscales below the requested tier,
 * so the "720p" label describes the delivered frame size; it never upscales.
 */
function outputDimensionsForQuality(width, height, qualityHeight) {
  const w = finitePositive(width);
  const h = finitePositive(height);
  const requested = finitePositive(qualityHeight);
  if (!w || !h || !requested) return { width: 0, height: 0 };
  if (h <= requested) return { width: evenDimension(w), height: evenDimension(h) };
  const scale = requested / h;
  return { width: evenDimension(w * scale), height: evenDimension(requested) };
}

/**
 * Decide whether a stream can be copied at its source rate or must be
 * re-encoded to fit the delivery ceiling.
 *
 * - `forceTranscode` keeps the existing decision for codecs that cannot be
 *   decoded by browsers/clients.
 * - Unknown source bitrate preserves copy behavior; the server must not
 *   transcode every file just because metadata is incomplete.
 * - A source within 5% of the ceiling is copied; re-encoding for a negligible
 *   reduction costs CPU and can reduce quality.
 */
function planVideoDelivery({
  sourceBitrateKbps = null,
  width = 0,
  height = 0,
  maxOutputKbps = DEFAULT_MAX_OUTPUT_BITRATE_KBPS,
  forceTranscode = false,
  qualityHeight = 0
} = {}) {
  const source = finitePositive(sourceBitrateKbps);
  const ceilingKbps = bitrateCeilingForDimensions(width, height, maxOutputKbps);
  const requestedQuality = finitePositive(qualityHeight);

  if (forceTranscode || requestedQuality) {
    const targetKbps = source ? Math.min(source, ceilingKbps) : ceilingKbps;
    return {
      mode: 'transcode',
      sourceKbps: source,
      ceilingKbps,
      targetKbps: Math.round(Math.max(MIN_OUTPUT_BITRATE_KBPS, targetKbps)),
      qualityHeight: requestedQuality || 0,
      reason: forceTranscode ? 'incompatible-codec' : 'requested-quality'
    };
  }

  if (source === null) {
    return {
      mode: 'copy',
      sourceKbps: null,
      ceilingKbps,
      targetKbps: null,
      reason: 'unknown-source-bitrate'
    };
  }

  if (source <= ceilingKbps * 1.05) {
    return {
      mode: 'copy',
      sourceKbps: source,
      ceilingKbps,
      targetKbps: source,
      reason: 'fits-delivery-ceiling'
    };
  }

  return {
    mode: 'transcode',
    sourceKbps: source,
    ceilingKbps,
    targetKbps: Math.round(Math.max(MIN_OUTPUT_BITRATE_KBPS, Math.min(source, ceilingKbps))),
    reason: 'source-exceeds-delivery-ceiling'
  };
}

module.exports = {
  QUALITY_TIERS,
  availableQualityTiers,
  DEFAULT_MAX_OUTPUT_BITRATE_KBPS,
  MIN_OUTPUT_BITRATE_KBPS,
  MAX_OUTPUT_BITRATE_KBPS,
  resolveMaxOutputBitrateKbps,
  estimateBitrateKbps,
  bitrateCeilingForDimensions,
  outputDimensionsForBitrate,
  outputDimensionsForQuality,
  maxQualityHeightForBitrate,
  planVideoDelivery
};

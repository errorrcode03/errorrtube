/**
 * Audio-delay (A/V offset) normalization shared by every stream URL the player
 * builds. Keeping the rule in one pure function means a quality change, a
 * recovery retry, a track switch, a seek or a next-video handoff can never
 * silently drop the offset or apply it twice.
 *
 * Units and direction (must stay in lockstep with the server, see
 * `buildAudioFilters` in server/index.js):
 * - The value is in SECONDS. The server converts it to milliseconds for FFmpeg
 *   (`adelay=${round(seconds * 1000)}:all=1`).
 * - Positive: the audio is DELAYED by that much (it starts later, so a lip
 *   movement is heard after it appears).
 * - Negative: the audio is ADVANCED by trimming that much from its start
 *   (`atrim=start=|seconds|`).
 * - Zero: no filter segment is emitted at all.
 * - Delay is a property of the converted stream only. Direct byte-range
 *   playback cannot apply it, so a nonzero delay forces conversion exactly like
 *   a boost does.
 */

export const MAX_AUDIO_DELAY_SECONDS = 10;
export const AUDIO_DELAY_STEP_SECONDS = 0.1;

function roundToMillis(seconds) {
  return Math.round(seconds * 1000) / 1000;
}

/**
 * Clamp and round a requested delay. Anything missing, non-numeric or outside
 * the supported window becomes 0 so a malformed value can never reach FFmpeg.
 */
export function normalizeAudioDelay(value) {
  if (value === null || value === undefined || value === '') return 0;
  const numeric = typeof value === 'number' ? value : Number.parseFloat(String(value));
  if (!Number.isFinite(numeric)) return 0;
  const clamped = Math.max(-MAX_AUDIO_DELAY_SECONDS, Math.min(MAX_AUDIO_DELAY_SECONDS, numeric));
  const rounded = roundToMillis(clamped);
  // -0 must serialize as 0 so `delay!==0` style checks stay truthful.
  return rounded === 0 ? 0 : rounded;
}

/** Next value on the -10s..+10s control, in AUDIO_DELAY_STEP_SECONDS (or custom) steps. */
export function stepAudioDelay(current, direction, stepSeconds = AUDIO_DELAY_STEP_SECONDS) {
  const base = normalizeAudioDelay(current);
  const step = Number.isFinite(Number(stepSeconds)) && Number(stepSeconds) > 0
    ? Number(stepSeconds)
    : AUDIO_DELAY_STEP_SECONDS;
  const delta = direction < 0 ? -step : step;
  return normalizeAudioDelay(base + delta);
}

/** Stable query-string form ("0.5", "-1.2"); zero is the empty string. */
export function formatAudioDelayForUrl(value) {
  const delay = normalizeAudioDelay(value);
  if (delay === 0) return '';
  return String(delay);
}

/** Positive delays the audio; negative advances it. For UI copy only. */
export function describeAudioDelay(value) {
  const delay = normalizeAudioDelay(value);
  if (delay === 0) return 'Audio in sync';
  const magnitude = Math.abs(delay).toFixed(1).replace(/\.0$/, '');
  return delay > 0
    ? `Audio delayed ${magnitude}s`
    : `Audio advanced ${magnitude}s`;
}

/**
 * A direct passthrough URL cannot carry a delay, so a nonzero delay forces the
 * converted stream. Mirrors `buildStreamUrl`'s `needsConversion` decision for
 * track + audioDelay.
 */
export function delayForcesConversion(trackId, delayValue) {
  return trackId !== 'direct' || normalizeAudioDelay(delayValue) !== 0;
}

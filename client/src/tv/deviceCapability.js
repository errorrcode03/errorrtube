/**
 * Capability gate for the next-video warmup (standby <video> preload).
 *
 * Warmup keeps handoffs instant, but on a 1 GB Fire TV Stick it competes with
 * the active stream for the same H.264/HEVC decoder, memory and Wi-Fi. The
 * server also reports how many transcode slots are free; warming a converted
 * stream when no slot exists would stall the video the user is watching.
 */

export const CAPABILITY_TIERS = Object.freeze({
  limited: 'limited',
  standard: 'standard',
  high: 'high'
});

/**
 * @param {object} input
 * @param {number} [input.hardwareConcurrency] navigator.hardwareConcurrency
 * @param {number} [input.deviceMemory]        navigator.deviceMemory (GB)
 * @param {boolean} [input.saveData]           navigator.connection.saveData
 * @param {string} [input.effectiveType]       'slow-2g' | '2g' | '3g' | '4g'
 * @returns {'limited'|'standard'|'high'}
 */
export function pickCapabilityTier(input = {}) {
  if (input.isFireTv || input.isTv) return CAPABILITY_TIERS.limited;

  const cores = Number(input.hardwareConcurrency) || 0;
  const memory = Number(input.deviceMemory) || 0;
  const type = String(input.effectiveType || '').toLowerCase();

  if (input.saveData) return CAPABILITY_TIERS.limited;
  if (type === 'slow-2g' || type === '2g') return CAPABILITY_TIERS.limited;
  if (cores > 0 && cores <= 2) return CAPABILITY_TIERS.limited;
  if (memory > 0 && memory <= 1) return CAPABILITY_TIERS.limited;
  if (type === '3g') return CAPABILITY_TIERS.standard;
  if ((cores >= 6 || cores === 0) && (memory >= 3 || memory === 0)) {
    return CAPABILITY_TIERS.high;
  }
  return CAPABILITY_TIERS.standard;
}

/**
 * Decides whether the standby slot may preload the next title.
 *
 * @param {object} input
 * @param {'limited'|'standard'|'high'} [input.tier]
 * @param {boolean} [input.convertedStream]  warmup needs a transcode slot
 * @param {number}  [input.availableTranscodes] server-reported free slots
 * @param {number}  [input.activeReadyState]  active element readyState
 * @param {boolean} [input.activePaused]      active element paused
 * @param {boolean} [input.recovering]        stream recovery is in progress
 * @param {boolean} [input.isFireTv]          device is Amazon Fire TV
 * @param {boolean} [input.isTv]              device is 10ft TV interface
 */
export function shouldPrewarmNextStream(input = {}) {
  if (input.isFireTv || input.isTv) return false;
  const tier = input.tier || pickCapabilityTier(input);
  if (tier === CAPABILITY_TIERS.limited) return false;
  if (input.recovering) return false;
  if (input.activePaused === false && Number(input.activeReadyState) < 3) return false;
  if (input.convertedStream) {
    const available = Number(input.availableTranscodes);
    // Unknown capacity is not permission to start a second transcode.
    if (!Number.isFinite(available) || available <= 0) return false;
  }
  return true;
}

/** Reads capability hints defensively: all of them are optional on Fire OS. */
export function readDeviceCapability(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) {
    return {
      hardwareConcurrency: 0,
      deviceMemory: 0,
      saveData: false,
      effectiveType: '',
      isFireTv: false,
      isTv: false
    };
  }
  const connection = nav.connection || nav.mozConnection || nav.webkitConnection || {};
  const ua = String(nav.userAgent || '');
  const isFireTv = /AFT|FireTV|Fire_TV/i.test(ua);
  const isTv = isFireTv || /Android TV|SmartTV|GoogleTV|Large Screen/i.test(ua);
  return {
    hardwareConcurrency: Number(nav.hardwareConcurrency) || 0,
    deviceMemory: Number(nav.deviceMemory) || 0,
    saveData: Boolean(connection.saveData),
    effectiveType: String(connection.effectiveType || ''),
    isFireTv,
    isTv
  };
}

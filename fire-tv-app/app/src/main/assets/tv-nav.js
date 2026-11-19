/**
 * errorrTube Fire TV host bootstrap.
 *
 * This file intentionally does almost nothing. Focus movement, overscan, video
 * framing and remote-key routing are implemented by the React client
 * (`client/src/tv/`), which owns the real component tree and the active video
 * element. The old injected engine scanned the whole document on every DOM
 * mutation, padded <body>, force-added tab stops to non-controls, used smooth
 * scrolling and called document.querySelector('video'), which fought React and
 * the dual active/standby video slots.
 *
 * The host script's only job is to announce that this is the Fire TV app so the
 * React TV provider activates its focus engine exactly once.
 */
(function () {
  if (window.__errorrTubeTvHostBootstrapped) return;
  window.__errorrTubeTvHostBootstrapped = true;

  window.ErrorrTubeFireTV = true;
  window.__errorrTubeTvHostDetected = true;

  try {
    document.documentElement.setAttribute('data-errorrtube-host', 'firetv');
  } catch (e) {
    // Non-fatal: detection also uses the app User-Agent.
  }

  function announce() {
    try {
      window.dispatchEvent(new CustomEvent('errorrtube:tv-host-ready', {
        detail: { platform: 'firetv' }
      }));
    } catch (e) {
      // Older WebViews without CustomEvent still work through the flag above.
    }
    try {
      if (window.ErrorrTubeFireTVHost && typeof window.ErrorrTubeFireTVHost.reportNavigationReady === 'function') {
        // The React provider reports true once its remote contract is installed.
        window.ErrorrTubeFireTVHost.reportNavigationReady(false);
      }
    } catch (e) {
      // Bridge may not be attached yet; the provider reports readiness itself.
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announce, { once: true });
  } else {
    announce();
  }
})();

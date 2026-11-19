/**
 * Throttled playback clock.
 *
 * `timeupdate` fires ~4x/second per video element and the player used to keep
 * the position in React state, which re-rendered the entire player (every
 * button, menu and the video tree) on every tick. This store keeps the latest
 * position in a plain value and notifies only the small components that display
 * it (timeline, time label, subtitle overlay), at a bounded rate.
 *
 * Seek feedback stays responsive: `setExact()` publishes immediately and
 * `flush()` can be called at the end of a seek.
 */

export function createPlaybackClock(options = {}) {
  const intervalMs = Math.max(16, Number(options.intervalMs) || 100);
  const schedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
  const cancel = options.cancel || ((id) => clearTimeout(id));
  const now = options.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));

  let value = 0;
  let listeners = new Set();
  let pendingTimer = null;
  let lastPublishAt = -Infinity;
  let lastNotified = 0;

  let bufferedEnd = 0;
  let bufferListeners = new Set();
  let pendingBufferTimer = null;
  let lastBufferPublishAt = -Infinity;
  let lastBufferNotified = 0;

  function notify(next) {
    lastNotified = next;
    lastPublishAt = now();
    for (const listener of Array.from(listeners)) {
      try {
        listener(next);
      } catch {
        // A broken subscriber must not break playback for everyone else.
      }
    }
  }

  function publish(next) {
    if (!Number.isFinite(next)) return;
    value = next;
    if (listeners.size === 0) return;
    const elapsed = now() - lastPublishAt;
    if (elapsed >= intervalMs) {
      if (pendingTimer !== null) {
        cancel(pendingTimer);
        pendingTimer = null;
      }
      notify(next);
      return;
    }
    if (pendingTimer !== null) return;
    pendingTimer = schedule(() => {
      pendingTimer = null;
      if (value !== lastNotified) notify(value);
    }, Math.max(0, intervalMs - elapsed));
  }

  function notifyBuffer(next) {
    lastBufferNotified = next;
    lastBufferPublishAt = now();
    for (const listener of Array.from(bufferListeners)) {
      try {
        listener(next);
      } catch {
        // Safe dispatch
      }
    }
  }

  function publishBuffer(next) {
    if (!Number.isFinite(next)) return;
    bufferedEnd = next;
    if (bufferListeners.size === 0) return;
    const elapsed = now() - lastBufferPublishAt;
    if (elapsed >= intervalMs) {
      if (pendingBufferTimer !== null) {
        cancel(pendingBufferTimer);
        pendingBufferTimer = null;
      }
      notifyBuffer(next);
      return;
    }
    if (pendingBufferTimer !== null) return;
    pendingBufferTimer = schedule(() => {
      pendingBufferTimer = null;
      if (bufferedEnd !== lastBufferNotified) notifyBuffer(bufferedEnd);
    }, Math.max(0, intervalMs - elapsed));
  }

  return {
    get() {
      return value;
    },
    getSnapshot() {
      return value;
    },
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Position update from `timeupdate`; throttled. */
    publish,
    /** Immediate update, used for seek/scrub feedback. */
    setExact(next) {
      if (!Number.isFinite(next)) return;
      value = next;
      if (listeners.size === 0) return;
      if (pendingTimer !== null) {
        cancel(pendingTimer);
        pendingTimer = null;
      }
      notify(next);
    },
    /** Latest buffered end in seconds. */
    getBufferedEnd() {
      return bufferedEnd;
    },
    /** Buffer range update; throttled. */
    publishBuffer,
    /** Immediate buffer update. */
    setExactBuffer(next) {
      if (!Number.isFinite(next)) return;
      bufferedEnd = next;
      if (bufferListeners.size === 0) return;
      if (pendingBufferTimer !== null) {
        cancel(pendingBufferTimer);
        pendingBufferTimer = null;
      }
      notifyBuffer(next);
    },
    subscribeBuffer(listener) {
      if (typeof listener !== 'function') return () => {};
      bufferListeners.add(listener);
      return () => bufferListeners.delete(listener);
    },
    stop() {
      if (pendingTimer !== null) {
        cancel(pendingTimer);
        pendingTimer = null;
      }
      if (pendingBufferTimer !== null) {
        cancel(pendingBufferTimer);
        pendingBufferTimer = null;
      }
      listeners.clear();
      bufferListeners.clear();
    }
  };
}

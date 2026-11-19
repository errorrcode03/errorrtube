import { useSyncExternalStore } from 'react';

/**
 * Subscribes one small component to the throttled playback clock.
 * Only the subscribing component re-renders when the position advances; the
 * player's button tree and video elements stay untouched.
 */
export function usePlaybackClock(clock, override) {
  const value = useSyncExternalStore(
    clock ? clock.subscribe : () => () => {},
    clock ? clock.getSnapshot : () => 0,
    clock ? clock.getSnapshot : () => 0
  );
  return Number.isFinite(override) ? override : value;
}

/**
 * Subscribes a timeline to throttled buffer range updates.
 * Decouples bufferedEnd state from the parent VideoPlayer component.
 */
export function usePlaybackBuffer(clock) {
  return useSyncExternalStore(
    clock && clock.subscribeBuffer ? clock.subscribeBuffer : () => () => {},
    clock && clock.getBufferedEnd ? clock.getBufferedEnd : () => 0,
    clock && clock.getBufferedEnd ? clock.getBufferedEnd : () => 0
  );
}

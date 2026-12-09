/**
 * Pure touch-gesture rules for the full-screen video player.
 *
 * The active <video> (z-10) and the controls overlay (z-20) are sibling
 * layers, not nested ancestors: a touch target is the video while the
 * controls are hidden and the overlay while they are visible, and a single
 * touch can never bubble through both handlers. These helpers stay DOM-free
 * so the classification rules are unit-testable.
 */

export const DOUBLE_TAP_WINDOW_MS = 300;
export const DOUBLE_TAP_MAX_DISTANCE_PX = 60;
export const TAP_MOVE_TOLERANCE_PX = 16;
export const SWIPE_MIN_DISTANCE_PX = 60;
export const SWIPE_DOMINANCE_RATIO = 1.3;

export const EMPTY_TAP = Object.freeze({ time: 0, x: 0, y: 0 });

/** Returns 'up'/'down' only for a mostly-vertical swipe, else null. */
export function verticalSwipeDirection(dx, dy) {
  if (Math.abs(dy) > SWIPE_MIN_DISTANCE_PX && Math.abs(dy) > Math.abs(dx) * SWIPE_DOMINANCE_RATIO) {
    return dy < 0 ? 'up' : 'down';
  }
  return null;
}

/** A tap may jitter slightly; anything farther is a drag/swipe. */
export function isTapMovement(dx, dy) {
  return Math.abs(dx) <= TAP_MOVE_TOLERANCE_PX && Math.abs(dy) <= TAP_MOVE_TOLERANCE_PX;
}

/** Two taps pair only when both close in time and close in space. */
export function isDoubleTap({ now, lastTap, x, y }) {
  if (!lastTap || !(lastTap.time > 0)) return false;
  const elapsed = now - lastTap.time;
  if (!(elapsed > 0 && elapsed <= DOUBLE_TAP_WINDOW_MS)) return false;
  if (lastTap.x == null || lastTap.y == null) return false;
  return Math.hypot(x - lastTap.x, y - lastTap.y) <= DOUBLE_TAP_MAX_DISTANCE_PX;
}

export function seekSideForX(clientX, bounds) {
  const left = Number.isFinite(bounds?.left) ? bounds.left : 0;
  const width = Number.isFinite(bounds?.width) ? bounds.width : 0;
  return clientX - left < width / 2 ? 'left' : 'right';
}

export function isInteractiveTouchTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return Boolean(target.closest('button, input, textarea, select, a, [role="button"], .interactive-control'));
}

/**
 * Classifies one completed touch. The caller applies the returned action.
 * `bounds` is the stable player rect, never the receiving layer's rect, so
 * the left/right decision is identical on the video and on the overlay.
 */
export function classifyTouchGesture({
  start,
  end,
  now,
  lastTap = EMPTY_TAP,
  isAndroidNativeApp = false,
  isFullscreen = false,
  fullscreenElement = false,
  bounds = null,
  multiTouch = false,
  interactive = false
} = {}) {
  if (!start || !end) return { type: 'ignore', reason: 'missing-touch' };
  if (multiTouch) return { type: 'ignore', reason: 'multi-touch' };

  const dx = end.x - start.x;
  const dy = end.y - start.y;

  const swipe = verticalSwipeDirection(dx, dy);
  if (swipe === 'up') {
    if (isAndroidNativeApp) return { type: 'ignore', reason: 'android-native-swipe-up' };
    if (isFullscreen) return { type: 'ignore', reason: 'already-fullscreen' };
    return { type: 'fullscreen' };
  }
  if (swipe === 'down') {
    return { type: (fullscreenElement || isFullscreen) ? 'exit-fullscreen' : 'minimize' };
  }

  if (!isTapMovement(dx, dy)) return { type: 'ignore', reason: 'swipe' };
  if (interactive) return { type: 'ignore', reason: 'interactive-target' };

  if (isDoubleTap({ now, lastTap, x: end.x, y: end.y })) {
    return { type: 'double-tap', side: seekSideForX(end.x, bounds) };
  }
  return { type: 'tap' };
}

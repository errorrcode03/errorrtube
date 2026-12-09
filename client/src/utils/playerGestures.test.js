import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyTouchGesture,
  isDoubleTap,
  isInteractiveTouchTarget,
  isTapMovement,
  seekSideForX,
  verticalSwipeDirection,
  DOUBLE_TAP_MAX_DISTANCE_PX,
  DOUBLE_TAP_WINDOW_MS,
  EMPTY_TAP,
  TAP_MOVE_TOLERANCE_PX
} from './playerGestures.js';

const BOUNDS = { left: 0, width: 400 };
const START = { x: 100, y: 200, time: 0 };

function classify(overrides = {}) {
  return classifyTouchGesture({
    start: START,
    end: { x: 100, y: 200 },
    now: 1000,
    lastTap: EMPTY_TAP,
    bounds: BOUNDS,
    ...overrides
  });
}

test('a tap is a tap until a previous tap is recorded', () => {
  assert.deepEqual(classify(), { type: 'tap' });
});

test('left and right double-taps seek in the matching direction', () => {
  const lastTap = { time: 1000, x: 100, y: 200 };
  assert.deepEqual(
    classify({ lastTap, now: 1180, end: { x: 100, y: 200 } }),
    { type: 'double-tap', side: 'left' }
  );
  assert.deepEqual(
    classify({
      start: { x: 320, y: 200, time: 0 },
      lastTap: { time: 1000, x: 320, y: 200 },
      now: 1180,
      end: { x: 320, y: 200 }
    }),
    { type: 'double-tap', side: 'right' }
  );
});

test('the tap sequence pairs the second tap only once', () => {
  const first = classify({ now: 1000 });
  assert.deepEqual(first, { type: 'tap' });
  const lastTap = { time: 1000, x: 100, y: 200 };
  const second = classify({ lastTap, now: 1150 });
  assert.deepEqual(second, { type: 'double-tap', side: 'left' });
  // The player clears lastTap after a double-tap; a third tap is a new tap.
  assert.deepEqual(classify({ lastTap: EMPTY_TAP, now: 1200 }), { type: 'tap' });
});

test('slow taps are separate taps, not a double-tap', () => {
  const lastTap = { time: 1000, x: 100, y: 200 };
  assert.deepEqual(
    classify({ lastTap, now: 1000 + DOUBLE_TAP_WINDOW_MS }),
    { type: 'double-tap', side: 'left' }
  );
  assert.deepEqual(
    classify({ lastTap, now: 1001 + DOUBLE_TAP_WINDOW_MS }),
    { type: 'tap' }
  );
});

test('taps far apart are separate taps', () => {
  const lastTap = { time: 1000, x: 100, y: 200 };
  const atLimit = { x: 100 + DOUBLE_TAP_MAX_DISTANCE_PX, y: 200 };
  assert.equal(isDoubleTap({ now: 1100, lastTap, x: atLimit.x, y: atLimit.y }), true);
  const pastLimit = { x: 100 + DOUBLE_TAP_MAX_DISTANCE_PX + 1, y: 200 };
  assert.equal(isDoubleTap({ now: 1100, lastTap, x: pastLimit.x, y: pastLimit.y }), false);
  assert.deepEqual(
    classify({
      start: { x: 320, y: 200, time: 0 },
      lastTap,
      now: 1100,
      end: { x: 320, y: 200 }
    }),
    { type: 'tap' }
  );
});

test('drag and swipe movement is never a tap or double-tap', () => {
  assert.equal(isTapMovement(TAP_MOVE_TOLERANCE_PX, 0), true);
  assert.equal(isTapMovement(TAP_MOVE_TOLERANCE_PX + 1, 0), false);
  const lastTap = { time: 1000, x: 100, y: 200 };
  assert.deepEqual(
    classify({ lastTap, now: 1100, end: { x: 130, y: 200 } }),
    { type: 'ignore', reason: 'swipe' }
  );
});

test('vertical swipes keep the existing fullscreen/minimize behavior', () => {
  assert.equal(verticalSwipeDirection(0, -61), 'up');
  assert.equal(verticalSwipeDirection(0, 61), 'down');
  assert.equal(verticalSwipeDirection(100, -70), null);

  assert.deepEqual(
    classify({ end: { x: 100, y: 130 } }),
    { type: 'fullscreen' }
  );
  assert.deepEqual(
    classify({ end: { x: 100, y: 130 }, isFullscreen: true }),
    { type: 'ignore', reason: 'already-fullscreen' }
  );
  assert.deepEqual(
    classify({ end: { x: 100, y: 130 }, isAndroidNativeApp: true }),
    { type: 'ignore', reason: 'android-native-swipe-up' }
  );
  assert.deepEqual(
    classify({ end: { x: 100, y: 270 } }),
    { type: 'minimize' }
  );
  assert.deepEqual(
    classify({ end: { x: 100, y: 270 }, isFullscreen: true }),
    { type: 'exit-fullscreen' }
  );
  assert.deepEqual(
    classify({ end: { x: 100, y: 270 }, isFullscreen: true, fullscreenElement: true }),
    { type: 'exit-fullscreen' }
  );
});

test('a vertical swipe wins over a nearby previous tap', () => {
  const lastTap = { time: 1000, x: 100, y: 200 };
  assert.deepEqual(
    classify({ lastTap, now: 1100, end: { x: 100, y: 120 } }),
    { type: 'fullscreen' }
  );
});

test('multi-touch and control interactions are ignored', () => {
  const lastTap = { time: 1000, x: 100, y: 200 };
  assert.deepEqual(classify({ lastTap, now: 1100, multiTouch: true }), {
    type: 'ignore',
    reason: 'multi-touch'
  });
  assert.deepEqual(classify({ lastTap, now: 1100, interactive: true }), {
    type: 'ignore',
    reason: 'interactive-target'
  });
});

test('seek side is measured from the stable player bounds', () => {
  assert.equal(seekSideForX(199, BOUNDS), 'left');
  assert.equal(seekSideForX(200, BOUNDS), 'right');
  assert.equal(seekSideForX(410, { left: 100, width: 400 }), 'right');
  assert.equal(seekSideForX(290, { left: 100, width: 400 }), 'left');
});

test('interactive targets are recognized from a closest() match', () => {
  const button = { closest: (selector) => (selector.includes('button') ? {} : null) };
  const surface = { closest: () => null };
  assert.equal(isInteractiveTouchTarget(button), true);
  assert.equal(isInteractiveTouchTarget(surface), false);
  assert.equal(isInteractiveTouchTarget(null), false);
});

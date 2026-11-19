import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaybackClock } from './playbackClock.js';

function manualTimers() {
  let now = 0;
  let nextId = 1;
  const queue = new Map();
  return {
    now: () => now,
    schedule(fn, ms) {
      const id = nextId++;
      queue.set(id, { fn, at: now + ms });
      return id;
    },
    cancel(id) {
      queue.delete(id);
    },
    advance(ms) {
      now += ms;
      for (const [id, task] of Array.from(queue)) {
        if (task.at <= now) {
          queue.delete(id);
          task.fn();
        }
      }
    },
    pending: () => queue.size
  };
}

test('clock emits at most once per interval but always emits the latest value', () => {
  const timers = manualTimers();
  const clock = createPlaybackClock({ intervalMs: 100, schedule: timers.schedule, cancel: timers.cancel, now: timers.now });
  const seen = [];
  clock.subscribe((value) => seen.push(value));

  clock.publish(1);
  clock.publish(1.1);
  clock.publish(1.2);

  assert.deepEqual(seen, [1], 'first update publishes immediately, the rest coalesce');
  timers.advance(100);
  assert.deepEqual(seen, [1, 1.2], 'trailing edge publishes the newest position');
});

test('clock stays quiet with no subscribers and remembers the value', () => {
  const timers = manualTimers();
  const clock = createPlaybackClock({ intervalMs: 50, schedule: timers.schedule, cancel: timers.cancel, now: timers.now });
  clock.publish(42);
  assert.equal(clock.get(), 42);
  assert.equal(timers.pending(), 0, 'no timer is created without subscribers');
});

test('seek feedback is immediate and cancels a pending throttled update', () => {
  const timers = manualTimers();
  const clock = createPlaybackClock({ intervalMs: 200, schedule: timers.schedule, cancel: timers.cancel, now: timers.now });
  const seen = [];
  clock.subscribe((value) => seen.push(value));

  clock.publish(10);
  clock.publish(10.1);
  assert.equal(timers.pending(), 1);

  clock.setExact(95);
  assert.deepEqual(seen, [10, 95]);
  assert.equal(timers.pending(), 0);

  timers.advance(500);
  assert.deepEqual(seen, [10, 95], 'the cancelled update cannot overwrite the seek');
});

test('ignores non-finite positions', () => {
  const clock = createPlaybackClock();
  const seen = [];
  clock.subscribe((value) => seen.push(value));
  clock.publish(Number.NaN);
  clock.setExact(Infinity);
  assert.deepEqual(seen, []);
  assert.equal(clock.get(), 0);
});

test('unsubscribe stops delivery', () => {
  const timers = manualTimers();
  const clock = createPlaybackClock({ intervalMs: 10, schedule: timers.schedule, cancel: timers.cancel, now: timers.now });
  let count = 0;
  const unsubscribe = clock.subscribe(() => { count += 1; });
  clock.publish(1);
  unsubscribe();
  clock.publish(2);
  timers.advance(100);
  assert.equal(count, 1);
});

test('buffer updates throttle and publish latest bufferedEnd to subscribers', () => {
  const timers = manualTimers();
  const clock = createPlaybackClock({ intervalMs: 100, schedule: timers.schedule, cancel: timers.cancel, now: timers.now });
  const seenBuffers = [];
  clock.subscribeBuffer((buf) => seenBuffers.push(buf));

  clock.publishBuffer(5);
  clock.publishBuffer(6);
  clock.publishBuffer(7.5);

  assert.deepEqual(seenBuffers, [5], 'first buffer update notifies immediately');
  assert.equal(clock.getBufferedEnd(), 7.5);

  timers.advance(100);
  assert.deepEqual(seenBuffers, [5, 7.5], 'trailing edge delivers latest buffer position');

  clock.setExactBuffer(15);
  assert.deepEqual(seenBuffers, [5, 7.5, 15], 'setExactBuffer delivers immediately');
  assert.equal(clock.getBufferedEnd(), 15);
});

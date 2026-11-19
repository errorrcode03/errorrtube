import test from 'node:test';
import assert from 'node:assert/strict';
import {
  subscribeItemWatch,
  subscribeItemFavorite,
  subscribeItemViewCount,
  notifyItemWatch,
  notifyItemFavorite,
  notifyItemViewCount,
  itemWatchListeners,
  itemFavoriteListeners,
  itemViewCountListeners
} from '../context/itemSubscriptions.js';

test('subscribeItemWatch notifies only the matching item listener', () => {
  let callCountA = 0;
  let callCountB = 0;

  const unsubA = subscribeItemWatch('video-1', () => { callCountA++; });
  const unsubB = subscribeItemWatch('video-2', () => { callCountB++; });

  // Notify video-1 only
  notifyItemWatch('video-1');
  assert.equal(callCountA, 1, 'video-1 subscriber received update');
  assert.equal(callCountB, 0, 'video-2 subscriber was not notified');

  // Notify video-2
  notifyItemWatch('video-2');
  assert.equal(callCountA, 1, 'video-1 subscriber was not notified for video-2');
  assert.equal(callCountB, 1, 'video-2 subscriber received update');

  unsubA();
  unsubB();
});

test('subscribeItemFavorite notifies only when targeted item favorite changes', () => {
  let favCalls = [];
  const unsub1 = subscribeItemFavorite('vid-fav-1', () => { favCalls.push('vid-fav-1'); });
  const unsub2 = subscribeItemFavorite('vid-fav-2', () => { favCalls.push('vid-fav-2'); });

  notifyItemFavorite('vid-fav-1');
  assert.deepEqual(favCalls, ['vid-fav-1']);

  notifyItemFavorite('vid-fav-2');
  assert.deepEqual(favCalls, ['vid-fav-1', 'vid-fav-2']);

  unsub1();
  unsub2();
});

test('subscribeItemViewCount notifies only when targeted item view count updates', () => {
  let countA = 0;
  let countB = 0;
  const unsubA = subscribeItemViewCount('video-a', () => { countA++; });
  const unsubB = subscribeItemViewCount('video-b', () => { countB++; });

  notifyItemViewCount('video-a');
  notifyItemViewCount('video-a');
  assert.equal(countA, 2);
  assert.equal(countB, 0);

  unsubA();
  unsubB();
});

test('multiple subscribers for the same item are all notified and cleanly unsubscribed', () => {
  let sub1 = 0;
  let sub2 = 0;

  const unsub1 = subscribeItemWatch('video-shared', () => { sub1++; });
  const unsub2 = subscribeItemWatch('video-shared', () => { sub2++; });

  assert.equal(itemWatchListeners.get('video-shared')?.size, 2);

  notifyItemWatch('video-shared');
  assert.equal(sub1, 1);
  assert.equal(sub2, 1);

  unsub1();
  assert.equal(itemWatchListeners.get('video-shared')?.size, 1);

  notifyItemWatch('video-shared');
  assert.equal(sub1, 1, 'unsubscribed listener was not called');
  assert.equal(sub2, 2, 'active listener was called');

  unsub2();
  assert.equal(itemWatchListeners.has('video-shared'), false, 'empty listener set was purged');
});

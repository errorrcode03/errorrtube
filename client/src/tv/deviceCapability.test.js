import test from 'node:test';
import assert from 'node:assert/strict';
import {
  pickCapabilityTier,
  readDeviceCapability,
  shouldPrewarmNextStream
} from './deviceCapability.js';

test('low-end Fire TV Sticks never warm a second decoder', () => {
  assert.equal(pickCapabilityTier({ hardwareConcurrency: 2, deviceMemory: 1 }), 'limited');
  assert.equal(
    shouldPrewarmNextStream({ hardwareConcurrency: 2, deviceMemory: 1, activePaused: false, activeReadyState: 4 }),
    false
  );
  assert.equal(pickCapabilityTier({ isFireTv: true, hardwareConcurrency: 4, deviceMemory: 2 }), 'limited');
  assert.equal(shouldPrewarmNextStream({ isFireTv: true, activePaused: true }), false);
  assert.equal(shouldPrewarmNextStream({ isTv: true, activePaused: true }), false);
});

test('save-data and 2g networks disable warmup even on fast hardware', () => {
  assert.equal(pickCapabilityTier({ hardwareConcurrency: 8, deviceMemory: 4, saveData: true }), 'limited');
  assert.equal(
    shouldPrewarmNextStream({ hardwareConcurrency: 8, deviceMemory: 4, saveData: true, activePaused: true }),
    false
  );
  assert.equal(pickCapabilityTier({ hardwareConcurrency: 8, deviceMemory: 4, effectiveType: '2g' }), 'limited');
});

test('mid-tier device warms direct streams but only with server transcode capacity', () => {
  const tier = pickCapabilityTier({ hardwareConcurrency: 4, deviceMemory: 2, effectiveType: '3g' });
  assert.equal(tier, 'standard');
  assert.equal(shouldPrewarmNextStream({ tier, convertedStream: false, activePaused: true }), true);
  assert.equal(shouldPrewarmNextStream({ tier, convertedStream: true, availableTranscodes: 0 }), false);
  assert.equal(shouldPrewarmNextStream({ tier, convertedStream: true, availableTranscodes: undefined }), false);
  assert.equal(shouldPrewarmNextStream({ tier, convertedStream: true, availableTranscodes: 2 }), true);
});

test('warmup waits while the active stream is still buffering', () => {
  assert.equal(
    shouldPrewarmNextStream({ tier: 'high', activePaused: false, activeReadyState: 2 }),
    false
  );
  assert.equal(
    shouldPrewarmNextStream({ tier: 'high', activePaused: false, activeReadyState: 4 }),
    true
  );
  assert.equal(shouldPrewarmNextStream({ tier: 'high', recovering: true }), false);
});

test('capability hints degrade gracefully when the browser omits them', () => {
  assert.deepEqual(readDeviceCapability(null), {
    hardwareConcurrency: 0,
    deviceMemory: 0,
    saveData: false,
    effectiveType: '',
    isFireTv: false,
    isTv: false
  });
  assert.equal(pickCapabilityTier({}), 'high');
  assert.equal(readDeviceCapability({ hardwareConcurrency: 4, connection: { saveData: true, effectiveType: '3g' } }).saveData, true);
  assert.equal(readDeviceCapability({ userAgent: 'Mozilla/5.0 (Linux; Android 9; AFTMM) AppleWebKit/537.36' }).isFireTv, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Controller modeling screen wake lock management in VideoPlayer:
 * Dispatches to native host bridge and/or HTML5 wake lock API.
 */
class ScreenAwakeManager {
  constructor({ nativeBridge = null, wakeLockApi = null } = {}) {
    this.nativeBridge = nativeBridge;
    this.wakeLockApi = wakeLockApi;
    this.isAwake = false;
    this.sentinel = null;
  }

  request() {
    if (this.isAwake) return;
    this.isAwake = true;
    if (this.nativeBridge?.setScreenAwake) {
      this.nativeBridge.setScreenAwake(true);
    }
    if (this.wakeLockApi?.request) {
      this.wakeLockApi.request('screen').then((s) => {
        this.sentinel = s;
      }).catch(() => {});
    }
  }

  release() {
    if (!this.isAwake) return;
    this.isAwake = false;
    if (this.nativeBridge?.setScreenAwake) {
      this.nativeBridge.setScreenAwake(false);
    }
    if (this.sentinel?.release) {
      this.sentinel.release().catch(() => {});
      this.sentinel = null;
    }
  }
}

test('keeps screen awake only during active playback', () => {
  const nativeBridgeCalls = [];
  const fakeBridge = {
    setScreenAwake: (val) => nativeBridgeCalls.push(val)
  };

  const manager = new ScreenAwakeManager({ nativeBridge: fakeBridge });

  // 1. Initial idle/setup state: should not be awake
  assert.equal(manager.isAwake, false);
  assert.deepEqual(nativeBridgeCalls, []);

  // 2. Playback starts
  manager.request();
  assert.equal(manager.isAwake, true);
  assert.deepEqual(nativeBridgeCalls, [true]);

  // 3. User pauses playback
  manager.release();
  assert.equal(manager.isAwake, false);
  assert.deepEqual(nativeBridgeCalls, [true, false]);
});

test('releases screen awake when app moves to background or playback ends', () => {
  const nativeBridgeCalls = [];
  const fakeBridge = {
    setScreenAwake: (val) => nativeBridgeCalls.push(val)
  };

  const manager = new ScreenAwakeManager({ nativeBridge: fakeBridge });
  manager.request();
  assert.equal(manager.isAwake, true);

  // Simulate visibility change to hidden
  const handleVisibilityChange = (hidden) => {
    if (hidden) manager.release();
  };

  handleVisibilityChange(true);
  assert.equal(manager.isAwake, false);
  assert.deepEqual(nativeBridgeCalls, [true, false]);
});

test('releases screen awake when playback encounters fatal error or player closes', () => {
  const nativeBridgeCalls = [];
  const fakeBridge = {
    setScreenAwake: (val) => nativeBridgeCalls.push(val)
  };

  const manager = new ScreenAwakeManager({ nativeBridge: fakeBridge });
  manager.request();

  // Fatal error occurs or player unmounts
  manager.release();
  assert.equal(manager.isAwake, false);
  assert.equal(nativeBridgeCalls[nativeBridgeCalls.length - 1], false);
});

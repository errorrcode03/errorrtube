import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Controller modeling the Web Screen Wake Lock flow in VideoPlayer.
 */
class ScreenAwakeManager {
  constructor({ wakeLockApi = null } = {}) {
    this.wakeLockApi = wakeLockApi;
    this.isAwake = false;
    this.sentinel = null;
  }

  request() {
    if (this.isAwake) return;
    this.isAwake = true;
    if (this.wakeLockApi?.request) {
      this.wakeLockApi.request('screen').then((s) => {
        this.sentinel = s;
      }).catch(() => {});
    }
  }

  release() {
    if (!this.isAwake) return;
    this.isAwake = false;
    if (this.sentinel?.release) {
      this.sentinel.release().catch(() => {});
      this.sentinel = null;
    }
  }
}

test('keeps screen awake only during active playback', () => {
  const requests = [];
  const fakeWakeLockApi = {
    request: (type) => {
      requests.push(type);
      return Promise.resolve({ release: () => Promise.resolve() });
    }
  };

  const manager = new ScreenAwakeManager({ wakeLockApi: fakeWakeLockApi });

  assert.equal(manager.isAwake, false);
  assert.deepEqual(requests, []);

  manager.request();
  assert.equal(manager.isAwake, true);
  assert.deepEqual(requests, ['screen']);

  manager.release();
  assert.equal(manager.isAwake, false);
});

test('releases screen awake when playback ends or the player closes', () => {
  const manager = new ScreenAwakeManager({ wakeLockApi: { request: () => Promise.resolve({ release: () => Promise.resolve() }) } });
  manager.request();
  assert.equal(manager.isAwake, true);
  manager.release();
  assert.equal(manager.isAwake, false);
});

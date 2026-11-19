import test from 'node:test';
import assert from 'node:assert/strict';
import { startNativeSignIn, hasFireTvSignInBridge } from './nativeAuth.js';

test('starts the Fire TV native bridge before the Android bridge', () => {
  const calls = [];
  const win = {
    ErrorrTubeFireTVHost: {
      startGoogleSignIn(invite) {
        calls.push(['firetv', invite]);
      }
    },
    ErrorrTubeAndroid: {
      startGoogleSignIn(invite) {
        calls.push(['android', invite]);
      }
    }
  };

  assert.equal(startNativeSignIn('inv_firetv_example_123', win), 'firetv');
  assert.deepEqual(calls, [['firetv', 'inv_firetv_example_123']]);
});

test('keeps the existing Android bridge path working', () => {
  const calls = [];
  const win = {
    ErrorrTubeAndroid: {
      startGoogleSignIn(invite) {
        calls.push(invite);
      }
    }
  };

  assert.equal(startNativeSignIn('inv_android_example_12', win), 'android');
  assert.deepEqual(calls, ['inv_android_example_12']);
});

test('returns null when no native bridge is available so web OAuth can continue', () => {
  assert.equal(startNativeSignIn('', {}), null);
  assert.equal(startNativeSignIn('', null), null);
});

test('does not fall through to web OAuth when a recognized bridge throws', () => {
  const win = {
    ErrorrTubeFireTVHost: {
      startGoogleSignIn() {
        throw new Error('activity unavailable');
      }
    }
  };

  assert.equal(startNativeSignIn('', win), 'firetv');
});

test('detects the Fire TV sign-in bridge specifically', () => {
  assert.equal(hasFireTvSignInBridge({ ErrorrTubeFireTVHost: { startGoogleSignIn() {} } }), true);
  assert.equal(hasFireTvSignInBridge({ ErrorrTubeFireTVHost: {} }), false);
  assert.equal(hasFireTvSignInBridge({ ErrorrTubeAndroid: { startGoogleSignIn() {} } }), false);
});

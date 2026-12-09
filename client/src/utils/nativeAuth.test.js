import test from 'node:test';
import assert from 'node:assert/strict';
import { startNativeSignIn } from './nativeAuth.js';

test('starts the Android native bridge', () => {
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
    ErrorrTubeAndroid: {
      startGoogleSignIn() {
        throw new Error('activity unavailable');
      }
    }
  };

  assert.equal(startNativeSignIn('', win), 'android');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_DELAY_STEP_SECONDS,
  MAX_AUDIO_DELAY_SECONDS,
  delayForcesConversion,
  describeAudioDelay,
  formatAudioDelayForUrl,
  normalizeAudioDelay,
  stepAudioDelay
} from './audioDelay.js';

test('normalizeAudioDelay clamps, rounds to milliseconds, and normalizes zero/invalid values', () => {
  assert.equal(normalizeAudioDelay(0), 0);
  assert.equal(Object.is(normalizeAudioDelay(-0), 0), true);
  assert.equal(normalizeAudioDelay(''), 0);
  assert.equal(normalizeAudioDelay(null), 0);
  assert.equal(normalizeAudioDelay(undefined), 0);
  assert.equal(normalizeAudioDelay('not-a-number'), 0);
  assert.equal(normalizeAudioDelay(Infinity), 0);

  assert.equal(normalizeAudioDelay(0.5), 0.5);
  assert.equal(normalizeAudioDelay(-0.5), -0.5);
  assert.equal(normalizeAudioDelay('1.2349'), 1.235);
  assert.equal(normalizeAudioDelay(25), MAX_AUDIO_DELAY_SECONDS);
  assert.equal(normalizeAudioDelay(-25), -MAX_AUDIO_DELAY_SECONDS);
});

test('stepAudioDelay steps cleanly without floating-point drift in seconds', () => {
  let delay = 0;
  delay = stepAudioDelay(delay, 1);
  assert.equal(delay, 0.1);
  delay = stepAudioDelay(delay, 1);
  assert.equal(delay, 0.2);
  delay = stepAudioDelay(delay, 1);
  assert.equal(delay, 0.3);
  delay = stepAudioDelay(delay, -1);
  assert.equal(delay, 0.2);
  delay = stepAudioDelay(delay, -1, 0.5);
  assert.equal(delay, -0.3);
  assert.equal(AUDIO_DELAY_STEP_SECONDS, 0.1);
  assert.equal(stepAudioDelay(MAX_AUDIO_DELAY_SECONDS, 1), MAX_AUDIO_DELAY_SECONDS);
  assert.equal(stepAudioDelay(-MAX_AUDIO_DELAY_SECONDS, -1), -MAX_AUDIO_DELAY_SECONDS);
});

test('describeAudioDelay and formatAudioDelayForUrl distinguish positive delay, negative advance, and zero', () => {
  assert.equal(formatAudioDelayForUrl(0), '');
  assert.equal(formatAudioDelayForUrl(0.5), '0.5');
  assert.equal(formatAudioDelayForUrl(-1.2), '-1.2');

  assert.equal(describeAudioDelay(0), 'Audio in sync');
  assert.equal(describeAudioDelay(0.5), 'Audio delayed 0.5s');
  assert.equal(describeAudioDelay(2.0), 'Audio delayed 2s');
  assert.equal(describeAudioDelay(-0.4), 'Audio advanced 0.4s');
  assert.equal(describeAudioDelay(-1.0), 'Audio advanced 1s');
});

test('delayForcesConversion keeps direct passthrough at 0 and requires conversion when nonzero or non-direct', () => {
  assert.equal(delayForcesConversion('direct', 0), false);
  assert.equal(delayForcesConversion('direct', -0), false);
  assert.equal(delayForcesConversion('direct', 0.2), true);
  assert.equal(delayForcesConversion('direct', -0.3), true);
  assert.equal(delayForcesConversion('0', 0), true);
  assert.equal(delayForcesConversion('1', 0.5), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QUALITY_AUTO,
  QUALITY_LEVELS,
  autoTierLabel,
  buildQualityOptions,
  formatSourceQuality,
  isQualityAvailable,
  planQualitySwitch,
  playbackQualityStorageKey,
  qualityButtonLabel,
  resolveInitialQuality,
  sourceTopLevelLabel,
  storeQuality
} from './videoQuality.js';

const FULL_SOURCE = 1080;
const SERVER_CEILING = 2000;

function optionById(options, id) {
  const list = Array.isArray(options) ? options : options.options;
  return list.find((option) => option.id === id);
}

test('Auto is the default choice and the menu title source', () => {
  const { options } = buildQualityOptions({
    canConvert: true,
    sourceHeight: FULL_SOURCE,
    serverMaxBitrateKbps: SERVER_CEILING
  });
  assert.equal(options[0].id, QUALITY_AUTO);
  assert.equal(options[0].label, 'Auto');
  assert.equal(options[0].disabled, false);
  assert.equal(options[0].maxBitrateKbps, null);
  // A fresh install has no stored preference, so Auto stays the default.
  assert.equal(resolveInitialQuality(null), QUALITY_AUTO);
  assert.equal(resolveInitialQuality({ getItem: () => null }), QUALITY_AUTO);
  assert.equal(resolveInitialQuality({ getItem: () => 'not-a-tier' }), QUALITY_AUTO);
  assert.equal(resolveInitialQuality({ getItem: () => '720p' }), '720p');
});

test('the stored quality is written back as a plain tier label', () => {
  const written = {};
  storeQuality('480p', { setItem: (key, value) => { written[key] = value; } });
  assert.equal(written['errorrtube.playbackQuality'], '480p');
  storeQuality(QUALITY_AUTO, { setItem: (key, value) => { written[key] = value; } });
  assert.equal(written['errorrtube.playbackQuality'], QUALITY_AUTO);
});

test('multi-user quality defaults are account-scoped and never leak between accounts', () => {
  const map = new Map();
  const storage = {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value))
  };
  assert.equal(playbackQualityStorageKey(''), 'errorrtube.playbackQuality');
  assert.equal(playbackQualityStorageKey('account-a'), 'errorrtube.playbackQuality:account-a');
  storeQuality('1080p', storage, 'account-a');
  storeQuality('480p', storage, 'account-b');
  assert.equal(resolveInitialQuality(storage, 'account-a'), '1080p');
  assert.equal(resolveInitialQuality(storage, 'account-b'), '480p');
  // A different account has no stored choice: the player falls back to Auto
  // instead of inheriting either account's value.
  assert.equal(resolveInitialQuality(storage, 'account-c'), QUALITY_AUTO);
  // Single-user/anonymous playback keeps the legacy global key.
  storeQuality('720p', storage);
  assert.equal(resolveInitialQuality(storage), '720p');
});

test('manual tiers never exceed the source resolution', () => {
  assert.equal(sourceTopLevelLabel(1080), '1080p');
  assert.equal(sourceTopLevelLabel(720), '720p');
  assert.equal(sourceTopLevelLabel(480), '480p');
  assert.equal(sourceTopLevelLabel(2160), '2160p');
  assert.equal(sourceTopLevelLabel(0), null);
  assert.equal(formatSourceQuality(1080), '1080p source');
  assert.equal(formatSourceQuality(undefined), null);

  const { options } = buildQualityOptions({
    canConvert: true,
    sourceHeight: 720,
    serverMaxBitrateKbps: 12000
  });
  assert.equal(optionById(options, '480p').disabled, false);
  assert.equal(optionById(options, '720p').disabled, false);
  assert.equal(optionById(options, '1080p').disabled, true);
  assert.match(optionById(options, '1080p').reason, /source is smaller/);
});

test('tiers above the host ceiling are capped or hidden, never mislabelled', () => {
  const { options } = buildQualityOptions({
    canConvert: true,
    sourceHeight: FULL_SOURCE,
    serverMaxBitrateKbps: SERVER_CEILING
  });
  const hd = optionById(options, '720p');
  assert.equal(hd.disabled, false);
  assert.equal(hd.effectiveMaxBitrateKbps, 2000);
  assert.equal(hd.maxBitrateKbps, 2000);

  // At 2 Mbps the host renders at most 720p, so 1080p is not offered:
  // a label must never describe a resolution the stream does not keep.
  const fullHd = optionById(options, '1080p');
  assert.equal(fullHd.disabled, true);
  assert.match(fullHd.reason, /at most 720p/);

  // A 4 Mbps host can keep 1080p and is allowed to say so.
  const wide = buildQualityOptions({ canConvert: true, sourceHeight: FULL_SOURCE, serverMaxBitrateKbps: 4000 });
  assert.equal(optionById(wide.options, '1080p').disabled, false);

  // Below the minimum useful rate nothing can be delivered at all.
  const high = buildQualityOptions({ canConvert: true, sourceHeight: 2160, serverMaxBitrateKbps: 400 });
  assert.ok(high.options.filter((option) => option.id !== QUALITY_AUTO).every((option) => option.disabled));
  assert.equal(high.disabled, true);
  assert.match(optionById(high.options, '2160p').reason, /too low/);
});

test('tiers are not offered before the source is measured or below 480p', () => {
  const measuring = buildQualityOptions({ canConvert: true, sourceHeight: null, serverMaxBitrateKbps: 4000 });
  assert.ok(measuring.options.filter((option) => option.id !== QUALITY_AUTO).every((option) => option.disabled));
  assert.match(optionById(measuring.options, '480p').reason, /still being measured/);

  const tiny = buildQualityOptions({ canConvert: true, sourceHeight: 360, serverMaxBitrateKbps: 4000 });
  assert.equal(optionById(tiny.options, '480p').disabled, true);
  assert.match(optionById(tiny.options, '480p').reason, /source is smaller/);
});

test('direct passthrough explains why quality cannot be changed', () => {
  const { options } = buildQualityOptions({
    canConvert: false,
    sourceHeight: FULL_SOURCE,
    serverMaxBitrateKbps: SERVER_CEILING
  });
  assert.equal(optionById(options, QUALITY_AUTO).disabled, false);
  const manual = options.filter((option) => option.id !== QUALITY_AUTO);
  assert.ok(manual.length > 0);
  assert.ok(manual.every((option) => option.disabled));
  assert.match(manual[0].reason, /direct passthrough of the original file/);
  assert.equal(isQualityAvailable(options, '720p'), false);
  assert.equal(isQualityAvailable(options, QUALITY_AUTO), true);
});

test('images and audio-only items offer Auto only', () => {
  const image = buildQualityOptions({ canConvert: true, sourceHeight: 1080, serverMaxBitrateKbps: 2000, fileType: 'image' });
  assert.equal(image.disabled, true);
  assert.match(image.reason, /image/);
  assert.ok(image.options.filter((option) => option.id !== QUALITY_AUTO).every((option) => option.disabled));

  const unknownServer = buildQualityOptions({ canConvert: true, sourceHeight: 1080, serverMaxBitrateKbps: null });
  assert.equal(unknownServer.disabled, true);
  assert.match(unknownServer.reason, /did not report/);
});

test('Auto keeps the adaptive request and manual tiers send a ceiling', () => {
  const calls = [];
  const buildUrl = ({ converted, ss, maxBitrateKbps, qualityHeight }) => {
    calls.push({ converted, ss, maxBitrateKbps, qualityHeight });
    return `stream?ss=${ss}&maxBitrate=${maxBitrateKbps}&quality=${qualityHeight}`;
  };

  const auto = planQualitySwitch({ buildUrl, position: 42.4, playing: true, converted: true, targetKbps: null });
  assert.deepEqual(calls[0], { converted: true, ss: 42.4, maxBitrateKbps: null, qualityHeight: null });
  assert.equal(auto.url, 'stream?ss=42.4&maxBitrate=null&quality=null');
  assert.equal(auto.seekOffset, 42.4);
  assert.equal(auto.shouldPlay, true);

  const manual = planQualitySwitch({ buildUrl, position: 42.4, playing: false, converted: true, targetKbps: 900, qualityHeight: 480 });
  assert.deepEqual(calls[1], { converted: true, ss: 42.4, maxBitrateKbps: 900, qualityHeight: 480 });
  // Paused stays paused after the switch.
  assert.equal(manual.shouldPlay, false);
  assert.equal(manual.seekOffset, 42.4);

  const direct = planQualitySwitch({ buildUrl, position: 42.4, playing: true, converted: false, wasConverted: true, targetKbps: 900, qualityHeight: 480 });
  assert.deepEqual(calls[2], { converted: false, ss: 42.4, maxBitrateKbps: 900, qualityHeight: 480 });
  // Leaving the converted path cannot carry an offset, but the position is
  // re-applied on the element and the caller must wait for a seek.
  assert.equal(direct.seekOffset, 0);
  assert.equal(direct.preservesPosition, true);
  assert.equal(direct.shouldPlay, true);
});

test('HLS switches request the offset and know the playlist starts there', () => {
  const plan = planQualitySwitch({
    buildUrl: ({ ss, maxBitrateKbps, qualityHeight }) => `hls.m3u8?ss=${ss}&maxBitrate=${maxBitrateKbps}&quality=${qualityHeight}`,
    position: 125.5,
    playing: true,
    converted: true,
    targetKbps: 2000,
    qualityHeight: 720,
    isHls: true
  });
  assert.equal(plan.url, 'hls.m3u8?ss=125.5&maxBitrate=2000&quality=720');
  assert.equal(plan.seekOffset, 125.5);
  assert.equal(plan.startsAtOffset, true);

  const progressive = planQualitySwitch({
    buildUrl: ({ ss, maxBitrateKbps }) => `stream?ss=${ss}&maxBitrate=${maxBitrateKbps}`,
    position: 125.5,
    converted: true,
    targetKbps: 2000
  });
  assert.equal(progressive.startsAtOffset, false);

  const nearStart = planQualitySwitch({
    buildUrl: ({ ss }) => `stream?ss=${ss}`,
    position: 0.2,
    converted: true,
    targetKbps: 900
  });
  assert.equal(nearStart.seekOffset, 0.2);

  const atStart = planQualitySwitch({ buildUrl: ({ ss }) => `stream?ss=${ss}`, position: 0, converted: true, targetKbps: 900 });
  assert.equal(atStart.seekOffset, 0);
  assert.equal(atStart.preservesPosition, true);
});

test('quality tiers stay ordered and complete', () => {
  const labels = QUALITY_LEVELS.map((level) => level.label);
  assert.deepEqual(labels, ['480p', '720p', '1080p', '1440p', '2160p']);
  for (let index = 1; index < QUALITY_LEVELS.length; index += 1) {
    assert.ok(QUALITY_LEVELS[index].maxBitrateKbps > QUALITY_LEVELS[index - 1].maxBitrateKbps);
    assert.ok(QUALITY_LEVELS[index].maxHeight > QUALITY_LEVELS[index - 1].maxHeight);
  }
});

test('Auto reports the tier it is actually delivering', () => {
  assert.equal(autoTierLabel(1080), '1080p');
  assert.equal(autoTierLabel(718), '720p');
  assert.equal(autoTierLabel(360), '360p');
  assert.equal(autoTierLabel(0), null);
  assert.equal(qualityButtonLabel({ quality: QUALITY_AUTO }), 'Auto');
  assert.equal(qualityButtonLabel({ quality: '720p' }), '720p');
});

'use strict';

/**
 * Focused checks for the delivery-bitrate policy.
 *
 * These cover the regression that caused converted playback to be requested at
 * a bitrate the host could not deliver, and the encoder-argument regression
 * where H.264 copy streams were corrupted by dump_extra.
 */

const assert = require('assert');
const {
  resolveMaxOutputBitrateKbps,
  estimateBitrateKbps,
  bitrateCeilingForDimensions,
  outputDimensionsForBitrate,
  outputDimensionsForQuality,
  availableQualityTiers,
  planVideoDelivery,
  QUALITY_TIERS,
  DEFAULT_MAX_OUTPUT_BITRATE_KBPS
} = require('../streamBitrate');
const { __test } = require('../index');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    console.error(`[FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

check('default delivery ceiling is the documented home-host value', () => {
  assert.strictEqual(resolveMaxOutputBitrateKbps({}), DEFAULT_MAX_OUTPUT_BITRATE_KBPS);
  assert.strictEqual(DEFAULT_MAX_OUTPUT_BITRATE_KBPS, 2000);
});

check('delivery ceiling is clamped to a bounded range', () => {
  assert.strictEqual(resolveMaxOutputBitrateKbps({ STREAM_MAX_OUTPUT_BITRATE_KBPS: '10' }), 400);
  assert.strictEqual(resolveMaxOutputBitrateKbps({ STREAM_MAX_OUTPUT_BITRATE_KBPS: '999999' }), 12000);
  assert.strictEqual(resolveMaxOutputBitrateKbps({ STREAM_MAX_OUTPUT_BITRATE_KBPS: '2500' }), 2500);
});

check('source bitrate is estimated from Drive size and duration', () => {
  // 4.19 GB over 3h10m is ~2.93 Mbps.
  const kbps = estimateBitrateKbps({ sizeBytes: 4192975864, durationSeconds: 11432.749 });
  assert.ok(kbps >= 2900 && kbps <= 2970, `expected ~2930 kbps, got ${kbps}`);
  assert.strictEqual(estimateBitrateKbps({ sizeBytes: 0, durationSeconds: 10 }), null);
});

check('resolution tiers reduce the ceiling for small screens', () => {
  assert.strictEqual(bitrateCeilingForDimensions(1920, 1080, 2000), 2000);
  assert.strictEqual(bitrateCeilingForDimensions(1280, 720, 3000), 1600);
  assert.strictEqual(bitrateCeilingForDimensions(854, 480, 3000), 1100);
  assert.strictEqual(bitrateCeilingForDimensions(640, 360, 3000), 800);
});

check('caps output resolution when the planned rate is low', () => {
  assert.deepStrictEqual(outputDimensionsForBitrate(1920, 1080, 2000), { width: 1280, height: 720 });
  assert.deepStrictEqual(outputDimensionsForBitrate(3840, 2160, 2000), { width: 1280, height: 720 });
  assert.deepStrictEqual(outputDimensionsForBitrate(1920, 1080, 800), { width: 852, height: 480 });
  assert.deepStrictEqual(outputDimensionsForBitrate(1280, 720, 2000), { width: 1280, height: 720 });
  assert.deepStrictEqual(outputDimensionsForBitrate(0, 0, 2000), { width: 0, height: 0 });
});

check('encoder applies the planned output size', () => {
  const args = __test.buildVideoEncoderArgs('libx264', { targetKbps: 2000, width: 1920, height: 1080, scaleWidth: 1280, scaleHeight: 720 });
  assert.strictEqual(args[args.indexOf('-vf') + 1], 'scale=1280:720');
  assert.strictEqual(args[args.indexOf('-level') + 1], '4.0');
});

check('a high-bitrate source is transcoded down to the delivery ceiling', () => {
  const plan = planVideoDelivery({
    sourceBitrateKbps: 3430,
    width: 1920,
    height: 1080,
    maxOutputKbps: 2000
  });
  assert.strictEqual(plan.mode, 'transcode');
  assert.strictEqual(plan.targetKbps, 2000);
  assert.strictEqual(plan.reason, 'source-exceeds-delivery-ceiling');
});

check('a source that fits is stream-copied', () => {
  const plan = planVideoDelivery({
    sourceBitrateKbps: 1400,
    width: 1280,
    height: 720,
    maxOutputKbps: 2000
  });
  assert.strictEqual(plan.mode, 'copy');
  assert.strictEqual(plan.targetKbps, 1400);
});

check('unknown bitrate keeps copy behavior instead of guessing', () => {
  const plan = planVideoDelivery({ sourceBitrateKbps: null, maxOutputKbps: 2000 });
  assert.strictEqual(plan.mode, 'copy');
  assert.strictEqual(plan.targetKbps, null);
});

check('incompatible codecs always transcode, even with unknown bitrate', () => {
  const plan = planVideoDelivery({
    sourceBitrateKbps: null,
    maxOutputKbps: 2000,
    forceTranscode: true
  });
  assert.strictEqual(plan.mode, 'transcode');
  assert.strictEqual(plan.targetKbps, 2000);
});

check('client bandwidth hints cannot raise or remove the host ceiling', () => {
  assert.strictEqual(__test.getRequestedOutputBitrateKbps({ query: {} }), 2000);
  assert.strictEqual(__test.getRequestedOutputBitrateKbps({ query: { maxBitrate: '900' } }), 900);
  assert.strictEqual(__test.getRequestedOutputBitrateKbps({ query: { maxBitrate: '99999' } }), 2000);
  assert.strictEqual(__test.getRequestedOutputBitrateKbps({ query: { maxBitrate: '10' } }), 400);
});

check('quality tiers are only listed when the host can deliver that size', () => {
  const hd = availableQualityTiers(1920, 1080, 2000);
  assert.deepStrictEqual(hd.map((tier) => tier.label), ['480p', '720p']);
  assert.ok(hd.every((tier) => tier.available), 'listed tiers must be usable');

  const fullHd = availableQualityTiers(1920, 1080, 4000);
  assert.deepStrictEqual(fullHd.map((tier) => tier.label), ['480p', '720p', '1080p']);

  const tiny = availableQualityTiers(640, 360, 4000);
  assert.deepStrictEqual(tiny, [], 'a 360p source cannot feed any 480p+ tier');

  assert.deepStrictEqual(QUALITY_TIERS.map((tier) => tier.maxHeight), [480, 720, 1080, 1440, 2160]);
});

check('a requested quality scales the encode to the tier and never upscales', () => {
  assert.deepStrictEqual(outputDimensionsForQuality(1920, 1080, 480), { width: 852, height: 480 });
  assert.deepStrictEqual(outputDimensionsForQuality(1920, 1080, 720), { width: 1280, height: 720 });
  assert.deepStrictEqual(outputDimensionsForQuality(1280, 720, 1080), { width: 1280, height: 720 });
  assert.deepStrictEqual(outputDimensionsForQuality(0, 0, 720), { width: 0, height: 0 });
});

check('a manual quality request forces a transcode at that tier', () => {
  const plan = planVideoDelivery({
    sourceBitrateKbps: 1400,
    width: 1920,
    height: 1080,
    maxOutputKbps: 900,
    qualityHeight: 480
  });
  assert.strictEqual(plan.mode, 'transcode');
  assert.strictEqual(plan.reason, 'requested-quality');
  assert.strictEqual(plan.qualityHeight, 480);
  assert.strictEqual(plan.targetKbps, 900);
});

check('only exact offered tiers are accepted from the query string', () => {
  assert.strictEqual(__test.getRequestedQualityHeight({ query: { quality: '720' } }), 720);
  assert.strictEqual(__test.getRequestedQualityHeight({ query: { quality: '1080' } }), 1080);
  assert.strictEqual(__test.getRequestedQualityHeight({ query: { quality: '999' } }), 0);
  assert.strictEqual(__test.getRequestedQualityHeight({ query: {} }), 0);
});

check('progressive H.264 copy does not inject dump_extra', () => {
  const args = __test.buildProgressiveArgs({
    fileId: 'file',
    token: null,
    accountId: null,
    audioTrack: 0,
    ss: 0,
    boost: 1,
    audioDelay: 0,
    shouldTranscodeVideo: false,
    isHevc: false,
    encoder: null
  });
  assert.ok(args.includes('-c:v'), 'copy path must set -c:v');
  assert.strictEqual(args[args.indexOf('-c:v') + 1], 'copy');
  assert.ok(!args.includes('dump_extra'), 'dump_extra corrupts copied H.264 in fragmented MP4');
});

check('progressive transcode uses the planned bitrate cap', () => {
  const args = __test.buildProgressiveArgs({
    fileId: 'file',
    token: null,
    accountId: null,
    audioTrack: 0,
    ss: 0,
    boost: 1,
    audioDelay: 0,
    shouldTranscodeVideo: true,
    isHevc: false,
    encoder: 'libx264',
    targetKbps: 1800,
    width: 1920,
    height: 1080
  });
  assert.ok(args.includes('-maxrate'), 'missing -maxrate');
  assert.strictEqual(args[args.indexOf('-maxrate') + 1], '1800k');
  assert.strictEqual(args[args.indexOf('-bufsize') + 1], '3600k');
  assert.ok(!args.includes('12000k'), 'old 12 Mbps cap must not remain');
  assert.strictEqual(args[args.indexOf('-profile:v') + 1], 'high');
  assert.strictEqual(args[args.indexOf('-level') + 1], '4.1');
});

check('Media Foundation keeps its own rate control without profile options', () => {
  const args = __test.buildVideoEncoderArgs('h264_mf', { targetKbps: 1800 });
  assert.strictEqual(args[args.indexOf('-b:v') + 1], '1800k');
  assert.strictEqual(args[args.indexOf('-maxrate') + 1], '1800k');
  assert.ok(!args.includes('-scenario'), 'scenario live_streaming emits no packets on this host');
  assert.ok(!args.includes('-rate_control'), 'explicit rate control stalls this encoder');
  assert.ok(!args.includes('-profile:v'), 'h264_mf rejects profile values');
});

check('HLS uses main profile and a level appropriate for the source size', () => {
  const hd = __test.buildVideoEncoderArgs('libx264', { forHls: true, targetKbps: 1600, width: 1920, height: 1080 });
  assert.strictEqual(hd[hd.indexOf('-profile:v') + 1], 'main');
  assert.strictEqual(hd[hd.indexOf('-level') + 1], '4.1');
  const uhd = __test.buildVideoEncoderArgs('libx264', { forHls: true, targetKbps: 6000, width: 3840, height: 2160 });
  assert.strictEqual(uhd[uhd.indexOf('-level') + 1], '5.1');
  const unknown = __test.buildVideoEncoderArgs('libx264', { forHls: true, targetKbps: 1600 });
  assert.strictEqual(unknown[unknown.indexOf('-level') + 1], '4.1');
});

check('converted seek keeps audio and copied video on one clock (A/V sync)', () => {
  // A stream copy cannot discard the pre-seek keyframe segment. If the audio
  // is accurately trimmed to ss while the copied video still starts at the
  // previous keyframe, the lips shift by the whole keyframe gap (the reported
  // fixed A/V desync after every converted seek/resume). The copy path must
  // therefore keep the pre-seek audio: -noaccurate_seek and no first_pts=0
  // trim, so both streams shift together at the muxer.
  const copySeek = __test.buildProgressiveArgs({
    fileId: 'f', token: null, accountId: null, audioTrack: 0,
    ss: 30, boost: 1, audioDelay: 0, shouldTranscodeVideo: false,
    isHevc: false, encoder: null
  });
  assert.ok(copySeek.includes('-noaccurate_seek'), 'copy seek keeps the pre-keyframe audio');
  const copyAf = copySeek[copySeek.indexOf('-af') + 1];
  assert.ok(!copyAf.includes('first_pts=0'), `copy seek audio must keep its input start, got: ${copyAf}`);
  assert.ok(copyAf.includes('aresample=async=1000'), `copy seek audio stays on the input clock, got: ${copyAf}`);

  // Transcoded video is decoded, so accurate seek starts exactly at ss and
  // first_pts=0 correctly pads a late audio start.
  const transcodeSeek = __test.buildProgressiveArgs({
    fileId: 'f', token: null, accountId: null, audioTrack: 0,
    ss: 30, boost: 1, audioDelay: 0, shouldTranscodeVideo: true,
    isHevc: false, encoder: 'libx264'
  });
  assert.ok(!transcodeSeek.includes('-noaccurate_seek'), 'transcode seek is frame-accurate');
  const transcodeAf = transcodeSeek[transcodeSeek.indexOf('-af') + 1];
  assert.ok(transcodeAf.includes('aresample=async=1000:first_pts=0'), `transcode audio pads a late start, got: ${transcodeAf}`);

  // Without a seek the input audio legitimately starts at/after 0, so
  // first_pts=0 must stay to keep late-audio sources aligned.
  const copyStart = __test.buildProgressiveArgs({
    fileId: 'f', token: null, accountId: null, audioTrack: 0,
    ss: 0, boost: 1, audioDelay: 0, shouldTranscodeVideo: false,
    isHevc: false, encoder: null
  });
  const copyStartAf = copyStart[copyStart.indexOf('-af') + 1];
  assert.ok(copyStartAf.includes('aresample=async=1000:first_pts=0'), `no-seek copy keeps the late-audio pad, got: ${copyStartAf}`);
});

check('progressive session preemption keys isolate sessions, players, warmups, and uncookied test requests', () => {
  const { resolveProgressiveReplacementKey } = __test;
  assert.strictEqual(resolveProgressiveReplacementKey({ query: { isWarmup: 'true', pid: 'vs_1234' }, session: { id: 'sessA' } }, 'file1'), null);
  assert.strictEqual(resolveProgressiveReplacementKey({ query: {}, headers: {} }, 'file1'), null);

  const keyA1 = resolveProgressiveReplacementKey({ query: { pid: 'vs_player1' }, session: { id: 'sessA' }, headers: {} }, 'file1');
  const keyA2 = resolveProgressiveReplacementKey({ query: { pid: 'vs_player2' }, session: { id: 'sessA' }, headers: {} }, 'file1');
  const keyB1 = resolveProgressiveReplacementKey({ query: { pid: 'vs_player1' }, session: { id: 'sessB' }, headers: {} }, 'file1');
  assert.ok(keyA1 && keyA2 && keyB1);
  assert.notStrictEqual(keyA1, keyA2, 'two tabs on the same account get separate player keys');
  assert.notStrictEqual(keyA1, keyB1, 'different sessions never preempt each other');

  const keyLegacy = resolveProgressiveReplacementKey({ query: {}, session: { id: 'sessA' }, headers: {} }, 'file1');
  assert.ok(keyLegacy && keyLegacy.endsWith('|file1|*'), 'cookie-authenticated requests without pid still deduplicate per session+file');
});

check('buildAudioFilters encodes positive, negative, and zero audioDelay across all channels', () => {
  const { buildAudioFilters } = __test;

  const positive = buildAudioFilters({ boost: 1, audioDelay: 0.35, keepInputStart: false });
  assert.strictEqual(positive[0], 'adelay=350:all=1');
  assert.ok(positive.includes('aresample=async=1000:first_pts=0'));

  const negative = buildAudioFilters({ boost: 1, audioDelay: -0.25, keepInputStart: false });
  assert.strictEqual(negative[0], 'atrim=start=0.25');
  assert.strictEqual(negative[1], 'asetpts=PTS-STARTPTS');
  assert.ok(negative.includes('aresample=async=1000:first_pts=0'));

  const zero = buildAudioFilters({ boost: 1, audioDelay: 0, keepInputStart: false });
  assert.deepStrictEqual(zero, ['aresample=async=1000:first_pts=0']);

  const streamCopySeek = buildAudioFilters({ boost: 2, audioDelay: 0.1, keepInputStart: true });
  assert.deepStrictEqual(streamCopySeek, ['adelay=100:all=1', 'aresample=async=1000', 'volume=2']);
});

check('buildProgressiveArgs preserves audioTrack, audioDelay, and seek A/V sync mode', () => {
  const { buildProgressiveArgs } = __test;

  const seekCopyArgs = buildProgressiveArgs({
    fileId: 'file-audio',
    token: 'tok',
    accountId: 'acc1',
    audioTrack: 2,
    ss: 120,
    boost: 1,
    audioDelay: 0.4,
    shouldTranscodeVideo: false,
    isHevc: false,
    encoder: 'libx264'
  });
  const mapAudioIdx = seekCopyArgs.indexOf('0:a:2?');
  assert.ok(mapAudioIdx > 0 && seekCopyArgs[mapAudioIdx - 1] === '-map');
  assert.ok(seekCopyArgs.includes('-noaccurate_seek'), 'stream-copied seek keeps pre-keyframe alignment');
  const afCopyIdx = seekCopyArgs.indexOf('-af');
  assert.ok(afCopyIdx >= 0 && seekCopyArgs[afCopyIdx + 1].includes('adelay=400:all=1'));
  assert.ok(!seekCopyArgs[afCopyIdx + 1].includes('first_pts=0'), 'stream-copy seek keeps input audio PTS start');

  const seekTranscodeArgs = buildProgressiveArgs({
    fileId: 'file-audio',
    token: 'tok',
    accountId: 'acc1',
    audioTrack: 1,
    ss: 120,
    boost: 1,
    audioDelay: -0.2,
    shouldTranscodeVideo: true,
    isHevc: false,
    encoder: 'libx264',
    width: 1920,
    height: 1080
  });
  assert.ok(seekTranscodeArgs.includes('0:a:1?'));
  assert.ok(!seekTranscodeArgs.includes('-noaccurate_seek'), 'transcoded seek uses accurate frame trimming');
  const afTranscodeIdx = seekTranscodeArgs.indexOf('-af');
  assert.ok(afTranscodeIdx >= 0 && seekTranscodeArgs[afTranscodeIdx + 1].includes('atrim=start=0.2,asetpts=PTS-STARTPTS,aresample=async=1000:first_pts=0'));
});

check('buildHlsManifest and buildHlsSegmentArgs propagate audioTrack and audioDelay without dropping delay', () => {
  const { buildHlsManifest, buildHlsSegmentArgs } = __test;

  const manifestPositive = buildHlsManifest({
    duration: 25,
    ss: 10,
    audioTrack: 3,
    transcodeVideo: true,
    boost: 1,
    audioDelay: -0.5,
    isWarmup: false,
    qualityHeight: 720
  });
  assert.ok(manifestPositive.includes('audioTrack=3'));
  assert.ok(manifestPositive.includes('audioDelay=-0.5'));
  assert.ok(manifestPositive.includes('quality=720'));

  const manifestZero = buildHlsManifest({
    duration: 25,
    ss: 0,
    audioTrack: 0,
    transcodeVideo: false,
    boost: 1,
    audioDelay: 0,
    isWarmup: true
  });
  assert.ok(manifestZero.includes('audioTrack=0'));
  assert.ok(!manifestZero.includes('audioDelay='));
  assert.ok(manifestZero.includes('isWarmup=true'));

  const segArgs = buildHlsSegmentArgs({
    fileId: 'file-hls',
    token: 'tok',
    accountId: 'acc1',
    audioTrack: 2,
    start: 10,
    duration: 4,
    tsOffset: 10,
    boost: 1,
    audioDelay: 0.25,
    encoder: 'libx264',
    width: 1280,
    height: 720
  });
  assert.ok(segArgs.includes('0:a:2?'));
  const offsetIdx = segArgs.indexOf('-output_ts_offset');
  assert.strictEqual(segArgs[offsetIdx + 1], '10');
  const segAfIdx = segArgs.indexOf('-af');
  assert.ok(segAfIdx >= 0 && segAfIdx + 1 < segArgs.length && segArgs[segAfIdx + 1].includes('adelay=250:all=1'));
});

console.log(`\n${passed} bitrate/encoder checks passed.`);
process.exit(process.exitCode || 0);

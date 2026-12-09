import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAppleMobileDevice,
  isAppleMobileSafari,
  shouldUseHlsForConversion,
  buildStreamUrl,
  resolveInitialStreamPlan,
  buildVideoThumbnailUrl,
  canDirectStream,
  needsVideoTranscode,
  getClientMaxBitrateKbps,
  mergeWatchHistories
} from './helpers.js';

function mockNavigator(props) {
  Object.defineProperty(globalThis, 'navigator', {
    value: props,
    configurable: true,
    writable: true
  });
}

function mockDocument(doc) {
  Object.defineProperty(globalThis, 'document', {
    value: doc,
    configurable: true,
    writable: true
  });
}

test('isAppleMobileDevice detects iPhone, iPad, and iPadOS desktop mode', () => {
  // iPhone Safari
  mockNavigator({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5
  });
  assert.equal(isAppleMobileDevice(), true);
  assert.equal(isAppleMobileSafari(), true);

  // iPhone Chrome (CriOS)
  mockNavigator({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/122.0.6261.89 Mobile/15E148 Safari/604.1',
    platform: 'iPhone',
    maxTouchPoints: 5
  });
  assert.equal(isAppleMobileDevice(), true);
  assert.equal(isAppleMobileSafari(), true);

  // iPadOS Safari (Desktop UA + touch points)
  mockNavigator({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    platform: 'MacIntel',
    maxTouchPoints: 5
  });
  assert.equal(isAppleMobileDevice(), true);

  // Desktop Mac (no touch points)
  mockNavigator({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
    platform: 'MacIntel',
    maxTouchPoints: 0
  });
  assert.equal(isAppleMobileDevice(), false);

  // Windows Desktop Chrome
  mockNavigator({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    platform: 'Win32',
    maxTouchPoints: 0
  });
  assert.equal(isAppleMobileDevice(), false);
});

test('canDirectStream respects the server delivery-bitrate decision', () => {
  // The server marks a source direct-playable only when its estimated bitrate
  // fits the host's delivery ceiling. A high-bitrate MP4 must use conversion
  // even though the container and codec are natively supported.
  assert.equal(canDirectStream({
    name: 'HighBitrate.mp4',
    mediaInfo: { canDirectStream: false, bitrateKbps: 3430, deliveryCeilingKbps: 2000 }
  }), false);
  assert.equal(canDirectStream({
    name: 'LowBitrate.mp4',
    mediaInfo: { canDirectStream: true, bitrateKbps: 900, deliveryCeilingKbps: 2000 }
  }), true);
});

test('client bandwidth hint is bounded and sent only for converted streams', () => {
  mockNavigator({
    userAgent: 'Mozilla/5.0',
    platform: 'Win32',
    maxTouchPoints: 0,
    connection: { downlink: 1.2, saveData: false }
  });
  assert.equal(getClientMaxBitrateKbps(), 840);

  const convertedUrl = buildStreamUrl({ id: 'abc', name: 'Movie.mkv' }, { track: '0' });
  assert.match(convertedUrl, /maxBitrate=840/);

  const directUrl = buildStreamUrl({ id: 'abc', name: 'Movie.mp4' }, { track: 'direct' });
  assert.doesNotMatch(directUrl, /maxBitrate=/);
});

test('a selected quality overrides the bandwidth guess for converted streams', () => {
  mockNavigator({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0.0.0',
    platform: 'Win32',
    maxTouchPoints: 0,
    connection: { downlink: 1.2, saveData: false }
  });
  mockDocument({ createElement: () => ({ canPlayType: () => '' }) });
  const video = { id: 'abc', name: 'Movie.mkv' };

  // Auto keeps the adaptive guess.
  assert.match(buildStreamUrl(video, { track: '0' }), /maxBitrate=840/);
  // A manual tier is the requested output ceiling.
  const hd = buildStreamUrl(video, { track: '0', maxBitrateKbps: 2000, qualityHeight: 720 });
  assert.match(hd, /maxBitrate=2000/);
  assert.match(hd, /quality=720/);
  assert.doesNotMatch(hd, /maxBitrate=840/);
  // The tier travels with the seek offset on a converted request.
  const seeked = buildStreamUrl(video, { track: '0', ss: 42.5, maxBitrateKbps: 900, qualityHeight: 480 });
  assert.match(seeked, /ss=42\.5/);
  assert.match(seeked, /quality=480/);
  // A direct passthrough is a byte range of the original file: no ceiling.
  const direct = buildStreamUrl(video, { track: 'direct', maxBitrateKbps: 2000 });
  assert.doesNotMatch(direct, /maxBitrate/);
  assert.doesNotMatch(direct, /convert=true/);
});

test('a quality switch keeps the tier on the HLS manifest request', () => {
  mockNavigator({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    platform: 'iPhone',
    maxTouchPoints: 5
  });
  mockDocument({
    createElement: () => ({
      canPlayType: (mime) => mime === 'application/vnd.apple.mpegurl' ? 'probably' : ''
    })
  });
  const url = buildStreamUrl({ id: 'hls-1', name: 'Movie.mkv', duration: 3600 }, { track: '0', ss: 61.2, maxBitrateKbps: 2000, qualityHeight: 720 });
  assert.match(url, /\/hls\.m3u8/);
  assert.match(url, /maxBitrate=2000/);
  assert.match(url, /quality=720/);
  assert.match(url, /ss=61\.2/);
});

test('buildVideoThumbnailUrl prefers generated AI artwork and preserves fallback proxy', () => {
  Object.defineProperty(globalThis, 'window', {
    value: {
      location: {
        protocol: 'http:',
        port: '5173',
        hostname: 'localhost',
        origin: 'http://localhost:5173'
      }
    },
    configurable: true,
    writable: true
  });

  const generated = buildVideoThumbnailUrl({
    id: 'drive_id_123',
    name: 'Movie.mkv',
    aiThumbnail: { status: 'ready', url: '/api/drive/thumbnail/drive_id_123?thumbnail=42' }
  });
  assert.equal(generated, 'http://localhost:5000/api/drive/thumbnail/drive_id_123?thumbnail=42');

  const fallback = buildVideoThumbnailUrl({
    id: 'drive_id_123',
    name: 'Movie & Show.mkv',
    thumbnailLink: 'https://drive.example/thumb=s220'
  });
  assert.equal(fallback, 'http://localhost:5000/api/drive/thumbnail/drive_id_123');
  assert.doesNotMatch(fallback, /thumbUrl=/);
  assert.doesNotMatch(fallback, /name=/);

  assert.equal(buildVideoThumbnailUrl(null), '');
});

test('buildStreamUrl embeds duration when known', () => {
  const videoWithMeta = {
    id: 'test-video-123',
    name: 'Sample.mkv',
    videoMediaMetadata: { durationMillis: '120500' }
  };

  const url = buildStreamUrl(videoWithMeta, { track: '0' });
  assert.match(url, /dur=120\.5/);
  assert.match(url, /audioTrack=0/);
  assert.match(url, /convert=true/);
});

test('buildStreamUrl directs to HLS for converted streams on Apple devices', () => {
  mockNavigator({
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
    platform: 'iPhone',
    maxTouchPoints: 5
  });
  mockDocument({
    createElement: () => ({
      canPlayType: (mime) => mime === 'application/vnd.apple.mpegurl' ? 'probably' : ''
    })
  });

  const mkvVideo = {
    id: 'test-mkv-456',
    name: 'Movie.mkv',
    duration: 3600
  };

  const streamUrl = buildStreamUrl(mkvVideo, { track: '0' });
  assert.match(streamUrl, /\/api\/stream\/test-mkv-456\/hls\.m3u8/);
  assert.match(streamUrl, /dur=3600/);
  assert.doesNotMatch(streamUrl, /pid=/, 'HLS must never attach progressive replacement pid');
});

test('resolveInitialStreamPlan produces deterministic URLs and includes pid only for non-warmup progressive conversion', () => {
  mockNavigator({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0.0.0',
    platform: 'Win32',
    maxTouchPoints: 0
  });
  mockDocument({ createElement: () => ({ canPlayType: () => '' }) });

  const mkv = {
    id: '1XChcq7nVGnPrNWkesubuV1fxlXsoPP8w',
    name: 'Episode.mkv',
    videoMediaMetadata: { durationMillis: '1451000' }
  };
  const history = { [mkv.id]: { currentTime: 120 } };

  const planA = resolveInitialStreamPlan(mkv, history, 'vs_player_abc');
  const planB = resolveInitialStreamPlan(mkv, history, 'vs_player_abc');
  assert.equal(planA.url, planB.url);
  assert.equal(planA.initialTrack, '0');
  assert.equal(planA.initialResumeTime, 120);
  assert.match(planA.url, /convert=true/);
  assert.match(planA.url, /ss=120/);
  assert.match(planA.url, /pid=vs_player_abc/);

  const warmupUrl = buildStreamUrl(mkv, { track: '0', isWarmup: true, playerId: 'vs_player_abc' });
  assert.doesNotMatch(warmupUrl, /pid=/);

  const nearEnd = resolveInitialStreamPlan(mkv, { [mkv.id]: { currentTime: 1445 } }, 'vs_player_abc');
  assert.equal(nearEnd.initialResumeTime, 0, 'near-end resume resets to 0 consistently');
  assert.doesNotMatch(nearEnd.url, /ss=/);

  // A saved manual quality starts on the converted path, at that tier.
  const qualityPlan = resolveInitialStreamPlan(mkv, history, 'vs_player_abc', { qualityHeight: 480, qualityKbps: 900 });
  assert.equal(qualityPlan.initialTrack, '0');
  assert.equal(qualityPlan.transcodeNeeded, true);
  assert.equal(qualityPlan.directPossible, false);
  assert.match(qualityPlan.url, /convert=true/);
  assert.match(qualityPlan.url, /quality=480/);
  assert.match(qualityPlan.url, /maxBitrate=900/);
  assert.match(qualityPlan.url, /ss=120/);
});
test('mergeWatchHistories preserves display titles while keeping sticky watched state', () => {
  const merged = mergeWatchHistories(
    { a: { currentTime: 10, duration: 100, progress: 10, watched: false, updatedAt: 1000, title: 'Old title' } },
    {
      a: { currentTime: 40, duration: 100, progress: 90, watched: true, updatedAt: 2000, title: 'New title' },
      b: { currentTime: 5, duration: 50, progress: 10, watched: false, updatedAt: 1500, title: 'Second' }
    }
  );
  assert.equal(merged.a.title, 'New title');
  assert.equal(merged.a.watched, true);
  assert.equal(merged.a.progress, 100);
  assert.equal(merged.a.currentTime, 40);
  assert.equal(merged.b.title, 'Second');
});

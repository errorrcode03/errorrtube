import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAppleMobileDevice,
  isAppleMobileSafari,
  shouldUseHlsForConversion,
  buildStreamUrl,
  canDirectStream,
  needsVideoTranscode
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
});

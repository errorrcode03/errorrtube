import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAndroidUserAgent,
  isInsideNativeApp,
  shouldShowAndroidDownloadPopup
} from './androidDetection.js';

test('isAndroidUserAgent detects Android correctly', () => {
  assert.equal(
    isAndroidUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120.0 Mobile Safari/537.36'),
    true
  );
  assert.equal(
    isAndroidUserAgent('Mozilla/5.0 (Linux; U; Android 13; en-us) SamsungBrowser/21.0'),
    true
  );
  assert.equal(
    isAndroidUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36'),
    false
  );
  assert.equal(
    isAndroidUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15'),
    false
  );
  assert.equal(
    isAndroidUserAgent(''),
    false
  );
});

test('isInsideNativeApp detects ErrorrTube Android app', () => {
  // Not native:
  assert.equal(isInsideNativeApp({}, 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0'), false);

  // Injected JS interface from Kotlin WebView:
  assert.equal(isInsideNativeApp({ ErrorrTubeAndroid: {} }, 'Mozilla/5.0 (Linux; Android 14) Chrome/120.0'), true);
  assert.equal(isInsideNativeApp({ ErrorrTubeFireTVHost: {} }, 'Mozilla/5.0 (Linux; Android 9; AFTMM) Chrome/120.0'), true);

  // App user agent:
  assert.equal(isInsideNativeApp({}, 'Mozilla/5.0 (Linux; Android 14) ErrorrTubeApp/1.0'), true);
});

test('shouldShowAndroidDownloadPopup determines popup visibility', () => {
  // Android web visitor, not in app, not dismissed -> SHOW POPUP
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: true,
      isNative: false,
      dismissedSession: null,
      dismissedPermanent: null
    }),
    true
  );

  // Desktop user -> DO NOT SHOW
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: false,
      isNative: false,
      dismissedSession: null,
      dismissedPermanent: null
    }),
    false
  );

  // Already inside Android native app -> DO NOT SHOW
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: true,
      isNative: true,
      dismissedSession: null,
      dismissedPermanent: null
    }),
    false
  );

  // Dismissed in current session -> DO NOT SHOW
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: true,
      isNative: false,
      dismissedSession: 'true',
      dismissedPermanent: null
    }),
    false
  );

  // Permanently dismissed -> DO NOT SHOW
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: true,
      isNative: false,
      dismissedSession: null,
      dismissedPermanent: 'true'
    }),
    false
  );

  // Fire TV visitor -> DO NOT SHOW mobile Android popup (handled by Fire TV modal)
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: true,
      isNative: false,
      isFireTv: true,
      dismissedSession: null,
      dismissedPermanent: null
    }),
    false
  );

  // Fire TV detected via user-agent fallback -> DO NOT SHOW
  assert.equal(
    shouldShowAndroidDownloadPopup({
      isAndroid: true,
      isNative: false,
      dismissedSession: null,
      dismissedPermanent: null,
      uaString: 'Mozilla/5.0 (Linux; Android 11; AFTR Build/RS8108.1884N; wv) Silk/118.2.14'
    }),
    false
  );
});

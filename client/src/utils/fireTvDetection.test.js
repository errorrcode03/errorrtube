import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isFireTvUserAgent,
  isVegaUserAgent,
  getFireTvDetails,
  isInsideFireTvApp,
  shouldShowFireTvDownloadPopup
} from './fireTvDetection.js';

// Real-world representative User Agent strings
const UA_FIRE_TV_STICK_4K_MAX =
  'Mozilla/5.0 (Linux; Android 11; AFTR Build/RS8108.1884N; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/118.0.5993.80 Mobile Safari/537.36 Silk/118.2.14';

const UA_FIRE_TV_STICK_3RD_GEN =
  'Mozilla/5.0 (Linux; Android 9; AFTSSS) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.128 Safari/537.36 Silk/108.3.16';

const UA_FIRE_TV_STICK_4K =
  'Mozilla/5.0 (Linux; U; Android 7.1.2; en-US; AFTMM Build/NS6264) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/70.0.3538.110 Mobile Safari/537.36';

const UA_FIRE_TV_CUBE =
  'Mozilla/5.0 (Linux; Android 9; AFTO Build/PS7652.3564N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.128 Safari/537.36 Silk/108.3.16';

const UA_AMAZON_WEB_APP_PLATFORM_FIRE_TV =
  'Mozilla/5.0 (Linux; U; Android 9; en-US; AFTMM Build/PS7652.3564N) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/84.0.4147.141 Mobile Safari/537.36 AmazonWebAppPlatform/3.30.3.0_RELEASE';

const UA_KINDLE_FIRE_TABLET =
  'Mozilla/5.0 (Linux; Android 9; KFMAWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/114.2.5 like Chrome/114.0.5735.196 Safari/537.36';

const UA_KINDLE_FIRE_7 =
  'Mozilla/5.0 (Linux; Android 7.1.2; KFAUWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/95.2.2 like Chrome/95.0.4638.74 Safari/537.36';

const UA_ANDROID_TV_SONY =
  'Mozilla/5.0 (Linux; Android 10; BRAVIA 4K VH2 Build/QTG3.200305.006) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.225 Mobile Safari/537.36';

const UA_SHIELD_ANDROID_TV =
  'Mozilla/5.0 (Linux; Android 11; SHIELD Android TV Build/RQ1A.210105.003) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/92.0.4515.159 Safari/537.36';

const UA_CHROMECAST_GOOGLE_TV =
  'Mozilla/5.0 (Linux; Android 12; Chromecast Build/STTE.230915.005) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/116.0.0.0 Safari/537.36';

const UA_PIXEL_PHONE =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120.0 Mobile Safari/537.36';

const UA_SAMSUNG_PHONE =
  'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0.0.0 Mobile Safari/537.36';

const UA_DESKTOP_WINDOWS =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const UA_IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const UA_VEGA_OS_DEVICE =
  'Mozilla/5.0 (X11; Linux x86_64; VegaOS 1.2; AFT) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/118.0.0.0 Safari/537.36';

test('isFireTvUserAgent correctly detects real Fire TV devices', () => {
  assert.equal(isFireTvUserAgent(UA_FIRE_TV_STICK_4K_MAX), true);
  assert.equal(isFireTvUserAgent(UA_FIRE_TV_STICK_3RD_GEN), true);
  assert.equal(isFireTvUserAgent(UA_FIRE_TV_STICK_4K), true);
  assert.equal(isFireTvUserAgent(UA_FIRE_TV_CUBE), true);
  assert.equal(isFireTvUserAgent(UA_AMAZON_WEB_APP_PLATFORM_FIRE_TV), true);
});

test('isFireTvUserAgent does NOT falsely classify Kindle Fire tablets as Fire TV Stick', () => {
  assert.equal(isFireTvUserAgent(UA_KINDLE_FIRE_TABLET), false);
  assert.equal(isFireTvUserAgent(UA_KINDLE_FIRE_7), false);
});

test('isFireTvUserAgent does NOT classify generic Android TV or Google TV as Fire TV Stick', () => {
  assert.equal(isFireTvUserAgent(UA_ANDROID_TV_SONY), false);
  assert.equal(isFireTvUserAgent(UA_SHIELD_ANDROID_TV), false);
  assert.equal(isFireTvUserAgent(UA_CHROMECAST_GOOGLE_TV), false);
});

test('isFireTvUserAgent does NOT classify phones, desktop, or iOS as Fire TV', () => {
  assert.equal(isFireTvUserAgent(UA_PIXEL_PHONE), false);
  assert.equal(isFireTvUserAgent(UA_SAMSUNG_PHONE), false);
  assert.equal(isFireTvUserAgent(UA_DESKTOP_WINDOWS), false);
  assert.equal(isFireTvUserAgent(UA_IPHONE), false);
  assert.equal(isFireTvUserAgent(''), false);
});

test('isVegaUserAgent correctly identifies Vega OS', () => {
  assert.equal(isVegaUserAgent(UA_VEGA_OS_DEVICE), true);
  assert.equal(isVegaUserAgent('Mozilla/5.0 (Linux; Vega; SmartDisplay) AppleWebKit/537.36'), true);
  assert.equal(isVegaUserAgent(UA_FIRE_TV_STICK_4K), false);
  assert.equal(isVegaUserAgent(UA_PIXEL_PHONE), false);
});

test('isFireTvUserAgent rejects Vega OS from Android APK support', () => {
  assert.equal(isFireTvUserAgent(UA_VEGA_OS_DEVICE), false);
});

test('getFireTvDetails extracts model codes and human friendly names', () => {
  const maxDetails = getFireTvDetails(UA_FIRE_TV_STICK_4K_MAX);
  assert.equal(maxDetails.isFireTv, true);
  assert.equal(maxDetails.modelCode, 'AFTR');
  assert.ok(maxDetails.modelName.includes('Fire TV'));

  const stick3Details = getFireTvDetails(UA_FIRE_TV_STICK_3RD_GEN);
  assert.equal(stick3Details.isFireTv, true);
  assert.equal(stick3Details.modelCode, 'AFTSSS');
  assert.equal(stick3Details.modelName, 'Fire TV Stick (3rd Gen)');

  const vegaDetails = getFireTvDetails(UA_VEGA_OS_DEVICE);
  assert.equal(vegaDetails.isFireTv, false);
  assert.equal(vegaDetails.isVega, true);
});

test('isInsideFireTvApp detects injected interface and user agent', () => {
  assert.equal(isInsideFireTvApp({}, UA_PIXEL_PHONE), false);
  assert.equal(isInsideFireTvApp({ ErrorrTubeFireTV: {} }, UA_FIRE_TV_STICK_4K), true);
  assert.equal(isInsideFireTvApp({ ErrorrTubeFireTVHost: { startGoogleSignIn() {} } }, UA_FIRE_TV_STICK_4K), true);
  assert.equal(isInsideFireTvApp({}, 'Mozilla/5.0 ErrorrTubeFireTV/1.0'), true);
});

test('shouldShowFireTvDownloadPopup visibility logic', () => {
  // Fire TV web visitor -> SHOW POPUP
  assert.equal(
    shouldShowFireTvDownloadPopup({
      isFireTv: true,
      isVega: false,
      isNative: false,
      dismissedSession: null
    }),
    true
  );

  // Vega OS visitor -> SHOW POPUP (for compatibility guidance)
  assert.equal(
    shouldShowFireTvDownloadPopup({
      isFireTv: false,
      isVega: true,
      isNative: false,
      dismissedSession: null
    }),
    true
  );

  // Inside native TV app -> DO NOT SHOW
  assert.equal(
    shouldShowFireTvDownloadPopup({
      isFireTv: true,
      isVega: false,
      isNative: true,
      dismissedSession: null
    }),
    false
  );

  // Dismissed in current session -> DO NOT SHOW
  assert.equal(
    shouldShowFireTvDownloadPopup({
      isFireTv: true,
      isVega: false,
      isNative: false,
      dismissedSession: 'true'
    }),
    false
  );
});

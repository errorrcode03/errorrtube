import { isTvUserAgent } from './tvDetection.js';

/**
 * Utility functions to detect Android device and native app WebView environment.
 */

export function isAndroidUserAgent(uaString) {
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || navigator.vendor || window.opera || '') : '');
  return /Android/i.test(ua);
}

export function isInsideNativeApp(win, uaString) {
  const targetWindow = win !== undefined ? win : (typeof window !== 'undefined' ? window : null);
  if (targetWindow && targetWindow.ErrorrTubeAndroid) {
    return true;
  }
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');
  return /ErrorrTubeApp/i.test(ua);
}

export function shouldShowAndroidDownloadPopup({ isAndroid, isNative, isTv, dismissedSession, dismissedPermanent, uaString }) {
  // TV browsers keep their 10-foot website; the phone APK prompt is not for them.
  if (isTv === true) return false;
  if (isTv === undefined && isTvUserAgent(uaString)) return false;

  if (!isAndroid) return false;
  if (isNative) return false;
  if (dismissedSession) return false;
  if (dismissedPermanent) return false;
  return true;
}

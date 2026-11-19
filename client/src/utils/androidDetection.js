import { isFireTvUserAgent } from './fireTvDetection.js';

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
  if (targetWindow && (targetWindow.ErrorrTubeAndroid || targetWindow.ErrorrTubeFireTV || targetWindow.ErrorrTubeFireTVHost)) {
    return true;
  }
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');
  return /ErrorrTubeApp|ErrorrTubeFireTV/i.test(ua);
}

export function shouldShowAndroidDownloadPopup({ isAndroid, isNative, isFireTv, dismissedSession, dismissedPermanent, uaString }) {
  // If explicitly flagged as Fire TV or user-agent is Fire TV, do NOT show generic mobile Android popup
  if (isFireTv === true) return false;
  if (isFireTv === undefined && isFireTvUserAgent(uaString)) return false;

  if (!isAndroid) return false;
  if (isNative) return false;
  if (dismissedSession) return false;
  if (dismissedPermanent) return false;
  return true;
}

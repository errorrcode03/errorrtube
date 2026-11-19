/**
 * Fire TV and Vega OS browser detection utilities.
 * Follows Amazon's official platform identification guidelines:
 * - Fire TV devices use model identifiers beginning with 'AFT' (Amazon Fire TV).
 * - Amazon WebAppPlatform runtime string 'AmazonWebAppPlatform' appears on Fire TV web apps.
 * - Silk browser on Fire TV includes the AFT model identifier.
 * - Kindle Fire tablets use model identifiers starting with 'KF', NOT 'AFT'.
 * - Amazon's Linux-based Vega OS identifies with 'VegaOS' or 'Vega' and does NOT support Android APKs.
 */

// Known Amazon Fire TV model code map
const FIRE_TV_MODELS = {
  AFTT: 'Fire TV Stick (2nd Gen)',
  AFTSSS: 'Fire TV Stick (3rd Gen)',
  AFTSS: 'Fire TV Stick Lite',
  AFTMM: 'Fire TV Stick 4K (1st Gen)',
  AFTKRT: 'Fire TV Stick 4K (2nd Gen)',
  AFTKA: 'Fire TV Stick 4K Max (1st Gen)',
  AFTR: 'Fire TV Stick 4K Max (2nd Gen) / Cube (2nd Gen)',
  AFTO: 'Fire TV Cube (3rd Gen)',
  AFTA: 'Fire TV Cube (1st Gen)',
  AFTN: 'Fire TV (3rd Gen Pendant)',
  AFTB: 'Fire TV (2nd Gen Box)',
  AFTS: 'Fire TV (1st Gen Box)',
  AFTKM: 'Fire TV Smart TV (Insignia / Toshiba)',
  AFTEU: 'Fire TV Smart TV Edition'
};

/**
 * Returns true if the user agent indicates Amazon's non-Android Vega OS.
 */
export function isVegaUserAgent(uaString) {
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');
  return /\b(VegaOS|Vega)\b/i.test(ua);
}

/**
 * Returns true if the user agent indicates an Amazon Fire TV device running Android-based Fire OS.
 */
export function isFireTvUserAgent(uaString) {
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');

  if (!ua) return false;

  // Vega OS is NOT Fire OS / Android APK compatible
  if (isVegaUserAgent(ua)) return false;

  // Exclude Kindle Fire tablets (model prefix KF...) unless an explicit AFT token is present
  const isKindleTablet = /\bKF[A-Z0-9]{2,6}\b/i.test(ua) && !/\bAFT[A-Z0-9]{1,6}\b/i.test(ua);
  if (isKindleTablet) return false;

  // Amazon's official Fire TV signals:
  // 1. Device model beginning with 'AFT' (e.g. AFTMM, AFTSSS, AFTKA, AFTR, AFTO, AFTSS, AFTT)
  const hasAftModel = /\bAFT[A-Z0-9]{1,6}\b/i.test(ua);

  // 2. AmazonWebAppPlatform runtime
  const hasAmazonWebAppPlatform = /AmazonWebAppPlatform/i.test(ua);

  // 3. Explicit FireTV token (e.g. "FireTV/1.0" or "Fire TV")
  const hasFireTvToken = /\bFire\s?TV\b/i.test(ua);

  // Must match either AFT model or AmazonWebAppPlatform or explicit Fire TV token
  return hasAftModel || (hasAmazonWebAppPlatform && !isKindleTablet) || hasFireTvToken;
}

/**
 * Inspects the user agent and returns extracted Fire TV hardware details.
 */
export function getFireTvDetails(uaString) {
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');

  const isVega = isVegaUserAgent(ua);
  const isFireTv = isFireTvUserAgent(ua);

  let modelCode = null;
  const match = ua.match(/\b(AFT[A-Z0-9]{1,6})\b/i);
  if (match) {
    modelCode = match[1].toUpperCase();
  }

  const modelName = modelCode && FIRE_TV_MODELS[modelCode]
    ? FIRE_TV_MODELS[modelCode]
    : (isFireTv ? 'Amazon Fire TV Device' : (isVega ? 'Amazon Vega OS Device' : null));

  return {
    isFireTv,
    isVega,
    modelCode,
    modelName
  };
}

/**
 * Checks if running inside the dedicated Fire TV native WebView application.
 */
export function isInsideFireTvApp(win, uaString) {
  const targetWindow = win !== undefined ? win : (typeof window !== 'undefined' ? window : null);
  if (targetWindow && (targetWindow.ErrorrTubeFireTVHost || targetWindow.ErrorrTubeFireTV || targetWindow.ErrorrTubeAndroid)) {
    return true;
  }
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');
  return /ErrorrTubeFireTV|ErrorrTubeApp/i.test(ua);
}

/**
 * Determines whether the dedicated Fire TV download modal should appear.
 */
export function shouldShowFireTvDownloadPopup({ isFireTv, isVega, isNative, dismissedSession }) {
  if (isNative) return false;
  if (dismissedSession) return false;
  // Show popup if it's a Fire TV (for APK download) or Vega OS (for compatibility guidance)
  return Boolean(isFireTv || isVega);
}

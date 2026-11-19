/**
 * Native sign-in bridges exposed by the dedicated errorrTube Android apps.
 *
 * On Fire TV the WebView host exposes `ErrorrTubeFireTVHost.startGoogleSignIn`.
 * It must be called before the ordinary web OAuth flow: that flow would sign in
 * the external browser, not the Fire TV app's WebView cookie store.
 */

function getWindow(targetWindow) {
  if (targetWindow !== undefined) return targetWindow;
  return typeof window !== 'undefined' ? window : null;
}

function invokeBridge(bridge, inviteCode) {
  if (!bridge || typeof bridge.startGoogleSignIn !== 'function') return false;
  try {
    bridge.startGoogleSignIn(String(inviteCode || ''));
  } catch {
    // The bridge exists, so never fall through to web OAuth for this platform.
    // A failed native launch is still safer than authenticating the browser.
  }
  return true;
}

/**
 * Returns 'firetv' | 'android' | null. A non-null result means the caller must
 * return immediately and must not start ordinary web OAuth.
 */
export function startNativeSignIn(inviteCode = '', targetWindow) {
  const win = getWindow(targetWindow);
  if (!win) return null;

  if (invokeBridge(win.ErrorrTubeFireTVHost, inviteCode)) {
    return 'firetv';
  }
  if (invokeBridge(win.ErrorrTubeAndroid, inviteCode)) {
    return 'android';
  }
  return null;
}

export function hasFireTvSignInBridge(targetWindow) {
  const win = getWindow(targetWindow);
  return Boolean(win && win.ErrorrTubeFireTVHost && typeof win.ErrorrTubeFireTVHost.startGoogleSignIn === 'function');
}

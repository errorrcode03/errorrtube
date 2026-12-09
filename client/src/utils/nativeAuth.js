/**
 * Native sign-in bridge exposed by the errorrTube Android app.
 *
 * The Android WebView host exposes `ErrorrTubeAndroid.startGoogleSignIn`.
 * It must be called before the ordinary web OAuth flow: that flow would sign in
 * the external browser, not the Android app's WebView cookie store.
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
 * Returns 'android' | null. A non-null result means the caller must return
 * immediately and must not start ordinary web OAuth.
 */
export function startNativeSignIn(inviteCode = '', targetWindow) {
  const win = getWindow(targetWindow);
  if (!win) return null;
  return invokeBridge(win.ErrorrTubeAndroid, inviteCode) ? 'android' : null;
}

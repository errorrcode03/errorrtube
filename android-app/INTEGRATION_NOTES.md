# Integration notes

## Current architecture

- The Android app is a WebView shell around the real errorrTube website and API.
- In multi-user mode, users sign in **directly with Google** from the app. There is no
  browser pairing, QR pairing, or host device requirement for normal access.
- Google OAuth opens in the system browser / Custom Tabs (`CustomTabsIntent`, with
  `ACTION_VIEW` fallback). Google's consent page is never embedded in the WebView.
- The server callback redirects to
  `errorrtube://auth/callback?handoff=<code>&app_nonce=<nonce>`.
- `MainActivity` validates the nonce it generated, exchanges the 60-second single-use
  handoff at `POST /api/auth/handoff/exchange`, and writes the returned HttpOnly
  `errorrtube_session` cookie into `CookieManager`. The WebView reloads signed in.
- The app never places Google tokens, passwords, reusable session tokens, or admin
  secrets in deep links, logs, clipboard contents, or `SharedPreferences`.
  `ServerPreferences` stores only the last server origin.

## Server endpoints used

- `GET /api/health` — reachability/identity check before loading the site.
- `GET /api/auth/google?client=android&app_nonce=<nonce>[&invite=<code>]` — OAuth start.
- `GET /api/auth/google/callback` — server-side code exchange and handoff creation.
- `POST /api/auth/handoff/exchange` — nonce-bound, single-use session establishment.
- `POST /api/auth/logout` — revokes only this app's session.
- `GET /api/session` — signed-in account/library state, used to show the account.

## Compatibility

- Legacy `#pair=` links and the `errorrtube_device` cookie are still understood by the
  URL parser and website for old single-user deployments.
- In multi-user mode the server rejects `/api/pair/claim` and all media routes require a
  validated account session, so pairing cannot bypass authentication.
- Old pairing-related menu text has been replaced by direct sign-in, sign-out, and
  account-switching actions. QR scanning now captures an invitation link/code.

## App-side constraints

- `http://` is accepted only for private/link-local/CGNAT/Tailscale/LAN host names.
  Public remote servers must use HTTPS.
- The app trusts system certificate authorities only; SSL errors are cancelled.
- Public cleartext subresources are blocked in `shouldInterceptRequest`.
- Release signing keys are not committed. See `android-app/README.md` for
  `keystore.properties` setup.
- The legacy `camera` permission is used only to scan invitation QR codes.

## Verification

- `./gradlew testDebugUnitTest` passes, including `AndroidAuthTest` and invitation URL
  parsing tests.
- `./gradlew assembleDebug` and `./gradlew lintDebug` succeed with JDK 18.
- No device/emulator was attached in this environment, so on-device OAuth, playback and
  seeking, fullscreen/orientation, and sign-out were not exercised here.

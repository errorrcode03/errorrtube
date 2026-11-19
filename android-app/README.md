# errorrTube Android client

A Kotlin/WebView client for the errorrTube server. The app loads the real production
website and API from the owner-configured origin; it does not host, copy, or reimplement
the video library or player.

## Direct Google sign-in (no pairing required)

In multi-user mode any user signs in directly with their Google account:

1. Enter the server address (defaults to `https://errorrtube.in` or a LAN URL like `http://192.168.1.20:5000`).
2. Tap **Sign in with Google**. In open registration (`REQUIRE_INVITE=false`), no invite code, host device, QR code, or pairing step is required. (If the server is configured with `REQUIRE_INVITE=true`, an optional invitation code field is supported for invite-only deployments).
3. The app opens the server's OAuth entry point in the system browser / Custom Tabs. Google's login page is never embedded in the WebView.
4. Google returns to the server, which redirects to:
   `errorrtube://auth/callback?handoff=<one-time-code>&app_nonce=<nonce>`
5. The app verifies the nonce it generated, exchanges the code at
   `POST /api/auth/handoff/exchange`, and stores the returned HttpOnly session cookie in
   its private `CookieManager`. The WebView then reloads signed in.

The handoff is short-lived (60 seconds), single-use, and bound to the initiating login.
Google tokens, passwords, reusable session tokens, and admin secrets are never written
to deep links, logs, clipboard contents, or app preferences.

The legacy QR/browser-pairing flow is retained only for old single-user deployments. In
multi-user mode the server rejects pairing claims and requires a Google session, so
pairing cannot bypass authentication.

## Build

Prerequisites:

- Android Studio or a command-line Android SDK with Platform 35 / Build-Tools 35.
- JDK 17, 18, or another version supported by Gradle 8.9. The verified build used JDK 18;
  JDK 26 is not supported by this Gradle/AGP combination.
- A phone running Android 8.0 (API 26) or newer.

```bash
cd android-app
./gradlew testDebugUnitTest
./gradlew assembleDebug
./gradlew lintDebug
```

Debug APK: `app/build/outputs/apk/debug/app-debug.apk`.

On Windows, use `gradlew.bat` and point `JAVA_HOME` at a supported JDK.

## Release signing

Release signing keys are not committed. Create `android-app/keystore.properties` locally:

```properties
storeFile=/absolute/path/to/errorrtube-release.jks
storePassword=your-store-password
keyAlias=errorrtube
keyPassword=your-key-password
```

Relative `storeFile` values are resolved from the `android-app/` directory. Without this
file, `assembleRelease` produces an unsigned artifact. Keep the keystore, passwords, and
`keystore.properties` out of git, CI logs, and public download folders.

```bash
cd android-app
./gradlew assembleRelease
```

Output: `app/build/outputs/apk/release/app-release.apk`. The server refuses debug-signed
and unsigned APKs, so publish only this signed release artifact. Preserve the same signing
key: an APK signed by a different certificate cannot update an existing installation.

## Server address rules

- Production public sites must use HTTPS. `http://` is accepted only for private LAN,
  link-local, CGNAT/Tailscale, and common local host names.
- `localhost` and `127.0.0.1` mean the phone, not the PC, and are rejected.
- The Android emulator can reach the host PC at `http://10.0.2.2:5000`.
- The app checks `/api/health` before loading a target and never consumes a pairing or
  invitation code during the health check.

## What the app preserves

- The existing website player, HTTP Range seeking, subtitles, audio-track selection,
  fullscreen behavior, and server-side authentication.
- The session cookie is HttpOnly in the WebView cookie store and survives normal app
  restarts until expiry or revocation.
- System certificate authorities only; SSL errors are cancelled, never bypassed.
- Public cleartext HTTP subresources are blocked.
- Back button exits fullscreen first, then navigates website history.
- Screen-on follows actual `<video>` playback.
- Camera permission is requested only when scanning an invitation QR code.

## Sign-out and account switching

The menu and Account screen support:

- **Sign in with Google** — starts a fresh OAuth login.
- **Sign out** — calls the server logout endpoint, revokes only this app's session, and
  clears the local session cookie.
- **Switch Google account** — signs out this app, then starts a new Google login so the
  account chooser can be used.
- **Reconnect** — reloads the signed-in website; if the session was revoked, the website
  shows its sign-in screen and the menu can start a new login.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Connection refused` / `timed out` | Is the server running? Is the port correct? Is the phone on the same Wi-Fi/Tailscale network? |
| `Not an errorrTube server` | Use the server root URL and port; the app checks `/api/health`. |
| `localhost means this phone` | Use the PC's LAN IP or the public HTTPS URL. |
| Invitation rejected | Ask the owner for a new invitation. Codes can be expired, used, revoked, or restricted to another email. |
| Google sign-in says access blocked | Add the tester's Google account under **Test users** in Google Cloud Console while the OAuth consent screen is in Testing. |
| Sign-in returns to the app but shows an error | The handoff may have expired, been replayed, or the app nonce did not match. Start sign-in again from the app. |
| Session expired / revoked | Use **Sign in with Google** again. Other devices are not affected unless separately revoked. |
| Update install fails with a signature mismatch | An older debug-signed build is installed. Uninstall it once, then install the signed release APK; future releases must use the same signing key. |
| Video does not play | Confirm the owner's shared library source is connected and the server log shows a healthy Drive credential. |
| Untrusted HTTPS certificate | Use a trusted certificate or a private LAN address over HTTP. The app will not bypass certificate errors. |

## Verification performed

- `./gradlew testDebugUnitTest` — passes, including Android auth URL/callback,
  invite parsing, nonce validation, and the existing URL/health tests.
- `./gradlew assembleDebug` and `assembleRelease` — succeed; with a configured
  keystore the release APK is signed and not debuggable.
- `./gradlew lintDebug` — completes without errors.
- No Android device/emulator was attached in this environment, so on-device Google
  sign-in, playback/seeking, fullscreen/orientation, and sign-out were not exercised
  here. Those flows use the system browser, the server's OAuth callback, native
  `CookieManager`, and the existing website player.

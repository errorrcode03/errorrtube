# errorrTube Android client

This is a separate Kotlin/WebView client for an existing errorrTube server. It is a
shell around the real website: the server still owns the video library, Google Drive
session, pairing links, device cookies, and streaming. The app does not host or copy
the library and does not reimplement the website's API or player.

The app loads the normal errorrTube page and supports both current server account
modes:

- **Single-user pairing** — the legacy one-time `#pair=` link and
  `errorrtube_device` HttpOnly cookie.
- **Multi-user Google sign-in** — independent Google accounts per installation,
  external-browser OAuth, a single-use `errorrtube://auth/callback` handoff, and the
  `errorrtube_session` HttpOnly cookie.

The app never embeds Google credentials, API keys, admin tokens, invite secrets,
handoff codes, or session cookies.

## Account modes

| Server mode | How a phone gets access | Session cookie |
| --- | --- | --- |
| `ACCOUNT_MODE=single` | Host creates a one-time LAN/remote pairing link; the app scans or pastes it. | `errorrtube_device` |
| `ACCOUNT_MODE=multi` (default) | Each installation signs in with its own Gmail account, or uses an owner-created invite link. | `errorrtube_session` |

Both modes load the same React website in the WebView. The app does not create a
second native library or player, and it does not bypass pairing, invite checks, or
Google account validation.

## Prerequisites

- Android Studio (Ladybug or newer recommended) **or** a command-line Android SDK.
- JDK 17+ (the verified build used JDK 18).
- Android SDK Platform 35 and Build-Tools 35.0.0.
- A phone running Android 8.0 (API 26) or newer.
- A running errorrTube server. The Android project is independent of the Node.js and
  React projects; use the normal `npm start`/`start.bat` workflow to run the server.

## Build

Open the **`android-app/` folder itself** in Android Studio (not the repository
root), let Gradle sync, then build/run the `app` configuration.

Command line:

```bash
cd android-app
./gradlew assembleDebug
```

On Windows:

```bat
cd android-app
gradlew.bat assembleDebug
```

The debug APK is written to:

```
android-app/app/build/outputs/apk/debug/app-debug.apk
```

The verified toolchain for this project was Gradle 8.9, Android Gradle Plugin 8.7.3,
Kotlin 2.0.21, compileSdk 35, targetSdk 34, and minSdk 26. `local.properties` is not
committed; Android Studio or `ANDROID_HOME` supplies the SDK path.

## Install on a phone

1. Enable **Install unknown apps** for the file manager or browser you use to open the
   APK.
2. Copy `app-debug.apk` to the phone and open it, or install over USB:
   ```bash
   adb install -r android-app/app/build/outputs/apk/debug/app-debug.apk
   ```
3. The debug APK is signed with the standard Android debug key. If an older build
   with a different signature is installed, uninstall it first.

## LAN setup (same Wi-Fi)

1. Start errorrTube on the PC. The server prints a line such as:
   ```
   LAN / Wi-Fi Access:     http://192.168.1.20:5000
   ```
2. Keep the phone on the same Wi-Fi network as the PC.
3. In the app, enter that URL **including the port**, for example
   `http://192.168.1.20:5000`.
4. If the connection is refused, allow Node.js/errorrTube through the Windows firewall
   on a **Private** network profile, and confirm the PC's LAN address has not changed.

`localhost` on the phone means **the phone**, not the PC. The app rejects
`localhost`/`127.0.0.1` with an explanation; use the PC's LAN address. The Android
emulator can reach the host PC at `http://10.0.2.2:5000`.

The app permits cleartext HTTP only for private LAN, link-local, CGNAT/Tailscale, and
common local host names. Public remote servers must use HTTPS.

## Remote access

Use one of the server's existing remote options:

- **Cloudflare Tunnel (HTTPS):** start the tunnel and use the current HTTPS URL shown
  in **Stream on Mobile**. Quick Tunnel hostnames are random and change when the
  tunnel restarts, so update the app's server URL and create a fresh pairing link
  when that happens. A named tunnel on your own domain is stable.
- **Tailscale:** use the PC's `100.x.y.z` Tailscale address, or its MagicDNS name.
  The app allows HTTP for `100.64.0.0/10` and `*.ts.net`; traffic stays inside the
  Tailscale WireGuard tunnel. Do not expose a public HTTP server.

The device cookie belongs to the **hostname** that claimed it. A phone paired on
`http://192.168.1.20:5000` and a phone paired on
`https://current-tunnel.trycloudflare.com` are different device sessions. Use the
same address for pairing and playback, and create a separate link for each phone.

If **Cloudflare Access** is in front of the server, complete its sign-in inside the
app. The app does not bypass Access or disable certificate checks. If your Access
identity provider insists on opening a separate browser window, use an email
one-time PIN or another Access method that stays in the WebView; a browser tab has a
different cookie jar and cannot pair the app.

## Multi-user Google sign-in

Multi-user mode is controlled by the server, not the app. On the host PC:

1. Set `ACCOUNT_MODE=multi` (the repository default) and keep
   `REQUIRE_INVITE=true` for invite-only registration.
2. Configure `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and a registered redirect
   URI such as `https://your-host/api/auth/google/callback`.
3. Start the server and sign in on the host to create the `owner` account.
4. Create an invite in **Settings → Admin & Invites** when another Gmail account needs
   to register. The owner can also disable accounts, revoke sessions, and revoke
   invites from the same screen.

On Android:

1. Enter the server address or paste an invite link
   (`https://your-host/?invite=inv_...`) into the app.
2. Open the website and tap **Sign in with Google**.
3. The app opens `/api/auth/google` in your system browser and adds
   `client=android`. If the page URL contains `invite`, that query parameter is
   preserved exactly and forwarded to the server.
4. Google returns to the server callback. The server validates the OAuth state,
   consumes the invite according to its normal rules, creates the account/device
   session, and redirects to:

   ```
   errorrtube://auth/callback?handoff=<short-lived-single-use-code>
   ```

5. The app consumes the handoff once with
   `POST /api/auth/handoff/exchange`. The server returns the
   `errorrtube_session` HttpOnly cookie. The app stores it in the WebView's
   `CookieManager`, flushes it, and loads `/?auth=success` so the website clears
   any stored invite code and syncs the new session.

The handoff is valid for 60 seconds and can be used only once. No Google access
token, refresh token, invite secret, handoff code, or session token is written to
app preferences, JavaScript, logs, or a URL beyond that short-lived OAuth return.

### Sign-in recovery

| Situation | What the app shows |
| --- | --- |
| Google consent cancelled | "Sign-in was cancelled" with **Try signing in again** |
| Invite missing / expired / used | The server's invite message, returned through the app deep link |
| Disabled account | "This account is disabled or unavailable" |
| Handoff expired or replayed | "This sign-in link expired or was already used" |
| Lost connectivity | A retryable network error |
| Server 5xx / restarting | A retryable HTTP error |
| Wrong or missing server | A setup prompt; the app never guesses a server |

Each installation keeps its own session. Signing out on one phone does not sign out
the host, another phone, or a browser. Use **Settings → Devices** to review and
revoke sessions; revoking the current device signs only that device out. Signing out
also clears the account's library view, watch history, favorites, and cached user
display so the next account cannot inherit the previous account's UI state.

## Single-user pairing

1. On the host PC, open **Stream on Mobile**.
2. Create a **LAN** or **Remote** link. The link is one-time, is for one browser/phone,
   and stays valid only until the server process restarts if it is not claimed.
3. In the app:
   - on first launch, or after **Change server**, tap **Scan pairing QR code**; or
   - copy the link on the host and paste it into the app's address field, then tap
     **Connect**.
4. The app validates the origin and loads the link. The existing React pairing code
   claims the one-time code and the server sets its normal HttpOnly device cookie.
   The app does not implement or weaken that claim.
5. The paired device session lasts seven days, separately from the one-time link.
   Each phone needs its own link. Do not share a pairing link.

After pairing, the app remembers only the **server origin**. The one-time token is
removed from the visible field and is never written to app preferences or logs.

## Security behavior

- `errorrtube_device` and `errorrtube_session` stay in the WebView's HttpOnly
  cookie store. The app never reads a session token into JavaScript, stores it in
  preferences, or logs it.
- Cookies are flushed on pause/stop so pairing and sign-in survive normal app
  restarts.
- Google OAuth runs in the system browser, not the WebView. The app handles only the
  short-lived `errorrtube://auth/callback` handoff and exchanges it once.
- Invite codes are forwarded to the server's OAuth entry and are not written to
  Android preferences. The server remains the authority for invite validity,
  single-use consumption, and account status.
- `android:allowBackup="false"` and explicit data-extraction exclusions keep the
  WebView profile and saved origin out of cloud backup and device transfer.
- The app trusts system certificate authorities only; SSL errors are cancelled, not
  bypassed. Public remote access must be HTTPS.
- Public cleartext HTTP subresources are blocked. User-clicked external links open in
  the browser; server-side sign-in/SSO redirects stay in the WebView.
- The WebView denies camera, microphone, and geolocation permission requests. The
  camera permission is requested only when you choose **Scan pairing QR code**.
- No Google tokens, OAuth client secrets, API keys, admin token, invite secret, or
  device/session secret is present in the Android project or its preferences. The app
  does not create invites or pairing links; the host remains in control and can
  revoke devices from **Stream on Mobile** or **Settings → Devices**.
- The debug APK is debuggable by design. Use a release build with your own signing key
  if you distribute a production APK.
- Debug builds only: `app/src/debug/res/xml/network_security_config.xml` trusts
  user-installed CAs so the isolated test server's self-signed certificate can be used
  in local integration tests. Release builds keep the strict main config (system trust
  anchors only, no certificate-error bypass).

## Video and app behavior

The app does not reimplement the player. The WebView loads the existing website, so
HTTP Range seeking, cookies on every stream request, subtitles, audio-track switching,
fullscreen playback, and the site's controls continue to work. The app:

- keeps the screen awake while a `<video>` element is actually playing, then lets it
  sleep again;
- keeps fullscreen playback and orientation changes alive, hiding the app bar and
  system bars during fullscreen;
- handles the Android back button by exiting fullscreen first, then navigating back
  through the website's history, then returning to the server screen or exiting;
- pauses/resumes the WebView with the activity and preserves the saved server URL and
  the HttpOnly pairing/session cookie;
- opens Google OAuth in the system browser and returns through the single-use Android
  handoff, then loads the website in the signed-in state;
- provides **Reconnect**, **Change server**, **Scan pairing QR code**,
  **Pairing & sign-in help**, **Open in browser**, and **About** from the app bar menu;
- can open a saved server again after the server restarts (the paired/session cookie
  remains until its seven-day expiry or a host revocation);
- shows clear, retryable recovery for cancelled OAuth, expired handoffs, invite
  rejection, disabled accounts, network loss, and server errors.

## Branding

The launcher, adaptive, monochrome, round, and splash assets are derived from the
repository's existing branding:

- `client/public/icon-512.png` (badge artwork),
- `client/public/favicon.svg` (monogram paths and colors),
- `client/src/assets/logo.png` (transparent wordmark for the setup screen).

The original files are not modified. The app name is **errorrTube**.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `Connection refused` | Is the server running? Is the port included (`:5000`)? Is the Windows firewall allowing Node.js on a Private network? Is the LAN IP still current? |
| `Server name not found` | Use the numeric LAN IP instead of a `.local` mDNS name; check the Tailscale address. |
| `Connection timed out` | Phone and PC on the same Wi-Fi/Tailscale network? Guest Wi-Fi may isolate clients. Is the current tunnel URL still live? |
| `Not an errorrTube server` | Use the server's root address and port, not a subfolder or another service. The app checks `/api/health`. |
| `localhost means this phone` | Use the PC's LAN address, for example `http://192.168.1.20:5000`, or the current HTTPS tunnel URL. |
| `This browser is not paired` | Create a fresh link on the host. The link is one-time, expires when the server restarts, and must be claimed in this app at the same address you use for playback. |
| `Pairing link already used/expired` | Request a new link. Do not open the link in a browser first; that consumes it in the browser's cookie jar. |
| `Sign-in was cancelled` | Tap **Try signing in again**, or open the website and tap **Sign in with Google** again. |
| `Invite code expired/used` | Ask the owner for a new invite link. Each single-use invite can register only one new account. |
| `This account is disabled` | Ask the server owner to re-enable the account in **Settings → Admin & Invites**. |
| Google sign-in returns to the browser instead of the app | The `errorrtube://auth/callback` link was not opened by this app. Make sure the latest APK is installed and that you started sign-in from inside the app. |
| `The server does not support Android sign-in` | Update the server. The `/api/auth/handoff/exchange` endpoint must exist. |
| Signed in to the previous account after sign-out | Tap **Reconnect** or reload the page. The app clears account-scoped history/favorites on sign-out; the next sign-in loads that account's own library. |
| `Untrusted HTTPS certificate` | Use a trusted certificate (Caddy/Cloudflare/named tunnel) or a private LAN address over HTTP. The app will not bypass certificate errors. |
| Cloudflare Access login loops | Complete the login in the app. If your IdP opens an external browser, use an email one-time PIN or a provider flow that stays in the WebView. |
| Video does not play | Confirm the host PC is signed into Google Drive and the server log shows a healthy stream. Check the server's FFmpeg/codec warnings. |
| Screen sleeps during playback | The screen-on flag follows the website's actual `<video>` play/pause state. Pause/seek state and a backgrounded app allow sleep. |
| `HTTP is only allowed for private...` | Use HTTPS for a public server. LAN, link-local, Tailscale CGNAT, `*.ts.net`, and local suffix host names can use HTTP. |
| Quick Tunnel URL stopped working | Start the tunnel again, use its new HTTPS hostname, update the server, and pair again if the hostname changed. |
| APK will not install | Allow unknown apps for the installer. If an older build has a different signing key, uninstall it first. |

## Testing

An isolated test harness lives inside this folder and never touches the real server,
Google Drive session, pairing links, or media library:

- `test-server/` — a fake errorrTube-style site and server (fake session, fake pairing,
  fake HTTP Range streaming, generated test videos, English/Spanish subtitles), plus a
  small Chrome DevTools Protocol helper (`cdp-eval.js`) used to inspect the WebView.
- `test-artifacts/` — screenshots, logs, and the emulator log from the test run.

Run it with:

```bash
cd android-app
node test-server/server.js
```

It listens on `5055` (HTTP), `5443` (HTTPS, self-signed test CA), and `5056`
(localhost-only control API). The emulator reaches it at `10.0.2.2`.

## Verification

### Build, lint, and unit tests (last run)

- `./gradlew assembleDebug` — **BUILD SUCCESSFUL**.
- `./gradlew testDebugUnitTest` — **36 tests, 0 failures, 0 errors**
  (`ServerTargetParserTest`: 28, `AndroidAuthTest`: 8).
- `./gradlew lintDebug` — **0 errors, 22 warnings** (all documented intentional items:
  targetSdk 34 compatibility mode, LAN cleartext, newer dependency notices, legacy
  icon-shape advice).
- `npm --prefix client test` — **11 tests, 0 failures** (pairing state and invite/OAuth
  URL handling).
- `npm --prefix client run build` — **BUILD SUCCESSFUL**.
- `node server/test/account_manager_test.js` — **PASS**.
- `node server/test/multi_account_e2e_test.js` — **all 10 multi-account suites passed**,
  including invite-only registration, Android cancellation deep links, handoff replay
  rejection, device-session field/revocation checks, and single-user compatibility.
- Debug APK: `app/build/outputs/apk/debug/app-debug.apk` (about 4.4 MB, debug-signed).

### Multi-user update checks

| Area | Result |
| --- | --- |
| Invite query reaches `/api/auth/google` | Verified by client URL tests and server E2E invite registration |
| Android adds/replaces `client=android` without dropping `invite` | Verified by `AndroidAuthTest` |
| Invite link entered/pasted in app keeps the query | Verified by `ServerTargetParserTest` |
| OAuth cancellation returns `errorrtube://auth/callback?error=...` | Verified by server E2E |
| Handoff exchange is single-use | Verified by server E2E replay rejection |
| Device list labels/IDs and session-id revocation | Verified by server E2E |
| Sign-out clears account-scoped library/history/favorite UI | Verified by client build + code-path review; manual device check still recommended |
| Single-user pairing parser/flow | Existing parser tests still pass; pairing flow code unchanged |
| Emulator: fresh install and multi-user setup copy | Setup screen shows server/invite fields and security notes |
| Emulator: valid test server URL | Page loads; toolbar shows host and menu |
| Emulator: OAuth cancellation deep link | "Sign-in problem / Sign-in was cancelled" dialog with **Try signing in again** |
| Emulator: OAuth retry launch | System browser opens `/api/auth/google?client=android` |
| Emulator: handoff exchange (isolated fake server) | Cookie stored in WebView; page shows "Paired - session active" |
| Emulator: app restart after handoff | Saved origin and HttpOnly session restored |
| Emulator: video fullscreen | DOM/fullscreen video fills the screen and app/system bars hide |

### Emulator integration run (previous single-user verification, Android 14 AVD, API 34, software GPU)

Checked against the isolated test server:

| Scenario | Result |
| --- | --- |
| Fresh install / first launch | setup screen, empty URL |
| Blank URL | inline "Enter the server address" error |
| Invalid URL | inline "Use an http:// or https:// address" error |
| Public HTTP URL | rejected inline; HTTPS required |
| Loopback URL | rejected inline |
| Valid private-LAN HTTP URL | page loads, health check passes |
| Valid HTTPS URL (trusted test CA) | page loads, pairing and streaming work |
| Saved URL after close/reopen | restored |
| Change server URL | setup screen; new URL saved |
| Server unreachable | "Connection refused" error page |
| Server restarted | "Retry" recovers |
| Slow response (15 s health) | "Connection timed out" after 8 s |
| Network loss (airplane mode) | error page; "Retry" recovers after network returns |
| Stale tunnel hostname | "Server name not found" error page |
| Pairing link | claimed, paired, HttpOnly cookie set |
| Pairing after app restart | still paired |
| Expired / revoked session | "Device session expired" / "Session revoked by the host" |
| Rate limiting (429) | "Unexpected server response" / HTTP 429 |
| Server 500 / 503 | "Page request failed" / "Server error" |
| Playback, pause, resume | OK |
| Seek forward/backward, repeated seeks | OK; HTTP 206 Range requests |
| Fullscreen (DOM and native) + rotation | OK; portrait and landscape |
| Subtitles (English, Spanish) | OK |
| Audio tracks | test page's `video.audioTracks` API is unavailable in WebView; the real site selects audio server-side via the `audioTrack` query parameter |
| Background / resume during playback | video paused; keep-screen-on flag handled |
| Incoming call interruption | video paused |
| Screen lock | video paused; app resumes |
| Back button | page history, then app exit |
| Reopen after OS kill | saved URL + pairing restored |
| HTTPS fail-closed | untrusted cert -> "Untrusted HTTPS certificate" |
| Long playback / large file | 74 MB, 120 s, stable memory (~107 MB PSS) |
| Crash / leak check | no FATAL/ANR; one activity instance |

Not checked on the emulator: QR scanning (no camera), a real Google consent screen
(no Google credentials in the isolated harness), and multi-device separation on
separate physical devices. The Android handoff success/cancellation paths were
exercised with an isolated server and a simulated deep link; the real Google round
trip still needs an owner device check. Manual steps are in
`INTEGRATION_NOTES.md`.

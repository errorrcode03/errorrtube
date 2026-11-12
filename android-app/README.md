# errorrTube Android client

This is a separate Kotlin/WebView client for an existing errorrTube server. It is a
shell around the real website: the server still owns the video library, Google Drive
session, pairing links, device cookies, and streaming. The app does not host or copy
the library and does not reimplement the website's API or player.

The app loads the normal errorrTube page and keeps the server's existing one-time
`#pair=` flow and `errorrtube_device` HttpOnly cookie. It never embeds Google
credentials, API keys, admin tokens, or pairing secrets.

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

## Pairing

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

- `errorrtube_device` stays in the WebView's HttpOnly cookie store. The app never
  reads it into JavaScript, stores it in preferences, or logs it.
- Cookies are flushed on pause/stop so the pairing survives normal app restarts.
- `android:allowBackup="false"` and explicit data-extraction exclusions keep the
  WebView profile and saved origin out of cloud backup and device transfer.
- The app trusts system certificate authorities only; SSL errors are cancelled, not
  bypassed. Public remote access must be HTTPS.
- Public cleartext HTTP subresources are blocked. User-clicked external links open in
  the browser; server-side sign-in/SSO redirects stay in the WebView.
- The WebView denies camera, microphone, and geolocation permission requests. The
  camera permission is requested only when you choose **Scan pairing QR code**.
- No Google tokens, OAuth client secrets, API keys, admin token, or device secret is
  present in the Android project. The app does not create pairing links; the host
  remains in control and can revoke a device from **Stream on Mobile**.
- The debug APK is debuggable by design. Use a release build with your own signing key
  if you distribute a production APK.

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
  pairing cookie;
- provides **Reconnect**, **Change server**, **Scan pairing QR code**, **Pairing help**,
  **Open in browser**, and **About** from the app bar menu;
- can open a saved server again after the server restarts (the paired cookie remains
  until its seven-day expiry or a host revocation).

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
| `Untrusted HTTPS certificate` | Use a trusted certificate (Caddy/Cloudflare/named tunnel) or a private LAN address over HTTP. The app will not bypass certificate errors. |
| Cloudflare Access login loops | Complete the login in the app. If your IdP opens an external browser, use an email one-time PIN or a provider flow that stays in the WebView. |
| Video does not play | Confirm the host PC is signed into Google Drive and the server log shows a healthy stream. Check the server's FFmpeg/codec warnings. |
| Screen sleeps during playback | The screen-on flag follows the website's actual `<video>` play/pause state. Pause/seek state and a backgrounded app allow sleep. |
| `HTTP is only allowed for private...` | Use HTTPS for a public server. LAN, link-local, Tailscale CGNAT, `*.ts.net`, and local suffix host names can use HTTP. |
| Quick Tunnel URL stopped working | Start the tunnel again, use its new HTTPS hostname, update the server, and pair again if the hostname changed. |
| APK will not install | Allow unknown apps for the installer. If an older build has a different signing key, uninstall it first. |

## Verification

- `./gradlew testDebugUnitTest` passes (22 unit tests for URL, pairing-link, cleartext,
  loopback, and private-host validation).
- `./gradlew assembleDebug` succeeds; the debug APK is at
  `app/build/outputs/apk/debug/app-debug.apk`.
- `./gradlew lintDebug` completes without lint errors (remaining warnings are
  intentional: targetSdk 34 compatibility mode, documented LAN cleartext, newer
  dependency notices, and legacy icon-shape advice).
- No Android device or emulator was attached in the build environment
  (`adb devices` was empty) and no emulator system image was installed. Therefore
  on-device first launch, saving/changing the URL, QR pairing, playback/seeking,
  fullscreen/orientation, and reconnect-after-server-restart were **not** exercised
  here. Those paths are wired directly to the existing website and WebView behavior
  and are called out in `INTEGRATION_NOTES.md`.

# Integration notes

## Read-only protection and repository state

- `D:/Video_Streaming_app` is **not a Git working tree**: there is no `.git`
  directory, so `git status`/`git diff` and a separate Git worktree were not
  available. No reset, clean, stash, checkout, or worktree operation was attempted.
- Before work started, `android-app/` did not exist. It was created as a new folder.
- All source, resource, Gradle, and documentation files added by this work are inside
  `android-app/`. Build outputs are inside `android-app/app/build/` and the ignored
  `android-app/.gradle/` project cache.
- No existing React, Vite, Node.js, server, root package/lockfile, root README, or
  original logo/icon file was edited, deleted, renamed, or moved. The originals were
  only read. Android copies were made inside the Android project.
- No commit, push, publish, or upload was performed.
- The server and client test suites were not run because doing so could write
  runtime data under `server/data`; only the standalone Android unit tests and Android
  build/lint tasks were run.

## Main README was intentionally not edited

The deliverables asked for a concise Android section in the main README, but the
later **Strictly protect the existing project** instruction explicitly forbids
editing the root README. That protection was treated as authoritative, so the root
README is unchanged.

To satisfy the documentation request without touching the existing file, add this
section to the root `README.md` when you choose (for example after the Tailscale
section):

```markdown
## 📱 Android App

A separate Kotlin/WebView Android client lives in [`android-app/`](android-app/). It is
a client only: it loads the existing errorrTube website and preserves the server's
one-time pairing flow and HttpOnly device cookie. It does not host the video library
or contain Google/API/admin credentials.

- Build: open `android-app/` in Android Studio, or run
  `cd android-app && ./gradlew assembleDebug`.
- APK: `android-app/app/build/outputs/apk/debug/app-debug.apk`.
- LAN/remote setup, pairing, playback notes, and troubleshooting:
  [`android-app/README.md`](android-app/README.md).

On the phone, `localhost` means the phone itself; use the PC's LAN address or the
current HTTPS tunnel URL. Use the same address for pairing and playback, and create a
separate one-time link for each phone.
```

No server, client, or asset change is required for this section.

## Why no server change is needed

The Android app was implemented against the repository's actual behavior rather than
assumed routes:

- It loads the real website from the server root; it does not copy the React UI.
- It validates reachability/identity with the existing public `GET /api/health`
  endpoint (`app: "errorrTube"`).
- It preserves the existing pairing link shape
  (`http(s)://host[:port]/#pair=<32 hex>&network=lan|remote`) and lets the existing
  React `DriveContext` claim it with `POST /api/pair/claim`.
- It leaves the existing `errorrtube_device` cookie alone: `HttpOnly`, `Path=/`,
  `SameSite=Lax`, `Secure` on HTTPS, seven-day device session. The WebView cookie jar
  stores it and sends it on same-origin API, video, and Range requests.
- It does not create pairing links, does not add a device-token query parameter, and
  does not accept or store the host `ADMIN_TOKEN`.

The server's same-origin API/CORS model, LAN/private/Tailscale origin allowances, and
pairing/access checks are unchanged.

## Deliberate app-side constraints

- **HTTP is app-restricted.** Android cannot express RFC1918/Tailscale ranges in a
  network-security-config domain list, so the platform config permits cleartext while
  the app itself allows `http://` only for private/link-local/CGNAT/LAN host names.
  Public remote HTTP is rejected; public cleartext subresources are blocked in
  `shouldInterceptRequest`. This is documented in
  `app/src/main/res/xml/network_security_config.xml` and the README.
- **No automatic HTTP/HTTPS Android link registration.** Registering a broad
  `http`/`https` intent filter would hijack ordinary browser links and would compete
  with the one-time pairing link. The app supports the QR code and pasted link instead.
  If direct browser-to-app pairing is desired later, a verified Android App Link (or a
  server-provided custom-scheme link) would need to be designed and validated; it is
  not required for this client.
- **External login flows stay in the WebView when they are server/SSO redirects.**
  User-clicked unrelated links open in the browser. This keeps Cloudflare Access and
  similar sign-in redirects working without bypassing them, while preserving the
  requested external-browser behavior for ordinary links.
- **Certificate errors are cancelled.** The app does not proceed through untrusted
  certificates and does not trust user-installed CAs. Use a trusted certificate (for
  example Caddy, Cloudflare, or a named tunnel) or a private LAN HTTP address.

## Branding sources

The Android launcher/adaptive/monochrome/round/splash assets were derived from the
existing artwork without modifying it:

- `client/public/icon-512.png` — full legacy badge, round icon, and the source for the
  adaptive foreground extraction.
- `client/public/favicon.svg` — the existing "eT" monogram paths, red gradient, and
  obsidian background colors used by the adaptive/monochrome icon vectors.
- `client/src/assets/logo.png` — transparent wordmark copied to
  `android-app/app/src/main/res/drawable-nodpi/logo_wordmark.png` for the setup screen.

No new logo was designed and no original asset was replaced.

## Concurrent changes outside the Android folder

At the final integrity check, these pre-existing paths had timestamps newer than the
start of this Android work:

- `server/index.js`
- `server/cloudflare-tunnel.js`
- `server/processLock.js`
- `server/data/*` (runtime locks/session/cache/history files)

`mcp__deepai-code__list_agents` showed two other agents working in this repository,
editing the server (`index.js`, `cloudflare-tunnel.js`, `telegramBot.js`, and related
files). Those changes are **not mine**. I did not open, modify, revert, or clean them,
and I did not start or stop the server. The root `README.md` was not modified by me
(its mtime remained 2026-11-11 12:37 at the final check).

The Android app was implemented against the server version inspected at the start of
this task: public `/api/health`, the `#pair=` one-time claim at `/api/pair/claim`, the
`errorrtube_device` HttpOnly cookie, and the same-origin Range streaming. If the
concurrent server edits changed those routes, cookie attributes, or origin rules, the
Android project should be re-verified against the final server before relying on
pairing/playback. No Android source file imports or depends on the edited server
files at build time; the app loads the server over HTTP at runtime.

## Build verification and limitations

- Android SDK Platform 35/Build-Tools 35.0.0, platform-tools, Gradle 8.9, AGP 8.7.3,
  Kotlin 2.0.21, and JDK 18 were installed **outside the repository** for verification.
  The project itself uses the normal Gradle wrapper and does not contain an absolute
  SDK path or a `local.properties` file.
- `./gradlew testDebugUnitTest` passed: 22 tests covering URL normalization,
  pairing-link parsing, bare-code handling, cleartext rejection, loopback rejection,
  IPv6/private ranges, and path/user-info rejection.
- `./gradlew assembleDebug` passed. The debug APK is
  `android-app/app/build/outputs/apk/debug/app-debug.apk` (about 4.4 MB, signed with the
  standard debug key; SHA-256
  `c08b2cdd7fa490f979df11743c17ac6824cc0ba51ef33b96af37ae0a14fbe36c`).
- `./gradlew lintDebug` passed with no lint errors. The remaining warnings are
  documented intentional items (targetSdk 34 compatibility mode, LAN cleartext, newer
  dependency notices, and legacy icon-shape advice).
- No Android device was attached (`adb devices` was empty) and no emulator system image
  was installed. Therefore the following runtime checks could not be performed in this
  environment: first launch on a device, saving/changing the server URL across process
  death, camera QR scanning and permission prompts, actual server pairing, video
  playback/seeking/subtitles/audio tracks, fullscreen/orientation, screen-on behaviour,
  and reconnect after a real server restart. The implementation wires these to the
  existing website/WebView and the existing server flow; the static review and build
  checks are complete.

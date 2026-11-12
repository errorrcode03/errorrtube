# Integration notes

## Architecture

`android-app` is a Kotlin/WebView shell for the existing errorrTube website. It does
not host media, reimplement the library, or reimplement the player. The React site in
`client/` remains the source of truth for branding, navigation, browsing, playback,
settings, devices, and invites.

The app supports both server account modes:

- **`ACCOUNT_MODE=single`** — the existing one-time `#pair=` / `errorrtube_device`
  pairing flow.
- **`ACCOUNT_MODE=multi`** — independent Google accounts, `errorrtube_session`
  HttpOnly sessions, external-browser OAuth, and the Android handoff deep link.

## Multi-user Google OAuth handoff

1. The website opens `/api/auth/google` (with any invite code).
2. `MainActivity` recognizes that URL, adds or replaces `client=android`, preserves
   every other query parameter (including `invite`), and opens it in the system
   browser or Custom Tab.
3. The server stores `clientType`, `redirectUri`, PKCE verifier, and `inviteCode` in
   its short-lived OAuth state, then redirects to Google.
4. Google returns to `/api/auth/google/callback`.
5. The server validates state, redirect URI, PKCE, account status, and invite rules.
   For Android it creates a durable device session and redirects to:
   `errorrtube://auth/callback?handoff=<single-use-code>`.
6. `MainActivity` validates the deep-link scheme/host/path and handoff shape, then
   calls `POST /api/auth/handoff/exchange` once.
7. The server consumes the handoff (60-second TTL, single use), returns
   `errorrtube_session` as an HttpOnly cookie, and the app stores it in the WebView
   `CookieManager` and flushes it.
8. The app loads `/?auth=success` so the React app clears any stored invite code,
   syncs the new session, and starts from server state rather than stale
   signed-out or previous-account UI.

Cancellation and OAuth errors also return through the Android deep link when the
server can identify the original Android OAuth state (for example
`error=access_denied`). The app shows a clear recovery dialog and offers a retry that
reuses the original invite when one was present.

## Invite flow

The owner creates links of the form:

```
https://<server>/?invite=inv_<random>
```

The website stores the invite code in the session-scoped storage wrapper. When the
user chooses **Sign in with Google**, the client builds
`/api/auth/google?invite=<code>` instead of dropping the code. The Android app then
adds `client=android` without removing `invite`.

The server reads the invite from the OAuth request query and validates it when the
account does not already exist. `REQUIRE_INVITE=true` remains the default. Invite
errors now distinguish expired, exhausted, revoked/invalid, email mismatch, and
missing-code cases, and are returned to the app as a readable deep-link error.

If an invite link is pasted into the app's address field, `ServerTargetParser` keeps
the `invite` query in the in-memory WebView load URL while persisting only the server
origin. Other unrelated query parameters are ignored for a plain server address.

## Session isolation and sign-out

- Each Android installation has its own `errorrtube_session` cookie. It is never
  read into JavaScript, preferences, or logs.
- `POST /api/auth/logout` revokes only the current device session and clears the
  current cookie. Other devices and browsers remain signed in.
- The Devices screen uses stable session IDs returned by `/api/auth/devices`;
  revocation is scoped to the authenticated account and also supports the current
  session.
- On sign-out or when the server reports an unauthenticated multi-user session, the
  client clears the library grid, folder stack, search, active player, watch history,
  favorites, account display, and cached session values. This prevents one account's
  UI from appearing after another account signs in.
- The Android app does not clear all WebView cookies on normal sign-out. That local
  reset remains available only through the explicit **Forget saved server** action.

## Single-user pairing compatibility

The existing flow is unchanged:

- Pairing links use `#pair=<32 hex>&network=lan|remote`.
- The app validates the server origin and loads the pairing fragment in the WebView.
- The existing React code claims the one-time code and the server sets the
  `errorrtube_device` HttpOnly cookie.
- The app persists only the server origin. It never saves pairing tokens.
- Expired, used, invalid, or tunnel-unavailable links retain their existing recovery
  messages.

`ServerTargetParser` still rejects loopback addresses on the phone, public cleartext
HTTP, non-root paths, user-info URLs, and invalid pairing codes.

## Changes made for this update

Android:

- `AndroidAuth.kt` — testable OAuth entry URL and deep-link callback parsing.
- `MainActivity.kt` — external-browser OAuth launch, invite preservation,
  `client=android` replacement, handoff exchange, cancellation/error dialogs,
  retryable exchange failures, clean post-auth home load, and account-safe
  WebView reloads.
- `ServerTarget.kt` — preserve `invite`/`auth`/`message` query strings for invite
  links without persisting them in the server origin.
- `strings.xml` — multi-user sign-in, invite, cancellation, expiry, disabled-account,
  and retry messaging.
- `AndroidAuthTest.kt` and `ServerTargetParserTest.kt` — OAuth URL, invite, deep-link,
  and parser coverage.

Client:

- `utils/oauth.js` — shared invite-aware OAuth URL builder.
- `DriveContext.jsx` — forwards invites, detects single-user vs multi-user from
  `/api/session`, and clears account-scoped UI state on sign-out/session loss.
- `SettingsModal.jsx` — device labels use `deviceType`, and invite use counts use the
  server's `usesCount` field.

Server:

- OAuth callback routes cancellation/expiry/redirect errors to the Android deep link
  when the state belongs to an Android flow.
- Invite validation returns specific, user-readable reasons.
- Android sessions are labeled `Android App`.
- `/api/auth/devices` returns consistent `sessionId`, `deviceId`, `deviceName`,
  `deviceType`, `lastSeenAt`, and `isCurrent` fields.
- `/api/auth/devices/revoke` revokes by session ID (with device-ID fallback) and
  clears the cookie only when the current session is revoked.
- `/api/session` exposes `sessionId` and explicit `isMultiUser` so the client can
  distinguish single-user pairing from multi-user login.

## Security model

- Google OAuth stays in the system browser. The WebView never hosts Google's login
  form and never receives Google access/refresh tokens.
- Handoff codes are short-lived and single-use. Session cookies are HttpOnly,
  SameSite=Lax, Secure on HTTPS, and stored only in the platform cookie store.
- Invite codes are forwarded as normal OAuth query parameters and consumed by the
  server. They are not written to Android preferences.
- No pairing token, handoff code, session token, invite secret, Google token, API
  key, or admin token is logged or placed in a JavaScript bridge.
- Certificate errors are cancelled. Cleartext HTTP is allowed only for private LAN,
  link-local, Tailscale/CGNAT, and local host names.
- Camera/microphone/geolocation requests from the page are denied. Camera access is
  used only for QR scanning.
- `android:allowBackup="false"` and extraction exclusions keep the WebView profile
  out of cloud backup/device transfer.

## Verification

Run from the repository root unless noted:

```bash
# Android unit tests and APK
cd android-app
./gradlew testDebugUnitTest assembleDebug lintDebug

# Client invite/pairing tests and production build
cd ..
npm --prefix client test
npm --prefix client run build

# Server multi-account E2E (temp data dir, mock Google OAuth)
node server/test/multi_account_e2e_test.js
node server/test/account_manager_test.js
```

Last results in this environment:

- Android: 36 unit tests, 0 failures; `assembleDebug` successful; `lintDebug`
  0 errors / 22 documented warnings; APK about 4.4 MB.
- Client: 11 tests, 0 failures; production build successful.
- Server: account-manager test passed; all 10 multi-account E2E suites passed,
  including Android cancellation deep links, invite-only registration, handoff
  replay rejection, session revocation, and single-user compatibility.
- Emulator (Android 14 AVD, API 34): fresh setup screen, valid test-server load,
  OAuth cancellation dialog, retry opening the system browser with
  `client=android`, simulated handoff exchange setting the WebView cookie and
  loading the paired page, restart restoring the saved origin/session, and DOM
  fullscreen playback with hidden app/system bars. QR scanning and a real Google
  consent screen were not available in the isolated harness.

## Manual/owner setup still required

- Set `ACCOUNT_MODE=multi` for independent accounts, or `single` for legacy pairing.
- Configure `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and an exact registered
  redirect URI (`https://host/api/auth/google/callback`) in Google Cloud Console.
- Keep `REQUIRE_INVITE=true` unless the owner deliberately wants open registration.
- Create invites in **Settings → Admin & Invites** and share each single-use link
  with the intended Gmail account.
- Use the same LAN/HTTPS origin for sign-in, playback, and session cookies. A cookie
  issued for one hostname is not valid on another.
- The external-browser Google round trip needs a real browser and Google
  credentials. The app side was verified on an emulator with a simulated handoff
  and cancellation deep link; the remaining owner check is to tap **Sign in with
  Google** on a phone, complete Google consent, and confirm the app returns signed
  in. Invite acceptance, disabled-account rejection, expired handoff, wrong server,
  and network-loss dialogs can be checked in the same session.

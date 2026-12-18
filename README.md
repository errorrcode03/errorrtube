# 🎬 errorrTube - Production Self-Hosted Video Streaming Application

errorrTube is a modern, high-performance video streaming application for the web and the Android mobile app. It streams personal video libraries from Google Drive directly to browsers on phones, tablets, smart TVs, laptops, and desktop computers, and to the Android app.

Built with **React 19**, **Vite**, **Tailwind CSS**, and a **Node.js Express streaming gateway**, errorrTube provides instant seeking, HTTP 206 byte-range streaming, on-the-fly audio track switching, subtitle extraction, watch progress synchronization, and owner-managed invited accounts.

## Supported deliverables

- **Website:** the React web app served by the Node.js backend, including its responsive desktop, mobile, and TV-browser layouts.
- **Android mobile APK:** the native app in `android-app/` (`com.errorrtube.app`), signed and served from the generic APK download endpoints.

These are the only supported application deliverables.

---

## 📑 Table of Contents

- [Supported deliverables](#supported-deliverables)
- [Deployment Model & Architecture](#-deployment-model--architecture)
  - [Multi-User Mode (Open Google Registration, Shared Owner Library)](#1-multi-user-mode-account_mode-multi--open-google-registration-with-a-shared-owner-library)
  - [Single-User Legacy Mode](#2-single-user-legacy-mode-account_mode-single-legacy-compatibility)
  - [Safe Migration & Rollback](#3-safe-migration--rollback-tool-servermigratejs)
- [Production Open Registration Setup](#-production-open-registration-setup-httpserrorrtubein)
- [Security & Server Hardening](#-security--server-hardening)
- [Streaming Engine & Persistence Architecture](#-streaming-engine--persistence-architecture)
- [Quick Start Guide](#-quick-start-guide)
  - [Windows 1-Click Launch](#windows-1-click-launch)
  - [Manual Node.js Setup](#manual-nodejs-setup)
- [Accessing Away From Home (Tailscale Private VPN)](#-accessing-away-from-home-tailscale-private-vpn)
- [Environment Variables Guide](#-environment-variables-guide)
- [AI-Generated Video Thumbnails](#%EF%B8%8F-ai-generated-video-thumbnails)
- [Reverse Proxy & HTTPS (Caddy / Nginx)](#-reverse-proxy--https-caddy--nginx)
- [Video Catalog, Watch Pages & Owner Publishing](#video-catalog-watch-pages--owner-publishing)
- [Cloud Hosting vs. Self-Hosting: An Honest Cost Analysis](#-cloud-hosting-vs-self-hosting-an-honest-cost-analysis)
- [Testing & Quality Assurance](#-testing--quality-assurance)

---

## 🏛️ Deployment Model & Architecture

### 1. Multi-User Mode (`ACCOUNT_MODE=multi`) — Open Google Registration with a Shared Owner Library
errorrTube supports independent accounts and multi-device sessions across web browsers and the native Android app while serving one owner-managed video catalog:

- **Open Google Registration**: Any user with a Google account can sign in directly. No invitation code, email allowlist, approval, or pairing step is required (`REQUIRE_INVITE=false`).
- **Direct Google Identity**: Each user signs in with their own Google account. The server verifies Google's stable subject identifier and verified email. No local passwords exist and Google passwords are never collected or stored.
- **One Shared Library, Private User Data**: The owner connects Google Drive once. Every signed-in user browses the same catalog, but each account keeps its own favorites, sort order, autoplay preference, watch history, playback progress, and session list.
- **Owner-Only Library Credential**: The owner’s Drive refresh token, access tokens, API keys, and private Drive URLs stay on the server. Members never receive or control the library source, and only identity scopes (`openid email profile`) are requested from them. Members cannot repoint the shared library root.
- **Independent Device Sessions**: Each browser or Android login receives its own revocable, high-entropy session (`errorrtube_session`). Tokens are stored as SHA-256 hashes; signing out or revoking one device leaves the others signed in.
- **First-Owner Bootstrap Protection**: The first owner is established by an atomic, one-time bootstrap using `OWNER_EMAIL` (recommended) or `OWNER_BOOTSTRAP_CODE`. Public visitors can never claim admin or owner privileges.
- **No Browser Pairing**: Website and Android users sign in directly with Google. The legacy QR/pairing flow is retained only for single-user home network compatibility and cannot bypass multi-user authentication.
- **Android Direct Sign-In**: OAuth opens in the system browser / Custom Tabs (Google blocks embedded WebView login), then returns through a short-lived, single-use, nonce-bound `errorrtube://auth/callback` handoff. The app exchanges it for the server's HttpOnly session cookie in its private cookie store.
- **Optional Invitation Mode**: Setting `REQUIRE_INVITE=true` enables invite-only mode where registration requires an owner-generated invite code with limits, expiry, and optional email restrictions.
- **Encryption at Rest**: Google refresh tokens are stored with authenticated **AES-256-GCM** using `TOKEN_ENCRYPTION_KEY` or `DATA_DIR/.secret.key`.
- **Transactional JSON Updates**: Account, invitation, and session mutations run under a cross-process lock and atomic rename (`server/txnStore.js`), so concurrent registrations, invites, and revocations cannot silently lose updates.

### 2. Single-User Legacy Mode (`ACCOUNT_MODE=single`)
- Preserves 100% backward compatibility for single-user home deployments.
- Global shared Google Drive session (`session.json`) managed by the host.
- Remote devices authenticate via one-time QR code or Telegram pairing links (`errorrtube_device` cookie).

### 3. Safe Migration & Rollback Tool (`server/migrate.js`)
To upgrade an existing single-user installation to multi-user mode with automated backup:
```bash
# Preview changes (dry run)
node server/migrate.js --preview

# Perform live migration (creates automatic timestamped backup)
node server/migrate.js --run

# Rollback to pre-migration state if needed
node server/migrate.js --rollback
```

---

## 🚀 Production Open Registration Setup (`https://errorrtube.in`)

This is the supported production flow for the public website and Android app with open Google sign-in.

### 1. Production environment

Start from `server/.env.example`, then set at minimum:

```env
NODE_ENV=production
ACCOUNT_MODE=multi
REQUIRE_INVITE=false
PUBLIC_ORIGIN=https://errorrtube.in
ALLOWED_ORIGINS=https://errorrtube.in,https://www.errorrtube.in

GOOGLE_CLIENT_ID=your_web_client_id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your_web_client_secret
GOOGLE_REDIRECT_URI=https://errorrtube.in/api/auth/google/callback

# First-owner bootstrap. Only this verified Google email may become owner.
OWNER_EMAIL=owner@example.com

TOKEN_ENCRYPTION_KEY=replace_with_a_long_random_secret
# Absolute path on durable storage; never an ephemeral per-instance directory.
DATA_DIR=/absolute/path/on/durable/storage
DEFAULT_FOLDER_ID=your_shared_drive_folder_id
COOKIE_SECURE=auto
```

Serve the app over HTTPS at `https://errorrtube.in`. The server refuses to start in production when multi-user OAuth, the canonical HTTPS origin, or first-owner bootstrap is missing. Keep `server/.env` server-side; it is ignored by git.

### 2. Google Cloud OAuth & Publishing Configuration

In Google Cloud Console, create an **OAuth client ID → Web application**:

- **Authorized JavaScript origins:** `https://errorrtube.in` (and `https://www.errorrtube.in` only if that host serves the app)
- **Authorized redirect URIs:** `https://errorrtube.in/api/auth/google/callback`

Exact matching is required. Do not derive trusted callback URLs from the request `Host` header.

> **Separate flows & credential precedence:** Normal user sign-in requests `openid email profile` only to establish the app session cookie and identify the user; it never connects Google Drive. The shared library relies separately on the owner-managed Drive refresh token (**Settings → Library Source → Reconnect owner Google Drive** or `GOOGLE_REFRESH_TOKEN`). In multi-user mode, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `server/.env` always override any stale client credentials saved in `DATA_DIR/session.json`. When restoring or changing an OAuth client, ensure `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` belong to the same Web client and restart the server.

#### Publishing Status (Testing vs. In Production):
- **Testing mode:** Google restricts OAuth sign-in exclusively to Google accounts explicitly added under **APIs & Services → OAuth consent screen → Test users**.
- **Production (recommended):** Click **Publish App** on the **OAuth consent screen** page so ordinary users are not limited to test users. Do not leave a Drive-scoped app in Testing mode.
- **Drive scope and Google review:** The owner’s library connection requests the Google Drive read-only scope. That is a sensitive/restricted Google scope, so Google’s OAuth verification and security-review requirements **may apply** to the app even though member logins request only `openid email profile`. Publishing the app does not automatically waive those requirements; follow the review state shown in Google Cloud Console.
- **Seven-day Testing-mode expiry:** Google documents that refresh tokens issued while an OAuth app is in Testing mode expire after seven days when it requests sensitive/restricted scopes. If the owner connects Drive while the app is still in Testing, the server can work for several days and then report that the owner must reconnect — roughly once a week. Publish the app for production use instead of relying on a Testing-mode grant.
- **No refresh token lasts forever:** Google can revoke or invalidate a grant because of account changes, policy actions, inactivity, or a password/security event. The intended behavior is automatic renewal until Google invalidates the grant, followed by one clear owner reconnection in **Settings → Library Source**.

### 3. First-owner setup (atomic, one-time)

A fresh deployment must not hand admin to whichever visitor signs in first digitally.

1. Set `OWNER_EMAIL` to the owner's exact Google email before starting production. Alternatively, set a one-time `OWNER_BOOTSTRAP_CODE` and open `https://errorrtube.in/?invite=<bootstrap-code>` from the owner's browser. `OWNER_EMAIL` is recommended.
2. Start the server and sign in with that Google account. The server verifies Google's subject and verified email, then atomically creates the single `owner` account. Concurrent first sign-ins are serialized; only the configured owner can win.
3. The owner then connects the shared library source: **Settings → Library Source → Reconnect owner Google Drive**. The server stores the encrypted offline refresh token. Alternatively set `GOOGLE_REFRESH_TOKEN` server-side.
   - Only the owner account can start this reconnect flow. Members cannot initiate it or obtain the owner’s Drive credential.
   - An ordinary owner login does not request Drive scopes and cannot replace the stored library grant. A later login that omits `refresh_token` preserves the existing grant.
   - The server does not prompt for Drive access on every login and does not create a new refresh token on each sign-in.
4. Remove `OWNER_BOOTSTRAP_CODE` after setup if you used it. Never enable `ALLOW_OPEN_OWNER_BOOTSTRAP=true` in production.

A non-owner cannot be promoted by a query parameter, request body, client storage, or by signing in later. `POST /api/session` and admin routes cannot mint a second owner.

### 4. Registration and Optional Invitations

When `REQUIRE_INVITE=false` (default for open registration):
- Any user visits `https://errorrtube.in` or opens the Android app, taps **Sign in with Google**, and is instantly registered as a `member`.
- No invitation codes, QR codes, or approval steps are required.
- The shared library is immediately accessible once authenticated.
- If the owner wants to switch to invite-only mode, set `REQUIRE_INVITE=true` in `server/.env`. In invite-only mode, the owner can generate, track, and revoke invitations with limits and expiration under **Settings → Admin & Invites**.

### 5. Shared library and credentials

The owner’s Google Drive connection is the shared media source. In multi-user mode:

- Member sign-in requests only `openid email profile`; it does not request or store a member Drive grant.
- Media listing, metadata, thumbnails, subtitles, HLS segments, byte-range streams, and audio-track probes use the owner/library credential server-side.
- Members may browse only folders and media discovered through the authenticated catalog. Arbitrary Drive IDs are rejected.
- Only the owner can change the shared library root folder or reconnect the library source.
- `GET /api/session`, `/api/health`, and `/api/auth/config` return capability flags and profile data only; they never return refresh tokens, access tokens, API keys, or private Drive URLs.

### 6. Sessions and account controls

Every successful web or Android login creates a separate revocable session. The session cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` on HTTPS. Users can:

- sign out of the current browser/app only
- view active sessions and revoke one session
- sign out all other sessions while keeping the current one

Owner admin controls can disable a member account (which revokes all of that member’s sessions) or revoke all sessions for an account. The owner account cannot be disabled. Disabling an account does not affect any other account.

### 7. Persistence, backup, and restore

Durable runtime files live in `DATA_DIR` (default `server/data`):

| File | Contents |
| --- | --- |
| `accounts.json` | Accounts, roles/status, encrypted owner refresh token, per-account preferences |
| `invites.json` | Invitation codes, limits, expiry, email restrictions, use audit |
| `device_sessions.json` | SHA-256 hashes of active session tokens and device metadata |
| `watch_history.json` | Per-account watch progress and favorites |
| `session.json` | Legacy single-user session (migration compatibility) |
| `.secret.key` | Auto-generated encryption key when `TOKEN_ENCRYPTION_KEY` is absent |

Account/invite/session writes go through `server/txnStore.js`, which takes a cross-process lock and uses an atomic temp-file rename. Back up the whole `DATA_DIR` (including `.secret.key`) while the server is stopped, or use a filesystem-consistent snapshot. To restore, stop the server, replace `DATA_DIR`, restore file permissions, and start again. `node server/migrate.js --preview|--run|--rollback` migrates a legacy single-user installation and writes timestamped backups under `DATA_DIR/backups/`.

Deployment requirements for a durable library connection:

- **Use durable storage.** `DATA_DIR` (or the filesystem containing it) must survive process restarts, redeploys, and container replacement. An ephemeral filesystem or a per-instance temp directory loses `accounts.json` and the encrypted owner token. Set `DATA_DIR` to an absolute path on the durable volume.
- **Keep one stable encryption key.** Set `TOKEN_ENCRYPTION_KEY` to a long, private value and never change it after the owner connects Drive. If you rely on the generated `DATA_DIR/.secret.key`, back it up with `DATA_DIR` and restore it exactly. A changed or missing key makes the stored refresh token undecryptable; the server reports the credential as unusable and asks the owner to restore the key or reconnect.
- **Multi-instance deployments:** use compatible shared persistent storage for `DATA_DIR` and the same `TOKEN_ENCRYPTION_KEY` on every instance. Otherwise use the supported single-instance setup; do not give each instance its own empty data directory.
- **Server-managed alternative:** `GOOGLE_REFRESH_TOKEN` can hold an owner offline refresh token generated outside the website. It is an alternative for headless deployments, is read only on the server, and must never be committed or exposed to clients. Changing it requires a server restart.

If you lose `.secret.key` and did not set `TOKEN_ENCRYPTION_KEY`, the encrypted owner refresh token cannot be decrypted; the owner must restore the original key/data or reconnect Google Drive, and existing sessions can be revoked.

### 7b. Diagnosing “The owner’s library source is not connected”

The server distinguishes the states instead of calling any stored token “connected”:

| `libraryState` | Meaning | Owner action |
| --- | --- | --- |
| `ready` | The stored credential decrypted and a Drive-scoped access token is available or renewable. | None. |
| `temporary_unavailable` | Google’s token endpoint returned a network error, rate limit, or 5xx. The grant may still be valid. | Retry later; no reconnect unless it persists. |
| `owner_reconnect_required` | Google confirmed `invalid_grant` (expired/revoked grant). | Owner reconnects Drive once in **Settings → Library Source**. Members cannot do this. |
| `credential_unreadable` | A token record exists but cannot be decrypted with the current key. | Restore the original `TOKEN_ENCRYPTION_KEY`/`DATA_DIR/.secret.key`, or reconnect Drive. |
| `configuration_error` | Google OAuth client ID/secret is missing or rejected. | Fix the server’s Google OAuth configuration. |
| `not_configured` | No owner Drive credential is stored. | Owner connects Drive or the server sets `GOOGLE_REFRESH_TOKEN`. |

`GET /api/session` and library error responses expose only these states, an actionable message, and capability flags. They never return refresh tokens, access tokens, client secrets, ciphertext, or private Drive URLs. Members see that the owner must reconnect; owner-only diagnostics never include the secret itself.

### 8. Android sign-in and release build

The Android app signs in directly with Google; no browser pairing or host device is needed.

- Enter the server URL (for production `https://errorrtube.in`, or a LAN URL during development).
- Optionally scan or paste the invitation link/code.
- Tap **Sign in with Google**. The app opens the system browser/Custom Tab, and Google returns through `errorrtube://auth/callback?handoff=...&app_nonce=...`.
- The app validates the nonce it generated, exchanges the single-use handoff at `POST /api/auth/handoff/exchange`, and lets native `CookieManager` store the server's HttpOnly session cookie. No Google token, password, reusable session token, or admin secret is placed in a deep link, log, clipboard, or preference.

Build and test:

```bash
cd android-app
# Use a JDK supported by Gradle 8.9 (the verified build used JDK 18)
./gradlew testDebugUnitTest
./gradlew lintDebug
./gradlew assembleDebug
./gradlew assembleRelease
```

Debug APK: `android-app/app/build/outputs/apk/debug/app-debug.apk`.
Release APK: `android-app/app/build/outputs/apk/release/app-release.apk`.

For a release build, create `android-app/keystore.properties` locally (never commit it):

```properties
storeFile=/absolute/path/to/errorrtube-release.jks
storePassword=...
keyAlias=errorrtube
keyPassword=...
```

Relative `storeFile` values resolve from the `android-app/` directory. Without this file, `assembleRelease` produces an unsigned artifact. The server deliberately refuses debug-signed and unsigned APKs, so publish only the signed release artifact:

```bash
cp android-app/app/build/outputs/apk/release/app-release.apk client/public/errorrtube.apk
cp android-app/app/build/outputs/apk/release/app-release.apk client/dist/errorrtube.apk
```

Keep the keystore and passwords out of git, CI logs, and the APK download directory. Preserve the same signing key: an APK signed by a different certificate cannot update an existing installation.

### 9. Deployment checks that are external to this repository

The code can be built and tested locally, but the following still require the owner’s external accounts and DNS/TLS:

- Google Cloud OAuth client creation and exact redirect/origin registration
- Google OAuth consent-screen publication and any verification/security review required for the requested Drive scope. A Drive-scoped app left in Testing can lose its refresh token after seven days.
- DNS for `errorrtube.in`, TLS certificate/proxy, and deployment of the built server
- Android release keystore creation and signing
- Cloudflare Access or another perimeter if the deployment uses one

These are not performed by the repository and must be verified by the owner.

---

## 🔒 Security & Server Hardening

The codebase includes comprehensive production-hardening measures:

1. **Configurable CORS & Origin Validation**:
   - Replaced open `cors()` with origin validation.
   - Automatically permits local machine traffic (`localhost`, `127.0.0.1`), private RFC1918 home subnets (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`), and Tailscale CGNAT subnets (`100.64.0.0/10` and `*.ts.net`).
   - In production (`NODE_ENV=production`), untrusted public web origins are rejected unless explicitly listed in `ALLOWED_ORIGINS`.

2. **Server-Side Secret Isolation**:
   - Google OAuth tokens, API keys, and device secrets remain server-side; `/api/session` returns only status/profile fields.
   - The paired browser receives a `Secure`, `HttpOnly`, `SameSite=Lax` device cookie. Native `<video>` playback and each subsequent Range/seek request send it automatically; device query credentials and custom device-token headers are not accepted.
   - Stream URLs contain only the file ID and playback options. No device secret or Drive credential is placed in a URL.

3. **Admin Token Authorization (`ADMIN_TOKEN`)**:
   - State-altering operations (`POST /api/session`, `DELETE /api/session`, `POST /api/auth/revoke`) can be protected by configuring `ADMIN_TOKEN` in your environment.
   - When set, requests must supply the admin token via the `x-admin-token` or `Authorization: Bearer <token>` header.

4. **Security Headers & Payloads**:
   - Injected security headers on every response: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, and `Permissions-Policy`.
   - Body parsing is restricted to 1MB (`express.json({ limit: '1mb' })`) with syntax-error trapping to prevent malformed payload crashes.

5. **Log Sanitization**:
   - Internal logging functions automatically redact Google OAuth tokens (`ya29.*`), API keys (`AIza*`), refresh tokens, and client secrets from server logs.

---

## ⚡ Streaming Engine & Persistence Architecture

### High-Performance Streaming Proxy
- **RFC 7233 Byte-Range Streaming**: Native support for HTTP 206 Partial Content. HTML5 `<video>` elements can seek to arbitrary timestamps in multi-gigabyte video files without pre-downloading.
- **On-The-Fly Audio Switching & Downmixing**: When switching audio streams in multi-language videos or applying volume boosting (100%–200%), the server remuxes audio to stereo AAC with video pass-through (`-c:v copy`), using negligible CPU.
- **Clean Finite Stream EOF**: Finite movie streams omit `-reconnect_at_eof 1` to ensure clean process termination and buffer flushing at video completion.
- **Adaptive Quality & Direct Streaming Evaluation**: On-the-fly multi-tier HLS transcoding from Google Drive sources creates severe CPU contention (3–4 simultaneous encodes), high initial startup latency (6–18s per title), and disk thrashing for home PC servers. Direct HTTP 206 byte-range streaming for compatible MP4/WebM with lightweight audio remuxing for MKV/AAC, combined with validated 206 range recovery, backpressure pacing, and immediate socket abort cleanup, delivers instant playback and seeking with minimal resource consumption.
- **Warmup Coordination**: When server transcode capacity is constrained (`MAX_CONCURRENT_TRANSCODES = 1` or active encodes reach the concurrency ceiling), next-video warmup automatically yields to active playback. Standby video elements use `preload="metadata"` to avoid preloading gigabytes of data unnecessarily, and warmup checks are throttled to prevent redundant queries on `timeupdate`.
- **Large-Library Windowed Virtualization**: Folder and video grids dynamically virtualize row rendering based on responsive viewport widths. Long libraries containing hundreds or thousands of files render only ~20–30 DOM nodes at any moment, maintaining smooth 60fps scrolling and preventing memory pressure. Incremental continuation tokens (`nextPageToken` and `hasMore`) replace fixed cutoff limits.

### Data Persistence (`storage.js`)
All runtime state is managed through a clean persistence adapter with atomic writes (`.tmp` file creation followed by atomic rename):

| Storage File | Durability | Description |
| :--- | :--- | :--- |
| `data/session.json` | **Durable** | Encrypted session state, target folder ID, and authenticated user profile. |
| `data/accounts.json` | **Durable** | User accounts, encrypted refresh tokens, and account-scoped preferences. |
| `data/catalog.json` | **Durable** | Structured catalog metadata keyed by stable Drive file ID (titles, descriptions, categories/tags, publication status, thumbnails, timestamps). |
| `data/video_catalog.json` | **Durable, legacy** | Thumbnail service's original file-ID/title/duration map. Retained for compatibility and migrated into `catalog.json` when needed. |
| `data/watch_history.json` | **Durable** | Video playback timestamps, duration, progress percentages, and watched status. |
| `data/device_sessions.json` | **Durable, seven-day device sessions** | Hashed device-cookie sessions; paired devices can be revoked from the host's Stream on Mobile panel. |
| `data/media_cache.json` | **Ephemeral** | FFprobe audio/video stream layout cache (rebuilt on-the-fly if missing). |

The directory is configurable using the `DATA_DIR` environment variable (defaults to `server/data`). In production, point it at an absolute path on durable storage that survives restarts and redeploys.

---

## 🚀 Quick Start Guide

### Windows 1-Click Launch

1. **Clone or Download** the repository to your computer.
2. Ensure [Node.js](https://nodejs.org/) (**v20 or higher**, required for modern Vite toolchain) is installed.
3. Double-click `start.bat` in the project root folder.
   - The script safely inspects port 5000 (terminates only existing errorrTube servers while preventing killing unrelated applications), rebuilds the production client UI only if source files changed, and starts the server on port `5000`.
4. Open `http://localhost:5000` in your browser.

#### Optional: Telegram bot for approved streaming recipients

The Telegram bot supports private `/start`, `/link`, `/pair`, `/status`, and `/help` commands (as well as natural text queries like `wifi`, `remote`, `link`). It does not send links to arbitrary people who discover the bot. Each recipient must start a private chat and the owner must approve that chat ID.

1. Create a bot with [@BotFather](https://t.me/BotFather), then open its chat and send `/start`.
2. Configure `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ADMIN_CHAT_ID` in `server/.env` (legacy `TELEGRAM_CHAT_ID` is also accepted). The owner chat must start the bot before messages can be delivered. Never paste the token into public messages, logs, or shared URLs.
3. Start the server. The owner can use `/subscribers` to review the list and pending requests. To allow a recipient, approve their displayed numeric chat ID using `/approve CHAT_ID`; `/revoke CHAT_ID` revokes their current pairing links and Telegram-issued device sessions, while `/remove CHAT_ID` also removes their subscriber record.
4. When an approved recipient sends a command or when the tunnel comes online, the bot delivers private, recipient-specific one-use pairing links formatted with clear bullet points:
   ```text
   • WiFi : "http://<lan-ip>:5000/#pair=<one-use-token>"
   • Remote : "https://<current-tunnel>.trycloudflare.com/#pair=<one-use-token>"
   ```
5. Each link can be claimed once and stays usable only while the current server process is running. Stop or restart the server and unclaimed links become invalid. The WiFi and Remote URLs are alternate addresses for the same one-use link: open only one, in the browser profile intended for playback. A new `/link` request creates another link without invalidating other pending links. Each Telegram recipient can have up to five unused links at once.
6. Anyone who gets an unused link could claim it first, so keep it private. Claim it in the same browser profile and hostname you will use for playback. A wrong-browser claim cannot be moved; request a new link. After a successful claim, the browser's paired device session lasts seven days, separately from the link, and survives a server restart unless it expires or is revoked.
7. A LAN URL works only when the phone is on a network that can reach the host. Open the host PC's LAN address, not `localhost` (which means the phone itself). A Cloudflare Quick Tunnel URL is reachable only while that tunnel is running and at its current random hostname. A stopped or changed Quick Tunnel URL may be unreachable even while the token remains valid. Use the latest registered tunnel link.

Subscriber approvals are stored under `DATA_DIR` in `telegram_subscribers.json`. If either Telegram setting is absent, the rest of the server works normally and Telegram remains disabled. Polling requires that no webhook be configured for the bot.

#### Cloudflare Tunnel (1-Click Remote Access)
- Double-click `start-cloudflare.bat` to launch the server and `cloudflared tunnel --url http://localhost:5000`.
- A tunnel is internet reachable. Configure **Cloudflare Access** or another access boundary before using the app with private Drive data; device pairing remains an app-level control, not a replacement for that perimeter.
- Open **Stream on Mobile** on the host to create a separate link for each browser profile/device and to revoke all pending links or an individual paired device. The panel never reveals older pending link codes.
- Pairing links stay valid until the server process stops or restarts; keep it running until the phone claims the link. The paired device cookie then lasts seven days. The cookie does not transfer to a different browser profile, incognito window, or hostname.
- For LAN use, keep the phone on a network that can route to the host and open its LAN IP and port, for example `http://192.168.1.20:5000`. Do not type `localhost` on the phone. Allow the server through the host firewall if needed.
- For remote use, start the tunnel and use the current registered HTTPS URL shown in Stream on Mobile. If the Quick Tunnel stops or chooses a different random hostname, open the new hostname. The old URL may not reach the server.
- In multi-user production, use the canonical `https://errorrtube.in` origin and register its exact HTTPS **Authorized JavaScript origin** and server callback **Authorized redirect URI** in Google Cloud. A changing Quick Tunnel hostname cannot be reliably pre-registered; direct Google sign-in needs a stable HTTPS origin. Google-origin and redirect validation must not be disabled or bypassed. QR pairing is legacy single-user compatibility only and cannot bypass multi-user authentication.
- For a stable remote address, configure a Cloudflare named tunnel with a hostname on a domain you control and route it to `http://localhost:5000`. Set `CLOUDFLARE_URL` to its HTTPS origin in the server environment so it becomes the current pairing destination. Keep Cloudflare Access or another access boundary in front of the site and keep app pairing enabled.
- The app serves its API from the page's same origin. Do not set wildcard CORS; add only exact `ALLOWED_ORIGINS` values if a separate trusted frontend is actually required.

### Manual Node.js Setup (Windows / macOS / Linux)

```bash
# 1. Install dependencies for root, server, and client
npm run install:all

# 2. Build the production web client
npm run build

# 3. Start the production streaming server
npm start
```

The server will log its active local and network URLs:
```
=============================================================
errorrTube Production Video Streamer Started
Mode:                   Production (Single-User Self-Hosted)
Data Directory:         D:\Video_Streaming_app\server\data
Admin Auth:             Private LAN mode
Max Active Transcodes:  3
Target Folder ID:       1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z
Local Access URL:       http://localhost:5000
LAN / Wi-Fi Access:     http://192.168.0.128:5000
=============================================================
```

---

## 📱 Accessing Away From Home (Tailscale Private VPN)

To stream your personal videos on your phone or laptop outside your home without opening ports on your home router:

1. Install **[Tailscale](https://tailscale.com/)** (free for personal use) on both your host computer and your mobile phone / laptop.
2. Log into the same Tailscale account on both devices.
3. Tailscale assigns your host PC a secure, private 100.x.y.z IP address (e.g., `100.77.203.57`) and a MagicDNS name (e.g., `mypc.tailscale-mesh.ts.net`).
4. On your mobile phone browser, navigate to:
   ```
   http://100.77.203.57:5000
   ```
5. errorrTube's origin security policy automatically recognizes and permits Tailscale network requests. All video data flows over encrypted, peer-to-peer WireGuard tunnels directly between your devices.

---

## ⚙️ Environment Variables Guide

Copy `server/.env.example` to `server/.env` to customize your setup:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `5000` | Port for the streaming server and web client. |
| `NODE_ENV` | `development` | Set to `production` for strict origin/CORS checks and startup configuration validation. |
| `PUBLIC_ORIGIN` | `https://errorrtube.in` in production | Canonical HTTPS origin used for OAuth callbacks and invite links. Never derived from `Host`. |
| `GOOGLE_REDIRECT_URI` | `${PUBLIC_ORIGIN}/api/auth/google/callback` | Exact Google-registered callback. Must match the Google Cloud configuration. |
| `ACCOUNT_MODE` | `multi` | `multi` for invited accounts with a shared owner library; `single` for legacy host-paired deployments. |
| `REQUIRE_INVITE` | `true` | New accounts require an unexpired, unrevoked invitation with remaining uses. |
| `OWNER_EMAIL` | *Empty* | The verified Google email allowed to claim the one-time owner bootstrap on a fresh install. Recommended for production. |
| `OWNER_BOOTSTRAP_CODE` | *Empty* | Optional one-time owner bootstrap secret for break-glass setup. Remove after use. |
| `ALLOW_OPEN_OWNER_BOOTSTRAP` | `false` | Local development only; rejected in production. |
| `TOKEN_ENCRYPTION_KEY` | *Auto-generated* | Stable, private secret for AES-256-GCM refresh token encryption at rest. Never change it after the owner connects Drive. Back it up with `DATA_DIR` if you use the generated key file. |
| `DATA_DIR` | `server/data` | Durable account, invitation, session, and watch-history directory. Use an absolute path on persistent storage. |
| `DEFAULT_FOLDER_ID` | *Sample Folder* | Root folder ID of the owner-managed shared video library. |
| `GOOGLE_CLIENT_ID` | *Required in multi* | Google OAuth 2.0 Web Client ID (overrides any legacy `session.json` value). |
| `GOOGLE_CLIENT_SECRET` | *Required in multi* | Google OAuth 2.0 Client Secret matching `GOOGLE_CLIENT_ID`; server-side only (overrides `session.json`). |
| `GOOGLE_REFRESH_TOKEN` | *Optional* | Server-managed offline refresh token for the owner’s shared library (headless alternative to connecting through the website). |
| `GOOGLE_API_KEY` | *Optional* | Only used when `SHARED_LIBRARY_ALLOW_API_KEY=true`; never sent to clients. |
| `SHARED_LIBRARY_ALLOW_API_KEY` | `false` | Allow API-key fallback for a deliberately public library. Keep false for private libraries. |
| `COOKIE_SECURE` | `auto` | `auto` sets `Secure` on HTTPS; `true` forces it; `false` is for local HTTP development only. |
| `COOKIE_DOMAIN` | *Empty* | Optional explicit cookie domain. Leave blank for host-only cookies. |
| `ADMIN_TOKEN` | *Empty* | Optional break-glass bearer secret for host admin endpoints. Owner sessions normally manage administration; do not store this in a client. |
| `ALLOWED_ORIGINS` | *Empty* | Comma-separated exact extra origins allowed to call the API. |
| `CLOUDFLARE_URL` | *Empty* | Optional fixed HTTPS tunnel origin for local/LAN deployments. |
| `TELEGRAM_BOT_TOKEN` | *Empty* | Legacy Telegram pairing helper; not required for multi-user login. |
| `TELEGRAM_ADMIN_CHAT_ID` | *Empty* | Owner’s numeric Telegram chat ID for the legacy helper. |
| `MAX_CONCURRENT_TRANSCODES` | `3` | Maximum simultaneous FFmpeg transcoding streams. |
| `THUMBNAIL_GENERATION_ENABLED` | `true` | Enables background AI thumbnail generation. Missing provider credentials simply keep the existing Drive/SVG fallback. |
| `THUMBNAIL_PROVIDER` | `auto` | `auto` uses OpenAI when a key is present; `openai` requires `OPENAI_API_KEY`; `none` disables generation. |
| `OPENAI_API_KEY` | *Empty* | Server-side image-generation credential. Never send it to browsers or APKs. |
| `OPENAI_IMAGE_MODEL` | `gpt-image-1` | OpenAI image model; `dall-e-3` is also supported. Output is normalized to 1920x1080 WebP. |
| `THUMBNAIL_CONCURRENCY` | `1` | Number of background thumbnail workers. Keep low to respect provider rate limits. |
| `THUMBNAIL_MAX_ATTEMPTS` | `3` | Bounded retries for transient provider/network failures. |

---

## 🖼️ AI-Generated Video Thumbnails

errorrTube can generate an original, landscape 1920x1080 (16:9) thumbnail for every video from its title plus any available description/category metadata. The feature is server-side only: provider credentials never reach the React client or Android app.

### Configuration

Add these to `server/.env` (see `server/.env.example`):

```env
THUMBNAIL_GENERATION_ENABLED=true
THUMBNAIL_PROVIDER=auto
OPENAI_API_KEY=sk-...server-side-only...
OPENAI_IMAGE_MODEL=gpt-image-1
THUMBNAIL_CONCURRENCY=1
THUMBNAIL_MAX_ATTEMPTS=3
```

`THUMBNAIL_PROVIDER=auto` uses OpenAI when `OPENAI_API_KEY` is set and silently keeps the fallback otherwise. Set `THUMBNAIL_PROVIDER=none` to disable generation without removing the key. The provider returns a landscape image; the server validates the bytes, crops/scales it to exactly 1920x1080, and encodes WebP with the bundled FFmpeg. No extra native image dependency is required.

### Automatic trigger (new and existing videos)

This project has no HTTP video-upload endpoint; videos are uploaded to the owner's Google Drive library and appear through `/api/drive/files`. That listing is the upload-completion signal:

1. A listing succeeds and returns video records.
2. The server records each stable Drive file ID in `DATA_DIR/video_catalog.json` (titles may repeat; IDs are the key).
3. Videos without a validated thumbnail are queued in the background when the listing is made by the owner (in multi-user mode) or an authorized device (in single-user mode). Member listings only update the catalog; this keeps shared provider spending under owner control. The listing response is **not** delayed by generation.
4. The provider result is checked (PNG/JPEG/WebP magic bytes, decode, minimum size, landscape source), converted to a single WebP, verified with ffprobe as `1920x1080` / `webp`, and atomically written to `DATA_DIR/thumbnails/<stable-id-hash>.webp`.
5. Generation state is stored in `DATA_DIR/video_thumbnails.json`, keyed by the same stable ID.
6. `/api/drive/thumbnail/:fileId` serves the generated WebP first. Until it exists, the existing Drive thumbnail, entertainment artwork, or SVG placeholder is used, so cards remain usable.

If an uploader already knows the Drive ID immediately after upload, it can start generation without waiting for the next listing:

```http
POST /api/admin/thumbnails/enqueue
Authorization: Bearer <ADMIN_TOKEN>
Content-Type: application/json

{"video":{"id":"<drive-file-id>","name":"Video Name.mkv","description":"optional","category":"optional"}}
```

Thumbnail administration is host/owner-only:

```http
GET  /api/admin/thumbnails/status
POST /api/admin/thumbnails/backfill   {"force":false,"limit":100,"ids":["optional"]}
```

### Backfilling existing videos

The catalog is populated automatically when the library is listed. Browse each library folder once after deploying (or let normal browsing populate it), then run:

```bash
# Show what would be generated without calling the provider
npm run thumbnails:backfill -- --dry-run

# Generate only missing thumbnails (safe to rerun / resume)
npm run thumbnails:backfill

# Regenerate existing thumbnails, or limit this run
npm run thumbnails:backfill -- --force --limit 25
```

You can also run it from `server/` as `npm run thumbnails:backfill`. Reruns skip videos with a valid stored WebP unless `--force` is supplied; successful records are persisted immediately, so an interrupted run resumes where it stopped.

### Reliability and idempotency

- One stable filename per Drive ID means retries overwrite in place and never create duplicate records or orphaned files.
- Provider timeouts, HTTP 429/5xx, and transient network/storage errors are retried with exponential backoff up to `THUMBNAIL_MAX_ATTEMPTS`.
- Invalid provider responses and bad image dimensions are rejected without saving a file.
- Permanently failed videos enter an exponential cooldown before automatic retry; `--force` or the admin endpoint can retry immediately.
- If the provider is unavailable, listing, playback, and the existing fallback thumbnail paths keep working.
- Prompts delimit the user-controlled title, strip release/codec tags, infer only a broad genre, and explicitly forbid text, watermarks, logos, real people, and specific unsupported plot details.

---

## 🌐 Reverse Proxy & HTTPS (Caddy / Nginx)

If you have a domain name and want automatic SSL certificates:

### Caddy (Recommended)
Caddy automatically manages Let's Encrypt certificates:

```caddy
stream.yourdomain.com {
    reverse_proxy localhost:5000 {
        # Preserve video range headers and streaming timeouts
        header_up Host {host}
        header_up X-Real-IP {remote_host}
    }
}
```

### Nginx
```nginx
server {
    listen 80;
    server_name stream.yourdomain.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    server_name stream.yourdomain.com;

    ssl_certificate /etc/letsencrypt/live/stream.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/stream.yourdomain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:5000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Disable buffering for low-latency video streaming
        proxy_buffering off;
        proxy_read_timeout 600s;
        proxy_send_timeout 600s;
    }
}
```

---

## 📊 Cloud Hosting vs. Self-Hosting: An Honest Cost Analysis

Users often ask: *"Can I deploy errorrTube on a free cloud tier (such as Render, Vercel, Railway, or Fly.io)?"*

Here is an honest breakdown of why video streaming backends conflict with free cloud tiers:

| Dimension | Free Cloud Tiers (Render, Fly, Railway) | Serverless Platforms (Vercel, Netlify) | Private Self-Hosted (errorrTube Home) |
| :--- | :--- | :--- | :--- |
| **Video Range Streaming** | Severe execution timeouts (usually 30–60s max per request). | Request timeout kills long video streams after 10–15 seconds. | **Unlimited**: Sustains continuous streams for hours. |
| **FFmpeg Transcoding** | Free tiers allocate 0.25–0.5 vCPU; transcoding 1080p/4K crashes due to OOM kills. | Cannot spawn or run persistent FFmpeg background processes. | **Native**: Uses full CPU cores + hardware video acceleration. |
| **Bandwidth Limits** | 50 GB – 100 GB / month cap. Streaming three 4K movies exhausts your entire monthly limit. | Strict edge bandwidth costs; high fees for video egress. | **Unlimited**: Uses your home router bandwidth (\$0 extra). |
| **File Storage** | **Ephemeral**: All local files (`session.json`, `watch_history.json`) are erased on sleep/redeploy. | No local filesystem writes. | **Durable**: Saved safely on local SSD/HDD. |
| **Sleep / Idle** | Free containers go to sleep after 15 min of inactivity; 60s cold start delay. | N/A | **Always Available**: Instant load from local standby. |

**Conclusion**: For personal video streaming, a private self-hosted machine (running locally or accessed remotely via Tailscale) provides a faster, more reliable, and truly \$0 experience compared to restrictive free cloud containers.

If you use any platform with ephemeral storage, mount persistent storage for `DATA_DIR` and keep `TOKEN_ENCRYPTION_KEY` unchanged. Otherwise `accounts.json`, the encrypted owner Drive token, and `.secret.key` can disappear on redeploy, and the owner must reconnect Google Drive every time.

---

## Video Catalog, Watch Pages & Owner Publishing

### Structured catalog
The server keeps a structured catalog in `DATA_DIR/catalog.json`. It is a versioned wrapper with one record per stable Google Drive file ID and a separate `updatedAt` timestamp. A record stores:

- the original Drive filename (`driveName`), MIME type, size, and Drive timestamps;
- the display `title`, its source (`suggested` or `owner`), confidence, and a `titleNeedsReview` flag;
- description, category, tags, and an optional owner thumbnail URL;
- publication status (`published`, `unlisted`, or `draft`) and `publishedAt`;
- added/created/updated/last-seen timestamps, duration, dimensions, folder metadata, subtitles, and access-verification flags.

Drive filenames and file IDs are never changed. Display titles are suggestions derived from filenames, folder names, and embedded media metadata (the extension, resolution, codec, source, and release-group noise are stripped while meaningful titles, years, and episode numbers are preserved). Low-confidence suggestions retain the original filename and are flagged for owner review. There is no required external metadata provider and no silent acceptance of an uncertain title.

The catalog stores metadata only. It does not copy video bytes, does not create another media library, and is not stored in browser storage. Writes are validated, serialized under a lock, written through a temporary file plus rename, and backed up when a corrupt file must be replaced. The legacy thumbnail catalog (`DATA_DIR/video_catalog.json`) remains readable and is migrated into the structured catalog when present.

### Publication status and access
`published`, `unlisted`, and `draft` are **editorial labels**, not a member visibility boundary. Members can see, browse, and play every folder and verified video under the configured shared-library root. The only hidden content is the Drive folder named `multiverse` (folder-name match trims whitespace and ignores case) and everything inside it:

- `published`, `unlisted`, and `draft`: all available to signed-in members in home discovery rows, category browsing, search, related videos, Continue Watching, history, and direct watch URLs.
- Restricted `multiverse`: hidden from members in folder listings, search, home, related videos, and direct folder/video/stream requests. The owner and the accounts in `MULTIVERSE_ALLOWED_EMAILS` still see and play it.

Visibility still requires the existing signed-in session and library access. The catalog never makes a Drive file public, never bypasses the owner-managed library, and never adds an upload or publishing endpoint for members. Unknown or stale Drive IDs remain subject to the existing access checks; catalog records that were only seeded from an unverified legacy list are not treated as proof of access.

### Routes
| Route | Purpose | Access |
| --- | --- | --- |
| `GET /watch/:videoId` | Canonical shareable watch page. The server returns the app shell; the client loads the existing library and opens the page directly on refresh. | Same session and library checks as the library. |
| `GET /api/catalog/watch/:fileId` | Watch-page metadata, a player-ready video record, view count, and related videos. | Signed-in account; restricted multiverse owner-only. |
| `GET /api/catalog/search` | Search/filter across accessible catalog metadata (title, description, category, tags, duration, added date). Supports `page`, `pageSize`, and `sort`. | Signed-in account; restricted multiverse owner-only. |
| `GET /api/catalog/home` | Continue Watching, Recently Added, Popular, Browse by Category, and deterministic For You. | Signed-in account. |
| `GET /api/catalog/stats` | Owner catalog counts and backfill state. | Owner-only. |
| `POST /api/catalog/backfill` | Start an idempotent metadata backfill through the existing owner library listing. | Owner-only. |
| `GET /api/catalog/backfill` | Current backfill progress. | Owner-only. |
| `PUT /api/catalog/:fileId` | Edit whitelisted metadata, thumbnail override, or publication status. | Owner-only. |

The canonical page loads the same authenticated video record the existing player uses, so it keeps the existing byte-range/HLS/transcode selection, watch progress, resume behavior, audio-track switch, and subtitle path. It does not create a second player or expose Drive credentials/private URLs to the browser. Opening a watch page never auto-plays; playback starts only from an explicit Play/card action.

### Owner editing and backfill
In multi-user mode, the owner can open **Settings → Catalog** to see catalog counts, run/supervise a library backfill, review low-confidence titles and unpublished entries, publish or unpublish, and open a watch page. On any watch page the owner can edit the display title, description, category, tags, thumbnail override, publication status, and publication date. Members never see these controls and the server rejects metadata writes from non-owners.

Run the backfill from **Settings → Catalog** (or `POST /api/catalog/backfill`) after deploying. It walks the existing owner library through the authenticated listing path, creates/updates catalog metadata, and can be rerun safely; it never renames, moves, copies, or deletes Drive files. Newly discovered videos follow the same suggestion and verification path during ordinary browsing.

### Backup and migration
Back up the whole `DATA_DIR` while the server is stopped (or use a filesystem-consistent snapshot). At minimum, keep `catalog.json`, `video_catalog.json` (if present), `watch_history.json`, `view_counts.json`, `accounts.json`, `device_sessions.json`, and `.secret.key`. Restore by replacing `DATA_DIR` and starting the server. If `catalog.json` is missing, the server creates it and can seed/migrate from the legacy catalog; if it is corrupt, the server quarantines it with a timestamped `.bak` file before starting clean. No migration rewrites Drive content.

---

## 🧪 Testing & Quality Assurance

The codebase includes server and client checks:

1. **Remote Pairing and Range Checks** (`server/remote_authorization_test.js`):
   - Simulates LAN HTTP and the active HTTPS tunnel, checks host-only link creation, fragment-based links, cookie attributes, same-origin paired status, API and byte-range playback access, independent browser links, rate limiting, link/device revocation, tunnel updates, and server restart behavior.
2. **Pairing Token Unit Checks** (`server/pairing_token_test.js`):
   - Uses a mocked clock to check claims beyond two hours, single use, independent links, finite expiry, global and Telegram per-chat limits, revocation, and fresh-process invalidation.
3. **Shared Library Credential Checks** (`server/test/library_connection_test.js`):
   - Verifies that a later owner login preserves the stored refresh token, that the encrypted token survives a restart with a persistent data directory/key, that a changed key is reported as unusable without leaking secrets, that `invalid_grant` is distinguished from transient token-service failures, that members cannot reconnect the owner library, and that `/api/session` reports the real credential state.
4. **Telegram Bot Checks** (`server/telegram_bot_test.js`):
   - Uses a mocked Telegram API and sends no real messages. Checks approval, private link delivery states, separate device links, and chat revocation.
5. **AI Thumbnail Checks** (`server/test/thumbnail_generation_test.js`):
   - Verifies prompt construction and title sanitization, exact 1920x1080 WebP output, byte/dimension validation, duplicate-title and unusual-ID safety, idempotent retries and force regeneration, transient retry limits, invalid-provider fallback, provider-unavailable behavior, upload/listing observation, resumable backfill, and restart persistence.
6. **Comprehensive Streaming Suite** (`server/comprehensive_test_suite.js`):
   - Verifies video metadata retrieval.
   - Tests path traversal rejection (`HTTP 400`).
   - Verifies deleted / non-existent video handling (`HTTP 404`).
   - Validates expired OAuth token fallback.
   - Tests HTTP 206 partial range streaming and byte-range offsets.
   - Verifies browser client disconnect and socket cleanup without server hangs.
   - Tests OAuth 2.0 authorization URL generation and CSRF state validation.

2. **Edge Test Runner** (`server/edge_test_runner.js`):
   - Tests edge cases including malformed parameters, negative seek offsets, non-numeric timestamps, and malformed JSON payloads.
3. **Remote Authorization & Range Regression** (`server/remote_authorization_test.js`):
   - Simulates an arbitrary HTTPS tunnel hostname and verifies unpaired requests return `401`, paired cookie-only media requests return correct `206` ranges, revoked sessions return `401`, and the internal FFmpeg proxy rejects tunnel traffic.

To execute the multi-account verification and server suites:
```bash
# Multi-account verification suite (OAuth, device sessions, data isolation, Android handoffs)
node server/test/multi_account_e2e_test.js

# Account manager & encryption unit tests
node server/test/crypto_test.js
node server/test/account_manager_test.js
node server/test/migration_test.js

# Client build & check
npm --prefix client run build

# Catalog, watch page, and discovery checks
node server/test/catalog_title_test.js
node server/test/catalog_test.js
node server/test/catalog_backfill_test.js
node server/test/catalog_http_test.js

# Client unit checks
npm --prefix client test

# Native Android unit/lint checks
(cd android-app && ./gradlew testDebugUnitTest lintDebug)
```

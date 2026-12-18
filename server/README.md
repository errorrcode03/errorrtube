# errorrTube Backend Server — Multi-User Architecture

The errorrTube backend is a Node.js/Express video streaming gateway. In multi-user mode it serves one **owner-managed Google Drive catalog** to authenticated accounts while keeping every user’s sessions and personal viewing data separate.

## Account modes

### `ACCOUNT_MODE=multi` (production default)

- **Owner-managed shared library.** The owner connects Google Drive once. The server uses that credential for catalog listing, metadata, thumbnails, subtitles, HLS, audio probes, and byte-range streaming. Regular users never receive the owner’s refresh token, access token, API key, or private Drive URLs.
- **Direct Google identity.** Each user signs in with Google. The server verifies Google’s stable `sub` and `email_verified` email. Client-supplied email, account ID, role, ownership, or invite status is never trusted. Only basic identity scopes (`openid email profile`) are requested from users; users are never asked to grant Drive access.
- **Open or invite registration.** In open registration (`REQUIRE_INVITE=false`, default), anyone with a Google account can sign in directly. The server creates their errorrTube account and session immediately without requiring an invite code, pairing step, or owner approval. When `REQUIRE_INVITE=true`, a valid invitation code is required for non-owner registrations.
- **One-time owner bootstrap.** A fresh install uses `OWNER_EMAIL` (recommended) or `OWNER_BOOTSTRAP_CODE`. Account creation and role assignment happen inside one atomic lock, so concurrent first sign-ins cannot both become owner. Later sign-ins cannot mint or claim admin.
- **Independent sessions.** Every browser/Android login gets a separate 32-byte opaque session token, stored as a SHA-256 hash. The cookie is `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure` on HTTPS. Logout revokes only the current session; users can revoke one session or all other sessions.
- **Private user data.** Favorites, sort/autoplay preferences, watch history, progress, and session lists are account-scoped. Members cannot change the shared library root.
- **Protected media.** All catalog/media/history/admin routes require a validated server session. Members can only open folders and file IDs discovered through authenticated catalog listings.
- **Android handoff.** Google OAuth runs in the system browser/Custom Tabs, never an embedded WebView. The callback contains a single-use handoff plus an app nonce. Android handoffs expire after 60 seconds. `POST /api/auth/handoff/exchange` validates and consumes the handoff before setting the session cookie into the app’s private cookie store.
- **Encryption at rest.** Owner refresh tokens use AES-256-GCM with `TOKEN_ENCRYPTION_KEY` or `DATA_DIR/.secret.key`.

### `ACCOUNT_MODE=single` (legacy compatibility)

- Preserves the original single-user host session (`session.json`).
- Remote devices may use the existing QR/Telegram pairing cookie.
- Pairing is **not** used by multi-user website or Android sign-in and cannot bypass multi-user authentication.

## Required production configuration

```env
NODE_ENV=production
ACCOUNT_MODE=multi
REQUIRE_INVITE=false
PUBLIC_ORIGIN=https://errorrtube.in
ALLOWED_ORIGINS=https://errorrtube.in,https://www.errorrtube.in
GOOGLE_CLIENT_ID=your_web_client_id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=your_web_client_secret
GOOGLE_REDIRECT_URI=https://errorrtube.in/api/auth/google/callback
OWNER_EMAIL=owner@example.com
TOKEN_ENCRYPTION_KEY=replace_with_a_long_random_secret
# Absolute path on durable storage that survives restarts/redeploys.
DATA_DIR=/absolute/path/on/durable/storage
DEFAULT_FOLDER_ID=your_shared_drive_folder_id
```

See [`server/.env.example`](.env.example) for all options. Never commit real secrets.

### AI-generated thumbnails

Set `OPENAI_API_KEY` (server-side only) to enable background 1920x1080 WebP thumbnails. `THUMBNAIL_PROVIDER=auto` uses OpenAI when the key exists; `none` disables generation while keeping the existing Drive/SVG fallback. Listings catalog videos by stable Drive file ID; in multi-user mode only owner listings queue paid generation jobs, while member listings can still add records for a later owner backfill. Run `npm run thumbnails:backfill` (or `node thumbnail/backfill.js`) to process existing cataloged videos; reruns skip already-generated files unless `--force` is supplied. See the root README's “AI-Generated Video Thumbnails” section for the full flow, admin endpoints, retry behavior, and configuration.

### Google Cloud OAuth Consent Screen & Publishing

Create a **Web application** OAuth client in Google Cloud Console:

- Exact authorized JavaScript origin: `https://errorrtube.in`
- Exact authorized redirect URI: `https://errorrtube.in/api/auth/google/callback`
- User sign-in (`openid email profile`, app session cookie) and the owner’s shared Google Drive connection (`Library Source` / `GOOGLE_REFRESH_TOKEN`) are separate flows.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `server/.env` always take precedence over older OAuth values saved in `DATA_DIR/session.json`. If you restore or replace an OAuth client, update both matching env vars and restart the server; if Google rejects the old grant, reconnect owner Google Drive in **Settings → Library Source**.

**Publishing Status:**
- If the OAuth consent screen is in **Testing**, Google restricts sign-ins exclusively to emails listed in **Test users** on the Google Cloud Console.
- For production, publish the app (**OAuth consent screen → Publish App**) so ordinary members are not limited to test users.
- The owner’s library connection requests the Google Drive read-only scope, a sensitive/restricted scope. Google’s OAuth verification and security-review requirements **may apply** to the requested Drive scope even though member logins request only `openid email profile`. Publishing the app does not bypass that review.
- Google documents that refresh tokens issued while an app is in Testing mode expire after seven days when sensitive/restricted scopes are requested. A Drive-scoped app left in Testing can therefore disconnect roughly once a week. Publish the app and complete any required review for production use.
- No refresh token is guaranteed to last forever. Google can revoke or invalidate a grant; the server automatically renews until that happens and then reports one clear owner reconnection state.

## Owner setup

1. Set `OWNER_EMAIL` to the owner’s verified Google email (or set a temporary `OWNER_BOOTSTRAP_CODE`).
2. Start in production. The server refuses to start if multi-user OAuth, the HTTPS public origin, or owner bootstrap configuration is missing.
3. Sign in as the owner. The first account is atomically created with role `owner`.
4. Open **Settings → Library Source** and reconnect the owner Google Drive, or set `GOOGLE_REFRESH_TOKEN` server-side.
   - Only the owner can start this reconnect. Members cannot trigger it or obtain the owner credential.
   - A normal owner login requests identity scopes only and cannot replace the stored library grant. If Google omits `refresh_token` on a later response, the existing token is preserved.
5. Remove any bootstrap code after setup. Never enable `ALLOW_OPEN_OWNER_BOOTSTRAP` in production.

## Invitations

The owner creates invitations under **Settings → Admin & Invites** or with:

```http
POST /api/admin/invites
Content-Type: application/json
Cookie: errorrtube_session=<owner session>

{"maxUses":1,"expiresInHours":168,"allowedEmail":"tester@example.com","note":"Tester"}
```

The response includes `code`, `status`, and a ready-to-share `shareUrl`. The owner can list (`GET /api/admin/invites`) and revoke (`DELETE /api/admin/invites/:code`). Testers open the link, tap **Sign in with Google**, and use their own Google account. No pairing or QR step is required.

## Sessions and account controls

- `POST /api/auth/logout` revokes only the current session. Every signed-in account may use it ("Sign out of this device").
- `GET /api/auth/devices` returns device rows only to the owner/admin. A member response carries just `selfService.currentDeviceSignedIn` and a generic `selfService.otherSessionCount`; device names, types, user agents, IP addresses, session identifiers, and login/last-seen timestamps are never serialized to members.
- `GET /api/admin/accounts/:accountId/sessions` is the owner-only detailed view for a managed account (account summary plus full session rows).
- `POST /api/auth/devices/revoke` and `POST /api/auth/devices/revoke-others` are owner-only in multi-user mode (`403 ADMIN_REQUIRED` for members) and stay scoped to the caller’s own account.
- `POST /api/admin/accounts/status` and `/api/admin/accounts/revoke-sessions` are owner-only. Disabling an account also revokes its sessions, and the owner account cannot be disabled.
- `POST /api/auth/revoke` and `DELETE /api/session` clear the owner’s shared Drive credentials and are owner-only in multi-user mode.

### Watch history and the seven-day view

- `GET /api/history` returns the full stored history for the authenticated account and keeps driving resume/continue-watching. In multi-user mode `req.accountId` selects the bucket; a client-supplied `userEmail` is ignored.
- `GET /api/history/recent` is the read model behind the avatar menu’s **History** screen. It returns distinct file IDs whose stored `updatedAt` is within the rolling seven days before now, newest first, capped at 100 (`truncated: true` when longer). The payload is `{ success, windowDays: 7, since, now, entries, truncated }`; each entry carries `{ id, title, currentTime, duration, progress, watched, updatedAt }`. Responses use `Cache-Control: no-store`.
- The view never deletes or rewrites records. Entries older than seven days remain in `watch_history.json` and in `GET /api/history`, so playback progress and resume behaviour are unchanged.
- `POST /api/history` accepts an optional display-only `title` (trimmed, control characters collapsed, at most 300 characters). Progress fields remain authoritative; a later progress-only update keeps the stored title. Titles are stored per account and returned only to that account.
- For records that predate title persistence, the recent view may resolve a title through the authorized shared-library Drive metadata API (bounded to 24 lookups, four concurrent requests, six-second deadline, five-minute cache). Members only resolve file IDs already discovered in the library; otherwise the client shows an “Untitled video” fallback. Thumbnails are always served by `/api/drive/thumbnail/:id`; no Drive credentials or signed URLs are stored in the browser.

## Structured video catalog, watch pages, and discovery

`server/catalog.js` owns `DATA_DIR/catalog.json` (versioned wrapper, one entry per stable Drive file ID). It stores display metadata separately from Drive: suggested/owner title, title confidence/review flag, description, category/tags, thumbnail override, `published|unlisted|draft` status, publication time, added/created/updated/last-seen times, duration/dimensions, folder metadata, subtitles, and access-verification flags. No video bytes are copied and Drive filenames/IDs are never changed.

Catalog visibility is layered on top of the existing authentication and owner-library checks:

- Members and owners see every entry whose ID was verified through a live library listing/backfill. The restricted `multiverse` folder (name match trims whitespace and ignores case) and every descendant are hidden from members everywhere: folder listings, search, home, related videos, favorite/history cards, and direct folder/video/stream requests.
- `published`, `unlisted`, and `draft` are editorial labels. They do not hide a verified non-restricted video from members in search, home discovery rows, related videos, Continue Watching, or direct watch URLs.
- Status changes never make a Drive file public and never replace `canAccessLibraryFile`/folder checks. Legacy catalog seeds are unverified and do not grant member access.

Routes:

- `GET /api/catalog/watch/:fileId` — watch metadata, player-ready video ID/duration/subtitles, view count, and related videos.
- `GET /api/catalog/search` — title/description/category/tag search with category, duration, added-date filters, sorting, facets, and pagination.
- `GET /api/catalog/home` — Continue Watching, Recently Added, Popular, category counts, and a deterministic For You row based on the viewer's recent categories/tags.
- `GET /api/catalog/stats`, `POST /api/catalog/backfill`, `GET /api/catalog/backfill`, `PUT /api/catalog/:fileId` — owner/admin only; metadata writes accept a whitelist and validate every field.

`/watch/:videoId` is the canonical shareable client route. The SPA shell is served by the existing authenticated server; direct load/refresh reuses the same catalog/watch endpoint and existing player/stream selection. The page itself never auto-plays; Play starts the existing player, which owns byte-range/HLS/transcode selection, watch history, resume, audio tracks, subtitles, and recovery. Navigation to/from the page does not rewrite those systems.

The owner runs a metadata-only backfill from **Settings → Catalog** or `POST /api/catalog/backfill`. The walk lists the existing library through the normal authenticated Drive path, suggests titles from filenames/folders/embedded metadata, flags low-confidence results for review, and is safe to rerun. It never renames, moves, copies, or deletes Drive files. New videos are observed through the same path when the library is listed.

## Persistence and concurrency

Durable JSON files live in `DATA_DIR`:

- `accounts.json`
- `invites.json`
- `device_sessions.json`
- `watch_history.json`
- `catalog.json` (structured metadata, owner edits, publication status)
- `video_catalog.json` (legacy thumbnail catalog, migrated when present)
- `view_counts.json` (qualified view counts used by Popular)
- `session.json` (legacy)
- `.secret.key` (when no `TOKEN_ENCRYPTION_KEY`)

Mutations use `server/txnStore.js`: a cross-process lock plus atomic temp-file rename. Keep the server as a single process; the lock protects against accidental duplicate processes and concurrent requests.

### Backup and restore

Stop the server, copy the entire `DATA_DIR` (including `.secret.key`), then restart. To restore, stop the server and replace `DATA_DIR`. The migration tool creates timestamped backups under `DATA_DIR/backups/`:

```bash
node server/migrate.js --preview
node server/migrate.js --run
node server/migrate.js --rollback
```

### Durable library credential requirements

- Keep `DATA_DIR` on a durable volume that survives restarts and redeploys. Do not use an ephemeral filesystem or a per-instance temp directory.
- Set a stable, private `TOKEN_ENCRYPTION_KEY` and never change it after the owner connects Drive. If you use the generated `DATA_DIR/.secret.key`, back it up and restore it with `DATA_DIR`.
- If multiple instances run, they must share compatible persistent storage for `DATA_DIR` and use the same encryption key. The supported default is a single server instance.
- `GOOGLE_REFRESH_TOKEN` is a server-only alternative for headless deployments. It is never sent to clients, must not be committed, and requires a restart to change.
- If `.secret.key` is lost and `TOKEN_ENCRYPTION_KEY` was not set, the owner refresh token cannot be decrypted. Restore the original key/data or reconnect Google Drive, and revoke old sessions.

### Library connection states

`GET /api/session` reports `libraryState` so clients do not treat a stored encrypted token as a working connection:

- `ready` — credential decrypted and a Drive-scoped access token is available or renewable.
- `temporary_unavailable` — token endpoint network error, rate limit, or 5xx; retry later, no owner reconnect required.
- `owner_reconnect_required` — Google confirmed `invalid_grant`; only the owner can reconnect.
- `credential_unreadable` — stored token cannot be decrypted with the current key; restore the key/data or reconnect.
- `configuration_error` — OAuth client configuration is missing or rejected.
- `not_configured` — no owner Drive credential is stored.

Responses include only a safe state, action, and guidance. Refresh tokens, access tokens, client secrets, ciphertext, and private Drive URLs are never returned to browsers or apps.

## Android flow

1. The app opens `<origin>/api/auth/google?client=android&app_nonce=<nonce>&invite=<optional>` in a Custom Tab/system browser.
2. Google returns to `<origin>/api/auth/google/callback`, which redirects to `errorrtube://auth/callback?handoff=...&app_nonce=...`.
3. The app checks the nonce, calls `POST /api/auth/handoff/exchange`, and writes the returned HttpOnly session cookie into `CookieManager`.
4. `GET /api/session` then shows the signed-in account and shared library. The app supports sign-out, account switching, session-expired recovery, and reconnect.

## Verification

```bash
# Account/session unit tests
node server/test/account_manager_test.js

# Crypto and migration
node server/test/crypto_test.js
node server/test/migration_test.js

# Owner library credential durability and failure-state coverage
node server/test/library_connection_test.js

# Full multi-account OAuth/session/Android handoff suite
node server/test/multi_account_e2e_test.js

# Invite-only security regression suite
node server/test/multi_user_security_test.js

# Seven-day watch history read model, title persistence, and account isolation
node server/test/watch_history_recent_test.js

# Catalog title, persistence, backfill, and HTTP access boundary
node server/test/catalog_title_test.js
node server/test/catalog_test.js
node server/test/catalog_backfill_test.js
node server/test/catalog_http_test.js

# Existing server regression suites
npm --prefix server test
```

The security suite covers atomic owner bootstrap, invite expiry/use limits/email restrictions/replay/revocation, registration without an invite, shared library root permissions, private favorites/preferences, protected media/admin routes, Android handoff nonce binding and replay, and CSRF origin rejection. The library credential suite additionally covers token preservation across later logins, restart persistence, changed/missing encryption keys, `invalid_grant` versus transient token failures, owner-only reconnection, and non-leakage of owner credentials to members.

## External steps the owner must still perform

- Create/configure the Google Cloud OAuth client and exact redirect URIs.
- Publish the OAuth consent screen for production and complete any Google review required for the requested Drive scope. Testing-mode Drive grants can expire after seven days.
- Point DNS for `errorrtube.in` and terminate HTTPS (reverse proxy/tunnel).
- Deploy the built server and `client/dist`.
- Create and protect an Android release keystore.
- Configure any Cloudflare Access or similar perimeter, if desired.

These are not automated by this repository and were not performed here.

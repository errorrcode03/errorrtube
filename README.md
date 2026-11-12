# 🎬 errorrTube - Production Self-Hosted Video Streaming Application

errorrTube is a modern, high-performance video streaming web application designed to stream personal video libraries from Google Drive directly to mobile devices (Android/iOS), smart TVs, laptops, and desktop computers.

Built with **React 19**, **Vite**, **Tailwind CSS**, and a **Node.js Express streaming gateway**, errorrTube provides instant seeking, HTTP 206 byte-range streaming, on-the-fly audio track switching, subtitle extraction, watch progress synchronization, and local network QR pairing.

---

## 📑 Table of Contents

- [Deployment Model & Architecture](#-deployment-model--architecture)
  - [Primary Mode: Private Self-Hosted Deployment](#1-primary-mode-private-single-user-self-hosted-deployment)
  - [Public Multi-User Considerations](#2-public-multi-user-considerations--limitations)
- [Security & Server Hardening](#-security--server-hardening)
- [Streaming Engine & Persistence Architecture](#-streaming-engine--persistence-architecture)
- [Quick Start Guide](#-quick-start-guide)
  - [Windows 1-Click Launch](#windows-1-click-launch)
  - [Manual Node.js Setup](#manual-nodejs-setup)
- [Accessing Away From Home (Tailscale Private VPN)](#-accessing-away-from-home-tailscale-private-vpn)
- [Environment Variables Guide](#-environment-variables-guide)
- [Reverse Proxy & HTTPS (Caddy / Nginx)](#-reverse-proxy--https-caddy--nginx)
- [Cloud Hosting vs. Self-Hosting: An Honest Cost Analysis](#-cloud-hosting-vs-self-hosting-an-honest-cost-analysis)
- [Testing & Quality Assurance](#-testing--quality-assurance)

---

## 🏛️ Deployment Model & Architecture

### 1. Multi-User Mode (`ACCOUNT_MODE=multi`) — Independent User Accounts & Device Logins
errorrTube supports independent user accounts and multi-device sessions across web browsers and the native Android app:

- **Personal Google OAuth Logins**: Each user signs in with their own Google account. No local passwords exist; Google passwords are never collected or stored.
- **Independent Device Sessions**: Each login from a phone, tablet, laptop, or browser gets its own revocable device session cookie (`errorrtube_session`). Logging out of one device leaves other devices unaffected.
- **Account Data & Streaming Isolation**: Library file listing, search, streaming proxying (`/api/stream/:fileId`), metadata, thumbnails, subtitles, and watch histories are strictly isolated per account. In-memory transcode and probe caches are namespaced (`${accountId}:${fileId}`).
- **Encryption at Rest**: Google refresh tokens are stored encrypted using authenticated **AES-256-GCM** with keys derived from `TOKEN_ENCRYPTION_KEY` or server hardware secrets.
- **Invite-Only Registration & Admin Controls**: First user to connect is assigned the `owner` (admin) role. Subsequent registrations require invite links created by the owner. Owners can manage users, disable accounts, and revoke device sessions.
- **Android App Return**: OAuth runs in the system browser / Custom Tab (avoiding Google's WebView block), returning via an intent deep link (`errorrtube://auth/callback?handoff=...`) with a short-lived (60s) single-use handoff code exchanged server-side for an HttpOnly cookie in Android's `CookieManager`.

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
| `data/watch_history.json` | **Durable** | Video playback timestamps, duration, progress percentages, and watched status. |
| `data/device_sessions.json` | **Durable, seven-day device sessions** | Hashed device-cookie sessions; paired devices can be revoked from the host's Stream on Mobile panel. |
| `data/media_cache.json` | **Ephemeral** | FFprobe audio/video stream layout cache (rebuilt on-the-fly if missing). |

The directory is configurable using the `DATA_DIR` environment variable (defaults to `./data/`).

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
- The changing Quick Tunnel hostname cannot be reliably pre-registered as a permanent Google OAuth origin or redirect URI. Sign in on the host PC, then pair remote browsers with the one-time QR flow. For direct remote OAuth, configure a stable named tunnel and register its exact HTTPS **Authorized JavaScript origin** and server callback **Authorized redirect URI** in Google Cloud. Google-origin and redirect validation must not be disabled or bypassed.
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
| `NODE_ENV` | `development` | Set to `production` to activate strict CORS checks. |
| `ACCOUNT_MODE` | `single` | Account architecture: `multi` for independent user accounts & device logins; `single` for legacy shared session. |
| `TOKEN_ENCRYPTION_KEY` | *Auto-generated* | 32-byte secret for AES-256-GCM refresh token encryption at rest. |
| `REQUIRE_INVITE` | `true` | When true in multi-user mode, new accounts require an invite link created by the owner. |
| `DATA_DIR` | `./data` | Custom durable data directory for session, accounts, and watch history files. |
| `DEFAULT_FOLDER_ID` | *Sample Folder* | The Google Drive folder ID containing your video library. |
| `GOOGLE_CLIENT_ID` | *Optional* | Your Google OAuth 2.0 Web Client ID. |
| `GOOGLE_CLIENT_SECRET` | *Optional* | Your Google OAuth 2.0 Client Secret (keeps tokens renewed 24/7). |
| `GOOGLE_REFRESH_TOKEN` | *Optional* | Pre-generated Google OAuth refresh token for headless operation. |
| `GOOGLE_API_KEY` | *Optional* | Google Cloud API key for public "anyone with link" Drive folders. |
| `ADMIN_TOKEN` | *Empty* | Secret bearer token required to modify settings or revoke sessions. |
| `CLOUDFLARE_URL` | *Empty* | Current HTTPS hostname for a separately managed stable tunnel; Quick Tunnel startup registers its current URL automatically. |
| `TELEGRAM_BOT_TOKEN` | *Empty* | Telegram bot token (keep private; enables long polling and delivery). |
| `TELEGRAM_ADMIN_CHAT_ID` | *Empty* | Owner's numeric Telegram chat ID (legacy alias `TELEGRAM_CHAT_ID` supported). |
| `ALLOWED_ORIGINS` | *Empty* | Comma-separated list of extra web origins allowed in production. |
| `MAX_CONCURRENT_TRANSCODES` | `3` | Maximum simultaneous FFmpeg transcoding streams. |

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

---

## 🧪 Testing & Quality Assurance

The codebase includes server and client checks:

1. **Remote Pairing and Range Checks** (`server/remote_authorization_test.js`):
   - Simulates LAN HTTP and the active HTTPS tunnel, checks host-only link creation, fragment-based links, cookie attributes, same-origin paired status, API and byte-range playback access, independent browser links, rate limiting, link/device revocation, tunnel updates, and server restart behavior.
2. **Pairing Token Unit Checks** (`server/pairing_token_test.js`):
   - Uses a mocked clock to check claims beyond two hours, single use, independent links, finite expiry, global and Telegram per-chat limits, revocation, and fresh-process invalidation.
3. **Telegram Bot Checks** (`server/telegram_bot_test.js`):
   - Uses a mocked Telegram API and sends no real messages. Checks approval, private link delivery states, separate device links, and chat revocation.
4. **Comprehensive Streaming Suite** (`server/comprehensive_test_suite.js`):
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
```

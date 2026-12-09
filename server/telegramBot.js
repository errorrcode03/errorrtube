const https = require('https');
const storage = require('./storage');
const processLock = require('./processLock');

function sanitizeError(msg, botToken) {
  if (!msg) return '';
  let str = String(msg);
  if (botToken) str = str.replaceAll(botToken, '[REDACTED]');
  return str.replace(/\b\d+:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
}

function isRecoverableApiError(response) {
  if (!response) return true;
  const code = response.error_code;
  const desc = String(response.description || response.error || '').toLowerCase();
  if (code === 401 || code === 404 || desc.includes('unauthorized') || desc.includes('not found') || desc.includes('token invalid')) {
    return false;
  }
  return true;
}

class TelegramBotEngine {
  constructor({ storageAdapter = storage, logger = console, lockManager = processLock } = {}) {
    this.storage = storageAdapter;
    this.logger = logger;
    this.lockManager = lockManager;
    this.botToken = '';
    this.adminChatId = '';
    this.botUsername = '';
    this.botName = 'errorrTube Bot';
    this.subscribers = new Map();
    this.callbacks = {};
    this.initialized = false;
    this.isPolling = false;
    this.startPromise = null;
    this.pollPromise = null;
    this.pollAbortController = null;
    this.lastUpdateId = 0;
    this.lastBroadcastUrl = '';
    this.failedChatIds = new Set();
    this._saveTimer = null;
    this.lastApiError = null;
    this.lastConflictTime = null;
    this.conflictCount = 0;
    this.ownsLock = false;
    this.lastStatusReason = null;
    this.lastSuccessfulPollAt = null;
    this._lastStartRecoverable = false;
  }

  init({ botToken, adminChatId, getLocalIp, getPort, getActiveCloudflareUrl, getPublicOrigin, isOpenRegistration, isMultiUser, createPairingToken, revokeTelegramChat, revokeTelegramPairingTokens, getDeviceCount } = {}) {
    if (this.initialized) return Boolean(this.botToken);
    this.initialized = true;
    this.botToken = String(botToken || process.env.TELEGRAM_BOT_TOKEN || '').trim();
    this.adminChatId = String(adminChatId || process.env.TELEGRAM_ADMIN_CHAT_ID || process.env.TELEGRAM_CHAT_ID || '').trim();
    this.callbacks = {
      getLocalIp: getLocalIp || (() => '127.0.0.1'),
      getPort: getPort || (() => 5000),
      getActiveCloudflareUrl: getActiveCloudflareUrl || (() => null),
      getPublicOrigin: getPublicOrigin || (() => (process.env.PUBLIC_ORIGIN || '').trim().replace(/\/+$/, '')),
      isOpenRegistration: isOpenRegistration || (() => false),
      isMultiUser: isMultiUser || (() => false),
      createPairingToken: createPairingToken || (() => null),
      revokeTelegramChat: revokeTelegramChat || (() => {}),
      revokeTelegramPairingTokens: revokeTelegramPairingTokens || (() => {}),
      getDeviceCount: getDeviceCount || (() => 0)
    };

    try {
      const saved = this.storage.loadTelegramSubscribers() || {};
      for (const [id, item] of Object.entries(saved)) {
        const isOwner = String(id) === this.adminChatId;
        this.subscribers.set(String(id), {
          id: String(id),
          firstName: item.firstName || (isOwner ? 'Owner' : 'Subscriber'),
          username: item.username || '',
          addedAt: item.addedAt || Date.now(),
          lastSeenAt: item.lastSeenAt || 0,
          initiated: Boolean(item.initiated),
          approved: isOwner || item.approved === true,
          revoked: Boolean(item.revoked),
          isOwner
        });
      }
    } catch (err) {
      this.logger.warn('[TelegramBot] Could not load subscriber approvals:', err.message);
    }

    if (this.adminChatId) {
      const owner = this.subscribers.get(this.adminChatId) || {};
      this.subscribers.set(this.adminChatId, {
        id: this.adminChatId,
        firstName: owner.firstName || 'Owner',
        username: owner.username || '',
        addedAt: owner.addedAt || Date.now(),
        lastSeenAt: owner.lastSeenAt || 0,
        initiated: Boolean(owner.initiated),
        approved: true,
        revoked: false,
        isOwner: true
      });
      this.saveSubscribersDebounced();
    }

    if (!this.botToken) {
      this.logger.warn('[TelegramBot] Missing TELEGRAM_BOT_TOKEN; Telegram notifications and polling are disabled.');
      return false;
    }
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(this.botToken)) {
      this.logger.error('[TelegramBot] TELEGRAM_BOT_TOKEN format is invalid; check the BotFather token without printing it.');
      return false;
    }
    if (!this.adminChatId) {
      this.logger.warn('[TelegramBot] TELEGRAM_ADMIN_CHAT_ID (or legacy TELEGRAM_CHAT_ID) is missing; subscriber approval commands will be unavailable.');
    }
    return true;
  }

  saveSubscribers() {
    try {
      this.storage.saveTelegramSubscribers(Object.fromEntries(this.subscribers.entries()));
    } catch (err) {
      this.logger.warn('[TelegramBot] Could not save subscriber approvals:', err.message);
    }
  }

  saveSubscribersDebounced() {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.saveSubscribers(), 200);
    this._saveTimer.unref?.();
  }

  _acquireLock() {
    if (this.ownsLock) {
      return { acquired: true, pid: process.pid };
    }
    const res = this.lockManager?.acquirePollerLock?.() || { acquired: false, reason: 'no_lock_manager' };
    if (res && res.acquired) {
      this.ownsLock = true;
    }
    return res;
  }

  _releaseLock() {
    if (!this.ownsLock) return;
    this.ownsLock = false;
    try {
      this.lockManager?.releasePollerLock?.();
    } catch (err) {
      this.logger.warn('[TelegramBot] Could not release poller lock:', err.message);
    }
  }

  callApi(method, payload = {}, { signal } = {}) {
    if (!this.botToken) return Promise.resolve({ ok: false, error: 'Telegram bot is not configured' });
    return new Promise((resolve) => {
      const postData = JSON.stringify(payload);
      const req = https.request({
        hostname: 'api.telegram.org',
        port: 443,
        path: `/bot${this.botToken}/${method}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) },
        timeout: method === 'getUpdates' ? 26000 : 15000,
        signal
      }, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed.description === 'string') {
              parsed.description = sanitizeError(parsed.description, this.botToken);
            }
            if (parsed.ok) {
              this.lastApiError = null;
            } else {
              this.lastApiError = sanitizeError(parsed.description || parsed.error || `HTTP ${res.statusCode}`, this.botToken);
            }
            resolve(parsed);
          } catch {
            const errStr = `Invalid HTTP ${res.statusCode} response from Telegram`;
            this.lastApiError = errStr;
            resolve({ ok: false, error: errStr });
          }
        });
      });
      req.on('timeout', () => {
        this.lastApiError = 'Telegram request timed out';
        req.destroy(new Error('Telegram request timed out'));
      });
      req.on('error', err => {
        const sanitizedMsg = err.name === 'AbortError' ? 'Request cancelled' : sanitizeError(err.message, this.botToken);
        if (err.name !== 'AbortError') {
          this.lastApiError = sanitizedMsg;
        }
        resolve({ ok: false, error: sanitizedMsg });
      });
      req.end(postData);
    });
  }

  async start(options = {}) {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(this.botToken)) return false;
    if (this.isPolling) return true;
    if (this.startPromise) return this.startPromise;

    const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts > 0 ? options.maxAttempts : 3;
    const initialDelay = Number.isFinite(options.initialDelayMs) && options.initialDelayMs >= 0 ? options.initialDelayMs : 1000;
    const maxDelay = Number.isFinite(options.maxDelayMs) && options.maxDelayMs >= initialDelay ? options.maxDelayMs : 5000;
    const factor = Number.isFinite(options.backoffFactor) && options.backoffFactor >= 1 ? options.backoffFactor : 2;

    this.startPromise = (async () => {
      let currentDelay = initialDelay;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const started = await this.startOnce();
        if (started) return true;
        if (this.isPolling) return true;

        if (!this._lastStartRecoverable || attempt >= maxAttempts) {
          break;
        }

        this.logger.warn(`[TelegramBot] Startup attempt ${attempt}/${maxAttempts} failed (${this.lastApiError || 'recoverable error'}). Retrying in ${currentDelay}ms...`);
        await this.sleep(currentDelay);
        currentDelay = Math.min(maxDelay, Math.round(currentDelay * factor));
      }
      return false;
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async startOnce() {
    if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(this.botToken)) {
      this.lastStatusReason = 'token_invalid';
      this.lastApiError = 'TELEGRAM_BOT_TOKEN format is invalid';
      this._lastStartRecoverable = false;
      return false;
    }

    if (this.isPolling) {
      this._lastStartRecoverable = false;
      return true;
    }

    // Acquire cooperative poller lock
    const pollerLock = this._acquireLock();
    if (!pollerLock || !pollerLock.acquired) {
      this.lastConflictTime = Date.now();
      this.lastStatusReason = 'another_process_polling';
      const existingPid = pollerLock?.existingPid || 'unknown';
      this.lastApiError = `Another errorrTube process (PID ${existingPid}) holds the polling lock`;
      this.logger.warn(`[TelegramBot] Another errorrTube process (PID ${existingPid}) holds the polling lock. Skipping duplicate listener in PID ${process.pid}.`);
      this._lastStartRecoverable = false;
      return false;
    }

    try {
      const webhook = await this.callApi('getWebhookInfo');
      if (!webhook.ok) {
        const err = webhook.description || webhook.error || 'API error';
        this.logger.error(`[TelegramBot] Could not check webhook configuration (${err}).`);
        this.lastStatusReason = 'webhook_check_failed';
        this.lastApiError = `Could not check webhook configuration: ${err}`;
        this._lastStartRecoverable = isRecoverableApiError(webhook);
        return false;
      }
      if (webhook.result?.url) {
        this.logger.error('[TelegramBot] A Telegram webhook is configured; long polling cannot run simultaneously. Remove the webhook with deleteWebhook or switch this app to webhook mode.');
        this.lastStatusReason = 'webhook_configured';
        this.lastApiError = 'A Telegram webhook is configured; long polling cannot run simultaneously.';
        this._lastStartRecoverable = false;
        return false;
      }

      const me = await this.callApi('getMe');
      if (!me.ok || !me.result) {
        const err = me.description || me.error || 'API error';
        this.logger.error(`[TelegramBot] Bot authentication failed (${err}). Verify TELEGRAM_BOT_TOKEN in Telegram BotFather settings.`);
        this.lastStatusReason = 'auth_failed';
        this.lastApiError = `Bot authentication failed: ${err}`;
        this._lastStartRecoverable = isRecoverableApiError(me);
        return false;
      }

      this.botUsername = me.result.username || '';
      this.botName = me.result.first_name || 'errorrTube Bot';
      this.isPolling = true;
      this.conflictCount = 0;
      this.lastConflictTime = null;
      this.lastStatusReason = 'polling';
      this.lastSuccessfulPollAt = Date.now();
      this.lastApiError = null;
      this._lastStartRecoverable = false;
      this.logger.log(`[TelegramBot] Verified @${this.botUsername || 'bot'}; starting one long-polling listener (PID ${process.pid}).`);
      this.pollPromise = this.pollLoop();
      return true;
    } catch (err) {
      this.logger.error(`[TelegramBot] Unexpected startup error: ${err.message}`);
      this.lastStatusReason = 'startup_exception';
      this.lastApiError = `Startup exception: ${err.message}`;
      this._lastStartRecoverable = true;
      return false;
    } finally {
      if (!this.isPolling) {
        this._releaseLock();
      }
    }
  }

  async stop() {
    this.isPolling = false;
    this.lastStatusReason = 'stopped';
    try {
      this.pollAbortController?.abort();
    } catch {}
    this._releaseLock();
    if (this.pollPromise) {
      try {
        await this.pollPromise;
      } catch {}
    }
    this.pollPromise = null;
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
      this.saveSubscribers();
    }
  }

  async pollLoop() {
    try {
      while (this.isPolling) {
        this.pollAbortController = new AbortController();
        const response = await this.callApi('getUpdates', {
          offset: this.lastUpdateId ? this.lastUpdateId + 1 : 0,
          timeout: 20,
          allowed_updates: ['message']
        }, { signal: this.pollAbortController.signal });
        if (!this.isPolling) break;

        if (response.ok && Array.isArray(response.result)) {
          this.conflictCount = 0;
          this.lastConflictTime = null;
          this.lastSuccessfulPollAt = Date.now();
          this.lastApiError = null;
          this.lastStatusReason = 'polling';
          for (const update of response.result) {
            this.lastUpdateId = Math.max(this.lastUpdateId, update.update_id || 0);
            if (update.message) {
              try {
                await this.handleIncomingMessage(update.message);
              } catch (msgErr) {
                this.logger.error(`[TelegramBot] Error handling message ${update.message.message_id || 'unknown'}:`, msgErr.message);
              }
            }
          }
          continue;
        }

        if (response.error === 'Request cancelled') continue;

        if (response.error_code === 409 || /conflict/i.test(response.description || '')) {
          this.lastConflictTime = Date.now();
          this.conflictCount = (this.conflictCount || 0) + 1;
          this.lastStatusReason = 'polling_conflict';
          this.lastApiError = 'Telegram polling conflict (HTTP 409). Another poller or webhook is active.';
          if (this.conflictCount <= 3) {
            this.logger.warn(`[TelegramBot] Telegram polling conflict (HTTP 409). Backing off 10s before retry (${this.conflictCount}/3)...`);
            await this.sleep(10000);
            continue;
          }
          this.logger.error('[TelegramBot] Persistent Telegram polling conflict (HTTP 409). Another poller or webhook is active; stopping polling listener.');
          this.isPolling = false;
          break;
        }

        if (response.error_code === 429) {
          const seconds = Math.max(1, Number(response.parameters?.retry_after) || 5);
          this.logger.warn(`[TelegramBot] Telegram rate limit reached; retrying after ${seconds} seconds.`);
          await this.sleep(seconds * 1000);
          continue;
        }

        if (response.error_code === 401 || response.error_code === 404) {
          this.logger.error(`[TelegramBot] Telegram token invalidated or revoked (${response.description || 'Unauthorized'}). Stopping poller.`);
          this.lastStatusReason = 'auth_revoked';
          this.lastApiError = response.description || 'Unauthorized';
          this.isPolling = false;
          break;
        }

        const safeErr = response.description || response.error || 'API error';
        this.lastApiError = safeErr;
        this.logger.warn(`[TelegramBot] Long polling failed (${safeErr}); retrying in 5 seconds.`);
        await this.sleep(5000);
      }
    } catch (unexpectedErr) {
      this.logger.error('[TelegramBot] Unexpected exception in poll loop:', unexpectedErr.message);
      this.lastStatusReason = 'poll_loop_exception';
      this.lastApiError = sanitizeError(`Poll loop exception: ${unexpectedErr.message}`, this.botToken);
    } finally {
      this.isPolling = false;
      this._releaseLock();
      if (!this.lastStatusReason || this.lastStatusReason === 'polling') {
        this.lastStatusReason = 'stopped';
      }
    }
  }

  sleep(ms) {
    return new Promise(resolve => {
      setTimeout(resolve, ms);
    });
  }

  parseCommand(text) {
    const trimmed = String(text || '').trim();
    const match = trimmed.match(/^\/(\w+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
    if (!match) {
      if (!trimmed) return null;
      const lower = trimmed.toLowerCase();
      if (lower === 'start') return { name: 'start', args: '' };
      if (['link', 'pair', 'wifi', 'remote', 'links', 'stream', 'play'].includes(lower)) return { name: 'link', args: '' };
      if (lower === 'status') return { name: 'status', args: '' };
      if (lower === 'help' || lower === 'info' || lower === 'hi' || lower === 'hello') return { name: 'help', args: '' };
      if (lower === 'stop') return { name: 'stop', args: '' };
      return { name: 'help', args: '' };
    }
    if (match[2] && this.botUsername && match[2].toLowerCase() !== this.botUsername.toLowerCase()) return null;
    return { name: match[1].toLowerCase(), args: (match[3] || '').trim() };
  }

  async handleIncomingMessage(msg) {
    if (!msg?.chat || msg.chat.type !== 'private') return;
    const chatId = String(msg.chat.id);
    const user = msg.from || msg.chat;
    const firstName = user.first_name || 'Telegram user';
    const username = user.username || '';
    const command = this.parseCommand(msg.text);
    if (!command) return;

    const isOwner = Boolean(this.adminChatId && chatId === this.adminChatId);
    const existing = this.subscribers.get(chatId) || {};
    const subscriber = {
      id: chatId,
      firstName,
      username,
      addedAt: existing.addedAt || Date.now(),
      lastSeenAt: Date.now(),
      initiated: true,
      approved: isOwner || existing.approved === true,
      revoked: isOwner ? false : Boolean(existing.revoked),
      isOwner
    };
    this.subscribers.set(chatId, subscriber);
    this.saveSubscribersDebounced();

    if (isOwner && ['approve', 'revoke', 'remove', 'subscribers'].includes(command.name)) {
      await this.handleAdminCommand(chatId, command);
      return;
    }

    if (command.name === 'start') {
      if (isOwner) {
        await this.sendOwnerWelcome(chatId, firstName);
      } else if (this.isPermanentWebsiteMode()) {
        await this.sendWebsiteLink(chatId, firstName);
      } else if (subscriber.approved && !subscriber.revoked) {
        await this.sendFreshPairingLink(chatId, firstName);
      } else {
        await this.sendToChat(chatId, `👋 <b>Access Request Submitted</b>\n\nYour access request was sent to the server owner. Once approved, you can request a private one-use pairing link with /link.\n\nYour Chat ID: <code>${escapeHtml(chatId)}</code>\nSend /help for bot commands.`);
        await this.notifyOwnerOfRequest(subscriber);
      }
      return;
    }

    if (command.name === 'stop') {
      subscriber.approved = false;
      subscriber.revoked = true;
      this.callbacks.revokeTelegramChat(chatId);
      this.saveSubscribersDebounced();
      await this.sendToChat(chatId, 'Streaming-link access has been revoked. Contact the owner to request approval again.');
      return;
    }

    if (command.name === 'link' || command.name === 'pair') {
      if (this.isPermanentWebsiteMode()) {
        await this.sendWebsiteLink(chatId, firstName);
        return;
      }
      if (!subscriber.approved || subscriber.revoked) {
        await this.sendToChat(chatId, 'This bot is private. Send /start to request approval from the owner; links are issued only after approval.');
        return;
      }
      await this.sendFreshPairingLink(chatId, firstName);
      return;
    }

    if (!subscriber.approved || subscriber.revoked) {
      if (!this.isPermanentWebsiteMode()) {
        await this.sendToChat(chatId, 'This bot is private. Send /start to request approval from the owner; links are issued only after approval.');
        return;
      }
    }

    if (command.name === 'status') await this.sendServerStatus(chatId);
    else if (command.name === 'help') await this.sendHelp(chatId, firstName);
    else await this.sendHelp(chatId, firstName);
  }

  async sendOwnerWelcome(chatId, firstName) {
    if (this.isPermanentWebsiteMode()) {
      const { websiteUrl } = this.getBaseUrls();
      const primaryUrl = websiteUrl || 'https://errorrtube.in';
      const apkUrl = `${primaryUrl.replace(/\/+$/, '')}/errorrtube.apk`;

      const message = `👑 <b>Welcome, errorrTube Owner (${escapeHtml(firstName)})!</b>\n\n` +
        `Your errorrTube Telegram bot is active.\n\n` +
        `🌐 <b>Permanent Website:</b>\n` +
        `<a href="${escapeHtml(primaryUrl)}">${escapeHtml(primaryUrl)}</a>\n\n` +
        `📱 <b>Android APK:</b>\n` +
        `<a href="${escapeHtml(apkUrl)}">${escapeHtml(apkUrl)}</a>\n\n` +
        `Users can stream from anywhere on mobile data or Wi-Fi without LAN or pairing.\n\n` +
        `When users type <code>/link</code>, they will automatically receive the permanent website link.\n\n` +
        `<b>Commands:</b>\n` +
        `• <code>/link</code> — Get website link\n` +
        `• <code>/status</code> — Server status\n` +
        `• <code>/subscribers</code> — View subscribers list`;

      await this.sendToChat(chatId, message);
      return;
    }

    const links = this.createRecipientLinks(chatId);
    const wifiUrl = links?.wifiUrl || this.getBaseUrls().lanUrl;
    const remoteUrl = links?.remoteUrl || this.getBaseUrls().remoteUrl || 'Tunnel offline';
    const primaryUrl = links?.remoteUrl || links?.wifiUrl || wifiUrl;

    const message = `👑 <b>Welcome, errorrTube Owner (${escapeHtml(firstName)})!</b>\n\n` +
      `Your private bot chat is active. You will receive automatic access requests and link delivery notifications here.\n\n` +
      `• WiFi : "${wifiUrl}"\n` +
      `• Remote : "${remoteUrl}"\n\n` +
      `<a href="${escapeHtml(primaryUrl)}">Open errorrTube (Owner Device)</a>\n\n` +
      `<b>Owner Admin Commands:</b>\n` +
      `• <code>/subscribers</code> — View pending access requests & approved chats\n` +
      `• <code>/approve CHAT_ID</code> — Approve a recipient\n` +
      `• <code>/revoke CHAT_ID</code> — Revoke recipient access\n` +
      `• <code>/link</code> — Generate a fresh pairing link\n` +
      `• <code>/status</code> — Server & tunnel status`;

    await this.sendToChat(chatId, message);

    const pending = [...this.subscribers.values()].filter(s => s.initiated && !s.approved && !s.revoked);
    if (pending.length > 0) {
      const pendingList = pending.map(p => `• <b>${escapeHtml(p.firstName)}</b>${p.username ? ` (@${escapeHtml(p.username)})` : ''} — <code>${escapeHtml(p.id)}</code>`).join('\n');
      await this.sendToChat(chatId, `🔔 <b>Pending Access Requests (${pending.length}):</b>\n${pendingList}\n\nTo approve, send: <code>/approve CHAT_ID</code>`);
    }
  }

  async notifyOwnerOfRequest(subscriber) {
    const owner = this.subscribers.get(this.adminChatId);
    if (!this.adminChatId || !owner?.initiated) return;
    const name = escapeHtml(subscriber.firstName);
    const username = subscriber.username ? ` (@${escapeHtml(subscriber.username)})` : '';
    await this.sendToChat(this.adminChatId, `🔔 <b>New Access Request</b>\nFrom: <b>${name}</b>${username}\nChat ID: <code>${escapeHtml(subscriber.id)}</code>\n\nTo approve, send: <code>/approve ${escapeHtml(subscriber.id)}</code>\nOr review all with <code>/subscribers</code>.`);
  }

  async handleAdminCommand(ownerId, command) {
    if (command.name === 'subscribers') {
      const lines = [...this.subscribers.values()].map(s => `${s.approved && !s.revoked ? '✅ approved' : (s.revoked ? '⛔ revoked' : '🕒 pending')} — ${escapeHtml(s.firstName)}${s.username ? ` (@${escapeHtml(s.username)})` : ''} — <code>${escapeHtml(s.id)}</code>`);
      await this.sendToChat(ownerId, `<b>Telegram access list</b>\n${lines.join('\n') || 'No chats yet.'}\n\nCommands: <code>/approve CHAT_ID</code>, <code>/revoke CHAT_ID</code>, <code>/remove CHAT_ID</code>.`);
      return;
    }

    const targetId = command.args.split(/\s+/)[0];
    if (!targetId || !/^[-]?\d+$/.test(targetId) || targetId === this.adminChatId) {
      await this.sendToChat(ownerId, `Usage: <code>/${command.name} CHAT_ID</code> (not the owner chat).`);
      return;
    }
    const target = this.subscribers.get(targetId);
    if (!target) {
      await this.sendToChat(ownerId, 'That chat has not started the bot. The recipient must initiate a private chat first.');
      return;
    }
    if (command.name === 'approve') {
      target.approved = true;
      target.revoked = false;
      this.subscribers.set(targetId, target);
      this.saveSubscribersDebounced();
      await this.sendToChat(ownerId, `Approved ${escapeHtml(target.firstName)} (<code>${escapeHtml(targetId)}</code>). They can now request a private pairing link with /link.`);
      await this.sendToChat(targetId, '🎉 <b>Access Approved!</b> The owner approved your access. Send /link to request your private, one-use pairing link.');
      return;
    }
    target.approved = false;
    target.revoked = true;
    this.callbacks.revokeTelegramChat(targetId);
    this.subscribers.set(targetId, target);
    this.saveSubscribersDebounced();
    if (command.name === 'remove') this.subscribers.delete(targetId);
    this.saveSubscribersDebounced();
    await this.sendToChat(ownerId, `Revoked access for ${escapeHtml(target.firstName)} (<code>${escapeHtml(targetId)}</code>). Existing unclaimed links and Telegram-issued device sessions were revoked.`);
    if (command.name === 'revoke') await this.sendToChat(targetId, 'Your streaming-link access has been revoked by the owner.');
  }

  approveSubscriber(chatId) {
    const target = this.subscribers.get(String(chatId));
    if (!target) return { success: false, error: 'Subscriber not found' };
    target.approved = true;
    target.revoked = false;
    this.subscribers.set(String(chatId), target);
    this.saveSubscribersDebounced();
      void this.sendToChat(target.id, '🎉 <b>Access Approved!</b> The owner has approved your errorrTube access. Send /link or /pair to receive a private one-use pairing link.');
    return { success: true, subscriber: target };
  }

  revokeSubscriber(chatId) {
    const target = this.subscribers.get(String(chatId));
    if (!target) return { success: false, error: 'Subscriber not found' };
    target.approved = false;
    target.revoked = true;
    this.callbacks.revokeTelegramChat(target.id);
    this.subscribers.set(String(chatId), target);
    this.saveSubscribersDebounced();
    void this.sendToChat(target.id, 'Your streaming-link access has been revoked by the owner.');
    return { success: true, subscriber: target };
  }

  approvedRecipients() {
    return [...this.subscribers.values()].filter(s => s.initiated && s.approved && !s.revoked);
  }

  createRecipientLinks(chatId, remoteUrlOverride = null) {
    const pairCode = this.callbacks.createPairingToken(null, {
      chatId,
      source: 'telegram',
      maxUses: 1
    });
    if (!pairCode) return null;
    const { lanUrl, remoteUrl } = this.getBaseUrls();
    const effectiveRemote = remoteUrlOverride ? remoteUrlOverride.replace(/\/+$/, '') + '/' : remoteUrl;

    const wifiUrlObj = new URL(lanUrl);
    wifiUrlObj.hash = new URLSearchParams({ pair: pairCode, network: 'lan' }).toString();

    let remoteUrlObj = null;
    if (effectiveRemote) {
      remoteUrlObj = new URL(effectiveRemote);
      remoteUrlObj.hash = new URLSearchParams({ pair: pairCode, network: 'remote' }).toString();
    }

    return {
      pairCode,
      wifiUrl: wifiUrlObj.toString(),
      remoteUrl: remoteUrlObj ? remoteUrlObj.toString() : null
    };
  }

  isPermanentWebsiteMode() {
    const origin = (this.callbacks.getPublicOrigin ? this.callbacks.getPublicOrigin() : (process.env.PUBLIC_ORIGIN || '')).trim().replace(/\/+$/, '');
    const isMulti = this.callbacks.isMultiUser ? this.callbacks.isMultiUser() : false;
    const isOpen = this.callbacks.isOpenRegistration ? this.callbacks.isOpenRegistration() : false;
    return Boolean(origin && (isMulti || isOpen));
  }

  getBaseUrls() {
    const localIp = this.callbacks.getLocalIp();
    const port = this.callbacks.getPort();
    const publicOrigin = (this.callbacks.getPublicOrigin ? this.callbacks.getPublicOrigin() : (process.env.PUBLIC_ORIGIN || '')).trim().replace(/\/+$/, '');
    const cloudflareUrl = this.callbacks.getActiveCloudflareUrl();

    let remoteUrl = null;
    if (publicOrigin && this.isPermanentWebsiteMode()) {
      remoteUrl = `${publicOrigin}/`;
    } else if (cloudflareUrl) {
      remoteUrl = `${cloudflareUrl.replace(/\/+$/, '')}/`;
    }

    return {
      lanUrl: `http://${localIp}:${port}/`,
      remoteUrl,
      websiteUrl: (publicOrigin && this.isPermanentWebsiteMode()) ? publicOrigin : (cloudflareUrl ? cloudflareUrl.replace(/\/+$/, '') : `http://${localIp}:${port}`)
    };
  }

  async sendWebsiteLink(chatId, firstName) {
    const { websiteUrl } = this.getBaseUrls();
    const primaryUrl = websiteUrl || 'https://errorrtube.in';
    const apkUrl = `${primaryUrl.replace(/\/+$/, '')}/errorrtube.apk`;

    const message = `🎬 <b>errorrTube Streaming Website</b>\n\n` +
      `Hi <b>${escapeHtml(firstName)}</b>! Here is the link to access errorrTube:\n\n` +
      `🌐 <b>Website:</b>\n` +
      `<a href="${escapeHtml(primaryUrl)}">${escapeHtml(primaryUrl)}</a>\n\n` +
      `📱 <b>Android App:</b>\n` +
      `<a href="${escapeHtml(apkUrl)}">Download APK</a>\n\n` +
      `Sign in directly with your Google account to access the library. Each user gets their own private watch history and progress!`;

    return this.sendToChat(chatId, message);
  }

  async sendFreshPairingLink(chatId, firstName) {
    const links = this.createRecipientLinks(chatId);
    if (!links) return this.sendToChat(chatId, 'Could not create a pairing link. Check server configuration and try again.');
    const primaryUrl = links.remoteUrl || links.wifiUrl;
    const message = `🔐 <b>Private, one-use pairing link for ${escapeHtml(firstName)}</b>\n\n` +
      `• WiFi : "${links.wifiUrl}"\n` +
      `• Remote : "${links.remoteUrl || 'Tunnel offline'}"\n\n` +
      `<a href="${escapeHtml(primaryUrl)}">Open errorrTube and pair this browser</a>\n\n` +
      `It can pair one browser profile once; use either the WiFi or Remote address, not both. Claim it in the same browser you will use for playback. Anyone who gets an unused link could claim it first, so do not forward it.\n` +
      `After pairing, that browser's device session lasts 7 days. It is separate from this link. If you claimed in the wrong browser, request a new link with /link or /pair. The LAN address works only on the home network.`;
    return this.sendToChat(chatId, message);
  }

  async sendServerStatus(chatId) {
    if (this.isPermanentWebsiteMode()) {
      const { websiteUrl } = this.getBaseUrls();
      const primaryUrl = websiteUrl || 'https://errorrtube.in';
      const apkUrl = `${primaryUrl.replace(/\/+$/, '')}/errorrtube.apk`;
      const message = `📊 <b>errorrTube status</b>\n\n` +
        `🟢 Server: Online\n` +
        `🌐 Permanent Website: ${escapeHtml(primaryUrl)}\n` +
        `📱 Android APK: ${escapeHtml(apkUrl)}\n` +
        `👥 Telegram subscribers: ${this.subscribers.size}`;
      return this.sendToChat(chatId, message);
    }

    const { lanUrl, remoteUrl } = this.getBaseUrls();
    const message = `📊 <b>errorrTube status</b>\n\n🟢 Server: Online\n🌐 Cloudflare tunnel: ${remoteUrl ? `Active (${escapeHtml(remoteUrl)})` : 'Inactive'}\n🏠 LAN (home network only): ${escapeHtml(lanUrl)}\n📱 Paired devices: ${Number(this.callbacks.getDeviceCount()) || 0}\n🤖 Approved Telegram chats: ${this.approvedRecipients().length}`;
    return this.sendToChat(chatId, message);
  }

  async sendHelp(chatId, firstName) {
    if (this.isPermanentWebsiteMode()) {
      const ownerCommands = String(chatId) === this.adminChatId
        ? '\n\nOwner commands: /subscribers, /status'
        : '';
      return this.sendToChat(chatId, `📖 <b>errorrTube bot help</b>\n\nHi ${escapeHtml(firstName)}!\n/link — get the errorrTube website link\n/status — check server status${ownerCommands}`);
    }

    const ownerCommands = String(chatId) === this.adminChatId
      ? '\nOwner commands: /subscribers, /approve CHAT_ID, /revoke CHAT_ID, /remove CHAT_ID.'
      : '';
    return this.sendToChat(chatId, `📖 <b>errorrTube bot help</b>\n\nHi ${escapeHtml(firstName)}.\n/start — request access or get a fresh link\n/link or /pair — request a private one-use pairing link after approval\n/status — check server status\n/stop — revoke your Telegram access${ownerCommands}`);
  }

  async sendToChat(chatId, text, options = {}) {
    if (!this.botToken || !chatId) return false;
    const payload = {
      chat_id: String(chatId),
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: options.disablePreview ?? false
    };
    let response = await this.callApi('sendMessage', payload);
    if (response.error_code === 429) {
      const retrySeconds = Math.min(30, Math.max(1, Number(response.parameters?.retry_after) || 1));
      this.logger.warn(`[TelegramBot] Message rate limited; retrying once after ${retrySeconds} seconds.`);
      await this.sleep(retrySeconds * 1000);
      response = await this.callApi('sendMessage', payload);
    }
    if (response.ok) return true;
    this.logger.warn(`[TelegramBot] Delivery failed (${response.error_code || 'API error'}: ${response.description || response.error || 'unknown error'}).`);
    return false;
  }

  async sendLinkNotice(baseUrl, heading, targetRecipients = null) {
    const recipients = targetRecipients || this.approvedRecipients();
    const results = [];
    for (const recipient of recipients) {
      const links = this.createRecipientLinks(recipient.id, baseUrl);
      if (!links) {
        results.push({ chatId: recipient.id, success: false, error: 'Pairing token creation failed' });
        if (this.failedChatIds) this.failedChatIds.add(recipient.id);
        continue;
      }
      const primaryUrl = links.remoteUrl || links.wifiUrl;
      const message = `🎬 <b>${escapeHtml(heading)}</b>\n\n` +
        `🌐 <b>Private, one-use pairing link for ${escapeHtml(recipient.firstName)}:</b>\n` +
        `• WiFi : "${links.wifiUrl}"\n` +
        `• Remote : "${links.remoteUrl || links.wifiUrl}"\n\n` +
        `<a href="${escapeHtml(primaryUrl)}">Open and pair this browser</a>\n\n` +
        `It pairs one browser profile once; use either WiFi or Remote, not both. Claim it in the same browser you will use for playback. Anyone who gets an unused link could claim it first, so do not forward it. After pairing, that browser's device session lasts 7 days, separately from the link. If you claimed it in the wrong browser, request another link. The LAN address works only on the home network: ${escapeHtml(this.getBaseUrls().lanUrl)}`;
      const success = await this.sendToChat(recipient.id, message);
      if (success) {
        if (this.failedChatIds) this.failedChatIds.delete(recipient.id);
      } else {
        if (this.failedChatIds) this.failedChatIds.add(recipient.id);
      }
      results.push({ chatId: recipient.id, success, ...(success ? {} : { error: 'Telegram delivery failed' }) });
    }
    const succeeded = results.filter(result => result.success).length;
    const failed = results.filter(result => !result.success);
    this.logger.log(`[Telegram] Delivery finished: ${succeeded}/${results.length} succeeded, ${failed.length} failed.`);
    return {
      attempted: results.length,
      succeeded,
      failed,
      results
    };
  }

  async notifyStartup() {
    if (this.isPermanentWebsiteMode()) {
      const { websiteUrl } = this.getBaseUrls();
      const primaryUrl = websiteUrl || 'https://errorrtube.in';
      const apkUrl = `${primaryUrl.replace(/\/+$/, '')}/errorrtube.apk`;
      const message = `🚀 <b>errorrTube Server Online</b>\n\n` +
        `The server is running and ready for streaming.\n\n` +
        `🌐 <b>Website:</b> <a href="${escapeHtml(primaryUrl)}">${escapeHtml(primaryUrl)}</a>\n` +
        `📱 <b>Android APK:</b> <a href="${escapeHtml(apkUrl)}">Download APK</a>\n\n` +
        `Send /link anytime to receive the streaming link.`;
      return this.broadcast(message);
    }
    const remote = this.callbacks.getActiveCloudflareUrl();
    const baseUrl = remote ? `${remote.replace(/\/+$/, '')}/` : this.getBaseUrls().lanUrl;
    return this.sendLinkNotice(baseUrl, remote ? 'errorrTube remote tunnel is online' : 'errorrTube server is online (home network)');
  }

  async sendCurrentLinks(baseUrl) {
    if (this.isPermanentWebsiteMode()) {
      const primaryUrl = this.getBaseUrls().websiteUrl || 'https://errorrtube.in';
      const apkUrl = `${primaryUrl.replace(/\/+$/, '')}/errorrtube.apk`;
      const message = `🎬 <b>errorrTube Streaming Link</b>\n\n` +
        `🌐 <b>Website:</b> <a href="${escapeHtml(primaryUrl)}">${escapeHtml(primaryUrl)}</a>\n` +
        `📱 <b>Android APK:</b> <a href="${escapeHtml(apkUrl)}">Download APK</a>\n\n` +
        `Sign in directly with your Google account to access the library.`;
      return this.broadcast(message);
    }
    return this.sendLinkNotice(baseUrl, 'errorrTube streaming link');
  }

  async broadcastCloudflareUrl(newCloudflareUrl) {
    if (!newCloudflareUrl) return { attempted: 0, succeeded: 0, failed: [], results: [] };
    const normalized = String(newCloudflareUrl).replace(/\/+$/, '');
    const isSameUrl = normalized === this.lastBroadcastUrl;

    const approved = this.approvedRecipients();
    if (approved.length === 0) {
      const status = this.getStatus();
      this.logger.log(`[Telegram] Tunnel registered. Broadcast skipped: ${status.readinessReason} (owner initiated: ${status.ownerInitiated}, pending: ${status.pendingRecipientsCount}).`);
      return {
        attempted: 0,
        succeeded: 0,
        failed: [],
        results: [],
        readinessReason: status.readinessReason,
        message: 'No approved recipients available'
      };
    }

    if (isSameUrl && (!this.failedChatIds || this.failedChatIds.size === 0)) {
      return { attempted: 0, succeeded: 0, failed: [], results: [], duplicate: true };
    }

    const previousFailed = (isSameUrl && this.failedChatIds && this.failedChatIds.size > 0)
      ? new Set(this.failedChatIds)
      : null;

    const targetRecipients = previousFailed
      ? approved.filter(r => previousFailed.has(r.id))
      : approved;

    if (!targetRecipients.length) {
      return { attempted: 0, succeeded: 0, failed: [], results: [], duplicate: true };
    }

    if (!isSameUrl || !this.failedChatIds) {
      this.failedChatIds = new Set();
    }

    const delivery = await this.sendLinkNotice(`${normalized}/`, 'errorrTube remote tunnel is online', targetRecipients);
    if (delivery.succeeded > 0) {
      this.lastBroadcastUrl = normalized;
    }

    return {
      ...delivery,
      duplicate: isSameUrl,
      retried: Boolean(previousFailed)
    };
  }

  async broadcast(text) {
    const results = [];
    for (const recipient of this.approvedRecipients()) {
      results.push({ chatId: recipient.id, success: await this.sendToChat(recipient.id, text) });
    }
    return { attempted: results.length, succeeded: results.filter(item => item.success).length, failed: results.filter(item => !item.success), results };
  }

  getStatus() {
    const owner = this.subscribers.get(this.adminChatId);
    const ownerInitiated = Boolean(owner?.initiated);
    const allSubs = [...this.subscribers.values()];
    const approvedCount = allSubs.filter(s => s.initiated && s.approved && !s.revoked).length;
    const pendingCount = allSubs.filter(s => s.initiated && !s.approved && !s.revoked).length;
    const revokedCount = allSubs.filter(s => s.revoked).length;

    let readinessReason = 'ready';
    if (!this.botToken) {
      readinessReason = 'token missing';
    } else if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(this.botToken)) {
      readinessReason = 'token invalid';
    } else if (this.lastStatusReason === 'webhook_configured') {
      readinessReason = 'webhook configured';
    } else if (this.lastStatusReason === 'another_process_polling') {
      readinessReason = 'waiting on another poller';
    } else if (this.lastConflictTime && Date.now() - this.lastConflictTime < 60000) {
      readinessReason = 'webhook or another poller conflict';
    } else if (this.lastApiError && !this.isPolling) {
      readinessReason = this.lastStatusReason === 'auth_failed' ? 'authentication failed' : 'Telegram API unreachable';
    } else if (!this.isPolling) {
      readinessReason = 'polling inactive';
    } else if (!ownerInitiated) {
      readinessReason = 'owner has not started the bot';
    } else if (approvedCount === 0 && pendingCount > 0) {
      readinessReason = 'recipient awaiting approval';
    } else if (approvedCount === 0) {
      readinessReason = 'no approved recipients';
    }

    const sanitizedError = this.lastApiError
      ? sanitizeError(this.lastApiError, this.botToken)
      : null;

    return {
      configured: Boolean(this.botToken),
      isPolling: this.isPolling,
      botUsername: this.botUsername || null,
      botName: this.botName || null,
      adminChatConfigured: Boolean(this.adminChatId),
      ownerInitiated,
      readinessReason,
      lastError: sanitizedError,
      lastSuccessfulPollAt: this.lastSuccessfulPollAt || null,
      pollerLockHeld: Boolean(this.ownsLock),
      approvedRecipientsCount: approvedCount,
      pendingRecipientsCount: pendingCount,
      revokedRecipientsCount: revokedCount,
      totalSubscribersCount: allSubs.length,
      subscribers: allSubs.map(s => ({
        id: s.id,
        firstName: s.firstName,
        username: s.username,
        initiated: s.initiated,
        approved: s.approved,
        revoked: s.revoked,
        isOwner: s.isOwner
      })),
      lastBroadcast: {
        url: this.lastBroadcastUrl || null,
        failedCount: this.failedChatIds ? this.failedChatIds.size : 0
      }
    };
  }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const telegramBot = new TelegramBotEngine();
module.exports = telegramBot;
module.exports.TelegramBotEngine = TelegramBotEngine;

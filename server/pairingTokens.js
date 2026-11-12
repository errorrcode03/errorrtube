const crypto = require('crypto');

class PairingTokenRegistry {
  constructor({ tokens = new Map(), usedTokens = new Map(), maxOutstanding = 50, maxPerTelegramChat = 5, maxUsedHistory = 500 } = {}) {
    this.tokens = tokens;
    this.usedTokens = usedTokens;
    this.maxOutstanding = maxOutstanding;
    this.maxPerTelegramChat = maxPerTelegramChat;
    this.maxUsedHistory = maxUsedHistory;
  }

  create(ttlMs = null, metadata = {}) {
    const now = Date.now();
    this.prune(now);
    if (this.tokens.size >= this.maxOutstanding) return null;

    const chatId = metadata.chatId == null ? null : String(metadata.chatId);
    if (metadata.source === 'telegram' && chatId) {
      const chatTokenCount = [...this.tokens.values()].filter(record =>
        record.source === 'telegram' && String(record.chatId) === chatId
      ).length;
      if (chatTokenCount >= this.maxPerTelegramChat) return null;
    }

    const code = crypto.randomBytes(16).toString('hex');
    const expiresAt = Number.isFinite(ttlMs) && ttlMs > 0 ? now + ttlMs : null;
    this.tokens.set(code, {
      // A null expiry is tied to this in-memory registry and therefore to the
      // current server process. Restarting the process drops every pending link.
      expiresAt,
      used: false,
      createdAt: now,
      ip: metadata.ip || null,
      userName: metadata.userName || null,
      chatId,
      source: metadata.source || 'qr',
      maxUses: 1,
      useCount: 0
    });
    return code;
  }

  consume(code, now = Date.now()) {
    const record = this.tokens.get(code);
    if (!record) {
      return { ok: false, reason: this.usedTokens.has(code) ? 'used' : 'invalid' };
    }
    if (record.expiresAt !== null && now >= record.expiresAt) {
      this.tokens.delete(code);
      return { ok: false, reason: 'expired' };
    }
    if (record.used || record.useCount >= 1) {
      this.tokens.delete(code);
      return { ok: false, reason: 'used' };
    }
    record.useCount += 1;
    record.used = true;
    this.tokens.delete(code);
    this.usedTokens.set(code, now);
    while (this.usedTokens.size > this.maxUsedHistory) {
      this.usedTokens.delete(this.usedTokens.keys().next().value);
    }
    return { ok: true, record };
  }

  revoke(code) {
    return this.tokens.delete(code);
  }

  revokeAll() {
    const removed = this.tokens.size;
    this.tokens.clear();
    return removed;
  }

  revokeTelegramChat(chatId) {
    const id = String(chatId);
    let removed = 0;
    for (const [code, record] of this.tokens.entries()) {
      if (record.source === 'telegram' && String(record.chatId) === id) {
        this.tokens.delete(code);
        removed += 1;
      }
    }
    return removed;
  }

  prune(now = Date.now()) {
    let removed = 0;
    for (const [code, record] of this.tokens.entries()) {
      if (record.expiresAt !== null && now >= record.expiresAt) {
        this.tokens.delete(code);
        removed += 1;
      }
    }
    return removed;
  }
}

module.exports = PairingTokenRegistry;

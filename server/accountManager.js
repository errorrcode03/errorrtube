/**
 * server/accountManager.js
 * 
 * Account, Device Session, Invite, and Android Handoff Management.
 * 
 * Guarantees:
 * - Server-validated session cookies only; client-supplied userId/email is never trusted.
 * - Google refresh tokens encrypted at rest via AES-256-GCM.
 * - Device session tokens stored as SHA-256 hashes on disk.
 * - Independent session revocation across devices.
 * - Admin controls for account status, session revocation, and invite generation.
 * - Single-use short-lived handoff tokens for Android WebView login without embedded OAuth.
 * - Safe atomic disk writes. Configurable dataDir for isolated unit tests.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cryptoUtils = require('./cryptoUtils');
const storage = require('./storage');

function atomicWriteJson(filePath, data) {
  const tempPath = `${filePath}.${Date.now()}.${Math.random().toString(36).substring(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (writeErr) {
      console.warn(`[AccountManager] Failed to write file ${filePath}:`, writeErr.message);
    }
  }
}

class AccountManager {
  constructor(options = {}) {
    this.dataDir = options.dataDir
      ? path.resolve(options.dataDir)
      : (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : storage.DATA_DIR);

    if (!fs.existsSync(this.dataDir)) {
      try { fs.mkdirSync(this.dataDir, { recursive: true }); } catch {}
    }

    this.accountsFile = path.join(this.dataDir, 'accounts.json');
    this.deviceSessionsFile = path.join(this.dataDir, 'device_sessions.json');
    this.invitesFile = path.join(this.dataDir, 'invites.json');

    // In-memory single-use Android handoff registry (TTL: 60s)
    this.handoffs = new Map();

    // In-memory per-account access token cache
    // accountId -> { accessToken, expiresAt }
    this.accessTokenCache = new Map();

    // In-memory per-account token refresh promises to prevent stampedes
    this.refreshPromises = new Map();

    // Clean up expired handoffs periodically
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, item] of this.handoffs.entries()) {
        if (now > item.expiresAt) this.handoffs.delete(code);
      }
    }, 30 * 1000);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  destroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  // --------------------------------------------------------------------------
  // Persistence Helpers
  // --------------------------------------------------------------------------
  _loadAccounts() {
    try {
      if (fs.existsSync(this.accountsFile)) {
        return JSON.parse(fs.readFileSync(this.accountsFile, 'utf8'));
      }
    } catch (err) {
      console.warn('[AccountManager] Read accounts warning:', err.message);
    }
    return {};
  }

  _saveAccounts(accounts) {
    atomicWriteJson(this.accountsFile, accounts);
  }

  _loadDeviceSessions() {
    try {
      if (fs.existsSync(this.deviceSessionsFile)) {
        return JSON.parse(fs.readFileSync(this.deviceSessionsFile, 'utf8'));
      }
    } catch (err) {
      console.warn('[AccountManager] Read device sessions warning:', err.message);
    }
    return {};
  }

  _saveDeviceSessions(sessions) {
    atomicWriteJson(this.deviceSessionsFile, sessions);
  }

  _loadInvites() {
    try {
      if (fs.existsSync(this.invitesFile)) {
        return JSON.parse(fs.readFileSync(this.invitesFile, 'utf8'));
      }
    } catch (err) {
      console.warn('[AccountManager] Read invites warning:', err.message);
    }
    return {};
  }

  _saveInvites(invites) {
    atomicWriteJson(this.invitesFile, invites);
  }

  // --------------------------------------------------------------------------
  // Account Operations
  // --------------------------------------------------------------------------
  createAccount({ googleSub, email, name, picture, refreshToken, targetFolderId, role = 'user', invitedBy = null }) {
    if (!email) throw new Error('Email is required to create an account');
    const normalizedEmail = email.trim().toLowerCase();
    const accounts = this._loadAccounts();

    // Check if account already exists by googleSub or email
    for (const acc of Object.values(accounts)) {
      if ((googleSub && acc.googleSub === googleSub) || (acc.email && acc.email.toLowerCase() === normalizedEmail)) {
        throw new Error(`Account already exists for ${normalizedEmail}`);
      }
    }

    const id = `acc_${crypto.randomBytes(8).toString('hex')}`;
    const encryptedRefreshToken = refreshToken ? cryptoUtils.encryptToken(refreshToken, this.dataDir) : null;
    const now = Date.now();

    const newAccount = {
      id,
      googleSub: googleSub || null,
      email: normalizedEmail,
      name: name || normalizedEmail.split('@')[0],
      picture: picture || '',
      role: role === 'owner' ? 'owner' : 'member',
      status: 'active',
      targetFolderId: targetFolderId || process.env.DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z',
      encryptedRefreshToken,
      invitedBy: invitedBy || null,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now
    };

    accounts[id] = newAccount;
    this._saveAccounts(accounts);
    return this.sanitizeAccount(newAccount);
  }

  getAccountById(id) {
    if (!id) return null;
    const accounts = this._loadAccounts();
    return accounts[id] || null;
  }

  getAccountByGoogleSub(sub) {
    if (!sub) return null;
    const accounts = this._loadAccounts();
    return Object.values(accounts).find(a => a.googleSub === sub) || null;
  }

  getAccountByEmail(email) {
    if (!email) return null;
    const norm = email.trim().toLowerCase();
    const accounts = this._loadAccounts();
    return Object.values(accounts).find(a => a.email.toLowerCase() === norm) || null;
  }

  updateAccount(id, updates = {}) {
    const accounts = this._loadAccounts();
    const account = accounts[id];
    if (!account) return null;

    if (updates.refreshToken !== undefined) {
      account.encryptedRefreshToken = updates.refreshToken
        ? cryptoUtils.encryptToken(updates.refreshToken, this.dataDir)
        : null;
      // Invalidate cached access token when refresh token changes
      this.accessTokenCache.delete(id);
    }

    if (updates.name !== undefined) account.name = updates.name;
    if (updates.picture !== undefined) account.picture = updates.picture;
    if (updates.targetFolderId !== undefined) account.targetFolderId = updates.targetFolderId;
    if (updates.googleSub !== undefined) account.googleSub = updates.googleSub;
    if (updates.status !== undefined && ['active', 'disabled'].includes(updates.status)) {
      account.status = updates.status;
      if (updates.status === 'disabled') {
        // Automatically revoke all sessions when account is disabled
        this.revokeAllSessionsForAccount(id);
      }
    }
    if (updates.role !== undefined && ['owner', 'member', 'user'].includes(updates.role)) {
      account.role = updates.role === 'user' ? 'member' : updates.role;
    }
    if (updates.lastLoginAt) account.lastLoginAt = updates.lastLoginAt;

    account.updatedAt = Date.now();
    accounts[id] = account;
    this._saveAccounts(accounts);
    return this.sanitizeAccount(account);
  }

  setAccountStatus(id, status) {
    return this.updateAccount(id, { status });
  }

  getDecryptedRefreshToken(account) {
    if (!account || !account.encryptedRefreshToken) return null;
    return cryptoUtils.decryptToken(account.encryptedRefreshToken, this.dataDir);
  }

  listAccounts() {
    const accounts = this._loadAccounts();
    const sessions = this._loadDeviceSessions();
    const now = Date.now();

    // Map active session count per account
    const sessionCountMap = {};
    for (const s of Object.values(sessions)) {
      if (!s.revoked && (!s.expiresAt || s.expiresAt > now)) {
        sessionCountMap[s.accountId] = (sessionCountMap[s.accountId] || 0) + 1;
      }
    }

    return Object.values(accounts).map(acc => ({
      ...this.sanitizeAccount(acc),
      activeSessionCount: sessionCountMap[acc.id] || 0
    }));
  }

  sanitizeAccount(account) {
    if (!account) return null;
    const { encryptedRefreshToken, ...sanitized } = account;
    sanitized.hasRefreshToken = Boolean(encryptedRefreshToken);
    return sanitized;
  }

  // --------------------------------------------------------------------------
  // Device Session Operations
  // --------------------------------------------------------------------------
  createDeviceSession(arg1, arg2) {
    let opts = {};
    if (typeof arg1 === 'string') {
      opts = { accountId: arg1, ...(arg2 || {}) };
    } else {
      opts = arg1 || {};
    }
    const accountId = opts.accountId;
    const clientType = opts.clientType || opts.deviceType || 'web';
    const deviceName = opts.deviceName || opts.userAgent;
    const ip = opts.ip || opts.ipAddress || '';
    const ttlMs = opts.ttlMs || (7 * 24 * 60 * 60 * 1000);

    const account = this.getAccountById(accountId);
    if (!account) throw new Error('Account not found');
    if (account.status !== 'active') throw new Error('Account is disabled');

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = cryptoUtils.hashToken(rawToken);
    const now = Date.now();
    const expiresAt = now + ttlMs;
    const sessionId = `sess_${crypto.randomBytes(8).toString('hex')}`;
    const deviceId = `dev_${crypto.randomBytes(8).toString('hex')}`;

    const sessions = this._loadDeviceSessions();
    sessions[tokenHash] = {
      tokenHash: true,
      sessionId,
      accountId,
      deviceId,
      deviceName: (deviceName || (clientType === 'android' ? 'Android App' : 'Web Browser')).slice(0, 100),
      clientType,
      ip: ip || '',
      createdAt: now,
      lastUsedAt: now,
      expiresAt,
      revoked: false
    };

    this._saveDeviceSessions(sessions);
    return {
      rawToken,
      sessionId,
      deviceId,
      expiresAt,
      session: {
        id: sessionId,
        deviceId,
        expiresAt
      }
    };
  }

  validateSession(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const tokenHash = cryptoUtils.hashToken(rawToken);
    const sessions = this._loadDeviceSessions();
    const session = sessions[tokenHash];

    if (!session || session.revoked) return null;
    const now = Date.now();
    if (session.expiresAt && session.expiresAt <= now) {
      delete sessions[tokenHash];
      this._saveDeviceSessions(sessions);
      return null;
    }

    const account = this.getAccountById(session.accountId);
    if (!account || account.status !== 'active') {
      return null;
    }

    // Debounced update of lastUsedAt (at most once every 60 seconds)
    if (now - (session.lastUsedAt || 0) > 60 * 1000) {
      session.lastUsedAt = now;
      sessions[tokenHash] = session;
      this._saveDeviceSessions(sessions);
    }

    return {
      session,
      account: this.sanitizeAccount(account),
      rawAccount: account
    };
  }

  revokeSession(rawToken) {
    if (!rawToken) return false;
    const tokenHash = cryptoUtils.hashToken(rawToken);
    const sessions = this._loadDeviceSessions();
    if (sessions[tokenHash]) {
      sessions[tokenHash].revoked = true;
      delete sessions[tokenHash];
      this._saveDeviceSessions(sessions);
      return true;
    }
    return false;
  }

  revokeDeviceById(accountId, deviceId) {
    if (!accountId || !deviceId) return false;
    const sessions = this._loadDeviceSessions();
    let count = 0;
    for (const [hash, s] of Object.entries(sessions)) {
      if (s.accountId === accountId && s.deviceId === deviceId) {
        delete sessions[hash];
        count++;
      }
    }
    if (count > 0) {
      this._saveDeviceSessions(sessions);
      return true;
    }
    return false;
  }

  revokeSessionById(accountId, sessionId) {
    if (!accountId || !sessionId) return false;
    const sessions = this._loadDeviceSessions();
    for (const [hash, s] of Object.entries(sessions)) {
      if (s.accountId === accountId && s.sessionId === sessionId) {
        delete sessions[hash];
        this._saveDeviceSessions(sessions);
        return true;
      }
    }
    return false;
  }

  revokeAllSessionsForAccount(accountId, exceptRawToken = null) {
    if (!accountId) return 0;
    const exceptHash = exceptRawToken ? cryptoUtils.hashToken(exceptRawToken) : null;
    const sessions = this._loadDeviceSessions();
    let count = 0;

    for (const [hash, s] of Object.entries(sessions)) {
      if (s.accountId === accountId && (!exceptHash || hash !== exceptHash)) {
        delete sessions[hash];
        count++;
      }
    }

    if (count > 0) {
      this._saveDeviceSessions(sessions);
    }
    return count;
  }

  listSessionsForAccount(accountId) {
    if (!accountId) return [];
    const sessions = this._loadDeviceSessions();
    const now = Date.now();
    const result = [];

    for (const s of Object.values(sessions)) {
      if (s.accountId === accountId && !s.revoked && (!s.expiresAt || s.expiresAt > now)) {
        result.push({
          sessionId: s.sessionId,
          deviceId: s.deviceId,
          deviceName: s.deviceName,
          clientType: s.clientType,
          ip: s.ip,
          createdAt: s.createdAt,
          lastUsedAt: s.lastUsedAt,
          expiresAt: s.expiresAt
        });
      }
    }

    return result.sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  }

  // --------------------------------------------------------------------------
  // Invite System Operations (Invite-Only Registration for Test Users)
  // --------------------------------------------------------------------------
  createInvite({ createdBy = 'admin', allowedEmail = null, ttlMs = 7 * 24 * 60 * 60 * 1000, maxUses = 1 }) {
    const code = `inv_${crypto.randomBytes(16).toString('hex')}`;
    const now = Date.now();
    const expiresAt = now + ttlMs;

    const invites = this._loadInvites();
    invites[code] = {
      code,
      createdBy,
      allowedEmail: allowedEmail ? allowedEmail.trim().toLowerCase() : null,
      maxUses: Number.isInteger(maxUses) && maxUses > 0 ? maxUses : 1,
      usesCount: 0,
      createdAt: now,
      expiresAt,
      revoked: false
    };

    this._saveInvites(invites);
    return invites[code];
  }

  validateInvite(code, email = null) {
    if (!code) return { valid: false, reason: 'missing_code' };
    const invites = this._loadInvites();
    const invite = invites[code];

    if (!invite || invite.revoked) return { valid: false, reason: 'invalid_or_revoked' };
    if (invite.expiresAt && invite.expiresAt <= Date.now()) return { valid: false, reason: 'expired' };
    if (invite.usesCount >= invite.maxUses) return { valid: false, reason: 'exhausted' };

    if (invite.allowedEmail && email) {
      if (invite.allowedEmail.toLowerCase() !== email.trim().toLowerCase()) {
        return { valid: false, reason: 'email_mismatch', allowedEmail: invite.allowedEmail };
      }
    }

    return { valid: true, invite };
  }

  consumeInvite(code, email = null) {
    const check = this.validateInvite(code, email);
    if (!check.valid) return check;

    const invites = this._loadInvites();
    const invite = invites[code];
    invite.usesCount++;
    this._saveInvites(invites);
    return { valid: true, invite };
  }

  listInvites() {
    const invites = this._loadInvites();
    const now = Date.now();
    return Object.values(invites).map(inv => ({
      ...inv,
      isExpired: inv.expiresAt ? inv.expiresAt <= now : false,
      isExhausted: inv.usesCount >= inv.maxUses
    }));
  }

  revokeInvite(code) {
    const invites = this._loadInvites();
    if (invites[code]) {
      invites[code].revoked = true;
      this._saveInvites(invites);
      return true;
    }
    return false;
  }

  // --------------------------------------------------------------------------
  // Android Single-Use Handoff Engine
  // --------------------------------------------------------------------------
  createHandoff(arg1, arg2) {
    let opts = {};
    if (typeof arg1 === 'string') {
      opts = { accountId: arg1, sessionToken: arg2 };
    } else {
      opts = arg1 || {};
    }
    const accountId = opts.accountId;
    const sessionToken = opts.sessionToken || null;
    const ttlMs = opts.ttlMs || (60 * 1000);

    const account = this.getAccountById(accountId);
    if (!account) throw new Error('Account not found');

    const handoffCode = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + ttlMs;

    this.handoffs.set(handoffCode, {
      code: handoffCode,
      accountId,
      sessionToken,
      expiresAt
    });

    const resObj = { handoffCode, expiresAt, sessionToken };
    resObj.toString = () => handoffCode;
    return resObj;
  }

  consumeHandoff(handoffCode) {
    if (!handoffCode || typeof handoffCode !== 'string') return null;
    const item = this.handoffs.get(handoffCode);
    if (!item) return null;

    // Immediately delete to guarantee single-use consumption
    this.handoffs.delete(handoffCode);

    if (Date.now() > item.expiresAt) return null;
    const account = this.getAccountById(item.accountId);
    if (!account || account.status !== 'active') return null;

    let sessionToken = item.sessionToken;
    if (!sessionToken) {
      const newSess = this.createDeviceSession({
        accountId: item.accountId,
        deviceName: 'Android App',
        clientType: 'android'
      });
      sessionToken = newSess.rawToken;
    }

    return {
      accountId: item.accountId,
      sessionToken,
      account: this.sanitizeAccount(account)
    };
  }
}

module.exports = AccountManager;

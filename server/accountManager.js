/**
 * server/accountManager.js
 *
 * Account, device session, invitation, and Android handoff management for
 * errorrTube multi-user mode.
 *
 * Security properties:
 * - Identity is created only from server-validated Google data.
 * - Role/ownership is assigned server-side by an atomic one-time bootstrap.
 * - Invitations are consumed atomically (no replay / concurrent overuse).
 * - Refresh tokens are encrypted at rest with AES-256-GCM.
 * - Session and handoff secrets are high entropy; session tokens are stored as
 *   SHA-256 hashes on disk.
 * - Account/invite/session mutations use txnStore's cross-process lock and
 *   atomic rename so concurrent JSON updates cannot lose data.
 * - Configurable dataDir for isolated tests.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cryptoUtils = require('./cryptoUtils');
const storage = require('./storage');
const txnStore = require('./txnStore');

const DEFAULT_SESSION_TTL_MS = null; // Permanent session (no expiry)
const DEFAULT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_INVITE_USES = 10000;
const HANDOFF_DEFAULT_TTL_MS = 60 * 1000;

function accountError(code, message, status = 403) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidEmail(value) {
  const email = normalizeEmail(value);
  return email.length > 2 && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  try {
    return crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

class AccountManager {
  constructor(options = {}) {
    this.dataDir = options.dataDir
      ? storage.resolveDataDir(options.dataDir)
      : (process.env.DATA_DIR ? storage.resolveDataDir(process.env.DATA_DIR) : storage.DATA_DIR);

    if (!fs.existsSync(this.dataDir)) {
      try { fs.mkdirSync(this.dataDir, { recursive: true }); } catch {}
    }

    this.accountsFile = path.join(this.dataDir, 'accounts.json');
    this.deviceSessionsFile = path.join(this.dataDir, 'device_sessions.json');
    this.invitesFile = path.join(this.dataDir, 'invites.json');

    // In-memory single-use Android handoff registry. Handoffs are deliberately
    // not persisted: a server restart invalidates any in-flight login.
    this.handoffs = new Map();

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
  // Persistence helpers
  // --------------------------------------------------------------------------
  _readAccounts() {
    return txnStore.readJson(this.accountsFile, {});
  }

  _readInvites() {
    return txnStore.readJson(this.invitesFile, {});
  }

  _readSessions() {
    return txnStore.readJson(this.deviceSessionsFile, {});
  }

  _writeAccounts(accounts) {
    txnStore.writeJsonAtomic(this.accountsFile, accounts);
  }

  _writeInvites(invites) {
    txnStore.writeJsonAtomic(this.invitesFile, invites);
  }

  _writeSessions(sessions) {
    txnStore.writeJsonAtomic(this.deviceSessionsFile, sessions);
  }

  _withStoreLock(fn, includeInvites = false) {
    const files = includeInvites
      ? [this.accountsFile, this.invitesFile]
      : [this.accountsFile];
    return txnStore.withLocks(files, fn);
  }

  // --------------------------------------------------------------------------
  // Account operations
  // --------------------------------------------------------------------------
  _findAccount(accounts, { googleSub, email } = {}) {
    const normalizedEmail = normalizeEmail(email);
    return Object.values(accounts).find((acc) => {
      if (googleSub && acc.googleSub && acc.googleSub === googleSub) return true;
      return Boolean(normalizedEmail && acc.email && normalizeEmail(acc.email) === normalizedEmail);
    }) || null;
  }

  getOwnerAccount() {
    const accounts = this._readAccounts();
    return Object.values(accounts).find((acc) => acc.role === 'owner') || null;
  }

  hasOwner() {
    return Boolean(this.getOwnerAccount());
  }

  createAccount({
    googleSub,
    email,
    name,
    picture,
    refreshToken,
    targetFolderId,
    role = 'member',
    invitedBy = null
  } = {}) {
    if (!isValidEmail(email)) throw accountError('INVALID_EMAIL', 'A valid Google email is required to create an account', 400);
    return this._withStoreLock(() => {
      const accounts = this._readAccounts();
      const existing = this._findAccount(accounts, { googleSub, email });
      if (existing) {
        throw accountError('ACCOUNT_EXISTS', `Account already exists for ${normalizeEmail(email)}`, 409);
      }
      const isFirst = Object.keys(accounts).length === 0;
      // Never allow a caller (including a test or an admin route) to mint a
      // second owner or promote an arbitrary later account.
      const resolvedRole = isFirst && role === 'owner' ? 'owner' : 'member';
      const created = this._createAccountLocked(accounts, {
        googleSub,
        email,
        name,
        picture,
        refreshToken,
        targetFolderId,
        role: resolvedRole,
        invitedBy
      });
      this._writeAccounts(accounts);
      return this.sanitizeAccount(created);
    });
  }

  /**
   * Atomic registration entry point for the OAuth callback.
   *
   * Validation, owner bootstrap, invite consumption, and account creation all
   * happen inside one lock. This prevents two concurrent first sign-ins from
   * both becoming owner and prevents an invite from being used twice.
   *
   * @returns {{created: boolean, account: object, role: string, invite?: object}}
   */
  registerAccount({
    googleSub,
    email,
    name,
    picture,
    refreshToken,
    targetFolderId,
    inviteCode = null,
    requireInvite = true,
    ownerEmail = null,
    ownerBootstrapCode = null,
    allowOpenOwnerBootstrap = false,
    hasLibrarySource = false
  } = {}) {
    const normalizedEmail = normalizeEmail(email);
    if (!googleSub || typeof googleSub !== 'string') {
      throw accountError('GOOGLE_SUB_REQUIRED', 'Google account identifier is required', 401);
    }
    if (!isValidEmail(normalizedEmail)) {
      throw accountError('INVALID_EMAIL', 'Google did not return a verified email address', 401);
    }

    return this._withStoreLock(() => {
      const accounts = this._readAccounts();
      const invites = this._readInvites();
      const existing = this._findAccount(accounts, { googleSub, email: normalizedEmail });

      if (existing) {
        if (existing.status === 'disabled') {
          throw accountError('ACCOUNT_DISABLED', 'This account has been disabled by an administrator.', 403);
        }
        const updates = {
          googleSub: existing.googleSub || googleSub,
          name: name || existing.name,
          picture: picture || existing.picture,
          lastLoginAt: Date.now()
        };
        if (refreshToken) updates.refreshToken = refreshToken;
        const updated = this._applyAccountUpdates(accounts, existing.id, updates);
        this._writeAccounts(accounts);
        return { created: false, account: this.sanitizeAccount(updated), role: updated.role };
      }

      const isBootstrap = Object.keys(accounts).length === 0;
      let role = 'member';
      let invitedBy = null;
      let consumedInvite = null;

      if (isBootstrap) {
        const configuredOwnerEmail = normalizeEmail(ownerEmail || process.env.OWNER_EMAIL || '');
        const configuredBootstrapCode = String(
          ownerBootstrapCode || process.env.OWNER_BOOTSTRAP_CODE || ''
        ).trim();
        const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production';

        if (configuredBootstrapCode) {
          if (!safeEqual(String(inviteCode || '').trim(), configuredBootstrapCode)) {
            if (configuredOwnerEmail && configuredOwnerEmail !== normalizedEmail) {
              throw accountError('OWNER_BOOTSTRAP_REQUIRED',
                'This server is waiting for its owner to complete first-time setup. Use the owner sign-in link or configure OWNER_EMAIL.',
                403);
            }
            throw accountError('OWNER_BOOTSTRAP_INVALID',
              'The owner bootstrap code is invalid. Use the owner bootstrap link created from the server configuration.',
              403);
          }
        } else if (configuredOwnerEmail) {
          if (configuredOwnerEmail !== normalizedEmail) {
            throw accountError('OWNER_BOOTSTRAP_REQUIRED',
              'This server is waiting for its configured owner account to sign in first. Ask the owner to complete setup.',
              403);
          }
        } else if (allowOpenOwnerBootstrap && !isProduction) {
          // Local development only. Production startup rejects this unless the
          // owner explicitly opts in with ALLOW_OPEN_OWNER_BOOTSTRAP=true.
        } else {
          throw accountError('OWNER_BOOTSTRAP_REQUIRED',
            'First-owner setup is not configured. Set OWNER_EMAIL or OWNER_BOOTSTRAP_CODE on the server.',
            503);
        }

        // The owner is the shared-library credential holder. Refuse to create
        // the owner account without a usable library source.
        if (!hasLibrarySource && !refreshToken) {
          throw accountError('LIBRARY_SOURCE_REQUIRED',
            'Owner setup needs Google Drive access. Sign in with the Drive permission and try again, or configure GOOGLE_REFRESH_TOKEN.',
            503);
        }
        role = 'owner';
      } else {
        if (requireInvite !== false) {
          const check = this._validateInviteLocked(invites, inviteCode, normalizedEmail);
          if (!check.valid) {
            throw accountError(
              (`INVITE_${String(check.reason || 'invalid').toUpperCase()}`),
              this._inviteMessage(check.reason),
              403
            );
          }
          consumedInvite = this._consumeInviteLocked(invites, inviteCode, normalizedEmail, null);
          invitedBy = consumedInvite.createdBy || null;
        } else if (inviteCode) {
          // Open registration: an invite code is never required. If an invite
          // was passed, consume it for attribution only if valid, but never block registration.
          const check = this._validateInviteLocked(invites, inviteCode, normalizedEmail);
          if (check.valid) {
            try {
              consumedInvite = this._consumeInviteLocked(invites, inviteCode, normalizedEmail, null);
              invitedBy = consumedInvite?.createdBy || null;
            } catch {}
          }
        }
      }

      const account = this._createAccountLocked(accounts, {
        googleSub,
        email: normalizedEmail,
        name,
        picture,
        refreshToken,
        targetFolderId,
        role,
        invitedBy
      });
      // Consume the invitation first. If the process crashes between writes,
      // the user needs a new invite rather than the code becoming reusable.
      if (consumedInvite) this._writeInvites(invites);
      this._writeAccounts(accounts);
      return {
        created: true,
        account: this.sanitizeAccount(account),
        role,
        invite: consumedInvite || null
      };
    }, true);
  }

  _createAccountLocked(accounts, {
    googleSub,
    email,
    name,
    picture,
    refreshToken,
    targetFolderId,
    role,
    invitedBy
  }) {
    const normalizedEmail = normalizeEmail(email);
    const id = `acc_${crypto.randomBytes(12).toString('hex')}`;
    const encryptedRefreshToken = refreshToken ? cryptoUtils.encryptToken(refreshToken, this.dataDir) : null;
    const now = Date.now();

    const newAccount = {
      id,
      googleSub: googleSub || null,
      email: normalizedEmail,
      name: (name || normalizedEmail.split('@')[0]).slice(0, 120),
      picture: typeof picture === 'string' ? picture.slice(0, 1024) : '',
      role: role === 'owner' ? 'owner' : 'member',
      status: 'active',
      targetFolderId: targetFolderId || process.env.DEFAULT_FOLDER_ID || '1LaLvx8sKAm22UoN8olnXTRECa_GFR40Z',
      encryptedRefreshToken,
      invitedBy: invitedBy || null,
      preferences: {},
      createdAt: now,
      updatedAt: now,
      lastLoginAt: now
    };

    accounts[id] = newAccount;
    return newAccount;
  }

  getAccountById(id) {
    if (!id) return null;
    const accounts = this._readAccounts();
    return accounts[id] || null;
  }

  getAccountByGoogleSub(sub) {
    if (!sub) return null;
    const accounts = this._readAccounts();
    return Object.values(accounts).find((a) => a.googleSub === sub) || null;
  }

  getAccountByEmail(email) {
    const normalized = normalizeEmail(email);
    if (!normalized) return null;
    const accounts = this._readAccounts();
    return Object.values(accounts).find((a) => normalizeEmail(a.email) === normalized) || null;
  }

  _applyAccountUpdates(accounts, id, updates = {}) {
    const account = accounts[id];
    if (!account) return null;

    if (updates.refreshToken !== undefined) {
      account.encryptedRefreshToken = updates.refreshToken
        ? cryptoUtils.encryptToken(updates.refreshToken, this.dataDir)
        : null;
    }

    if (updates.name !== undefined) account.name = String(updates.name).slice(0, 120);
    if (updates.picture !== undefined) account.picture = typeof updates.picture === 'string' ? updates.picture.slice(0, 1024) : '';
    if (updates.targetFolderId !== undefined) {
      account.targetFolderId = updates.targetFolderId;
      account.folderSettings = {
        ...(account.folderSettings || {}),
        targetFolderId: updates.targetFolderId
      };
    }
    if (updates.folderSettings && typeof updates.folderSettings === 'object' && !Array.isArray(updates.folderSettings)) {
      account.folderSettings = {
        ...(account.folderSettings || {}),
        ...updates.folderSettings
      };
      if (typeof updates.folderSettings.targetFolderId === 'string') {
        account.targetFolderId = updates.folderSettings.targetFolderId;
      }
    }
    if (updates.preferences && typeof updates.preferences === 'object' && !Array.isArray(updates.preferences)) {
      account.preferences = { ...(account.preferences || {}), ...updates.preferences };
    }
    if (updates.googleSub !== undefined) account.googleSub = updates.googleSub;
    if (updates.status !== undefined && ['active', 'disabled'].includes(updates.status)) {
      account.status = updates.status;
    }
    if (updates.role !== undefined && ['owner', 'member'].includes(updates.role)) {
      account.role = updates.role;
    }
    if (updates.lastLoginAt) account.lastLoginAt = updates.lastLoginAt;

    account.updatedAt = Date.now();
    accounts[id] = account;
    return account;
  }

  updateAccount(id, updates = {}) {
    return this._withStoreLock(() => {
      const accounts = this._readAccounts();
      if (!accounts[id]) return null;
      const account = this._applyAccountUpdates(accounts, id, updates);
      this._writeAccounts(accounts);
      // Disabling an account revokes every session in a separate lock below.
      if (updates.status === 'disabled') {
        this.revokeAllSessionsForAccount(id);
      }
      return this.sanitizeAccount(account);
    });
  }

  setAccountStatus(id, status) {
    return this.updateAccount(id, { status });
  }

  /**
   * Returns a structured decryption result so callers can distinguish a missing
   * owner credential from one that exists but cannot be decrypted with the
   * current DATA_DIR key. Never returns or logs the ciphertext or plaintext.
   */
  getDecryptedRefreshTokenDetailed(account) {
    if (!account || !account.encryptedRefreshToken) {
      return { ok: false, token: null, reason: 'missing_token' };
    }
    return cryptoUtils.decryptTokenDetailed(account.encryptedRefreshToken, this.dataDir);
  }

  getDecryptedRefreshToken(account) {
    return this.getDecryptedRefreshTokenDetailed(account).token;
  }

  listAccounts() {
    const accounts = this._readAccounts();
    const sessions = this._readSessions();
    const now = Date.now();

    const sessionCountMap = {};
    for (const session of Object.values(sessions)) {
      if (!session.revoked && (!session.expiresAt || session.expiresAt > now)) {
        sessionCountMap[session.accountId] = (sessionCountMap[session.accountId] || 0) + 1;
      }
    }

    return Object.values(accounts).map((acc) => ({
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
  // Device session operations
  // --------------------------------------------------------------------------
  createDeviceSession(arg1, arg2) {
    let opts = {};
    if (typeof arg1 === 'string') {
      opts = { accountId: arg1, ...(arg2 || {}) };
    } else {
      opts = arg1 || {};
    }

    return txnStore.withLocks([this.accountsFile, this.deviceSessionsFile], () => {
      const accountId = opts.accountId;
      const clientType = opts.clientType || opts.deviceType || 'web';
      const configuredName = opts.deviceName || opts.userAgent || (clientType === 'android' ? 'Android App' : 'Web Browser');
      const ip = opts.ip || opts.ipAddress || '';
      const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_SESSION_TTL_MS;

      const accounts = this._readAccounts();
      const account = accounts[accountId];
      if (!account) throw accountError('ACCOUNT_NOT_FOUND', 'Account not found', 404);
      if (account.status !== 'active') throw accountError('ACCOUNT_DISABLED', 'Account is disabled', 403);

      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = cryptoUtils.hashToken(rawToken);
      const now = Date.now();
      const expiresAt = ttlMs ? now + ttlMs : null;
      const sessionId = `sess_${crypto.randomBytes(12).toString('hex')}`;
      const deviceId = `dev_${crypto.randomBytes(12).toString('hex')}`;

      const sessions = this._readSessions();
      sessions[tokenHash] = {
        tokenHash: true,
        sessionId,
        accountId,
        deviceId,
        deviceName: String(configuredName).slice(0, 160),
        clientType,
        ip: String(ip).slice(0, 64),
        createdAt: now,
        lastUsedAt: now,
        expiresAt,
        revoked: false
      };

      this._writeSessions(sessions);
      return {
        rawToken,
        sessionId,
        deviceId,
        expiresAt,
        session: { id: sessionId, deviceId, expiresAt }
      };
    });
  }

  validateSession(rawToken) {
    if (!rawToken || typeof rawToken !== 'string') return null;
    const tokenHash = cryptoUtils.hashToken(rawToken);
    const sessions = this._readSessions();
    const session = sessions[tokenHash];

    if (!session || session.revoked) return null;
    const now = Date.now();
    // In permanent session mode, sessions never expire due to timeout.
    // Upgrade any legacy sessions with finite expiresAt timestamps so they do not expire.
    if (session.expiresAt) {
      session.expiresAt = null;
      try {
        txnStore.withLock(this.deviceSessionsFile, () => {
          const latest = this._readSessions();
          if (latest[tokenHash] && latest[tokenHash].expiresAt) {
            latest[tokenHash].expiresAt = null;
            this._writeSessions(latest);
          }
        });
      } catch {}
    }

    const account = this.getAccountById(session.accountId);
    if (!account || account.status !== 'active') return null;

    // Debounced lastUsedAt update (at most once every 60 seconds).
    if (now - (session.lastUsedAt || 0) > 60 * 1000) {
      try {
        txnStore.withLock(this.deviceSessionsFile, () => {
          const latest = this._readSessions();
          if (latest[tokenHash]) {
            latest[tokenHash].lastUsedAt = now;
            this._writeSessions(latest);
          }
        });
      } catch (err) {
        console.warn('[AccountManager] Session last-used update warning:', err.message);
      }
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
    return txnStore.withLock(this.deviceSessionsFile, () => {
      const sessions = this._readSessions();
      if (!sessions[tokenHash]) return false;
      delete sessions[tokenHash];
      this._writeSessions(sessions);
      return true;
    });
  }

  revokeDeviceById(accountId, deviceId) {
    if (!accountId || !deviceId) return false;
    return txnStore.withLock(this.deviceSessionsFile, () => {
      const sessions = this._readSessions();
      let count = 0;
      for (const [hash, session] of Object.entries(sessions)) {
        if (session.accountId === accountId && session.deviceId === deviceId) {
          delete sessions[hash];
          count++;
        }
      }
      if (count > 0) this._writeSessions(sessions);
      return count > 0;
    });
  }

  revokeSessionById(accountId, sessionId) {
    if (!accountId || !sessionId) return false;
    return txnStore.withLock(this.deviceSessionsFile, () => {
      const sessions = this._readSessions();
      for (const [hash, session] of Object.entries(sessions)) {
        if (session.accountId === accountId && session.sessionId === sessionId) {
          delete sessions[hash];
          this._writeSessions(sessions);
          return true;
        }
      }
      return false;
    });
  }

  revokeAllSessionsForAccount(accountId, exceptRawToken = null) {
    if (!accountId) return 0;
    const exceptHash = exceptRawToken ? cryptoUtils.hashToken(exceptRawToken) : null;
    return txnStore.withLock(this.deviceSessionsFile, () => {
      const sessions = this._readSessions();
      let count = 0;
      for (const [hash, session] of Object.entries(sessions)) {
        if (session.accountId === accountId && (!exceptHash || hash !== exceptHash)) {
          delete sessions[hash];
          count++;
        }
      }
      if (count > 0) this._writeSessions(sessions);
      return count;
    });
  }

  revokeOtherSessions(accountId, currentRawToken) {
    return this.revokeAllSessionsForAccount(accountId, currentRawToken);
  }

  listSessionsForAccount(accountId) {
    if (!accountId) return [];
    const sessions = this._readSessions();
    const now = Date.now();
    return Object.values(sessions)
      .filter((s) => s.accountId === accountId && !s.revoked && (!s.expiresAt || s.expiresAt > now))
      .map((s) => ({
        sessionId: s.sessionId,
        deviceId: s.deviceId,
        deviceName: s.deviceName,
        clientType: s.clientType,
        ip: s.ip,
        createdAt: s.createdAt,
        lastUsedAt: s.lastUsedAt,
        expiresAt: s.expiresAt
      }))
      .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  }

  // --------------------------------------------------------------------------
  // Invitation system
  // --------------------------------------------------------------------------
  createInvite({
    createdBy = 'owner',
    allowedEmail = null,
    ttlMs = DEFAULT_INVITE_TTL_MS,
    expiresAt = null,
    maxUses = 1,
    note = ''
  } = {}) {
    const now = Date.now();
    const normalizedAllowedEmail = allowedEmail ? normalizeEmail(allowedEmail) : null;
    if (normalizedAllowedEmail && !isValidEmail(normalizedAllowedEmail)) {
      throw accountError('INVALID_INVITE_EMAIL', 'Invitation email restriction is not a valid email address', 400);
    }

    let resolvedExpiresAt;
    if (expiresAt !== null && expiresAt !== undefined) {
      const parsed = Number(expiresAt);
      if (!Number.isFinite(parsed) || parsed <= now) {
        throw accountError('INVALID_INVITE_EXPIRY', 'Invitation expiration must be a future timestamp', 400);
      }
      resolvedExpiresAt = parsed;
    } else {
      const parsedTtl = Number(ttlMs);
      const ttl = Number.isFinite(parsedTtl) && parsedTtl > 0
        ? Math.min(parsedTtl, 90 * 24 * 60 * 60 * 1000)
        : DEFAULT_INVITE_TTL_MS;
      resolvedExpiresAt = now + ttl;
    }

    const parsedMaxUses = Number(maxUses);
    const resolvedMaxUses = Number.isFinite(parsedMaxUses)
      ? Math.min(MAX_INVITE_USES, Math.max(1, Math.floor(parsedMaxUses)))
      : 1;

    // 32 bytes of entropy. The code is a bearer registration capability.
    const code = `inv_${crypto.randomBytes(32).toString('hex')}`;

    return txnStore.withLock(this.invitesFile, () => {
      const invites = this._readInvites();
      invites[code] = {
        code,
        createdBy: String(createdBy || 'owner').slice(0, 254),
        allowedEmail: normalizedAllowedEmail,
        maxUses: resolvedMaxUses,
        usesCount: 0,
        usedBy: [],
        note: String(note || '').slice(0, 200),
        createdAt: now,
        lastUsedAt: null,
        expiresAt: resolvedExpiresAt,
        revoked: false
      };
      this._writeInvites(invites);
      return { ...invites[code] };
    });
  }

  _inviteMessage(reason) {
    switch (reason) {
      case 'missing_code':
        return 'A valid errorrTube invitation is required to create an account. Open the invite link the owner shared with you.';
      case 'expired':
        return 'This invitation has expired. Ask the owner for a new invite link.';
      case 'exhausted':
        return 'This invitation has already reached its use limit. Ask the owner for a new invite link.';
      case 'email_mismatch':
        return 'This invitation is restricted to a different Google account. Sign in with the invited email address.';
      case 'email_required':
        return 'This invitation is email-restricted. Sign in with the Google account it was issued for.';
      case 'invalid_or_revoked':
        return 'This invitation is invalid or was revoked. Ask the owner for a new invite link.';
      default:
        return 'A valid errorrTube invitation is required to create an account.';
    }
  }

  _validateInviteLocked(invites, code, email = null) {
    if (!code || typeof code !== 'string') return { valid: false, reason: 'missing_code' };
    const invite = invites[code];
    if (!invite || invite.revoked) return { valid: false, reason: 'invalid_or_revoked' };
    if (invite.expiresAt && invite.expiresAt <= Date.now()) return { valid: false, reason: 'expired' };
    if (invite.usesCount >= invite.maxUses) return { valid: false, reason: 'exhausted' };
    if (invite.allowedEmail) {
      if (!email) return { valid: false, reason: 'email_required', allowedEmail: invite.allowedEmail };
      if (normalizeEmail(invite.allowedEmail) !== normalizeEmail(email)) {
        return { valid: false, reason: 'email_mismatch', allowedEmail: invite.allowedEmail };
      }
    }
    return { valid: true, invite };
  }

  validateInvite(code, email = null) {
    const invites = this._readInvites();
    return this._validateInviteLocked(invites, code, email);
  }

  _consumeInviteLocked(invites, code, email = null, accountId = null) {
    const check = this._validateInviteLocked(invites, code, email);
    if (!check.valid) return null;
    const invite = invites[code];
    invite.usesCount = (Number(invite.usesCount) || 0) + 1;
    invite.lastUsedAt = Date.now();
    if (!Array.isArray(invite.usedBy)) invite.usedBy = [];
    invite.usedBy.push({
      email: normalizeEmail(email),
      accountId: accountId || null,
      at: invite.lastUsedAt
    });
    // Keep the audit trail bounded.
    if (invite.usedBy.length > 50) invite.usedBy = invite.usedBy.slice(-50);
    return { ...invite };
  }

  consumeInvite(code, email = null) {
    return txnStore.withLock(this.invitesFile, () => {
      const invites = this._readInvites();
      const check = this._validateInviteLocked(invites, code, email);
      if (!check.valid) return check;
      const consumed = this._consumeInviteLocked(invites, code, email);
      this._writeInvites(invites);
      return { valid: Boolean(consumed), invite: consumed };
    });
  }

  listInvites() {
    const invites = this._readInvites();
    const now = Date.now();
    return Object.values(invites)
      .map((invite) => {
        const isExpired = Boolean(invite.expiresAt && invite.expiresAt <= now);
        const isExhausted = (Number(invite.usesCount) || 0) >= (Number(invite.maxUses) || 1);
        const isRevoked = Boolean(invite.revoked);
        return {
          ...invite,
          usedBy: Array.isArray(invite.usedBy) ? invite.usedBy : [],
          isExpired,
          isExhausted,
          isRevoked,
          status: isRevoked ? 'revoked' : isExpired ? 'expired' : isExhausted ? 'used' : 'active'
        };
      })
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  revokeInvite(code) {
    if (!code) return false;
    return txnStore.withLock(this.invitesFile, () => {
      const invites = this._readInvites();
      if (!invites[code]) return false;
      invites[code].revoked = true;
      invites[code].revokedAt = Date.now();
      this._writeInvites(invites);
      return true;
    });
  }

  // --------------------------------------------------------------------------
  // Android single-use handoff engine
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
    const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0
      ? Math.min(opts.ttlMs, 5 * 60 * 1000)
      : HANDOFF_DEFAULT_TTL_MS;
    const appNonce = typeof opts.appNonce === 'string' ? opts.appNonce.slice(0, 128) : '';
    const clientType = opts.clientType === 'firetv'
      ? 'firetv'
      : (opts.clientType === 'web' ? 'web' : 'android');

    const account = this.getAccountById(accountId);
    if (!account) throw accountError('ACCOUNT_NOT_FOUND', 'Account not found', 404);

    const handoffCode = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + ttlMs;

    this.handoffs.set(handoffCode, {
      code: handoffCode,
      accountId,
      sessionToken,
      appNonce,
      clientType,
      expiresAt,
      createdAt: Date.now()
    });

    const result = { handoffCode, expiresAt, sessionToken, appNonce };
    result.toString = () => handoffCode;
    return result;
  }

  findPendingFireTvHandoff(appNonce) {
    if (typeof appNonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(appNonce)) return null;

    const now = Date.now();
    let latest = null;
    for (const [code, item] of this.handoffs.entries()) {
      if (now > item.expiresAt) {
        this.handoffs.delete(code);
        continue;
      }
      if (item.clientType !== 'firetv' || !item.appNonce || !safeEqual(item.appNonce, appNonce)) continue;
      if (!latest || item.createdAt > latest.createdAt) {
        latest = { handoffCode: code, expiresAt: item.expiresAt, createdAt: item.createdAt };
      }
    }

    if (!latest) return null;
    return { handoffCode: latest.handoffCode, expiresAt: latest.expiresAt };
  }

  consumeHandoff(handoffCode, appNonce = null) {
    if (!handoffCode || typeof handoffCode !== 'string') return null;
    const item = this.handoffs.get(handoffCode);
    if (!item) return null;

    // Single-use even when the nonce does not match. This prevents an attacker
    // who observed a code from retrying against a different app login.
    this.handoffs.delete(handoffCode);

    if (Date.now() > item.expiresAt) return null;
    if (item.appNonce) {
      if (typeof appNonce !== 'string' || !safeEqual(item.appNonce, appNonce)) return null;
    }

    const account = this.getAccountById(item.accountId);
    if (!account || account.status !== 'active') return null;

    let sessionToken = item.sessionToken;
    if (!sessionToken) {
      const handoffClientType = item.clientType === 'firetv'
        ? 'firetv'
        : (item.clientType === 'web' ? 'web' : 'android');
      const handoffDeviceName = handoffClientType === 'firetv'
        ? 'Fire TV App'
        : (handoffClientType === 'android' ? 'Android App' : 'Web Browser');
      const newSession = this.createDeviceSession({
        accountId: item.accountId,
        deviceName: handoffDeviceName,
        clientType: handoffClientType
      });
      sessionToken = newSession.rawToken;
    }

    return {
      accountId: item.accountId,
      sessionToken,
      account: this.sanitizeAccount(account)
    };
  }
}

module.exports = AccountManager;

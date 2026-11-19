/**
 * server/cryptoUtils.js
 * 
 * Cryptographic helpers for errorrTube:
 * - AES-256-GCM authenticated encryption/decryption for OAuth tokens at rest
 * - Master key loading and derivation from DATA_DIR/.secret.key or TOKEN_ENCRYPTION_KEY
 * - SHA-256 hashing for session tokens and handoff codes
 * - PKCE (RFC 7636) code_verifier and code_challenge generation
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits for GCM
const AUTH_TAG_LENGTH = 16; // 128 bits

let cachedMasterKey = null;
let cachedMasterKeyDir = null;
let generatedKeyInfo = null;

function resolveKeyDataDir(dataDir) {
  return path.resolve(__dirname, dataDir || process.env.DATA_DIR || 'data');
}

function hasEnvironmentKey() {
  return Boolean(process.env.TOKEN_ENCRYPTION_KEY && process.env.TOKEN_ENCRYPTION_KEY.trim());
}

/**
 * Returns a 32-byte Buffer master encryption key.
 * 1. If TOKEN_ENCRYPTION_KEY is provided in env, hashes it with SHA-256 to guarantee 32 bytes.
 * 2. Otherwise reads or generates a secure 32-byte key in <dataDir>/.secret.key.
 *
 * The cached key is scoped to the data directory so a process that manages more
 * than one data directory cannot accidentally encrypt or decrypt with the wrong key.
 */
function getMasterKey(dataDir) {
  if (hasEnvironmentKey()) {
    return crypto.createHash('sha256').update(process.env.TOKEN_ENCRYPTION_KEY.trim()).digest();
  }

  const targetDir = resolveKeyDataDir(dataDir);
  if (cachedMasterKey && cachedMasterKeyDir === targetDir) return cachedMasterKey;

  const keyFile = path.join(targetDir, '.secret.key');

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile, 'utf8').trim();
      if (raw.length === 64) {
        cachedMasterKey = Buffer.from(raw, 'hex');
        cachedMasterKeyDir = targetDir;
        return cachedMasterKey;
      }
    }
    // Generate new secure key
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600 });
    cachedMasterKey = generated;
    cachedMasterKeyDir = targetDir;
    generatedKeyInfo = { dataDir: targetDir, generatedAt: Date.now(), persisted: true };
    return cachedMasterKey;
  } catch (err) {
    // Never derive a key from a public constant: a read-only or permission-blocked
    // data directory must not silently encrypt refresh tokens with a guessable key.
    // A per-process random key keeps the server running without persisting a
    // credential-encrypting secret; the owner re-authenticates after a restart.
    console.warn('[Crypto] Could not persist the token encryption key:', err.message);
    cachedMasterKey = crypto.randomBytes(32);
    cachedMasterKeyDir = targetDir;
    generatedKeyInfo = { dataDir: targetDir, generatedAt: Date.now(), persisted: false };
    return cachedMasterKey;
  }
}

/**
 * Describes where the master key came from without revealing it. Used to explain
 * why a stored credential cannot be decrypted (for example, a newly generated
 * .secret.key after the original key file was lost).
 */
function getKeyInfo(dataDir) {
  if (hasEnvironmentKey()) {
    return { source: 'environment', persistent: true, generatedAt: null };
  }
  const targetDir = resolveKeyDataDir(dataDir);
  if (generatedKeyInfo && generatedKeyInfo.dataDir === targetDir) {
    return {
      source: 'generated',
      persistent: Boolean(generatedKeyInfo.persisted),
      generatedAt: generatedKeyInfo.generatedAt
    };
  }
  if (fs.existsSync(path.join(targetDir, '.secret.key'))) {
    return { source: 'file', persistent: true, generatedAt: null };
  }
  return { source: 'missing', persistent: false, generatedAt: null };
}

/**
 * Encrypts plaintext string using AES-256-GCM.
 * Returns { iv: string, ciphertext: string, authTag: string }
 */
function encryptToken(plaintext, dataDir) {
  if (typeof plaintext !== 'string' || !plaintext) return null;
  const key = getMasterKey(dataDir);
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: AUTH_TAG_LENGTH });
  
  let ciphertext = cipher.update(plaintext, 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  return {
    iv: iv.toString('hex'),
    ciphertext,
    authTag
  };
}

/**
 * Decrypts an encrypted token bundle created by encryptToken.
 * Returns a structured result so callers can distinguish an unusable key from a
 * corrupt record without ever logging or returning the ciphertext.
 */
function decryptTokenDetailed(encryptedBundle, dataDir) {
  if (!encryptedBundle || typeof encryptedBundle !== 'object') {
    return { ok: false, token: null, reason: 'missing_record' };
  }
  const { iv, ciphertext, authTag } = encryptedBundle;
  if (!iv || !ciphertext || !authTag) {
    return { ok: false, token: null, reason: 'invalid_record' };
  }

  try {
    const key = getMasterKey(dataDir);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'hex'), { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(Buffer.from(authTag, 'hex'));

    let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return { ok: true, token: decrypted, reason: null };
  } catch (err) {
    const keyInfo = getKeyInfo(dataDir);
    const reason = (keyInfo.source === 'generated' || keyInfo.source === 'missing')
      ? 'encryption_key_changed'
      : 'decryption_failed';
    console.warn('[CryptoUtils] Decryption failed (integrity check or invalid key):', err.message);
    return { ok: false, token: null, reason, keySource: keyInfo.source };
  }
}

/**
 * Decrypts an encrypted token bundle created by encryptToken.
 * Returns plaintext string, or null on decryption/authentication failure.
 */
function decryptToken(encryptedBundle, dataDir) {
  return decryptTokenDetailed(encryptedBundle, dataDir).token;
}

/**
 * Computes SHA-256 hash in hex.
 */
function hashToken(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * Generates PKCE code_verifier and code_challenge (RFC 7636).
 */
function generatePkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return {
    verifier,
    challenge,
    codeVerifier: verifier,
    codeChallenge: challenge,
    codeChallengeMethod: 'S256',
    method: 'S256'
  };
}

function resetKeyCache() {
  cachedMasterKey = null;
  cachedMasterKeyDir = null;
  generatedKeyInfo = null;
}

module.exports = {
  getMasterKey,
  getKeyInfo,
  encryptToken,
  decryptToken,
  decryptTokenDetailed,
  hashToken,
  generatePkcePair,
  resetKeyCache
};

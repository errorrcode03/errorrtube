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

/**
 * Returns a 32-byte Buffer master encryption key.
 * 1. If TOKEN_ENCRYPTION_KEY is provided in env, hashes it with SHA-256 to guarantee 32 bytes.
 * 2. Otherwise reads or generates a secure 32-byte key in <dataDir>/.secret.key.
 */
function getMasterKey(dataDir) {
  if (process.env.TOKEN_ENCRYPTION_KEY && process.env.TOKEN_ENCRYPTION_KEY.trim()) {
    return crypto.createHash('sha256').update(process.env.TOKEN_ENCRYPTION_KEY.trim()).digest();
  }

  if (cachedMasterKey) return cachedMasterKey;

  const targetDir = dataDir || (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data'));
  const keyFile = path.join(targetDir, '.secret.key');

  try {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }
    if (fs.existsSync(keyFile)) {
      const raw = fs.readFileSync(keyFile, 'utf8').trim();
      if (raw.length === 64) {
        cachedMasterKey = Buffer.from(raw, 'hex');
        return cachedMasterKey;
      }
    }
    // Generate new secure key
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { mode: 0o600 });
    cachedMasterKey = generated;
    return cachedMasterKey;
  } catch (err) {
    // Fallback in-memory key derived from ADMIN_TOKEN or machine salt
    const fallbackSeed = process.env.ADMIN_TOKEN || 'errorrtube_default_secure_fallback_seed';
    return crypto.createHash('sha256').update(fallbackSeed).digest();
  }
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
 * Returns plaintext string, or null on decryption/authentication failure.
 */
function decryptToken(encryptedBundle, dataDir) {
  if (!encryptedBundle || typeof encryptedBundle !== 'object') return null;
  const { iv, ciphertext, authTag } = encryptedBundle;
  if (!iv || !ciphertext || !authTag) return null;

  try {
    const key = getMasterKey(dataDir);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'hex'), { authTagLength: AUTH_TAG_LENGTH });
    decipher.setAuthTag(Buffer.from(authTag, 'hex'));

    let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.warn('[CryptoUtils] Decryption failed (integrity check or invalid key):', err.message);
    return null;
  }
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
}

module.exports = {
  getMasterKey,
  encryptToken,
  decryptToken,
  hashToken,
  generatePkcePair,
  resetKeyCache
};

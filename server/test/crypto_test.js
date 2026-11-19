const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cryptoUtils = require('../cryptoUtils');

function runTests() {
  console.log('--- Testing CryptoUtils ---');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-crypto-test-'));
  
  try {
    cryptoUtils.resetKeyCache();

    // 1. Encryption & Decryption roundtrip
    const secret = 'ya29.test_google_refresh_token_12345';
    const encrypted = cryptoUtils.encryptToken(secret, tempDir);
    assert(encrypted.iv && encrypted.ciphertext && encrypted.authTag, 'Encrypted bundle must have iv, ciphertext, authTag');
    assert.notStrictEqual(encrypted.ciphertext, secret, 'Ciphertext must not be plaintext');

    const decrypted = cryptoUtils.decryptToken(encrypted, tempDir);
    assert.strictEqual(decrypted, secret, 'Decrypted token must match original plaintext');

    // 2. Tampering detection (GCM auth tag verification)
    const tampered = { ...encrypted, ciphertext: encrypted.ciphertext.slice(0, -2) + 'aa' };
    const tamperedResult = cryptoUtils.decryptToken(tampered, tempDir);
    assert.strictEqual(tamperedResult, null, 'Tampered ciphertext must fail decryption');

    // 3. PKCE pair generation
    const pkce = cryptoUtils.generatePkcePair();
    assert(pkce.verifier && pkce.challenge, 'PKCE pair must contain verifier and challenge');
    assert.strictEqual(typeof pkce.verifier, 'string');
    assert.strictEqual(typeof pkce.challenge, 'string');
    assert.strictEqual(pkce.codeChallengeMethod, 'S256');

    // 4. Token hashing
    const hash1 = cryptoUtils.hashToken('session_token_123');
    const hash2 = cryptoUtils.hashToken('session_token_123');
    const hash3 = cryptoUtils.hashToken('session_token_456');
    assert.strictEqual(hash1, hash2, 'Identical tokens must produce identical hash');
    assert.notStrictEqual(hash1, hash3, 'Different tokens must produce different hash');

    // 5. An unwritable key location must not fall back to a fixed/public seed.
    const savedKeyEnv = process.env.TOKEN_ENCRYPTION_KEY;
    delete process.env.TOKEN_ENCRYPTION_KEY;
    try {
      cryptoUtils.resetKeyCache();
      const blocker = path.join(tempDir, 'not-a-directory');
      fs.writeFileSync(blocker, 'x');
      const fallbackKey = cryptoUtils.getMasterKey(blocker);
      assert.strictEqual(fallbackKey.length, 32, 'Fallback key must be 32 bytes');
      assert.strictEqual(
        cryptoUtils.getMasterKey(blocker).toString('hex'),
        fallbackKey.toString('hex'),
        'Fallback key must stay stable for the process lifetime'
      );
      const fallbackBundle = cryptoUtils.encryptToken('fallback_secret', blocker);
      assert.strictEqual(cryptoUtils.decryptToken(fallbackBundle, blocker), 'fallback_secret');
    } finally {
      if (savedKeyEnv === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = savedKeyEnv;
      cryptoUtils.resetKeyCache();
    }

    console.log('✓ All CryptoUtils tests passed successfully.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runTests();

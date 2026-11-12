const assert = require('assert');
const PairingTokenRegistry = require('../pairingTokens');

console.log('--- Testing PairingTokenRegistry ---');

const registry = new PairingTokenRegistry({ maxOutstanding: 10 });

// 1. Generate token
const token1 = registry.create();
assert(token1 && token1.length === 32, 'Token 1 should be 32 hex chars');
assert.strictEqual(registry.tokens.size, 1);

// 2. Generating another token does not invalidate earlier unused tokens
const token2 = registry.create();
assert(token2 && token2.length === 32, 'Token 2 should be 32 hex chars');
assert.notStrictEqual(token1, token2, 'Tokens must be distinct');
assert.strictEqual(registry.tokens.size, 2, 'Both tokens must remain active and valid');

// 3. Single-use enforcement
const consume1 = registry.consume(token1);
assert.strictEqual(consume1.ok, true, 'First consumption of token1 must succeed');
assert.strictEqual(registry.tokens.size, 1, 'Only token2 remains pending');

// Second attempt to consume token1 must fail with reason 'used'
const consumeAgain = registry.consume(token1);
assert.strictEqual(consumeAgain.ok, false);
assert.strictEqual(consumeAgain.reason, 'used', 'Re-consuming token1 must fail with "used"');

// 4. Token 2 is still valid and can be consumed independently
const consume2 = registry.consume(token2);
assert.strictEqual(consume2.ok, true, 'Token 2 must be consumable independently');
assert.strictEqual(registry.tokens.size, 0);

// 5. Invalid token consumption
const consumeInvalid = registry.consume('deadbeef12345678deadbeef12345678');
assert.strictEqual(consumeInvalid.ok, false);
assert.strictEqual(consumeInvalid.reason, 'invalid');

// 6. Bulk revocation of pending tokens
const token3 = registry.create();
const token4 = registry.create();
assert.strictEqual(registry.tokens.size, 2);
const revoked = registry.revokeAll();
assert.strictEqual(revoked, 2);
assert.strictEqual(registry.tokens.size, 0);
assert.strictEqual(registry.consume(token3).ok, false);

console.log('✔ All PairingTokenRegistry unit tests passed successfully!');

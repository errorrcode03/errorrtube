const assert = require('node:assert/strict');
const PairingTokenRegistry = require('./pairingTokens');

const originalNow = Date.now;
let now = Date.UTC(2026, 0, 1, 0, 0, 0);
Date.now = () => now;

try {
  const registry = new PairingTokenRegistry({ maxOutstanding: 3, maxPerTelegramChat: 2 });

  const qr = registry.create(null, { source: 'qr' });
  const qrRecord = registry.tokens.get(qr);
  assert.equal(qrRecord.expiresAt, null, 'default claim window lasts for the server process');
  now += 2 * 60 * 60 * 1000 + 1;
  assert.equal(registry.consume(qr, now).ok, true, 'a running process keeps the link claimable beyond two hours');
  assert.equal(registry.consume(qr, now).reason, 'used', 'a link is single-use and reports a second claim as already used');

  const linkA = registry.create(null, { source: 'qr' });
  const linkB = registry.create(null, { source: 'qr' });
  assert(linkA && linkB && linkA !== linkB, 'separate devices can receive separate links');
  assert.equal(registry.consume(linkA, now).ok, true);
  assert.equal(registry.tokens.has(linkB), true, 'claiming one device link does not invalidate another pending link');
  assert.equal(registry.consume(linkB, now).ok, true);

  const expiring = registry.create(100, { source: 'legacy-test' });
  const expiresAt = registry.tokens.get(expiring).expiresAt;
  assert.equal(registry.consume(expiring, expiresAt - 1).ok, true, 'finite TTL remains claimable immediately before expiry');
  const expired = registry.create(100, { source: 'legacy-test' });
  assert.equal(registry.consume(expired, now + 100).reason, 'expired', 'finite TTL rejects claims at its expiry boundary');
  assert.equal(registry.consume('not-a-real-token', now).reason, 'invalid');

  const firstTelegram = registry.create(null, { source: 'telegram', chatId: '123' });
  const secondTelegram = registry.create(null, { source: 'telegram', chatId: '123' });
  assert(firstTelegram && secondTelegram, 'one Telegram chat can receive independent links for multiple devices');
  assert.equal(registry.create(null, { source: 'telegram', chatId: '123' }), null, 'per-chat outstanding link limit is enforced');
  assert.equal(registry.revokeTelegramChat('123'), 2, 'revoking a Telegram chat removes its pending links');
  assert.equal(registry.tokens.has(firstTelegram), false);
  assert.equal(registry.tokens.has(secondTelegram), false);

  const bounded = new PairingTokenRegistry({ maxOutstanding: 2 });
  const pendingA = bounded.create(null);
  const pendingB = bounded.create(null);
  assert(pendingA && pendingB);
  assert.equal(bounded.create(null), null, 'the global outstanding-link cap is enforced');
  assert.equal(bounded.revoke(pendingA), true, 'an individual pending link can be revoked');
  assert(bounded.create(null), 'revoking a pending link frees capacity');
  assert.equal(bounded.revokeAll(), 2, 'all pending links can be revoked');
  assert.equal(bounded.tokens.size, 0);

  const beforeRestart = new PairingTokenRegistry();
  const unclaimed = beforeRestart.create(null);
  const afterRestart = new PairingTokenRegistry();
  assert.equal(afterRestart.consume(unclaimed, now).reason, 'invalid', 'a fresh server process has no prior unclaimed links');

  console.log('Pairing token tests passed (process lifetime, single use, independent links, limits, revocation, expiry, restart).');
} finally {
  Date.now = originalNow;
}

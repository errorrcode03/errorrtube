const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AccountManager = require('../accountManager');
const storage = require('../storage');

function runTests() {
  console.log('--- Testing AccountManager ---');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-account-test-'));

  try {
    const mgr = new AccountManager({ dataDir: tempDir });

    // 1. Create Account
    const acc1 = mgr.createAccount({
      googleSub: 'google_sub_1001',
      email: 'Alice@Example.com',
      name: 'Alice',
      refreshToken: 'refresh_token_alice_123',
      role: 'owner'
    });
    assert.strictEqual(acc1.email, 'alice@example.com');
    assert.strictEqual(acc1.role, 'owner');
    assert.strictEqual(acc1.hasRefreshToken, true);

    // Verify token was encrypted at rest on disk
    const diskAccounts = JSON.parse(fs.readFileSync(path.join(tempDir, 'accounts.json'), 'utf8'));
    assert(diskAccounts[acc1.id].encryptedRefreshToken.ciphertext);
    assert.notStrictEqual(diskAccounts[acc1.id].encryptedRefreshToken.ciphertext, 'refresh_token_alice_123');

    // Decrypt token
    const decrypted = mgr.getDecryptedRefreshToken(mgr.getAccountById(acc1.id));
    assert.strictEqual(decrypted, 'refresh_token_alice_123');

    // 2. Duplicate prevention
    assert.throws(() => {
      mgr.createAccount({ googleSub: 'google_sub_1001', email: 'alice@example.com' });
    }, /already exists/);

    // 3. Create second account
    const acc2 = mgr.createAccount({
      googleSub: 'google_sub_2002',
      email: 'Bob@Example.com',
      name: 'Bob',
      refreshToken: 'refresh_token_bob_456',
      role: 'user'
    });
    assert.strictEqual(acc2.email, 'bob@example.com');

    // 4. Multiple Device Sessions per Account
    const dev1 = mgr.createDeviceSession({ accountId: acc1.id, deviceName: 'Alice Laptop', clientType: 'web', ip: '1.1.1.1' });
    const dev2 = mgr.createDeviceSession({ accountId: acc1.id, deviceName: 'Alice Phone', clientType: 'android', ip: '1.1.1.2' });
    const dev3 = mgr.createDeviceSession({ accountId: acc2.id, deviceName: 'Bob iPad', clientType: 'web', ip: '2.2.2.1' });

    assert(dev1.rawToken && dev2.rawToken && dev3.rawToken);
    assert.notStrictEqual(dev1.rawToken, dev2.rawToken);

    // Verify session validation
    const val1 = mgr.validateSession(dev1.rawToken);
    assert.strictEqual(val1.account.id, acc1.id);
    assert.strictEqual(val1.session.deviceName, 'Alice Laptop');

    const val2 = mgr.validateSession(dev2.rawToken);
    assert.strictEqual(val2.account.id, acc1.id);

    const val3 = mgr.validateSession(dev3.rawToken);
    assert.strictEqual(val3.account.id, acc2.id);

    // 5. Independent Device Session Revocation (revoking dev1 must NOT revoke dev2 or dev3)
    const revoked = mgr.revokeSession(dev1.rawToken);
    assert.strictEqual(revoked, true);
    assert.strictEqual(mgr.validateSession(dev1.rawToken), null, 'Dev1 must now be invalid');
    assert.notStrictEqual(mgr.validateSession(dev2.rawToken), null, 'Dev2 must remain valid!');
    assert.notStrictEqual(mgr.validateSession(dev3.rawToken), null, 'Dev3 must remain valid!');

    // Revoke by session id (the identifier the Devices UI uses), scoped to account.
    assert.strictEqual(mgr.revokeSessionById(acc2.id, dev2.sessionId), false, 'Another account cannot revoke this session');
    assert.strictEqual(mgr.revokeSessionById(acc1.id, dev2.sessionId), true);
    assert.strictEqual(mgr.validateSession(dev2.rawToken), null, 'Dev2 must now be invalid after session-id revocation');

    // 6. Revoking all sessions for Account 1 must NOT affect Account 2
    mgr.revokeAllSessionsForAccount(acc1.id);
    assert.strictEqual(mgr.validateSession(dev2.rawToken), null, 'Dev2 must now be invalid');
    assert.notStrictEqual(mgr.validateSession(dev3.rawToken), null, 'Account 2 dev3 must remain valid!');

    // 7. Disabling Account revokes sessions immediately
    mgr.setAccountStatus(acc2.id, 'disabled');
    assert.strictEqual(mgr.validateSession(dev3.rawToken), null, 'Disabled account sessions must be invalid');

    // 8. Invite Code Lifecycle
    const invite = mgr.createInvite({ createdBy: acc1.id, maxUses: 1, allowedEmail: 'charlie@example.com' });
    assert(invite.code.startsWith('inv_'));

    // Wrong email rejected
    const checkWrong = mgr.validateInvite(invite.code, 'eve@example.com');
    assert.strictEqual(checkWrong.valid, false);

    // Correct email accepted & consumed
    const consumed = mgr.consumeInvite(invite.code, 'charlie@example.com');
    assert.strictEqual(consumed.valid, true);

    // Second consumption rejected (single-use exhausted)
    const reConsumed = mgr.consumeInvite(invite.code, 'charlie@example.com');
    assert.strictEqual(reConsumed.valid, false);

    // 9. Android Single-Use Handoff
    acc1.status = 'active';
    mgr.updateAccount(acc1.id, { status: 'active' });
    const handoff = mgr.createHandoff({ accountId: acc1.id });
    assert(handoff.handoffCode);

    // First consumption succeeds
    const handoffResult = mgr.consumeHandoff(handoff.handoffCode);
    assert.strictEqual(handoffResult.accountId, acc1.id);

    // Replay attack / second consumption fails
    const replayed = mgr.consumeHandoff(handoff.handoffCode);
    assert.strictEqual(replayed, null, 'Handoff code must not be reusable');

    // Android handoffs keep their platform metadata for account device lists.
    const androidNonce = 'test_android_nonce_0123456789';
    const androidHandoff = mgr.createHandoff({
      accountId: acc1.id,
      appNonce: androidNonce,
      clientType: 'android',
      ttlMs: 5000
    });
    assert.strictEqual(mgr.consumeHandoff(androidHandoff.handoffCode, 'wrong_nonce_0123456789ab'), null);
    const androidHandoff2 = mgr.createHandoff({
      accountId: acc1.id,
      appNonce: androidNonce,
      clientType: 'android',
      ttlMs: 5000
    });
    const androidResult = mgr.consumeHandoff(androidHandoff2.handoffCode, androidNonce);
    assert(androidResult);
    const androidSession = mgr.validateSession(androidResult.sessionToken);
    assert.strictEqual(androidSession.session.clientType, 'android');
    assert.strictEqual(androidSession.session.deviceName, 'Android App');

    // Expired handoffs are rejected and still consumed.
    const expiredHandoff = mgr.createHandoff({ accountId: acc1.id, ttlMs: 1 });
    const expiredUntil = Date.now() + 10;
    while (Date.now() < expiredUntil) {}
    assert.strictEqual(mgr.consumeHandoff(expiredHandoff.handoffCode), null);

    // 10. Atomic owner bootstrap and invite-only registration
    const bootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-bootstrap-test-'));
    const boot = new AccountManager({ dataDir: bootDir });
    const regOwner = boot.registerAccount({
      googleSub: 'owner_sub',
      email: 'owner@example.com',
      name: 'Owner',
      refreshToken: 'owner_refresh',
      ownerEmail: 'owner@example.com',
      requireInvite: true
    });
    assert.strictEqual(regOwner.role, 'owner');
    assert.strictEqual(regOwner.created, true);

    assert.throws(() => boot.registerAccount({
      googleSub: 'stranger_sub',
      email: 'stranger@example.com',
      name: 'Stranger',
      requireInvite: true
    }), /invitation is required/i);

    const expired = boot.createInvite({ createdBy: 'owner@example.com', ttlMs: 5 });
    const waitUntil = Date.now() + 20;
    while (Date.now() < waitUntil) {}
    assert.strictEqual(boot.validateInvite(expired.code, 'later@example.com').valid, false);
    assert.strictEqual(boot.validateInvite(expired.code, 'later@example.com').reason, 'expired');

    const limited = boot.createInvite({ createdBy: 'owner@example.com', maxUses: 1 });
    const firstUse = boot.registerAccount({
      googleSub: 'member_one_sub',
      email: 'member1@example.com',
      inviteCode: limited.code,
      requireInvite: true
    });
    assert.strictEqual(firstUse.role, 'member');
    assert.throws(() => boot.registerAccount({
      googleSub: 'member_two_sub',
      email: 'member2@example.com',
      inviteCode: limited.code,
      requireInvite: true
    }), /use limit|already reached/i);

    const adminSessions = boot.createDeviceSession({ accountId: regOwner.account.id, deviceName: 'A', clientType: 'web' });
    const otherSessions = boot.createDeviceSession({ accountId: regOwner.account.id, deviceName: 'B', clientType: 'android' });
    assert.strictEqual(boot.listSessionsForAccount(regOwner.account.id).length >= 2, true);
    const revokedOthers = boot.revokeOtherSessions(regOwner.account.id, adminSessions.rawToken);
    assert(revokedOthers >= 1);
    assert.notStrictEqual(boot.validateSession(adminSessions.rawToken), null);
    assert.strictEqual(boot.validateSession(otherSessions.rawToken), null);
    boot.destroy();
    fs.rmSync(bootDir, { recursive: true, force: true });

    // 11. Open Registration (requireInvite: false)
    const openBootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-open-test-'));
    const openBoot = new AccountManager({ dataDir: openBootDir });
    const openOwner = openBoot.registerAccount({
      googleSub: 'owner_sub_open',
      email: 'owner_open@example.com',
      name: 'Owner Open',
      refreshToken: 'owner_refresh_open',
      ownerEmail: 'owner_open@example.com',
      requireInvite: false
    });
    assert.strictEqual(openOwner.role, 'owner');

    // In open mode, any visitor registers directly without an invite code
    const openUser = openBoot.registerAccount({
      googleSub: 'public_user_1',
      email: 'public1@example.com',
      name: 'Public User 1',
      requireInvite: false
    });
    assert.strictEqual(openUser.created, true);
    assert.strictEqual(openUser.role, 'member');
    assert.strictEqual(openUser.account.email, 'public1@example.com');

    // If an invalid or expired invite is passed in open mode, registration STILL succeeds
    const openUserWithBadInvite = openBoot.registerAccount({
      googleSub: 'public_user_2',
      email: 'public2@example.com',
      name: 'Public User 2',
      inviteCode: 'inv_nonexistent_or_expired',
      requireInvite: false
    });
    assert.strictEqual(openUserWithBadInvite.created, true);
    assert.strictEqual(openUserWithBadInvite.role, 'member');
    openBoot.destroy();
    fs.rmSync(openBootDir, { recursive: true, force: true });

    // A relative DATA_DIR must resolve against the server directory, not the
    // caller's current working directory, so different launch methods cannot
    // split accounts/encryption keys across two data directories.
    assert.strictEqual(
      storage.resolveDataDir('./data'),
      path.join(path.resolve(__dirname, '..'), 'data'),
      'Relative DATA_DIR must be anchored to the server directory'
    );
    assert.strictEqual(
      storage.resolveDataDir(path.join(tempDir, 'absolute')),
      path.join(tempDir, 'absolute'),
      'Absolute DATA_DIR must be preserved'
    );

    mgr.destroy();
    console.log('✓ All AccountManager tests passed successfully.');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runTests();

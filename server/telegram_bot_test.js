const assert = require('node:assert/strict');
const { TelegramBotEngine } = require('./telegramBot');

function createStatefulLockManager({ initiallyHeldByPid = null } = {}) {
  let heldByPid = initiallyHeldByPid;
  let acquireAttempts = 0;
  let releaseCalls = 0;
  return {
    acquirePollerLock: () => {
      acquireAttempts++;
      if (heldByPid !== null) {
        return { acquired: false, existingPid: heldByPid };
      }
      heldByPid = process.pid;
      return { acquired: true, pid: process.pid };
    },
    releasePollerLock: () => {
      releaseCalls++;
      if (heldByPid === process.pid) {
        heldByPid = null;
      }
    },
    isHeld: () => heldByPid !== null,
    heldByPid: () => heldByPid,
    stats: () => ({ acquireAttempts, releaseCalls })
  };
}

function makeBot({ token = '123456789:abcdefghijklmnopqrstuvwxyzABCDE', storage = {}, callbacks = {}, lockManager = null } = {}) {
  const sent = [];
  const defaultLock = {
    acquirePollerLock: () => ({ acquired: true, pid: process.pid }),
    releasePollerLock: () => {}
  };
  const bot = new TelegramBotEngine({
    storageAdapter: {
      loadTelegramSubscribers: () => storage.subscribers || {},
      saveTelegramSubscribers: value => { storage.subscribers = structuredClone(value); }
    },
    logger: { log() {}, warn() {}, error() {} },
    lockManager: lockManager || defaultLock
  });
  bot.init({
    botToken: token,
    adminChatId: '100',
    getLocalIp: () => '192.168.1.8',
    getPort: () => 5000,
    getActiveCloudflareUrl: () => 'https://stream.example.test',
    createPairingToken: (ttl, meta) => {
      const code = `code-${++storage.nextCode || (storage.nextCode = 1)}`;
      storage.pairings ||= new Map();
      storage.pairings.set(code, { ttl, meta });
      return code;
    },
    revokeTelegramChat: id => { (storage.revoked ||= []).push(id); },
    revokeTelegramPairingTokens: id => { (storage.revokedPairings ||= []).push(id); },
    getDeviceCount: () => 3,
    ...callbacks
  });
  bot.callApi = async (method, payload) => {
    if (method === 'sendMessage') {
      sent.push(payload);
      if (storage.failedChats?.includes(String(payload.chat_id))) return { ok: false, error_code: 403, description: 'bot was blocked by the user' };
      return { ok: true };
    }
    if (method === 'getWebhookInfo') return storage.webhook || { ok: true, result: { url: '' } };
    if (method === 'getMe') return storage.me || { ok: true, result: { username: 'errorrtube_bot', first_name: 'errorrTube' } };
    if (method === 'getUpdates') {
      storage.getUpdatesCount = (storage.getUpdatesCount || 0) + 1;
      if (storage.pollResponses?.length) return storage.pollResponses.shift();
      if (storage.stopAfterPoll) bot.isPolling = false;
      return { ok: true, result: [] };
    }
    return { ok: true, result: true };
  };
  return { bot, sent, storage };
}

async function main() {
  let { bot, sent, storage } = makeBot({ token: '' });
  assert.equal(bot.init({ botToken: '' }), false, 'missing credentials disable bot');
  ({ bot } = makeBot({ token: 'not-a-token' }));
  assert.equal(await bot.start(), false, 'invalid credentials are rejected before polling');

  ({ bot, sent, storage } = makeBot());
  storage.stopAfterPoll = true;
  let [a, b] = await Promise.all([bot.start(), bot.start()]);
  assert.equal(a, true);
  assert.equal(b, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.getUpdatesCount, 1, 'simultaneous starts create a single poller');
  assert.equal(await bot.start(), true, 'start is idempotent while polling');
  await bot.stop();

  ({ bot, sent, storage } = makeBot());
  await bot.handleIncomingMessage({ chat: { id: 200, type: 'private' }, from: { first_name: 'Sam' }, text: '/start' });
  assert.equal(bot.subscribers.get('200').initiated, true, '/start registers a chat that initiated contact');
  assert.equal(bot.subscribers.get('200').approved, false, '/start does not auto-approve');
  assert.match(sent.at(-1).text, /request was sent to the server owner/i);
  await bot.handleIncomingMessage({ chat: { id: 200, type: 'private' }, from: { first_name: 'Sam' }, text: '/link@errorrtube_bot' });
  assert.equal(storage.pairings?.size || 0, 0, 'unapproved user cannot generate pairing links');

  await bot.handleIncomingMessage({ chat: { id: 100, type: 'private' }, from: { first_name: 'Owner' }, text: '/approve 200' });
  assert.equal(bot.subscribers.get('200').approved, true, 'owner approval authorizes subscriber');
  await bot.handleIncomingMessage({ chat: { id: 200, type: 'private' }, from: { first_name: 'Sam' }, text: '/link@errorrtube_bot' });
  assert.equal(storage.pairings.size, 1, 'approved /link creates a private pairing token');
  const [pairCode, pairDetails] = [...storage.pairings.entries()][0];
  assert.equal(pairDetails.ttl, null, 'Telegram links last until the server process stops');
  assert.equal(pairDetails.meta.maxUses, 1);
  assert.equal(pairDetails.meta.chatId, '200');
  assert.match(sent.at(-1).text, new RegExp(`pair=${pairCode}`));
  assert.match(sent.at(-1).text, /one browser profile once/i);
  await bot.handleIncomingMessage({ chat: { id: 200, type: 'private' }, from: { first_name: 'Sam' }, text: '/link' });
  assert.equal(storage.pairings.size, 2, 'requesting a second device link does not revoke the first pending link');
  assert.match(sent.at(-1).text, /device session lasts 7 days/i);
  assert.equal(await bot.handleIncomingMessage({ chat: { id: 200, type: 'private' }, from: { first_name: 'Sam' }, text: '/status' }), undefined);
  assert.match(sent.at(-1).text, /Paired devices: 3/);

  bot.subscribers.set('300', { id: '300', firstName: 'Lee', initiated: true, approved: true, revoked: false });
  storage.failedChats = ['300'];
  const delivery = await bot.broadcastCloudflareUrl('https://stream.example.test');
  assert.equal(delivery.attempted, 3, 'approved owner, approved subscriber, and newly approved subscriber are attempted');
  assert.equal(delivery.succeeded, 2, 'blocked recipient does not abort sends to other recipients');
  assert.equal(delivery.failed.length, 1);
  const sentFor200 = sent.find(message => String(message.chat_id) === '200' && message.text.includes('Private, one-use pairing link'));
  assert(sentFor200 && /pair=/.test(sentFor200.text), 'approved recipient receives own paired URL');
  const dupDelivery = await bot.broadcastCloudflareUrl('https://stream.example.test');
  assert.equal(dupDelivery.duplicate, true, 'duplicate tunnel event is flagged as duplicate');
  assert.equal(dupDelivery.retried, true, 'duplicate tunnel event retries only failed recipient');
  assert.equal(dupDelivery.attempted, 1, 'only failed recipient was retried');

  // When failed chat unblocks, retry succeeds and removes from failed set
  storage.failedChats = [];
  const retrySuccess = await bot.broadcastCloudflareUrl('https://stream.example.test');
  assert.equal(retrySuccess.succeeded, 1, 'retried recipient succeeds');
  const finalDup = await bot.broadcastCloudflareUrl('https://stream.example.test');
  assert.equal(finalDup.attempted, 0, 'all recipients succeeded, so duplicate event does not re-send');

  storage.pollResponses = [{ ok: false, error_code: 409, description: 'Conflict: another getUpdates request is active' }];
  ({ bot } = makeBot({ storage }));
  bot.isPolling = true;
  bot.sleep = async () => {};
  bot.callApi = async () => ({ ok: false, error_code: 409, description: 'Conflict: another getUpdates request is active' });
  await bot.pollLoop();
  assert.equal(bot.isPolling, false, 'polling conflict stops the poll loop');

  ({ bot, storage } = makeBot({ storage: { webhook: { ok: true, result: { url: 'https://hook.invalid' } } } }));
  assert.equal(await bot.start(), false, 'configured webhook prevents long polling');

  ({ bot, sent, storage } = makeBot());
  bot.subscribers.set('200', { id: '200', firstName: 'Sam', initiated: true, approved: true, revoked: false });
  await bot.handleIncomingMessage({ chat: { id: 200, type: 'private' }, from: { first_name: 'Sam' }, text: '/stop' });
  assert.equal(bot.subscribers.get('200').revoked, true, '/stop revokes future bot link access');
  assert.deepEqual(storage.revoked, ['200'], '/stop revokes associated device sessions and pairing tokens');

  ({ bot, sent, storage } = makeBot());
  bot.subscribers.set('100', { id: '100', firstName: 'Owner', initiated: true, approved: true, revoked: false, isOwner: true });
  bot.subscribers.set('200', { id: '200', firstName: 'Sam', initiated: true, approved: false, revoked: true });
  await bot.handleIncomingMessage({ chat: { id: 100, type: 'private' }, from: { first_name: 'Owner' }, text: '/subscribers@errorrtube_bot' });
  assert.match(sent.at(-1).text, /200/);
  await bot.stop();

  // Test Permanent Website Mode (Cloudflare turned off, /link delivers permanent URL to any user)
  ({ bot, sent, storage } = makeBot({
    callbacks: {
      getPublicOrigin: () => 'https://errorrtube.in',
      isOpenRegistration: () => true,
      isMultiUser: () => true,
      getActiveCloudflareUrl: () => null
    }
  }));

  // 1. Unapproved user requests /link -> directly gets permanent website link
  await bot.handleIncomingMessage({
    chat: { id: 500, type: 'private' },
    from: { first_name: 'Alex' },
    text: '/link'
  });
  const alexLinkMsg = sent.at(-1);
  assert(alexLinkMsg, 'Alex received a response for /link');
  assert.equal(String(alexLinkMsg.chat_id), '500');
  assert.match(alexLinkMsg.text, /https:\/\/errorrtube\.in/, 'Contains permanent website link');
  assert.match(alexLinkMsg.text, /errorrtube\.apk/, 'Contains Android APK link');
  assert(!alexLinkMsg.text.includes('#pair='), 'Does not require or include pairing token');
  assert(!alexLinkMsg.text.includes('trycloudflare.com'), 'Does not include Cloudflare tunnel link');

  // 2. Unapproved user sends /start -> gets website link
  await bot.handleIncomingMessage({
    chat: { id: 501, type: 'private' },
    from: { first_name: 'Beth' },
    text: '/start'
  });
  const bethStartMsg = sent.at(-1);
  assert.match(bethStartMsg.text, /https:\/\/errorrtube\.in/, '/start delivers permanent website link');

  // 3. User requests /status -> shows permanent website status without Cloudflare
  await bot.handleIncomingMessage({
    chat: { id: 500, type: 'private' },
    from: { first_name: 'Alex' },
    text: '/status'
  });
  const statusMsg = sent.at(-1);
  assert.match(statusMsg.text, /Permanent Website:\s*https:\/\/errorrtube\.in/, 'Status lists permanent website');
  assert(!statusMsg.text.includes('Cloudflare tunnel'), 'Status omits Cloudflare tunnel in permanent mode');

  // 4. Owner sends /start -> receives owner welcome with permanent website link
  await bot.handleIncomingMessage({
    chat: { id: 100, type: 'private' },
    from: { first_name: 'Owner' },
    text: '/start'
  });
  const ownerWelcomeMsg = sent.at(-1);
  assert.match(ownerWelcomeMsg.text, /https:\/\/errorrtube\.in/, 'Owner welcome shows permanent website');

  // 5. Server startup notification delivers permanent website link
  await bot.notifyStartup();
  const startupMsg = sent.at(-1);
  assert.match(startupMsg.text, /https:\/\/errorrtube\.in/, 'Startup notice broadcasts permanent website link');

  // ---------------------------------------------------------------------------
  // Lifecycle & Process Lock Regression Tests
  // ---------------------------------------------------------------------------

  // Regression 1: Direct startOnce() lock leak on getWebhookInfo failure
  console.log('[Test] Running Regression 1: startOnce lock release on getWebhookInfo failure');
  {
    const lockMgr = createStatefulLockManager();
    const { bot: testBot, storage: testStorage } = makeBot({ lockManager: lockMgr });
    testStorage.webhook = { ok: false, error: 'Connection refused' };
    const started = await testBot.startOnce();
    assert.equal(started, false, 'startOnce fails when getWebhookInfo fails');
    assert.equal(lockMgr.isHeld(), false, 'polling lock MUST be released on getWebhookInfo failure (no leak)');

    // Now simulated API failure clears; subsequent startOnce succeeds
    testStorage.webhook = { ok: true, result: { url: '' } };
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') return { ok: true, result: { url: '' } };
      if (method === 'getMe') return { ok: true, result: { username: 'errorrtube_bot' } };
      if (method === 'getUpdates') {
        await new Promise(r => setTimeout(r, 50));
        return { ok: true, result: [] };
      }
      return { ok: true };
    };
    const startedAgain = await testBot.startOnce();
    assert.equal(startedAgain, true, 'startOnce succeeds after transient error clears');
    assert.equal(lockMgr.isHeld(), true, 'polling lock is held while polling');
    await testBot.stop();
    assert.equal(lockMgr.isHeld(), false, 'polling lock is released on stop()');
  }

  // Regression 2: Temporary getWebhookInfo failure followed by bounded retry
  console.log('[Test] Running Regression 2: Temporary getWebhookInfo failure retry');
  {
    const lockMgr = createStatefulLockManager();
    const { bot: testBot } = makeBot({ lockManager: lockMgr });
    testBot.sleep = async () => {}; // Instant sleep in tests
    let webhookCallCount = 0;
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') {
        webhookCallCount++;
        if (webhookCallCount === 1) return { ok: false, error: 'Temporary HTTP 502' };
        return { ok: true, result: { url: '' } };
      }
      if (method === 'getMe') return { ok: true, result: { username: 'errorrtube_bot', first_name: 'errorrTube' } };
      if (method === 'getUpdates') {
        testBot.isPolling = false; // Stop after first poll
        return { ok: true, result: [] };
      }
      return { ok: true };
    };

    const started = await testBot.start({ maxAttempts: 3, initialDelayMs: 1 });
    assert.equal(started, true, 'start() succeeds via bounded retry after transient getWebhookInfo failure');
    assert.equal(webhookCallCount, 2, 'getWebhookInfo was retried exactly once after initial failure');
    await testBot.stop();
    assert.equal(lockMgr.isHeld(), false, 'lock released after stopping');
  }

  // Regression 3: getMe failure and retry
  console.log('[Test] Running Regression 3: getMe failure and retry');
  {
    const lockMgr = createStatefulLockManager();
    const { bot: testBot } = makeBot({ lockManager: lockMgr });
    testBot.sleep = async () => {};
    let meCallCount = 0;
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') return { ok: true, result: { url: '' } };
      if (method === 'getMe') {
        meCallCount++;
        if (meCallCount === 1) return { ok: false, error: 'Telegram timeout' };
        return { ok: true, result: { username: 'errorrtube_bot', first_name: 'errorrTube' } };
      }
      if (method === 'getUpdates') {
        testBot.isPolling = false;
        return { ok: true, result: [] };
      }
      return { ok: true };
    };

    const started = await testBot.start({ maxAttempts: 3, initialDelayMs: 1 });
    assert.equal(started, true, 'start() succeeds via bounded retry after transient getMe failure');
    assert.equal(meCallCount, 2, 'getMe was retried once');
    await testBot.stop();
    assert.equal(lockMgr.isHeld(), false, 'lock released after stop');
  }

  // Regression 4: Webhook configured is a non-recoverable configuration problem
  console.log('[Test] Running Regression 4: Webhook configured');
  {
    const lockMgr = createStatefulLockManager();
    const { bot: testBot } = makeBot({ lockManager: lockMgr });
    testBot.sleep = async () => {};
    let webhookCallCount = 0;
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') {
        webhookCallCount++;
        return { ok: true, result: { url: 'https://webhook.site/abc' } };
      }
      return { ok: true };
    };

    const started = await testBot.start({ maxAttempts: 3, initialDelayMs: 1 });
    assert.equal(started, false, 'configured webhook rejects long polling');
    assert.equal(webhookCallCount, 1, 'webhook configuration error is NOT retried');
    assert.equal(lockMgr.isHeld(), false, 'lock is immediately released on webhook detection');
    const status = testBot.getStatus();
    assert.equal(status.readinessReason, 'webhook configured');
  }

  // Regression 5: Another process holding the polling lock
  console.log('[Test] Running Regression 5: Another process holding polling lock');
  {
    const lockMgr = createStatefulLockManager({ initiallyHeldByPid: 88888 });
    const { bot: testBot } = makeBot({ lockManager: lockMgr });
    testBot.sleep = async () => {};
    let calledApi = false;
    testBot.callApi = async () => {
      calledApi = true;
      return { ok: true };
    };

    const started = await testBot.start({ maxAttempts: 3, initialDelayMs: 1 });
    assert.equal(started, false, 'cannot start when another process holds lock');
    assert.equal(calledApi, false, 'must not call Telegram API if lock acquisition fails');
    assert.equal(lockMgr.heldByPid(), 88888, 'must never release a lock owned by another process');
    const status = testBot.getStatus();
    assert.equal(status.readinessReason, 'waiting on another poller');
  }

  // Regression 6: Unexpected poll-loop exit clears isPolling and releases lock
  console.log('[Test] Running Regression 6: Unexpected poll-loop exit');
  {
    const lockMgr = createStatefulLockManager();
    const { bot: testBot } = makeBot({ lockManager: lockMgr });
    let updateCalls = 0;
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') return { ok: true, result: { url: '' } };
      if (method === 'getMe') return { ok: true, result: { username: 'errorrtube_bot' } };
      if (method === 'getUpdates') {
        updateCalls++;
        if (updateCalls === 1) {
          // Delay briefly to allow caller to verify active polling & lock held
          await new Promise(r => setTimeout(r, 50));
          return { ok: true, result: [] };
        }
        throw new Error('Fatal socket crash in getUpdates');
      }
      return { ok: true };
    };

    const started = await testBot.startOnce();
    assert.equal(started, true, 'started polling loop');
    assert.equal(testBot.isPolling, true, 'bot is polling');
    assert.equal(lockMgr.isHeld(), true, 'lock initially held');

    // Wait for the pollLoop promise to settle after the unexpected exception
    await testBot.pollPromise;
    assert.equal(testBot.isPolling, false, 'isPolling must be false after unexpected pollLoop crash');
    assert.equal(lockMgr.isHeld(), false, 'lock must be released after unexpected pollLoop crash');
    const status = testBot.getStatus();
    assert.match(status.lastError, /Fatal socket crash/, 'lastError records the sanitized exception');

    // Verify recovery: bot can be restarted cleanly after crash
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') return { ok: true, result: { url: '' } };
      if (method === 'getMe') return { ok: true, result: { username: 'errorrtube_bot' } };
      if (method === 'getUpdates') {
        testBot.isPolling = false;
        return { ok: true, result: [] };
      }
      return { ok: true };
    };
    const recovered = await testBot.startOnce();
    assert.equal(recovered, true, 'bot can start again after crash because lock was released');
    await testBot.stop();
  }

  // Regression 7: Repeated start calls while already polling are idempotent and preserve single lock
  console.log('[Test] Running Regression 7: Repeated start calls while polling');
  {
    const lockMgr = createStatefulLockManager();
    const { bot: testBot } = makeBot({ lockManager: lockMgr });
    testBot.callApi = async (method) => {
      if (method === 'getWebhookInfo') return { ok: true, result: { url: '' } };
      if (method === 'getMe') return { ok: true, result: { username: 'errorrtube_bot' } };
      if (method === 'getUpdates') {
        // Keep polling until stopped
        await new Promise(r => setTimeout(r, 100));
        return { ok: true, result: [] };
      }
      return { ok: true };
    };

    const first = await testBot.start();
    assert.equal(first, true);
    assert.equal(testBot.isPolling, true);
    const initialAcquires = lockMgr.stats().acquireAttempts;

    // Call start() again while polling
    const second = await testBot.start();
    assert.equal(second, true);
    assert.equal(lockMgr.stats().acquireAttempts, initialAcquires, 'start() while polling must not re-acquire lock');

    // Call startOnce() again while polling
    const third = await testBot.startOnce();
    assert.equal(third, true);
    assert.equal(lockMgr.stats().acquireAttempts, initialAcquires, 'startOnce() while polling must not re-acquire lock');

    await testBot.stop();
    assert.equal(testBot.isPolling, false);
    assert.equal(lockMgr.isHeld(), false);
  }

  // Regression 8: Token redaction in diagnostics
  console.log('[Test] Running Regression 8: Token redaction in diagnostics');
  {
    const sensitiveToken = '987654321:ABCDEFGHIJklmnopqrstuvwxyz012345';
    const { bot: testBot } = makeBot({ token: sensitiveToken });
    testBot.lastApiError = `Error calling https://api.telegram.org/bot${sensitiveToken}/getMe`;
    const status = testBot.getStatus();
    assert(!status.lastError.includes(sensitiveToken), 'Token must never appear in getStatus().lastError');
    assert.match(status.lastError, /\[REDACTED\]/, 'Token is replaced with [REDACTED]');
  }

  console.log('Telegram bot tests passed (mock Telegram API; no real messages sent).');
}

module.exports = main;

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

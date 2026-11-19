const assert = require('node:assert/strict');
const { TelegramBotEngine } = require('./telegramBot');

function makeBot({ token = '123456789:abcdefghijklmnopqrstuvwxyzABCDE', storage = {}, callbacks = {} } = {}) {
  const sent = [];
  const bot = new TelegramBotEngine({
    storageAdapter: {
      loadTelegramSubscribers: () => storage.subscribers || {},
      saveTelegramSubscribers: value => { storage.subscribers = structuredClone(value); }
    },
    logger: { log() {}, warn() {}, error() {} },
    lockManager: {
      acquirePollerLock: () => ({ acquired: true, pid: process.pid }),
      releasePollerLock: () => {}
    }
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

  console.log('Telegram bot tests passed (mock Telegram API; no real messages sent).');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});

/**
 * server/storage_and_coordination_test.js
 * 
 * Verifies:
 * 1. Safe storage resilience (corrupted JSON, non-array types, blocked storage fallback)
 * 2. Process lock singleton server & poller coordination
 * 3. Telegram bot link formatting (• WiFi : "<link>", • Remote : "<link>"), owner approval, and access control
 * 4. Readiness and status diagnostics
 */

const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const processLock = require('./processLock');
const { TelegramBotEngine } = require('./telegramBot');

async function testSafeStorageLogic() {
  console.log('[TEST 1] Testing Safe Storage Resilience & Fallbacks...');

  // Simulate client-side safe storage logic in Node environment
  class MockMemoryStorage {
    constructor() { this.store = new Map(); }
    getItem(key) { return this.store.has(key) ? this.store.get(key) : null; }
    setItem(key, value) { this.store.set(key, String(value)); }
    removeItem(key) { this.store.delete(key); }
    clear() { this.store.clear(); }
    get length() { return this.store.size; }
    key(i) { return Array.from(this.store.keys())[i] || null; }
  }

  // 1. Corrupted JSON recovery
  const mem = new MockMemoryStorage();
  mem.setItem('drivestream_user', '{bad-json-syntax}');
  
  function getJSON(storage, key, fallback) {
    try {
      const val = storage.getItem(key);
      if (!val) return fallback;
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }

  const user = getJSON(mem, 'drivestream_user', null);
  assert.equal(user, null, 'Malformed JSON returns fallback rather than throwing');

  // 2. Non-array favorites migration
  mem.setItem('drivestream_favorites', '{"movie-1": true}');
  function getFavorites(storage) {
    const val = getJSON(storage, 'drivestream_favorites', []);
    if (!Array.isArray(val)) {
      storage.setItem('drivestream_favorites', '[]');
      return [];
    }
    return val;
  }
  const favs = getFavorites(mem);
  assert.deepEqual(favs, [], 'Non-array favorites auto-repairs to empty array');
  assert.equal(mem.getItem('drivestream_favorites'), '[]', 'Repaired array persisted');

  // 3. Blocked Storage (SecurityError)
  const throwingStorage = {
    getItem() { throw new Error('SecurityError: Access is denied for this document'); },
    setItem() { throw new Error('SecurityError: Access is denied for this document'); },
    removeItem() { throw new Error('SecurityError: Access is denied for this document'); }
  };

  class SafeStorageWrapper {
    constructor(backing) {
      this.primary = backing;
      this.fallback = new MockMemoryStorage();
      this.failed = false;
    }
    getItem(key, defaultVal = null) {
      if (this.failed) return this.fallback.getItem(key) ?? defaultVal;
      try {
        return this.primary.getItem(key) ?? defaultVal;
      } catch {
        this.failed = true;
        return this.fallback.getItem(key) ?? defaultVal;
      }
    }
    setItem(key, val) {
      if (this.failed) return this.fallback.setItem(key, val);
      try {
        this.primary.setItem(key, val);
      } catch {
        this.failed = true;
        this.fallback.setItem(key, val);
      }
    }
  }

  const safe = new SafeStorageWrapper(throwingStorage);
  // Setting item when primary throws SecurityError falls back to memory without crash
  safe.setItem('test_key', 'test_value');
  assert.equal(safe.getItem('test_key'), 'test_value', 'Stored value retrieved from fallback memory storage');
  assert.equal(safe.failed, true, 'Marked primary storage as failed');

  console.log('  -> Safe storage resilience tests passed.');
}

async function testProcessLockCoordination() {
  console.log('[TEST 2] Testing Process Lock Singleton & Coordination...');

  // 1. Poller lock acquisition
  let existingPoller = null;
  try {
    if (fs.existsSync(processLock.POLLER_LOCK_FILE)) {
      existingPoller = JSON.parse(fs.readFileSync(processLock.POLLER_LOCK_FILE, 'utf8'));
    }
  } catch {}

  if (existingPoller && existingPoller.pid && processLock.isPidAlive(existingPoller.pid) && existingPoller.pid !== process.pid) {
    // Active daemon holds the lock
    const lockAttempt = processLock.acquirePollerLock();
    assert.equal(lockAttempt.acquired, false, 'Rejects lock when active server holds it');
    assert.equal(lockAttempt.existingPid, existingPoller.pid, 'Identifies active holding PID');
  } else {
    // Standalone environment
    const firstPoller = processLock.acquirePollerLock();
    assert.equal(firstPoller.acquired, true, 'First poller lock succeeds');

    const secondPoller = processLock.acquirePollerLock();
    assert.equal(secondPoller.acquired, false, 'Concurrent poller lock is denied');

    processLock.releasePollerLock();
    const thirdPoller = processLock.acquirePollerLock();
    assert.equal(thirdPoller.acquired, true, 'Poller lock succeeds after release');
    processLock.releasePollerLock();
  }

  // 2. Server lock PID liveness check
  assert.equal(processLock.isPidAlive(process.pid), true, 'Current process PID is alive');
  assert.equal(processLock.isPidAlive(999999999), false, 'Non-existent PID is not alive');

  console.log('  -> Process lock coordination tests passed.');
}

async function testTelegramChatFormattingAndApproval() {
  console.log('[TEST 3] Testing Telegram Link Chat Formatting & Admin Approval...');

  const mockStorage = {
    subscribers: {
      '100': { firstName: 'Admin', username: 'admin', isOwner: true, initiated: true, approved: true, revoked: false }
    }
  };
  const sentMessages = [];
  const pairingsGenerated = [];

  const bot = new TelegramBotEngine({
    storageAdapter: {
      loadTelegramSubscribers: () => mockStorage.subscribers,
      saveTelegramSubscribers: val => { mockStorage.subscribers = structuredClone(val); }
    },
    logger: { log() {}, warn() {}, error() {} }
  });

  bot.init({
    botToken: '123456789:abcdefghijklmnopqrstuvwxyzABCDE',
    adminChatId: '100',
    getLocalIp: () => '192.168.1.50',
    getPort: () => 5000,
    getActiveCloudflareUrl: () => 'https://global-stream.trycloudflare.com',
    createPairingToken: (ttl, meta) => {
      const pairCode = `test-pair-${pairingsGenerated.length + 1}`;
      pairingsGenerated.push({ pairCode, ttl, meta });
      return pairCode;
    },
    revokeTelegramChat: () => {},
    revokeTelegramPairingTokens: () => {},
    getDeviceCount: () => 1
  });

  bot.callApi = async (method, payload) => {
    if (method === 'sendMessage') {
      sentMessages.push(payload);
      return { ok: true, result: { message_id: sentMessages.length } };
    }
    if (method === 'getWebhookInfo') return { ok: true, result: { url: '' } };
    if (method === 'getMe') return { ok: true, result: { username: 'errorrtube_bot', first_name: 'errorrTube' } };
    return { ok: true };
  };

  // 1. Owner sends /start -> Receives welcome with • WiFi and • Remote links
  await bot.handleIncomingMessage({
    chat: { id: 100, type: 'private' },
    from: { first_name: 'Admin', username: 'admin' },
    text: '/start'
  });

  const ownerWelcome = sentMessages.find(m => String(m.chat_id) === '100');
  assert(ownerWelcome, 'Owner received welcome message');
  assert.match(ownerWelcome.text, /• WiFi : "http:\/\/192\.168\.1\.50:5000\/#pair=test-pair-1&network=lan"/, 'Formats WiFi link with a private URL fragment');
  assert.match(ownerWelcome.text, /• Remote : "https:\/\/global-stream\.trycloudflare\.com\/#pair=test-pair-1&network=remote"/, 'Formats current Remote link with its network target');
  assert.match(ownerWelcome.text, /Owner Admin Commands:/, 'Shows owner admin commands');

  // 2. Another user (e.g. Device 2 / User 'Ankita') sends /start
  await bot.handleIncomingMessage({
    chat: { id: 202, type: 'private' },
    from: { first_name: 'Ankita', username: 'ankita_dev' },
    text: '/start'
  });

  const ankitaResponse = sentMessages.find(m => String(m.chat_id) === '202');
  assert(ankitaResponse, 'Ankita received access request confirmation');
  assert.match(ankitaResponse.text, /Access Request Submitted/, 'Informs Ankita that access request is submitted');
  assert.match(ankitaResponse.text, /Your Chat ID: <code>202<\/code>/, 'Shows Ankita her chat ID');

  // Verify Owner was notified with approval instructions
  const ownerNotification = sentMessages.filter(m => String(m.chat_id) === '100').at(-1);
  assert(ownerNotification, 'Owner received notification of request');
  assert.match(ownerNotification.text, /From:\s*<b>Ankita<\/b>/, 'Owner notified about Ankita');
  assert.match(ownerNotification.text, /\/approve 202/, 'Owner shown exact /approve 202 command');

  // 3. Ankita cannot request links before approval
  await bot.handleIncomingMessage({
    chat: { id: 202, type: 'private' },
    from: { first_name: 'Ankita' },
    text: '/link'
  });
  const unapprovedLinkNotice = sentMessages.filter(m => String(m.chat_id) === '202').at(-1);
  assert.match(unapprovedLinkNotice.text, /links are issued only after approval/i, 'Unapproved user cannot receive link');

  // 4. Owner approves Ankita via /approve 202
  await bot.handleIncomingMessage({
    chat: { id: 100, type: 'private' },
    from: { first_name: 'Admin' },
    text: '/approve 202'
  });

  const ankitaApprovalNotice = sentMessages.filter(m => String(m.chat_id) === '202').at(-1);
  assert.match(ankitaApprovalNotice.text, /Access Approved!/, 'Ankita receives approval message');

  // 5. Ankita sends /link -> Receives personal pairing link with • WiFi and • Remote
  await bot.handleIncomingMessage({
    chat: { id: 202, type: 'private' },
    from: { first_name: 'Ankita' },
    text: '/link'
  });

  const ankitaLinks = sentMessages.filter(m => String(m.chat_id) === '202').at(-1);
  assert.match(ankitaLinks.text, /Private, one-use pairing link for Ankita/, 'Addressed to Ankita');
  assert.match(ankitaLinks.text, /• WiFi : "http:\/\/192\.168\.1\.50:5000\/#pair=test-pair-2&network=lan"/, 'Ankita WiFi link formatted correctly');
  assert.match(ankitaLinks.text, /• Remote : "https:\/\/global-stream\.trycloudflare\.com\/#pair=test-pair-2&network=remote"/, 'Ankita Remote link formatted correctly');

  // 6. Broadcast Cloudflare URL
  const broadcastResult = await bot.broadcastCloudflareUrl('https://new-tunnel.trycloudflare.com');
  assert.equal(broadcastResult.attempted, 2, 'Delivered to both approved Admin and Ankita');
  assert.equal(broadcastResult.succeeded, 2, 'Both deliveries succeeded');

  // Check the broadcast message received by Ankita
  const ankitaBroadcast = sentMessages.filter(m => String(m.chat_id) === '202').at(-1);
  assert.match(ankitaBroadcast.text, /Private, one-use pairing link for Ankita/, 'Broadcast personalized for Ankita');
  assert.match(ankitaBroadcast.text, /• WiFi : "http:\/\/192\.168\.1\.50:5000\/#pair=test-pair-4&network=lan"/, 'Broadcast WiFi link');
  assert.match(ankitaBroadcast.text, /• Remote : "https:\/\/new-tunnel\.trycloudflare\.com\/#pair=test-pair-4&network=remote"/, 'Broadcast uses the current Remote link');

  // 7. Status report
  const status = bot.getStatus();
  assert.equal(status.configured, true);
  assert.equal(status.approvedRecipientsCount, 2);
  assert.equal(status.pendingRecipientsCount, 0);
  assert.equal(status.ownerInitiated, true);

  console.log('  -> Telegram chat formatting, access control, and approval tests passed.');
}

async function testNetworkInterfacePrioritization() {
  console.log('[TEST 4] Testing Network Interface Prioritization (LAN / Wi-Fi)...');
  const { getLocalIp } = require('./index');

  // Case 1: Multiple adapters including WSL/Hyper-V virtual switch and Wi-Fi
  const mockInterfaces = {
    'vEthernet (WSL)': [
      { address: '172.28.16.1', family: 'IPv4', internal: false }
    ],
    'VirtualBox Host-Only Network': [
      { address: '192.168.56.1', family: 'IPv4', internal: false }
    ],
    'Wi-Fi': [
      { address: '192.168.0.105', family: 'IPv4', internal: false }
    ],
    'Loopback Pseudo-Interface 1': [
      { address: '127.0.0.1', family: 'IPv4', internal: true }
    ]
  };

  const selectedIp = getLocalIp(mockInterfaces);
  assert.equal(selectedIp, '192.168.0.105', 'Prioritizes physical Wi-Fi over WSL and VirtualBox');

  // Case 2: Ethernet vs Docker
  const dockerVsEth = {
    'docker0': [
      { address: '172.17.0.1', family: 'IPv4', internal: false }
    ],
    'Ethernet 2': [
      { address: '10.0.0.42', family: 'IPv4', internal: false }
    ]
  };
  assert.equal(getLocalIp(dockerVsEth), '10.0.0.42', 'Prioritizes Ethernet over docker0');

  // Case 3: Explicit HOST_IP override
  const prevHostIp = process.env.HOST_IP;
  process.env.HOST_IP = '192.168.1.99';
  assert.equal(getLocalIp(mockInterfaces), '192.168.1.99', 'Honors HOST_IP environment override');
  if (prevHostIp) process.env.HOST_IP = prevHostIp;
  else delete process.env.HOST_IP;

  // Case 4: No non-internal IPv4 falls back to localhost
  const loopbackOnly = {
    'lo': [{ address: '127.0.0.1', family: 'IPv4', internal: true }]
  };
  assert.equal(getLocalIp(loopbackOnly), 'localhost', 'Falls back to localhost when no valid interface exists');

  console.log('  -> Network interface prioritization tests passed.');
}

async function runAll() {
  try {
    await testSafeStorageLogic();
    await testProcessLockCoordination();
    await testTelegramChatFormattingAndApproval();
    await testNetworkInterfacePrioritization();
    console.log('\n=============================================================');
    console.log('ALL STORAGE, COORDINATION, & TELEGRAM TESTS PASSED CLEANLY');
    console.log('=============================================================\n');
    process.exit(0);
  } catch (err) {
    console.error('Test Suite Failed:', err);
    process.exit(1);
  }
}

runAll();

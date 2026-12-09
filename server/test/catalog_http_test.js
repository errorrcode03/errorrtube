/**
 * Focused HTTP checks for the structured catalog and canonical watch route.
 *
 * Runs the real server against a temporary DATA_DIR with an owner account and a
 * member account, so owner-only editing and member discovery boundaries are
 * exercised through the same middleware as production.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { hashToken } = require('../cryptoUtils');

const OWNER_TOKEN = 'catalog_http_owner_token';
const MEMBER_TOKEN = 'catalog_http_member_token';
const PORT = 43671;
const LAN_ADDRESS = Object.values(os.networkInterfaces()).flat().find((item) => item && item.family === 'IPv4' && !item.internal)?.address || '127.0.0.1';
const BASE = `http://${LAN_ADDRESS}:${PORT}`;

function request(method, reqPath, { cookie = '', body = null } = {}, hostname = LAN_ADDRESS) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
      headers.Origin = `http://${hostname}:${PORT}`;
    }
    const req = http.request({ hostname, port: PORT, path: reqPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForHealth(child) {
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  for (let i = 0; i < 50; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      const res = await request('GET', '/api/health');
      if (res.status === 200 && res.json?.app === 'errorrTube') return;
    } catch {}
  }
  throw new Error(`Server did not become healthy. Output:\n${output}`);
}

function entry(id, title, status, extra = {}) {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    fileId: id,
    driveName: `${title}.mp4`,
    mimeType: 'video/mp4',
    size: 1000,
    driveCreatedTime: now,
    driveModifiedTime: now,
    title,
    titleSource: 'owner',
    titleConfidence: 0.95,
    titleNeedsReview: false,
    suggestedCategory: '',
    description: `${title} description`,
    category: extra.category || '',
    tags: extra.tags || [],
    thumbnailOverride: '',
    status,
    publishedAt: status === 'published' ? now : null,
    addedAt: extra.addedAt || now,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    durationMillis: extra.durationMillis === undefined ? 600000 : extra.durationMillis,
    width: 1280,
    height: 720,
    folderId: 'folder_catalog_test',
    folderName: extra.folderName || 'Catalog Test',
    mediaTitle: '',
    subtitles: [],
    accessVerified: extra.accessVerified !== false,
    restricted: Boolean(extra.restricted)
  };
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-catalog-http-'));
  const now = Date.now();
 fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
    acc_owner: { id: 'acc_owner', googleSub: 'g_owner', email: 'owner@example.com', name: 'Owner', role: 'owner', status: 'active', createdAt: now, lastLoginAt: now },
    acc_member: { id: 'acc_member', googleSub: 'g_member', email: 'member@example.com', name: 'Member', role: 'member', status: 'active', createdAt: now, lastLoginAt: now }
  }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'device_sessions.json'), JSON.stringify({
    [hashToken(OWNER_TOKEN)]: { accountId: 'acc_owner', sessionId: 'sess_owner', deviceId: 'device_owner', deviceName: 'Owner browser', clientType: 'web', ip: '127.0.0.1', createdAt: now, lastUsedAt: now, expiresAt: null, revoked: false, tokenHash: true },
    [hashToken(MEMBER_TOKEN)]: { accountId: 'acc_member', sessionId: 'sess_member', deviceId: 'device_member', deviceName: 'Member browser', clientType: 'web', ip: '127.0.0.1', createdAt: now, lastUsedAt: now, expiresAt: null, revoked: false, tokenHash: true }
  }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'catalog.json'), JSON.stringify({
    version: 1,
    updatedAt: new Date(now).toISOString(),
    videos: {
      videoAlpha: entry('videoAlpha', 'Alpha Published', 'published', { category: 'Action', tags: ['Hero', 'Space'] }),
      videoBeta: entry('videoBeta', 'Beta Unlisted', 'unlisted', { category: 'Action', tags: ['Hero'], addedAt: '2026-01-02T00:00:00.000Z' }),
      videoDraft: entry('videoDraft', 'Draft Secret', 'draft', { category: 'Drama', tags: ['Hidden'] }),
      videoRestricted: entry('videoRestricted', 'Restricted Alpha', 'published', { category: 'Action', tags: ['Hero'], restricted: true }),
      videoLegacy: entry('videoLegacy', 'Legacy Alpha Hidden', 'published', { category: 'Action', tags: ['Hero'], accessVerified: false }),
      videoComedy: entry('videoComedy', 'Gamma Comedy', 'published', { category: 'Comedy', tags: ['Funny'] })
    }
  }), 'utf8');

  const child = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'false',
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: BASE,
      ADMIN_TOKEN: '',
      TELEGRAM_BOT_TOKEN: ''
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const owner = `errorrtube_session=${OWNER_TOKEN}`;
  const member = `errorrtube_session=${MEMBER_TOKEN}`;
  let passed = 0;
  const check = (name, condition) => {
    assert.ok(condition, name);
    passed += 1;
    console.log(` ok ${name}`);
  };

  try {
    await waitForHealth(child);
    const memberSearch = await request('GET', '/api/catalog/search?pageSize=10', { cookie: member });
    check('member search is authenticated', memberSearch.status === 200);
    check('member search returns every verified non-restricted entry regardless of status',
      memberSearch.json.items.map((item) => item.fileId).sort().join(',') === 'videoAlpha,videoBeta,videoComedy,videoDraft');
    check('member search reports a bounded total', memberSearch.json.total === 4);
    check('draft and unlisted results contribute their facets for members',
      memberSearch.json.categories.some((item) => item.name === 'Drama'));
    check('restricted and unverified results stay absent from member search',
      !memberSearch.json.items.some((item) => ['videoRestricted', 'videoLegacy'].includes(item.fileId)));

    const memberPaginationFirst = await request('GET', '/api/catalog/search?pageSize=2&page=1&sort=newest', { cookie: member });
    const memberPaginationSecond = await request('GET', '/api/catalog/search?pageSize=2&page=2&sort=newest', { cookie: member });
    check('member search paginates verified drafts and unlisted videos',
      memberPaginationFirst.json.total === 4 &&
      memberPaginationFirst.json.items.length === 2 &&
      memberPaginationFirst.json.hasMore === true &&
      memberPaginationSecond.json.items.length === 2 &&
      memberPaginationSecond.json.hasMore === false);

    const memberDraftSearch = await request('GET', '/api/catalog/search?q=Draft&includeDraft=1', { cookie: member });
    check('member finds verified drafts without a privileged opt-in', memberDraftSearch.status === 200 && memberDraftSearch.json.total === 1);

    const ownerSearch = await request('GET', '/api/catalog/search?includeDraft=1&pageSize=10', { cookie: owner });
    check('owner search sees drafts, restricted and unverified records',
      ownerSearch.status === 200 && ['videoAlpha', 'videoDraft', 'videoRestricted', 'videoLegacy', 'videoComedy'].every((id) => ownerSearch.json.items.some((item) => item.fileId === id)));

    const memberHome = await request('GET', '/api/catalog/home', { cookie: member });
    check('member home succeeds', memberHome.status === 200);
    const memberHomeIds = [...memberHome.json.sections.recentlyAdded, ...memberHome.json.sections.popular, ...memberHome.json.sections.forYou.items].map((item) => item.fileId);
    check('member home exposes verified drafts and unlisted videos',
      memberHomeIds.includes('videoDraft') && memberHomeIds.includes('videoBeta'));
    check('member home never exposes the restricted multiverse or unverified videos',
      !memberHomeIds.some((id) => ['videoRestricted', 'videoLegacy'].includes(id)));

    const draftWatchMember = await request('GET', '/api/catalog/watch/videoDraft', { cookie: member });
    check('member can open a draft watch page', draftWatchMember.status === 200 && draftWatchMember.json.catalog.status === 'draft');
    const draftWatchOwner = await request('GET', '/api/catalog/watch/videoDraft', { cookie: owner });
    check('owner can open a draft watch page', draftWatchOwner.status === 200 && draftWatchOwner.json.catalog.status === 'draft');
    const publishedWatchMember = await request('GET', '/api/catalog/watch/videoAlpha', { cookie: member });
    check('member can open a published watch page', publishedWatchMember.status === 200 && publishedWatchMember.json.video.id === 'videoAlpha');
    check('watch page carries a player-ready video and related items',
      publishedWatchMember.json.video.id === 'videoAlpha' && publishedWatchMember.json.video.displayTitle === 'Alpha Published');
    check('related videos respect the member boundary',
      !publishedWatchMember.json.related.some((item) => ['videoRestricted', 'videoLegacy'].includes(item.fileId)));

    const refresh = await request('GET', '/api/catalog/watch/videoAlpha', { cookie: member });
    check('direct watch URL is stable across refresh', refresh.status === 200 && refresh.json.video.id === 'videoAlpha');
    const restrictedWatch = await request('GET', '/api/catalog/watch/videoRestricted', { cookie: member });
    check('restricted multiverse content stays unavailable to members', restrictedWatch.status === 403 || restrictedWatch.status === 404);
    const legacyWatch = await request('GET', '/api/catalog/watch/videoLegacy', { cookie: member });
    check('legacy unverified records stay unavailable to members', legacyWatch.status === 403 || legacyWatch.status === 404);

    const memberEdit = await request('PUT', '/api/catalog/videoAlpha', { cookie: member, body: { title: 'Hacked' } });
    check('member cannot edit catalog metadata', memberEdit.status === 403);
    const memberStats = await request('GET', '/api/catalog/stats', { cookie: member });
    check('member cannot read owner catalog statistics', memberStats.status === 403);
    const memberBackfill = await request('POST', '/api/catalog/backfill', { cookie: member, body: {} });
    check('member cannot start a catalog backfill', memberBackfill.status === 403);
 const localMemberEdit = await request('PUT', '/api/catalog/videoAlpha', { cookie: member, body: { title: 'Local hacked' } }, '127.0.0.1');
 check('loopback member sessions still cannot edit catalog metadata', localMemberEdit.status === 403);
 const localMemberStats = await request('GET', '/api/catalog/stats', { cookie: member }, '127.0.0.1');
 check('loopback member sessions still cannot read owner catalog statistics', localMemberStats.status === 403);

    const ownerEdit = await request('PUT', '/api/catalog/videoDraft', {
      cookie: owner,
      body: { title: 'Draft Published Now', description: 'Owner edited', tags: ['Featured'], status: 'published' }
    });
    check('owner can edit and publish a draft', ownerEdit.status === 200 && ownerEdit.json.catalog.status === 'published');
    const memberNowPublished = await request('GET', '/api/catalog/watch/videoDraft', { cookie: member });
    check('publishing makes the same watch page available without changing access rules', memberNowPublished.status === 200);
    const invalidEdit = await request('PUT', '/api/catalog/videoAlpha', { cookie: owner, body: { status: 'public' } });
    check('invalid publication status is rejected', invalidEdit.status === 400);

    const ownerStats = await request('GET', '/api/catalog/stats', { cookie: owner });
    check('owner can read catalog statistics', ownerStats.status === 200 && ownerStats.json.total === 6);

    const spaWatch = await request('GET', '/watch/videoAlpha');
    check('the canonical watch path is served by the app shell', spaWatch.status === 200 && /text\/html/.test(spaWatch.headers['content-type'] || ''));

    console.log(`\n${passed} catalog HTTP checks passed`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

/**
 * server/test/multiverse_visibility_test.js
 *
 * Focused regression coverage for the member visibility policy: members can see,
 * browse, and play every folder and verified video under the configured shared
 * library root except the "multiverse" folder and everything inside it. The
 * folder-name match trims whitespace and ignores case. The owner keeps full
 * access, including the multiverse tree.
 *
 * Runs the real server against a temporary DATA_DIR and a scripted Google Drive
 * mock, covering normal and nested folders, pagination, playable videos, and
 * direct folder/video/stream ID requests.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 43672;
// Use the LAN address so the member session is not treated as a trusted
// loopback owner by the catalog/admin local-request shortcuts.
const BASE_HOST = Object.values(os.networkInterfaces()).flat().find((item) => item && item.family === 'IPv4' && !item.internal)?.address || '127.0.0.1';
const OWNER_EMAIL = 'alice@example.com';
const MEMBER_EMAIL = 'bob@example.com';
const OWNER_TOKEN = 'multiverse_owner_token';
const MEMBER_TOKEN = 'multiverse_member_token';
const TOKEN_KEY = 'multiverse_visibility_test_key_32_bytes!';

process.env.TOKEN_ENCRYPTION_KEY = TOKEN_KEY;
const { hashToken, encryptToken } = require('../cryptoUtils');

const MIME_FOLDER = 'application/vnd.google-apps.folder';

function makeFolder(id, name) {
  return {
    id,
    name,
    mimeType: MIME_FOLDER,
    createdTime: '2026-01-01T00:00:00.000Z',
    modifiedTime: '2026-01-02T00:00:00.000Z'
  };
}

function makeVideo(id, name, size = 100000) {
  return {
    id,
    name,
    mimeType: 'video/mp4',
    size: String(size),
    createdTime: '2026-01-03T00:00:00.000Z',
    modifiedTime: '2026-01-04T00:00:00.000Z',
    videoMediaMetadata: { width: 1280, height: 720, durationMillis: '60000' },
    capabilities: { canDownload: true },
    permissions: [{ role: 'reader', type: 'anyone' }]
  };
}

// Every folder below is a direct child map. The multiverse tree appears as the
// exact name, a whitespace/case variant at the root, and a nested variant
// inside an otherwise normal folder.
const ROOT_ID = 'shared_library_root_folder';
const TREE = {
  [ROOT_ID]: [
    makeFolder('f_movies', 'Movies'),
    makeFolder('f_mv', 'Multiverse'),
    makeFolder('f_mv_case', '  MuLtIvErSe  '),
    makeFolder('f_cartoons', 'Cartoons '),
    makeVideo('root_video', 'Root Movie.mp4')
  ],
  f_movies: [
    makeFolder('f_mv_nested', 'MULTIVERSE'),
    makeVideo('movies_video', 'Movie One.mp4')
  ],
  f_mv: [
    makeVideo('mv_video', 'Multiverse Clip.mp4'),
    makeFolder('f_mv_sub', 'Season 1')
  ],
  f_mv_sub: [makeVideo('mv_video_nested', 'Multiverse Deep Clip.mp4')],
  f_mv_case: [makeVideo('mv_upper_video', 'Upper Clip.mp4')],
  f_mv_nested: [makeVideo('mv_nested_video', 'Nested Variant Clip.mp4')],
  f_cartoons: [
    makeFolder('f_cartoons_sub', 'Season 1'),
    makeVideo('cartoons_ep1', 'Cartoons EP1.mp4')
  ],
  f_cartoons_sub: [makeVideo('cartoons_ep2', 'Cartoons EP2.mp4')]
};

const PARENT_BY_ID = new Map();
const ITEM_BY_ID = new Map();
for (const [parentId, items] of Object.entries(TREE)) {
  for (const item of items) {
    PARENT_BY_ID.set(item.id, parentId);
    ITEM_BY_ID.set(item.id, item);
  }
}

function createMockGoogleServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (params.get('grant_type') === 'refresh_token' && String(params.get('refresh_token') || '').includes('alice')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            access_token: 'mock_refreshed_alice_multiverse',
            expires_in: 3600,
            token_type: 'Bearer'
          }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      });
      return;
    }

    if (url.pathname === '/drive/v3/files') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!token.includes('alice')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Shared library requires the owner credential' } }));
        return;
      }
      const q = String(url.searchParams.get('q') || '');
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch ? parentMatch[1] : ROOT_ID;
      let items = [...(TREE[parentId] || [])];
      if (q.includes("mimeType = '" + MIME_FOLDER + "'")) {
        items = items.filter((item) => item.mimeType === MIME_FOLDER);
      }
      const nameMatch = q.match(/name contains '((?:\\.|[^'])*)'/);
      if (nameMatch) {
        const needle = nameMatch[1].replace(/\\(.)/g, '$1').toLowerCase();
        items = items.filter((item) => item.name.toLowerCase().includes(needle));
      }
      // Simulate small Drive pages so the gateway's aggregation and
      // nextPageToken pass-through paths are both exercised.
      const requested = parseInt(url.searchParams.get('pageSize'), 10) || 1000;
      const pageSize = Math.min(requested, 2);
      const start = parseInt(url.searchParams.get('pageToken'), 10) || 0;
      const page = items.slice(start, start + pageSize);
      const next = start + page.length < items.length ? String(start + page.length) : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ files: page, ...(next ? { nextPageToken: next } : {}) }));
      return;
    }

    if (url.pathname.startsWith('/drive/v3/files/') && req.method === 'GET') {
      const fileId = decodeURIComponent(url.pathname.split('/').pop() || '');
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!token.includes('alice')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Shared library requires the owner credential' } }));
        return;
      }
      const item = ITEM_BY_ID.get(fileId);
      if (!item) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'File not found' } }));
        return;
      }
      if (url.searchParams.get('alt') === 'media') {
        const total = Number(item.size) || 100000;
        const range = req.headers.range;
        let start = 0;
        let end = total - 1;
        let status = 200;
        if (range) {
          const match = String(range).match(/^bytes=(\d+)-(\d*)$/);
          if (match) {
            start = parseInt(match[1], 10);
            end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
            status = 206;
          }
        }
        const length = end - start + 1;
        const headers = {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Length': String(length)
        };
        if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
        res.writeHead(status, headers);
        res.end(Buffer.alloc(length, 0x47));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...item, parents: [PARENT_BY_ID.get(fileId)] }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
}

function request(method, reqPath, { cookie = '', hostname = BASE_HOST, range = null } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (range) headers.Range = range;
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
    req.end();
  });
}

function get(pathname, cookie, hostname) {
  return request('GET', pathname, { cookie, hostname });
}

async function waitForHealth(child) {
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  for (let i = 0; i < 60; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try {
      const res = await get('/api/health');
      if (res.status === 200 && res.json?.app === 'errorrTube') return;
    } catch {}
  }
  throw new Error('Server did not become healthy. Output:\n' + output);
}

function ids(items) {
  return (items || []).map((item) => item.id).sort();
}

async function main() {
  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-multiverse-visibility-'));
  const now = Date.now();

  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
    acc_owner: {
      id: 'acc_owner',
      googleSub: 'g_owner',
      email: OWNER_EMAIL,
      name: 'Owner',
      role: 'owner',
      status: 'active',
      createdAt: now,
      lastLoginAt: now,
      encryptedRefreshToken: encryptToken('mock_refresh_alice', dataDir)
    },
    acc_member: {
      id: 'acc_member',
      googleSub: 'g_member',
      email: MEMBER_EMAIL,
      name: 'Member',
      role: 'member',
      status: 'active',
      createdAt: now,
      lastLoginAt: now
    }
  }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'device_sessions.json'), JSON.stringify({
    [hashToken(OWNER_TOKEN)]: { accountId: 'acc_owner', sessionId: 'sess_owner', deviceId: 'device_owner', deviceName: 'Owner browser', clientType: 'web', ip: '127.0.0.1', createdAt: now, lastUsedAt: now, expiresAt: null, revoked: false, tokenHash: true },
    [hashToken(MEMBER_TOKEN)]: { accountId: 'acc_member', sessionId: 'sess_member', deviceId: 'device_member', deviceName: 'Member browser', clientType: 'web', ip: '127.0.0.1', createdAt: now, lastUsedAt: now, expiresAt: null, revoked: false, tokenHash: true }
  }), 'utf8');

  const child = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR: dataDir,
      ACCOUNT_MODE: 'multi',
      REQUIRE_INVITE: 'false',
      NODE_ENV: 'test',
      PUBLIC_ORIGIN: 'http://' + BASE_HOST + ':' + PORT,
      OWNER_EMAIL,
      GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock_client_secret',
      GOOGLE_OAUTH_TOKEN_URL: 'http://127.0.0.1:' + mockGooglePort + '/token',
      GOOGLE_USERINFO_URL: 'http://127.0.0.1:' + mockGooglePort + '/userinfo',
      GOOGLE_REDIRECT_URI: 'http://' + BASE_HOST + ':' + PORT + '/api/auth/google/callback',
      GOOGLE_DRIVE_API_BASE: 'http://127.0.0.1:' + mockGooglePort + '/drive/v3',
      DEFAULT_FOLDER_ID: ROOT_ID,
      TOKEN_ENCRYPTION_KEY: TOKEN_KEY,
      GOOGLE_REFRESH_TOKEN: '',
      GOOGLE_API_KEY: '',
      MULTIVERSE_FOLDER_NAME: 'multiverse',
      MULTIVERSE_ALLOWED_EMAILS: '',
      TELEGRAM_BOT_TOKEN: '',
      REQUIRE_DEVICE_PAIRING: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const owner = 'errorrtube_session=' + OWNER_TOKEN;
  const member = 'errorrtube_session=' + MEMBER_TOKEN;
  let passed = 0;
  const check = (name, condition) => {
    assert.ok(condition, name);
    passed += 1;
    console.log('  ok ' + name);
  };

  try {
    await waitForHealth(child);

    console.log('\nMember visibility: normal folders and videos');
    const memberRoot = await get('/api/drive/files', member);
    check('member lists the shared library root', memberRoot.status === 200 && !memberRoot.json.sessionExpired);
    check('member sees only non-multiverse root folders', ids(memberRoot.json.folders).join(',') === 'f_cartoons,f_movies');
    check('member sees root videos', ids(memberRoot.json.files).join(',') === 'root_video');

    const memberRootFolders = await get('/api/drive/folders', member);
    check('member folder browser hides every multiverse variant', memberRootFolders.status === 200 && ids(memberRootFolders.json.folders).join(',') === 'f_cartoons,f_movies');

    const memberMovies = await get('/api/drive/files?folderId=f_movies', member);
    check('member browses a normal folder', memberMovies.status === 200 && ids(memberMovies.json.files).join(',') === 'movies_video');
    check('member never sees a nested multiverse folder', ids(memberMovies.json.folders).length === 0);

    const memberCartoons = await get('/api/drive/files?folderId=f_cartoons', member);
    check('member browses a trailing-space folder', memberCartoons.status === 200 && memberCartoons.json.folders.some((f) => f.id === 'f_cartoons_sub') && memberCartoons.json.files.some((f) => f.id === 'cartoons_ep1'));
    const memberCartoonChild = await get('/api/drive/files?folderId=f_cartoons_sub', member);
    check('member browses nested folders recursively', memberCartoonChild.status === 200 && ids(memberCartoonChild.json.files).join(',') === 'cartoons_ep2');
    const memberNestedVideo = await get('/api/drive/metadata/cartoons_ep2', member);
    check('member plays a video discovered in a nested folder', memberNestedVideo.status === 200 && memberNestedVideo.json.id === 'cartoons_ep2');

    console.log('\nMember visibility: pagination');
    const pageOne = await get('/api/drive/files?pageSize=10', member);
    check('member listing returns a bounded first page', pageOne.status === 200 && pageOne.json.folders.length + pageOne.json.files.length <= 2 && pageOne.json.hasMore === true && typeof pageOne.json.nextPageToken === 'string');
    const pageTwo = await get('/api/drive/files?pageSize=10&pageToken=' + encodeURIComponent(pageOne.json.nextPageToken), member);
    const pageThree = pageTwo.json?.nextPageToken
      ? await get('/api/drive/files?pageSize=10&pageToken=' + encodeURIComponent(pageTwo.json.nextPageToken), member)
      : { status: 0, json: { folders: [], files: [], hasMore: false } };
    check('member pagination passes through nextPageToken', pageTwo.status === 200 && pageTwo.json.folders.length + pageTwo.json.files.length >= 1 && pageThree.json.hasMore === false);
    const seenFolderIds = [...(pageOne.json.folders || []), ...(pageTwo.json.folders || []), ...(pageThree.json.folders || [])].map((folder) => folder.id).sort();
    const seenFileIds = [...(pageOne.json.files || []), ...(pageTwo.json.files || []), ...(pageThree.json.files || [])].map((file) => file.id).sort();
    check('member pages never include a multiverse folder or video', seenFolderIds.join(',') === 'f_cartoons,f_movies' && seenFileIds.join(',') === 'root_video');

    console.log('\nMember visibility: direct requests');
    for (const folderId of ['f_mv', 'f_mv_case', 'f_mv_nested', 'f_mv_sub']) {
      const denied = await get('/api/drive/files?folderId=' + encodeURIComponent(folderId), member);
      check('member folder listing denies ' + folderId, denied.status === 403);
    }
    for (const fileId of ['mv_video', 'mv_video_nested', 'mv_upper_video', 'mv_nested_video']) {
      const denied = await get('/api/drive/metadata/' + encodeURIComponent(fileId), member);
      check('member metadata denies ' + fileId, denied.status === 403);
    }
    const deniedStream = await request('GET', '/api/stream/mv_video', { cookie: member });
    check('member stream denies a multiverse video ID', deniedStream.status === 403);
    const deniedThumb = await get('/api/drive/thumbnail/mv_video', member);
    check('member thumbnail denies a multiverse video ID', deniedThumb.status === 403);

    console.log('\nOwner visibility: full shared library');
    const ownerRoot = await get('/api/drive/files', owner);
    check('owner sees every root folder including multiverse variants', ownerRoot.status === 200 && ids(ownerRoot.json.folders).join(',') === 'f_cartoons,f_movies,f_mv,f_mv_case');
    check('owner sees root videos', ids(ownerRoot.json.files).join(',') === 'root_video');

    const ownerMv = await get('/api/drive/files?folderId=f_mv', owner);
    check('owner browses the multiverse folder', ownerMv.status === 200 && ids(ownerMv.json.folders).join(',') === 'f_mv_sub' && ids(ownerMv.json.files).join(',') === 'mv_video');
    const ownerMvSub = await get('/api/drive/files?folderId=f_mv_sub', owner);
    check('owner browses folders nested inside multiverse', ownerMvSub.status === 200 && ids(ownerMvSub.json.files).join(',') === 'mv_video_nested');
    const ownerMvCase = await get('/api/drive/files?folderId=f_mv_case', owner);
    check('owner browses the whitespace/case multiverse variant', ownerMvCase.status === 200 && ids(ownerMvCase.json.files).join(',') === 'mv_upper_video');
    const ownerMovies = await get('/api/drive/files?folderId=f_movies', owner);
    check('owner sees the multiverse variant nested in a normal folder', ownerMovies.status === 200 && ids(ownerMovies.json.folders).join(',') === 'f_mv_nested');
    const ownerMvNested = await get('/api/drive/files?folderId=f_mv_nested', owner);
    check('owner browses a multiverse variant nested in a normal folder', ownerMvNested.status === 200 && ids(ownerMvNested.json.files).join(',') === 'mv_nested_video');

    const ownerMetadata = await get('/api/drive/metadata/mv_video', owner);
    check('owner opens multiverse video metadata', ownerMetadata.status === 200 && ownerMetadata.json.id === 'mv_video');
    const ownerStream = await request('GET', '/api/stream/mv_video', { cookie: owner, range: 'bytes=0-9' });
    check('owner streams multiverse video bytes', ownerStream.status === 206 && ownerStream.body.length === 10);

    const memberSearch = await get('/api/catalog/search?pageSize=10&includeDraft=1', member);
    check('member catalog search never exposes multiverse videos', memberSearch.status === 200 && !memberSearch.json.items.some((item) => item.fileId.startsWith('mv_')));
    const ownerSearch = await get('/api/catalog/search?pageSize=10&includeDraft=1', owner);
    check('owner catalog search includes restricted multiverse videos', ownerSearch.status === 200 && ['mv_video', 'mv_upper_video', 'mv_nested_video'].every((id) => ownerSearch.json.items.some((item) => item.fileId === id && item.restricted === true)));

    const memberWatchPage = await get('/api/catalog/watch/root_video', member);
    check('member opens a normal video watch page', memberWatchPage.status === 200 && memberWatchPage.json.video.id === 'root_video');
    const memberMvWatchPage = await get('/api/catalog/watch/mv_video', member);
    check('member cannot open a multiverse watch page', memberMvWatchPage.status === 403 || memberMvWatchPage.status === 404);

    console.log('\n' + passed + ' multiverse visibility checks passed');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    mockGoogle.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

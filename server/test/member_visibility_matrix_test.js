/**
 * server/test/member_visibility_matrix_test.js
 *
 * End-to-end verification of the member visibility policy against a controlled
 * Google Drive tree. Covers every normal folder (including nested folders),
 * every verified video outside the restricted collection, pagination in the
 * Drive listing and catalog views, case/whitespace variants of `multiverse`,
 * direct folder/video/stream/subtitle/thumbnail denials, owner access, and
 * content outside the configured shared-library root.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 43674;
const BASE_HOST = Object.values(os.networkInterfaces()).flat().find((item) => item && item.family === 'IPv4' && !item.internal)?.address || '127.0.0.1';
const OWNER_EMAIL = 'owner-matrix@example.com';
const MEMBER_EMAIL = 'member-matrix@example.com';
const OWNER_TOKEN = 'matrix_owner_token';
const MEMBER_TOKEN = 'matrix_member_token';
const TOKEN_KEY = 'member_visibility_matrix_key_32b!!';

process.env.TOKEN_ENCRYPTION_KEY = TOKEN_KEY;
const { hashToken, encryptToken } = require('../cryptoUtils');

const MIME_FOLDER = 'application/vnd.google-apps.folder';
const makeFolder = (id, name) => ({ id, name, mimeType: MIME_FOLDER, createdTime: '2026-01-01T00:00:00.000Z', modifiedTime: '2026-01-02T00:00:00.000Z' });
const makeVideo = (id, name, size = 100000) => ({
  id, name, mimeType: 'video/mp4', size: String(size),
  createdTime: '2026-01-03T00:00:00.000Z', modifiedTime: '2026-01-04T00:00:00.000Z',
  videoMediaMetadata: { width: 1280, height: 720, durationMillis: '60000' },
  capabilities: { canDownload: true }, permissions: [{ role: 'reader', type: 'anyone' }]
});
const makeSubtitle = (id, name) => ({
  id, name, mimeType: 'text/plain', size: '128',
  createdTime: '2026-01-03T00:00:00.000Z', modifiedTime: '2026-01-04T00:00:00.000Z'
});

const ROOT_ID = 'matrix_shared_root';
const OUTSIDE_PARENT = 'outside_parent';
const OUTSIDE_FOLDER = 'outside_folder';

const TREE = {
  [ROOT_ID]: [
    makeFolder('f_movies', 'Movies'),
    makeFolder('f_cartoons', 'Cartoons '),
    makeFolder('f_docs', 'Documentaries'),
    makeFolder('f_mv', 'Multiverse'),
    makeFolder('f_mv_case', '  MuLtIvErSe  '),
    makeVideo('root_video', 'Root Movie.mp4'),
    makeVideo('root_video2', 'Root Movie Two.mp4')
  ],
  f_movies: [
    makeFolder('f_mv_nested', 'MULTIVERSE'),
    makeVideo('movies_video', 'Movie One.mp4'),
    makeVideo('movies_video2', 'Movie Two.mp4'),
    makeFolder('f_movies_series', 'Series'),
    makeSubtitle('movies_video_sub', 'movies_video.srt')
  ],
  f_movies_series: [makeVideo('movies_series_video', 'Movie Series Episode.mp4')],
  f_cartoons: [
    makeFolder('f_cartoons_sub', 'Season 1'),
    makeVideo('cartoons_ep1', 'Cartoons EP1.mp4')
  ],
  f_cartoons_sub: [
    makeFolder('f_cartoons_sub2', 'Season 2'),
    makeVideo('cartoons_ep2', 'Cartoons EP2.mp4')
  ],
  f_cartoons_sub2: [makeVideo('cartoons_ep3', 'Cartoons EP3.mp4')],
  f_docs: [makeVideo('docs_ep1', 'Documentary One.mp4')],
  f_mv: [
    makeVideo('mv_video', 'Multiverse Clip.mp4'),
    makeSubtitle('mv_video_sub', 'mv_video.srt'),
    makeFolder('f_mv_sub', 'Season 1')
  ],
  f_mv_sub: [
    makeVideo('mv_video_nested', 'Multiverse Nested Clip.mp4'),
    makeFolder('f_mv_sub2', 'Season 2')
  ],
  f_mv_sub2: [makeVideo('mv_video_deep', 'Multiverse Deep Clip.mp4')],
  f_mv_case: [makeVideo('mv_upper_video', 'Upper Clip.mp4')],
  f_mv_nested: [makeVideo('mv_nested_video', 'Nested Variant Clip.mp4')],
  [OUTSIDE_PARENT]: [makeFolder(OUTSIDE_FOLDER, 'Outside Collection')],
  [OUTSIDE_FOLDER]: [makeVideo('outside_video', 'Outside Movie.mp4')]
};

const PARENT_BY_ID = new Map();
const ITEM_BY_ID = new Map();
for (const [parentId, items] of Object.entries(TREE)) {
  for (const item of items) { PARENT_BY_ID.set(item.id, parentId); ITEM_BY_ID.set(item.id, item); }
}

const NORMAL_VIDEO_IDS = ['root_video','root_video2','movies_video','movies_video2','movies_series_video','cartoons_ep1','cartoons_ep2','cartoons_ep3','docs_ep1'];
const MV_VIDEO_IDS = ['mv_video','mv_video_nested','mv_video_deep','mv_upper_video','mv_nested_video'];
const NORMAL_FOLDERS = {
  f_movies: { folders: ['f_movies_series'], files: ['movies_video','movies_video2'] },
  f_movies_series: { folders: [], files: ['movies_series_video'] },
  f_cartoons: { folders: ['f_cartoons_sub'], files: ['cartoons_ep1'] },
  f_cartoons_sub: { folders: ['f_cartoons_sub2'], files: ['cartoons_ep2'] },
  f_cartoons_sub2: { folders: [], files: ['cartoons_ep3'] },
  f_docs: { folders: [], files: ['docs_ep1'] }
};
const MV_FOLDERS = {
  f_mv: { folders: ['f_mv_sub'], files: ['mv_video'] },
  f_mv_sub: { folders: ['f_mv_sub2'], files: ['mv_video_nested'] },
  f_mv_sub2: { folders: [], files: ['mv_video_deep'] },
  f_mv_case: { folders: [], files: ['mv_upper_video'] },
  f_mv_nested: { folders: [], files: ['mv_nested_video'] }
};

function createMockGoogleServer() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const params = new URLSearchParams(body);
        if (params.get('grant_type') === 'refresh_token' && String(params.get('refresh_token') || '').includes('owner')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'mock_refreshed_matrix_owner', expires_in: 3600, token_type: 'Bearer' }));
          return;
        }
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
      });
      return;
    }
    if (url.pathname === '/drive/v3/files') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!token.includes('owner')) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Shared library requires the owner credential' } }));
        return;
      }
      const q = String(url.searchParams.get('q') || '');
      const parentMatch = q.match(/'([^']+)' in parents/);
      const parentId = parentMatch ? parentMatch[1] : ROOT_ID;
      let items = [...(TREE[parentId] || [])];
      if (q.includes("mimeType = '" + MIME_FOLDER + "'")) items = items.filter((item) => item.mimeType === MIME_FOLDER);
      const nameMatch = q.match(/name contains '((?:\\.|[^'])*)'/);
      if (nameMatch) {
        const needle = nameMatch[1].replace(/\\(.)/g, '$1').toLowerCase();
        items = items.filter((item) => item.name.toLowerCase().includes(needle));
      }
      // Force multi-page listings even when the gateway asks for 1000 items.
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
      if (!token.includes('owner')) {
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
        let start = 0, end = total - 1, status = 200;
        if (range) {
          const match = String(range).match(/^bytes=(\d+)-(\d*)$/);
          if (match) { start = parseInt(match[1], 10); end = match[2] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1; status = 206; }
        }
        const length = end - start + 1;
        const headers = { 'Content-Type': item.mimeType === 'text/plain' ? 'text/plain' : 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': String(length) };
        if (status === 206) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + total;
        res.writeHead(status, headers);
        res.end(Buffer.alloc(length, item.mimeType === 'text/plain' ? 0x41 : 0x47));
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

function request(method, reqPath, { cookie = '', body = null, range = null, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (range) headers.Range = range;
    if (body !== null) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(Buffer.byteLength(JSON.stringify(body))); }
    const req = http.request({ hostname: BASE_HOST, port: PORT, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: binary ? buf : text, length: buf.length, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(JSON.stringify(body));
    req.end();
  });
}
const get = (p, cookie) => request('GET', p, { cookie });

async function waitForHealth(child) {
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  for (let i = 0; i < 80; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    try { const res = await get('/api/health'); if (res.status === 200 && res.json?.app === 'errorrTube') return; } catch {}
  }
  throw new Error('Server did not become healthy. Output:\n' + output);
}
const sorted = (items) => (items || []).map((item) => item.id).sort();
const sortedIds = (items) => (items || []).map((item) => item.fileId).sort();
async function collectDriveListing(basePath, cookie) {
  const folders = [], files = [];
  let pageToken = null;
  let pages = 0;
  do {
    const sep = basePath.includes('?') ? '&' : '?';
    let url = basePath + sep + 'pageSize=10';
    if (pageToken) url += '&pageToken=' + encodeURIComponent(pageToken);
    const res = await get(url, cookie);
    if (res.status !== 200) throw new Error('Listing failed ' + url + ' status=' + res.status);
    folders.push(...(res.json.folders || []));
    files.push(...(res.json.files || []));
    pageToken = res.json.nextPageToken || null;
    pages += 1;
    if (pages > 40) throw new Error('Too many pages for ' + basePath);
  } while (pageToken);
  return { folders, files, pages };
}
async function collectSearch(cookie, query = '') {
  const ids = [];
  let total = null, pages = 0;
  for (let page = 1; page <= 60; page += 1) {
    const res = await get('/api/catalog/search?pageSize=2&page=' + page + query, cookie);
    if (res.status !== 200) throw new Error('Search failed status=' + res.status);
    total = res.json.total;
    ids.push(...(res.json.items || []).map((item) => item.fileId));
    pages += 1;
    if (!res.json.hasMore) break;
  }
  return { ids, total, pages };
}

async function main() {
  const mockGoogle = createMockGoogleServer();
  await new Promise((resolve) => mockGoogle.listen(0, '127.0.0.1', resolve));
  const mockGooglePort = mockGoogle.address().port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-member-matrix-'));
  const now = Date.now();
  fs.writeFileSync(path.join(dataDir, 'accounts.json'), JSON.stringify({
    acc_owner: { id: 'acc_owner', googleSub: 'g_owner', email: OWNER_EMAIL, name: 'Owner', role: 'owner', status: 'active', createdAt: now, lastLoginAt: now, encryptedRefreshToken: encryptToken('mock_refresh_matrix_owner', dataDir) },
    acc_member: { id: 'acc_member', googleSub: 'g_member', email: MEMBER_EMAIL, name: 'Member', role: 'member', status: 'active', createdAt: now, lastLoginAt: now }
  }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'device_sessions.json'), JSON.stringify({
    [hashToken(OWNER_TOKEN)]: { accountId: 'acc_owner', sessionId: 'sess_owner', deviceId: 'device_owner', deviceName: 'Owner browser', clientType: 'web', ip: '127.0.0.1', createdAt: now, lastUsedAt: now, expiresAt: null, revoked: false, tokenHash: true },
    [hashToken(MEMBER_TOKEN)]: { accountId: 'acc_member', sessionId: 'sess_member', deviceId: 'device_member', deviceName: 'Member browser', clientType: 'web', ip: '127.0.0.1', createdAt: now, lastUsedAt: now, expiresAt: null, revoked: false, tokenHash: true }
  }), 'utf8');

  const child = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir, ACCOUNT_MODE: 'multi', REQUIRE_INVITE: 'false', NODE_ENV: 'test',
      PUBLIC_ORIGIN: 'http://' + BASE_HOST + ':' + PORT, OWNER_EMAIL,
      GOOGLE_CLIENT_ID: 'mock_client_id.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'mock_client_secret',
      GOOGLE_OAUTH_TOKEN_URL: 'http://127.0.0.1:' + mockGooglePort + '/token',
      GOOGLE_USERINFO_URL: 'http://127.0.0.1:' + mockGooglePort + '/userinfo',
      GOOGLE_REDIRECT_URI: 'http://' + BASE_HOST + ':' + PORT + '/api/auth/google/callback',
      GOOGLE_DRIVE_API_BASE: 'http://127.0.0.1:' + mockGooglePort + '/drive/v3', DEFAULT_FOLDER_ID: ROOT_ID,
      TOKEN_ENCRYPTION_KEY: TOKEN_KEY, GOOGLE_REFRESH_TOKEN: '', GOOGLE_API_KEY: '',
      MULTIVERSE_FOLDER_NAME: 'multiverse', MULTIVERSE_ALLOWED_EMAILS: '', TELEGRAM_BOT_TOKEN: '', REQUIRE_DEVICE_PAIRING: 'false' },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const owner = 'errorrtube_session=' + OWNER_TOKEN;
  const member = 'errorrtube_session=' + MEMBER_TOKEN;
  const failures = [];
  let passed = 0;
  const check = (name, condition, detail = '') => {
    if (condition) { passed += 1; console.log('  ok ' + name); }
    else { failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
  };

  try {
    await waitForHealth(child);
    const catalogPath = path.join(dataDir, 'catalog.json');
    const catalogEntries = () => { try { return JSON.parse(fs.readFileSync(catalogPath, 'utf8')).videos || {}; } catch { return {}; } };

    console.log('\nRoot folders and root videos (member)');
    const memberRoot = await collectDriveListing('/api/drive/files', member);
    check('member sees every normal root folder across pages', sorted(memberRoot.folders).join(',') === 'f_cartoons,f_docs,f_movies', sorted(memberRoot.folders).join(','));
    check('member sees root videos across pages', sorted(memberRoot.files).join(',') === 'root_video,root_video2', sorted(memberRoot.files).join(','));
    check('member root listing requires multiple pages', memberRoot.pages >= 3, String(memberRoot.pages));
    const memberRootBrowser = await get('/api/drive/folders?parentId=' + ROOT_ID, member);
    check('member folder browser returns every normal root folder', memberRootBrowser.status === 200 && sorted(memberRootBrowser.json.folders).join(',') === 'f_cartoons,f_docs,f_movies', memberRootBrowser.status + ' ' + sorted(memberRootBrowser.json?.folders).join(','));

    console.log('\nEvery normal nested folder and its videos (member)');
    for (const [folderId, expected] of Object.entries(NORMAL_FOLDERS)) {
      const listing = await collectDriveListing('/api/drive/files?folderId=' + folderId, member);
      check('member opens folder ' + folderId, sorted(listing.folders).join(',') === expected.folders.slice().sort().join(',') && sorted(listing.files).join(',') === expected.files.slice().sort().join(','), 'folders=' + sorted(listing.folders).join(',') + ' files=' + sorted(listing.files).join(','));
      const browser = await get('/api/drive/folders?parentId=' + folderId, member);
      check('member folder browser opens ' + folderId, browser.status === 200 && sorted(browser.json.folders).join(',') === expected.folders.slice().sort().join(','), browser.status + ' ' + sorted(browser.json?.folders).join(','));
    }
    const normalSubtitle = await get('/api/drive/subtitles/movies_video_sub', member);
    check('member streams a subtitle from a normal folder', normalSubtitle.status === 200, normalSubtitle.status);
    const normalMetadata = await get('/api/drive/metadata/movies_video', member);
    check('member opens metadata for a normal video', normalMetadata.status === 200 && normalMetadata.json?.id === 'movies_video', normalMetadata.status);

    console.log('\nCatalog discovery across pages (member)');
    const memberSearch = await collectSearch(member);
    check('member search total covers every verified normal video', memberSearch.total === NORMAL_VIDEO_IDS.length, String(memberSearch.total));
    check('member search requires multiple pages', memberSearch.pages >= 5, String(memberSearch.pages));
    check('member search pages contain every verified normal video exactly once', memberSearch.ids.slice().sort().join(',') === NORMAL_VIDEO_IDS.slice().sort().join(','), memberSearch.ids.slice().sort().join(','));
    check('member search never returns multiverse or outside-root videos', !memberSearch.ids.some((id) => MV_VIDEO_IDS.includes(id) || id === 'outside_video'));
    const memberSearchEscalated = await get('/api/catalog/search?pageSize=60&allowRestricted=1&includeUnverified=1&includeDraft=1', member);
    check('member cannot escape the policy with elevated query flags', memberSearchEscalated.status === 200 && !memberSearchEscalated.json.items.some((item) => MV_VIDEO_IDS.includes(item.fileId) || item.fileId === 'outside_video'));
    const memberSearchMv = await get('/api/catalog/search?q=Multiverse&pageSize=60', member);
    check('member search for multiverse returns nothing', memberSearchMv.status === 200 && memberSearchMv.json.items.length === 0, String(memberSearchMv.json?.items?.length));

    const home = await get('/api/catalog/home', member);
    const homeRows = [...(home.json?.sections?.recentlyAdded || []), ...(home.json?.sections?.popular || []), ...(home.json?.sections?.continueWatching || []), ...(home.json?.sections?.forYou?.items || [])];
    check('member home succeeds', home.status === 200, home.status);
    check('member home rows never contain multiverse or outside-root videos', !homeRows.some((item) => MV_VIDEO_IDS.includes(item.fileId) || item.fileId === 'outside_video'));
    check('member home Recently Added includes every verified normal video', sortedIds(home.json?.sections?.recentlyAdded).join(',') === NORMAL_VIDEO_IDS.slice().sort().join(','), sortedIds(home.json?.sections?.recentlyAdded).join(','));

    for (const fileId of NORMAL_VIDEO_IDS) {
      const watch = await get('/api/catalog/watch/' + fileId, member);
      check('member opens watch page for ' + fileId, watch.status === 200 && watch.json?.video?.id === fileId, watch.status);
    }
    const normalStream = await request('GET', '/api/stream/movies_video', { cookie: member, range: 'bytes=0-31', binary: true });
    check('member streams a normal video with byte ranges', normalStream.status === 206 && normalStream.length === 32, normalStream.status + ' bytes=' + normalStream.length);
    const relatedWatch = await get('/api/catalog/watch/root_video', member);
    check('member related view has no multiverse or outside-root entries', relatedWatch.status === 200 && !(relatedWatch.json?.related || []).some((item) => MV_VIDEO_IDS.includes(item.fileId) || item.fileId === 'outside_video'), relatedWatch.status);

    console.log('\nOwner catalogues and accesses the multiverse tree');
    const ownerRoot = await collectDriveListing('/api/drive/files', owner);
    check('owner root listing includes every folder including multiverse variants', sorted(ownerRoot.folders).join(',') === 'f_cartoons,f_docs,f_movies,f_mv,f_mv_case', sorted(ownerRoot.folders).join(','));
    check('owner root listing includes root videos', sorted(ownerRoot.files).join(',') === 'root_video,root_video2', sorted(ownerRoot.files).join(','));
    for (const [folderId, expected] of Object.entries(MV_FOLDERS)) {
      const listing = await collectDriveListing('/api/drive/files?folderId=' + folderId, owner);
      check('owner browses ' + folderId, sorted(listing.folders).join(',') === expected.folders.slice().sort().join(',') && sorted(listing.files).join(',') === expected.files.slice().sort().join(','), 'folders=' + sorted(listing.folders).join(',') + ' files=' + sorted(listing.files).join(','));
    }
    const ownerSearch = await collectSearch(owner);
    check('owner search sees all normal and multiverse videos', ownerSearch.total === NORMAL_VIDEO_IDS.length + MV_VIDEO_IDS.length && ownerSearch.ids.slice().sort().join(',') === [...NORMAL_VIDEO_IDS, ...MV_VIDEO_IDS].sort().join(','), String(ownerSearch.total));
    check('owner search marks multiverse videos restricted', (await get('/api/catalog/search?pageSize=60', owner)).json.items.filter((item) => MV_VIDEO_IDS.includes(item.fileId)).every((item) => item.restricted === true));
    for (const fileId of MV_VIDEO_IDS) {
      const metadata = await get('/api/drive/metadata/' + fileId, owner);
      check('owner opens multiverse metadata ' + fileId, metadata.status === 200 && metadata.json?.id === fileId, metadata.status);
      const watch = await get('/api/catalog/watch/' + fileId, owner);
      check('owner opens multiverse watch page ' + fileId, watch.status === 200 && watch.json?.video?.id === fileId, watch.status);
      const stream = await request('GET', '/api/stream/' + fileId, { cookie: owner, range: 'bytes=0-19', binary: true });
      check('owner streams multiverse video ' + fileId, stream.status === 206 && stream.length === 20, stream.status + ' bytes=' + stream.length);
    }
    const ownerSubtitle = await get('/api/drive/subtitles/mv_video_sub', owner);
    check('owner streams a multiverse subtitle', ownerSubtitle.status === 200, ownerSubtitle.status);

    console.log('\nMember direct-request denials for the multiverse tree');
    for (const folderId of Object.keys(MV_FOLDERS)) {
      const files = await get('/api/drive/files?folderId=' + folderId, member);
      check('member cannot list multiverse folder ' + folderId + ' via files route', files.status === 403, files.status);
      const folders = await get('/api/drive/folders?parentId=' + folderId, member);
      check('member cannot list multiverse folder ' + folderId + ' via folders route', folders.status === 403, folders.status);
    }
    for (const fileId of MV_VIDEO_IDS) {
      const metadata = await get('/api/drive/metadata/' + fileId, member);
      check('member cannot open metadata for ' + fileId, metadata.status === 403, metadata.status);
      const stream = await request('GET', '/api/stream/' + fileId, { cookie: member, range: 'bytes=0-19', binary: true });
      check('member cannot stream ' + fileId, stream.status === 403, stream.status);
      const watch = await get('/api/catalog/watch/' + fileId, member);
      check('member cannot open watch page for ' + fileId, watch.status === 403 || watch.status === 404, watch.status);
    }
    const memberThumb = await get('/api/drive/thumbnail/mv_video', member);
    check('member cannot fetch a multiverse thumbnail', memberThumb.status === 403, memberThumb.status);
    const memberSubtitle = await get('/api/drive/subtitles/mv_video_sub', member);
    check('member cannot fetch a multiverse subtitle', memberSubtitle.status === 403, memberSubtitle.status);

    console.log('\nPublication status is only an editorial label (member)');
    const unpublish = await request('PUT', '/api/catalog/movies_video', { cookie: owner, body: { status: 'unlisted' } });
    check('owner can set an unlisted editorial status', unpublish.status === 200 && unpublish.json?.catalog?.status === 'unlisted', unpublish.status);
    const draft = await request('PUT', '/api/catalog/cartoons_ep2', { cookie: owner, body: { status: 'draft' } });
    check('owner can set a draft editorial status', draft.status === 200 && draft.json?.catalog?.status === 'draft', draft.status);
    const afterStatusSearch = await collectSearch(member);
    check('unlisted and draft normal videos remain visible to members', afterStatusSearch.total === NORMAL_VIDEO_IDS.length && afterStatusSearch.ids.slice().sort().join(',') === NORMAL_VIDEO_IDS.slice().sort().join(','), afterStatusSearch.ids.join(','));
    const unlistedWatch = await get('/api/catalog/watch/movies_video', member);
    check('member plays an unlisted normal video', unlistedWatch.status === 200 && unlistedWatch.json?.video?.id === 'movies_video', unlistedWatch.status);
    const draftWatch = await get('/api/catalog/watch/cartoons_ep2', member);
    check('member plays a draft normal video', draftWatch.status === 200 && draftWatch.json?.video?.id === 'cartoons_ep2', draftWatch.status);

    console.log('\nContent outside the shared-library root');
    const outsideBefore = await get('/api/drive/files?folderId=' + OUTSIDE_FOLDER, member);
    check('member cannot list a folder outside the shared root', outsideBefore.status === 403, outsideBefore.status);
    const outsideFoldersBefore = await get('/api/drive/folders?parentId=' + OUTSIDE_FOLDER, member);
    check('member cannot browse folder children outside the shared root', outsideFoldersBefore.status === 403, outsideFoldersBefore.status);
    const outsideMetaBefore = await get('/api/drive/metadata/outside_video', member);
    check('member cannot open metadata outside the shared root', outsideMetaBefore.status === 403, outsideMetaBefore.status);
    const outsideStreamBefore = await request('GET', '/api/stream/outside_video', { cookie: member, range: 'bytes=0-9', binary: true });
    check('member cannot stream outside the shared root', outsideStreamBefore.status === 403, outsideStreamBefore.status);
    const ownerOutsideParent = await get('/api/drive/folders?parentId=' + OUTSIDE_PARENT, owner);
    check('owner can browse the outside fixture', ownerOutsideParent.status === 200 && sorted(ownerOutsideParent.json.folders).includes(OUTSIDE_FOLDER), ownerOutsideParent.status);
    const ownerOutside = await collectDriveListing('/api/drive/files?folderId=' + OUTSIDE_FOLDER, owner);
    check('owner can open the outside fixture folder', ownerOutside.files.some((file) => file.id === 'outside_video'), sorted(ownerOutside.files).join(','));
    const outsideAfter = await get('/api/drive/files?folderId=' + OUTSIDE_FOLDER, member);
    check('owner browsing outside does not grant member folder access', outsideAfter.status === 403, outsideAfter.status);
    const outsideFoldersAfter = await get('/api/drive/folders?parentId=' + OUTSIDE_FOLDER, member);
    check('owner browsing outside does not grant member folder-browser access', outsideFoldersAfter.status === 403, outsideFoldersAfter.status);
    const outsideMetaAfter = await get('/api/drive/metadata/outside_video', member);
    check('owner browsing outside does not grant member metadata access', outsideMetaAfter.status === 403, outsideMetaAfter.status);
    const outsideStreamAfter = await request('GET', '/api/stream/outside_video', { cookie: member, range: 'bytes=0-9', binary: true });
    check('owner browsing outside does not grant member stream access', outsideStreamAfter.status === 403, outsideStreamAfter.status);
    const outsideWatchAfter = await get('/api/catalog/watch/outside_video', member);
    check('member cannot open an outside-root watch page', outsideWatchAfter.status === 403 || outsideWatchAfter.status === 404, outsideWatchAfter.status);
    const memberRootAfterOutside = await collectDriveListing('/api/drive/files', member);
    check('outside content never appears in member root listings', ![...sorted(memberRootAfterOutside.folders), ...sorted(memberRootAfterOutside.files)].includes(OUTSIDE_FOLDER) && !memberRootAfterOutside.files.some((file) => file.id === 'outside_video'));
    const memberSearchAfterOutside = await collectSearch(member);
    check('outside content never appears in member search', memberSearchAfterOutside.total === NORMAL_VIDEO_IDS.length && !memberSearchAfterOutside.ids.includes('outside_video'), memberSearchAfterOutside.total + ' ids=' + memberSearchAfterOutside.ids.join(','));
    const memberHomeAfterOutside = await get('/api/catalog/home', member);
    const homeAfterIds = [...(memberHomeAfterOutside.json?.sections?.recentlyAdded || []), ...(memberHomeAfterOutside.json?.sections?.popular || []), ...(memberHomeAfterOutside.json?.sections?.continueWatching || [])].map((item) => item.fileId);
    check('outside content never appears in member home', !homeAfterIds.includes('outside_video'));

    console.log('\nCatalog integrity');
    let entries = catalogEntries();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const normalCatalogReady = NORMAL_VIDEO_IDS.every((id) => entries[id]?.accessVerified === true && entries[id]?.restricted !== true);
      const multiverseCatalogReady = MV_VIDEO_IDS.every((id) => entries[id]?.accessVerified === true && entries[id]?.restricted === true);
      if (normalCatalogReady && multiverseCatalogReady) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      entries = catalogEntries();
    }
    check('every verified normal video is catalogued as verified and unrestricted', NORMAL_VIDEO_IDS.every((id) => entries[id]?.accessVerified === true && entries[id]?.restricted !== true), NORMAL_VIDEO_IDS.filter((id) => !(entries[id]?.accessVerified === true && entries[id]?.restricted !== true)).join(','));
    check('every multiverse video is catalogued as verified and restricted', MV_VIDEO_IDS.every((id) => entries[id]?.accessVerified === true && entries[id]?.restricted === true), MV_VIDEO_IDS.filter((id) => !(entries[id]?.accessVerified === true && entries[id]?.restricted === true)).join(','));
    check('outside-root video is never catalogued', !entries.outside_video, entries.outside_video ? 'present' : '');

    console.log('\n' + passed + ' checks passed, ' + failures.length + ' failed');
    if (failures.length) { console.log('Failures:'); failures.forEach((failure) => console.log('  - ' + failure)); }
    if (failures.length) process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 400));
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    mockGoogle.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });

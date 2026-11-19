import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGoogleAuthUrl,
  getInviteCodeFromSearch,
  normalizeInviteCode
} from './oauth.js';

test('invite query parameter is read and trimmed', () => {
  assert.equal(getInviteCodeFromSearch('?invite=inv_abc123'), 'inv_abc123');
  assert.equal(getInviteCodeFromSearch('?auth=success&invite=%20inv_abc123%20'), 'inv_abc123');
  assert.equal(getInviteCodeFromSearch('?auth=success'), '');
  assert.equal(getInviteCodeFromSearch(''), '');
});

test('invite code is forwarded to the server OAuth entry', () => {
  const url = new URL(buildGoogleAuthUrl('https://movies.example.com', {
    inviteCode: ' inv_abc123 '
  }));
  assert.equal(url.origin, 'https://movies.example.com');
  assert.equal(url.pathname, '/api/auth/google');
  assert.equal(url.searchParams.get('invite'), 'inv_abc123');
});

test('OAuth entry remains valid without an invite', () => {
  const url = new URL(buildGoogleAuthUrl('http://192.168.1.20:5000'));
  assert.equal(url.pathname, '/api/auth/google');
  assert.equal(url.searchParams.has('invite'), false);
});

test('invite codes with URL-sensitive characters are encoded once', () => {
  const url = new URL(buildGoogleAuthUrl('https://movies.example.com', {
    inviteCode: 'invite with space&value'
  }));
  assert.equal(url.searchParams.get('invite'), 'invite with space&value');
  assert.match(url.search, /invite=invite\+with\+space%26value/);
});

test('normalizeInviteCode only accepts strings', () => {
  assert.equal(normalizeInviteCode('  inv_x  '), 'inv_x');
  assert.equal(normalizeInviteCode(null), '');
  assert.equal(normalizeInviteCode(undefined), '');
  assert.equal(normalizeInviteCode(42), '');
});

test('pasted invitation links are reduced to the invite code', () => {
  assert.equal(
    normalizeInviteCode('https://errorrtube.in/?invite=inv_abc123&auth=success'),
    'inv_abc123'
  );
  assert.equal(
    normalizeInviteCode('https://errorrtube.in/#invite=inv_hash123'),
    'inv_hash123'
  );
  assert.equal(normalizeInviteCode('https://errorrtube.in/'), 'https://errorrtube.in/');
});

test('owner library reconnect requests the server purpose flag', () => {
  const url = new URL(buildGoogleAuthUrl('https://errorrtube.in', { purpose: 'library' }));
  assert.equal(url.searchParams.get('purpose'), 'library');
});

test('Android OAuth start requests the Android client flow', () => {
  const url = new URL(buildGoogleAuthUrl('https://errorrtube.in', {
    client: 'android',
    inviteCode: 'inv_android123',
    purpose: 'library'
  }));
  assert.equal(url.searchParams.get('client'), 'android');
  assert.equal(url.searchParams.get('invite'), 'inv_android123');
  assert.equal(url.searchParams.get('purpose'), 'library');
});

test('Fire TV OAuth start requests the firetv client flow', () => {
  const url = new URL(buildGoogleAuthUrl('https://errorrtube.in', {
    client: 'firetv',
    inviteCode: 'inv_firetv123'
  }));
  assert.equal(url.searchParams.get('client'), 'firetv');
  assert.equal(url.searchParams.get('invite'), 'inv_firetv123');
});

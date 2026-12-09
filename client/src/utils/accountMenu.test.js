import test from 'node:test';
import assert from 'node:assert/strict';
import { GOOGLE_ACCOUNT_URL, getAccountMenuItems, getInitials } from './accountMenu.js';

test('initials prefer the display name and collapse to two letters', () => {
  assert.equal(getInitials('Sayan Mistri', 'sayan@example.com'), 'SM');
  assert.equal(getInitials('Sayan', 'sayan@example.com'), 'S');
  assert.equal(getInitials('  ada   lovelace  ', ''), 'AL');
  assert.equal(getInitials('', 'bob@example.com'), 'B');
  assert.equal(getInitials('', 'sayan.mistri@example.com'), 'SM');
  assert.equal(getInitials('', 'sayan_2003@example.com'), 'S2');
  assert.equal(getInitials(null, null), 'U');
  assert.equal(getInitials('   ', '   '), 'U');
});

test('account menu actions are stacked in product order', () => {
  const items = getAccountMenuItems({ isMultiUser: true });
  assert.deepEqual(items.map((item) => item.id), ['google-account', 'history', 'switch-account', 'sign-out']);
  assert.deepEqual(items.map((item) => item.label), ['Google Account', 'History', 'Switch account', 'Sign out']);
  assert.equal(items[0].href, GOOGLE_ACCOUNT_URL);
  assert.equal(items[0].kind, 'external-link');
});

test('single-user mode keeps the actions it can actually perform', () => {
  const items = getAccountMenuItems({ isMultiUser: false });
  assert.deepEqual(items.map((item) => item.id), ['google-account', 'history', 'sign-out']);
  assert.equal(items.some((item) => item.id === 'switch-account'), false);
});

test('each call returns a fresh list', () => {
  const first = getAccountMenuItems({ isMultiUser: true });
  first.push({ id: 'mutated' });
  assert.equal(getAccountMenuItems({ isMultiUser: true }).length, 4);
});

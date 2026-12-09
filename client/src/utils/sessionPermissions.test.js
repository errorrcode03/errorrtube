import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ADMIN_ROLE,
  canRevokeSessions,
  canSignOutOtherSessions,
  canViewSessionDetails,
  getMemberDeviceSummary,
  getSessionRowAction,
  getSessionRowLabel,
  normalizeRole
} from './sessionPermissions.js';

test('only the owner role is treated as the session administrator', () => {
  assert.equal(ADMIN_ROLE, 'owner');
  assert.equal(canRevokeSessions('owner'), true);
  assert.equal(canRevokeSessions('OWNER'), true);
  assert.equal(canRevokeSessions(' owner '), true);
  for (const role of ['member', 'admin', '', null, undefined, 0, {}]) {
    assert.equal(canRevokeSessions(role), false, `role ${String(role)} must not administer sessions`);
  }
});

test('members keep the current-device sign-out control only', () => {
  assert.equal(getSessionRowAction('member', true), 'sign-out');
  assert.equal(getSessionRowAction('member', false), null);
  assert.equal(getSessionRowAction('', true), 'sign-out');
  assert.equal(getSessionRowAction('', false), null);
  assert.equal(canSignOutOtherSessions('member'), false);
});

test('the owner can revoke sessions and other devices', () => {
  assert.equal(getSessionRowAction('owner', true), 'sign-out');
  assert.equal(getSessionRowAction('owner', false), 'revoke');
  assert.equal(canSignOutOtherSessions('owner'), true);
});

test('session row labels match the product wording', () => {
  assert.equal(getSessionRowLabel('sign-out'), 'Sign out');
  assert.equal(getSessionRowLabel('revoke'), 'Revoke');
  assert.equal(getSessionRowLabel(null), '');
});

test('only the owner/admin can see detailed device sessions', () => {
  assert.equal(canViewSessionDetails('owner'), true);
  for (const role of ['member', 'admin', '', null, undefined, 0, {}]) {
    assert.equal(canViewSessionDetails(role), false, `role ${String(role)} must not see device details`);
  }
});

test('the member device summary stays generic and non-identifying', () => {
  const single = getMemberDeviceSummary({ currentDeviceSignedIn: true, otherSessionCount: 1 });
  assert.deepEqual(single, {
    currentDevice: 'This device is signed in',
    others: '1 other session is active'
  });

  const many = getMemberDeviceSummary({ currentDeviceSignedIn: true, otherSessionCount: 3 });
  assert.equal(many.others, '3 other sessions are active');

  const none = getMemberDeviceSummary({ currentDeviceSignedIn: true, otherSessionCount: 0 });
  assert.equal(none.others, 'No other sessions are active');

  const unknown = getMemberDeviceSummary(undefined);
  assert.deepEqual(unknown, {
    currentDevice: 'This device is not signed in',
    others: 'No other sessions are active'
  });

  // Hostile or malformed server data never becomes text.
  for (const summary of [
    { currentDeviceSignedIn: true, otherSessionCount: -2 },
    { currentDeviceSignedIn: true, otherSessionCount: 'many' },
    { currentDeviceSignedIn: true, otherSessionCount: NaN },
    { currentDeviceSignedIn: true, otherSessionCount: { count: 2 } },
    { currentDeviceSignedIn: true, otherSessionCount: 2.9, deviceName: 'Bob Laptop', ip: '10.0.0.4' }
  ]) {
    const text = getMemberDeviceSummary(summary);
    const rendered = text.currentDevice + ' ' + text.others;
    for (const leaked of ['Bob Laptop', '10.0.0.4']) {
      assert(!rendered.toLowerCase().includes(leaked.toLowerCase()), 'leaked ' + leaked + ' in ' + rendered);
    }
  }
  assert.equal(getMemberDeviceSummary({ currentDeviceSignedIn: true, otherSessionCount: 2.9 }).others, '2 other sessions are active');
  assert.equal(getMemberDeviceSummary({ currentDeviceSignedIn: 'yes', otherSessionCount: 1 }).currentDevice, 'This device is not signed in');
});

test('role normalization is defensive', () => {
  assert.equal(normalizeRole(undefined), '');
  assert.equal(normalizeRole('  Owner  '), 'owner');
  assert.equal(normalizeRole(42), '');
});


import assert from 'node:assert/strict';
import test from 'node:test';
import { getPairingCodePreview, getPairingNotice } from './pairingState.js';

test('claim in progress has a separate busy state and does not ask the user to pair again', () => {
  const notice = getPairingNotice('claiming');
  assert.equal(notice.busy, true);
  assert.match(notice.title, /Pairing this browser/i);
  assert.match(notice.message, /saves and verifies/i);
  assert.doesNotMatch(notice.title, /Pair this browser to access/i);
});

test('paired state reports browser cookie verification', () => {
  const notice = getPairingNotice('paired');
  assert.match(notice.title, /browser is paired/i);
  assert.match(notice.message, /confirmed its private device cookie/i);
});

test('failed claims give a new-link recovery path', () => {
  for (const state of ['used', 'expired', 'invalid', 'failed']) {
    const notice = getPairingNotice(state);
    assert.equal(notice.recovery, true);
    assert.match(notice.message, /Request a new link/i);
  }
  assert.match(getPairingNotice('used').title, /already used/i);
  assert.match(getPairingNotice('expired').title, /expired/i);
});

test('LAN and tunnel reachability are described separately', () => {
  const unreachable = getPairingNotice('server-unreachable', 'http://192.168.0.40:5000');
  const tunnel = getPairingNotice('tunnel-unavailable');
  assert.match(unreachable.title, /host server cannot be reached/i);
  assert.match(unreachable.message, /http:\/\/192\.168\.0\.40:5000/);
  assert.match(unreachable.message, /localhost.*phone itself/i);
  assert.match(tunnel.title, /remote tunnel is unavailable/i);
  assert.match(tunnel.message, /latest registered URL/i);
});

test('unpaired state identifies same-profile recovery and unused-link risk', () => {
  const notice = getPairingNotice('unpaired');
  assert.match(notice.title, /Pair this browser/i);
  assert.match(notice.message, /same browser profile/i);
  assert.match(notice.message, /wrong browser/i);
  assert.match(notice.message, /claimed by anyone/i);
});

test('different generated links show distinct short code endings', () => {
  const first = getPairingCodePreview({ pairCode: '0123456789abcdef0123456789abcdef', network: 'remote' });
  const second = getPairingCodePreview({ pairCode: 'fedcba9876543210fedcba9876543210', network: 'remote' });
  assert.notEqual(first, second);
  assert.match(first, /Link code …89abcdef/);
  assert.match(second, /Link code …76543210/);
  assert.equal(getPairingCodePreview({ pairCode: 'invalid' }), '');
});

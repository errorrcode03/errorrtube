import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWatchPath, buildWatchPath, isValidWatchId, isWatchPath } from './watchRoute.js';

test('parses canonical watch paths', () => {
  assert.equal(parseWatchPath('/watch/abc_123-XYZ'), 'abc_123-XYZ');
  assert.equal(parseWatchPath('/watch/abc_123-XYZ/'), 'abc_123-XYZ');
});

test('rejects non-watch and malformed paths', () => {
  for (const path of ['/', '/watch', '/watch/', '/watch/a/b', '/watch/a%20b', '/watch/../x', '/watch/a?x=1', '/folder/watch/a', '/watch/' + 'a'.repeat(257)]) {
    assert.equal(parseWatchPath(path), null, path);
  }
  assert.equal(isWatchPath('/watch/ok'), true);
  assert.equal(isWatchPath('/'), false);
});

test('builds safe watch paths and refuses invalid ids', () => {
  assert.equal(buildWatchPath('demo-sintel'), '/watch/demo-sintel');
  assert.equal(buildWatchPath('a/b'), '/');
  assert.equal(buildWatchPath(''), '/');
  assert.equal(buildWatchPath(null), '/');
  assert.equal(isValidWatchId('a'.repeat(256)), true);
  assert.equal(isValidWatchId('a'.repeat(257)), false);
  assert.equal(isValidWatchId('has space'), false);
});

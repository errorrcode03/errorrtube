import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeRemoteKey, resolveRemoteAction } from './remoteContract.js';

test('normalizes remote and keyboard keys', () => {
  assert.equal(normalizeRemoteKey('ArrowLeft'), 'left');
  assert.equal(normalizeRemoteKey('Enter'), 'activate');
  assert.equal(normalizeRemoteKey(' ', 32), 'activate');
  assert.equal(normalizeRemoteKey('Escape'), 'back');
  assert.equal(normalizeRemoteKey('MediaPlayPause'), 'playPause');
  assert.equal(normalizeRemoteKey(null, 40), 'down');
  assert.equal(normalizeRemoteKey(null, 23), 'activate');
  assert.equal(normalizeRemoteKey('k'), null);
});

test('library: directions navigate, Center activates, Back is left to native', () => {
  assert.deepEqual(resolveRemoteAction({ key: 'ArrowRight', layer: 'library' }), {
    type: 'navigate',
    direction: 'right',
    consume: true,
    actionKey: 'right',
    isTextInput: false
  });
  assert.equal(resolveRemoteAction({ key: 'Enter', layer: 'library' }).type, 'activate');
  assert.equal(resolveRemoteAction({ key: 'GoBack', layer: 'library' }).type, 'back');
});

test('library: media keys never move focus and are inert without a player', () => {
  assert.equal(resolveRemoteAction({ key: 'MediaPlayPause', layer: 'library', playerOpen: false }).consume, false);
  const withPlayer = resolveRemoteAction({ key: 'MediaPlayPause', layer: 'library', playerOpen: true });
  assert.equal(withPlayer.type, 'media');
  assert.equal(withPlayer.consume, true);
});

test('player with hidden controls reveals them on the first direction press', () => {
  for (const key of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter']) {
    const result = resolveRemoteAction({ key, layer: 'player', controlsVisible: false, playerOpen: true });
    assert.equal(result.type, 'revealControls', key);
    assert.equal(result.consume, true, key);
  }
});

test('player with visible controls uses spatial navigation, not volume shortcuts', () => {
  const result = resolveRemoteAction({ key: 'ArrowUp', layer: 'player', controlsVisible: true, playerOpen: true });
  assert.equal(result.type, 'navigate');
  assert.equal(result.direction, 'up');
});

test('player menus trap directions and Back closes the menu first', () => {
  const navigate = resolveRemoteAction({
    key: 'ArrowDown',
    layer: 'player',
    controlsVisible: true,
    dialogOpen: true,
    playerOpen: true
  });
  assert.equal(navigate.type, 'navigate');
  const back = resolveRemoteAction({
    key: 'GoBack',
    layer: 'player',
    controlsVisible: true,
    dialogOpen: true,
    playerOpen: true
  });
  assert.equal(back.type, 'closeLayer');
});

test('Back in the player without a menu closes the player layer', () => {
  const back = resolveRemoteAction({ key: 'Escape', layer: 'player', controlsVisible: true, playerOpen: true });
  assert.equal(back.type, 'back');
});

test('media keys are routed to the player while a menu is open', () => {
  const play = resolveRemoteAction({
    key: 'MediaPlayPause',
    layer: 'player',
    dialogOpen: true,
    playerOpen: true
  });
  assert.equal(play.type, 'media');
});

test('modal layer traps input and closes on Back', () => {
  assert.equal(resolveRemoteAction({ key: 'ArrowLeft', layer: 'dialog' }).type, 'navigate');
  assert.equal(resolveRemoteAction({ key: 'Enter', layer: 'dialog' }).type, 'activate');
  assert.equal(resolveRemoteAction({ key: 'Backspace', layer: 'dialog' }).type, 'closeLayer');
});

test('desktop Alt shortcuts are not consumed by the TV contract', () => {
  const result = resolveRemoteAction({ key: 'MediaPlayPause', layer: 'player', altKey: true, playerOpen: true });
  assert.equal(result.consume, false);
});

test('unrelated keys pass through so typing keeps working', () => {
  assert.equal(resolveRemoteAction({ key: 'a', layer: 'library' }).consume, false);
  assert.equal(resolveRemoteAction({ key: 'Tab', layer: 'library' }).consume, false);
});

test('a focused slider keeps Left/Right in the player and navigation leaves it', () => {
  const horizontal = resolveRemoteAction({
    key: 'ArrowRight',
    layer: 'player',
    controlsVisible: true,
    isSlider: true
  });
  assert.equal(horizontal.type, 'passthrough');
  assert.equal(horizontal.consume, false);

  const vertical = resolveRemoteAction({
    key: 'ArrowDown',
    layer: 'player',
    controlsVisible: true,
    isSlider: true
  });
  assert.equal(vertical.type, 'navigate');
  assert.equal(vertical.consume, true);
});

test('dialog sliders keep Left/Right for the native range control', () => {
  const horizontal = resolveRemoteAction({
    key: 'ArrowLeft',
    layer: 'dialog',
    dialogOpen: true,
    isSlider: true
  });
  assert.equal(horizontal.type, 'passthrough');
  assert.equal(horizontal.consume, false);
});

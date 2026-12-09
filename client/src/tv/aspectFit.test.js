import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeFitBox,
  isPerpendicular,
  normalizeFitMode,
  normalizeRotation,
  resolveVideoPresentation
} from './aspectFit.js';

const RATIOS = [
  { name: '16:9', width: 1920, height: 1080 },
  { name: '4:3', width: 1440, height: 1080 },
  { name: 'portrait 9:16', width: 1080, height: 1920 },
  { name: 'ultrawide 21:9', width: 2560, height: 1080 }
];

test('contain never stretches: the drawn size keeps the source aspect ratio', () => {
  for (const source of RATIOS) {
    const box = computeFitBox({
      containerWidth: 1920,
      containerHeight: 1080,
      videoWidth: source.width,
      videoHeight: source.height,
      mode: 'contain'
    });
    assert.ok(Math.abs(box.width / box.height - source.width / source.height) < 0.001, source.name);
    assert.ok(box.width <= 1920 + 0.001 && box.height <= 1080 + 0.001, `${source.name} fits`);
  }
});

test('cover fills both axes and crops instead of distorting', () => {
  for (const source of RATIOS) {
    const box = computeFitBox({
      containerWidth: 1920,
      containerHeight: 1080,
      videoWidth: source.width,
      videoHeight: source.height,
      mode: 'cover'
    });
    assert.ok(Math.abs(box.width / box.height - source.width / source.height) < 0.001, source.name);
    assert.ok(box.width >= 1920 - 0.001 && box.height >= 1080 - 0.001, `${source.name} fills`);
  }
});

test('16:9 in a 16:9 container maps 1:1 in both modes', () => {
  const contain = computeFitBox({ containerWidth: 1920, containerHeight: 1080, videoWidth: 1920, videoHeight: 1080, mode: 'contain' });
  const cover = computeFitBox({ containerWidth: 1920, containerHeight: 1080, videoWidth: 1920, videoHeight: 1080, mode: 'cover' });
  assert.equal(contain.width, 1920);
  assert.equal(contain.height, 1080);
  assert.equal(cover.width, contain.width);
  assert.equal(cover.height, contain.height);
});

test('rotated media swaps the usable box and keeps a single rotation', () => {
  const presentation = resolveVideoPresentation({
    mode: 'contain',
    rotation: 90,
    containerWidth: 1920,
    containerHeight: 1080
  });
  assert.equal(presentation.perpendicular, true);
  assert.equal(presentation.box.width, 1080);
  assert.equal(presentation.box.height, 1920);
  assert.equal(presentation.box.transform, 'rotate(90deg)');
  assert.equal(presentation.objectFit, 'contain');
});

test('fit mode is applied to the video element for every orientation', () => {
  for (const rotation of [0, 90, 180, 270]) {
    assert.equal(resolveVideoPresentation({ mode: 'cover', rotation }).objectFit, 'cover');
    assert.equal(resolveVideoPresentation({ mode: 'contain', rotation }).objectFit, 'contain');
  }
});

test('normalizes unknown modes and rotations instead of breaking layout', () => {
  assert.equal(normalizeFitMode('stretch'), 'contain');
  assert.equal(normalizeFitMode(undefined), 'contain');
  assert.equal(normalizeRotation(450), 90);
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation('45'), 0);
  assert.equal(isPerpendicular(270), true);
  assert.equal(isPerpendicular(180), false);
});

test('stable presentation box for non-perpendicular orientations preserves container bounds without offsets', () => {
  const p0 = resolveVideoPresentation({ mode: 'contain', rotation: 0, containerWidth: 1920, containerHeight: 1080 });
  assert.equal(p0.perpendicular, false);
  assert.equal(p0.box.width, 1920);
  assert.equal(p0.box.height, 1080);
  assert.equal(p0.box.transform, undefined);

  const p180 = resolveVideoPresentation({ mode: 'contain', rotation: 180, containerWidth: 1920, containerHeight: 1080 });
  assert.equal(p180.perpendicular, false);
  assert.equal(p180.box.width, 1920);
  assert.equal(p180.box.height, 1080);
  assert.equal(p180.box.transform, 'rotate(180deg)');
});

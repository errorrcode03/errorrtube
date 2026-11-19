import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseNextFocus,
  clampIndexToRow,
  isInDirection,
  normalizeRect,
  resolveFocusAfterListChange,
  resolveGridMove,
  rowOf,
  selectDirectionalCandidates
} from './focusModel.js';

function rect(left, top, width = 200, height = 140) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

const rowOfCards = [
  { key: 'a', rect: rect(0, 100) },
  { key: 'b', rect: rect(220, 100) },
  { key: 'c', rect: rect(440, 100) },
  { key: 'd', rect: rect(0, 260) },
  { key: 'e', rect: rect(220, 260) },
  { key: 'f', rect: rect(440, 260) }
];

test('right/left move to the immediate horizontal neighbour', () => {
  assert.equal(chooseNextFocus(rect(0, 100), rowOfCards, 'right').key, 'b');
  assert.equal(chooseNextFocus(rect(220, 100), rowOfCards, 'left').key, 'a');
});

test('vertical movement keeps the same column, even with a sticky column far from centre', () => {
  assert.equal(chooseNextFocus(rect(0, 100), rowOfCards, 'down').key, 'd');
  assert.equal(chooseNextFocus(rect(440, 100), rowOfCards, 'down').key, 'f');
  // Sticky column from an off-grid control (e.g. a filter chip above column 2)
  const best = chooseNextFocus(rect(120, 0, 80, 40), rowOfCards, 'down', { columnX: 320 });
  assert.equal(best.key, 'b');
});

test('candidates behind the current control are never chosen', () => {
  assert.equal(chooseNextFocus(rect(220, 100), rowOfCards, 'right').key, 'c');
  assert.equal(chooseNextFocus(rect(0, 100), rowOfCards, 'left'), null);
  assert.equal(chooseNextFocus(rect(0, 100), rowOfCards, 'up'), null);
});

test('blind spots: aligned neighbour beats a closer diagonal one', () => {
  const candidates = [
    { key: 'aligned', rect: rect(210, 100) },
    { key: 'diagonal', rect: rect(210, 160) }
  ];
  assert.equal(chooseNextFocus(rect(0, 100), candidates, 'right', { rowY: 170 }).key, 'aligned');
});

test('isInDirection tolerates sub-pixel rendering gaps only', () => {
  assert.equal(isInDirection(rect(0, 0), rect(198, 0), 'right'), true);
  assert.equal(isInDirection(rect(0, 0), rect(150, 0), 'right'), false);
});

test('normalizeRect derives missing edges', () => {
  assert.deepEqual(normalizeRect({ left: 10, top: 20, width: 30, height: 40 }), {
    left: 10,
    top: 20,
    right: 40,
    bottom: 60,
    width: 30,
    height: 40
  });
  assert.equal(normalizeRect(null), null);
});

test('grid movement stays on a row and falls through at horizontal edges', () => {
  assert.deepEqual(resolveGridMove({ index: 1, columns: 3, itemCount: 9, direction: 'right' }), {
    type: 'focus',
    index: 2
  });
  assert.deepEqual(resolveGridMove({ index: 2, columns: 3, itemCount: 9, direction: 'right' }), {
    type: 'fallthrough'
  });
  assert.deepEqual(resolveGridMove({ index: 0, columns: 3, itemCount: 9, direction: 'left' }), {
    type: 'fallthrough'
  });
});

test('vertical grid movement reaches unrendered rows and falls through past the end', () => {
  assert.deepEqual(resolveGridMove({ index: 1, columns: 3, itemCount: 60, direction: 'down' }), {
    type: 'focus',
    index: 4
  });
  assert.deepEqual(resolveGridMove({ index: 55, columns: 3, itemCount: 60, direction: 'down' }), {
    type: 'focus',
    index: 59
  });
  assert.deepEqual(resolveGridMove({ index: 59, columns: 3, itemCount: 60, direction: 'down' }), {
    type: 'fallthrough'
  });
});

test('vertical movement from the top row falls through to the controls above', () => {
  assert.deepEqual(resolveGridMove({ index: 1, columns: 3, itemCount: 7, direction: 'up' }), {
    type: 'fallthrough'
  });
});

test('a short final row clamps instead of landing on an empty cell', () => {
  // 7 items, 3 columns: last row has 1 item (index 6).
  assert.equal(clampIndexToRow(8, 3, 7), 6);
  assert.equal(rowOf(7, 3), 2);
});

test('focus after list changes prefers the same item, then the same index', () => {
  const items = [{ id: 'x' }, { id: 'y' }, { id: 'z' }];
  assert.equal(resolveFocusAfterListChange({ previousIndex: 2, previousId: 'y', items }), 1);
  assert.equal(resolveFocusAfterListChange({ previousIndex: 2, previousId: 'gone', items }), 2);
  assert.equal(resolveFocusAfterListChange({ previousIndex: 5, previousId: null, items }), 2);
  assert.equal(resolveFocusAfterListChange({ previousIndex: 0, previousId: null, items: [] }), -1);
});

test('horizontal movement never leaves a section when that section has a candidate', () => {
  const current = rect(100, 300, 80, 40);
  const candidates = [
    { key: 'same-section', scope: 'filters', rect: rect(200, 300, 80, 40) },
    { key: 'other-section-above', scope: 'hero', rect: rect(400, 100, 80, 40) }
  ];
  const pool = selectDirectionalCandidates({
    currentRect: current,
    candidates,
    direction: 'right',
    currentScope: 'filters'
  });
  assert.deepEqual(pool.map((item) => item.key), ['same-section']);
});

test('horizontal movement at a section edge only reaches controls on the same row', () => {
  const current = rect(100, 300, 80, 40);
  const candidates = [
    { key: 'unrelated-above', scope: 'hero', rect: rect(400, 100, 80, 40) },
    { key: 'same-row-other-section', scope: 'pagination', rect: rect(400, 305, 80, 40) }
  ];
  const pool = selectDirectionalCandidates({
    currentRect: current,
    candidates,
    direction: 'right',
    currentScope: 'filters'
  });
  assert.deepEqual(pool.map((item) => item.key), ['same-row-other-section']);
});

test('horizontal movement stops at the page edge instead of jumping diagonally', () => {
  const pool = selectDirectionalCandidates({
    currentRect: rect(100, 300, 80, 40),
    candidates: [{ key: 'far-above', scope: 'hero', rect: rect(400, 100, 80, 40) }],
    direction: 'right',
    currentScope: 'footer'
  });
  assert.deepEqual(pool, []);
});

test('vertical movement keeps every section reachable', () => {
  const pool = selectDirectionalCandidates({
    currentRect: rect(100, 300, 80, 40),
    candidates: [
      { key: 'card-below-left', scope: 'videos', rect: rect(0, 500, 200, 140) },
      { key: 'card-below-right', scope: 'videos', rect: rect(600, 500, 200, 140) }
    ],
    direction: 'down',
    currentScope: 'filters'
  });
  assert.equal(pool.length, 2);
});

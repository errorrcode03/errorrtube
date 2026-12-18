import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldMeasureGridLayout,
  measureRowStrideFromHeights,
  computeVirtualWindow
} from './virtualGridMetrics.js';

test('shouldMeasureGridLayout skips re-measurement when only scroll window changes at same width and columns', () => {
  const lastMeasured = { width: 615, columns: 2, height: 289 };

  assert.equal(shouldMeasureGridLayout({ width: 615, columns: 2, lastMeasured }), false);
  assert.equal(shouldMeasureGridLayout({ width: 616, columns: 2, lastMeasured }), false);
  assert.equal(shouldMeasureGridLayout({ width: 0, columns: 2, lastMeasured }), false);

  // Re-measures when width or column count changes, or when unmeasured
  assert.equal(shouldMeasureGridLayout({ width: 1216, columns: 4, lastMeasured }), true);
  assert.equal(shouldMeasureGridLayout({ width: 580, columns: 2, lastMeasured }), true);
  assert.equal(shouldMeasureGridLayout({ width: 615, columns: 3, lastMeasured }), true);
  assert.equal(shouldMeasureGridLayout({ width: 615, columns: 2, lastMeasured: { width: 0, columns: 0, height: 0 } }), true);
});

test('measureRowStrideFromHeights computes stable row stride across mixed-height cards with rowGap', () => {
  // Alternating 285px (2-line title + description) and 245px (1-line title) rows with 20px gap
  const stride = measureRowStrideFromHeights(
    [285, 285, 245, 245, 285, 285, 245, 245, 285, 285],
    2,
    20
  );
  assert.equal(stride, 289);

  // Uses the tallest card in each row
  const mixedRowStride = measureRowStrideFromHeights([245, 285, 245, 245], 2, 20);
  assert.equal(mixedRowStride, 285);

  // Ignores collapsed/unlaid-out cards <= 60px
  assert.equal(measureRowStrideFromHeights([0, 40], 2, 20), 0);
  assert.equal(measureRowStrideFromHeights([], 2, 20), 0);
});

test('computeVirtualWindow advances monotonically across the former 1926-1932px crash boundary', () => {
  const stride = measureRowStrideFromHeights(
    [285, 285, 245, 245, 285, 285, 245, 245],
    2,
    20
  );
  let prevStartRow = -1;
  for (let scrollY = 0; scrollY <= 5000; scrollY += 5) {
    const win = computeVirtualWindow({
      scrollY,
      containerTop: 702.67,
      viewportHeight: 578,
      rowHeight: stride,
      columns: 2,
      totalItems: 90,
      overscanRows: 3
    });
    assert.ok(win.startRow >= prevStartRow, `startRow regressed at scrollY=${scrollY}`);
    assert.ok(win.startRow <= win.totalRows);
    assert.ok(win.endRow >= win.startRow);
    prevStartRow = win.startRow;
  }
});

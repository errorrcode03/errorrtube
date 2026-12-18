/**
 * Pure geometry and layout-measurement helpers for VirtualizedGrid.
 */

/**
 * Decides whether the grid's row stride should be measured for the current
 * container geometry. Returning false once a measurement exists for the active
 * `(width, columns)` prevents scroll-window swaps from feeding back into
 * `measuredRowHeight` when individual cards have varying heights.
 */
export function shouldMeasureGridLayout({ width, columns, lastMeasured }) {
  if (!Number.isFinite(width) || width <= 0) return false;
  if (!lastMeasured || !(lastMeasured.height > 0)) return true;
  return Math.abs(width - lastMeasured.width) > 1 || lastMeasured.columns !== columns;
}

/**
 * Computes an average CSS-grid row stride (tallest card per rendered row plus
 * the grid's vertical row gap) from the heights of currently rendered cells.
 */
export function measureRowStrideFromHeights(itemHeights, columns, rowGap = 0, minItemHeight = 60) {
  if (!Array.isArray(itemHeights) || itemHeights.length === 0) return 0;
  const cols = Math.max(1, Number(columns) || 1);
  const gap = Number.isFinite(rowGap) && rowGap > 0 ? rowGap : 0;
  let rowCount = 0;
  let totalStride = 0;

  for (let i = 0; i < itemHeights.length; i += cols) {
    let maxCardHeight = 0;
    for (let j = i; j < Math.min(i + cols, itemHeights.length); j++) {
      const h = Number(itemHeights[j]) || 0;
      if (h > maxCardHeight) maxCardHeight = h;
    }
    if (maxCardHeight > minItemHeight) {
      totalStride += maxCardHeight + gap;
      rowCount += 1;
    }
  }

  return rowCount > 0 ? Math.round(totalStride / rowCount) : 0;
}

/**
 * Computes the rendered row and item window for a virtualized grid.
 */
export function computeVirtualWindow({
  scrollY,
  containerTop,
  viewportHeight,
  rowHeight,
  columns,
  totalItems,
  overscanRows = 3
}) {
  const cols = Math.max(1, Number(columns) || 1);
  const safeRowHeight = rowHeight > 0 ? rowHeight : 310;
  const totalRows = Math.ceil((Number(totalItems) || 0) / cols);
  const relativeScroll = Math.max(0, (Number(scrollY) || 0) - (Number(containerTop) || 0));
  const startRow = Math.min(
    totalRows,
    Math.max(0, Math.floor(relativeScroll / safeRowHeight) - overscanRows)
  );
  const endRow = Math.min(
    totalRows,
    Math.ceil((relativeScroll + (Number(viewportHeight) || 0)) / safeRowHeight) + overscanRows
  );
  const startIndex = startRow * cols;
  const endIndex = Math.min(Number(totalItems) || 0, endRow * cols);

  return {
    totalRows,
    startRow,
    endRow,
    startIndex,
    endIndex,
    topSpacerHeight: startRow * safeRowHeight,
    bottomSpacerHeight: Math.max(0, (totalRows - endRow) * safeRowHeight)
  };
}

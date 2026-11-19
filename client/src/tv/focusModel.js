/**
 * Pure spatial-navigation geometry for the TV focus model.
 *
 * The DOM engine in focusEngine.js only collects rectangles; every decision
 * about "which control comes next" is made here so it can be unit tested
 * without a browser and stays identical for every section of the app.
 *
 * Rectangles use the DOMRect shape: { left, top, right, bottom, width, height }.
 */

export const DIRECTIONS = Object.freeze(['up', 'down', 'left', 'right']);

export function isDirection(value) {
  return DIRECTIONS.includes(value);
}

export function normalizeRect(rect) {
  if (!rect) return null;
  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;
  const right = Number.isFinite(rect.right)
    ? Number(rect.right)
    : left + (Number(rect.width) || 0);
  const bottom = Number.isFinite(rect.bottom)
    ? Number(rect.bottom)
    : top + (Number(rect.height) || 0);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { left, top, right, bottom, width, height };
}

function centerX(rect) {
  return rect.left + rect.width / 2;
}

function centerY(rect) {
  return rect.top + rect.height / 2;
}

/**
 * A control only becomes a candidate when it is geometrically beyond the
 * current control in the requested direction. `tolerance` lets neighbours that
 * share a one-or-two-pixel edge (rendering rounding) still be reachable.
 */
export function isInDirection(current, candidate, direction, tolerance = 3) {
  const cur = normalizeRect(current);
  const next = normalizeRect(candidate);
  if (!cur || !next) return false;
  switch (direction) {
    case 'left':
      return next.right <= cur.left + tolerance;
    case 'right':
      return next.left >= cur.right - tolerance;
    case 'up':
      return next.bottom <= cur.top + tolerance;
    case 'down':
      return next.top >= cur.bottom - tolerance;
    default:
      return false;
  }
}

/**
 * Scores one candidate. Lower is better. `columnX` and `rowY` are sticky
 * memory values: once the user starts moving down a column, focus keeps
 * preferring that column even when individual cards are not perfectly aligned.
 */
export function scoreCandidate(current, candidate, direction, options = {}) {
  const cur = normalizeRect(current);
  const next = normalizeRect(candidate.rect || candidate);
  if (!cur || !next) return null;
  if (!isInDirection(cur, next, direction, options.tolerance ?? 3)) return null;

  const horizontal = direction === 'left' || direction === 'right';
  const primaryGap = horizontal
    ? (direction === 'right' ? next.left - cur.right : cur.left - next.right)
    : (direction === 'down' ? next.top - cur.bottom : cur.top - next.bottom);
  const primary = Math.max(0, primaryGap);

  let cross;
  let overlap;
  if (horizontal) {
    const referenceY = Number.isFinite(options.rowY) ? options.rowY : centerY(cur);
    cross = Math.abs(centerY(next) - referenceY);
    overlap = Math.min(cur.bottom, next.bottom) - Math.max(cur.top, next.top);
  } else {
    const referenceX = Number.isFinite(options.columnX) ? options.columnX : centerX(cur);
    cross = Math.abs(centerX(next) - referenceX);
    overlap = Math.min(cur.right, next.right) - Math.max(cur.left, next.left);
  }

  const aligned = overlap > 0;
  // Prefer same-row / same-column neighbours, then the closest one. The
  // misalignment penalty is what stops a distant card in the next section from
  // stealing focus from the obvious neighbour.
  const score = primary + cross * (aligned ? 0.35 : 2.5) - Math.max(0, overlap) * 0.05;
  return {
    score,
    primary,
    cross,
    overlap,
    aligned,
    key: candidate.key
  };
}

/**
 * Chooses the best candidate for a direction.
 * @returns {{key: string, score: number, aligned: boolean, primary: number}|null}
 */
export function chooseNextFocus(current, candidates, direction, options = {}) {
  if (!normalizeRect(current)) return null;
  let best = null;
  for (const candidate of candidates || []) {
    const scored = scoreCandidate(current, candidate, direction, options);
    if (!scored) continue;
    if (!best || scored.score < best.score) best = scored;
  }
  return best;
}

export function rowOf(index, columns) {
  if (!Number.isFinite(index) || columns <= 0) return 0;
  return Math.floor(index / columns);
}

export function columnOf(index, columns) {
  if (!Number.isFinite(index) || columns <= 0) return 0;
  return ((index % columns) + columns) % columns;
}

/** Clamps an index onto the final, possibly partially-filled row. */
export function clampIndexToRow(index, columns, itemCount) {
  if (itemCount <= 0) return -1;
  const row = rowOf(index, columns);
  const lastRow = rowOf(itemCount - 1, columns);
  if (row >= lastRow) return itemCount - 1;
  return Math.min(index, itemCount - 1);
}

/**
 * Resolves a D-pad movement inside a (virtualized) grid.
 *
 * - left/right stay on the row and fall through at the edges
 * - up/down move a whole row, clamping into a short final row
 * - vertical movement beyond the grid falls through to the surrounding page,
 *   which is how focus reaches pagination and the next section
 *
 * @returns {{type: 'focus', index: number}|{type: 'fallthrough'}}
 */
export function resolveGridMove({ index, columns, itemCount, direction }) {
  if (!Number.isFinite(index) || index < 0 || itemCount <= 0 || columns <= 0) {
    return { type: 'fallthrough' };
  }
  if (direction === 'left' || direction === 'right') {
    const next = direction === 'left' ? index - 1 : index + 1;
    if (next < 0 || next >= itemCount) return { type: 'fallthrough' };
    // Never wrap horizontally onto another row; that would feel like the
    // focus jumped sideways over unrelated content.
    if (rowOf(next, columns) !== rowOf(index, columns)) return { type: 'fallthrough' };
    return { type: 'focus', index: next };
  }
  if (direction === 'up' || direction === 'down') {
    const delta = direction === 'up' ? -columns : columns;
    const next = index + delta;
    if (next < 0 || next >= itemCount) return { type: 'fallthrough' };
    const clamped = clampIndexToRow(next, columns, itemCount);
    return { type: 'focus', index: clamped };
  }
  return { type: 'fallthrough' };
}

/**
 * Picks the index that should receive focus after a list changed (rows mounted,
 * filters applied, pagination appended). Preference order:
 *   1. the same item id, if it is still present
 *   2. the same index, clamped to the new list
 *   3. the first item
 */
export function resolveFocusAfterListChange({ previousIndex, previousId, items }) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return -1;
  if (previousId) {
    const found = list.findIndex((item) => item && item.id === previousId);
    if (found >= 0) return found;
  }
  if (Number.isFinite(previousIndex) && previousIndex >= 0) {
    return Math.min(previousIndex, list.length - 1);
  }
  return 0;
}

function verticalOverlap(current, candidate) {
  const cur = normalizeRect(current);
  const next = normalizeRect(candidate);
  if (!cur || !next) return 0;
  return Math.min(cur.bottom, next.bottom) - Math.max(cur.top, next.top);
}

/**
 * Restricts the candidate pool so horizontal D-pad movement stays predictable.
 *
 * Rule: Left/Right only considers controls in the same `[data-tv-scope]`
 * section. If that section has nothing in the direction, only controls that
 * visually share the row (vertical overlap) may be reached. This is what stops
 * the focus from jumping from a link in the footer up to a filter chip on the
 * other side of the page.
 *
 * `candidates` items: { key, rect, scope } where scope is a stable section id.
 */
export function selectDirectionalCandidates({ currentRect, candidates, direction, currentScope }) {
  const all = Array.isArray(candidates) ? candidates : [];
  const inDirection = all.filter((candidate) => isInDirection(currentRect, candidate.rect, direction));
  if (direction !== 'left' && direction !== 'right') return inDirection;

  const sameScope = inDirection.filter((candidate) => candidate.scope === currentScope);
  if (sameScope.length > 0) return sameScope;

  const sameRow = inDirection.filter((candidate) => verticalOverlap(currentRect, candidate.rect) > 0);
  return sameRow;
}

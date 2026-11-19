import {
  chooseNextFocus,
  normalizeRect,
  resolveGridMove,
  rowOf,
  selectDirectionalCandidates
} from './focusModel.js';

/**
 * Scoped TV focus engine.
 *
 * Design notes (why this replaces the old document-wide MutationObserver scan):
 *  - Only the active focus root is queried: `[data-tv-trap]` when a dialog or
 *    the player owns input, otherwise `[data-tv-root]`. Inert subtrees are
 *    skipped, so the library is never part of a player lookup.
 *  - One MutationObserver per root watches structure and a small attribute
 *    filter. A mutation only marks the cache dirty; it never scans the DOM.
 *  - The candidate list is recomputed lazily when focus actually moves, at
 *    most once per `cacheMs`, and only over the current root.
 *  - Virtualized grids register an imperative controller. The engine asks the
 *    grid to render the target row, then focuses the item once it exists. No
 *    smooth scrolling is used anywhere.
 */

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[role="button"]:not([aria-disabled="true"])',
  'a[href]',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex="0"]:not([disabled])'
].join(',');

const OBSERVED_ATTRIBUTES = ['disabled', 'hidden', 'inert', 'aria-hidden', 'aria-disabled', 'data-tv-index'];

function isElement(node) {
  return Boolean(node && node.nodeType === 1);
}

function isTextEntry(el) {
  if (!isElement(el)) return false;
  const tag = el.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag !== 'INPUT') return false;
  const type = String(el.getAttribute('type') || 'text').toLowerCase();
  return ['text', 'search', 'url', 'email', 'number', 'tel', 'password'].includes(type);
}

function hasFixedAncestor(el, win) {
  let node = el;
  let depth = 0;
  while (isElement(node) && depth < 12) {
    const style = win.getComputedStyle(node);
    if (style.position === 'fixed') return true;
    node = node.parentElement;
    depth += 1;
  }
  return false;
}

function isVisible(el, win) {
  if (!isElement(el)) return false;
  if (el.closest('[inert]')) return false;
  if (el.closest('[data-tv-skip]')) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const style = win.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden') return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 1 && rect.height > 1;
}

function scrollIntoViewInstant(el, win) {
  if (!isElement(el)) return;
  try {
    // Fixed overlays (player, dialogs) must not scroll the page behind them.
    if (hasFixedAncestor(el, win)) {
      let scroller = el.parentElement;
      while (isElement(scroller)) {
        const style = win.getComputedStyle(scroller);
        const scrollable = /(auto|scroll)/.test(style.overflowY) && scroller.scrollHeight > scroller.clientHeight + 2;
        if (scrollable) {
          const box = scroller.getBoundingClientRect();
          const rect = el.getBoundingClientRect();
          if (rect.top < box.top + 8) {
            scroller.scrollTop -= box.top + 8 - rect.top;
          } else if (rect.bottom > box.bottom - 8) {
            scroller.scrollTop += rect.bottom - (box.bottom - 8);
          }
          return;
        }
        scroller = scroller.parentElement;
      }
      return;
    }
    // `behavior: 'auto'` is an instant jump: smooth scrolling fights repeated
    // D-pad input and makes focus look like it lags behind the button.
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' });
  } catch {
    // Older WebViews without options support still accept the boolean form.
    try {
      el.scrollIntoView(false);
    } catch {}
  }
}

export class TvFocusEngine {
  constructor({ document: doc, window: win } = {}) {
    this.doc = doc || (typeof document !== 'undefined' ? document : null);
    this.win = win || (typeof window !== 'undefined' ? window : null);
    this.grids = new WeakMap();
    this.trapEl = null;
    this.cache = { root: null, revision: -1, collectedAt: -Infinity, items: [] };
    this.dirty = true;
    this.columnX = null;
    this.rowY = null;
    this.lastDirection = null;
    this.lastActivation = { el: null, at: 0 };
    this.observer = null;
    this.observedRoot = null;
    this.gridCursor = null;
    this.focusedEl = null;
    this.repairQueued = false;
    this.pendingGridMoves = 0;
    this.cacheMs = 120;
  }

  get active() {
    return Boolean(this.doc && this.win);
  }

  install() {
    if (!this.active || this.observer) return;
    this.observer = new this.win.MutationObserver((mutations) => {
      let structureChanged = false;
      for (const mutation of mutations) {
        if (mutation.type === 'childList') {
          structureChanged = true;
          break;
        }
      }
      // Attribute-only changes (disabled/inert/hidden) are rare; still cheap.
      this.dirty = true;
      if (structureChanged) {
        this.cache.items = [];
        this.scheduleFocusRepair();
      }
    });
    this.clearStaleMarkers();
    this.observeRoot();
    this.doc.addEventListener('focusin', this.handleFocusIn, true);
  }

  /**
   * Removes rings left behind by a previous engine instance (StrictMode mounts
   * the provider twice in development, and a WebView can survive a reload).
   */
  clearStaleMarkers() {
    for (const stale of this.doc.querySelectorAll('[data-tv-focused="true"], [data-tv-focus-visible="true"]')) {
      stale.removeAttribute('data-tv-focused');
      stale.removeAttribute('data-tv-focus-visible');
    }
    this.focusedEl = null;
  }

  destroy() {
    if (this.observer) this.observer.disconnect();
    this.observer = null;
    this.observedRoot = null;
    this.doc?.removeEventListener('focusin', this.handleFocusIn, true);
    if (this.focusedEl) {
      this.focusedEl.removeAttribute('data-tv-focused');
      this.focusedEl.removeAttribute('data-tv-focus-visible');
      this.focusedEl = null;
    }
    this.grids = new WeakMap();
  }

  observeRoot() {
    if (!this.observer) return;
    const root = this.getRoot();
    if (!root || root === this.observedRoot) return;
    this.observer.disconnect();
    this.observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES
    });
    this.observedRoot = root;
  }

  handleFocusIn = (event) => {
    const el = event.target;
    if (!isElement(el)) return;
    this.markFocused(el);
    const rect = normalizeRect(el.getBoundingClientRect());
    if (rect) {
      this.columnX = rect.left + rect.width / 2;
      this.rowY = rect.top + rect.height / 2;
    }
  };

  markFocused(el) {
    // Track the single focused element instead of querying the whole document
    // on every D-pad press.
    const previous = this.focusedEl;
    if (previous && previous !== el) {
      previous.removeAttribute('data-tv-focused');
      previous.removeAttribute('data-tv-focus-visible');
    }
    this.focusedEl = el && isElement(el) ? el : null;
    if (this.focusedEl) {
      this.focusedEl.setAttribute('data-tv-focused', 'true');
      this.focusedEl.setAttribute('data-tv-focus-visible', 'true');
    }
  }

  getRoot() {
    if (this.trapEl && this.doc.contains(this.trapEl)) return this.trapEl;
    return this.doc.querySelector('[data-tv-root]') || this.doc.body;
  }

  registerGrid(element, controller) {
    if (!element) return () => {};
    this.grids.set(element, controller);
    this.dirty = true;
    return () => {
      if (this.grids.get(element) === controller) this.grids.delete(element);
      this.dirty = true;
    };
  }

  findGridFor(el) {
    const grid = el?.closest?.('[data-tv-grid]');
    if (!grid) return null;
    const controller = this.grids.get(grid);
    return controller ? { element: grid, controller } : null;
  }

  setTrap(element) {
    this.trapEl = element || null;
    this.cache.items = [];
    this.dirty = true;
    this.observedRoot = null;
    this.observeRoot();
  }

  releaseTrap(element) {
    if (element && this.trapEl !== element) return;
    this.trapEl = null;
    this.cache.items = [];
    this.dirty = true;
    this.observedRoot = null;
    this.observeRoot();
  }

  get trap() {
    return this.trapEl;
  }

  collect(force = false) {
    const root = this.getRoot();
    const now = this.win.performance?.now?.() ?? Date.now();
    const cacheValid = !force && this.cache.root === root && !this.dirty &&
      (now - this.cache.collectedAt) < this.cacheMs;

    if (cacheValid) return this.cache.items;

    const items = [];
    const nodes = root.querySelectorAll(FOCUSABLE_SELECTOR);
    for (const el of nodes) {
      if (!isVisible(el, this.win)) continue;
      const rect = normalizeRect(el.getBoundingClientRect());
      if (!rect || rect.width < 1 || rect.height < 1) continue;
      items.push({ key: el, el, rect });
    }
    this.cache = { root, revision: this.cache.revision + 1, collectedAt: now, items };
    this.dirty = false;
    return items;
  }

  /** The element that should receive focus when entering this scope. */
  focusFirstIn(root = this.getRoot()) {
    const candidates = this.collect(true)
      .filter((item) => root === this.getRoot() || root.contains(item.el));
    // An explicit data-tv-autofocus control is the author's intent and must win
    // over both the first DOM control and the last remembered one.
    const autofocus = candidates.find((item) => item.el.hasAttribute('data-tv-autofocus'));
    if (autofocus) return this.focusElement(autofocus.el);
    const preferred = this.rememberedFor(root);
    if (preferred && candidates.some((item) => item.el === preferred)) {
      return this.focusElement(preferred);
    }
    if (candidates[0]) return this.focusElement(candidates[0].el);
    return false;
  }

  rememberedFor(root) {
    const id = root?.getAttribute?.('data-tv-scope');
    if (!id) return null;
    this.memory = this.memory || new Map();
    const remembered = this.memory.get(id);
    if (remembered && this.doc.contains(remembered) && isVisible(remembered, this.win)) {
      return remembered;
    }
    return null;
  }

  rememberCurrent() {
    const el = this.doc.activeElement;
    if (!isElement(el) || el === this.doc.body) return;
    const scope = el.closest('[data-tv-scope]') || this.getRoot();
    const id = scope?.getAttribute?.('data-tv-scope');
    if (!id) return;
    this.memory = this.memory || new Map();
    this.memory.set(id, el);
  }

  focusElement(el, { scroll = true } = {}) {
    if (!isElement(el) || !this.doc.contains(el)) return false;
    this.rememberCurrent();
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
    this.markFocused(el);
    if (scroll) scrollIntoViewInstant(el, this.win);
    const rect = normalizeRect(el.getBoundingClientRect());
    if (rect) {
      this.columnX = rect.left + rect.width / 2;
      this.rowY = rect.top + rect.height / 2;
    }
    // Keep per-scope memory pointing at the newly focused control so a later
    // repair returns here, not to a neighbour the user left behind.
    this.rememberCurrent();
    return true;
  }

  currentElement() {
    const el = this.doc.activeElement;
    if (!isElement(el) || el === this.doc.body) return null;
    if (!this.collect().some((item) => item.el === el)) return null;
    return el;
  }

  /** Restores a usable focus target after rows mount/unmount or filters apply. */
  repairFocus({ prefer } = {}) {
    const root = this.getRoot();
    const inRoot = (el) => Boolean(el && root.contains(el));
    const current = this.currentElement();
    if (current && !prefer) {
      this.rememberCurrent();
      return current;
    }
    if (prefer && inRoot(prefer) && isVisible(prefer, this.win)) {
      this.focusElement(prefer);
      return prefer;
    }
    // Recover the most recent focus that is still rendered (for example the
    // video card that opened the player, or the button that opened a dialog).
    // It must live inside the active root: a trapped dialog can never hand
    // focus back to a control behind it.
    const remembered = this.memory ? Array.from(this.memory.values()).reverse() : [];
    for (const candidate of remembered) {
      if (inRoot(candidate) && this.doc.contains(candidate) && isVisible(candidate, this.win)) {
        this.focusElement(candidate);
        return candidate;
      }
    }
    const scopeDefault = this.rememberedFor(root);
    if (scopeDefault) {
      this.focusElement(scopeDefault);
      return scopeDefault;
    }
    const all = this.collect(true);
    const first = all.find((item) => item.el.hasAttribute('data-tv-autofocus')) || all[0];
    if (first) {
      this.focusElement(first.el);
      return first.el;
    }
    return null;
  }

  scheduleFocusRepair() {
    if (this.repairQueued) return;
    this.repairQueued = true;
    const run = () => {
      this.repairQueued = false;
      // A virtualized grid move is waiting for its row to render; repairing
      // focus now would steal it back to the old (possibly unmounted) card.
      if (this.pendingGridMoves > 0) return;
      const active = this.doc.activeElement;
      if (!active || active === this.doc.body || !this.doc.contains(active)) {
        this.repairFocus();
      }
      this.observeRoot();
    };
    setTimeout(run, 16);
  }

  wrapInScope(el, direction) {
    const scope = el.closest('[data-tv-wrap]');
    if (!scope) return null;
    const wrap = scope.getAttribute('data-tv-wrap') || '';
    const wants = direction === 'left' || direction === 'right' ? 'horizontal' : 'vertical';
    if (wrap !== 'both' && wrap !== wants) return null;
    const items = this.collect().filter((item) => scope.contains(item.el) && item.el !== el);
    if (items.length === 0) return null;
    if (direction === 'right' || direction === 'down') {
      return items.reduce((best, item) => (!best || item.rect.left < best.rect.left ? item : best), null);
    }
    return items.reduce((best, item) => (!best || item.rect.right > best.rect.right ? item : best), null);
  }

  /**
   * Handles one direction. Returns true when the key was consumed.
   * Async grid moves are consumed immediately; focus lands after the row mounts.
   */
  move(direction) {
    this.observeRoot();
    const current = this.currentElement();
    if (!current) {
      const repaired = this.repairFocus();
      return Boolean(repaired);
    }

    // Virtualized grid first: adjacent rows may not be rendered yet.
    const grid = this.findGridFor(current);
    if (grid) {
      const rawIndex = Number(current.getAttribute('data-tv-index'));
      const baseIndex = Number.isFinite(rawIndex) ? rawIndex : (this.gridCursor?.element === grid.element ? this.gridCursor.index : NaN);
      if (Number.isFinite(baseIndex)) {
        const resolved = resolveGridMove({
          index: baseIndex,
          columns: grid.controller.columns,
          itemCount: grid.controller.count,
          direction
        });
        if (resolved.type === 'focus') {
          const immediate = this.findGridItem(grid.element, resolved.index);
          if (immediate) {
            this.updateSticky(current, immediate, direction);
            return this.focusElement(immediate);
          }
          this.gridCursor = { element: grid.element, index: resolved.index };
          grid.controller.ensureIndexVisible(resolved.index, ({ element } = {}) => {
            const target = element || this.findGridItem(grid.element, resolved.index);
            if (target) {
              this.updateSticky(current, target, direction);
              this.focusElement(target);
            }
          });
          return true;
        }
        this.gridCursor = null;
      }
    }

    const rawCandidates = this.collect();
    const scopeId = (el) => {
      const scope = el.closest('[data-tv-scope]');
      return scope ? scope.getAttribute('data-tv-scope') : '__root__';
    };
    const currentScope = scopeId(current);
    const candidates = selectDirectionalCandidates({
      currentRect: current.getBoundingClientRect(),
      candidates: rawCandidates.map((item) => ({
        key: item.el,
        rect: item.rect,
        scope: scopeId(item.el)
      })),
      direction,
      currentScope
    });
    const options = {};
    if (direction === 'up' || direction === 'down') {
      // Sticky column: keep the last focused X so a short final row or a
      // narrower section does not yank focus to its first card.
      options.columnX = Number.isFinite(this.columnX) ? this.columnX : undefined;
    } else if (direction === 'left' || direction === 'right') {
      options.rowY = Number.isFinite(this.rowY) ? this.rowY : undefined;
    }

    const currentRect = current.getBoundingClientRect();
    const best = chooseNextFocus(
      currentRect,
      candidates.filter((item) => item.key !== current),
      direction,
      options
    );
    if (best?.key) {
      this.updateSticky(current, best.key, direction);
      return this.focusElement(best.key);
    }

    const wrapped = this.wrapInScope(current, direction);
    if (wrapped) {
      this.updateSticky(current, wrapped.el, direction);
      return this.focusElement(wrapped.el);
    }

    // Edge of the page/section: keep focus where it is (never blur to body) and
    // report the key as unhandled so native can decide (e.g. Back-like edges).
    return false;
  }

  updateSticky(fromEl, toEl, direction) {
    this.lastDirection = direction;
    const rect = toEl ? normalizeRect(toEl.getBoundingClientRect()) : null;
    if (rect) {
      this.columnX = rect.left + rect.width / 2;
      this.rowY = rect.top + rect.height / 2;
    }
    this.rememberCurrent();
  }

  findGridItem(gridElement, index) {
    return gridElement.querySelector(`[data-tv-index="${index}"]`);
  }

  focusGridIndex(gridElement, index) {
    const item = this.findGridItem(gridElement, index);
    if (item) {
      this.focusElement(item);
      return true;
    }
    const controller = this.grids.get(gridElement);
    if (!controller) return false;
    controller.ensureIndexVisible(index, ({ element } = {}) => {
      const target = element || this.findGridItem(gridElement, index);
      if (target) this.focusElement(target);
    });
    return true;
  }

  /**
   * Activates the focused control exactly once.
   * Text fields open the Fire TV keyboard; selects open their picker; every
   * other control receives a single synthetic click.
   */
  activate(event) {
    const el = this.currentElement();
    if (!el) return false;
    const now = this.win.performance?.now?.() ?? Date.now();
    if (this.lastActivation.el === el && now - this.lastActivation.at < 280) {
      return true;
    }
    this.lastActivation = { el, at: now };
    event?.preventDefault?.();
    event?.stopPropagation?.();

    if (isTextEntry(el)) {
      try {
        el.focus({ preventScroll: true });
        el.click();
      } catch {}
      return true;
    }
    if (el.tagName === 'SELECT') {
      try {
        el.focus({ preventScroll: true });
        if (typeof el.showPicker === 'function') el.showPicker();
        else el.click();
      } catch {}
      return true;
    }
    try {
      el.click();
    } catch {}
    return true;
  }

  /** Height of the sticky app header, used to keep focus visible below it. */
  headerOffset() {
    const header = this.doc.querySelector('[data-tv-header]');
    return header ? header.getBoundingClientRect().height : 0;
  }

  gridRowFor(el) {
    const grid = this.findGridFor(el);
    if (!grid) return null;
    const index = Number(el.getAttribute('data-tv-index'));
    if (!Number.isFinite(index)) return null;
    return rowOf(index, grid.controller.columns);
  }
}

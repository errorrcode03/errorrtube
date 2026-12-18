/**
 * Generation-guarded coordination for deliberate player source switches
 * (quality tier, audio track/language, audio boost).
 *
 * The player replaces the media <video> source for every such switch. The
 * failure mode this module prevents: a delayed or stale switch finishing after
 * a newer selection, applying an outdated position/play state to the wrong
 * source, or rapid successive changes racing on the same element.
 *
 * Pure state machine (no DOM), so the ordering rules are unit-testable:
 * - Every deliberate switch calls `begin()`, which bumps a monotonic
 *   generation and stores the pending restore state for that load.
 * - Only the newest selection wins: when the replacement source's metadata
 *   arrives, `consume()` returns the entry only if its generation is still
 *   current. An earlier switch that completes last yields null.
 * - Source replacements that are not user switches (user seeks, video
 *   changes, error retries, stall recovery) call `invalidate()`: the pending
 *   entry is dropped and the generation moves on, so a stale entry can never
 *   be applied to a load it does not belong to.
 */

export function createSourceSwitchCoordinator() {
  let generation = 0;
  let pending = null;

  return {
    get generation() {
      return generation;
    },

    get pending() {
      return pending;
    },

    /**
     * Register a new deliberate switch. Returns the recorded entry (with its
     * generation) for the caller to attach to the new media load.
     */
    begin({ kind = 'switch', position = 0, shouldPlay = false, converted = true } = {}) {
      generation += 1;
      pending = {
        kind,
        generation,
        position: Number.isFinite(position) && position > 0 ? position : 0,
        shouldPlay: Boolean(shouldPlay),
        converted: Boolean(converted)
      };
      return { ...pending };
    },

    /**
     * Called when a replacement source fires loadedmetadata. Returns the
     * pending entry only when it still belongs to the newest source load; a
     * stale (superseded) entry is dropped and null is returned.
     */
    consume() {
      if (!pending) return null;
      if (pending.generation !== generation) {
        pending = null;
        return null;
      }
      const entry = pending;
      pending = null;
      return { ...entry };
    },

    /**
     * A non-switch source replacement happened (seek, video change, error
     * retry, recovery). Any pending entry is now stale and the generation
     * advances so a late `begin()` entry from a replaced load can no longer
     * be consumed by the new source.
     */
    invalidate() {
      pending = null;
      generation += 1;
    }
  };
}

"use strict";

/**
 * server/catalogBackfill.js
 *
 * Bounded, read-only backfill of the structured catalog from the owner's
 * Google Drive library. It only lists folder metadata (no downloads) and
 * never renames, moves, or writes anything in Drive.
 *
 * The Drive walk is injected (`listFolder`) so it can be unit-tested without
 * network access and so index.js keeps all credential handling in one place.
 */

const DEFAULT_LIMITS = {
  maxFolders: 500,
  maxVideos: 10000,
  maxDepth: 15,
  flushEveryFolders: 10
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createCatalogBackfill({
  catalog,
  listFolder,
  logger = console,
  now = () => Date.now(),
  limits = {},
  delayBetweenFoldersMs = 0,
 onObserved = null
} = {}) {
  if (!catalog) throw new Error('catalogBackfill requires a catalog service');
  if (typeof listFolder !== 'function') throw new Error('catalogBackfill requires a listFolder function');

  const bounds = { ...DEFAULT_LIMITS, ...limits };
  const state = {
    state: 'idle',
    rootFolderId: '',
    startedAt: null,
    finishedAt: null,
    foldersVisited: 0,
    videosSeen: 0,
    created: 0,
    updated: 0,
    failedFolders: 0,
    truncated: false,
    cancelRequested: false,
    currentFolder: '',
    errors: []
  };
  let runningPromise = null;

  function snapshot() {
    return {
      ...state,
      errors: [...state.errors],
      limits: { ...bounds }
    };
  }

  function recordError(message) {
    if (state.errors.length < 10) state.errors.push(String(message || '').slice(0, 300));
    logger.warn('[Catalog backfill]', message);
  }

  async function run(rootFolderId) {
    const queue = [{ id: rootFolderId, name: '', depth: 0, restricted: false }];
    const visited = new Set();
    let flushCounter = 0;

    while (queue.length > 0) {
      if (state.cancelRequested) {
        state.state = 'cancelled';
        break;
      }
      if (state.foldersVisited >= bounds.maxFolders) {
        state.truncated = true;
        break;
      }
      if (state.videosSeen >= bounds.maxVideos) {
        state.truncated = true;
        break;
      }

      const folder = queue.shift();
      if (!folder || visited.has(folder.id) || folder.depth > bounds.maxDepth) continue;
      visited.add(folder.id);
      state.currentFolder = folder.name || folder.id;

      let result;
      try {
        result = await listFolder(folder.id);
      } catch (error) {
        state.failedFolders += 1;
        recordError(`Could not list folder ${folder.id}: ${error.message}`);
        continue;
      }

      const folders = Array.isArray(result?.folders) ? result.folders : [];
      const files = Array.isArray(result?.files) ? result.files : [];
      state.foldersVisited += 1;
      if (files.length) {
        const observed = catalog.observeVideos(files, {
          folderId: folder.id,
          folderName: folder.name,
          reason: 'catalog-backfill',
          accessVerified: true,
          restricted: Boolean(folder.restricted)
        });
        state.videosSeen += observed.created + observed.updated;
        state.created += observed.created;
        state.updated += observed.updated;
      }
 if (typeof onObserved === 'function') {
 try { onObserved({ files, folderId: folder.id, folderName: folder.name, restricted: Boolean(folder.restricted) }); } catch (error) { recordError(`Observed callback failed: ${error.message}`); }
 }

      for (const child of folders) {
        if (!child || typeof child.id !== 'string' || !child.id) continue;
        if (visited.has(child.id)) continue;
        queue.push({
          id: child.id,
          name: String(child.name || '').slice(0, 120),
          depth: folder.depth + 1,
          restricted: Boolean(folder.restricted || child.restricted || /^multiverse$/i.test(String(child.name || '').trim()))
        });
      }

      flushCounter += 1;
      if (flushCounter % Math.max(1, bounds.flushEveryFolders) === 0) {
        try { catalog.flush(); } catch (error) { recordError(`Catalog flush failed: ${error.message}`); }
      }
      if (delayBetweenFoldersMs > 0) await sleep(delayBetweenFoldersMs);
    }

    if (state.state === 'running') {
      state.state = state.cancelRequested ? 'cancelled' : 'completed';
    }
    state.currentFolder = '';
    state.finishedAt = new Date(now()).toISOString();
    try { catalog.flush(); } catch (error) { recordError(`Final catalog flush failed: ${error.message}`); }
    logger.info(`[Catalog backfill] ${state.state}: ${state.foldersVisited} folder(s), ${state.videosSeen} video(s), ${state.created} new, ${state.updated} updated.`);
    return snapshot();
  }

  function start({ rootFolderId } = {}) {
    if (state.state === 'running') {
      return { started: false, reason: 'already_running', status: snapshot() };
    }
    if (typeof rootFolderId !== 'string' || !rootFolderId) {
      return { started: false, reason: 'root_folder_required', status: snapshot() };
    }
    Object.assign(state, {
      state: 'running',
      rootFolderId,
      startedAt: new Date(now()).toISOString(),
      finishedAt: null,
      foldersVisited: 0,
      videosSeen: 0,
      created: 0,
      updated: 0,
      failedFolders: 0,
      truncated: false,
      cancelRequested: false,
      currentFolder: '',
      errors: []
    });
    runningPromise = run(rootFolderId)
      .catch((error) => {
        state.state = 'failed';
        state.finishedAt = new Date(now()).toISOString();
        recordError(error.message);
        return snapshot();
      })
      .finally(() => { runningPromise = null; });
    return { started: true, status: snapshot() };
  }

  function cancel() {
    if (state.state !== 'running') return false;
    state.cancelRequested = true;
    return true;
  }

  async function waitForIdle() {
    if (runningPromise) await runningPromise;
    return snapshot();
  }

  return {
    start,
    cancel,
    getStatus: snapshot,
    waitForIdle
  };
}

module.exports = { createCatalogBackfill, DEFAULT_LIMITS };

/**
 * Focused tests for the bounded catalog backfill walker.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCatalogService } = require('../catalog');
const { createCatalogBackfill } = require('../catalogBackfill');

let passed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn).then(() => {
    passed += 1;
    console.log(`  ok ${name}`);
  });
}

const quietLogger = { info(){}, warn(){}, debug(){} };

function file(id, name) {
  return {
    id,
    name,
    mimeType: 'video/mp4',
    size: 5000,
    createdTime: '2024-01-01T00:00:00.000Z',
    videoMediaMetadata: { durationMillis: '600000', width: 1920, height: 1080 }
  };
}

function folder(id, name) {
  return { id, name, mimeType: 'application/vnd.google-apps.folder' };
}

async function main() {
  console.log('\nerrorrTube catalog backfill\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-backfill-'));
  try {
    const catalog = createCatalogService({ dataDir: dir, saveDebounceMs: 0, logger: quietLogger });
    const tree = {
      root: {
        folders: [folder('a', 'Shinchan'), folder('b', 'Films')],
        files: [file('rootvid', 'Root Video.mp4')]
      },
      a: {
        folders: [folder('c', 'Season 1')],
        files: [file('a1', 'Shaun.The.Sheep.S02E20.mkv'), file('a2', 'Shaun.The.Sheep.S02E21.mkv')]
      },
      b: { folders: [], files: [file('b1', 'The Dark Knight 2008.mp4')] },
      c: { folders: [], files: [file('c1', 'Shinchan S11E32.mp4')] }
    };
    const visits = [];
    const listFolder = async (id) => {
      visits.push(id);
      if (!tree[id]) throw new Error('permission denied');
      return tree[id];
    };

    const backfill = createCatalogBackfill({ catalog, listFolder, logger: quietLogger });
    await check('rejects a missing root folder', () => {
      const result = backfill.start({});
      assert.strictEqual(result.started, false);
      assert.strictEqual(result.reason, 'root_folder_required');
    });

    await check('walks the library once and ingests every discovered video', async () => {
      const started = backfill.start({ rootFolderId: 'root' });
      assert.strictEqual(started.started, true);
      const second = backfill.start({ rootFolderId: 'root' });
      assert.strictEqual(second.started, false);
      assert.strictEqual(second.reason, 'already_running');
      const status = await backfill.waitForIdle();
      assert.strictEqual(status.state, 'completed');
      assert.strictEqual(status.foldersVisited, 4);
      assert.strictEqual(status.videosSeen, 5);
      assert.strictEqual(status.created, 5);
      assert.deepStrictEqual(visits.sort(), ['a', 'b', 'c', 'root']);
      assert.strictEqual(catalog.stats().total, 5);
      assert.strictEqual(catalog.getEntry('a1').folderName, 'Shinchan');
      assert.strictEqual(catalog.getEntry('c1').folderName, 'Season 1');
      assert.strictEqual(catalog.getEntry('a1').title, 'Shaun The Sheep S02E20');
      assert.strictEqual(catalog.getEntry('rootvid').title, 'Root Video');
    });

    await check('is idempotent when run again', async () => {
      backfill.start({ rootFolderId: 'root' });
      const status = await backfill.waitForIdle();
      assert.strictEqual(status.created, 0);
      assert.strictEqual(status.updated, 5);
      assert.strictEqual(catalog.stats().total, 5);
    });

    await check('honors the folder bound and reports truncation', async () => {
      const limited = createCatalogBackfill({
        catalog,
        listFolder,
        logger: quietLogger,
        limits: { maxFolders: 1 }
      });
      limited.start({ rootFolderId: 'root' });
      const status = await limited.waitForIdle();
      assert.strictEqual(status.state, 'completed');
      assert.strictEqual(status.foldersVisited, 1);
      assert.strictEqual(status.truncated, true);
    });

    await check('continues past a folder listing failure', async () => {
      const partialCatalog = createCatalogService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-backfill-partial-')), saveDebounceMs: 0, logger: quietLogger });
      const partial = createCatalogBackfill({
        catalog: partialCatalog,
        listFolder: async (id) => {
          if (id === 'b') throw new Error('temporary Drive failure');
          return tree[id] || { folders: [], files: [] };
        },
        logger: quietLogger
      });
      partial.start({ rootFolderId: 'root' });
      const status = await partial.waitForIdle();
      assert.strictEqual(status.state, 'completed');
      assert.strictEqual(status.failedFolders, 1);
      assert.strictEqual(status.errors.length, 1);
      assert.strictEqual(partialCatalog.stats().total, 4);
    });

    await check('can be cancelled between folders', async () => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const cancelCatalog = createCatalogService({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'errorrtube-backfill-cancel-')), saveDebounceMs: 0, logger: quietLogger });
      const slow = createCatalogBackfill({
        catalog: cancelCatalog,
        listFolder: async (id) => {
          if (id === 'root') { await gate; return { folders: [folder('z', 'Later')], files: [] }; }
          return { folders: [], files: [file('z1', 'Late Video.mp4')] };
        },
        logger: quietLogger
      });
      slow.start({ rootFolderId: 'root' });
      assert.strictEqual(slow.cancel(), true);
      release();
      const status = await slow.waitForIdle();
      assert.strictEqual(status.state, 'cancelled');
      assert.strictEqual(status.cancelRequested, true);
      assert.strictEqual(cancelCatalog.stats().total, 0);
    });
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n${passed} catalog backfill checks passed\n`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
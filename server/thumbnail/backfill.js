#!/usr/bin/env node
/**
 * Backfill AI thumbnails for videos already in the library.
 *
 * Usage:
 *   node server/thumbnail/backfill.js [options]
 *
 * Options:
 *   --force             Regenerate thumbnails that already exist.
 *   --limit <n>         Process at most n videos in this run.
 *   --ids <id1,id2>     Process only these stable video IDs.
 *   --dry-run           List candidates without generating anything.
 *   --data-dir <path>   Override DATA_DIR for this run.
 *
 * The catalog (DATA_DIR/video_catalog.json) is populated automatically when
 * the server lists the Google Drive library. Open the website once after
 * deploying, then run this command. Reruns are resumable and skip videos whose
 * 1920x1080 WebP thumbnail is already present unless --force is supplied.
 */

const fs = require('fs');
const path = require('path');

const envPath = fs.existsSync(path.join(__dirname, '..', '.env'))
  ? path.join(__dirname, '..', '.env')
  : path.join(process.cwd(), '.env');
require('dotenv').config({ path: envPath });

const storage = require('../storage');
const { createThumbnailService } = require('./index');

function parseArgs(argv) {
  const args = { force: false, dryRun: false, limit: 0, ids: null, dataDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') args.force = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--limit') args.limit = parseInt(argv[++i], 10) || 0;
    else if (arg.startsWith('--limit=')) args.limit = parseInt(arg.slice('--limit='.length), 10) || 0;
    else if (arg === '--ids') args.ids = String(argv[++i] || '').split(',').map((id) => id.trim()).filter(Boolean);
    else if (arg.startsWith('--ids=')) args.ids = arg.slice('--ids='.length).split(',').map((id) => id.trim()).filter(Boolean);
    else if (arg === '--data-dir') args.dataDir = argv[++i] || null;
    else if (arg.startsWith('--data-dir=')) args.dataDir = arg.slice('--data-dir='.length) || null;
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

function usage() {
  console.log(`AI thumbnail backfill

Usage: node server/thumbnail/backfill.js [--force] [--limit N] [--ids id1,id2] [--dry-run] [--data-dir PATH]

The video catalog is populated automatically when the server lists the Drive
library. Reruns are resumable and skip videos with an existing thumbnail.`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return 0;
  }

  if (args.dataDir) process.env.DATA_DIR = args.dataDir;
  const dataDir = storage.resolveDataDir(process.env.DATA_DIR);

  const service = createThumbnailService({
    dataDir,
    env: process.env,
    logger: console,
    config: { failureCooldownMs: 1000, maxFailureCooldownMs: 60000 }
  });

  console.log(`[Backfill] DATA_DIR: ${dataDir}`);
  const provider = service.getProviderStatus();
  console.log(`[Backfill] Provider: ${provider.configured ? `${provider.name} (${provider.model})` : 'not configured'}`);

  if (!service.enabled) {
    console.error('[Backfill] No image provider is configured. Set OPENAI_API_KEY (and optionally OPENAI_IMAGE_MODEL) in server/.env.');
    return 1;
  }

  const catalogSize = service.store.getCatalog().length;
  if (catalogSize === 0) {
    console.error('[Backfill] The video catalog is empty. Open the website library once so the server can observe Drive videos, then rerun this command.');
    return 1;
  }

  if (args.dryRun) {
    const candidates = service.store.getCatalog().filter((video) => args.force || !service.store.isReady(video.id, service.storage));
    const limited = args.limit > 0 ? candidates.slice(0, args.limit) : candidates;
    console.log(`[Backfill] Catalog: ${catalogSize} video(s); ${candidates.length} need a thumbnail (${limited.length} would run).`);
    for (const video of limited.slice(0, 50)) {
      console.log(`  - ${video.id}  ${video.name || '(untitled)'}`);
    }
    if (limited.length > 50) console.log(`  ... and ${limited.length - 50} more`);
    return 0;
  }

  const result = service.backfill({ force: args.force, limit: args.limit, ids: args.ids });
  console.log(`[Backfill] Queued ${result.queued} job(s); skipped ${result.skipped} of ${result.total}.`);
  let totalQueued = result.queued;
  let lastResult = result;

  // The in-process queue is bounded. For a large library, drain each batch and
  // continue with the remaining missing thumbnails. Reruns are already
  // resumable, but this lets a single command finish the whole catalog.
  while (!args.force && args.limit <= 0 && lastResult.queued > 0) {
    await service.drain();
    lastResult = service.backfill({ force: false, ids: args.ids });
    if (lastResult.queued === 0) break;
    totalQueued += lastResult.queued;
    console.log(`[Backfill] Queued another ${lastResult.queued} job(s); skipped ${lastResult.skipped} of ${lastResult.total}.`);
  }

  if (totalQueued === 0) return 0;

  await service.drain();
  const status = service.getStatus();
  console.log('[Backfill] Finished:', JSON.stringify({
    thumbnails: status.thumbnails,
    catalogSize: status.catalogSize,
    lastError: status.lastError
  }, null, 2));

  return status.thumbnails.failed > 0 ? 2 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('[Backfill] Failed:', err?.message || err);
    process.exit(1);
  });

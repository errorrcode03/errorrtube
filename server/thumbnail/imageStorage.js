/**
 * server/thumbnail/imageStorage.js
 *
 * Validates provider output, normalizes it to an exact 1920x1080 WebP, and
 * stores it under DATA_DIR/thumbnails using the project's atomic-rename
 * persistence pattern.
 *
 * Validation happens in two stages:
 *   1. Byte-level image type detection (PNG/JPEG/WebP) before any processing.
 *   2. ffprobe checks of the source and final output, including exact
 *      1920x1080 dimensions and the WebP codec.
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');
const { detectImageContentType } = require('./providers');

const TARGET_WIDTH = 1920;
const TARGET_HEIGHT = 1080;
const MIN_SOURCE_DIMENSION = 64;
const MAX_SOURCE_BYTES = 30 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 60000;

const EXTENSION_BY_TYPE = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp'
};

function runFile(bin, args, { timeout = FFMPEG_TIMEOUT_MS, cwd } = {}) {
  return new Promise((resolve, reject) => {
    if (!bin) {
      reject(new Error('Required media binary is not available'));
      return;
    }
    execFile(bin, args, {
      timeout,
      cwd,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || error.message || '').trim().slice(0, 500);
        const wrapped = new Error(detail || 'Media command failed');
        wrapped.code = error.code;
        wrapped.killed = error.killed;
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function parseProbeJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
    if (!stream) return null;
    const width = Number(stream.width);
    const height = Number(stream.height);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return {
      width,
      height,
      codec: stream.codec_name || null
    };
  } catch {
    return null;
  }
}

async function probeImage(filePath, ffprobePath) {
  const { stdout } = await runFile(ffprobePath, [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height,codec_name',
    '-of', 'json',
    filePath
  ], { timeout: 15000 });
  return parseProbeJson(stdout);
}

function stableFileKey(videoId) {
  return crypto.createHash('sha256').update(String(videoId)).digest('hex').slice(0, 40);
}

class ThumbnailFileStorage {
  constructor({
    dataDir,
    ffmpegPath = require('ffmpeg-static'),
    ffprobePath = require('ffprobe-static')?.path,
    quality = 82,
    logger = console
  } = {}) {
    if (!dataDir) throw new Error('dataDir is required for thumbnail storage');
    this.dataDir = dataDir;
    this.thumbnailsDir = path.join(dataDir, 'thumbnails');
    this.quality = Math.min(100, Math.max(10, parseInt(quality, 10) || 82));
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
    this.logger = logger;
  }

  ensureDir() {
    fs.mkdirSync(this.thumbnailsDir, { recursive: true });
  }

  relativePathFor(videoId) {
    return path.join('thumbnails', `${stableFileKey(videoId)}.webp`);
  }

  absolutePathFor(videoId) {
    return path.join(this.thumbnailsDir, `${stableFileKey(videoId)}.webp`);
  }

  /**
   * Resolve a stored relative path defensively so a corrupted metadata file can
   * never cause a read outside DATA_DIR/thumbnails.
   */
  resolveStoredFile(relativeFile) {
    if (!relativeFile || typeof relativeFile !== 'string') return null;
    const candidate = path.resolve(this.dataDir, relativeFile);
    const root = path.resolve(this.thumbnailsDir);
    const relative = path.relative(root, candidate);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    return candidate;
  }

  exists(relativeFile) {
    const resolved = this.resolveStoredFile(relativeFile);
    if (!resolved) return false;
    try {
      const stat = fs.statSync(resolved);
      return stat.isFile() && stat.size > 0;
    } catch {
      return false;
    }
  }

  async remove(videoIdOrRelative) {
    const resolved = String(videoIdOrRelative || '').includes(path.sep) || String(videoIdOrRelative || '').includes('/')
      ? this.resolveStoredFile(videoIdOrRelative)
      : this.absolutePathFor(videoIdOrRelative);
    if (!resolved) return false;
    try {
      await fsp.rm(resolved, { force: true });
      return true;
    } catch (err) {
      this.logger?.warn?.(`[Thumbnails] Could not remove thumbnail: ${err.message}`);
      return false;
    }
  }

  async normalizeAndCommit({ buffer, videoId, sourceContentType = '', logger = this.logger } = {}) {
    if (!videoId) throw Object.assign(new Error('videoId is required'), { code: 'INVALID_VIDEO_ID' });
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw Object.assign(new Error('Provider returned an empty image'), { code: 'INVALID_IMAGE_DATA' });
    }
    if (buffer.length > MAX_SOURCE_BYTES) {
      throw Object.assign(new Error('Provider image is too large'), { code: 'INVALID_IMAGE_SIZE' });
    }

    const detectedType = detectImageContentType(buffer);
    if (!detectedType) {
      throw Object.assign(new Error('Provider output is not a PNG, JPEG, or WebP image'), { code: 'INVALID_IMAGE_TYPE' });
    }
    if (sourceContentType && !String(sourceContentType).toLowerCase().startsWith('image/') && String(sourceContentType).toLowerCase() !== 'application/octet-stream') {
      throw Object.assign(new Error(`Provider declared unsupported content type: ${sourceContentType}`), { code: 'INVALID_CONTENT_TYPE' });
    }

    this.ensureDir();
    const workDir = path.join(this.thumbnailsDir, '.tmp');
    await fsp.mkdir(workDir, { recursive: true });

    const unique = `${Date.now()}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const inputPath = path.join(workDir, `${unique}.${EXTENSION_BY_TYPE[detectedType]}`);
    const outputPath = path.join(workDir, `${unique}.webp`);
    const finalPath = this.absolutePathFor(videoId);
    const finalTempPath = `${finalPath}.${unique}.tmp`;

    try {
      await fsp.writeFile(inputPath, buffer, { mode: 0o600 });

      // Reject content that decodes to a non-image or an unusably small image.
      const source = await probeImage(inputPath, this.ffprobePath);
      if (!source) {
        throw Object.assign(new Error('Provider output could not be decoded as an image'), { code: 'INVALID_IMAGE_DATA' });
      }
      if (source.width < MIN_SOURCE_DIMENSION || source.height < MIN_SOURCE_DIMENSION) {
        throw Object.assign(new Error(`Provider image is too small (${source.width}x${source.height})`), { code: 'INVALID_IMAGE_DIMENSIONS' });
      }
      if (source.width < source.height * 0.9) {
        throw Object.assign(new Error(`Provider returned a portrait image (${source.width}x${source.height}); landscape is required`), { code: 'INVALID_IMAGE_ASPECT' });
      }

      await runFile(this.ffmpegPath, [
        '-hide_banner',
        '-loglevel', 'error',
        '-nostdin',
        '-y',
        '-i', inputPath,
        '-vf', `scale=${TARGET_WIDTH}:${TARGET_HEIGHT}:force_original_aspect_ratio=increase,crop=${TARGET_WIDTH}:${TARGET_HEIGHT}`,
        '-frames:v', '1',
        '-c:v', 'libwebp',
        '-quality', String(this.quality),
        '-compression_level', '4',
        '-pix_fmt', 'yuv420p',
        outputPath
      ], { cwd: workDir });

      const finalProbe = await probeImage(outputPath, this.ffprobePath);
      if (!finalProbe) {
        throw Object.assign(new Error('Normalized thumbnail could not be verified'), { code: 'INVALID_OUTPUT' });
      }
      if (finalProbe.codec !== 'webp') {
        throw Object.assign(new Error(`Normalized thumbnail codec is ${finalProbe.codec || 'unknown'}, expected webp`), { code: 'INVALID_OUTPUT_FORMAT' });
      }
      if (finalProbe.width !== TARGET_WIDTH || finalProbe.height !== TARGET_HEIGHT) {
        throw Object.assign(new Error(`Normalized thumbnail is ${finalProbe.width}x${finalProbe.height}, expected ${TARGET_WIDTH}x${TARGET_HEIGHT}`), { code: 'INVALID_OUTPUT_DIMENSIONS' });
      }

      // Move into the thumbnails directory, then atomically replace the stable
      // per-video filename. Retries therefore overwrite the same file instead
      // of creating duplicates or orphaning previous attempts.
      await fsp.rename(outputPath, finalTempPath);
      try {
        await fsp.rename(finalTempPath, finalPath);
      } catch (renameErr) {
        if (['EEXIST', 'EPERM', 'EACCES'].includes(renameErr.code)) {
          await fsp.rm(finalPath, { force: true });
          await fsp.rename(finalTempPath, finalPath);
        } else {
          throw renameErr;
        }
      }

      const stat = await fsp.stat(finalPath);
      logger?.info?.(`[Thumbnails] Stored ${path.basename(finalPath)} (${stat.size} bytes, ${TARGET_WIDTH}x${TARGET_HEIGHT} WebP)`);

      return {
        file: this.relativePathFor(videoId),
        width: TARGET_WIDTH,
        height: TARGET_HEIGHT,
        format: 'webp',
        contentType: 'image/webp',
        bytes: stat.size
      };
    } catch (err) {
      // Never leave a partially written final file behind a failed attempt.
      try { await fsp.rm(finalTempPath, { force: true }); } catch {}
      throw err;
    } finally {
      try { await fsp.rm(inputPath, { force: true }); } catch {}
      try { await fsp.rm(outputPath, { force: true }); } catch {}
    }
  }
}

module.exports = {
  TARGET_WIDTH,
  TARGET_HEIGHT,
  ThumbnailFileStorage,
  probeImage,
  stableFileKey,
  runFile
};

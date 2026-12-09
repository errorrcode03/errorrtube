/**
 * server/thumbnail/index.js
 * Public entry point for the AI thumbnail subsystem.
 */

const { createThumbnailService, ThumbnailService, resolveThumbnailConfig, STATUS } = require('./service');
const { buildThumbnailPrompt, buildPromptParts } = require('./prompt');
const {
  createImageProviderFromEnv,
  OpenAIImageProvider,
  ImageProviderError,
  detectImageContentType
} = require('./providers');
const { ThumbnailFileStorage, TARGET_WIDTH, TARGET_HEIGHT } = require('./imageStorage');
const { ThumbnailStore, isValidVideoId } = require('./thumbnailStore');

module.exports = {
  createThumbnailService,
  ThumbnailService,
  resolveThumbnailConfig,
  buildThumbnailPrompt,
  buildPromptParts,
  createImageProviderFromEnv,
  OpenAIImageProvider,
  ImageProviderError,
  detectImageContentType,
  ThumbnailFileStorage,
  ThumbnailStore,
  TARGET_WIDTH,
  TARGET_HEIGHT,
  isValidVideoId,
  STATUS
};

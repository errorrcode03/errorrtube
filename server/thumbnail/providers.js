/**
 * server/thumbnail/providers.js
 *
 * Image-generation provider interface plus the default OpenAI Images
 * implementation. Credentials are read only from server-side environment
 * configuration; nothing here is ever serialized into API responses.
 *
 * A provider returns:
 *   { buffer: Buffer, contentType: string, model: string, provider: string }
 *
 * Providers throw ImageProviderError with `retryable: true` for timeouts, rate
 * limits, and transient upstream failures. Permanent response/invalid-input
 * failures are marked non-retryable so the queue does not waste attempts.
 */

const axios = require('axios');

class ImageProviderError extends Error {
  constructor(message, { code = 'IMAGE_PROVIDER_ERROR', retryable = false, status = null, cause = null } = {}) {
    super(message);
    this.name = 'ImageProviderError';
    this.code = code;
    this.retryable = Boolean(retryable);
    this.status = status;
    if (cause) this.cause = cause;
  }
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const MAX_IMAGE_BYTES = 30 * 1024 * 1024;

function clampInt(value, fallback, min, max) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function normalizeBaseUrl(value) {
  const raw = String(value || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return DEFAULT_BASE_URL;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return DEFAULT_BASE_URL;
  }
}

function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function detectImageContentType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function responseErrorBody(data) {
  if (!data) return '';
  if (typeof data === 'string') return data.slice(0, 300);
  const message = data?.error?.message || data?.message || data?.error;
  return typeof message === 'string' ? message.slice(0, 300) : '';
}

class OpenAIImageProvider {
  constructor({
    apiKey,
    baseUrl = process.env.OPENAI_IMAGE_BASE_URL || process.env.OPENAI_BASE_URL || DEFAULT_BASE_URL,
    model = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1',
    size = process.env.OPENAI_IMAGE_SIZE || '',
    quality = process.env.OPENAI_IMAGE_QUALITY || 'high',
    timeoutMs = 120000,
    http = axios,
    logger = console
  } = {}) {
    this.name = 'openai';
    this.model = String(model || 'gpt-image-1').trim() || 'gpt-image-1';
    this.apiKey = typeof apiKey === 'string' ? apiKey.trim() : '';
    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.quality = String(quality || 'high').trim() || 'high';
    this.timeoutMs = clampInt(timeoutMs, 120000, 5000, 600000);
    this.http = http;
    this.logger = logger;
    // gpt-image-1 supports 1536x1024 landscape; dall-e-3 uses 1792x1024.
    this.size = String(size || (this.model.startsWith('dall-e-3') ? '1792x1024' : '1536x1024')).trim();
  }

  get configured() {
    return Boolean(this.apiKey);
  }

  buildRequestBody(prompt) {
    const body = {
      model: this.model,
      prompt,
      n: 1,
      size: this.size
    };
    if (this.model.startsWith('gpt-image')) {
      body.quality = this.quality;
      body.output_format = 'png';
    } else if (this.model.startsWith('dall-e')) {
      body.quality = this.quality === 'high' ? 'hd' : 'standard';
      body.response_format = 'b64_json';
    }
    return body;
  }

  async generate({ prompt, timeoutMs } = {}) {
    if (!this.configured) {
      throw new ImageProviderError('Image provider is not configured', { code: 'PROVIDER_NOT_CONFIGURED' });
    }
    if (!prompt || typeof prompt !== 'string') {
      throw new ImageProviderError('A prompt is required', { code: 'INVALID_PROMPT' });
    }

    const effectiveTimeout = clampInt(timeoutMs, this.timeoutMs, 1000, 600000);
    let response;
    try {
      response = await this.http.post(
        `${this.baseUrl}/images/generations`,
        this.buildRequestBody(prompt),
        {
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json'
          },
          timeout: effectiveTimeout,
          maxContentLength: MAX_IMAGE_BYTES,
          maxBodyLength: 2 * 1024 * 1024,
          validateStatus: () => true
        }
      );
    } catch (err) {
      const code = err.code || '';
      const retryable = ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_NETWORK'].includes(code);
      throw new ImageProviderError(
        retryable ? `Image provider request failed (${code || 'network error'})` : 'Image provider request failed',
        { code: retryable ? 'PROVIDER_TIMEOUT' : 'PROVIDER_REQUEST_FAILED', retryable, cause: err }
      );
    }

    const status = Number(response?.status) || 0;
    if (status < 200 || status >= 300) {
      const retryable = isRetryableStatus(status);
      const detail = responseErrorBody(response?.data);
      throw new ImageProviderError(
        `Image provider returned HTTP ${status}${detail ? `: ${detail}` : ''}`,
        {
          code: status === 429 ? 'PROVIDER_RATE_LIMIT' : (retryable ? 'PROVIDER_UNAVAILABLE' : 'PROVIDER_REJECTED'),
          retryable,
          status
        }
      );
    }

    const item = Array.isArray(response?.data?.data) ? response.data.data[0] : null;
    if (!item || typeof item !== 'object') {
      throw new ImageProviderError('Image provider response did not include image data', { code: 'INVALID_PROVIDER_RESPONSE' });
    }

    let buffer = null;
    let contentType = null;

    if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
      const encoded = item.b64_json.replace(/^data:[^;]+;base64,/, '').trim();
      try {
        buffer = Buffer.from(encoded, 'base64');
      } catch {
        throw new ImageProviderError('Image provider returned unreadable base64 data', { code: 'INVALID_PROVIDER_RESPONSE' });
      }
      contentType = detectImageContentType(buffer);
    } else if (typeof item.url === 'string' && /^https?:\/\//i.test(item.url)) {
      let imageResponse;
      try {
        imageResponse = await this.http.get(item.url, {
          responseType: 'arraybuffer',
          timeout: effectiveTimeout,
          maxContentLength: MAX_IMAGE_BYTES,
          validateStatus: () => true
        });
      } catch (err) {
        const code = err.code || '';
        const retryable = ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND', 'ERR_NETWORK'].includes(code);
        throw new ImageProviderError('Image download from provider failed', {
          code: retryable ? 'PROVIDER_TIMEOUT' : 'PROVIDER_DOWNLOAD_FAILED',
          retryable,
          cause: err
        });
      }
      if (imageResponse.status < 200 || imageResponse.status >= 300) {
        throw new ImageProviderError(`Image download returned HTTP ${imageResponse.status}`, {
          code: 'PROVIDER_DOWNLOAD_FAILED',
          retryable: isRetryableStatus(imageResponse.status),
          status: imageResponse.status
        });
      }
      buffer = Buffer.from(imageResponse.data || []);
      contentType = (imageResponse.headers?.['content-type'] || '').split(';')[0].trim() || detectImageContentType(buffer);
    }

    if (!buffer || buffer.length === 0) {
      throw new ImageProviderError('Image provider returned an empty image', { code: 'INVALID_PROVIDER_RESPONSE' });
    }
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new ImageProviderError('Image provider returned an oversized image', { code: 'INVALID_PROVIDER_RESPONSE' });
    }

    // Validate the actual bytes rather than trusting a declared content type.
    const detected = detectImageContentType(buffer);
    if (!detected) {
      throw new ImageProviderError('Image provider returned data that is not a supported image', { code: 'INVALID_PROVIDER_RESPONSE' });
    }

    return {
      buffer,
      contentType: detected || contentType || 'application/octet-stream',
      model: this.model,
      provider: this.name
    };
  }
}

/**
 * Creates the configured provider, or null when generation is disabled or no
 * credentials are present. Callers must treat null as "keep the existing
 * fallback thumbnail and do not enqueue work".
 */
function createImageProviderFromEnv(env = process.env, { logger = console, http = axios } = {}) {
  const enabled = !/^(0|false|no|off|disabled)$/i.test(String(env.THUMBNAIL_GENERATION_ENABLED || 'true').trim());
  if (!enabled) return null;

  const requested = String(env.THUMBNAIL_PROVIDER || env.IMAGE_PROVIDER || 'auto').trim().toLowerCase();
  if (requested === 'none' || requested === 'disabled') return null;

  if (requested === 'openai' || requested === 'auto') {
    const apiKey = String(env.OPENAI_API_KEY || '').trim();
    if (!apiKey) {
      if (requested === 'openai') {
        logger?.warn?.('[Thumbnails] THUMBNAIL_PROVIDER=openai but OPENAI_API_KEY is not set; AI thumbnails are disabled.');
      }
      return null;
    }
    return new OpenAIImageProvider({
      apiKey,
      baseUrl: env.OPENAI_IMAGE_BASE_URL || env.OPENAI_BASE_URL,
      model: env.OPENAI_IMAGE_MODEL,
      size: env.OPENAI_IMAGE_SIZE,
      quality: env.OPENAI_IMAGE_QUALITY,
      timeoutMs: env.IMAGE_GENERATION_TIMEOUT_MS,
      http,
      logger
    });
  }

  logger?.warn?.(`[Thumbnails] Unknown THUMBNAIL_PROVIDER "${requested}"; AI thumbnails are disabled.`);
  return null;
}

module.exports = {
  ImageProviderError,
  OpenAIImageProvider,
  createImageProviderFromEnv,
  detectImageContentType,
  normalizeBaseUrl,
  isRetryableStatus
};

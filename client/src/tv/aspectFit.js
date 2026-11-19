/**
 * Aspect-ratio and rotation math for the video canvas.
 *
 * The default presentation is `contain` so the source proportions are never
 * stretched. `cover` is an explicit user choice for filling the screen (and is
 * the only mode that crops). Rotated media swaps the usable box so a portrait
 * phone clip shown on a landscape TV still keeps its proportions.
 */

export const VIDEO_FIT_MODES = Object.freeze(['contain', 'cover']);

export function normalizeFitMode(mode) {
  return VIDEO_FIT_MODES.includes(mode) ? mode : 'contain';
}

export function normalizeRotation(rotation) {
  const numeric = Number(rotation) || 0;
  const mod = ((numeric % 360) + 360) % 360;
  return mod === 0 || mod === 180 || mod === 90 || mod === 270 ? mod : 0;
}

export function isPerpendicular(rotation) {
  const normalized = normalizeRotation(rotation);
  return normalized === 90 || normalized === 270;
}

export function aspectRatioOf(width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return w / h;
}

/**
 * Fits a source rectangle inside (or across) a container.
 * Returns the drawn size; the caller centres it, so no stretching is possible.
 */
export function computeFitBox(input) {
  const containerWidth = Math.max(0, Number(input.containerWidth) || 0);
  const containerHeight = Math.max(0, Number(input.containerHeight) || 0);
  const videoWidth = Math.max(0, Number(input.videoWidth) || 0);
  const videoHeight = Math.max(0, Number(input.videoHeight) || 0);
  const mode = normalizeFitMode(input.mode);

  if (!containerWidth || !containerHeight || !videoWidth || !videoHeight) {
    return { width: containerWidth, height: containerHeight, scale: 0, mode };
  }

  const widthScale = containerWidth / videoWidth;
  const heightScale = containerHeight / videoHeight;
  const scale = mode === 'cover'
    ? Math.max(widthScale, heightScale)
    : Math.min(widthScale, heightScale);

  return {
    width: videoWidth * scale,
    height: videoHeight * scale,
    scale,
    mode
  };
}

/**
 * Resolves what the player should render for the current rotation and fit mode.
 *
 * For 90/270 rotation the video is laid out in a box whose width/height are the
 * container's swapped dimensions, then rotated around its centre. That is how a
 * portrait clip (or a phone recording) stays proportional on a landscape TV.
 */
export function resolveVideoPresentation(input = {}) {
  const mode = normalizeFitMode(input.mode);
  const rotation = normalizeRotation(input.rotation);
  const perpendicular = isPerpendicular(rotation);
  const containerWidth = Math.max(0, Number(input.containerWidth) || 0);
  const containerHeight = Math.max(0, Number(input.containerHeight) || 0);

  const box = perpendicular
    ? {
        width: containerHeight,
        height: containerWidth,
        transform: `rotate(${rotation}deg)`,
        transformOrigin: 'center center'
      }
    : {
        width: containerWidth,
        height: containerHeight,
        transform: rotation === 180 ? 'rotate(180deg)' : undefined,
        transformOrigin: rotation === 180 ? 'center center' : undefined
      };

  return {
    mode,
    rotation,
    perpendicular,
    objectFit: mode,
    box
  };
}

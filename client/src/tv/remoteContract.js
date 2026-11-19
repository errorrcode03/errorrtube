/**
 * Explicit Fire TV remote-control contract.
 *
 * One table describes every remote key for every layer of the app. The TV
 * provider and the player both consume this contract, so a direction can never
 * be silently swallowed by a global player handler while the user is browsing,
 * and a media key can never be swallowed while the player is open.
 *
 * Layers
 *  - 'setup'   : native setup card (no browsing underneath yet)
 *  - 'dialog'  : a trapped modal / player menu owns input
 *  - 'player'  : full-screen player with controls hidden or visible
 *  - 'library' : library browsing (a minimized player may still be open)
 */

const KEY_ALIASES = Object.freeze({
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Up: 'up',
  Down: 'down',
  Left: 'left',
  Right: 'right',
  Enter: 'activate',
  NumpadEnter: 'activate',
  Select: 'activate',
  ' ': 'activate',
  Spacebar: 'activate',
  Escape: 'back',
  Esc: 'back',
  Backspace: 'back',
  GoBack: 'back',
  BrowserBack: 'back',
  MediaPlayPause: 'playPause',
  Play: 'play',
  Pause: 'pause',
  MediaPlay: 'play',
  MediaPause: 'pause',
  MediaFastForward: 'seekForward',
  MediaRewind: 'seekBack',
  MediaTrackNext: 'next',
  MediaTrackPrevious: 'previous'
});

const KEYCODE_ALIASES = Object.freeze({
  37: 'left',
  38: 'up',
  39: 'right',
  40: 'down',
  13: 'activate',
  23: 'activate',
  66: 'activate',
  32: 'activate',
  4: 'back',
  27: 'back',
  461: 'back',
  179: 'playPause',
  126: 'play',
  127: 'pause',
  90: 'seekBack',
  87: 'seekForward',
  85: 'playPause',
  228: 'next',
  229: 'previous'
});

/**
 * Maps a browser key string / Android keyCode to a platform-neutral action key.
 * Returns null for keys the app does not own (letters, F5, …).
 */
export function normalizeRemoteKey(key, keyCode) {
  if (typeof key === 'string') {
    if (KEY_ALIASES[key]) return KEY_ALIASES[key];
    // Some WebView builds report a numeric key name for the D-pad.
    if (/^\d+$/.test(key) && KEYCODE_ALIASES[Number(key)]) return KEYCODE_ALIASES[Number(key)];
  }
  if (Number.isFinite(keyCode) && KEYCODE_ALIASES[keyCode]) {
    return KEYCODE_ALIASES[keyCode];
  }
  return null;
}

const MEDIA_KEYS = new Set(['playPause', 'play', 'pause', 'seekForward', 'seekBack', 'next', 'previous']);
const DIRECTION_KEYS = new Set(['up', 'down', 'left', 'right']);

export function isMediaKey(actionKey) {
  return MEDIA_KEYS.has(actionKey);
}

export function isDirectionKey(actionKey) {
  return DIRECTION_KEYS.has(actionKey);
}

/**
 * @param {object} input
 * @param {string} input.key          browser KeyboardEvent.key
 * @param {number} [input.keyCode]    legacy keyCode / Android keyCode
 * @param {'setup'|'dialog'|'player'|'library'} input.layer
 * @param {boolean} [input.controlsVisible] player controls currently visible
 * @param {boolean} [input.dialogOpen]       a player menu/error dialog is open
 * @param {boolean} [input.playerOpen]      a player exists (may be minimized)
 * @param {boolean} [input.isTextInput]     the focused element is a text field
 * @param {boolean} [input.isSlider]        the focused element is a range slider
 * @param {boolean} [input.altKey]          keyboard modifier (desktop shortcut path)
 * @returns {{type: string, direction?: string, consume: boolean, actionKey: string|null}}
 */
export function resolveRemoteAction(input = {}) {
  const {
    key,
    keyCode,
    layer = 'library',
    controlsVisible = true,
    dialogOpen = false,
    playerOpen = false,
    isTextInput = false,
    isSlider = false,
    altKey = false
  } = input;

  const actionKey = normalizeRemoteKey(key, keyCode);
  if (!actionKey) return { type: 'passthrough', consume: false, actionKey: null };

  // Desktop modifier shortcuts stay with the player shortcut handler.
  if (altKey && MEDIA_KEYS.has(actionKey)) {
    return { type: 'passthrough', consume: false, actionKey };
  }

  // A native dialog (React modal) always traps movement and closes on Back.
  // A focused slider keeps Left/Right so the native range control can change
  // its value (overscan, volume); Up/Down still leave it.
  if (layer === 'dialog') {
    if (isSlider && (actionKey === 'left' || actionKey === 'right')) {
      return { type: 'passthrough', consume: false, actionKey };
    }
    if (DIRECTION_KEYS.has(actionKey)) {
      return { type: 'navigate', direction: actionKey, consume: true, actionKey };
    }
    if (actionKey === 'activate') {
      return { type: 'activate', consume: true, actionKey };
    }
    if (actionKey === 'back') {
      return { type: 'closeLayer', consume: true, actionKey };
    }
    if (MEDIA_KEYS.has(actionKey)) {
      return { type: playerOpen ? 'media' : 'ignore', consume: playerOpen, actionKey };
    }
    return { type: 'passthrough', consume: false, actionKey };
  }

  // Media transport keys belong to the active player even while browsing with
  // a minimized player, and must never move focus.
  if (MEDIA_KEYS.has(actionKey)) {
    if (!playerOpen) return { type: 'ignore', consume: false, actionKey };
    return { type: 'media', consume: true, actionKey };
  }

  if (layer === 'player') {
    if (actionKey === 'back') {
      return { type: dialogOpen ? 'closeLayer' : 'back', consume: true, actionKey };
    }
    if (dialogOpen) {
      // Player menus are trapped: directional input moves inside the menu.
      if (DIRECTION_KEYS.has(actionKey)) {
        return { type: 'navigate', direction: actionKey, consume: true, actionKey };
      }
      return { type: 'activate', consume: true, actionKey };
    }
    if (!controlsVisible) {
      // Hidden controls: the first remote interaction reveals them. Back is
      // handled above so it still closes the player.
      if (DIRECTION_KEYS.has(actionKey) || actionKey === 'activate') {
        return { type: 'revealControls', consume: true, actionKey };
      }
      return { type: 'passthrough', consume: false, actionKey };
    }
    // A focused slider owns Left/Right (the control turns them into a seek or
    // volume change); Up/Down still leave the slider for the next control.
    if (isSlider && (actionKey === 'left' || actionKey === 'right')) {
      return { type: 'passthrough', consume: false, actionKey };
    }
    if (DIRECTION_KEYS.has(actionKey)) {
      return { type: 'navigate', direction: actionKey, consume: true, actionKey };
    }
    if (actionKey === 'activate') {
      return { type: 'activate', consume: true, actionKey };
    }
    return { type: 'passthrough', consume: false, actionKey };
  }

  if (layer === 'setup') {
    if (DIRECTION_KEYS.has(actionKey)) {
      return { type: 'navigate', direction: actionKey, consume: true, actionKey };
    }
    if (actionKey === 'activate') return { type: 'activate', consume: true, actionKey };
    if (actionKey === 'back') return { type: 'back', consume: true, actionKey };
    return { type: 'passthrough', consume: false, actionKey };
  }

  // Library browsing. Left/Right on a text input deliberately navigates to a
  // neighbour instead of being consumed as caret movement: the Fire TV on-screen
  // keyboard owns text editing, and a consumed arrow would trap focus in search.
  if (DIRECTION_KEYS.has(actionKey)) {
    return { type: 'navigate', direction: actionKey, consume: true, actionKey, isTextInput };
  }
  if (actionKey === 'activate') {
    return { type: 'activate', consume: true, actionKey };
  }
  if (actionKey === 'back') {
    return { type: 'back', consume: true, actionKey };
  }
  return { type: 'passthrough', consume: false, actionKey };
}

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { TvFocusEngine } from './focusEngine';
import { resolveRemoteAction } from './remoteContract';
import { isFireTvUserAgent, isInsideFireTvApp } from '../utils/fireTvDetection';

const TvContext = createContext(null);

const OVERSACAN_KEY = 'errorrtube.tvOverscan';
const DEFAULT_OVERSACAN = { x: 3.5, y: 2.5 };

function readOverscan() {
  try {
    const raw = window.localStorage.getItem(OVERSACAN_KEY);
    if (!raw) return DEFAULT_OVERSACAN;
    const parsed = JSON.parse(raw);
    return {
      x: Number.isFinite(parsed?.x) ? Math.min(8, Math.max(0, parsed.x)) : DEFAULT_OVERSACAN.x,
      y: Number.isFinite(parsed?.y) ? Math.min(8, Math.max(0, parsed.y)) : DEFAULT_OVERSACAN.y
    };
  } catch {
    return DEFAULT_OVERSACAN;
  }
}

/**
 * True when this document is running inside the dedicated Fire TV app, on a
 * Fire TV browser, or when the TV layout is explicitly forced (`?tv=1`).
 */
export function detectTvEnvironment(win = typeof window !== 'undefined' ? window : null) {
  if (!win) return false;
  try {
    const forced = new URLSearchParams(win.location?.search || '').get('tv');
    if (forced === '1') return true;
    if (forced === '0') return false;
  } catch {}
  if (win.ErrorrTubeFireTV === true || win.__errorrTubeTvHostDetected === true) return true;
  if (isInsideFireTvApp(win)) return true;
  return isFireTvUserAgent(win.navigator?.userAgent || '');
}

function isTextEntryTarget(target) {
  if (!target || !target.tagName) return false;
  if (target.tagName === 'TEXTAREA') return true;
  if (target.tagName !== 'INPUT') return false;
  const type = String(target.getAttribute('type') || 'text').toLowerCase();
  return ['text', 'search', 'url', 'email', 'number', 'tel', 'password'].includes(type);
}

function reportBridge(method, ...args) {
  try {
    const host = typeof window !== 'undefined' ? window.ErrorrTubeFireTVHost : null;
    if (host && typeof host[method] === 'function') {
      host[method](...args);
      return true;
    }
  } catch {}
  return false;
}

export function setTvScreenAwake(awake) {
  reportBridge('setScreenAwake', Boolean(awake));
}

export function TvProvider({ children }) {
  const [isTv, setIsTv] = useState(() => detectTvEnvironment());
  const [overscan, setOverscanState] = useState(() => (typeof window !== 'undefined' ? readOverscan() : DEFAULT_OVERSACAN));
  const engineRef = useRef(null);
  const trapsRef = useRef([]);
  const playerRef = useRef(null);
  const enabledRef = useRef(false);

  // A WebView can inject the host flag after the React bundle is evaluated.
  useEffect(() => {
    if (isTv) return;
    const check = () => {
      if (detectTvEnvironment()) setIsTv(true);
      reportBridge('reportNavigationReady', true);
    };
    window.addEventListener('errorrtube:tv-host-ready', check);
    const timer = setTimeout(check, 800);
    return () => {
      window.removeEventListener('errorrtube:tv-host-ready', check);
      clearTimeout(timer);
    };
  }, [isTv]);

  const applyOverscan = useCallback((next) => {
    const x = Math.min(8, Math.max(0, Number(next?.x) || 0));
    const y = Math.min(8, Math.max(0, Number(next?.y) || 0));
    setOverscanState({ x, y });
    try {
      const root = document.documentElement;
      root.style.setProperty('--tv-safe-x', `${x}vw`);
      root.style.setProperty('--tv-safe-y', `${y}vh`);
      window.localStorage.setItem(OVERSACAN_KEY, JSON.stringify({ x, y }));
    } catch {}
  }, []);

  useEffect(() => {
    if (!isTv || typeof document === 'undefined') return undefined;
    document.documentElement.classList.add('tv-mode');
    applyOverscan(readOverscan());
    const engine = new TvFocusEngine({ document, window });
    engineRef.current = engine;
    engine.install();
    enabledRef.current = true;

    const trapOf = () => trapsRef.current[trapsRef.current.length - 1] || null;
    const player = () => playerRef.current;

    const restoreLibraryFocus = (prefer) => {
      // Let React commit the closed player/modal before repairing focus.
      const run = () => engine.repairFocus({ prefer });
      setTimeout(run, 16);
    };

    const closeTopLayer = () => {
      const trap = trapOf();
      if (trap) {
        try {
          trap.onClose?.();
        } catch {}
        return true;
      }
      const controller = player();
      if (controller && controller.isOpen && controller.isOpen()) {
        controller.back();
        return true;
      }
      return false;
    };

    const runAction = (resolution, event) => {
      const controller = player();
      switch (resolution.type) {
        case 'navigate':
          return engine.move(resolution.direction);
        case 'activate':
          return engine.activate(event);
        case 'revealControls':
          if (controller && controller.revealControls) {
            controller.revealControls();
            return true;
          }
          return false;
        case 'closeLayer':
          return closeTopLayer();
        case 'back':
          if (controller && controller.isOpen && controller.isOpen()) {
            controller.back();
            return true;
          }
          if (closeTopLayer()) return true;
          return false;
        case 'media':
          if (controller && controller.media) {
            controller.media(resolution.actionKey);
            return true;
          }
          return false;
        default:
          return false;
      }
    };

    const buildResolution = (key, keyCode, altKey) => {
      const trap = trapOf();
      const controller = player();
      const ownsScreen = Boolean(controller && controller.isOpen && controller.isOpen());
      // Media transport keys still belong to a minimized mini-player, but
      // directions must keep moving through the library in that state.
      const playerMounted = Boolean(controller && controller.isMounted && controller.isMounted());
      return resolveRemoteAction({
        key,
        keyCode,
        layer: trap ? 'dialog' : ownsScreen ? 'player' : 'library',
        controlsVisible: controller?.controlsVisible ? controller.controlsVisible() : true,
        dialogOpen: Boolean(trap),
        playerOpen: playerMounted,
        isTextInput: isTextEntryTarget(document.activeElement),
        isSlider: Boolean(document.activeElement?.matches?.('input[type="range"]')),
        altKey: Boolean(altKey)
      });
    };

    const onKeyDown = (event) => {
      if (!enabledRef.current || event.defaultPrevented) return;
      const resolution = buildResolution(event.key, event.keyCode, event.altKey);
      if (!resolution.consume) return;
      // Library-level Back belongs to the native activity (it knows whether the
      // player, a custom view, or WebView history should close first).
      if (resolution.type === 'back' && !trapOf() && !(player() && player().isOpen && player().isOpen())) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      runAction(resolution, event);
    };

    // Native remote hub. The activity forwards D-pad/media keys here so a
    // single contract decides what a press means; nothing is left to the
    // WebView's default focus traversal.
    const remote = {
      handle(action) {
        if (!enabledRef.current || !action) return false;
        const keyByAction = {
          up: 'ArrowUp',
          down: 'ArrowDown',
          left: 'ArrowLeft',
          right: 'ArrowRight',
          activate: 'Enter',
          back: 'GoBack',
          playPause: 'MediaPlayPause',
          play: 'MediaPlay',
          pause: 'MediaPause',
          seekForward: 'MediaFastForward',
          seekBack: 'MediaRewind',
          next: 'MediaTrackNext',
          previous: 'MediaTrackPrevious'
        };
        const key = keyByAction[action];
        if (!key) return false;
        if (action === 'back' && !trapOf() && !(player() && player().isOpen && player().isOpen())) {
          return false;
        }
        const resolution = buildResolution(key, undefined, false);
        if (!resolution.consume) return false;
        return Boolean(runAction(resolution));
      },
      handleBack() {
        return closeTopLayer();
      },
      onHostPause() {
        window.dispatchEvent(new CustomEvent('errorrtube:host-pause'));
      },
      onHostResume() {
        window.dispatchEvent(new CustomEvent('errorrtube:host-resume'));
        restoreLibraryFocus();
      },
      onFullscreenExit() {
        window.dispatchEvent(new CustomEvent('errorrtube:host-fullscreen-exit'));
      },
      onUpdateStatus(status) {
        window.dispatchEvent(new CustomEvent('errorrtube:tv-update-status', { detail: status }));
      },
      checkForUpdate(force) {
        return window.ErrorrTubeFireTVHost?.checkForUpdate?.(force);
      },
      startUpdateDownload() {
        return window.ErrorrTubeFireTVHost?.startUpdateDownload?.();
      },
      cancelUpdateDownload() {
        return window.ErrorrTubeFireTVHost?.cancelUpdateDownload?.();
      },
      installUpdate() {
        return window.ErrorrTubeFireTVHost?.installUpdate?.();
      },
      getInstalledVersion() {
        return window.ErrorrTubeFireTVHost?.getInstalledVersion?.();
      }
    };

    window.ErrorrTubeTvRemote = remote;

    const onPlayerClosed = () => restoreLibraryFocus();
    window.addEventListener('errorrtube:player-closed', onPlayerClosed);

    document.addEventListener('keydown', onKeyDown, true);
    engine.repairFocus();
    reportBridge('reportNavigationReady', true);

    return () => {
      enabledRef.current = false;
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('errorrtube:player-closed', onPlayerClosed);
      delete window.ErrorrTubeTvRemote;
      engine.destroy();
      engineRef.current = null;
      document.documentElement.classList.remove('tv-mode');
    };
  }, [isTv, applyOverscan]);

  const pushTrap = useCallback((element, options = {}) => {
    const engine = engineRef.current;
    if (!engine || !element) return () => {};
    const previousFocus = document.activeElement;
    const entry = {
      element,
      previousFocus,
      kind: options.kind || 'dialog',
      onClose: options.onClose,
      autofocus: options.autofocus !== false
    };
    trapsRef.current = [...trapsRef.current, entry];
    engine.setTrap(element);
    const focusInside = () => {
      if (!engine.trap || !element.isConnected) return;
      if (entry.autofocus) engine.focusFirstIn(element);
    };
    // Timers (not rAF) so focus still lands when the WebView is backgrounded
    // or throttled; the dialog is already committed by the time effects run.
    setTimeout(focusInside, 16);
    if (options.onClose && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('errorrtube:trap-open'));
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      trapsRef.current = trapsRef.current.filter((item) => item !== entry);
      const next = trapsRef.current[trapsRef.current.length - 1];
      if (next) {
        engine.setTrap(next.element);
        engine.focusFirstIn(next.element);
      } else {
        engine.releaseTrap(element);
        if (previousFocus && previousFocus.isConnected) {
          // Restore the opener (search field, card, nav button) rather than
          // throwing focus back to the first item on the page.
          engine.focusElement(previousFocus);
        } else {
          engine.repairFocus();
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('errorrtube:trap-close'));
      }
    };
  }, []);

  const tvApi = useMemo(() => ({
    isTv,
    engine: () => engineRef.current,
    pushTrap,
    overscan,
    setOverscan: applyOverscan,
    reportReady: () => reportBridge('reportNavigationReady', true),
    setScreenAwake: (awake) => setTvScreenAwake(awake),
    playerRef
  }), [isTv, pushTrap, overscan, applyOverscan]);

  return <TvContext.Provider value={tvApi}>{children}</TvContext.Provider>;
}

export function useTv() {
  return useContext(TvContext) || {
    isTv: false,
    engine: () => null,
    pushTrap: () => () => {},
    overscan: DEFAULT_OVERSACAN,
    setOverscan: () => {},
    reportReady: () => {},
    setScreenAwake: () => {},
    playerRef: { current: null }
  };
}

/**
 * Registers the active player controller with the remote contract.
 * The controller shape is:
 *   { isOpen(), controlsVisible(), revealControls(), back(), media(action) }
 */
export function useTvPlayerController(controller) {
  const { playerRef } = useTv();
  const controllerRef = useRef(controller);
  controllerRef.current = controller;
  useEffect(() => {
    if (!playerRef) return undefined;
    // A stable proxy keeps the provider's key handler pointing at the latest
    // controller without re-registering on every player render.
    const proxy = {
      isOpen: () => Boolean(controllerRef.current?.isOpen?.()),
      isMounted: () => Boolean(controllerRef.current?.isMounted?.()),
      controlsVisible: () => Boolean(controllerRef.current?.controlsVisible?.()),
      revealControls: () => controllerRef.current?.revealControls?.(),
      back: () => controllerRef.current?.back?.(),
      media: (action) => controllerRef.current?.media?.(action)
    };
    playerRef.current = proxy;
    return () => {
      if (playerRef.current === proxy) playerRef.current = null;
    };
  }, [playerRef]);
  return controllerRef;
}

/**
 * Traps remote focus inside a dialog/menu while `active`, restores it on close.
 */
export function useTvTrap(ref, active, onClose, options = {}) {
  const { pushTrap } = useTv();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) return undefined;
    const element = ref.current;
    if (!element) return undefined;
    return pushTrap(element, {
      kind: options.kind,
      autofocus: options.autofocus,
      onClose: () => onCloseRef.current?.()
    });
  }, [active, ref, pushTrap, options.kind, options.autofocus]);
}

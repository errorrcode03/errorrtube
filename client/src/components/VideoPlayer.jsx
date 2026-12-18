import React, { useRef, useState, useEffect, useCallback, useMemo } from 'react';
import { useDrive } from '../context/DriveContext';
import { useTvPlayerController, useTvTrap, useTv } from '../tv/TvProvider';
import { usePlaybackClock, usePlaybackBuffer } from '../tv/usePlaybackClock';
import { createPlaybackClock } from '../tv/playbackClock';
import { createPlaybackDiagnostics, sanitizeUrl } from '../tv/playbackDiagnostics';
import {
  pickCapabilityTier,
  readDeviceCapability,
  shouldPrewarmNextStream
} from '../tv/deviceCapability';
import { normalizeFitMode, resolveVideoPresentation } from '../tv/aspectFit';
import {
  createStallRecoveryState,
  beginRecoveryEpisode,
  noteStalledPosition,
  evaluateStallSweep,
  confirmPlaybackResumed,
  settleRecoveryAttempt,
  isStallRecoveryPending,
  shouldDeferStallSweep,
  stallRecoveryDelayMs,
  STALL_RECOVERY_RECHECK_MS,
  STALL_SWEEP,
  STALLED_ERROR_CODE
} from '../tv/stallRecovery';
import { getServerUrl, formatDuration, canDirectStream, needsVideoTranscode, buildStreamUrl, buildVideoThumbnailUrl, resolveInitialStreamPlan } from '../utils/helpers';
import { createSourceSwitchCoordinator } from '../utils/sourceSwitch';
import { normalizeAudioDelay, stepAudioDelay, describeAudioDelay, MAX_AUDIO_DELAY_SECONDS, AUDIO_DELAY_STEP_SECONDS } from '../utils/audioDelay';
import {
  buildAudioTrackList,
  describeActiveAudioBadge,
  describeAudioTrackLanguage,
  describeLanguageForLog,
  planPreferenceApplication,
  resolvePreferredAudioTrack,
  resolveTrackId
} from '../utils/audioLanguage';
import {
  clearAudioLanguagePreference,
  getAudioLanguagePreference,
  getSessionMediaInfo,
  setAudioLanguagePreference,
  setSessionMediaInfo
} from '../utils/audioPreference';
import { formatViewCount, formatExactViewCount, isViewQualified } from '../utils/viewCountHelpers';
import {
  DOUBLE_TAP_WINDOW_MS,
  classifyTouchGesture,
  isInteractiveTouchTarget
} from '../utils/playerGestures';
import {
  QUALITY_AUTO,
  autoTierLabel,
  buildQualityOptions,
  qualityButtonLabel,
  qualityLevelForLabel,
  planQualitySwitch,
  resolveInitialQuality,
  storeQuality
} from '../utils/videoQuality';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  Maximize2,
  Minimize2,
  ArrowLeft,
  Check,
  Subtitles,
  Languages,
  Upload,
  X,
  Zap,
  SkipForward,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  RefreshCw,
  Eye,
  Settings2
} from 'lucide-react';

function buildInitialPlaybackPlan(
  targetVideo,
  historyMap,
  playerId,
  qualityLabel,
  preference,
  cachedMediaInfo = null,
  audioDelay = 0
) {
  const effectiveMediaInfo = cachedMediaInfo || targetVideo?.mediaInfo || null;
  const tracks = Array.isArray(effectiveMediaInfo?.audioTracks) ? effectiveMediaInfo.audioTracks : null;
  const preferredPlan = resolvePreferredAudioTrack(tracks, preference);
  const effectiveVideo = effectiveMediaInfo ? { ...targetVideo, mediaInfo: effectiveMediaInfo } : targetVideo;
  const qualityLevel = qualityLevelForLabel(qualityLabel);
  const plan = resolveInitialStreamPlan(effectiveVideo, historyMap, playerId, {
    qualityHeight: qualityLevel?.maxHeight || 0,
    qualityKbps: qualityLevel?.maxBitrateKbps || null,
    preferredTrackId: preferredPlan.matched ? preferredPlan.trackId : null,
    preferredIsOriginalTrack: Boolean(preferredPlan.matched && preferredPlan.isOriginalTrack),
    audioDelay
  });
  return { plan, preferredPlan, effectiveMediaInfo, tracks };
}

export default function VideoPlayer({ video, onClose }) {
  const {
    clearExpiredToken,
    updateWatchHistory,
    watchHistory,
    files,
    rawFiles,
    setActiveVideo,
    autoPlayNext,
    toggleAutoPlayNext,
    isPlayerMinimized,
    setIsPlayerMinimized,
    isMultiUser,
    user,
    recordView,
    viewCounts
  } = useDrive();
  const { isTv } = useTv();
  const isAndroidNativeApp = typeof window !== 'undefined' && Boolean(window.ErrorrTubeAndroid);

  // Active & Standby Dual Video Element Architecture for zero-pause warmup & handoff
  const [activeSlot, setActiveSlot] = useState('A');
  const videoRefA = useRef(null);
  const videoRefB = useRef(null);
  const activeSlotRef = useRef('A');
  activeSlotRef.current = activeSlot;

  const getActiveElement = useCallback(() => {
    return activeSlotRef.current === 'A' ? videoRefA.current : videoRefB.current;
  }, []);
  const getStandbyElement = useCallback(() => {
    return activeSlotRef.current === 'A' ? videoRefB.current : videoRefA.current;
  }, []);

  // Sync videoRef.current for legacy imperative calls throughout component
  const videoRef = useRef(null);
  videoRef.current = activeSlot === 'A' ? videoRefA.current : videoRefB.current;

  // Next-video warmup state
  const [warmupStreamUrl, setWarmupStreamUrl] = useState('');
  const warmupStateRef = useRef(null);
  const warmupAttemptedForRef = useRef(null);
  const lastHandedOffVideoIdRef = useRef(null);
  const mediaSourceNodesRef = useRef(new WeakMap());
  const lastHistoryReportTimeRef = useRef(0);

  const containerRef = useRef(null);
  const hideControlsTimeout = useRef(null);
  const fileInputRef = useRef(null);

  const audioContextRef = useRef(null);
  const gainNodeRef = useRef(null);
  const playAttemptByElementRef = useRef(new WeakMap());
  const hasRetriedTokenRef = useRef(false);

  // View count session tracking
  const playbackVideoIdRef = useRef(video.id);
  const playbackSessionIdRef = useRef(`vs_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`);
  const sourceLoadStartedAtRef = useRef(Date.now());
  const lastMediaProgressAtRef = useRef(Date.now());
  const actualPlayedSecondsRef = useRef(0);
  const hasQualifiedRef = useRef(false);
  const lastPlayTimestampRef = useRef(null);

  // Folder playlist next video detection with resilient fallback across sorted and raw file lists
  const effectiveFiles = (files && files.length > 0) ? files : (rawFiles || []);
  const currentIndex = effectiveFiles
    ? effectiveFiles.findIndex(f => f && (f.id === video.id || String(f.id) === String(video.id) || f.name === video.name))
    : -1;
  const nextVideo = (effectiveFiles && currentIndex >= 0 && currentIndex < effectiveFiles.length - 1)
    ? effectiveFiles[currentIndex + 1]
    : (effectiveFiles && effectiveFiles.length > 1 && currentIndex === effectiveFiles.length - 1 ? effectiveFiles[0] : null);

  // Delivery quality (Auto by default). The tier becomes the request's output
  // ceiling for converted streams, so it changes delivered bytes, not a label.
  const [selectedQuality, setSelectedQuality] = useState(() => resolveInitialQuality(undefined, user?.id));
  const selectedQualityRef = useRef(selectedQuality);
  useEffect(() => { selectedQualityRef.current = selectedQuality; }, [selectedQuality]);
  const qualityTargetKbps = qualityLevelForLabel(selectedQuality)?.maxBitrateKbps || null;

  // The viewer's preferred audio language for this app/website session. It is
  // kept in module memory only (see utils/audioPreference.js), so it follows
  // every handoff – manual next, autoplay, playlist/folder navigation – and is
  // gone when the tab/WebView session ends.
  const [preferredAudioLanguage, setPreferredAudioLanguage] = useState(() => getAudioLanguagePreference());
  const preferredAudioLanguageRef = useRef(preferredAudioLanguage);
  preferredAudioLanguageRef.current = preferredAudioLanguage;

  const mediaInfoCacheRef = useRef(new Map());
  const mediaInfoRequestsRef = useRef(new Map());
  const initialSetupRef = useRef(null);
  if (!initialSetupRef.current) {
    const cachedInfo = getSessionMediaInfo(video.id) || video.mediaInfo || null;
    if (cachedInfo?.videoCodec && cachedInfo.videoCodec !== 'unknown') {
      mediaInfoCacheRef.current.set(video.id, cachedInfo);
    }
    initialSetupRef.current = buildInitialPlaybackPlan(
      video,
      watchHistory,
      playbackSessionIdRef.current,
      selectedQuality,
      preferredAudioLanguage,
      cachedInfo,
      0
    );
  }

  const [isPlaying, setIsPlaying] = useState(false);
  // Playback position lives in a ref + throttled clock instead of React state.
  // `timeupdate` fires ~4x/second; routing it through state re-rendered every
  // button, menu and video element in the player. Only the small components that
  // display the position subscribe to the clock now.
  const resumeTimeRef = useRef(initialSetupRef.current.plan.initialResumeTime);
  const currentTimeRef = useRef(resumeTimeRef.current);
  const pendingInitialResumeRef = useRef(
    !initialSetupRef.current.plan.converted && initialSetupRef.current.plan.initialResumeTime > 0
      ? initialSetupRef.current.plan.initialResumeTime
      : 0
  );
  const convertedLoadPendingRef = useRef(initialSetupRef.current.plan.converted);
  const isFirstVideoMountRef = useRef(true);
  const playbackClockRef = useRef(null);
  if (!playbackClockRef.current) {
    playbackClockRef.current = createPlaybackClock({ intervalMs: 100 });
  }
  const playbackClock = playbackClockRef.current;
  const getCurrentTime = useCallback(() => currentTimeRef.current, []);
  const transcodeCapacityRef = useRef(null);
  const [duration, setDuration] = useState(() => initialSetupRef.current.plan.metaDur);
  const isSeekingRef = useRef(false);
  const diagnosticsRef = useRef(null);
  if (!diagnosticsRef.current) {
    diagnosticsRef.current = createPlaybackDiagnostics({
      onMetric: (name, payload) => {
        if (typeof console !== 'undefined' && console.debug) {
          console.debug(`[PlaybackDiag] ${name}:`, payload);
        }
      }
    });
  }
  const [volume, setVolume] = useState(1);
  const [audioBoost, setAudioBoost] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  // The Android APK runs in a phone WebView, not a TV shell: it must open
  // windowed even though its bridge is also recognized as a TV host.
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(isTv && !isAndroidNativeApp));
  const [showControls, setShowControlsState] = useState(true);
  // Mirrored in a ref so click handlers can read the current value without
  // computing it inside a state updater (StrictMode invokes updaters twice).
  const showControlsRef = useRef(true);
  const setShowControls = useCallback((visible) => {
    showControlsRef.current = visible;
    setShowControlsState(visible);
  }, []);
  const [isCursorVisible, setIsCursorVisible] = useState(true);
  const isCursorVisibleRef = useRef(true);
  // True only while the pointer is hidden because the user clicked the screen.
  // Mouse movement must not reveal it in that case; only another click does.
  const cursorClickHiddenRef = useRef(false);
  const setCursorVisible = useCallback((visible) => {
    isCursorVisibleRef.current = visible;
    setIsCursorVisible(visible);
  }, []);
  const setPointerVisibility = useCallback((visible, byClick = false) => {
    cursorClickHiddenRef.current = !visible && byClick;
    setCursorVisible(visible);
  }, [setCursorVisible]);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [playbackError, setPlaybackError] = useState(null);
  const [capacityRetryCountdown, setCapacityRetryCountdown] = useState(null);
  const capacityAutoRetryRef = useRef(0);
  const [rippleSide, setRippleSide] = useState(null);
  const hasAutoResumedRef = useRef(
    Boolean(initialSetupRef.current.plan.converted && initialSetupRef.current.plan.initialResumeTime > 0)
  );
  const bufferingTimerRef = useRef(null);
  const stallRecoveryTimerRef = useRef(null);
  // One bounded stall episode at a time. Internal recovery seeks must not
  // reset this budget; only confirmed playback progress or a deliberate user
  // action starts a new episode.
  const stallRecoveryRef = useRef(createStallRecoveryState());
  const pendingStreamRecoveryRef = useRef(null);
  const directStreamRecoveryAttemptsRef = useRef(0);
  // Position at which the direct media-error recovery reopened the request;
  // the counter is only cleared once playback advances past it.
  const directRecoveryBaselineRef = useRef(null);
  const streamRetryNonceRef = useRef(0);

  // Spinner-only cleanup. The stall watchdog is cancelled separately so a
  // short buffer hiccup inside an active recovery cannot silently disarm it.
  const clearBuffering = useCallback(() => {
    if (bufferingTimerRef.current) {
      clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
    setIsLoading(false);
  }, []);

  // Cancel the current stall episode and any pending watchdog. A deliberate
  // action (user seek, pause, track switch, retry, new video) starts fresh.
  const cancelStallRecovery = useCallback(({ reason = 'cancelled', keepSpinner = false } = {}) => {
    if (stallRecoveryTimerRef.current) {
      clearTimeout(stallRecoveryTimerRef.current);
      stallRecoveryTimerRef.current = null;
    }
    beginRecoveryEpisode(stallRecoveryRef.current, { stalledAt: null, reason });
    if (!keepSpinner) setIsLoading(false);
    return reason;
  }, []);

  const [showSubMenu, setShowSubMenu] = useState(false);
  const [subModalTab, setSubModalTab] = useState('subtitles');
  const [activeSubtitleTrack, setActiveSubtitleTrack] = useState('off');
  const [subtitleTracks, setSubtitleTracks] = useState([]);
  const [subtitleOffset, setSubtitleOffset] = useState(0);
  const [subtitleSize, setSubtitleSize] = useState('medium');
  const [audioTracks, setAudioTracks] = useState(() => (
    initialSetupRef.current.tracks?.length
      ? buildAudioTrackList(initialSetupRef.current.tracks, { includeDirect: true })
      : []
  ));
  // Audio/video offset in seconds (positive delays audio, negative advances
  // it). Applied server-side on converted streams only, and carried through
  // every deliberate source replacement so a track/quality change never loses
  // or re-applies it.
  const [audioDelay, setAudioDelay] = useState(0);
  const audioDelayRef = useRef(audioDelay);
  audioDelayRef.current = audioDelay;
  // Bumped when a discovery is answered from cache, so a cached result is
  // still re-evaluated for the current video and preference.
  const [audioDiscoveryEpoch, setAudioDiscoveryEpoch] = useState(0);

  const invalidateMismatchedWarmup = useCallback(() => {
    const standbyEl = getStandbyElement();
    if (standbyEl) {
      standbyEl.pause();
      standbyEl.removeAttribute('src');
      standbyEl.load();
    }
    warmupStateRef.current = null;
    warmupAttemptedForRef.current = null;
    setWarmupStreamUrl('');
  }, [getStandbyElement]);

  /**
   * Remember the audio language the viewer picked for the rest of this
   * app/website session. Only language identity is stored (never a track
   * index), so the next video can resolve the same language at its own index.
   */
  const rememberAudioLanguage = useCallback((track, trackId, label = null) => {
    if (!track || trackId === 'direct') return getAudioLanguagePreference();
    const { trackIndex = null, ...languageIdentity } = describeAudioTrackLanguage(track, 0);
    const stored = setAudioLanguagePreference(languageIdentity, { videoId: video.id, trackId, trackIndex });
    preferredAudioLanguageRef.current = stored;
    setPreferredAudioLanguage(stored);
    invalidateMismatchedWarmup();
    console.log(`[Audio] Preferred language for this session: ${label || languageIdentity.display || languageIdentity.code}`);
    return stored;
  }, [video.id, invalidateMismatchedWarmup]);

  const [selectedAudioTrack, setSelectedAudioTrack] = useState(() => initialSetupRef.current.plan.initialTrack);
  const activeAudioTrackRef = useRef(selectedAudioTrack);
  const manualAudioSelectionRef = useRef(null);
  const [audioSeekOffset, setAudioSeekOffset] = useState(() => (
    initialSetupRef.current.plan.converted ? initialSetupRef.current.plan.initialResumeTime : 0
  ));
  const [rotation, setRotation] = useState(0); // 0, 90, 180, 270 degrees
  const [videoFit, setVideoFit] = useState(() => {
    try {
      return normalizeFitMode(window.localStorage.getItem('errorrtube.videoFit'));
    } catch {
      return 'contain';
    }
  });
  const toggleVideoFit = useCallback(() => {
    setVideoFit((prev) => {
      const next = prev === 'contain' ? 'cover' : 'contain';
      try {
        window.localStorage.setItem('errorrtube.videoFit', next);
      } catch {}
      return next;
    });
  }, []);
  const [rotationToast, setRotationToast] = useState(null);
  const rotationToastTimeout = useRef(null);
  const [forceVideoTranscode, setForceVideoTranscode] = useState(false);
  const [detectedVideoTranscode, setDetectedVideoTranscode] = useState(() => initialSetupRef.current.plan.transcodeNeeded);

  // The compatibility toggle and codec detection are separate from a manual
  // tier: a tier needs an encode too, but must not light up that toggle.
  const isVideoTranscodeActive = forceVideoTranscode || detectedVideoTranscode;
  const isQualityTranscodeActive = qualityTargetKbps !== null;
  // Distinct from the imported `needsVideoTranscode` helper: this is the
  // current playback state, not a property of the video being opened.
  const isVideoConversionRequired = isVideoTranscodeActive || isQualityTranscodeActive;
  // The delivered stream mode: 'direct' is a byte-range passthrough of the
  // file, any numeric id is a converted stream of that audio track or offset.
  const isStreamConverted = selectedAudioTrack !== 'direct' || isVideoConversionRequired || normalizeAudioDelay(audioDelay) !== 0;
  const isStreamConvertedRef = useRef(isStreamConverted);
  isStreamConvertedRef.current = isStreamConverted;
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const qualityMenuRef = useRef(null);
  const qualityMenuOpenRef = useRef(false);
  useEffect(() => { qualityMenuOpenRef.current = showQualityMenu; }, [showQualityMenu]);
  // Set while a quality/track/boost switch reloads the source, so the new
  // stream's loadedmetadata restores the position instead of resuming watch
  // history. The coordinator (see utils/sourceSwitch.js) makes the newest
  // user selection win: a delayed earlier switch that finishes later cannot
  // replace the newer source or apply its stale position/play state.
  const sourceSwitchRef = useRef(createSourceSwitchCoordinator());
  // Height the current stream actually delivers, for "Auto (720p)".
  const [autoQualityHint, setAutoQualityHint] = useState(null);
  // What the server probed for this file (resolution, ceilings, tiers).
  const [mediaInfoSnapshot, setMediaInfoSnapshot] = useState(() => initialSetupRef.current.effectiveMediaInfo);
  const effectiveMediaInfo = mediaInfoSnapshot || video.mediaInfo || null;
  const qualityMenu = useMemo(() => buildQualityOptions({
    canConvert: isStreamConverted,
    sourceHeight: effectiveMediaInfo?.height,
    serverMaxBitrateKbps: effectiveMediaInfo?.maxOutputBitrateKbps || effectiveMediaInfo?.deliveryCeilingKbps || null,
    sourceBitrateKbps: effectiveMediaInfo?.bitrateKbps,
    fileType: video.fileType || 'video'
  }), [
    isStreamConverted,
    effectiveMediaInfo?.height,
    effectiveMediaInfo?.maxOutputBitrateKbps,
    effectiveMediaInfo?.deliveryCeilingKbps,
    effectiveMediaInfo?.bitrateKbps,
    video.fileType
  ]);

  // Converted sources restart their media timeline at 0, so the real playback
  // position is `audioSeekOffset + element.currentTime`. Keep the latest offset
  // in a ref so timers always compare the same coordinate space.
  const audioSeekOffsetRef = useRef(audioSeekOffset);
  audioSeekOffsetRef.current = audioSeekOffset;
  const getEffectivePosition = useCallback((el = null) => {
    const target = el || getActiveElement();
    if (!target) return null;
    const raw = Number(target.currentTime);
    if (!Number.isFinite(raw)) return null;
    return isStreamConvertedRef.current ? (audioSeekOffsetRef.current + raw) : raw;
  }, [getActiveElement]);

  // A stall recovery only counts as successful once the playhead actually
  // moved. `play`/`playing`/`progress` fire for streams that buffer and die
  // again, so they must not reset the retry budget on their own.
  const confirmResumptionIfAdvanced = useCallback((el = null) => {
    const state = stallRecoveryRef.current;
    if (state.terminal) return false;
    if (!stallRecoveryTimerRef.current && !Number.isFinite(state.stalledAt) && state.attempts === 0 && !state.awaitingResume) {
      return false;
    }
    const position = getEffectivePosition(el);
    if (position === null) return false;
    if (!confirmPlaybackResumed(state, position)) return false;
    if (stallRecoveryTimerRef.current) {
      clearTimeout(stallRecoveryTimerRef.current);
      stallRecoveryTimerRef.current = null;
    }
    directStreamRecoveryAttemptsRef.current = 0;
    directRecoveryBaselineRef.current = null;
    clearBuffering();
    console.log('[Playback] Stream recovery confirmed: playback advanced past the stall point; retry budget reset.');
    return true;
  }, [getEffectivePosition, clearBuffering]);

  // Readiness signals (`loadedmetadata`, `canplay`, `progress`) fire for a
  // replacement source that then produces no frames. While a recovery attempt
  // is in flight the spinner stays up until the playhead really advances.
  const clearBufferingUnlessRecovering = useCallback(() => {
    if (isStallRecoveryPending(stallRecoveryRef.current)) return;
    clearBuffering();
  }, [clearBuffering]);

  const [containerSize, setContainerSize] = useState(() => ({
    width: typeof window !== 'undefined' ? (window.innerWidth || 0) : 0,
    height: typeof window !== 'undefined' ? (window.innerHeight || 0) : 0
  }));
  const parsedCuesRef = useRef([]);


  // Autoplay countdown state & bulletproof trigger guard
  const [autoPlayCountdown, setAutoPlayCountdown] = useState(null);
  const autoPlayCountdownRef = useRef(null);
  const hasEndedTriggeredRef = useRef(false);
  const [autoplayMutedNotice, setAutoplayMutedNotice] = useState(false);

  // Reset rotation & warmup tracker when switching to a different video
  useEffect(() => {
    setRotation(0);
    setRotationToast(null);
    warmupAttemptedForRef.current = null;
    lastHistoryReportTimeRef.current = 0;
  }, [video.id]);

  // Track container size for seamless 90/270 deg perpendicular video rotation
  useEffect(() => {
    if (!containerRef.current) return;
    const updateSize = () => {
      if (containerRef.current) {
        const rect = containerRef.current.getBoundingClientRect();
        setContainerSize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(containerRef.current);
    window.addEventListener('resize', updateSize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateSize);
    };
  }, []);

  // Cleanup timers & AudioContext on player unmount
  useEffect(() => {
    return () => {
      if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
      if (rotationToastTimeout.current) clearTimeout(rotationToastTimeout.current);
      if (bufferingTimerRef.current) clearTimeout(bufferingTimerRef.current);
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        try {
          audioContextRef.current.close().catch(() => {});
        } catch {}
      }
    };
  }, []);

  // Manage screen-awake state with the Web Screen Wake Lock API
  const wakeLockRef = useRef(null);
  const wakeLockPendingRef = useRef(null);

  const requestWakeLock = useCallback(async () => {
    if (
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator) ||
      wakeLockRef.current ||
      wakeLockPendingRef.current ||
      (typeof document !== 'undefined' && document.hidden)
    ) return;

    let pendingRequest = null;
    try {
      pendingRequest = navigator.wakeLock.request('screen');
      wakeLockPendingRef.current = pendingRequest;
      const sentinel = await pendingRequest;
      // Playback may have paused, the player may have closed, or the page may
      // have gone into the background while the browser was creating the lock.
      if (wakeLockPendingRef.current !== pendingRequest || (typeof document !== 'undefined' && document.hidden)) {
        await sentinel.release();
        return;
      }

      wakeLockRef.current = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLockRef.current === sentinel) wakeLockRef.current = null;
      }, { once: true });
    } catch (err) {
      console.debug('[WakeLock] Request failed:', err?.message);
    } finally {
      if (wakeLockPendingRef.current === pendingRequest) {
        wakeLockPendingRef.current = null;
      }
    }
  }, []);

  const releaseWakeLock = useCallback(async () => {
    // Invalidate an unresolved request. If it later succeeds, requestWakeLock
    // sees the mismatch above and releases the late sentinel immediately.
    wakeLockPendingRef.current = null;
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) {
      try {
        await sentinel.release();
      } catch {}
    }
  }, []);

  // Keep screen awake while actively playing; release when paused, ended, error, or unmounted
  useEffect(() => {
    if (isPlaying && !playbackError) {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }
    return () => {
      releaseWakeLock();
    };
  }, [isPlaying, playbackError, requestWakeLock, releaseWakeLock]);

  // Release wake lock when the page moves to the background
  useEffect(() => {
    const handleVisibility = () => {
      if (document.hidden) {
        releaseWakeLock();
      } else if (isPlaying && !playbackError) {
        requestWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      releaseWakeLock();
    };
  }, [isPlaying, playbackError, requestWakeLock, releaseWakeLock]);

  const rotateVideo = useCallback((customAngle = null) => {
    setRotation(prev => {
      const next = customAngle !== null ? customAngle : (prev + 90) % 360;
      const label = next === 0 ? 'Video: Normal (0°)' : `Video: Rotated ${next}°`;
      setRotationToast(label);
      if (rotationToastTimeout.current) clearTimeout(rotationToastTimeout.current);
      rotationToastTimeout.current = setTimeout(() => setRotationToast(null), 1500);

      if (window.screen?.orientation?.lock) {
        if (next === 90 || next === 270) {
          window.screen.orientation.lock('landscape').catch(() => {});
        } else {
          try { window.screen.orientation.unlock?.(); } catch {}
        }
      }

      return next;
    });
  }, []);

  const previousProgress = watchHistory[video.id];
  const watchHistoryRef = useRef(watchHistory);

  // Read the latest resume data without restarting the current stream whenever
  // playback progress updates the history map.
  useEffect(() => {
    watchHistoryRef.current = watchHistory;
  }, [watchHistory]);

  const effectiveViewCount = typeof viewCounts?.[video.id] === 'number'
    ? viewCounts[video.id]
    : (typeof video.viewCount === 'number' ? video.viewCount : 0);

  // Reset view session tracking whenever active video changes
  useEffect(() => {
    if (playbackVideoIdRef.current !== video.id) {
      playbackVideoIdRef.current = video.id;
      playbackSessionIdRef.current = `vs_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    }
    actualPlayedSecondsRef.current = 0;
    hasQualifiedRef.current = false;
    lastPlayTimestampRef.current = null;
  }, [video.id]);

  // Pause playback accumulation when tab or window is hidden
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        lastPlayTimestampRef.current = null;
      } else {
        const activeEl = getActiveElement();
        if (activeEl && !activeEl.paused && !activeEl.seeking) {
          lastPlayTimestampRef.current = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [getActiveElement]);

  const attachAudioBoost = useCallback((mediaEl, boostMultiplier) => {
    if (!mediaEl) return;
    const targetGain = Number.isFinite(boostMultiplier) && boostMultiplier > 0 ? boostMultiplier : 1;
    const alreadyRouted = mediaSourceNodesRef.current.has(mediaEl);
    // Never create an AudioContext just to reset a gain that was never made.
    if (targetGain <= 1 && !alreadyRouted) return;
    try {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return;
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioContextClass();
      }
      if (audioContextRef.current.state === 'suspended') {
        audioContextRef.current.resume().catch(() => {});
      }
      if (!gainNodeRef.current) {
        gainNodeRef.current = audioContextRef.current.createGain();
        gainNodeRef.current.connect(audioContextRef.current.destination);
      }
      // Returning the booster to 100% must actually undo the previous gain,
      // otherwise dialogue stays amplified (and clips) for the rest of the
      // session even though the UI shows 100%.
      gainNodeRef.current.gain.value = targetGain;

      if (!alreadyRouted) {
        const source = audioContextRef.current.createMediaElementSource(mediaEl);
        source.connect(gainNodeRef.current);
        mediaSourceNodesRef.current.set(mediaEl, source);
      }
    } catch (err) {
      console.warn('AudioContext boost setup error:', err.message);
    }
  }, []);

  // Keep the WebAudio booster in step with the delivery mode. Converted streams
  // are already amplified by the server-side volume filter, so the client gain
  // node must sit at 1.0 there; otherwise a boost applied while streaming
  // directly would stack on top of the server boost and clip the dialogue.
  useEffect(() => {
    const el = getActiveElement();
    if (!el) return;
    if (!mediaSourceNodesRef.current.has(el)) {
      if (audioBoost > 1 && !isStreamConverted) attachAudioBoost(el, audioBoost);
      return;
    }
    if (gainNodeRef.current) {
      try {
        gainNodeRef.current.gain.value = isStreamConverted ? 1 : audioBoost;
      } catch {}
    }
  }, [audioBoost, isStreamConverted, activeSlot, getActiveElement, attachAudioBoost]);

  const safePlay = useCallback((targetEl = null) => {
    const el = targetEl || videoRef.current;
    if (!el) return;

    const attempts = playAttemptByElementRef.current;
    const attemptId = (attempts.get(el) || 0) + 1;
    attempts.set(el, attemptId);
    const sourceAtAttempt = el.currentSrc || el.src || '';
    const srcAttributeAtAttempt = el.src || '';
    const isCurrentAttempt = () => {
      if (attempts.get(el) !== attemptId) return false;
      if (srcAttributeAtAttempt && el.src !== srcAttributeAtAttempt) return false;
      const currentSource = el.currentSrc || el.src || '';
      return !sourceAtAttempt || currentSource === sourceAtAttempt;
    };

    const playPromise = el.play();
    if (playPromise !== undefined) {
      playPromise
        .then(() => {
          if (!isCurrentAttempt()) return;
          setIsPlaying(true);
          clearBuffering();
          setAutoplayMutedNotice(false);
        })
        .catch(err => {
          // Replacing the stream during a seek aborts any pending play() promise.
          // That is expected and must not mute the newly loaded source.
          if (!isCurrentAttempt() || err?.name === 'AbortError') return;
          if (err?.name !== 'NotAllowedError') {
            console.warn('Playback failed:', err?.message || err);
            setIsPlaying(false);
            clearBuffering();
            return;
          }

          console.warn('Playback with audio blocked by browser policy, trying muted...', err.message);
          el.muted = true;
          setIsMuted(true);
          el.play()
            .then(() => {
              if (!isCurrentAttempt()) return;
              setIsPlaying(true);
              clearBuffering();
              setAutoplayMutedNotice(true);
            })
            .catch(e => {
              if (!isCurrentAttempt() || e?.name === 'AbortError') return;
              console.warn('Playback completely blocked:', e.message);
              setIsPlaying(false);
              clearBuffering();
            });
        });
    }
  }, [clearBuffering]);

  const dismissMutedNoticeAndUnmute = useCallback(() => {
    const activeEl = getActiveElement();
    if (activeEl) {
      activeEl.muted = false;
      const targetVol = volume > 0 ? volume : 1;
      activeEl.volume = targetVol;
      setIsMuted(false);
      setVolume(targetVol);
    }
    setAutoplayMutedNotice(false);
  }, [volume, getActiveElement]);

  const buildStreamUrlForCurrent = useCallback((
    track = activeAudioTrackRef.current,
    ss = audioSeekOffsetRef.current,
    boostVal = audioBoost,
    delayVal = audioDelayRef.current,
    transcodeVid = isVideoConversionRequired
  ) => {
    return buildStreamUrl(video, {
      track,
      ss,
      boostVal,
      delayVal,
      transcodeVid,
      playerId: playbackSessionIdRef.current,
      // Auto passes no ceiling, preserving the adaptive bitrate behavior.
      maxBitrateKbps: qualityTargetKbps,
      qualityHeight: qualityLevelForLabel(selectedQuality)?.maxHeight || 0
    });
  }, [video, audioBoost, isVideoConversionRequired, qualityTargetKbps, selectedQuality]);

  const [currentStreamUrl, setCurrentStreamUrl] = useState(() => initialSetupRef.current.plan.url);

  /**
   * Single coordinated source replacement for every deliberate switch
   * (quality tier, audio track/language, audio boost).
   *
   * Contract:
   * - Captures the video identity, the effective playback position (including
   *   the converted-stream timeline offset) and the play/pause state BEFORE
   *   touching anything, then restores all of them once the new source's
   *   metadata is ready (see handleLoadedMetadata's pending-switch branch).
   * - Bumps the switch generation and records the pending entry, so the newest
   *   user selection always wins: an earlier switch that finishes later cannot
   *   replace this source or apply its stale position/state.
   * - Rapid successive calls are safe: each call synchronously reassigns
   *   `activeEl.src`, which aborts the previous media request, and only the
   *   last pending entry survives for loadedmetadata.
   * - Avoids a source reload entirely when the setting can be applied in place
   *   (callers keep using attachAudioBoost for direct-stream boosts).
   */
  const performSourceSwitch = useCallback(({
    kind,
    track,
    boostVal,
    delayVal = 0,
    transcodeVid,
    maxBitrateKbps = null,
    qualityHeight = 0,
    converted
  }) => {
    const activeEl = getActiveElement();
    // If an earlier switch's source has not loaded yet (its pending entry is
    // still outstanding), that switch's captured position is the authoritative
    // one: the element is still playing the pre-switch source, so its raw
    // position belongs to an outdated timeline. This is what keeps rapid
    // successive selections from compounding offsets into a wrong position.
    const outstandingSwitch = sourceSwitchRef.current.pending;
    let position;
    let wasPlaying;
    if (outstandingSwitch) {
      position = outstandingSwitch.position;
      // The element reports `paused: true` as soon as its source is replaced
      // (and the new resource loads), so its live state no longer represents
      // the viewer's intent. Carry the pre-switch play/pause state forward
      // from the outstanding entry; otherwise a rapid second selection would
      // silently convert a playing viewer into a paused one.
      wasPlaying = outstandingSwitch.shouldPlay;
    } else if (pendingInitialResumeRef.current > 0) {
      // Initial direct playback has not applied its resume seek on
      // loadedmetadata yet; keep the resume target instead of overwriting it
      // with element.currentTime === 0.
      position = pendingInitialResumeRef.current;
      pendingInitialResumeRef.current = 0;
      hasAutoResumedRef.current = true;
      wasPlaying = activeEl ? !activeEl.paused : isPlaying;
    } else if (convertedLoadPendingRef.current) {
      position = Math.max(0, Number.isFinite(currentTimeRef.current) ? currentTimeRef.current : (audioSeekOffsetRef.current || 0));
      wasPlaying = activeEl ? !activeEl.paused : isPlaying;
    } else {
      const effectivePosition = getEffectivePosition();
      position = Math.max(0, Number.isFinite(effectivePosition) ? effectivePosition : (getCurrentTime() || 0));
      wasPlaying = activeEl ? !activeEl.paused : isPlaying;
    }

    // A deliberate switch is a fresh playback episode, and any in-flight
    // recovery belongs to the replaced source.
    cancelStallRecovery({ reason: kind, keepSpinner: true });
    pendingStreamRecoveryRef.current = null;
    directStreamRecoveryAttemptsRef.current = 0;
    directRecoveryBaselineRef.current = null;
    diagnosticsRef.current?.recordSeekStart();

    const wasConvertedBefore = isStreamConvertedRef.current;
    sourceSwitchRef.current.begin({ kind, position, shouldPlay: wasPlaying, converted });
    setAutoQualityHint(null);

    const plan = planQualitySwitch({
      buildUrl: ({ converted: planConverted, ss, maxBitrateKbps: planKbps, qualityHeight: planHeight }) => buildStreamUrl(video, {
        track,
        ss: planConverted ? ss : 0,
        // The server-side volume filter only exists on the converted path.
        // A direct passthrough must keep boost=1 (client WebAudio gain handles
        // it), otherwise buildStreamUrl would silently force a conversion.
        boostVal: planConverted ? boostVal : 1,
        delayVal: planConverted ? normalizeAudioDelay(delayVal) : 0,
        transcodeVid,
        playerId: playbackSessionIdRef.current,
        maxBitrateKbps: planKbps,
        qualityHeight: planHeight || 0
      }),
      position,
      playing: wasPlaying,
      converted,
      wasConverted: wasConvertedBefore,
      targetKbps: maxBitrateKbps,
      qualityHeight,
      isHls: currentStreamUrl.includes('/hls.m3u8')
    });
    const url = plan.url;

    // Converted requests carry their own start offset; the element then starts
    // at 0 and the full-video clock adds the offset back. Sync refs immediately
    // so rapid actions and DOM events see consistent coordinates.
    isStreamConvertedRef.current = Boolean(converted);
    audioSeekOffsetRef.current = plan.seekOffset;
    convertedLoadPendingRef.current = Boolean(converted);
    setAudioSeekOffset(plan.seekOffset);
    currentTimeRef.current = position;
    playbackClock.setExact(position);
    setCurrentStreamUrl(url);

    if (!activeEl) return;
    setIsLoading(true);
    activeEl.src = url;
    if (!converted) {
      // Direct passthrough keeps the full timeline, so the position is applied
      // locally once metadata arrives (handleLoadedMetadata).
      isSeekingRef.current = true;
    }
    activeEl.load();
    if (plan.shouldPlay) {
      safePlay(activeEl);
    } else {
      activeEl.pause();
      setIsPlaying(false);
    }
  }, [
    getActiveElement,
    getEffectivePosition,
    getCurrentTime,
    isPlaying,
    cancelStallRecovery,
    video,
    currentStreamUrl,
    playbackClock,
    safePlay
  ]);

  // Track stream mode in playback telemetry and mark source load start
  useEffect(() => {
    if (!currentStreamUrl) return;
    sourceLoadStartedAtRef.current = Date.now();
    lastMediaProgressAtRef.current = Date.now();
    const mode = currentStreamUrl.includes('/hls.m3u8')
      ? 'hls'
      : (currentStreamUrl.includes('/convert') || isStreamConverted ? 'converted-progressive' : 'direct');
    diagnosticsRef.current?.setStreamMode(mode);
  }, [currentStreamUrl, isStreamConverted]);

  const fetchMediaInfo = useCallback(async (targetVideo) => {
    if (!targetVideo?.id) return null;
    const localCached = mediaInfoCacheRef.current.get(targetVideo.id) || getSessionMediaInfo(targetVideo.id);
    if (localCached) {
      mediaInfoCacheRef.current.set(targetVideo.id, localCached);
      return localCached;
    }
    const pendingRequest = mediaInfoRequestsRef.current.get(targetVideo.id);
    if (pendingRequest) return pendingRequest;

    const nameParam = targetVideo.name ? `?name=${encodeURIComponent(targetVideo.name)}` : '';

    const request = (async () => {
      try {
        const response = await fetch(`${getServerUrl()}/api/drive/audio-tracks/${encodeURIComponent(targetVideo.id)}${nameParam}`, { credentials: 'same-origin' });
        if (!response.ok) throw new Error(`Media probe returned HTTP ${response.status}`);
        const data = await response.json();
        if (data?.videoCodec && data.videoCodec !== 'unknown') {
          mediaInfoCacheRef.current.set(targetVideo.id, data);
          setSessionMediaInfo(targetVideo.id, data);
        }
        return data;
      } finally {
        mediaInfoRequestsRef.current.delete(targetVideo.id);
      }
    })();
    mediaInfoRequestsRef.current.set(targetVideo.id, request);
    return request;
  }, []);

  // Seamless reset and instant playback when switching to a different video (autoplay or manual skip)
  useEffect(() => {
    if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
    if (bufferingTimerRef.current) clearTimeout(bufferingTimerRef.current);
    if (stallRecoveryTimerRef.current) clearTimeout(stallRecoveryTimerRef.current);
    pendingStreamRecoveryRef.current = null;
    directStreamRecoveryAttemptsRef.current = 0;
    directRecoveryBaselineRef.current = null;
    stallRecoveryTimerRef.current = null;
    // A new video is a new playback episode: never inherit the previous
    // video's stall budget or terminal state.
    beginRecoveryEpisode(stallRecoveryRef.current, { stalledAt: null, reason: 'video-change' });
    setAutoPlayCountdown(null);
    hasEndedTriggeredRef.current = false;
    hasRetriedTokenRef.current = false;
    setRotation(0);
    setRotationToast(null);
    playbackClock.publishBuffer(0);
    diagnosticsRef.current?.recordLoadStart(video.id);
    setPlaybackError(null);
    setCapacityRetryCountdown(null);
    capacityAutoRetryRef.current = 0;
    setAutoplayMutedNotice(false);
    // A new video invalidates every pending switch entry and any in-flight
    // switch bookkeeping from the previous video.
    sourceSwitchRef.current.invalidate();

    let setup;
    if (isFirstVideoMountRef.current) {
      isFirstVideoMountRef.current = false;
      setup = initialSetupRef.current;
    } else {
      // Per-video playback tweaks reset when switching videos in-place while the
      // session audio-language preference persists.
      audioDelayRef.current = 0;
      setAudioDelay(0);
      setForceVideoTranscode(false);
      setAudioBoost(1);
      const cachedInfo = getSessionMediaInfo(video.id) || mediaInfoCacheRef.current.get(video.id) || video.mediaInfo || null;
      if (cachedInfo?.videoCodec && cachedInfo.videoCodec !== 'unknown') {
        mediaInfoCacheRef.current.set(video.id, cachedInfo);
      }
      setup = buildInitialPlaybackPlan(
        video,
        watchHistoryRef.current,
        playbackSessionIdRef.current,
        selectedQualityRef.current,
        preferredAudioLanguageRef.current,
        cachedInfo,
        0
      );
    }

    const {
      metaDur,
      initialResumeTime,
      transcodeNeeded,
      initialTrack,
      converted: initialConverted,
      url: newStreamUrl
    } = setup.plan;
    setDuration(metaDur);

    setDetectedVideoTranscode(transcodeNeeded);
    setAudioTracks(
      setup.tracks?.length
        ? buildAudioTrackList(setup.tracks, { includeDirect: true })
        : []
    );
    setMediaInfoSnapshot(setup.effectiveMediaInfo);
    setAutoQualityHint(null);
    activeAudioTrackRef.current = initialTrack;
    isStreamConvertedRef.current = initialConverted;
    convertedLoadPendingRef.current = initialConverted;
    // A manual choice from the previous video must not suppress the session
    // language preference on this one.
    manualAudioSelectionRef.current = null;
    setSelectedAudioTrack(initialTrack);

    if (initialResumeTime > 0) {
      hasAutoResumedRef.current = Boolean(initialConverted);
      pendingInitialResumeRef.current = initialConverted ? 0 : initialResumeTime;
      currentTimeRef.current = initialResumeTime;
      playbackClock.setExact(initialResumeTime);
      const nextOffset = initialConverted ? initialResumeTime : 0;
      audioSeekOffsetRef.current = nextOffset;
      setAudioSeekOffset(nextOffset);
    } else {
      hasAutoResumedRef.current = false;
      pendingInitialResumeRef.current = 0;
      currentTimeRef.current = 0;
      playbackClock.setExact(0);
      audioSeekOffsetRef.current = 0;
      setAudioSeekOffset(0);
    }

    // Check if this video was already adopted smoothly at handoff from standby element
    if (lastHandedOffVideoIdRef.current === video.id) {
      lastHandedOffVideoIdRef.current = null;
      console.log(`[VideoPlayer] Video "${video.name}" adopted smoothly from warmed standby element.`);
      return;
    }

    // Cold start path
    setIsLoading(true);
    setCurrentStreamUrl(newStreamUrl);

    // Clean up any stale warmup in standby element
    const standbyEl = getStandbyElement();
    if (standbyEl) {
      standbyEl.pause();
      standbyEl.removeAttribute('src');
      standbyEl.load();
    }
    warmupStateRef.current = null;
    setWarmupStreamUrl('');

    const activeEl = getActiveElement();
    if (activeEl) {
      // Initial render already sets <video src={currentStreamUrl}>. Avoid
      // calling .load() again for the exact same URL, which aborts the
      // already-started media request and fires a duplicate one.
      const currentAttr = activeEl.getAttribute('src') || '';
      if (currentAttr !== newStreamUrl || activeEl.error) {
        activeEl.src = newStreamUrl;
        activeEl.currentTime = 0;
        activeEl.load();
      }
      safePlay(activeEl);
    }
  }, [video.id, video.name, safePlay, getActiveElement, getStandbyElement]);

  // Proactively pre-probe the next video's audio tracks & media info in the background
  useEffect(() => {
    if (!nextVideo?.id) return;
    fetchMediaInfo(nextVideo).catch(() => {});
  }, [nextVideo, fetchMediaInfo]);

  // Re-resolve this video's audio language whenever discovery answers for it.
  // Applies, in order: the viewer's session language (preferred), otherwise the
  // file's original track for a source that cannot be played directly, which is
  // the existing converter fallback. A result that arrives after playback has
  // started, or after the viewer made a choice of their own, never restarts a
  // stream; see planPreferenceApplication for the safety gates.
  useEffect(() => {
    const data = mediaInfoCacheRef.current.get(video.id)
      || getSessionMediaInfo(video.id)
      || mediaInfoSnapshot
      || video.mediaInfo;
    if (!data || typeof data !== 'object') return;

    const probedTracks = Array.isArray(data.audioTracks) ? data.audioTracks : [];
    if (probedTracks.length > 0) {
      setAudioTracks(buildAudioTrackList(probedTracks, { includeDirect: true }));
    }

    const preference = preferredAudioLanguageRef.current;

    // Respect an in-flight switch, an explicit choice on this video, ended
    // playback, or active recovery.
    if (sourceSwitchRef.current.pending) return;
    if (manualAudioSelectionRef.current?.videoId === video.id) return;
    if (hasEndedTriggeredRef.current || autoPlayCountdown !== null || stallRecoveryTimerRef.current || isStallRecoveryPending(stallRecoveryRef.current)) return;

    const hasReliableProbe = Boolean(data.videoCodec && data.videoCodec !== 'unknown');
    const canDirect = data.needsVideoTranscode
      ? false
      : (hasReliableProbe && typeof data.canDirectStream === 'boolean'
        ? data.canDirectStream
        : canDirectStream(video.name));

    const resolution = resolvePreferredAudioTrack(probedTracks, preference);
    if (probedTracks.length > 0 && preference && resolution.matched && resolution.track) {
      const decision = planPreferenceApplication({
        tracks: probedTracks,
        preference,
        currentTrackId: activeAudioTrackRef.current,
        manualSelection: manualAudioSelectionRef.current?.videoId === video.id ? manualAudioSelectionRef.current : null,
        videoEnded: hasEndedTriggeredRef.current,
        autoplayPending: autoPlayCountdown !== null,
        switchPending: Boolean(sourceSwitchRef.current.pending),
        recovering: Boolean(stallRecoveryTimerRef.current) || isStallRecoveryPending(stallRecoveryRef.current)
      });
      if (decision.apply) {
        console.log(`[Audio] Applying this session's preferred language: ${describeLanguageForLog(probedTracks, decision.targetTrackId)}`);
        switchAudioTrack(decision.targetTrackId, { reason: 'preference-discovered' });
        return;
      }
      if (decision.reason === 'already-active' || (decision.reason === 'direct-is-preferred' && canDirect)) return;
    }

    // Existing behavior for a source that cannot be played directly: move off
    // the byte-range passthrough onto the converter.
    if (!canDirect && activeAudioTrackRef.current === 'direct') {
      switchAudioTrack(resolution.trackId || '0', { reason: 'conversion-required' });
    }
  }, [video.id, video.name, audioDiscoveryEpoch, mediaInfoSnapshot, audioBoost, autoPlayCountdown]);

  // Discover this video's real multi-audio tracks from the backend. Runs once
  // per video and is idempotent: a cached probe is re-served through
  // `audioDiscoveryEpoch` instead of a second network request, and a failed
  // probe leaves the preference intact for the next video.
  useEffect(() => {
    let isCancelled = false;
    const fetchAudio = async () => {
      try {
        const data = await fetchMediaInfo(video);
        if (isCancelled || !data) return;
        setAudioDiscoveryEpoch((epoch) => epoch + 1);
        if (typeof data !== 'object') return;
        setMediaInfoSnapshot(data);

        if (Number.isFinite(data.duration) && data.duration > 0) {
          setDuration((prev) => {
            const rawAuth = video.videoMediaMetadata?.durationMillis
              ? parseInt(video.videoMediaMetadata.durationMillis, 10) / 1000
              : 0;
            const authDur = Number.isFinite(rawAuth) && rawAuth > 0 ? rawAuth : 0;
            return (authDur > 0) ? authDur : data.duration;
          });
        }

        if (data.needsVideoTranscode !== undefined) {
          setDetectedVideoTranscode(data.needsVideoTranscode);
        }
      } catch (err) {
        // A failed discovery must not clear the session language: the next
        // video may answer and get it applied there.
        console.warn('Could not fetch audio tracks:', err);
      }
    };
    fetchAudio();
    return () => { isCancelled = true; };
  }, [video.id, fetchMediaInfo]);

  useEffect(() => {
    const queryString = '';

    const tracks = [];
    if (video.subtitles && video.subtitles.length > 0) {
      video.subtitles.forEach((sub, idx) => {
        const fullUrl = sub.url.startsWith('http') ? sub.url : `${getServerUrl()}${sub.url}${queryString}`;
        tracks.push({
          id: sub.id || `sub-${idx}`,
          label: sub.label || `Track ${idx + 1}`,
          lang: sub.lang || 'en',
          url: fullUrl
        });
      });
    }
    setSubtitleTracks(tracks);
  }, [video]);

  const parseVttCues = (vttText) => {
    const lines = vttText.replace(/\r\n|\r/g, '\n').split('\n');
    const cues = [];
    const timeRegex = /(\d{2}:)?(\d{2}):(\d{2})\.(\d{3})\s*-->\s*(\d{2}:)?(\d{2}):(\d{2})\.(\d{3})/;

    let currentCue = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('WEBVTT') || line.startsWith('NOTE')) continue;

      const timeMatch = line.match(timeRegex);
      if (timeMatch) {
        const startSec = parseTimestamp(timeMatch[0].split('-->')[0].trim());
        const endSec = parseTimestamp(timeMatch[0].split('-->')[1].trim());
        currentCue = { start: startSec, end: endSec, text: '' };
        cues.push(currentCue);
      } else if (currentCue) {
        currentCue.text = currentCue.text ? `${currentCue.text}\n${line}` : line;
      }
    }
    return cues;
  };

  const parseTimestamp = (timeStr) => {
    const parts = timeStr.split(':');
    if (parts.length === 3) {
      const hrs = parseFloat(parts[0]);
      const mins = parseFloat(parts[1]);
      const secs = parseFloat(parts[2]);
      return hrs * 3600 + mins * 60 + secs;
    } else if (parts.length === 2) {
      const mins = parseFloat(parts[0]);
      const secs = parseFloat(parts[1]);
      return mins * 60 + secs;
    }
    return 0;
  };

  const selectSubtitleTrack = async (trackId) => {
    setActiveSubtitleTrack(trackId);
    if (trackId === 'off') {
      parsedCuesRef.current = [];
      setCurrentSubtitleText('');
      return;
    }

    const track = subtitleTracks.find(t => t.id === trackId);
    if (!track) return;

    try {
      const res = await fetch(track.url);
      const text = await res.text();
      parsedCuesRef.current = parseVttCues(text);
    } catch (e) {
      console.warn('Failed to fetch subtitle track:', e);
    }
  };

  const toggleCaptions = () => {
    if (!subtitleTracks || subtitleTracks.length === 0) {
      setShowSubMenu(prev => !prev);
      return;
    }
    if (activeSubtitleTrack !== 'off') {
      selectSubtitleTrack('off');
    } else {
      selectSubtitleTrack(subtitleTracks[0].id);
    }
  };

  const handleLocalSubtitleUpload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      let content = event.target?.result;
      if (typeof content !== 'string') return;

      if (!content.startsWith('WEBVTT')) {
        content = "WEBVTT\n\n" + content
          .replace(/\r\n|\r/g, '\n')
          .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      }

      const newCues = parseVttCues(content);
      parsedCuesRef.current = newCues;

      const customTrack = {
        id: `local-${Date.now()}`,
        label: `Local: ${file.name.substring(0, 20)}`,
        lang: 'custom',
        url: ''
      };

      setSubtitleTracks(prev => [customTrack, ...prev]);
      setActiveSubtitleTrack(customTrack.id);
      setShowSubMenu(false);
    };

    reader.readAsText(file);
  };

  // Next-video warmup coordinator
  const armWarmup = useCallback(async (targetNextVideo) => {
    if (!targetNextVideo || !targetNextVideo.id || !autoPlayNext) return;
    if (warmupAttemptedForRef.current === targetNextVideo.id) return;
    if (warmupStateRef.current && warmupStateRef.current.videoId === targetNextVideo.id) return;

    warmupAttemptedForRef.current = targetNextVideo.id;

    // Warmup competes with the active stream for decoder, memory and Wi-Fi.
    // Gate it on device capability, network conditions, stream health and the
    // server's remaining transcode capacity.
    const activeForWarmup = getActiveElement();
    const capability = readDeviceCapability();
    const warmupTier = pickCapabilityTier(capability);
    const warmupNeedsTranscode = needsVideoTranscode(targetNextVideo) || !canDirectStream(targetNextVideo);
    const warmupAllowed = shouldPrewarmNextStream({
      tier: warmupTier,
      convertedStream: warmupNeedsTranscode,
      availableTranscodes: transcodeCapacityRef.current,
      activeReadyState: activeForWarmup?.readyState ?? 4,
      activePaused: activeForWarmup ? activeForWarmup.paused : true,
      recovering: Boolean(stallRecoveryTimerRef.current) || Boolean(pendingStreamRecoveryRef.current) || isStallRecoveryPending(stallRecoveryRef.current),
      isTv
    });
    if (!warmupAllowed) {
      console.log('[Warmup] Device/network/capacity gate skipped next-video warmup:', targetNextVideo.name, {
        tier: warmupTier
      });
      return;
    }

    if (warmupStateRef.current) {
      const previousStandby = getStandbyElement();
      if (previousStandby) {
        previousStandby.pause();
        previousStandby.removeAttribute('src');
        previousStandby.load();
      }
      warmupStateRef.current = null;
      setWarmupStreamUrl('');
    }

    warmupStateRef.current = {
      videoId: targetNextVideo.id,
      videoName: targetNextVideo.name,
      pending: true,
      ready: false,
      error: false
    };

    const mediaInfo = await fetchMediaInfo(targetNextVideo).catch(() => null);
    if (warmupStateRef.current?.videoId !== targetNextVideo.id || !autoPlayNext) return;

    // Build the exact initial plan for the next video using the session
    // language preference (and fresh audioDelay=0 for the next video).
    const effectiveNextVideo = mediaInfo ? { ...targetNextVideo, mediaInfo } : targetNextVideo;
    const {
      plan: warmupPlan
    } = buildInitialPlaybackPlan(
      effectiveNextVideo,
      watchHistoryRef.current,
      playbackSessionIdRef.current,
      selectedQualityRef.current,
      preferredAudioLanguageRef.current,
      mediaInfo,
      0
    );
    const initialTrack = warmupPlan.initialTrack;
    const initialResumeTime = warmupPlan.initialResumeTime;
    const isConverted = warmupPlan.converted;

    // Re-build with isWarmup so converted warmup does not preempt active playback
    // via `pid` and notifies server capacity tracking.
    const preferredResolution = resolvePreferredAudioTrack(mediaInfo?.audioTracks, preferredAudioLanguageRef.current);
    const warmupUrl = resolveInitialStreamPlan(effectiveNextVideo, watchHistoryRef.current, playbackSessionIdRef.current, {
      qualityHeight: warmupPlan.qualityHeight,
      qualityKbps: qualityLevelForLabel(selectedQualityRef.current)?.maxBitrateKbps || null,
      preferredTrackId: preferredResolution.matched ? preferredResolution.trackId : null,
      preferredIsOriginalTrack: Boolean(preferredResolution.matched && preferredResolution.isOriginalTrack),
      audioDelay: 0,
      isWarmup: isConverted
    }).url;

    // Concurrency coordination: check server capacity before launching background transcode
    if (isConverted) {
      try {
        const capRes = await fetch(`${getServerUrl()}/api/transcode-capacity`);
        if (capRes.ok) {
          const capData = await capRes.json();
          if (!capData.canWarmup) {
            console.log('[Warmup] Converted transcode capacity reserved for active playback; skipping warmup for:', targetNextVideo.name);
            warmupStateRef.current = null;
            return;
          }
        }
      } catch {}
    }
    if (warmupStateRef.current?.videoId !== targetNextVideo.id || !autoPlayNext) return;

    const nextUrl = warmupUrl;

    const now = performance.now();
    warmupStateRef.current = {
      videoId: targetNextVideo.id,
      videoName: targetNextVideo.name,
      url: nextUrl,
      startTime: now,
      metadataTime: null,
      canPlayTime: null,
      ready: false,
      readyState: 0,
      isDirect: !isConverted,
      resumeTime: initialResumeTime,
      track: initialTrack
    };

    setWarmupStreamUrl(nextUrl);
    const standbyEl = getStandbyElement();
    if (standbyEl) {
      standbyEl.src = nextUrl;
      standbyEl.preload = 'auto';
      standbyEl.muted = true;
      standbyEl.load();
    }
    console.log(`[Warmup] Started next-video preload for "${targetNextVideo.name}" (${isConverted ? 'converted remux' : 'direct range'})`);
  }, [autoPlayNext, getStandbyElement, fetchMediaInfo, getActiveElement, playbackSessionIdRef]);

  useEffect(() => {
    if (autoPlayNext) return;
    if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
    autoPlayCountdownRef.current = null;
    setAutoPlayCountdown(null);

    const standbyEl = getStandbyElement();
    if (standbyEl) {
      standbyEl.pause();
      standbyEl.removeAttribute('src');
      standbyEl.load();
    }
    warmupStateRef.current = null;
    setWarmupStreamUrl('');
  }, [autoPlayNext, getStandbyElement]);

  // Handoff to next video reusing preloaded video element
  const executeHandoff = useCallback((targetVideo) => {
    if (!targetVideo || !targetVideo.id) return;
    if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
    setAutoPlayCountdown(null);
    sourceSwitchRef.current.invalidate();
    // The outgoing video's stall watchdog must not touch the incoming one.
    cancelStallRecovery({ reason: 'handoff', keepSpinner: true });
    pendingStreamRecoveryRef.current = null;
    directStreamRecoveryAttemptsRef.current = 0;
    directRecoveryBaselineRef.current = null;

    const handoffStartTime = performance.now();

    const standbyEl = getStandbyElement();
    const activeEl = getActiveElement();
    const warmup = warmupStateRef.current;
    const isWarmed = Boolean(warmup && warmup.videoId === targetVideo.id && warmup.ready && !warmup.error && standbyEl && standbyEl.readyState >= 3);

    if (isWarmed) {
      const switchDelay = Math.round(performance.now() - handoffStartTime);
      const upstreamStartup = Math.round((warmup.canPlayTime || warmup.metadataTime || performance.now()) - warmup.startTime);
      console.log(`[Handoff] Instant handoff via preloaded video element for "${targetVideo.name}" (switch delay: ${switchDelay}ms, upstream startup: ${upstreamStartup}ms)`);

      // 1. Cleanly stop old active video (kills upstream connection / old FFmpeg process)
      if (activeEl) {
        activeEl.pause();
        activeEl.removeAttribute('src');
        activeEl.load();
      }

      // 2. Promote standby element to active
      setActiveSlot(prev => prev === 'A' ? 'B' : 'A');
      standbyEl.muted = isMuted;
      standbyEl.volume = isMuted ? 0 : volume;
      if (Number.isFinite(playbackSpeed) && playbackSpeed > 0) {
        try { standbyEl.playbackRate = playbackSpeed; } catch {}
      }

      // Keep React's controlled active src in sync with the loaded standby
      // source before changing slots. Otherwise React can replace the warmed
      // URL with the previous video's currentStreamUrl during promotion.
      setCurrentStreamUrl(warmup.url);

      // Mark lastHandedOffVideoIdRef to bypass duplicate src reload
      lastHandedOffVideoIdRef.current = targetVideo.id;

      // 4. Update active video in DriveContext
      setActiveVideo(targetVideo);

      // 5. Play immediately
      safePlay(standbyEl);
      clearBuffering();

      if (audioBoost > 1) {
        attachAudioBoost(standbyEl, audioBoost);
      }

      // 6. Reset warmup
      warmupStateRef.current = null;
      setWarmupStreamUrl('');
    } else {
      const switchDelay = Math.round(performance.now() - handoffStartTime);
      console.log(`[Handoff] Cold start handoff for "${targetVideo.name}" (switch delay: ${switchDelay}ms)`);

      if (standbyEl) {
        standbyEl.pause();
        standbyEl.removeAttribute('src');
        standbyEl.load();
      }
      warmupStateRef.current = null;
      setWarmupStreamUrl('');

      // Normal cold load through setActiveVideo -> useEffect([video.id])
      setActiveVideo(targetVideo);
    }
  }, [getStandbyElement, getActiveElement, isMuted, volume, safePlay, clearBuffering, audioBoost, attachAudioBoost, setActiveVideo, cancelStallRecovery]);

  const handlePlayNext = useCallback(() => {
    if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
    setAutoPlayCountdown(null);
    if (!nextVideo) return;
    executeHandoff(nextVideo);
  }, [nextVideo, executeHandoff]);

  const cancelAutoPlay = useCallback(() => {
    if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
    setAutoPlayCountdown(null);

    // Immediately clean up any active warmup to abort transcode / stream connection
    const standbyEl = getStandbyElement();
    if (standbyEl) {
      standbyEl.pause();
      standbyEl.removeAttribute('src');
      standbyEl.load();
    }
    if (warmupStateRef.current) {
      console.log(`[Warmup] Autoplay cancelled; aborted warmup for "${warmupStateRef.current.videoName}"`);
      warmupStateRef.current = null;
    }
    setWarmupStreamUrl('');
  }, [getStandbyElement]);

  const triggerVideoEnded = useCallback(() => {
    if (hasEndedTriggeredRef.current) return;
    hasEndedTriggeredRef.current = true;
    setIsPlaying(false);

    if (duration > 0) {
      updateWatchHistory(video.id, duration, duration, true);
    }

    if (autoPlayNext && nextVideo) {
      // Arm warmup immediately at video end
      armWarmup(nextVideo);

      setAutoPlayCountdown(3);
      let count = 3;
      if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
      autoPlayCountdownRef.current = setInterval(() => {
        count -= 1;
        if (count <= 0) {
          clearInterval(autoPlayCountdownRef.current);
          setAutoPlayCountdown(null);
          executeHandoff(nextVideo);
        } else {
          setAutoPlayCountdown(count);
        }
      }, 1000);
    }
  }, [duration, video.id, updateWatchHistory, autoPlayNext, nextVideo, armWarmup, executeHandoff]);

  // Shared seek implementation. `internal` recovery seeks deliberately keep
  // the current stall episode and its attempt count alive; user seeks start a
  // brand new episode so a deliberate action is never bounded by old retries.
  const applySeek = useCallback((targetTime, { internal = false } = {}) => {
    const maxDur = duration || 10000;
    const safeTime = Number.isFinite(targetTime) ? targetTime : 0;
    const clampedTime = Math.max(0, Math.min(maxDur, safeTime));

    if (internal) {
      // An internal recovery replaces the media request, it is not a timeline
      // seek. Leaving isSeekingRef set here made handleWaiting treat the
      // recovery as a user seek and suppress further stall handling.
      isSeekingRef.current = false;
    } else {
      pendingInitialResumeRef.current = 0;
      hasAutoResumedRef.current = true;
      // Converted streams reload the source and restart at 0; there is no
      // timeline seek to wait for, so the flag must not stay stuck on.
      isSeekingRef.current = !isStreamConvertedRef.current;
      diagnosticsRef.current?.recordSeekStart();
      pendingStreamRecoveryRef.current = null;
      // A user-initiated seek is a clear new playback action.
      cancelStallRecovery({ reason: 'user-seek', keepSpinner: true });
      directStreamRecoveryAttemptsRef.current = 0;
      directRecoveryBaselineRef.current = null;
    }

    currentTimeRef.current = clampedTime;
    // Seek feedback is shown immediately, bypassing the display throttle.
    playbackClock.setExact(clampedTime);

    const activeEl = getActiveElement();
    if (activeEl) {
      const attempts = playAttemptByElementRef.current;
      attempts.set(activeEl, (attempts.get(activeEl) || 0) + 1);
    }

    if (!isStreamConvertedRef.current) {
      if (activeEl) {
        let inBuffer = false;
        try {
          for (let i = 0; i < activeEl.buffered.length; i++) {
            if (activeEl.buffered.start(i) <= clampedTime && clampedTime <= activeEl.buffered.end(i)) {
              inBuffer = true;
              break;
            }
          }
        } catch {}
        if (!inBuffer) {
          setIsLoading(true);
        }
        activeEl.currentTime = clampedTime;
      }
    } else {
      setIsLoading(true);
      const roundedTime = Math.max(0, Math.round(clampedTime * 100) / 100);
      audioSeekOffsetRef.current = roundedTime;
      convertedLoadPendingRef.current = true;
      setAudioSeekOffset(roundedTime);
      const newUrl = buildStreamUrlForCurrent(activeAudioTrackRef.current, roundedTime, audioBoost, audioDelayRef.current);
      setCurrentStreamUrl(newUrl);
      // This seek replaces the source itself: any pending switch entry now
      // belongs to an older load and must not be applied to this one.
      sourceSwitchRef.current.invalidate();
      if (activeEl) {
        // A truly fresh media request: the previous response may be dead or
        // hung, so re-open the stream instead of nudging the playhead.
        activeEl.src = newUrl;
        activeEl.currentTime = 0;
        activeEl.load();
        safePlay(activeEl);
      }
    }
  }, [duration, audioBoost, buildStreamUrlForCurrent, safePlay, getActiveElement, playbackClock, cancelStallRecovery]);

  const performSeek = useCallback((targetTime) => {
    applySeek(targetTime, { internal: false });
  }, [applySeek]);

  /**
   * Switch the delivered audio track.
   *
   * - A numeric track picked by the viewer IS a language choice: it is
   *   remembered for the rest of this app/website session and applied to every
   *   later video that carries an equivalent track.
   * - A switch the app makes on its own (`reason: 'conversion-required'`,
   *   `'preference-discovered'`, `'direct-recovery'`) is not a new choice and
   *   must not overwrite (or create) the preference.
   * - `manualAudioSelectionRef` marks the selection as deliberate so a late
   *   track discovery cannot generate a duplicate restart for the same video.
   * - The coordinated source switch keeps the position, play/pause state, the
   *   converter boost and the audio delay, and lets only the newest selection
   *   win.
   */
  const switchAudioTrack = (trackId, { reason = 'user-selection' } = {}) => {
    const targetId = String(trackId);
    if (reason === 'user-selection' && targetId === String(activeAudioTrackRef.current)) {
      if (targetId === 'direct') {
        clearAudioLanguagePreference();
        preferredAudioLanguageRef.current = null;
        setPreferredAudioLanguage(null);
        invalidateMismatchedWarmup();
      } else {
        const rawMatch = (effectiveMediaInfo?.audioTracks || []).find((trk, idx) => resolveTrackId(trk, idx) === targetId);
        const uiMatch = audioTracks.find((trk) => trk.id === targetId && trk.id !== 'direct');
        const chosen = rawMatch || uiMatch;
        if (chosen) rememberAudioLanguage(chosen, targetId, uiMatch?.label || chosen.label);
      }
      return;
    }

    pendingStreamRecoveryRef.current = null;
    activeAudioTrackRef.current = targetId;
    manualAudioSelectionRef.current = { videoId: video.id, trackId: targetId, reason };
    setSelectedAudioTrack(targetId);

    if (reason === 'user-selection') {
      if (targetId === 'direct') {
        clearAudioLanguagePreference();
        preferredAudioLanguageRef.current = null;
        setPreferredAudioLanguage(null);
        invalidateMismatchedWarmup();
      } else {
        const rawMatch = (effectiveMediaInfo?.audioTracks || []).find((trk, idx) => resolveTrackId(trk, idx) === targetId);
        const uiMatch = audioTracks.find((trk) => trk.id === targetId && trk.id !== 'direct');
        const chosen = rawMatch || uiMatch;
        if (chosen) rememberAudioLanguage(chosen, targetId, uiMatch?.label || chosen.label);
      }
    }

    // The original stream is exactly the source quality. A manual tier
    // cannot describe it, so choosing the direct track returns to Auto.
    const nextQuality = targetId === 'direct' && qualityTargetKbps !== null
      ? QUALITY_AUTO
      : selectedQuality;
    if (nextQuality !== selectedQuality) {
      selectedQualityRef.current = nextQuality;
      setSelectedQuality(nextQuality);
      storeQuality(nextQuality, undefined, user?.id);
    }
    const nextKbps = qualityLevelForLabel(nextQuality)?.maxBitrateKbps || null;
    const nextHeight = qualityLevelForLabel(nextQuality)?.maxHeight || 0;
    const nextTranscode = forceVideoTranscode || detectedVideoTranscode || nextKbps !== null;
    const delaySeconds = normalizeAudioDelay(audioDelayRef.current);
    const converted = targetId !== 'direct' || nextTranscode || delaySeconds !== 0;

    // One coordinated reload: preserves identity, position (including the
    // converted-timeline offset), play/pause state, boost, A/V offset,
    // subtitles, mute, volume and playback rate, and makes the newest
    // selection win.
    performSourceSwitch({
      kind: reason === 'user-selection' ? 'audio-track' : `audio-track:${reason}`,
      track: targetId,
      boostVal: audioBoost,
      delayVal: delaySeconds,
      transcodeVid: nextTranscode,
      maxBitrateKbps: nextKbps,
      qualityHeight: nextHeight,
      converted
    });
  };

  const applyAudioDelay = useCallback((nextValue) => {
    const normalized = normalizeAudioDelay(nextValue);
    if (normalized === audioDelayRef.current) return;
    audioDelayRef.current = normalized;
    setAudioDelay(normalized);

    const track = activeAudioTrackRef.current;
    const nextTranscode = forceVideoTranscode || detectedVideoTranscode || qualityTargetKbps !== null;
    const converted = track !== 'direct' || nextTranscode || normalized !== 0;

    performSourceSwitch({
      kind: 'audio-delay',
      track,
      boostVal: audioBoost,
      delayVal: normalized,
      transcodeVid: nextTranscode,
      maxBitrateKbps: qualityTargetKbps,
      qualityHeight: qualityLevelForLabel(selectedQualityRef.current)?.maxHeight || 0,
      converted
    });
  }, [audioBoost, detectedVideoTranscode, forceVideoTranscode, performSourceSwitch, qualityTargetKbps]);

  const handleRetryPlayback = useCallback(() => {
    setPlaybackError(null);
    setCapacityRetryCountdown(null);
    setIsLoading(true);
    pendingStreamRecoveryRef.current = null;
    // The user explicitly asked for a fresh attempt: start a new episode.
    cancelStallRecovery({ reason: 'user-retry', keepSpinner: true });
    directStreamRecoveryAttemptsRef.current = 0;
    directRecoveryBaselineRef.current = null;
    hasRetriedTokenRef.current = false;
    // The retry replaces the source itself; a pending switch entry from an
    // older load must not be applied to the retry source.
    sourceSwitchRef.current.invalidate();
    const currentTrack = activeAudioTrackRef.current;
    const delaySeconds = normalizeAudioDelay(audioDelayRef.current);
    const initialTrack = currentTrack === 'direct' && (isVideoTranscodeActive || delaySeconds !== 0)
      ? '0'
      : currentTrack;
    const needsConversion = initialTrack !== 'direct' || isVideoConversionRequired || delaySeconds !== 0;
    const resumePos = Math.max(0, getCurrentTime() || 0);
    activeAudioTrackRef.current = initialTrack;
    isStreamConvertedRef.current = needsConversion;
    convertedLoadPendingRef.current = needsConversion;
    audioSeekOffsetRef.current = needsConversion ? resumePos : 0;
    setSelectedAudioTrack(initialTrack);
    setAudioSeekOffset(needsConversion ? resumePos : 0);
    if (!needsConversion && resumePos > 0) {
      pendingStreamRecoveryRef.current = { videoId: video.id, position: resumePos };
    }
    const url = buildStreamUrlForCurrent(
      initialTrack,
      needsConversion ? resumePos : 0,
      audioBoost,
      delaySeconds,
      isVideoConversionRequired
    );
    setCurrentStreamUrl(url);
    const activeEl = getActiveElement();
    if (activeEl) {
      activeEl.src = url;
      activeEl.load();
      safePlay(activeEl);
    }
  }, [buildStreamUrlForCurrent, getCurrentTime, audioBoost, isVideoConversionRequired, isVideoTranscodeActive, safePlay, getActiveElement, cancelStallRecovery, video.id]);

  // A capacity rejection is transient. Retry once automatically after the
  // server's Retry-After delay, then leave the manual Retry button available.
  useEffect(() => {
    if (!playbackError?.retryAfter) {
      setCapacityRetryCountdown(null);
      return;
    }
    if (capacityAutoRetryRef.current >= 1) {
      setCapacityRetryCountdown(null);
      return;
    }

    let remaining = playbackError.retryAfter;
    setCapacityRetryCountdown(remaining);
    const timer = setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        clearInterval(timer);
        setCapacityRetryCountdown(null);
        capacityAutoRetryRef.current += 1;
        handleRetryPlayback();
      } else {
        setCapacityRetryCountdown(remaining);
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [playbackError, handleRetryPlayback]);

  const handleForceTranscodeRetry = useCallback(() => {
    setPlaybackError(null);
    setCapacityRetryCountdown(null);
    setIsLoading(true);
    pendingStreamRecoveryRef.current = null;
    cancelStallRecovery({ reason: 'force-transcode', keepSpinner: true });
    sourceSwitchRef.current.invalidate();
    setForceVideoTranscode(true);
    const currentTrack = activeAudioTrackRef.current;
    const fallbackTrack = currentTrack === 'direct' ? '0' : currentTrack;
    const resumePos = Math.max(0, getCurrentTime() || 0);
    activeAudioTrackRef.current = fallbackTrack;
    isStreamConvertedRef.current = true;
    convertedLoadPendingRef.current = true;
    audioSeekOffsetRef.current = resumePos;
    setSelectedAudioTrack(fallbackTrack);
    setAudioSeekOffset(resumePos);
    const url = buildStreamUrlForCurrent(fallbackTrack, resumePos, audioBoost, audioDelayRef.current, true);
    setCurrentStreamUrl(url);
    const activeEl = getActiveElement();
    if (activeEl) {
      activeEl.src = url;
      activeEl.load();
      safePlay(activeEl);
    }
  }, [buildStreamUrlForCurrent, getCurrentTime, audioBoost, safePlay, getActiveElement, cancelStallRecovery]);

  const handleVideoError = async (e) => {
    console.warn('Video element reported error event:', e);
    pendingStreamRecoveryRef.current = null;
    // A failed quality reload must not hijack the next source's metadata. The
    // generation bump also invalidates it for any recovery source loaded here.
    sourceSwitchRef.current.invalidate();
    setShowQualityMenu(false);
    const activeEl = getActiveElement();
    if (activeEl?.error) {
      diagnosticsRef.current?.recordError({
        code: activeEl.error.code,
        message: activeEl.error.message
      });
    }
    // The recovery source itself failed; its watchdog is still armed and will
    // retry or terminate on the next sweep.
    settleRecoveryAttempt(stallRecoveryRef.current);
    // Retire the stall episode: this error path owns recovery from here, and a
    // late watchdog must not overwrite a more specific playback error.
    cancelStallRecovery({ reason: 'stream-error' });

    // Snapshot the current video id so stale async results from a previous
    // stream cannot mutate the state of a newly selected video.
    const errorVideoId = video.id;
    const isStale = () => video.id !== errorVideoId;

    // Helper: bounded HEAD probe with a short timeout and AbortController so a
    // slow or hung server cannot block stream retry, codec fallback, or error display.
    const PROBE_TIMEOUT_MS = 4000;
    const boundedHeadProbe = async (url) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
      try {
        return await fetch(url, {
          method: 'HEAD',
          credentials: 'same-origin',
          signal: controller.signal
        });
      } finally {
        clearTimeout(timer);
      }
    };

    // A denied browser media request cannot be repaired by switching codecs or
    // retrying FFmpeg. Probe with same-origin credentials and stop the spinner.
    try {
      const authProbe = await boundedHeadProbe(currentStreamUrl);
      if (isStale()) return; // video changed while probe was in-flight

      const probeErrorCode = authProbe.headers.get('X-ErrorrTube-Error-Code') || '';
      const probeErrorMessage = authProbe.headers.get('X-ErrorrTube-Error-Message') || '';
      const probeAuthError = authProbe.headers.get('X-ErrorrTube-Auth-Error') || '';
      const probeRetryAfter = Math.max(1, parseInt(authProbe.headers.get('Retry-After') || '0', 10) || 0);

      if (authProbe.status === 503 && (probeErrorCode === 'TRANSCODER_BUSY' || probeErrorCode === 'WARMUP_SKIPPED')) {
        setIsLoading(false);
        setIsPlaying(false);
        setPlaybackError({
          title: 'Transcoder busy',
          message: probeErrorMessage || `The host is converting another video. Retry in ${probeRetryAfter || 5} seconds.`,
          code: probeErrorCode,
          status: 503,
          canRetry: true,
          retryAfter: probeRetryAfter || 5
        });
        return;
      }

      if (authProbe.status >= 500 && probeErrorCode) {
        setIsLoading(false);
        setIsPlaying(false);
        setPlaybackError({
          title: 'Video conversion failed',
          message: probeErrorMessage || 'The host could not start the video conversion. Check the host console for the FFmpeg diagnostic.',
          code: probeErrorCode,
          status: authProbe.status,
          canRetry: true
        });
        return;
      }

      if (authProbe.status === 401) {
        const problem = await authProbe.json().catch(() => ({}));
        if (isStale()) return;
        const pairingRequired = problem.code === 'DEVICE_PAIRING_REQUIRED';
        const driveAuthRequired = (probeAuthError && probeAuthError !== 'DEVICE_PAIRING_REQUIRED') ||
          ['UNAUTHORIZED', 'DRIVE_SESSION_REQUIRED', 'LIBRARY_SOURCE_UNAVAILABLE'].includes(problem.code);
        setIsLoading(false);
        setIsPlaying(false);
        if (driveAuthRequired) {
          setPlaybackError({
            title: 'Drive reconnect required',
            message: probeErrorCode === 'UNAUTHORIZED' && probeErrorMessage
              ? probeErrorMessage
              : 'The shared Google Drive credential is unavailable or expired. The library owner must reconnect Drive, then retry playback.',
            code: probeErrorCode || 'DRIVE_AUTH_REQUIRED',
            status: 401,
            canRetry: true
          });
          return;
        }
        const isProductionHost = typeof window !== 'undefined' && (
          window.location.hostname === 'errorrtube.in' || window.location.hostname.endsWith('.errorrtube.in')
        );
        if (isMultiUser || isProductionHost) {
          setPlaybackError({
            title: 'Sign-in required',
            message: 'Your errorrTube session has expired or you are not signed in. Please sign in with your Google account to stream this video.',
            code: 'SESSION_REQUIRED',
            status: 401,
            canRetry: false
          });
          return;
        }
        setPlaybackError({
          title: pairingRequired ? 'Pair this browser to continue' : 'Google Drive sign-in required',
          message: pairingRequired
            ? 'This remote browser is not paired or its device session was revoked. On the host PC, open Stream on Mobile and scan a fresh one-time QR code.'
            : 'The host PC is not signed in to Google Drive. Sign in on the host PC, then retry playback.',
          code: pairingRequired ? 'DEVICE_PAIRING_REQUIRED' : 'DRIVE_SESSION_REQUIRED',
          status: 401,
          canRetry: false
        });
        return;
      }
      if (authProbe.status === 403) {
        setIsLoading(false);
        setIsPlaying(false);
        const driveDenied = probeErrorCode === 'DRIVE_PERMISSION_DENIED' || probeErrorCode === 'FORBIDDEN';
        setPlaybackError({
          title: driveDenied ? 'Google Drive denied access' : 'Access forbidden',
          message: probeErrorMessage || 'The server or Google Drive denied this request. Check the access policy and Drive sharing permissions.',
          code: probeErrorCode || 'HTTP_403',
          status: 403,
          canRetry: true
        });
        return;
      }
      if (authProbe.status === 429) {
        setIsLoading(false);
        setIsPlaying(false);
        setPlaybackError({
          title: 'Google Drive limit reached',
          message: probeErrorMessage || 'Google Drive is rate-limiting downloads. Wait a moment, then retry.',
          code: probeErrorCode || 'RATE_LIMIT_EXCEEDED',
          status: 429,
          canRetry: true,
          retryAfter: probeRetryAfter || 10
        });
        return;
      }
    } catch (probeErr) {
      // Probe timed out or was aborted — continue with codec/network recovery
      // so the user is not stuck waiting for a hung server.
      if (probeErr?.name !== 'AbortError') {
        console.warn('[Playback] HEAD probe failed, continuing recovery:', probeErr?.message);
      }
    }

    if (isStale()) return;

    // If stream URL contained a token that may have expired, retry immediately without token using clean API key
    if (!hasRetriedTokenRef.current && currentStreamUrl.includes('token=')) {
      hasRetriedTokenRef.current = true;
      console.log('Stream error with token - retrying seamlessly without token using API key...');
      if (clearExpiredToken) clearExpiredToken();
      const cleanUrl = currentStreamUrl.replace(/[?&]token=[^&]+/, '').replace(/\?&/, '?');
      setCurrentStreamUrl(cleanUrl);
      if (activeEl) {
        activeEl.src = cleanUrl;
        activeEl.load();
        safePlay(activeEl);
      }
      return;
    }

    if (!isStreamConverted && activeEl?.error?.code === 2 && directStreamRecoveryAttemptsRef.current < 1) {
      console.warn('[Playback] Direct stream network error; reopening the byte-range request.');
      directStreamRecoveryAttemptsRef.current += 1;
      directRecoveryBaselineRef.current = Math.max(0, getCurrentTime());
      pendingStreamRecoveryRef.current = { videoId: video.id, position: Math.max(0, getCurrentTime()) };
      const retryUrl = new URL(currentStreamUrl, window.location.href);
      streamRetryNonceRef.current += 1;
      retryUrl.searchParams.set('_streamRetry', String(streamRetryNonceRef.current));
      const freshUrl = retryUrl.toString();
      setIsLoading(true);
      setCurrentStreamUrl(freshUrl);
      if (activeEl) {
        activeEl.pause();
        activeEl.src = freshUrl;
        activeEl.load();
        safePlay(activeEl);
      }
      return;
    }

    if (activeAudioTrackRef.current === 'direct' && !isStreamConvertedRef.current) {
      console.log('Direct stream error encountered, auto-recovering with universal audio converter...');
      switchAudioTrack('0', { reason: 'direct-recovery' });
      return;
    }

    if (!forceVideoTranscode) {
      console.log('Video decode issue detected, enabling hardware video transcoder fallback...');
      setForceVideoTranscode(true);
      const curr = Math.max(0, getCurrentTime() || 0);
      const currentTrack = activeAudioTrackRef.current === 'direct' ? '0' : activeAudioTrackRef.current;
      activeAudioTrackRef.current = currentTrack;
      isStreamConvertedRef.current = true;
      convertedLoadPendingRef.current = true;
      audioSeekOffsetRef.current = curr;
      setSelectedAudioTrack(currentTrack);
      setAudioSeekOffset(curr);
      const newUrl = buildStreamUrlForCurrent(currentTrack, curr, audioBoost, audioDelayRef.current, true);
      setCurrentStreamUrl(newUrl);
      if (activeEl) {
        activeEl.src = newUrl;
        activeEl.load();
        safePlay(activeEl);
      }
      return;
    }

    // Terminal error: Stop infinite spinner and extract diagnostic status
    setIsLoading(false);
    setIsPlaying(false);

    let httpStatus = 0;
    let errMessage = 'Unable to stream this video. Please check your connection or try transcoding.';
    let errTitle = 'Playback Error';
    let errCode = '';
    let errRetryAfter = 0;

    try {
      const probeRes = await boundedHeadProbe(currentStreamUrl);
      if (isStale()) return;
      httpStatus = probeRes.status;
      const probeErrorCode = probeRes.headers.get('X-ErrorrTube-Error-Code') || '';
      const probeErrorMessage = probeRes.headers.get('X-ErrorrTube-Error-Message') || '';
      const probeAuthError = probeRes.headers.get('X-ErrorrTube-Auth-Error') || '';
      const probeRetryAfter = Math.max(1, parseInt(probeRes.headers.get('Retry-After') || '0', 10) || 0);
      errCode = probeErrorCode;
      errRetryAfter = probeRetryAfter;

      if (probeErrorCode === 'TRANSCODER_BUSY') {
        errTitle = 'Transcoder busy';
        errMessage = probeErrorMessage || `The host is converting another video. Retry in ${probeRetryAfter || 5} seconds.`;
      } else if ((probeAuthError && probeAuthError !== 'DEVICE_PAIRING_REQUIRED') ||
          ['UNAUTHORIZED', 'DRIVE_SESSION_REQUIRED', 'LIBRARY_SOURCE_UNAVAILABLE'].includes(probeErrorCode)) {
        errTitle = 'Drive reconnect required';
        errMessage = probeErrorCode === 'UNAUTHORIZED' && probeErrorMessage
          ? probeErrorMessage
          : 'The shared Google Drive credential is unavailable or expired. The library owner must reconnect Drive, then retry playback.';
      } else if (probeErrorCode === 'TRANSCODE_FAILED' || probeErrorCode === 'HLS_DURATION_UNAVAILABLE') {
        errTitle = 'Video conversion failed';
        errMessage = probeErrorMessage || 'The host could not convert this video. Check the host console for the FFmpeg diagnostic.';
      } else if (httpStatus === 401) {
        errTitle = 'Authentication Required';
        errMessage = probeErrorMessage || 'Host PC is not logged into Google Drive or mobile device pairing has expired. Please pair your phone or log in on PC.';
      } else if (httpStatus === 403) {
        errTitle = probeErrorCode === 'DRIVE_PERMISSION_DENIED' ? 'Google Drive denied access' : 'Access Forbidden (403)';
        errMessage = probeErrorMessage || 'Google Drive refused access to this file. Check sharing permissions or Google Cloud API quota.';
      } else if (httpStatus === 404) {
        errTitle = 'Video Not Found (404)';
        errMessage = probeErrorMessage || 'The requested video file was not found on Google Drive or upstream server.';
      } else if (httpStatus === 429) {
        errTitle = 'Rate Limit Exceeded (429)';
        errMessage = probeErrorMessage || 'Google Drive streaming rate limit reached. Please wait a minute and retry.';
      } else if (httpStatus === 502 || httpStatus === 503) {
        errTitle = probeErrorCode === 'INTERNAL_PROXY_DENIED' ? 'Server stream proxy denied' : 'Server Busy (503)';
        errMessage = probeErrorMessage || 'Transcoder capacity reached or upstream stream failed. Try direct stream or retry shortly.';
      } else if (httpStatus >= 500) {
        errTitle = 'Server Error (500)';
        errMessage = probeErrorMessage || 'Host PC server encountered an error while processing the stream.';
      }
    } catch {
      errMessage = 'Cannot connect to errorrTube host server. Verify Wi-Fi or Tailscale connection.';
    }

    if (isStale()) return;

    const mediaErr = activeEl?.error;
    let mediaErrCode = '';
    if (mediaErr) {
      switch (mediaErr.code) {
        case 1: mediaErrCode = 'MEDIA_ERR_ABORTED'; break;
        case 2: mediaErrCode = 'MEDIA_ERR_NETWORK'; break;
        case 3: mediaErrCode = 'MEDIA_ERR_DECODE'; break;
        case 4: mediaErrCode = 'MEDIA_ERR_SRC_NOT_SUPPORTED'; break;
        default: mediaErrCode = `MEDIA_ERR_${mediaErr.code}`;
      }
    }

    setPlaybackError({
      title: errTitle,
      message: errMessage,
      code: errCode || mediaErrCode || (httpStatus ? `HTTP_${httpStatus}` : 'ERR_NETWORK'),
      status: httpStatus,
      canRetry: true,
      retryAfter: errRetryAfter || undefined
    });
  };

  const applyAudioBoost = (boostMultiplier) => {
    setAudioBoost(boostMultiplier);
    const activeEl = getActiveElement();
    if (!activeEl) return;

    if (isStreamConvertedRef.current) {
      // Converted streams are amplified server-side (volume filter), so a new
      // boost value needs a new converted request. Route it through the
      // coordinated switch so position, play/pause state and generation
      // ordering are preserved and a stale reload can never win.
      performSourceSwitch({
        kind: 'audio-boost',
        track: activeAudioTrackRef.current,
        boostVal: boostMultiplier,
        // The boost reload is a converted request anyway: keep the A/V offset
        // instead of silently returning audio to 0s.
        delayVal: audioDelayRef.current,
        transcodeVid: isVideoConversionRequired,
        maxBitrateKbps: qualityTargetKbps,
        qualityHeight: qualityLevelForLabel(selectedQuality)?.maxHeight || 0,
        converted: true
      });
    } else {
      // Direct passthrough: boost is applied in place via WebAudio. No source
      // reload, no playback interruption.
      attachAudioBoost(activeEl, boostMultiplier);
    }
  };

  const resetControlsTimeout = useCallback(() => {
    setShowControls(true);
    // Any interaction that wakes the UI also gives the pointer back.
    setPointerVisibility(true);
    if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
    hideControlsTimeout.current = setTimeout(() => {
      const activeEl = getActiveElement();
      if (activeEl && !activeEl.paused && !showSubMenu && !showSpeedMenu && !qualityMenuOpenRef.current) {
        setShowControls(false);
        setShowSpeedMenu(false);
        setShowQualityMenu(false);
        // Idle fade keeps its original fullscreen-only pointer behaviour, and is
        // not a click-hide, so moving the mouse reveals the pointer again.
        if (isFullscreen) setPointerVisibility(false);
      }
    }, 3200);
  }, [showSubMenu, showSpeedMenu, getActiveElement, isFullscreen, setPointerVisibility]);

  const markStandbyReady = (el) => {
    const warmup = warmupStateRef.current;
    if (!warmup || el.readyState < 3) return;
    if (warmup.isDirect && warmup.resumeTime > 0 && Math.abs(el.currentTime - warmup.resumeTime) >= 1.25) return;

    if (!warmup.ready) {
      warmup.canPlayTime = performance.now();
      const elapsed = Math.round(warmup.canPlayTime - warmup.startTime);
      console.log(`[Warmup] Standby media ready in ${elapsed}ms (readyState: ${el.readyState}) for "${warmup.videoName}"`);
    }
    warmup.ready = true;
    warmup.readyState = el.readyState;
  };

  const handleStandbyLoadedMetadata = (e) => {
    const el = e.currentTarget;
    if (warmupStateRef.current) {
      warmupStateRef.current.metadataTime = performance.now();
      warmupStateRef.current.readyState = el.readyState;
      const elapsed = Math.round(warmupStateRef.current.metadataTime - warmupStateRef.current.startTime);
      console.log(`[Warmup] Standby metadata loaded in ${elapsed}ms for "${warmupStateRef.current.videoName}"`);

      if (warmupStateRef.current.isDirect && warmupStateRef.current.resumeTime > 0) {
        try { el.currentTime = warmupStateRef.current.resumeTime; } catch {}
      }
    }
  };

  const handleStandbyCanPlay = (e) => {
    const el = e.currentTarget;
    if (warmupStateRef.current) {
      markStandbyReady(el);
    }
  };

  const handleStandbySeeked = (e) => markStandbyReady(e.currentTarget);

  const handleStandbyError = () => {
    if (warmupStateRef.current) {
      console.warn(`[Warmup] Standby preload error for "${warmupStateRef.current.videoName}". Fallback to cold start at handoff.`);
      warmupStateRef.current.ready = false;
      warmupStateRef.current.error = true;
    }
  };

  // Component unmount cleanup - kills any lingering streams or FFmpeg processes
  useEffect(() => {
    return () => {
      if (videoRefA.current) {
        videoRefA.current.pause();
        videoRefA.current.removeAttribute('src');
        videoRefA.current.load();
      }
      if (videoRefB.current) {
        videoRefB.current.pause();
        videoRefB.current.removeAttribute('src');
        videoRefB.current.load();
      }
      if (autoPlayCountdownRef.current) clearInterval(autoPlayCountdownRef.current);
      if (bufferingTimerRef.current) clearTimeout(bufferingTimerRef.current);
      if (stallRecoveryTimerRef.current) clearTimeout(stallRecoveryTimerRef.current);
      bufferingTimerRef.current = null;
      stallRecoveryTimerRef.current = null;
      // Invalidate any timer that was already queued for this player instance.
      beginRecoveryEpisode(stallRecoveryRef.current, { stalledAt: null, reason: 'unmount' });
      pendingStreamRecoveryRef.current = null;
      warmupStateRef.current = null;
      // Tell the TV provider to restore library focus (the card that opened
      // this player) once the overlay is gone.
      try {
        window.dispatchEvent(new CustomEvent('errorrtube:player-closed'));
      } catch {}
    };
  }, []);

  const handleLoadedMetadata = (e) => {
    const activeEl = e?.currentTarget || getActiveElement();
    if (!activeEl) return;
    lastMediaProgressAtRef.current = Date.now();
    convertedLoadPendingRef.current = false;

    const rawMetaDur = video.videoMediaMetadata?.durationMillis
      ? parseInt(video.videoMediaMetadata.durationMillis, 10) / 1000
      : null;
    const metaDur = (Number.isFinite(rawMetaDur) && rawMetaDur > 0) ? rawMetaDur : null;

    const rawVideoDur = activeEl.duration;
    const isConvertedStream = isStreamConvertedRef.current;
    if (isConvertedStream) {
      // A converted source reload is not a pending timeline seek.
      isSeekingRef.current = false;
    }
    // HLS playlists start at the requested seek offset, so their media duration
    // is only the remaining part of the video. Add the offset back when Drive
    // metadata did not provide the full duration.
    const activeSrc = activeEl.currentSrc || activeEl.src || currentStreamUrl;
    const isHlsStream = activeSrc.includes('/hls.m3u8');
    const offsetForDur = audioSeekOffsetRef.current;
    const fullRawVideoDur = (isHlsStream && Number.isFinite(rawVideoDur))
      ? rawVideoDur + offsetForDur
      : rawVideoDur;
    const isValidMediaDur = Number.isFinite(fullRawVideoDur) && fullRawVideoDur > 0 &&
      (!isConvertedStream || isHlsStream || fullRawVideoDur > 10);

    const totalDur = metaDur || (duration > 0 ? duration : (isValidMediaDur ? fullRawVideoDur : 0));
    if (totalDur > 0) {
      setDuration(totalDur);
    }
    if (activeEl.videoWidth && activeEl.videoHeight) {
      diagnosticsRef.current?.recordDimensions(activeEl.videoWidth, activeEl.videoHeight);
      const hint = autoTierLabel(activeEl.videoHeight);
      setAutoQualityHint((prev) => (prev === hint ? prev : hint));
    }
    clearBufferingUnlessRecovering();

    // If playback already reached the end (e.g. autoplay countdown is up),
    // never let a late metadata event resume the outgoing video.
    if (hasEndedTriggeredRef.current) {
      sourceSwitchRef.current.invalidate();
      activeEl.pause();
      setIsPlaying(false);
      return;
    }

    // Explicitly unmute to guarantee audio plays
    activeEl.muted = isMuted;
    activeEl.volume = isMuted ? 0 : volume;

    // playbackRate lives on the element, so a new source or the standby slot
    // silently resets it to 1x. Re-apply the user's chosen speed.
    if (Number.isFinite(playbackSpeed) && playbackSpeed > 0 && activeEl.playbackRate !== playbackSpeed) {
      try { activeEl.playbackRate = playbackSpeed; } catch {}
    }

    const pendingRecovery = pendingStreamRecoveryRef.current;
    if (pendingRecovery?.videoId === video.id && !isStreamConvertedRef.current) {
      pendingStreamRecoveryRef.current = null;
      pendingInitialResumeRef.current = 0;
      hasAutoResumedRef.current = true;
      const recoveryPosition = Math.min(
        Math.max(0, pendingRecovery.position),
        Number.isFinite(rawVideoDur) && rawVideoDur > 0 ? Math.max(0, rawVideoDur - 0.2) : pendingRecovery.position
      );
      activeEl.currentTime = recoveryPosition;
      safePlay(activeEl);
      return;
    }

    const pendingSwitch = sourceSwitchRef.current.consume();
    if (pendingSwitch) {
      // This load is the deliberate switch itself (the coordinator returned it
      // only because its generation is still the newest): never fall through
      // to a watch-history resume, reuse the position the user was watching
      // and restore the exact pre-switch play/pause state.
      hasAutoResumedRef.current = true;
      pendingInitialResumeRef.current = 0;
      let resumeAt = pendingSwitch.position;
      if (!pendingSwitch.converted) {
        const maxSeekable = Number.isFinite(rawVideoDur) && rawVideoDur > 0 ? rawVideoDur - 0.2 : pendingSwitch.position;
        resumeAt = Math.max(0, Math.min(pendingSwitch.position, maxSeekable));
      } else if (totalDur > 0.2) {
        resumeAt = Math.max(0, Math.min(pendingSwitch.position, totalDur - 0.2));
      } else {
        resumeAt = Math.max(0, pendingSwitch.position);
      }
      currentTimeRef.current = resumeAt;
      playbackClock.setExact(resumeAt);
      // Converted sources start at 0 with their offset in audioSeekOffset; a
      // direct source keeps the full timeline and needs a local seek.
      if (!pendingSwitch.converted) {
        isSeekingRef.current = false;
        try { activeEl.currentTime = resumeAt; } catch {}
      }
      if (pendingSwitch.shouldPlay) {
        safePlay(activeEl);
      } else {
        activeEl.pause();
        setIsPlaying(false);
      }
      return;
    }

    if (pendingInitialResumeRef.current > 0 && !isStreamConvertedRef.current) {
      const targetResume = pendingInitialResumeRef.current;
      pendingInitialResumeRef.current = 0;
      hasAutoResumedRef.current = true;
      const maxSeekable = Number.isFinite(rawVideoDur) && rawVideoDur > 0 ? rawVideoDur - 0.2 : targetResume;
      activeEl.currentTime = Math.max(0, Math.min(targetResume, maxSeekable));
      safePlay(activeEl);
      return;
    }

    if (!hasAutoResumedRef.current && previousProgress && previousProgress.currentTime > 5 && totalDur > 0 && previousProgress.currentTime < totalDur - 10) {
      hasAutoResumedRef.current = true;
      if (!isStreamConvertedRef.current) {
        activeEl.currentTime = previousProgress.currentTime;
        safePlay(activeEl);
      } else {
        performSeek(previousProgress.currentTime);
      }
    } else {
      safePlay(activeEl);
    }
  };

  const updateBufferedRange = useCallback(() => {
    const activeEl = getActiveElement();
    if (!activeEl || !activeEl.buffered.length) return;
    try {
      const rawCurr = activeEl.currentTime;
      let currentBuffEnd = 0;
      for (let i = 0; i < activeEl.buffered.length; i++) {
        const start = activeEl.buffered.start(i);
        const end = activeEl.buffered.end(i);
        if (start <= rawCurr + 0.5 && rawCurr <= end + 0.5) {
          currentBuffEnd = end;
          break;
        }
      }
      if (!currentBuffEnd && activeEl.buffered.length > 0) {
        currentBuffEnd = activeEl.buffered.end(activeEl.buffered.length - 1);
      }
      playbackClock.publishBuffer(isStreamConvertedRef.current ? (audioSeekOffsetRef.current + currentBuffEnd) : currentBuffEnd);
    } catch {}
  }, [getActiveElement, playbackClock]);

  // One watchdog sweep: verify the stream really is advancing, then either
  // reconnect with a fresh media request (bounded per stall episode) or
  // surface the recoverable STREAM_STALLED error.
  const armStallWatchdogRef = useRef(null);

  const armStallWatchdog = useCallback((delayMs, {
    stalledAt = null,
    rechecks = 0,
    startedAt = Date.now(),
    graceRechecks = 0
  } = {}) => {
    if (stallRecoveryTimerRef.current) {
      clearTimeout(stallRecoveryTimerRef.current);
      stallRecoveryTimerRef.current = null;
    }

    const state = stallRecoveryRef.current;
    const armedNonce = state.nonce;
    const armedVideoId = video.id;
    const armedElement = getActiveElement();
    const baseline = Number.isFinite(stalledAt) ? stalledAt : state.stalledAt;
    if (Number.isFinite(baseline)) noteStalledPosition(state, { stalledAt: baseline });

    const timer = setTimeout(() => {
      // A timer armed for an old source, video or episode must never mutate the
      // current player.
      if (stallRecoveryTimerRef.current !== timer) return;
      stallRecoveryTimerRef.current = null;
      if (stallRecoveryRef.current !== state || state.nonce !== armedNonce) return;
      if (video.id !== armedVideoId) return;

      const currentEl = getActiveElement();
      if (!currentEl || currentEl !== armedElement) return;
      if (currentEl.paused) {
        // A deliberate pause ends the uninterrupted stall.
        cancelStallRecovery({ reason: 'paused' });
        return;
      }

      const position = getEffectivePosition(currentEl);

      if (Number.isFinite(position) && confirmPlaybackResumed(state, position)) {
        directStreamRecoveryAttemptsRef.current = 0;
        clearBuffering();
        console.log('[Playback] Stream recovery confirmed: playback advanced past the stall point; retry budget reset.');
        if (!currentEl.paused && currentEl.readyState < 3) {
          armStallWatchdogRef.current?.(stallRecoveryDelayMs(0), {
            stalledAt: position,
            rechecks: 0,
            startedAt: Date.now(),
            graceRechecks: 0
          });
        }
        return;
      }

      const now = Date.now();
      if (shouldDeferStallSweep({
        isConverted: isStreamConverted,
        readyState: currentEl.readyState,
        sourceElapsedMs: now - sourceLoadStartedAtRef.current,
        sinceLastProgressMs: now - lastMediaProgressAtRef.current,
        stallElapsedMs: now - startedAt,
        graceRechecks
      })) {
        armStallWatchdogRef.current?.(STALL_RECOVERY_RECHECK_MS, {
          stalledAt: baseline,
          rechecks,
          startedAt,
          graceRechecks: graceRechecks + 1
        });
        return;
      }

      const decision = evaluateStallSweep(state, {
        position,
        duration,
        readyState: currentEl.readyState,
        seeking: currentEl.seeking,
        paused: false,
        rechecks
      });

      switch (decision.action) {
        case STALL_SWEEP.STALE:
          return;
        case STALL_SWEEP.PAUSED:
          cancelStallRecovery({ reason: 'paused' });
          return;
        case STALL_SWEEP.RESUMED: {
          directStreamRecoveryAttemptsRef.current = 0;
          clearBuffering();
          console.log('[Playback] Stream recovery confirmed: playback advanced past the stall point; retry budget reset.');
          // The confirmed advance may be immediately followed by a new stall;
          // if the element is already starved again, keep watching it.
          if (!currentEl.paused && currentEl.readyState < 3) {
            armStallWatchdogRef.current?.(stallRecoveryDelayMs(0), {
              stalledAt: decision.position,
              rechecks: 0,
              startedAt: Date.now(),
              graceRechecks: 0
            });
          }
          return;
        }
        case STALL_SWEEP.RECHECK:
          // Our replacement request is still resolving; re-check briefly
          // instead of spending an attempt, but never loop on a hung load.
          armStallWatchdogRef.current?.(STALL_RECOVERY_RECHECK_MS, {
            stalledAt: baseline,
            rechecks: decision.rechecks,
            startedAt,
            graceRechecks
          });
          return;
        case STALL_SWEEP.TERMINAL:
          // Always keep the human-readable playback position saved.
          updateWatchHistory(video.id, decision.position, duration);
          console.warn(`[Playback] ${isStreamConverted ? 'Converted' : 'Direct'} stream did not recover after ${decision.maxAttempts} attempts; surfacing ${STALLED_ERROR_CODE} at ${decision.position.toFixed(2)}s.`);
          setIsLoading(false);
          setPlaybackError({
            title: 'Playback Stalled',
            message: 'The video stream stopped sending data after several reconnect attempts. Your playback position is saved; click Reconnect to resume.',
            code: STALLED_ERROR_CODE,
            status: 0,
            canRetry: true
          });
          // Pause after publishing the terminal error so the pause listener does
          // not restart the episode we just finished.
          try { currentEl.pause(); } catch {}
          return;
        default:
          break;
      }

      // Retry: save progress, then reopen the media request.
      updateWatchHistory(video.id, decision.position, duration);
      console.warn(`[Playback] Stream stalled at ${decision.position.toFixed(2)}s (${isStreamConverted ? 'converted' : 'direct'}); reconnecting at ${decision.retryPosition.toFixed(2)}s (attempt ${decision.attempt}/${decision.maxAttempts}).`);
      setIsLoading(true);
      sourceLoadStartedAtRef.current = Date.now();
      lastMediaProgressAtRef.current = Date.now();

      if (!isStreamConverted) {
        // A playhead nudge can keep a hung HTTP request alive. Change the URL so
        // the browser opens a fresh byte-range request, then restore the saved
        // position as soon as the new source exposes its metadata.
        const recoveryTime = Math.max(0, decision.retryPosition);
        const retryUrl = new URL(currentStreamUrl, window.location.href);
        streamRetryNonceRef.current += 1;
        retryUrl.searchParams.set('_streamRetry', String(streamRetryNonceRef.current));
        pendingStreamRecoveryRef.current = { videoId: video.id, position: recoveryTime };
        // The recovery source must not inherit a pending switch entry from an
        // older load.
        sourceSwitchRef.current.invalidate();
        const freshUrl = retryUrl.toString();
        setCurrentStreamUrl(freshUrl);
        currentEl.src = freshUrl;
        currentEl.load();
        safePlay(currentEl);
      } else {
        // Reconnect the converted stream from the saved playback position with
        // a completely fresh media request. `internal: true` keeps the attempt
        // count, so a dead host can never loop forever.
        applySeek(Math.max(0, decision.retryPosition), { internal: true });
      }

      const nextDelay = isTv ? Math.max(5000, decision.delayMs) : decision.delayMs;
      armStallWatchdogRef.current?.(nextDelay, {
        stalledAt: decision.retryPosition,
        rechecks: 0,
        startedAt: Date.now(),
        graceRechecks: 0
      });
    }, delayMs);

    stallRecoveryTimerRef.current = timer;
  }, [applySeek, cancelStallRecovery, clearBuffering, currentStreamUrl, duration, getActiveElement, getEffectivePosition, isStreamConverted, isTv, safePlay, updateWatchHistory, video.id]);

  armStallWatchdogRef.current = armStallWatchdog;

  const handleWaiting = useCallback(() => {
    const activeEl = getActiveElement();
    if (!activeEl) {
      clearBuffering();
      return;
    }

    const recovery = stallRecoveryRef.current;
    const recoveryPending = isStallRecoveryPending(recovery);
    // An intentional pause, or a user seek, is expected buffering and must not
    // open a stall episode. Our own recovery seek is not a user seek: it keeps
    // the spinner up and lets the armed watchdog decide the outcome.
    const userSeekInProgress = isSeekingRef.current && !recoveryPending;
    if (activeEl.paused || userSeekInProgress || (activeEl.seeking && !recoveryPending)) {
      clearBuffering();
      if (activeEl.paused) cancelStallRecovery({ reason: 'paused' });
      return;
    }

    // A terminal STREAM_STALLED is already on screen; ignore late stall events
    // until the user retries or seeks.
    if (recovery.terminal) return;

    diagnosticsRef.current?.recordWaiting(activeEl);

    const switchOrLoadPending = Boolean(sourceSwitchRef.current.pending) || convertedLoadPendingRef.current;
    const rawCurr = activeEl.currentTime;
    const effectiveCurr = isStreamConvertedRef.current ? (audioSeekOffsetRef.current + rawCurr) : rawCurr;
    if (!switchOrLoadPending && activeEl.readyState >= 1 && duration > 0 && effectiveCurr >= duration - 2.5) {
      // Buffer exhausted at EOF of stream -> video reached end!
      triggerVideoEnded();
      return;
    }

    // If the video is not paused and already has playable data, ignore micro-stall
    if (activeEl.readyState >= 3) {
      clearBuffering();
      return;
    }

    // Debounce: don't flash buffering spinner on momentary micro-stalls (< 300ms)
    if (bufferingTimerRef.current) clearTimeout(bufferingTimerRef.current);
    const debounceVideoId = video.id;
    bufferingTimerRef.current = setTimeout(() => {
      if (video.id !== debounceVideoId) return;
      const curEl = getActiveElement();
      if (curEl && !curEl.paused && curEl.readyState < 3) {
        setIsLoading(true);
      }
    }, 300);

    // Short hiccups resolve before this fires; a genuine stall gets one fresh
    // media request per sweep. The sweep re-arms itself so recovery is bounded
    // even when the browser stops emitting waiting/stalled events.
    if (!stallRecoveryTimerRef.current) {
      const stalledAt = getEffectivePosition(activeEl);
      const delay = isTv ? Math.max(5000, stallRecoveryDelayMs(recovery.attempts)) : stallRecoveryDelayMs(recovery.attempts);
      armStallWatchdog(delay, { stalledAt, rechecks: 0, startedAt: Date.now(), graceRechecks: 0 });
    }
  }, [duration, triggerVideoEnded, clearBuffering, cancelStallRecovery, getActiveElement, getEffectivePosition, armStallWatchdog, video.id, isTv]);

  const handleTimeUpdate = () => {
    const activeEl = getActiveElement();
    if (!activeEl) return;
    if (sourceSwitchRef.current.pending || convertedLoadPendingRef.current) return;
    const rawCurr = activeEl.currentTime;
    const effectiveCurr = isStreamConvertedRef.current ? (audioSeekOffsetRef.current + rawCurr) : rawCurr;
    currentTimeRef.current = effectiveCurr;
    // Throttled display update: only timeline/label/subtitle subscribers render.
    playbackClock.publish(effectiveCurr);

    // Real playhead movement is the only proof that a recovery attempt worked.
    if (!activeEl.paused && !activeEl.seeking) {
      confirmResumptionIfAdvanced(activeEl);
      // The direct media-error retry is also only cleared by real progress.
      if (directStreamRecoveryAttemptsRef.current > 0 && Number.isFinite(directRecoveryBaselineRef.current)) {
        if (effectiveCurr - directRecoveryBaselineRef.current > 1) {
          directStreamRecoveryAttemptsRef.current = 0;
          directRecoveryBaselineRef.current = null;
        }
      }
    }

    // Accumulate genuine playback time (not seeking, not paused, tab active)
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (lastPlayTimestampRef.current !== null) {
      const deltaMs = now - lastPlayTimestampRef.current;
      if (deltaMs > 0 && deltaMs < 1500 && !document.hidden && !activeEl.paused && !activeEl.seeking) {
        actualPlayedSecondsRef.current += (deltaMs / 1000);
      }
    }
    lastPlayTimestampRef.current = now;

    // Check view count qualification threshold
    const effectiveDur = duration || (video.videoMediaMetadata?.durationMillis ? parseInt(video.videoMediaMetadata.durationMillis, 10) / 1000 : 0);
    if (!hasQualifiedRef.current && isViewQualified({ playedSeconds: actualPlayedSecondsRef.current, duration: effectiveDur })) {
      hasQualifiedRef.current = true;
      recordView(video.id, playbackSessionIdRef.current, effectiveDur, actualPlayedSecondsRef.current);
    }

    // If time is actively progressing and video is not paused, buffering is definitively NOT active!
    if (isLoading && !activeEl.paused && activeEl.readyState >= 2) {
      clearBufferingUnlessRecovering();
    }

    diagnosticsRef.current?.updateVideoQuality(activeEl);
    updateBufferedRange();

    // Warm the next stream near the end, including converted streams when capacity allows.
    if (nextVideo && autoPlayNext && duration > 0 && effectiveCurr >= duration - 15) {
      armWarmup(nextVideo);
    }

    if (duration > 0) {
      const isConvertedStream = isStreamConvertedRef.current;
      if (!isConvertedStream || duration > 10) {
        // Keep progress tracking off the hot playback render path:
        // Update at sensible intervals (~5s) or near the watched boundary (within 15s of end)
        const timeDiff = Math.abs(effectiveCurr - lastHistoryReportTimeRef.current);
        if (timeDiff >= 5 || effectiveCurr >= duration - 15) {
          lastHistoryReportTimeRef.current = effectiveCurr;
          updateWatchHistory(video.id, effectiveCurr, duration, false);
        }
      }
      // Precision end detection: Trigger ended within 0.7s of completion
      if (effectiveCurr >= duration - 0.7) {
        triggerVideoEnded();
      }
    }
  };

  // Watchdog timer: handles transcoded streams with Infinity duration or stalled EOF buffers
  useEffect(() => {
    if (!isPlaying || duration <= 0) return;
    const isConvertedStream = isStreamConverted;
    if (isConvertedStream && duration <= 10) return;
    const interval = setInterval(() => {
      if (sourceSwitchRef.current.pending || convertedLoadPendingRef.current) return;
      const watchdogEl = getActiveElement();
      if (!watchdogEl || watchdogEl.paused || watchdogEl.readyState < 1) return;
      const rawCurr = watchdogEl.currentTime;
      const effectiveCurr = isStreamConvertedRef.current ? (audioSeekOffsetRef.current + rawCurr) : rawCurr;
      if (effectiveCurr >= duration - 1.2) {
        triggerVideoEnded();
      }
    }, 500);
    return () => clearInterval(interval);
  }, [isPlaying, duration, isStreamConverted, triggerVideoEnded, getActiveElement]);

  const togglePlay = useCallback(() => {
    const activeEl = getActiveElement();
    if (!activeEl) return;
    const attempts = playAttemptByElementRef.current;
    attempts.set(activeEl, (attempts.get(activeEl) || 0) + 1);
    if (activeEl.paused) {
      const targetVolume = volume > 0 ? volume : 1;
      activeEl.muted = false;
      activeEl.volume = targetVolume;
      setIsMuted(false);
      setVolume(targetVolume);
      activeEl.play().catch(() => {});
      setIsPlaying(true);
    } else {
      activeEl.pause();
      setIsPlaying(false);
      clearBuffering();
      setShowControls(true);
      // A paused player must always show the pointer so the controls are usable.
      setPointerVisibility(true);
    }
  }, [volume, clearBuffering, setShowControls, setPointerVisibility, getActiveElement]);

  // Apply a Quality choice by reloading the active source at the exact
  // position, in the same play/pause state. Auto returns to the adaptive
  // stream; a tier re-encodes the same stream at that ceiling and height.
  const applyQuality = (qualityId) => {
    const option = qualityMenu.options.find((entry) => entry.id === qualityId);
    if (!option || option.disabled) return;
    setShowQualityMenu(false);
    const isAuto = qualityId === QUALITY_AUTO || !option.maxBitrateKbps;
    const nextQuality = isAuto ? QUALITY_AUTO : option.id;
    if (nextQuality === selectedQualityRef.current) return;
    const { maxBitrateKbps: requestedKbps, maxHeight: requestedHeight } = option;

    // Keep the user's audio choice: a direct track stays 'direct' (the
    // original audio), while the video side is re-encoded for the tier.
    const track = activeAudioTrackRef.current;
    // A tier always needs a video encode. Auto only transcodes for an
    // incompatible codec, so a tier chosen earlier must not keep it alive.
    const nextVideoTranscode = isAuto ? isVideoTranscodeActive : true;
    const delaySeconds = normalizeAudioDelay(audioDelayRef.current);
    const converted = track !== 'direct' || nextVideoTranscode || delaySeconds !== 0;

    selectedQualityRef.current = nextQuality;
    setSelectedQuality(nextQuality);
    storeQuality(nextQuality, undefined, user?.id);
    activeAudioTrackRef.current = track;
    setSelectedAudioTrack(track);

    // One coordinated reload: preserves identity, position (including the
    // converted-timeline offset), play/pause state, audio track, language,
    // boost, A/V offset, subtitles, mute/volume and playback rate, and lets
    // only the newest selection win.
    performSourceSwitch({
      kind: 'quality-change',
      track,
      boostVal: audioBoost,
      delayVal: delaySeconds,
      transcodeVid: nextVideoTranscode,
      maxBitrateKbps: requestedKbps,
      qualityHeight: requestedHeight || 0,
      converted
    });
  };

  const seekRelative = useCallback((deltaSeconds, side) => {
    // Read the media element itself: currentTimeRef advances at timeupdate
    // cadence, so using it here can make a "10 second" skip land a fraction of
    // a second off. getEffectivePosition also keeps converted streams in the
    // full-video timeline (audioSeekOffset + element.currentTime).
    const effectivePosition = getEffectivePosition();
    const basePosition = effectivePosition === null ? getCurrentTime() : effectivePosition;
    performSeek(basePosition + deltaSeconds);
    resetControlsTimeout();

    if (side) {
      setRippleSide(side);
      setTimeout(() => setRippleSide(null), 500);
    }
  }, [getCurrentTime, getEffectivePosition, performSeek, resetControlsTimeout]);

  const handleVolumeChange = (e) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    const activeEl = getActiveElement();
    if (activeEl) {
      activeEl.volume = val;
      activeEl.muted = val === 0;
      setIsMuted(val === 0);
    }
  };

  const toggleMute = useCallback(() => {
    const activeEl = getActiveElement();
    if (!activeEl) return;
    const newMuted = !isMuted;
    activeEl.muted = newMuted;
    setIsMuted(newMuted);
    if (newMuted) {
      setVolume(0);
    } else {
      setVolume(1);
      activeEl.volume = 1;
    }
  }, [isMuted, getActiveElement]);

  const changeSpeed = (speed) => {
    // Apply to both slots so a warm handoff keeps the chosen speed.
    for (const el of [videoRefA.current, videoRefB.current]) {
      if (el) {
        try { el.playbackRate = speed; } catch {}
      }
    }
    setPlaybackSpeed(speed);
    setShowSpeedMenu(false);
  };

  const enterFullscreen = useCallback(async () => {
    if (!containerRef.current) return;
    try {
      if (containerRef.current.requestFullscreen) {
        await containerRef.current.requestFullscreen();
      } else if (containerRef.current.webkitRequestFullscreen) {
        await containerRef.current.webkitRequestFullscreen();
      } else if (getActiveElement()?.webkitEnterFullscreen) {
        getActiveElement().webkitEnterFullscreen();
      }
      setIsFullscreen(true);
      setShowControls(false);
      setPointerVisibility(false);
    } catch (err) {
      console.warn('Fullscreen failed:', err);
    }
  }, [setPointerVisibility, setShowControls, getActiveElement]);

  const exitFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        if (document.exitFullscreen) {
          await document.exitFullscreen();
        } else if (document.webkitExitFullscreen) {
          await document.webkitExitFullscreen();
        }
      }
      setIsFullscreen(false);
      setShowControls(true);
      setPointerVisibility(true);
    } catch (err) {
      console.warn('Exit fullscreen failed:', err);
    }
  }, [setPointerVisibility, setShowControls]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement || document.webkitFullscreenElement || isFullscreen) {
      exitFullscreen();
    } else {
      enterFullscreen();
    }
  }, [isFullscreen, enterFullscreen, exitFullscreen]);

  const isFullscreenRef = useRef(isFullscreen);
  isFullscreenRef.current = isFullscreen;
  const isMinimizedRef = useRef(isPlayerMinimized);
  isMinimizedRef.current = isPlayerMinimized;
  const centerPlayRef = useRef(null);
  const subMenuRef = useRef(null);
  const speedMenuRef = useRef(null);
  const errorCardRef = useRef(null);
  const countdownCardRef = useRef(null);

  /** Leaves focus on a real player control after fullscreen/menu teardown. */
  const restorePlayerFocus = useCallback(() => {
    const run = () => {
      if (!containerRef.current) return;
      const target = centerPlayRef.current
        || containerRef.current.querySelector('[data-tv-player-primary]')
        || containerRef.current.querySelector('[data-tv-player-fullscreen]')
        || containerRef.current.querySelector('button');
      if (target && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }
    };
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => window.requestAnimationFrame(run));
    } else {
      setTimeout(run, 32);
    }
  }, []);

  // Tap position is stored in client coordinates so the distance between two
  // taps does not depend on which layer (video or overlay) received them.
  const lastTapRef = useRef({ time: 0, x: 0, y: 0 });
  const touchStartRef = useRef({ x: 0, y: 0, time: 0, multiTouch: false });
  // A single tap toggles controls only after the double-tap window closes, so
  // the first tap of a double-tap cannot swap the receiving layer under the
  // second tap. Only one pending toggle can exist at a time.
  const pendingScreenToggleRef = useRef(null);
  const lastScreenClickTimeRef = useRef(0);
  const lastTouchTimeRef = useRef(0);
  const lastMousePosRef = useRef({ x: 0, y: 0 });

  const cancelPendingScreenToggle = useCallback(() => {
    if (pendingScreenToggleRef.current !== null) {
      clearTimeout(pendingScreenToggleRef.current);
      pendingScreenToggleRef.current = null;
    }
  }, []);

  useEffect(() => () => cancelPendingScreenToggle(), [cancelPendingScreenToggle]);

  // One click on the screen shows the controls and the mouse pointer; the next
  // click hides both. This behaves identically in theater and fullscreen.
  const handleScreenToggle = useCallback(() => {
    if (isPlayerMinimized) return;
    lastScreenClickTimeRef.current = Date.now();
    const next = !showControlsRef.current;
    setShowControls(next);
    if (next) {
      resetControlsTimeout();
      setPointerVisibility(true);
    } else {
      if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
      setShowSpeedMenu(false);
      setShowSubMenu(false);
      setPointerVisibility(false, true);
    }
  }, [isPlayerMinimized, resetControlsTimeout, setShowControls, setPointerVisibility]);

  const handleScreenClick = (e) => {
    // The click also bubbles from the <video> element to its wrapper, so this
    // handler must consume the event. Without it every screen click toggled the
    // UI twice and appeared to do nothing at all.
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    if (autoplayMutedNotice) {
      dismissMutedNoticeAndUnmute();
      return;
    }
    if (isPlayerMinimized) return;
    if (Date.now() - lastTouchTimeRef.current < 600) return;
    if (e && e.target && (e.target.closest('button') || e.target.closest('input') || e.target.closest('.interactive-control'))) {
      resetControlsTimeout();
      return;
    }
    if (showQualityMenu) {
      // First screen tap closes the menu instead of hiding the controls.
      setShowQualityMenu(false);
      resetControlsTimeout();
      return;
    }

    handleScreenToggle();
  };

  const handleMouseMove = (e) => {
    if (isPlayerMinimized) return;
    // Pointer hidden by an explicit screen click stays hidden until the next
    // click; moving the mouse must not silently undo it.
    if (!isCursorVisibleRef.current && cursorClickHiddenRef.current) {
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      return;
    }
    if (!isCursorVisibleRef.current) setPointerVisibility(true);
    if (Date.now() - lastScreenClickTimeRef.current < 800) return;
    if (lastMousePosRef.current) {
      const dx = Math.abs(e.clientX - lastMousePosRef.current.x);
      const dy = Math.abs(e.clientY - lastMousePosRef.current.y);
      if (dx < 6 && dy < 6) return;
    }
    lastMousePosRef.current = { x: e.clientX, y: e.clientY };
    resetControlsTimeout();
  };

  const handleTouchStart = (e) => {
    const touch = e.touches && e.touches[0];
    if (!touch) return;
    // A new touch is a double-tap candidate. Do not let the previous tap's
    // deferred toggle fire underneath it and change which layer (video while
    // hidden, overlay while visible) receives the rest of this gesture.
    cancelPendingScreenToggle();
    touchStartRef.current = {
      x: touch.clientX,
      y: touch.clientY,
      time: Date.now(),
      multiTouch: Boolean(e.touches && e.touches.length > 1)
    };
  };

  const handleTouchCancel = () => {
    // A cancelled touch (system gesture, pointer capture loss) is not a tap
    // and must not pair with the next tap or leave a queued controls toggle.
    cancelPendingScreenToggle();
    lastTapRef.current = { time: 0, x: 0, y: 0 };
    touchStartRef.current = { x: 0, y: 0, time: 0, multiTouch: false };
  };

  const handleTouchEnd = (e) => {
    const now = Date.now();
    lastTouchTimeRef.current = now;
    const touch = e.changedTouches && e.changedTouches[0];
    if (!touch) return;

    // The active <video> (z-10) and this controls overlay (z-20) are sibling
    // layers, not nested: exactly one of them receives a touch depending on
    // whether the overlay is pointer-interactive. Bounds therefore come from
    // the stable player container, not from e.currentTarget, so a seek side
    // cannot change just because the controls were visible for one of the taps.
    const containerRect = containerRef.current && typeof containerRef.current.getBoundingClientRect === 'function'
      ? containerRef.current.getBoundingClientRect()
      : null;
    const targetRect = e.currentTarget && typeof e.currentTarget.getBoundingClientRect === 'function'
      ? e.currentTarget.getBoundingClientRect()
      : null;
    const bounds = containerRect && containerRect.width > 0 ? containerRect : targetRect;

    const gesture = classifyTouchGesture({
      start: touchStartRef.current,
      end: { x: touch.clientX, y: touch.clientY },
      now,
      lastTap: lastTapRef.current,
      isAndroidNativeApp,
      isFullscreen,
      fullscreenElement: Boolean(document.fullscreenElement),
      bounds,
      multiTouch: Boolean((e.touches && e.touches.length > 0) || touchStartRef.current.multiTouch),
      interactive: isInteractiveTouchTarget(e.target)
    });

    switch (gesture.type) {
      case 'fullscreen':
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        enterFullscreen();
        break;
      case 'exit-fullscreen':
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        exitFullscreen();
        break;
      case 'minimize':
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        setIsPlayerMinimized(true);
        break;
      case 'double-tap':
        // Consume the pair so one recognized double-tap performs exactly one
        // seek, and a third quick tap starts a fresh sequence.
        cancelPendingScreenToggle();
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        seekRelative(gesture.side === 'left' ? -10 : 10, gesture.side);
        break;
      case 'tap':
        // Defer the single-tap toggle for one double-tap window. The first tap
        // of a real double-tap must not show/hide controls (or swap the layer
        // that receives the second tap). A single tap still toggles once.
        cancelPendingScreenToggle();
        lastTapRef.current = { time: now, x: touch.clientX, y: touch.clientY };
        pendingScreenToggleRef.current = setTimeout(() => {
          pendingScreenToggleRef.current = null;
          if (isMinimizedRef.current) return;
          handleScreenToggle();
        }, DOUBLE_TAP_WINDOW_MS);
        break;
      default:
        // Swipes, multi-touch and taps on controls end the tap sequence
        // without toggling or pairing with a later tap.
        cancelPendingScreenToggle();
        lastTapRef.current = { time: 0, x: 0, y: 0 };
        break;
    }
  };

  // Intercept Browser & Android Back Button so pressing back exits the video directly back to the gallery
  useEffect(() => {
    window.history.pushState({ modal: 'videoPlayer', videoId: video.id }, '', '#player');

    const handlePopState = () => {
      if (isTv) {
        if (document.fullscreenElement || isFullscreen) {
          exitFullscreen();
        }
        onClose();
        return;
      }
      if (document.fullscreenElement || isFullscreen) {
        exitFullscreen();
        return;
      }
      onClose();
    };

    window.addEventListener('popstate', handlePopState);

    return () => {
      window.removeEventListener('popstate', handlePopState);
      if (window.location.hash === '#player') {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
    };
  }, [onClose, isFullscreen, exitFullscreen, isTv, video.id]);

  // On TV browsers, always open directly into fullscreen mode. The Android APK
  // is detected as a TV host too, but it must stay windowed until the user
  // explicitly presses the fullscreen control.
  useEffect(() => {
    if (isTv && !isAndroidNativeApp) {
      setIsFullscreen(true);
      setIsPlayerMinimized(false);
      // In a WebView, calling HTML5 requestFullscreen() triggers
      // WebChromeClient.onShowCustomView, which detaches the view into an external
      // frame and causes layout jumps and system bar toggles. Native app hosts are
      // already immersive, so they keep in-app fullscreen.
      if (containerRef.current && !document.fullscreenElement && !document.webkitFullscreenElement) {
        try {
          if (containerRef.current.requestFullscreen) {
            containerRef.current.requestFullscreen().catch(() => {});
          } else if (containerRef.current.webkitRequestFullscreen) {
            containerRef.current.webkitRequestFullscreen().catch(() => {});
          }
        } catch {}
      }
    }
  }, [isTv, isAndroidNativeApp, setIsPlayerMinimized]);

  useEffect(() => {
    window.history.replaceState({ modal: 'videoPlayer', videoId: video.id }, '', '#player');
  }, [video.id]);

  const handleClose = useCallback(() => {
    const closingEl = getActiveElement();
    if (closingEl && duration > 0) {
      const isConvertedStream = isStreamConvertedRef.current;
      if (!isConvertedStream || duration > 10) {
        const effectiveCurr = (sourceSwitchRef.current.pending || convertedLoadPendingRef.current || pendingInitialResumeRef.current > 0)
          ? currentTimeRef.current
          : (isConvertedStream ? (audioSeekOffsetRef.current + closingEl.currentTime) : closingEl.currentTime);
        if (effectiveCurr > 0) {
          updateWatchHistory(video.id, effectiveCurr, duration, true);
        }
      }
    }
    if (document.fullscreenElement || isFullscreen) {
      exitFullscreen();
    }
    if (window.location.hash === '#player') {
      window.history.back();
    } else {
      onClose();
    }
  }, [onClose, isFullscreen, exitFullscreen, duration, updateWatchHistory, video.id, getActiveElement]);

  /**
   * Player remote contract: Back closes menus first, then exits fullscreen,
   * then closes the player; on TV, Back closes menus first, then directly returns
   * to the library. Media keys always act on the active slot.
   */
  const handleRemoteBack = useCallback(() => {
    if (showSpeedMenu) {
      setShowSpeedMenu(false);
      return;
    }
    if (showSubMenu) {
      setShowSubMenu(false);
      return;
    }
    if (showQualityMenu) {
      setShowQualityMenu(false);
      return;
    }
    if (isTv) {
      handleClose();
      return;
    }
    if (isFullscreenRef.current || document.fullscreenElement || document.webkitFullscreenElement) {
      exitFullscreen();
      return;
    }
    handleClose();
  }, [showSpeedMenu, showSubMenu, showQualityMenu, isTv, exitFullscreen, handleClose]);

  const revealPlayerControls = useCallback(() => {
    setShowControls(true);
    resetControlsTimeout();
    setPointerVisibility(true);
    // Timers rather than rAF: the WebView can throttle animation frames while
    // backgrounded, and the first D-pad press must still take focus reliably.
    setTimeout(() => {
      const target = centerPlayRef.current || containerRef.current?.querySelector('[data-tv-player-primary]');
      if (target && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }
    }, 16);
  }, [resetControlsTimeout, setShowControls, setPointerVisibility]);

  const handleRemoteMedia = useCallback((action) => {
    const el = getActiveElement();
    if (!el) return;
    switch (action) {
      case 'playPause':
        togglePlay();
        break;
      case 'play':
        if (el.paused) togglePlay();
        break;
      case 'pause':
        if (!el.paused) togglePlay();
        break;
      case 'seekForward':
        seekRelative(10, 'right');
        break;
      case 'seekBack':
        seekRelative(-10, 'left');
        break;
      case 'next':
        if (nextVideo) handlePlayNext();
        break;
      case 'previous':
        seekRelative(-10, 'left');
        break;
      default:
        break;
    }
  }, [getActiveElement, togglePlay, seekRelative, nextVideo, handlePlayNext]);

  const tvPlayerController = useMemo(() => ({
    // A minimized mini-player must not capture D-pad navigation: it keeps the
    // media keys and library focus stays where the user left it.
    isOpen: () => !isMinimizedRef.current,
    isMounted: () => true,
    controlsVisible: () => showControlsRef.current,
    revealControls: revealPlayerControls,
    back: handleRemoteBack,
    media: handleRemoteMedia
  }), [revealPlayerControls, handleRemoteBack, handleRemoteMedia]);
  useTvPlayerController(tvPlayerController);

  // Opening the full-screen player moves remote focus onto a real control so
  // the first D-pad press navigates the player instead of the (now inert)
  // library behind it.
  useEffect(() => {
    if (!isTv || isPlayerMinimized) return undefined;
    const timer = setTimeout(() => {
      const target = centerPlayRef.current || containerRef.current?.querySelector('[data-tv-player-primary]');
      if (target && typeof target.focus === 'function') {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [isTv, isPlayerMinimized, video.id]);

  // Trap D-pad focus inside player menus/dialogs; Back closes them first.
  useTvTrap(subMenuRef, isTv && showSubMenu, () => setShowSubMenu(false), { kind: 'player' });
  useTvTrap(speedMenuRef, isTv && showSpeedMenu, () => setShowSpeedMenu(false), { kind: 'player' });
  useTvTrap(errorCardRef, isTv && Boolean(playbackError), () => handleClose(), { kind: 'player' });
  useTvTrap(countdownCardRef, isTv && autoPlayCountdown !== null, () => cancelAutoPlay(), { kind: 'player' });
  useTvTrap(qualityMenuRef, isTv && showQualityMenu, () => setShowQualityMenu(false), { kind: 'player' });

  // Server transcode capacity feeds the warmup gate so a second conversion is
  // never started while the active stream holds the only slot.
  useEffect(() => {
    let cancelled = false;
    fetch(`${getServerUrl()}/api/health`, { credentials: 'same-origin' })
      .then((response) => response.json())
      .then((data) => {
        if (cancelled) return;
        const available = data?.transcode?.available;
        // `canWarmup` is false while a foreground transcode is running; treat
        // that as zero capacity so the standby slot does not compete with the
        // stream the user is watching for the host's upload bandwidth.
        const canWarmup = data?.transcode?.canWarmup;
        transcodeCapacityRef.current = canWarmup === false
          ? 0
          : (Number.isFinite(available) ? available : null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [video.id]);

  // Keyboard shortcuts are for hardware keyboards and desktop. On a TV the
  // D-pad, Center, Back and media keys are owned by the remote contract in
  // TvProvider, so this handler must never swallow an arrow key there.
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (!e.target || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.target.isContentEditable) return;
      if (e.defaultPrevented) return;

      const navigationKey = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' ', 'Enter', 'Escape'].includes(e.key);
      if (isTv && navigationKey) return;

      switch (e.key) {
        case ' ':
        case 'k':
          e.preventDefault();
          togglePlay();
          break;
        case 'n':
        case 'N':
          if (nextVideo) {
            e.preventDefault();
            handlePlayNext();
          }
          break;
        case 'a':
        case 'A':
          if (e.shiftKey) {
            e.preventDefault();
            toggleAutoPlayNext();
          }
          break;
        case 'ArrowLeft':
        case 'j':
          e.preventDefault();
          seekRelative(-10, 'left');
          break;
        case 'ArrowRight':
        case 'l':
          e.preventDefault();
          seekRelative(10, 'right');
          break;
        case 'ArrowUp': {
          e.preventDefault();
          const el = getActiveElement();
          if (el) {
            const newVol = Math.min(1, el.volume + 0.1);
            el.volume = newVol;
            setVolume(newVol);
          }
          break;
        }
        case 'ArrowDown': {
          e.preventDefault();
          const el = getActiveElement();
          if (el) {
            const newVol = Math.max(0, el.volume - 0.1);
            el.volume = newVol;
            setVolume(newVol);
          }
          break;
        }
        case 'c':
        case 'C':
          e.preventDefault();
          if (subtitleTracks && subtitleTracks.length > 0) {
            toggleCaptions();
          } else {
            setShowSubMenu(prev => !prev);
          }
          break;
        case 'f':
          e.preventDefault();
          toggleFullscreen();
          break;
        case 'r':
        case 'R':
          e.preventDefault();
          rotateVideo();
          break;
        case 'm':
          e.preventDefault();
          toggleMute();
          break;
        case 'i':
        case 'I':
          e.preventDefault();
          setIsPlayerMinimized(prev => !prev);
          break;
        case 'Escape':
          if (showQualityMenu) {
            setShowQualityMenu(false);
          } else if (showSpeedMenu) {
            setShowSpeedMenu(false);
          } else if (showSubMenu) {
            setShowSubMenu(false);
          } else if (isFullscreen) {
            exitFullscreen();
          } else {
            handleClose();
          }
          break;
        default:
          break;
      }
      resetControlsTimeout();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isTv, volume, isFullscreen, showSubMenu, showSpeedMenu, showQualityMenu, nextVideo, autoPlayNext, toggleAutoPlayNext, setIsPlayerMinimized, handlePlayNext, handleClose, resetControlsTimeout, toggleFullscreen, exitFullscreen, togglePlay, seekRelative, rotateVideo, toggleMute, subtitleTracks, activeSubtitleTrack, toggleCaptions, getActiveElement]);

  useEffect(() => {
    const onFsChange = () => {
      const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      setIsFullscreen(isFs);
      if (isFs) {
        setShowControls(false);
        setPointerVisibility(false);
      } else {
        setShowControls(true);
        setPointerVisibility(true);
        if (window.screen?.orientation?.unlock) {
          try {
            window.screen.orientation.unlock();
          } catch {}
        }
        // Returning from fullscreen must leave a usable, focused control rather
        // than dropping focus onto the document body.
        restorePlayerFocus();
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, [setPointerVisibility, setShowControls, restorePlayerFocus]);

  const subtitleSizeClasses = {
    small: 'text-xs sm:text-sm py-1 px-2.5',
    medium: 'text-sm sm:text-base md:text-lg py-1.5 px-3.5',
    large: 'text-base sm:text-xl md:text-2xl py-2 px-4',
    xl: 'text-lg sm:text-2xl md:text-3xl py-2.5 px-5 font-bold'
  };

  // Fit/fill and rotation share one presentation model: contain never crops or
  // stretches, cover fills the screen, and rotated media swaps the usable box.
  // Autoplay can start before React's synthetic handlers observe the media
  // event (and a play() promise invalidated by a source swap resolves stale),
  // which left the center button showing "Play" while the video was playing.
  // Mirror the active element's real play/pause state on the DOM events.
  useEffect(() => {
    const el = getActiveElement();
    if (!el) return undefined;
    const markPlaying = () => {
      if (el !== getActiveElement()) return;
      setIsPlaying(true);
      resetControlsTimeout();
    };
    const markPaused = () => {
      if (el !== getActiveElement()) return;
      if (sourceSwitchRef.current.pending?.shouldPlay) return;
      setIsPlaying(false);
    };
    el.addEventListener('play', markPlaying);
    el.addEventListener('playing', markPlaying);
    el.addEventListener('pause', markPaused);
    if (!el.paused) markPlaying();
    return () => {
      el.removeEventListener('play', markPlaying);
      el.removeEventListener('playing', markPlaying);
      el.removeEventListener('pause', markPaused);
    };
  }, [activeSlot, currentStreamUrl, getActiveElement, resetControlsTimeout]);

  const videoPresentation = resolveVideoPresentation({
    mode: isPlayerMinimized ? 'cover' : videoFit,
    rotation,
    containerWidth: containerSize.width,
    containerHeight: containerSize.height
  });

  // Shows the server-generated 1920x1080 thumbnail (when available) until the
  // first video frame renders. The same proxy handles pending/fallback states.
  const posterUrl = buildVideoThumbnailUrl(video);

  const activeAudioBadge = describeActiveAudioBadge({
    selectedTrackId: selectedAudioTrack,
    audioTracks,
    isConverted: isStreamConverted,
    preferredLanguage: preferredAudioLanguage
  });
  const formattedAudioDelay = audioDelay === 0
    ? '0.0s'
    : `${audioDelay > 0 ? '+' : ''}${audioDelay.toFixed(1)}s`;

  const renderVideoSlot = (slotKey, slotRef) => {
    const isActive = activeSlot === slotKey;
    if (isActive) {
      return (
        <video
          key={slotKey}
          ref={slotRef}
          src={currentStreamUrl}
          poster={posterUrl || undefined}
          preload="auto"
          autoPlay
          playsInline
          webkit-playsinline="true"
          x5-playsinline="true"
          controls={false}
          onLoadedMetadata={handleLoadedMetadata}
          onLoadedData={() => {
            lastMediaProgressAtRef.current = Date.now();
            clearBufferingUnlessRecovering();
            diagnosticsRef.current?.recordFirstFrame();
          }}
          onCanPlay={() => {
            lastMediaProgressAtRef.current = Date.now();
            clearBufferingUnlessRecovering();
          }}
          onCanPlayThrough={() => {
            lastMediaProgressAtRef.current = Date.now();
            clearBufferingUnlessRecovering();
          }}
          onSeeked={() => {
            isSeekingRef.current = false;
            diagnosticsRef.current?.recordSeekEnd();
            const el = slotRef.current;
            if (el && el.readyState >= 2) {
              clearBufferingUnlessRecovering();
            }
            if (el && duration > 0 && !sourceSwitchRef.current.pending && !convertedLoadPendingRef.current) {
              const effectiveCurr = isStreamConvertedRef.current ? (audioSeekOffsetRef.current + el.currentTime) : el.currentTime;
              lastHistoryReportTimeRef.current = effectiveCurr;
              updateWatchHistory(video.id, effectiveCurr, duration, true);
            }
          }}
          onSeeking={() => {
            // A converted source reload restarts the media timeline at 0; it is
            // not a timeline seek. Flagging it here would make handleWaiting
            // treat the pending load as a user seek and suppress stall recovery.
            if (!isStreamConvertedRef.current) {
              isSeekingRef.current = true;
            }
            diagnosticsRef.current?.recordSeekStart();
            lastPlayTimestampRef.current = null;
            const el = slotRef.current;
            if (el && el.buffered.length > 0) {
              const target = el.currentTime;
              let inBuffer = false;
              for (let i = 0; i < el.buffered.length; i++) {
                if (el.buffered.start(i) <= target && target <= el.buffered.end(i)) {
                  inBuffer = true;
                  break;
                }
              }
              if (!inBuffer) {
                setIsLoading(true);
              }
            }
          }}
          onProgress={() => {
            lastMediaProgressAtRef.current = Date.now();
            updateBufferedRange();
            const el = slotRef.current;
            if (el && !el.paused && el.readyState >= 3) {
              clearBufferingUnlessRecovering();
            }
          }}
          onTimeUpdate={handleTimeUpdate}
          onEnded={triggerVideoEnded}
          onError={handleVideoError}
          onPlay={(e) => {
            // The standby slot pre-buffers the next stream and can also fire
            // play/pause; only the active element may own the UI state.
            if (e.target !== getActiveElement()) return;
            lastPlayTimestampRef.current = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            setIsPlaying(true);
            clearBuffering();
            resetControlsTimeout();
            if (audioContextRef.current && audioContextRef.current.state === 'suspended') {
              audioContextRef.current.resume().catch(() => {});
            }
          }}
          onPause={(e) => {
            if (e.target !== getActiveElement()) return;
            if (sourceSwitchRef.current.pending) return;
            diagnosticsRef.current?.recordPause();
            lastPlayTimestampRef.current = null;
            setIsPlaying(false);
            clearBuffering();
            // An intentional pause ends the uninterrupted stall episode.
            cancelStallRecovery({ reason: 'paused' });
            const el = slotRef.current;
            if (el && duration > 0 && !convertedLoadPendingRef.current && pendingInitialResumeRef.current === 0) {
              const effectiveCurr = isStreamConvertedRef.current ? (audioSeekOffsetRef.current + el.currentTime) : el.currentTime;
              lastHistoryReportTimeRef.current = effectiveCurr;
              updateWatchHistory(video.id, effectiveCurr, duration, true);
            }
          }}
          onWaiting={() => {
            lastPlayTimestampRef.current = null;
            handleWaiting();
          }}
          onStalled={() => {
            lastPlayTimestampRef.current = null;
            handleWaiting();
          }}
          onPlaying={(e) => {
            if (e.target !== getActiveElement()) return;
            lastMediaProgressAtRef.current = Date.now();
            diagnosticsRef.current?.recordPlaying();
            lastPlayTimestampRef.current = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
            clearBufferingUnlessRecovering();
            // `playing` alone is not proof that media is advancing: a broken
            // source fires it and stalls again. Only real progress resets the
            // recovery budget (see confirmResumptionIfAdvanced).
            confirmResumptionIfAdvanced(e.target);
            capacityAutoRetryRef.current = 0;
            setCapacityRetryCountdown(null);
            setIsPlaying(true);
            resetControlsTimeout();
          }}
          onTouchStart={!isPlayerMinimized ? handleTouchStart : undefined}
          onTouchEnd={!isPlayerMinimized ? handleTouchEnd : undefined}
          onTouchCancel={!isPlayerMinimized ? handleTouchCancel : undefined}
          className={
            isPlayerMinimized
              ? "relative z-10 w-full h-full pointer-events-auto"
              : `relative z-10 w-full h-full pointer-events-auto ${!isCursorVisible ? 'cursor-none' : 'cursor-pointer'}`
          }
          style={{
            objectFit: videoPresentation.objectFit,
            ...(videoPresentation.perpendicular && containerSize.width && containerSize.height
              ? {
                  width: `${videoPresentation.box.width}px`,
                  height: `${videoPresentation.box.height}px`,
                  maxWidth: 'none',
                  maxHeight: 'none'
                }
              : {}),
            transform: videoPresentation.box.transform,
            transformOrigin: videoPresentation.box.transformOrigin
          }}
        />
      );
    } else {
      if (isTv || !warmupStreamUrl) {
        return null;
      }
      return (
        <video
          key={slotKey}
          ref={slotRef}
          src={warmupStreamUrl || undefined}
          preload="metadata"
          muted
          playsInline
          webkit-playsinline="true"
          x5-playsinline="true"
          controls={false}
          aria-hidden="true"
          onLoadedMetadata={handleStandbyLoadedMetadata}
          onCanPlay={handleStandbyCanPlay}
          onSeeked={handleStandbySeeked}
          onError={handleStandbyError}
          className="absolute inset-0 w-full h-full pointer-events-none opacity-0 z-0"
          style={{ objectFit: videoPresentation.objectFit }}
        />
      );
    }
  };

  return (
    <div
      ref={containerRef}
      onMouseMove={!isPlayerMinimized ? handleMouseMove : undefined}
      className={
        isPlayerMinimized
          ? "fixed bottom-3 left-3 right-3 sm:left-auto sm:right-6 sm:bottom-6 z-50 sm:w-[440px] bg-rf-surface border border-rf-line hover:border-rf-accent/50 rounded-2xl shadow-2xl overflow-hidden select-none transition-all duration-300 flex flex-col group cursor-pointer"
          : `fixed inset-0 z-50 bg-rf-page flex items-center justify-center select-none overflow-hidden ${!isCursorVisible ? 'hide-cursor cursor-none' : ''}`
      }
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".srt,.vtt,.txt"
        onChange={handleLocalSubtitleUpload}
        className="hidden"
      />

      {/* Main Video Box & Minimized Bar Row */}
      <div
        className={
          isPlayerMinimized
            ? "flex items-center h-[74px] sm:h-20 w-full"
            : "w-full h-full flex items-center justify-center relative"
        }
        onClick={isPlayerMinimized ? () => setIsPlayerMinimized(false) : undefined}
      >
        {/* Video Box wrapper */}
        <div
          onClick={!isPlayerMinimized ? handleScreenClick : undefined}
          className={
            isPlayerMinimized
              ? "relative w-28 sm:w-36 h-full bg-rf-page shrink-0 overflow-hidden group/vid"
              : `relative w-full h-full flex items-center justify-center overflow-hidden ${!isCursorVisible ? 'cursor-none' : 'cursor-pointer'}`
          }
        >
          {/* Active and Standby Dual Video Slots for Zero-Delay Warmup & Instant Handoff */}
          {renderVideoSlot('A', videoRefA)}
          {renderVideoSlot('B', videoRefB)}

          {/* Minimized: Hover Expand Icon */}
          {isPlayerMinimized && (
            <div className="absolute inset-0 bg-rf-page/40 opacity-0 group-hover/vid:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
              <ChevronUp className="w-6 h-6 text-rf-ink" />
            </div>
          )}
        </div>

        {/* Minimized: Video Title, Info & Quick Controls */}
        {isPlayerMinimized && (
          <>
            <div className="flex-1 min-w-0 px-3 py-1 flex flex-col justify-center">
              <h4 className="text-xs sm:text-sm font-bold text-rf-ink truncate max-w-full leading-tight">
                {video.name}
              </h4>
              <div className="text-[11px] text-rf-muted flex items-center gap-1.5 mt-1 font-mono">
                <span className="text-emerald-400 font-semibold flex items-center gap-1 text-[10px]">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  Playing
                </span>
                <span>•</span>
                <span
                  title={formatExactViewCount(effectiveViewCount)}
                  className="text-rf-muted flex items-center gap-1"
                >
                  <Eye className="w-3 h-3 text-rf-muted" />
                  <span>{formatViewCount(effectiveViewCount, { compact: true })}</span>
                </span>
                <span>•</span>
                <ClockTimeText clock={playbackClock} duration={duration} />
              </div>
            </div>

            <div
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-1 sm:gap-1.5 pr-2.5 shrink-0"
            >
              <button
                onClick={togglePlay}
                aria-label={isPlaying ? 'Pause video' : 'Play video'}
                className="p-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-ink transition-colors cursor-pointer"
                title={isPlaying ? "Pause (Space)" : "Play (Space)"}
              >
                {isPlaying ? (
                  <Pause className="w-4 h-4 fill-rf-ink" />
                ) : (
                  <Play className="w-4 h-4 fill-rf-ink translate-x-0.2" />
                )}
              </button>

              {nextVideo && (
                <button
                  onClick={handlePlayNext}
                  className="p-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink transition-colors cursor-pointer hidden sm:flex"
                  title={`Next: ${nextVideo.name}`}
                >
                  <SkipForward className="w-4 h-4" />
                </button>
              )}

              <button
                onClick={() => setIsPlayerMinimized(false)}
                aria-label="Expand player"
                className="p-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink transition-colors cursor-pointer"
                title="Maximize full player (I)"
              >
                <ChevronUp className="w-4 h-4" />
              </button>

              <button
                onClick={handleClose}
                aria-label="Close player and return to library"
                className="p-2 rounded-xl hover:bg-rf-accent/15 text-rf-muted hover:text-rf-accent transition-colors cursor-pointer"
                title="Close video (Esc)"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </>
        )}
      </div>

      {/* Minimized: Bottom Progress Bar */}
      {isPlayerMinimized && (
        <MiniProgressBar clock={playbackClock} duration={duration} />
      )}

      {/* Maximized View Overlays */}
      {!isPlayerMinimized && (
        <>
          {/* Custom Matte Subtitles Overlay (isolated clock subscriber) */}
      <SubtitleOverlay
        clock={playbackClock}
        cuesRef={parsedCuesRef}
        activeTrack={activeSubtitleTrack}
        offset={subtitleOffset}
        size={subtitleSize}
        sizeClasses={subtitleSizeClasses}
      />

      {/* Matte Ripple Skip Indicator */}
      {rippleSide && !isAndroidNativeApp && (
        <div
          className={`player-ripple absolute top-1/2 -translate-y-1/2 ${
            rippleSide === 'left' ? 'left-12' : 'right-12'
          } pointer-events-none flex flex-col items-center justify-center p-5 rounded-full bg-rf-accent/10 border border-rf-accent/30 z-30`}
        >
          {rippleSide === 'left' ? (
            <>
              <RotateCcw className="w-8 h-8 text-rf-ink" />
              <span className="text-xs font-bold text-rf-ink mt-1">-10s</span>
            </>
          ) : (
            <>
              <RotateCw className="w-8 h-8 text-rf-ink" />
              <span className="text-xs font-bold text-rf-ink mt-1">+10s</span>
            </>
          )}
        </div>
      )}

      {/* Video Rotation Toast */}
      {rotationToast && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 pointer-events-none z-30 flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-surface border border-rf-line text-rf-ink text-xs font-mono font-bold shadow-2xl backdrop-blur-sm animate-fade-in">
          <RotateCw className="w-4 h-4 text-rf-accent" />
          <span>{rotationToast}</span>
        </div>
      )}

      {/* Matte Buffering Spinner */}
      {isLoading && !playbackError && autoPlayCountdown === null && !(getActiveElement() && !getActiveElement().paused && getActiveElement().readyState >= 3) && (
        <div className="absolute pointer-events-none flex flex-col items-center gap-2">
          <div className="w-10 h-10 rounded-full border-3 border-rf-line border-t-rf-accent animate-spin" />
          <span className="text-xs text-rf-muted font-medium">Buffering...</span>
        </div>
      )}

      {/* Playback Error Recovery Card */}
      {playbackError && !isPlayerMinimized && (
        <div ref={errorCardRef} data-tv-scope="player-error" className="absolute inset-0 bg-rf-page/85 z-40 flex items-center justify-center p-4 backdrop-blur-md animate-fade-in pointer-events-auto">
          <div className="bg-rf-surface border border-rf-line rounded-2xl p-6 max-w-sm sm:max-w-md w-full shadow-2xl flex flex-col items-center text-center">
            <div className="w-12 h-12 rounded-full bg-rf-accent/10 border border-rf-accent/40 text-rf-accent flex items-center justify-center mb-3">
              <AlertCircle className="w-6 h-6" />
            </div>

            <h3 className="text-base font-bold text-rf-ink mb-1.5">{playbackError.title}</h3>
            <p className="text-xs text-rf-muted leading-relaxed mb-3">{playbackError.message}</p>

            {capacityRetryCountdown !== null && (
              <p className="text-[11px] font-semibold text-amber-400 mb-3">
                Retrying automatically in {capacityRetryCountdown}s…
              </p>
            )}

            {playbackError.code && (
              <span className="px-2.5 py-1 rounded bg-rf-surface border border-rf-line text-[11px] font-mono text-rf-muted mb-5">
                Diagnostic Code: {playbackError.code}
              </span>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2.5 w-full">
              {playbackError.canRetry && (
                <button
                  onClick={handleRetryPlayback}
                  className="flex-1 min-w-[120px] px-4 py-2 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold flex items-center justify-center gap-1.5 transition-colors shadow-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Playback</span>
                </button>
              )}

              {!forceVideoTranscode && (
                <button
                  onClick={handleForceTranscodeRetry}
                  className="flex-1 min-w-[120px] px-4 py-2 rounded-xl bg-rf-raised hover:bg-rf-raised text-rf-ink border border-rf-line text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Zap className="w-3.5 h-3.5 text-amber-400" />
                  <span>Force Transcode</span>
                </button>
              )}

              <button
                onClick={onClose}
                className="px-4 py-2 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink border border-rf-line text-xs font-medium transition-colors cursor-pointer"
              >
                Close Player
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Autoplay Muted Notification with 1-click Unmute */}
      {autoplayMutedNotice && (
        <button
          onClick={dismissMutedNoticeAndUnmute}
          className="absolute top-20 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 px-4 py-2 rounded-xl bg-rf-accent text-rf-ink text-xs font-bold shadow-2xl animate-bounce cursor-pointer hover:bg-rf-accent/85 border border-red-400/30"
          title="Click to unmute"
        >
          <VolumeX className="w-4 h-4" />
          <span>Autoplay Started Muted • Click to Unmute</span>
        </button>
      )}

      {/* Up Next Autoplay Countdown Card (YouTube Style) */}
      {autoPlayCountdown !== null && nextVideo && (
        <div ref={countdownCardRef} data-tv-scope="player-next" className="absolute inset-0 bg-rf-page/80 z-40 flex items-center justify-center p-4 backdrop-blur-sm animate-fade-in pointer-events-auto">
          <div className="bg-rf-surface border border-rf-line rounded-2xl p-6 max-w-sm sm:max-w-md w-full shadow-2xl flex flex-col items-center text-center">
            <span className="text-xs font-bold uppercase tracking-wider text-rf-accent flex items-center gap-1.5 mb-2">
              <span className="w-2 h-2 rounded-full bg-rf-accent/10 animate-ping" />
              Up Next in {autoPlayCountdown}s
            </span>
            <h3 className="text-sm sm:text-base font-bold text-rf-ink mb-5 line-clamp-2 leading-snug">
              {nextVideo.name}
            </h3>
            <div className="flex items-center gap-3 w-full justify-center">
              <button
                onClick={cancelAutoPlay}
                className="px-4 py-2.5 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink text-xs font-semibold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handlePlayNext}
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-rf-accent hover:bg-rf-accent/85 text-rf-ink text-xs font-bold transition-all shadow-lg shadow-rf-accent/20 cursor-pointer hover:scale-105 active:scale-95"
              >
                <Play className="w-4 h-4 fill-rf-ink" />
                <span>Play Now</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtitle & Audio Menu Modal in Matte Dark */}
      {showSubMenu && (
        <div ref={subMenuRef} data-tv-scope="player-menu" className="player-menu-safe absolute w-[340px] max-w-[calc(100vw-2rem)] max-h-[calc(100vh-5rem)] overflow-y-auto bg-rf-surface border border-rf-line rounded-2xl p-4 z-40">
          <div className="flex items-center justify-between border-b border-rf-line pb-2.5 mb-3">
            <div className="flex items-center gap-2">
              <Languages className="w-4 h-4 text-rf-accent" />
              <span className="text-xs font-bold text-rf-ink uppercase tracking-wider">Audio & Subtitles</span>
            </div>
            <button
              onClick={() => setShowSubMenu(false)}
              aria-label="Close audio and subtitles"
              className="p-1 rounded-lg text-rf-muted hover:text-rf-ink"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 bg-rf-page p-1 rounded-xl mb-3 text-xs font-bold border border-rf-line">
            <button
              onClick={() => setSubModalTab('subtitles')}
              data-tv-autofocus
              aria-pressed={subModalTab === 'subtitles'}
              className={`py-1.5 rounded-lg transition-all ${
                subModalTab === 'subtitles' ? 'bg-rf-accent/10 text-rf-ink' : 'text-rf-muted'
              }`}
            >
              Subtitles ({activeSubtitleTrack !== 'off' ? 'On' : 'Off'})
            </button>
            <button
              onClick={() => setSubModalTab('audio')}
              aria-pressed={subModalTab === 'audio'}
              className={`py-1.5 rounded-lg transition-all ${
                subModalTab === 'audio' ? 'bg-rf-accent/10 text-rf-ink' : 'text-rf-muted'
              }`}
            >
              Audio & Boost
            </button>
          </div>

          {subModalTab === 'subtitles' && (
            <div className="space-y-3">
              {subtitleTracks && subtitleTracks.length > 0 && (
                <div className="flex items-center justify-between p-2 rounded-xl bg-rf-surface border border-rf-line">
                  <span className="text-xs font-semibold text-rf-ink">Captions:</span>
                  <div className="flex bg-rf-page p-0.5 rounded-lg border border-rf-line">
                    <button
                      onClick={() => selectSubtitleTrack('off')}
                      className={`px-3 py-1 rounded text-xs font-bold transition-all cursor-pointer ${
                        activeSubtitleTrack === 'off' ? 'bg-rf-accent/10 text-rf-ink shadow-sm' : 'text-rf-muted hover:text-rf-ink'
                      }`}
                    >
                      OFF
                    </button>
                    <button
                      onClick={() => {
                        if (activeSubtitleTrack === 'off') {
                          selectSubtitleTrack(subtitleTracks[0].id);
                        }
                      }}
                      className={`px-3 py-1 rounded text-xs font-bold transition-all cursor-pointer ${
                        activeSubtitleTrack !== 'off' ? 'bg-rf-accent/10 text-rf-ink shadow-sm' : 'text-rf-muted hover:text-rf-ink'
                      }`}
                    >
                      ON
                    </button>
                  </div>
                </div>
              )}
              <div className="max-h-40 overflow-y-auto space-y-1 pr-1">
                <button
                  onClick={() => selectSubtitleTrack('off')}
                  className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs text-left transition-colors ${
                    activeSubtitleTrack === 'off'
                      ? 'bg-[#1c0f0f] text-rf-accent font-bold border border-rf-accent/30'
                      : 'hover:bg-rf-raised text-rf-muted'
                  }`}
                >
                  <span>Off</span>
                  {activeSubtitleTrack === 'off' && <Check className="w-3.5 h-3.5 text-rf-accent" />}
                </button>

                {subtitleTracks.map((trk) => (
                  <button
                    key={trk.id}
                    onClick={() => selectSubtitleTrack(trk.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs text-left transition-colors ${
                      activeSubtitleTrack === trk.id
                        ? 'bg-[#1c0f0f] text-rf-accent font-bold border border-rf-accent/30'
                        : 'hover:bg-rf-raised text-rf-muted'
                    }`}
                  >
                    <span className="truncate pr-2">{trk.label}</span>
                    {activeSubtitleTrack === trk.id && <Check className="w-3.5 h-3.5 text-rf-accent flex-shrink-0" />}
                  </button>
                ))}
              </div>

              <button
                onClick={() => fileInputRef.current?.click()}
                className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-rf-surface hover:bg-rf-raised text-rf-ink text-xs font-semibold transition-colors border border-rf-line"
              >
                <Upload className="w-3.5 h-3.5 text-rf-accent" />
                <span>Load Subtitle (.srt / .vtt)</span>
              </button>

              <div className="pt-2 border-t border-rf-line flex items-center justify-between text-[11px] text-rf-muted">
                <span>Text Size:</span>
                <div className="flex bg-rf-page p-0.5 rounded-lg border border-rf-line">
                  {['small', 'medium', 'large', 'xl'].map((sz) => (
                    <button
                      key={sz}
                      onClick={() => setSubtitleSize(sz)}
                      className={`px-2 py-0.5 rounded capitalize ${
                        subtitleSize === sz ? 'bg-rf-accent/10 text-rf-ink font-bold' : 'text-rf-muted'
                      }`}
                    >
                      {sz === 'xl' ? 'XL' : sz[0].toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px] text-rf-muted">
                <span>Sync Offset:</span>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => setSubtitleOffset(prev => parseFloat((prev - 0.5).toFixed(1)))}
                    className="px-2 py-0.5 rounded bg-rf-surface hover:bg-rf-raised text-rf-ink border border-rf-line"
                  >
                    -0.5s
                  </button>
                  <span className="font-mono text-rf-accent font-bold min-w-[34px] text-center">
                    {subtitleOffset > 0 ? `+${subtitleOffset}` : subtitleOffset}s
                  </span>
                  <button
                    onClick={() => setSubtitleOffset(prev => parseFloat((prev + 0.5).toFixed(1)))}
                    className="px-2 py-0.5 rounded bg-rf-surface hover:bg-rf-raised text-rf-ink border border-rf-line"
                  >
                    +0.5s
                  </button>
                </div>
              </div>
            </div>
          )}

          {subModalTab === 'audio' && (
            <div className="space-y-4">
              {/* Visual Display Compatibility Toggle */}
              <div className="p-3 rounded-xl bg-rf-surface border border-rf-line flex items-center justify-between">
                <div>
                  <div className="font-bold text-rf-ink text-xs flex items-center gap-1.5">
                    <span>Visual / H.264 Video Compatibility</span>
                    {isVideoTranscodeActive && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-rf-accent/10 text-rf-accent border border-rf-accent/30">
                        Active (Fixes Black Screen)
                      </span>
                    )}
                  </div>
                  <div className="text-rf-muted text-[11px] mt-0.5 leading-snug">
                    Fixes sound-only playback by transcoding unsupported x265 / HEVC / AVI video to universal H.264.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const nextVal = !isVideoTranscodeActive;
                    setForceVideoTranscode(nextVal);
                    const nextVideoTranscode = nextVal || detectedVideoTranscode;
                    const currentTrack = activeAudioTrackRef.current;
                    const delaySeconds = normalizeAudioDelay(audioDelayRef.current);
                    const nextStreamConverted = currentTrack !== 'direct' || nextVideoTranscode || delaySeconds !== 0;
                    performSourceSwitch({
                      kind: 'transcode-toggle',
                      track: currentTrack,
                      boostVal: audioBoost,
                      delayVal: delaySeconds,
                      transcodeVid: nextVideoTranscode,
                      maxBitrateKbps: qualityTargetKbps,
                      qualityHeight: qualityLevelForLabel(selectedQualityRef.current)?.maxHeight || 0,
                      converted: nextStreamConverted
                    });
                  }}
                  className={`w-10 h-5 flex items-center rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ml-3 ${
                    isVideoTranscodeActive ? 'bg-rf-accent/10' : 'bg-rf-raised'
                  }`}
                  title="Toggle Video Compatibility Transcoding"
                >
                  <div
                    className={`bg-rf-ink w-4 h-4 rounded-full transition-transform duration-200 shadow-md ${
                      isVideoTranscodeActive ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              <div className="p-2.5 rounded-xl bg-[#1c0f0f] border border-rf-accent/30 text-[11px] text-rf-accent/80 flex items-start gap-2">
                <Volume2 className="w-4 h-4 text-rf-accent flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold text-rf-ink">Universal Stereo Audio Converter</div>
                  <div className="text-rf-muted mt-0.5 leading-snug">
                    Converts 5.1 surround sound, AC3, EAC3, and dual audios on the fly so dialogue is loud & clear on phone and PC!
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-bold text-rf-muted/80 uppercase tracking-wider">
                    Select Audio Track ({audioTracks.length || 2})
                  </span>
                  {preferredAudioLanguage?.display && (
                    <span className="inline-flex items-center gap-1.5 text-[10px] text-rf-muted truncate">
                      <span>
                        Session: <strong className="text-rf-ink">{preferredAudioLanguage.display}</strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          clearAudioLanguagePreference();
                          preferredAudioLanguageRef.current = null;
                          setPreferredAudioLanguage(null);
                          invalidateMismatchedWarmup();
                        }}
                        className="px-1.5 py-0.5 rounded bg-rf-page hover:bg-rf-raised border border-rf-line text-[9px] font-semibold text-rf-muted hover:text-rf-ink cursor-pointer"
                        title="Clear preferred audio language for this session"
                      >
                        Reset
                      </button>
                    </span>
                  )}
                </div>
                {preferredAudioLanguage?.display && activeAudioBadge.isFallback && (
                  <p className="text-[10px] text-amber-300/90 leading-snug pb-1">
                    {preferredAudioLanguage.display} is unavailable in this video; using fallback track. Your session preference is kept for later videos.
                  </p>
                )}
                {(audioTracks.length > 0 ? audioTracks : [
                  { id: 'direct', label: 'Direct Stream (Original Stream - Native Passthrough)' },
                  { id: '0', label: 'Track 1 (Universal Stereo AAC Converter)' }
                ]).map((trk) => (
                  <button
                    key={trk.id}
                    onClick={() => switchAudioTrack(trk.id)}
                    className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs text-left transition-colors ${
                      selectedAudioTrack === trk.id
                        ? 'bg-[#1c0f0f] text-rf-accent font-bold border border-rf-accent/30'
                        : 'hover:bg-rf-raised text-rf-muted'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Volume2 className={`w-3.5 h-3.5 ${selectedAudioTrack === trk.id ? 'text-rf-accent' : 'text-rf-muted/80'}`} />
                      <span>{trk.label}</span>
                    </div>
                    {selectedAudioTrack === trk.id && <Check className="w-4 h-4 text-rf-accent" />}
                  </button>
                ))}
              </div>

              <div className="pt-2 border-t border-rf-line space-y-2">
                <div className="flex items-center justify-between text-[11px] text-rf-muted">
                  <span className="flex items-center gap-1 font-semibold">
                    <Zap className="w-3.5 h-3.5 text-rf-accent" />
                    Audio Gain Booster:
                  </span>
                  <span className="font-bold text-rf-accent">{Math.round(audioBoost * 100)}%</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-xs font-bold">
                  {[1, 1.5, 2].map((boostVal) => (
                    <button
                      key={boostVal}
                      onClick={() => applyAudioBoost(boostVal)}
                      className={`py-1.5 rounded-xl border transition-colors ${
                        audioBoost === boostVal
                          ? 'bg-rf-accent/10 border-rf-accent/30 text-rf-ink'
                          : 'bg-rf-surface border-rf-line text-rf-muted hover:text-rf-ink'
                      }`}
                    >
                      {boostVal * 100}% {boostVal > 1 ? '(Max)' : ''}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-rf-muted/80 leading-tight">
                  Boosts quiet video volume on phone speakers or laptop headphones.
                </p>
              </div>

              <div className="pt-2 border-t border-rf-line space-y-2">
                <div className="flex items-center justify-between text-[11px] text-rf-muted">
                  <span className="font-semibold">Audio Sync Offset:</span>
                  <span className="font-mono font-bold text-rf-accent">{describeAudioDelay(audioDelay)}</span>
                </div>
                <div className="flex items-center justify-between gap-1.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => applyAudioDelay(stepAudioDelay(audioDelayRef.current, -1, 0.5))}
                    disabled={audioDelay <= -MAX_AUDIO_DELAY_SECONDS}
                    className="px-2 py-1 rounded-lg bg-rf-surface hover:bg-rf-raised disabled:opacity-40 text-rf-ink border border-rf-line cursor-pointer"
                    title="Advance audio by 0.5 seconds"
                  >
                    -0.5s
                  </button>
                  <button
                    type="button"
                    onClick={() => applyAudioDelay(stepAudioDelay(audioDelayRef.current, -1, AUDIO_DELAY_STEP_SECONDS))}
                    disabled={audioDelay <= -MAX_AUDIO_DELAY_SECONDS}
                    className="px-2 py-1 rounded-lg bg-rf-surface hover:bg-rf-raised disabled:opacity-40 text-rf-ink border border-rf-line cursor-pointer"
                    title="Advance audio by 0.1 seconds"
                  >
                    -0.1s
                  </button>
                  <span className="font-mono text-rf-ink font-bold min-w-[46px] text-center">
                    {formattedAudioDelay}
                  </span>
                  <button
                    type="button"
                    onClick={() => applyAudioDelay(stepAudioDelay(audioDelayRef.current, 1, AUDIO_DELAY_STEP_SECONDS))}
                    disabled={audioDelay >= MAX_AUDIO_DELAY_SECONDS}
                    className="px-2 py-1 rounded-lg bg-rf-surface hover:bg-rf-raised disabled:opacity-40 text-rf-ink border border-rf-line cursor-pointer"
                    title="Delay audio by 0.1 seconds"
                  >
                    +0.1s
                  </button>
                  <button
                    type="button"
                    onClick={() => applyAudioDelay(stepAudioDelay(audioDelayRef.current, 1, 0.5))}
                    disabled={audioDelay >= MAX_AUDIO_DELAY_SECONDS}
                    className="px-2 py-1 rounded-lg bg-rf-surface hover:bg-rf-raised disabled:opacity-40 text-rf-ink border border-rf-line cursor-pointer"
                    title="Delay audio by 0.5 seconds"
                  >
                    +0.5s
                  </button>
                  {audioDelay !== 0 && (
                    <button
                      type="button"
                      onClick={() => applyAudioDelay(0)}
                      className="px-2 py-1 rounded-lg bg-rf-accent/15 hover:bg-rf-accent/25 text-rf-accent border border-rf-accent/30 font-semibold cursor-pointer"
                      title="Reset audio delay to 0s"
                    >
                      Reset
                    </button>
                  )}
                </div>
                <p className="text-[10px] text-rf-muted/80 leading-tight">
                  Positive delays audio (heard later); negative advances audio (heard earlier). Applies on converted playback.
                </p>
              </div>
            </div>
          )}
        </div>
      )}


      {/* Overlay UI Controls */}
      <div
        onClick={handleScreenClick}
        onTouchStart={!isPlayerMinimized ? handleTouchStart : undefined}
        onTouchEnd={!isPlayerMinimized ? handleTouchEnd : undefined}
        onTouchCancel={!isPlayerMinimized ? handleTouchCancel : undefined}
        data-tv-scope="player-controls"
        inert={showControls ? undefined : true}
        className={`player-safe-pad absolute inset-0 z-20 flex flex-col justify-between transition-opacity duration-200 ${
          showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Top Header Bar */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center justify-between pointer-events-auto bg-rf-page border border-rf-line p-2.5 rounded-xl cursor-default"
        >
          <div className="flex items-center gap-2 sm:gap-3">
            <button
              onClick={() => setIsPlayerMinimized(true)}
              aria-label="Minimize to mini player"
              className="p-1.5 rounded-lg bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink border border-rf-line transition-colors cursor-pointer"
              title="Minimize into miniplayer (I or swipe down)"
            >
              <ChevronDown className="w-5 h-5" />
            </button>
            <button
              onClick={handleClose}
              aria-label="Back to library"
              className="p-1.5 rounded-lg bg-rf-surface hover:bg-rf-raised text-rf-muted hover:text-rf-ink border border-rf-line transition-colors cursor-pointer"
              title="Back to gallery"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div>
              <h2 className="text-sm sm:text-base font-bold text-rf-ink truncate max-w-[180px] sm:max-w-md md:max-w-xl">
                {video.name}
              </h2>
              <div className="text-[11px] text-rf-muted flex items-center gap-2">
                <span
                  title={formatExactViewCount(effectiveViewCount)}
                  className="text-rf-muted font-medium flex items-center gap-1.5"
                >
                  <Eye className="w-3.5 h-3.5 text-rf-muted" />
                  <span>{formatViewCount(effectiveViewCount, { compact: false })}</span>
                </span>
                <span className="text-rf-muted/60">•</span>
                <span className="text-emerald-400 font-bold bg-[#102012] px-1.5 py-0.5 rounded border border-[#1d3d22] text-[10px] flex items-center gap-1">
                  <Volume2 className="w-3 h-3 text-emerald-400" />
                  <span>{activeAudioBadge.text}</span>
                </span>
                {audioDelay !== 0 && (
                  <span className="text-amber-300 font-bold bg-[#1f1709] px-1.5 py-0.5 rounded border border-amber-500/30 text-[10px]">
                    Sync {formattedAudioDelay}
                  </span>
                )}
                {activeSubtitleTrack !== 'off' && (
                  <span className="text-rf-accent font-bold bg-[#1a0f0f] px-1.5 py-0.5 rounded border border-rf-accent/30 text-[10px]">
                    CC Active
                  </span>
                )}
                {audioBoost > 1 && (
                  <span className="text-rf-accent font-bold bg-[#1a0f0f] px-1.5 py-0.5 rounded border border-rf-accent/30 text-[10px]">
                    Boost {Math.round(audioBoost * 100)}%
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Autoplay Toggle Switch */}
            <button
              onClick={toggleAutoPlayNext}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-bold transition-all border cursor-pointer ${
                autoPlayNext
                  ? 'bg-rf-accent/10 border-rf-accent/30 text-rf-accent'
                  : 'bg-rf-surface border-rf-line text-rf-muted hover:text-rf-ink'
              }`}
              title={`Autoplay is ${autoPlayNext ? 'ON (next video will play automatically)' : 'OFF (click to turn on)'} (Shift + A)`}
            >
              <span className="text-[11px]">Autoplay</span>
              <div
                className={`w-6 h-3.5 flex items-center rounded-full p-0.5 transition-colors duration-200 ${
                  autoPlayNext ? 'bg-rf-accent/10' : 'bg-rf-raised'
                }`}
              >
                <div
                  className={`bg-rf-ink w-2.5 h-2.5 rounded-full shadow-sm transition-transform duration-200 ${
                    autoPlayNext ? 'translate-x-2.5' : 'translate-x-0'
                  }`}
                />
              </div>
            </button>

            <div className="relative">
              <button
                onClick={() => {
                  setShowSpeedMenu(prev => !prev);
                  setShowQualityMenu(false);
                }}
                aria-label={`Playback speed ${playbackSpeed}x. Activate to change.`}
                aria-expanded={showSpeedMenu}
                className="px-2.5 py-1 rounded-lg bg-rf-surface hover:bg-rf-raised text-xs font-bold text-rf-muted border border-rf-line flex items-center gap-1"
              >
                {playbackSpeed}x
              </button>
              {showSpeedMenu && (
                <div ref={speedMenuRef} data-tv-scope="player-speed-menu" className="absolute right-0 top-full mt-2 bg-rf-surface border border-rf-line rounded-xl py-1 z-30 min-w-[100px]">
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map((spd) => (
                    <button
                      key={spd}
                      onClick={() => changeSpeed(spd)}
                      className={`w-full flex items-center justify-between px-3 py-1.5 text-xs text-left hover:bg-rf-raised ${
                        playbackSpeed === spd ? 'text-rf-accent font-bold' : 'text-rf-muted'
                      }`}
                    >
                      <span>{spd}x</span>
                      {playbackSpeed === spd && <Check className="w-3.5 h-3.5" />}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Center Big Play/Pause Button */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center justify-center pointer-events-auto"
        >
          <button
            ref={centerPlayRef}
            data-tv-player-primary="true"
            aria-label={isPlaying ? 'Pause video' : 'Play video'}
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            className="min-h-16 min-w-16 p-4 sm:p-5 rounded-full bg-rf-surface hover:bg-rf-accent/15 border border-rf-line text-rf-ink transition-colors cursor-pointer"
          >
            {isPlaying ? (
              <Pause className="w-7 h-7 sm:w-8 sm:h-8 fill-rf-ink" />
            ) : (
              <Play className="w-7 h-7 sm:w-8 sm:h-8 fill-rf-ink translate-x-0.5" />
            )}
          </button>
        </div>

        {/* Bottom Controls Bar */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto backdrop-blur-md bg-rf-page/85 border border-rf-line p-3 sm:p-3.5 rounded-2xl shadow-2xl flex flex-col gap-2.5 cursor-default transition-all duration-200"
        >
          {/* Progress Timeline Scrubber in Matte Red (isolated clock subscriber) */}
          <PlayerTimeline
            clock={playbackClock}
            duration={duration}
            onSeek={performSeek}
          />

          {/* Button Row */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-rf-ink">
            <div className="flex min-w-max items-center gap-2 sm:gap-4">
              <button
                onClick={togglePlay}
                className="p-1.5 rounded-lg hover:bg-rf-ink/10 transition-colors"
                title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
              >
                {isPlaying ? <Pause className="w-5 h-5 fill-rf-ink" /> : <Play className="w-5 h-5 fill-rf-ink" />}
              </button>

              <button
                onClick={() => seekRelative(-10, 'left')}
                aria-label="Rewind 10 seconds"
                className="p-1.5 rounded-lg hover:bg-rf-ink/10 transition-colors text-rf-muted hover:text-rf-ink"
                title="Rewind 10s (Left Arrow / J)"
              >
                <RotateCcw className="w-5 h-5" />
              </button>

              <button
                onClick={() => seekRelative(10, 'right')}
                aria-label="Fast forward 10 seconds"
                className="p-1.5 rounded-lg hover:bg-rf-ink/10 transition-colors text-rf-muted hover:text-rf-ink"
                title="Forward 10s (Right Arrow / L)"
              >
                <RotateCw className="w-5 h-5" />
              </button>

              {nextVideo && (
                <button
                  onClick={handlePlayNext}
                  aria-label={`Play next video: ${nextVideo.name}`}
                  className="p-1.5 rounded-lg hover:bg-rf-ink/10 transition-colors text-rf-muted hover:text-rf-ink"
                  title={`Next Video: ${nextVideo.name} (N)`}
                >
                  <SkipForward className="w-5 h-5" />
                </button>
              )}

              {/* Volume Slider in Matte Red Accent */}
              <div className="hidden sm:flex items-center gap-2 group/vol">
                <button
                  onClick={toggleMute}
                  aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                  className="p-1.5 rounded-lg hover:bg-rf-ink/10 transition-colors text-rf-muted hover:text-rf-ink"
                  title={isMuted ? 'Unmute (M)' : 'Mute (M)'}
                >
                  {isMuted || volume === 0 ? <VolumeX className="w-5 h-5" /> : <Volume2 className="w-5 h-5" />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={volume}
                  onChange={handleVolumeChange}
                  className="w-16 md:w-20 accent-rf-accent h-1 bg-rf-ink/20 rounded-lg cursor-pointer transition-all"
                  aria-label="Volume slider"
                />
              </div>

              <PlayerTimeLabel clock={playbackClock} duration={duration} />
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-3">
              {/* Autoplay Switch (YouTube Style) */}
              <button
                onClick={toggleAutoPlayNext}
                aria-label={autoPlayNext ? 'Turn off autoplay' : 'Turn on autoplay'}
                className="flex items-center gap-1.5 p-1 sm:px-2 sm:py-1 rounded-lg hover:bg-rf-raised transition-colors group cursor-pointer"
                title={`Autoplay is ${autoPlayNext ? 'ON (next video will play automatically)' : 'OFF (click to turn on)'} (Shift + A)`}
              >
                <span className="text-[11px] font-bold text-rf-muted group-hover:text-rf-ink hidden md:inline">
                  Autoplay
                </span>
                <div
                  className={`w-7 h-4 flex items-center rounded-full p-0.5 transition-colors duration-200 ${
                    autoPlayNext ? 'bg-rf-accent/10' : 'bg-rf-raised'
                  }`}
                >
                  <div
                    className={`bg-rf-ink w-3 h-3 rounded-full shadow-sm transition-transform duration-200 ${
                      autoPlayNext ? 'translate-x-3' : 'translate-x-0'
                    }`}
                  />
                </div>
              </button>

              {/* Subtitles & Audio Languages Button */}
              {subtitleTracks && subtitleTracks.length > 0 ? (
                <div className="flex items-center bg-rf-ink/10 rounded-lg p-0.5 border border-rf-line">
                  <button
                    onClick={toggleCaptions}
                    aria-label={activeSubtitleTrack !== 'off' ? 'Turn off subtitles' : 'Turn on subtitles'}
                    aria-pressed={activeSubtitleTrack !== 'off'}
                    className={`px-2 py-1 rounded-md text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                      activeSubtitleTrack !== 'off'
                        ? 'bg-rf-accent/10 text-rf-ink shadow-sm shadow-rf-accent/20'
                        : 'hover:bg-rf-ink/10 text-rf-muted hover:text-rf-ink'
                    }`}
                    title={activeSubtitleTrack !== 'off' ? 'Turn off captions (C)' : 'Turn on captions (C)'}
                  >
                    <Subtitles className="w-4 h-4" />
                    <span>CC</span>
                    <span className={`text-[10px] uppercase font-black px-1 py-0.5 rounded leading-none ${
                      activeSubtitleTrack !== 'off' ? 'bg-rf-page/40 text-rf-ink' : 'bg-rf-ink/15 text-rf-muted'
                    }`}>
                      {activeSubtitleTrack !== 'off' ? 'ON' : 'OFF'}
                    </span>
                  </button>
                  <button
                    onClick={() => { setShowSubMenu(prev => !prev); setShowQualityMenu(false); }}
                    className="p-1 rounded-md text-rf-muted hover:text-rf-ink hover:bg-rf-ink/10 transition-colors cursor-pointer"
                    title="Audio & Subtitle Menu"
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => { setShowSubMenu(prev => !prev); setShowQualityMenu(false); }}
                  aria-label="Subtitles and audio"
                  aria-expanded={showSubMenu}
                  className={`p-1.5 rounded-lg transition-colors flex items-center gap-1 text-xs font-bold ${
                    showSubMenu
                      ? 'bg-rf-accent/10 text-rf-ink shadow-sm shadow-rf-accent/20'
                      : 'hover:bg-rf-ink/10 text-rf-muted'
                  }`}
                  title="Subtitles & Audio (C)"
                >
                  <Subtitles className="w-4 h-4" />
                  <span className="hidden sm:inline">CC</span>
                </button>
              )}

              {/* Quality (gear/settings) — one control replacing PiP and Diagnostics */}
              <div className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setShowQualityMenu((prev) => !prev);
                    setShowSpeedMenu(false);
                    setShowSubMenu(false);
                    resetControlsTimeout();
                  }}
                  aria-label={`Quality: ${selectedQuality === QUALITY_AUTO ? `Auto${autoQualityHint ? ` (${autoQualityHint})` : ''}` : selectedQuality}. Open quality menu.`}
                  aria-haspopup="menu"
                  aria-expanded={showQualityMenu}
                  title="Quality"
                  className={`min-h-10 min-w-10 shrink-0 rounded-lg p-2 transition-colors flex items-center justify-center gap-1 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent ${
                    showQualityMenu
                      ? 'bg-rf-accent/10 text-rf-ink shadow-sm shadow-rf-accent/20'
                      : 'hover:bg-rf-ink/10 text-rf-muted hover:text-rf-ink'
                  }`}
                >
                  <Settings2 className="w-5 h-5" />
                  <span className="hidden sm:inline text-[11px] font-bold leading-none">
                    {qualityButtonLabel({ quality: selectedQuality })}
                  </span>
                </button>

                {showQualityMenu && (
                  <div
                    ref={qualityMenuRef}
                    data-tv-scope="player-quality-menu"
                    className="absolute right-0 bottom-full mb-2 z-40 w-64 max-w-[calc(100vw-2rem)] max-h-[min(70vh,28rem)] overflow-y-auto rounded-xl border border-rf-line bg-rf-surface p-1.5 shadow-2xl"
                  >
                    <div className="flex items-center justify-between px-2.5 py-1.5">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-rf-ink">Quality</span>
                      <button
                        type="button"
                        onClick={() => setShowQualityMenu(false)}
                        aria-label="Close quality menu"
                        className="p-1 rounded-md text-rf-muted hover:text-rf-ink hover:bg-rf-raised"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div role="menu" aria-label="Quality" className="space-y-0.5">
                      {qualityMenu.options.map((option) => {
                        const isSelected = option.id === selectedQuality;
                        // Only Auto is selectable on a direct passthrough;
                        // the visible reason explains why the rest are off.
                        const detail = option.disabled
                          ? option.reason
                          : (option.id === QUALITY_AUTO && autoQualityHint
                            ? `Currently delivering ${autoQualityHint}.`
                            : option.description);
                        return (
                          <button
                            key={option.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isSelected}
                            aria-disabled={option.disabled || undefined}
                            data-tv-autofocus={isSelected ? true : undefined}
                            onClick={() => {
                              if (!option.disabled) applyQuality(option.id);
                            }}
                            title={detail}
                            className={`w-full rounded-lg px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rf-accent ${
                              option.disabled
                                ? 'opacity-50 cursor-not-allowed'
                                : 'hover:bg-rf-raised cursor-pointer'
                            }`}
                          >
                            <span className="flex items-center justify-between gap-2">
                              <span className="flex items-baseline gap-2 min-w-0">
                                <span className={`text-xs font-bold ${isSelected ? 'text-rf-accent' : 'text-rf-ink'}`}>
                                  {option.label}
                                </span>
                                {option.badge && (
                                  <span className="text-[10px] font-medium text-rf-muted truncate">{option.badge}</span>
                                )}
                              </span>
                              <span className="w-4 shrink-0 text-rf-accent">
                                {isSelected && <Check className="w-4 h-4" aria-hidden="true" />}
                              </span>
                            </span>
                            <span className="mt-0.5 block text-[10px] leading-snug text-rf-muted">
                              {detail}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="mt-1 border-t border-rf-line px-2.5 pt-1.5 pb-0.5 text-[10px] text-rf-muted">
                      {effectiveMediaInfo?.height
                        ? `Source ${Math.round(effectiveMediaInfo.height)}p`
                        : 'Source resolution unknown'}
                      {' · '}
                      {isStreamConverted ? 'Converted stream' : 'Direct passthrough'}
                    </div>
                  </div>
                )}
              </div>

              {/* Rotate Video Button (Separate, just like YouTube) */}
              <button
                onClick={() => rotateVideo()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  rotateVideo((rotation - 90 + 360) % 360);
                }}
                className={`min-h-10 min-w-10 shrink-0 rounded-lg p-2 transition-colors flex items-center justify-center cursor-pointer ${
                  rotation !== 0
                    ? 'bg-rf-accent/10 text-rf-ink shadow-sm shadow-rf-accent/20'
                    : 'hover:bg-rf-ink/10 text-rf-muted hover:text-rf-ink'
                }`}
                aria-label={rotation !== 0 ? `Rotate video, currently ${rotation} degrees` : 'Rotate video'}
                title={
                  rotation !== 0
                    ? `Rotate Video (${rotation}°) - Click +90°, Right-click -90° (R)`
                    : 'Rotate Video (R)'
                }
              >
                <RotateCw className="w-5 h-5" />
              </button>

              {/* Fit / Fill Video Framing (hidden in the Android APK) */}
              {!isAndroidNativeApp && (
                <button
                  onClick={toggleVideoFit}
                  className={`min-h-10 shrink-0 rounded-lg px-2.5 py-2 text-[11px] font-bold uppercase tracking-wide transition-colors cursor-pointer ${
                    videoFit === 'cover'
                      ? 'bg-rf-accent/10 text-rf-ink shadow-sm shadow-rf-accent/20'
                      : 'hover:bg-rf-ink/10 text-rf-muted hover:text-rf-ink'
                  }`}
                  aria-label={
                    videoFit === 'contain'
                      ? 'Video framing: fit to screen with letterbox. Activate to fill the screen by cropping.'
                      : 'Video framing: fill screen by cropping. Activate to fit with letterbox.'
                  }
                  title={videoFit === 'contain' ? 'Fit (letterbox) — activate for Fill' : 'Fill (crop) — activate for Fit'}
                >
                  {videoFit === 'contain' ? 'Fit' : 'Fill'}
                </button>
              )}

              {/* Fullscreen Button */}
              <button
                data-tv-player-fullscreen="true"
                onClick={toggleFullscreen}
                className="min-h-10 min-w-10 shrink-0 rounded-lg p-2 hover:bg-rf-ink/10 transition-colors text-rf-muted hover:text-rf-ink cursor-pointer"
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                title={isFullscreen ? 'Exit Fullscreen (F)' : 'Fullscreen (F)'}
              >
                {isFullscreen ? <Minimize2 className="w-5 h-5" /> : <Maximize2 className="w-5 h-5" />}
              </button>
            </div>
          </div>
        </div>
      </div>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Isolated playback-clock subscribers.                                       */
/* These render independently at a bounded rate, so the player chrome, video  */
/* elements and menus never re-render just because the playhead advanced.     */
/* ------------------------------------------------------------------------- */

function ClockTimeText({ clock, duration }) {
  const time = usePlaybackClock(clock);
  return (
    <span>
      {formatDuration(time)} / {duration > 0 ? formatDuration(duration) : '--:--'}
    </span>
  );
}

function MiniProgressBar({ clock, duration }) {
  const time = usePlaybackClock(clock);
  const percent = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0;
  return (
    <div className="w-full h-1 bg-rf-surface">
      <div className="h-full bg-gradient-to-r from-rf-accent to-rf-accent/70" style={{ width: `${percent}%` }} />
    </div>
  );
}

function PlayerTimeLabel({ clock, duration }) {
  const time = usePlaybackClock(clock);
  return (
    <div className="text-xs text-rf-muted font-mono tabular-nums">
      {formatDuration(time)} / {duration > 0 ? formatDuration(duration) : '--:--'}
    </div>
  );
}

function PlayerTimeline({ clock, duration, onSeek }) {
  const time = usePlaybackClock(clock);
  const bufferedEnd = usePlaybackBuffer(clock);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState(0);
  const [hoverScrub, setHoverScrub] = useState(null);

  const displayTime = isScrubbing ? scrubTime : time;
  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (displayTime / duration) * 100)) : 0;
  const bufferedPercent = duration > 0 ? Math.min(100, Math.max(0, (bufferedEnd / duration) * 100)) : 0;

  const handleTimelineMouseMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !duration) return;
    const clientX = e.clientX ?? (e.touches && e.touches[0]?.clientX);
    if (clientX === undefined) return;
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    setHoverScrub({ time: fraction * duration, percent: fraction * 100 });
  };

  const handleSeekChange = (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isFinite(val)) return;
    setScrubTime(val);
    if (!isScrubbing) onSeek(val);
  };

  const handleSeekPointerDown = () => {
    setIsScrubbing(true);
    setScrubTime(time);
  };

  const handleSeekPointerUp = () => {
    if (isScrubbing) {
      setIsScrubbing(false);
      onSeek(scrubTime);
    }
  };

  return (
    <div
      className="relative flex items-center group cursor-pointer h-6 select-none"
      onMouseMove={handleTimelineMouseMove}
      onMouseLeave={() => setHoverScrub(null)}
    >
      {hoverScrub && duration > 0 && (
        <div
          className="absolute -top-7 -translate-x-1/2 px-2 py-0.5 rounded-md bg-rf-page/90 text-[11px] font-mono font-medium text-rf-ink border border-rf-line pointer-events-none z-30 tabular-nums"
          style={{ left: `${Math.max(4, Math.min(96, hoverScrub.percent))}%` }}
        >
          {formatDuration(hoverScrub.time)}
        </div>
      )}

      <div className="absolute w-full h-1.5 group-hover:h-2.5 bg-rf-ink/10 rounded-full overflow-hidden transition-all duration-150">
        <div className="h-full bg-rf-ink/20" style={{ width: `${bufferedPercent}%` }} />
      </div>
      <div
        className="absolute h-1.5 group-hover:h-2.5 bg-gradient-to-r from-rf-accent to-rf-accent/70 rounded-full pointer-events-none"
        style={{ width: `${progressPercent}%` }}
      />
      <div
        className={`absolute w-3.5 h-3.5 bg-rf-ink rounded-full shadow-md pointer-events-none -translate-x-1/2 transition-opacity duration-150 ${
          isScrubbing ? 'opacity-100 scale-110' : 'opacity-0 group-hover:opacity-100'
        }`}
        style={{ left: `${progressPercent}%` }}
      />
      <input
        type="range"
        min={0}
        max={duration || 100}
        step={0.1}
        value={displayTime}
        onPointerDown={handleSeekPointerDown}
        onChange={handleSeekChange}
        onPointerUp={handleSeekPointerUp}
        onKeyDown={(e) => {
          // The remote contract lets a range input keep Left/Right so the
          // timeline can seek instead of moving focus away mid-scrub.
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
          e.preventDefault();
          e.stopPropagation();
          if (!duration) return;
          const delta = e.key === 'ArrowRight' ? 10 : -10;
          onSeek(Math.min(duration, Math.max(0, time + delta)));
        }}
        className="absolute w-full h-full opacity-0 cursor-pointer z-20"
        aria-label="Seek slider"
        aria-valuetext={formatDuration(displayTime)}
      />
    </div>
  );
}

function SubtitleOverlay({ clock, cuesRef, activeTrack, offset, size, sizeClasses }) {
  const time = usePlaybackClock(clock);
  const [text, setText] = useState('');

  useEffect(() => {
    if (activeTrack === 'off') {
      if (text) setText('');
      return;
    }
    const cues = cuesRef.current || [];
    const effectiveTime = time + offset;
    const activeCue = cues.find((cue) => effectiveTime >= cue.start && effectiveTime <= cue.end);
    const next = activeCue ? activeCue.text : '';
    if (next !== text) setText(next);
  }, [time, offset, activeTrack, cuesRef, text]);

  if (!text) return null;

  return (
    <div className="player-subtitles absolute pointer-events-none flex justify-center text-center z-20">
      <div
        className={`bg-rf-page text-rf-ink rounded-xl max-w-3xl leading-snug tracking-wide border border-rf-line ${
          sizeClasses[size] || sizeClasses.medium
        }`}
      >
        {text.split('\n').map((line, idx) => (
          <div key={idx}>{line}</div>
        ))}
      </div>
    </div>
  );
}

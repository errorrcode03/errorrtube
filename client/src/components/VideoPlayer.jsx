import React, { useRef, useState, useEffect, useCallback } from 'react';
import { useDrive } from '../context/DriveContext';
import { getServerUrl, formatDuration, canDirectStream, needsVideoTranscode, buildStreamUrl } from '../utils/helpers';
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
  Tv,
  Check,
  Subtitles,
  Languages,
  Upload,
  X,
  Zap,
  SkipForward,
  Clock,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  RefreshCw
} from 'lucide-react';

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
    setIsPlayerMinimized
  } = useDrive();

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

  // Folder playlist next video detection with resilient fallback across sorted and raw file lists
  const effectiveFiles = (files && files.length > 0) ? files : (rawFiles || []);
  const currentIndex = effectiveFiles
    ? effectiveFiles.findIndex(f => f && (f.id === video.id || String(f.id) === String(video.id) || f.name === video.name))
    : -1;
  const nextVideo = (effectiveFiles && currentIndex >= 0 && currentIndex < effectiveFiles.length - 1)
    ? effectiveFiles[currentIndex + 1]
    : (effectiveFiles && effectiveFiles.length > 1 && currentIndex === effectiveFiles.length - 1 ? effectiveFiles[0] : null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(() => {
    const resumeProgress = watchHistory?.[video.id];
    return (resumeProgress && resumeProgress.currentTime > 5) ? resumeProgress.currentTime : 0;
  });
  const [duration, setDuration] = useState(() => {
    const rawDur = video.videoMediaMetadata?.durationMillis ? parseInt(video.videoMediaMetadata.durationMillis, 10) / 1000 : 0;
    return Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;
  });
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useState(1);
  const [audioBoost, setAudioBoost] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [isCursorVisible, setIsCursorVisible] = useState(true);
  const isCursorVisibleRef = useRef(true);
  const setCursorVisible = useCallback((visible) => {
    isCursorVisibleRef.current = visible;
    setIsCursorVisible(visible);
  }, []);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [playbackError, setPlaybackError] = useState(null);
  const [rippleSide, setRippleSide] = useState(null);
  const hasAutoResumedRef = useRef(false);
  const bufferingTimerRef = useRef(null);
  const stallRecoveryTimerRef = useRef(null);
  const stallRecoveryAttemptsRef = useRef(0);
  const pendingStreamRecoveryRef = useRef(null);
  const directStreamRecoveryAttemptsRef = useRef(0);
  const streamRetryNonceRef = useRef(0);

  const clearBuffering = useCallback(() => {
    if (bufferingTimerRef.current) {
      clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
    if (stallRecoveryTimerRef.current) {
      clearTimeout(stallRecoveryTimerRef.current);
      stallRecoveryTimerRef.current = null;
    }
    setIsLoading(false);
  }, []);

  const [showSubMenu, setShowSubMenu] = useState(false);
  const [subModalTab, setSubModalTab] = useState('subtitles');
  const [activeSubtitleTrack, setActiveSubtitleTrack] = useState('off');
  const [subtitleTracks, setSubtitleTracks] = useState([]);
  const [subtitleOffset, setSubtitleOffset] = useState(0);
  const [subtitleSize, setSubtitleSize] = useState('medium');
  const [audioTracks, setAudioTracks] = useState([]);

  // Intelligently default to 'direct' for MP4/WebM to eliminate FFmpeg buffering!
  const [selectedAudioTrack, setSelectedAudioTrack] = useState(() => {
    return canDirectStream(video) ? 'direct' : '0';
  });
  const activeAudioTrackRef = useRef(selectedAudioTrack);
  const manualAudioSelectionRef = useRef(null);
  const mediaInfoCacheRef = useRef(new Map());
  const mediaInfoRequestsRef = useRef(new Map());
  const [audioSeekOffset, setAudioSeekOffset] = useState(() => {
    const directPossible = canDirectStream(video);
    const resumeProgress = watchHistory?.[video.id];
    const initialResumeTime = (resumeProgress && resumeProgress.currentTime > 5) ? resumeProgress.currentTime : 0;
    return !directPossible ? initialResumeTime : 0;
  });
  const [audioDelay, setAudioDelay] = useState(0); // in seconds, e.g. 0.05 = +50ms, -0.05 = -50ms
  const [audioSyncToast, setAudioSyncToast] = useState(null);
  const audioSyncToastTimeout = useRef(null);
  const [rotation, setRotation] = useState(0); // 0, 90, 180, 270 degrees
  const [rotationToast, setRotationToast] = useState(null);
  const rotationToastTimeout = useRef(null);
  const [forceVideoTranscode, setForceVideoTranscode] = useState(false);
  const [detectedVideoTranscode, setDetectedVideoTranscode] = useState(() => needsVideoTranscode(video));
  const isVideoTranscodeActive = forceVideoTranscode || detectedVideoTranscode;
  const isStreamConverted = selectedAudioTrack !== 'direct' || isVideoTranscodeActive;
  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [currentSubtitleText, setCurrentSubtitleText] = useState('');
  const parsedCuesRef = useRef([]);

  // Smooth local timeline scrubbing & hover tooltip states
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState(0);
  const [hoverScrub, setHoverScrub] = useState(null); // { time: number, percent: number }

  // Autoplay countdown state & bulletproof trigger guard
  const [autoPlayCountdown, setAutoPlayCountdown] = useState(null);
  const autoPlayCountdownRef = useRef(null);
  const hasEndedTriggeredRef = useRef(false);
  const [autoplayMutedNotice, setAutoplayMutedNotice] = useState(false);

  // Reset audio delay, sync toast, rotation & warmup tracker when switching to a different video
  useEffect(() => {
    setAudioDelay(0);
    setAudioSyncToast(null);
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
      if (audioSyncToastTimeout.current) clearTimeout(audioSyncToastTimeout.current);
      if (rotationToastTimeout.current) clearTimeout(rotationToastTimeout.current);
      if (bufferingTimerRef.current) clearTimeout(bufferingTimerRef.current);
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        try {
          audioContextRef.current.close().catch(() => {});
        } catch {}
      }
    };
  }, []);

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

  const attachAudioBoost = useCallback((mediaEl, boostMultiplier) => {
    if (!mediaEl || boostMultiplier <= 1) return;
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
      gainNodeRef.current.gain.value = boostMultiplier;

      if (!mediaSourceNodesRef.current.has(mediaEl)) {
        const source = audioContextRef.current.createMediaElementSource(mediaEl);
        source.connect(gainNodeRef.current);
        mediaSourceNodesRef.current.set(mediaEl, source);
      }
    } catch (err) {
      console.warn('AudioContext boost setup error:', err.message);
    }
  }, []);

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

  const buildStreamUrlForCurrent = useCallback((track = selectedAudioTrack, ss = audioSeekOffset, boostVal = audioBoost, delayVal = audioDelay, transcodeVid = isVideoTranscodeActive) => {
    return buildStreamUrl(video, {
      track,
      ss,
      boostVal,
      delayVal,
      transcodeVid
    });
  }, [video, selectedAudioTrack, audioSeekOffset, audioBoost, audioDelay, isVideoTranscodeActive]);

  const [currentStreamUrl, setCurrentStreamUrl] = useState(() => {
    const directPossible = canDirectStream(video);
    const resumeProgress = watchHistory?.[video.id];
    const initialResumeTime = (resumeProgress && resumeProgress.currentTime > 5) ? resumeProgress.currentTime : 0;
    const initialTrack = directPossible ? 'direct' : '0';
    return buildStreamUrl(video, {
      track: initialTrack,
      ss: !directPossible ? initialResumeTime : 0,
      boostVal: 1,
      delayVal: 0,
      transcodeVid: needsVideoTranscode(video)
    });
  });

  const fetchMediaInfo = useCallback(async (targetVideo) => {
    if (!targetVideo?.id) return null;
    if (mediaInfoCacheRef.current.has(targetVideo.id)) {
      return mediaInfoCacheRef.current.get(targetVideo.id);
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
    stallRecoveryTimerRef.current = null;
    stallRecoveryAttemptsRef.current = 0;
    setAutoPlayCountdown(null);
    hasEndedTriggeredRef.current = false;
    hasRetriedTokenRef.current = false;
    setAudioDelay(0);
    setAudioSyncToast(null);
    setRotation(0);
    setRotationToast(null);
    setBufferedEnd(0);
    setPlaybackError(null);
    setAutoplayMutedNotice(false);

    const rawMetaDur = video.videoMediaMetadata?.durationMillis
      ? parseInt(video.videoMediaMetadata.durationMillis, 10) / 1000
      : 0;
    const metaDur = Number.isFinite(rawMetaDur) && rawMetaDur > 0 ? rawMetaDur : 0;
    setDuration(metaDur);

    const resumeProgress = watchHistoryRef.current?.[video.id];
    const initialResumeTime = (resumeProgress && resumeProgress.currentTime > 5 && (!metaDur || resumeProgress.currentTime < metaDur - 10))
      ? resumeProgress.currentTime
      : 0;

    const directPossible = canDirectStream(video);
    const transcodeNeeded = needsVideoTranscode(video);
    setDetectedVideoTranscode(transcodeNeeded);
    setAudioTracks([]);
    const initialTrack = directPossible ? 'direct' : '0';
    activeAudioTrackRef.current = initialTrack;
    manualAudioSelectionRef.current = null;
    setSelectedAudioTrack(initialTrack);

    if (initialResumeTime > 0) {
      hasAutoResumedRef.current = true;
      setCurrentTime(initialResumeTime);
      setAudioSeekOffset(!directPossible ? initialResumeTime : 0);
    } else {
      hasAutoResumedRef.current = false;
      setCurrentTime(0);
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
    const newStreamUrl = buildStreamUrl(video, {
      track: initialTrack,
      ss: !directPossible ? initialResumeTime : 0,
      boostVal: 1,
      delayVal: 0,
      transcodeVid: transcodeNeeded
    });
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
      activeEl.src = newStreamUrl;
      activeEl.currentTime = 0;
      activeEl.load();
      safePlay(activeEl);
    }
  }, [video.id, video.name, safePlay, getActiveElement, getStandbyElement]);

  // Proactively pre-probe the next video's audio tracks & media info in the background
  useEffect(() => {
    if (!nextVideo?.id) return;
    fetchMediaInfo(nextVideo).catch(() => {});
  }, [nextVideo, fetchMediaInfo]);

  // Fetch real detected multi-audio tracks from backend
  useEffect(() => {
    let isCancelled = false;
    const fetchAudio = async () => {
      try {
        const data = await fetchMediaInfo(video);
        if (isCancelled) return;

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
        const probedAudioTracks = Array.isArray(data.audioTracks) ? data.audioTracks : [];
        if (probedAudioTracks.length > 0) {
          const list = probedAudioTracks.map((t, index) => {
            const trackIndex = Number.isInteger(t.trackIndex) ? t.trackIndex : index;
            return {
              id: trackIndex.toString(),
              trackIndex,
              label: t.label || `Track ${trackIndex + 1}`,
              lang: t.lang || 'und',
              isConverter: true
            };
          });
          list.push({
            id: 'direct',
            trackIndex: null,
            label: 'Direct Stream (Original Unmodified Stream)',
            lang: 'orig',
            isConverter: false
          });
          setAudioTracks(list);
        }

        const hasReliableProbe = Boolean(data.videoCodec && data.videoCodec !== 'unknown');
        const canDirect = data.needsVideoTranscode
          ? false
          : (hasReliableProbe && typeof data.canDirectStream === 'boolean'
            ? data.canDirectStream
            : canDirectStream(video.name));
        if (!canDirect && activeAudioTrackRef.current === 'direct' && manualAudioSelectionRef.current?.videoId !== video.id) {
          const converterTrack = probedAudioTracks[0]?.trackIndex?.toString() || '0';
          const activeEl = getActiveElement();
          const resumeAt = Number.isFinite(activeEl?.currentTime) ? activeEl.currentTime : 0;
          const transcodeVideo = data.needsVideoTranscode === true || needsVideoTranscode(video.name);
          const streamUrl = buildStreamUrl(video, {
            track: converterTrack,
            ss: resumeAt,
            boostVal: audioBoost,
            delayVal: audioDelay,
            transcodeVid: transcodeVideo
          });

          activeAudioTrackRef.current = converterTrack;
          setSelectedAudioTrack(converterTrack);
          setAudioSeekOffset(resumeAt);
          setIsLoading(true);
          setCurrentStreamUrl(streamUrl);
          if (activeEl) {
            activeEl.pause();
            activeEl.src = streamUrl;
            activeEl.currentTime = 0;
            activeEl.load();
            safePlay(activeEl);
          }
        }
      } catch (err) {
        console.warn('Could not fetch audio tracks:', err);
      }
    };
    fetchAudio();
    return () => { isCancelled = true; };
  }, [video, audioBoost, audioDelay, fetchMediaInfo, safePlay, getActiveElement]);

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

  useEffect(() => {
    if (activeSubtitleTrack === 'off' || parsedCuesRef.current.length === 0) {
      if (currentSubtitleText) setCurrentSubtitleText('');
      return;
    }

    const effectiveTime = currentTime + subtitleOffset;
    const activeCue = parsedCuesRef.current.find(
      cue => effectiveTime >= cue.start && effectiveTime <= cue.end
    );

    if (activeCue) {
      setCurrentSubtitleText(activeCue.text);
    } else {
      if (currentSubtitleText) setCurrentSubtitleText('');
    }
  }, [currentTime, subtitleOffset, activeSubtitleTrack, currentSubtitleText]);

  // Next-video warmup coordinator
  const armWarmup = useCallback(async (targetNextVideo) => {
    if (!targetNextVideo || !targetNextVideo.id || !autoPlayNext) return;
    if (warmupAttemptedForRef.current === targetNextVideo.id) return;
    if (warmupStateRef.current && warmupStateRef.current.videoId === targetNextVideo.id) return;

    warmupAttemptedForRef.current = targetNextVideo.id;

    // Mobile / variable network optimization: do not compete with active video on slow/metered connections
    if (typeof navigator !== 'undefined' && navigator.connection) {
      const conn = navigator.connection;
      if (conn.saveData || conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g') {
        console.log('[Warmup] Metered or low-throughput network detected; reserving bandwidth for active playback.');
        return;
      }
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

    const transcodeNeeded = needsVideoTranscode(targetNextVideo) || mediaInfo?.needsVideoTranscode === true;
    const hasReliableProbe = Boolean(mediaInfo?.videoCodec && mediaInfo.videoCodec !== 'unknown');
    const directPossible = canDirectStream(targetNextVideo) && !transcodeNeeded &&
      !(hasReliableProbe && mediaInfo?.canDirectStream === false);
    const initialTrack = directPossible ? 'direct' : '0';

    const resumeProgress = watchHistoryRef.current?.[targetNextVideo.id];
    const rawMetaDur = targetNextVideo.videoMediaMetadata?.durationMillis
      ? parseInt(targetNextVideo.videoMediaMetadata.durationMillis, 10) / 1000
      : 0;
    const initialResumeTime = (resumeProgress && resumeProgress.currentTime > 5 && (!rawMetaDur || resumeProgress.currentTime < rawMetaDur - 10))
      ? resumeProgress.currentTime
      : 0;

    const isConverted = !directPossible || transcodeNeeded;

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

    const nextUrl = buildStreamUrl(targetNextVideo, {
      track: initialTrack,
      ss: isConverted ? initialResumeTime : 0,
      boostVal: 1,
      delayVal: 0,
      transcodeVid: transcodeNeeded,
      isWarmup: isConverted
    });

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
  }, [autoPlayNext, getStandbyElement, fetchMediaInfo]);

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
  }, [getStandbyElement, getActiveElement, isMuted, volume, safePlay, clearBuffering, audioBoost, attachAudioBoost, setActiveVideo]);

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

  const performSeek = useCallback((targetTime) => {
    const maxDur = duration || 10000;
    const safeTime = Number.isFinite(targetTime) ? targetTime : 0;
    const clampedTime = Math.max(0, Math.min(maxDur, safeTime));
    pendingStreamRecoveryRef.current = null;
    if (stallRecoveryTimerRef.current) {
      clearTimeout(stallRecoveryTimerRef.current);
      stallRecoveryTimerRef.current = null;
    }
    stallRecoveryAttemptsRef.current = 0;
    setCurrentTime(clampedTime);
    setScrubTime(clampedTime);

    const activeEl = getActiveElement();
    if (activeEl) {
      const attempts = playAttemptByElementRef.current;
      attempts.set(activeEl, (attempts.get(activeEl) || 0) + 1);
    }

    if (!isStreamConverted) {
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
      setAudioSeekOffset(roundedTime);
      const newUrl = buildStreamUrlForCurrent(selectedAudioTrack, roundedTime, audioBoost, audioDelay);
      setCurrentStreamUrl(newUrl);
      if (activeEl) {
        activeEl.src = newUrl;
        activeEl.currentTime = 0;
        safePlay(activeEl);
      }
    }
  }, [duration, selectedAudioTrack, isStreamConverted, audioBoost, audioDelay, buildStreamUrlForCurrent, safePlay, getActiveElement]);

  const switchAudioTrack = (trackId) => {
    const current = currentTime;
    pendingStreamRecoveryRef.current = null;
    activeAudioTrackRef.current = trackId;
    manualAudioSelectionRef.current = { videoId: video.id, trackId };
    setSelectedAudioTrack(trackId);
    const activeEl = getActiveElement();

    if (trackId === 'direct' && !isVideoTranscodeActive) {
      setAudioSeekOffset(0);
      const newUrl = buildStreamUrlForCurrent('direct', 0, 1, 0);
      setCurrentStreamUrl(newUrl);
      if (activeEl) {
        activeEl.src = newUrl;
        activeEl.currentTime = current;
        safePlay(activeEl);
      }
    } else {
      setAudioSeekOffset(current);
      const newUrl = buildStreamUrlForCurrent(trackId, current, audioBoost, audioDelay);
      setCurrentStreamUrl(newUrl);
      if (activeEl) {
        activeEl.src = newUrl;
        activeEl.currentTime = 0;
        safePlay(activeEl);
      }
    }
  };

  const handleRetryPlayback = useCallback(() => {
    setPlaybackError(null);
    setIsLoading(true);
    pendingStreamRecoveryRef.current = null;
    stallRecoveryAttemptsRef.current = 0;
    directStreamRecoveryAttemptsRef.current = 0;
    hasRetriedTokenRef.current = false;
    const initialTrack = selectedAudioTrack === 'direct' && (forceVideoTranscode || detectedVideoTranscode)
      ? '0'
      : selectedAudioTrack;
    const needsConversion = initialTrack !== 'direct' || forceVideoTranscode || detectedVideoTranscode;
    activeAudioTrackRef.current = initialTrack;
    setSelectedAudioTrack(initialTrack);
    setAudioSeekOffset(needsConversion ? currentTime : 0);
    const url = buildStreamUrlForCurrent(
      initialTrack,
      needsConversion ? currentTime : 0,
      audioBoost,
      audioDelay,
      forceVideoTranscode || detectedVideoTranscode
    );
    setCurrentStreamUrl(url);
    const activeEl = getActiveElement();
    if (activeEl) {
      activeEl.src = url;
      activeEl.load();
      safePlay(activeEl);
    }
  }, [buildStreamUrlForCurrent, currentTime, audioBoost, audioDelay, forceVideoTranscode, detectedVideoTranscode, selectedAudioTrack, safePlay, getActiveElement]);

  const handleForceTranscodeRetry = useCallback(() => {
    setPlaybackError(null);
    setIsLoading(true);
    pendingStreamRecoveryRef.current = null;
    setForceVideoTranscode(true);
    const fallbackTrack = selectedAudioTrack === 'direct' ? '0' : selectedAudioTrack;
    activeAudioTrackRef.current = fallbackTrack;
    setSelectedAudioTrack(fallbackTrack);
    setAudioSeekOffset(currentTime);
    const url = buildStreamUrlForCurrent(fallbackTrack, currentTime, audioBoost, audioDelay, true);
    setCurrentStreamUrl(url);
    const activeEl = getActiveElement();
    if (activeEl) {
      activeEl.src = url;
      activeEl.load();
      safePlay(activeEl);
    }
  }, [buildStreamUrlForCurrent, currentTime, audioBoost, audioDelay, selectedAudioTrack, safePlay, getActiveElement]);

  const handleVideoError = async (e) => {
    console.warn('Video element reported error event:', e);
    pendingStreamRecoveryRef.current = null;
    const activeEl = getActiveElement();

    // A denied browser media request cannot be repaired by switching codecs or
    // retrying FFmpeg. Probe with same-origin credentials and stop the spinner.
    try {
      const authProbe = await fetch(currentStreamUrl, { method: 'HEAD', credentials: 'same-origin' });
      if (authProbe.status === 401) {
        const problem = await authProbe.json().catch(() => ({}));
        const pairingRequired = problem.code === 'DEVICE_PAIRING_REQUIRED';
        setIsLoading(false);
        setIsPlaying(false);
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
        setPlaybackError({ title: 'Access forbidden', message: 'The server or Google Drive denied this request. Check the access policy and Drive sharing permissions.', code: 'HTTP_403', status: 403, canRetry: true });
        return;
      }
    } catch {
      // Continue existing decoder/network recovery; the browser may have
      // aborted before an HTTP response was available.
    }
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
      pendingStreamRecoveryRef.current = { videoId: video.id, position: Math.max(0, currentTime) };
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

    if (selectedAudioTrack === 'direct') {
      console.log('Direct stream error encountered, auto-recovering with universal audio converter...');
      switchAudioTrack('0');
      return;
    }

    if (!forceVideoTranscode) {
      console.log('Video decode issue detected, enabling hardware video transcoder fallback...');
      setForceVideoTranscode(true);
      const curr = currentTime;
      const newUrl = buildStreamUrlForCurrent(selectedAudioTrack, curr, audioBoost, audioDelay, true);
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

    try {
      const probeRes = await fetch(currentStreamUrl, { method: 'HEAD', credentials: 'same-origin' });
      httpStatus = probeRes.status;

      if (httpStatus === 401) {
        errTitle = 'Authentication Required';
        errMessage = 'Host PC is not logged into Google Drive or mobile device pairing has expired. Please pair your phone or log in on PC.';
      } else if (httpStatus === 403) {
        errTitle = 'Access Forbidden (403)';
        errMessage = 'Google Drive refused access to this file. Check sharing permissions or Google Cloud API quota.';
      } else if (httpStatus === 404) {
        errTitle = 'Video Not Found (404)';
        errMessage = 'The requested video file was not found on Google Drive or upstream server.';
      } else if (httpStatus === 429) {
        errTitle = 'Rate Limit Exceeded (429)';
        errMessage = 'Google Drive streaming rate limit reached. Please wait a minute and retry.';
      } else if (httpStatus === 502 || httpStatus === 503) {
        errTitle = 'Server Busy (503)';
        errMessage = 'Transcoder capacity reached or upstream stream failed. Try direct stream or retry shortly.';
      } else if (httpStatus >= 500) {
        errTitle = 'Server Error (500)';
        errMessage = 'Host PC server encountered an error while processing the stream.';
      }
    } catch {
      errMessage = 'Cannot connect to errorrTube host server. Verify Wi-Fi or Tailscale connection.';
    }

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
      code: mediaErrCode || (httpStatus ? `HTTP_${httpStatus}` : 'ERR_NETWORK'),
      status: httpStatus,
      canRetry: true
    });
  };

  const applyAudioBoost = (boostMultiplier) => {
    setAudioBoost(boostMultiplier);
    const activeEl = getActiveElement();
    if (!activeEl) return;

    if (isStreamConverted) {
      const curr = currentTime;
      setAudioSeekOffset(curr);
      const newUrl = buildStreamUrlForCurrent(selectedAudioTrack, curr, boostMultiplier, audioDelay);
      setCurrentStreamUrl(newUrl);
      activeEl.src = newUrl;
      activeEl.currentTime = 0;
      activeEl.play().catch(() => {});
    } else {
      attachAudioBoost(activeEl, boostMultiplier);
    }
  };

  const applyAudioDelay = useCallback((newDelaySec) => {
    const clamped = Math.max(-2, Math.min(2, newDelaySec));
    const rounded = parseFloat(clamped.toFixed(2));
    setAudioDelay(rounded);

    const ms = Math.round(rounded * 1000);
    const label = ms === 0
      ? 'Audio Sync: 0ms (In Sync)'
      : (ms > 0 ? `Audio Sync: +${ms}ms (Delayed)` : `Audio Sync: ${ms}ms (Advanced)`);
    setAudioSyncToast(label);
    if (audioSyncToastTimeout.current) clearTimeout(audioSyncToastTimeout.current);
    audioSyncToastTimeout.current = setTimeout(() => setAudioSyncToast(null), 1800);

    const activeEl = getActiveElement();
    if (!activeEl) return;

    if (isStreamConverted) {
      const curr = currentTime;
      setAudioSeekOffset(curr);
      const newUrl = buildStreamUrlForCurrent(selectedAudioTrack, curr, audioBoost, rounded);
      setCurrentStreamUrl(newUrl);
      activeEl.src = newUrl;
      activeEl.currentTime = 0;
      activeEl.play().catch(() => {});
    }
  }, [currentTime, selectedAudioTrack, isStreamConverted, audioBoost, buildStreamUrlForCurrent, getActiveElement]);

  const resetControlsTimeout = useCallback(() => {
    setShowControls(true);
    if (isFullscreen) setCursorVisible(true);
    if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
    hideControlsTimeout.current = setTimeout(() => {
      const activeEl = getActiveElement();
      if (activeEl && !activeEl.paused && !showSubMenu && !showSpeedMenu) {
        setShowControls(false);
        setShowSpeedMenu(false);
        if (isFullscreen) setCursorVisible(false);
      }
    }, 3200);
  }, [showSubMenu, showSpeedMenu, getActiveElement, isFullscreen, setCursorVisible]);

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
      warmupStateRef.current = null;
    };
  }, []);

  const handleLoadedMetadata = (e) => {
    const activeEl = e?.currentTarget || getActiveElement();
    if (!activeEl) return;

    const rawMetaDur = video.videoMediaMetadata?.durationMillis
      ? parseInt(video.videoMediaMetadata.durationMillis, 10) / 1000
      : null;
    const metaDur = (Number.isFinite(rawMetaDur) && rawMetaDur > 0) ? rawMetaDur : null;

    const rawVideoDur = activeEl.duration;
    const isConvertedStream = selectedAudioTrack !== 'direct' || isVideoTranscodeActive;
    const isValidMediaDur = Number.isFinite(rawVideoDur) && rawVideoDur > 0 &&
      (!isConvertedStream || rawVideoDur > 10);

    const totalDur = metaDur || (duration > 0 ? duration : (isValidMediaDur ? rawVideoDur : 0));
    if (totalDur > 0) {
      setDuration(totalDur);
    }
    clearBuffering();

    // Explicitly unmute to guarantee audio plays
    activeEl.muted = isMuted;
    activeEl.volume = isMuted ? 0 : volume;

    const pendingRecovery = pendingStreamRecoveryRef.current;
    if (pendingRecovery?.videoId === video.id && !isStreamConverted) {
      pendingStreamRecoveryRef.current = null;
      hasAutoResumedRef.current = true;
      const recoveryPosition = Math.min(
        Math.max(0, pendingRecovery.position),
        Number.isFinite(rawVideoDur) && rawVideoDur > 0 ? Math.max(0, rawVideoDur - 0.2) : pendingRecovery.position
      );
      activeEl.currentTime = recoveryPosition;
      safePlay(activeEl);
      return;
    }

    if (!hasAutoResumedRef.current && previousProgress && previousProgress.currentTime > 5 && totalDur > 0 && previousProgress.currentTime < totalDur - 10) {
      hasAutoResumedRef.current = true;
      if (!isStreamConverted) {
        activeEl.currentTime = previousProgress.currentTime;
      } else {
        performSeek(previousProgress.currentTime);
      }
      safePlay(activeEl);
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
      setBufferedEnd(isStreamConverted ? (audioSeekOffset + currentBuffEnd) : currentBuffEnd);
    } catch {}
  }, [isStreamConverted, audioSeekOffset, getActiveElement]);

  const handleWaiting = useCallback(() => {
    const activeEl = getActiveElement();
    // Do not trigger buffering or recovery if video element is intentionally paused!
    if (!activeEl || activeEl.paused) {
      clearBuffering();
      return;
    }

    const rawCurr = activeEl.currentTime;
    const effectiveCurr = isStreamConverted ? (audioSeekOffset + rawCurr) : rawCurr;
    if (duration > 0 && effectiveCurr >= duration - 2.5) {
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
    bufferingTimerRef.current = setTimeout(() => {
      const curEl = getActiveElement();
      if (curEl && !curEl.paused && curEl.readyState < 3) {
        setIsLoading(true);
      }
    }, 300);

    const shouldRecoverStream = activeEl && !activeEl.paused;
    if (shouldRecoverStream && !stallRecoveryTimerRef.current) {
      const stalledAt = activeEl.currentTime;
      const currentAttempt = stallRecoveryAttemptsRef.current;
      const stallDelay = Math.min(10000, 3500 + currentAttempt * 2500);

      stallRecoveryTimerRef.current = setTimeout(() => {
        stallRecoveryTimerRef.current = null;
        const currentEl = getActiveElement();
        if (!currentEl || currentEl.paused || currentEl.readyState >= 3 || Math.abs(currentEl.currentTime - stalledAt) > 0.5) {
          return;
        }

        const rawTime = currentEl.currentTime;
        const position = isStreamConverted ? audioSeekOffset + rawTime : rawTime;
        updateWatchHistory(video.id, position, duration);

        if (stallRecoveryAttemptsRef.current >= 3) {
          currentEl.pause();
          setPlaybackError({
            title: 'Playback Stalled',
            message: 'The video stream stopped sending data after several reconnect attempts. Your playback position is saved; click Reconnect to resume.',
            code: 'STREAM_STALLED',
            status: 0,
            canRetry: true
          });
          setIsLoading(false);
          return;
        }

        stallRecoveryAttemptsRef.current += 1;
        const retryPosition = duration > 1 ? Math.min(position + 0.15, duration - 0.2) : position + 0.15;
        console.warn(`[Playback] Stream stalled; reconnecting at position ${retryPosition.toFixed(2)}s (attempt ${stallRecoveryAttemptsRef.current}/3).`);
        setIsLoading(true);
        if (!isStreamConverted) {
          // A playhead nudge can keep a hung HTTP request alive. Change the URL
          // so the browser opens a fresh byte-range request, then restore time
          // as soon as the new source exposes its metadata.
          const recoveryTime = Math.max(0, retryPosition);
          const retryUrl = new URL(currentStreamUrl, window.location.href);
          directStreamRecoveryAttemptsRef.current += 1;
          streamRetryNonceRef.current += 1;
          retryUrl.searchParams.set('_streamRetry', String(streamRetryNonceRef.current));
          pendingStreamRecoveryRef.current = { videoId: video.id, position: recoveryTime };
          const freshUrl = retryUrl.toString();
          setCurrentStreamUrl(freshUrl);
          currentEl.pause();
          currentEl.src = freshUrl;
          currentEl.load();
          safePlay(currentEl);
        } else {
          performSeek(Math.max(0, retryPosition));
        }
      }, stallDelay);
    }
  }, [isStreamConverted, audioSeekOffset, duration, triggerVideoEnded, clearBuffering, getActiveElement, updateWatchHistory, video.id, performSeek, currentStreamUrl, safePlay]);

  const handleTimeUpdate = () => {
    const activeEl = getActiveElement();
    if (!activeEl) return;
    const rawCurr = activeEl.currentTime;
    const effectiveCurr = isStreamConverted ? (audioSeekOffset + rawCurr) : rawCurr;
    setCurrentTime(effectiveCurr);

    // If time is actively progressing and video is not paused, buffering is definitively NOT active!
    if (isLoading && !activeEl.paused && activeEl.readyState >= 2) {
      clearBuffering();
    }

    updateBufferedRange();

    // Warm the next stream near the end, including converted streams when capacity allows.
    if (nextVideo && autoPlayNext && duration > 0 && effectiveCurr >= duration - 15) {
      armWarmup(nextVideo);
    }

    if (duration > 0) {
      const isConvertedStream = isStreamConverted;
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
      if (!videoRef.current) return;
      const rawCurr = videoRef.current.currentTime;
      const effectiveCurr = isStreamConverted ? (audioSeekOffset + rawCurr) : rawCurr;
      if (effectiveCurr >= duration - 1.2) {
        triggerVideoEnded();
      }
    }, 500);
    return () => clearInterval(interval);
  }, [isPlaying, duration, isStreamConverted, audioSeekOffset, triggerVideoEnded]);

  const togglePlay = useCallback(() => {
    if (!videoRef.current) return;
    const attempts = playAttemptByElementRef.current;
    attempts.set(videoRef.current, (attempts.get(videoRef.current) || 0) + 1);
    if (videoRef.current.paused) {
      const targetVolume = volume > 0 ? volume : 1;
      videoRef.current.muted = false;
      videoRef.current.volume = targetVolume;
      setIsMuted(false);
      setVolume(targetVolume);
      videoRef.current.play().catch(() => {});
      setIsPlaying(true);
    } else {
      videoRef.current.pause();
      setIsPlaying(false);
      clearBuffering();
      setShowControls(true);
    }
  }, [volume, clearBuffering]);

  const seekRelative = useCallback((deltaSeconds, side) => {
    const target = currentTime + deltaSeconds;
    performSeek(target);
    resetControlsTimeout();

    if (side) {
      setRippleSide(side);
      setTimeout(() => setRippleSide(null), 500);
    }
  }, [currentTime, performSeek, resetControlsTimeout]);

  const handleSeekPointerDown = () => {
    setIsScrubbing(true);
    setScrubTime(currentTime);
  };

  const handleSeekChange = (e) => {
    const val = parseFloat(e.target.value);
    if (!Number.isFinite(val)) return;
    setScrubTime(val);
    if (!isScrubbing) {
      performSeek(val);
    }
  };

  const handleSeekPointerUp = () => {
    if (isScrubbing) {
      setIsScrubbing(false);
      performSeek(scrubTime);
    }
  };

  const handleTimelineMouseMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !duration) return;
    const clientX = e.clientX ?? (e.touches && e.touches[0]?.clientX);
    if (clientX === undefined) return;
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    setHoverScrub({
      time: fraction * duration,
      percent: fraction * 100
    });
  };

  const handleTimelineMouseLeave = () => {
    setHoverScrub(null);
  };

  const handleVolumeChange = (e) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
      setIsMuted(val === 0);
    }
  };

  const toggleMute = useCallback(() => {
    if (!videoRef.current) return;
    const newMuted = !isMuted;
    videoRef.current.muted = newMuted;
    setIsMuted(newMuted);
    if (newMuted) {
      setVolume(0);
    } else {
      setVolume(1);
      videoRef.current.volume = 1;
    }
  }, [isMuted]);

  const changeSpeed = (speed) => {
    if (!videoRef.current) return;
    videoRef.current.playbackRate = speed;
    setPlaybackSpeed(speed);
    setShowSpeedMenu(false);
  };

  const togglePictureInPicture = async () => {
    if (!videoRef.current) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (document.pictureInPictureEnabled) {
        await videoRef.current.requestPictureInPicture();
      }
    } catch (e) {
      console.warn('PiP error:', e.message);
    }
  };

  const enterFullscreen = useCallback(async () => {
    if (!containerRef.current) return;
    try {
      if (containerRef.current.requestFullscreen) {
        await containerRef.current.requestFullscreen();
      } else if (containerRef.current.webkitRequestFullscreen) {
        await containerRef.current.webkitRequestFullscreen();
      } else if (videoRef.current?.webkitEnterFullscreen) {
        videoRef.current.webkitEnterFullscreen();
      }
      setIsFullscreen(true);
      setCursorVisible(false);
      setShowControls(false);
    } catch (err) {
      console.warn('Fullscreen failed:', err);
    }
  }, [setCursorVisible]);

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
      setCursorVisible(true);
    } catch (err) {
      console.warn('Exit fullscreen failed:', err);
    }
  }, [setCursorVisible]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement || document.webkitFullscreenElement || isFullscreen) {
      exitFullscreen();
    } else {
      enterFullscreen();
    }
  }, [isFullscreen, enterFullscreen, exitFullscreen]);

  const lastTapRef = useRef({ time: 0, x: 0 });
  const touchStartRef = useRef({ x: 0, y: 0, time: 0 });
  const lastScreenClickTimeRef = useRef(0);
  const lastTouchTimeRef = useRef(0);
  const lastMousePosRef = useRef({ x: 0, y: 0 });

  const handleScreenToggle = useCallback(() => {
    if (isPlayerMinimized) return;
    lastScreenClickTimeRef.current = Date.now();
    setShowControls(prev => {
      const next = !prev;
      if (next) {
        resetControlsTimeout();
        if (isFullscreen) setCursorVisible(true);
      } else {
        if (hideControlsTimeout.current) clearTimeout(hideControlsTimeout.current);
        setShowSpeedMenu(false);
        setShowSubMenu(false);
        if (isFullscreen) setCursorVisible(false);
      }
      return next;
    });
  }, [isPlayerMinimized, resetControlsTimeout, isFullscreen, setCursorVisible]);

  const handleScreenClick = (e) => {
    if (autoplayMutedNotice) {
      dismissMutedNoticeAndUnmute();
      return;
    }
    if (isPlayerMinimized) return;
    if (Date.now() - lastTouchTimeRef.current < 600) return;
    if (e && e.target && (e.target.closest('button') || e.target.closest('input') || e.target.closest('.interactive-control'))) {
      if (isFullscreen) {
        setCursorVisible(true);
        resetControlsTimeout();
      }
      return;
    }

    // In fullscreen mode, if the cursor was vanished, clicking ("reclick") immediately makes it visible
    if (isFullscreen && !isCursorVisibleRef.current) {
      setCursorVisible(true);
      setShowControls(true);
      resetControlsTimeout();
      return;
    }

    handleScreenToggle();
  };

  const handleMouseMove = (e) => {
    if (isPlayerMinimized) return;
    if (isFullscreen && !isCursorVisibleRef.current) {
      setCursorVisible(true);
    }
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
    const touch = e.touches[0];
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, time: Date.now() };
  };

  const handleTouchEnd = (e) => {
    lastTouchTimeRef.current = Date.now();
    const now = Date.now();
    const touch = e.changedTouches[0];
    const diffY = touch.clientY - touchStartRef.current.y;
    const diffX = touch.clientX - touchStartRef.current.x;

    // YouTube-style Swipe UP gesture: Enter Fullscreen & Landscape
    if (diffY < -60 && Math.abs(diffY) > Math.abs(diffX) * 1.3 && !isFullscreen) {
      enterFullscreen();
      return;
    }

    // YouTube-style Swipe DOWN gesture:
    // If in fullscreen -> exit fullscreen back to portrait
    // If NOT in fullscreen -> minimize into Mini Player
    if (diffY > 60 && Math.abs(diffY) > Math.abs(diffX) * 1.3) {
      if (document.fullscreenElement || isFullscreen) {
        exitFullscreen();
      } else {
        setIsPlayerMinimized(true);
      }
      return;
    }

    if (e.target.closest('button') || e.target.closest('input')) {
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = touch.clientX - rect.left;
    const isLeft = clickX < rect.width / 2;

    const timeDiff = now - lastTapRef.current.time;
    if (timeDiff < 300) {
      if (isLeft) {
        seekRelative(-10, 'left');
      } else {
        seekRelative(10, 'right');
      }
    } else {
      handleScreenToggle();
    }

    lastTapRef.current = { time: now, x: clickX };
  };

  // Intercept Browser & Android Back Button so pressing back exits the video directly back to the gallery
  useEffect(() => {
    window.history.pushState({ modal: 'videoPlayer', videoId: video.id }, '', '#player');

    const handlePopState = () => {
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
  }, [onClose, isFullscreen, exitFullscreen]);

  useEffect(() => {
    window.history.replaceState({ modal: 'videoPlayer', videoId: video.id }, '', '#player');
  }, [video.id]);

  const handleClose = useCallback(() => {
    if (videoRef.current && duration > 0) {
      const isConvertedStream = isStreamConverted;
      if (!isConvertedStream || duration > 10) {
        const rawCurr = videoRef.current.currentTime;
        const effectiveCurr = isStreamConverted ? (audioSeekOffset + rawCurr) : rawCurr;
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
  }, [onClose, isFullscreen, exitFullscreen, duration, isStreamConverted, audioSeekOffset, updateWatchHistory, video.id]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (!e.target || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName) || e.target.isContentEditable) return;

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
        case 'ArrowUp':
          e.preventDefault();
          if (videoRef.current) {
            const newVol = Math.min(1, volume + 0.1);
            videoRef.current.volume = newVol;
            setVolume(newVol);
          }
          break;
        case 'ArrowDown':
          e.preventDefault();
          if (videoRef.current) {
            const newVol = Math.max(0, volume - 0.1);
            videoRef.current.volume = newVol;
            setVolume(newVol);
          }
          break;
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
        case '[':
          e.preventDefault();
          applyAudioDelay(audioDelay - 0.05);
          break;
        case ']':
          e.preventDefault();
          applyAudioDelay(audioDelay + 0.05);
          break;
        case 'Escape':
          if (showSubMenu) {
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
  }, [volume, isFullscreen, showSubMenu, nextVideo, autoPlayNext, toggleAutoPlayNext, setIsPlayerMinimized, handlePlayNext, handleClose, resetControlsTimeout, toggleFullscreen, exitFullscreen, audioDelay, applyAudioDelay, togglePlay, seekRelative, rotateVideo, toggleMute, subtitleTracks, activeSubtitleTrack, toggleCaptions]);

  useEffect(() => {
    const onFsChange = () => {
      const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      setIsFullscreen(isFs);
      if (isFs) {
        setCursorVisible(false);
        setShowControls(false);
      } else {
        setCursorVisible(true);
        if (window.screen?.orientation?.unlock) {
          try {
            window.screen.orientation.unlock();
          } catch {}
        }
      }
    };
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, [setCursorVisible]);

  const displayTime = isScrubbing ? scrubTime : currentTime;
  const progressPercent = duration > 0 ? (displayTime / duration) * 100 : 0;
  const bufferedPercent = duration > 0 ? (bufferedEnd / duration) * 100 : 0;

  const subtitleSizeClasses = {
    small: 'text-xs sm:text-sm py-1 px-2.5',
    medium: 'text-sm sm:text-base md:text-lg py-1.5 px-3.5',
    large: 'text-base sm:text-xl md:text-2xl py-2 px-4',
    xl: 'text-lg sm:text-2xl md:text-3xl py-2.5 px-5 font-bold'
  };

  const isRotatedPerpendicular = rotation === 90 || rotation === 270;

  const renderVideoSlot = (slotKey, slotRef) => {
    const isActive = activeSlot === slotKey;
    if (isActive) {
      return (
        <video
          key={slotKey}
          ref={slotRef}
          src={currentStreamUrl}
          preload="auto"
          autoPlay
          playsInline
          webkit-playsinline="true"
          x5-playsinline="true"
          controls={false}
          onLoadedMetadata={handleLoadedMetadata}
          onLoadedData={clearBuffering}
          onCanPlay={clearBuffering}
          onCanPlayThrough={clearBuffering}
          onSeeked={() => {
            const el = slotRef.current;
            if (el && el.readyState >= 2) {
              clearBuffering();
            }
            if (el && duration > 0) {
              const effectiveCurr = isStreamConverted ? (audioSeekOffset + el.currentTime) : el.currentTime;
              lastHistoryReportTimeRef.current = effectiveCurr;
              updateWatchHistory(video.id, effectiveCurr, duration, true);
            }
          }}
          onSeeking={() => {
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
            updateBufferedRange();
            const el = slotRef.current;
            if (el && !el.paused && el.readyState >= 3) {
              clearBuffering();
            }
          }}
          onTimeUpdate={handleTimeUpdate}
          onEnded={triggerVideoEnded}
          onError={handleVideoError}
          onPlay={() => {
            setIsPlaying(true);
            clearBuffering();
            if (audioContextRef.current && audioContextRef.current.state === 'suspended') {
              audioContextRef.current.resume().catch(() => {});
            }
          }}
          onPause={() => {
            setIsPlaying(false);
            clearBuffering();
            const el = slotRef.current;
            if (el && duration > 0) {
              const effectiveCurr = isStreamConverted ? (audioSeekOffset + el.currentTime) : el.currentTime;
              lastHistoryReportTimeRef.current = effectiveCurr;
              updateWatchHistory(video.id, effectiveCurr, duration, true);
            }
          }}
          onWaiting={handleWaiting}
          onStalled={handleWaiting}
          onPlaying={() => {
            clearBuffering();
            directStreamRecoveryAttemptsRef.current = 0;
            stallRecoveryAttemptsRef.current = 0;
            setIsPlaying(true);
          }}
          onTouchStart={!isPlayerMinimized ? handleTouchStart : undefined}
          onTouchEnd={!isPlayerMinimized ? handleTouchEnd : undefined}
          onClick={!isPlayerMinimized ? handleScreenClick : undefined}
          className={
            isPlayerMinimized
              ? "w-full h-full object-cover pointer-events-auto"
              : `w-full h-full object-contain pointer-events-auto ${isFullscreen && !isCursorVisible ? 'cursor-none' : 'cursor-pointer'}`
          }
          style={
            !isPlayerMinimized && isRotatedPerpendicular && containerSize.width && containerSize.height
              ? {
                  width: `${containerSize.height}px`,
                  height: `${containerSize.width}px`,
                  maxWidth: 'none',
                  maxHeight: 'none',
                  transform: `rotate(${rotation}deg)`,
                  transformOrigin: 'center center',
                  transition: 'transform 0.25s ease'
                }
              : !isPlayerMinimized && rotation !== 0
              ? {
                  transform: `rotate(${rotation}deg)`,
                  transformOrigin: 'center center',
                  transition: 'transform 0.25s ease'
                }
              : undefined
          }
        />
      );
    } else {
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
          className="absolute inset-0 w-full h-full object-contain pointer-events-none opacity-0 z-0"
        />
      );
    }
  };

  return (
    <div
      ref={containerRef}
      onMouseMove={!isPlayerMinimized ? handleMouseMove : undefined}
      onMouseDown={() => {
        if (!isPlayerMinimized && isFullscreen && !isCursorVisibleRef.current) {
          setCursorVisible(true);
          setShowControls(true);
          resetControlsTimeout();
        }
      }}
      className={
        isPlayerMinimized
          ? "fixed bottom-3 left-3 right-3 sm:left-auto sm:right-6 sm:bottom-6 z-50 sm:w-[440px] bg-[#121212] border border-[#2b2b2b] hover:border-[#dc2626]/60 rounded-2xl shadow-2xl overflow-hidden select-none transition-all duration-300 flex flex-col group cursor-pointer"
          : `fixed inset-0 z-50 bg-[#080808] flex items-center justify-center select-none overflow-hidden transition-all duration-300 ${isFullscreen && !isCursorVisible ? 'hide-cursor cursor-none' : ''}`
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
              ? "relative w-28 sm:w-36 h-full bg-black shrink-0 overflow-hidden group/vid"
              : `w-full h-full flex items-center justify-center overflow-hidden ${isFullscreen && !isCursorVisible ? 'cursor-none' : 'cursor-pointer'}`
          }
        >
          {/* Active and Standby Dual Video Slots for Zero-Delay Warmup & Instant Handoff */}
          {renderVideoSlot('A', videoRefA)}
          {renderVideoSlot('B', videoRefB)}

          {/* Minimized: Hover Expand Icon */}
          {isPlayerMinimized && (
            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover/vid:opacity-100 transition-opacity flex items-center justify-center pointer-events-none">
              <ChevronUp className="w-6 h-6 text-white" />
            </div>
          )}
        </div>

        {/* Minimized: Video Title, Info & Quick Controls */}
        {isPlayerMinimized && (
          <>
            <div className="flex-1 min-w-0 px-3 py-1 flex flex-col justify-center">
              <h4 className="text-xs sm:text-sm font-bold text-white truncate max-w-full leading-tight">
                {video.name}
              </h4>
              <div className="text-[11px] text-neutral-400 flex items-center gap-1.5 mt-1 font-mono">
                <span className="text-emerald-400 font-semibold flex items-center gap-1 text-[10px]">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  Playing
                </span>
                <span>•</span>
                <span>{formatDuration(currentTime)} / {duration > 0 ? formatDuration(duration) : '--:--'}</span>
              </div>
            </div>

            <div
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-1 sm:gap-1.5 pr-2.5 shrink-0"
            >
              <button
                onClick={togglePlay}
                className="p-2 rounded-xl bg-[#1c1c1c] hover:bg-[#262626] text-white transition-colors cursor-pointer"
                title={isPlaying ? "Pause (Space)" : "Play (Space)"}
              >
                {isPlaying ? (
                  <Pause className="w-4 h-4 fill-white" />
                ) : (
                  <Play className="w-4 h-4 fill-white translate-x-0.2" />
                )}
              </button>

              {nextVideo && (
                <button
                  onClick={handlePlayNext}
                  className="p-2 rounded-xl bg-[#1c1c1c] hover:bg-[#262626] text-neutral-300 hover:text-white transition-colors cursor-pointer hidden sm:flex"
                  title={`Next: ${nextVideo.name}`}
                >
                  <SkipForward className="w-4 h-4" />
                </button>
              )}

              <button
                onClick={() => setIsPlayerMinimized(false)}
                className="p-2 rounded-xl bg-[#1c1c1c] hover:bg-[#262626] text-neutral-300 hover:text-white transition-colors cursor-pointer"
                title="Maximize full player (I)"
              >
                <ChevronUp className="w-4 h-4" />
              </button>

              <button
                onClick={handleClose}
                className="p-2 rounded-xl hover:bg-[#261010] text-neutral-400 hover:text-[#dc2626] transition-colors cursor-pointer"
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
        <div className="w-full h-1 bg-[#1c1c1c]">
          <div
            className="h-full bg-[#dc2626] transition-all duration-200"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
      )}

      {/* Maximized View Overlays */}
      {!isPlayerMinimized && (
        <>
          {/* Custom Matte Subtitles Overlay */}
      {currentSubtitleText && (
        <div className="absolute bottom-20 md:bottom-24 left-4 right-4 pointer-events-none flex justify-center text-center z-20">
          <div
            className={`bg-[#0c0c0c] text-white rounded-xl shadow-none max-w-3xl leading-snug tracking-wide border border-[#222222] ${
              subtitleSizeClasses[subtitleSize] || subtitleSizeClasses.medium
            }`}
          >
            {currentSubtitleText.split('\n').map((line, idx) => (
              <div key={idx}>{line}</div>
            ))}
          </div>
        </div>
      )}

      {/* Matte Ripple Skip Indicator */}
      {rippleSide && (
        <div
          className={`absolute top-1/2 -translate-y-1/2 ${
            rippleSide === 'left' ? 'left-12' : 'right-12'
          } pointer-events-none flex flex-col items-center justify-center p-5 rounded-full bg-[#dc2626]/20 border border-[#dc2626]/40 z-30`}
        >
          {rippleSide === 'left' ? (
            <>
              <RotateCcw className="w-8 h-8 text-white" />
              <span className="text-xs font-bold text-white mt-1">-10s</span>
            </>
          ) : (
            <>
              <RotateCw className="w-8 h-8 text-white" />
              <span className="text-xs font-bold text-white mt-1">+10s</span>
            </>
          )}
        </div>
      )}

      {/* Audio Sync Delay Toast */}
      {audioSyncToast && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 pointer-events-none z-30 flex items-center gap-2 px-4 py-2 rounded-xl bg-[#141414]/95 border border-[#333] text-white text-xs font-mono font-bold shadow-2xl backdrop-blur-sm animate-fade-in">
          <Clock className="w-4 h-4 text-[#dc2626]" />
          <span>{audioSyncToast}</span>
        </div>
      )}

      {/* Video Rotation Toast */}
      {rotationToast && (
        <div className="absolute top-20 left-1/2 -translate-x-1/2 pointer-events-none z-30 flex items-center gap-2 px-4 py-2 rounded-xl bg-[#141414]/95 border border-[#333] text-white text-xs font-mono font-bold shadow-2xl backdrop-blur-sm animate-fade-in">
          <RotateCw className="w-4 h-4 text-[#dc2626]" />
          <span>{rotationToast}</span>
        </div>
      )}

      {/* Matte Buffering Spinner */}
      {isLoading && !playbackError && autoPlayCountdown === null && !(getActiveElement() && !getActiveElement().paused && getActiveElement().readyState >= 3) && (
        <div className="absolute pointer-events-none flex flex-col items-center gap-2">
          <div className="w-10 h-10 rounded-full border-3 border-[#262626] border-t-[#dc2626] animate-spin" />
          <span className="text-xs text-neutral-400 font-medium">Buffering...</span>
        </div>
      )}

      {/* Playback Error Recovery Card */}
      {playbackError && !isPlayerMinimized && (
        <div className="absolute inset-0 bg-black/85 z-40 flex items-center justify-center p-4 backdrop-blur-md animate-fade-in pointer-events-auto">
          <div className="bg-[#141414] border border-[#2b2b2b] rounded-2xl p-6 max-w-sm sm:max-w-md w-full shadow-2xl flex flex-col items-center text-center">
            <div className="w-12 h-12 rounded-full bg-red-950/60 border border-red-800/40 text-red-500 flex items-center justify-center mb-3">
              <AlertCircle className="w-6 h-6" />
            </div>

            <h3 className="text-base font-bold text-white mb-1.5">{playbackError.title}</h3>
            <p className="text-xs text-neutral-300 leading-relaxed mb-3">{playbackError.message}</p>

            {playbackError.code && (
              <span className="px-2.5 py-1 rounded bg-[#222] border border-[#333] text-[11px] font-mono text-neutral-400 mb-5">
                Diagnostic Code: {playbackError.code}
              </span>
            )}

            <div className="flex flex-wrap items-center justify-center gap-2.5 w-full">
              {playbackError.canRetry && (
                <button
                  onClick={handleRetryPlayback}
                  className="flex-1 min-w-[120px] px-4 py-2 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-colors shadow-lg cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry Playback</span>
                </button>
              )}

              {!forceVideoTranscode && (
                <button
                  onClick={handleForceTranscodeRetry}
                  className="flex-1 min-w-[120px] px-4 py-2 rounded-xl bg-[#262626] hover:bg-[#333] text-neutral-200 border border-[#383838] text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <Zap className="w-3.5 h-3.5 text-amber-400" />
                  <span>Force Transcode</span>
                </button>
              )}

              <button
                onClick={onClose}
                className="px-4 py-2 rounded-xl bg-[#1a1a1a] hover:bg-[#222] text-neutral-400 hover:text-white border border-[#2e2e2e] text-xs font-medium transition-colors cursor-pointer"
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
          className="absolute top-20 left-1/2 -translate-x-1/2 z-40 flex items-center gap-2 px-4 py-2 rounded-xl bg-[#dc2626] text-white text-xs font-bold shadow-2xl animate-bounce cursor-pointer hover:bg-[#b91c1c] border border-red-400/30"
          title="Click to unmute"
        >
          <VolumeX className="w-4 h-4" />
          <span>Autoplay Started Muted • Click to Unmute</span>
        </button>
      )}

      {/* Up Next Autoplay Countdown Card (YouTube Style) */}
      {autoPlayCountdown !== null && nextVideo && (
        <div className="absolute inset-0 bg-black/80 z-40 flex items-center justify-center p-4 backdrop-blur-sm animate-fade-in pointer-events-auto">
          <div className="bg-[#141414] border border-[#2b2b2b] rounded-2xl p-6 max-w-sm sm:max-w-md w-full shadow-2xl flex flex-col items-center text-center">
            <span className="text-xs font-bold uppercase tracking-wider text-[#dc2626] flex items-center gap-1.5 mb-2">
              <span className="w-2 h-2 rounded-full bg-[#dc2626] animate-ping" />
              Up Next in {autoPlayCountdown}s
            </span>
            <h3 className="text-sm sm:text-base font-bold text-white mb-5 line-clamp-2 leading-snug">
              {nextVideo.name}
            </h3>
            <div className="flex items-center gap-3 w-full justify-center">
              <button
                onClick={cancelAutoPlay}
                className="px-4 py-2.5 rounded-xl bg-[#222222] hover:bg-[#2e2e2e] text-neutral-300 hover:text-white text-xs font-semibold transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                onClick={handlePlayNext}
                className="flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#dc2626] hover:bg-[#b91c1c] text-white text-xs font-bold transition-all shadow-lg shadow-red-950/50 cursor-pointer hover:scale-105 active:scale-95"
              >
                <Play className="w-4 h-4 fill-white" />
                <span>Play Now</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Subtitle & Audio Menu Modal in Matte Dark */}
      {showSubMenu && (
        <div className="absolute bottom-20 sm:bottom-24 right-4 sm:right-6 w-[340px] max-w-[calc(100vw-2rem)] bg-[#121212] border border-[#242424] rounded-2xl p-4 z-40">
          <div className="flex items-center justify-between border-b border-[#202020] pb-2.5 mb-3">
            <div className="flex items-center gap-2">
              <Languages className="w-4 h-4 text-[#dc2626]" />
              <span className="text-xs font-bold text-white uppercase tracking-wider">Audio & Subtitles</span>
            </div>
            <button
              onClick={() => setShowSubMenu(false)}
              className="p-1 rounded-lg text-neutral-400 hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-2 bg-[#0a0a0a] p-1 rounded-xl mb-3 text-xs font-bold border border-[#1a1a1a]">
            <button
              onClick={() => setSubModalTab('subtitles')}
              className={`py-1.5 rounded-lg transition-all ${
                subModalTab === 'subtitles' ? 'bg-[#dc2626] text-white' : 'text-neutral-400'
              }`}
            >
              Subtitles ({activeSubtitleTrack !== 'off' ? 'On' : 'Off'})
            </button>
            <button
              onClick={() => setSubModalTab('audio')}
              className={`py-1.5 rounded-lg transition-all ${
                subModalTab === 'audio' ? 'bg-[#dc2626] text-white' : 'text-neutral-400'
              }`}
            >
              Audio & Boost
            </button>
          </div>

          {subModalTab === 'subtitles' && (
            <div className="space-y-3">
              {subtitleTracks && subtitleTracks.length > 0 && (
                <div className="flex items-center justify-between p-2 rounded-xl bg-[#181818] border border-[#262626]">
                  <span className="text-xs font-semibold text-neutral-200">Captions:</span>
                  <div className="flex bg-[#0a0a0a] p-0.5 rounded-lg border border-[#1e1e1e]">
                    <button
                      onClick={() => selectSubtitleTrack('off')}
                      className={`px-3 py-1 rounded text-xs font-bold transition-all cursor-pointer ${
                        activeSubtitleTrack === 'off' ? 'bg-[#dc2626] text-white shadow-sm' : 'text-neutral-400 hover:text-neutral-200'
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
                        activeSubtitleTrack !== 'off' ? 'bg-[#dc2626] text-white shadow-sm' : 'text-neutral-400 hover:text-neutral-200'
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
                      ? 'bg-[#1c0f0f] text-[#dc2626] font-bold border border-[#3d1616]'
                      : 'hover:bg-[#181818] text-neutral-300'
                  }`}
                >
                  <span>Off</span>
                  {activeSubtitleTrack === 'off' && <Check className="w-3.5 h-3.5 text-[#dc2626]" />}
                </button>

                {subtitleTracks.map((trk) => (
                  <button
                    key={trk.id}
                    onClick={() => selectSubtitleTrack(trk.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-xl text-xs text-left transition-colors ${
                      activeSubtitleTrack === trk.id
                        ? 'bg-[#1c0f0f] text-[#dc2626] font-bold border border-[#3d1616]'
                        : 'hover:bg-[#181818] text-neutral-300'
                    }`}
                  >
                    <span className="truncate pr-2">{trk.label}</span>
                    {activeSubtitleTrack === trk.id && <Check className="w-3.5 h-3.5 text-[#dc2626] flex-shrink-0" />}
                  </button>
                ))}
              </div>

              <button
                onClick={() => fileInputRef.current?.click()}
                className="w-full flex items-center justify-center gap-1.5 py-2 px-3 rounded-xl bg-[#181818] hover:bg-[#202020] text-neutral-200 text-xs font-semibold transition-colors border border-[#262626]"
              >
                <Upload className="w-3.5 h-3.5 text-[#dc2626]" />
                <span>Load Subtitle (.srt / .vtt)</span>
              </button>

              <div className="pt-2 border-t border-[#202020] flex items-center justify-between text-[11px] text-neutral-300">
                <span>Text Size:</span>
                <div className="flex bg-[#0a0a0a] p-0.5 rounded-lg border border-[#1e1e1e]">
                  {['small', 'medium', 'large', 'xl'].map((sz) => (
                    <button
                      key={sz}
                      onClick={() => setSubtitleSize(sz)}
                      className={`px-2 py-0.5 rounded capitalize ${
                        subtitleSize === sz ? 'bg-[#dc2626] text-white font-bold' : 'text-neutral-400'
                      }`}
                    >
                      {sz === 'xl' ? 'XL' : sz[0].toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px] text-neutral-300">
                <span>Sync Offset:</span>
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => setSubtitleOffset(prev => parseFloat((prev - 0.5).toFixed(1)))}
                    className="px-2 py-0.5 rounded bg-[#1c1c1c] hover:bg-[#262626] text-neutral-200 border border-[#2a2a2a]"
                  >
                    -0.5s
                  </button>
                  <span className="font-mono text-[#dc2626] font-bold min-w-[34px] text-center">
                    {subtitleOffset > 0 ? `+${subtitleOffset}` : subtitleOffset}s
                  </span>
                  <button
                    onClick={() => setSubtitleOffset(prev => parseFloat((prev + 0.5).toFixed(1)))}
                    className="px-2 py-0.5 rounded bg-[#1c1c1c] hover:bg-[#262626] text-neutral-200 border border-[#2a2a2a]"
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
              <div className="p-3 rounded-xl bg-[#141414] border border-[#242424] flex items-center justify-between">
                <div>
                  <div className="font-bold text-white text-xs flex items-center gap-1.5">
                    <span>Visual / H.264 Video Compatibility</span>
                    {isVideoTranscodeActive && (
                      <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-red-950/80 text-[#dc2626] border border-[#521717]">
                        Active (Fixes Black Screen)
                      </span>
                    )}
                  </div>
                  <div className="text-neutral-400 text-[11px] mt-0.5 leading-snug">
                    Fixes sound-only playback by transcoding unsupported x265 / HEVC / AVI video to universal H.264.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    pendingStreamRecoveryRef.current = null;
                    const nextVal = !isVideoTranscodeActive;
                    setForceVideoTranscode(nextVal);
                    const current = currentTime;
                    const nextVideoTranscode = nextVal || detectedVideoTranscode;
                    const nextStreamConverted = selectedAudioTrack !== 'direct' || nextVideoTranscode;
                    setAudioSeekOffset(nextStreamConverted ? current : 0);
                    const newUrl = buildStreamUrlForCurrent(selectedAudioTrack, current, audioBoost, audioDelay, nextVideoTranscode);
                    setCurrentStreamUrl(newUrl);
                    const activeEl = getActiveElement();
                    if (activeEl) {
                      activeEl.src = newUrl;
                      activeEl.currentTime = nextStreamConverted ? 0 : current;
                      activeEl.play().catch(() => {});
                    }
                  }}
                  className={`w-10 h-5 flex items-center rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ml-3 ${
                    isVideoTranscodeActive ? 'bg-[#dc2626]' : 'bg-[#333]'
                  }`}
                  title="Toggle Video Compatibility Transcoding"
                >
                  <div
                    className={`bg-white w-4 h-4 rounded-full transition-transform duration-200 shadow-md ${
                      isVideoTranscodeActive ? 'translate-x-5' : 'translate-x-0'
                    }`}
                  />
                </button>
              </div>

              <div className="p-2.5 rounded-xl bg-[#1c0f0f] border border-[#3d1616] text-[11px] text-red-200 flex items-start gap-2">
                <Volume2 className="w-4 h-4 text-[#dc2626] flex-shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold text-white">Universal Stereo Audio Converter</div>
                  <div className="text-neutral-400 mt-0.5 leading-snug">
                    Converts 5.1 surround sound, AC3, EAC3, and dual audios on the fly so dialogue is loud & clear on phone and PC!
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <span className="text-[10px] font-bold text-neutral-500 uppercase tracking-wider">
                  Select Audio Track ({audioTracks.length || 2})
                </span>
                {(audioTracks.length > 0 ? audioTracks : [
                  { id: 'direct', label: 'Direct Stream (Original Stream - Native Passthrough)' },
                  { id: '0', label: 'Track 1 (Universal Stereo AAC Converter)' }
                ]).map((trk) => (
                  <button
                    key={trk.id}
                    onClick={() => switchAudioTrack(trk.id)}
                    className={`w-full flex items-center justify-between px-3 py-2.5 rounded-xl text-xs text-left transition-colors ${
                      selectedAudioTrack === trk.id
                        ? 'bg-[#1c0f0f] text-[#dc2626] font-bold border border-[#3d1616]'
                        : 'hover:bg-[#181818] text-neutral-300'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <Volume2 className={`w-3.5 h-3.5 ${selectedAudioTrack === trk.id ? 'text-[#dc2626]' : 'text-neutral-500'}`} />
                      <span>{trk.label}</span>
                    </div>
                    {selectedAudioTrack === trk.id && <Check className="w-4 h-4 text-[#dc2626]" />}
                  </button>
                ))}
              </div>

              {/* Audio Sync & Latency Calibration */}
              <div className="pt-2 border-t border-[#202020] space-y-2">
                <div className="flex items-center justify-between text-[11px] text-neutral-300">
                  <span className="flex items-center gap-1 font-semibold text-white">
                    <Clock className="w-3.5 h-3.5 text-[#dc2626]" />
                    Audio Sync / Latency:
                  </span>
                  <span className="font-mono text-[#dc2626] font-bold">
                    {Math.round(audioDelay * 1000) === 0
                      ? '0ms (In Sync)'
                      : `${Math.round(audioDelay * 1000) > 0 ? '+' : ''}${Math.round(audioDelay * 1000)}ms`}
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1 text-[11px] font-mono font-bold">
                  <button
                    onClick={() => applyAudioDelay(audioDelay - 0.1)}
                    className="py-1 px-1 rounded-lg bg-[#181818] hover:bg-[#242424] text-neutral-300 border border-[#262626] text-center cursor-pointer"
                    title="Advance audio by 100ms (-0.1s)"
                  >
                    -100ms
                  </button>
                  <button
                    onClick={() => applyAudioDelay(audioDelay - 0.05)}
                    className="py-1 px-1 rounded-lg bg-[#181818] hover:bg-[#242424] text-neutral-300 border border-[#262626] text-center cursor-pointer"
                    title="Advance audio by 50ms (-0.05s)"
                  >
                    -50ms
                  </button>
                  <button
                    onClick={() => applyAudioDelay(0)}
                    className={`py-1 px-1 rounded-lg border text-center transition-colors cursor-pointer ${
                      audioDelay === 0
                        ? 'bg-[#dc2626] border-[#dc2626] text-white'
                        : 'bg-[#181818] border-[#262626] text-neutral-400 hover:text-white'
                    }`}
                    title="Reset to 0ms (In Sync)"
                  >
                    Sync
                  </button>
                  <button
                    onClick={() => applyAudioDelay(audioDelay + 0.05)}
                    className="py-1 px-1 rounded-lg bg-[#181818] hover:bg-[#242424] text-neutral-300 border border-[#262626] text-center cursor-pointer"
                    title="Delay audio by 50ms (+0.05s)"
                  >
                    +50ms
                  </button>
                  <button
                    onClick={() => applyAudioDelay(audioDelay + 0.1)}
                    className="py-1 px-1 rounded-lg bg-[#181818] hover:bg-[#242424] text-neutral-300 border border-[#262626] text-center cursor-pointer"
                    title="Delay audio by 100ms (+0.1s)"
                  >
                    +100ms
                  </button>
                </div>
                <p className="text-[10px] text-neutral-500 leading-tight">
                  Calibrate lip-sync timing. Shortcuts: [ to advance, ] to delay audio.
                </p>
              </div>

              <div className="pt-2 border-t border-[#202020] space-y-2">
                <div className="flex items-center justify-between text-[11px] text-neutral-300">
                  <span className="flex items-center gap-1 font-semibold">
                    <Zap className="w-3.5 h-3.5 text-[#dc2626]" />
                    Audio Gain Booster:
                  </span>
                  <span className="font-bold text-[#dc2626]">{Math.round(audioBoost * 100)}%</span>
                </div>
                <div className="grid grid-cols-3 gap-1.5 text-xs font-bold">
                  {[1, 1.5, 2].map((boostVal) => (
                    <button
                      key={boostVal}
                      onClick={() => applyAudioBoost(boostVal)}
                      className={`py-1.5 rounded-xl border transition-colors ${
                        audioBoost === boostVal
                          ? 'bg-[#dc2626] border-[#dc2626] text-white'
                          : 'bg-[#141414] border-[#222222] text-neutral-400 hover:text-white'
                      }`}
                    >
                      {boostVal * 100}% {boostVal > 1 ? '(Max)' : ''}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-neutral-500 leading-tight">
                  Boosts quiet video volume on phone speakers or laptop headphones.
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
        className={`absolute inset-0 flex flex-col justify-between p-4 md:p-6 transition-opacity duration-200 ${
          showControls ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Top Header Bar */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex items-center justify-between pointer-events-auto bg-[#0a0a0a]/90 border border-[#1e1e1e] p-2.5 rounded-xl cursor-default"
        >
          <div className="flex items-center gap-2 sm:gap-3">
            <button
              onClick={() => setIsPlayerMinimized(true)}
              className="p-1.5 rounded-lg bg-[#141414] hover:bg-[#1e1e1e] text-neutral-300 hover:text-white border border-[#222222] transition-colors cursor-pointer"
              title="Minimize into miniplayer (I or swipe down)"
            >
              <ChevronDown className="w-5 h-5" />
            </button>
            <button
              onClick={handleClose}
              className="p-1.5 rounded-lg bg-[#141414] hover:bg-[#1e1e1e] text-neutral-300 hover:text-white border border-[#222222] transition-colors cursor-pointer"
              title="Back to gallery"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div>
              <h2 className="text-sm sm:text-base font-bold text-white truncate max-w-[180px] sm:max-w-md md:max-w-xl">
                {video.name}
              </h2>
              <div className="text-[11px] text-neutral-500 flex items-center gap-2">
                <span className="text-emerald-400 font-bold bg-[#102012] px-1.5 py-0.5 rounded border border-[#1d3d22] text-[10px] flex items-center gap-1">
                  <Volume2 className="w-3 h-3 text-emerald-400" />
                  {selectedAudioTrack === 'direct' ? 'Direct Audio' : 'Stereo Audio Active'}
                </span>
                {activeSubtitleTrack !== 'off' && (
                  <span className="text-[#dc2626] font-bold bg-[#1a0f0f] px-1.5 py-0.5 rounded border border-[#3b1414] text-[10px]">
                    CC Active
                  </span>
                )}
                {audioBoost > 1 && (
                  <span className="text-[#dc2626] font-bold bg-[#1a0f0f] px-1.5 py-0.5 rounded border border-[#3b1414] text-[10px]">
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
                  ? 'bg-[#1e0f0f] border-[#4a1616] text-[#dc2626]'
                  : 'bg-[#141414] border-[#222222] text-neutral-400 hover:text-white'
              }`}
              title={`Autoplay is ${autoPlayNext ? 'ON (next video will play automatically)' : 'OFF (click to turn on)'} (Shift + A)`}
            >
              <span className="text-[11px]">Autoplay</span>
              <div
                className={`w-6 h-3.5 flex items-center rounded-full p-0.5 transition-colors duration-200 ${
                  autoPlayNext ? 'bg-[#dc2626]' : 'bg-[#333]'
                }`}
              >
                <div
                  className={`bg-white w-2.5 h-2.5 rounded-full shadow-sm transition-transform duration-200 ${
                    autoPlayNext ? 'translate-x-2.5' : 'translate-x-0'
                  }`}
                />
              </div>
            </button>

            <div className="relative">
              <button
                onClick={() => setShowSpeedMenu(prev => !prev)}
                className="px-2.5 py-1 rounded-lg bg-[#141414] hover:bg-[#1e1e1e] text-xs font-bold text-neutral-300 border border-[#222222] flex items-center gap-1"
              >
                {playbackSpeed}x
              </button>
              {showSpeedMenu && (
                <div className="absolute right-0 top-full mt-2 bg-[#121212] border border-[#222222] rounded-xl py-1 z-30 min-w-[100px]">
                  {[0.5, 0.75, 1, 1.25, 1.5, 2].map((spd) => (
                    <button
                      key={spd}
                      onClick={() => changeSpeed(spd)}
                      className={`w-full flex items-center justify-between px-3 py-1.5 text-xs text-left hover:bg-[#1a1a1a] ${
                        playbackSpeed === spd ? 'text-[#dc2626] font-bold' : 'text-neutral-300'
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
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            className="p-4 sm:p-5 rounded-full bg-[#121212]/90 hover:bg-[#dc2626] border border-[#262626] text-white transition-colors cursor-pointer"
          >
            {isPlaying ? (
              <Pause className="w-7 h-7 sm:w-8 sm:h-8 fill-white" />
            ) : (
              <Play className="w-7 h-7 sm:w-8 sm:h-8 fill-white translate-x-0.5" />
            )}
          </button>
        </div>

        {/* Bottom Controls Bar */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto backdrop-blur-md bg-black/85 border border-white/10 p-3 sm:p-3.5 rounded-2xl shadow-2xl flex flex-col gap-2.5 cursor-default transition-all duration-200"
        >
          {/* Progress Timeline Scrubber in Matte Red */}
          <div
            className="relative flex items-center group cursor-pointer h-6 select-none"
            onMouseMove={handleTimelineMouseMove}
            onMouseLeave={handleTimelineMouseLeave}
          >
            {/* Scrubber Hover Timestamp Tooltip */}
            {hoverScrub && duration > 0 && (
              <div
                className="absolute -top-7 -translate-x-1/2 px-2 py-0.5 rounded-md bg-black/90 backdrop-blur-md text-[11px] font-mono font-medium text-white border border-white/15 pointer-events-none z-30 shadow-lg tabular-nums"
                style={{ left: `${Math.max(4, Math.min(96, hoverScrub.percent))}%` }}
              >
                {formatDuration(hoverScrub.time)}
              </div>
            )}

            <div className="absolute w-full h-1.5 group-hover:h-2.5 bg-white/10 rounded-full overflow-hidden transition-all duration-150">
              <div
                className="h-full bg-white/20 transition-all duration-200"
                style={{ width: `${bufferedPercent}%` }}
              />
            </div>
            <div
              className="absolute h-1.5 group-hover:h-2.5 bg-gradient-to-r from-red-600 to-rose-500 rounded-full transition-all duration-75 pointer-events-none"
              style={{ width: `${progressPercent}%` }}
            />
            {/* Scrubber Thumb Indicator on hover or scrub */}
            <div
              className={`absolute w-3.5 h-3.5 bg-white rounded-full shadow-md pointer-events-none -translate-x-1/2 transition-opacity duration-150 ${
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
              className="absolute w-full h-full opacity-0 cursor-pointer z-20"
              aria-label="Seek slider"
            />
          </div>

          {/* Button Row */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-white">
            <div className="flex min-w-max items-center gap-2 sm:gap-4">
              <button
                onClick={togglePlay}
                className="p-1.5 rounded-lg hover:bg-white/10 transition-colors"
                title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
              >
                {isPlaying ? <Pause className="w-5 h-5 fill-white" /> : <Play className="w-5 h-5 fill-white" />}
              </button>

              <button
                onClick={() => seekRelative(-10, 'left')}
                className="p-1.5 rounded-lg hover:bg-white/10 transition-colors text-neutral-300 hover:text-white"
                title="Rewind 10s (Left Arrow / J)"
              >
                <RotateCcw className="w-5 h-5" />
              </button>

              <button
                onClick={() => seekRelative(10, 'right')}
                className="p-1.5 rounded-lg hover:bg-white/10 transition-colors text-neutral-300 hover:text-white"
                title="Forward 10s (Right Arrow / L)"
              >
                <RotateCw className="w-5 h-5" />
              </button>

              {nextVideo && (
                <button
                  onClick={handlePlayNext}
                  className="p-1.5 rounded-lg hover:bg-white/10 transition-colors text-neutral-300 hover:text-white"
                  title={`Next Video: ${nextVideo.name} (N)`}
                >
                  <SkipForward className="w-5 h-5" />
                </button>
              )}

              {/* Volume Slider in Matte Red Accent */}
              <div className="hidden sm:flex items-center gap-2 group/vol">
                <button
                  onClick={toggleMute}
                  className="p-1.5 rounded-lg hover:bg-white/10 transition-colors text-neutral-300 hover:text-white"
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
                  className="w-16 md:w-20 accent-[#dc2626] h-1 bg-white/20 rounded-lg cursor-pointer transition-all"
                  aria-label="Volume slider"
                />
              </div>

              <div className="text-xs text-neutral-300 font-mono tabular-nums">
                {formatDuration(displayTime)} / {duration > 0 ? formatDuration(duration) : '--:--'}
              </div>
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-3">
              {/* Autoplay Switch (YouTube Style) */}
              <button
                onClick={toggleAutoPlayNext}
                className="flex items-center gap-1.5 p-1 sm:px-2 sm:py-1 rounded-lg hover:bg-[#1a1a1a] transition-colors group cursor-pointer"
                title={`Autoplay is ${autoPlayNext ? 'ON (next video will play automatically)' : 'OFF (click to turn on)'} (Shift + A)`}
              >
                <span className="text-[11px] font-bold text-neutral-400 group-hover:text-white hidden md:inline">
                  Autoplay
                </span>
                <div
                  className={`w-7 h-4 flex items-center rounded-full p-0.5 transition-colors duration-200 ${
                    autoPlayNext ? 'bg-[#dc2626]' : 'bg-[#333]'
                  }`}
                >
                  <div
                    className={`bg-white w-3 h-3 rounded-full shadow-sm transition-transform duration-200 ${
                      autoPlayNext ? 'translate-x-3' : 'translate-x-0'
                    }`}
                  />
                </div>
              </button>

              {/* Subtitles & Audio Languages Button */}
              {subtitleTracks && subtitleTracks.length > 0 ? (
                <div className="flex items-center bg-white/10 rounded-lg p-0.5 border border-white/10">
                  <button
                    onClick={toggleCaptions}
                    className={`px-2 py-1 rounded-md text-xs font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${
                      activeSubtitleTrack !== 'off'
                        ? 'bg-[#dc2626] text-white shadow-sm shadow-red-950/40'
                        : 'hover:bg-white/10 text-neutral-300 hover:text-white'
                    }`}
                    title={activeSubtitleTrack !== 'off' ? 'Turn off captions (C)' : 'Turn on captions (C)'}
                  >
                    <Subtitles className="w-4 h-4" />
                    <span>CC</span>
                    <span className={`text-[10px] uppercase font-black px-1 py-0.5 rounded leading-none ${
                      activeSubtitleTrack !== 'off' ? 'bg-black/40 text-white' : 'bg-white/15 text-neutral-400'
                    }`}>
                      {activeSubtitleTrack !== 'off' ? 'ON' : 'OFF'}
                    </span>
                  </button>
                  <button
                    onClick={() => setShowSubMenu(prev => !prev)}
                    className="p-1 rounded-md text-neutral-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                    title="Audio & Subtitle Menu"
                  >
                    <ChevronDown className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setShowSubMenu(prev => !prev)}
                  className={`p-1.5 rounded-lg transition-colors flex items-center gap-1 text-xs font-bold ${
                    showSubMenu
                      ? 'bg-[#dc2626] text-white shadow-sm shadow-red-950/40'
                      : 'hover:bg-white/10 text-neutral-300'
                  }`}
                  title="Subtitles & Audio (C)"
                >
                  <Subtitles className="w-4 h-4" />
                  <span className="hidden sm:inline">CC</span>
                </button>
              )}

              <button
                onClick={togglePictureInPicture}
                className="p-1.5 rounded-lg hover:bg-white/10 transition-colors hidden sm:block text-neutral-300 hover:text-white"
                title="Picture-in-Picture (P)"
              >
                <Tv className="w-5 h-5" />
              </button>

              {/* Rotate Video Button (Separate, just like YouTube) */}
              <button
                onClick={() => rotateVideo()}
                onContextMenu={(e) => {
                  e.preventDefault();
                  rotateVideo((rotation - 90 + 360) % 360);
                }}
                className={`min-h-10 min-w-10 shrink-0 rounded-lg p-2 transition-colors flex items-center justify-center cursor-pointer ${
                  rotation !== 0
                    ? 'bg-[#dc2626] text-white shadow-sm shadow-red-950/40'
                    : 'hover:bg-white/10 text-neutral-300 hover:text-white'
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

              {/* Fullscreen Button */}
              <button
                onClick={toggleFullscreen}
                className="min-h-10 min-w-10 shrink-0 rounded-lg p-2 hover:bg-white/10 transition-colors text-neutral-300 hover:text-white cursor-pointer"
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

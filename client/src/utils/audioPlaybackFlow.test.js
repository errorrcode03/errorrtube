import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceSwitchCoordinator } from './sourceSwitch.js';
import { planQualitySwitch } from './videoQuality.js';
import { normalizeAudioDelay, stepAudioDelay } from './audioDelay.js';
import {
  buildAudioTrackList,
  describeActiveAudioBadge,
  describeAudioTrackLanguage,
  planPreferenceApplication,
  resolvePreferredAudioTrack
} from './audioLanguage.js';
import {
  clearAudioLanguagePreference,
  clearSessionMediaInfo,
  getAudioLanguagePreference,
  getSessionMediaInfo,
  setAudioLanguagePreference,
  setSessionMediaInfo
} from './audioPreference.js';
import { buildStreamUrl, resolveInitialStreamPlan } from './helpers.js';

/**
 * End-to-end state-machine tests mirroring VideoPlayer.jsx's playback, track
 * discovery, session-scoped language preference, video handoff, A/V timeline
 * offset, audio delay, quality/recovery preservation, and autoplay-end guards.
 */
function createSessionPlaybackHarness(historyMap = {}) {
  const coordinator = createSourceSwitchCoordinator();
  let sessionCounter = 0;

  const state = {
    video: null,
    duration: 0,
    paused: true,
    selectedTrack: 'direct',
    activeAudioTrackRef: 'direct',
    audioTracks: [],
    rawTracks: [],
    audioBoost: 1,
    audioDelay: 0,
    qualityHeight: 0,
    qualityKbps: null,
    forceVideoTranscode: false,
    detectedVideoTranscode: false,
    audioSeekOffset: 0,
    elementTime: 0,
    elementDuration: 0,
    currentTimeRef: 0,
    pendingInitialResume: 0,
    convertedLoadPending: false,
    manualSelection: null,
    ended: false,
    autoplayPending: false,
    recovering: false,
    src: '',
    loadCount: 0,
    warmup: null
  };

  const isConverted = () => (
    state.selectedTrack !== 'direct'
    || state.forceVideoTranscode
    || state.detectedVideoTranscode
    || state.qualityKbps !== null
    || normalizeAudioDelay(state.audioDelay) !== 0
  );

  const effectivePosition = () => (
    isConverted() ? (state.audioSeekOffset + state.elementTime) : state.elementTime
  );

  const openVideo = (video, { autoPlay = true } = {}) => {
    sessionCounter += 1;
    coordinator.invalidate();
    state.video = video;
    state.audioBoost = 1;
    state.audioDelay = 0;
    state.forceVideoTranscode = false;
    state.manualSelection = null;
    state.ended = false;
    state.autoplayPending = false;
    state.recovering = false;
    state.elementTime = 0;
    state.warmup = null;

    const cachedInfo = getSessionMediaInfo(video.id) || video.mediaInfo || null;
    const rawTracks = Array.isArray(cachedInfo?.audioTracks) ? cachedInfo.audioTracks : null;
    state.rawTracks = rawTracks || [];
    state.audioTracks = rawTracks?.length ? buildAudioTrackList(rawTracks, { includeDirect: true }) : [];

    const pref = getAudioLanguagePreference();
    const prefRes = resolvePreferredAudioTrack(rawTracks, pref);
    const effectiveVideo = cachedInfo ? { ...video, mediaInfo: cachedInfo } : video;

    const plan = resolveInitialStreamPlan(effectiveVideo, historyMap, `vs_${sessionCounter}`, {
      qualityHeight: state.qualityHeight,
      qualityKbps: state.qualityKbps,
      preferredTrackId: prefRes.matched ? prefRes.trackId : null,
      preferredIsOriginalTrack: Boolean(prefRes.matched && prefRes.isOriginalTrack),
      audioDelay: 0
    });

    state.duration = plan.metaDur || video.duration || 0;
    state.detectedVideoTranscode = plan.transcodeNeeded;
    state.selectedTrack = plan.initialTrack;
    state.activeAudioTrackRef = plan.initialTrack;
    state.audioSeekOffset = plan.converted ? plan.initialResumeTime : 0;
    state.currentTimeRef = plan.initialResumeTime;
    state.pendingInitialResume = !plan.converted && plan.initialResumeTime > 0 ? plan.initialResumeTime : 0;
    state.convertedLoadPending = plan.converted;
    state.src = plan.url;
    state.loadCount += 1;
    state.paused = !autoPlay;
    return plan;
  };

  const performSwitch = ({ kind, track, boostVal = state.audioBoost, delayVal = state.audioDelay, transcodeVid, qualityHeight = state.qualityHeight, qualityKbps = state.qualityKbps, converted }) => {
    const outstanding = coordinator.pending;
    let position;
    let shouldPlay;
    if (outstanding) {
      position = outstanding.position;
      shouldPlay = outstanding.shouldPlay;
    } else if (state.pendingInitialResume > 0) {
      position = state.pendingInitialResume;
      state.pendingInitialResume = 0;
      shouldPlay = !state.paused;
    } else if (state.convertedLoadPending) {
      position = Math.max(0, state.currentTimeRef || state.audioSeekOffset || 0);
      shouldPlay = !state.paused;
    } else {
      position = Math.max(0, effectivePosition());
      shouldPlay = !state.paused;
    }

    const wasConvertedBefore = isConverted();
    coordinator.begin({ kind, position, shouldPlay, converted });

    const plan = planQualitySwitch({
      buildUrl: ({ converted: planConverted, ss, maxBitrateKbps: planKbps, qualityHeight: planHeight }) => buildStreamUrl(state.video, {
        track,
        ss: planConverted ? ss : 0,
        boostVal: planConverted ? boostVal : 1,
        delayVal: planConverted ? normalizeAudioDelay(delayVal) : 0,
        transcodeVid,
        playerId: `vs_${sessionCounter}`,
        maxBitrateKbps: planKbps,
        qualityHeight: planHeight || 0
      }),
      position,
      playing: shouldPlay,
      converted,
      wasConverted: wasConvertedBefore,
      targetKbps: qualityKbps,
      qualityHeight
    });

    state.audioSeekOffset = plan.seekOffset;
    state.convertedLoadPending = Boolean(converted);
    state.currentTimeRef = position;
    state.src = plan.url;
    state.loadCount += 1;
    state.elementTime = 0;
    // Simulates browser element transiently pausing during src load when playing
    if (!shouldPlay) state.paused = true;
    return plan;
  };

  const switchAudioTrack = (trackId, { reason = 'user-selection' } = {}) => {
    const targetId = String(trackId);
    state.activeAudioTrackRef = targetId;
    state.selectedTrack = targetId;
    state.manualSelection = { videoId: state.video.id, trackId: targetId, reason };

    if (reason === 'user-selection') {
      if (targetId === 'direct') {
        clearAudioLanguagePreference();
        state.warmup = null;
      } else {
        const rawMatch = state.rawTracks.find((t, idx) => String(t.id ?? t.trackIndex ?? idx) === targetId);
        const uiMatch = state.audioTracks.find((t) => t.id === targetId && t.id !== 'direct');
        const chosen = rawMatch || uiMatch;
        if (chosen) {
          const { trackIndex = null, ...identity } = describeAudioTrackLanguage(chosen, 0);
          setAudioLanguagePreference(identity, { videoId: state.video.id, trackId: targetId, trackIndex });
          state.warmup = null;
        }
      }
    }

    const nextTranscode = state.forceVideoTranscode || state.detectedVideoTranscode || state.qualityKbps !== null;
    const delaySeconds = normalizeAudioDelay(state.audioDelay);
    const converted = targetId !== 'direct' || nextTranscode || delaySeconds !== 0;

    return performSwitch({
      kind: reason === 'user-selection' ? 'audio-track' : `audio-track:${reason}`,
      track: targetId,
      boostVal: state.audioBoost,
      delayVal: delaySeconds,
      transcodeVid: nextTranscode,
      converted
    });
  };

  const applyAudioDelay = (nextDelay) => {
    const normalized = normalizeAudioDelay(nextDelay);
    state.audioDelay = normalized;
    const nextTranscode = state.forceVideoTranscode || state.detectedVideoTranscode || state.qualityKbps !== null;
    const converted = state.activeAudioTrackRef !== 'direct' || nextTranscode || normalized !== 0;
    return performSwitch({
      kind: 'audio-delay',
      track: state.activeAudioTrackRef,
      delayVal: normalized,
      transcodeVid: nextTranscode,
      converted
    });
  };

  const applyQuality = (qualityHeight, qualityKbps) => {
    state.qualityHeight = qualityHeight;
    state.qualityKbps = qualityKbps;
    const nextTranscode = qualityKbps !== null ? true : state.forceVideoTranscode || state.detectedVideoTranscode;
    const converted = state.activeAudioTrackRef !== 'direct' || nextTranscode || normalizeAudioDelay(state.audioDelay) !== 0;
    return performSwitch({
      kind: 'quality-change',
      track: state.activeAudioTrackRef,
      delayVal: state.audioDelay,
      transcodeVid: nextTranscode,
      qualityHeight,
      qualityKbps,
      converted
    });
  };

  const applySeek = (targetTime) => {
    const clamped = Math.max(0, Math.min(state.duration || 10000, targetTime));
    state.pendingInitialResume = 0;
    state.currentTimeRef = clamped;
    if (!isConverted()) {
      state.elementTime = clamped;
    } else {
      const rounded = Math.max(0, Math.round(clamped * 100) / 100);
      state.audioSeekOffset = rounded;
      state.convertedLoadPending = true;
      state.elementTime = 0;
      coordinator.invalidate();
      state.src = buildStreamUrl(state.video, {
        track: state.activeAudioTrackRef,
        ss: rounded,
        boostVal: state.audioBoost,
        delayVal: state.audioDelay,
        transcodeVid: state.forceVideoTranscode || state.detectedVideoTranscode || state.qualityKbps !== null,
        maxBitrateKbps: state.qualityKbps,
        qualityHeight: state.qualityHeight
      });
      state.loadCount += 1;
    }
  };

  const toggleCompatibilityTranscode = () => {
    state.forceVideoTranscode = !state.forceVideoTranscode;
    const nextTranscode = state.forceVideoTranscode || state.detectedVideoTranscode || state.qualityKbps !== null;
    const converted = state.activeAudioTrackRef !== 'direct' || nextTranscode || normalizeAudioDelay(state.audioDelay) !== 0;
    return performSwitch({
      kind: 'transcode-toggle',
      track: state.activeAudioTrackRef,
      delayVal: state.audioDelay,
      transcodeVid: nextTranscode,
      converted
    });
  };

  const retryPlayback = () => {
    coordinator.invalidate();
    const delaySeconds = normalizeAudioDelay(state.audioDelay);
    const initialTrack = state.activeAudioTrackRef === 'direct' && (state.forceVideoTranscode || state.detectedVideoTranscode || delaySeconds !== 0)
      ? '0'
      : state.activeAudioTrackRef;
    const needsConversion = initialTrack !== 'direct' || state.forceVideoTranscode || state.detectedVideoTranscode || state.qualityKbps !== null || delaySeconds !== 0;
    const pos = Math.max(0, state.currentTimeRef || 0);
    state.activeAudioTrackRef = initialTrack;
    state.selectedTrack = initialTrack;
    state.audioSeekOffset = needsConversion ? pos : 0;
    state.convertedLoadPending = needsConversion;
    state.src = buildStreamUrl(state.video, {
      track: initialTrack,
      ss: needsConversion ? pos : 0,
      boostVal: state.audioBoost,
      delayVal: delaySeconds,
      transcodeVid: state.forceVideoTranscode || state.detectedVideoTranscode || state.qualityKbps !== null,
      maxBitrateKbps: state.qualityKbps,
      qualityHeight: state.qualityHeight
    });
    state.loadCount += 1;
  };

  const onDiscoveryResult = (data) => {
    if (!data || typeof data !== 'object') return { switched: false };
    if (data.videoCodec && data.videoCodec !== 'unknown') {
      setSessionMediaInfo(state.video.id, data);
    }
    const probedTracks = Array.isArray(data.audioTracks) ? data.audioTracks : [];
    state.rawTracks = probedTracks;
    if (probedTracks.length > 0) {
      state.audioTracks = buildAudioTrackList(probedTracks, { includeDirect: true });
    }
    const canDirect = data.needsVideoTranscode
      ? false
      : (data.videoCodec && data.videoCodec !== 'unknown' && typeof data.canDirectStream === 'boolean'
        ? data.canDirectStream
        : !state.video.name.endsWith('.mkv'));

    const pref = getAudioLanguagePreference();
    const decision = planPreferenceApplication({
      tracks: probedTracks,
      preference: pref,
      currentTrackId: state.activeAudioTrackRef,
      manualSelection: state.manualSelection?.videoId === state.video.id ? state.manualSelection : null,
      videoEnded: state.ended,
      autoplayPending: state.autoplayPending,
      switchPending: Boolean(coordinator.pending),
      recovering: state.recovering
    });
    if (decision.apply) {
      switchAudioTrack(decision.targetTrackId, { reason: 'preference-discovered' });
      return { switched: true, reason: 'preference-discovered', trackId: decision.targetTrackId };
    }
    if (!canDirect && state.activeAudioTrackRef === 'direct' && !state.manualSelection) {
      const fallback = resolvePreferredAudioTrack(probedTracks, pref);
      switchAudioTrack(fallback.trackId || '0', { reason: 'conversion-required' });
      return { switched: true, reason: 'conversion-required', trackId: fallback.trackId || '0' };
    }
    return { switched: false, reason: decision.reason };
  };

  const onLoadedMetadata = (rawVideoDur = state.duration) => {
    state.convertedLoadPending = false;
    state.elementDuration = rawVideoDur;
    if (state.ended) {
      coordinator.invalidate();
      state.paused = true;
      return { ignoredEnded: true };
    }
    const pending = coordinator.consume();
    if (pending) {
      let resumeAt = pending.position;
      if (!pending.converted && rawVideoDur > 0) {
        resumeAt = Math.max(0, Math.min(pending.position, rawVideoDur - 0.2));
        state.elementTime = resumeAt;
      } else if (pending.converted && state.duration > 0.2) {
        resumeAt = Math.max(0, Math.min(pending.position, state.duration - 0.2));
      }
      state.currentTimeRef = resumeAt;
      state.paused = !pending.shouldPlay;
      return { applied: pending.kind, position: resumeAt, shouldPlay: pending.shouldPlay };
    }
    if (state.pendingInitialResume > 0 && !isConverted()) {
      state.elementTime = state.pendingInitialResume;
      state.currentTimeRef = state.pendingInitialResume;
      state.pendingInitialResume = 0;
    }
    return { applied: null, position: effectivePosition() };
  };

  const canTriggerEof = () => !coordinator.pending && !state.convertedLoadPending;

  const badge = () => describeActiveAudioBadge({
    selectedTrackId: state.selectedTrack,
    audioTracks: state.audioTracks,
    isConverted: isConverted(),
    preferredLanguage: getAudioLanguagePreference()
  });

  return {
    state,
    coordinator,
    isConverted,
    effectivePosition,
    openVideo,
    switchAudioTrack,
    applyAudioDelay,
    applyQuality,
    applySeek,
    toggleCompatibilityTranscode,
    retryPlayback,
    onDiscoveryResult,
    onLoadedMetadata,
    canTriggerEof,
    badge
  };
}

test('session language carries across available, unavailable fallback, and later available videos with differing indices', () => {
  clearAudioLanguagePreference();
  clearSessionMediaInfo();
  const player = createSessionPlaybackHarness();

  const vid1 = { id: 'v1', name: 'Ep1.mp4', duration: 600 };
  const vid2 = { id: 'v2', name: 'Ep2.mkv', duration: 600 };
  const vid3 = { id: 'v3', name: 'Ep3.mp4', duration: 600 };
  const vid4 = { id: 'v4', name: 'Ep4.mp4', duration: 600 };

  // Video 1 starts direct (English track 0), user selects Hindi at trackIndex 2
  player.openVideo(vid1, { autoPlay: true });
  player.onLoadedMetadata(600);
  player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'eng', title: 'English' },
      { trackIndex: 1, lang: 'tam', title: 'Tamil' },
      { trackIndex: 2, lang: 'hin', title: 'Hindi' }
    ]
  });
  player.state.elementTime = 45;
  player.switchAudioTrack('2', { reason: 'user-selection' });
  player.onLoadedMetadata(555);

  assert.equal(player.state.selectedTrack, '2');
  assert.equal(player.state.activeAudioTrackRef, '2');
  assert.match(player.state.src, /audioTrack=2/);
  assert.equal(player.badge().text, 'Stereo • Hindi (hi)');
  assert.equal(player.badge().isFallback, false);

  // Video 2 (MKV) has Hindi at trackIndex 1 -> selects index 1, not index 2
  player.openVideo(vid2, { autoPlay: true });
  player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: false,
    audioTracks: [
      { trackIndex: 0, lang: 'tel', title: 'Telugu' },
      { trackIndex: 1, lang: 'hin', title: 'Hindi' }
    ]
  });
  player.onLoadedMetadata(600);
  assert.equal(player.state.selectedTrack, '1');
  assert.equal(player.state.activeAudioTrackRef, '1');
  assert.match(player.state.src, /audioTrack=1/);
  assert.equal(player.badge().text, 'Stereo • Hindi (hi)');

  // Video 3 (MP4) does NOT have Hindi -> falls back to direct/original (English) while keeping Hindi preference
  player.openVideo(vid3, { autoPlay: true });
  player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'eng', title: 'English' },
      { trackIndex: 1, lang: 'spa', title: 'Spanish' }
    ]
  });
  assert.equal(player.state.selectedTrack, 'direct');
  assert.equal(getAudioLanguagePreference()?.base, 'hi');
  assert.equal(player.badge().text, 'Direct • English (en)');
  assert.equal(player.badge().isFallback, true);

  // Video 4 (MP4) has Hindi at trackIndex 0 -> keeps direct playback because original track IS Hindi!
  player.openVideo(vid4, { autoPlay: true });
  const res4 = player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'hin', title: 'Hindi' },
      { trackIndex: 1, lang: 'eng', title: 'English' }
    ]
  });
  assert.equal(res4.switched, false);
  assert.equal(res4.reason, 'direct-is-preferred');
  assert.equal(player.state.selectedTrack, 'direct');
  assert.doesNotMatch(player.state.src, /convert=true/);
  assert.equal(player.badge().text, 'Direct • Hindi (hi)');
  assert.equal(player.badge().isFallback, false);

  // Session end resets preference -> Video 1 returns to default direct track
  clearAudioLanguagePreference();
  clearSessionMediaInfo();
  player.openVideo(vid1, { autoPlay: true });
  assert.equal(player.state.selectedTrack, 'direct');
});

test('switching tracks while playing or paused, and after seeking near start or end, preserves position and play state', () => {
  clearAudioLanguagePreference();
  clearSessionMediaInfo();
  const player = createSessionPlaybackHarness();

  const vid = { id: 'seek-vid', name: 'Movie.mp4', duration: 100 };
  player.openVideo(vid, { autoPlay: true });
  player.onLoadedMetadata(100);
  player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'eng' },
      { trackIndex: 1, lang: 'hin' }
    ]
  });

  // Near beginning while playing
  player.applySeek(0.5);
  player.switchAudioTrack('1');
  assert.match(player.state.src, /ss=0\.5/);
  let meta = player.onLoadedMetadata(99.5);
  assert.equal(meta.position, 0.5);
  assert.equal(meta.shouldPlay, true);
  assert.equal(player.state.paused, false);

  // Pause, seek near end (within EOF threshold), switch back to direct
  player.state.paused = true;
  player.applySeek(98.5);
  player.switchAudioTrack('direct');
  // While switch is pending, EOF check must NOT trigger prematurely
  assert.equal(player.canTriggerEof(), false);
  meta = player.onLoadedMetadata(100);
  assert.equal(meta.position, 98.5);
  assert.equal(meta.shouldPlay, false);
  assert.equal(player.state.paused, true);
  assert.equal(player.canTriggerEof(), true);

  // Converted HLS switch at 80s where element duration is remaining 20s must NOT clamp position down to 19.8s!
  player.state.paused = false;
  player.applySeek(80);
  player.switchAudioTrack('1');
  meta = player.onLoadedMetadata(20);
  assert.equal(meta.position, 80, 'converted remaining duration must not clamp full-timeline position');
  assert.equal(player.effectivePosition(), 80);
});

test('delayed discovery before loadedmetadata preserves resume position and avoids repeated restarts', () => {
  clearAudioLanguagePreference();
  clearSessionMediaInfo();
  setAudioLanguagePreference({ code: 'hi', base: 'hi', name: 'hindi', display: 'Hindi (hi)' });

  const vid = { id: 'resume-vid', name: 'Episode.mp4', duration: 600 };
  const player = createSessionPlaybackHarness({ [vid.id]: { currentTime: 185 } });

  // Initial cold open starts direct with pending resume=185 (element.currentTime is still 0 before loadedmetadata)
  player.openVideo(vid, { autoPlay: true });
  assert.equal(player.state.selectedTrack, 'direct');
  assert.equal(player.state.pendingInitialResume, 185);

  // Track discovery finishes BEFORE loadedmetadata arrives!
  const firstDiscovery = player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'eng' },
      { trackIndex: 1, lang: 'hin' }
    ]
  });
  assert.equal(firstDiscovery.switched, true);
  assert.equal(firstDiscovery.trackId, '1');
  assert.match(player.state.src, /audioTrack=1/);
  assert.match(player.state.src, /ss=185/, 'resume position must not be lost when discovery arrives early');

  const meta = player.onLoadedMetadata(415);
  assert.equal(meta.position, 185);

  const loadsAfterFirst = player.state.loadCount;
  // Duplicate discovery notification must NOT restart the stream
  const secondDiscovery = player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'eng' },
      { trackIndex: 1, lang: 'hin' }
    ]
  });
  assert.equal(secondDiscovery.switched, false);
  assert.equal(player.state.loadCount, loadsAfterFirst);
});

test('failed discovery preserves preference and video-end guards late switch resume', () => {
  clearAudioLanguagePreference();
  clearSessionMediaInfo();
  setAudioLanguagePreference({ code: 'es', base: 'es', name: 'spanish', display: 'Spanish (es)' });

  const vid = { id: 'err-vid', name: 'Clip.mp4', duration: 100 };
  const player = createSessionPlaybackHarness();
  player.openVideo(vid, { autoPlay: true });

  // Probe failure returns unknown codec + und track -> preference survives intact
  const failRes = player.onDiscoveryResult({
    videoCodec: 'unknown',
    canDirectStream: false,
    audioTracks: [{ trackIndex: 0, lang: 'und' }]
  });
  assert.equal(getAudioLanguagePreference()?.base, 'es');
  assert.equal(failRes.switched, true); // moves to conversion-required track 0
  player.onLoadedMetadata(100);

  // Switch starts, then video hits end before loadedmetadata arrives -> late metadata must stay paused/ignored
  player.switchAudioTrack('0', { reason: 'user-selection' });
  player.state.ended = true;
  const late = player.onLoadedMetadata(100);
  assert.equal(late.ignoredEnded, true);
  assert.equal(player.state.paused, true);
});

test('nonzero audioDelay survives track switch, quality change, compatibility toggle, seek, and retry without doubling', () => {
  clearAudioLanguagePreference();
  clearSessionMediaInfo();
  const player = createSessionPlaybackHarness();

  const vid = { id: 'sync-vid', name: 'Show.mp4', duration: 300 };
  player.openVideo(vid, { autoPlay: true });
  player.onLoadedMetadata(300);
  player.onDiscoveryResult({
    videoCodec: 'h264',
    canDirectStream: true,
    audioTracks: [
      { trackIndex: 0, lang: 'eng' },
      { trackIndex: 1, lang: 'hin' }
    ]
  });

  // Start at middle of clip (150s) and delay audio by +0.3s
  player.state.elementTime = 150;
  let delay = stepAudioDelay(0, 1, 0.3);
  player.applyAudioDelay(delay);
  assert.equal(player.isConverted(), true);
  assert.match(player.state.src, /convert=true/);
  assert.match(player.state.src, /audioDelay=0\.3/);
  assert.match(player.state.src, /ss=150/);
  player.onLoadedMetadata(150);

  // Switch audio language to Hindi -> delay stays 0.3, not lost or doubled
  player.state.elementTime = 10;
  player.switchAudioTrack('1');
  assert.match(player.state.src, /audioTrack=1/);
  assert.match(player.state.src, /ss=160/);
  assert.equal(player.state.src.match(/audioDelay=/g)?.length, 1);
  assert.match(player.state.src, /audioDelay=0\.3/);
  player.onLoadedMetadata(140);

  // Quality change -> 720p keeps audioDelay=0.3
  player.state.elementTime = 5;
  player.applyQuality(720, 2000);
  assert.match(player.state.src, /quality=720/);
  assert.match(player.state.src, /audioDelay=0\.3/);
  assert.equal(player.state.src.match(/audioDelay=/g)?.length, 1);
  player.onLoadedMetadata(135);

  // Compatibility transcode toggle -> keeps audioDelay=0.3
  player.toggleCompatibilityTranscode();
  assert.match(player.state.src, /transcodeVideo=true/);
  assert.match(player.state.src, /audioDelay=0\.3/);
  player.onLoadedMetadata(135);

  // Seek -> keeps audioDelay=0.3 and updates audioSeekOffset
  player.applySeek(250);
  assert.match(player.state.src, /ss=250/);
  assert.match(player.state.src, /audioDelay=0\.3/);
  assert.equal(player.effectivePosition(), 250);

  // Retry -> keeps audioDelay=0.3
  player.retryPlayback();
  assert.match(player.state.src, /audioDelay=0\.3/);
  assert.equal(player.state.src.match(/audioDelay=/g)?.length, 1);

  // Negative delay (-0.4s) advances audio cleanly
  player.applyAudioDelay(-0.4);
  assert.match(player.state.src, /audioDelay=-0\.4/);

  // Next video resets per-file audioDelay to 0 while keeping Hindi preference
  const nextVid = { id: 'sync-vid-2', name: 'Show2.mp4', duration: 300 };
  player.openVideo(nextVid, { autoPlay: true });
  assert.equal(player.state.audioDelay, 0);
  assert.doesNotMatch(player.state.src, /audioDelay=/);
});

'use strict';

const video = document.getElementById('video');
const statusEl = document.getElementById('status');
const detailEl = document.getElementById('session-detail');
const metaEl = document.getElementById('session-meta');
const diagnosticsEl = document.getElementById('diagnostics');
const mediaSelect = document.getElementById('media-select');

const state = {
  paired: false,
  sessionReason: null,
  captions: 'off',
  media: 'sample.mp4',
  mediaLoaded: false,
  claimFailed: false,
  events: [],
};

const testButtons = [
  'play', 'pause', 'seek-back', 'seek-fwd', 'seek-half',
  'fs-dom', 'fs-native', 'cc-en', 'cc-es', 'cc-off', 'audio-1', 'audio-2',
];

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = `status status-${kind}`;
}

function setButtonsEnabled(enabled) {
  for (const id of testButtons) {
    const el = document.getElementById(id);
    if (el) el.disabled = !enabled;
  }
}

function note(message) {
  const line = `${new Date().toISOString()} ${message}`;
  state.events.push(line);
  if (state.events.length > 80) state.events.shift();
}

function reasonText(reason) {
  switch (reason) {
    case 'pairing_required': return 'Pairing required - open a one-time pairing link.';
    case 'revoked': return 'Session revoked by the host.';
    case 'expired': return 'Device session expired.';
    case 'unknown_device': return 'Unknown device session.';
    case 'unauthorized': return 'Unauthorized response.';
    default: return 'Pairing required.';
  }
}

async function refreshSession() {
  try {
    const response = await fetch('/api/session', {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (response.ok) {
      const body = await response.json();
      state.paired = Boolean(body.paired);
      state.sessionReason = null;
      setStatus('Paired - session active', 'ok');
      detailEl.textContent = 'The server accepted the HttpOnly device cookie.';
      metaEl.textContent = 'session: paired';
      setButtonsEnabled(true);
      if (!state.mediaLoaded) loadMedia();
      note('session paired');
      return;
    }
    const body = await response.json().catch(() => ({}));
    state.paired = false;
    state.sessionReason = body.reason || (response.status === 401 ? 'unauthorized' : 'error');
    setStatus(reasonText(state.sessionReason), 'warn');
    detailEl.textContent = 'Media requests are rejected until a valid device session exists.';
    metaEl.textContent = `session: ${state.sessionReason}`;
    setButtonsEnabled(false);
    stopMedia();
    note(`session rejected: ${state.sessionReason}`);
  } catch (error) {
    state.paired = false;
    state.sessionReason = 'unreachable';
    setStatus('Test server unreachable', 'bad');
    detailEl.textContent = error.message || 'The test server did not respond.';
    metaEl.textContent = 'session: unreachable';
    setButtonsEnabled(false);
    stopMedia();
    note('session request failed');
  }
}

function stopMedia() {
  state.mediaLoaded = false;
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch (_) {
    /* ignore */
  }
}

function loadMedia() {
  if (!state.paired) return;
  state.mediaLoaded = true;
  // Track elements are present before the device session exists. Reload them
  // after pairing so the cookie-protected VTT files are fetched with the
  // session instead of remaining in a failed state from the unpaired page.
  for (const track of document.querySelectorAll('track')) {
    const src = track.getAttribute('src');
    if (src) track.src = `${src}?session=${Date.now()}`;
  }
  video.src = `/api/video/${encodeURIComponent(state.media)}`;
  video.load();
  note(`media loaded: ${state.media}`);
}

async function claimPairing() {
  const searchParams = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const code = searchParams.get('pair') || searchParams.get('pairCode') ||
    hashParams.get('pair') || hashParams.get('pairCode');
  if (!code || !/^[0-9a-fA-F]{32}$/.test(code)) return;
  state.claimFailed = false;
  setStatus('Pairing...', 'checking');
  note('pair claim started');
  try {
    const response = await fetch('/api/pair/claim', {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.ok && body.paired) {
      history.replaceState({}, document.title, '/');
      note('pair claim accepted');
      await refreshSession();
      return;
    }
    let text = 'Pairing failed';
    let kind = 'bad';
    if (response.status === 410 || body.error === 'expired') {
      text = 'Pairing expired';
      kind = 'warn';
    } else if (response.status === 429) {
      text = 'Pairing rate limited';
      kind = 'warn';
    } else if (response.status === 409 || body.error === 'already_used') {
      text = 'Pairing code already used';
      kind = 'warn';
    } else if (response.status >= 500) {
      text = 'Server error while pairing';
    } else if (response.status === 400 || body.error === 'invalid_code') {
      text = 'Pairing code invalid';
    }
    state.paired = false;
    state.claimFailed = true;
    setStatus(text, kind);
    detailEl.textContent = 'No device session was created. The page did not expose the pairing code.';
    metaEl.textContent = 'session: not paired';
    setButtonsEnabled(false);
    note(`pair claim rejected status=${response.status}`);
  } catch (error) {
    state.claimFailed = true;
    setStatus('Pairing server unreachable', 'bad');
    detailEl.textContent = error.message || 'The pairing request failed.';
    metaEl.textContent = 'session: unreachable';
    setButtonsEnabled(false);
    note('pair claim request failed');
  }
}

function seekBy(delta) {
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  let next = video.currentTime + delta;
  if (duration > 0) next = Math.max(0, Math.min(duration - 0.25, next));
  else next = Math.max(0, next);
  video.currentTime = next;
  note(`seek to ${next.toFixed(2)}`);
}

function seekHalf() {
  if (!Number.isFinite(video.duration) || video.duration <= 0) return;
  video.currentTime = video.duration / 2;
  note('seek to 50%');
}

function setCaptions(lang) {
  state.captions = lang;
  const tracks = video.textTracks;
  for (let i = 0; i < tracks.length; i += 1) {
    const track = tracks[i];
    const matches = lang !== 'off' && track.language === lang;
    track.mode = matches ? 'showing' : 'disabled';
  }
  note(`captions ${lang}`);
}

function setAudioTrack(index) {
  const tracks = video.audioTracks;
  if (!tracks || typeof tracks.length !== 'number') {
    note('audioTracks API unavailable');
    return;
  }
  for (let i = 0; i < tracks.length; i += 1) {
    tracks[i].enabled = i === index;
  }
  note(`audio track ${index}`);
}

function enterFullscreenDom() {
  const request = video.requestFullscreen || video.webkitRequestFullscreen;
  if (!request) {
    note('DOM fullscreen unavailable');
    return;
  }
  Promise.resolve(request.call(video)).then(
    () => note('DOM fullscreen entered'),
    () => note('DOM fullscreen rejected')
  );
}

function enterFullscreenNative() {
  if (typeof video.webkitEnterFullscreen !== 'function') {
    note('native fullscreen unavailable');
    return;
  }
  try {
    video.webkitEnterFullscreen();
    note('native fullscreen requested');
  } catch (_) {
    note('native fullscreen rejected');
  }
}

function bufferedEnd() {
  try {
    if (!video.buffered || video.buffered.length === 0) return 0;
    return video.buffered.end(video.buffered.length - 1);
  } catch (_) {
    return 0;
  }
}

function diagnosticsText() {
  const tracks = [];
  for (let i = 0; i < video.textTracks.length; i += 1) {
    const track = video.textTracks[i];
    tracks.push(`${track.language || '?'}:${track.mode}`);
  }
  let audio = 'unavailable';
  if (video.audioTracks && typeof video.audioTracks.length === 'number') {
    audio = `${video.audioTracks.length}`;
  }
  return [
    `session: ${state.paired ? 'paired' : (state.sessionReason || 'not paired')}`,
    `media: ${state.media}`,
    `currentTime: ${video.currentTime.toFixed(2)}`,
    `duration: ${Number.isFinite(video.duration) ? video.duration.toFixed(2) : 'n/a'}`,
    `paused: ${video.paused}`,
    `readyState: ${video.readyState}`,
    `networkState: ${video.networkState}`,
    `bufferedEnd: ${bufferedEnd().toFixed(2)}`,
    `video: ${video.videoWidth}x${video.videoHeight}`,
    `textTracks: ${tracks.join(', ') || 'none'}`,
    `audioTracks: ${audio}`,
    `fullscreen: ${document.fullscreenElement ? 'dom' : (video.webkitDisplayingFullscreen ? 'native' : 'no')}`,
    `last events:`,
    ...state.events.slice(-6),
  ].join('\n');
}

function updateDiagnostics() {
  diagnosticsEl.textContent = diagnosticsText();
}

function wireControls() {
  document.getElementById('play').addEventListener('click', () => {
    video.play().then(() => note('play')).catch((error) => note(`play rejected: ${error.name}`));
  });
  document.getElementById('pause').addEventListener('click', () => {
    video.pause();
    note('pause');
  });
  document.getElementById('seek-back').addEventListener('click', () => seekBy(-10));
  document.getElementById('seek-fwd').addEventListener('click', () => seekBy(10));
  document.getElementById('seek-half').addEventListener('click', seekHalf);
  document.getElementById('fs-dom').addEventListener('click', enterFullscreenDom);
  document.getElementById('fs-native').addEventListener('click', enterFullscreenNative);
  document.getElementById('cc-en').addEventListener('click', () => setCaptions('en'));
  document.getElementById('cc-es').addEventListener('click', () => setCaptions('es'));
  document.getElementById('cc-off').addEventListener('click', () => setCaptions('off'));
  document.getElementById('audio-1').addEventListener('click', () => setAudioTrack(0));
  document.getElementById('audio-2').addEventListener('click', () => setAudioTrack(1));
  mediaSelect.addEventListener('change', () => {
    state.media = mediaSelect.value;
    state.mediaLoaded = false;
    if (state.paired) loadMedia();
    note(`media selected: ${state.media}`);
  });
}

function wireVideoEvents() {
  for (const name of ['play', 'pause', 'seeking', 'seeked', 'waiting', 'playing', 'ended', 'stalled', 'error', 'loadedmetadata', 'canplay']) {
    video.addEventListener(name, () => {
      if (name === 'error') note(`video error code=${video.error ? video.error.code : 'unknown'}`);
      else note(`video event: ${name}`);
      updateDiagnostics();
    });
  }
  video.addEventListener('timeupdate', updateDiagnostics);
  setInterval(updateDiagnostics, 500);
}

async function init() {
  wireControls();
  wireVideoEvents();
  setButtonsEnabled(false);
  updateDiagnostics();
  await claimPairing();
  if (!state.claimFailed) await refreshSession();
  updateDiagnostics();
}

window.__test = {
  state,
  video,
  refreshSession,
  claimPairing,
  loadMedia,
  seekBy,
  seekHalf,
  setCaptions,
  setAudioTrack,
  enterFullscreenDom,
  enterFullscreenNative,
  diagnostics: diagnosticsText,
  events: () => state.events.slice(),
};

window.addEventListener('error', (event) => {
  note(`window error: ${event.message || 'unknown'}`);
});
window.addEventListener('unhandledrejection', (event) => {
  note(`unhandled rejection: ${event.reason && event.reason.name ? event.reason.name : 'unknown'}`);
});

init();

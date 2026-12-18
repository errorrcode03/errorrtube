import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceSwitchCoordinator } from './sourceSwitch.js';
import { planQualitySwitch } from './videoQuality.js';
import { buildStreamUrl } from './helpers.js';

/**
 * The player replaces the media source for every deliberate switch (quality,
 * audio track/language, audio boost) and applies the recorded position and
 * play/pause state when the new source's metadata arrives. These tests model
 * that exact flow with a fake <video> element so the ordering rules are
 * verifiable without a browser:
 * - begin() on each switch (with the position and play state captured BEFORE
 *   the source is replaced),
 * - consume() on loadedmetadata to apply the pending state,
 * - invalidate() for source replacements that are not user switches.
 */

const TEST_VIDEO = {
  id: 'file-123',
  name: 'movie.mkv',
  videoMediaMetadata: { durationMillis: 600000 }
};

function buildSwitchUrl({ track, position, boost, converted, qualityHeight = 0, maxBitrateKbps = null }) {
  return buildStreamUrl(TEST_VIDEO, {
    track,
    ss: converted ? position : 0,
    boostVal: converted ? boost : 1,
    transcodeVid: converted,
    maxBitrateKbps,
    qualityHeight
  });
}

function createFakePlayer() {
  const coordinator = createSourceSwitchCoordinator();
  const state = {
    src: '',
    loadCount: 0,
    paused: true,
    elementTime: 0,
    timelineOffset: 0,
    applied: null,
    staleApplications: 0
  };

  const position = () => state.timelineOffset + state.elementTime;

  // Mirrors performSourceSwitch in VideoPlayer.jsx.
  const performSwitch = ({ kind, track, boost = 1, converted, qualityHeight = 0, maxBitrateKbps = null }) => {
    // The media element reports `paused: true` as soon as its source is being
    // replaced, so a pending switch's recorded intent is authoritative while
    // a load is outstanding. This mirrors the real player's ordering rule.
    const outstanding = coordinator.pending;
    const wasPlaying = outstanding ? outstanding.shouldPlay : !state.paused;
    // When an earlier switch has not loaded yet, its captured position wins
    // (the element is still on the pre-switch source/timeline).
    const switchPosition = outstanding ? outstanding.position : Math.max(0, position());
    const entry = coordinator.begin({ kind, position: switchPosition, shouldPlay: wasPlaying, converted });
    const plan = planQualitySwitch({
      buildUrl: ({ converted: planConverted, ss }) => buildSwitchUrl({
        track,
        position: ss,
        boost,
        converted: planConverted,
        qualityHeight,
        maxBitrateKbps
      }),
      position: switchPosition,
      playing: wasPlaying,
      converted,
      wasConverted: state.timelineOffset > 0,
      qualityHeight
    });
    state.src = plan.url;
    state.timelineOffset = plan.seekOffset;
    state.loadCount += 1;
    state.paused = !plan.shouldPlay;
    return entry;
  };

  // Mirrors the pending-switch branch of handleLoadedMetadata.
  const fireLoadedMetadata = (elementDuration = 600) => {
    const pending = coordinator.consume();
    if (!pending) {
      // The generic path (resume/other handling) must not apply a stale entry.
      return null;
    }
    const maxSeekable = elementDuration > 0 ? elementDuration - 0.2 : pending.position;
    const resumeAt = Math.max(0, Math.min(pending.position, maxSeekable));
    if (!pending.converted) state.elementTime = resumeAt;
    state.applied = { kind: pending.kind, position: resumeAt, shouldPlay: pending.shouldPlay };
    state.paused = !pending.shouldPlay;
    return state.applied;
  };

  return { coordinator, state, performSwitch, fireLoadedMetadata, position };
}

test('quality switch while playing preserves video identity, position and playing state', () => {
  const player = createFakePlayer();
  player.state.src = 'direct';
  player.state.paused = false;
  player.state.timelineOffset = 120; // converted stream started at 120s
  player.state.elementTime = 30.5; // now at 150.5s in the full timeline

  player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 720 });
  assert.equal(player.state.loadCount, 1);
  assert.ok(player.state.src.includes('file-123'), 'the switched URL must keep the same video id');
  assert.ok(player.state.src.includes('quality=720'));

  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'quality-change');
  assert.equal(applied.position, 150.5, 'the full-timeline position must survive the reload');
  assert.equal(applied.shouldPlay, true, 'playing before the switch means playing after it');
});

test('audio track switch while paused stays paused and keeps the position', () => {
  const player = createFakePlayer();
  player.state.paused = true;
  player.state.timelineOffset = 60;
  player.state.elementTime = 12;

  player.performSwitch({ kind: 'audio-track', track: '1', converted: true });
  assert.equal(player.state.paused, true, 'no resume may be triggered for a paused player');
  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'audio-track');
  assert.equal(applied.shouldPlay, false);
  assert.equal(applied.position, 72);
  assert.equal(player.state.paused, true);
});

test('audio boost switch on a converted stream reloads with the boost and keeps state', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.timelineOffset = 45;
  player.state.elementTime = 10;

  player.performSwitch({ kind: 'audio-boost', track: '0', boost: 1.5, converted: true });
  assert.ok(player.state.src.includes('boost=1.5'), 'the converted request carries the server-side boost');
  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'audio-boost');
  assert.equal(applied.position, 55);
  assert.equal(applied.shouldPlay, true);
});

test('boost on a direct stream does not convert the request (applied in place)', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.timelineOffset = 0;
  player.state.elementTime = 33;

  player.performSwitch({ kind: 'audio-boost', track: 'direct', boost: 2, converted: false });
  assert.ok(!player.state.src.includes('convert=true'), 'a direct passthrough must not be forced into conversion');
  assert.ok(!player.state.src.includes('boost='), 'the server boost param only exists on the converted path');
  const applied = player.fireLoadedMetadata();
  assert.equal(applied.position, 33, 'the direct timeline keeps the raw position');
});

test('switching back to the direct track keeps quality demotion consistent and restores position locally', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.timelineOffset = 100;
  player.state.elementTime = 25;

  player.performSwitch({ kind: 'audio-track', track: 'direct', converted: false });
  assert.ok(!player.state.src.includes('convert=true'));
  const applied = player.fireLoadedMetadata();
  assert.equal(applied.position, 125, 'the full-timeline position is seeked locally on the direct source');
  assert.equal(applied.shouldPlay, true);
});

test('rapid consecutive selections: only the newest switch applies', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.timelineOffset = 0;
  player.state.elementTime = 10;

  // User clicks 480p, then immediately 1080p before the first source loads.
  player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 480 });
  player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 1080 });
  assert.equal(player.state.loadCount, 2, 'each selection opens its own media request');
  assert.ok(player.state.src.includes('quality=1080'), 'the element ends on the newest source');

  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'quality-change');
  assert.equal(applied.position, 10);
  // Only one application ever happened: the newest selection's.
  assert.equal(player.state.src.includes('quality=480'), false);
});

test('rapid selection while the element is transiently paused still resumes playback', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.elementTime = 20;

  player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 480 });
  // Replacing the source makes the real element report paused before the new
  // metadata arrives. That transient state must not be mistaken for a user
  // pause during a second, immediate selection.
  player.state.paused = true;
  player.state.elementTime = 0;
  player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 1080 });

  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'quality-change');
  assert.equal(applied.position, 20, 'the original pre-switch position is carried forward');
  assert.equal(applied.shouldPlay, true, 'a playing viewer stays playing across rapid switches');
});

test('a stale earlier switch completing last cannot replace the newer source or state', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.timelineOffset = 0;
  player.state.elementTime = 5;

  // Earlier quality selection...
  const earlier = player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 480 });
  const earlierUrl = player.state.src;
  // ...superseded by a newer audio-language selection.
  player.performSwitch({ kind: 'audio-track', track: '1', converted: true });
  assert.ok(player.state.src.includes('audioTrack=1'), 'newest selection owns the element');

  // The newer source's metadata arrives first and applies normally.
  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'audio-track');
  assert.equal(player.state.src, player.state.src);

  // The stale earlier switch "completes last" (its load attempt is resolved
  // after the newer one already won): consuming again must yield nothing and
  // must not reapply the old quality position or URL.
  assert.equal(earlier.kind, 'quality-change');
  const stale = player.coordinator.consume();
  assert.equal(stale, null, 'the stale entry must never be applied');
  assert.ok(!player.state.src.includes('quality=480'), 'the stale URL must not replace the newer source');
  assert.notEqual(player.state.src, earlierUrl);
  assert.equal(player.state.applied.kind, 'audio-track', 'the newer application is untouched');
});

test('rapid boost + track + quality changes converge on one coherent source', () => {
  const player = createFakePlayer();
  player.state.paused = false;
  player.state.elementTime = 0;

  player.performSwitch({ kind: 'audio-boost', track: '0', boost: 1.5, converted: true });
  player.performSwitch({ kind: 'audio-track', track: '2', boost: 1.5, converted: true });
  player.performSwitch({ kind: 'quality-change', track: '2', boost: 1.5, converted: true, qualityHeight: 720 });

  assert.ok(player.state.src.includes('audioTrack=2'));
  assert.ok(player.state.src.includes('quality=720'));
  assert.ok(player.state.src.includes('boost=1.5'), 'all preserved settings land in the final request');
  const applied = player.fireLoadedMetadata();
  assert.equal(applied.kind, 'quality-change', 'the newest selection state is the one applied');
  assert.equal(player.coordinator.pending, null);
});

test('invalidation on a seek or video change drops any pending switch entry', () => {
  const player = createFakePlayer();
  player.performSwitch({ kind: 'quality-change', track: '0', converted: true, qualityHeight: 720 });

  // The user seeks (converted seek replaces the source itself).
  player.coordinator.invalidate();
  assert.equal(player.coordinator.pending, null);
  assert.equal(player.fireLoadedMetadata(), null, "the seek's own load must not apply the stale switch state");

  // A video change also invalidates; the generation keeps advancing so no
  // older begin() entry can ever be consumed by a newer load.
  player.performSwitch({ kind: 'audio-boost', track: '0', converted: true });
  player.coordinator.invalidate();
  assert.equal(player.coordinator.consume(), null);
  assert.ok(player.coordinator.generation >= 4);
});

test('consume applies each pending entry exactly once', () => {
  const coordinator = createSourceSwitchCoordinator();
  coordinator.begin({ kind: 'quality-change', position: 42, shouldPlay: true, converted: true });
  const first = coordinator.consume();
  assert.equal(first.position, 42);
  assert.equal(first.shouldPlay, true);
  assert.equal(coordinator.consume(), null, 'repeated metadata events must not reapply the switch');
  assert.equal(coordinator.pending, null);
});

test('begin sanitizes positions and records play state for both directions', () => {
  const coordinator = createSourceSwitchCoordinator();
  const playing = coordinator.begin({ kind: 'audio-track', position: -5, shouldPlay: true, converted: true });
  assert.equal(playing.position, 0);
  assert.equal(playing.shouldPlay, true);
  const paused = coordinator.begin({ kind: 'audio-boost', position: 10, shouldPlay: false, converted: false });
  assert.equal(paused.position, 10);
  assert.equal(paused.shouldPlay, false);
  assert.equal(paused.generation, 2);
});

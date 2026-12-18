import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONFIGURATION_HASH,
  configurationSections,
  inPlaybackControls,
  isConfigurationHash,
  isOfferableSortChoice,
  librarySortChoices,
  persistPlaybackQuality,
  playbackQualityChoices,
  readPlaybackQuality,
  resolvePrimaryView
} from './configuration.js';
import { LIBRARY_SORT_OPTIONS, sortItemsByOrder } from './librarySort.js';
import { QUALITY_LEVELS, qualityLevelForLabel } from './videoQuality.js';

function mockStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); }
  };
}

test('the Configuration page has a dedicated, restorable hash route', () => {
  assert.equal(CONFIGURATION_HASH, '#configuration');
  assert.equal(isConfigurationHash('#configuration'), true);
  assert.equal(isConfigurationHash('#configuration?utm=1'), true);
  assert.equal(isConfigurationHash('#settings'), false);
  assert.equal(isConfigurationHash(''), false);
  assert.equal(isConfigurationHash(null), false);
  assert.equal(isConfigurationHash(undefined), false);
  // The hash must not collide with the watch path or the settings modal.
  assert.equal(isConfigurationHash('#configurationx'), false);
});

test('the page exposes Library and Playback sections in that order', () => {
  const sections = configurationSections();
  assert.deepEqual(sections.map((s) => s.id), ['library', 'playback']);
  assert.deepEqual(sections.map((s) => s.label), ['Library', 'Playback']);
});

test('Configuration is a top-level destination and never shadowed by search or watch routes', () => {
  // Configuration wins while open so the navbar entry always shows the page.
  assert.equal(resolvePrimaryView({ configurationOpen: true, searchQuery: 'dune' }), 'configuration');
  assert.equal(resolvePrimaryView({ configurationOpen: true, watchRouteId: 'file-1' }), 'configuration');
  // Closing it reveals the previous surface, which stays intact.
  assert.equal(resolvePrimaryView({ configurationOpen: false, searchQuery: 'dune' }), 'search');
  assert.equal(resolvePrimaryView({ configurationOpen: false, watchRouteId: 'file-1' }), 'watch');
  assert.equal(resolvePrimaryView({ configurationOpen: false, searchQuery: '   ' }), 'library');
  assert.equal(resolvePrimaryView({}), 'library');
});

test('the Library section offers the existing sorts plus both unwatched orders with exact labels', () => {
  const choices = librarySortChoices();
  const longLabels = choices.map((c) => c.longLabel);
  const values = choices.map((c) => c.value);
  // Existing choices remain available.
  assert.deepEqual(values.slice(0, 4), ['date-desc', 'date-asc', 'name-asc', 'name-desc']);
  assert.ok(longLabels.includes('Date Added (Newest)'));
  assert.ok(longLabels.includes('Date Added (Oldest)'));
  assert.ok(longLabels.includes('Title (A - Z)'));
  assert.ok(longLabels.includes('Title (Z - A)'));
  // Exact unwatched labels.
  assert.ok(longLabels.includes('Unwatched (Old to New)'));
  assert.ok(longLabels.includes('Unwatched (New to Old)'));
  // Consistent with the shared library catalog and unique labels.
  assert.deepEqual(values, [...LIBRARY_SORT_OPTIONS]);
  assert.equal(new Set(longLabels).size, longLabels.length);
  assert.equal(new Set(choices.map((c) => c.label)).size, choices.length);
  // Unwatched choices carry their account/upload-time description.
  const unwatched = choices.filter((c) => c.value.startsWith('unwatched-'));
  for (const choice of unwatched) {
    assert.match(choice.description, /this account has not watched/);
    assert.match(choice.description, /upload time/);
    assert.match(choice.description, /never modified time/);
  }
  for (const choice of choices.filter((c) => !c.value.startsWith('unwatched-'))) {
    assert.equal(choice.description, '');
  }
});

test('every offered sort choice is accepted by the actual library sort engine', () => {
  const items = [
    { id: 'a', name: 'A.mp4', createdTime: '2024-01-01T00:00:00Z' },
    { id: 'f', name: 'Folder', isFolder: true, createdTime: '2023-01-01T00:00:00Z' },
    { id: 'b', name: 'B.mp4', createdTime: '2024-02-01T00:00:00Z' }
  ];
  for (const choice of librarySortChoices()) {
    assert.equal(isOfferableSortChoice(choice.value), true);
    const sorted = sortItemsByOrder(items, choice.value);
    // Sorting never drops items (folders survive every order).
    assert.equal(sorted.length, items.length);
  }
  assert.equal(isOfferableSortChoice('relevance'), false, 'catalog-search-only sorts are not library choices');
  assert.equal(isOfferableSortChoice('made-up'), false);
});

test('the Playback section offers the player\u2019s own quality tiers', () => {
  const choices = playbackQualityChoices();
  assert.equal(choices[0].id, 'auto');
  assert.equal(choices[0].label, 'Auto');
  assert.deepEqual(choices.slice(1).map((c) => c.id), QUALITY_LEVELS.map((l) => l.label));
  for (const choice of choices.slice(1)) {
    assert.ok(qualityLevelForLabel(choice.id), 'the player can resolve every offered tier label');
  }
});

test('playback quality persists through the player\u2019s own storage and round-trips', () => {
  const storage = mockStorage();
  assert.equal(readPlaybackQuality(storage), 'auto', 'the default is Auto');
  assert.equal(persistPlaybackQuality('720p', storage), '720p');
  assert.equal(storage.getItem('errorrtube.playbackQuality'), '720p');
  assert.equal(readPlaybackQuality(storage), '720p', 'a saved choice restores after refresh');
  assert.equal(persistPlaybackQuality('auto', storage), 'auto');
  assert.equal(storage.getItem('errorrtube.playbackQuality'), 'auto');
});

test('the Configuration page writes each account\u2019s own playback quality key', () => {
  const storage = mockStorage();
  assert.equal(persistPlaybackQuality('1080p', storage, 'account-a'), '1080p');
  assert.equal(persistPlaybackQuality('480p', storage, 'account-b'), '480p');
  assert.equal(readPlaybackQuality(storage, 'account-a'), '1080p');
  assert.equal(readPlaybackQuality(storage, 'account-b'), '480p');
  assert.equal(readPlaybackQuality(storage, 'account-c'), 'auto', 'a fresh account never inherits another account\u2019s choice');
  assert.equal(storage.getItem('errorrtube.playbackQuality'), null, 'no account choice leaks into the global key');
});

test('unknown quality labels are rejected and never written', () => {
  const storage = mockStorage();
  persistPlaybackQuality('720p', storage);
  assert.equal(persistPlaybackQuality('9999p', storage), null);
  assert.equal(persistPlaybackQuality('relevance', storage), null);
  assert.equal(persistPlaybackQuality(null, storage), null);
  assert.equal(storage.getItem('errorrtube.playbackQuality'), '720p', 'the previous saved value is untouched');
});

test('in-playback controls are documented as player pointers, not second preferences', () => {
  const controls = inPlaybackControls();
  const ids = controls.map((c) => c.id);
  assert.deepEqual(ids, ['audio-boost', 'audio-language', 'quality-live']);
  for (const control of controls) {
    // Each pointer explains that the control lives in the running player.
    assert.match(control.description, /player/i);
  }
  assert.match(controls.find((c) => c.id === 'audio-boost').description, /position and play state/);
  assert.match(controls.find((c) => c.id === 'quality-live').description, /next video/);
});

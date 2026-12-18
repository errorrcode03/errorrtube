import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAudioTrackList,
  describeActiveAudioBadge,
  describeAudioTrackLanguage,
  describeLanguageForLog,
  isSameLanguage,
  normalizeLanguageCode,
  planPreferenceApplication,
  resolvePreferredAudioTrack
} from './audioLanguage.js';

test('normalizeLanguageCode normalizes aliases, capitalization, accents, and BCP-47 tags', () => {
  assert.deepEqual(normalizeLanguageCode('ENG'), { code: 'eng', base: 'en', primary: 'eng' });
  assert.deepEqual(normalizeLanguageCode('en-US'), { code: 'en-us', base: 'en', primary: 'en' });
  assert.deepEqual(normalizeLanguageCode('en_GB'), { code: 'en-gb', base: 'en', primary: 'en' });
  assert.deepEqual(normalizeLanguageCode('deu'), { code: 'deu', base: 'de', primary: 'deu' });
  assert.deepEqual(normalizeLanguageCode('GER'), { code: 'ger', base: 'de', primary: 'ger' });
  assert.deepEqual(normalizeLanguageCode('fre'), { code: 'fre', base: 'fr', primary: 'fre' });
  assert.deepEqual(normalizeLanguageCode('fra'), { code: 'fra', base: 'fr', primary: 'fra' });
  assert.deepEqual(normalizeLanguageCode('Español'), { code: 'espanol', base: 'es', primary: 'espanol' });
  assert.deepEqual(normalizeLanguageCode('Castellano'), { code: 'castellano', base: 'es', primary: 'castellano' });
  assert.deepEqual(normalizeLanguageCode('tgl'), { code: 'tgl', base: 'fil', primary: 'tgl' });
  assert.deepEqual(normalizeLanguageCode('cantonese'), { code: 'cantonese', base: 'zh', primary: 'cantonese' });
  assert.deepEqual(normalizeLanguageCode('iw'), { code: 'iw', base: 'he', primary: 'iw' });

  for (const unknown of ['', 'und', 'UND', 'unknown', 'none', 'orig', 'default', 'n/a']) {
    assert.deepEqual(normalizeLanguageCode(unknown), { code: '', base: null, primary: null });
  }
});

test('describeAudioTrackLanguage handles missing codes, release-group titles, and explicit languageName', () => {
  const genericUnd = describeAudioTrackLanguage({ trackIndex: 0, lang: 'und', title: 'Track 1' }, 0);
  assert.equal(genericUnd.base, null);
  assert.equal(genericUnd.code, '');
  assert.equal(genericUnd.name, 'unknown');

  const releaseGroupHindi = describeAudioTrackLanguage({
    trackIndex: 0,
    lang: 'hin',
    title: 'Toonworld4all.me',
    label: 'Hindi • MP3 (stereo → Stereo AAC)'
  }, 0);
  assert.equal(releaseGroupHindi.base, 'hi');
  assert.equal(releaseGroupHindi.code, 'hin');
  assert.equal(releaseGroupHindi.name, 'hindi');
  assert.equal(releaseGroupHindi.display, 'Hindi (hi)');

  const titleOnlySpanish = describeAudioTrackLanguage({
    trackIndex: 1,
    lang: 'und',
    title: 'Español 5.1'
  }, 1);
  assert.equal(titleOnlySpanish.base, 'es');
  assert.equal(titleOnlySpanish.display, 'Spanish (es)');

  const explicitCustom = describeAudioTrackLanguage({
    trackIndex: 2,
    lang: 'und',
    languageName: 'Valyrian'
  }, 2);
  assert.equal(explicitCustom.base, null);
  assert.equal(explicitCustom.name, 'valyrian');
  assert.equal(isSameLanguage(explicitCustom, { name: 'valyrian' }), true);
});

test('resolvePreferredAudioTrack matches across changed ordering, aliases, regional codes, and duplicates', () => {
  const video1Tracks = [
    { trackIndex: 0, lang: 'hin', title: 'Hindi' },
    { trackIndex: 1, lang: 'tel', title: 'Telugu' },
    { trackIndex: 2, lang: 'tam', title: 'Tamil' }
  ];
  const video2Tracks = [
    { trackIndex: 0, lang: 'tel', title: 'Telugu' },
    { trackIndex: 1, lang: 'tam', title: 'Tamil' },
    { trackIndex: 2, lang: 'hin', title: 'Hindi' }
  ];

  const prefHindi = describeAudioTrackLanguage(video1Tracks[0], 0);
  const res1 = resolvePreferredAudioTrack(video1Tracks, prefHindi);
  assert.equal(res1.matched, true);
  assert.equal(res1.trackId, '0');
  assert.equal(res1.isOriginalTrack, true);

  const res2 = resolvePreferredAudioTrack(video2Tracks, prefHindi);
  assert.equal(res2.matched, true);
  assert.equal(res2.trackId, '2', 'matches Hindi at its new trackIndex 2, never assumes index 0');
  assert.equal(res2.isOriginalTrack, false);

  // Unavailable on video 3 -> deterministic fallback to original track 0
  const video3Tracks = [
    { trackIndex: 0, lang: 'eng', title: 'English' },
    { trackIndex: 1, lang: 'ger', title: 'German' }
  ];
  const res3 = resolvePreferredAudioTrack(video3Tracks, prefHindi);
  assert.equal(res3.matched, false);
  assert.equal(res3.fallback, 'original-track');
  assert.equal(res3.trackId, '0');
  assert.equal(res3.isOriginalTrack, true);

  // Duplicate tracks for same language deterministically choose the first in stream order
  const duplicateEnglish = [
    { trackIndex: 0, lang: 'jpn', title: 'Japanese' },
    { trackIndex: 1, lang: 'eng', title: 'English Main' },
    { trackIndex: 2, lang: 'eng', title: 'Director Commentary' }
  ];
  const resDup = resolvePreferredAudioTrack(duplicateEnglish, { code: 'en', base: 'en' });
  assert.equal(resDup.matched, true);
  assert.equal(resDup.trackId, '1');

  // Specific regional code is preferred when present before falling back to same base language
  const regionalTracks = [
    { trackIndex: 0, lang: 'es-ES', title: 'Spanish Spain' },
    { trackIndex: 1, lang: 'es-MX', title: 'Spanish Latin America' }
  ];
  const resExactRegion = resolvePreferredAudioTrack(regionalTracks, { code: 'es-mx', base: 'es' });
  assert.equal(resExactRegion.matched, true);
  assert.equal(resExactRegion.trackId, '1');
});

test('buildAudioTrackList keeps human-readable languages and distinguishes duplicate-language tracks', () => {
  const list = buildAudioTrackList([
    { trackIndex: 0, lang: 'eng', title: 'Main 5.1', label: 'English • AC3 (5.1 → Stereo AAC)' },
    { trackIndex: 1, lang: 'eng', title: 'Director Commentary', label: 'English • AAC (stereo → Stereo AAC)' },
    { trackIndex: 2, lang: 'kor', title: 'Korean', label: 'Audio Track 3 • AAC (stereo → Stereo AAC)' }
  ], { includeDirect: true });

  assert.equal(list.length, 4);
  assert.equal(list[0].id, '0');
  assert.equal(list[1].id, '1');
  assert.notEqual(list[0].label, list[1].label, 'duplicate language tracks should remain distinguishable in UI');
  assert.match(list[1].label, /Director Commentary/);
  assert.match(list[2].label, /^Korean \(ko\)/);
  assert.equal(list[3].id, 'direct');
});

test('planPreferenceApplication never throws when blocked and handles direct vs converted transitions', () => {
  const tracks = [
    { trackIndex: 0, lang: 'eng', title: 'English' },
    { trackIndex: 1, lang: 'hin', title: 'Hindi' }
  ];

  // Blocked states must return cleanly without throwing (regression for TDZ ReferenceError)
  assert.deepEqual(planPreferenceApplication({ tracks, preference: null, currentTrackId: 'direct' }), {
    apply: false,
    reason: 'blocked',
    resolution: null
  });
  assert.equal(planPreferenceApplication({
    tracks,
    preference: { code: 'hi', base: 'hi' },
    currentTrackId: 'direct',
    manualSelection: { videoId: 'v1', trackId: '0' }
  }).reason, 'blocked');
  assert.equal(planPreferenceApplication({
    tracks,
    preference: { code: 'hi', base: 'hi' },
    currentTrackId: 'direct',
    videoEnded: true
  }).reason, 'blocked');
  assert.equal(planPreferenceApplication({
    tracks,
    preference: { code: 'hi', base: 'hi' },
    currentTrackId: 'direct',
    switchPending: true
  }).reason, 'blocked');
  assert.equal(planPreferenceApplication({
    tracks,
    preference: { code: 'hi', base: 'hi' },
    currentTrackId: 'direct',
    recovering: true
  }).reason, 'blocked');

  // Original direct track already matches preference -> do not restart
  assert.equal(planPreferenceApplication({
    tracks,
    preference: { code: 'en', base: 'en' },
    currentTrackId: 'direct'
  }).reason, 'direct-is-preferred');

  // Preferred language on non-default track -> apply switch
  const toHindi = planPreferenceApplication({
    tracks,
    preference: { code: 'hi', base: 'hi' },
    currentTrackId: 'direct'
  });
  assert.equal(toHindi.apply, true);
  assert.equal(toHindi.reason, 'switch');
  assert.equal(toHindi.targetTrackId, '1');

  // Already on target track -> no duplicate restart
  assert.equal(planPreferenceApplication({
    tracks,
    preference: { code: 'hi', base: 'hi' },
    currentTrackId: '1'
  }).reason, 'already-active');

  assert.equal(describeLanguageForLog(tracks, '1'), 'Hindi (hi)');
  assert.equal(describeLanguageForLog(tracks, 'direct'), 'Direct Stream');
});

test('describeActiveAudioBadge reflects direct, converted, and fallback language state accurately', () => {
  const tracks = buildAudioTrackList([
    { trackIndex: 0, lang: 'eng', title: 'English' },
    { trackIndex: 1, lang: 'hin', title: 'Hindi' }
  ], { includeDirect: true });

  const directMatch = describeActiveAudioBadge({
    selectedTrackId: 'direct',
    audioTracks: tracks,
    isConverted: false,
    preferredLanguage: { code: 'en', base: 'en' }
  });
  assert.equal(directMatch.text, 'Direct • English (en)');
  assert.equal(directMatch.isFallback, false);

  const directFallback = describeActiveAudioBadge({
    selectedTrackId: 'direct',
    audioTracks: tracks,
    isConverted: false,
    preferredLanguage: { code: 'es', base: 'es' }
  });
  assert.equal(directFallback.text, 'Direct • English (en)');
  assert.equal(directFallback.isFallback, true);

  const stereoHindi = describeActiveAudioBadge({
    selectedTrackId: '1',
    audioTracks: tracks,
    isConverted: true,
    preferredLanguage: { code: 'hi', base: 'hi' }
  });
  assert.equal(stereoHindi.text, 'Stereo • Hindi (hi)');
  assert.equal(stereoHindi.isFallback, false);
});

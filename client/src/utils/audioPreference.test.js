import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearAudioLanguagePreference,
  clearSessionMediaInfo,
  getAudioLanguagePreference,
  getSessionMediaInfo,
  hasAudioLanguagePreference,
  setAudioLanguagePreference,
  setSessionMediaInfo
} from './audioPreference.js';

test('audio language preference stays in memory only and never touches permanent or web storage', () => {
  clearAudioLanguagePreference();
  clearSessionMediaInfo();

  let localWrites = 0;
  let sessionWrites = 0;
  let cookieWrites = 0;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;

  Object.defineProperty(globalThis, 'window', {
    value: {
      localStorage: {
        setItem() { localWrites += 1; },
        getItem() { return null; },
        removeItem() {}
      },
      sessionStorage: {
        setItem() { sessionWrites += 1; },
        getItem() { return null; },
        removeItem() {}
      }
    },
    configurable: true,
    writable: true
  });
  Object.defineProperty(globalThis, 'document', {
    value: {
      get cookie() { return ''; },
      set cookie(_val) { cookieWrites += 1; }
    },
    configurable: true,
    writable: true
  });

  try {
    assert.equal(hasAudioLanguagePreference(), false);
    assert.equal(getAudioLanguagePreference(), null);

    const saved = setAudioLanguagePreference(
      { code: 'hin', base: 'hi', name: 'hindi', display: 'Hindi (hi)' },
      { videoId: 'vid-1', trackId: '2', trackIndex: 2 }
    );
    assert.equal(hasAudioLanguagePreference(), true);
    assert.equal(saved.base, 'hi');
    assert.equal(saved.source.videoId, 'vid-1');

    // Undetermined tracks must not erase an existing preference
    const kept = setAudioLanguagePreference(
      { code: '', base: null, name: 'unknown' },
      { videoId: 'vid-2', trackId: '0', trackIndex: 0 }
    );
    assert.equal(kept.base, 'hi');

    // Custom language name without ISO code is still preserved
    const custom = setAudioLanguagePreference(
      { code: '', base: null, name: 'valyrian', display: 'Valyrian' },
      { videoId: 'vid-3', trackId: '1', trackIndex: 1 }
    );
    assert.equal(custom.name, 'valyrian');

    assert.equal(localWrites, 0);
    assert.equal(sessionWrites, 0);
    assert.equal(cookieWrites, 0);

    // Clearing on session end resets the preference completely
    assert.equal(clearAudioLanguagePreference(), true);
    assert.equal(hasAudioLanguagePreference(), false);
    assert.equal(getAudioLanguagePreference(), null);
    assert.equal(clearAudioLanguagePreference(), false);
  } finally {
    Object.defineProperty(globalThis, 'window', { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: originalDocument, configurable: true, writable: true });
  }
});

test('sessionMediaInfo cache stores pre-probed metadata across remounts and clears on session end', () => {
  clearSessionMediaInfo();
  const info = { videoCodec: 'h264', canDirectStream: true, audioTracks: [{ trackIndex: 0, lang: 'hin' }] };
  setSessionMediaInfo('vid-next', info);
  assert.deepEqual(getSessionMediaInfo('vid-next'), info);
  clearSessionMediaInfo();
  assert.equal(getSessionMediaInfo('vid-next'), null);
});

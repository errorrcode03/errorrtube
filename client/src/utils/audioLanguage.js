/**
 * Audio-language identity for multi-track videos.
 *
 * A video's audio tracks are identified by the language metadata FFprobe
 * reports for each stream (ISO 639-2/B and 639-2/T codes such as `eng`/`en`,
 * `hin`/`hi`, `deu`/`ger`, sometimes mixed case, sometimes a full language name
 * instead of a code, and sometimes missing entirely). Track *index* is only an
 * ordinal inside one file: audio track 1 of one movie can be Hindi and audio
 * track 1 of the next can be English. Everything here therefore matches on
 * stable identity — the normalized code, its primary subtag, and the normalized
 * language name — never on an index.
 *
 * Two decisions this module makes explicit:
 * - Duplicate tracks for one language (two English streams, a main and a
 *   commentary mix): the *first* matching track in the file's own stream order
 *   is the canonical one. Fallbacks prefer that same base language before
 *   falling back to the file's original/default track.
 * - Missing codes (`und`, empty, unknown): they carry no language identity, so
 *   they never match a specific language, never become the preference, and are
 *   only reachable through the fallback (unless an informative language name is
 *   explicitly present).
 */

// ISO 639-1 (or canonical) codes and the ISO 639-2/B, 639-2/T, legacy codes,
// and English/native language names that track metadata may carry.
export const LANGUAGE_ALIASES = Object.freeze({
  af: ['afr', 'afrikaans'],
  am: ['amh', 'amharic'],
  ar: ['ara', 'arabic'],
  as: ['asm', 'assamese'],
  az: ['aze', 'azerbaijani'],
  be: ['bel', 'belarusian'],
  bg: ['bul', 'bulgarian'],
  bn: ['ben', 'bengali', 'bangla'],
  bo: ['bod', 'tib', 'tibetan'],
  bs: ['bos', 'bosnian'],
  ca: ['cat', 'catalan'],
  cs: ['ces', 'cze', 'czech'],
  cy: ['cym', 'wel', 'welsh'],
  da: ['dan', 'danish'],
  de: ['deu', 'ger', 'german', 'deutsch'],
  el: ['ell', 'gre', 'greek'],
  en: ['eng', 'english'],
  es: ['spa', 'spanish', 'espanol', 'español', 'castellano'],
  et: ['est', 'estonian'],
  eu: ['eus', 'baq', 'basque'],
  fa: ['fas', 'per', 'persian', 'farsi'],
  fi: ['fin', 'finnish'],
  fil: ['tl', 'tgl', 'tagalog', 'filipino'],
  fr: ['fra', 'fre', 'french', 'francais', 'français'],
  ga: ['gle', 'irish'],
  gl: ['glg', 'galician'],
  gu: ['guj', 'gujarati'],
  he: ['heb', 'iw', 'hebrew'],
  hi: ['hin', 'hindi'],
  hr: ['hrv', 'scr', 'croatian'],
  hu: ['hun', 'hungarian'],
  hy: ['hye', 'arm', 'armenian'],
  id: ['ind', 'in', 'indonesian'],
  is: ['isl', 'ice', 'icelandic'],
  it: ['ita', 'italian', 'italiano'],
  ja: ['jpn', 'japanese'],
  ka: ['kat', 'geo', 'georgian'],
  kk: ['kaz', 'kazakh'],
  km: ['khm', 'khmer'],
  kn: ['kan', 'kannada'],
  ko: ['kor', 'korean'],
  ks: ['kas', 'kashmiri'],
  la: ['lat', 'latin'],
  lb: ['ltz', 'luxembourgish'],
  lo: ['lao', 'laotian'],
  lt: ['lit', 'lithuanian'],
  lv: ['lav', 'latvian'],
  mi: ['mri', 'mao', 'maori'],
  mk: ['mkd', 'mac', 'macedonian'],
  ml: ['mal', 'malayalam'],
  mn: ['mon', 'mongolian'],
  mr: ['mar', 'marathi'],
  ms: ['msa', 'may', 'malay'],
  mt: ['mlt', 'maltese'],
  my: ['mya', 'bur', 'burmese'],
  nb: ['nob', 'norwegian bokmal'],
  ne: ['nep', 'nepali'],
  nl: ['nld', 'dut', 'dutch', 'flemish'],
  nn: ['nno', 'norwegian nynorsk'],
  no: ['nor', 'norwegian'],
  or: ['ori', 'odia', 'oriya'],
  pa: ['pan', 'punjabi', 'panjabi'],
  pl: ['pol', 'polish'],
  ps: ['pus', 'pashto'],
  pt: ['por', 'portuguese', 'portugues', 'português'],
  ro: ['ron', 'rum', 'mo', 'romanian', 'moldavian'],
  ru: ['rus', 'russian'],
  sa: ['san', 'sanskrit'],
  sd: ['snd', 'sindhi'],
  si: ['sin', 'sinhala', 'sinhalese'],
  sk: ['slk', 'slo', 'slovak'],
  sl: ['slv', 'slovenian'],
  so: ['som', 'somali'],
  sq: ['sqi', 'alb', 'albanian'],
  sr: ['srp', 'scc', 'serbian'],
  sv: ['swe', 'swedish'],
  sw: ['swa', 'swahili'],
  ta: ['tam', 'tamil'],
  te: ['tel', 'telugu'],
  th: ['tha', 'thai'],
  tr: ['tur', 'turkish'],
  uk: ['ukr', 'ukrainian'],
  ur: ['urd', 'urdu'],
  uz: ['uzb', 'uzbek'],
  vi: ['vie', 'vietnamese'],
  yi: ['yid', 'ji', 'yiddish'],
  zh: ['zho', 'chi', 'chinese', 'mandarin', 'cantonese', 'cmn', 'yue']
});

// Raw audio-language values that mean "no language information".
const UNKNOWN_CODES = new Set([
  '', 'und', 'unk', 'unknown', 'none', 'null', 'n/a', 'na', '-', 'mul', 'zxx', 'orig', 'original', 'default'
]);

const GENERIC_NON_LANGUAGE_TOKENS = new Set([
  'audio', 'track', 'stereo', 'mono', 'surround', 'aac', 'ac3', 'eac3', 'dts', 'mp3',
  'opus', 'flac', 'vorbis', 'pcm', 'dolby', 'atmos', 'ch', 'channel', 'channels',
  'main', 'dub', 'dubbed', 'commentary', 'director', 'descriptive', 'stream', 'direct',
  'converter', 'universal'
]);

const ALIAS_TO_BASE = (() => {
  const map = new Map();
  for (const [base, aliases] of Object.entries(LANGUAGE_ALIASES)) {
    map.set(base, base);
    for (const alias of aliases) {
      if (!map.has(alias)) map.set(alias, base);
    }
  }
  return map;
})();

const UNKNOWN_NAME = 'unknown';

function foldText(value) {
  if (typeof value !== 'string') return '';
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

/**
 * Split free text into comparable words: "English • AAC (Stereo)", "eng",
 * "English 5.1" and "English (UK)" all compare through these tokens.
 */
export function tokenizeLanguageText(value) {
  const folded = foldText(value);
  if (!folded) return [];
  return folded
    .split(/[^a-z]+/)
    .filter((token) => token.length >= 2);
}

/**
 * Normalize one raw language code into `{ code, base, primary }`.
 * `code` is the cleaned raw code, `base` its canonical language when known,
 * and `primary` the first subtag of a BCP-47 tag ("en-US" -> "en").
 */
export function normalizeLanguageCode(rawValue) {
  const folded = foldText(rawValue).replace(/[_\s]+/g, '-');
  const tokens = folded.split(/[-.]/).filter(Boolean);
  if (tokens.length === 0) return { code: '', base: null, primary: null };

  const strictLang = /^[a-z]{2,3}$/;
  let codePart = '';
  if (strictLang.test(tokens[0])) {
    codePart = tokens[0];
  } else {
    const aliasToken = tokens.find((token) => ALIAS_TO_BASE.has(token));
    if (aliasToken) codePart = aliasToken;
  }
  // Region/script subtags (en-us, zh-hant, hi-in) are covered by the primary
  // subtag for base matching while `code` retains the exact BCP-47 tag.
  const primary = codePart || null;
  if (!primary || UNKNOWN_CODES.has(primary)) return { code: '', base: null, primary: null };
  const base = ALIAS_TO_BASE.get(primary) || primary;
  const cleanTag = /^[a-z0-9-]+$/.test(folded) ? folded : primary;
  return { code: cleanTag || primary, base, primary };
}

/** Normalize a free-form language name/title into a comparable token string. */
export function normalizeLanguageName(rawValue) {
  const tokens = tokenizeLanguageText(rawValue)
    .filter((token) => !UNKNOWN_CODES.has(token) && !GENERIC_NON_LANGUAGE_TOKENS.has(token));
  if (tokens.length === 0) return '';
  const known = tokens.find((token) => ALIAS_TO_BASE.has(token));
  return known || tokens[0];
}

/**
 * Build a normalized descriptor for one raw language hint. Accepts a code, a
 * name, or both; `name` is used when the code carries no identity.
 */
export function normalizeLanguage(rawCode, rawName = '') {
  const codeInfo = normalizeLanguageCode(rawCode);
  const name = normalizeLanguageName(rawName);
  if (codeInfo.primary) {
    return {
      code: codeInfo.code,
      base: codeInfo.base,
      name: name || UNKNOWN_NAME,
      rawCode: codeInfo.code,
      rawName: name
    };
  }
  const fromName = name ? normalizeLanguageCode(name) : { code: '', base: null, primary: null };
  if (fromName.primary) {
    return {
      code: fromName.code,
      base: fromName.base,
      name,
      rawCode: '',
      rawName: name
    };
  }
  return {
    code: '',
    base: null,
    name: name || UNKNOWN_NAME,
    rawCode: '',
    rawName: name
  };
}

const TRACK_LANGUAGE_KEYS = ['lang', 'language', 'languageCode', 'language_code', 'iso639', 'iso_639', 'code'];
const TRACK_EXPLICIT_NAME_KEYS = ['languageName', 'language_name'];
const TRACK_TEXT_NAME_KEYS = ['title', 'label', 'name'];

export function resolveTrackId(track = {}, index = 0) {
  if (track && track.id != null && String(track.id).trim() !== '') {
    return String(track.id).trim();
  }
  if (track && Number.isInteger(track.trackIndex) && track.trackIndex >= 0) {
    return String(track.trackIndex);
  }
  return String(index);
}

/**
 * Language identity of one discovered audio track, independent of its index.
 * Returns `{ code, base, name, display, index, trackId, key }`; `base` is null
 * for a track with no usable language metadata.
 */
export function describeAudioTrackLanguage(track = {}, index = 0) {
  let rawCode = '';
  for (const key of TRACK_LANGUAGE_KEYS) {
    const value = track?.[key];
    if (typeof value === 'string' && value.trim()) {
      rawCode = value;
      break;
    }
  }

  let info = normalizeLanguageCode(rawCode);
  let explicitLangName = '';
  for (const key of TRACK_EXPLICIT_NAME_KEYS) {
    const value = track?.[key];
    if (typeof value === 'string' && value.trim()) {
      explicitLangName = value;
      break;
    }
  }

  let fallbackText = explicitLangName;
  if (!fallbackText) {
    for (const key of TRACK_TEXT_NAME_KEYS) {
      const value = track?.[key];
      if (typeof value === 'string' && value.trim()) {
        fallbackText = value;
        break;
      }
    }
  }

  let inferredName = '';
  if (!info.primary) {
    const candidates = [explicitLangName, ...TRACK_TEXT_NAME_KEYS.map((key) => track?.[key])];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const tokens = tokenizeLanguageText(candidate);
      const knownToken = tokens.find((token) => ALIAS_TO_BASE.has(token));
      if (knownToken) {
        const fromName = normalizeLanguageCode(knownToken);
        if (fromName.primary) {
          info = fromName;
          inferredName = knownToken;
          break;
        }
      }
    }
    if (!info.primary && explicitLangName) {
      inferredName = normalizeLanguageName(explicitLangName);
    }
  } else if (explicitLangName) {
    inferredName = normalizeLanguageName(explicitLangName);
  }

  const base = info.primary ? info.base : null;
  const resolvedName = inferredName
    || (base && DISPLAY_NAMES[base] ? DISPLAY_NAMES[base].toLowerCase() : '')
    || UNKNOWN_NAME;
  const trackIndex = Number.isInteger(track?.trackIndex) && track.trackIndex >= 0
    ? track.trackIndex
    : index;
  const trackId = resolveTrackId(track, index);

  return {
    index,
    trackIndex,
    trackId,
    code: info.code,
    base,
    name: resolvedName,
    display: displayLanguageLabel({
      base,
      name: resolvedName,
      fallback: track?.label || fallbackText || `Track ${trackIndex + 1}`
    }),
    key: base ? `${base}|${info.code || base}` : (resolvedName !== UNKNOWN_NAME ? `name|${resolvedName}` : `und|${trackId}`)
  };
}

/**
 * True when two descriptors (or a descriptor and a preference) represent the
 * same spoken language: same normalized base code, or matching alias/name when
 * a code is missing.
 */
export function isSameLanguage(a, b) {
  if (!a || !b) return false;
  const aBase = a.base || null;
  const bBase = b.base || null;
  if (aBase && bBase) {
    return aBase === bBase;
  }
  const aNameBase = aBase || (a.name && a.name !== UNKNOWN_NAME ? (ALIAS_TO_BASE.get(a.name) || null) : null);
  const bNameBase = bBase || (b.name && b.name !== UNKNOWN_NAME ? (ALIAS_TO_BASE.get(b.name) || null) : null);
  if (aNameBase && bNameBase) return aNameBase === bNameBase;

  const aName = a.name && a.name !== UNKNOWN_NAME ? a.name : null;
  const bName = b.name && b.name !== UNKNOWN_NAME ? b.name : null;
  if (aName && bName && !aBase && !bBase) return aName === bName;
  return false;
}

const DISPLAY_NAMES = Object.freeze({
  af: 'Afrikaans', am: 'Amharic', ar: 'Arabic', as: 'Assamese', az: 'Azerbaijani',
  be: 'Belarusian', bg: 'Bulgarian', bn: 'Bengali', bo: 'Tibetan', bs: 'Bosnian',
  ca: 'Catalan', cs: 'Czech', cy: 'Welsh', da: 'Danish', de: 'German',
  el: 'Greek', en: 'English', es: 'Spanish', et: 'Estonian', eu: 'Basque',
  fa: 'Persian', fi: 'Finnish', fil: 'Filipino', fr: 'French', ga: 'Irish',
  gl: 'Galician', gu: 'Gujarati', he: 'Hebrew', hi: 'Hindi', hr: 'Croatian',
  hu: 'Hungarian', hy: 'Armenian', id: 'Indonesian', is: 'Icelandic', it: 'Italian',
  ja: 'Japanese', ka: 'Georgian', kk: 'Kazakh', km: 'Khmer', kn: 'Kannada',
  ko: 'Korean', ks: 'Kashmiri', la: 'Latin', lb: 'Luxembourgish', lo: 'Lao',
  lt: 'Lithuanian', lv: 'Latvian', mi: 'Maori', mk: 'Macedonian', ml: 'Malayalam',
  mn: 'Mongolian', mr: 'Marathi', ms: 'Malay', mt: 'Maltese', my: 'Burmese',
  nb: 'Norwegian Bokmal', ne: 'Nepali', nl: 'Dutch', nn: 'Norwegian Nynorsk',
  no: 'Norwegian', or: 'Odia', pa: 'Punjabi', pl: 'Polish', ps: 'Pashto',
  pt: 'Portuguese', ro: 'Romanian', ru: 'Russian', sa: 'Sanskrit', sd: 'Sindhi',
  si: 'Sinhala', sk: 'Slovak', sl: 'Slovenian', so: 'Somali', sq: 'Albanian',
  sr: 'Serbian', sv: 'Swedish', sw: 'Swahili', ta: 'Tamil', te: 'Telugu',
  th: 'Thai', tr: 'Turkish', uk: 'Ukrainian', ur: 'Urdu', uz: 'Uzbek',
  vi: 'Vietnamese', yi: 'Yiddish', zh: 'Chinese'
});

/**
 * Human-readable label for an audio language: "English (en)", "Track 1" for an
 * undetermined track. Used by the player's track menu and status badge.
 */
export function displayLanguageLabel({ base = null, name = UNKNOWN_NAME, fallback = '' } = {}) {
  const title = (base && DISPLAY_NAMES[base]) || (name && name !== UNKNOWN_NAME ? capitalizeName(name) : '');
  if (!title) return fallback || 'Original audio';
  const code = base ? ` (${base})` : '';
  return `${title}${code}`;
}

function capitalizeName(name) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => (part === 'cc' ? 'CC' : part.charAt(0).toUpperCase() + part.slice(1)))
    .join(' ');
}

function hasPreferenceIdentity(preference) {
  return Boolean(
    preference &&
    (preference.base || preference.code || (preference.name && preference.name !== UNKNOWN_NAME))
  );
}

/**
 * Pick the track the player should use for a video, given an optional
 * session preference.
 *
 * Returns a plan object so the caller (and tests) can see exactly why a track
 * was chosen:
 * - `source`: 'preference' | 'original'
 * - `matched`: the preferred language was available
 * - `fallback`: 'none' | 'base-language' | 'original-track'
 * - `isOriginalTrack`: true when the chosen track is the file's first stream
 * - `track`: the chosen track (or null when the video publishes no tracks)
 *
 * Matching order:
 *   1. exact normalized tag (`entry.code === preference.code`) if specific,
 *   2. first matching stream via `isSameLanguage` (normalized base/alias/name),
 *   3. first track whose base language matches the preference's primary subtag,
 *   4. otherwise the first track in the file (the original/default track).
 */
export function resolvePreferredAudioTrack(tracks = [], preference = null) {
  const list = Array.isArray(tracks) ? tracks : [];
  const described = list.map((track, index) => ({
    ...describeAudioTrackLanguage(track, index),
    track
  }));

  if (described.length === 0) {
    return {
      track: null,
      trackId: null,
      source: 'original',
      matched: false,
      fallback: 'none',
      isOriginalTrack: false,
      described
    };
  }

  const original = described[0];

  if (hasPreferenceIdentity(preference)) {
    const prefCode = typeof preference.code === 'string' ? preference.code.toLowerCase() : '';
    if (prefCode) {
      const exactTag = described.find((entry) => entry.code && entry.code === prefCode);
      if (exactTag) {
        return {
          track: exactTag.track,
          trackId: exactTag.trackId,
          source: 'preference',
          matched: true,
          fallback: 'none',
          isOriginalTrack: exactTag === original,
          described
        };
      }
    }

    const exact = described.find((entry) => isSameLanguage(entry, preference));
    if (exact) {
      return {
        track: exact.track,
        trackId: exact.trackId,
        source: 'preference',
        matched: true,
        fallback: 'none',
        isOriginalTrack: exact === original,
        described
      };
    }

    const preferenceBase = preference.base
      || (preference.code && normalizeLanguageCode(preference.code).base)
      || (preference.name ? normalizeLanguageCode(preference.name).base : null);
    if (preferenceBase) {
      const sameBase = described.find((entry) => entry.base === preferenceBase);
      if (sameBase) {
        return {
          track: sameBase.track,
          trackId: sameBase.trackId,
          source: 'preference',
          matched: true,
          fallback: 'base-language',
          isOriginalTrack: sameBase === original,
          described
        };
      }
    }

    return {
      track: original.track,
      trackId: original.trackId,
      source: 'original',
      matched: false,
      fallback: 'original-track',
      isOriginalTrack: true,
      described
    };
  }

  return {
    track: original.track,
    trackId: original.trackId,
    source: 'original',
    matched: false,
    fallback: 'none',
    isOriginalTrack: true,
    described
  };
}

function extractLabelSuffix(rawLabel) {
  if (typeof rawLabel !== 'string') return '';
  const idx = rawLabel.indexOf('•');
  if (idx === -1) return '';
  return rawLabel.slice(idx + 1).trim();
}

function cleanTrackTitleForDuplicate(rawTitle, base) {
  if (typeof rawTitle !== 'string') return '';
  const trimmed = rawTitle.trim();
  if (!trimmed) return '';
  const lowered = foldText(trimmed);
  if (UNKNOWN_CODES.has(lowered)) return '';
  if (base && DISPLAY_NAMES[base] && lowered === foldText(DISPLAY_NAMES[base])) return '';
  const tokens = tokenizeLanguageText(trimmed);
  if (tokens.length === 1 && (tokens[0] === base || ALIAS_TO_BASE.get(tokens[0]) === base)) {
    return '';
  }
  return trimmed;
}

/** Track objects (id/trackIndex/lang/label/display/base/name/isConverter) from a probe payload. */
export function buildAudioTrackList(probedAudioTracks = [], { includeDirect = false, directLabel = 'Direct Stream (Original Unmodified Stream)' } = {}) {
  const rawList = Array.isArray(probedAudioTracks) ? probedAudioTracks : [];
  const describedList = rawList.map((t, index) => describeAudioTrackLanguage(t || {}, index));

  const baseCounts = new Map();
  for (const desc of describedList) {
    if (desc.base) {
      baseCounts.set(desc.base, (baseCounts.get(desc.base) || 0) + 1);
    }
  }

  const list = rawList.map((t, index) => {
    const described = describedList[index];
    const trackIndex = described.trackIndex;
    const isDuplicateBase = Boolean(described.base && (baseCounts.get(described.base) || 0) > 1);
    const suffix = extractLabelSuffix(t?.label);
    const extraTitle = isDuplicateBase ? cleanTrackTitleForDuplicate(t?.title, described.base) : '';

    let label;
    if (described.base || (described.name && described.name !== UNKNOWN_NAME)) {
      const parts = [described.display];
      if (extraTitle && !suffix.toLowerCase().includes(extraTitle.toLowerCase())) {
        parts.push(extraTitle);
      }
      if (suffix) {
        parts.push(suffix);
      }
      label = parts.join(' • ');
    } else {
      label = t?.label || `Track ${trackIndex + 1}`;
    }

    return {
      id: described.trackId,
      trackIndex,
      label,
      display: described.display,
      lang: described.code || 'und',
      base: described.base,
      name: described.name,
      languageName: t?.languageName || t?.language_name || '',
      title: t?.title || '',
      isConverter: true
    };
  });

  if (includeDirect) {
    list.push({
      id: 'direct',
      trackIndex: null,
      label: directLabel,
      display: 'Direct Audio',
      lang: 'orig',
      base: null,
      name: UNKNOWN_NAME,
      isConverter: false
    });
  }
  return list;
}

/** 'direct' is a passthrough mode (the file's original audio), not a track. */
export function isDirectTrackId(trackId) {
  return trackId === 'direct';
}

export function isNumericTrackId(trackId) {
  return /^\d+$/.test(String(trackId ?? ''));
}

/** Human-readable description of a track id for logs. */
export function describeLanguageForLog(tracks = [], trackId) {
  if (isDirectTrackId(trackId)) return 'Direct Stream';
  const target = String(trackId ?? '');
  const list = Array.isArray(tracks) ? tracks : [];
  for (let i = 0; i < list.length; i++) {
    const described = describeAudioTrackLanguage(list[i] || {}, i);
    if (described.trackId === target) {
      return described.display || `Track ${described.trackIndex + 1}`;
    }
  }
  return target ? `Track ${target}` : 'Original audio';
}

/**
 * Derive the player's displayed active language and stream mode badge from the
 * current track id, discovered track list, conversion state, and session
 * preference. Keeps UI copy aligned with the actual delivered track.
 */
export function describeActiveAudioBadge({
  selectedTrackId = 'direct',
  audioTracks = [],
  isConverted = false,
  preferredLanguage = null
} = {}) {
  const list = Array.isArray(audioTracks) ? audioTracks : [];
  const trackId = selectedTrackId == null ? 'direct' : String(selectedTrackId);
  const directMode = isDirectTrackId(trackId) && !isConverted;

  let activeEntry = null;
  if (isDirectTrackId(trackId)) {
    activeEntry = list.find((trk) => trk && trk.id !== 'direct' && (trk.trackIndex === 0 || trk.id === '0'))
      || list.find((trk) => trk && trk.id !== 'direct')
      || null;
  } else {
    activeEntry = list.find((trk) => trk && String(trk.id) === trackId) || null;
  }

  const described = activeEntry ? describeAudioTrackLanguage(activeEntry, activeEntry.trackIndex ?? 0) : null;
  const languageDisplay = described && (described.base || (described.name && described.name !== UNKNOWN_NAME))
    ? described.display
    : '';

  const modeLabel = directMode ? 'Direct Audio' : 'Stereo Audio';
  const text = languageDisplay
    ? `${directMode ? 'Direct' : 'Stereo'} • ${languageDisplay}`
    : (directMode ? 'Direct Audio' : 'Stereo Audio Active');

  const isFallback = Boolean(
    hasPreferenceIdentity(preferredLanguage) &&
    described &&
    !isSameLanguage(described, preferredLanguage)
  );

  return {
    text,
    languageDisplay,
    modeLabel,
    isFallback
  };
}

/**
 * Decide whether an already-loaded video should be switched to the session's
 * preferred language once track discovery has finished.
 *
 * This is the "discovery finished after playback started" case. Replacing the
 * source is a visible restart, so it only happens when it is both wanted and
 * safe:
 * - wanted: a preference exists, its track exists in this video, and the
 *   current track is not already that language (no repeated restarts, also
 *   when a probe is answered twice),
 * - safe: nobody asked for a specific track yet (`manualSelection`), playback
 *   has not ended and autoplay is not counting down, no source switch is in
 *   flight, and no recovery/seek is replacing the source.
 * A direct passthrough keeps the original audio; nothing restarts when that
 * original track is already the preferred language (English MP4, English
 * preference). A language switch onto a non-default track always uses the
 * converted stream.
 */
export function planPreferenceApplication({
  tracks = [],
  preference = null,
  currentTrackId = null,
  manualSelection = null,
  videoEnded = false,
  autoplayPending = false,
  switchPending = false,
  recovering = false
} = {}) {
  if (!hasPreferenceIdentity(preference) || manualSelection || videoEnded || autoplayPending || switchPending || recovering) {
    return { apply: false, reason: 'blocked', resolution: null };
  }

  const resolution = resolvePreferredAudioTrack(tracks, preference);
  if (!resolution.matched || !resolution.trackId) {
    return { apply: false, reason: 'unavailable', resolution };
  }

  const targetTrackId = resolution.trackId;
  const currentId = currentTrackId == null ? '' : String(currentTrackId);
  if (currentId === targetTrackId) {
    return { apply: false, reason: 'already-active', resolution, targetTrackId };
  }

  if (isDirectTrackId(currentId) && resolution.isOriginalTrack) {
    // Direct playback delivers the file's first/original track. Keep it when
    // that original track already is the preferred language.
    return { apply: false, reason: 'direct-is-preferred', resolution, targetTrackId };
  }

  return { apply: true, reason: 'switch', resolution, targetTrackId };
}

export const UNKNOWN_LANGUAGE_NAME = UNKNOWN_NAME;

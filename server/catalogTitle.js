"use strict";

/**
 * server/catalogTitle.js
 *
 * Pure, dependency-free display-title suggestions for the video catalog.
 *
 * Drive filenames are scene/release names ("Shaun.The.Sheep.S02E20.mkv").
 * They are never renamed or moved: this module only derives a readable title
 * from the existing name, the containing folder, and (when available) an
 * embedded media title. Low-confidence results deliberately fall back to the
 * original filename and are flagged so the owner can review them.
 */

const VIDEO_EXTENSION_RE = /\.(mp4|mkv|avi|mov|webm|m4v|wmv|flv|mpe?g|ts|m2ts|ogv|3gp|divx|vob)$/i;
const TRAILING_JUNK_RE = /^[\s\-–—:;,._]+|[\s\-–—:;,._]+$/g;
const BRACKET_RE = /\[([^\]]*)\]?|\{([^}]*)\}?/g;
const PAREN_RE = /\(([^)]*)\)/g;

// Release-scene vocabulary. Only whole tokens are removed so titles that
// happen to contain a word like "Web" keep it.
const RELEASE_TOKENS = new Set([
  '2160p', '1440p', '1080p', '1080i', '720p', '576p', '480p', '360p', '240p',
  '4k', '8k', 'uhd', 'fhd', 'hd', 'sd', 'hdr', 'hdr10', 'hdr10plus', 'dv', 'dovi', 'sdr',
  'x264', 'x265', 'h264', 'h265', 'hevc', 'avc', 'av1', 'vp9', '10bit', '8bit', '10-bit', '8-bit',
  'bluray', 'blu-ray', 'bdrip', 'brrip', 'bdremux', 'remux', 'webrip', 'web-dl', 'webdl', 'web',
  'hdtv', 'pdtv', 'dvdrip', 'dvd', 'dvd5', 'dvd9', 'hdrip', 'cam', 'camrip', 'ts', 'telesync',
  'aac', 'aac2', 'ac3', 'eac3', 'dts', 'dtshd', 'dd', 'ddp', 'dd+', 'atmos', 'truehd', 'flac', 'opus', 'mp3',
  'multi', 'dual', 'audio', 'subs', 'sub', 'subbed', 'dubbed', 'dub', 'proper', 'repack', 'rerip',
  'extended', 'uncut', 'unrated', 'limited', 'internal', 'complete', 'amzn', 'dsnp', 'hotstar',
  'netflix', 'nf', 'webhd', 'hdcam', 'predvd', 'pre-dvd', 'dubbed', 'esub', 'esubs', 'hc',
  'xvid', 'divx', 'hevc10', 'avc1', 'truehd7', 'yts', 'yify', 'rarbg'
]);

const LANGUAGE_TOKENS = new Set([
  'hindi', 'tamil', 'telugu', 'english', 'japanese', 'korean', 'malayalam', 'kannada',
  'bengali', 'marathi', 'punjabi', 'urdu', 'chinese', 'mandarin', 'cantonese', 'french',
  'spanish', 'german', 'italian', 'russian', 'arabic', 'thai', 'indonesian', 'portuguese',
  'vietnamese', 'turkish', 'dutch', 'polish', 'swedish', 'hindi-english'
]);

const KNOWN_RELEASE_GROUPS = new Set([
  'yts', 'yts.mx', 'yify', 'rarbg', 'galaxyrg', 'galaxyrg', 'evo', 'ntb', 'psa', 'tigole',
  'qxr', 'fgt', 'kogi', 'anox', 'vyndros', 'deadpool', 'ion10', 'gy6', 'ddp', 'ck', 'cakes',
  'successfulcrab', 'edith', 'mzabi', 'telly', 'ettv', 'eztv', 'sva', 'meech', 'playready'
]);

const GENERIC_FOLDERS = new Set([
  'root', 'my drive', 'drive', 'videos', 'video', 'movies', 'movie', 'library', 'media',
  'new folder', 'untitled', 'untitled folder', 'downloads', 'shared', 'shared library',
  'errorrtube', 'all videos', 'clips', 'clip', 'tv', 'tv shows', 'series', 'shows'
]);

const ACRONYMS = new Set([
  'tv', 'hd', 'fbi', 'csi', 'nba', 'nfl', 'mlb', 'nhl', 'wwe', 'ufc', 'bbc', 'cnn', 'mtv',
  'usa', 'uk', 'us', 'uae', 'nyc', 'la', 'dc', 'marvel', 'dcau', 'ii', 'iii', 'iv', 'vs'
]);

function stripExtension(name) {
  return String(name || '').replace(VIDEO_EXTENSION_RE, '');
}

function normalizeWhitespace(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function extractYear(text) {
  const match = String(text || '').match(/\b(19\d{2}|20\d{2})\b/);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Detects common episode markers while keeping the marker in the title.
 * Returns null when no episode pattern is present.
 */
function detectEpisode(text) {
  // Underscores are word characters, so "_Episode_1" has no word boundary
  // before "Episode". Normalize separators for detection only.
  const value = String(text || '').replace(/_+/g, ' ');
  const patterns = [
    { kind: 'season-episode', re: /\bS(\d{1,2})\s*[._-]?\s*E(\d{1,3})\b/i },
    { kind: 'season-episode', re: /\b(\d{1,2})x(\d{1,3})\b/i },
    { kind: 'season-episode', re: /\b(?:D|S)(\d{1,2})E(\d{1,3})\b/i },
    { kind: 'episode', re: /\bE(?:P)?\s*[._-]?\s*(\d{1,4})\b/i },
    { kind: 'episode-word', re: /\bEpisode\s*[._-]?\s*(\d{1,4})\b/i },
    { kind: 'episode-word', re: /\bEP\s*[._-]?\s*(\d{1,4})\b/i }
  ];
  for (const { kind, re } of patterns) {
    const match = value.match(re);
    if (!match) continue;
    const season = match.length > 2 ? parseInt(match[1], 10) : null;
    const episode = match.length > 2 ? parseInt(match[2], 10) : parseInt(match[1], 10);
    return {
      kind,
      season: Number.isFinite(season) ? season : null,
      episode: Number.isFinite(episode) ? episode : null,
      raw: match[0].replace(/\s+/g, ' ').trim(),
      label: kind === 'season-episode' && Number.isFinite(season)
        ? `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`
        : String(match[0]).replace(/\s+/g, ' ').trim().toUpperCase()
    };
  }
  return null;
}

function isMeaningfulFolderName(folderName) {
  const name = normalizeWhitespace(folderName);
  if (!name || name.length < 2 || name.length > 120) return false;
  if (GENERIC_FOLDERS.has(name.toLowerCase())) return false;
  if (/^(demo-)?[a-z0-9_-]{20,}$/i.test(name)) return false;
  if (!/[a-zA-Z]/.test(name)) return false;
  return true;
}

function cleanFolderName(folderName) {
  if (!isMeaningfulFolderName(folderName)) return '';
  return normalizeWhitespace(String(folderName).replace(/[\r\n\t]+/g, ' ')).slice(0, 80);
}

function isNoiseToken(token) {
  let core = String(token || '').toLowerCase();
  core = core.replace(/^[\s\-–—\[({]+/, '').replace(/[\s\-–—\])}.,;:!?]+$/, '');
  if (!core) return true;
  if (/^(19|20)\d{2}$/.test(core)) return false; // keep release years
  if (RELEASE_TOKENS.has(core)) return true;
  if (LANGUAGE_TOKENS.has(core)) return true;
  if (/^\d{3,4}[pi]$/.test(core)) return true;
  if (/^\d{1,3}(?:\.\d+)?(?:gb|mb|kb|gib|mib)$/.test(core)) return true;
  if (/^[a-f0-9]{8,}$/.test(core)) return true;
  if (/^\d{6,}$/.test(core)) return true;
  if (/^www\./.test(core)) return true;
  if (/^[a-z0-9-]+\.(com|net|org|in|io|me|tv|xyz|cc|to|ws)$/.test(core)) return true;
  if (/^(x|h)26[45](?:[-_.][a-z0-9]+)?$/i.test(core)) return true;
  if (/^(xvid|divx)[-_.][a-z0-9]+$/i.test(core)) return true;
  return false;
}

function removeBracketedNoise(text) {
  let value = String(text || '');
  value = value.replace(BRACKET_RE, (match, square, curly) => {
    const inner = square !== undefined ? square : (curly || '');
    return extractYear(inner) ? ` (${extractYear(inner)}) ` : ' ';
  });
  // Keep a release year in parentheses; drop other parenthetical tags.
  value = value.replace(PAREN_RE, (match, inner) => {
    const year = extractYear(inner);
    return year ? ` (${year}) ` : ' ';
  });
  // Unclosed brackets are common in truncated scene names.
  value = value.replace(/\[[^\]]*$/, ' ').replace(/\{[^}]*$/, ' ').replace(/\([^)]*$/, ' ');
  return value;
}

function smartTitleCase(text) {
  const value = normalizeWhitespace(text);
  if (!value) return value;
  const hasLower = /[a-z]/.test(value);
  const hasUpper = /[A-Z]/.test(value);
  const mixedCase = hasLower && hasUpper;
  if (mixedCase) return value; // preserve intentional casing such as "Shin-chan"
  return value
    .split(' ')
    .map((word) => {
      if (/\d/.test(word) && /^[a-z]*\d[a-z0-9]*$/i.test(word)) return word.toUpperCase();
      if (/^s\d{1,2}e\d{1,3}$/i.test(word)) return word.toUpperCase();
      if (/^e\d{1,4}$/i.test(word)) return word.toUpperCase();
      if (/^[A-Z]{2,5}$/.test(word) || ACRONYMS.has(word.toLowerCase())) {
        return ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word;
      }
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(' ');
}

function trimTrailingReleaseGroup(title) {
  let value = title;
  // Known groups are safe to remove in any casing (YTS.MX, RARBG, EVO...).
  const knownPattern = /[\s._-]+(yts(?:\.mx)?|yify|rarbg|galaxyrg|evo|ntb|psa|tigole|qxr|fgt|kogi|anox|vyndros|deadpool|ion10|gy6|ettv|eztv)$/i;
  const knownMatch = value.match(knownPattern);
  if (knownMatch) value = value.slice(0, value.length - knownMatch[0].length);

  const trailing = value.match(/[\s._-]+([A-Za-z0-9]{2,18})$/);
  if (trailing) {
    const token = trailing[1];
    const isEpisode = /^(s\d{1,2}e\d{1,3}|e\d{1,4}|ep\d{1,4})$/i.test(token);
    const isYear = /^(19|20)\d{2}$/.test(token);
    const knownGroup = KNOWN_RELEASE_GROUPS.has(token.toLowerCase());
    const allCapsGroup = token.length >= 3 && /^[A-Z0-9]+$/.test(token) && /[A-Z]/.test(token) && !isEpisode && !isYear && !/^\d+$/.test(token);
    if (knownGroup || allCapsGroup) value = value.slice(0, value.length - trailing[0].length);
  }
  return value;
}

function cleanMediaTitle(value) {
  const text = normalizeWhitespace(String(value || '').replace(/\.[a-z0-9]{2,4}$/i, ''));
  if (!text || text.length < 2 || text.length > 160) return '';
  if (VIDEO_EXTENSION_RE.test(text)) return '';
  if (/^[\d\W]+$/.test(text)) return '';
  if (/^(untitled|unknown|video|clip|movie|track \d+)$/i.test(text)) return '';
  return text;
}

function deriveSuggestedCategory({ title, episode, folderName }) {
  if (episode && episode.raw) {
    const index = String(title || '').toLowerCase().indexOf(episode.raw.toLowerCase());
    if (index > 1) {
      const prefix = String(title).slice(0, index).replace(TRAILING_JUNK_RE, '').trim();
      if (prefix.length >= 2 && prefix.length <= 80 && /[a-zA-Z]/.test(prefix)) {
        return smartTitleCase(prefix);
      }
    }
  }
  const folder = cleanFolderName(folderName);
  return folder ? smartTitleCase(folder) : '';
}

function fallbackResult(original, episode, year) {
  return {
    title: original || 'Untitled video',
    confidence: 0.2,
    needsReview: true,
    year,
    episode,
    episodeLabel: episode ? episode.label : '',
    category: ''
  };
}

function suggestDisplayTitle({ driveName, folderName = '', mediaTitle = '' } = {}) {
  const original = normalizeWhitespace(String(driveName || '').replace(/[\r\n\t]+/g, ' '));
  if (!original) {
    return { title: 'Untitled video', confidence: 0, needsReview: true, year: null, episode: null, episodeLabel: '', category: '' };
  }

  const stem = normalizeWhitespace(stripExtension(original));
  const episode = detectEpisode(stem);
  const year = extractYear(stem);
  let working = removeBracketedNoise(stem);

  // Protect dotted release-group domains before expanding scene-name dots.
  working = working.replace(/\b(YTS\.MX|YTS\.LT|YTS\.AG|YIFY\.MX|RARBG\.TO)\b/gi, ' YTS ');

  // Scene names use dots as separators. Preserve a single dot (domains, initials)
  // and only expand when the name clearly uses dot-separated words.
  if ((working.match(/\./g) || []).length >= 3) working = working.replace(/\./g, ' ');
  working = working.replace(/_+/g, ' ').replace(/\+/g, ' ').replace(/[•·|]+/g, ' ');
  working = working.replace(/@[A-Za-z0-9_.-]+/g, ' ');
  working = working.replace(/\s+-\s+/g, ' - ');

  const keptTokens = [];
  for (const token of working.split(/\s+/)) {
    if (!token) continue;
    if (/^[-–—/]$/.test(token)) {
      keptTokens.push(token);
      continue;
    }
    // A dotted group such as YTS.MX can leave a bare "MX" token behind.
    if (/^mx$/i.test(token) && keptTokens.length && /yts$/i.test(keptTokens[keptTokens.length - 1])) {
      keptTokens.pop();
      continue;
    }
    if (!isNoiseToken(token)) keptTokens.push(token);
  }
  let title = keptTokens.join(' ').replace(/\s+/g, ' ');

  title = trimTrailingReleaseGroup(title);
  title = title.replace(/\s+([,.;:!?])/g, '$1').replace(TRAILING_JUNK_RE, '').trim();
  title = title.replace(/\s+-\s+$/, '').replace(/\s{2,}/g, ' ');

  const hasLetters = /[a-zA-Z]/.test(title);
  const wordCount = title ? title.split(' ').length : 0;
  const isGarbage = !hasLetters || title.length < 2 || wordCount === 0;
  if (isGarbage) {
    const fallback = fallbackResult(original, episode, year);
    const media = cleanMediaTitle(mediaTitle);
    if (media) {
      return {
        title: media,
        confidence: 0.6,
        needsReview: false,
        year,
        episode,
        episodeLabel: episode ? episode.label : '',
        category: deriveSuggestedCategory({ title: media, episode, folderName })
      };
    }
    return fallback;
  }

  title = smartTitleCase(title);
  const media = cleanMediaTitle(mediaTitle);
  const looksLikeFilename = /\.(mp4|mkv|avi|mov|webm)$/i.test(title) || title.split(' ').length === 1 && /^[a-z0-9]+$/i.test(title);
  if (media && (looksLikeFilename || title.length < 6)) {
    title = media;
  }

  let confidence = 0.92;
  if (title.length < 4) confidence = 0.55;
  if (wordCount === 1 && /^[a-z0-9]{1,5}$/i.test(title)) confidence = 0.5;
  if (/^[\d\W]+$/.test(title)) confidence = 0.2;
  const needsReview = confidence < 0.55;

  return {
    title: needsReview ? original : title,
    confidence,
    needsReview,
    year,
    episode,
    episodeLabel: episode ? episode.label : '',
    category: deriveSuggestedCategory({ title, episode, folderName })
  };
}

module.exports = {
  suggestDisplayTitle,
  deriveSuggestedCategory,
  detectEpisode,
  extractYear,
  stripExtension,
  smartTitleCase,
  isMeaningfulFolderName,
  cleanFolderName
};

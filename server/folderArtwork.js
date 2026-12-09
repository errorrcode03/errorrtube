const axios = require('axios');
const storage = require('./storage');

// Durable in-memory cache synchronized with data/folder_artwork.json
const artworkCache = storage.loadFolderArtwork ? storage.loadFolderArtwork() : {};
const cachedArtworkUrl = (entry) => (typeof entry === 'string' ? entry : entry?.url);
const usedArtworkUrls = new Set(Object.values(artworkCache).map(cachedArtworkUrl).filter(Boolean));
const inFlightSearches = new Map();
const ALLOWED_ARTWORK_HOSTS = [
  'tvmaze.com', 'kitsu.io', 'mzstatic.com', 'wikimedia.org', 'unsplash.com',
  'uhdpaper.com', 'wallpaperaccess.com', 'wallpapercave.com', 'alphacoders.com',
  'sonyliv.com', 'amazon.com', 'wixmp.com'
];

function isAllowedArtworkUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (!url.port || url.port === '443') && !url.username && !url.password &&
      ALLOWED_ARTWORK_HOSTS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
  } catch {
    return false;
  }
}

let saveDebounceTimer = null;
function persistArtworkCache() {
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    try {
      if (storage.saveFolderArtwork) {
        storage.saveFolderArtwork(artworkCache);
      }
    } catch (err) {
      console.warn('[Folder Artwork] Persistence warning:', err.message);
    }
  }, 1000);
}

/**
 * Filter out non-entertainment photos that previously polluted the cache
 * (e.g. photos of buildings, mountains, real people, typewriters, financial scam charts).
 */
function isContaminatedCommonsUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const badPatterns = [
    'Reichstag_building',
    'Mohsen-farzi',
    'Olivetti_Lettera',
    'Mont_Blanc',
    'Biratunga',
    'TV_Guide_Channel_Hardware',
    'Goldfinger123',
    'Sureshsharmaptv63',
    'List_of_all_scams',
    'Bollywood_Showstoppers',
    'Multiverse_-_level_I',
    'Hadas-1'
  ];
  return badPatterns.some(pattern => url.includes(pattern));
}

// Clean any contaminated entries from startup cache
for (const [key, val] of Object.entries(artworkCache)) {
  const url = cachedArtworkUrl(val);
  if (isContaminatedCommonsUrl(url)) {
    delete artworkCache[key];
    usedArtworkUrls.delete(url);
  }
}

/**
 * Curated high-resolution posters specifically for entertainment collections:
 * movies, cartoons, anime, and web series.
 */
const CURATED_ENTERTAINMENT_MAP = {
  'berlin': 'https://static.tvmaze.com/uploads/images/original_untouched/497/1243972.jpg',
  'farzi': 'https://static.tvmaze.com/uploads/images/original_untouched/446/1115765.jpg',
  'panchayat': 'https://static.tvmaze.com/uploads/images/original_untouched/517/1293627.jpg',
  'panchyat': 'https://static.tvmaze.com/uploads/images/original_untouched/517/1293627.jpg',
  'mirzapur': 'https://static.tvmaze.com/uploads/images/original_untouched/619/1549499.jpg',
  'dark': 'https://static.tvmaze.com/uploads/images/original_untouched/504/1262352.jpg',
  'kota factory': 'https://static.tvmaze.com/uploads/images/original_untouched/521/1304802.jpg',
  'the family man': 'https://static.tvmaze.com/uploads/images/original_untouched/599/1498893.jpg',
  'family man': 'https://static.tvmaze.com/uploads/images/original_untouched/599/1498893.jpg',
  'kaala paani': 'https://static.tvmaze.com/uploads/images/original_untouched/481/1204191.jpg',
  'kaala pani': 'https://static.tvmaze.com/uploads/images/original_untouched/481/1204191.jpg',
  'typewriter': 'https://static.tvmaze.com/uploads/images/original_untouched/204/511397.jpg',
  'type writer': 'https://static.tvmaze.com/uploads/images/original_untouched/204/511397.jpg',
  'scam 1992': 'https://static.tvmaze.com/uploads/images/original_untouched/521/1304758.jpg',
  'scam 1992 harshad mehta story': 'https://static.tvmaze.com/uploads/images/original_untouched/521/1304758.jpg',
  'scam 1992 the harshad mehta story': 'https://static.tvmaze.com/uploads/images/original_untouched/521/1304758.jpg',
  'under the dome': 'https://static.tvmaze.com/uploads/images/original_untouched/610/1525272.jpg',
  'alice in borderland': 'https://img.uhdpaper.com/wallpaper/chishiya-alice-in-borderland-season-2-5@0@i-pc-4k.jpg',
  'alice in broderland': 'https://img.uhdpaper.com/wallpaper/chishiya-alice-in-borderland-season-2-5@0@i-pc-4k.jpg',
  'cartoons': 'https://wallpaperaccess.com/full/1263559.jpg',
  'marvel movies': 'https://wallpaperaccess.com/full/3917695.jpg',
  'marvel': 'https://wallpaperaccess.com/full/3917695.jpg',
  'multiverse': 'https://wallpaperaccess.com/full/3917695.jpg',
  'hollywood': 'https://wallpaperaccess.com/full/9870578.jpg',
  'hollywood movies': 'https://wallpaperaccess.com/full/9870578.jpg',
  'hollywood dubbed movies': 'https://wallpaperaccess.com/full/9870578.jpg',
  'bollywood': 'https://wallpapercave.com/wp/wp9626355.jpg',
  'bollywood movies': 'https://wallpapercave.com/wp/wp9626355.jpg',
  'indian hindi movies': 'https://wallpapercave.com/wp/wp9626355.jpg',
  'bengali movies': 'https://wallpapercave.com/wp/wp9626355.jpg',
  'shinchan': 'https://wallpaperaccess.com/full/9792746.png',
  'crayon shinchan': 'https://wallpaperaccess.com/full/9792746.png',
  'crayon shinchan all episodes': 'https://wallpaperaccess.com/full/9792746.png',
  'shinchan movies': 'https://wallpaperaccess.com/full/25729989.jpg',
  'shinchan horror episodes': 'https://wallpaperaccess.com/full/9792647.jpg',
  'tom and jerry': 'https://wallpapercave.com/wp/wp14194893.jpg',
  'tom and jerry 1940 - 2008': 'https://wallpapercave.com/wp/wp14194893.jpg',
  'scooby doo': 'https://images8.alphacoders.com/110/1109773.jpg',
  'scooby doo movies': 'https://images8.alphacoders.com/110/1109773.jpg',
  'scooby doo mistry incorporated': 'https://images.alphacoders.com/129/1292781.jpg',
  'what\'s new scooby doo': 'https://images3.alphacoders.com/133/1335289.jpg',
  'shaun the sheep': 'https://static.tvmaze.com/uploads/images/original_untouched/594/1486166.jpg',
  'abar proloy': 'https://static.tvmaze.com/uploads/images/original_untouched/478/1195689.jpg',
  'gopal bhar': 'https://origin-staticv2.sonyliv.com/landscape_thumb/show_aath_gopalbhar_ep678_landscape_thumb.jpg',
  'nonte fonte': 'https://m.media-amazon.com/images/M/MV5BMjQyNTg4NmMtMDgwMy00MWFkLWE4MTctMjM0YzViOTllNzhmXkEyXkFqcGc@._V1_.jpg',
  'bantul the great': 'https://images-wixmp-ed30a86b8c4ca887773594c2.wixmp.com/f/ffa262bf-b3fb-4d20-a83f-8ef1f15a98c1/dflnb9c-770d2eda-443a-43ff-aad5-b037b8bb03a7.jpg?token=eyJ0eXAiOiJKV1QiLCJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1cm46YXBwOjdlMGQxODg5ODIyNjQzNzNhNWYwZDQxNWVhMGQyNmUwIiwiaXNzIjoidXJuOmFwcDo3ZTBkMTg4OTgyMjY0MzczYTVmMGQ0MTVlYTBkMjZlMCIsIm9iaiI6W1t7InBhdGgiOiJcL2ZcL2ZmYTI2MmJmLWIzZmItNGQyMC1hODNmLThlZjFmMTVhOThjMVwvZGZsbmI5Yy03NzBkMmVkYS00NDNhLTQzZmYtYWFkNS1iMDM3YjhiYjAzYTcuanBnIn1dXSwiYXVkIjpbInVybjpzZXJ2aWNlOmZpbGUuZG93bmxvYWQiXX0.FgordBoTR4WmutgjN7gfCQamdDnyRM5HSVZjUYlDefg',
  'ramayana': 'https://wallpapercave.com/wp/wp2633360.jpg',
  'doraemon': 'https://static.tvmaze.com/uploads/images/original_untouched/321/803650.jpg',
  'pokemon': 'https://static.tvmaze.com/uploads/images/original_untouched/630/1576025.jpg',
  'ben 10': 'https://static.tvmaze.com/uploads/images/original_untouched/6/16288.jpg',
  'oggy and the cockroaches': 'https://static.tvmaze.com/uploads/images/original_untouched/417/1043665.jpg',
  'breaking bad': 'https://static.tvmaze.com/uploads/images/original_untouched/501/1253519.jpg',
  'stranger things': 'https://static.tvmaze.com/uploads/images/original_untouched/595/1489169.jpg',
  'game of thrones': 'https://static.tvmaze.com/uploads/images/original_untouched/498/1245274.jpg',
  'money heist': 'https://static.tvmaze.com/uploads/images/original_untouched/430/1076004.jpg'
};

/**
 * Fast accessibility check: sends a lightweight HEAD request to verify the image is reachable.
 */
async function isImageAccessible(url) {
  if (!isAllowedArtworkUrl(url)) return false;

  // Skip known hotlink-blocking or non-image domains
  const blockedDomains = ['besthdwallpaper.com', 'facebook.com', 'twitter.com', 'instagram.com', 'tiktok.com'];
  if (blockedDomains.some(d => url.includes(d))) return false;

  try {
    const origin = new URL(url).origin;
    const res = await axios.head(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': origin,
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
      },
      timeout: 3500,
      maxRedirects: 0,
      validateStatus: (status) => status >= 200 && status < 300
    });

    const contentType = (res.headers['content-type'] || '').toLowerCase();
    if (contentType && !contentType.startsWith('image/')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function escapeXml(unsafe) {
  return String(unsafe || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Detect whether title is Cartoon/Anime, Web Series, or Cinema Movie.
 */
function detectEntertainmentType(title) {
  const lower = String(title || '').toLowerCase();
  if (
    /\b(cartoon|cartoons|anime|animation|animated|shinchan|doraemon|tom and jerry|pokemon|naruto|dragon ball|ben 10|oggy|chhota bheem|disney|pixar|ghibli|looney tunes|scooby doo)\b/i.test(lower) ||
    lower.includes('cartoon') || lower.includes('anime')
  ) {
    return 'CARTOON';
  }
  if (
    /\b(series|webseries|web series|tv|season|episode|episodes|ep\d+|s\d+|e\d+|part\s*\d+|vol\s*\d+)\b/i.test(lower) ||
    /s\d{1,2}e\d{1,2}/i.test(lower) ||
    lower.includes('season') || lower.includes('episode')
  ) {
    return 'SERIES';
  }
  return 'MOVIE';
}

/**
 * Procedural SVG poster generator crafted specifically for entertainment:
 * Movies, Cartoons, and Web Series.
 */
function generateEntertainmentSvg(title, extension = 'ENTERTAINMENT') {
  const cleanTitle = (title || 'Entertainment')
    .replace(/\.[a-zA-Z0-9]+$/, '')
    .replace(/[._-]/g, ' ')
    .replace(/\b(1080p|720p|2160p|4k|x264|x265|hevc|web-dl|hdrip|bluray|aac|ac3)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const safeTitle = escapeXml(cleanTitle.substring(0, 36) || 'Entertainment');
  const type = detectEntertainmentType(title);

  let badgeText = 'CINEMA MOVIE';
  let badgeColor = '#dc2626'; // Cinema Crimson
  let gradStart = '#2b090a';
  let gradEnd = '#0d0d11';
  let accent = '#ef4444';

  if (type === 'CARTOON') {
    badgeText = 'ANIMATED CARTOON';
    badgeColor = '#06b6d4'; // Toon Cyan
    gradStart = '#161938';
    gradEnd = '#0b0c16';
    accent = '#38bdf8';
  } else if (type === 'SERIES') {
    badgeText = 'WEB SERIES';
    badgeColor = '#8b5cf6'; // Stream Violet
    gradStart = '#1e1035';
    gradEnd = '#0b0b12';
    accent = '#a78bfa';
  }

  // Generate sprocket holes along top and bottom for classic cinema film reel vibe
  let sprocketsTop = '';
  let sprocketsBottom = '';
  for (let x = 20; x <= 620; x += 32) {
    sprocketsTop += `<rect x="${x}" y="12" width="16" height="10" rx="3" fill="#ffffff" opacity="0.12"/>`;
    sprocketsBottom += `<rect x="${x}" y="338" width="16" height="10" rx="3" fill="#ffffff" opacity="0.12"/>`;
  }

  const extBadge = extension ? escapeXml(extension.toUpperCase()) : 'HD';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
    <defs>
      <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${gradStart}"/>
        <stop offset="50%" stop-color="#111116"/>
        <stop offset="100%" stop-color="${gradEnd}"/>
      </linearGradient>
      <radialGradient id="spotlight" cx="50%" cy="45%" r="55%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.35"/>
        <stop offset="60%" stop-color="${accent}" stop-opacity="0.05"/>
        <stop offset="100%" stop-color="#000000" stop-opacity="0.95"/>
      </radialGradient>
      <linearGradient id="cardOverlay" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#000000" stop-opacity="0.4"/>
        <stop offset="50%" stop-color="#000000" stop-opacity="0.1"/>
        <stop offset="100%" stop-color="#000000" stop-opacity="0.92"/>
      </linearGradient>
      <filter id="glow" x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="6" result="blur"/>
        <feComposite in="SourceGraphic" in2="blur" operator="over"/>
      </filter>
    </defs>

    <!-- Background -->
    <rect width="640" height="360" fill="url(#bgGrad)"/>
    <rect width="640" height="360" fill="url(#spotlight)"/>

    <!-- Film Sprocket Borders -->
    <g>${sprocketsTop}</g>
    <g>${sprocketsBottom}</g>
    <line x1="16" y1="28" x2="624" y2="28" stroke="#ffffff" stroke-opacity="0.08" stroke-width="1"/>
    <line x1="16" y1="332" x2="624" y2="332" stroke="#ffffff" stroke-opacity="0.08" stroke-width="1"/>

    <!-- Center Cinematic Icon Platter -->
    <circle cx="320" cy="150" r="54" fill="#0c0d14" stroke="${accent}" stroke-opacity="0.4" stroke-width="2"/>
    <circle cx="320" cy="150" r="46" fill="none" stroke="#ffffff" stroke-opacity="0.06" stroke-width="1" stroke-dasharray="4 4"/>
    <circle cx="320" cy="150" r="38" fill="${badgeColor}" opacity="0.15" filter="url(#glow)"/>

    <!-- Play Glyph -->
    <polygon points="312,135 336,150 312,165" fill="${accent}"/>

    <!-- Top Entertainment Category Badge -->
    <g transform="translate(32, 42)">
      <rect width="138" height="24" rx="12" fill="${badgeColor}" fill-opacity="0.2" stroke="${badgeColor}" stroke-opacity="0.5" stroke-width="1"/>
      <circle cx="14" cy="12" r="4" fill="${badgeColor}"/>
      <text x="24" y="16" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="800" letter-spacing="1.2">${badgeText}</text>
    </g>

    <!-- Top Right Extension / Quality Badge -->
    <g transform="translate(540, 42)">
      <rect width="68" height="24" rx="6" fill="#000000" fill-opacity="0.7" stroke="#ffffff" stroke-opacity="0.15" stroke-width="1"/>
      <text x="34" y="16" fill="#e5e5e5" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="800" letter-spacing="1" text-anchor="middle">${extBadge}</text>
    </g>

    <!-- Bottom Gradient Overlay for Typography Contrast -->
    <rect width="640" height="360" fill="url(#cardOverlay)"/>

    <!-- Entertainment Title -->
    <text x="320" y="248" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif" font-size="22" font-weight="900" letter-spacing="0.5" text-anchor="middle">${safeTitle}</text>
    
    <!-- Branding / Category Label -->
    <text x="320" y="274" fill="${accent}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="11" font-weight="800" letter-spacing="3" text-anchor="middle">ERRORRTUBE • ENTERTAINMENT</text>
  </svg>`;
}

function generateFallbackSvg(name) {
  return generateEntertainmentSvg(name, 'COLLECTION');
}

function stripMetadataHtml(value) {
  return String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Searches Wikimedia Commons STRICTLY with entertainment filters (film, movie, cartoon, anime, series).
 */
async function fetchCommonsFolderArtwork(cleanName) {
  try {
    const response = await axios.get('https://commons.wikimedia.org/w/api.php', {
      params: {
        action: 'query',
        generator: 'search',
        gsrsearch: `"${cleanName}" (film OR movie OR "web series" OR "tv series" OR cartoon OR anime OR cinema) filetype:bitmap`,
        gsrnamespace: 6,
        gsrlimit: 15,
        prop: 'imageinfo',
        iiprop: 'url|size|mime|extmetadata',
        iiurlwidth: 1280,
        format: 'json'
      },
      headers: { 'User-Agent': 'errorrTube entertainment artwork/2.0' },
      timeout: 4500
    });

    const candidates = Object.values(response.data?.query?.pages || {})
      .map(page => ({ page, info: page.imageinfo?.[0] }))
      .filter(({ info }) => info?.mime?.startsWith('image/') && info.mime !== 'image/svg+xml' && (info.thumburl || info.url))
      .filter(({ info }) => !usedArtworkUrls.has(info.thumburl || info.url))
      .filter(({ info }) => !isContaminatedCommonsUrl(info.thumburl || info.url));

    const landscapeCandidates = candidates.filter(({ info }) => info.width >= info.height);
    const selected = (landscapeCandidates.length ? landscapeCandidates : candidates)[0];
    if (!selected) return null;

    const { page, info } = selected;
    const metadata = info.extmetadata || {};
    const artist = stripMetadataHtml(metadata.Artist?.value || metadata.Credit?.value);
    const license = stripMetadataHtml(metadata.LicenseShortName?.value);
    const title = stripMetadataHtml(page.title?.replace(/^File:/, '').replace(/_/g, ' '));
    return {
      url: info.thumburl || info.url,
      title,
      sourceUrl: info.descriptionurl || `https://commons.wikimedia.org/wiki/${encodeURIComponent(page.title || '')}`,
      licenseUrl: metadata.LicenseUrl?.value || '',
      attribution: [artist, 'Wikimedia Commons', license].filter(Boolean).join(' · ')
    };
  } catch {
    return null;
  }
}

/**
 * Strips release tags, resolution, season/episode numbers to extract clean entertainment title.
 */
function extractCleanTitle(rawName) {
  return (rawName || '')
    .replace(/\.[a-zA-Z0-9]+$/, '')
    .replace(/\b(1080p|720p|4k|2160p|hevc|x264|x265|bluray|web-dl|hdrip|aac|dvdrip|remux)\b/gi, '')
    .replace(/\b(s\d{1,2}e\d{1,2}|season\s*\d+|episode\s*\d+|ep\s*\d+|part\s*\d+|vol\s*\d+|all episodes|horror episodes|complete|dubbed)\b/gi, '')
    .replace(/[._-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Searches entertainment databases specifically for movies, cartoons/anime, and web series.
 */
async function fetchInternetFolderArtwork(folderName) {
  const cleanName = (folderName || '')
    .replace(/[_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanName) return null;
  const lookupKey = cleanName.toLowerCase();

  // 1. Curated Entertainment Dictionary Check
  if (CURATED_ENTERTAINMENT_MAP[lookupKey]) {
    const curatedUrl = CURATED_ENTERTAINMENT_MAP[lookupKey];
    if (await isImageAccessible(curatedUrl)) {
      return curatedUrl;
    }
  }

  const cleanQuery = extractCleanTitle(cleanName) || cleanName;

  // 2. High-Resolution TV Shows, Web Series & Cartoons via TVMaze
  try {
    if (cleanQuery.length >= 2) {
      const tvRes = await axios.get(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanQuery)}`, {
        timeout: 4000,
        headers: { 'User-Agent': 'errorrTube/2.0' }
      });
      for (const item of (tvRes.data || [])) {
        const orig = item.show?.image?.original;
        if (orig && !usedArtworkUrls.has(orig) && !isContaminatedCommonsUrl(orig)) {
          const accessible = await isImageAccessible(orig);
          if (accessible) return orig;
        }
      }
    }
  } catch {}

  // 3. Anime and Animated Cartoons via Kitsu API
  try {
    if (cleanQuery.length >= 2) {
      const kitsuRes = await axios.get(`https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(cleanQuery)}&page[limit]=2`, {
        timeout: 4000,
        headers: { 'User-Agent': 'errorrTube/2.0' }
      });
      for (const item of (kitsuRes.data?.data || [])) {
        const poster = item.attributes?.posterImage?.original || item.attributes?.coverImage?.original;
        if (poster && !usedArtworkUrls.has(poster) && !isContaminatedCommonsUrl(poster)) {
          const accessible = await isImageAccessible(poster);
          if (accessible) return poster;
        }
      }
    }
  } catch {}

  // 4. Ultra HD Movie / Series / Cartoon Wallpaper Search via Bing
  const searchQueries = [
    `${cleanQuery} movie poster wallpaper hd`,
    `${cleanQuery} web series poster hd wallpaper`,
    `${cleanQuery} cartoon wallpaper hd 1080p`,
    `${cleanQuery} movie wallpaper 4k`
  ];

  for (const q of searchQueries) {
    try {
      const url = `https://www.bing.com/images/search?q=${encodeURIComponent(q)}&first=1`;
      const resp = await axios.get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        timeout: 4500
      });

      const regex = /murl&quot;:&quot;(https?:\/\/[^&]+)&quot;/g;
      let match;
      while ((match = regex.exec(resp.data)) !== null) {
        let candidate = match[1];
        if (candidate.endsWith('.svg') || candidate.endsWith('.gif')) continue;
        if (usedArtworkUrls.has(candidate) || isContaminatedCommonsUrl(candidate)) continue;

        const accessible = await isImageAccessible(candidate);
        if (accessible) {
          return candidate;
        }
      }
    } catch {
      // Continue to next query
    }
  }

  // 5. iTunes Store High-Resolution Movie / TV Show Artwork
  try {
    const itunesMovieRes = await axios.get(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanQuery)}&media=movie&limit=5`, {
      timeout: 3500
    });
    for (const r of (itunesMovieRes.data?.results || [])) {
      if (r.artworkUrl100) {
        const highRes = r.artworkUrl100.replace(/100x100bb/, '1920x1080bb');
        if (!usedArtworkUrls.has(highRes) && !isContaminatedCommonsUrl(highRes)) {
          const accessible = await isImageAccessible(highRes);
          if (accessible) return highRes;
        }
      }
    }
  } catch {}

  // 6. Strictly Filtered Wikimedia Commons Entertainment Artwork
  try {
    const commonsArtwork = await fetchCommonsFolderArtwork(cleanQuery);
    if (commonsArtwork && isAllowedArtworkUrl(commonsArtwork.url) && !usedArtworkUrls.has(commonsArtwork.url) && !isContaminatedCommonsUrl(commonsArtwork.url)) {
      return commonsArtwork;
    }
  } catch {}

  return null;
}

/**
 * Resolves artwork for a folder (or entertainment item) with local caching & concurrency lock.
 */
async function getOrFetchFolderArtwork(folderName) {
  if (typeof folderName !== 'string' || !folderName.trim()) return null;
  const normalizedName = folderName.trim().slice(0, 200);
  const key = normalizedName.toLowerCase();

  // Return cached result if already assigned and not contaminated
  if (artworkCache[key]) {
    const url = cachedArtworkUrl(artworkCache[key]);
    if (isAllowedArtworkUrl(url) && !isContaminatedCommonsUrl(url)) {
      return url;
    }
    delete artworkCache[key];
    usedArtworkUrls.delete(url);
  }

  // Check if an in-flight search is already in progress for this key
  if (inFlightSearches.has(key)) {
    return inFlightSearches.get(key);
  }

  const searchPromise = (async () => {
    try {
      const foundArtwork = await fetchInternetFolderArtwork(normalizedName);
      const foundUrl = typeof foundArtwork === 'string' ? foundArtwork : foundArtwork?.url;
      if (foundUrl) {
        artworkCache[key] = foundArtwork;
        usedArtworkUrls.add(foundUrl);
        persistArtworkCache();
        console.log(`[Entertainment Artwork] Auto-assigned thumbnail for "${folderName}":`, foundUrl);
        return foundUrl;
      }
    } catch (err) {
      console.warn(`[Entertainment Artwork] Search failed for "${folderName}":`, err.message);
    } finally {
      inFlightSearches.delete(key);
    }
    return null;
  })();

  inFlightSearches.set(key, searchPromise);
  return searchPromise;
}

function getFolderArtworkAttribution(folderName) {
  const key = (folderName || '').trim().toLowerCase();
  const artwork = artworkCache[key];
  if (!artwork || typeof artwork === 'string') return null;
  return {
    title: artwork.title || '',
    attribution: artwork.attribution || '',
    sourceUrl: artwork.sourceUrl || '',
    licenseUrl: artwork.licenseUrl || ''
  };
}

/**
 * Handles HTTP image streaming with streaming proxy, caching & headers.
 */
async function handleArtworkImageStream(req, res) {
  const folderName = typeof req.query.name === 'string' ? req.query.name.slice(0, 200) : '';
  let targetUrl = null;

  if (folderName) {
    targetUrl = await getOrFetchFolderArtwork(folderName);
  }

  if (!targetUrl) {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(generateEntertainmentSvg(folderName || 'Collection', 'COLLECTION'));
  }

  try {
    if (!isAllowedArtworkUrl(targetUrl)) throw new Error('Artwork URL is not an approved HTTPS image host');
    const origin = new URL(targetUrl).origin;
    const streamRes = await axios.get(targetUrl, {
      responseType: 'stream',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': origin,
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
      },
      timeout: 8000,
      maxRedirects: 0
    });

    res.setHeader('Content-Type', streamRes.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    streamRes.data.pipe(res);
  } catch (err) {
    console.warn(`[Folder Artwork Proxy] Failed streaming image (${targetUrl}):`, err.message);
    if (folderName) {
      const key = folderName.trim().toLowerCase();
      if (cachedArtworkUrl(artworkCache[key]) === targetUrl) {
        delete artworkCache[key];
        usedArtworkUrls.delete(targetUrl);
        persistArtworkCache();
      }
    }
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(generateEntertainmentSvg(folderName || 'Collection', 'COLLECTION'));
  }
}

/**
 * Attaches dynamic artworkUrl to folder objects returned by Drive API
 */
function attachFolderArtwork(folder) {
  if (!folder) return folder;
  return {
    ...folder,
    isFolder: true,
    artworkUrl: `/api/folder-artwork/image?name=${encodeURIComponent(folder.name || 'Folder')}`
  };
}

module.exports = {
  getOrFetchFolderArtwork,
  getFolderArtworkAttribution,
  handleArtworkImageStream,
  attachFolderArtwork,
  generateFallbackSvg,
  generateEntertainmentSvg,
  artworkCache
};

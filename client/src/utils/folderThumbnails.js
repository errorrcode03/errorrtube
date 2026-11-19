// Smart entertainment folder thumbnail matcher and procedural cinema poster generator
import { getServerUrl } from './helpers';
import { safeStorage } from './storage';

function escapeXml(unsafe) {
  return String(unsafe || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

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

export function generateFolderSvg(name) {
  const cleanTitle = (name || 'Collection')
    .replace(/\.[a-zA-Z0-9]+$/, '')
    .replace(/[._-]/g, ' ')
    .replace(/\b(1080p|720p|2160p|4k|x264|x265|hevc|web-dl|hdrip|bluray)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  const safeTitle = escapeXml(cleanTitle.substring(0, 36) || 'Entertainment');
  const type = detectEntertainmentType(name);

  let badgeText = 'CINEMA MOVIE';
  let badgeColor = '#dc2626';
  let gradStart = '#2b090a';
  let gradEnd = '#0d0d11';
  let accent = '#ef4444';

  if (type === 'CARTOON') {
    badgeText = 'ANIMATED CARTOON';
    badgeColor = '#06b6d4';
    gradStart = '#161938';
    gradEnd = '#0b0c16';
    accent = '#38bdf8';
  } else if (type === 'SERIES') {
    badgeText = 'WEB SERIES';
    badgeColor = '#8b5cf6';
    gradStart = '#1e1035';
    gradEnd = '#0b0b12';
    accent = '#a78bfa';
  }

  let sprocketsTop = '';
  let sprocketsBottom = '';
  for (let x = 20; x <= 620; x += 32) {
    sprocketsTop += `<rect x="${x}" y="12" width="16" height="10" rx="3" fill="#ffffff" opacity="0.12"/>`;
    sprocketsBottom += `<rect x="${x}" y="338" width="16" height="10" rx="3" fill="#ffffff" opacity="0.12"/>`;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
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

    <rect width="640" height="360" fill="url(#bgGrad)"/>
    <rect width="640" height="360" fill="url(#spotlight)"/>

    <g>${sprocketsTop}</g>
    <g>${sprocketsBottom}</g>
    <line x1="16" y1="28" x2="624" y2="28" stroke="#ffffff" stroke-opacity="0.08" stroke-width="1"/>
    <line x1="16" y1="332" x2="624" y2="332" stroke="#ffffff" stroke-opacity="0.08" stroke-width="1"/>

    <circle cx="320" cy="150" r="54" fill="#0c0d14" stroke="${accent}" stroke-opacity="0.4" stroke-width="2"/>
    <circle cx="320" cy="150" r="46" fill="none" stroke="#ffffff" stroke-opacity="0.06" stroke-width="1" stroke-dasharray="4 4"/>
    <circle cx="320" cy="150" r="38" fill="${badgeColor}" opacity="0.15" filter="url(#glow)"/>

    <polygon points="312,135 336,150 312,165" fill="${accent}"/>

    <g transform="translate(32, 42)">
      <rect width="138" height="24" rx="12" fill="${badgeColor}" fill-opacity="0.2" stroke="${badgeColor}" stroke-opacity="0.5" stroke-width="1"/>
      <circle cx="14" cy="12" r="4" fill="${badgeColor}"/>
      <text x="24" y="16" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="800" letter-spacing="1.2">${badgeText}</text>
    </g>

    <g transform="translate(540, 42)">
      <rect width="68" height="24" rx="6" fill="#000000" fill-opacity="0.7" stroke="#ffffff" stroke-opacity="0.15" stroke-width="1"/>
      <text x="34" y="16" fill="#e5e5e5" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="10" font-weight="800" letter-spacing="1" text-anchor="middle">COLLECTION</text>
    </g>

    <rect width="640" height="360" fill="url(#cardOverlay)"/>

    <text x="320" y="248" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif" font-size="22" font-weight="900" letter-spacing="0.5" text-anchor="middle">${safeTitle}</text>
    <text x="320" y="274" fill="${accent}" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="11" font-weight="800" letter-spacing="3" text-anchor="middle">ERRORRTUBE • ENTERTAINMENT</text>
  </svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function getFolderThumbnail(folderName, artworkUrl) {
  if (artworkUrl) {
    return artworkUrl.startsWith('http') ? artworkUrl : `${getServerUrl()}${artworkUrl}`;
  }
  if (!folderName) return generateFolderSvg('Collection');
  const clean = folderName.toLowerCase().trim();

  // Curated 4K UHD 16:9 widescreen wallpapers matching the default root collections
  if (clean === 'berlin') return '/folder-thumbs/berlin.jpg';
  if (clean === 'farzi') return '/folder-thumbs/farzi.jpg';
  if (clean === 'alice in broderland' || clean === 'alice in borderland') return '/folder-thumbs/alice-in-borderland.jpg';
  if (clean === 'kaala paani' || clean === 'kaala pani') return '/folder-thumbs/kaala-paani.jpg';
  if (clean === 'panchayat' || clean === 'panchyat') return '/folder-thumbs/panchayat.jpg';
  if (clean === 'mirzapur') return '/folder-thumbs/mirzapur.jpg';
  if (clean === 'dark') return '/folder-thumbs/dark.jpg';
  if (clean === 'kota factory') return '/folder-thumbs/kota-factory.jpg';
  if (clean === 'the family man' || clean === 'family man') return '/folder-thumbs/the-family-man.jpg';
  if (clean === 'typewriter' || clean === 'type writer') return '/folder-thumbs/typewriter.jpg';
  if (clean === 'marvel movies' || clean === 'marvel') return '/folder-thumbs/marvel-movies.jpg';
  if (clean === 'multiverse') return '/folder-thumbs/multiverse.jpg';
  if (clean === 'hollywood' || clean === 'hollywood movies' || clean === 'hollywood dubbed movies') return '/folder-thumbs/hollywood.jpg';
  if (clean === 'bollywood' || clean === 'bollywood movies' || clean === 'indian hindi movies') return '/folder-thumbs/bollywood.jpg';
  if (clean === 'cartoons' || clean === 'cartoons ') return '/folder-thumbs/cartoons.jpg';
  if (clean === 'shinchan' || clean === 'crayon shinchan' || clean === 'crayon shinchan all episodes') return '/folder-thumbs/shinchan.jpg';
  if (clean === 'shinchan movies') return '/folder-thumbs/shinchan-movies.jpg';
  if (clean === 'tom and jerry' || clean === 'tom and jerry 1940 - 2008') return '/folder-thumbs/tom-and-jerry.jpg';
  if (clean === 'ramayana') return '/folder-thumbs/ramayana.jpg';

  // For all new folders and subfolders, automatically route to the dynamic backend entertainment artwork proxy
  return `${getServerUrl()}/api/folder-artwork/image?name=${encodeURIComponent(folderName)}`;
}

const memoryArtworkCache = new Map();
const folderArtworkRequests = new Map();
const FOLDER_ARTWORK_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;

function isContaminated(url) {
  if (!url || typeof url !== 'string') return false;
  return [
    'Reichstag_building',
    'Mohsen-farzi',
    'Olivetti_Lettera',
    'Mont_Blanc',
    'Biratunga',
    'TV_Guide_Channel',
    'Goldfinger123',
    'Sureshsharmaptv63',
    'List_of_all_scams',
    'Bollywood_Showstoppers',
    'Multiverse_-_level_I'
  ].some(b => url.includes(b));
}

export function getCachedFolderArtwork(folderName) {
  const name = (folderName || '').trim().replace(/\s+/g, ' ');
  const cacheKey = name.toLowerCase();
  if (!cacheKey) return null;

  if (memoryArtworkCache.has(cacheKey)) {
    const mem = memoryArtworkCache.get(cacheKey);
    if (!isContaminated(mem?.url)) return mem;
    memoryArtworkCache.delete(cacheKey);
  }

  const storageKey = `errorrtube_folder_artwork_v2:${cacheKey}`;
  try {
    const cached = safeStorage.getJSON(storageKey, null);
    if (cached && cached.expiresAt > Date.now() && cached.url && !isContaminated(cached.url)) {
      const artwork = {
        url: cached.url,
        attribution: cached.attribution || '',
        sourceUrl: cached.sourceUrl || '',
        licenseUrl: cached.licenseUrl || ''
      };
      memoryArtworkCache.set(cacheKey, artwork);
      return artwork;
    }
  } catch {}

  return null;
}

export async function findFolderThumbnail(folderName, _artworkUrl) {
  const name = (folderName || '').trim().replace(/\s+/g, ' ');
  const cacheKey = name.toLowerCase();
  if (!cacheKey) return null;

  const cached = getCachedFolderArtwork(name);
  if (cached) return cached;

  if (folderArtworkRequests.has(cacheKey)) return folderArtworkRequests.get(cacheKey);

  const storageKey = `errorrtube_folder_artwork_v2:${cacheKey}`;

  const request = (async () => {
    try {
      const serverUrl = getServerUrl();
      // 1. Query the backend entertainment artwork service
      const res = await fetch(`${serverUrl}/api/folder-artwork?name=${encodeURIComponent(name)}`);
      if (res.ok) {
        const data = await res.json();
        if ((data.url || data.proxiedUrl) && !isContaminated(data.url)) {
          const finalUrl = data.proxiedUrl
            ? (data.proxiedUrl.startsWith('http') ? data.proxiedUrl : `${serverUrl}${data.proxiedUrl}`)
            : data.url;
          const artwork = {
            url: finalUrl,
            attribution: data.attribution?.attribution || '',
            sourceUrl: data.attribution?.sourceUrl || '',
            licenseUrl: data.attribution?.licenseUrl || ''
          };

          memoryArtworkCache.set(cacheKey, artwork);
          try {
            safeStorage.setJSON(storageKey, {
              ...artwork,
              expiresAt: Date.now() + FOLDER_ARTWORK_CACHE_TTL
            });
          } catch {}
          return artwork;
        }
      }

      // 2. Client-side TVMaze show / web series artwork fallback
      const cleanShow = name.replace(/(movies|movie|episodes|horror|all|season|\d+|-)/gi, '').trim();
      if (cleanShow.length >= 2) {
        const tvRes = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanShow)}`);
        if (tvRes.ok) {
          const tvData = await tvRes.json();
          const firstShow = tvData.find(d => d.show?.image?.original);
          if (firstShow) {
            const tvImg = firstShow.show.image.original;
            const artwork = { url: tvImg, attribution: '', sourceUrl: '', licenseUrl: '' };
            memoryArtworkCache.set(cacheKey, artwork);
            try {
              safeStorage.setJSON(storageKey, {
                url: tvImg,
                expiresAt: Date.now() + FOLDER_ARTWORK_CACHE_TTL
              });
            } catch {}
            return artwork;
          }
        }
      }

      // 3. Client-side Kitsu Anime / Cartoon fallback
      if (cleanShow.length >= 2) {
        try {
          const kitsuRes = await fetch(`https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(cleanShow)}&page[limit]=1`);
          if (kitsuRes.ok) {
            const kitsuData = await kitsuRes.json();
            const hit = kitsuData.data?.[0];
            const poster = hit?.attributes?.posterImage?.original || hit?.attributes?.coverImage?.original;
            if (poster) {
              const artwork = { url: poster, attribution: '', sourceUrl: '', licenseUrl: '' };
              memoryArtworkCache.set(cacheKey, artwork);
              try {
                safeStorage.setJSON(storageKey, {
                  url: poster,
                  expiresAt: Date.now() + FOLDER_ARTWORK_CACHE_TTL
                });
              } catch {}
              return artwork;
            }
          }
        } catch {}
      }

      // 4. Client-side iTunes movie / TV fallback
      const itunesRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(name)}&media=movie&limit=5`);
      if (itunesRes.ok) {
        const itunesData = await itunesRes.json();
        const hit = (itunesData.results || []).find(r => r.artworkUrl100);
        if (hit) {
          const itunesImg = hit.artworkUrl100.replace(/100x100bb/, '1920x1080bb');
          const artwork = { url: itunesImg, attribution: '', sourceUrl: '', licenseUrl: '' };
          memoryArtworkCache.set(cacheKey, artwork);
          try {
            safeStorage.setJSON(storageKey, {
              url: itunesImg,
              expiresAt: Date.now() + FOLDER_ARTWORK_CACHE_TTL
            });
          } catch {}
          return artwork;
        }
      }

      return null;
    } catch {
      return null;
    } finally {
      folderArtworkRequests.delete(cacheKey);
    }
  })();

  folderArtworkRequests.set(cacheKey, request);
  return request;
}

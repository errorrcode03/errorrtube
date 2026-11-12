// Smart folder thumbnail matcher and procedural cinema poster generator
import { getServerUrl } from './helpers';
import { safeStorage } from './storage';

export function generateFolderSvg(name) {
  const safeName = (name || 'Folder')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  // Pick an accent gradient based on the name
  let hash = 0;
  for (let i = 0; i < safeName.length; i++) {
    hash = safeName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hues = ['#dc2626', '#b91c1c', '#991b1b', '#ef4444', '#7f1d1d'];
  const accent = hues[Math.abs(hash) % hues.length];

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">
    <defs>
      <radialGradient id="bg" cx="50%" cy="30%" r="80%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.35"/>
        <stop offset="50%" stop-color="#141414" stop-opacity="0.95"/>
        <stop offset="100%" stop-color="#0a0a0a" stop-opacity="1"/>
      </radialGradient>
      <linearGradient id="overlay" x1="0" y1="0" x2="0" y2="1">
        <stop offset="60%" stop-color="#000000" stop-opacity="0"/>
        <stop offset="100%" stop-color="#000000" stop-opacity="0.8"/>
      </linearGradient>
    </defs>
    <rect width="640" height="360" fill="url(#bg)"/>
    <circle cx="320" cy="180" r="160" fill="${accent}" opacity="0.08"/>
    
    <!-- Film Reel Borders -->
    <g opacity="0.15" stroke="#ffffff" stroke-width="2" fill="none">
      <rect x="20" y="20" width="600" height="320" rx="16"/>
      <line x1="20" y1="50" x2="620" y2="50" stroke-dasharray="8 8"/>
      <line x1="20" y1="310" x2="620" y2="310" stroke-dasharray="8 8"/>
    </g>

    <!-- Folder Icon Graphic -->
    <path d="M260 120 H310 L330 140 H380 A 15 15 0 0 1 395 155 V 210 A 15 15 0 0 1 380 225 H 260 A 15 15 0 0 1 245 210 V 135 A 15 15 0 0 1 260 120 Z" fill="${accent}" opacity="0.3" stroke="${accent}" stroke-width="3"/>
    
    <!-- Title Text -->
    <text x="320" y="260" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="1">
      ${safeName.toUpperCase()}
    </text>
    <text x="320" y="285" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="700" fill="${accent}" text-anchor="middle" letter-spacing="3">
      COLLECTION
    </text>
    
    <rect width="640" height="360" fill="url(#overlay)"/>
  </svg>`;

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function getFolderThumbnail(folderName, artworkUrl) {
  if (artworkUrl) {
    return artworkUrl.startsWith('http') ? artworkUrl : `${getServerUrl()}${artworkUrl}`;
  }
  if (!folderName) return generateFolderSvg('Folder');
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
  if (clean === 'hollywood') return '/folder-thumbs/hollywood.jpg';
  if (clean === 'bollywood') return '/folder-thumbs/bollywood.jpg';
  if (clean === 'cartoons' || clean === 'cartoons ') return '/folder-thumbs/cartoons.jpg';

  // For all new folders and subfolders, automatically route to the dynamic backend 4K artwork proxy
  return `${getServerUrl()}/api/folder-artwork/image?name=${encodeURIComponent(folderName)}`;
}

const memoryArtworkCache = new Map();
const folderArtworkRequests = new Map();
const FOLDER_ARTWORK_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;

export function getCachedFolderArtwork(folderName) {
  const name = (folderName || '').trim().replace(/\s+/g, ' ');
  const cacheKey = name.toLowerCase();
  if (!cacheKey) return null;

  if (memoryArtworkCache.has(cacheKey)) {
    return memoryArtworkCache.get(cacheKey);
  }

  const storageKey = `errorrtube_folder_artwork_v2:${cacheKey}`;
  try {
    const cached = safeStorage.getJSON(storageKey, null);
    if (cached && cached.expiresAt > Date.now() && cached.url) {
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

  const request = (async () => {
    try {
      const serverUrl = getServerUrl();
      // 1. Query the backend artwork service
      const res = await fetch(`${serverUrl}/api/folder-artwork?name=${encodeURIComponent(name)}`);
      if (res.ok) {
        const data = await res.json();
        if (data.url || data.proxiedUrl) {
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

      // 2. Client-side TVMaze show artwork fallback if server was unavailable
      const cleanShow = name.replace(/(movies|episodes|horror|all|season|\d+|-)/gi, '').trim();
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

      // 3. Client-side iTunes fallback
      const itunesRes = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(name)}&limit=5`);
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

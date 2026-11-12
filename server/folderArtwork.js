const axios = require('axios');
const storage = require('./storage');

// Durable in-memory cache synchronized with data/folder_artwork.json
const artworkCache = storage.loadFolderArtwork ? storage.loadFolderArtwork() : {};
const cachedArtworkUrl = (entry) => (typeof entry === 'string' ? entry : entry?.url);
const usedArtworkUrls = new Set(Object.values(artworkCache).map(cachedArtworkUrl).filter(Boolean));
const inFlightSearches = new Map();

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
 * Fast accessibility check: sends a lightweight HEAD request to verify the image is reachable.
 */
async function isImageAccessible(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) return false;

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
      validateStatus: (status) => status >= 200 && status < 400
    });

    const contentType = (res.headers['content-type'] || '').toLowerCase();
    // Verify it's actually an image
    if (contentType && !contentType.startsWith('image/')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Procedural SVG banner fallback in case all internet sources are unavailable
 */
function generateFallbackSvg(name) {
  const safeName = (name || 'Folder')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  let hash = 0;
  for (let i = 0; i < safeName.length; i++) {
    hash = safeName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const hues = ['#dc2626', '#b91c1c', '#991b1b', '#ef4444', '#7f1d1d'];
  const accent = hues[Math.abs(hash) % hues.length];

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">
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
    <g opacity="0.15" stroke="#ffffff" stroke-width="2" fill="none">
      <rect x="20" y="20" width="600" height="320" rx="16"/>
      <line x1="20" y1="50" x2="620" y2="50" stroke-dasharray="8 8"/>
      <line x1="20" y1="310" x2="620" y2="310" stroke-dasharray="8 8"/>
    </g>
    <path d="M260 120 H310 L330 140 H380 A 15 15 0 0 1 395 155 V 210 A 15 15 0 0 1 380 225 H 260 A 15 15 0 0 1 245 210 V 135 A 15 15 0 0 1 260 120 Z" fill="${accent}" opacity="0.3" stroke="${accent}" stroke-width="3"/>
    <text x="320" y="260" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="24" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="1">
      ${safeName.toUpperCase()}
    </text>
    <text x="320" y="285" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="12" font-weight="700" fill="${accent}" text-anchor="middle" letter-spacing="3">
      COLLECTION
    </text>
    <rect width="640" height="360" fill="url(#overlay)"/>
  </svg>`;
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
 * Searches Wikimedia Commons for a freely licensed image related to the folder name.
 */
async function fetchCommonsFolderArtwork(cleanName) {
  try {
    const response = await axios.get('https://commons.wikimedia.org/w/api.php', {
      params: {
        action: 'query',
        generator: 'search',
        gsrsearch: `${cleanName} filetype:bitmap`,
        gsrnamespace: 6,
        gsrlimit: 20,
        prop: 'imageinfo',
        iiprop: 'url|size|mime|extmetadata',
        iiurlwidth: 1280,
        format: 'json'
      },
      headers: { 'User-Agent': 'errorrTube folder artwork/1.0' },
      timeout: 5000
    });

    const candidates = Object.values(response.data?.query?.pages || {})
      .map(page => ({ page, info: page.imageinfo?.[0] }))
      .filter(({ info }) => info?.mime?.startsWith('image/') && info.mime !== 'image/svg+xml' && (info.thumburl || info.url))
      .filter(({ info }) => !usedArtworkUrls.has(info.thumburl || info.url));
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
 * Searches the internet for high-definition 4K/Full HD wallpaper matching the folder name.
 * Ensures that no two folders receive identical pictures.
 */
async function fetchInternetFolderArtwork(folderName) {
  const cleanName = (folderName || '')
    .replace(/[_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleanName) return null;

  // Prefer searchable Commons results, which are available without an API key
  // and are published under free-content licenses.
  const commonsArtwork = await fetchCommonsFolderArtwork(cleanName);
  if (commonsArtwork && !usedArtworkUrls.has(commonsArtwork.url)) return commonsArtwork;

  // 1. Ultra HD Wallpaper Search via Bing Image search (Wallpaper size filter)
  const searchQueries = [
    `${cleanName} 4k wallpaper`,
    `${cleanName} wallpaper hd`,
    `${cleanName} movie poster wallpaper`
  ];

  for (const q of searchQueries) {
    try {
      const url = `https://www.bing.com/images/search?q=${encodeURIComponent(q)}&qft=+filterui:imagesize-wallpaper&form=HDRSC2&first=1`;
      const resp = await axios.get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        timeout: 5000
      });

      const regex = /murl&quot;:&quot;(https?:\/\/[^&]+)&quot;/g;
      let match;
      while ((match = regex.exec(resp.data)) !== null) {
        let candidate = match[1];
        if (candidate.endsWith('.svg') || candidate.endsWith('.gif')) continue;
        if (usedArtworkUrls.has(candidate)) continue;

        // Verify candidate accessibility
        const accessible = await isImageAccessible(candidate);
        if (accessible) {
          return candidate;
        }
      }
    } catch {
      // Continue to next query
    }
  }

  // 2. High-Resolution TV / Show Artwork fallback via TVMaze
  try {
    const showQuery = cleanName.replace(/(movies|episodes|horror|all|season|\d+)/gi, '').trim();
    if (showQuery.length >= 2) {
      const tvRes = await axios.get(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(showQuery)}`, {
        timeout: 4000
      });
      for (const item of (tvRes.data || [])) {
        const orig = item.show?.image?.original;
        if (orig && !usedArtworkUrls.has(orig)) {
          const accessible = await isImageAccessible(orig);
          if (accessible) return orig;
        }
      }
    }
  } catch {}

  // 3. Apple iTunes Store Ultra-HD Artwork fallback
  try {
    const itunesRes = await axios.get(`https://itunes.apple.com/search?term=${encodeURIComponent(cleanName)}&limit=8`, {
      timeout: 4000
    });
    for (const r of (itunesRes.data?.results || [])) {
      if (r.artworkUrl100) {
        const highRes = r.artworkUrl100.replace(/100x100bb/, '1920x1080bb');
        if (!usedArtworkUrls.has(highRes)) {
          const accessible = await isImageAccessible(highRes);
          if (accessible) return highRes;
        }
      }
    }
  } catch {}

  return null;
}

/**
 * Resolves artwork for a folder name with local caching & concurrency lock.
 */
async function getOrFetchFolderArtwork(folderName) {
  if (!folderName) return null;
  const key = folderName.trim().toLowerCase();

  // Return cached result if already assigned
  if (artworkCache[key]) {
    return cachedArtworkUrl(artworkCache[key]) || null;
  }

  // Check if an in-flight search is already in progress for this key
  if (inFlightSearches.has(key)) {
    return inFlightSearches.get(key);
  }

  const searchPromise = (async () => {
    try {
      const foundArtwork = await fetchInternetFolderArtwork(folderName);
      const foundUrl = typeof foundArtwork === 'string' ? foundArtwork : foundArtwork?.url;
      if (foundUrl) {
        artworkCache[key] = foundArtwork;
        usedArtworkUrls.add(foundUrl);
        persistArtworkCache();
        console.log(`[Folder Artwork] Assigned 4K/HD picture for "${folderName}":`, foundUrl);
        return foundUrl;
      }
    } catch (err) {
      console.warn(`[Folder Artwork] Search failed for "${folderName}":`, err.message);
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
  const folderName = req.query.name;
  let targetUrl = req.query.url;

  if (!targetUrl && folderName) {
    targetUrl = await getOrFetchFolderArtwork(folderName);
  }

  if (!targetUrl) {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.send(generateFallbackSvg(folderName || 'Collection'));
  }

  try {
    const origin = new URL(targetUrl).origin;
    const streamRes = await axios.get(targetUrl, {
      responseType: 'stream',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': origin,
        'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
      },
      timeout: 8000
    });

    res.setHeader('Content-Type', streamRes.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    streamRes.data.pipe(res);
  } catch (err) {
    console.warn(`[Folder Artwork Proxy] Failed streaming image (${targetUrl}):`, err.message);
    // If the cached URL broke, invalidate it so a fresh one is queried next time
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
    res.send(generateFallbackSvg(folderName || 'Collection'));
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
  artworkCache
};

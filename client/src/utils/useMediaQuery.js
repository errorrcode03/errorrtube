import { useEffect, useState } from 'react';

function readMatch(query) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

/**
 * Live `matchMedia` hook. Needed where a breakpoint controls whether content
 * exists at all (not just how it looks): Tailwind's `hidden sm:inline` cannot
 * hide an element that its own flex container has already sized to its
 * content, so such elements must be unmounted/resized in JS instead.
 */
export function useMediaQuery(query) {
  const [matches, setMatches] = useState(() => readMatch(query));

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    let media;
    try {
      media = window.matchMedia(query);
    } catch {
      return undefined;
    }
    setMatches(media.matches);
    const onChange = (event) => setMatches(event.matches);
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange);
      return () => media.removeEventListener('change', onChange);
    }
    media.addListener?.(onChange);
    return () => media.removeListener?.(onChange);
  }, [query]);

  return matches;
}

export default useMediaQuery;

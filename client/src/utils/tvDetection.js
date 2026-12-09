const TV_UA_PATTERN = /AFT[A-Z0-9]{1,6}|Fire\s?TV|AmazonWebAppPlatform|Android\s?TV|Google\s?TV|Smart\s?TV|SmartTV|Large Screen|VegaOS|\bVega\b/i;

/**
 * Detect a television browser from its user agent.
 *
 * The website keeps its 10-foot presentation for TV browsers; this helper is
 * intentionally independent of any native TV app packaging.
 */
export function isTvUserAgent(uaString) {
  const ua = typeof uaString === 'string'
    ? uaString
    : (typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '');
  return TV_UA_PATTERN.test(ua);
}

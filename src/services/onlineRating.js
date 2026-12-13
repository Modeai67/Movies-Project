const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';
const STORAGE_KEY = 'filmyhub_online_meta_v2';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const onlineMetaCache = new Map();
const pendingRequests = new Map();

function loadStorageCache() {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const now = Date.now();
    for (const [k, entry] of Object.entries(parsed)) {
      if (entry && Number(entry.expiresAt) > now && entry.data) {
        onlineMetaCache.set(k, entry.data);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function saveStorageEntry(key, data) {
  if (typeof localStorage === 'undefined' || !data) return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    parsed[key] = { data, expiresAt: Date.now() + CACHE_TTL_MS };
    const entries = Object.entries(parsed);
    const trimmed =
      entries.length > 1000 ? Object.fromEntries(entries.slice(-1000)) : parsed;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

loadStorageCache();

export function cleanSearchTitle(rawTitle = '') {
  return String(rawTitle)
    .replace(/\s*[([{]\s*(?:19|20)\d{2}(?:\s*[-–]\s*(?:19|20)\d{2})?\s*[)\]}].*$/, '')
    .replace(/\s*\((?:ep\.?|episode)[^)]*\)/gi, '')
    .replace(/\s+S\d{1,2}\b.*$/i, '')
    .replace(/\s+Season[\s-]*\d+\b.*$/i, '')
    .replace(/\s+\b(?:Hindi\s+Dubbed|Dubbed|Full\s+Movie|UNRATED|Uncut)\b.*$/i, '')
    .replace(/\s+-\s+/g, ' - ')
    .trim();
}

export function isSeriesTitle(rawTitle = '') {
  return /\bS\d{1,2}\b|\bSeason[\s-]*\d+\b|\bEp\.?\s*\d+|\bWeb\s*Series\b/i.test(
    String(rawTitle)
  );
}

const ROMAN_TAIL_MAP = [
  [/\bII$/i, '2'],
  [/\bIII$/i, '3'],
  [/\bIV$/i, '4'],
  [/\bV$/i, '5'],
  [/\bVI$/i, '6'],
  [/\bI$/i, '1'],
];

const IGNORE_PAREN_RE = /^(?:\d{4}|hindi|tamil|telugu|malayalam|kannada|english|dual|dubbed|uncut|unrated|hd|ep\.?\s*\d+)$/i;

export function buildTitleSearchVariants(rawTitle = '') {
  const base = cleanSearchTitle(rawTitle);
  if (!base) return [];
  const variants = new Set();

  const add = (val) => {
    const cleaned = String(val || '').replace(/\s+/g, ' ').trim();
    if (cleaned.length >= 2) variants.add(cleaned);
  };

  // Extract alternate original titles inside parentheses e.g. "Don Seenu (Sabse Bada Don)" or "Main Hoon Rakshak (Paayum Puli)"
  const withoutParens = base.replace(/\s*\(([^)]+)\)\s*/g, ' ').trim();
  if (withoutParens) {
    add(withoutParens.replace(/\s+-\s+/g, ' '));
    add(withoutParens);
    if (/-/.test(withoutParens)) {
      add(withoutParens.replace(/(\w)-(\w)/g, '$1$2'));
    }
  }

  for (const match of base.matchAll(/\(([^)]+)\)/g)) {
    const inner = String(match[1] || '').trim();
    if (inner.length >= 3 && !IGNORE_PAREN_RE.test(inner) && !/^\d{4}/.test(inner)) {
      add(inner);
    }
  }

  const primary = withoutParens || base;
  for (const [re, num] of ROMAN_TAIL_MAP) {
    if (re.test(primary)) {
      add(primary.replace(re, num).replace(/\s+-\s+/g, ' '));
      add(primary.replace(re, '').replace(/\s+-\s+/g, ' '));
    }
  }

  // Split subtitle prefix (e.g. "Rangbaaz - Darr Ki Rajneeti" -> "Rangbaaz")
  const splitParts = primary.split(/\s+-\s+|\s*:\s*/);
  if (splitParts.length > 1 && splitParts[0].trim().length >= 3) {
    add(splitParts[0]);
  }

  return Array.from(variants);
}

export function normalizeMatchText(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/\bpart\s+([1-9])\b/gi, '$1')
    .replace(/\bii\b/gi, '2')
    .replace(/\biii\b/gi, '3')
    .replace(/\biv\b/gi, '4')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumbers(text = '') {
  return String(text).match(/\d+/g) || [];
}

function isReleaseYearCompatible(year, releaseInfo, isSeries, isExactTitle, normQuery) {
  if (!year || !releaseInfo) return true;
  const targetYear = Number(year);
  if (!targetYear) return true;

  const yearsFound = String(releaseInfo).match(/\b(19|20)\d{2}\b/g);
  if (!yearsFound || yearsFound.length === 0) return true;

  const startYear = Number(yearsFound[0]);
  if (isSeries) {
    const ongoing = /[–-]\s*$/.test(String(releaseInfo).trim());
    const endYear = ongoing ? 9999 : Number(yearsFound[yearsFound.length - 1] || startYear);
    return startYear <= targetYear + 1 && targetYear <= endYear + 1 && targetYear - startYear <= 20;
  }

  // Hindi-dubbed releases often release 1-10 years after original South/foreign release
  const wordCount = normQuery.split(' ').filter(Boolean).length;
  if (isExactTitle && (wordCount >= 2 || normQuery.length >= 6)) {
    return startYear <= targetYear + 1 && targetYear - startYear <= 10;
  }

  return Math.abs(startYear - targetYear) <= 2;
}

export function isStrictMetaMatch(cleanTitle, year, meta, isSeries = false) {
  const candName = String(meta?.name || meta?.l || '');
  const normQuery = normalizeMatchText(cleanTitle);
  const normCand = normalizeMatchText(candName);
  if (!normQuery || !normCand) return false;

  const qNums = extractNumbers(normQuery).join(',');
  const cNums = extractNumbers(normCand).join(',');
  if (qNums !== cNums) return false;

  const qTokens = normQuery.split(' ').filter(Boolean);
  const cTokens = normCand.split(' ').filter(Boolean);
  const cSet = new Set(cTokens);
  const isExactTitle =
    normQuery === normCand ||
    normQuery.replace(/\s+/g, '') === normCand.replace(/\s+/g, '');

  if (!isExactTitle) {
    if (qTokens.some((t) => !cSet.has(t))) return false;
    const filler = new Set(['the', 'and', 'of', 'a', 'an', 'movie', 'film']);
    const meaningfulQ = qTokens.filter((t) => !filler.has(t));
    const meaningfulC = cTokens.filter((t) => !filler.has(t));
    if (meaningfulC.length > meaningfulQ.length + 1) return false;
  }

  const relInfo = meta?.releaseInfo ?? meta?.y ?? '';
  if (!isReleaseYearCompatible(year, relInfo, isSeries, isExactTitle, normQuery)) {
    return false;
  }

  return true;
}

async function fetchJsonWithTimeout(url, timeoutMs = 5000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractTrailerKey(meta) {
  const trailers = Array.isArray(meta?.trailers) ? meta.trailers : [];
  for (const t of trailers) {
    const src = String(t?.source || '').trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(src)) return src;
  }
  const ytStream = Array.isArray(meta?.trailerStreams) ? meta.trailerStreams[0] : null;
  if (ytStream?.ytId && /^[A-Za-z0-9_-]{11}$/.test(ytStream.ytId)) {
    return ytStream.ytId;
  }
  return null;
}

function makeCacheKey({ title = '', year = '', imdbId = '' }) {
  const cleanTitle = cleanSearchTitle(title);
  const isSeries = isSeriesTitle(title);
  return `${imdbId || cleanTitle.toLowerCase()}__${year}__${isSeries ? 'tv' : 'mv'}`;
}

export function peekCachedOnlineMeta(params = {}) {
  const key = makeCacheKey(params);
  return onlineMetaCache.get(key) || null;
}

export function saveCachedOnlineMeta(params = {}, result) {
  if (!result) return;
  const key = makeCacheKey(params);
  onlineMetaCache.set(key, result);
  saveStorageEntry(key, result);
}

export async function fetchOnlineMovieMeta({
  title = '',
  year = '',
  imdbId = '',
} = {}) {
  const variants = buildTitleSearchVariants(title);
  if (variants.length === 0 && !imdbId) return null;

  const isSeries = isSeriesTitle(title);
  const cacheKey = makeCacheKey({ title, year, imdbId });
  if (onlineMetaCache.has(cacheKey)) {
    return onlineMetaCache.get(cacheKey);
  }
  if (pendingRequests.has(cacheKey)) {
    return pendingRequests.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const primaryType = isSeries ? 'series' : 'movie';
      let resolvedImdbId = /^tt\d+$/i.test(imdbId) ? imdbId : '';
      let rating = 0;
      let source = '';
      let trailerKey = null;
      let background = null;

      // 1. If IMDb ID is already known, fetch Cinemeta meta directly (try series/movie both if needed)
      if (resolvedImdbId) {
        const typesById = isSeries ? ['series', 'movie'] : ['movie', 'series'];
        for (const t of typesById) {
          const metaData = await fetchJsonWithTimeout(
            `${CINEMETA_BASE}/meta/${t}/${resolvedImdbId}.json`
          );
          const m = metaData?.meta;
          if (!m) continue;
          const parsed = Number(m.imdbRating);
          if (parsed > 0 && parsed <= 10) {
            rating = parsed;
            source = 'IMDb';
          }
          if (!trailerKey) trailerKey = extractTrailerKey(m);
          if (!background && m.background && String(m.background).startsWith('http')) {
            background = m.background;
          }
          if (rating > 0) break;
        }
      }

      // 2. Otherwise search Cinemeta catalog across clean title variants
      if (!rating && variants.length > 0) {
        const typesToTry = isSeries ? ['series', 'movie'] : ['movie', 'series'];
        outer: for (const variant of variants) {
          for (const t of typesToTry) {
            const searchData = await fetchJsonWithTimeout(
              `${CINEMETA_BASE}/catalog/${t}/top/search=${encodeURIComponent(variant)}.json`
            );
            const metas = Array.isArray(searchData?.metas) ? searchData.metas : [];
            const matches = metas
              .filter((item) =>
                isStrictMetaMatch(variant, year, item, t === 'series' || isSeries)
              )
              .sort((a, b) => Number(b.imdbRating || 0) - Number(a.imdbRating || 0))
              .slice(0, 3);

            for (const match of matches) {
              const candId = /^tt\d+$/i.test(match.id || '') ? match.id : '';
              if (!resolvedImdbId && candId) resolvedImdbId = candId;

              const directScore = Number(match.imdbRating);
              if (directScore > 0 && directScore <= 10) {
                rating = directScore;
                source = 'IMDb';
                if (candId) resolvedImdbId = candId;
              }

              if (candId && (!rating || !trailerKey || !background)) {
                const detailData = await fetchJsonWithTimeout(
                  `${CINEMETA_BASE}/meta/${t}/${candId}.json`
                );
                const fullMeta = detailData?.meta;
                if (fullMeta) {
                  const fullScore = Number(fullMeta.imdbRating);
                  if (!rating && fullScore > 0 && fullScore <= 10) {
                    rating = fullScore;
                    source = 'IMDb';
                    resolvedImdbId = candId;
                  }
                  if (!trailerKey) trailerKey = extractTrailerKey(fullMeta);
                  if (!background && fullMeta.background?.startsWith('http')) {
                    background = fullMeta.background;
                  }
                }
              }
              if (rating > 0) break outer;
            }
          }
        }
      }

      // 3. Fallback to TVMaze for series if score still missing
      if (!rating && isSeries && variants[0]) {
        const show = await fetchJsonWithTimeout(
          `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(variants[0])}`
        );
        const tvScore = Number(show?.rating?.average);
        if (tvScore > 0 && tvScore <= 10 && isStrictMetaMatch(variants[0], year, { name: show?.name, releaseInfo: show?.premiered }, true)) {
          rating = tvScore;
          source = 'TVMaze';
        }
        if (!resolvedImdbId && show?.externals?.imdb) {
          resolvedImdbId = show.externals.imdb;
        }
      }

      const result = {
        rating,
        source: source || 'IMDb',
        imdbId: resolvedImdbId,
        trailerKey,
        background,
        type: primaryType,
      };
      onlineMetaCache.set(cacheKey, result);
      saveStorageEntry(cacheKey, result);
      return result;
    } catch {
      return null;
    } finally {
      pendingRequests.delete(cacheKey);
    }
  })();

  pendingRequests.set(cacheKey, promise);
  return promise;
}

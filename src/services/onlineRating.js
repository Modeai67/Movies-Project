const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';
const STORAGE_KEY = 'filmyhub_online_meta_v1';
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
      entries.length > 500 ? Object.fromEntries(entries.slice(-500)) : parsed;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore storage errors
  }
}

loadStorageCache();

function cleanSearchTitle(rawTitle = '') {
  return String(rawTitle)
    .replace(/\s*[([{]\s*(?:19|20)\d{2}(?:\s*[-–]\s*(?:19|20)\d{2})?\s*[)\]}].*$/, '')
    .replace(/\s*\((?:ep\.?|episode)[^)]*\)/gi, '')
    .replace(/\s+S\d{1,2}\b.*$/i, '')
    .replace(/\s+Season\s+\d+\b.*$/i, '')
    .replace(/\s+-\s+/g, ' ')
    .trim();
}

function isSeriesTitle(rawTitle = '') {
  return /\bS\d{1,2}\b|\bSeason\s+\d+\b|\bEp\.?\s*\d+/i.test(String(rawTitle));
}

function normalizeText(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumbers(text = '') {
  return String(text).match(/\d+/g) || [];
}

function isStrictMetaMatch(cleanTitle, year, meta) {
  const candName = String(meta?.name || '');
  const normQuery = normalizeText(cleanTitle);
  const normCand = normalizeText(candName);
  if (!normQuery || !normCand) return false;

  const qNums = extractNumbers(normQuery).join(',');
  const cNums = extractNumbers(normCand).join(',');
  if (qNums !== cNums) return false;

  const qTokens = normQuery.split(' ').filter(Boolean);
  const cTokens = normCand.split(' ').filter(Boolean);
  const cSet = new Set(cTokens);

  if (normQuery !== normCand) {
    if (qTokens.some((t) => !cSet.has(t))) return false;
    const meaningfulQ = qTokens.filter((t) => t !== 'the' && t !== 'and');
    const meaningfulC = cTokens.filter((t) => t !== 'the' && t !== 'and');
    if (meaningfulC.length > meaningfulQ.length + 1) return false;
  }

  if (year && meta?.releaseInfo) {
    const yearMatch = String(meta.releaseInfo).match(/\b(19|20)\d{2}\b/);
    if (yearMatch) {
      const diff = Math.abs(Number(yearMatch[0]) - Number(year));
      if (diff > 2) return false;
    }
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

export async function fetchOnlineMovieMeta({
  title = '',
  year = '',
  imdbId = '',
} = {}) {
  const cleanTitle = cleanSearchTitle(title);
  if (!cleanTitle && !imdbId) return null;

  const isSeries = isSeriesTitle(title);
  const cacheKey = `${imdbId || cleanTitle.toLowerCase()}__${year}__${isSeries ? 'tv' : 'mv'}`;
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

      // 1. If IMDb ID is already known, fetch Cinemeta meta directly
      if (resolvedImdbId) {
        const metaData = await fetchJsonWithTimeout(
          `${CINEMETA_BASE}/meta/${primaryType}/${resolvedImdbId}.json`
        );
        const m = metaData?.meta;
        if (m) {
          const parsed = Number(m.imdbRating);
          if (parsed > 0 && parsed <= 10) {
            rating = parsed;
            source = 'IMDb';
          }
          trailerKey = extractTrailerKey(m);
          if (m.background && String(m.background).startsWith('http')) {
            background = m.background;
          }
        }
      }

      // 2. Otherwise search Cinemeta catalog by title & year
      if (!rating && cleanTitle) {
        const typesToTry = isSeries ? ['series', 'movie'] : ['movie', 'series'];
        for (const t of typesToTry) {
          const searchData = await fetchJsonWithTimeout(
            `${CINEMETA_BASE}/catalog/${t}/top/search=${encodeURIComponent(cleanTitle)}.json`
          );
          const metas = Array.isArray(searchData?.metas) ? searchData.metas : [];
          const match = metas.find((item) => isStrictMetaMatch(cleanTitle, year, item));
          if (!match) continue;

          if (!resolvedImdbId && /^tt\d+$/i.test(match.id || '')) {
            resolvedImdbId = match.id;
          }
          const directScore = Number(match.imdbRating);
          if (directScore > 0 && directScore <= 10) {
            rating = directScore;
            source = 'IMDb';
          }

          if (resolvedImdbId && (!rating || !trailerKey || !background)) {
            const detailData = await fetchJsonWithTimeout(
              `${CINEMETA_BASE}/meta/${t}/${resolvedImdbId}.json`
            );
            const fullMeta = detailData?.meta;
            if (fullMeta) {
              const fullScore = Number(fullMeta.imdbRating);
              if (!rating && fullScore > 0 && fullScore <= 10) {
                rating = fullScore;
                source = 'IMDb';
              }
              if (!trailerKey) trailerKey = extractTrailerKey(fullMeta);
              if (!background && fullMeta.background?.startsWith('http')) {
                background = fullMeta.background;
              }
            }
          }
          if (rating || resolvedImdbId) break;
        }
      }

      // 3. Fallback to TVMaze for series if IMDb rating still not found
      if (!rating && isSeries && cleanTitle) {
        const show = await fetchJsonWithTimeout(
          `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(cleanTitle)}`
        );
        const tvScore = Number(show?.rating?.average);
        if (tvScore > 0 && tvScore <= 10) {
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


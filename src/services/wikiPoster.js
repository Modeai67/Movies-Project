import { useEffect, useState } from 'react';
import { sanitizeHttpUrl } from '../utils/security.js';
import { getImageUrl } from './tmdb.js';

const CACHE_KEY = 'filmyhub_wiki_posters_v3';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NULL_TTL_MS = 12 * 60 * 60 * 1000;

const memoryCache = new Map();
const pendingMap = new Map();

const REJECT_TITLE_HINT_RE =
  /\((?:disambiguation|album|song|ep|soundtrack|band|pop group|musical group|video game|novel|book|manga|comic|municipality|city|town|village|river|surname|given name|company|software)\)/i;

const REJECT_DESC_RE =
  /\b(?:album|song|single|soundtrack|pop group|rock band|boy band|girl group|video game|municipality|commune|village|river|mountain|species|mammal|ruminant|sculpture|painting|politician|footballer|actor|actress|singer|author|company|corporation)\b/i;

const MEDIA_HINT_RE =
  /\b(?:film|movie|animated|animation|anime|television|tv series|web series|miniseries|anthology|cartoon|special|short|motion picture)\b/i;

function loadStorageCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const now = Date.now();
    for (const [k, entry] of Object.entries(parsed)) {
      if (entry && typeof entry === 'object' && Number(entry.expiresAt) > now) {
        memoryCache.set(k, entry);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function saveStorageCache() {
  try {
    const obj = Object.fromEntries(memoryCache.entries());
    localStorage.setItem(CACHE_KEY, JSON.stringify(obj));
  } catch {
    // ignore storage errors
  }
}

loadStorageCache();

function buildSearchTitle(rawTitle = '') {
  return String(rawTitle)
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\s*\((?:ep\.?|episode)[^)]*\)/gi, '')
    .replace(/\s+S\d{1,2}\b.*$/i, '')
    .replace(/\s+Season\s+\d+\b.*$/i, '')
    .replace(/\s+-\s+/g, ' ')
    .trim();
}

function isSeriesTitle(rawTitle = '') {
  return /\bS\d{1,2}\b|\bSeason\s+\d+\b|\bEp\.?\s*\d+/i.test(String(rawTitle));
}

function normalizeForMatch(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*$/g, '')
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumbers(text = '') {
  return String(text).match(/\d+/g) || [];
}

function isStrictTitleMatch(searchTitle, rawTitle, year, page) {
  const thumb = page?.thumbnail?.source || '';
  if (!thumb || /\.svg$/i.test(thumb)) return false;
  if (/question_book|ambox|wiki-letter|disambig/i.test(thumb)) return false;

  const pageTitle = String(page?.title || '');
  const desc = String(page?.description || '');

  if (REJECT_TITLE_HINT_RE.test(pageTitle)) return false;
  if (desc && REJECT_DESC_RE.test(desc) && !MEDIA_HINT_RE.test(desc)) return false;

  const normQuery = normalizeForMatch(searchTitle);
  const normPage = normalizeForMatch(pageTitle);
  if (!normQuery || !normPage) return false;

  // Sequel / installment numbers must match identically
  const queryNums = extractNumbers(normQuery).join(',');
  const pageNums = extractNumbers(normPage).join(',');
  if (queryNums !== pageNums) return false;

  const queryTokens = normQuery.split(' ').filter(Boolean);
  const pageTokens = normPage.split(' ').filter(Boolean);
  const pageTokenSet = new Set(pageTokens);

  if (normQuery !== normPage) {
    // Every word in our movie title must appear in the Wikipedia page title
    const missing = queryTokens.filter((t) => !pageTokenSet.has(t));
    if (missing.length > 0) return false;

    // Prevent unrelated extra words on the Wikipedia page title
    const meaningfulPageTokens = pageTokens.filter((t) => t !== 'the' && t !== 'and');
    const meaningfulQueryTokens = queryTokens.filter((t) => t !== 'the' && t !== 'and');
    if (meaningfulPageTokens.length > meaningfulQueryTokens.length + 1) return false;
  }

  // Year consistency check when Wikipedia description states a release year
  if (year && desc && !isSeriesTitle(rawTitle)) {
    const descYearMatch = desc.match(/\b(19|20)\d{2}\b/);
    if (descYearMatch) {
      const diff = Math.abs(Number(descYearMatch[0]) - Number(year));
      if (diff > 2) return false;
    }
  }

  // For short titles (1-2 words), require clear media/film/series context so
  // common words (e.g. "GOAT", "Steps", "David") never show unrelated photos.
  if (queryTokens.length <= 2) {
    const hasMediaInTitle = /\((?:\d{4}\s+)?(?:film|movie|tv series|animated|anime|series)\)/i.test(
      pageTitle
    );
    const hasMediaInDesc = MEDIA_HINT_RE.test(desc);
    if (!hasMediaInTitle && !hasMediaInDesc) return false;
  }

  return true;
}

async function fetchWithTimeout(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function queryWikipedia(searchTerm) {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('format', 'json');
  url.searchParams.set('origin', '*');
  url.searchParams.set('generator', 'search');
  url.searchParams.set('gsrsearch', searchTerm);
  url.searchParams.set('gsrlimit', '6');
  url.searchParams.set('prop', 'pageimages|description|pageprops');
  url.searchParams.set('ppprop', 'wikibase_item');
  url.searchParams.set('piprop', 'thumbnail');
  url.searchParams.set('pithumbsize', '500');
  url.searchParams.set('pilicense', 'any');

  const res = await fetchWithTimeout(url.toString());
  if (!res.ok) return [];
  const data = await res.json();
  const pages = data?.query?.pages;
  if (!pages) return [];
  return Object.values(pages).sort((a, b) => (a.index || 99) - (b.index || 99));
}

const trailerCache = new Map();

async function findMatchingWikiPage(title, year = '') {
  const searchTitle = buildSearchTitle(title);
  if (!searchTitle) return null;

  const series = isSeriesTitle(title);
  const primaryQuery = series
    ? `${searchTitle} animated series`
    : year
      ? `${searchTitle} ${year} film`
      : `${searchTitle} film`;

  for (const q of [primaryQuery, searchTitle]) {
    const pages = await queryWikipedia(q);
    const match = pages.find((page) =>
      isStrictTitleMatch(searchTitle, title, year, page)
    );
    if (match) return match;
  }
  return null;
}

export async function fetchWikiPoster(title, year = '') {
  if (!title) return null;
  const searchTitle = buildSearchTitle(title);
  if (!searchTitle) return null;

  const cacheKey = `${searchTitle.toLowerCase()}__${year}`;
  const existing = memoryCache.get(cacheKey);
  if (existing && Number(existing.expiresAt) > Date.now()) {
    return existing.url;
  }

  if (pendingMap.has(cacheKey)) {
    return pendingMap.get(cacheKey);
  }

  const promise = (async () => {
    try {
      const match = await findMatchingWikiPage(title, year);
      const matchedUrl = match?.thumbnail?.source || null;
      const qid = match?.pageprops?.wikibase_item || null;

      memoryCache.set(cacheKey, {
        url: matchedUrl,
        qid,
        expiresAt: Date.now() + (matchedUrl ? CACHE_TTL_MS : NULL_TTL_MS),
      });
      saveStorageCache();
      return matchedUrl;
    } catch {
      return null;
    } finally {
      pendingMap.delete(cacheKey);
    }
  })();

  pendingMap.set(cacheKey, promise);
  return promise;
}

function parseWikidataScore(claimsObj = {}) {
  const scores = claimsObj.P444 || [];
  for (const claim of scores) {
    const raw = String(claim?.mainsnak?.datavalue?.value || '').trim();
    const outOf10 = raw.match(/^(\d+(?:\.\d+)?)\s*\/\s*10$/);
    if (outOf10) {
      const val = Number(outOf10[1]);
      if (val > 0 && val <= 10) return val;
    }
    const pct = raw.match(/^(\d+(?:\.\d+)?)\s*%$/);
    if (pct) {
      const val = Number(pct[1]) / 10;
      if (val > 0 && val <= 10) return Number(val.toFixed(1));
    }
  }
  return 0;
}

export async function fetchWikiMovieExtras(title, year = '') {
  const searchTitle = buildSearchTitle(title);
  if (!searchTitle) return null;
  const cacheKey = `${searchTitle.toLowerCase()}__${year}`;
  if (trailerCache.has(cacheKey)) {
    return trailerCache.get(cacheKey);
  }

  let trailerKey = null;
  let imdbId = '';
  let rating = 0;
  let ratingSource = '';

  try {
    let qid = memoryCache.get(cacheKey)?.qid || null;
    if (!qid) {
      const match = await findMatchingWikiPage(title, year);
      qid = match?.pageprops?.wikibase_item || null;
    }

    if (qid) {
      const wdUrl = new URL('https://www.wikidata.org/w/api.php');
      wdUrl.searchParams.set('action', 'wbgetentities');
      wdUrl.searchParams.set('ids', qid);
      wdUrl.searchParams.set('props', 'claims');
      wdUrl.searchParams.set('format', 'json');
      wdUrl.searchParams.set('origin', '*');

      const res = await fetchWithTimeout(wdUrl.toString());
      if (res.ok) {
        const data = await res.json();
        const claimsObj = data?.entities?.[qid]?.claims || {};
        const ytClaims = claimsObj.P1651 || [];
        const preferred =
          ytClaims.find((c) => c.rank === 'preferred') || ytClaims[0];
        const ytId = preferred?.mainsnak?.datavalue?.value || null;
        if (typeof ytId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(ytId)) {
          trailerKey = ytId;
        }
        const imdbClaim = claimsObj.P345?.[0]?.mainsnak?.datavalue?.value;
        if (typeof imdbClaim === 'string' && /^tt\d+$/i.test(imdbClaim)) {
          imdbId = imdbClaim;
        }
        const wdScore = parseWikidataScore(claimsObj);
        if (wdScore > 0) {
          rating = wdScore;
          ratingSource = 'Wikidata / Critics';
        }
      }
    }

    if (!rating && isSeriesTitle(title)) {
      const tvRes = await fetchWithTimeout(
        `https://api.tvmaze.com/singlesearch/shows?q=${encodeURIComponent(searchTitle)}`
      );
      if (tvRes.ok) {
        const show = await tvRes.json();
        if (Number(show?.rating?.average) > 0) {
          rating = Number(show.rating.average);
          ratingSource = 'TVMaze';
        }
        if (!imdbId && show?.externals?.imdb) {
          imdbId = show.externals.imdb;
        }
      }
    }

    const result = { trailerKey, imdbId, rating, ratingSource };
    trailerCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

export async function fetchWikiTrailerKey(title, year = '') {
  const extras = await fetchWikiMovieExtras(title, year);
  return extras?.trailerKey || null;
}

export function useWikiPoster(title, year = '', enabled = true) {
  const searchTitle = title ? buildSearchTitle(title) : '';
  const cacheKey = searchTitle ? `${searchTitle.toLowerCase()}__${year}` : '';

  const cachedEntry = enabled && cacheKey ? memoryCache.get(cacheKey) : null;
  const hasValidCache = Boolean(cachedEntry);

  const [resolved, setResolved] = useState(null);

  useEffect(() => {
    if (!enabled || !cacheKey || hasValidCache) {
      return undefined;
    }

    let cancelled = false;
    fetchWikiPoster(title, year).then((url) => {
      if (!cancelled) {
        setResolved({ key: cacheKey, url });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [title, year, enabled, cacheKey, hasValidCache]);

  if (!enabled || !cacheKey) {
    return { url: null, isLoading: false, checked: true };
  }
  if (hasValidCache) {
    return { url: cachedEntry.url || null, isLoading: false, checked: true };
  }
  if (resolved && resolved.key === cacheKey) {
    return { url: resolved.url || null, isLoading: false, checked: true };
  }
  return { url: null, isLoading: true, checked: false };
}

/**
 * Resolve poster/backdrop with strict priority:
 * 1. Official TMDB relative path (if present)
 * 2. Wikipedia verified match (wait before showing any external link)
 * 3. External poster link fallback (only if Wikipedia has no match)
 */
export function usePreferredPoster(title, year = '', rawPath = '', tmdbSize = 'w500') {
  const trimmedPath = String(rawPath || '').trim();
  const isTmdbRelative = Boolean(
    trimmedPath &&
      !/^https?:/i.test(trimmedPath) &&
      /^\/[A-Za-z0-9._~/-]+$/.test(trimmedPath) &&
      !trimmedPath.startsWith('//')
  );
  const externalFallback = isTmdbRelative ? null : sanitizeHttpUrl(trimmedPath) || null;

  const [failedUrls, setFailedUrls] = useState({});

  const tmdbUrl = isTmdbRelative ? getImageUrl(rawPath, tmdbSize) : null;
  const tmdbUsable = Boolean(tmdbUrl && !failedUrls[tmdbUrl]);

  const wiki = useWikiPoster(title, year, Boolean(title && !tmdbUsable));
  const wikiUsable = Boolean(wiki.url && !failedUrls[wiki.url]);

  const fallbackUsable = Boolean(externalFallback && !failedUrls[externalFallback]);

  let url = null;
  let isChecking = false;

  if (tmdbUsable) {
    url = tmdbUrl;
  } else if (wiki.isLoading) {
    url = null;
    isChecking = true;
  } else if (wikiUsable) {
    url = wiki.url;
  } else if (wiki.checked && fallbackUsable) {
    url = externalFallback;
  }

  const handleError = () => {
    if (url) {
      setFailedUrls((prev) => ({ ...prev, [url]: true }));
    }
  };

  return { url, isChecking, handleError };
}


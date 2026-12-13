import { FALLBACK_MOVIES } from '../data/fallbackMovies.js';

const TMDB_BASE_URL =
  import.meta.env?.VITE_TMDB_PROXY_URL?.trim() || 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';

export function getTmdbApiKey() {
  const viteKey = import.meta.env?.VITE_TMDB_API_KEY?.trim() || '';
  if (viteKey) return viteKey;
  if (typeof process !== 'undefined' && process.env?.VITE_TMDB_API_KEY) {
    return process.env.VITE_TMDB_API_KEY.trim();
  }
  return '';
}

export function hasTmdbKey() {
  return Boolean(getTmdbApiKey());
}

export function getImageUrl(path, size = 'w500') {
  if (!path) return null;
  if (path.startsWith('http')) return path;
  return `${TMDB_IMAGE_BASE}/${size}${path}`;
}

let memoryOfflineUntil = 0;

async function tmdbFetch(endpoint, params = {}, options = {}) {
  const apiKey = getTmdbApiKey();
  if (!apiKey) {
    throw new Error(
      'TMDB API key is missing. Add VITE_TMDB_API_KEY to your .env file and restart the dev server.'
    );
  }

  const url = new URL(`${TMDB_BASE_URL}${endpoint}`);
  url.searchParams.set('api_key', apiKey);
  url.searchParams.set('language', 'en-US');
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  }

  const { bypassOfflineCache = false, timeoutMs = 4000 } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const storageOfflineUntil =
    typeof sessionStorage !== 'undefined'
      ? Number(sessionStorage.getItem('tmdb_offline_until') || 0)
      : 0;
  const offlineUntil = Math.max(memoryOfflineUntil, storageOfflineUntil);
  if (!bypassOfflineCache && Date.now() < offlineUntil) {
    clearTimeout(timer);
    const cachedErr = new Error('TMDB unreachable on this network. Using fast Wikipedia posters + demo catalog.');
    cachedErr.isNetworkBlock = true;
    throw cachedErr;
  }

  try {
    const res = await fetch(url.toString(), { signal: controller.signal });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.status_message || `TMDB request failed (${res.status})`);
    }
    return await res.json();
  } catch (err) {
    if (err.name === 'AbortError' || err instanceof TypeError) {
      memoryOfflineUntil = Date.now() + 120000;
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem('tmdb_offline_until', String(memoryOfflineUntil));
      }
      const netErr = new Error(
        'Cannot reach api.themoviedb.org (network timeout or ISP block). Showing fast Wikipedia posters + demo catalog.'
      );
      netErr.isNetworkBlock = true;
      throw netErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchTrending(page = 1) {
  const data = await tmdbFetch('/trending/movie/week', { page });
  return data.results || [];
}

export async function fetchTrendingAll(page = 1) {
  const data = await tmdbFetch('/trending/all/week', { page });
  return data.results || [];
}

export async function fetchPopular(page = 1) {
  const data = await tmdbFetch('/movie/popular', { page });
  return data.results || [];
}

export async function fetchPopularTv(page = 1) {
  const data = await tmdbFetch('/tv/popular', { page });
  return data.results || [];
}

export async function fetchTopRated(page = 1) {
  const data = await tmdbFetch('/movie/top_rated', { page });
  return data.results || [];
}

export async function fetchUpcoming(page = 1) {
  const data = await tmdbFetch('/movie/upcoming', { page });
  return data.results || [];
}

export async function fetchMovieDetail(movieId) {
  try {
    return await tmdbFetch(
      `/movie/${movieId}`,
      {
        append_to_response: 'videos,credits,images',
        include_image_language: 'null,en,hi',
      },
      { bypassOfflineCache: true, timeoutMs: 5000 }
    );
  } catch (err) {
    if (err.isNetworkBlock) {
      const match = FALLBACK_MOVIES.find((m) => String(m.id) === String(movieId));
      if (match) {
        return {
          ...match,
          credits: { cast: [] },
          videos: { results: [] },
          images: { backdrops: [] },
        };
      }
    }
    throw err;
  }
}

const extrasCache = new Map();

function cleanTmdbSearchTitle(rawTitle = '') {
  return String(rawTitle)
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\s*\((?:ep\.?|episode)[^)]*\)/gi, '')
    .replace(/\s+S\d{1,2}\b.*$/i, '')
    .replace(/\s+Season\s+\d+\b.*$/i, '')
    .replace(/\s+-\s+/g, ' ')
    .trim();
}

function normTitleTokens(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function fetchMovieExtrasByTitle(rawTitle, year = '') {
  const cleanTitle = cleanTmdbSearchTitle(rawTitle);
  if (!cleanTitle || !hasTmdbKey()) return null;

  const isSeries = /\bS\d{1,2}\b|\bSeason\s+\d+\b|\bEp\.?\s*\d+/i.test(String(rawTitle));
  const cacheKey = `${isSeries ? 'tv' : 'movie'}__${cleanTitle.toLowerCase()}__${year}`;
  if (extrasCache.has(cacheKey)) {
    return extrasCache.get(cacheKey);
  }

  try {
    const endpoint = isSeries ? '/search/tv' : '/search/movie';
    const yearParam = year ? (isSeries ? { first_air_date_year: year } : { year }) : {};
    const fetchOpts = { bypassOfflineCache: true, timeoutMs: 4500 };
    let searchData = await tmdbFetch(
      endpoint,
      {
        query: cleanTitle,
        include_adult: false,
        ...yearParam,
      },
      fetchOpts
    );

    let results = searchData?.results || [];
    if (results.length === 0 && year) {
      searchData = await tmdbFetch(
        endpoint,
        {
          query: cleanTitle,
          include_adult: false,
        },
        fetchOpts
      );
      results = searchData?.results || [];
    }

    const normTarget = normTitleTokens(cleanTitle);
    const targetNums = (normTarget.match(/\d+/g) || []).join(',');
    const targetTokens = normTarget.split(' ').filter(Boolean);

    const match = results.find((item) => {
      const candidateTitle = normTitleTokens(item.title || item.name || item.original_title || '');
      if (!candidateTitle) return false;
      const candidateNums = (candidateTitle.match(/\d+/g) || []).join(',');
      if (targetNums !== candidateNums) return false;
      const candSet = new Set(candidateTitle.split(' ').filter(Boolean));
      return targetTokens.every((t) => candSet.has(t));
    });

    if (!match?.id) {
      extrasCache.set(cacheKey, null);
      return null;
    }

    const detail = await tmdbFetch(
      `/${isSeries ? 'tv' : 'movie'}/${match.id}`,
      {
        append_to_response: 'videos,images,credits,external_ids',
        include_image_language: 'null,en,hi',
      },
      fetchOpts
    );

    // Prefer textless scene backdrops (iso_639_1 === null) over title posters
    const rawBackdrops = [...(detail?.images?.backdrops || [])].sort((a, b) => {
      const aClean = a.iso_639_1 === null ? 0 : 1;
      const bClean = b.iso_639_1 === null ? 0 : 1;
      return aClean - bClean;
    });
    const backdrops = rawBackdrops
      .slice(0, 4)
      .map((b) => getImageUrl(b.file_path, 'w780'))
      .filter(Boolean);

    const extras = {
      videos: detail?.videos?.results || [],
      backdrops,
      cast: detail?.credits?.cast || [],
      voteAverage: Number(detail?.vote_average || 0),
      voteCount: Number(detail?.vote_count || 0),
      imdbId: detail?.imdb_id || detail?.external_ids?.imdb_id || '',
    };
    extrasCache.set(cacheKey, extras);
    return extras;
  } catch {
    return null;
  }
}

export async function searchMovies(queryText, page = 1) {
  if (!queryText.trim()) return { results: [], total_results: 0 };
  try {
    return await tmdbFetch('/search/movie', {
      query: queryText.trim(),
      include_adult: false,
      page,
    });
  } catch (err) {
    if (err.isNetworkBlock) {
      const q = queryText.trim().toLowerCase();
      const results = FALLBACK_MOVIES.filter((m) => m.title.toLowerCase().includes(q));
      return { results, total_results: results.length, isFallback: true };
    }
    throw err;
  }
}

export { FALLBACK_MOVIES };

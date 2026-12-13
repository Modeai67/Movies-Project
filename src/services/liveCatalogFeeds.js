import {
  fetchPopular,
  fetchPopularTv,
  fetchTopRated,
  fetchTrendingAll,
  fetchUpcoming,
  hasTmdbKey,
} from './tmdb';

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';

function normalizeTitle(text = '') {
  return String(text)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripSeasonSuffix(rawTitle = '') {
  return String(rawTitle)
    .replace(/\s*\((?:ep\.?|episode)[^)]*\)/gi, '')
    .replace(/\s+S\d{1,2}\b.*$/i, '')
    .replace(/\s+Season[\s-]*\d+\b.*$/i, '')
    .trim();
}

function extractYearFromItem(item) {
  const raw =
    item?.release_date ||
    item?.first_air_date ||
    item?.releaseInfo ||
    item?.year ||
    '';
  const match = String(raw).match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : 0;
}

async function fetchCinemetaCatalog(path) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${CINEMETA_BASE}${path}`, { signal: controller.signal });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.metas) ? data.metas : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch live Trending, Popular, Top Rated, and Upcoming feeds from TMDB + Cinemeta.
 */
export async function fetchLiveOnlineFeeds() {
  const tmdbEnabled = hasTmdbKey();

  const [
    tmdbTrend1,
    tmdbTrend2,
    tmdbPop1,
    tmdbPop2,
    tmdbPopTv,
    tmdbTop1,
    tmdbUp1,
    cmNewMovies2026,
    cmNewSeries2026,
    cmNewMovies2025,
    cmPopMovies1,
    cmPopMovies2,
    cmPopSeries,
    cmTopRatedM,
    cmTopRatedS,
  ] = await Promise.allSettled([
    tmdbEnabled ? fetchTrendingAll(1) : Promise.resolve([]),
    tmdbEnabled ? fetchTrendingAll(2) : Promise.resolve([]),
    tmdbEnabled ? fetchPopular(1) : Promise.resolve([]),
    tmdbEnabled ? fetchPopular(2) : Promise.resolve([]),
    tmdbEnabled ? fetchPopularTv(1) : Promise.resolve([]),
    tmdbEnabled ? fetchTopRated(1) : Promise.resolve([]),
    tmdbEnabled ? fetchUpcoming(1) : Promise.resolve([]),
    fetchCinemetaCatalog('/catalog/movie/year/genre=2026.json'),
    fetchCinemetaCatalog('/catalog/series/year/genre=2026.json'),
    fetchCinemetaCatalog('/catalog/movie/year/genre=2025.json'),
    fetchCinemetaCatalog('/catalog/movie/top.json'),
    fetchCinemetaCatalog('/catalog/movie/top/skip=100.json'),
    fetchCinemetaCatalog('/catalog/series/top.json'),
    fetchCinemetaCatalog('/catalog/movie/imdbRating.json'),
    fetchCinemetaCatalog('/catalog/series/imdbRating.json'),
  ]);

  const val = (r) => (r.status === 'fulfilled' && Array.isArray(r.value) ? r.value : []);

  return {
    trendingRaw: [
      ...val(tmdbTrend1),
      ...val(tmdbTrend2),
      ...val(cmNewMovies2026),
      ...val(cmNewSeries2026),
      ...val(cmNewMovies2025),
    ],
    popularRaw: [
      ...val(tmdbPop1),
      ...val(tmdbPop2),
      ...val(tmdbPopTv),
      ...val(cmPopMovies1),
      ...val(cmPopMovies2),
      ...val(cmPopSeries),
    ],
    topRatedRaw: [
      ...val(tmdbTop1),
      ...val(cmTopRatedM),
      ...val(cmTopRatedS),
    ],
    upcomingRaw: [
      ...val(tmdbUp1),
      ...val(cmNewMovies2026),
      ...val(cmNewSeries2026),
    ],
    fetchedAt: Date.now(),
  };
}

/**
 * Index the user's catalog movies for fast matching against online feeds.
 */
export function buildCatalogIndex(catalogMovies = []) {
  const byImdb = new Map();
  const byTitleYear = new Map();
  const byBaseTitleYear = new Map();
  const byBaseTitle = new Map();

  for (const movie of catalogMovies) {
    if (!movie?.id || movie.status === 'draft') continue;
    if (movie.imdb_id && !byImdb.has(movie.imdb_id)) {
      byImdb.set(movie.imdb_id, movie);
    }

    const normFull = normalizeTitle(movie.title);
    const normBase = normalizeTitle(stripSeasonSuffix(movie.title));
    const year = Number(movie.year || movie.release_date?.slice(0, 4) || 0);

    if (normFull && year && !byTitleYear.has(`${normFull}__${year}`)) {
      byTitleYear.set(`${normFull}__${year}`, movie);
    }
    if (normBase && year && !byBaseTitleYear.has(`${normBase}__${year}`)) {
      byBaseTitleYear.set(`${normBase}__${year}`, movie);
    }
    if (normBase && !byBaseTitle.has(normBase)) {
      byBaseTitle.set(normBase, movie);
    }
  }

  return { byImdb, byTitleYear, byBaseTitleYear, byBaseTitle };
}

/**
 * Filter an online feed so ONLY movies present in the user's database are returned,
 * preserving live online ranking order.
 */
export function matchOnlineItemsToCatalog(onlineItems = [], catalogIndex) {
  if (!catalogIndex || !Array.isArray(onlineItems)) return [];
  const { byImdb, byTitleYear, byBaseTitleYear, byBaseTitle } = catalogIndex;
  const matched = [];
  const seenIds = new Set();

  for (const item of onlineItems) {
    const imdbId = /^tt\d+$/i.test(item?.id || '') ? item.id : item?.imdb_id || '';
    let hit = imdbId ? byImdb.get(imdbId) : null;

    if (!hit) {
      const rawName = item?.title || item?.name || '';
      const normName = normalizeTitle(stripSeasonSuffix(rawName));
      const year = extractYearFromItem(item);

      if (normName && year) {
        hit =
          byTitleYear.get(`${normName}__${year}`) ||
          byBaseTitleYear.get(`${normName}__${year}`) ||
          byTitleYear.get(`${normName}__${year - 1}`) ||
          byTitleYear.get(`${normName}__${year + 1}`) ||
          byBaseTitleYear.get(`${normName}__${year - 1}`) ||
          byBaseTitleYear.get(`${normName}__${year + 1}`);
      } else if (normName && normName.split(' ').length >= 2) {
        hit = byBaseTitle.get(normName) || null;
      }
    }

    if (hit && !seenIds.has(String(hit.id))) {
      seenIds.add(String(hit.id));
      matched.push(hit);
    }
  }

  return matched;
}

/**
 * Rank catalog movies using live Firebase view + download counts.
 */
export function rankBySiteAnalytics(catalogMovies = [], analyticsMovies = {}) {
  if (!analyticsMovies || typeof analyticsMovies !== 'object') return [];
  const byId = new Map(
    catalogMovies.filter((m) => m?.id && m.status !== 'draft').map((m) => [String(m.id), m])
  );
  return Object.entries(analyticsMovies)
    .map(([id, stats]) => {
      const movie = byId.get(String(id));
      if (!movie) return null;
      const score = Number(stats?.downloads || 0) * 3 + Number(stats?.views || 0);
      return { movie, score };
    })
    .filter((entry) => entry && entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.movie);
}


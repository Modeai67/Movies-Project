import {
  buildTitleSearchVariants,
  fetchOnlineMovieMeta,
  isSeriesTitle,
  isStrictMetaMatch,
  peekCachedOnlineMeta,
  saveCachedOnlineMeta,
} from './onlineRating.js';
import { fetchMovieExtrasByTitle, hasTmdbKey } from './tmdb.js';
import { fetchWikiMovieExtras } from './wikiPoster.js';

const SKIP_QIDS = new Set(['tvEpisode', 'videoGame', 'podcastEpisode', 'musicVideo']);

async function fetchImdbIdsViaSuggestNode(variants, year, isSeries) {
  if (typeof window !== 'undefined') return [];
  const preferredQids = isSeries
    ? new Set(['tvSeries', 'tvMiniSeries'])
    : new Set(['movie', 'tvMovie', 'short']);

  for (const variant of variants) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(
        `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(variant)}.json`,
        { signal: controller.signal }
      );
      if (!res.ok) continue;
      const data = await res.json();
      const candidates = Array.isArray(data?.d) ? data.d : [];
      const matches = candidates
        .filter(
          (item) =>
            /^tt\d+$/i.test(item?.id || '') &&
            !SKIP_QIDS.has(item?.qid) &&
            isStrictMetaMatch(variant, year, item, isSeries)
        )
        .sort((a, b) => {
          const ap = preferredQids.has(a?.qid) ? 0 : 1;
          const bp = preferredQids.has(b?.qid) ? 0 : 1;
          return ap - bp;
        })
        .map((item) => item.id);
      if (matches.length > 0) return Array.from(new Set(matches)).slice(0, 3);
    } catch {
      // ignore network failure
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}

async function fetchViaServerProxy(title, year, imdbId) {
  if (typeof window === 'undefined') return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const params = new URLSearchParams();
    if (title) params.set('title', title);
    if (year) params.set('year', String(year));
    if (imdbId) params.set('imdbId', imdbId);
    const res = await fetch(`/api/rating-lookup?${params.toString()}`, {
      signal: controller.signal,
    });
    const ct = res.headers.get('content-type') || '';
    if (!res.ok || !ct.includes('application/json')) return null;
    const data = await res.json();
    if (Number(data?.vote_average) > 0) return data;
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve online rating, IMDb ID, and YouTube trailer for a movie across
 * Cinemeta (IMDb), TVMaze, Wikipedia/Wikidata, IMDb Suggest (Node/Netlify), and TMDB.
 */
export async function resolveOnlineMovieMeta({
  title = '',
  year = '',
  imdbId = '',
} = {}) {
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle && !imdbId) return null;

  let vote_average = 0;
  let ratingSource = '';
  let resolvedImdbId = imdbId || '';
  let trailerKey = '';
  let vote_count = 0;
  let background = '';

  // 1. Primary Cinemeta + TVMaze lookup
  const meta = await fetchOnlineMovieMeta({
    title: cleanTitle,
    year: year ? String(year) : '',
    imdbId: resolvedImdbId,
  }).catch(() => null);

  if (meta) {
    if (Number(meta.rating) > 0 && Number(meta.rating) <= 10) {
      vote_average = Number(Number(meta.rating).toFixed(1));
      ratingSource = meta.source || 'IMDb';
    }
    if (meta.imdbId && !resolvedImdbId) resolvedImdbId = meta.imdbId;
    if (meta.trailerKey) trailerKey = meta.trailerKey;
    if (meta.background) background = meta.background;
  }

  // 2. If missing rating in Node CLI, find IMDb IDs via IMDb suggestion endpoint -> Cinemeta
  if (!(vote_average > 0) && typeof window === 'undefined') {
    const variants = buildTitleSearchVariants(cleanTitle);
    const suggestedIds = await fetchImdbIdsViaSuggestNode(
      variants,
      year ? String(year) : '',
      isSeriesTitle(cleanTitle)
    );
    for (const suggestedImdb of suggestedIds) {
      if (!resolvedImdbId) resolvedImdbId = suggestedImdb;
      const byIdMeta = await fetchOnlineMovieMeta({
        title: cleanTitle,
        year: year ? String(year) : '',
        imdbId: suggestedImdb,
      }).catch(() => null);
      if (byIdMeta && Number(byIdMeta.rating) > 0) {
        vote_average = Number(Number(byIdMeta.rating).toFixed(1));
        ratingSource = byIdMeta.source || 'IMDb';
        resolvedImdbId = suggestedImdb;
        if (!trailerKey && byIdMeta.trailerKey) trailerKey = byIdMeta.trailerKey;
        break;
      }
    }
  }

  // 3. Wikipedia / Wikidata IMDb ID (P345) & critic score (P444) fallback
  if (!(vote_average > 0)) {
    const wikiMeta = await fetchWikiMovieExtras(
      cleanTitle,
      year ? String(year) : ''
    ).catch(() => null);
    if (wikiMeta) {
      if (!resolvedImdbId && wikiMeta.imdbId) {
        resolvedImdbId = wikiMeta.imdbId;
        const byWikiImdb = await fetchOnlineMovieMeta({
          title: cleanTitle,
          year: year ? String(year) : '',
          imdbId: resolvedImdbId,
        }).catch(() => null);
        if (byWikiImdb && Number(byWikiImdb.rating) > 0) {
          vote_average = Number(Number(byWikiImdb.rating).toFixed(1));
          ratingSource = byWikiImdb.source || 'IMDb';
        }
      }
      if (!(vote_average > 0) && Number(wikiMeta.rating) > 0) {
        vote_average = Number(Number(wikiMeta.rating).toFixed(1));
        ratingSource = wikiMeta.ratingSource || 'Online Rating';
      }
      if (!trailerKey && wikiMeta.trailerKey) trailerKey = wikiMeta.trailerKey;
    }
  }

  // 4. Direct TMDB fallback (when reachable & key available)
  if ((!(vote_average > 0) || !trailerKey) && hasTmdbKey()) {
    const tmdbExtras = await fetchMovieExtrasByTitle(
      cleanTitle,
      year ? String(year) : ''
    ).catch(() => null);
    if (tmdbExtras) {
      if (!(vote_average > 0) && Number(tmdbExtras.voteAverage) > 0) {
        vote_average = Number(Number(tmdbExtras.voteAverage).toFixed(1));
        ratingSource = 'TMDB';
        vote_count = Number(tmdbExtras.voteCount || 0);
      }
      if (!resolvedImdbId && tmdbExtras.imdbId) {
        resolvedImdbId = tmdbExtras.imdbId;
      }
      if (!trailerKey && Array.isArray(tmdbExtras.videos) && tmdbExtras.videos.length > 0) {
        const yt =
          tmdbExtras.videos.find((v) => v.site === 'YouTube' && v.type === 'Trailer') ||
          tmdbExtras.videos.find((v) => v.site === 'YouTube');
        if (yt?.key) trailerKey = yt.key;
      }
    }
  }

  // 5. Netlify serverless proxy fallback (bypasses local ISP TMDB blocks & CORS for IMDb suggest)
  if (!(vote_average > 0) && typeof window !== 'undefined') {
    const proxyMeta = await fetchViaServerProxy(cleanTitle, year, resolvedImdbId);
    if (proxyMeta) {
      if (Number(proxyMeta.vote_average) > 0) {
        vote_average = Number(Number(proxyMeta.vote_average).toFixed(1));
        ratingSource = proxyMeta.ratingSource || 'IMDb';
      }
      if (!resolvedImdbId && proxyMeta.imdb_id) resolvedImdbId = proxyMeta.imdb_id;
      if (!trailerKey && proxyMeta.trailerKey) trailerKey = proxyMeta.trailerKey;
      if (Number(proxyMeta.vote_count) > 0) vote_count = Number(proxyMeta.vote_count);
    }
  }

  if (vote_average > 0) {
    saveCachedOnlineMeta(
      { title: cleanTitle, year: year ? String(year) : '', imdbId: resolvedImdbId },
      {
        rating: vote_average,
        source: ratingSource || 'IMDb',
        imdbId: resolvedImdbId,
        trailerKey,
      }
    );
  }

  if (!(vote_average > 0) && !resolvedImdbId && !trailerKey) {
    return null;
  }

  return {
    vote_average,
    ratingSource: ratingSource || (vote_average > 0 ? 'IMDb' : ''),
    imdb_id: resolvedImdbId,
    trailerKey,
    vote_count,
    background,
  };
}

/**
 * Automatically enrich movies in a list that do not have a rating yet (`vote_average <= 0`).
 * Returns cloned list and counts of enriched ratings.
 */
export async function enrichMoviesWithRatings(
  movies = [],
  { onProgress, onCheckpoint, concurrency = 15 } = {}
) {
  const result = movies.map((m) => ({ ...m }));
  const targetIndices = [];
  for (let i = 0; i < result.length; i++) {
    if (!(Number(result[i]?.vote_average) > 0) && result[i]?.title) {
      targetIndices.push(i);
    }
  }

  if (targetIndices.length === 0) {
    return { movies: result, checked: 0, ratedCount: 0 };
  }

  let ratedCount = 0;
  let lastCheckpoint = 0;
  for (let i = 0; i < targetIndices.length; i += concurrency) {
    const chunk = targetIndices.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (idx) => {
        const m = result[idx];
        const meta = await resolveOnlineMovieMeta({
          title: m.title,
          year: m.year || m.release_date?.slice(0, 4) || '',
          imdbId: m.imdb_id || '',
        });
        if (!meta) return;

        if (meta.vote_average > 0) {
          m.vote_average = meta.vote_average;
          m.ratingSource = meta.ratingSource || 'IMDb';
          if (meta.vote_count > 0 && !(Number(m.vote_count) > 0)) {
            m.vote_count = meta.vote_count;
          }
          ratedCount++;
        }
        if (meta.imdb_id && !m.imdb_id) {
          m.imdb_id = meta.imdb_id;
        }
        if (meta.trailerKey && !m.trailerUrl) {
          m.trailerUrl = meta.trailerKey;
        }
      })
    );

    const processed = Math.min(i + chunk.length, targetIndices.length);
    if (typeof onProgress === 'function') {
      onProgress(processed, targetIndices.length, ratedCount);
    }
    if (typeof onCheckpoint === 'function' && processed - lastCheckpoint >= 100) {
      lastCheckpoint = processed;
      await onCheckpoint(result, processed, targetIndices.length, ratedCount);
    }
  }

  return {
    movies: result,
    checked: targetIndices.length,
    ratedCount,
  };
}

const cardActiveLimit = 4;
let cardInFlight = 0;
const cardQueue = [];
const cardResolvedMemory = new Map();

function drainCardQueue() {
  while (cardInFlight < cardActiveLimit && cardQueue.length > 0) {
    const job = cardQueue.shift();
    if (!job || job.cancelled) continue;
    cardInFlight++;
    resolveOnlineMovieMeta(job.params)
      .then((res) => {
        const val = Number(res?.vote_average || 0);
        cardResolvedMemory.set(job.key, val);
        job.resolve(val);
      })
      .catch(() => {
        cardResolvedMemory.set(job.key, 0);
        job.resolve(0);
      })
      .finally(() => {
        cardInFlight = Math.max(0, cardInFlight - 1);
        drainCardQueue();
      });
  }
}

/**
 * Synchronously peek cached online rating for a card without network calls.
 */
export function peekCardCachedRating({ title = '', year = '', imdbId = '' } = {}) {
  const key = `${imdbId || title}__${year}`;
  if (cardResolvedMemory.has(key)) return cardResolvedMemory.get(key);
  const cached = peekCachedOnlineMeta({ title, year, imdbId });
  if (cached) return Number(cached.rating || 0);
  return null;
}

/**
 * Enqueue a concurrency-capped lazy online rating lookup for unrated cards.
 */
export function enqueueCardRatingLookup({ title = '', year = '', imdbId = '' } = {}) {
  const cached = peekCardCachedRating({ title, year, imdbId });
  if (cached !== null) return { promise: Promise.resolve(cached), cancel: () => {} };

  const key = `${imdbId || title}__${year}`;
  const params = { title, year, imdbId };
  let jobRef = null;
  const promise = new Promise((resolve) => {
    jobRef = { key, params, resolve, cancelled: false };
    cardQueue.push(jobRef);
    drainCardQueue();
  });
  return {
    promise,
    cancel: () => {
      if (jobRef) jobRef.cancelled = true;
    },
  };
}

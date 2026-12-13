import { fetchOnlineMovieMeta } from './onlineRating.js';
import { fetchMovieExtrasByTitle, hasTmdbKey } from './tmdb.js';

/**
 * Resolve online rating, IMDb ID, and YouTube trailer for a movie
 * using Cinemeta IMDb + TVMaze with TMDB fallback.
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
    if (meta.imdbId && !resolvedImdbId) {
      resolvedImdbId = meta.imdbId;
    }
    if (meta.trailerKey) {
      trailerKey = meta.trailerKey;
    }
  }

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

  if (!(vote_average > 0) && !resolvedImdbId && !trailerKey) {
    return null;
  }

  return {
    vote_average,
    ratingSource: ratingSource || (vote_average > 0 ? 'IMDb' : ''),
    imdb_id: resolvedImdbId,
    trailerKey,
    vote_count,
  };
}

/**
 * Automatically enrich movies in a list that do not have a rating yet (`vote_average <= 0`).
 * Returns cloned list and counts of enriched ratings/trailers.
 */
export async function enrichMoviesWithRatings(
  movies = [],
  { onProgress, concurrency = 15 } = {}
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

    if (typeof onProgress === 'function') {
      onProgress(
        Math.min(i + chunk.length, targetIndices.length),
        targetIndices.length,
        ratedCount
      );
    }
  }

  return {
    movies: result,
    checked: targetIndices.length,
    ratedCount,
  };
}


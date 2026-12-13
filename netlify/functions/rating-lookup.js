import {
  buildTitleSearchVariants,
  fetchOnlineMovieMeta,
  isSeriesTitle,
  isStrictMetaMatch,
} from '../../src/services/onlineRating.js';
import { fetchMovieExtrasByTitle, hasTmdbKey } from '../../src/services/tmdb.js';

/**
 * Netlify Serverless Function: /api/rating-lookup
 * Looks up official IMDb/TMDB ratings cleanly from Netlify's edge/server
 * (bypassing browser CORS on IMDb suggest & local ISP blocks on TMDB).
 */
export async function handler(event) {
  if (event.httpMethod !== 'GET') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const params = event.queryStringParameters || {};
  const title = String(params.title || '').trim().slice(0, 200);
  const year = String(params.year || '').trim().slice(0, 10);
  const imdbId = /^tt\d+$/i.test(params.imdbId || '') ? params.imdbId : '';

  if (!title && !imdbId) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Missing title or imdbId' }) };
  }

  let resolvedImdbId = imdbId;
  let vote_average = 0;
  let ratingSource = '';
  let trailerKey = '';
  let vote_count = 0;

  try {
    const isSeries = isSeriesTitle(title);
    const variants = buildTitleSearchVariants(title);

    if (!resolvedImdbId && variants.length > 0) {
      const skipQids = new Set(['tvEpisode', 'videoGame', 'podcastEpisode', 'musicVideo']);
      const preferredQids = isSeries
        ? new Set(['tvSeries', 'tvMiniSeries'])
        : new Set(['movie', 'tvMovie', 'short']);

      for (const variant of variants) {
        const res = await fetch(
          `https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(variant)}.json`
        ).catch(() => null);
        if (!res || !res.ok) continue;
        const data = await res.json().catch(() => null);
        const matches = (data?.d || [])
          .filter(
            (item) =>
              /^tt\d+$/i.test(item?.id || '') &&
              !skipQids.has(item?.qid) &&
              isStrictMetaMatch(variant, year, item, isSeries)
          )
          .sort(
            (a, b) =>
              (preferredQids.has(a?.qid) ? 0 : 1) - (preferredQids.has(b?.qid) ? 0 : 1)
          );
        if (matches[0]?.id) {
          resolvedImdbId = matches[0].id;
          break;
        }
      }
    }

    if (resolvedImdbId || title) {
      const meta = await fetchOnlineMovieMeta({ title, year, imdbId: resolvedImdbId });
      if (meta) {
        if (Number(meta.rating) > 0) {
          vote_average = Number(Number(meta.rating).toFixed(1));
          ratingSource = meta.source || 'IMDb';
        }
        if (!resolvedImdbId && meta.imdbId) resolvedImdbId = meta.imdbId;
        if (meta.trailerKey) trailerKey = meta.trailerKey;
      }
    }

    if (!(vote_average > 0) && title && hasTmdbKey()) {
      const tm = await fetchMovieExtrasByTitle(title, year).catch(() => null);
      if (tm && Number(tm.voteAverage) > 0) {
        vote_average = Number(Number(tm.voteAverage).toFixed(1));
        ratingSource = 'TMDB';
        vote_count = Number(tm.voteCount || 0);
        if (!resolvedImdbId && tm.imdbId) resolvedImdbId = tm.imdbId;
      }
    }

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=86400',
      },
      body: JSON.stringify({
        vote_average,
        ratingSource,
        imdb_id: resolvedImdbId,
        trailerKey,
        vote_count,
      }),
    };
  } catch {
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vote_average: 0 }),
    };
  }
}


import { onValue, ref } from 'firebase/database';
import { findCatalogMovieById } from '../data/catalogMovies';
import { rtdb } from '../firebase';
import { readMoviesSnapshot, writeMoviesSnapshot } from './localMoviesCache';
import { fetchMovieDetail } from './tmdb';
import { fetchMovieByIdFromTurso, fetchMoviesFromTurso } from './tursoBackup';

let rtdbFailureUntil = 0;

export function isRtdbHealthyNow() {
  return Boolean(rtdb && Date.now() >= rtdbFailureUntil);
}

export function markRtdbDegraded() {
  rtdbFailureUntil = Date.now() + 60 * 1000;
}

export function clearRtdbDegraded() {
  rtdbFailureUntil = 0;
}

/**
 * Race Local IndexedDB Cache, Firebase RTDB, and Turso database in parallel:
 * - Instant initial render from local cache (~15ms) when `cacheKey` is supplied.
 * - Whichever remote DB (Firebase or Turso) loads FIRST replaces cache immediately.
 * - With `preferRealtime: true` (Admin), Firebase RTDB realtime `onValue` updates ALWAYS stay live
 *   even when Turso/cache won the initial speed race, and falls back to live Turso polling if RTDB fails.
 */
export function subscribeFastestMoviesFeed({
  includeDrafts = false,
  preferRealtime = false,
  cacheKey = '',
  onMovies,
  onSourceChange,
  onFirebaseMovies,
}) {
  let active = true;
  let winnerSource = null;
  let deliveredCount = 0;
  let deliveredNewestAt = 0;
  let tursoSnapshot = [];
  let unsubFirebase = null;
  let failoverPollTimer = null;

  const getMaxUpdated = (list) => {
    let max = 0;
    for (let i = 0; i < list.length; i++) {
      const ts = Number(list[i]?.updatedAt || list[i]?.createdAt || 0);
      if (ts > max) max = ts;
    }
    return max;
  };

  const startTursoFailoverPolling = () => {
    if (!preferRealtime || failoverPollTimer) return;
    failoverPollTimer = setInterval(() => {
      if (!active || winnerSource === 'firebase') return;
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchMoviesFromTurso({ includeDrafts, forceFresh: true })
        .then((freshList) => {
          if (!active || winnerSource === 'firebase' || freshList.length === 0) return;
          const newestAt = getMaxUpdated(freshList);
          if (freshList.length !== deliveredCount || newestAt > deliveredNewestAt) {
            deliveredCount = freshList.length;
            deliveredNewestAt = newestAt;
            tursoSnapshot = freshList;
            if (cacheKey) writeMoviesSnapshot(cacheKey, freshList);
            onMovies(freshList);
            onSourceChange?.('turso');
          }
        })
        .catch(() => {});
    }, 15000);
  };

  const applyMovies = (list, source, allowOverrideWinner = false) => {
    if (!active || !Array.isArray(list) || list.length === 0) return;
    const newestAt = getMaxUpdated(list);

    if (source !== 'cache' && cacheKey) {
      writeMoviesSnapshot(cacheKey, list);
    }

    if (!winnerSource || (winnerSource === 'cache' && source !== 'cache')) {
      winnerSource = source;
      deliveredCount = list.length;
      deliveredNewestAt = newestAt;
      onMovies(list);
      onSourceChange?.(source);
      if (source === 'firebase' && failoverPollTimer) {
        clearInterval(failoverPollTimer);
        failoverPollTimer = null;
      }
      return;
    }

    // If same source pushes a realtime update, always deliver it
    if (winnerSource === source) {
      deliveredCount = list.length;
      deliveredNewestAt = newestAt;
      onMovies(list);
      return;
    }

    // In preferRealtime mode (Admin), always promote Firebase once RTDB connects so live edits never drop.
    // Otherwise promote Firebase when count or any item's timestamp is fresher than the fast Turso edge cache.
    if (
      allowOverrideWinner &&
      (preferRealtime || list.length !== deliveredCount || newestAt > deliveredNewestAt)
    ) {
      winnerSource = source;
      deliveredCount = list.length;
      deliveredNewestAt = newestAt;
      if (failoverPollTimer) {
        clearInterval(failoverPollTimer);
        failoverPollTimer = null;
      }
      onMovies(list);
      onSourceChange?.(source);
    }
  };

  // Track 0: Instant local IndexedDB cache (~15ms) while remote streams connect
  if (cacheKey) {
    readMoviesSnapshot(cacheKey)
      .then((cachedList) => {
        if (!active || !cachedList?.length) return;
        applyMovies(cachedList, 'cache', false);
      })
      .catch(() => {});
  }

  // Track 1: Turso fast edge fetch (parallel from t = 0)
  fetchMoviesFromTurso({ includeDrafts })
    .then((tursoList) => {
      if (!active || tursoList.length === 0) return;
      tursoSnapshot = tursoList;
      applyMovies(tursoList, 'turso', false);
      if (!isRtdbHealthyNow() && preferRealtime) {
        startTursoFailoverPolling();
      }
    })
    .catch(() => {});

  // Track 2: Firebase RTDB realtime listener (parallel from t = 0)
  if (isRtdbHealthyNow()) {
    unsubFirebase = onValue(
      ref(rtdb, 'custom_movies'),
      (snap) => {
        if (!active) return;
        const data = snap.val() || {};
        const list = Object.entries(data)
          .map(([id, val]) => ({ id, ...val }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

        onFirebaseMovies?.(list);

        if (list.length > 0) {
          applyMovies(list, 'firebase', true);
        } else if (tursoSnapshot.length > 0 && (!winnerSource || winnerSource === 'cache')) {
          applyMovies(tursoSnapshot, 'turso', false);
          startTursoFailoverPolling();
        }
      },
      () => {
        markRtdbDegraded();
        if (active) {
          if (tursoSnapshot.length > 0 && (!winnerSource || winnerSource === 'cache')) {
            applyMovies(tursoSnapshot, 'turso', false);
          }
          startTursoFailoverPolling();
        }
      }
    );
  } else {
    startTursoFailoverPolling();
  }

  return () => {
    active = false;
    if (unsubFirebase) unsubFirebase();
    if (failoverPollTimer) clearInterval(failoverPollTimer);
  };
}

/**
 * Race Firebase RTDB, Turso edge, and local catalog in parallel for a single movie detail page.
 * Renders whichever responds fastest first, upgrades cleanly if a remote DB has newer edits,
 * and falls back to TMDB only if none of the catalog databases have this ID.
 */
export function subscribeFastestMovieById(
  movieId,
  { onMovie, onError, onFinished }
) {
  let active = true;
  let resolvedAny = false;
  let currentSource = null;
  let currentUpdatedAt = 0;

  let fbSettled = !isRtdbHealthyNow();
  let tursoSettled = false;
  let localSettled = false;
  let unsubFirebase = null;

  const deliverMovie = (candidate, source) => {
    if (!active || !candidate) return;
    const candUpdated = Number(candidate.updatedAt || candidate.createdAt || 0);

    if (!resolvedAny) {
      resolvedAny = true;
      currentSource = source;
      currentUpdatedAt = candUpdated;
      onMovie(candidate, source);
      onFinished?.();
      return;
    }

    // Prefer remote (firebase/turso) over static local when newer or equal,
    // or fresher realtime Firebase updates
    if (
      source === currentSource ||
      (currentSource === 'local' && (source === 'firebase' || source === 'turso')) ||
      candUpdated > currentUpdatedAt
    ) {
      currentSource = source;
      currentUpdatedAt = Math.max(currentUpdatedAt, candUpdated);
      onMovie(candidate, source);
    }
  };

  const checkAllMissedFallbackTmdb = async () => {
    if (!active || resolvedAny || !fbSettled || !tursoSettled || !localSettled) {
      return;
    }
    try {
      const tmdbMovie = await fetchMovieDetail(movieId);
      if (!active) return;
      if (tmdbMovie) {
        resolvedAny = true;
        onMovie(tmdbMovie, 'tmdb');
      }
    } catch (err) {
      if (active && !resolvedAny) {
        onError?.(err?.message || 'Could not load movie details.');
      }
    } finally {
      if (active) onFinished?.();
    }
  };

  // Race 1: Local lazy catalog
  findCatalogMovieById(movieId)
    .then((localMatch) => {
      localSettled = true;
      if (localMatch) {
        deliverMovie(localMatch, 'local');
      } else {
        checkAllMissedFallbackTmdb();
      }
    })
    .catch(() => {
      localSettled = true;
      checkAllMissedFallbackTmdb();
    });

  // Race 2: Turso edge proxy
  fetchMovieByIdFromTurso(movieId)
    .then((tursoMovie) => {
      tursoSettled = true;
      if (tursoMovie) {
        deliverMovie(tursoMovie, 'turso');
      } else {
        checkAllMissedFallbackTmdb();
      }
    })
    .catch(() => {
      tursoSettled = true;
      checkAllMissedFallbackTmdb();
    });

  // Race 3: Firebase RTDB (unless tripped by recent quota/limit failure)
  if (!fbSettled) {
    unsubFirebase = onValue(
      ref(rtdb, `custom_movies/${movieId}`),
      (snap) => {
        fbSettled = true;
        if (snap.exists()) {
          deliverMovie({ id: movieId, ...snap.val() }, 'firebase');
        } else {
          checkAllMissedFallbackTmdb();
        }
      },
      () => {
        markRtdbDegraded();
        fbSettled = true;
        checkAllMissedFallbackTmdb();
      }
    );
  }

  return () => {
    active = false;
    if (unsubFirebase) unsubFirebase();
  };
}


import { useEffect, useState } from 'react';

const STORAGE_PREFIX = 'filmyhub_user_interests_v1_';
const INTEREST_EVENT = 'filmyhub-interests-changed';

export const HERO_GENRE_OPTIONS = [
  'Action',
  'Drama',
  'Comedy',
  'Thriller',
  'Crime',
  'Romance',
  'Horror',
  'Sci-Fi',
  'Adventure',
  'Mystery',
  'Fantasy',
];

const ACTION_WEIGHTS = {
  click: { cat: 1, genre: 0.5 },
  view: { cat: 3, genre: 1.5 },
  watchlist: { cat: 5, genre: 2.5 },
  download: { cat: 6, genre: 3 },
};

function emptyInterests() {
  return {
    explicitCategories: [],
    explicitGenres: [],
    categoryScores: {},
    genreScores: {},
    recentIds: [],
    updatedAt: 0,
  };
}

function getStorageKey(uid) {
  const safeUid = String(uid || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return `${STORAGE_PREFIX}${safeUid || 'guest'}`;
}

function trimTopScoreMap(mapObj, maxEntries = 30) {
  const entries = Object.entries(mapObj || {})
    .filter(([k, v]) => k && Number(v) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, maxEntries);
  return Object.fromEntries(entries);
}

export function extractMovieGenres(movie) {
  if (!Array.isArray(movie?.genres)) return [];
  return movie.genres
    .map((g) => String(typeof g === 'string' ? g : g?.name || '').trim())
    .filter(Boolean);
}

export function readUserInterests(uid = 'guest') {
  if (typeof localStorage === 'undefined') return emptyInterests();
  try {
    const raw = localStorage.getItem(getStorageKey(uid));
    if (!raw) return emptyInterests();
    const parsed = JSON.parse(raw);
    return {
      explicitCategories: Array.isArray(parsed?.explicitCategories)
        ? parsed.explicitCategories.filter(Boolean).slice(0, 20)
        : [],
      explicitGenres: Array.isArray(parsed?.explicitGenres)
        ? parsed.explicitGenres.filter(Boolean).slice(0, 20)
        : [],
      categoryScores:
        parsed?.categoryScores && typeof parsed.categoryScores === 'object'
          ? parsed.categoryScores
          : {},
      genreScores:
        parsed?.genreScores && typeof parsed.genreScores === 'object'
          ? parsed.genreScores
          : {},
      recentIds: Array.isArray(parsed?.recentIds)
        ? parsed.recentIds.map(String).slice(0, 40)
        : [],
      updatedAt: Number(parsed?.updatedAt || 0),
    };
  } catch {
    return emptyInterests();
  }
}

function saveUserInterests(uid = 'guest', next) {
  const clean = {
    explicitCategories: Array.from(new Set(next.explicitCategories || [])).slice(0, 20),
    explicitGenres: Array.from(new Set(next.explicitGenres || [])).slice(0, 20),
    categoryScores: trimTopScoreMap(next.categoryScores, 30),
    genreScores: trimTopScoreMap(next.genreScores, 30),
    recentIds: (next.recentIds || []).map(String).slice(0, 40),
    updatedAt: Date.now(),
  };

  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(getStorageKey(uid), JSON.stringify(clean));
    } catch {
      // Ignore storage quota errors
    }
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(INTEREST_EVENT, { detail: { storageKey: getStorageKey(uid) } })
    );
  }
  return clean;
}

export function recordCategoryInterest(category, weight = 2, uid = 'guest') {
  const cleanCat = String(category || '').trim();
  if (
    !cleanCat ||
    cleanCat === 'All' ||
    cleanCat === 'Trending Now' ||
    cleanCat === 'Popular Movies'
  ) {
    return null;
  }
  const current = readUserInterests(uid);
  const nextCatScores = { ...current.categoryScores };
  nextCatScores[cleanCat] = Number((Number(nextCatScores[cleanCat] || 0) + weight).toFixed(2));
  return saveUserInterests(uid, { ...current, categoryScores: nextCatScores });
}

export function recordMovieInteraction(movie, actionType = 'view', uid = 'guest') {
  if (!movie?.id) return null;
  const weights = ACTION_WEIGHTS[actionType] || ACTION_WEIGHTS.view;
  const current = readUserInterests(uid);
  const nextCatScores = { ...current.categoryScores };
  const nextGenreScores = { ...current.genreScores };

  const cat = String(movie.category || '').trim();
  if (cat && cat !== 'All' && cat !== 'Trending Now' && cat !== 'Popular Movies') {
    nextCatScores[cat] = Number((Number(nextCatScores[cat] || 0) + weights.cat).toFixed(2));
  }

  for (const g of extractMovieGenres(movie)) {
    nextGenreScores[g] = Number((Number(nextGenreScores[g] || 0) + weights.genre).toFixed(2));
  }

  const movieId = String(movie.id);
  const recentIds = [movieId, ...current.recentIds.filter((x) => x !== movieId)].slice(0, 40);

  return saveUserInterests(uid, {
    ...current,
    categoryScores: nextCatScores,
    genreScores: nextGenreScores,
    recentIds,
  });
}

export function togglePreferredCategory(category, uid = 'guest') {
  const cleanCat = String(category || '').trim();
  if (!cleanCat) return null;
  const current = readUserInterests(uid);
  const exists = current.explicitCategories.some(
    (c) => c.toLowerCase() === cleanCat.toLowerCase()
  );
  const explicitCategories = exists
    ? current.explicitCategories.filter((c) => c.toLowerCase() !== cleanCat.toLowerCase())
    : [...current.explicitCategories, cleanCat];
  return saveUserInterests(uid, { ...current, explicitCategories });
}

export function togglePreferredGenre(genre, uid = 'guest') {
  const cleanGenre = String(genre || '').trim();
  if (!cleanGenre) return null;
  const current = readUserInterests(uid);
  const exists = current.explicitGenres.some(
    (g) => g.toLowerCase() === cleanGenre.toLowerCase()
  );
  const explicitGenres = exists
    ? current.explicitGenres.filter((g) => g.toLowerCase() !== cleanGenre.toLowerCase())
    : [...current.explicitGenres, cleanGenre];
  return saveUserInterests(uid, { ...current, explicitGenres });
}

export function resetUserInterests(uid = 'guest') {
  return saveUserInterests(uid, emptyInterests());
}

export function useUserInterests(uid = 'guest') {
  const storageKey = getStorageKey(uid);
  const [state, setState] = useState(() => ({
    key: storageKey,
    data: readUserInterests(uid),
  }));

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const syncFromStorage = () => {
      setState({ key: storageKey, data: readUserInterests(uid) });
    };
    const handleCustom = (ev) => {
      if (!ev?.detail?.storageKey || ev.detail.storageKey === storageKey) {
        syncFromStorage();
      }
    };
    const handleStorage = (ev) => {
      if (!ev.key || ev.key === storageKey) syncFromStorage();
    };
    window.addEventListener(INTEREST_EVENT, handleCustom);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(INTEREST_EVENT, handleCustom);
      window.removeEventListener('storage', handleStorage);
    };
  }, [storageKey, uid]);

  return state.key === storageKey ? state.data : readUserInterests(uid);
}

function getSeriesBaseKey(movie) {
  const baseTitle = String(movie?.title || '')
    .toLowerCase()
    .replace(/\s*\(\d{4}\).*$/, '')
    .replace(/\s+(?:s\d{1,2}|season[\s-]*\d+)\b.*$/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cat = String(movie?.category || '').toLowerCase();
  return `${cat}::${baseTitle || String(movie?.id || '')}`;
}

export function summarizeUserTopTaste(interests) {
  const explicitCats = interests?.explicitCategories || [];
  const explicitGenres = interests?.explicitGenres || [];
  const learnedCats = Object.entries(interests?.categoryScores || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([k]) => k);
  const learnedGenres = Object.entries(interests?.genreScores || {})
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map(([k]) => k);

  const topCategories = Array.from(new Set([...explicitCats, ...learnedCats])).slice(0, 3);
  const topGenres = Array.from(new Set([...explicitGenres, ...learnedGenres])).slice(0, 3);
  return {
    topCategories,
    topGenres,
    hasPreferences: topCategories.length > 0 || topGenres.length > 0,
  };
}

/**
 * Select multiple personalized Featured Hero slides strictly from items present in the database.
 * Prioritizes database items marked `featured: true` and interest-matched database titles
 * (by preferred categories & genres), while keeping variety across series/franchises.
 */
export function selectPersonalizedHeroSlides({
  catalogMovies = [],
  trendingMovies = [],
  interests = null,
  maxSlides = 8,
}) {
  if (!Array.isArray(catalogMovies) || catalogMovies.length === 0) return [];

  const profile = interests || emptyInterests();
  const explicitCats = new Set(profile.explicitCategories.map((c) => c.toLowerCase()));
  const explicitGenres = new Set(profile.explicitGenres.map((g) => g.toLowerCase()));

  const catScoresLower = new Map();
  let maxCatScore = 0;
  for (const [k, v] of Object.entries(profile.categoryScores || {})) {
    const num = Number(v || 0);
    if (num > 0) {
      catScoresLower.set(k.toLowerCase(), num);
      if (num > maxCatScore) maxCatScore = num;
    }
  }

  const genreScoresLower = new Map();
  let maxGenreScore = 0;
  for (const [k, v] of Object.entries(profile.genreScores || {})) {
    const num = Number(v || 0);
    if (num > 0) {
      genreScoresLower.set(k.toLowerCase(), num);
      if (num > maxGenreScore) maxGenreScore = num;
    }
  }

  const hasUserTaste =
    explicitCats.size > 0 ||
    explicitGenres.size > 0 ||
    catScoresLower.size > 0 ||
    genreScoresLower.size > 0;

  const trendingIdSet = new Set((trendingMovies || []).map((m) => String(m.id)));
  const recentSet = new Set((profile.recentIds || []).slice(0, 5).map(String));

  const scoredCandidates = [];

  for (const m of catalogMovies) {
    if (!m?.id || m.status === 'draft') continue;
    const isDbFeatured = Boolean(m.featured);
    const cat = String(m.category || '').trim();
    const catLower = cat.toLowerCase();
    const movieGenres = extractMovieGenres(m);

    const isExplicitCat = explicitCats.has(catLower);
    const learnedCatScore = catScoresLower.get(catLower) || 0;
    const catBoost =
      (isExplicitCat ? 140 : 0) +
      (maxCatScore > 0 ? (learnedCatScore / maxCatScore) * 75 : 0);

    let genreBoost = 0;
    let matchedGenre = '';
    for (const g of movieGenres) {
      const gLower = g.toLowerCase();
      const gExplicit = explicitGenres.has(gLower);
      const gLearned = genreScoresLower.get(gLower) || 0;
      const piece =
        (gExplicit ? 65 : 0) + (maxGenreScore > 0 ? (gLearned / maxGenreScore) * 35 : 0);
      if (piece > 0) {
        genreBoost += piece;
        if (!matchedGenre) matchedGenre = g;
      }
    }
    genreBoost = Math.min(genreBoost, 130);

    const isTasteMatch = catBoost > 0 || genreBoost > 0;
    const isTrending = trendingIdSet.has(String(m.id));
    const rating = Number(m.vote_average || 0);
    const year = Number(m.release_date?.slice(0, 4) || m.year || 0);

    // Quality & freshness tiebreakers
    const featuredBonus = isDbFeatured ? 120 : 0;
    const trendingBonus = isTrending ? 24 : 0;
    const ratingBonus = rating > 0 ? Math.min(10, rating) * 2.2 : 0;
    const yearBonus = year >= 2026 ? 12 : year >= 2024 ? 6 : 0;
    const mediaBonus =
      (m.backdrop_path || m.poster_path ? 8 : 0) +
      (Array.isArray(m.downloads) && m.downloads.length > 0 ? 5 : 0);
    // Slight nudge for items just opened so hero rotates fresh picks when returning home
    const recentPenalty = recentSet.has(String(m.id)) && !isDbFeatured ? -18 : 0;

    const totalScore =
      featuredBonus +
      catBoost +
      genreBoost +
      trendingBonus +
      ratingBonus +
      yearBonus +
      mediaBonus +
      recentPenalty;

    let reasonLabel = 'Featured Pick';
    if (isDbFeatured && catBoost > 0) {
      reasonLabel = `Featured • ${cat}`;
    } else if (isDbFeatured && matchedGenre) {
      reasonLabel = `Featured • ${matchedGenre}`;
    } else if (isDbFeatured) {
      reasonLabel = 'Featured Release';
    } else if (catBoost > 0 && matchedGenre) {
      reasonLabel = `For Your Taste • ${cat} • ${matchedGenre}`;
    } else if (catBoost > 0) {
      reasonLabel = `For Your Taste • ${cat}`;
    } else if (matchedGenre) {
      reasonLabel = `Based on Interest • ${matchedGenre}`;
    } else if (isTrending) {
      reasonLabel = `Trending • ${cat || 'Catalog'}`;
    } else if (cat) {
      reasonLabel = `Top ${cat}`;
    }

    scoredCandidates.push({
      movie: m,
      score: totalScore,
      isDbFeatured,
      isTasteMatch,
      isTrending,
      reasonLabel,
      seriesKey: getSeriesBaseKey(m),
      categoryKey: catLower || 'other',
    });
  }

  // Sort globally by highest score (featured items boosted + taste match boosted)
  scoredCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return Number(b.movie.createdAt || 0) - Number(a.movie.createdAt || 0);
  });

  // Select diverse slides:
  // - Never duplicate series seasons (e.g. Ozark S01 & Ozark S04)
  // - When visitor has NO taste profile yet, also ensure category variety in top slots
  // - Guarantee all DB `featured: true` items appear cleanly (ordered by user taste)
  const picked = [];
  const usedIds = new Set();
  const usedSeries = new Set();
  const perCategoryCount = new Map();

  const tryPick = (cand, enforceCategoryCap) => {
    const idStr = String(cand.movie.id);
    if (usedIds.has(idStr) || usedSeries.has(cand.seriesKey)) return false;
    if (enforceCategoryCap) {
      const catCount = perCategoryCount.get(cand.categoryKey) || 0;
      const maxPerCat = hasUserTaste ? 4 : 2;
      if (catCount >= maxPerCat) return false;
    }
    picked.push(cand);
    usedIds.add(idStr);
    usedSeries.add(cand.seriesKey);
    perCategoryCount.set(cand.categoryKey, (perCategoryCount.get(cand.categoryKey) || 0) + 1);
    return true;
  };

  // Pass 1: Honor category diversity cap so Hero spans multiple types/categories nicely
  for (const cand of scoredCandidates) {
    if (picked.length >= maxSlides) break;
    tryPick(cand, true);
  }

  // Pass 2: If fewer than maxSlides filled (e.g., user wants strictly one category or small DB), relax cap
  if (picked.length < maxSlides) {
    for (const cand of scoredCandidates) {
      if (picked.length >= maxSlides) break;
      tryPick(cand, false);
    }
  }

  return picked;
}

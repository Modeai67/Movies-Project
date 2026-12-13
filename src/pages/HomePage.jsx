import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { onValue, ref } from 'firebase/database';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Flame,
  LayoutGrid,
  Play,
  RefreshCw,
  Star,
} from 'lucide-react';
import MovieCard from '../components/MovieCard';
import { GridSkeleton, HeroSkeleton, RowSkeleton } from '../components/Skeletons';
import { mergeWithCatalog, useCatalogMovies } from '../data/catalogMovies';
import { mergeCategories } from '../data/categories';
import { rtdb } from '../firebase';
import {
  buildCatalogIndex,
  fetchLiveOnlineFeeds,
  matchOnlineItemsToCatalog,
} from '../services/liveCatalogFeeds';
import { hasTmdbKey } from '../services/tmdb';
import { fetchMoviesFromTurso } from '../services/tursoBackup';
import { usePreferredPoster } from '../services/wikiPoster';

const PAGE_SIZE = 20;

function sortMoviesList(list, sortBy) {
  return [...list].sort((a, b) => {
    if (sortBy === 'rating') return Number(b.vote_average || 0) - Number(a.vote_average || 0);
    if (sortBy === 'year') {
      const ya = Number(a.year || a.release_date?.slice(0, 4) || 0);
      const yb = Number(b.year || b.release_date?.slice(0, 4) || 0);
      return yb - ya;
    }
    return Number(b.createdAt || 0) - Number(a.createdAt || 0);
  });
}

function MovieRow({ title, movies, loading, onViewAll }) {
  const scrollRef = useRef(null);

  const scrollBy = (offset) => {
    scrollRef.current?.scrollBy({ left: offset, behavior: 'smooth' });
  };

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h2 className="font-['Outfit',sans-serif] text-base sm:text-xl font-bold text-white flex items-center gap-2">
            <span className="w-1 h-5 rounded-full bg-red-600 inline-block" />
            {title}
          </h2>
          {onViewAll && movies.length > 0 && (
            <button
              type="button"
              onClick={onViewAll}
              className="text-xs font-semibold text-red-400 hover:text-red-300 cursor-pointer"
            >
              View All ({movies.length}) →
            </button>
          )}
        </div>
        <div className="hidden sm:flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => scrollBy(-520)}
            aria-label={`Scroll ${title} left`}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
          >
            <ChevronLeft size={18} />
          </button>
          <button
            type="button"
            onClick={() => scrollBy(520)}
            aria-label={`Scroll ${title} right`}
            className="p-1.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition cursor-pointer"
          >
            <ChevronRight size={18} />
          </button>
        </div>
      </div>

      {loading ? (
        <RowSkeleton />
      ) : (
        <div
          ref={scrollRef}
          className="flex gap-3 sm:gap-4 overflow-x-auto no-scrollbar pb-2"
        >
          {movies.map((movie) => (
            <MovieCard key={movie.id} movie={movie} />
          ))}
        </div>
      )}
    </section>
  );
}

export default function HomePage() {
  const [selectedCategory, setSelectedCategory] = useState('All');
  const [sortBy, setSortBy] = useState('latest');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const catalogMovies = useCatalogMovies();
  const [remoteMovies, setRemoteMovies] = useState([]);
  const [customCategories, setCustomCategories] = useState([]);
  const [onlineFeeds, setOnlineFeeds] = useState({
    trendingRaw: [],
    popularRaw: [],
    topRatedRaw: [],
    upcomingRaw: [],
    fetchedAt: 0,
  });
  const [loading, setLoading] = useState(true);
  const [refreshingFeeds, setRefreshingFeeds] = useState(false);

  useEffect(() => {
    if (!rtdb) return undefined;
    const unsubCategories = onValue(
      ref(rtdb, 'settings/categories'),
      (snap) => {
        const val = snap.val();
        if (!val) {
          setCustomCategories([]);
        } else if (Array.isArray(val)) {
          setCustomCategories(val.filter(Boolean));
        } else {
          setCustomCategories(Object.values(val).filter(Boolean));
        }
      },
      () => {}
    );
    return () => unsubCategories();
  }, []);

  useEffect(() => {
    if (!rtdb) return undefined;
    let firebaseResponded = false;
    const fallbackTimer = setTimeout(async () => {
      if (!firebaseResponded) {
        const tursoList = await fetchMoviesFromTurso().catch(() => []);
        if (tursoList.length > 0) setRemoteMovies(tursoList);
      }
    }, 3500);

    const unsub = onValue(
      ref(rtdb, 'custom_movies'),
      async (snap) => {
        firebaseResponded = true;
        clearTimeout(fallbackTimer);
        const data = snap.val() || {};
        const list = Object.entries(data)
          .map(([id, val]) => ({ id, ...val }))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        if (list.length > 0) {
          setRemoteMovies(list);
        } else {
          const tursoList = await fetchMoviesFromTurso().catch(() => []);
          if (tursoList.length > 0) setRemoteMovies(tursoList);
        }
      },
      async () => {
        firebaseResponded = true;
        clearTimeout(fallbackTimer);
        const tursoList = await fetchMoviesFromTurso().catch(() => []);
        if (tursoList.length > 0) setRemoteMovies(tursoList);
      }
    );
    return () => {
      clearTimeout(fallbackTimer);
      unsub();
    };
  }, []);

  const customMovies = useMemo(
    () => mergeWithCatalog(remoteMovies, catalogMovies),
    [remoteMovies, catalogMovies]
  );

  const refreshOnlineFeeds = async (isManual = false) => {
    if (isManual) setRefreshingFeeds(true);
    try {
      const feeds = await fetchLiveOnlineFeeds();
      setOnlineFeeds(feeds);
    } finally {
      setLoading(false);
      if (isManual) setRefreshingFeeds(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    async function initLoad() {
      setLoading(true);
      const feeds = await fetchLiveOnlineFeeds();
      if (!cancelled) {
        setOnlineFeeds(feeds);
        setLoading(false);
      }
    }
    initLoad();
    const timer = setInterval(async () => {
      const feeds = await fetchLiveOnlineFeeds();
      if (!cancelled) setOnlineFeeds(feeds);
    }, 5 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  const categoryTabs = useMemo(
    () => [
      'All',
      'Trending Now',
      'Popular Movies',
      ...mergeCategories(customCategories),
    ],
    [customCategories]
  );

  const publishedCatalog = useMemo(
    () => customMovies.filter((m) => m.status !== 'draft'),
    [customMovies]
  );

  const catalogIndex = useMemo(
    () => buildCatalogIndex(publishedCatalog),
    [publishedCatalog]
  );

  const sortedCustom = useMemo(
    () => sortMoviesList(publishedCatalog, sortBy),
    [publishedCatalog, sortBy]
  );

  const trending = useMemo(() => {
    const matched = matchOnlineItemsToCatalog(onlineFeeds.trendingRaw, catalogIndex);
    if (matched.length > 0) return matched;
    return publishedCatalog.filter((m) => Number(m.year) >= 2026).slice(0, 20);
  }, [onlineFeeds.trendingRaw, catalogIndex, publishedCatalog]);

  const popular = useMemo(() => {
    const matched = matchOnlineItemsToCatalog(onlineFeeds.popularRaw, catalogIndex);
    if (matched.length > 0) return matched;
    return [...publishedCatalog]
      .filter((m) => Number(m.vote_average) > 0)
      .sort((a, b) => Number(b.vote_average) - Number(a.vote_average))
      .slice(0, 20);
  }, [onlineFeeds.popularRaw, catalogIndex, publishedCatalog]);

  const topRated = useMemo(() => {
    const matched = matchOnlineItemsToCatalog(onlineFeeds.topRatedRaw, catalogIndex);
    const seen = new Set(matched.map((m) => String(m.id)));
    const catalogHigh = [...publishedCatalog]
      .filter((m) => Number(m.vote_average) >= 7.2 && !seen.has(String(m.id)))
      .sort((a, b) => Number(b.vote_average) - Number(a.vote_average))
      .slice(0, 25);
    return [...matched, ...catalogHigh].slice(0, 25);
  }, [onlineFeeds.topRatedRaw, catalogIndex, publishedCatalog]);

  const upcoming = useMemo(() => {
    const matched = matchOnlineItemsToCatalog(onlineFeeds.upcomingRaw, catalogIndex);
    const seen = new Set(matched.map((m) => String(m.id)));
    const newest = [...publishedCatalog]
      .filter((m) => Number(m.year) >= 2026 && !seen.has(String(m.id)))
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .slice(0, 25);
    return [...matched, ...newest].slice(0, 25);
  }, [onlineFeeds.upcomingRaw, catalogIndex, publishedCatalog]);

  const categoryMovies = useMemo(() => {
    if (selectedCategory === 'All') return sortedCustom;
    if (selectedCategory === 'Trending Now') {
      return sortBy === 'latest' ? trending : sortMoviesList(trending, sortBy);
    }
    if (selectedCategory === 'Popular Movies') {
      return sortBy === 'latest' ? popular : sortMoviesList(popular, sortBy);
    }
    return sortedCustom.filter(
      (m) => (m.category || '').toLowerCase() === selectedCategory.toLowerCase()
    );
  }, [selectedCategory, sortedCustom, trending, popular, sortBy]);

  const heroMovie =
    sortedCustom.find((m) => m.featured) || trending[0] || sortedCustom[0];
  const { url: heroBackdrop, handleError: handleHeroBackdropError } = usePreferredPoster(
    heroMovie?.title || '',
    heroMovie?.release_date?.slice(0, 4) || (heroMovie?.year ? String(heroMovie.year) : ''),
    heroMovie?.backdrop_path || '',
    'w1280'
  );

  const visibleLatest = sortedCustom.slice(0, visibleCount);
  const visibleCategoryMovies = categoryMovies.slice(0, visibleCount);

  return (
    <div className="max-w-7xl mx-auto px-3 sm:px-6 py-4 sm:py-6 space-y-6 sm:space-y-9">
      {/* Sticky-feel Category & Sort Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
          {categoryTabs.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => {
                setSelectedCategory(cat);
                setVisibleCount(PAGE_SIZE);
              }}
              className={`whitespace-nowrap px-4 py-2 rounded-full text-xs sm:text-sm font-semibold transition cursor-pointer shrink-0 ${
                selectedCategory === cat
                  ? 'bg-red-600 text-white shadow-lg shadow-red-600/30'
                  : 'bg-[#121622] text-slate-300 border border-white/10 hover:border-white/25 hover:text-white'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>

        <div className="flex items-center justify-between sm:justify-end gap-2">
          <span className="text-xs text-slate-400 sm:hidden">
            {selectedCategory === 'All' ? `${sortedCustom.length} latest` : `${categoryMovies.length} titles`}
          </span>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            aria-label="Sort movies"
            className="rounded-xl bg-[#121622] border border-white/10 px-3 py-1.5 text-xs sm:text-sm text-slate-200 outline-none focus:border-red-500 cursor-pointer"
          >
            <option value="latest">Sort: Latest Added</option>
            <option value="year">Sort: Release Year</option>
            <option value="rating">Sort: Top Rated</option>
          </select>
        </div>
      </div>

      {!hasTmdbKey() && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 flex items-start gap-2.5 text-amber-200 text-xs sm:text-sm">
          <AlertTriangle size={17} className="shrink-0 mt-0.5 text-amber-400" />
          <div>
            Add <code className="px-1 py-0.5 rounded bg-black/40">VITE_TMDB_API_KEY</code> in{' '}
            <code className="px-1 py-0.5 rounded bg-black/40">.env</code> for live TMDB rows.
          </div>
        </div>
      )}

      {selectedCategory !== 'All' ? (
        <section className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="font-['Outfit',sans-serif] text-xl sm:text-2xl font-extrabold text-white flex items-center gap-2">
              <LayoutGrid size={19} className="text-red-500" />
              {selectedCategory}
              {(selectedCategory === 'Trending Now' ||
                selectedCategory === 'Popular Movies') && (
                <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[11px] font-semibold">
                  Live Matched
                </span>
              )}
            </h1>
            <div className="flex items-center gap-2">
              {(selectedCategory === 'Trending Now' ||
                selectedCategory === 'Popular Movies') && (
                <button
                  type="button"
                  disabled={refreshingFeeds}
                  onClick={() => refreshOnlineFeeds(true)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#121622] hover:bg-white/10 border border-white/15 text-xs text-slate-200 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw
                    size={12}
                    className={refreshingFeeds ? 'animate-spin' : ''}
                  />
                  Refresh
                </button>
              )}
              <span className="text-xs sm:text-sm text-slate-400">
                {categoryMovies.length} movies
              </span>
            </div>
          </div>

          {loading && categoryMovies.length === 0 ? (
            <GridSkeleton count={8} />
          ) : categoryMovies.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/15 bg-[#121622] p-10 text-center space-y-3">
              <p className="text-sm text-slate-300">
                No movies in <strong>{selectedCategory}</strong> yet.
              </p>
              <button
                type="button"
                onClick={() => setSelectedCategory('All')}
                className="px-4 py-2 rounded-lg bg-red-600 text-white text-xs font-semibold cursor-pointer"
              >
                Show All Movies
              </button>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 sm:gap-4">
                {visibleCategoryMovies.map((movie) => (
                  <MovieCard key={movie.id} movie={movie} fullWidth />
                ))}
              </div>
              {visibleCount < categoryMovies.length && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                    className="inline-flex items-center gap-2 px-6 py-2.5 rounded-full bg-[#121622] hover:bg-white/10 border border-white/15 text-sm font-semibold text-white cursor-pointer"
                  >
                    <ChevronDown size={16} />
                    Load More ({categoryMovies.length - visibleCount} remaining)
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      ) : (
        <>
          {loading && !heroMovie ? (
            <HeroSkeleton />
          ) : heroMovie ? (
            <section className="relative rounded-2xl overflow-hidden border border-white/10 min-h-[300px] sm:min-h-[440px] flex items-end bg-slate-950 shadow-2xl">
              {heroBackdrop && (
                <img
                  src={heroBackdrop}
                  alt={heroMovie.title}
                  onError={handleHeroBackdropError}
                  className="absolute inset-0 w-full h-full object-cover"
                />
              )}
              <div className="absolute inset-0 bg-gradient-to-t from-[#0b0d13] via-[#0b0d13]/75 to-black/20" />
              <div className="absolute inset-0 bg-gradient-to-r from-[#0b0d13]/90 via-[#0b0d13]/40 to-transparent" />
              <div className="relative z-10 p-5 sm:p-10 max-w-2xl space-y-3">
                <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-red-600/25 border border-red-500/40 text-red-300 text-[11px] sm:text-xs font-bold uppercase tracking-wider">
                  <Flame size={12} /> Featured Release
                </span>
                <h1 className="font-['Outfit',sans-serif] text-2xl sm:text-5xl font-extrabold text-white leading-tight">
                  {heroMovie.title}
                </h1>
                <div className="flex flex-wrap items-center gap-2.5 text-xs sm:text-sm text-slate-200">
                  {Number(heroMovie.vote_average) > 0 && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/50 border border-white/15 text-amber-400 font-bold">
                      <Star size={13} fill="currentColor" />
                      {Number(heroMovie.vote_average).toFixed(1)}
                    </span>
                  )}
                  <span>{heroMovie.release_date?.slice(0, 4) || heroMovie.year}</span>
                  {heroMovie.category && (
                    <span className="px-2 py-0.5 rounded bg-white/10 text-xs">{heroMovie.category}</span>
                  )}
                  {heroMovie.audio && (
                    <span className="px-2 py-0.5 rounded bg-cyan-500/15 text-cyan-300 text-xs">
                      {heroMovie.audio}
                    </span>
                  )}
                </div>
                <p className="text-slate-300 text-xs sm:text-base line-clamp-2 sm:line-clamp-3">
                  {heroMovie.overview}
                </p>
                <div className="pt-1 flex flex-wrap gap-3">
                  <Link
                    to={`/movie/${heroMovie.id}`}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs sm:text-sm transition shadow-lg shadow-red-600/30"
                  >
                    <Play size={15} fill="currentColor" />
                    Watch &amp; Download
                  </Link>
                </div>
              </div>
            </section>
          ) : null}

          {sortedCustom.length > 0 && (
            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-['Outfit',sans-serif] text-base sm:text-xl font-bold text-white flex items-center gap-2">
                  <span className="w-1 h-5 rounded-full bg-red-600 inline-block" />
                  Latest Added
                  <span className="text-xs font-normal text-slate-400">
                    ({sortedCustom.length})
                  </span>
                </h2>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3 sm:gap-4">
                {visibleLatest.map((movie) => (
                  <MovieCard key={movie.id} movie={movie} fullWidth />
                ))}
              </div>
              {visibleCount < sortedCustom.length && (
                <div className="flex justify-center pt-2">
                  <button
                    type="button"
                    onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                    className="inline-flex items-center gap-2 px-6 py-2.5 rounded-full bg-[#121622] hover:bg-white/10 border border-white/15 text-sm font-semibold text-white cursor-pointer"
                  >
                    <ChevronDown size={16} />
                    Load More ({sortedCustom.length - visibleCount} more movies)
                  </button>
                </div>
              )}
            </section>
          )}

          <MovieRow
            title="Trending Now"
            movies={trending}
            loading={loading && trending.length === 0}
            onViewAll={() => {
              setSelectedCategory('Trending Now');
              setVisibleCount(PAGE_SIZE);
            }}
          />
          <MovieRow
            title="Popular Movies"
            movies={popular}
            loading={loading && popular.length === 0}
            onViewAll={() => {
              setSelectedCategory('Popular Movies');
              setVisibleCount(PAGE_SIZE);
            }}
          />
          <MovieRow title="Top Rated" movies={topRated} loading={loading && topRated.length === 0} />
          <MovieRow title="Latest Releases" movies={upcoming} loading={loading && upcoming.length === 0} />
        </>
      )}
    </div>
  );
}

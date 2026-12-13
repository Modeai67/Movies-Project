import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { onValue, ref } from 'firebase/database';
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  LayoutGrid,
  RefreshCw,
  Smartphone,
} from 'lucide-react';
import FeaturedHeroCarousel from '../components/FeaturedHeroCarousel';
import MovieCard from '../components/MovieCard';
import { GridSkeleton, HeroSkeleton, RowSkeleton } from '../components/Skeletons';
import { useAuth } from '../context/AuthContext';
import { mergeWithCatalog, useCatalogMovies } from '../data/catalogMovies';
import { mergeCategories } from '../data/categories';
import { rtdb } from '../firebase';
import { trackApkDownload } from '../services/analyticsTracker';
import { useLatestAppApk } from '../services/appApkService';
import {
  buildCatalogIndex,
  fetchLiveOnlineFeeds,
  matchOnlineItemsToCatalog,
} from '../services/liveCatalogFeeds';
import { subscribeFastestMoviesFeed } from '../services/movieDataSource';
import { hasTmdbKey } from '../services/tmdb';
import {
  recordCategoryInterest,
  recordMovieInteraction,
  resetUserInterests,
  selectPersonalizedHeroSlides,
  summarizeUserTopTaste,
  togglePreferredCategory,
  togglePreferredGenre,
  useUserInterests,
} from '../services/userPreferences';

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
  const { user } = useAuth();
  const userUid = user?.uid || 'guest';
  const latestApk = useLatestAppApk();
  const hasLiveApk = Boolean(latestApk && latestApk.enabled !== false && latestApk.apkUrl);
  const interests = useUserInterests(userUid);
  const tasteSummary = useMemo(() => summarizeUserTopTaste(interests), [interests]);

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
    return subscribeFastestMoviesFeed({
      includeDrafts: false,
      onMovies: (list) => setRemoteMovies(list),
    });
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

  const dbCategories = useMemo(
    () => mergeCategories(customCategories),
    [customCategories]
  );

  const categoryTabs = useMemo(
    () => [
      'All',
      'Trending Now',
      'Popular Movies',
      ...dbCategories,
    ],
    [dbCategories]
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

  const heroSlides = useMemo(
    () =>
      selectPersonalizedHeroSlides({
        catalogMovies: publishedCatalog,
        trendingMovies: trending,
        interests,
        maxSlides: 8,
      }),
    [publishedCatalog, trending, interests]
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
                recordCategoryInterest(cat, 2, userUid);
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
          {loading && heroSlides.length === 0 ? (
            <HeroSkeleton />
          ) : heroSlides.length > 0 ? (
            <FeaturedHeroCarousel
              slides={heroSlides}
              availableCategories={dbCategories}
              interests={interests}
              tasteSummary={tasteSummary}
              onToggleCategory={(c) => togglePreferredCategory(c, userUid)}
              onToggleGenre={(g) => togglePreferredGenre(g, userUid)}
              onResetInterests={() => resetUserInterests(userUid)}
              onSelectMovieClick={(m) => recordMovieInteraction(m, 'click', userUid)}
            />
          ) : null}

          {hasLiveApk && (
            <div className="rounded-2xl bg-gradient-to-r from-emerald-950/70 via-[#121826] to-[#131722] border border-emerald-500/30 p-4 sm:p-5 flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-center gap-3 min-w-0">
                <span className="w-11 h-11 rounded-xl bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 grid place-items-center shrink-0">
                  <Smartphone size={22} />
                </span>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-['Outfit',sans-serif] text-sm sm:text-base font-extrabold text-white">
                      {latestApk.appName}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold">
                      Latest v{latestApk.versionName}
                    </span>
                  </div>
                  <p className="text-xs text-slate-300 truncate">
                    Official Android APK
                    {latestApk.fileSize ? ` • ${latestApk.fileSize}` : ''}
                    {latestApk.minAndroid ? ` • ${latestApk.minAndroid}` : ''}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={latestApk.apkUrl}
                  download
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => trackApkDownload(latestApk.versionName)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold shadow-lg shadow-emerald-600/25 transition"
                >
                  <Download size={15} /> Download Latest APK
                </a>
                <Link
                  to="/app"
                  className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs sm:text-sm font-semibold text-slate-200 transition"
                >
                  Details
                </Link>
              </div>
            </div>
          )}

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

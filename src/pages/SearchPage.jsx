import { useEffect, useMemo, useState } from 'react';
import { onValue, ref } from 'firebase/database';
import { Search as SearchIcon, X } from 'lucide-react';
import MovieCard from '../components/MovieCard';
import { GridSkeleton } from '../components/Skeletons';
import { mergeWithCatalog, useCatalogMovies } from '../data/catalogMovies';
import { rtdb } from '../firebase';
import { searchMovies } from '../services/tmdb';
import { fetchMoviesFromTurso } from '../services/tursoBackup';

export default function SearchPage() {
  const [queryText, setQueryText] = useState('');
  const [debounced, setDebounced] = useState('');
  const catalogMovies = useCatalogMovies();
  const [remoteMovies, setRemoteMovies] = useState([]);
  const [tmdbResults, setTmdbResults] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [visibleCount, setVisibleCount] = useState(40);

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
        const list = Object.entries(data).map(([id, val]) => ({ id, ...val }));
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

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(queryText.trim());
    }, 400);
    return () => clearTimeout(timer);
  }, [queryText]);

  useEffect(() => {
    if (!debounced) {
      return undefined;
    }

    let cancelled = false;
    async function runSearch() {
      setLoading(true);
      setError('');
      try {
        const data = await searchMovies(debounced);
        if (!cancelled) setTmdbResults(data.results || []);
      } catch (err) {
        if (!cancelled) setError(err.message || 'Search failed.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    runSearch();
    return () => {
      cancelled = true;
    };
  }, [debounced]);

  const results = useMemo(() => {
    if (!debounced) return [];
    const q = debounced.toLowerCase();
    const customMatches = customMovies.filter(
      (m) =>
        m.status !== 'draft' &&
        (m.title?.toLowerCase().includes(q) ||
          m.fullTitle?.toLowerCase().includes(q) ||
          m.category?.toLowerCase().includes(q) ||
          m.audio?.toLowerCase().includes(q) ||
          (m.genres || []).some((g) => (g.name || g).toLowerCase().includes(q)) ||
          (m.castNames || []).some((c) => c.toLowerCase().includes(q)) ||
          String(m.year || '').includes(q))
    );
    const seen = new Set(customMatches.map((m) => m.title?.toLowerCase()));
    const filteredTmdb = tmdbResults.filter((m) => !seen.has(m.title?.toLowerCase()));
    return [...customMatches, ...filteredTmdb];
  }, [debounced, customMovies, tmdbResults]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="max-w-2xl mx-auto space-y-2 text-center">
        <h1 className="font-['Outfit',sans-serif] text-2xl sm:text-3xl font-extrabold text-white">
          Search Movies
        </h1>
        <p className="text-sm text-slate-400">
          Real-time database &amp; TMDB search
        </p>
        <div className="relative pt-2">
          <SearchIcon
            size={18}
            className="absolute left-4 top-1/2 -translate-y-1/2 mt-1 text-slate-400"
          />
          <input
            type="text"
            value={queryText}
            onChange={(e) => {
              setQueryText(e.target.value);
              setVisibleCount(40);
            }}
            placeholder="Type a movie title, category, or year..."
            className="w-full rounded-full bg-[#131722] border border-white/15 focus:border-red-500 outline-none py-3 pl-11 pr-10 text-sm text-white"
          />
          {queryText && (
            <button
              type="button"
              onClick={() => {
                setQueryText('');
                setVisibleCount(40);
              }}
              aria-label="Clear search"
              className="absolute right-3 top-1/2 -translate-y-1/2 mt-1 p-1 rounded-full bg-white/10 text-slate-300 cursor-pointer"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
          {error}
        </div>
      )}

      {loading ? (
        <GridSkeleton />
      ) : debounced && results.length === 0 && !error ? (
        <div className="text-center py-16 text-slate-400">
          No movies found for &ldquo;{debounced}&rdquo;.
        </div>
      ) : (
        <div className="space-y-6">
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
            {results.slice(0, visibleCount).map((movie) => (
              <MovieCard key={movie.id} movie={movie} fullWidth />
            ))}
          </div>
          {visibleCount < results.length && (
            <div className="flex justify-center">
              <button
                type="button"
                onClick={() => setVisibleCount((c) => c + 40)}
                className="px-6 py-2.5 rounded-full bg-[#131722] hover:bg-white/10 border border-white/15 text-sm font-semibold text-white cursor-pointer"
              >
                Load More ({results.length - visibleCount} remaining)
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

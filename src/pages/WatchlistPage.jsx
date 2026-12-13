import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { onValue, ref, remove } from 'firebase/database';
import { Bookmark, Trash2 } from 'lucide-react';
import MovieCard from '../components/MovieCard';
import { GridSkeleton } from '../components/Skeletons';
import { useAuth } from '../context/AuthContext';
import { rtdb } from '../firebase';

const GUEST_WATCHLIST_KEY = 'filmyhub_guest_watchlist';

function readGuestWatchlist() {
  try {
    const raw = localStorage.getItem(GUEST_WATCHLIST_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export default function WatchlistPage() {
  const { user } = useAuth();
  const [movies, setMovies] = useState(() => (user && rtdb ? [] : readGuestWatchlist()));
  const [loading, setLoading] = useState(Boolean(user && rtdb));
  const [error, setError] = useState('');

  useEffect(() => {
    if (!user || !rtdb) return undefined;
    const watchRef = ref(rtdb, `watchlist/${user.uid}`);

    const unsub = onValue(
      watchRef,
      (snap) => {
        const data = snap.val() || {};
        const list = Object.entries(data)
          .map(([key, val]) => ({ key, ...val }))
          .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
        setMovies(list);
        setLoading(false);
      },
      (err) => {
        setError(err.message || 'Could not load watchlist.');
        setLoading(false);
      }
    );

    return () => unsub();
  }, [user]);

  const handleRemove = async (movie) => {
    if (user) {
      await remove(ref(rtdb, `watchlist/${user.uid}/${movie.key}`));
      return;
    }
    const updated = movies.filter((m) => String(m.id) !== String(movie.id));
    setMovies(updated);
    try {
      localStorage.setItem(GUEST_WATCHLIST_KEY, JSON.stringify(updated));
    } catch {
      // ignore storage errors
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="font-['Outfit',sans-serif] text-2xl sm:text-3xl font-extrabold text-white flex items-center gap-2.5">
          <Bookmark className="text-red-500" /> My Watchlist
        </h1>
        <span className="text-sm text-slate-400">{movies.length} saved</span>
      </div>

      {error && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200">
          {error}
        </div>
      )}

      {loading ? (
        <GridSkeleton count={5} />
      ) : movies.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-white/15 bg-[#131722] p-12 text-center space-y-3">
          <p className="text-slate-300">Your watchlist is empty.</p>
          <Link
            to="/"
            className="inline-block px-5 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white text-sm font-semibold"
          >
            Browse Movies
          </Link>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
          {movies.map((movie) => (
            <div key={movie.key || movie.id} className="relative group">
              <MovieCard movie={movie} fullWidth />
              <button
                type="button"
                onClick={() => handleRemove(movie)}
                aria-label={`Remove ${movie.title} from watchlist`}
                className="absolute top-2 left-2 p-1.5 rounded-lg bg-black/75 hover:bg-red-600 text-white border border-white/15 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition cursor-pointer"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

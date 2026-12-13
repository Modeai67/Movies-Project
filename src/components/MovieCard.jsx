import { Link } from 'react-router-dom';
import { Film, Play, Star } from 'lucide-react';
import { usePreferredPoster } from '../services/wikiPoster';

export default function MovieCard({ movie, fullWidth = false }) {
  const year = movie.release_date ? movie.release_date.slice(0, 4) : movie.year || 'TBA';
  const {
    url: posterUrl,
    isChecking,
    handleError: handlePosterError,
  } = usePreferredPoster(
    movie.title,
    year === 'TBA' ? '' : String(year),
    movie.poster_path || '',
    'w342'
  );

  const topQuality =
    Array.isArray(movie.downloads) && movie.downloads.length > 0
      ? movie.downloads[movie.downloads.length - 1]?.quality
      : null;

  return (
    <Link
      to={`/movie/${movie.id}`}
      className={`group block rounded-2xl overflow-hidden bg-[#121622] border border-white/10 hover:border-red-500/70 transition-all duration-300 hover:-translate-y-1.5 hover:shadow-2xl hover:shadow-red-950/30 ${
        fullWidth ? 'w-full' : 'w-36 sm:w-44 md:w-48 shrink-0'
      }`}
    >
      <div className="relative aspect-[2/3] bg-slate-900 overflow-hidden">
        {posterUrl ? (
          <img
            src={posterUrl}
            alt={movie.title}
            loading="lazy"
            onError={handlePosterError}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
          />
        ) : isChecking ? (
          <div className="w-full h-full animate-pulse bg-gradient-to-br from-slate-800 via-slate-900 to-slate-950" />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center p-3 text-center bg-gradient-to-br from-slate-800 to-slate-950 text-slate-400">
            <Film size={28} className="mb-2 opacity-60" />
            <span className="text-xs font-medium line-clamp-2">{movie.title}</span>
          </div>
        )}

        <div className="absolute inset-0 bg-gradient-to-t from-[#0b0d13] via-black/15 to-transparent opacity-90" />

        {/* Hover Play Overlay (Desktop) */}
        <div className="hidden sm:flex absolute inset-0 items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity duration-300">
          <span className="w-11 h-11 rounded-full bg-red-600/90 text-white grid place-items-center shadow-lg shadow-red-600/40 scale-90 group-hover:scale-100 transition-transform">
            <Play size={18} fill="currentColor" className="ml-0.5" />
          </span>
        </div>

        {/* Top Badges */}
        <div className="absolute top-2 inset-x-2 flex items-center justify-between gap-1">
          {topQuality ? (
            <span className="px-2 py-0.5 rounded-md bg-red-600/90 backdrop-blur-sm text-white text-[10px] font-bold uppercase tracking-wide shadow">
              {topQuality}
            </span>
          ) : (
            <span />
          )}

          {typeof movie.vote_average === 'number' && movie.vote_average > 0 && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-black/75 backdrop-blur-sm border border-white/15 text-amber-400 text-[11px] font-bold">
              <Star size={10} fill="currentColor" />
              {movie.vote_average.toFixed(1)}
            </span>
          )}
        </div>

        {movie.audio && (
          <span className="absolute bottom-2 left-2 right-2 truncate px-2 py-0.5 rounded-md bg-black/70 backdrop-blur-sm border border-white/10 text-[10px] font-medium text-cyan-300 w-fit max-w-[calc(100%-16px)]">
            {movie.audio}
          </span>
        )}
      </div>

      <div className="p-2.5 sm:p-3 space-y-1">
        <h3 className="text-xs sm:text-sm font-bold text-white line-clamp-1 group-hover:text-red-400 transition-colors">
          {movie.title}
        </h3>
        <div className="flex items-center justify-between text-[11px] text-slate-400">
          <span>{year}</span>
          {movie.category && <span className="truncate max-w-[90px]">{movie.category}</span>}
        </div>
      </div>
    </Link>
  );
}

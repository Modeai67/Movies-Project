import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ChevronLeft,
  ChevronRight,
  Film,
  Flame,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { extractMovieGenres, HERO_GENRE_OPTIONS } from '../services/userPreferences';
import { usePreferredPoster } from '../services/wikiPoster';

function HeroMiniThumb({ movie, isActive, onClick }) {
  const yearStr = movie.release_date?.slice(0, 4) || (movie.year ? String(movie.year) : '');
  const { url: thumbUrl, handleError } = usePreferredPoster(
    movie.title,
    yearStr,
    movie.poster_path || '',
    'w185'
  );

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`Show hero slide: ${movie.title}`}
      className={`group flex items-center gap-2 rounded-xl p-1.5 pr-2.5 border text-left transition shrink-0 cursor-pointer max-w-[180px] sm:max-w-[205px] ${
        isActive
          ? 'bg-red-600/25 border-red-500 text-white shadow-lg shadow-red-950/40'
          : 'bg-black/55 hover:bg-black/75 border-white/10 hover:border-white/25 text-slate-300'
      }`}
    >
      <div className="w-8 h-11 rounded-lg overflow-hidden bg-slate-900 shrink-0">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt={movie.title}
            onError={handleError}
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="w-full h-full grid place-items-center text-slate-500">
            <Film size={13} />
          </div>
        )}
      </div>
      <div className="min-w-0">
        <div className="text-[11px] font-bold truncate leading-tight">
          {movie.title}
        </div>
        <div className="text-[10px] text-slate-400 truncate mt-0.5">
          {movie.category || 'Catalog'}
          {Number(movie.vote_average) > 0 ? ` • ★ ${Number(movie.vote_average).toFixed(1)}` : ''}
        </div>
      </div>
    </button>
  );
}

export default function FeaturedHeroCarousel({
  slides = [],
  availableCategories = [],
  interests = null,
  tasteSummary = { topCategories: [], topGenres: [], hasPreferences: false },
  onToggleCategory,
  onToggleGenre,
  onResetInterests,
  onSelectMovieClick,
}) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [isPaused, setIsPaused] = useState(false);
  const [showTastePicker, setShowTastePicker] = useState(false);
  const touchStartXRef = useRef(0);

  const totalSlides = slides.length;
  const safeIndex = totalSlides > 0 ? activeIndex % totalSlides : 0;
  const activeSlide = totalSlides > 0 ? slides[safeIndex] : null;
  const heroMovie = activeSlide?.movie || null;

  const yearStr =
    heroMovie?.release_date?.slice(0, 4) ||
    (heroMovie?.year ? String(heroMovie.year) : '');

  const { url: heroBackdrop, handleError: handleHeroBackdropError } = usePreferredPoster(
    heroMovie?.title || '',
    yearStr,
    heroMovie?.backdrop_path || heroMovie?.poster_path || '',
    'w1280'
  );

  useEffect(() => {
    if (totalSlides <= 1 || isPaused || showTastePicker) return undefined;
    const timer = setInterval(() => {
      setActiveIndex((prev) => (prev + 1) % totalSlides);
    }, 6500);
    return () => clearInterval(timer);
  }, [totalSlides, isPaused, showTastePicker]);

  if (!heroMovie) return null;

  const goPrev = () => {
    if (totalSlides <= 1) return;
    setActiveIndex((prev) => (prev - 1 + totalSlides) % totalSlides);
  };

  const goNext = () => {
    if (totalSlides <= 1) return;
    setActiveIndex((prev) => (prev + 1) % totalSlides);
  };

  const handleTouchStart = (e) => {
    touchStartXRef.current = e.touches?.[0]?.clientX || 0;
  };

  const handleTouchEnd = (e) => {
    const startX = touchStartXRef.current;
    const endX = e.changedTouches?.[0]?.clientX || 0;
    const diff = endX - startX;
    if (Math.abs(diff) > 45) {
      if (diff < 0) goNext();
      else goPrev();
    }
  };

  const genresList = extractMovieGenres(heroMovie).slice(0, 3);
  const explicitCats = new Set(
    (interests?.explicitCategories || []).map((c) => c.toLowerCase())
  );
  const explicitGenres = new Set(
    (interests?.explicitGenres || []).map((g) => g.toLowerCase())
  );

  return (
    <section
      onMouseEnter={() => setIsPaused(true)}
      onMouseLeave={() => setIsPaused(false)}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      className="relative rounded-2xl overflow-hidden border border-white/10 min-h-[340px] sm:min-h-[460px] flex flex-col justify-between bg-slate-950 shadow-2xl"
    >
      {/* Active Slide Backdrop */}
      {heroBackdrop && (
        <img
          key={heroMovie.id}
          src={heroBackdrop}
          alt={heroMovie.title}
          onError={handleHeroBackdropError}
          className="absolute inset-0 w-full h-full object-cover transition-opacity duration-500"
        />
      )}
      <div className="absolute inset-0 bg-gradient-to-t from-[#0b0d13] via-[#0b0d13]/75 to-black/35" />
      <div className="absolute inset-0 bg-gradient-to-r from-[#0b0d13]/95 via-[#0b0d13]/55 to-transparent" />

      {/* Top Controls Bar: Slide Reason + Personalize Interests + Slide Counter */}
      <div className="relative z-20 flex flex-wrap items-center justify-between gap-2 p-4 sm:px-8 sm:pt-6">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] sm:text-xs font-bold uppercase tracking-wider border backdrop-blur-md ${
              activeSlide.isTasteMatch
                ? 'bg-amber-500/20 border-amber-400/50 text-amber-200'
                : 'bg-red-600/25 border-red-500/40 text-red-200'
            }`}
          >
            {activeSlide.isTasteMatch ? <Sparkles size={12} /> : <Flame size={12} />}
            {activeSlide.reasonLabel || 'Featured Release'}
          </span>

          {tasteSummary.hasPreferences && (
            <span className="hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-black/55 border border-white/10 text-[11px] text-slate-300 backdrop-blur-md">
              Matched to: {[...tasteSummary.topCategories, ...tasteSummary.topGenres].slice(0, 3).join(', ')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowTastePicker((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border backdrop-blur-md transition cursor-pointer ${
              showTastePicker || tasteSummary.hasPreferences
                ? 'bg-red-600/25 hover:bg-red-600/35 border-red-500/50 text-white'
                : 'bg-black/55 hover:bg-black/75 border-white/15 text-slate-200'
            }`}
          >
            <SlidersHorizontal size={13} />
            <span>Your Interests</span>
          </button>

          {totalSlides > 1 && (
            <div className="flex items-center gap-1 bg-black/55 border border-white/15 rounded-full px-1.5 py-1 backdrop-blur-md">
              <button
                type="button"
                onClick={goPrev}
                aria-label="Previous featured item"
                className="p-1 rounded-full hover:bg-white/15 text-white transition cursor-pointer"
              >
                <ChevronLeft size={15} />
              </button>
              <span className="text-[11px] font-bold text-slate-200 px-1.5 tabular-nums">
                {safeIndex + 1} / {totalSlides}
              </span>
              <button
                type="button"
                onClick={goNext}
                aria-label="Next featured item"
                className="p-1 rounded-full hover:bg-white/15 text-white transition cursor-pointer"
              >
                <ChevronRight size={15} />
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Expandable User Interest Picker Overlay */}
      {showTastePicker && (
        <div className="relative z-30 mx-4 sm:mx-8 rounded-2xl bg-[#0f131d]/95 border border-white/15 p-4 backdrop-blur-xl shadow-2xl space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-xs sm:text-sm font-bold text-white flex items-center gap-1.5">
                <Sparkles size={14} className="text-amber-400" />
                Customize Your Featured Hero Taste
              </h2>
              <p className="text-[11px] text-slate-400">
                Select categories or types you love — Featured Hero updates from your database automatically.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {tasteSummary.hasPreferences && (
                <button
                  type="button"
                  onClick={() => {
                    onResetInterests?.();
                    setActiveIndex(0);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/15 text-[11px] font-semibold text-slate-200 cursor-pointer"
                >
                  <RotateCcw size={11} /> Reset
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowTastePicker(false)}
                aria-label="Close interests picker"
                className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-slate-300 cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-[11px] font-semibold text-slate-400">Favorite Categories</div>
            <div className="flex flex-wrap gap-1.5">
              {availableCategories.map((cat) => {
                const selected = explicitCats.has(cat.toLowerCase());
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => {
                      onToggleCategory?.(cat);
                      setActiveIndex(0);
                    }}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                      selected
                        ? 'bg-red-600 border-red-500 text-white'
                        : 'bg-[#171c2b] border-white/10 text-slate-300 hover:border-white/25'
                    }`}
                  >
                    {cat}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-2">
            <div className="text-[11px] font-semibold text-slate-400">Favorite Genres / Type</div>
            <div className="flex flex-wrap gap-1.5">
              {HERO_GENRE_OPTIONS.map((genre) => {
                const selected = explicitGenres.has(genre.toLowerCase());
                return (
                  <button
                    key={genre}
                    type="button"
                    onClick={() => {
                      onToggleGenre?.(genre);
                      setActiveIndex(0);
                    }}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition cursor-pointer ${
                      selected
                        ? 'bg-amber-500 border-amber-400 text-slate-950 font-bold'
                        : 'bg-[#171c2b] border-white/10 text-slate-300 hover:border-white/25'
                    }`}
                  >
                    {genre}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Main Slide Info + Multi-Slide Strip */}
      <div className="relative z-10 p-5 sm:p-8 space-y-5 mt-auto">
        <div className="max-w-2xl space-y-2.5">
          <h1 className="font-['Outfit',sans-serif] text-2xl sm:text-5xl font-extrabold text-white leading-tight">
            {heroMovie.title}
          </h1>

          <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm text-slate-200">
            {Number(heroMovie.vote_average) > 0 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-black/55 border border-white/15 text-amber-400 font-bold">
                <Star size={13} fill="currentColor" />
                {Number(heroMovie.vote_average).toFixed(1)}
              </span>
            )}
            {yearStr && <span>{yearStr}</span>}
            {heroMovie.category && (
              <span className="px-2 py-0.5 rounded bg-white/15 text-xs font-semibold">
                {heroMovie.category}
              </span>
            )}
            {genresList.map((g) => (
              <span
                key={g}
                className="px-2 py-0.5 rounded bg-white/10 text-[11px] text-slate-200"
              >
                {g}
              </span>
            ))}
            {heroMovie.audio && (
              <span className="px-2 py-0.5 rounded bg-cyan-500/20 border border-cyan-500/30 text-cyan-300 text-xs">
                {heroMovie.audio}
              </span>
            )}
          </div>

          {heroMovie.overview && (
            <p className="text-slate-300 text-xs sm:text-base line-clamp-2 sm:line-clamp-3">
              {heroMovie.overview}
            </p>
          )}

          <div className="pt-1 flex flex-wrap items-center gap-3">
            <Link
              to={`/movie/${heroMovie.id}`}
              onClick={() => onSelectMovieClick?.(heroMovie)}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs sm:text-sm transition shadow-lg shadow-red-600/30"
            >
              <Play size={15} fill="currentColor" />
              Watch &amp; Download
            </Link>
          </div>
        </div>

        {/* Multiple Slide Strip */}
        {totalSlides > 1 && (
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pt-1">
            {slides.map((slideItem, idx) => (
              <HeroMiniThumb
                key={slideItem.movie.id}
                movie={slideItem.movie}
                isActive={idx === safeIndex}
                onClick={() => setActiveIndex(idx)}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

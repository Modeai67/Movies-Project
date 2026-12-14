import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import {
  onDisconnect,
  onValue,
  push,
  ref,
  remove,
  serverTimestamp,
  set,
} from 'firebase/database';
import {
  ArrowLeft,
  Bookmark,
  Clock,
  Download,
  ExternalLink,
  Eye,
  Image as ImageIcon,
  MessageSquare,
  Play,
  Send,
  Star,
  Trash2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import DownloadAdInterstitialModal from '../components/DownloadAdInterstitialModal';
import { DetailSkeleton } from '../components/Skeletons';
import { useAuth } from '../context/AuthContext';
import { rtdb } from '../firebase';
import {
  markDownloadAdTriggered,
  resolveActiveAdSlot,
  shouldTriggerDownloadAd,
  useAdsConfig,
} from '../services/adsService';
import { trackMovieDownload, trackMovieView } from '../services/analyticsTracker';
import { subscribeFastestMovieById } from '../services/movieDataSource';
import { resolveOnlineMovieMeta } from '../services/ratingEnricher';
import { fetchMovieExtrasByTitle, getImageUrl } from '../services/tmdb';
import { recordMovieInteraction } from '../services/userPreferences';
import { fetchWikiMovieExtras, usePreferredPoster } from '../services/wikiPoster';
import {
  isDirectDownloadUrl,
  isDownloadTokenExpired,
  verifyInstantDownloadMirrors,
} from '../utils/linkHealth';
import {
  extractSafeYoutubeId,
  sanitizeHttpUrl,
  sanitizePosterOrImageRef,
  sanitizeText,
} from '../utils/security';

export default function MovieDetailPage() {
  const { id } = useParams();
  const { user, isSuperAdmin } = useAuth();

  const [movie, setMovie] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const [inWatchlist, setInWatchlist] = useState(() => {
    if (user) return false;
    try {
      const raw = localStorage.getItem('filmyhub_guest_watchlist');
      const list = raw ? JSON.parse(raw) : [];
      return list.some((m) => String(m.id) === String(id));
    } catch {
      return false;
    }
  });
  const [comments, setComments] = useState([]);
  const [commentText, setCommentText] = useState('');
  const [viewingCount, setViewingCount] = useState(0);
  const [actionError, setActionError] = useState('');
  const [extrasState, setExtrasState] = useState(null);
  const [wikiExtrasState, setWikiExtrasState] = useState(null);
  const [onlineMetaState, setOnlineMetaState] = useState(null);
  const [lightboxUrl, setLightboxUrl] = useState('');
  const [shotFallbacks, setShotFallbacks] = useState({});
  const [lastCommentAt, setLastCommentAt] = useState(0);
  const [mirrorHealthState, setMirrorHealthState] = useState({ key: '', map: {} });
  const recordedTasteIdRef = useRef('');
  const adsConfig = useAdsConfig();
  const activeAdSlot = useMemo(
    () => resolveActiveAdSlot(adsConfig)?.slot || null,
    [adsConfig]
  );
  const [pendingDownload, setPendingDownload] = useState(null);

  useEffect(() => {
    if (!movie?.id || !Array.isArray(movie.downloads) || movie.downloads.length === 0) {
      return undefined;
    }
    const targetKey = `${movie.id}__${movie.downloads.length}`;
    let cancelled = false;
    verifyInstantDownloadMirrors(movie.downloads).then((map) => {
      if (!cancelled) {
        setMirrorHealthState({ key: targetKey, map });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [movie?.id, movie?.downloads]);

  const activeMirrorHealth =
    movie?.id && mirrorHealthState.key === `${movie.id}__${movie.downloads?.length || 0}`
      ? mirrorHealthState.map
      : null;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    const unsub = subscribeFastestMovieById(id, {
      onMovie: (m) => {
        if (!cancelled) {
          setMovie(m);
          setLoading(false);
        }
      },
      onError: (msg) => {
        if (!cancelled) setError(msg);
      },
      onFinished: () => {
        if (!cancelled) setLoading(false);
      },
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [id]);

  useEffect(() => {
    if (movie?.id) {
      trackMovieView(movie.id, movie.title);
      if (recordedTasteIdRef.current !== String(movie.id)) {
        recordedTasteIdRef.current = String(movie.id);
        recordMovieInteraction(movie, 'view', user?.uid || 'guest');
      }
    }
  }, [movie, user?.uid]);

  // Live comments listener
  useEffect(() => {
    if (!rtdb) return undefined;
    const commentsRef = ref(rtdb, `comments/${id}`);
    const unsub = onValue(commentsRef, (snap) => {
      const data = snap.val() || {};
      const list = Object.entries(data)
        .map(([commentId, val]) => ({ commentId, ...val }))
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      setComments(list);
    });
    return () => unsub();
  }, [id]);

  // Live watchlist listener for current user
  useEffect(() => {
    if (!user || !rtdb) return undefined;
    const watchRef = ref(rtdb, `watchlist/${user.uid}/movieId_${id}`);
    const unsub = onValue(watchRef, (snap) => {
      setInWatchlist(snap.exists());
    });
    return () => unsub();
  }, [id, user]);

  // Live presence counter with onDisconnect()
  useEffect(() => {
    if (!rtdb) return undefined;
    const presenceListRef = ref(rtdb, `presence/${id}`);
    const unsubCount = onValue(presenceListRef, (snap) => {
      const val = snap.val() || {};
      setViewingCount(Object.keys(val).length);
    });

    let myPresenceRef = null;
    if (user) {
      myPresenceRef = ref(rtdb, `presence/${id}/${user.uid}`);
      set(myPresenceRef, {
        uid: user.uid,
        joinedAt: serverTimestamp(),
      }).catch(() => {});
      onDisconnect(myPresenceRef).remove().catch(() => {});
    }

    return () => {
      unsubCount();
      if (myPresenceRef) {
        remove(myPresenceRef).catch(() => {});
      }
    };
  }, [id, user]);

  const movieYear = movie?.release_date?.slice(0, 4) || (movie?.year ? String(movie.year) : '');
  const extrasKey = movie?.id ? `${movie.id}__${movie.title || ''}__${movieYear}` : '';

  useEffect(() => {
    if (!movie?.title || !extrasKey) return undefined;
    const hasEmbeddedVideos =
      Boolean(movie.trailerUrl) ||
      Boolean(movie.videos?.results?.some((v) => v.site === 'YouTube'));
    const hasEmbeddedImages =
      (Array.isArray(movie.screenshots) && movie.screenshots.length > 0) ||
      (Array.isArray(movie.images?.backdrops) && movie.images.backdrops.length > 0);
    const hasDirectRating = Number(movie.vote_average) > 0;

    let cancelled = false;
    if (!hasEmbeddedVideos || !hasEmbeddedImages || !hasDirectRating) {
      fetchMovieExtrasByTitle(movie.title, movieYear).then((data) => {
        if (!cancelled) {
          setExtrasState({ key: extrasKey, data });
        }
      });
    }
    if (!hasEmbeddedVideos || !hasDirectRating) {
      fetchWikiMovieExtras(movie.title, movieYear).then((wikiData) => {
        if (!cancelled) {
          setWikiExtrasState({ key: extrasKey, data: wikiData });
        }
      });
    }
    if (!hasDirectRating || !hasEmbeddedVideos || !movie.imdb_id) {
      resolveOnlineMovieMeta({
        title: movie.title,
        year: movieYear,
        imdbId: movie.imdb_id || '',
      }).then((metaData) => {
        if (!cancelled) {
          setOnlineMetaState({ key: extrasKey, data: metaData });
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [
    movie?.id,
    movie?.title,
    movie?.imdb_id,
    movie?.trailerUrl,
    movie?.videos,
    movie?.screenshots,
    movie?.images,
    movie?.vote_average,
    movie?.vote_count,
    movieYear,
    extrasKey,
  ]);

  const activeExtras = extrasState?.key === extrasKey ? extrasState.data : null;
  const activeWikiExtras =
    wikiExtrasState?.key === extrasKey ? wikiExtrasState.data : null;
  const activeOnlineMeta =
    onlineMetaState?.key === extrasKey ? onlineMetaState.data : null;
  const activeWikiTrailerKey = activeWikiExtras?.trailerKey || null;
  const isCheckingOnlineRating = Boolean(
    movie?.title &&
      onlineMetaState?.key !== extrasKey &&
      extrasState?.key !== extrasKey &&
      !(Number(movie?.vote_average) > 0)
  );

  // If online title search missed rating, retry via IMDb ID discovered from Wikidata/TMDB
  const discoveredImdbId =
    activeExtras?.imdbId || activeWikiExtras?.imdbId || '';
  useEffect(() => {
    const resolvedScore = Number(
      onlineMetaState?.data?.vote_average ?? onlineMetaState?.data?.rating ?? 0
    );
    if (
      !discoveredImdbId ||
      !extrasKey ||
      onlineMetaState?.key !== extrasKey ||
      resolvedScore > 0
    ) {
      return undefined;
    }
    let cancelled = false;
    resolveOnlineMovieMeta({
      title: movie?.title || '',
      year: movieYear,
      imdbId: discoveredImdbId,
    }).then((metaData) => {
      const nextScore = Number(metaData?.vote_average ?? metaData?.rating ?? 0);
      if (!cancelled && nextScore > 0) {
        setOnlineMetaState({ key: extrasKey, data: metaData });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [discoveredImdbId, extrasKey, movie?.title, movieYear, onlineMetaState]);

  const onlineRating = useMemo(() => {
    const imdbId =
      movie?.imdb_id ||
      activeOnlineMeta?.imdb_id ||
      activeOnlineMeta?.imdbId ||
      activeExtras?.imdbId ||
      activeWikiExtras?.imdbId ||
      '';
    const onlineMetaScore = Number(
      activeOnlineMeta?.vote_average ?? activeOnlineMeta?.rating ?? 0
    );

    if (Number(movie?.vote_average) > 0) {
      return {
        score: Number(movie.vote_average),
        count: Number(movie?.vote_count || activeExtras?.voteCount || 0),
        source: movie?.ratingSource || (Number(movie?.vote_count) > 0 ? 'TMDB Online' : 'IMDb'),
        imdbId,
      };
    }
    if (onlineMetaScore > 0) {
      return {
        score: onlineMetaScore,
        count: Number(
          activeOnlineMeta?.vote_count || activeExtras?.voteCount || movie?.vote_count || 0
        ),
        source: activeOnlineMeta?.ratingSource || activeOnlineMeta?.source || 'IMDb',
        imdbId,
      };
    }
    if (Number(activeExtras?.voteAverage) > 0) {
      return {
        score: Number(activeExtras.voteAverage),
        count: Number(activeExtras.voteCount || 0),
        source: 'TMDB Online',
        imdbId,
      };
    }
    if (Number(activeWikiExtras?.rating) > 0) {
      return {
        score: Number(activeWikiExtras.rating),
        count: 0,
        source: activeWikiExtras.ratingSource || 'Online Rating',
        imdbId,
      };
    }
    return {
      score: 0,
      count: 0,
      source: 'IMDb / Online Rating',
      imdbId,
    };
  }, [movie, activeOnlineMeta, activeExtras, activeWikiExtras]);

  const trailer = useMemo(() => {
    const directUrlKey = extractSafeYoutubeId(movie?.trailerUrl || '');
    if (directUrlKey) return { key: directUrlKey };

    const directVids = movie?.videos?.results || [];
    const directMatch =
      directVids.find((v) => v.site === 'YouTube' && v.type === 'Trailer') ||
      directVids.find((v) => v.site === 'YouTube');
    const directVidKey = extractSafeYoutubeId(directMatch?.key || '');
    if (directVidKey) return { key: directVidKey };

    const extraVids = activeExtras?.videos || [];
    const extraMatch =
      extraVids.find((v) => v.site === 'YouTube' && v.type === 'Trailer') ||
      extraVids.find((v) => v.site === 'YouTube');
    const extraVidKey = extractSafeYoutubeId(extraMatch?.key || '');
    if (extraVidKey) return { key: extraVidKey };

    const onlineKey = extractSafeYoutubeId(activeOnlineMeta?.trailerKey || '');
    if (onlineKey) return { key: onlineKey };

    const wikiKey = extractSafeYoutubeId(activeWikiTrailerKey || '');
    if (wikiKey) return { key: wikiKey };
    return null;
  }, [movie, activeExtras, activeOnlineMeta, activeWikiTrailerKey]);

  const {
    url: backdropUrl,
    handleError: handleBackdropError,
  } = usePreferredPoster(
    movie?.title || '',
    movieYear,
    movie?.backdrop_path || '',
    'w1280'
  );
  const {
    url: posterUrl,
    isChecking: posterChecking,
    handleError: handlePosterError,
  } = usePreferredPoster(
    movie?.title || '',
    movieYear,
    movie?.poster_path || '',
    'w500'
  );

  const screenshots = useMemo(() => {
    const cleanList = (arr) =>
      Array.from(new Set(arr.map((u) => sanitizeHttpUrl(u)).filter(Boolean))).slice(0, 4);

    // 1. Explicitly saved scene screenshots
    if (Array.isArray(movie?.screenshots) && movie.screenshots.length > 0) {
      const valid = cleanList(movie.screenshots);
      if (valid.length > 0) return valid;
    }

    // 2. TMDB direct movie/TV backdrops (prefer textless scenes)
    const directBackdrops = cleanList(
      [...(movie?.images?.backdrops || [])]
        .sort((a, b) => (a.iso_639_1 === null ? 0 : 1) - (b.iso_639_1 === null ? 0 : 1))
        .slice(0, 4)
        .map((b) => getImageUrl(b.file_path, 'w780'))
    );
    if (directBackdrops.length > 0) return directBackdrops;

    // 3. Auto-fetched TMDB scene backdrops
    if (Array.isArray(activeExtras?.backdrops) && activeExtras.backdrops.length > 0) {
      const valid = cleanList(activeExtras.backdrops);
      if (valid.length > 0) return valid;
    }

    // 4. YouTube trailer scene frames (4 distinct scenes from the trailer)
    if (trailer?.key) {
      return cleanList([
        `https://i.ytimg.com/vi/${trailer.key}/mq1.jpg`,
        `https://i.ytimg.com/vi/${trailer.key}/mq2.jpg`,
        `https://i.ytimg.com/vi/${trailer.key}/mq3.jpg`,
        activeOnlineMeta?.background ||
          `https://i.ytimg.com/vi/${trailer.key}/maxresdefault.jpg`,
      ]);
    }

    if (activeOnlineMeta?.background) {
      return cleanList([activeOnlineMeta.background]);
    }

    // 5. Dedicated backdrop only if it is NOT the same image as the poster
    if (
      movie?.backdrop_path &&
      movie.backdrop_path !== movie.poster_path &&
      backdropUrl &&
      backdropUrl !== posterUrl
    ) {
      return cleanList([backdropUrl]);
    }

    return [];
  }, [movie, activeExtras, activeOnlineMeta, trailer, backdropUrl, posterUrl]);

  const resolvedScreenshots = useMemo(
    () =>
      screenshots
        .map((origSrc) => {
          const override = shotFallbacks[origSrc];
          if (override === null) return null;
          const displaySrc = sanitizeHttpUrl(override || origSrc);
          if (!displaySrc) return null;
          return { origSrc, displaySrc };
        })
        .filter(Boolean),
    [screenshots, shotFallbacks]
  );

  const handleToggleWatchlist = async () => {
    if (!movie) return;
    setActionError('');

    const safePoster = sanitizePosterOrImageRef(movie.poster_path || '');
    const safeTitle = sanitizeText(movie.title, 200) || 'Untitled';
    const safeReleaseDate = sanitizeText(movie.release_date || '', 25);
    const safeRating = Math.min(10, Math.max(0, Number(movie.vote_average) || 0));

    if (!user) {
      try {
        const raw = localStorage.getItem('filmyhub_guest_watchlist');
        const list = raw ? JSON.parse(raw) : [];
        const updated = inWatchlist
          ? list.filter((m) => String(m.id) !== String(movie.id))
          : [
              {
                id: movie.id,
                title: safeTitle,
                poster_path: safePoster,
                release_date: safeReleaseDate,
                vote_average: safeRating,
                addedAt: Date.now(),
              },
              ...list,
            ];
        localStorage.setItem('filmyhub_guest_watchlist', JSON.stringify(updated));
        if (!inWatchlist) {
          recordMovieInteraction(movie, 'watchlist', 'guest');
        }
        setInWatchlist(!inWatchlist);
      } catch {
        setActionError('Could not update watchlist in browser storage.');
      }
      return;
    }

    if (!rtdb) {
      setActionError('Cloud watchlist requires Firebase configuration.');
      return;
    }

    const watchRef = ref(rtdb, `watchlist/${user.uid}/movieId_${id}`);
    try {
      if (inWatchlist) {
        await remove(watchRef);
      } else {
        await set(watchRef, {
          id: movie.id,
          title: safeTitle,
          poster_path: safePoster.slice(0, 500),
          release_date: safeReleaseDate,
          vote_average: safeRating,
          addedAt: serverTimestamp(),
        });
        recordMovieInteraction(movie, 'watchlist', user.uid);
      }
    } catch (err) {
      setActionError(err.message || 'Failed to update watchlist.');
    }
  };

  const handleCommentSubmit = async (e) => {
    e.preventDefault();
    if (!rtdb) {
      setActionError('Comments require Firebase configuration.');
      return;
    }
    const trimmed = sanitizeText(commentText, 500);
    if (!user || !trimmed) return;
    const now = Date.now();
    if (now - lastCommentAt < 5000) {
      setActionError('Please wait a few seconds before posting another comment.');
      return;
    }
    setActionError('');
    try {
      await push(ref(rtdb, `comments/${id}`), {
        uid: user.uid,
        author: sanitizeText(user.displayName || user.email?.split('@')[0] || 'Viewer', 80),
        text: trimmed,
        createdAt: now,
      });
      setLastCommentAt(now);
      setCommentText('');
    } catch (err) {
      setActionError(err.message || 'Failed to post comment.');
    }
  };

  const handleDeleteComment = async (comment) => {
    if (!rtdb || !user || !comment?.commentId) return;
    if (user.uid !== comment.uid && !isSuperAdmin) return;
    try {
      await remove(ref(rtdb, `comments/${id}/${comment.commentId}`));
    } catch (err) {
      setActionError(err.message || 'Failed to delete comment.');
    }
  };

  if (loading) return <DetailSkeleton />;

  if (error) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-12 space-y-4">
        <Link to="/" className="inline-flex items-center gap-2 text-sm text-slate-300 hover:text-white">
          <ArrowLeft size={16} /> Back to Home
        </Link>
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-5 text-red-200">
          {error}
        </div>
      </div>
    );
  }

  if (!movie) return null;

  const directCast = movie?.credits?.cast || [];
  const cast = (directCast.length > 0 ? directCast : activeExtras?.cast || []).slice(0, 10);
  const youtubeSearchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(
    `${movie.title} ${movieYear} official trailer`.trim()
  )}`;

  return (
    <div className="pb-16">
      <div className="relative h-64 sm:h-96 bg-slate-950 overflow-hidden">
        {backdropUrl && (
          <img
            src={backdropUrl}
            alt={movie.title}
            onError={handleBackdropError}
            className="w-full h-full object-cover opacity-50"
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-t from-[#0b0d13] via-[#0b0d13]/60 to-transparent" />
        <div className="absolute top-4 left-4 sm:left-8">
          <Link
            to="/"
            className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-black/60 hover:bg-black/80 text-white text-sm border border-white/15"
          >
            <ArrowLeft size={15} /> Back
          </Link>
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-6 -mt-28 sm:-mt-36 relative z-10 space-y-10">
        <div className="grid md:grid-cols-[240px_1fr] gap-6 sm:gap-8 items-start">
          <div className="w-44 sm:w-56 md:w-full rounded-xl overflow-hidden border border-white/15 shadow-2xl bg-slate-900 aspect-[2/3]">
            {posterUrl ? (
              <img
                src={posterUrl}
                alt={movie.title}
                onError={handlePosterError}
                className="w-full h-full object-cover"
              />
            ) : posterChecking ? (
              <div className="w-full h-full animate-pulse bg-gradient-to-br from-slate-800 via-slate-900 to-slate-950" />
            ) : null}
          </div>

          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-semibold">
                <Eye size={13} />
                {viewingCount} {viewingCount === 1 ? 'person' : 'people'} viewing now
              </span>
              {Boolean(movie.runtime) && (
                <span className="inline-flex items-center gap-1 text-xs text-slate-300">
                  <Clock size={13} />{' '}
                  {typeof movie.runtime === 'number' ? `${movie.runtime} min` : movie.runtime}
                </span>
              )}
            </div>

            <h1 className="font-['Outfit',sans-serif] text-3xl sm:text-4xl font-extrabold text-white">
              {movie.title}{' '}
              <span className="text-slate-400 font-normal text-2xl">
                ({movie.release_date?.slice(0, 4)})
              </span>
            </h1>

            <div className="flex flex-wrap gap-2">
              {(movie.genres || []).map((g) => (
                <span
                  key={g.id}
                  className="px-3 py-1 rounded-full text-xs font-medium bg-white/10 text-slate-200 border border-white/10"
                >
                  {g.name}
                </span>
              ))}
            </div>

            <p className="text-slate-300 text-sm sm:text-base leading-relaxed">{movie.overview}</p>

            <div className="flex flex-wrap items-center gap-4 pt-1">
              <div className="px-4 py-2.5 rounded-xl bg-[#131722] border border-white/10 space-y-1.5">
                <div className="flex items-center justify-between gap-3 text-[11px] text-slate-400">
                  <span>{onlineRating.source}</span>
                  <a
                    href={
                      onlineRating.imdbId
                        ? `https://www.imdb.com/title/${onlineRating.imdbId}/`
                        : `https://www.imdb.com/find/?q=${encodeURIComponent(
                            `${movie.title} ${movieYear}`.trim()
                          )}`
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 font-bold hover:bg-amber-500/30"
                  >
                    IMDb <ExternalLink size={10} />
                  </a>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    className="flex items-center gap-0.5"
                    aria-label={
                      onlineRating.score > 0
                        ? `Rated ${onlineRating.score.toFixed(1)} out of 10 stars`
                        : 'Rating unavailable'
                    }
                  >
                    {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((starIdx) => {
                      const fillPct = Math.max(
                        0,
                        Math.min(100, (onlineRating.score - (starIdx - 1)) * 100)
                      );
                      return (
                        <span key={starIdx} className="relative inline-block w-4 h-4">
                          <Star size={15} className="text-slate-600" />
                          {fillPct > 0 && (
                            <span
                              className="absolute inset-0 overflow-hidden text-amber-400"
                              style={{ width: `${fillPct}%` }}
                            >
                              <Star size={15} fill="currentColor" />
                            </span>
                          )}
                        </span>
                      );
                    })}
                  </div>
                  <span className="text-base font-bold text-white">
                    {isCheckingOnlineRating
                      ? 'Checking...'
                      : onlineRating.score > 0
                        ? `${onlineRating.score.toFixed(1)} / 10`
                        : 'N/A'}
                  </span>
                  {onlineRating.count > 0 && (
                    <span className="text-xs text-slate-400">
                      ({onlineRating.count.toLocaleString()} votes)
                    </span>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={handleToggleWatchlist}
                className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-sm transition cursor-pointer ${
                  inWatchlist
                    ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                    : 'bg-red-600 hover:bg-red-700 text-white'
                }`}
              >
                <Bookmark size={16} fill={inWatchlist ? 'currentColor' : 'none'} />
                {inWatchlist ? 'In Your Watchlist' : 'Add to Watchlist'}
              </button>
            </div>

            {actionError && (
              <div className="text-sm text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg p-3">
                {actionError}
              </div>
            )}
          </div>
        </div>

        {Array.isArray(movie.downloads) && movie.downloads.length > 0 && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
                <Download size={19} className="text-emerald-400" /> Download Links by Quality
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-amber-400/20 border border-amber-400/50 text-amber-300 font-bold">
                  <Zap size={11} fill="currentColor" /> Yellow = Instant Direct Download
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold">
                  Green = Mirror Server
                </span>
              </div>
            </div>

            {adsConfig.enabled &&
              adsConfig.showBannerNearDownloads &&
              activeAdSlot &&
              (activeAdSlot.bannerUrl || activeAdSlot.directLinkUrl) && (
                <div className="rounded-2xl bg-[#0e1320] border border-cyan-500/25 p-3 sm:p-4 space-y-2">
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-400">
                    <span>
                      Sponsored Download Partner •{' '}
                      {activeAdSlot.network === 'adsterra'
                        ? 'Adsterra'
                        : activeAdSlot.network === 'monetag'
                          ? 'Monetag'
                          : 'Partner'}
                    </span>
                    {activeAdSlot.directLinkUrl && (
                      <a
                        href={activeAdSlot.directLinkUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-cyan-300 hover:text-cyan-200 font-semibold inline-flex items-center gap-1"
                      >
                        Visit Offer <ExternalLink size={11} />
                      </a>
                    )}
                  </div>
                  {activeAdSlot.bannerUrl ? (
                    <div className="rounded-xl overflow-hidden bg-black/50 border border-white/10">
                      <iframe
                        src={activeAdSlot.bannerUrl}
                        title="Sponsored Download Banner"
                        sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
                        className="w-full h-20 sm:h-24 border-0"
                        loading="lazy"
                      />
                    </div>
                  ) : (
                    <a
                      href={activeAdSlot.directLinkUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center justify-between gap-3 rounded-xl bg-gradient-to-r from-cyan-950/60 to-blue-950/50 border border-cyan-500/30 px-4 py-2.5 text-xs sm:text-sm text-cyan-100 hover:border-cyan-400 transition"
                    >
                      <span className="font-semibold">
                        High-Speed Partner Server Available — Support Us with 1 Click
                      </span>
                      <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-cyan-500 text-slate-950 font-bold text-xs shrink-0">
                        Open <ExternalLink size={12} />
                      </span>
                    </a>
                  )}
                </div>
              )}

            <div className="space-y-3">
              {movie.downloads.map((qBlock, idx) => (
                <div
                  key={idx}
                  className="rounded-2xl bg-[#131722] border border-white/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div>
                    <div className="text-base font-bold text-white">
                      {qBlock.quality} — <span className="text-amber-400">{qBlock.size}</span>
                    </div>
                    <div className="text-xs text-slate-400">
                      {qBlock.codec} {movie.audio ? `• ${movie.audio}` : ''}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 sm:flex sm:flex-wrap gap-2 w-full sm:w-auto">
                    {(qBlock.mirrors || []).map((mirror, mIdx) => {
                      const safeUrl = sanitizeHttpUrl(mirror.url);
                      const health = safeUrl && activeMirrorHealth ? activeMirrorHealth[safeUrl] : null;
                      const isDead = Boolean(
                        health?.dead || (safeUrl && isDownloadTokenExpired(safeUrl))
                      );
                      const isInstant = Boolean(
                        safeUrl &&
                          !isDead &&
                          (health
                            ? health.instant && health.working
                            : isDirectDownloadUrl(safeUrl, mirror.label))
                      );
                      const btnClass = !safeUrl || isDead
                        ? 'bg-slate-800/80 hover:bg-slate-800 text-slate-400 border border-white/10'
                        : isInstant
                          ? 'bg-amber-400 hover:bg-amber-300 text-slate-950 font-extrabold shadow-md shadow-amber-500/20'
                          : 'bg-emerald-600 hover:bg-emerald-500 text-white';

                      return (
                        <a
                          key={mIdx}
                          href={safeUrl || '#'}
                          target={safeUrl ? '_blank' : undefined}
                          rel="noopener noreferrer"
                          title={
                            isDead
                              ? 'Link unavailable or expired'
                              : isInstant
                                ? 'Direct instant download starts immediately on click'
                                : 'Download via mirror server'
                          }
                          onClick={(e) => {
                            if (!safeUrl || isDead) {
                              e.preventDefault();
                              setActionError(
                                isDead
                                  ? `${mirror.label || 'This link'} appears expired or unavailable. Try another mirror.`
                                  : `Valid download link not added yet for ${qBlock.quality}.`
                              );
                              return;
                            }

                            const adTargetUrl = sanitizeHttpUrl(
                              activeAdSlot?.directLinkUrl ||
                                activeAdSlot?.backupDirectLinkUrl ||
                                ''
                            );
                            const canTriggerAd = Boolean(
                              activeAdSlot &&
                                (adTargetUrl || activeAdSlot.bannerUrl) &&
                                shouldTriggerDownloadAd(adsConfig.cooldownSeconds)
                            );

                            if (canTriggerAd) {
                              markDownloadAdTriggered();
                              if (adsConfig.triggerMode === 'direct_pop') {
                                if (adTargetUrl) {
                                  window.open(adTargetUrl, '_blank', 'noopener,noreferrer');
                                }
                                trackMovieDownload(movie.id, movie.title);
                                recordMovieInteraction(movie, 'download', user?.uid || 'guest');
                                return;
                              }

                              e.preventDefault();
                              if (
                                adsConfig.triggerMode === 'interstitial_and_pop' &&
                                adTargetUrl
                              ) {
                                window.open(adTargetUrl, '_blank', 'noopener,noreferrer');
                              }
                              setPendingDownload({
                                url: safeUrl,
                                label: mirror.label || `Mirror ${mIdx + 1}`,
                                quality: qBlock.quality,
                                isInstant,
                              });
                              return;
                            }

                            trackMovieDownload(movie.id, movie.title);
                            recordMovieInteraction(movie, 'download', user?.uid || 'guest');
                          }}
                          className={`inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-xs font-bold transition ${btnClass}`}
                        >
                          {isInstant ? (
                            <Zap size={14} fill="currentColor" />
                          ) : (
                            <Download size={14} />
                          )}
                          <span>{mirror.label || `Mirror ${mIdx + 1}`}</span>
                          {isInstant && (
                            <span className="ml-0.5 px-1.5 py-0.5 rounded bg-black/15 text-[10px] font-extrabold uppercase tracking-wide">
                              Direct
                            </span>
                          )}
                          {isDead && (
                            <span className="ml-0.5 text-[10px] font-semibold text-red-300">
                              (Expired)
                            </span>
                          )}
                        </a>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {resolvedScreenshots.length > 0 && (
          <section className="space-y-3">
            <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
              <ImageIcon size={19} className="text-cyan-400" /> Movie Screenshots
            </h2>
            <div
              className={`grid gap-3 ${
                resolvedScreenshots.length === 1
                  ? 'grid-cols-1 max-w-lg'
                  : resolvedScreenshots.length === 2
                    ? 'grid-cols-1 sm:grid-cols-2'
                    : 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-4'
              }`}
            >
              {resolvedScreenshots.map(({ origSrc, displaySrc }, idx) => (
                <button
                  key={`${origSrc}-${idx}`}
                  type="button"
                  onClick={() => setLightboxUrl(displaySrc)}
                  className="group relative rounded-2xl overflow-hidden border border-white/10 bg-[#131722] aspect-video cursor-pointer focus:outline-none focus:border-cyan-400"
                >
                  <img
                    src={displaySrc}
                    alt={`${movie.title} scene ${idx + 1}`}
                    loading="lazy"
                    onError={() => {
                      if (displaySrc.endsWith('/maxresdefault.jpg')) {
                        setShotFallbacks((prev) => ({
                          ...prev,
                          [origSrc]: displaySrc.replace('/maxresdefault.jpg', '/mqdefault.jpg'),
                        }));
                      } else {
                        setShotFallbacks((prev) => ({ ...prev, [origSrc]: null }));
                      }
                    }}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                  />
                  <div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 transition-colors" />
                </button>
              ))}
            </div>
          </section>
        )}

        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
              <Play size={19} className="text-red-500" /> Official Trailer
            </h2>
            <a
              href={
                trailer
                  ? `https://www.youtube.com/watch?v=${trailer.key}`
                  : youtubeSearchUrl
              }
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-300 hover:text-white"
            >
              Open on YouTube <ExternalLink size={13} />
            </a>
          </div>
          {trailer ? (
            <div className="aspect-video w-full rounded-2xl overflow-hidden border border-white/10 bg-black">
              <iframe
                title={`${movie.title} Trailer`}
                src={`https://www.youtube.com/embed/${trailer.key}`}
                sandbox="allow-scripts allow-same-origin allow-presentation"
                referrerPolicy="strict-origin-when-cross-origin"
                className="w-full h-full"
                allowFullScreen
              />
            </div>
          ) : (
            <div className="rounded-2xl border border-white/10 bg-[#131722] p-6 sm:p-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div className="space-y-1">
                <div className="text-sm font-bold text-white">
                  {movie.title} {movieYear ? `(${movieYear})` : ''} — Official Trailer
                </div>
                <p className="text-xs text-slate-400">
                  Direct embed unavailable for this title — watch the official trailer on YouTube.
                </p>
              </div>
              <a
                href={youtubeSearchUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition shrink-0"
              >
                <Play size={14} fill="currentColor" /> Watch Trailer on YouTube
              </a>
            </div>
          )}
        </section>

        {(cast.length > 0 || (Array.isArray(movie.castNames) && movie.castNames.length > 0)) && (
          <section className="space-y-3">
            <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
              <Users size={19} /> Top Cast
            </h2>
            {cast.length > 0 ? (
              <div className="flex gap-3 overflow-x-auto no-scrollbar pb-2">
                {cast.map((person) => {
                  const profile = getImageUrl(person.profile_path, 'w185');
                  return (
                    <div
                      key={person.credit_id || person.id}
                      className="w-28 shrink-0 rounded-xl bg-[#131722] border border-white/10 overflow-hidden"
                    >
                      <div className="aspect-[2/3] bg-slate-800">
                        {profile && (
                          <img
                            src={profile}
                            alt={person.name}
                            loading="lazy"
                            className="w-full h-full object-cover"
                          />
                        )}
                      </div>
                      <div className="p-2">
                        <div className="text-xs font-semibold text-white line-clamp-1">
                          {person.name}
                        </div>
                        <div className="text-[11px] text-slate-400 line-clamp-1">
                          {person.character}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {movie.castNames.map((name) => (
                  <span
                    key={name}
                    className="px-3 py-1.5 rounded-xl bg-[#131722] border border-white/10 text-xs font-medium text-slate-200"
                  >
                    {name}
                  </span>
                ))}
              </div>
            )}
          </section>
        )}

        <section className="space-y-4">
          <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
            <MessageSquare size={19} /> Live Comments ({comments.length})
          </h2>

          {user && (
            <form onSubmit={handleCommentSubmit} className="space-y-2">
              <textarea
                rows={3}
                maxLength={500}
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder="Share your thoughts (max 500 characters)..."
                className="w-full rounded-xl bg-[#131722] border border-white/10 focus:border-red-500 outline-none p-3 text-sm text-white"
              />
              <div className="flex items-center justify-between">
                <span className="text-xs text-slate-400">{commentText.length}/500</span>
                <button
                  type="submit"
                  disabled={!commentText.trim()}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-sm font-semibold cursor-pointer"
                >
                  <Send size={14} /> Post Comment
                </button>
              </div>
            </form>
          )}

          <div className="space-y-3">
            {comments.length === 0 ? (
              <p className="text-sm text-slate-500">No comments yet. Be the first!</p>
            ) : (
              comments.map((c) => (
                <div
                  key={c.commentId}
                  className="rounded-xl bg-[#131722] border border-white/10 p-4 space-y-1"
                >
                  <div className="flex items-center justify-between gap-2 text-xs text-slate-400">
                    <span className="font-semibold text-slate-200">{c.author}</span>
                    <div className="flex items-center gap-2">
                      <span>
                        {c.createdAt ? new Date(c.createdAt).toLocaleString() : 'Just now'}
                      </span>
                      {user && (user.uid === c.uid || isSuperAdmin) && (
                        <button
                          type="button"
                          onClick={() => handleDeleteComment(c)}
                          aria-label="Delete comment"
                          title="Delete comment"
                          className="p-1 rounded bg-white/5 hover:bg-red-500/20 text-slate-400 hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                  <p className="text-sm text-slate-200 break-words">{c.text}</p>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {pendingDownload && (
        <DownloadAdInterstitialModal
          key={pendingDownload.url}
          movieTitle={movie.title}
          pendingDownload={pendingDownload}
          adSlot={activeAdSlot}
          countdownSeconds={adsConfig.countdownSeconds}
          onDownloadStart={() => {
            trackMovieDownload(movie.id, movie.title);
            recordMovieInteraction(movie, 'download', user?.uid || 'guest');
            setPendingDownload(null);
          }}
          onClose={() => setPendingDownload(null)}
        />
      )}

      {lightboxUrl && (
        <div
          onClick={() => setLightboxUrl('')}
          className="fixed inset-0 z-50 bg-black/90 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <button
            type="button"
            onClick={() => setLightboxUrl('')}
            aria-label="Close screenshot preview"
            className="absolute top-4 right-4 p-2 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
          >
            <X size={20} />
          </button>
          <img
            src={lightboxUrl}
            alt="Screenshot preview"
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[88vh] rounded-xl border border-white/15 object-contain shadow-2xl"
          />
        </div>
      )}
    </div>
  );
}


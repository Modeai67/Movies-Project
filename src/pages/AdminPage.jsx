import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { getToken } from 'firebase/app-check';
import {
  get,
  limitToLast,
  onValue,
  orderByKey,
  push,
  query,
  ref,
  remove,
  set,
  update,
} from 'firebase/database';
import {
  Activity,
  BarChart3,
  Check,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  Film,
  FolderPlus,
  Layers,
  Lock,
  LogOut,
  Megaphone,
  Plus,
  RotateCcw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Star,
  Zap,
  Trash2,
  Upload,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import ApkDownloadButton from '../components/ApkDownloadButton';
import { loadCatalogMovies, mergeWithCatalog } from '../data/catalogMovies';
import { DEFAULT_CATEGORIES, mergeCategories } from '../data/categories';
import { appCheck, auth, rtdb } from '../firebase';
import { getTodayKey } from '../services/analyticsTracker';
import {
  AD_NETWORKS,
  AD_TRIGGER_MODES,
  isUsableAdSlot,
  normalizeAdSlot,
  normalizeAdsConfig,
  parseAdTagInput,
  resolveActiveAdSlot,
  saveAdsConfigWithFailover,
  useAdsConfig,
} from '../services/adsService';
import {
  deleteAppApkWithFailover,
  extractApkMetaFromFilename,
  formatApkFileSize,
  sanitizeApkUrl,
  saveAppApkWithFailover,
  uploadApkFileSmart,
  useLatestAppApk,
  validateApkFile,
} from '../services/appApkService';
import {
  clearRtdbDegraded,
  isRtdbHealthyNow,
  markRtdbDegraded,
  subscribeFastestMoviesFeed,
} from '../services/movieDataSource';
import {
  enrichMoviesWithRatings,
  resolveOnlineMovieMeta,
} from '../services/ratingEnricher';
import {
  deleteMovieFromTurso,
  fetchAnalyticsFromTurso,
  probeTursoAvailability,
  syncMovieToTurso,
  syncMoviesBatchToTurso,
} from '../services/tursoBackup';
import {
  convertUploadedJsonToMovies,
  deduplicateMovies,
  movieIdentityKey,
} from '../utils/catalogConverter';
import {
  getMovieLinkStats,
  probeMovieDirectLinks,
  sanitizeDownloads,
  scoreMovieForKeep,
} from '../utils/linkHealth';
import {
  extractSafeYoutubeId,
  isValidEmail,
  isValidFirebaseUid,
  safeJsonParse,
  sanitizeHttpUrl,
  sanitizePosterOrImageRef,
  sanitizeText,
} from '../utils/security';

const hasDownloadDiff = (listA = [], listB = []) =>
  listA.length !== listB.length ||
  listA.some((q, idx) => (q.mirrors?.length || 0) !== (listB[idx]?.mirrors?.length || 0));

const deleteMovieIdsInBatches = async (ids, onProgress) => {
  const batchSize = 25;
  let rtdbSuccess = 0;
  let tursoSuccess = 0;
  let rtdbFailed = false;
  let lastError = null;
  const tursoReady = await probeTursoAvailability().catch(() => false);

  for (let i = 0; i < ids.length; i += batchSize) {
    const batch = ids.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (id) => {
        if (isRtdbHealthyNow()) {
          try {
            await remove(ref(rtdb, `custom_movies/${id}`));
            rtdbSuccess++;
          } catch (err) {
            markRtdbDegraded();
            rtdbFailed = true;
            lastError = err;
          }
        } else {
          rtdbFailed = true;
        }
        if (tursoReady) {
          const ok = await deleteMovieFromTurso(id).catch(() => false);
          if (ok) tursoSuccess++;
        }
      })
    );
    if (onProgress) onProgress(Math.min(i + batch.length, ids.length), ids.length);
  }

  if (ids.length > 0 && rtdbSuccess === 0 && tursoSuccess === 0 && lastError) {
    throw lastError;
  }
  return { rtdbSuccess, tursoSuccess, rtdbFailed };
};

const writeSingleMovieWithFailover = async (
  movieId,
  fullMovie,
  { isNew = false, patch = null } = {}
) => {
  let rtdbOk = false;
  let lastError = null;

  if (isRtdbHealthyNow()) {
    try {
      const targetRef = ref(rtdb, `custom_movies/${movieId}`);
      if (isNew || !patch) {
        await set(targetRef, fullMovie);
      } else {
        await update(targetRef, patch);
      }
      rtdbOk = true;
    } catch (err) {
      markRtdbDegraded();
      lastError = err;
    }
  }

  const tursoReady = await probeTursoAvailability().catch(() => false);
  const tursoOk = tursoReady
    ? await syncMovieToTurso(fullMovie).catch(() => false)
    : false;

  if (!rtdbOk && !tursoOk) {
    throw lastError || new Error('Failed to save movie to Firebase and Turso.');
  }
  return { rtdbOk, tursoOk };
};

const createEmptyQuality = (quality = '720p', size = '1.1 GB') => ({
  quality,
  size,
  codec: 'x264 • Dual Audio',
  mirrors: [
    { label: 'Server 1 (Fast)', url: '' },
    { label: 'Mirror 2 (Backup)', url: '' },
  ],
});

const INITIAL_MOVIE_FORM = {
  title: '',
  year: '2026',
  category: 'Bollywood',
  genresText: 'Action, Thriller',
  runtime: '2h 15m',
  rating: '',
  audio: 'Dual Audio [Hindi + English]',
  director: '',
  castText: '',
  posterUrl: '',
  backdropUrl: '',
  screenshotsText: '',
  trailerUrl: '',
  overview: '',
  featured: false,
  status: 'published',
  downloads: [
    createEmptyQuality('480p', '450 MB'),
    createEmptyQuality('720p', '1.1 GB'),
    createEmptyQuality('1080p', '2.4 GB'),
  ],
};

export default function AdminPage() {
  const {
    user,
    loading,
    isFirebaseConfigured,
    adminProfile,
    adminLoading,
    isActiveAdmin,
    isSuperAdmin,
    adminPermissions,
    logout,
  } = useAuth();
  const location = useLocation();

  const [tab, setTab] = useState('movies');
  const [adminsList, setAdminsList] = useState([]);
  const [usersList, setUsersList] = useState([]);
  const [moviesList, setMoviesList] = useState([]);
  const [dailyStats, setDailyStats] = useState({});
  const [tursoDailyStats, setTursoDailyStats] = useState({});
  const [visitorsByDay, setVisitorsByDay] = useState({});
  const [movieStats, setMovieStats] = useState({});

  const [movieForm, setMovieForm] = useState(INITIAL_MOVIE_FORM);
  const [editingMovieId, setEditingMovieId] = useState(null);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [copiedUid, setCopiedUid] = useState(false);
  const [tursoReady, setTursoReady] = useState(null);
  const [activeMoviesSource, setActiveMoviesSource] = useState('');
  const [lastSyncedAt, setLastSyncedAt] = useState(0);

  // Android APK management state
  const liveApkConfig = useLatestAppApk();
  const [apkForm, setApkForm] = useState(null);
  const [apkTesting, setApkTesting] = useState(false);
  const [apkTestMsg, setApkTestMsg] = useState('');
  const [selectedApkFile, setSelectedApkFile] = useState(null);
  const [apkUploadMode, setApkUploadMode] = useState('auto');
  const [apkUploadProgress, setApkUploadProgress] = useState(0);
  const [apkUploadLabel, setApkUploadLabel] = useState('');
  const apkFileInputRef = useRef(null);

  const defaultApkForm = useMemo(
    () => ({
      enabled: liveApkConfig?.enabled !== false,
      appName: liveApkConfig?.appName || 'FilmyHub App',
      versionName: liveApkConfig?.versionName || '1.0.0',
      versionCode: String(liveApkConfig?.versionCode || 1),
      apkUrl: liveApkConfig?.apkUrl || '',
      backupUrl: liveApkConfig?.backupUrl || '',
      fileSize: liveApkConfig?.fileSize || '',
      minAndroid: liveApkConfig?.minAndroid || 'Android 7.0+',
      whatsNew: liveApkConfig?.whatsNew || '',
      storageProvider: liveApkConfig?.storageProvider || '',
      fileName: liveApkConfig?.fileName || '',
      tursoApkId: liveApkConfig?.tursoApkId || '',
      tursoChunkCount: Number(liveApkConfig?.tursoChunkCount || 0),
      chunkedTurso: Boolean(liveApkConfig?.chunkedTurso),
    }),
    [liveApkConfig]
  );
  const currentApkForm = apkForm || defaultApkForm;
  const updateApkField = (field, value) => {
    setApkForm((prev) => ({ ...(prev || defaultApkForm), [field]: value }));
  };

  // Real-time Ads Manager state (Monetag / Adsterra / Custom)
  const liveAdsConfig = useAdsConfig();
  const [adsConfigDraft, setAdsConfigDraft] = useState(null);
  const currentAdsConfig = useMemo(
    () => normalizeAdsConfig(adsConfigDraft || liveAdsConfig),
    [adsConfigDraft, liveAdsConfig],
  );
  const updateAdsSettingField = (field, value) => {
    setAdsConfigDraft((prev) => ({
      ...(prev || normalizeAdsConfig(liveAdsConfig)),
      [field]: value,
    }));
  };
  const emptyAdSlotForm = {
    id: '',
    label: '',
    network: 'monetag',
    active: true,
    directLinkUrl: '',
    backupDirectLinkUrl: '',
    scriptUrl: '',
    zoneId: '',
    bannerUrl: '',
    notes: '',
  };
  const [adSlotForm, setAdSlotForm] = useState(emptyAdSlotForm);
  const [editingAdSlotId, setEditingAdSlotId] = useState('');
  const activeResolvedAd = useMemo(
    () => resolveActiveAdSlot(currentAdsConfig),
    [currentAdsConfig],
  );

  // Sub-admin grant form
  const [newAdminUid, setNewAdminUid] = useState('');
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminName, setNewAdminName] = useState('');
  const [newAdminPhone, setNewAdminPhone] = useState('');
  const [newAdminNotes, setNewAdminNotes] = useState('');
  const [newAdminRole, setNewAdminRole] = useState('sub_admin');
  const [newAdminPerms, setNewAdminPerms] = useState({
    canAddMovies: true,
    canEditMovies: true,
    canDeleteMovies: false,
    canViewAnalytics: true,
  });
  const [newAdminCategoryAccess, setNewAdminCategoryAccess] = useState('all');
  const [newAdminAllowedCategories, setNewAdminAllowedCategories] = useState({});
  const [adminLogs, setAdminLogs] = useState([]);
  const [adminVisibleCount, setAdminVisibleCount] = useState(50);

  // Categories, search, filter, bulk & import tools
  const [customCategories, setCustomCategories] = useState([]);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [movieSearch, setMovieSearch] = useState('');
  const [movieCategoryFilter, setMovieCategoryFilter] = useState('All');
  const [movieSort, setMovieSort] = useState('latest');
  const [selectedMovieIds, setSelectedMovieIds] = useState([]);
  const [bulkMoveCategory, setBulkMoveCategory] = useState('');
  const [importCategory, setImportCategory] = useState('');
  const [importReplaceCategory, setImportReplaceCategory] = useState(false);
  const [adminSearch, setAdminSearch] = useState('');
  const [logSearch, setLogSearch] = useState('');
  const fileInputRef = useRef(null);
  const firebaseMoviesRef = useRef(null);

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
    let mounted = true;
    probeTursoAvailability().then((ok) => {
      if (mounted) setTursoReady(Boolean(ok));
    });
    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    if (!user || !isActiveAdmin) return undefined;

    return subscribeFastestMoviesFeed({
      includeDrafts: true,
      preferRealtime: true,
      cacheKey: `admin_movies_${user.uid}`,
      onMovies: (list) => {
        setMoviesList(list);
        setLastSyncedAt(Date.now());
      },
      onFirebaseMovies: (list) => {
        firebaseMoviesRef.current = list;
      },
      onSourceChange: (src) => setActiveMoviesSource(src),
    });
  }, [user, isActiveAdmin]);

  useEffect(() => {
    if (!isSuperAdmin || !rtdb) return undefined;
    const unsubAdmins = onValue(
      ref(rtdb, 'admins'),
      (snap) => {
        const data = snap.val() || {};
        setAdminsList(Object.values(data));
      },
      () => {}
    );
    return () => unsubAdmins();
  }, [isSuperAdmin]);

  useEffect(() => {
    if (!isSuperAdmin || tab !== 'admins' || !rtdb) return undefined;
    const unsubUsers = onValue(
      ref(rtdb, 'users'),
      (snap) => {
        const data = snap.val() || {};
        setUsersList(Object.values(data));
      },
      () => {}
    );
    const logsQuery = query(
      ref(rtdb, 'admin_logs'),
      orderByKey(),
      limitToLast(100)
    );
    const unsubLogs = onValue(
      logsQuery,
      (snap) => {
        const data = snap.val() || {};
        const list = Object.entries(data)
          .map(([id, val]) => ({ id, ...val }))
          .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
        setAdminLogs(list);
      },
      () => {}
    );
    return () => {
      unsubUsers();
      unsubLogs();
    };
  }, [isSuperAdmin, tab]);

  useEffect(() => {
    if (!isActiveAdmin || !adminPermissions.canViewAnalytics || tab !== 'analytics') {
      return undefined;
    }

    let cancelled = false;
    fetchAnalyticsFromTurso()
      .then((stats) => {
        if (!cancelled && stats && Object.keys(stats).length > 0) {
          setTursoDailyStats(stats);
        }
      })
      .catch(() => {});

    if (!rtdb || !isRtdbHealthyNow()) {
      return () => {
        cancelled = true;
      };
    }

    const dailyQuery = query(
      ref(rtdb, 'analytics/daily'),
      orderByKey(),
      limitToLast(60)
    );
    const visitorsQuery = query(
      ref(rtdb, 'analytics/visitors'),
      orderByKey(),
      limitToLast(30)
    );
    const unsubDaily = onValue(
      dailyQuery,
      (snap) => {
        setDailyStats(snap.val() || {});
      },
      () => markRtdbDegraded()
    );
    const unsubVisitors = onValue(
      visitorsQuery,
      (snap) => {
        setVisitorsByDay(snap.val() || {});
      },
      () => markRtdbDegraded()
    );
    const unsubMovieStats = onValue(
      ref(rtdb, 'analytics/movies'),
      (snap) => {
        setMovieStats(snap.val() || {});
      },
      () => markRtdbDegraded()
    );
    return () => {
      cancelled = true;
      unsubDaily();
      unsubVisitors();
      unsubMovieStats();
    };
  }, [isActiveAdmin, adminPermissions.canViewAnalytics, tab]);

  const categories = useMemo(
    () => mergeCategories(customCategories),
    [customCategories]
  );

  const accessibleCategories = useMemo(() => {
    if (isSuperAdmin || adminPermissions.categoryAccess === 'all') {
      return categories;
    }
    const allowedSet = new Set(
      Array.isArray(adminPermissions.allowedCategories)
        ? adminPermissions.allowedCategories
        : []
    );
    return categories.filter((c) => allowedSet.has(c));
  }, [categories, isSuperAdmin, adminPermissions.categoryAccess, adminPermissions.allowedCategories]);

  const effectiveFormCategory = accessibleCategories.includes(movieForm.category)
    ? movieForm.category
    : accessibleCategories[0] || '';

  const {
    categoryCounts,
    movieStatsSummary,
    duplicateRemoteMovies,
    workingLinksSet,
  } = useMemo(() => {
    const counts = {};
    for (const c of categories) counts[c] = 0;

    let featuredCount = 0;
    let draftCount = 0;
    let missingLinksCount = 0;
    const bestByKey = new Map();
    const extras = [];
    const workingSet = new Set();

    for (const m of moviesList) {
      const cat = m.category || 'Uncategorized';
      counts[cat] = (counts[cat] || 0) + 1;
      if (m.featured) featuredCount++;
      if (m.status === 'draft') draftCount++;

      if (getMovieLinkStats(m).hasWorkingLinks) {
        workingSet.add(String(m.id));
      } else {
        missingLinksCount++;
      }

      const key = movieIdentityKey(m);
      const prev = bestByKey.get(key);
      if (!prev) {
        bestByKey.set(key, m);
      } else if (scoreMovieForKeep(m) > scoreMovieForKeep(prev)) {
        extras.push(prev);
        bestByKey.set(key, m);
      } else {
        extras.push(m);
      }
    }

    return {
      categoryCounts: counts,
      movieStatsSummary: {
        total: moviesList.length,
        featuredCount,
        draftCount,
        missingLinksCount,
      },
      duplicateRemoteMovies: extras,
      workingLinksSet: workingSet,
    };
  }, [categories, moviesList]);

  const filteredMovies = useMemo(() => {
    const q = movieSearch.trim().toLowerCase();
    const list = moviesList.filter((m) => {
      if (movieCategoryFilter !== 'All' && (m.category || '') !== movieCategoryFilter) {
        return false;
      }
      if (movieSort === 'missing_links' && workingLinksSet.has(String(m.id))) {
        return false;
      }
      if (movieSort === 'drafts' && m.status !== 'draft') return false;
      if (movieSort === 'featured' && !m.featured) return false;
      if (!q) return true;
      return (
        m.title?.toLowerCase().includes(q) ||
        m.fullTitle?.toLowerCase().includes(q) ||
        m.category?.toLowerCase().includes(q) ||
        m.audio?.toLowerCase().includes(q) ||
        String(m.year || '').includes(q) ||
        String(m.id || '').toLowerCase().includes(q)
      );
    });

    if (movieSort === 'title') {
      return [...list].sort((a, b) => (a.title || '').localeCompare(b.title || ''));
    }
    if (movieSort === 'year') {
      return [...list].sort((a, b) => Number(b.year || 0) - Number(a.year || 0));
    }
    if (movieSort === 'rating') {
      return [...list].sort((a, b) => Number(b.vote_average || 0) - Number(a.vote_average || 0));
    }
    return list;
  }, [moviesList, workingLinksSet, movieCategoryFilter, movieSearch, movieSort]);

  const mergedDailyStats = useMemo(() => {
    const merged = { ...tursoDailyStats };
    for (const [dateKey, row] of Object.entries(dailyStats)) {
      const prev = merged[dateKey] || {};
      merged[dateKey] = {
        date: dateKey,
        pageViews: Math.max(Number(prev.pageViews || 0), Number(row?.pageViews || 0)),
        movieViews: Math.max(Number(prev.movieViews || 0), Number(row?.movieViews || 0)),
        downloads: Math.max(Number(prev.downloads || 0), Number(row?.downloads || 0)),
        updatedAt: Math.max(Number(prev.updatedAt || 0), Number(row?.updatedAt || 0)),
      };
    }
    return merged;
  }, [dailyStats, tursoDailyStats]);

  const topAnalyticsMovies = useMemo(
    () =>
      Object.values(movieStats)
        .sort((a, b) => Number(b?.views || 0) - Number(a?.views || 0))
        .slice(0, 100),
    [movieStats]
  );

  const filteredAdmins = useMemo(() => {
    const q = adminSearch.trim().toLowerCase();
    if (!q) return adminsList;
    return adminsList.filter(
      (a) =>
        a.displayName?.toLowerCase().includes(q) ||
        a.email?.toLowerCase().includes(q) ||
        a.uid?.toLowerCase().includes(q) ||
        a.notes?.toLowerCase().includes(q)
    );
  }, [adminsList, adminSearch]);

  const filteredLogs = useMemo(() => {
    const q = logSearch.trim().toLowerCase();
    if (!q) return adminLogs;
    return adminLogs.filter(
      (l) =>
        l.action?.toLowerCase().includes(q) ||
        l.target?.toLowerCase().includes(q) ||
        l.actorEmail?.toLowerCase().includes(q)
    );
  }, [adminLogs, logSearch]);

  if (loading || adminLoading) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center">
        <div className="h-10 w-10 rounded-full border-4 border-red-600 border-t-transparent animate-spin" />
      </div>
    );
  }

  if (!isFirebaseConfigured) {
    return (
      <div className="max-w-lg mx-auto px-4 py-16">
        <div className="rounded-2xl bg-[#131722] border border-amber-500/40 p-6 sm:p-8 space-y-4 text-center">
          <div className="w-12 h-12 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400 grid place-items-center mx-auto">
            <ShieldAlert size={24} />
          </div>
          <h1 className="font-['Outfit',sans-serif] text-2xl font-bold text-white">
            Firebase Setup Required
          </h1>
          <p className="text-sm text-slate-300">
            Add your <code>VITE_FIREBASE_*</code> variables in Netlify Environment Variables (or local <code>.env</code>) and redeploy to activate Admin Portal.
          </p>
        </div>
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/login" replace state={{ from: location }} />;
  }

  const handleClaimSuperAdmin = async () => {
    setErrorMsg('');
    setStatusMsg('');
    try {
      await set(ref(rtdb, `admins/${user.uid}`), {
        uid: user.uid,
        email: user.email || '',
        displayName: user.displayName || user.email?.split('@')[0] || 'Super Admin',
        role: 'super_admin',
        active: true,
        addedBy: user.uid,
        createdAt: Date.now(),
      });
      setStatusMsg('Super Admin access activated!');
    } catch (err) {
      setErrorMsg(err.message || 'Could not claim Super Admin.');
    }
  };

  const handleCopyUid = () => {
    navigator.clipboard?.writeText(user.uid);
    setCopiedUid(true);
    setTimeout(() => setCopiedUid(false), 2000);
  };

  if (!isActiveAdmin) {
    const canBootstrapOwner = user.email?.toLowerCase() === 'myvideo9939@gmail.com';
    return (
      <div className="max-w-lg mx-auto px-4 py-16">
        <div className="rounded-2xl bg-[#131722] border border-white/10 p-6 sm:p-8 space-y-5 text-center">
          <div className="w-12 h-12 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400 grid place-items-center mx-auto">
            <ShieldAlert size={24} />
          </div>

          {canBootstrapOwner ? (
            <>
              <h1 className="font-['Outfit',sans-serif] text-2xl font-bold text-white">
                Activate Super Admin
              </h1>
              <p className="text-sm text-slate-300">
                Activate Super Admin access for <strong>{user.email}</strong> to manage movies and Sub-Admins.
              </p>
              {errorMsg && (
                <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg p-3">
                  {errorMsg}
                </div>
              )}
              <button
                type="button"
                onClick={handleClaimSuperAdmin}
                className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold text-sm cursor-pointer"
              >
                Claim Super Admin Access
              </button>
            </>
          ) : (
            <>
              <h1 className="font-['Outfit',sans-serif] text-2xl font-bold text-white">
                Admin Access Required
              </h1>
              <p className="text-sm text-slate-400">
                {adminProfile && !adminProfile.active
                  ? 'Your admin account is currently paused by the Super Admin.'
                  : 'Ask your Super Admin to grant you Sub-Admin access using your UID below:'}
              </p>
              <div className="flex items-center justify-between gap-2 bg-[#0b0d13] border border-white/10 rounded-xl px-3 py-2 text-xs text-slate-200">
                <span className="truncate">{user.uid}</span>
                <button
                  type="button"
                  onClick={handleCopyUid}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white/10 hover:bg-white/20 cursor-pointer shrink-0"
                >
                  {copiedUid ? <Check size={13} /> : <Copy size={13} />}
                  {copiedUid ? 'Copied' : 'Copy UID'}
                </button>
              </div>
              <button
                type="button"
                onClick={logout}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-white/10 hover:bg-white/20 text-sm text-white cursor-pointer"
              >
                <LogOut size={15} /> Sign Out
              </button>
            </>
          )}
        </div>
      </div>
    );
  }

  // Quality & Mirror handlers
  const addQualityBlock = () => {
    setMovieForm((prev) => ({
      ...prev,
      downloads: [...prev.downloads, createEmptyQuality('4K UHD', '5.5 GB')],
    }));
  };

  const removeQualityBlock = (qIndex) => {
    setMovieForm((prev) => ({
      ...prev,
      downloads: prev.downloads.filter((_, idx) => idx !== qIndex),
    }));
  };

  const updateQualityField = (qIndex, field, value) => {
    setMovieForm((prev) => ({
      ...prev,
      downloads: prev.downloads.map((q, idx) =>
        idx === qIndex ? { ...q, [field]: value } : q
      ),
    }));
  };

  const addMirrorToQuality = (qIndex) => {
    setMovieForm((prev) => ({
      ...prev,
      downloads: prev.downloads.map((q, idx) =>
        idx === qIndex
          ? {
              ...q,
              mirrors: [
                ...(q.mirrors || []),
                { label: `Mirror ${(q.mirrors?.length || 0) + 1}`, url: '' },
              ],
            }
          : q
      ),
    }));
  };

  const removeMirrorFromQuality = (qIndex, mIndex) => {
    setMovieForm((prev) => ({
      ...prev,
      downloads: prev.downloads.map((q, idx) =>
        idx === qIndex
          ? { ...q, mirrors: q.mirrors.filter((_, j) => j !== mIndex) }
          : q
      ),
    }));
  };

  const updateMirrorField = (qIndex, mIndex, field, value) => {
    setMovieForm((prev) => ({
      ...prev,
      downloads: prev.downloads.map((q, idx) =>
        idx === qIndex
          ? {
              ...q,
              mirrors: q.mirrors.map((m, j) =>
                j === mIndex ? { ...m, [field]: value } : m
              ),
            }
          : q
      ),
    }));
  };

  const logAdminAction = async (action, target) => {
    if (!user || !isRtdbHealthyNow()) return;
    try {
      await push(ref(rtdb, 'admin_logs'), {
        actorUid: user.uid,
        actorEmail: user.email || '',
        actorRole: isSuperAdmin ? 'super_admin' : 'sub_admin',
        action,
        target,
        timestamp: Date.now(),
      });
      await update(ref(rtdb, `admins/${user.uid}`), {
        lastActionAt: Date.now(),
      });
    } catch {
      // Non-fatal
    }
  };

  const upsertLocalMovies = (items = []) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const incomingMap = new Map(items.map((item) => [String(item.id), item]));
    setMoviesList((prev) => {
      const next = prev.map((m) => incomingMap.get(String(m.id)) || m);
      for (const [id, movie] of incomingMap.entries()) {
        if (!prev.some((p) => String(p.id) === id)) {
          next.unshift(movie);
        }
      }
      return next.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    });
  };

  const removeLocalMovieIds = (ids = []) => {
    if (!Array.isArray(ids) || ids.length === 0) return;
    const removedSet = new Set(ids.map(String));
    setMoviesList((prev) => prev.filter((m) => !removedSet.has(String(m.id))));
  };

  const buildFormFromMovie = (m, asCopy = false) => ({
    title: asCopy ? `${m.title || ''} (Copy)` : m.title || '',
    year: String(m.year || m.release_date?.slice(0, 4) || '2026'),
    category: m.category || accessibleCategories[0] || 'Bollywood',
    genresText: (m.genres || []).map((g) => g.name || g).join(', '),
    runtime: String(m.runtime || '2h 15m'),
    rating: String(m.vote_average || ''),
    imdbId: m.imdb_id || '',
    ratingSource: m.ratingSource || '',
    audio: m.audio || 'Dual Audio [Hindi + English]',
    director: m.director || '',
    castText: (m.castNames || []).join(', '),
    posterUrl: m.poster_path || '',
    backdropUrl: m.backdrop_path || '',
    screenshotsText: Array.isArray(m.screenshots) ? m.screenshots.join('\n') : '',
    trailerUrl: m.trailerUrl || '',
    overview: m.overview || '',
    featured: Boolean(m.featured),
    status: m.status || 'published',
    downloads:
      Array.isArray(m.downloads) && m.downloads.length > 0
        ? m.downloads
        : [createEmptyQuality('720p', '1.1 GB')],
  });

  const handleSaveMovie = async (e) => {
    e.preventDefault();
    const cleanTitle = sanitizeText(movieForm.title, 250);
    if (!cleanTitle) return;
    if (!adminPermissions.canAccessCategory(effectiveFormCategory)) {
      setErrorMsg(`You do not have category access for "${effectiveFormCategory}".`);
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');

    const cleanDownloads = sanitizeDownloads(
      movieForm.downloads.map((q) => ({
        quality: sanitizeText(q.quality, 40) || '720p',
        size: sanitizeText(q.size, 40) || '1.0 GB',
        codec: sanitizeText(q.codec, 60) || 'x264',
        mirrors: (q.mirrors || [])
          .map((m, idx) => ({
            label: sanitizeText(m.label, 80) || `Mirror ${idx + 1}`,
            url: sanitizeHttpUrl(m.url),
          }))
          .filter((m) => Boolean(m.url)),
      }))
    );

    const parsedYear = Math.min(2100, Math.max(1900, Number(movieForm.year) || 2026));
    const enteredRating = Number(movieForm.rating);
    let finalRating = enteredRating > 0 && enteredRating <= 10 ? Number(enteredRating.toFixed(1)) : 0;
    let finalRatingSource = movieForm.ratingSource || (finalRating > 0 ? 'Manual' : '');
    let finalImdbId = movieForm.imdbId || '';
    let finalTrailer =
      extractSafeYoutubeId(movieForm.trailerUrl) || sanitizeHttpUrl(movieForm.trailerUrl) || '';

    // Automatically fetch real online rating & trailer if rating was left blank or 0
    if (!(finalRating > 0)) {
      setStatusMsg(`Auto-fetching online IMDb rating for "${cleanTitle}"...`);
      const autoMeta = await resolveOnlineMovieMeta({
        title: cleanTitle,
        year: String(parsedYear),
        imdbId: finalImdbId,
      }).catch(() => null);

      if (autoMeta) {
        if (autoMeta.vote_average > 0) {
          finalRating = autoMeta.vote_average;
          finalRatingSource = autoMeta.ratingSource || 'IMDb';
        }
        if (autoMeta.imdb_id && !finalImdbId) finalImdbId = autoMeta.imdb_id;
        if (autoMeta.trailerKey && !finalTrailer) finalTrailer = autoMeta.trailerKey;
      }
    }

    const cleanPoster = sanitizePosterOrImageRef(movieForm.posterUrl);
    const cleanBackdrop = sanitizePosterOrImageRef(movieForm.backdropUrl) || cleanPoster;

    const payload = {
      ...(editingMovieId ? { id: editingMovieId } : {}),
      title: cleanTitle,
      release_date: `${parsedYear}-01-01`,
      year: parsedYear,
      category: sanitizeText(effectiveFormCategory, 80),
      genres: movieForm.genresText
        .split(',')
        .map((g, i) => ({ id: i + 1, name: sanitizeText(g, 40) }))
        .filter((g) => g.name),
      runtime: sanitizeText(movieForm.runtime, 40),
      vote_average: finalRating,
      ...(finalImdbId ? { imdb_id: finalImdbId } : {}),
      ...(finalRatingSource ? { ratingSource: finalRatingSource } : {}),
      audio: sanitizeText(movieForm.audio, 120) || 'Hindi',
      director: sanitizeText(movieForm.director, 120) || 'TBA',
      castNames: movieForm.castText
        .split(',')
        .map((c) => sanitizeText(c, 80))
        .filter(Boolean),
      poster_path: cleanPoster,
      backdrop_path: cleanBackdrop,
      screenshots: String(movieForm.screenshotsText || '')
        .split(/[\n,]+/)
        .map((s) => sanitizeHttpUrl(s))
        .filter(Boolean),
      trailerUrl: finalTrailer,
      overview: sanitizeText(movieForm.overview, 4000) || 'No overview added yet.',
      featured: Boolean(movieForm.featured),
      status: movieForm.status === 'draft' ? 'draft' : 'published',
      downloads: cleanDownloads,
      updatedBy: user.uid,
      updatedAt: Date.now(),
    };

    try {
      const ratingNote =
        finalRating > 0 ? ` (${finalRatingSource || 'IMDb'} ★ ${finalRating}/10)` : '';
      if (editingMovieId) {
        if (!adminPermissions.canEditMovies) {
          setErrorMsg('You do not have permission to edit movies.');
          setSaving(false);
          return;
        }
        const prevEntry =
          moviesList.find((m) => String(m.id) === String(editingMovieId)) || {};
        const fullEdited = { ...prevEntry, ...payload, id: editingMovieId };
        const { rtdbOk, tursoOk } = await writeSingleMovieWithFailover(
          editingMovieId,
          fullEdited,
          { patch: payload }
        );
        if (!rtdbOk && tursoOk) upsertLocalMovies([fullEdited]);
        await logAdminAction('Edited Movie', payload.title);
        setStatusMsg(
          !rtdbOk
            ? `Updated "${payload.title}"${ratingNote} in Turso (Firebase failover)!`
            : `Updated "${payload.title}"${ratingNote}${tursoOk ? ' (Firebase + Turso)' : ' in Firebase'}!`
        );
        setEditingMovieId(null);
      } else {
        if (!adminPermissions.canAddMovies) {
          setErrorMsg('You do not have permission to add movies.');
          setSaving(false);
          return;
        }
        const existingByKey = !editingMovieId
          ? moviesList.find((m) => movieIdentityKey(m) === movieIdentityKey(payload))
          : null;

        if (existingByKey) {
          if (!adminPermissions.canEditMovies) {
            setErrorMsg(`"${payload.title}" already exists and you lack edit permission.`);
            setSaving(false);
            return;
          }
          const fullUpdated = { ...existingByKey, ...payload, id: existingByKey.id };
          const { rtdbOk, tursoOk } = await writeSingleMovieWithFailover(
            existingByKey.id,
            fullUpdated,
            { patch: { ...payload, id: existingByKey.id } }
          );
          if (!rtdbOk && tursoOk) upsertLocalMovies([fullUpdated]);
          await logAdminAction('Updated Existing Movie (Deduplicated)', payload.title);
          setStatusMsg(
            `"${payload.title}" already existed — updated existing entry${ratingNote}${
              !rtdbOk ? ' in Turso (Firebase failover)' : tursoOk ? ' (Firebase + Turso)' : ''
            } instead of creating a duplicate!`
          );
        } else {
          const newId = rtdb
            ? push(ref(rtdb, 'custom_movies')).key
            : `turso_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
          const fullMovie = {
            ...payload,
            id: newId,
            createdBy: user.uid,
            createdAt: Date.now(),
          };
          const { rtdbOk, tursoOk } = await writeSingleMovieWithFailover(
            newId,
            fullMovie,
            { isNew: true }
          );
          if (!rtdbOk && tursoOk) upsertLocalMovies([fullMovie]);
          await logAdminAction('Published Movie', payload.title);
          setStatusMsg(
            !rtdbOk
              ? `Published "${payload.title}"${ratingNote} to Turso (Firebase failover)!`
              : `Published "${payload.title}"${ratingNote}${tursoOk ? ' (Firebase + Turso)' : ' live to Firebase'}!`
          );
        }
      }
      setMovieForm({
        ...INITIAL_MOVIE_FORM,
        category: accessibleCategories[0] || 'Bollywood',
      });
    } catch (err) {
      setErrorMsg(err.message || 'Failed to save movie.');
    } finally {
      setSaving(false);
    }
  };

  const handleEditMovie = (m) => {
    if (!adminPermissions.canAccessCategory(m.category)) {
      setErrorMsg(`You do not have access to edit "${m.category}" movies.`);
      return;
    }
    setEditingMovieId(m.id);
    setMovieForm(buildFormFromMovie(m, false));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleDuplicateMovie = (m) => {
    const targetCategory = adminPermissions.canAccessCategory(m.category)
      ? m.category
      : accessibleCategories[0] || 'Bollywood';
    setEditingMovieId(null);
    setMovieForm({ ...buildFormFromMovie(m, true), category: targetCategory });
    setStatusMsg(`Loaded copy of "${m.title}" into form — edit and publish.`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleToggleFeatured = async (m) => {
    if (!adminPermissions.canEditMovies || !adminPermissions.canAccessCategory(m.category)) {
      setErrorMsg('You do not have permission to feature movies in this category.');
      return;
    }
    try {
      const nextVal = !m.featured;
      const patch = {
        featured: nextVal,
        updatedBy: user.uid,
        updatedAt: Date.now(),
      };
      const fullMovie = { ...m, ...patch };
      const { rtdbOk, tursoOk } = await writeSingleMovieWithFailover(
        m.id,
        fullMovie,
        { patch }
      );
      if (!rtdbOk && tursoOk) upsertLocalMovies([fullMovie]);
      await logAdminAction(nextVal ? 'Featured Movie' : 'Unfeatured Movie', m.title);
      setStatusMsg(
        nextVal
          ? `"${m.title}" pinned as Featured Hero!${!rtdbOk ? ' (Turso failover)' : ''}`
          : `Removed Featured flag from "${m.title}".${!rtdbOk ? ' (Turso failover)' : ''}`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to update featured flag.');
    }
  };

  const handleDeleteMovie = async (movieId, title, category) => {
    if (!adminPermissions.canDeleteMovies || !adminPermissions.canAccessCategory(category)) {
      setErrorMsg('You do not have permission to delete this movie.');
      return;
    }
    try {
      const { rtdbFailed, tursoSuccess } = await deleteMovieIdsInBatches([movieId]);
      if (rtdbFailed && tursoSuccess > 0) removeLocalMovieIds([movieId]);
      await logAdminAction('Deleted Movie', title);
      setSelectedMovieIds((prev) => prev.filter((id) => id !== movieId));
      setStatusMsg(
        rtdbFailed
          ? `Deleted "${title}" from Turso (Firebase failover).`
          : `Deleted "${title}" from Firebase${tursoSuccess > 0 ? ' + Turso' : ''}.`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to delete movie.');
    }
  };

  const toggleSelectMovie = (movieId) => {
    setSelectedMovieIds((prev) =>
      prev.includes(movieId)
        ? prev.filter((id) => id !== movieId)
        : [...prev, movieId]
    );
  };

  const handleSelectAllFiltered = () => {
    const editableIds = filteredMovies
      .filter((m) => adminPermissions.canAccessCategory(m.category))
      .map((m) => m.id);
    const allSelected =
      editableIds.length > 0 && editableIds.every((id) => selectedMovieIds.includes(id));
    setSelectedMovieIds(allSelected ? [] : editableIds);
  };

  const handleBulkMoveCategory = async () => {
    const targetCat = bulkMoveCategory || accessibleCategories[0];
    if (!targetCat || selectedMovieIds.length === 0) return;
    if (!adminPermissions.canEditMovies || !adminPermissions.canAccessCategory(targetCat)) {
      setErrorMsg(`You do not have permission to move movies to "${targetCat}".`);
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const movable = moviesList.filter(
        (m) =>
          selectedMovieIds.includes(m.id) &&
          adminPermissions.canAccessCategory(m.category)
      );
      const now = Date.now();
      const updatedMovable = movable.map((m) => ({
        ...m,
        category: targetCat,
        updatedBy: user.uid,
        updatedAt: now,
      }));

      let rtdbOk = false;
      let lastError = null;
      if (isRtdbHealthyNow()) {
        try {
          for (let i = 0; i < movable.length; i += 25) {
            const chunk = movable.slice(i, i + 25);
            await Promise.all(
              chunk.map((m) =>
                update(ref(rtdb, `custom_movies/${m.id}`), {
                  category: targetCat,
                  updatedBy: user.uid,
                  updatedAt: now,
                })
              )
            );
          }
          rtdbOk = true;
        } catch (err) {
          markRtdbDegraded();
          lastError = err;
        }
      }

      const tursoAvailable = await probeTursoAvailability().catch(() => false);
      const tursoOk = tursoAvailable
        ? await syncMoviesBatchToTurso(updatedMovable).catch(() => false)
        : false;

      if (!rtdbOk && !tursoOk) {
        throw lastError || new Error('Bulk category move failed.');
      }
      if (!rtdbOk && tursoOk) upsertLocalMovies(updatedMovable);

      await logAdminAction(`Bulk Moved to ${targetCat}`, `${movable.length} movies`);
      setStatusMsg(
        !rtdbOk
          ? `Moved ${movable.length} movies to "${targetCat}" in Turso (Firebase failover).`
          : `Moved ${movable.length} movies to "${targetCat}"${tursoOk ? ' (Firebase + Turso)' : ''}.`
      );
      setSelectedMovieIds([]);
    } catch (err) {
      setErrorMsg(err.message || 'Bulk category move failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleBulkDeleteMovies = async () => {
    if (!adminPermissions.canDeleteMovies || selectedMovieIds.length === 0) {
      setErrorMsg('You do not have permission to delete selected movies.');
      return;
    }
    const deletable = moviesList.filter(
      (m) =>
        selectedMovieIds.includes(m.id) &&
        adminPermissions.canAccessCategory(m.category)
    );
    if (deletable.length === 0) return;
    if (!window.confirm(`Delete ${deletable.length} selected movies permanently?`)) {
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const deletableIds = deletable.map((m) => m.id);
      const { rtdbFailed, tursoSuccess } = await deleteMovieIdsInBatches(
        deletableIds,
        (done, total) => setStatusMsg(`Deleting movies: ${done} / ${total}...`)
      );
      if (rtdbFailed && tursoSuccess > 0) removeLocalMovieIds(deletableIds);
      await logAdminAction('Bulk Deleted Movies', `${deletable.length} movies`);
      setStatusMsg(
        rtdbFailed
          ? `Deleted ${deletable.length} movies from Turso (Firebase failover).`
          : `Deleted ${deletable.length} movies from Firebase${tursoSuccess > 0 ? ' + Turso' : ''}.`
      );
      setSelectedMovieIds([]);
    } catch (err) {
      setErrorMsg(err.message || 'Bulk delete failed.');
    } finally {
      setSaving(false);
    }
  };

  const resolveFirebaseBaselineMovies = async ({
    targetMovies = [],
    catalogMovies = [],
    categoryFilter = 'All',
  } = {}) => {
    if (Array.isArray(firebaseMoviesRef.current)) {
      clearRtdbDegraded();
      return { list: firebaseMoviesRef.current, rtdbReachable: true, rtdbError: '' };
    }
    if (!rtdb) {
      return {
        list: null,
        rtdbReachable: false,
        rtdbError: 'Firebase RTDB not configured',
      };
    }

    const withRaceTimeout = (promise, ms, msg) => {
      let tid = null;
      const tp = new Promise((_, reject) => {
        tid = setTimeout(() => reject(new Error(msg)), ms);
      });
      return Promise.race([promise, tp]).finally(() => {
        if (tid) clearTimeout(tid);
      });
    };

    // Fast targeted RTDB check for single-category / small batches (~300KB vs 18MB full catalog)
    if (targetMovies.length > 0 && (targetMovies.length <= 250 || (categoryFilter !== 'All' && targetMovies.length <= 2000))) {
      try {
        let shallowKeys = null;
        if (targetMovies.length > 250 || (categoryFilter && categoryFilter !== 'All')) {
          try {
            const dbUrl = String(rtdb.app?.options?.databaseURL || '')
              .trim()
              .replace(/\/$/, '');
            if (dbUrl) {
              setStatusMsg(`Scanning "${categoryFilter}" keys in Firebase RTDB...`);
              const idToken = auth?.currentUser
                ? await auth.currentUser.getIdToken().catch(() => '')
                : '';
              const acToken = appCheck
                ? await getToken(appCheck, false)
                    .then((r) => r?.token || '')
                    .catch(() => '')
                : '';
              const ctrl = new AbortController();
              const sTimer = setTimeout(() => ctrl.abort(), 18000);
              const shallowUrl = `${dbUrl}/custom_movies.json?shallow=true${
                idToken ? `&auth=${encodeURIComponent(idToken)}` : ''
              }`;
              const res = await fetch(shallowUrl, {
                signal: ctrl.signal,
                headers: acToken ? { 'X-Firebase-AppCheck': acToken } : {},
              }).finally(() => clearTimeout(sTimer));
              if (res.ok) {
                shallowKeys = Object.keys((await res.json()) || {});
              }
            }
          } catch {
            // Fall back to direct per-ID reads if shallow scan fails on small batches
          }
        }

        const shallowSet = shallowKeys ? new Set(shallowKeys) : null;
        const itemsToInspect = shallowSet
          ? targetMovies.filter((m) => shallowSet.has(String(m.id)))
          : targetMovies;

        const foundList = [];
        if (itemsToInspect.length > 0) {
          setStatusMsg(`Checking ${itemsToInspect.length} existing item(s) in Firebase RTDB...`);
          const batchSize = 35;
          for (let i = 0; i < itemsToInspect.length; i += batchSize) {
            const batch = itemsToInspect.slice(i, i + batchSize);
            const snaps = await withRaceTimeout(
              Promise.all(batch.map((m) => get(ref(rtdb, `custom_movies/${m.id}`)))),
              12000,
              'Firebase RTDB item check timed out'
            );
            snaps.forEach((snap, idx) => {
              const val = snap.val();
              if (val) foundList.push({ id: String(batch[idx].id), ...val });
            });
          }
        }

        if (shallowKeys && categoryFilter && categoryFilter !== 'All') {
          const incomingIds = new Set(targetMovies.map((m) => String(m.id)));
          const otherCatIds = new Set(
            catalogMovies
              .filter((m) => m.category && m.category !== categoryFilter)
              .map((m) => String(m.id))
          );
          const candidateKeys = shallowKeys
            .filter((k) => !incomingIds.has(k) && !otherCatIds.has(k))
            .slice(0, 1500);

          const catBatchSize = 50;
          for (let i = 0; i < candidateKeys.length; i += catBatchSize) {
            const kBatch = candidateKeys.slice(i, i + catBatchSize);
            const catSnaps = await withRaceTimeout(
              Promise.all(
                kBatch.map((k) => get(ref(rtdb, `custom_movies/${k}/category`)))
              ),
              10000,
              'Firebase category scan timed out'
            ).catch(() => null);
            if (!catSnaps) break;
            catSnaps.forEach((snap, idx) => {
              if (snap.val() === categoryFilter) {
                foundList.push({ id: kBatch[idx], category: categoryFilter });
              }
            });
          }
        }

        clearRtdbDegraded();
        return { list: foundList, rtdbReachable: true, rtdbError: '' };
      } catch (err) {
        markRtdbDegraded();
        return {
          list: null,
          rtdbReachable: false,
          rtdbError: err?.message || 'Firebase RTDB unreachable',
        };
      }
    }

    let timerId = null;
    let pollId = null;
    try {
      setStatusMsg('Reading Firebase RTDB catalog (may take 10–25s)...');
      const snapPromise = new Promise((resolve, reject) => {
        pollId = setInterval(() => {
          if (Array.isArray(firebaseMoviesRef.current)) {
            resolve({ fromRef: firebaseMoviesRef.current });
          }
        }, 300);
        timerId = setTimeout(
          () => reject(new Error('Firebase RTDB read timed out')),
          25000
        );
        get(ref(rtdb, 'custom_movies'))
          .then((snap) => resolve({ snap }))
          .catch(reject);
      });
      const result = await snapPromise;
      const list = result.fromRef
        ? result.fromRef
        : Object.entries(result.snap.val() || {}).map(([id, val]) => ({ id, ...val }));
      clearRtdbDegraded();
      firebaseMoviesRef.current = list;
      return { list, rtdbReachable: true, rtdbError: '' };
    } catch (err) {
      markRtdbDegraded();
      return {
        list: null,
        rtdbReachable: false,
        rtdbError: err?.message || 'Firebase RTDB unreachable',
      };
    } finally {
      if (timerId) clearTimeout(timerId);
      if (pollId) clearInterval(pollId);
    }
  };

  const writeMoviesBatchToFirebase = async (
    moviesArray,
    actionLabel,
    { replaceCategories = false, fbState: providedFbState = null } = {}
  ) => {
    const now = Date.now();
    const actor = user.uid;
    const uniqueIncoming = deduplicateMovies(moviesArray);
    const incomingIds = new Set(uniqueIncoming.map((m) => String(m.id)));
    const incomingCategories = new Set(
      uniqueIncoming.map((m) => String(m.category || '').trim()).filter(Boolean)
    );

    const fbState =
      providedFbState ||
      (await resolveFirebaseBaselineMovies({
        targetMovies: uniqueIncoming,
        catalogMovies: replaceCategories ? await loadCatalogMovies().catch(() => []) : [],
        categoryFilter:
          incomingCategories.size === 1 ? [...incomingCategories][0] : 'All',
      }));
    const compareMovies =
      fbState.rtdbReachable && Array.isArray(fbState.list) ? fbState.list : moviesList;

    const existingById = new Map(compareMovies.map((m) => [String(m.id), m]));
    const existingByKey = new Map();
    for (const m of compareMovies) {
      const k = movieIdentityKey(m);
      const existing = existingByKey.get(k);
      if (!existing || scoreMovieForKeep(m) > scoreMovieForKeep(existing)) {
        existingByKey.set(k, m);
      }
    }

    const tursoMetaByKey = new Map();
    for (const m of moviesList) {
      if (Number(m.vote_average) > 0 || m.imdb_id || m.trailerUrl) {
        tursoMetaByKey.set(movieIdentityKey(m), m);
      }
    }

    const toWrite = [];
    const staleIdsToDelete = [];
    let addedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (const incoming of uniqueIncoming) {
      const incomingKey = movieIdentityKey(incoming);
      const sameId = existingById.get(String(incoming.id));
      const sameKey = existingByKey.get(incomingKey);
      const prev =
        sameId && sameKey && String(sameId.id) !== String(sameKey.id)
          ? scoreMovieForKeep(sameKey) > scoreMovieForKeep(sameId)
            ? sameKey
            : sameId
          : sameId || sameKey || tursoMetaByKey.get(incomingKey);

      const cleanIncomingDownloads = sanitizeDownloads(incoming.downloads);
      const cleanPrevDownloads = prev ? sanitizeDownloads(prev.downloads) : [];
      const incomingStats = getMovieLinkStats({ downloads: cleanIncomingDownloads });
      const prevStats = prev
        ? getMovieLinkStats({ downloads: cleanPrevDownloads })
        : { hasWorkingLinks: false };

      const mergedDownloads = incomingStats.hasWorkingLinks
        ? cleanIncomingDownloads
        : prevStats.hasWorkingLinks
        ? cleanPrevDownloads
        : cleanIncomingDownloads;

      if (sameId) {
        const cleanSameIdDownloads = sanitizeDownloads(sameId.downloads);
        const hadFakeLinks = hasDownloadDiff(sameId.downloads || [], cleanSameIdDownloads);
        const needsRating = !(Number(sameId.vote_average) > 0) && Number(incoming.vote_average) > 0;
        const needsTrailer = !sameId.trailerUrl && Boolean(incoming.trailerUrl);
        const needsImdb = !sameId.imdb_id && Boolean(incoming.imdb_id);
        const needsSs =
          (!Array.isArray(sameId.screenshots) || sameId.screenshots.length === 0) &&
          Array.isArray(incoming.screenshots) &&
          incoming.screenshots.length > 0;
        const isNewer = Number(incoming.updatedAt || 0) > Number(sameId.updatedAt || 0);
        const linksChanged =
          hadFakeLinks || hasDownloadDiff(mergedDownloads, cleanSameIdDownloads);

        if (!needsRating && !needsTrailer && !needsImdb && !needsSs && !isNewer && !linksChanged) {
          skippedCount++;
          continue;
        }
        updatedCount++;
      } else if (sameKey) {
        updatedCount++;
        if (String(sameKey.id) !== String(incoming.id)) {
          staleIdsToDelete.push(String(sameKey.id));
        }
      } else {
        addedCount++;
      }

      toWrite.push({
        ...incoming,
        id: String(incoming.id),
        title: sanitizeText(incoming.title, 250),
        category: sanitizeText(incoming.category, 80),
        poster_path: sanitizePosterOrImageRef(incoming.poster_path || ''),
        backdrop_path: sanitizePosterOrImageRef(
          incoming.backdrop_path || incoming.poster_path || ''
        ),
        downloads: mergedDownloads,
        featured: Boolean(incoming.featured || prev?.featured),
        vote_average:
          Number(incoming.vote_average) > 0
            ? Number(Number(incoming.vote_average).toFixed(1))
            : Number(prev?.vote_average || 0),
        vote_count: Number(incoming.vote_count || prev?.vote_count || 0),
        ratingSource: incoming.ratingSource || prev?.ratingSource || '',
        imdb_id: incoming.imdb_id || prev?.imdb_id || '',
        trailerUrl: incoming.trailerUrl || prev?.trailerUrl || '',
        createdBy:
          prev?.createdBy && !String(prev.createdBy).includes('@')
            ? prev.createdBy
            : actor,
        createdAt: Number(prev?.createdAt || incoming.createdAt || now),
        updatedBy: actor,
        updatedAt: Math.max(Number(incoming.updatedAt || 0), now),
      });
    }

    if (replaceCategories && (adminPermissions.canDeleteMovies || isSuperAdmin)) {
      const staleSet = new Set(staleIdsToDelete);
      for (const existingMovie of compareMovies) {
        const existingId = String(existingMovie.id);
        if (
          incomingCategories.has(String(existingMovie.category || '').trim()) &&
          !incomingIds.has(existingId) &&
          !staleSet.has(existingId) &&
          adminPermissions.canAccessCategory(existingMovie.category)
        ) {
          staleSet.add(existingId);
          staleIdsToDelete.push(existingId);
        }
      }
    }

    let autoRatedCount = 0;
    let finalToWrite = toWrite;
    if (toWrite.some((m) => !(Number(m.vote_average) > 0))) {
      const enriched = await enrichMoviesWithRatings(toWrite, {
        concurrency: 15,
        onProgress: (done, total, found) => {
          setStatusMsg(
            `Auto-fetching online ratings: ${done} / ${total} (${found} found)...`
          );
        },
      });
      finalToWrite = enriched.movies;
      autoRatedCount = enriched.ratedCount;
    }

    const batchSize = 25;
    let rtdbSavedCount = 0;
    let rtdbFailed = !fbState.rtdbReachable;
    let lastRtdbError = fbState.rtdbError ? new Error(fbState.rtdbError) : null;

    if (finalToWrite.length > 0 && fbState.rtdbReachable && isRtdbHealthyNow()) {
      for (let i = 0; i < finalToWrite.length; i += batchSize) {
        const batch = finalToWrite.slice(i, i + batchSize);
        try {
          await Promise.all(
            batch.map((movie) => set(ref(rtdb, `custom_movies/${movie.id}`), movie))
          );
          rtdbSavedCount += batch.length;
          setStatusMsg(
            `Syncing ${rtdbSavedCount} / ${finalToWrite.length} new/updated movies to Firebase...`
          );
        } catch (err) {
          markRtdbDegraded();
          rtdbFailed = true;
          lastRtdbError = err;
          break;
        }
      }
    } else if (finalToWrite.length > 0 && !rtdbFailed) {
      rtdbFailed = true;
    }

    const tursoReadyNow = await probeTursoAvailability().catch(() => false);
    let tursoSynced = false;
    if (tursoReadyNow && finalToWrite.length > 0) {
      tursoSynced = await syncMoviesBatchToTurso(finalToWrite, (done, total) => {
        setStatusMsg(
          rtdbFailed
            ? `Firebase limit/offline — failover saving ${done} / ${total} movies to Turso...`
            : `Mirroring ${done} / ${total} new/updated movies to Turso...`
        );
      }).catch(() => false);
    }

    if (finalToWrite.length > 0 && rtdbSavedCount === 0 && !tursoSynced) {
      throw lastRtdbError || new Error('Failed to sync movies to Firebase and Turso.');
    }

    const deleteRes = await deleteMovieIdsInBatches(staleIdsToDelete);
    if (deleteRes.rtdbFailed) {
      rtdbFailed = true;
    }
    if (!rtdbFailed && Array.isArray(firebaseMoviesRef.current)) {
      const deletedSet = new Set(staleIdsToDelete.map(String));
      const writtenMap = new Map(finalToWrite.map((m) => [String(m.id), m]));
      const nextFb = firebaseMoviesRef.current
        .filter((m) => !deletedSet.has(String(m.id)))
        .map((m) => writtenMap.get(String(m.id)) || m);
      for (const m of finalToWrite) {
        if (!firebaseMoviesRef.current.some((old) => String(old.id) === String(m.id))) {
          nextFb.unshift(m);
        }
      }
      firebaseMoviesRef.current = nextFb;
    }
    if (rtdbFailed && tursoSynced) upsertLocalMovies(finalToWrite);
    if (deleteRes.rtdbFailed && deleteRes.tursoSuccess > 0) {
      removeLocalMovieIds(staleIdsToDelete);
    }

    await logAdminAction(
      actionLabel,
      `+${addedCount} new, ${updatedCount} updated, ${skippedCount} skipped, ${autoRatedCount} auto-rated, ${staleIdsToDelete.length} replaced${rtdbFailed ? ' (Turso failover)' : ''}`
    );
    return {
      addedCount,
      updatedCount,
      skippedCount,
      autoRatedCount,
      cleanedCount: staleIdsToDelete.length,
      rtdbFailed,
      rtdbError: lastRtdbError?.message || fbState.rtdbError || '',
      tursoSynced,
    };
  };

  const handleCleanDuplicates = async () => {
    if (!adminPermissions.canDeleteMovies && !isSuperAdmin) {
      setErrorMsg('You do not have permission to delete duplicate movies.');
      return;
    }

    const groupsByKey = new Map();
    for (const m of moviesList) {
      const k = movieIdentityKey(m);
      if (!groupsByKey.has(k)) groupsByKey.set(k, []);
      groupsByKey.get(k).push(m);
    }

    const dupGroups = [];
    for (const group of groupsByKey.values()) {
      if (group.length > 1 && group.some((m) => adminPermissions.canAccessCategory(m.category))) {
        dupGroups.push(group);
      }
    }

    if (dupGroups.length === 0) {
      setStatusMsg('No duplicate movies found in Firebase!');
      return;
    }

    setSaving(true);
    setErrorMsg('');
    setStatusMsg('Checking working download links on duplicate movies...');

    try {
      const toProbe = [];
      for (const group of dupGroups) {
        for (const m of group) {
          if (getMovieLinkStats(m).directMirrors > 0) {
            toProbe.push(m);
          }
        }
      }

      const probeResults = new Map();
      const probeBatchSize = 15;
      for (let i = 0; i < toProbe.length; i += probeBatchSize) {
        const batch = toProbe.slice(i, i + probeBatchSize);
        await Promise.all(
          batch.map(async (m) => {
            const res = await probeMovieDirectLinks(m);
            probeResults.set(String(m.id), res);
          })
        );
        const checked = Math.min(i + batch.length, toProbe.length);
        setStatusMsg(`Checking working links: ${checked} / ${toProbe.length}...`);
      }

      const deletable = [];
      let noLinksOrBrokenCount = 0;
      let redundantWorkingCount = 0;

      for (const group of dupGroups) {
        const sorted = [...group].sort((a, b) => {
          const scoreB = scoreMovieForKeep(b, probeResults.get(String(b.id)) || null);
          const scoreA = scoreMovieForKeep(a, probeResults.get(String(a.id)) || null);
          return scoreB - scoreA;
        });

        for (const candidate of sorted.slice(1)) {
          if (!adminPermissions.canAccessCategory(candidate.category)) continue;
          const stats = getMovieLinkStats(candidate);
          const live = probeResults.get(String(candidate.id));
          const remainingUntested = Math.max(
            0,
            stats.validMirrors - (live?.verifiedBroken || 0) - (live?.verifiedWorking || 0)
          );
          const isWorkingCopy =
            stats.hasWorkingLinks && ((live?.verifiedWorking || 0) > 0 || remainingUntested > 0);

          if (!isWorkingCopy) {
            noLinksOrBrokenCount++;
          } else {
            redundantWorkingCount++;
          }
          deletable.push(candidate);
        }
      }

      if (deletable.length === 0) {
        setStatusMsg('No accessible duplicate movies to remove.');
        return;
      }

      setStatusMsg('');
      const confirmLines = [
        `Found ${deletable.length} duplicate entries across ${dupGroups.length} movies:`,
        `• ${noLinksOrBrokenCount} without working/downloadable links (will be deleted)`,
      ];
      if (redundantWorkingCount > 0) {
        confirmLines.push(
          `• ${redundantWorkingCount} redundant duplicate copies where a better working copy is kept`
        );
      }
      confirmLines.push('', 'Movies with working download links will be kept. Continue?');

      if (!window.confirm(confirmLines.join('\n'))) {
        return;
      }

      const { rtdbFailed, tursoSuccess } = await deleteMovieIdsInBatches(
        deletable.map((m) => m.id),
        (done, total) => setStatusMsg(`Cleaning duplicates: ${done} / ${total}...`)
      );
      if (rtdbFailed && tursoSuccess > 0) {
        removeLocalMovieIds(deletable.map((m) => m.id));
      }

      await logAdminAction(
        'Cleaned Duplicate Movies',
        `${deletable.length} removed (${noLinksOrBrokenCount} no-link/broken, ${redundantWorkingCount} redundant)`
      );
      setStatusMsg(
        `Removed ${deletable.length} duplicates (${noLinksOrBrokenCount} without working links)${
          rtdbFailed ? ' via Turso failover' : ''
        }. Working-link movies were kept!`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to clean duplicates.');
    } finally {
      setSaving(false);
    }
  };

  const handleSyncCatalogToFirebase = async (categoryOnly = false) => {
    if (!adminPermissions.canAddMovies && !isSuperAdmin) {
      setErrorMsg('You do not have permission to add movies to Firebase.');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('Loading local catalog database...');
    try {
      const catalogMovies = await loadCatalogMovies();
      const targetMovies = catalogMovies.filter((m) => {
        if (categoryOnly && movieCategoryFilter !== 'All' && m.category !== movieCategoryFilter) {
          return false;
        }
        return adminPermissions.canAccessCategory(m.category);
      });
      if (targetMovies.length === 0) {
        setErrorMsg('No local catalog movies match your category filter or permissions.');
        setStatusMsg('');
        return;
      }

      const fbState = await resolveFirebaseBaselineMovies({
        targetMovies,
        catalogMovies,
        categoryFilter: categoryOnly ? movieCategoryFilter : 'All',
      });
      const checkList =
        fbState.rtdbReachable && Array.isArray(fbState.list) ? fbState.list : moviesList;

      let replaceCategoryFlag = false;
      if (
        categoryOnly &&
        movieCategoryFilter !== 'All' &&
        (adminPermissions.canDeleteMovies || isSuperAdmin)
      ) {
        const targetIds = new Set(targetMovies.map((m) => String(m.id)));
        const obsoleteCount = checkList.filter(
          (m) => m.category === movieCategoryFilter && !targetIds.has(String(m.id))
        ).length;
        if (obsoleteCount > 0) {
          const ok = window.confirm(
            `Found ${obsoleteCount} old item(s) in "${movieCategoryFilter}" not in the updated catalog. Replace "${movieCategoryFilter}" completely (sync ${targetMovies.length} updated & remove ${obsoleteCount} old)?`
          );
          if (!ok) {
            setStatusMsg('');
            return;
          }
          replaceCategoryFlag = true;
        }
      }

      const summary = await writeMoviesBatchToFirebase(
        targetMovies,
        categoryOnly && movieCategoryFilter !== 'All'
          ? `Synced ${movieCategoryFilter} Catalog to Firebase`
          : 'Synced Local Catalog to Firebase',
        { replaceCategories: replaceCategoryFlag, fbState }
      );
      const targetDesc = summary.rtdbFailed
        ? `Turso Failover${summary.rtdbError ? ` (${summary.rtdbError})` : ''}`
        : summary.tursoSynced
        ? 'Firebase + Turso'
        : 'Firebase';
      setStatusMsg(
        `${targetDesc} Sync Complete: ${summary.addedCount} added, ${summary.updatedCount} updated, ${summary.skippedCount} already up-to-date${
          summary.autoRatedCount > 0 ? `, ${summary.autoRatedCount} auto-rated` : ''
        }${summary.cleanedCount > 0 ? `, ${summary.cleanedCount} old items replaced` : ''}!`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to sync catalog to Firebase.');
    } finally {
      setSaving(false);
    }
  };

  const handleImportJsonFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!adminPermissions.canAddMovies && !isSuperAdmin) {
      setErrorMsg('You do not have permission to import movies.');
      return;
    }
    if (importReplaceCategory && !adminPermissions.canDeleteMovies && !isSuperAdmin) {
      setErrorMsg('You do not have delete permission to replace an entire category.');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const text = await file.text();
      const parsed = safeJsonParse(text, 30 * 1024 * 1024);
      const converted = convertUploadedJsonToMovies(parsed, importCategory);
      const allowedMovies = converted.filter((m) =>
        adminPermissions.canAccessCategory(m.category)
      );
      if (allowedMovies.length === 0) {
        setErrorMsg(
          'No movies in this JSON matched your allowed categories.'
        );
        setSaving(false);
        return;
      }
      if (importReplaceCategory) {
        const targetCats = [...new Set(allowedMovies.map((m) => m.category))];
        const ok = window.confirm(
          `Replace ALL old movies in [${targetCats.join(', ')}] with the ${allowedMovies.length} movies from "${sanitizeText(file.name, 80)}"? Old items in that category not in this file will be removed.`
        );
        if (!ok) {
          setSaving(false);
          return;
        }
      }
      const summary = await writeMoviesBatchToFirebase(
        allowedMovies,
        `Imported JSON (${sanitizeText(file.name, 80)})`,
        { replaceCategories: importReplaceCategory }
      );
      setStatusMsg(
        `${summary.rtdbFailed ? 'Turso Failover — ' : ''}Imported "${sanitizeText(file.name, 80)}": ${summary.addedCount} new added, ${summary.updatedCount} updated, ${summary.skippedCount} skipped${
          summary.autoRatedCount > 0 ? `, ${summary.autoRatedCount} auto-rated` : ''
        }${summary.cleanedCount > 0 ? `, ${summary.cleanedCount} old items replaced` : ''}${summary.rtdbFailed && summary.rtdbError ? ` (Firebase: ${summary.rtdbError})` : ''}!`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to import JSON file.');
    } finally {
      setSaving(false);
    }
  };

  const handleExportMoviesJson = () => {
    const dataStr = JSON.stringify(filteredMovies, null, 2);
    const blob = new Blob([dataStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `filmyhub-${movieCategoryFilter.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-movies.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleAddCustomCategory = async (e) => {
    e.preventDefault();
    const name = sanitizeText(newCategoryName, 80);
    if (!isSuperAdmin || !name) return;
    if (categories.some((c) => c.toLowerCase() === name.toLowerCase())) {
      setErrorMsg(`Category "${name}" already exists.`);
      return;
    }
    try {
      const nextCustom = [...customCategories, name];
      await set(ref(rtdb, 'settings/categories'), nextCustom);
      await logAdminAction('Added Category', name);
      setNewCategoryName('');
      setStatusMsg(`Added category "${name}"!`);
    } catch (err) {
      setErrorMsg(err.message || 'Failed to add category.');
    }
  };

  const handleRemoveCustomCategory = async (catName) => {
    if (!isSuperAdmin || DEFAULT_CATEGORIES.includes(catName)) return;
    try {
      const nextCustom = customCategories.filter((c) => c !== catName);
      await set(ref(rtdb, 'settings/categories'), nextCustom);
      await logAdminAction('Removed Category', catName);
      if (movieCategoryFilter === catName) setMovieCategoryFilter('All');
      setStatusMsg(`Removed custom category "${catName}".`);
    } catch (err) {
      setErrorMsg(err.message || 'Failed to remove category.');
    }
  };

  const handleFetchSingleImdb = async () => {
    const cleanTitle = sanitizeText(movieForm.title, 250);
    if (!cleanTitle) {
      setErrorMsg('Enter Movie Title first to fetch online rating.');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const meta = await resolveOnlineMovieMeta({
        title: cleanTitle,
        year: movieForm.year.trim(),
        imdbId: movieForm.imdbId || '',
      });
      if (!meta || (!(meta.vote_average > 0) && !meta.trailerKey && !meta.imdb_id)) {
        setErrorMsg(`No IMDb/TMDB match found for "${cleanTitle}".`);
      } else {
        setMovieForm((prev) => ({
          ...prev,
          rating: meta.vote_average > 0 ? String(meta.vote_average) : prev.rating,
          imdbId: meta.imdb_id || prev.imdbId || '',
          ratingSource: meta.vote_average > 0 ? meta.ratingSource || 'IMDb' : prev.ratingSource || '',
          trailerUrl: prev.trailerUrl || meta.trailerKey || '',
        }));
        setStatusMsg(
          `Fetched ${meta.ratingSource || 'IMDb'}: ${
            meta.vote_average > 0 ? `${meta.vote_average}/10` : 'No score'
          }${meta.imdb_id ? ` (${meta.imdb_id})` : ''}${meta.trailerKey ? ' + Trailer' : ''}!`
        );
      }
    } catch (err) {
      setErrorMsg(err.message || 'Failed to fetch online movie data.');
    } finally {
      setSaving(false);
    }
  };

  const handleEnrichFirebaseRatings = async () => {
    if (!adminPermissions.canEditMovies && !isSuperAdmin) {
      setErrorMsg('You do not have permission to update movie ratings in Firebase.');
      return;
    }
    const targets = filteredMovies.filter(
      (m) => !(Number(m.vote_average) > 0) && adminPermissions.canAccessCategory(m.category)
    );
    if (targets.length === 0) {
      setStatusMsg('All filtered movies already have ratings saved!');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    let updatedCount = 0;
    let rtdbFailedAny = false;
    let tursoSavedAny = false;
    try {
      const tursoReadyNow = await probeTursoAvailability().catch(() => false);
      const batchSize = 15;
      for (let i = 0; i < targets.length; i += batchSize) {
        const batch = targets.slice(i, i + batchSize);
        const patchedBatch = [];

        await Promise.all(
          batch.map(async (m) => {
            const meta = await resolveOnlineMovieMeta({
              title: m.title,
              year: m.year ? String(m.year) : '',
              imdbId: m.imdb_id || '',
            });
            if (!meta || (!(meta.vote_average > 0) && !meta.trailerKey && !meta.imdb_id)) return;
            const patch = {};
            if (meta.vote_average > 0) {
              patch.vote_average = meta.vote_average;
              patch.ratingSource = meta.ratingSource || 'IMDb';
              if (meta.vote_count > 0) patch.vote_count = meta.vote_count;
              updatedCount++;
            }
            if (meta.imdb_id && !m.imdb_id) patch.imdb_id = meta.imdb_id;
            if (meta.trailerKey && !m.trailerUrl) patch.trailerUrl = meta.trailerKey;
            if (Object.keys(patch).length > 0) {
              patch.updatedAt = Date.now();
              patchedBatch.push({ ...m, ...patch });
            }
          })
        );

        if (patchedBatch.length > 0) {
          let batchRtdbOk = false;
          let lastErr = null;
          if (isRtdbHealthyNow()) {
            try {
              await Promise.all(
                patchedBatch.map((movie) =>
                  set(ref(rtdb, `custom_movies/${movie.id}`), movie)
                )
              );
              batchRtdbOk = true;
            } catch (err) {
              markRtdbDegraded();
              rtdbFailedAny = true;
              lastErr = err;
            }
          } else {
            rtdbFailedAny = true;
          }

          const batchTursoOk = tursoReadyNow
            ? await syncMoviesBatchToTurso(patchedBatch).catch(() => false)
            : false;
          if (batchTursoOk) tursoSavedAny = true;

          if (!batchRtdbOk && !batchTursoOk) {
            throw lastErr || new Error('Failed to save ratings to Firebase or Turso.');
          }
          if (!batchRtdbOk && batchTursoOk) {
            upsertLocalMovies(patchedBatch);
          }
        }

        const done = Math.min(i + batch.length, targets.length);
        setStatusMsg(
          `Fetching IMDb ratings: ${done} / ${targets.length} checked (${updatedCount} saved)...`
        );
      }
      await logAdminAction('Enriched IMDb Ratings', `${updatedCount} movies`);
      setStatusMsg(
        rtdbFailedAny && tursoSavedAny
          ? `Saved ${updatedCount} real IMDb ratings into Turso (Firebase failover)!`
          : `Saved ${updatedCount} real IMDb ratings into Firebase${tursoSavedAny ? ' + Turso' : ''}!`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to enrich Firebase ratings.');
    } finally {
      setSaving(false);
    }
  };

  const handleSyncBothDatabases = async () => {
    if (!adminPermissions.canAddMovies && !isSuperAdmin) {
      setErrorMsg('You do not have permission to sync movies.');
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('Loading local catalog database...');
    try {
      const catalogMovies = await loadCatalogMovies();
      const targetMovies = catalogMovies.filter((m) => {
        if (movieCategoryFilter !== 'All' && m.category !== movieCategoryFilter) {
          return false;
        }
        return adminPermissions.canAccessCategory(m.category);
      });
      if (targetMovies.length === 0) {
        setErrorMsg('No catalog movies match your current category filter or permissions.');
        setStatusMsg('');
        return;
      }
      const fbState = await resolveFirebaseBaselineMovies({
        targetMovies,
        catalogMovies,
        categoryFilter: movieCategoryFilter,
      });
      const checkList =
        fbState.rtdbReachable && Array.isArray(fbState.list) ? fbState.list : moviesList;
      let replaceCategoryFlag = false;
      if (
        movieCategoryFilter !== 'All' &&
        (adminPermissions.canDeleteMovies || isSuperAdmin)
      ) {
        const targetIds = new Set(targetMovies.map((m) => String(m.id)));
        const obsoleteCount = checkList.filter(
          (m) => m.category === movieCategoryFilter && !targetIds.has(String(m.id))
        ).length;
        if (obsoleteCount > 0) {
          const ok = window.confirm(
            `Found ${obsoleteCount} old item(s) in "${movieCategoryFilter}" not in the updated catalog. Replace "${movieCategoryFilter}" in both databases?`
          );
          if (!ok) {
            setStatusMsg('');
            return;
          }
          replaceCategoryFlag = true;
        }
      }

      const summary = await writeMoviesBatchToFirebase(
        targetMovies,
        movieCategoryFilter !== 'All'
          ? `Synced ${movieCategoryFilter} to Firebase + Turso`
          : 'Synced Full Catalog to Firebase + Turso',
        { replaceCategories: replaceCategoryFlag, fbState }
      );
      const tursoAvailable = await probeTursoAvailability().catch(() => false);
      setTursoReady(Boolean(tursoAvailable));

      let fullTursoSynced = summary.tursoSynced && summary.skippedCount === 0;
      if (tursoAvailable && !fullTursoSynced) {
        fullTursoSynced = await syncMoviesBatchToTurso(targetMovies, (done, total) => {
          setStatusMsg(`Syncing ${done} / ${total} movies to Turso...`);
        }).catch(() => false);
      }

      if (tursoAvailable && fullTursoSynced) {
        setStatusMsg(
          summary.rtdbFailed
            ? `Synced ${targetMovies.length} movies to Turso (Firebase unavailable${summary.rtdbError ? `: ${summary.rtdbError}` : ' / limit failover'})!`
            : `Synced Firebase (+${summary.addedCount} new, ${summary.updatedCount} updated, ${summary.skippedCount} skipped${
                summary.autoRatedCount > 0 ? `, ${summary.autoRatedCount} auto-rated` : ''
              }${summary.cleanedCount > 0 ? `, ${summary.cleanedCount} duplicates replaced` : ''}) & Turso (${targetMovies.length} movies)!`
        );
      } else {
        setStatusMsg(
          summary.rtdbFailed
            ? `Turso Failover (${summary.rtdbError || 'Firebase RTDB unavailable'})`
            : `Synced Firebase (+${summary.addedCount} new, ${summary.updatedCount} updated, ${summary.skippedCount} skipped${
                summary.autoRatedCount > 0 ? `, ${summary.autoRatedCount} auto-rated` : ''
              }${summary.cleanedCount > 0 ? `, ${summary.cleanedCount} duplicates replaced` : ''})!`
        );
      }
    } catch (err) {
      setErrorMsg(err.message || 'Dual database sync failed.');
    } finally {
      setSaving(false);
    }
  };

  const handleSyncAllToTurso = async () => {
    const tursoAvailable = await probeTursoAvailability().catch(() => false);
    setTursoReady(Boolean(tursoAvailable));
    if (!tursoAvailable) {
      setErrorMsg(
        'Turso proxy (/api/turso) is not configured yet. Add TURSO_DATABASE_URL and TURSO_AUTH_TOKEN on Netlify, or run "npm run sync-turso" locally.'
      );
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('Loading local catalog database...');
    try {
      const catalogMovies = await loadCatalogMovies();
      const allToSync = mergeWithCatalog(moviesList, catalogMovies).filter((m) =>
        movieCategoryFilter === 'All' ? true : m.category === movieCategoryFilter
      );
      if (allToSync.length === 0) {
        setErrorMsg('No movies found to sync to Turso.');
        setStatusMsg('');
        return;
      }
      const ok = await syncMoviesBatchToTurso(allToSync, (done, total) => {
        setStatusMsg(`Syncing ${done} / ${total} movies to Turso...`);
      });
      if (!ok) {
        throw new Error('Turso sync returned an incomplete response.');
      }
      setStatusMsg(`Synced ${allToSync.length} movies to Turso edge database!`);
    } catch (err) {
      setErrorMsg(err.message || 'Turso sync failed.');
    } finally {
      setSaving(false);
    }
  };

  // Super Admin actions
  const handleGrantAdmin = async (e) => {
    e.preventDefault();
    const cleanUid = sanitizeText(newAdminUid, 128);
    if (!isSuperAdmin || !cleanUid) return;
    if (!isValidFirebaseUid(cleanUid)) {
      setErrorMsg('Please enter a valid Firebase UID (10-128 alphanumeric/-/_ characters).');
      return;
    }
    const targetEmail = sanitizeText(newAdminEmail, 160).toLowerCase();
    if (targetEmail && !isValidEmail(targetEmail)) {
      setErrorMsg('Please enter a valid admin email address.');
      return;
    }
    if (
      newAdminRole === 'sub_admin' &&
      newAdminCategoryAccess === 'specific' &&
      !Object.values(newAdminAllowedCategories).some(Boolean)
    ) {
      setErrorMsg('Select at least one category for category-wise Sub-Admin access.');
      return;
    }
    setErrorMsg('');
    setStatusMsg('');
    try {
      const catAccess = newAdminRole === 'super_admin' ? 'all' : newAdminCategoryAccess;
      await set(ref(rtdb, `admins/${cleanUid}`), {
        uid: cleanUid,
        email: targetEmail,
        displayName: sanitizeText(newAdminName || targetEmail || 'Sub-Admin', 120),
        phone: sanitizeText(newAdminPhone, 40),
        notes: sanitizeText(newAdminNotes, 300),
        role: newAdminRole === 'super_admin' ? 'super_admin' : 'sub_admin',
        active: true,
        categoryAccess: catAccess,
        allowedCategories: catAccess === 'specific' ? newAdminAllowedCategories : {},
        permissions:
          newAdminRole === 'super_admin'
            ? {
                canAddMovies: true,
                canEditMovies: true,
                canDeleteMovies: true,
                canViewAnalytics: true,
              }
            : newAdminPerms,
        addedBy: user.uid,
        addedByEmail: user.email || '',
        createdAt: Date.now(),
      });
      await logAdminAction(
        `Granted ${newAdminRole} (${catAccess})`,
        targetEmail || newAdminUid.trim()
      );
      setStatusMsg(`Granted ${newAdminRole.replace('_', ' ')} access!`);
      setNewAdminUid('');
      setNewAdminEmail('');
      setNewAdminName('');
      setNewAdminPhone('');
      setNewAdminNotes('');
      setNewAdminCategoryAccess('all');
      setNewAdminAllowedCategories({});
    } catch (err) {
      setErrorMsg(err.message || 'Failed to grant admin access.');
    }
  };

  const handleToggleAdminActive = async (adm) => {
    if (!isSuperAdmin || adm.uid === user.uid) return;
    await update(ref(rtdb, `admins/${adm.uid}`), { active: !adm.active });
    await logAdminAction(
      adm.active ? 'Paused Admin' : 'Activated Admin',
      adm.email || adm.uid
    );
  };

  const handleToggleSubAdminPerm = async (adm, permKey) => {
    if (!isSuperAdmin || adm.uid === user.uid || adm.role === 'super_admin') return;
    const current = adm.permissions || {
      canAddMovies: true,
      canEditMovies: true,
      canDeleteMovies: false,
      canViewAnalytics: true,
    };
    const updatedVal = !current[permKey];
    await update(ref(rtdb, `admins/${adm.uid}/permissions`), {
      [permKey]: updatedVal,
    });
    await logAdminAction(`Updated ${permKey}=${updatedVal}`, adm.email || adm.uid);
  };

  const handleToggleAdminCategoryMode = async (adm) => {
    if (!isSuperAdmin || adm.uid === user.uid || adm.role === 'super_admin') return;
    const nextMode = adm.categoryAccess === 'specific' ? 'all' : 'specific';
    const patch = { categoryAccess: nextMode };
    if (nextMode === 'specific' && !Object.values(adm.allowedCategories || {}).some(Boolean)) {
      patch.allowedCategories = { [categories[0] || 'Bollywood']: true };
    }
    await update(ref(rtdb, `admins/${adm.uid}`), patch);
    await logAdminAction(`Category Access -> ${nextMode}`, adm.email || adm.uid);
  };

  const handleToggleAdminCategoryItem = async (adm, catName) => {
    if (!isSuperAdmin || adm.uid === user.uid || adm.role === 'super_admin') return;
    const currentVal = Boolean(adm.allowedCategories?.[catName]);
    await update(ref(rtdb, `admins/${adm.uid}`), {
      categoryAccess: 'specific',
    });
    await update(ref(rtdb, `admins/${adm.uid}/allowedCategories`), {
      [catName]: !currentVal,
    });
    await logAdminAction(
      `Category ${catName}=${!currentVal}`,
      adm.email || adm.uid
    );
  };

  const handleChangeAdminRole = async (adm) => {
    if (!isSuperAdmin || adm.uid === user.uid) return;
    const nextRole = adm.role === 'super_admin' ? 'sub_admin' : 'super_admin';
    await update(ref(rtdb, `admins/${adm.uid}`), { role: nextRole });
    await logAdminAction(`Changed Role to ${nextRole}`, adm.email || adm.uid);
  };

  const handleRemoveAdmin = async (adm) => {
    if (!isSuperAdmin || adm.uid === user.uid) return;
    await remove(ref(rtdb, `admins/${adm.uid}`));
    await logAdminAction('Removed Admin', adm.email || adm.uid);
  };

  const handleClearAdminLogs = async () => {
    if (!isSuperAdmin) return;
    if (!window.confirm('Clear all admin activity logs?')) return;
    await remove(ref(rtdb, 'admin_logs'));
    setStatusMsg('Cleared admin activity logs.');
  };

  const handleTestApkUrl = async () => {
    const cleanUrl = sanitizeApkUrl(currentApkForm.apkUrl);
    if (!cleanUrl) {
      setApkTestMsg('Invalid APK URL. Use https://... or a /downloads/...apk path.');
      return;
    }
    setApkTesting(true);
    setApkTestMsg('Checking APK link...');
    try {
      if (cleanUrl.startsWith('/')) {
        const res = await fetch(cleanUrl, { method: 'HEAD' });
        setApkTestMsg(
          res.ok
            ? `OK (${res.status}) — Hosted APK file is reachable!`
            : `Failed (${res.status}) — File not found at ${cleanUrl}`
        );
      } else {
        const res = await fetch('/api/check-links', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: [cleanUrl] }),
        });
        const ct = res.headers.get('content-type') || '';
        if (!res.ok || !ct.includes('application/json')) {
          setApkTestMsg('URL syntax looks valid (live link probe runs after Netlify deploy).');
        } else {
          const data = await res.json();
          const result = data?.results?.[cleanUrl];
          if (result?.dead) {
            setApkTestMsg(`Link unreachable (HTTP ${result.status || 'Error'}). Check URL!`);
          } else if (result?.instant) {
            setApkTestMsg('Verified Direct Download APK link (instant start)!');
          } else if (result?.working) {
            setApkTestMsg('Link responds OK (external download page or redirect).');
          } else {
            setApkTestMsg('Could not verify link response.');
          }
        }
      }
    } catch {
      setApkTestMsg('Could not probe URL from browser.');
    } finally {
      setApkTesting(false);
    }
  };

  const handleSelectApkFile = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setErrorMsg('');
    setApkTestMsg('');
    try {
      await validateApkFile(file);
      const { versionHint, appNameHint } = extractApkMetaFromFilename(file.name);
      const formattedSize = formatApkFileSize(file.size);
      setSelectedApkFile(file);
      setApkUploadProgress(0);
      setApkUploadLabel('');
      setApkForm((prev) => {
        const base = prev || defaultApkForm;
        return {
          ...base,
          appName:
            base.appName && base.appName !== 'FilmyHub App'
              ? base.appName
              : appNameHint || base.appName || 'FilmyHub App',
          versionName:
            versionHint && (!base.versionName || base.versionName === liveApkConfig?.versionName)
              ? versionHint
              : base.versionName,
          fileSize: formattedSize || base.fileSize,
          fileName: file.name,
          storageProvider: '',
          tursoApkId: '',
          tursoChunkCount: 0,
          chunkedTurso: false,
        };
      });
      setStatusMsg(`Selected "${file.name}" (${formattedSize}). Click Upload or Update/Publish APK!`);
    } catch (err) {
      setSelectedApkFile(null);
      setErrorMsg(err.message || 'Invalid APK file.');
    }
  };

  const handleUploadSelectedApkOnly = async () => {
    if (!selectedApkFile) return;
    setSaving(true);
    setErrorMsg('');
    setApkUploadProgress(1);
    setApkUploadLabel('Starting APK upload...');
    try {
      const uploaded = await uploadApkFileSmart(selectedApkFile, {
        versionName: currentApkForm.versionName || '1.0.0',
        mode: apkUploadMode,
        onProgress: (pct, msg) => {
          setApkUploadProgress(pct);
          if (msg) setApkUploadLabel(msg);
        },
      });
      setApkForm((prev) => ({
        ...(prev || defaultApkForm),
        apkUrl: uploaded.url,
        fileName: uploaded.fileName || selectedApkFile.name,
        fileSize: formatApkFileSize(selectedApkFile.size) || (prev || defaultApkForm).fileSize,
        storageProvider: uploaded.storageProvider,
        tursoApkId: uploaded.tursoApkId || '',
        tursoChunkCount: Number(uploaded.tursoChunkCount || 0),
        chunkedTurso: Boolean(uploaded.chunkedTurso),
      }));
      setSelectedApkFile(null);
      setApkUploadProgress(100);
      setApkUploadLabel(
        `Uploaded via ${
          uploaded.storageProvider === 'firebase_storage' ? 'Firebase Storage' : 'Turso Cloud'
        }!`
      );
      setStatusMsg('APK uploaded and download URL filled — click Publish/Update Latest APK to go live!');
    } catch (err) {
      setErrorMsg(err.message || 'APK upload failed.');
      setApkUploadProgress(0);
      setApkUploadLabel('');
    } finally {
      setSaving(false);
    }
  };

  const handleBumpApkVersion = () => {
    const nextCode = (Number(liveApkConfig?.versionCode) || 1) + 1;
    setApkForm({
      ...defaultApkForm,
      versionCode: String(nextCode),
      versionName: '',
      apkUrl: '',
      backupUrl: '',
      whatsNew: '',
      storageProvider: '',
      fileName: '',
      tursoApkId: '',
      tursoChunkCount: 0,
      chunkedTurso: false,
    });
    setSelectedApkFile(null);
    setApkUploadProgress(0);
    setApkUploadLabel('');
    setApkTestMsg('');
    setStatusMsg(`Ready for new APK update (Build #${nextCode}) — upload .apk or enter URL.`);
  };

  const handleSaveAppApk = async (e) => {
    e.preventDefault();
    if (!isSuperAdmin) return;
    setErrorMsg('');
    setStatusMsg('');

    const cleanVersion = sanitizeText(currentApkForm.versionName, 40);
    if (!cleanVersion) {
      setErrorMsg('Please enter Version Name (e.g. 1.0.0).');
      return;
    }

    setSaving(true);
    try {
      let cleanApkUrl = sanitizeApkUrl(currentApkForm.apkUrl);
      let storageMeta = {
        storageProvider: currentApkForm.storageProvider || '',
        fileName: currentApkForm.fileName || '',
        tursoApkId: currentApkForm.tursoApkId || '',
        tursoChunkCount: Number(currentApkForm.tursoChunkCount || 0),
        chunkedTurso: Boolean(currentApkForm.chunkedTurso),
      };

      if (selectedApkFile) {
        setApkUploadProgress(1);
        setApkUploadLabel('Uploading APK file...');
        const uploaded = await uploadApkFileSmart(selectedApkFile, {
          versionName: cleanVersion,
          mode: apkUploadMode,
          onProgress: (pct, msg) => {
            setApkUploadProgress(pct);
            if (msg) setApkUploadLabel(msg);
          },
        });
        cleanApkUrl = sanitizeApkUrl(uploaded.url);
        storageMeta = {
          storageProvider: uploaded.storageProvider,
          fileName: uploaded.fileName || selectedApkFile.name,
          tursoApkId: uploaded.tursoApkId || '',
          tursoChunkCount: Number(uploaded.tursoChunkCount || 0),
          chunkedTurso: Boolean(uploaded.chunkedTurso),
        };
      }

      if (!cleanApkUrl) {
        setErrorMsg('Please upload an .apk file or enter a valid APK Download URL.');
        setSaving(false);
        return;
      }

      const prevHistory = Array.isArray(liveApkConfig?.history) ? liveApkConfig.history : [];
      let nextHistory = prevHistory;
      if (
        liveApkConfig?.apkUrl &&
        (liveApkConfig.apkUrl !== cleanApkUrl || liveApkConfig.versionName !== cleanVersion)
      ) {
        const snapshot = {
          versionName: liveApkConfig.versionName,
          versionCode: liveApkConfig.versionCode,
          apkUrl: liveApkConfig.apkUrl,
          backupUrl: liveApkConfig.backupUrl || '',
          fileSize: liveApkConfig.fileSize || '',
          minAndroid: liveApkConfig.minAndroid || 'Android 7.0+',
          whatsNew: liveApkConfig.whatsNew || '',
          updatedAt: liveApkConfig.updatedAt || Date.now(),
          storageProvider: liveApkConfig.storageProvider || '',
          fileName: liveApkConfig.fileName || '',
          tursoApkId: liveApkConfig.tursoApkId || '',
          tursoChunkCount: Number(liveApkConfig.tursoChunkCount || 0),
          chunkedTurso: Boolean(liveApkConfig.chunkedTurso),
        };
        nextHistory = [
          snapshot,
          ...prevHistory.filter(
            (h) => !(h.versionName === snapshot.versionName && h.apkUrl === snapshot.apkUrl)
          ),
        ].slice(0, 5);
      }

      const payload = {
        enabled: Boolean(currentApkForm.enabled),
        appName: sanitizeText(currentApkForm.appName || 'FilmyHub App', 80) || 'FilmyHub App',
        versionName: cleanVersion,
        versionCode: Math.max(1, Number(currentApkForm.versionCode) || 1),
        apkUrl: cleanApkUrl,
        backupUrl: sanitizeApkUrl(currentApkForm.backupUrl),
        fileSize: sanitizeText(
          currentApkForm.fileSize || (selectedApkFile ? formatApkFileSize(selectedApkFile.size) : ''),
          40
        ),
        minAndroid: sanitizeText(currentApkForm.minAndroid || 'Android 7.0+', 40) || 'Android 7.0+',
        whatsNew: sanitizeText(currentApkForm.whatsNew, 1500),
        updatedAt: Date.now(),
        updatedBy: user.uid,
        ...storageMeta,
        history: nextHistory,
      };

      const { rtdbOk, tursoOk } = await saveAppApkWithFailover(payload);
      const isUpdate = Boolean(liveApkConfig?.apkUrl);
      await logAdminAction(
        isUpdate ? 'Updated Latest APK' : 'Published New APK',
        `v${payload.versionName} (#${payload.versionCode})`
      );
      setApkForm(null);
      setSelectedApkFile(null);
      setApkUploadProgress(0);
      setApkUploadLabel('');
      setApkTestMsg('');
      setStatusMsg(
        `${isUpdate ? 'Updated' : 'Published'} ${payload.appName} v${payload.versionName} (${
          !rtdbOk ? 'Turso Failover' : tursoOk ? 'Firebase + Turso' : 'Firebase'
        })! Users can now download the latest APK.`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to save APK release.');
      setApkUploadProgress(0);
      setApkUploadLabel('');
    } finally {
      setSaving(false);
    }
  };

  const handleRestoreApkVersion = async (item) => {
    if (!isSuperAdmin || !item?.apkUrl) return;
    if (!window.confirm(`Restore APK v${item.versionName} as the latest active download?`)) {
      return;
    }
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const prevHistory = Array.isArray(liveApkConfig?.history) ? liveApkConfig.history : [];
      const currentSnap = liveApkConfig?.apkUrl
        ? {
            versionName: liveApkConfig.versionName,
            versionCode: liveApkConfig.versionCode,
            apkUrl: liveApkConfig.apkUrl,
            backupUrl: liveApkConfig.backupUrl || '',
            fileSize: liveApkConfig.fileSize || '',
            minAndroid: liveApkConfig.minAndroid || 'Android 7.0+',
            whatsNew: liveApkConfig.whatsNew || '',
            updatedAt: liveApkConfig.updatedAt || Date.now(),
            storageProvider: liveApkConfig.storageProvider || '',
            fileName: liveApkConfig.fileName || '',
            tursoApkId: liveApkConfig.tursoApkId || '',
            tursoChunkCount: Number(liveApkConfig.tursoChunkCount || 0),
            chunkedTurso: Boolean(liveApkConfig.chunkedTurso),
          }
        : null;
      const filtered = prevHistory.filter(
        (h) => !(h.versionName === item.versionName && h.apkUrl === item.apkUrl)
      );
      const nextHistory = currentSnap
        ? [currentSnap, ...filtered].slice(0, 5)
        : filtered.slice(0, 5);

      const { rtdbOk, tursoOk } = await saveAppApkWithFailover({
        enabled: true,
        appName: liveApkConfig?.appName || 'FilmyHub App',
        versionName: item.versionName,
        versionCode: Math.max(
          Number(item.versionCode) || 1,
          (Number(liveApkConfig?.versionCode) || 1) + 1
        ),
        apkUrl: item.apkUrl,
        backupUrl: item.backupUrl || '',
        fileSize: item.fileSize || '',
        minAndroid: item.minAndroid || 'Android 7.0+',
        whatsNew: item.whatsNew || '',
        storageProvider: item.storageProvider || '',
        fileName: item.fileName || '',
        tursoApkId: item.tursoApkId || '',
        tursoChunkCount: Number(item.tursoChunkCount || 0),
        chunkedTurso: Boolean(item.chunkedTurso),
        updatedAt: Date.now(),
        updatedBy: user.uid,
        history: nextHistory,
      });
      await logAdminAction('Restored APK Version', `v${item.versionName}`);
      setApkForm(null);
      setStatusMsg(
        `Restored v${item.versionName} as latest APK (${
          !rtdbOk ? 'Turso Failover' : tursoOk ? 'Firebase + Turso' : 'Firebase'
        })!`
      );
    } catch (err) {
      setErrorMsg(err.message || 'Failed to restore APK version.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteAppApk = async () => {
    if (!isSuperAdmin || !liveApkConfig) return;
    if (!window.confirm('Remove Android APK download from the site?')) return;
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      await deleteAppApkWithFailover();
      await logAdminAction('Removed Android APK', `v${liveApkConfig.versionName}`);
      setApkForm(null);
      setStatusMsg('Removed Android APK release from the site.');
    } catch (err) {
      setErrorMsg(err.message || 'Failed to delete APK.');
    } finally {
      setSaving(false);
    }
  };

  const persistAdsUpdate = async (nextConfig, actionLabel, detailLabel) => {
    if (!isSuperAdmin) return;
    setSaving(true);
    setErrorMsg('');
    setStatusMsg('');
    try {
      const { rtdbOk, tursoOk, rtdbReason } = await saveAdsConfigWithFailover({
        ...nextConfig,
        updatedBy: user?.email || user?.uid || '',
      });
      setAdsConfigDraft(null);
      const syncVia = !rtdbOk
        ? `Turso Failover${rtdbReason ? ` — ${rtdbReason}` : ''}`
        : tursoOk
          ? 'Firebase + Turso'
          : 'Firebase';
      setStatusMsg(`${actionLabel}: ${detailLabel} (Live Sync: ${syncVia}).`);
      void logAdminAction(actionLabel, detailLabel);
    } catch (err) {
      setErrorMsg(err.message || 'Failed to save live Ads configuration.');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAdsGlobalSettings = async (e) => {
    e.preventDefault();
    await persistAdsUpdate(
      currentAdsConfig,
      currentAdsConfig.enabled ? 'Updated Live Ads Settings' : 'Paused Global Ads',
      `${currentAdsConfig.triggerMode}, countdown ${currentAdsConfig.countdownSeconds}s`,
    );
  };

  const handleAddOrUpdateAdSlot = async (e) => {
    e.preventDefault();
    const isEditing = Boolean(editingAdSlotId);
    const slotId = isEditing
      ? editingAdSlotId
      : `${adSlotForm.network || 'monetag'}_${Date.now().toString(36)}`;
    const normalizedSlot = normalizeAdSlot(
      {
        ...adSlotForm,
        id: slotId,
        updatedAt: Date.now(),
      },
      currentAdsConfig.slots.length,
    );

    if (
      !normalizedSlot ||
      (!normalizedSlot.directLinkUrl &&
        !normalizedSlot.backupDirectLinkUrl &&
        !normalizedSlot.scriptUrl &&
        !normalizedSlot.bannerUrl)
    ) {
      setErrorMsg(
        'Enter at least one valid HTTPS Direct Link, Script Tag/URL, or Banner URL.',
      );
      return;
    }

    const nextSlots = isEditing
      ? currentAdsConfig.slots.map((s) => (s.id === editingAdSlotId ? normalizedSlot : s))
      : [...currentAdsConfig.slots, normalizedSlot];

    let nextActiveId = currentAdsConfig.activeSlotId;
    let nextFallbackId = currentAdsConfig.fallbackSlotId;
    let nextEnabled = currentAdsConfig.enabled;

    if (!nextActiveId && normalizedSlot.active) {
      nextActiveId = normalizedSlot.id;
      nextEnabled = true;
    } else if (!nextFallbackId && nextActiveId && nextActiveId !== normalizedSlot.id) {
      nextFallbackId = normalizedSlot.id;
    }

    await persistAdsUpdate(
      {
        ...currentAdsConfig,
        enabled: nextEnabled,
        activeSlotId: nextActiveId,
        fallbackSlotId: nextFallbackId,
        slots: nextSlots,
      },
      isEditing ? 'Updated Ad Account' : 'Added Ad Account',
      `${normalizedSlot.label} (${normalizedSlot.network.toUpperCase()})`,
    );

    setAdSlotForm(emptyAdSlotForm);
    setEditingAdSlotId('');
  };

  const handleEditAdSlot = (slot) => {
    setEditingAdSlotId(slot.id);
    setAdSlotForm({
      id: slot.id,
      label: slot.label || '',
      network: slot.network || 'monetag',
      active: slot.active !== false,
      directLinkUrl: slot.directLinkUrl || '',
      backupDirectLinkUrl: slot.backupDirectLinkUrl || '',
      scriptUrl: slot.scriptUrl || '',
      zoneId: slot.zoneId || '',
      bannerUrl: slot.bannerUrl || '',
      notes: slot.notes || '',
    });
    setErrorMsg('');
  };

  const handleSwitchActiveAdSlot = async (slotId) => {
    const target = currentAdsConfig.slots.find((s) => s.id === slotId);
    if (!target) return;
    const nextSlots = currentAdsConfig.slots.map((s) =>
      s.id === slotId ? { ...s, active: true, updatedAt: Date.now() } : s,
    );
    await persistAdsUpdate(
      {
        ...currentAdsConfig,
        enabled: true,
        activeSlotId: slotId,
        slots: nextSlots,
      },
      'Switched Active Ad Account',
      `${target.label} (${target.network.toUpperCase()})`,
    );
  };

  const handleToggleAdSlotActive = async (slotId) => {
    const target = currentAdsConfig.slots.find((s) => s.id === slotId);
    if (!target) return;
    const nextActive = target.active === false;
    const nextSlots = currentAdsConfig.slots.map((s) =>
      s.id === slotId ? { ...s, active: nextActive, updatedAt: Date.now() } : s,
    );

    let nextActiveId = currentAdsConfig.activeSlotId;
    if (!nextActive && currentAdsConfig.activeSlotId === slotId) {
      const backupCandidate =
        nextSlots.find((s) => s.id === currentAdsConfig.fallbackSlotId && isUsableAdSlot(s)) ||
        nextSlots.find((s) => s.id !== slotId && isUsableAdSlot(s));
      if (backupCandidate) {
        nextActiveId = backupCandidate.id;
      }
    }

    await persistAdsUpdate(
      {
        ...currentAdsConfig,
        activeSlotId: nextActiveId,
        slots: nextSlots,
      },
      nextActive ? 'Enabled Ad Account' : 'Paused Ad Account',
      target.label,
    );
  };

  const handleDeleteAdSlot = async (slotId) => {
    const target = currentAdsConfig.slots.find((s) => s.id === slotId);
    if (!target) return;
    if (!window.confirm(`Delete ad account "${target.label}"?`)) return;

    const nextSlots = currentAdsConfig.slots.filter((s) => s.id !== slotId);
    let nextActiveId = currentAdsConfig.activeSlotId === slotId ? '' : currentAdsConfig.activeSlotId;
    const nextFallbackId =
      currentAdsConfig.fallbackSlotId === slotId ? '' : currentAdsConfig.fallbackSlotId;

    if (!nextActiveId && nextSlots.length > 0) {
      const candidate =
        nextSlots.find((s) => s.id === nextFallbackId && isUsableAdSlot(s)) ||
        nextSlots.find(isUsableAdSlot);
      if (candidate) nextActiveId = candidate.id;
    }

    if (editingAdSlotId === slotId) {
      setEditingAdSlotId('');
      setAdSlotForm(emptyAdSlotForm);
    }

    await persistAdsUpdate(
      {
        ...currentAdsConfig,
        activeSlotId: nextActiveId,
        fallbackSlotId: nextFallbackId,
        slots: nextSlots,
      },
      'Removed Ad Account',
      target.label,
    );
  };

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8 space-y-6">
      {/* Top Admin Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl bg-[#131722] border border-white/10 p-5">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <h1 className="font-['Outfit',sans-serif] text-2xl font-extrabold text-white">
              Admin Portal
            </h1>
            <span
              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold uppercase ${
                isSuperAdmin
                  ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                  : 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
              }`}
            >
              <ShieldCheck size={13} />
              {isSuperAdmin ? 'Super Admin' : 'Sub-Admin'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>Signed in as {user.email}</span>
            <span>•</span>
            <span className={tursoReady ? 'text-emerald-400' : 'text-cyan-400'}>
              {tursoReady === null
                ? 'Turso Edge: Checking...'
                : tursoReady
                ? 'Turso Edge: Connected'
                : 'Turso Edge: CLI Mode (npm run sync-turso)'}
            </span>
            <span>•</span>
            <span
              className={`inline-flex items-center gap-1.5 font-semibold ${
                activeMoviesSource === 'firebase'
                  ? 'text-emerald-400'
                  : activeMoviesSource === 'turso'
                  ? 'text-cyan-300'
                  : 'text-amber-300'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  activeMoviesSource === 'firebase'
                    ? 'bg-emerald-400 animate-pulse'
                    : activeMoviesSource === 'turso'
                    ? 'bg-cyan-400 animate-pulse'
                    : 'bg-amber-400 animate-pulse'
                }`}
              />
              {activeMoviesSource === 'firebase'
                ? 'Live Realtime (Firebase RTDB)'
                : activeMoviesSource === 'turso'
                ? 'Live Failover (Turso Edge)'
                : activeMoviesSource === 'cache'
                ? 'Instant Cache • Syncing Live...'
                : 'Connecting Live Feed...'}
              {lastSyncedAt > 0
                ? ` • ${new Date(lastSyncedAt).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}`
                : ''}
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5 pt-1">
            <span className="px-2 py-0.5 rounded bg-white/5 text-[11px] text-slate-300">
              Add: {adminPermissions.canAddMovies ? 'Yes' : 'No'}
            </span>
            <span className="px-2 py-0.5 rounded bg-white/5 text-[11px] text-slate-300">
              Edit: {adminPermissions.canEditMovies ? 'Yes' : 'No'}
            </span>
            <span className="px-2 py-0.5 rounded bg-white/5 text-[11px] text-slate-300">
              Delete: {adminPermissions.canDeleteMovies ? 'Yes' : 'No'}
            </span>
            <span className="px-2 py-0.5 rounded bg-white/5 text-[11px] text-slate-300">
              Analytics: {adminPermissions.canViewAnalytics ? 'Yes' : 'No'}
            </span>
            <span className="px-2 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/30 text-[11px] text-cyan-300">
              Categories:{' '}
              {adminPermissions.categoryAccess === 'all'
                ? 'All'
                : accessibleCategories.join(', ') || 'None'}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setTab('movies')}
            className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer ${
              tab === 'movies'
                ? 'bg-red-600 text-white'
                : 'bg-white/10 text-slate-300 hover:bg-white/15'
            }`}
          >
            <Film size={15} /> Movies ({moviesList.length})
          </button>

          {adminPermissions.canViewAnalytics && (
            <button
              type="button"
              onClick={() => setTab('analytics')}
              className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer ${
                tab === 'analytics'
                  ? 'bg-red-600 text-white'
                  : 'bg-white/10 text-slate-300 hover:bg-white/15'
              }`}
            >
              <BarChart3 size={15} /> Analytics
            </button>
          )}

          {isSuperAdmin && (
            <>
              <button
                type="button"
                onClick={() => setTab('admins')}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer ${
                  tab === 'admins'
                    ? 'bg-red-600 text-white'
                    : 'bg-white/10 text-slate-300 hover:bg-white/15'
                }`}
              >
                <Users size={15} /> Manage Admins ({adminsList.length})
              </button>
              <button
                type="button"
                onClick={() => setTab('apk')}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer ${
                  tab === 'apk'
                    ? 'bg-red-600 text-white'
                    : 'bg-white/10 text-slate-300 hover:bg-white/15'
                }`}
              >
                <Smartphone size={15} />
                Android APK
                {liveApkConfig?.versionName ? ` (v${liveApkConfig.versionName})` : ''}
              </button>
              <button
                type="button"
                onClick={() => setTab('ads')}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold cursor-pointer ${
                  tab === 'ads'
                    ? 'bg-amber-500 text-black'
                    : 'bg-white/10 text-slate-300 hover:bg-white/15'
                }`}
              >
                <Megaphone size={15} />
                Ads Manager
                <span
                  className={`ml-0.5 px-1.5 py-0.5 rounded text-[10px] font-bold ${
                    currentAdsConfig.enabled && activeResolvedAd
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                      : 'bg-white/10 text-slate-400'
                  }`}
                >
                  {currentAdsConfig.enabled && activeResolvedAd ? 'LIVE' : 'OFF'}
                </span>
              </button>
            </>
          )}

          <button
            type="button"
            onClick={logout}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-sm text-white cursor-pointer"
          >
            <LogOut size={15} /> Sign Out
          </button>
        </div>
      </div>

      {statusMsg && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 text-sm text-emerald-200">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3.5 text-sm text-red-200">
          {errorMsg}
        </div>
      )}

      {tab === 'movies' && (
        <div className="space-y-6">
          {/* Quick Movies Overview Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={() => {
                setMovieCategoryFilter('All');
                setMovieSort('latest');
              }}
              className="text-left rounded-xl bg-[#131722] border border-white/10 hover:border-white/25 p-3.5 transition cursor-pointer"
            >
              <div className="text-[11px] text-slate-400">Total Published</div>
              <div className="text-xl font-extrabold text-white mt-0.5">
                {movieStatsSummary.total}
              </div>
            </button>
            <button
              type="button"
              onClick={() => setMovieSort('featured')}
              className="text-left rounded-xl bg-[#131722] border border-white/10 hover:border-amber-500/40 p-3.5 transition cursor-pointer"
            >
              <div className="text-[11px] text-slate-400">Featured Hero</div>
              <div className="text-xl font-extrabold text-amber-400 mt-0.5">
                {movieStatsSummary.featuredCount}
              </div>
            </button>
            <button
              type="button"
              onClick={() => setMovieSort('drafts')}
              className="text-left rounded-xl bg-[#131722] border border-white/10 hover:border-cyan-500/40 p-3.5 transition cursor-pointer"
            >
              <div className="text-[11px] text-slate-400">Drafts (Hidden)</div>
              <div className="text-xl font-extrabold text-cyan-400 mt-0.5">
                {movieStatsSummary.draftCount}
              </div>
            </button>
            <button
              type="button"
              onClick={() => setMovieSort('missing_links')}
              className="text-left rounded-xl bg-[#131722] border border-white/10 hover:border-red-500/40 p-3.5 transition cursor-pointer"
            >
              <div className="text-[11px] text-slate-400">Missing Links</div>
              <div className="text-xl font-extrabold text-red-400 mt-0.5">
                {movieStatsSummary.missingLinksCount}
              </div>
            </button>
          </div>

          <div className="grid lg:grid-cols-[1.1fr_0.9fr] gap-6 items-start">
            {/* Add / Edit Movie Form */}
            <form
              onSubmit={handleSaveMovie}
              className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-5"
            >
              <div className="flex items-center justify-between">
                <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white">
                  {editingMovieId ? 'Edit Movie' : 'Add New Movie'}
                </h2>
                {editingMovieId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingMovieId(null);
                      setMovieForm({
                        ...INITIAL_MOVIE_FORM,
                        category: accessibleCategories[0] || 'Bollywood',
                      });
                    }}
                    className="text-xs text-slate-400 hover:text-white underline cursor-pointer"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>

              {accessibleCategories.length === 0 && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                  No categories are assigned to your Sub-Admin account yet. Ask the Super Admin to assign category access.
                </div>
              )}

              <div className="grid sm:grid-cols-2 gap-3">
                <input
                  type="text"
                  required
                  placeholder="Movie Title *"
                  value={movieForm.title}
                  onChange={(e) => setMovieForm({ ...movieForm, title: e.target.value })}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <input
                  type="number"
                  placeholder="Release Year (e.g. 2026)"
                  value={movieForm.year}
                  onChange={(e) => setMovieForm({ ...movieForm, year: e.target.value })}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <select
                  value={effectiveFormCategory}
                  onChange={(e) => setMovieForm({ ...movieForm, category: e.target.value })}
                  disabled={accessibleCategories.length === 0}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                >
                  {accessibleCategories.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  placeholder="Genres (e.g. Action, Thriller)"
                  value={movieForm.genresText}
                  onChange={(e) => setMovieForm({ ...movieForm, genresText: e.target.value })}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <input
                  type="text"
                  placeholder="Audio (e.g. Dual Audio [Hindi + English])"
                  value={movieForm.audio}
                  onChange={(e) => setMovieForm({ ...movieForm, audio: e.target.value })}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    placeholder="Runtime (2h 15m)"
                    value={movieForm.runtime}
                    onChange={(e) => setMovieForm({ ...movieForm, runtime: e.target.value })}
                    className="rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2.5 text-sm text-white outline-none focus:border-red-500"
                  />
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      placeholder="Auto IMDb (if blank)"
                      value={movieForm.rating}
                      onChange={(e) => setMovieForm({ ...movieForm, rating: e.target.value })}
                      className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2.5 text-sm text-white outline-none focus:border-red-500"
                    />
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleFetchSingleImdb}
                      className="px-2.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[11px] font-bold shrink-0 cursor-pointer disabled:opacity-50"
                      title="Auto-fetch IMDb rating & trailer"
                    >
                      IMDb
                    </button>
                  </div>
                </div>
                <input
                  type="text"
                  placeholder="Director"
                  value={movieForm.director}
                  onChange={(e) => setMovieForm({ ...movieForm, director: e.target.value })}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <input
                  type="text"
                  placeholder="Cast (comma separated)"
                  value={movieForm.castText}
                  onChange={(e) => setMovieForm({ ...movieForm, castText: e.target.value })}
                  className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-xs">
                <label className="inline-flex items-center gap-2 text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={Boolean(movieForm.featured)}
                    onChange={(e) =>
                      setMovieForm({ ...movieForm, featured: e.target.checked })
                    }
                  />
                  Pin as Featured Hero Banner
                </label>
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">Status:</span>
                  <select
                    value={movieForm.status || 'published'}
                    onChange={(e) =>
                      setMovieForm({ ...movieForm, status: e.target.value })
                    }
                    className="rounded-lg bg-[#131722] border border-white/10 px-2.5 py-1 text-xs text-white"
                  >
                    <option value="published">Published (Live)</option>
                    <option value="draft">Draft (Hidden)</option>
                  </select>
                </div>
              </div>

              {/* Media Links */}
              <div className="space-y-3">
                <div className="grid sm:grid-cols-[1fr_72px] gap-3 items-center">
                  <input
                    type="url"
                    placeholder="Poster Image Link (https://...)"
                    value={movieForm.posterUrl}
                    onChange={(e) => setMovieForm({ ...movieForm, posterUrl: e.target.value })}
                    className="rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                  />
                  {movieForm.posterUrl && (
                    <img
                      src={movieForm.posterUrl}
                      alt="Preview"
                      className="w-16 h-24 object-cover rounded-lg border border-white/15"
                    />
                  )}
                </div>
                <input
                  type="url"
                  placeholder="Backdrop Image Link (optional https://...)"
                  value={movieForm.backdropUrl}
                  onChange={(e) => setMovieForm({ ...movieForm, backdropUrl: e.target.value })}
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <textarea
                  rows={2}
                  placeholder="Screenshot URLs (one per line or comma separated, optional)"
                  value={movieForm.screenshotsText}
                  onChange={(e) =>
                    setMovieForm({ ...movieForm, screenshotsText: e.target.value })
                  }
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2 text-sm text-white outline-none focus:border-red-500"
                />
                <input
                  type="text"
                  placeholder="YouTube Trailer Link or Video ID (e.g. https://youtu.be/...)"
                  value={movieForm.trailerUrl}
                  onChange={(e) => setMovieForm({ ...movieForm, trailerUrl: e.target.value })}
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
                <textarea
                  rows={3}
                  placeholder="Movie Overview / Storyline..."
                  value={movieForm.overview}
                  onChange={(e) => setMovieForm({ ...movieForm, overview: e.target.value })}
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
                />
              </div>

              {/* Quality-Wise Multi-Mirror Download Links */}
              <div className="space-y-3 pt-2 border-t border-white/10">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Layers size={16} className="text-amber-400" />
                    Download Links by Quality (Multi-Mirror)
                  </h3>
                  <button
                    type="button"
                    onClick={addQualityBlock}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-semibold text-white cursor-pointer"
                  >
                    <Plus size={14} /> Add Quality
                  </button>
                </div>

                {movieForm.downloads.map((qBlock, qIdx) => (
                  <div
                    key={qIdx}
                    className="rounded-xl bg-[#0b0d13] border border-white/10 p-4 space-y-3"
                  >
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="text"
                        placeholder="Quality (e.g. 720p)"
                        value={qBlock.quality}
                        onChange={(e) => updateQualityField(qIdx, 'quality', e.target.value)}
                        className="rounded-lg bg-[#131722] border border-white/10 px-2.5 py-2 text-xs text-white"
                      />
                      <input
                        type="text"
                        placeholder="Size (1.1 GB)"
                        value={qBlock.size}
                        onChange={(e) => updateQualityField(qIdx, 'size', e.target.value)}
                        className="rounded-lg bg-[#131722] border border-white/10 px-2.5 py-2 text-xs text-white"
                      />
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          placeholder="Codec"
                          value={qBlock.codec}
                          onChange={(e) => updateQualityField(qIdx, 'codec', e.target.value)}
                          className="w-full rounded-lg bg-[#131722] border border-white/10 px-2.5 py-2 text-xs text-white"
                        />
                        {movieForm.downloads.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removeQualityBlock(qIdx)}
                            className="p-2 rounded-lg bg-red-500/15 text-red-400 hover:bg-red-500/25 cursor-pointer"
                            title="Remove quality"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="space-y-2">
                      {(qBlock.mirrors || []).map((mirror, mIdx) => (
                        <div key={mIdx} className="grid sm:grid-cols-[150px_1fr_auto] gap-2">
                          <input
                            type="text"
                            placeholder="Server Name"
                            value={mirror.label}
                            onChange={(e) =>
                              updateMirrorField(qIdx, mIdx, 'label', e.target.value)
                            }
                            className="rounded-lg bg-[#131722] border border-white/10 px-2.5 py-1.5 text-xs text-white"
                          />
                          <input
                            type="url"
                            placeholder="Download URL (https://...)"
                            value={mirror.url}
                            onChange={(e) =>
                              updateMirrorField(qIdx, mIdx, 'url', e.target.value)
                            }
                            className="rounded-lg bg-[#131722] border border-white/10 px-2.5 py-1.5 text-xs text-white"
                          />
                          {(qBlock.mirrors || []).length > 1 && (
                            <button
                              type="button"
                              onClick={() => removeMirrorFromQuality(qIdx, mIdx)}
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-slate-400 hover:text-red-400 cursor-pointer"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      ))}
                      <button
                        type="button"
                        onClick={() => addMirrorToQuality(qIdx)}
                        className="text-xs text-cyan-400 hover:underline inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Plus size={12} /> Add Backup Mirror Link
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <button
                type="submit"
                disabled={saving || accessibleCategories.length === 0}
                className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold text-sm cursor-pointer"
              >
                {saving ? 'Saving...' : editingMovieId ? 'Update Movie' : 'Publish Movie Live'}
              </button>
            </form>

            {/* Published Movies List + Search + Category Tools */}
            <div className="space-y-4">
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white">
                    Published Movies ({filteredMovies.length}
                    {filteredMovies.length !== moviesList.length ? ` / ${moviesList.length}` : ''})
                  </h2>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleSyncCatalogToFirebase(movieCategoryFilter !== 'All')}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-300 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                      title="Lazy-load and sync local catalog movies to Firebase + Turso"
                    >
                      {movieCategoryFilter === 'All'
                        ? 'Sync Catalog'
                        : `Sync ${movieCategoryFilter}`}
                    </button>
                    <button
                      type="button"
                      disabled={filteredMovies.length === 0}
                      onClick={handleExportMoviesJson}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-slate-200 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                      title="Export current filtered list as JSON"
                    >
                      <Download size={12} /> Export
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleSyncAllToTurso}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                    >
                      Sync Turso
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleSyncBothDatabases}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                      title="Sync catalog to both Firebase Realtime Database and Turso"
                    >
                      Sync Both DB
                    </button>
                    <button
                      type="button"
                      disabled={saving || filteredMovies.length === 0}
                      onClick={handleEnrichFirebaseRatings}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-yellow-500/20 hover:bg-yellow-500/30 border border-yellow-500/40 text-yellow-300 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                      title="Fetch & save real IMDb ratings for filtered movies into Firebase"
                    >
                      <Star size={11} /> Fetch IMDb Ratings
                    </button>
                    {duplicateRemoteMovies.length > 0 && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleCleanDuplicates}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-300 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                        title="Keep copies with working download links and remove duplicates without working links"
                      >
                        <Trash2 size={11} /> Clean Duplicates ({duplicateRemoteMovies.length})
                      </button>
                    )}
                  </div>
                </div>

                {/* Search + Sort Bar */}
                <div className="grid sm:grid-cols-[1fr_auto] gap-2">
                  <div className="relative">
                    <Search
                      size={14}
                      className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
                    />
                    <input
                      type="text"
                      value={movieSearch}
                      onChange={(e) => setMovieSearch(e.target.value)}
                      placeholder="Search movies by title, year, audio, ID..."
                      className="w-full rounded-xl bg-[#0b0d13] border border-white/10 pl-8 pr-8 py-2 text-xs text-white outline-none focus:border-red-500"
                    />
                    {movieSearch && (
                      <button
                        type="button"
                        onClick={() => setMovieSearch('')}
                        aria-label="Clear movie search"
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-white cursor-pointer"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                  <select
                    value={movieSort}
                    onChange={(e) => setMovieSort(e.target.value)}
                    aria-label="Sort or filter movies"
                    className="rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-xs text-slate-200 outline-none focus:border-red-500"
                  >
                    <option value="latest">Sort: Latest Added</option>
                    <option value="title">Sort: Title (A–Z)</option>
                    <option value="year">Sort: Release Year</option>
                    <option value="rating">Sort: Top Rated</option>
                    <option value="featured">Filter: Featured Only</option>
                    <option value="drafts">Filter: Drafts Only</option>
                    <option value="missing_links">Filter: Missing Links</option>
                  </select>
                </div>

                {/* Category-wise Filter Pills */}
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setMovieCategoryFilter('All')}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer border ${
                      movieCategoryFilter === 'All'
                        ? 'bg-red-600 border-red-500 text-white'
                        : 'bg-[#0b0d13] border-white/10 text-slate-300 hover:border-white/25'
                    }`}
                  >
                    All ({moviesList.length})
                  </button>
                  {categories.map((cat) => {
                    const count = categoryCounts[cat] || 0;
                    const active = movieCategoryFilter === cat;
                    const hasAccess = adminPermissions.canAccessCategory(cat);
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setMovieCategoryFilter(cat)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold cursor-pointer border ${
                          active
                            ? 'bg-red-600 border-red-500 text-white'
                            : 'bg-[#0b0d13] border-white/10 text-slate-300 hover:border-white/25'
                        }`}
                      >
                        {!hasAccess && <Lock size={10} className="text-amber-400" />}
                        {cat} ({count})
                      </button>
                    );
                  })}
                </div>

                {/* Import JSON (Category-wise) */}
                {(adminPermissions.canAddMovies || isSuperAdmin) && (
                  <div className="rounded-xl bg-[#0b0d13] border border-white/10 p-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-semibold text-slate-300">
                        Import JSON:
                      </span>
                      <select
                        value={importCategory}
                        onChange={(e) => setImportCategory(e.target.value)}
                        className="rounded-lg bg-[#131722] border border-white/10 px-2 py-1 text-[11px] text-slate-200"
                      >
                        <option value="">Auto-detect category</option>
                        {accessibleCategories.map((c) => (
                          <option key={c} value={c}>
                            Force: {c}
                          </option>
                        ))}
                      </select>
                      {(adminPermissions.canDeleteMovies || isSuperAdmin) && (
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={importReplaceCategory}
                            onChange={(e) => setImportReplaceCategory(e.target.checked)}
                            className="w-3.5 h-3.5 accent-amber-500"
                          />
                          Replace category (remove old)
                        </label>
                      )}
                    </div>
                    <div>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        onChange={handleImportJsonFile}
                        className="hidden"
                      />
                      <button
                        type="button"
                        disabled={saving || accessibleCategories.length === 0}
                        onClick={() => fileInputRef.current?.click()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[11px] font-bold cursor-pointer disabled:opacity-50"
                      >
                        <Upload size={12} /> Upload database.json
                      </button>
                    </div>
                  </div>
                )}

                {/* Bulk Selection & Actions Bar */}
                {filteredMovies.length > 0 && (
                  <div className="rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <button
                      type="button"
                      onClick={handleSelectAllFiltered}
                      className="text-slate-300 hover:text-white font-semibold cursor-pointer"
                    >
                      {selectedMovieIds.length > 0
                        ? `Selected (${selectedMovieIds.length}) — Toggle All`
                        : 'Select All Filtered'}
                    </button>
                    {selectedMovieIds.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        {adminPermissions.canEditMovies && accessibleCategories.length > 0 && (
                          <>
                            <select
                              value={bulkMoveCategory || accessibleCategories[0]}
                              onChange={(e) => setBulkMoveCategory(e.target.value)}
                              className="rounded-lg bg-[#131722] border border-white/10 px-2 py-1 text-[11px] text-white"
                            >
                              {accessibleCategories.map((c) => (
                                <option key={c} value={c}>
                                  Move to: {c}
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={handleBulkMoveCategory}
                              className="px-2.5 py-1 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 text-[11px] font-bold cursor-pointer"
                            >
                              Apply Move
                            </button>
                          </>
                        )}
                        {adminPermissions.canDeleteMovies && (
                          <button
                            type="button"
                            disabled={saving}
                            onClick={handleBulkDeleteMovies}
                            className="px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-300 text-[11px] font-bold cursor-pointer"
                          >
                            Delete Selected
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {filteredMovies.length === 0 ? (
                  moviesList.length === 0 && !activeMoviesSource ? (
                    <div className="py-10 flex flex-col items-center justify-center gap-2 text-sm text-slate-400">
                      <div className="h-6 w-6 rounded-full border-2 border-red-500 border-t-transparent animate-spin" />
                      <span>Loading live movies...</span>
                    </div>
                  ) : (
                    <p className="text-sm text-slate-400">
                      {moviesList.length === 0
                        ? 'No custom movies published yet. Add a movie or click Sync Catalog!'
                        : 'No movies match your current search or category filter.'}
                    </p>
                  )
                ) : (
                  <div className="space-y-2.5 max-h-[68vh] overflow-y-auto pr-1">
                    {filteredMovies.slice(0, adminVisibleCount).map((m) => {
                      const canManageCategory = adminPermissions.canAccessCategory(m.category);
                      const isSelected = selectedMovieIds.includes(m.id);
                      const hasLinks = workingLinksSet.has(String(m.id));
                      return (
                        <div
                          key={m.id}
                          className={`flex gap-2.5 items-center rounded-xl bg-[#0b0d13] border p-2.5 ${
                            isSelected ? 'border-red-500/60' : 'border-white/10'
                          }`}
                        >
                          {canManageCategory && (
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelectMovie(m.id)}
                              aria-label={`Select ${m.title}`}
                              className="shrink-0 cursor-pointer"
                            />
                          )}
                          <div className="w-11 h-16 rounded-lg bg-slate-800 overflow-hidden shrink-0">
                            {m.poster_path && (
                              <img
                                src={m.poster_path}
                                alt={m.title}
                                className="w-full h-full object-cover"
                              />
                            )}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-sm font-bold text-white truncate">
                                {m.title}
                              </span>
                              {m.featured && (
                                <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold shrink-0">
                                  HERO
                                </span>
                              )}
                              {m.status === 'draft' && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-600/40 text-slate-300 text-[10px] font-bold shrink-0">
                                  DRAFT
                                </span>
                              )}
                              {!hasLinks && (
                                <span className="px-1.5 py-0.5 rounded bg-red-500/20 text-red-300 text-[10px] font-bold shrink-0">
                                  NO LINKS
                                </span>
                              )}
                            </div>
                            <div className="text-xs text-slate-400 truncate">
                              {m.year} • {m.category} • {(m.downloads || []).length} qualities
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <Link
                              to={`/movie/${m.id}`}
                              className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300"
                              title="Open movie page"
                            >
                              <ExternalLink size={13} />
                            </Link>
                            {canManageCategory ? (
                              <>
                                {adminPermissions.canEditMovies && (
                                  <button
                                    type="button"
                                    onClick={() => handleToggleFeatured(m)}
                                    className={`p-1.5 rounded-lg cursor-pointer ${
                                      m.featured
                                        ? 'bg-amber-500/20 text-amber-300'
                                        : 'bg-white/5 hover:bg-white/15 text-slate-400'
                                    }`}
                                    title={m.featured ? 'Unpin Hero' : 'Pin as Featured Hero'}
                                  >
                                    <Star
                                      size={13}
                                      fill={m.featured ? 'currentColor' : 'none'}
                                    />
                                  </button>
                                )}
                                {adminPermissions.canAddMovies && (
                                  <button
                                    type="button"
                                    onClick={() => handleDuplicateMovie(m)}
                                    className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-slate-300 cursor-pointer"
                                    title="Duplicate movie into form"
                                  >
                                    <Copy size={13} />
                                  </button>
                                )}
                                {adminPermissions.canEditMovies && (
                                  <button
                                    type="button"
                                    onClick={() => handleEditMovie(m)}
                                    className="p-1.5 rounded-lg bg-white/5 hover:bg-white/15 text-cyan-300 cursor-pointer"
                                    title="Edit movie"
                                  >
                                    <Edit3 size={13} />
                                  </button>
                                )}
                                {adminPermissions.canDeleteMovies && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      handleDeleteMovie(m.id, m.title, m.category)
                                    }
                                    className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-red-400 cursor-pointer"
                                    title="Delete movie"
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                )}
                              </>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white/5 text-slate-500 text-[10px]"
                                title={`Restricted: No access to ${m.category}`}
                              >
                                <Lock size={11} /> Restricted
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {adminVisibleCount < filteredMovies.length && (
                      <button
                        type="button"
                        onClick={() => setAdminVisibleCount((c) => c + 50)}
                        className="w-full py-2 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-semibold text-slate-200 cursor-pointer"
                      >
                        Load More ({filteredMovies.length - adminVisibleCount} remaining)
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Super Admin Category Manager */}
              {isSuperAdmin && (
                <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 space-y-3">
                  <h3 className="font-['Outfit',sans-serif] text-base font-bold text-white flex items-center gap-2">
                    <FolderPlus size={16} className="text-amber-400" />
                    Manage Categories ({categories.length})
                  </h3>
                  <form onSubmit={handleAddCustomCategory} className="flex gap-2">
                    <input
                      type="text"
                      value={newCategoryName}
                      onChange={(e) => setNewCategoryName(e.target.value)}
                      placeholder="New category name (e.g. Korean Drama)"
                      className="flex-1 rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-xs text-white outline-none focus:border-red-500"
                    />
                    <button
                      type="submit"
                      className="px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold cursor-pointer"
                    >
                      Add Category
                    </button>
                  </form>
                  <div className="flex flex-wrap gap-1.5">
                    {categories.map((cat) => {
                      const isDefault = DEFAULT_CATEGORIES.includes(cat);
                      return (
                        <span
                          key={cat}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#0b0d13] border border-white/10 text-[11px] text-slate-200"
                        >
                          {cat}
                          {!isDefault && (
                            <button
                              type="button"
                              onClick={() => handleRemoveCustomCategory(cat)}
                              className="text-red-400 hover:text-red-300 cursor-pointer"
                              title={`Remove ${cat}`}
                            >
                              <X size={11} />
                            </button>
                          )}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'analytics' && (() => {
        const todayKey = getTodayKey();
        const allDates = Array.from(
          new Set([...Object.keys(mergedDailyStats), ...Object.keys(visitorsByDay)])
        ).sort((a, b) => b.localeCompare(a));

        const todayUnique = Object.keys(visitorsByDay[todayKey] || {}).length;
        const todayViews = mergedDailyStats[todayKey]?.pageViews || 0;
        const todayDownloads = mergedDailyStats[todayKey]?.downloads || 0;

        const totalViews = Object.values(mergedDailyStats).reduce(
          (sum, d) => sum + Number(d?.pageViews || 0),
          0
        );
        const totalDownloads = Object.values(mergedDailyStats).reduce(
          (sum, d) => sum + Number(d?.downloads || 0),
          0
        );
        const totalVisitorSessions = Object.values(visitorsByDay).reduce(
          (sum, v) => sum + Object.keys(v || {}).length,
          0
        );

        const topMovies = topAnalyticsMovies;

        const deleteDayRecord = async (dateKey) => {
          if (!isSuperAdmin) return;
          await remove(ref(rtdb, `analytics/daily/${dateKey}`));
          await remove(ref(rtdb, `analytics/visitors/${dateKey}`));
          setStatusMsg(`Deleted analytics for ${dateKey}.`);
        };

        const clearAllAnalytics = async () => {
          if (!isSuperAdmin) return;
          if (!window.confirm('Delete ALL saved daily and movie analytics permanently?')) return;
          await remove(ref(rtdb, 'analytics'));
          setTursoDailyStats({});
          setStatusMsg('All analytics history cleared.');
        };

        return (
          <div className="space-y-6">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-4">
                <div className="text-xs text-slate-400">Today&apos;s Unique Users</div>
                <div className="text-2xl font-extrabold text-white mt-1">{todayUnique}</div>
                <div className="text-[11px] text-emerald-400 mt-0.5">{todayKey}</div>
              </div>
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-4">
                <div className="text-xs text-slate-400">Today&apos;s Page Views</div>
                <div className="text-2xl font-extrabold text-white mt-1">{todayViews}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  All-time: {totalViews}
                </div>
              </div>
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-4">
                <div className="text-xs text-slate-400">Today&apos;s Downloads</div>
                <div className="text-2xl font-extrabold text-amber-400 mt-1">{todayDownloads}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  All-time: {totalDownloads}
                </div>
              </div>
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-4">
                <div className="text-xs text-slate-400">Total Daily Visitors (Sum)</div>
                <div className="text-2xl font-extrabold text-cyan-400 mt-1">
                  {totalVisitorSessions}
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Saved days: {allDates.length}
                </div>
              </div>
            </div>

            <div className="grid lg:grid-cols-[1.2fr_0.8fr] gap-6 items-start">
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white">
                    Daily &amp; Past Traffic History
                  </h2>
                  {isSuperAdmin && allDates.length > 0 && (
                    <button
                      type="button"
                      onClick={clearAllAnalytics}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 text-xs font-semibold cursor-pointer"
                    >
                      <Trash2 size={13} /> Clear All History
                    </button>
                  )}
                </div>

                {allDates.length === 0 ? (
                  <p className="text-sm text-slate-400">
                    No traffic recorded yet. Visit the Home or Movie pages to start recording daily stats.
                  </p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-white/10 text-slate-400">
                          <th className="py-2 pr-3">Date</th>
                          <th className="py-2 px-3">Unique Users</th>
                          <th className="py-2 px-3">Page Views</th>
                          <th className="py-2 px-3">Movie Views</th>
                          <th className="py-2 px-3">Downloads</th>
                          {isSuperAdmin && <th className="py-2 pl-3 text-right">Action</th>}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/5">
                        {allDates.map((dateKey) => {
                          const row = mergedDailyStats[dateKey] || {};
                          const uniq = Object.keys(visitorsByDay[dateKey] || {}).length;
                          return (
                            <tr key={dateKey} className="text-slate-200">
                              <td className="py-2.5 pr-3 font-semibold">
                                {dateKey} {dateKey === todayKey && <span className="text-emerald-400">(Today)</span>}
                              </td>
                              <td className="py-2.5 px-3">{uniq}</td>
                              <td className="py-2.5 px-3">{row.pageViews || 0}</td>
                              <td className="py-2.5 px-3">{row.movieViews || 0}</td>
                              <td className="py-2.5 px-3 text-amber-300">{row.downloads || 0}</td>
                              {isSuperAdmin && (
                                <td className="py-2.5 pl-3 text-right">
                                  <button
                                    type="button"
                                    onClick={() => deleteDayRecord(dateKey)}
                                    className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-red-400 cursor-pointer"
                                    title={`Delete ${dateKey}`}
                                  >
                                    <Trash2 size={13} />
                                  </button>
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 space-y-4">
                <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white">
                  Top Movies (Views &amp; Downloads)
                </h2>
                {topMovies.length === 0 ? (
                  <p className="text-sm text-slate-400">No movie views recorded yet.</p>
                ) : (
                  <div className="space-y-2.5 max-h-[60vh] overflow-y-auto pr-1">
                    {topMovies.map((m) => (
                      <div
                        key={m.id}
                        className="rounded-xl bg-[#0b0d13] border border-white/10 p-3 flex items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-white truncate">
                            {m.title}
                          </div>
                          <div className="text-xs text-slate-400 flex items-center gap-3 mt-0.5">
                            <span className="inline-flex items-center gap-1">
                              <Eye size={12} /> {m.views || 0} views
                            </span>
                            <span className="inline-flex items-center gap-1 text-emerald-400">
                              <Download size={12} /> {m.downloads || 0} downloads
                            </span>
                          </div>
                        </div>
                        {isSuperAdmin && (
                          <button
                            type="button"
                            onClick={() => remove(ref(rtdb, `analytics/movies/${m.id}`))}
                            className="p-1.5 rounded-lg bg-white/5 hover:bg-red-500/20 text-red-400 cursor-pointer shrink-0"
                            title="Delete movie stats"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {tab === 'admins' && isSuperAdmin && (
        <div className="grid lg:grid-cols-2 gap-6 items-start">
          <form
            onSubmit={handleGrantAdmin}
            className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4"
          >
            <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
              <UserPlus size={19} className="text-amber-400" />
              Grant Super Admin / Sub-Admin Access
            </h2>

            {usersList.length > 0 && (
              <div className="space-y-1">
                <label className="text-xs text-slate-400">
                  Quick-fill from registered users:
                </label>
                <select
                  onChange={(e) => {
                    const selected = usersList.find((u) => u.uid === e.target.value);
                    if (selected) {
                      setNewAdminUid(selected.uid);
                      setNewAdminEmail(selected.email || '');
                      setNewAdminName(selected.displayName || '');
                    }
                  }}
                  defaultValue=""
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-xs text-white"
                >
                  <option value="">-- Select a registered user --</option>
                  {usersList.map((u) => (
                    <option key={u.uid} value={u.uid}>
                      {u.displayName || u.email} ({u.email})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <input
              type="text"
              required
              placeholder="User Firebase UID *"
              value={newAdminUid}
              onChange={(e) => setNewAdminUid(e.target.value)}
              className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white"
            />
            <input
              type="email"
              placeholder="Email"
              value={newAdminEmail}
              onChange={(e) => setNewAdminEmail(e.target.value)}
              className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white"
            />
            <div className="grid sm:grid-cols-2 gap-3">
              <input
                type="text"
                placeholder="Display Name"
                value={newAdminName}
                onChange={(e) => setNewAdminName(e.target.value)}
                className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white"
              />
              <input
                type="text"
                placeholder="Phone / WhatsApp (optional)"
                value={newAdminPhone}
                onChange={(e) => setNewAdminPhone(e.target.value)}
                className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white"
              />
            </div>
            <input
              type="text"
              placeholder="Admin Notes / Department (e.g. Bollywood Uploader)"
              value={newAdminNotes}
              onChange={(e) => setNewAdminNotes(e.target.value)}
              className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white"
            />
            <select
              value={newAdminRole}
              onChange={(e) => setNewAdminRole(e.target.value)}
              className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white"
            >
              <option value="sub_admin">Sub-Admin (Custom Permissions)</option>
              <option value="super_admin">Super Admin (Full Control + Manage Admins)</option>
            </select>

            {newAdminRole === 'sub_admin' && (
              <div className="space-y-3">
                <div className="rounded-xl bg-[#0b0d13] border border-white/10 p-3.5 space-y-2">
                  <div className="text-xs font-semibold text-slate-300">Sub-Admin Permissions:</div>
                  <div className="grid grid-cols-2 gap-2 text-xs text-slate-300">
                    {[
                      ['canAddMovies', 'Add Movies'],
                      ['canEditMovies', 'Edit Movies'],
                      ['canDeleteMovies', 'Delete Movies'],
                      ['canViewAnalytics', 'View Analytics'],
                    ].map(([key, label]) => (
                      <label key={key} className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={newAdminPerms[key]}
                          onChange={(e) =>
                            setNewAdminPerms({ ...newAdminPerms, [key]: e.target.checked })
                          }
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                </div>

                <div className="rounded-xl bg-[#0b0d13] border border-white/10 p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-300">
                      Category Access:
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setNewAdminCategoryAccess('all')}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer border ${
                          newAdminCategoryAccess === 'all'
                            ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                            : 'bg-[#131722] border-white/10 text-slate-400'
                        }`}
                      >
                        All Categories
                      </button>
                      <button
                        type="button"
                        onClick={() => setNewAdminCategoryAccess('specific')}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer border ${
                          newAdminCategoryAccess === 'specific'
                            ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-300'
                            : 'bg-[#131722] border-white/10 text-slate-400'
                        }`}
                      >
                        Category-wise
                      </button>
                    </div>
                  </div>
                  {newAdminCategoryAccess === 'specific' && (
                    <div className="grid grid-cols-2 gap-2 text-xs text-slate-300 pt-1">
                      {categories.map((cat) => (
                        <label
                          key={cat}
                          className="inline-flex items-center gap-2 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={Boolean(newAdminAllowedCategories[cat])}
                            onChange={(e) =>
                              setNewAdminAllowedCategories({
                                ...newAdminAllowedCategories,
                                [cat]: e.target.checked,
                              })
                            }
                          />
                          {cat}
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
            <button
              type="submit"
              className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold text-sm cursor-pointer"
            >
              Grant Admin Access
            </button>
          </form>

          <div className="space-y-6">
            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-['Outfit',sans-serif] text-xl font-bold text-white flex items-center gap-2">
                  <Shield size={19} className="text-cyan-400" />
                  Admin Team ({filteredAdmins.length})
                </h2>
                <div className="relative w-full sm:w-56">
                  <Search
                    size={13}
                    className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
                  />
                  <input
                    type="text"
                    value={adminSearch}
                    onChange={(e) => setAdminSearch(e.target.value)}
                    placeholder="Search admins..."
                    className="w-full rounded-xl bg-[#0b0d13] border border-white/10 pl-8 pr-3 py-1.5 text-xs text-white outline-none focus:border-red-500"
                  />
                </div>
              </div>
              <div className="space-y-3">
                {filteredAdmins.map((adm) => {
                  const isSelf = adm.uid === user.uid;
                  const perms = adm.permissions || {
                    canAddMovies: true,
                    canEditMovies: true,
                    canDeleteMovies: false,
                    canViewAnalytics: true,
                  };
                  const admCatMode = adm.categoryAccess === 'specific' ? 'specific' : 'all';
                  const admCatsMap = adm.allowedCategories || {};
                  return (
                    <div
                      key={adm.uid}
                      className="rounded-xl bg-[#0b0d13] border border-white/10 p-4 space-y-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-bold text-white">
                              {adm.displayName || adm.email} {isSelf && '(You)'}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                adm.role === 'super_admin'
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : 'bg-cyan-500/20 text-cyan-300'
                              }`}
                            >
                              {adm.role}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                adm.active
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-red-500/20 text-red-300'
                              }`}
                            >
                              {adm.active ? 'Active' : 'Paused'}
                            </span>
                          </div>
                          <div className="text-xs text-slate-400">{adm.email}</div>
                          {adm.phone && (
                            <div className="text-xs text-slate-400">Phone: {adm.phone}</div>
                          )}
                          {adm.notes && (
                            <div className="text-xs text-slate-300">Note: {adm.notes}</div>
                          )}
                          <div className="text-[11px] text-slate-500 pt-1 space-y-0.5">
                            <div>UID: {adm.uid}</div>
                            <div>
                              Added: {adm.createdAt ? new Date(adm.createdAt).toLocaleString() : '—'}
                              {adm.addedByEmail ? ` by ${adm.addedByEmail}` : ''}
                            </div>
                            <div>
                              Last Login:{' '}
                              {adm.lastLoginAt ? new Date(adm.lastLoginAt).toLocaleString() : '—'}
                              {adm.lastActionAt
                                ? ` • Last Action: ${new Date(adm.lastActionAt).toLocaleString()}`
                                : ''}
                            </div>
                          </div>
                        </div>

                        {!isSelf && (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleChangeAdminRole(adm)}
                              className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-white cursor-pointer"
                            >
                              Switch Role
                            </button>
                            <button
                              type="button"
                              onClick={() => handleToggleAdminActive(adm)}
                              className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs text-amber-300 cursor-pointer"
                            >
                              {adm.active ? 'Pause' : 'Activate'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveAdmin(adm)}
                              className="p-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-400 cursor-pointer"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        )}
                      </div>

                      {!isSelf && adm.role === 'sub_admin' && (
                        <div className="pt-2 border-t border-white/10 space-y-2.5">
                          <div className="flex flex-wrap gap-2">
                            {[
                              ['canAddMovies', 'Add'],
                              ['canEditMovies', 'Edit'],
                              ['canDeleteMovies', 'Delete'],
                              ['canViewAnalytics', 'Analytics'],
                            ].map(([key, label]) => (
                              <button
                                key={key}
                                type="button"
                                onClick={() => handleToggleSubAdminPerm(adm, key)}
                                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold cursor-pointer border ${
                                  perms[key]
                                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                    : 'bg-white/5 border-white/10 text-slate-400'
                                }`}
                              >
                                {label}: {perms[key] ? 'ON' : 'OFF'}
                              </button>
                            ))}
                          </div>

                          <div className="space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[11px] text-slate-400">
                                Category Access:
                              </span>
                              <button
                                type="button"
                                onClick={() => handleToggleAdminCategoryMode(adm)}
                                className={`px-2.5 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer border ${
                                  admCatMode === 'all'
                                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                    : 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                                }`}
                              >
                                {admCatMode === 'all'
                                  ? 'All Categories (Click for Category-wise)'
                                  : 'Category-wise (Click for All)'}
                              </button>
                            </div>
                            {admCatMode === 'specific' && (
                              <div className="flex flex-wrap gap-1.5">
                                {categories.map((cat) => {
                                  const hasCat = Boolean(admCatsMap[cat]);
                                  return (
                                    <button
                                      key={cat}
                                      type="button"
                                      onClick={() => handleToggleAdminCategoryItem(adm, cat)}
                                      className={`px-2 py-0.5 rounded-md text-[11px] font-medium cursor-pointer border ${
                                        hasCat
                                          ? 'bg-cyan-500/20 border-cyan-500/40 text-cyan-200'
                                          : 'bg-white/5 border-white/10 text-slate-400'
                                      }`}
                                    >
                                      {hasCat ? '✓ ' : ''}
                                      {cat}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white flex items-center gap-2">
                  <Activity size={18} className="text-emerald-400" />
                  Live Admin Activity Log ({filteredLogs.length})
                </h2>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={logSearch}
                    onChange={(e) => setLogSearch(e.target.value)}
                    placeholder="Filter logs..."
                    className="rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-1.5 text-xs text-white outline-none focus:border-red-500"
                  />
                  {adminLogs.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearAdminLogs}
                      className="px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 text-xs font-semibold cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
              {filteredLogs.length === 0 ? (
                <p className="text-xs text-slate-400">No admin actions match this filter.</p>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {filteredLogs.map((log) => (
                    <div
                      key={log.id}
                      className="rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-xs flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <span className="font-bold text-white">{log.action}</span>:{' '}
                        <span className="text-amber-300">{log.target}</span>
                        <div className="text-[11px] text-slate-400">
                          {log.actorEmail} ({log.actorRole})
                        </div>
                      </div>
                      <span className="text-[11px] text-slate-500 shrink-0">
                        {log.timestamp ? new Date(log.timestamp).toLocaleString() : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === 'apk' && isSuperAdmin && (
        <div className="grid lg:grid-cols-[440px_1fr] gap-6 items-start">
          {/* Add / Update APK Release Form */}
          <form
            onSubmit={handleSaveAppApk}
            className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white flex items-center gap-2">
                <Smartphone size={18} className="text-emerald-400" />
                {liveApkConfig ? 'Update Latest APK' : 'Add Android APK'}
              </h2>
              {liveApkConfig && (
                <button
                  type="button"
                  onClick={handleBumpApkVersion}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[11px] font-bold cursor-pointer"
                >
                  <Plus size={12} /> New Update
                </button>
              )}
            </div>

            <div className="space-y-1">
              <label className="text-xs text-slate-300 font-medium">App Name *</label>
              <input
                type="text"
                required
                value={currentApkForm.appName}
                onChange={(e) => updateApkField('appName', e.target.value)}
                placeholder="FilmyHub App"
                className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-slate-300 font-medium">Version Name *</label>
                <input
                  type="text"
                  required
                  value={currentApkForm.versionName}
                  onChange={(e) => updateApkField('versionName', e.target.value)}
                  placeholder="1.0.0"
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-300 font-medium">Build / Version Code</label>
                <input
                  type="number"
                  min="1"
                  value={currentApkForm.versionCode}
                  onChange={(e) => updateApkField('versionCode', e.target.value)}
                  placeholder="1"
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
                />
              </div>
            </div>

            {/* Upload Local .apk File Directly */}
            <div className="rounded-xl bg-[#0b0d13] border border-dashed border-emerald-500/40 p-3.5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-bold text-emerald-300 flex items-center gap-1.5">
                  <Upload size={14} /> Upload APK File (.apk)
                </span>
                <select
                  value={apkUploadMode}
                  onChange={(e) => setApkUploadMode(e.target.value)}
                  aria-label="APK upload destination"
                  className="rounded-lg bg-[#131722] border border-white/10 px-2 py-1 text-[11px] text-slate-200"
                >
                  <option value="auto">Auto (Firebase → Turso Free)</option>
                  <option value="turso">Turso Free Cloud (≤ 50 MB)</option>
                  <option value="firebase">Firebase Storage (≤ 250 MB)</option>
                </select>
              </div>

              <input
                ref={apkFileInputRef}
                type="file"
                accept=".apk,application/vnd.android.package-archive"
                onChange={handleSelectApkFile}
                className="hidden"
              />

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => apkFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Upload size={13} />
                  {selectedApkFile ? 'Change .apk File' : 'Choose .apk File'}
                </button>

                {selectedApkFile && (
                  <>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleUploadSelectedApkOnly}
                      className="px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
                    >
                      Upload Only
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => {
                        setSelectedApkFile(null);
                        setApkUploadProgress(0);
                        setApkUploadLabel('');
                      }}
                      aria-label="Clear selected APK file"
                      className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-slate-300 cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  </>
                )}
              </div>

              {selectedApkFile && (
                <div className="text-[11px] text-slate-300 flex items-center justify-between gap-2 bg-black/40 rounded-lg px-2.5 py-1.5">
                  <span className="truncate font-semibold">{selectedApkFile.name}</span>
                  <span className="text-emerald-300 shrink-0">
                    {formatApkFileSize(selectedApkFile.size)}
                  </span>
                </div>
              )}

              {(apkUploadProgress > 0 || apkUploadLabel) && (
                <div className="space-y-1">
                  <div className="w-full h-2 rounded-full bg-white/10 overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${apkUploadProgress}%` }}
                    />
                  </div>
                  <div className="text-[11px] text-emerald-300 flex items-center justify-between">
                    <span>{apkUploadLabel || 'Uploading...'}</span>
                    <span>{apkUploadProgress}%</span>
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs text-slate-300 font-medium">
                  APK Download URL {selectedApkFile ? '(Auto-filled on Upload)' : '*'}
                </label>
                <button
                  type="button"
                  disabled={apkTesting || !currentApkForm.apkUrl}
                  onClick={handleTestApkUrl}
                  className="px-2.5 py-0.5 rounded-md bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-500/40 text-cyan-300 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                >
                  {apkTesting ? 'Checking...' : 'Test Link'}
                </button>
              </div>
              <input
                type="text"
                required={!selectedApkFile}
                value={currentApkForm.apkUrl}
                onChange={(e) => {
                  updateApkField('apkUrl', e.target.value);
                  updateApkField('chunkedTurso', false);
                  updateApkField('tursoApkId', '');
                }}
                placeholder="Upload .apk above OR paste direct link (https://...)"
                className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
              />
              {apkTestMsg && (
                <p className="text-[11px] text-cyan-300 pt-0.5">{apkTestMsg}</p>
              )}
            </div>

            <div className="space-y-1">
              <label className="text-xs text-slate-300 font-medium">Backup Mirror URL (Optional)</label>
              <input
                type="text"
                value={currentApkForm.backupUrl}
                onChange={(e) => updateApkField('backupUrl', e.target.value)}
                placeholder="https://pixeldrain.com/u/..."
                className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-slate-300 font-medium">File Size</label>
                <input
                  type="text"
                  value={currentApkForm.fileSize}
                  onChange={(e) => updateApkField('fileSize', e.target.value)}
                  placeholder="22.5 MB"
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-slate-300 font-medium">Min Android</label>
                <input
                  type="text"
                  value={currentApkForm.minAndroid}
                  onChange={(e) => updateApkField('minAndroid', e.target.value)}
                  placeholder="Android 7.0+"
                  className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-slate-300 font-medium">What&apos;s New / Release Notes</label>
              <textarea
                rows={3}
                value={currentApkForm.whatsNew}
                onChange={(e) => updateApkField('whatsNew', e.target.value)}
                placeholder="• Faster video loading&#10;• Fixed download mirrors&#10;• Personalized Featured Hero"
                className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3 py-2 text-sm text-white outline-none focus:border-red-500"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-slate-200 cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(currentApkForm.enabled)}
                onChange={(e) => updateApkField('enabled', e.target.checked)}
                className="rounded border-white/20"
              />
              Show &ldquo;Download Latest APK&rdquo; button live to users
            </label>

            <div className="rounded-xl bg-[#0b0d13] border border-white/10 p-3 text-[11px] text-slate-400 space-y-1">
              <div className="font-semibold text-slate-200">Free APK Hosting Tip:</div>
              <p>
                Upload your <code>.apk</code> file to <strong>GitHub Releases</strong>,{' '}
                <strong>Pixeldrain</strong>, <strong>Cloudflare R2</strong>, or place it in{' '}
                <code>public/downloads/app.apk</code> and paste the link above so users download at full speed.
              </p>
            </div>

            <div className="flex gap-2">
              <button
                type="submit"
                disabled={saving}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-sm cursor-pointer"
              >
                {saving
                  ? selectedApkFile
                    ? `Uploading & Saving (${apkUploadProgress}%)...`
                    : 'Saving APK...'
                  : selectedApkFile
                  ? liveApkConfig
                    ? 'Upload & Update Latest APK'
                    : 'Upload & Publish APK'
                  : liveApkConfig
                  ? 'Update Latest APK'
                  : 'Publish New APK'}
              </button>
              {(apkForm || selectedApkFile) && (
                <button
                  type="button"
                  onClick={() => {
                    setApkForm(null);
                    setSelectedApkFile(null);
                    setApkUploadProgress(0);
                    setApkUploadLabel('');
                    setApkTestMsg('');
                  }}
                  className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-sm text-white cursor-pointer"
                >
                  Reset
                </button>
              )}
            </div>
          </form>

          {/* Current Live Release + Rollback History */}
          <div className="space-y-6">
            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white">
                  Current Live APK Release
                </h2>
                <Link
                  to="/app"
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-slate-200"
                >
                  Preview User Download Page <ExternalLink size={12} />
                </Link>
              </div>

              {!liveApkConfig ? (
                <div className="rounded-xl border border-dashed border-white/15 bg-[#0b0d13] p-8 text-center text-sm text-slate-400">
                  No Android APK published yet. Fill out the form on the left to add your first APK release!
                </div>
              ) : (
                <div className="rounded-xl bg-[#0b0d13] border border-white/10 p-4 space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-base font-extrabold text-white">
                          {liveApkConfig.appName}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-xs font-bold">
                          v{liveApkConfig.versionName} (Build #{liveApkConfig.versionCode})
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            liveApkConfig.enabled
                              ? 'bg-cyan-500/20 text-cyan-300'
                              : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          {liveApkConfig.enabled ? 'Visible to Users' : 'Hidden Draft'}
                        </span>
                      </div>
                      <div className="text-xs text-slate-400 mt-1 flex flex-wrap gap-3">
                        {liveApkConfig.fileSize && <span>Size: {liveApkConfig.fileSize}</span>}
                        <span>Min OS: {liveApkConfig.minAndroid}</span>
                        <span>
                          Updated:{' '}
                          {liveApkConfig.updatedAt
                            ? new Date(liveApkConfig.updatedAt).toLocaleString()
                            : 'Just now'}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <ApkDownloadButton
                        apk={liveApkConfig}
                        label="Download"
                        iconSize={13}
                        trackAnalytics={false}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold"
                      />
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleDeleteAppApk}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 text-red-300 text-xs font-semibold cursor-pointer"
                      >
                        <Trash2 size={13} /> Delete
                      </button>
                    </div>
                  </div>

                  {liveApkConfig.whatsNew && (
                    <div className="text-xs text-slate-300 whitespace-pre-line border-t border-white/10 pt-2.5">
                      <span className="font-semibold text-white block mb-1">What&apos;s New:</span>
                      {liveApkConfig.whatsNew}
                    </div>
                  )}

                  <div className="text-[11px] text-slate-500 break-all border-t border-white/5 pt-2">
                    Primary URL: {liveApkConfig.apkUrl}
                    {liveApkConfig.backupUrl && (
                      <div className="mt-0.5">Backup Mirror: {liveApkConfig.backupUrl}</div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {Array.isArray(liveApkConfig?.history) && liveApkConfig.history.length > 0 && (
              <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-3">
                <h3 className="font-['Outfit',sans-serif] text-base font-bold text-white flex items-center gap-2">
                  <RotateCcw size={16} className="text-amber-400" />
                  Previous Versions ({liveApkConfig.history.length})
                </h3>
                <div className="space-y-2">
                  {liveApkConfig.history.map((item, idx) => (
                    <div
                      key={`${item.versionName}-${idx}`}
                      className="rounded-xl bg-[#0b0d13] border border-white/10 p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="font-bold text-white">
                          v{item.versionName} (Build #{item.versionCode})
                          {item.fileSize ? ` • ${item.fileSize}` : ''}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate max-w-md">
                          {item.apkUrl}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => handleRestoreApkVersion(item)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-300 text-[11px] font-bold cursor-pointer"
                      >
                        <RotateCcw size={12} /> Restore
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'ads' && isSuperAdmin && (
        <div className="space-y-6">
          {/* Live Ad Status & Quick Kill/Resume Bar */}
          <div className="rounded-2xl bg-[#131722] border border-amber-500/30 p-5 sm:p-6 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Megaphone size={18} className="text-amber-400" />
                <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white">
                  Real-Time Download &amp; Interstitial Ads Manager
                </h2>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border ${
                    currentAdsConfig.enabled && activeResolvedAd
                      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                      : currentAdsConfig.enabled
                        ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                        : 'bg-slate-500/15 text-slate-300 border-white/15'
                  }`}
                >
                  {currentAdsConfig.enabled && activeResolvedAd
                    ? activeResolvedAd.isFallback
                      ? 'LIVE (BACKUP FAILOVER)'
                      : 'LIVE NOW'
                    : currentAdsConfig.enabled
                      ? 'WAITING FOR AD ACCOUNT'
                      : 'ADS PAUSED'}
                </span>
              </div>
              <p className="text-xs text-slate-400">
                {activeResolvedAd ? (
                  <>
                    Serving{' '}
                    <span className="text-white font-semibold">
                      {activeResolvedAd.slot.label}
                    </span>{' '}
                    ({activeResolvedAd.slot.network.toUpperCase()}) near download server links.
                    Switch accounts below anytime in 1 click without redeploying.
                  </>
                ) : currentAdsConfig.enabled ? (
                  'Master toggle is ON, but no active ad account is configured yet. Add a Monetag or Adsterra account below to start showing ads.'
                ) : (
                  'Add a Monetag or Adsterra Direct Link / Script / Banner account and set it Active Live.'
                )}
              </p>
            </div>

            <button
              type="button"
              disabled={saving}
              onClick={() =>
                persistAdsUpdate(
                  {
                    ...currentAdsConfig,
                    enabled: !currentAdsConfig.enabled,
                  },
                  currentAdsConfig.enabled ? 'Paused Global Ads' : 'Turned Global Ads LIVE',
                  activeResolvedAd?.slot?.label || 'Master Switch',
                )
              }
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-xs font-bold cursor-pointer transition-colors disabled:opacity-50 ${
                currentAdsConfig.enabled
                  ? 'bg-red-500/20 hover:bg-red-500/30 border border-red-500/40 text-red-200'
                  : 'bg-emerald-500 hover:bg-emerald-400 text-black'
              }`}
            >
              <Zap size={14} />
              {currentAdsConfig.enabled ? 'Pause All Ads' : 'Enable Ads Live'}
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            {/* Left Column: Global Delivery Settings + Add/Edit Account Form */}
            <div className="space-y-6">
              <form
                onSubmit={handleSaveAdsGlobalSettings}
                className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-['Outfit',sans-serif] text-base font-bold text-white flex items-center gap-2">
                    <ShieldCheck size={17} className="text-emerald-400" />
                    Delivery &amp; Failover Settings
                  </h3>
                  {adsConfigDraft && (
                    <button
                      type="button"
                      onClick={() => setAdsConfigDraft(null)}
                      className="text-xs text-slate-400 hover:text-white cursor-pointer"
                    >
                      Reset draft
                    </button>
                  )}
                </div>

                <label className="flex items-center gap-2.5 text-sm text-white font-medium cursor-pointer">
                  <input
                    type="checkbox"
                    checked={currentAdsConfig.enabled}
                    onChange={(e) => updateAdsSettingField('enabled', e.target.checked)}
                    className="w-4 h-4 accent-amber-500"
                  />
                  Show ads on movie download pages (Real-Time ON/OFF)
                </label>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Download Click Ad Behavior
                  </label>
                  <select
                    value={currentAdsConfig.triggerMode}
                    onChange={(e) => updateAdsSettingField('triggerMode', e.target.value)}
                    className="w-full px-3 py-2.5 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                  >
                    {AD_TRIGGER_MODES.map((mode) => (
                      <option key={mode.id} value={mode.id}>
                        {mode.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Interstitial Countdown (0–10s)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={10}
                      value={currentAdsConfig.countdownSeconds}
                      onChange={(e) =>
                        updateAdsSettingField(
                          'countdownSeconds',
                          Math.min(10, Math.max(0, Number(e.target.value) || 0)),
                        )
                      }
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Ad Cooldown per Visitor (sec)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={300}
                      value={currentAdsConfig.cooldownSeconds}
                      onChange={(e) =>
                        updateAdsSettingField(
                          'cooldownSeconds',
                          Math.min(300, Math.max(0, Number(e.target.value) || 0)),
                        )
                      }
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    />
                  </div>
                </div>

                <label className="flex items-center gap-2.5 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={currentAdsConfig.showBannerNearDownloads}
                    onChange={(e) =>
                      updateAdsSettingField('showBannerNearDownloads', e.target.checked)
                    }
                    className="w-4 h-4 accent-amber-500"
                  />
                  Show Sponsored Partner / Banner card inside Download Links box
                </label>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Primary Active Account
                    </label>
                    <select
                      value={currentAdsConfig.activeSlotId}
                      onChange={(e) => updateAdsSettingField('activeSlotId', e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    >
                      <option value="">-- Auto / None --</option>
                      {currentAdsConfig.slots.map((slot) => (
                        <option key={slot.id} value={slot.id}>
                          {slot.label} ({slot.network.toUpperCase()})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Auto-Backup Failover Account
                    </label>
                    <select
                      value={currentAdsConfig.fallbackSlotId}
                      onChange={(e) => updateAdsSettingField('fallbackSlotId', e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    >
                      <option value="">-- Auto First Active --</option>
                      {currentAdsConfig.slots.map((slot) => (
                        <option key={slot.id} value={slot.id}>
                          {slot.label} ({slot.network.toUpperCase()})
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={saving}
                  className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-black text-sm font-bold cursor-pointer disabled:opacity-50"
                >
                  {saving ? 'Syncing Live...' : 'Save Ad Settings Live'}
                </button>
              </form>

              {/* Add / Edit Monetag or Adsterra Account */}
              <form
                onSubmit={handleAddOrUpdateAdSlot}
                className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-['Outfit',sans-serif] text-base font-bold text-white flex items-center gap-2">
                    <Plus size={17} className="text-amber-400" />
                    {editingAdSlotId ? 'Edit Ad Account' : 'Add Monetag / Adsterra Account'}
                  </h3>
                  {editingAdSlotId && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditingAdSlotId('');
                        setAdSlotForm(emptyAdSlotForm);
                      }}
                      className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-white cursor-pointer"
                    >
                      <X size={13} /> Cancel Edit
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      Account Name / Label *
                    </label>
                    <input
                      type="text"
                      required
                      value={adSlotForm.label}
                      onChange={(e) =>
                        setAdSlotForm((prev) => ({ ...prev, label: e.target.value }))
                      }
                      placeholder="e.g. Monetag Primary #1"
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Ad Network</label>
                    <select
                      value={adSlotForm.network}
                      onChange={(e) =>
                        setAdSlotForm((prev) => ({ ...prev, network: e.target.value }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    >
                      {AD_NETWORKS.map((net) => (
                        <option key={net.id} value={net.id}>
                          {net.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Direct Link / Smartlink URL (Recommended for Download Clicks &amp; Interstitial)
                  </label>
                  <input
                    type="text"
                    value={adSlotForm.directLinkUrl}
                    onChange={(e) =>
                      setAdSlotForm((prev) => ({ ...prev, directLinkUrl: e.target.value }))
                    }
                    placeholder="https://... (Monetag Direct Link or Adsterra Smartlink)"
                    className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Backup Direct Link URL (Optional secondary link on same account)
                  </label>
                  <input
                    type="text"
                    value={adSlotForm.backupDirectLinkUrl}
                    onChange={(e) =>
                      setAdSlotForm((prev) => ({
                        ...prev,
                        backupDirectLinkUrl: e.target.value,
                      }))
                    }
                    placeholder="https://..."
                    className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block text-xs text-slate-400 mb-1">
                      Script Tag or URL (Monetag MultiTag / Adsterra Social Bar)
                    </label>
                    <input
                      type="text"
                      value={adSlotForm.scriptUrl}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const parsed = parseAdTagInput(raw);
                        setAdSlotForm((prev) => ({
                          ...prev,
                          scriptUrl: raw,
                          zoneId: prev.zoneId || parsed.zoneId || '',
                        }));
                      }}
                      placeholder='Paste <script src="..."> or https://...js'
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    />
                    {adSlotForm.scriptUrl.includes('<') && (
                      <p className="mt-1 text-[11px] text-emerald-400 truncate">
                        Extracted HTTPS src: {parseAdTagInput(adSlotForm.scriptUrl).url || 'Invalid URL'}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">Zone ID (Optional)</label>
                    <input
                      type="text"
                      value={adSlotForm.zoneId}
                      onChange={(e) =>
                        setAdSlotForm((prev) => ({ ...prev, zoneId: e.target.value }))
                      }
                      placeholder="e.g. 8812345"
                      className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Banner Iframe URL or &lt;iframe src=&quot;...&quot;&gt; (Optional inside Interstitial)
                  </label>
                  <input
                    type="text"
                    value={adSlotForm.bannerUrl}
                    onChange={(e) =>
                      setAdSlotForm((prev) => ({ ...prev, bannerUrl: e.target.value }))
                    }
                    placeholder="https://... banner embed URL"
                    className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1">Admin Notes (Optional)</label>
                  <input
                    type="text"
                    value={adSlotForm.notes}
                    onChange={(e) =>
                      setAdSlotForm((prev) => ({ ...prev, notes: e.target.value }))
                    }
                    placeholder="Account email / backup notes"
                    className="w-full px-3 py-2 rounded-xl bg-[#0b0d13] border border-white/15 text-sm text-white"
                  />
                </div>

                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={adSlotForm.active}
                    onChange={(e) =>
                      setAdSlotForm((prev) => ({ ...prev, active: e.target.checked }))
                    }
                    className="w-4 h-4 accent-emerald-500"
                  />
                  Account Active / Ready to Serve
                </label>

                <button
                  type="submit"
                  disabled={saving}
                  className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-bold cursor-pointer disabled:opacity-50"
                >
                  {saving
                    ? 'Saving Live...'
                    : editingAdSlotId
                      ? 'Update Ad Account Live'
                      : 'Save & Add Ad Account'}
                </button>
              </form>
            </div>

            {/* Right Column: Configured Accounts with 1-Click Instant Switch */}
            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-4">
              <div>
                <h3 className="font-['Outfit',sans-serif] text-base font-bold text-white flex items-center gap-2">
                  <Zap size={17} className="text-amber-400" />
                  Saved Ad Accounts ({currentAdsConfig.slots.length})
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  Instant 1-click failover: if one Monetag or Adsterra account has any issue, tap{' '}
                  <span className="text-white font-semibold">Set Active Live</span> on any backup
                  account to switch all users in real time.
                </p>
              </div>

              {currentAdsConfig.slots.length === 0 ? (
                <div className="rounded-xl bg-[#0b0d13] border border-dashed border-white/15 p-6 text-center text-xs text-slate-400">
                  No ad accounts added yet. Use the form on the left to add your Monetag or Adsterra
                  accounts so you can hot-swap between them anytime.
                </div>
              ) : (
                <div className="space-y-3">
                  {currentAdsConfig.slots.map((slot) => {
                    const isPrimary = currentAdsConfig.activeSlotId === slot.id;
                    const isServingNow = activeResolvedAd?.slot?.id === slot.id;
                    const isBackup = currentAdsConfig.fallbackSlotId === slot.id;
                    const usable = isUsableAdSlot(slot);

                    return (
                      <div
                        key={slot.id}
                        className={`rounded-xl border p-4 space-y-3 transition-colors ${
                          isServingNow
                            ? 'bg-emerald-500/10 border-emerald-500/40'
                            : 'bg-[#0b0d13] border-white/10'
                        }`}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-bold text-sm text-white">{slot.label}</span>
                              <span className="px-2 py-0.5 rounded bg-white/10 text-[10px] font-bold uppercase text-slate-300">
                                {slot.network}
                              </span>
                              {isServingNow && (
                                <span className="px-2 py-0.5 rounded bg-emerald-500 text-black text-[10px] font-extrabold">
                                  {isPrimary ? 'ACTIVE LIVE' : 'SERVING AS BACKUP'}
                                </span>
                              )}
                              {!isServingNow && isBackup && (
                                <span className="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 text-[10px] font-bold">
                                  BACKUP
                                </span>
                              )}
                              {!slot.active && (
                                <span className="px-2 py-0.5 rounded bg-red-500/20 text-red-300 border border-red-500/30 text-[10px] font-bold">
                                  PAUSED
                                </span>
                              )}
                              {slot.active && !usable && (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px] font-bold">
                                  <ShieldAlert size={11} /> No URLs set
                                </span>
                              )}
                            </div>
                            {slot.notes && (
                              <p className="text-[11px] text-slate-400 mt-1">{slot.notes}</p>
                            )}
                          </div>
                        </div>

                        <div className="text-[11px] text-slate-400 space-y-1 break-all">
                          {slot.directLinkUrl && (
                            <div>
                              <span className="text-slate-300 font-semibold">Direct Link:</span>{' '}
                              {slot.directLinkUrl}
                            </div>
                          )}
                          {slot.backupDirectLinkUrl && (
                            <div>
                              <span className="text-slate-300 font-semibold">Backup Link:</span>{' '}
                              {slot.backupDirectLinkUrl}
                            </div>
                          )}
                          {slot.scriptUrl && (
                            <div>
                              <span className="text-slate-300 font-semibold">Script:</span>{' '}
                              {slot.scriptUrl}
                              {slot.zoneId ? ` (Zone: ${slot.zoneId})` : ''}
                            </div>
                          )}
                          {slot.bannerUrl && (
                            <div>
                              <span className="text-slate-300 font-semibold">Banner:</span>{' '}
                              {slot.bannerUrl}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          {!isPrimary && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => handleSwitchActiveAdSlot(slot.id)}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black text-xs font-bold cursor-pointer disabled:opacity-50"
                            >
                              <Zap size={12} /> Set Active Live
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleToggleAdSlotActive(slot.id)}
                            className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
                          >
                            {slot.active ? 'Pause' : 'Enable'}
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleEditAdSlot(slot)}
                            className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/15 text-slate-200 text-xs font-semibold cursor-pointer disabled:opacity-50"
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleDeleteAdSlot(slot.id)}
                            className="px-3 py-1.5 rounded-lg bg-red-500/15 hover:bg-red-500/25 border border-red-500/30 text-red-300 text-xs font-semibold cursor-pointer disabled:opacity-50"
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}


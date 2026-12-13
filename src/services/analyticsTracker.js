import { increment, ref, serverTimestamp, set, update } from 'firebase/database';
import { rtdb } from '../firebase';
import { sanitizeText } from '../utils/security';
import { isRtdbHealthyNow, markRtdbDegraded } from './movieDataSource';
import { syncAnalyticsToTurso } from './tursoBackup';

const VISITOR_KEY = 'filmyhub_visitor_id';
const VIEW_THROTTLE_PREFIX = 'filmyhub_pv_';
const MOVIE_VIEW_SET_KEY = 'filmyhub_mv_seen_v1';
const PAGE_VIEW_COOLDOWN_MS = 60 * 1000;

export function getVisitorId() {
  try {
    let id = localStorage.getItem(VISITOR_KEY);
    if (!id || !/^[A-Za-z0-9_-]{4,64}$/.test(id)) {
      id = `v_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      localStorage.setItem(VISITOR_KEY, id);
    }
    return id.slice(0, 64);
  } catch {
    return `v_anon_${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function getTodayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shouldTrackPageView(cleanPath) {
  try {
    const key = `${VIEW_THROTTLE_PREFIX}${cleanPath}`;
    const lastTs = Number(sessionStorage.getItem(key) || 0);
    if (Date.now() - lastTs < PAGE_VIEW_COOLDOWN_MS) return false;
    sessionStorage.setItem(key, String(Date.now()));
    return true;
  } catch {
    return true;
  }
}

function shouldTrackMovieView(movieKey) {
  try {
    const raw = sessionStorage.getItem(MOVIE_VIEW_SET_KEY);
    const seen = raw ? JSON.parse(raw) : {};
    if (seen[movieKey]) return false;
    seen[movieKey] = Date.now();
    const keys = Object.keys(seen);
    const trimmed = keys.length > 200 ? Object.fromEntries(Object.entries(seen).slice(-200)) : seen;
    sessionStorage.setItem(MOVIE_VIEW_SET_KEY, JSON.stringify(trimmed));
    return true;
  } catch {
    return true;
  }
}

export async function trackPageView(pathname) {
  const rawPath = String(pathname || '/').split('?')[0].split('#')[0];
  const cleanPath = (rawPath.startsWith('/') ? rawPath : `/${rawPath}`).slice(0, 120);
  if (!shouldTrackPageView(cleanPath)) return;

  const dateKey = getTodayKey();
  const visitorId = getVisitorId();

  // Always mirror daily summary to Turso; skip Firebase cleanly when degraded/over-limit
  syncAnalyticsToTurso(dateKey, 'pageViews');
  if (!isRtdbHealthyNow()) return;

  try {
    await update(ref(rtdb, `analytics/daily/${dateKey}`), {
      date: dateKey,
      pageViews: increment(1),
      updatedAt: serverTimestamp(),
    });
    await set(ref(rtdb, `analytics/visitors/${dateKey}/${visitorId}`), {
      lastPath: cleanPath,
      lastSeen: Date.now(),
    });
  } catch {
    markRtdbDegraded();
  }
}

export async function trackMovieView(movieId, title) {
  const cleanId = sanitizeText(movieId, 120);
  if (!cleanId || /[.#$[\]/]/.test(cleanId)) return;
  const dateKey = getTodayKey();
  if (!shouldTrackMovieView(`${dateKey}:${cleanId}`)) return;

  syncAnalyticsToTurso(dateKey, 'movieViews');
  if (!isRtdbHealthyNow()) return;

  const cleanTitle = sanitizeText(title || `Movie #${cleanId}`, 200) || `Movie #${cleanId}`;
  try {
    await update(ref(rtdb, `analytics/daily/${dateKey}`), {
      date: dateKey,
      movieViews: increment(1),
      updatedAt: serverTimestamp(),
    });
    await update(ref(rtdb, `analytics/movies/${cleanId}`), {
      id: cleanId,
      title: cleanTitle,
      views: increment(1),
      lastViewedAt: Date.now(),
    });
  } catch {
    markRtdbDegraded();
  }
}

export async function trackMovieDownload(movieId, title) {
  const cleanId = sanitizeText(movieId, 120);
  if (!cleanId || /[.#$[\]/]/.test(cleanId)) return;

  const dateKey = getTodayKey();
  syncAnalyticsToTurso(dateKey, 'downloads');
  if (!isRtdbHealthyNow()) return;

  const cleanTitle = sanitizeText(title || `Movie #${cleanId}`, 200) || `Movie #${cleanId}`;
  try {
    await update(ref(rtdb, `analytics/daily/${dateKey}`), {
      date: dateKey,
      downloads: increment(1),
      updatedAt: serverTimestamp(),
    });
    await update(ref(rtdb, `analytics/movies/${cleanId}`), {
      id: cleanId,
      title: cleanTitle,
      downloads: increment(1),
      lastDownloadedAt: Date.now(),
    });
  } catch {
    markRtdbDegraded();
  }
}

export async function trackApkDownload(versionName = '') {
  const dateKey = getTodayKey();
  syncAnalyticsToTurso(dateKey, 'downloads');
  if (!isRtdbHealthyNow()) return;

  const label = sanitizeText(
    versionName ? `FilmyHub Android APK v${versionName}` : 'FilmyHub Android APK',
    200
  );
  try {
    await update(ref(rtdb, `analytics/daily/${dateKey}`), {
      date: dateKey,
      downloads: increment(1),
      updatedAt: serverTimestamp(),
    });
    await update(ref(rtdb, 'analytics/movies/app_apk_latest'), {
      id: 'app_apk_latest',
      title: label,
      downloads: increment(1),
      lastDownloadedAt: Date.now(),
    });
  } catch {
    markRtdbDegraded();
  }
}

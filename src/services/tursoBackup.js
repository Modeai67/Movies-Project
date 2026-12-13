import { auth } from '../firebase';
import { sanitizeHttpUrl } from '../utils/security';

/**
 * Browser client for Turso edge database via authenticated serverless proxy (`/api/turso`).
 * Raw Turso credentials and SQL never leave the server/Netlify function environment.
 */
const RAW_PROXY_URL = import.meta.env?.VITE_TURSO_PROXY_URL?.trim() || '/api/turso';
const TURSO_PROXY_URL = RAW_PROXY_URL.startsWith('/')
  ? RAW_PROXY_URL
  : sanitizeHttpUrl(RAW_PROXY_URL);

let tursoAvailable = null; // null = unknown, true = configured & reachable, false = unavailable
let probePromise = null;
let cachedMovies = [];
let cachedMoviesAt = 0;
const MOVIE_CACHE_TTL_MS = 30 * 1000;

export function isTursoConfigured() {
  return Boolean(TURSO_PROXY_URL && tursoAvailable !== false);
}

export async function probeTursoAvailability() {
  if (!TURSO_PROXY_URL) {
    tursoAvailable = false;
    return false;
  }
  if (tursoAvailable !== null) return tursoAvailable;
  if (!probePromise) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    probePromise = fetch(`${TURSO_PROXY_URL}?action=health`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        const ct = res.headers.get('content-type') || '';
        if (!res.ok || !ct.includes('application/json')) {
          tursoAvailable = false;
          return false;
        }
        const data = await res.json().catch(() => null);
        tursoAvailable = Boolean(data?.ok && data?.configured);
        return tursoAvailable;
      })
      .catch(() => {
        tursoAvailable = false;
        return false;
      })
      .finally(() => {
        clearTimeout(timer);
      });
  }
  return probePromise;
}

async function callTursoProxy(action, payload = {}, { requireAuth = false, method = 'POST' } = {}) {
  if (!TURSO_PROXY_URL || tursoAvailable === false) return null;

  const headers = {};
  const currentUser = auth?.currentUser || null;
  if (currentUser) {
    const idToken = await currentUser.getIdToken();
    headers.Authorization = `Bearer ${idToken}`;
  } else if (requireAuth) {
    throw new Error('Authentication required for admin database sync.');
  }

  let url = TURSO_PROXY_URL;
  const fetchOpts = { method, headers };

  if (method === 'GET') {
    const qs = new URLSearchParams({ action });
    for (const [k, v] of Object.entries(payload || {})) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    url = `${TURSO_PROXY_URL}?${qs.toString()}`;
  } else {
    headers['Content-Type'] = 'application/json';
    fetchOpts.body = JSON.stringify({ action, payload });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  fetchOpts.signal = controller.signal;

  try {
    const res = await fetch(url, fetchOpts);
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) {
      tursoAvailable = false;
      return null;
    }
    if (res.status === 503) {
      tursoAvailable = false;
      return null;
    }
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Turso proxy error (${res.status}): ${msg}`);
    }
    tursoAvailable = true;
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function syncMovieToTurso(movie) {
  if (!isTursoConfigured() || !movie?.id) return false;
  const res = await callTursoProxy('syncMovie', { movie }, { requireAuth: true });
  if (res) cachedMoviesAt = 0;
  return Boolean(res);
}

export async function syncMoviesBatchToTurso(movies = [], onProgress) {
  if (!isTursoConfigured()) return false;
  const valid = movies.filter((m) => m?.id);
  if (valid.length === 0) return true;

  const batchSize = 50;
  for (let i = 0; i < valid.length; i += batchSize) {
    const chunk = valid.slice(i, i + batchSize);
    const res = await callTursoProxy('syncBatch', { movies: chunk }, { requireAuth: true });
    if (!res) return false;
    if (typeof onProgress === 'function') {
      onProgress(Math.min(i + chunk.length, valid.length), valid.length);
    }
  }
  cachedMoviesAt = 0;
  return true;
}

export async function deleteMovieFromTurso(movieId) {
  if (!isTursoConfigured() || !movieId) return false;
  const res = await callTursoProxy(
    'deleteMovie',
    { movieId: String(movieId) },
    { requireAuth: true }
  );
  if (res) cachedMoviesAt = 0;
  return Boolean(res);
}

export async function fetchMoviesFromTurso({ includeDrafts = false, forceFresh = false } = {}) {
  if (!isTursoConfigured()) return [];
  if (!includeDrafts && !forceFresh && cachedMovies.length > 0 && Date.now() - cachedMoviesAt < MOVIE_CACHE_TTL_MS) {
    return cachedMovies;
  }
  try {
    const params = {};
    if (includeDrafts) params.includeDrafts = '1';
    if (forceFresh) params._t = Date.now();
    const data = await callTursoProxy('fetchMovies', params, { method: 'GET' });
    const list = Array.isArray(data?.movies) ? data.movies : [];
    if (!includeDrafts && list.length > 0) {
      cachedMovies = list;
      cachedMoviesAt = Date.now();
    }
    return list;
  } catch {
    return [];
  }
}

export async function fetchAnalyticsFromTurso() {
  if (!isTursoConfigured()) return {};
  try {
    const data = await callTursoProxy(
      'fetchAnalytics',
      { _t: Date.now() },
      { requireAuth: true, method: 'GET' }
    );
    return data?.dailyStats && typeof data.dailyStats === 'object' ? data.dailyStats : {};
  } catch {
    return {};
  }
}

export async function fetchMovieByIdFromTurso(movieId) {
  if (!isTursoConfigured() || !movieId) return null;
  if (cachedMovies.length > 0) {
    const hit = cachedMovies.find((m) => String(m.id) === String(movieId));
    if (hit) return hit;
  }
  try {
    const data = await callTursoProxy(
      'fetchMovieById',
      { movieId: String(movieId) },
      { method: 'GET' }
    );
    return data?.movie || null;
  } catch {
    return null;
  }
}

export async function syncAnalyticsToTurso(dateKey, field) {
  if (!isTursoConfigured()) return false;
  try {
    const res = await callTursoProxy('trackAnalytics', { dateKey, field });
    return Boolean(res);
  } catch {
    return false;
  }
}

export async function fetchAppApkFromTurso() {
  if (!isTursoConfigured()) return null;
  try {
    const data = await callTursoProxy('fetchAppApk', {}, { method: 'GET' });
    return data?.appApk || null;
  } catch {
    return null;
  }
}

export async function saveAppApkToTurso(appApk) {
  if (!isTursoConfigured() || !appApk?.apkUrl) return false;
  const res = await callTursoProxy('saveAppApk', { appApk }, { requireAuth: true });
  return Boolean(res);
}

export async function deleteAppApkFromTurso() {
  if (!isTursoConfigured()) return false;
  const res = await callTursoProxy('deleteAppApk', {}, { requireAuth: true });
  return Boolean(res);
}

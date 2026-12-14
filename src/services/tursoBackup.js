import { getToken } from 'firebase/app-check';
import { appCheck, auth } from '../firebase';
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

export async function probeTursoAvailability(force = false) {
  if (!TURSO_PROXY_URL) {
    tursoAvailable = false;
    return false;
  }
  if (force) {
    tursoAvailable = null;
    probePromise = null;
  }
  if (tursoAvailable !== null) return tursoAvailable;
  if (!probePromise) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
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

async function getAppCheckTokenSafe() {
  if (!appCheck) return '';
  let timerId = null;
  try {
    const timeoutPromise = new Promise((resolve) => {
      timerId = setTimeout(() => resolve(''), 1500);
    });
    const tokenPromise = getToken(appCheck, false)
      .then((res) => res?.token || '')
      .catch(() => '');
    return await Promise.race([tokenPromise, timeoutPromise]);
  } catch {
    return '';
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

async function callTursoProxy(
  action,
  payload = {},
  { requireAuth = false, method = 'POST', timeoutMs = 7000, _retriedAuth = false } = {}
) {
  if (!TURSO_PROXY_URL || tursoAvailable === false) return null;

  const headers = {};
  const currentUser = auth?.currentUser || null;
  if (currentUser) {
    const idToken = await currentUser.getIdToken(_retriedAuth);
    headers.Authorization = `Bearer ${idToken}`;
    const acToken = await getAppCheckTokenSafe();
    if (acToken) {
      headers['X-Firebase-AppCheck'] = acToken;
    }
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
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
    if (!_retriedAuth && currentUser && (res.status === 401 || res.status === 403)) {
      return callTursoProxy(action, payload, {
        requireAuth,
        method,
        timeoutMs,
        _retriedAuth: true,
      });
    }
    if (!res.ok) {
      const msg = await res.text().catch(() => '');
      throw new Error(`Turso proxy error (${res.status}): ${msg}`);
    }
    tursoAvailable = true;
    return await res.json();
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(
        `Request timed out for "${action}" (${Math.round(timeoutMs / 1000)}s). Check internet speed and retry.`
      );
    }
    throw err;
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

export async function fetchAdsConfigFromTurso({ forceFresh = false } = {}) {
  if (!isTursoConfigured()) return null;
  try {
    const cacheParam = forceFresh
      ? { _t: Date.now() }
      : { _v: Math.floor(Date.now() / 15000) };
    const data = await callTursoProxy('fetchAdsConfig', cacheParam, { method: 'GET' });
    return data?.adsConfig || null;
  } catch {
    return null;
  }
}

export async function saveAdsConfigToTurso(adsConfig) {
  if (!isTursoConfigured() || !adsConfig) return false;
  const res = await callTursoProxy('saveAdsConfig', { adsConfig }, { requireAuth: true });
  return Boolean(res);
}

const TURSO_APK_CHUNK_BYTES = 350 * 1024;
const TURSO_DIRECT_DOWNLOAD_MAX_BYTES = Math.floor(4.3 * 1024 * 1024);

async function runWithRetries(fn, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const sliceLen = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += sliceLen) {
    binary += String.fromCharCode(...bytes.subarray(i, i + sliceLen));
  }
  return btoa(binary);
}

function base64ToUint8Array(b64) {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function uploadApkToTurso(file, versionName = '', onProgress) {
  const ready = await probeTursoAvailability(true);
  if (!ready) {
    throw new Error('Turso server proxy (/api/turso) is not configured or unreachable.');
  }
  if (file.size > 50 * 1024 * 1024) {
    throw new Error('Turso fallback upload supports APKs up to 50 MB. Use Firebase Storage or an external link for larger files.');
  }

  const safeName =
    String(file.name || 'FilmyHub.apk')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 120) || 'FilmyHub.apk';
  const apkId = `apk_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const chunkCount = Math.max(1, Math.ceil(file.size / TURSO_APK_CHUNK_BYTES));

  onProgress?.(2, 'Initializing Turso APK upload...');
  const startRes = await runWithRetries(
    () =>
      callTursoProxy(
        'uploadApkStart',
        {
          id: apkId,
          fileName: safeName,
          totalBytes: file.size,
          chunkCount,
          versionName: String(versionName || '').slice(0, 40),
        },
        { requireAuth: true, timeoutMs: 25000 }
      ),
    1
  );
  if (!startRes?.ok) {
    throw new Error('Could not initialize APK upload in Turso.');
  }

  for (let idx = 0; idx < chunkCount; idx++) {
    const start = idx * TURSO_APK_CHUNK_BYTES;
    const end = Math.min(start + TURSO_APK_CHUNK_BYTES, file.size);
    const buf = await file.slice(start, end).arrayBuffer();
    const dataB64 = arrayBufferToBase64(buf);
    const chunkRes = await runWithRetries(
      () =>
        callTursoProxy(
          'uploadApkChunk',
          { id: apkId, chunkIndex: idx, dataB64 },
          { requireAuth: true, timeoutMs: 30000 }
        ),
      2
    );
    if (!chunkRes?.ok) {
      throw new Error(`Failed uploading APK chunk ${idx + 1}/${chunkCount} to Turso.`);
    }
    const pct = Math.min(99, Math.round(((idx + 1) / chunkCount) * 100));
    onProgress?.(pct, `Uploading to Turso (${idx + 1}/${chunkCount})...`);
  }

  const chunkedTurso = file.size > TURSO_DIRECT_DOWNLOAD_MAX_BYTES;
  const baseProxy = TURSO_PROXY_URL || '/api/turso';
  const url = chunkedTurso
    ? `${baseProxy}?action=fetchApkMeta&id=${encodeURIComponent(apkId)}`
    : `${baseProxy}?action=downloadApk&id=${encodeURIComponent(apkId)}`;

  return {
    url,
    storageProvider: 'turso',
    fileName: safeName,
    tursoApkId: apkId,
    tursoChunkCount: chunkCount,
    chunkedTurso,
  };
}

export async function downloadChunkedApkFromTurso(
  { apkId, chunkCount, fileName = 'FilmyHub.apk' },
  onProgress
) {
  let targetId = apkId;
  let totalChunks = Number(chunkCount || 0);
  let targetName = fileName || 'FilmyHub.apk';

  if (!targetId || !(totalChunks > 0)) {
    const metaRes = await callTursoProxy(
      'fetchApkMeta',
      targetId ? { id: targetId } : {},
      { method: 'GET', timeoutMs: 12000 }
    );
    const meta = metaRes?.apkFile;
    if (!meta?.id || !(meta.chunkCount > 0)) {
      throw new Error('Uploaded APK chunks could not be found.');
    }
    targetId = meta.id;
    totalChunks = meta.chunkCount;
    targetName = meta.fileName || targetName;
  }

  const buffers = new Array(totalChunks);
  let completed = 0;
  let cursor = 0;
  const concurrency = Math.min(3, totalChunks);

  const worker = async () => {
    while (cursor < totalChunks) {
      const idx = cursor++;
      const res = await runWithRetries(
        () =>
          callTursoProxy(
            'fetchApkChunk',
            { id: targetId, chunkIndex: idx },
            { method: 'GET', timeoutMs: 25000 }
          ),
        2
      );
      if (!res?.dataB64) {
        throw new Error(`Missing APK chunk ${idx + 1}/${totalChunks}.`);
      }
      buffers[idx] = base64ToUint8Array(res.dataB64);
      completed++;
      onProgress?.(Math.min(99, Math.round((completed / totalChunks) * 100)));
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const blob = new Blob(buffers, { type: 'application/vnd.android.package-archive' });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = targetName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
  onProgress?.(100);
}

import { auth } from '../firebase';
import { sanitizeHttpUrl } from '../utils/security';

/**
 * Browser client for optional Turso backup via a server-side authenticated proxy
 * (VITE_TURSO_PROXY_URL, e.g. "/api/turso").
 *
 * Security rule: Raw Turso auth tokens and SQL strings are NEVER shipped to
 * or executed from client browser code. Server-side backups can run via
 * `npm run sync-turso` or a serverless proxy verifying Firebase ID tokens.
 */
const RAW_PROXY_URL = import.meta.env?.VITE_TURSO_PROXY_URL?.trim() || '';
const TURSO_PROXY_URL = RAW_PROXY_URL.startsWith('/')
  ? RAW_PROXY_URL
  : sanitizeHttpUrl(RAW_PROXY_URL);

export function isTursoConfigured() {
  return Boolean(TURSO_PROXY_URL);
}

async function callTursoProxy(action, payload = {}, { requireAuth = false } = {}) {
  if (!isTursoConfigured()) return null;

  const headers = { 'Content-Type': 'application/json' };
  const currentUser = auth?.currentUser || null;
  if (currentUser) {
    const idToken = await currentUser.getIdToken();
    headers.Authorization = `Bearer ${idToken}`;
  } else if (requireAuth) {
    throw new Error('Authentication required for admin backup actions.');
  }

  const res = await fetch(TURSO_PROXY_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action, payload }),
  });

  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`Turso proxy error (${res.status}): ${msg}`);
  }

  return res.json();
}

export async function syncMovieToTurso(movie) {
  if (!isTursoConfigured() || !movie?.id) return false;
  await callTursoProxy('syncMovie', { movie }, { requireAuth: true });
  return true;
}

export async function syncMoviesBatchToTurso(movies = [], onProgress) {
  if (!isTursoConfigured()) return false;
  const valid = movies.filter((m) => m?.id);
  if (valid.length === 0) return true;

  const batchSize = 50;
  for (let i = 0; i < valid.length; i += batchSize) {
    const chunk = valid.slice(i, i + batchSize);
    await callTursoProxy('syncBatch', { movies: chunk }, { requireAuth: true });
    if (typeof onProgress === 'function') {
      onProgress(Math.min(i + chunk.length, valid.length), valid.length);
    }
  }
  return true;
}

export async function deleteMovieFromTurso(movieId) {
  if (!isTursoConfigured() || !movieId) return false;
  await callTursoProxy('deleteMovie', { movieId: String(movieId) }, { requireAuth: true });
  return true;
}

export async function fetchMoviesFromTurso() {
  if (!isTursoConfigured()) return [];
  const data = await callTursoProxy('fetchMovies');
  return Array.isArray(data?.movies) ? data.movies : [];
}

export async function fetchMovieByIdFromTurso(movieId) {
  if (!isTursoConfigured() || !movieId) return null;
  const data = await callTursoProxy('fetchMovieById', { movieId: String(movieId) });
  return data?.movie || null;
}

export async function syncAnalyticsToTurso(dateKey, field) {
  if (!isTursoConfigured()) return false;
  try {
    await callTursoProxy('trackAnalytics', { dateKey, field });
    return true;
  } catch {
    return false;
  }
}

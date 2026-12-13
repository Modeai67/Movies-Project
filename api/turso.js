import {
  buildMovieUpsertStmt,
  ensureTursoServerSchema,
  getTursoServerConfig,
  parseTursoMovieRow,
  tursoExecuteServer,
} from '../server/tursoClient.js';

const ANALYTICS_COLS = {
  pageViews: 'page_views',
  movieViews: 'movie_views',
  downloads: 'downloads',
};

async function verifyFirebaseAdmin(authHeader) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  const apiKey = process.env.VITE_FIREBASE_API_KEY || '';
  const dbUrl = (process.env.VITE_FIREBASE_DATABASE_URL || '').replace(/\/$/, '');
  if (!token || !apiKey || !dbUrl) return null;

  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    }
  );
  if (!lookupRes.ok) return null;
  const lookupData = await lookupRes.json();
  const uid = lookupData?.users?.[0]?.localId;
  if (!uid) return null;

  const adminRes = await fetch(
    `${dbUrl}/admins/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(token)}`
  );
  if (!adminRes.ok) return null;
  const adminProfile = await adminRes.json();
  if (!adminProfile?.active) return null;
  return { uid, adminProfile };
}

function canAdminAccessCategory(adminProfile, category) {
  if (adminProfile.role === 'super_admin') return true;
  if (adminProfile.categoryAccess !== 'specific') return true;
  return Boolean(category && adminProfile.allowedCategories?.[category] === true);
}

/**
 * Authenticated serverless proxy handler for Turso operations (e.g. Vercel / Node HTTP).
 * Rejects unauthenticated admin mutations and executes only parameterized queries.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const { isConfigured } = getTursoServerConfig(process.env);
  if (!isConfigured) {
    return res.status(503).json({ error: 'Turso backup is not configured on server' });
  }

  try {
    const { action, payload = {} } = req.body || {};
    await ensureTursoServerSchema(process.env);

    if (action === 'fetchMovies') {
      const data = await tursoExecuteServer([
        { sql: 'SELECT * FROM custom_movies ORDER BY created_at DESC LIMIT 5000' },
      ]);
      const result = data?.results?.[0]?.response?.result;
      const movies = result ? (result.rows || []).map((r) => parseTursoMovieRow(result.cols, r)) : [];
      return res.status(200).json({ movies });
    }

    if (action === 'fetchMovieById') {
      const movieId = String(payload.movieId || '').slice(0, 128);
      if (!movieId) return res.status(400).json({ error: 'Missing movieId' });
      const data = await tursoExecuteServer([
        { sql: 'SELECT * FROM custom_movies WHERE id = ? LIMIT 1', args: [movieId] },
      ]);
      const result = data?.results?.[0]?.response?.result;
      const movie =
        result && result.rows?.length ? parseTursoMovieRow(result.cols, result.rows[0]) : null;
      return res.status(200).json({ movie });
    }

    if (action === 'trackAnalytics') {
      const dateKey = String(payload.dateKey || '');
      const col = ANALYTICS_COLS[payload.field];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !col) {
        return res.status(400).json({ error: 'Invalid analytics parameters' });
      }
      await tursoExecuteServer([
        {
          sql: `INSERT INTO analytics_daily (date, ${col}, updated_at)
                VALUES (?, 1, ?)
                ON CONFLICT(date) DO UPDATE SET
                  ${col} = ${col} + 1,
                  updated_at = excluded.updated_at`,
          args: [dateKey, Date.now()],
        },
      ]);
      return res.status(200).json({ ok: true });
    }

    // All mutations below require active Firebase Admin verification
    const adminCtx = await verifyFirebaseAdmin(req.headers?.authorization);
    if (!adminCtx) {
      return res.status(403).json({ error: 'Active Admin authentication required' });
    }
    const { adminProfile } = adminCtx;
    const isSuper = adminProfile.role === 'super_admin';

    if (action === 'syncMovie') {
      const movie = payload.movie;
      if (!movie?.id || !movie?.title) return res.status(400).json({ error: 'Invalid movie payload' });
      if (!isSuper && adminProfile.permissions?.canAddMovies === false) {
        return res.status(403).json({ error: 'Missing add/edit permission' });
      }
      if (!canAdminAccessCategory(adminProfile, movie.category)) {
        return res.status(403).json({ error: 'Forbidden category' });
      }
      await tursoExecuteServer([buildMovieUpsertStmt(movie)]);
      return res.status(200).json({ ok: true });
    }

    if (action === 'syncBatch') {
      const movies = Array.isArray(payload.movies) ? payload.movies.slice(0, 100) : [];
      if (!isSuper && adminProfile.permissions?.canAddMovies === false) {
        return res.status(403).json({ error: 'Missing add permission' });
      }
      const allowed = movies.filter(
        (m) => m?.id && m?.title && canAdminAccessCategory(adminProfile, m.category)
      );
      if (allowed.length > 0) {
        await tursoExecuteServer(allowed.map(buildMovieUpsertStmt));
      }
      return res.status(200).json({ ok: true, count: allowed.length });
    }

    if (action === 'deleteMovie') {
      const movieId = String(payload.movieId || '').slice(0, 128);
      if (!movieId) return res.status(400).json({ error: 'Missing movieId' });
      if (!isSuper && adminProfile.permissions?.canDeleteMovies !== true) {
        return res.status(403).json({ error: 'Missing delete permission' });
      }
      await tursoExecuteServer([{ sql: 'DELETE FROM custom_movies WHERE id = ?', args: [movieId] }]);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Unsupported action' });
  } catch (err) {
    return res.status(500).json({ error: err?.message || 'Server error' });
  }
}


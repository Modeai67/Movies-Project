import {
  buildMovieUpsertStmt,
  ensureTursoServerSchema,
  executeTursoReadWithSchema,
  getTursoServerConfig,
  parseTursoMovieRow,
  parseTursoRowObject,
  tursoExecuteServer,
} from './tursoClient.js';

const ANALYTICS_COLS = {
  pageViews: 'page_views',
  movieViews: 'movie_views',
  downloads: 'downloads',
};

const OWNER_EMAIL = 'myvideo9939@gmail.com';
const ADMIN_AUTH_CACHE_TTL_MS = 60 * 1000;
const adminAuthCache = new Map();

async function verifyFirebaseAdmin(authHeader, env = process.env) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  const apiKey = env.VITE_FIREBASE_API_KEY || '';
  const dbUrl = String(env.VITE_FIREBASE_DATABASE_URL || '').replace(/\/$/, '');
  if (!token || !apiKey) return null;

  const cached = adminAuthCache.get(token);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    }
  ).catch(() => null);
  if (!lookupRes || !lookupRes.ok) return null;

  const lookupData = await lookupRes.json().catch(() => null);
  const authUser = lookupData?.users?.[0];
  const uid = authUser?.localId;
  if (!uid) return null;

  let resolvedCtx = null;

  if (dbUrl) {
    const adminRes = await fetch(
      `${dbUrl}/admins/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(token)}`
    ).catch(() => null);
    if (adminRes && adminRes.ok) {
      const adminProfile = await adminRes.json().catch(() => null);
      if (adminProfile?.active) resolvedCtx = { uid, adminProfile };
      else return null;
    }
  }

  // Emergency failover: if Firebase RTDB itself is unreachable/quota-capped,
  // still allow verified owner account authenticated via Firebase Auth ID token
  if (
    !resolvedCtx &&
    authUser?.email?.toLowerCase() === OWNER_EMAIL &&
    authUser?.emailVerified === true
  ) {
    resolvedCtx = {
      uid,
      adminProfile: { role: 'super_admin', active: true, categoryAccess: 'all' },
    };
  }

  if (resolvedCtx) {
    if (adminAuthCache.size >= 200) {
      adminAuthCache.clear();
    }
    adminAuthCache.set(token, {
      value: resolvedCtx,
      expiresAt: Date.now() + ADMIN_AUTH_CACHE_TTL_MS,
    });
  }
  return resolvedCtx;
}

function canAdminAccessCategory(adminProfile, category) {
  if (adminProfile.role === 'super_admin') return true;
  if (adminProfile.categoryAccess !== 'specific') return true;
  return Boolean(category && adminProfile.allowedCategories?.[category] === true);
}

/**
 * Unified serverless request handler for Turso reads, failover writes, and analytics.
 * Used by both Netlify Functions (`netlify/functions/turso.js`) and Vercel (`api/turso.js`).
 */
export async function handleTursoRequest({
  method = 'GET',
  query = {},
  body = {},
  authHeader = '',
  env = process.env,
}) {
  const { isConfigured } = getTursoServerConfig(env);
  const action = method === 'GET' ? String(query.action || 'health') : String(body?.action || '');
  const payload = method === 'GET' ? query : body?.payload || {};

  if (action === 'health') {
    return {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=60' },
      data: { ok: true, configured: isConfigured },
    };
  }

  if (!isConfigured) {
    return {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
      data: { error: 'Turso backup is not configured on server' },
    };
  }

  try {
    if (action === 'fetchMovies') {
      const includeDrafts = payload.includeDrafts === '1' || payload.includeDrafts === true;
      let allowDrafts = false;
      if (includeDrafts && authHeader) {
        const adminCtx = await verifyFirebaseAdmin(authHeader, env);
        allowDrafts = Boolean(adminCtx);
      }

      const sql = allowDrafts
        ? 'SELECT * FROM custom_movies ORDER BY created_at DESC LIMIT 5000'
        : "SELECT * FROM custom_movies WHERE status IS NULL OR status != 'draft' ORDER BY created_at DESC LIMIT 5000";

      const data = await executeTursoReadWithSchema([{ sql }], env);
      const result = data?.results?.[0]?.response?.result;
      const movies = result ? (result.rows || []).map((r) => parseTursoMovieRow(result.cols, r)) : [];
      return {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': allowDrafts ? 'no-store' : 'public, max-age=30, s-maxage=120',
        },
        data: { movies },
      };
    }

    if (action === 'fetchMovieById') {
      const movieId = String(payload.movieId || '').slice(0, 128);
      if (!movieId) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Missing movieId' } };
      }
      const data = await executeTursoReadWithSchema(
        [{ sql: 'SELECT * FROM custom_movies WHERE id = ? LIMIT 1', args: [movieId] }],
        env
      );
      const result = data?.results?.[0]?.response?.result;
      const movie =
        result && result.rows?.length ? parseTursoMovieRow(result.cols, result.rows[0]) : null;
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30, s-maxage=120' },
        data: { movie },
      };
    }

    if (action === 'fetchAnalytics') {
      const adminCtx = await verifyFirebaseAdmin(authHeader, env);
      if (
        !adminCtx ||
        (adminCtx.adminProfile.role !== 'super_admin' &&
          adminCtx.adminProfile.permissions?.canViewAnalytics === false)
      ) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Analytics permission required' } };
      }
      const data = await executeTursoReadWithSchema(
        [{ sql: 'SELECT date, page_views, movie_views, downloads, updated_at FROM analytics_daily ORDER BY date DESC LIMIT 90' }],
        env
      );
      const result = data?.results?.[0]?.response?.result;
      const dailyStats = {};
      if (result?.rows?.length) {
        for (const row of result.rows) {
          const obj = parseTursoRowObject(result.cols, row);
          if (obj.date) {
            dailyStats[obj.date] = {
              date: obj.date,
              pageViews: Number(obj.page_views || 0),
              movieViews: Number(obj.movie_views || 0),
              downloads: Number(obj.downloads || 0),
              updatedAt: Number(obj.updated_at || 0),
            };
          }
        }
      }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        data: { dailyStats },
      };
    }

    if (action === 'fetchAppApk') {
      const data = await executeTursoReadWithSchema(
        [{ sql: "SELECT value_json FROM app_settings WHERE key = 'app_apk' LIMIT 1" }],
        env
      );
      const result = data?.results?.[0]?.response?.result;
      let appApk = null;
      if (result?.rows?.length) {
        const obj = parseTursoRowObject(result.cols, result.rows[0]);
        if (obj.value_json) {
          try {
            appApk = JSON.parse(obj.value_json);
          } catch {
            appApk = null;
          }
        }
      }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30, s-maxage=120' },
        data: { appApk },
      };
    }

    await ensureTursoServerSchema(env);

    if (method !== 'POST') {
      return { status: 405, headers: { 'Content-Type': 'application/json' }, data: { error: 'POST required for mutations' } };
    }

    if (action === 'trackAnalytics') {
      const dateKey = String(payload.dateKey || '');
      const col = ANALYTICS_COLS[payload.field];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !col) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid analytics parameters' } };
      }
      await tursoExecuteServer(
        [
          {
            sql: `INSERT INTO analytics_daily (date, ${col}, updated_at)
                  VALUES (?, 1, ?)
                  ON CONFLICT(date) DO UPDATE SET
                    ${col} = ${col} + 1,
                    updated_at = excluded.updated_at`,
            args: [dateKey, Date.now()],
          },
        ],
        env
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    // Mutations require active Firebase Admin verification
    const adminCtx = await verifyFirebaseAdmin(authHeader, env);
    if (!adminCtx) {
      return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Active Admin authentication required' } };
    }
    const { adminProfile } = adminCtx;
    const isSuper = adminProfile.role === 'super_admin';

    if (action === 'syncMovie') {
      const movie = payload.movie;
      if (!movie?.id || !movie?.title) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid movie payload' } };
      }
      if (!isSuper && adminProfile.permissions?.canAddMovies === false) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Missing add/edit permission' } };
      }
      if (!canAdminAccessCategory(adminProfile, movie.category)) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Forbidden category' } };
      }
      await tursoExecuteServer([buildMovieUpsertStmt(movie)], env);
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    if (action === 'syncBatch') {
      const movies = Array.isArray(payload.movies) ? payload.movies.slice(0, 100) : [];
      if (!isSuper && adminProfile.permissions?.canAddMovies === false) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Missing add permission' } };
      }
      const allowed = movies.filter(
        (m) => m?.id && m?.title && canAdminAccessCategory(adminProfile, m.category)
      );
      if (allowed.length > 0) {
        await tursoExecuteServer(allowed.map(buildMovieUpsertStmt), env);
      }
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true, count: allowed.length } };
    }

    if (action === 'saveAppApk') {
      if (!isSuper) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Super Admin permission required' } };
      }
      const appApk = payload.appApk;
      if (!appApk || !appApk.apkUrl || !appApk.versionName) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Missing APK URL or version name' } };
      }
      const now = Date.now();
      await tursoExecuteServer(
        [
          {
            sql: "INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES ('app_apk', ?, ?)",
            args: [JSON.stringify(appApk), now],
          },
        ],
        env
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    if (action === 'deleteAppApk') {
      if (!isSuper) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Super Admin permission required' } };
      }
      await tursoExecuteServer([{ sql: "DELETE FROM app_settings WHERE key = 'app_apk'" }], env);
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    if (action === 'deleteMovie') {
      const movieId = String(payload.movieId || '').slice(0, 128);
      if (!movieId) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Missing movieId' } };
      }
      if (!isSuper && adminProfile.permissions?.canDeleteMovies !== true) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Missing delete permission' } };
      }
      await tursoExecuteServer([{ sql: 'DELETE FROM custom_movies WHERE id = ?', args: [movieId] }], env);
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Unsupported action' } };
  } catch (err) {
    return { status: 500, headers: { 'Content-Type': 'application/json' }, data: { error: err?.message || 'Server error' } };
  }
}


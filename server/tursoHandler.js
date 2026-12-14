import {
  buildMovieUpsertStmt,
  ensureApkTables,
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

async function fetchWithShortTimeout(url, options = {}, timeoutMs = 3500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyFirebaseAdmin(authHeader, env = process.env) {
  const token = String(authHeader || '').replace(/^Bearer\s+/i, '').trim();
  const apiKey = env.VITE_FIREBASE_API_KEY || '';
  const dbUrl = String(env.VITE_FIREBASE_DATABASE_URL || '').replace(/\/$/, '');
  if (!token || !apiKey) return null;

  const cached = adminAuthCache.get(token);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const lookupRes = await fetchWithShortTimeout(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
    },
    3500
  );
  if (!lookupRes || !lookupRes.ok) return null;

  const lookupData = await lookupRes.json().catch(() => null);
  const authUser = lookupData?.users?.[0];
  const uid = authUser?.localId;
  if (!uid) return null;

  let resolvedCtx = null;

  // Check verified owner email immediately so RTDB slowness never delays owner APK uploads
  if (
    authUser?.email?.toLowerCase() === OWNER_EMAIL &&
    authUser?.emailVerified === true
  ) {
    resolvedCtx = {
      uid,
      adminProfile: { role: 'super_admin', active: true, categoryAccess: 'all' },
    };
  }

  if (!resolvedCtx && dbUrl) {
    const adminRes = await fetchWithShortTimeout(
      `${dbUrl}/admins/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(token)}`,
      {},
      3000
    );
    if (adminRes && adminRes.ok) {
      const adminProfile = await adminRes.json().catch(() => null);
      if (adminProfile?.active) resolvedCtx = { uid, adminProfile };
      else return null;
    }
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

    if (action === 'fetchAppApk' || action === 'fetchAdsConfig') {
      const settingKey = action === 'fetchAdsConfig' ? 'ads_config' : 'app_apk';
      const data = await executeTursoReadWithSchema(
        [{ sql: 'SELECT value_json FROM app_settings WHERE key = ? LIMIT 1', args: [settingKey] }],
        env,
        true
      );
      const result = data?.results?.[0]?.response?.result;
      let parsedVal = null;
      if (result?.rows?.length) {
        const obj = parseTursoRowObject(result.cols, result.rows[0]);
        if (obj.value_json) {
          try {
            parsedVal = JSON.parse(obj.value_json);
          } catch {
            parsedVal = null;
          }
        }
      }
      return {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control':
            action === 'fetchAdsConfig'
              ? 'public, max-age=15, s-maxage=30'
              : 'public, max-age=30, s-maxage=120',
        },
        data: action === 'fetchAdsConfig' ? { adsConfig: parsedVal } : { appApk: parsedVal },
      };
    }

    if (action === 'fetchApkMeta') {
      const requestedId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const stmt = requestedId
        ? { sql: 'SELECT id, file_name, total_bytes, chunk_count, version_name, created_at FROM apk_files WHERE id = ? LIMIT 1', args: [requestedId] }
        : { sql: 'SELECT id, file_name, total_bytes, chunk_count, version_name, created_at FROM apk_files ORDER BY created_at DESC LIMIT 1' };
      const data = await executeTursoReadWithSchema([stmt], env);
      const result = data?.results?.[0]?.response?.result;
      let apkFile = null;
      if (result?.rows?.length) {
        const obj = parseTursoRowObject(result.cols, result.rows[0]);
        apkFile = {
          id: obj.id,
          fileName: obj.file_name,
          totalBytes: Number(obj.total_bytes || 0),
          chunkCount: Number(obj.chunk_count || 0),
          versionName: obj.version_name || '',
          createdAt: Number(obj.created_at || 0),
        };
      }
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=30, s-maxage=120' },
        data: { apkFile },
      };
    }

    if (action === 'fetchApkChunk') {
      const apkId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const chunkIndex = Number(payload.chunkIndex);
      if (!apkId || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= 160) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid chunk request' } };
      }
      const data = await executeTursoReadWithSchema(
        [{ sql: 'SELECT data_b64 FROM apk_chunks WHERE apk_id = ? AND chunk_index = ? LIMIT 1', args: [apkId, chunkIndex] }],
        env,
        true
      );
      const result = data?.results?.[0]?.response?.result;
      if (!result?.rows?.length) {
        return { status: 404, headers: { 'Content-Type': 'application/json' }, data: { error: 'APK chunk not found' } };
      }
      const obj = parseTursoRowObject(result.cols, result.rows[0]);
      return {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600, s-maxage=86400' },
        data: { chunkIndex, dataB64: obj.data_b64 || '' },
      };
    }

    if (action === 'downloadApk') {
      const requestedId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const metaStmt = requestedId
        ? { sql: 'SELECT id, file_name, total_bytes, chunk_count FROM apk_files WHERE id = ? LIMIT 1', args: [requestedId] }
        : { sql: 'SELECT id, file_name, total_bytes, chunk_count FROM apk_files ORDER BY created_at DESC LIMIT 1' };
      const metaData = await executeTursoReadWithSchema([metaStmt], env);
      const metaRes = metaData?.results?.[0]?.response?.result;
      if (!metaRes?.rows?.length) {
        return { status: 404, headers: { 'Content-Type': 'application/json' }, data: { error: 'Uploaded APK file not found' } };
      }
      const meta = parseTursoRowObject(metaRes.cols, metaRes.rows[0]);
      const totalBytes = Number(meta.total_bytes || 0);
      if (totalBytes > Math.floor(4.3 * 1024 * 1024)) {
        return {
          status: 413,
          headers: { 'Content-Type': 'application/json' },
          data: {
            error: 'APK exceeds single-response limit; use chunked download on /app page.',
            chunkedRequired: true,
            id: meta.id,
            chunkCount: Number(meta.chunk_count || 0),
          },
        };
      }
      const chunkData = await executeTursoReadWithSchema(
        [{ sql: 'SELECT data_b64 FROM apk_chunks WHERE apk_id = ? ORDER BY chunk_index ASC', args: [meta.id] }],
        env
      );
      const chunkRes = chunkData?.results?.[0]?.response?.result;
      const buffers = (chunkRes?.rows || []).map((r) => {
        const rowObj = parseTursoRowObject(chunkRes.cols, r);
        return Buffer.from(rowObj.data_b64 || '', 'base64');
      });
      if (buffers.length === 0) {
        return { status: 404, headers: { 'Content-Type': 'application/json' }, data: { error: 'APK binary chunks missing' } };
      }
      const merged = Buffer.concat(buffers);
      const safeFileName = String(meta.file_name || 'FilmyHub.apk')
        .replace(/[^a-zA-Z0-9._-]/g, '_')
        .slice(0, 120);
      return {
        status: 200,
        isBase64Encoded: true,
        rawBody: merged.toString('base64'),
        headers: {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': `attachment; filename="${safeFileName}"`,
          'Cache-Control': 'public, max-age=60, s-maxage=300',
        },
        data: null,
      };
    }

    if (method !== 'POST') {
      return { status: 405, headers: { 'Content-Type': 'application/json' }, data: { error: 'POST required for mutations' } };
    }

    if (action === 'trackAnalytics') {
      const dateKey = String(payload.dateKey || '');
      const col = ANALYTICS_COLS[payload.field];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !col) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid analytics parameters' } };
      }
      await executeTursoReadWithSchema(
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
      await ensureTursoServerSchema(env);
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
        await ensureTursoServerSchema(env);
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
      await executeTursoReadWithSchema(
        [
          {
            sql: "INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES ('app_apk', ?, ?)",
            args: [JSON.stringify(appApk), now],
          },
        ],
        env,
        true
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    if (action === 'deleteAppApk') {
      if (!isSuper) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Super Admin permission required' } };
      }
      await executeTursoReadWithSchema(
        [{ sql: "DELETE FROM app_settings WHERE key = 'app_apk'" }],
        env,
        true
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    if (action === 'saveAdsConfig') {
      if (!isSuper) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Super Admin permission required' } };
      }
      const adsConfig = payload.adsConfig;
      if (!adsConfig || typeof adsConfig !== 'object' || !Array.isArray(adsConfig.slots)) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid ads configuration' } };
      }
      await executeTursoReadWithSchema(
        [
          {
            sql: "INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES ('ads_config', ?, ?)",
            args: [JSON.stringify(adsConfig), Date.now()],
          },
        ],
        env,
        true
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true } };
    }

    if (action === 'uploadApkStart') {
      if (!isSuper) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Super Admin permission required' } };
      }
      const apkId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const fileName = String(payload.fileName || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      const totalBytes = Number(payload.totalBytes || 0);
      const chunkCount = Number(payload.chunkCount || 0);
      const versionName = String(payload.versionName || '').slice(0, 40);
      if (
        apkId.length < 4 ||
        !/\.apk$/i.test(fileName) ||
        totalBytes <= 0 ||
        totalBytes > 50 * 1024 * 1024 ||
        !Number.isInteger(chunkCount) ||
        chunkCount < 1 ||
        chunkCount > 160
      ) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid APK upload metadata' } };
      }

      await ensureApkTables(env);
      await tursoExecuteServer(
        [
          { sql: 'DELETE FROM apk_chunks WHERE apk_id = ?', args: [apkId] },
          {
            sql: 'INSERT OR REPLACE INTO apk_files (id, file_name, total_bytes, chunk_count, version_name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            args: [apkId, fileName, totalBytes, chunkCount, versionName, Date.now()],
          },
          {
            sql: 'DELETE FROM apk_chunks WHERE apk_id NOT IN (SELECT id FROM apk_files ORDER BY created_at DESC LIMIT 3)',
          },
          {
            sql: 'DELETE FROM apk_files WHERE id NOT IN (SELECT id FROM apk_files ORDER BY created_at DESC LIMIT 3)',
          },
        ],
        env
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true, id: apkId } };
    }

    if (action === 'uploadApkChunk') {
      if (!isSuper) {
        return { status: 403, headers: { 'Content-Type': 'application/json' }, data: { error: 'Super Admin permission required' } };
      }
      const apkId = String(payload.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
      const chunkIndex = Number(payload.chunkIndex);
      const dataB64 = typeof payload.dataB64 === 'string' ? payload.dataB64 : '';
      if (
        !apkId ||
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        chunkIndex >= 160 ||
        !dataB64 ||
        dataB64.length > 1.2 * 1024 * 1024
      ) {
        return { status: 400, headers: { 'Content-Type': 'application/json' }, data: { error: 'Invalid APK chunk payload' } };
      }
      await executeTursoReadWithSchema(
        [
          {
            sql: 'INSERT OR REPLACE INTO apk_chunks (apk_id, chunk_index, data_b64) VALUES (?, ?, ?)',
            args: [apkId, chunkIndex, dataB64],
          },
        ],
        env,
        true
      );
      return { status: 200, headers: { 'Content-Type': 'application/json' }, data: { ok: true, chunkIndex } };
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


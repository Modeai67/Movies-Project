/**
 * Server-only Turso HTTP SQL helper (used by CLI scripts and serverless proxies).
 * Never import this file in client browser bundles.
 */

let schemaEnsured = false;
let apkSchemaEnsured = false;

function toArg(val) {
  if (val === null || val === undefined) return { type: 'null' };
  if (typeof val === 'number') {
    return Number.isInteger(val)
      ? { type: 'integer', value: String(val) }
      : { type: 'float', value: val };
  }
  return { type: 'text', value: String(val) };
}

export function getTursoServerConfig(env = process.env) {
  const rawUrl = String(env.TURSO_DATABASE_URL || '').trim();
  const httpUrl = rawUrl.replace(/^libsql:\/\//i, 'https://');
  const authToken = String(env.TURSO_AUTH_TOKEN || '').trim();
  return { httpUrl, authToken, isConfigured: Boolean(httpUrl && authToken) };
}

export async function tursoExecuteServer(statements, env = process.env) {
  const { httpUrl, authToken, isConfigured } = getTursoServerConfig(env);
  if (!isConfigured) {
    throw new Error('Server Turso credentials (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN) are not set.');
  }

  const requests = statements.map((s) => ({
    type: 'execute',
    stmt: {
      sql: s.sql,
      args: (s.args || []).map(toArg),
    },
  }));
  requests.push({ type: 'close' });

  const res = await fetch(`${httpUrl}/v2/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ requests }),
  });

  if (!res.ok) {
    const msg = await res.text().catch(() => '');
    throw new Error(`Turso HTTP error (${res.status}): ${msg}`);
  }
  return res.json();
}

const EXTRA_COLUMNS = [
  'imdb_id TEXT',
  'rating_source TEXT',
  'vote_count INTEGER DEFAULT 0',
  'screenshots_json TEXT',
  'featured INTEGER DEFAULT 0',
  "status TEXT DEFAULT 'published'",
];

export async function ensureTursoServerSchema(env = process.env, forceCheck = false) {
  if (schemaEnsured && !forceCheck) return;
  await tursoExecuteServer(
    [
      {
        sql: `CREATE TABLE IF NOT EXISTS custom_movies (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          year INTEGER,
          release_date TEXT,
          category TEXT,
          genres_json TEXT,
          runtime TEXT,
          vote_average REAL,
          audio TEXT,
          director TEXT,
          cast_json TEXT,
          poster_path TEXT,
          backdrop_path TEXT,
          trailer_url TEXT,
          overview TEXT,
          downloads_json TEXT,
          imdb_id TEXT,
          rating_source TEXT,
          vote_count INTEGER DEFAULT 0,
          screenshots_json TEXT,
          featured INTEGER DEFAULT 0,
          status TEXT DEFAULT 'published',
          created_at INTEGER,
          updated_at INTEGER
        )`,
      },
      {
        sql: 'CREATE INDEX IF NOT EXISTS idx_custom_movies_created ON custom_movies(created_at DESC)',
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS analytics_daily (
          date TEXT PRIMARY KEY,
          page_views INTEGER DEFAULT 0,
          movie_views INTEGER DEFAULT 0,
          downloads INTEGER DEFAULT 0,
          updated_at INTEGER
        )`,
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT,
          updated_at INTEGER
        )`,
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS apk_files (
          id TEXT PRIMARY KEY,
          file_name TEXT NOT NULL,
          total_bytes INTEGER DEFAULT 0,
          chunk_count INTEGER DEFAULT 0,
          version_name TEXT,
          created_at INTEGER
        )`,
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS apk_chunks (
          apk_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          data_b64 TEXT NOT NULL,
          PRIMARY KEY (apk_id, chunk_index)
        )`,
      },
    ],
    env
  );

  // Safely migrate any pre-existing custom_movies tables created with earlier columns
  await Promise.allSettled(
    EXTRA_COLUMNS.map((colDef) =>
      tursoExecuteServer([{ sql: `ALTER TABLE custom_movies ADD COLUMN ${colDef}` }], env)
    )
  );
  schemaEnsured = true;
  apkSchemaEnsured = true;
}

export async function ensureApkTables(env = process.env, forceCheck = false) {
  if (apkSchemaEnsured && !forceCheck) return;
  await tursoExecuteServer(
    [
      {
        sql: `CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT,
          updated_at INTEGER
        )`,
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS apk_files (
          id TEXT PRIMARY KEY,
          file_name TEXT NOT NULL,
          total_bytes INTEGER DEFAULT 0,
          chunk_count INTEGER DEFAULT 0,
          version_name TEXT,
          created_at INTEGER
        )`,
      },
      {
        sql: `CREATE TABLE IF NOT EXISTS apk_chunks (
          apk_id TEXT NOT NULL,
          chunk_index INTEGER NOT NULL,
          data_b64 TEXT NOT NULL,
          PRIMARY KEY (apk_id, chunk_index)
        )`,
      },
    ],
    env
  );
  apkSchemaEnsured = true;
}

/**
 * Execute read SQL directly on cold starts without blocking on schema DDL roundtrips.
 * Falls back to creating/migrating schema once only if tables/columns do not exist yet.
 */
export async function executeTursoReadWithSchema(statements, env = process.env, apkOnly = false) {
  try {
    return await tursoExecuteServer(statements, env);
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('no such table') || msg.includes('no such column')) {
      if (apkOnly) {
        await ensureApkTables(env, true);
      } else {
        await ensureTursoServerSchema(env, true);
      }
      return tursoExecuteServer(statements, env);
    }
    throw err;
  }
}

export function buildMovieUpsertStmt(movie) {
  return {
    sql: `INSERT OR REPLACE INTO custom_movies (
      id, title, year, release_date, category, genres_json, runtime,
      vote_average, audio, director, cast_json, poster_path, backdrop_path,
      trailer_url, overview, downloads_json, imdb_id, rating_source,
      vote_count, screenshots_json, featured, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      String(movie.id),
      String(movie.title || '').slice(0, 250),
      Number(movie.year) || 2026,
      String(movie.release_date || `${movie.year || 2026}-01-01`).slice(0, 20),
      String(movie.category || 'Bollywood').slice(0, 80),
      JSON.stringify(Array.isArray(movie.genres) ? movie.genres : []),
      String(movie.runtime || '').slice(0, 40),
      Number(movie.vote_average) || 0,
      String(movie.audio || 'Hindi').slice(0, 120),
      String(movie.director || 'TBA').slice(0, 120),
      JSON.stringify(Array.isArray(movie.castNames) ? movie.castNames : []),
      String(movie.poster_path || '').slice(0, 1024),
      String(movie.backdrop_path || '').slice(0, 1024),
      String(movie.trailerUrl || '').slice(0, 500),
      String(movie.overview || '').slice(0, 4000),
      JSON.stringify(Array.isArray(movie.downloads) ? movie.downloads : []),
      String(movie.imdb_id || '').slice(0, 32),
      String(movie.ratingSource || '').slice(0, 40),
      Number(movie.vote_count) || 0,
      JSON.stringify(Array.isArray(movie.screenshots) ? movie.screenshots : []),
      movie.featured ? 1 : 0,
      movie.status === 'draft' ? 'draft' : 'published',
      Number(movie.createdAt) || Date.now(),
      Number(movie.updatedAt) || Date.now(),
    ],
  };
}

export function parseTursoRowObject(cols, row) {
  const obj = {};
  cols.forEach((col, i) => {
    const cell = row[i];
    if (!cell || cell.type === 'null') obj[col.name] = null;
    else if (cell.type === 'integer' || cell.type === 'float') obj[col.name] = Number(cell.value);
    else obj[col.name] = cell.value;
  });
  return obj;
}

export function parseTursoMovieRow(cols, row) {
  const obj = parseTursoRowObject(cols, row);
  return {
    id: obj.id,
    title: obj.title,
    year: obj.year,
    release_date: obj.release_date,
    category: obj.category,
    genres: JSON.parse(obj.genres_json || '[]'),
    runtime: obj.runtime,
    vote_average: obj.vote_average || 0,
    audio: obj.audio,
    director: obj.director,
    castNames: JSON.parse(obj.cast_json || '[]'),
    poster_path: obj.poster_path,
    backdrop_path: obj.backdrop_path,
    trailerUrl: obj.trailer_url || '',
    overview: obj.overview,
    downloads: JSON.parse(obj.downloads_json || '[]'),
    imdb_id: obj.imdb_id || '',
    ratingSource: obj.rating_source || '',
    vote_count: Number(obj.vote_count || 0),
    screenshots: JSON.parse(obj.screenshots_json || '[]'),
    featured: Boolean(obj.featured),
    status: obj.status === 'draft' ? 'draft' : 'published',
    createdAt: obj.created_at,
    updatedAt: obj.updated_at,
    sourceDb: 'turso',
  };
}

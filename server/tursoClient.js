/**
 * Server-only Turso HTTP SQL helper (used by CLI scripts and optional serverless proxy).
 * Never import this file in client browser bundles.
 */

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

export async function ensureTursoServerSchema(env = process.env) {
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
          created_at INTEGER,
          updated_at INTEGER
        )`,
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
    ],
    env
  );
}

export function buildMovieUpsertStmt(movie) {
  return {
    sql: `INSERT OR REPLACE INTO custom_movies (
      id, title, year, release_date, category, genres_json, runtime,
      vote_average, audio, director, cast_json, poster_path, backdrop_path,
      trailer_url, overview, downloads_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      Number(movie.createdAt) || Date.now(),
      Number(movie.updatedAt) || Date.now(),
    ],
  };
}

export function parseTursoMovieRow(cols, row) {
  const obj = {};
  cols.forEach((col, i) => {
    const cell = row[i];
    if (!cell || cell.type === 'null') obj[col.name] = null;
    else if (cell.type === 'integer' || cell.type === 'float') obj[col.name] = Number(cell.value);
    else obj[col.name] = cell.value;
  });
  return {
    id: obj.id,
    title: obj.title,
    year: obj.year,
    release_date: obj.release_date,
    category: obj.category,
    genres: JSON.parse(obj.genres_json || '[]'),
    runtime: obj.runtime,
    vote_average: obj.vote_average,
    audio: obj.audio,
    director: obj.director,
    castNames: JSON.parse(obj.cast_json || '[]'),
    poster_path: obj.poster_path,
    backdrop_path: obj.backdrop_path,
    trailerUrl: obj.trailer_url,
    overview: obj.overview,
    downloads: JSON.parse(obj.downloads_json || '[]'),
    createdAt: obj.created_at,
    updatedAt: obj.updated_at,
    sourceDb: 'turso',
  };
}


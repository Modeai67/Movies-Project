import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildMovieUpsertStmt,
  ensureTursoServerSchema,
  getTursoServerConfig,
  tursoExecuteServer,
} from '../server/tursoClient.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const envPath = path.resolve(projectRoot, '.env');
const catalogPath = path.resolve(projectRoot, 'src', 'data', 'catalogMovies.json');

function loadEnvIntoProcess() {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

async function main() {
  loadEnvIntoProcess();
  const cfg = getTursoServerConfig(process.env);
  if (!cfg.isConfigured) {
    console.error('Missing TURSO_DATABASE_URL or TURSO_AUTH_TOKEN in .env');
    process.exit(1);
  }
  if (!fs.existsSync(catalogPath)) {
    console.error(`Catalog file not found: ${catalogPath}`);
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const replaceCategory = args.includes('--replace-category');
  const catArg = args.find((a) => a.startsWith('--category='));
  const categoryFilter = catArg ? catArg.slice('--category='.length).trim() : '';

  const movies = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const valid = Array.isArray(movies)
    ? movies.filter(
        (m) => m?.id && m?.title && (!categoryFilter || m.category === categoryFilter)
      )
    : [];

  await ensureTursoServerSchema(process.env);
  if (replaceCategory) {
    const categoriesToClear = categoryFilter
      ? [categoryFilter]
      : [...new Set(valid.map((m) => m.category).filter(Boolean))];
    if (categoriesToClear.length > 0) {
      await tursoExecuteServer(
        categoriesToClear.map((cat) => ({
          sql: 'DELETE FROM custom_movies WHERE category = ?',
          args: [cat],
        })),
        process.env
      );
      console.log(`Cleared old Turso entries for categories: ${categoriesToClear.join(', ')}`);
    }
  }

  const batchSize = 50;
  for (let i = 0; i < valid.length; i += batchSize) {
    const chunk = valid.slice(i, i + batchSize);
    await tursoExecuteServer(chunk.map(buildMovieUpsertStmt), process.env);
    const done = Math.min(i + chunk.length, valid.length);
    if (done % 500 === 0 || done === valid.length) {
      console.log(`Turso server sync: ${done} / ${valid.length}`);
    }
  }
  console.log(
    `Done syncing ${valid.length} movies${categoryFilter ? ` (${categoryFilter})` : ''} securely from server CLI to Turso.`
  );
}

main();


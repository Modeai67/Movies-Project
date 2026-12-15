import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enrichMoviesWithRatings } from '../src/services/ratingEnricher.js';
import {
  convertRawItem,
  deduplicateMovies,
  movieIdentityKey,
} from '../src/utils/catalogConverter.js';
import { scoreMovieForKeep } from '../src/utils/linkHealth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const defaultInputPath = path.resolve(projectRoot, '..', 'database.json');
const outputPath = path.resolve(projectRoot, 'src', 'data', 'catalogMovies.json');

function looseTitleYearKey(movie = {}) {
  const cat = String(movie.category || '').trim().toLowerCase();
  const title = String(movie.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  const year = String(movie.year || movie.release_date?.slice(0, 4) || '');
  return `${cat}__${title}__${year}`;
}

function carryEnrichedFields(target, source) {
  if (!source) return target;
  const merged = { ...target };
  if (!(Number(merged.vote_average) > 0) && Number(source.vote_average) > 0) {
    merged.vote_average = source.vote_average;
    if (source.ratingSource) merged.ratingSource = source.ratingSource;
    if (source.vote_count) merged.vote_count = source.vote_count;
  }
  if (!merged.imdb_id && source.imdb_id) merged.imdb_id = source.imdb_id;
  if (!merged.trailerUrl && source.trailerUrl) merged.trailerUrl = source.trailerUrl;
  if (!merged.featured && source.featured) merged.featured = true;
  if (
    (!Array.isArray(merged.screenshots) || merged.screenshots.length === 0) &&
    Array.isArray(source.screenshots) &&
    source.screenshots.length > 0
  ) {
    merged.screenshots = source.screenshots;
  }
  return merged;
}

function deduplicateIncomingStrict(movies = []) {
  const byLoose = new Map();
  for (const m of movies) {
    if (!m?.id && !m?.title) continue;
    const lk = looseTitleYearKey(m);
    const prev = byLoose.get(lk);
    if (!prev) {
      byLoose.set(lk, m);
      continue;
    }
    const incomingWins = scoreMovieForKeep(m) >= scoreMovieForKeep(prev);
    byLoose.set(
      lk,
      incomingWins ? carryEnrichedFields(m, prev) : carryEnrichedFields(prev, m)
    );
  }
  return Array.from(byLoose.values());
}

async function main() {
  const args = process.argv.slice(2);
  const replaceMode = args.includes('--replace');
  const replaceCategoryMode = args.includes('--replace-category');
  const mergeUpdateMode = args.includes('--merge-update');
  const skipRatings = args.includes('--skip-ratings');
  const fileArgs = args.filter((a) => !a.startsWith('--'));
  const inputPaths =
    fileArgs.length > 0 ? fileArgs.map((f) => path.resolve(f)) : [defaultInputPath];

  for (const p of inputPaths) {
    if (!fs.existsSync(p)) {
      console.error(`Input file not found: ${p}`);
      process.exit(1);
    }
  }

  const converted = [];
  for (const inputPath of inputPaths) {
    const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
    const items = Array.isArray(raw.items) ? raw.items : [];
    const exportedMs = Date.parse(raw.exported_at) || Date.now();
    const categoryName = raw.category?.name || '';
    for (let idx = 0; idx < items.length; idx++) {
      converted.push(convertRawItem(items[idx], idx, exportedMs, categoryName));
    }
  }

  let finalList = converted;
  if (mergeUpdateMode && fs.existsSync(outputPath)) {
    const existing = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    const oldList = Array.isArray(existing) ? existing : [];
    const cleanIncoming = deduplicateIncomingStrict(converted);

    const consumedOldIds = new Set();
    const oldByExact = new Map();
    const oldByLoose = new Map();
    for (const oldItem of oldList) {
      const ek = movieIdentityKey(oldItem);
      const lk = looseTitleYearKey(oldItem);
      if (!oldByExact.has(ek)) oldByExact.set(ek, []);
      oldByExact.get(ek).push(oldItem);
      if (!oldByLoose.has(lk)) oldByLoose.set(lk, []);
      oldByLoose.get(lk).push(oldItem);
    }

    let upgradedCount = 0;
    let addedNewCount = 0;
    let keptOldDlUpgradedPoster = 0;
    let skippedEmptyNew = 0;
    const mergedIncoming = [];

    for (const incoming of cleanIncoming) {
      const matches = [
        ...(oldByExact.get(movieIdentityKey(incoming)) || []),
        ...(oldByLoose.get(looseTitleYearKey(incoming)) || []),
      ].filter((m, i, arr) => arr.findIndex((x) => x.id === m.id) === i);

      const bestOld = matches.sort((a, b) => scoreMovieForKeep(b) - scoreMovieForKeep(a))[0];

      if (incoming.downloads.length > 0) {
        for (const m of matches) consumedOldIds.add(String(m.id));
        const enriched = bestOld ? carryEnrichedFields(incoming, bestOld) : incoming;
        mergedIncoming.push(enriched);
        if (bestOld) upgradedCount++;
        else addedNewCount++;
      } else if (bestOld && (bestOld.downloads?.length || 0) > 0) {
        for (const m of matches) consumedOldIds.add(String(m.id));
        const upgradedOld = {
          ...bestOld,
          poster_path: incoming.poster_path || bestOld.poster_path,
          backdrop_path: incoming.backdrop_path || incoming.poster_path || bestOld.backdrop_path,
          castNames:
            Array.isArray(incoming.castNames) && incoming.castNames.length > 0
              ? incoming.castNames
              : bestOld.castNames || [],
          screenshots:
            Array.isArray(incoming.screenshots) && incoming.screenshots.length > 0
              ? incoming.screenshots
              : bestOld.screenshots || [],
          overview: incoming.overview || bestOld.overview || '',
          runtime: incoming.runtime || bestOld.runtime || '',
          genres:
            Array.isArray(incoming.genres) && incoming.genres.length > 0
              ? incoming.genres
              : bestOld.genres || [],
          updatedAt: Math.max(Number(incoming.updatedAt || 0), Number(bestOld.updatedAt || 0)),
        };
        mergedIncoming.push(upgradedOld);
        keptOldDlUpgradedPoster++;
      } else {
        skippedEmptyNew++;
      }
    }

    const untouchedOld = oldList.filter((m) => !consumedOldIds.has(String(m.id)));
    finalList = deduplicateMovies([...mergedIncoming, ...untouchedOld]).sort(
      (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
    );
    console.log(
      `Merge-update summary: upgraded=${upgradedCount}, addedNew=${addedNewCount}, keptOldLinksWithNewMeta=${keptOldDlUpgradedPoster}, skippedEmpty=${skippedEmptyNew}, untouchedOld=${untouchedOld.length}, removedOldDupes=${consumedOldIds.size} -> total=${finalList.length}`
    );
  } else if (replaceCategoryMode && fs.existsSync(outputPath)) {
    const existing = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    const targetCategories = new Set(converted.map((m) => m.category).filter(Boolean));
    const oldTargetItems = Array.isArray(existing)
      ? existing.filter((m) => targetCategories.has(m.category))
      : [];
    const otherCategoryItems = Array.isArray(existing)
      ? existing.filter((m) => !targetCategories.has(m.category))
      : [];

    const byExactKey = new Map();
    const byLooseKey = new Map();
    for (const oldItem of oldTargetItems) {
      byExactKey.set(movieIdentityKey(oldItem), oldItem);
      const lk = looseTitleYearKey(oldItem);
      if (!byLooseKey.has(lk) || Number(oldItem.vote_average) > 0) {
        byLooseKey.set(lk, oldItem);
      }
    }

    const enrichedConverted = deduplicateMovies(converted).map((item) => {
      const match =
        byExactKey.get(movieIdentityKey(item)) || byLooseKey.get(looseTitleYearKey(item));
      return carryEnrichedFields(item, match);
    });

    finalList = [...enrichedConverted, ...otherCategoryItems].sort(
      (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
    );
    console.log(
      `Category replace [${[...targetCategories].join(', ')}]: removed ${oldTargetItems.length} old entries -> ${enrichedConverted.length} new entries (kept ${otherCategoryItems.length} items in other categories).`
    );
  } else if (!replaceMode && fs.existsSync(outputPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
      if (Array.isArray(existing)) {
        finalList = deduplicateMovies([...existing, ...converted]).sort(
          (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
        );
      }
    } catch {
      // Fallback to converted list if existing file cannot be parsed
    }
  } else {
    finalList = deduplicateMovies(converted);
  }

  let autoRatedCount = 0;
  if (!skipRatings) {
    const unratedCount = finalList.filter((m) => !(Number(m.vote_average) > 0)).length;
    if (unratedCount > 0) {
      console.log(`Auto-fetching online ratings for ${unratedCount} unrated movies...`);
      const enriched = await enrichMoviesWithRatings(finalList, {
        concurrency: 40,
        onProgress: (done, total, rated) => {
          if (done % 100 === 0 || done === total) {
            console.log(`Rating lookup: ${done}/${total} (${rated} added)`);
          }
        },
      });
      finalList = enriched.movies;
      autoRatedCount = enriched.ratedCount;
    }
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(finalList), 'utf8');
  const sizeMb = (fs.statSync(outputPath).size / 1024 / 1024).toFixed(2);
  const inputLabel = inputPaths.map((p) => path.basename(p)).join(', ');
  console.log(
    `Converted ${converted.length} items from ${inputLabel} -> ${finalList.length} unique movies (${autoRatedCount} new ratings added) in ${outputPath} (${sizeMb} MB)`
  );
}

main();

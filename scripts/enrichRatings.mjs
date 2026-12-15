import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enrichMoviesWithRatings } from '../src/services/ratingEnricher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const catalogPath = path.resolve(projectRoot, 'src', 'data', 'catalogMovies.json');

async function main() {
  if (!fs.existsSync(catalogPath)) {
    console.error(`Catalog not found: ${catalogPath}`);
    process.exit(1);
  }

  const forceAll = process.argv.includes('--force');
  const skipArg = process.argv.find((a) => a.startsWith('--skip='));
  const skipUnrated = skipArg ? Math.max(0, Number(skipArg.split('=')[1]) || 0) : 0;
  const catArg = process.argv.find((a) => a.startsWith('--category='));
  const categoryFilter = catArg ? catArg.slice('--category='.length).trim() : '';
  const rawMovies = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const workingList = forceAll
    ? rawMovies.map((m) => ({ ...m, vote_average: 0 }))
    : rawMovies;

  const missingIndices = [];
  for (let i = 0; i < workingList.length; i++) {
    if (
      !(Number(workingList[i].vote_average) > 0) &&
      (!categoryFilter || workingList[i].category === categoryFilter)
    ) {
      missingIndices.push(i);
    }
  }
  const missingCount = missingIndices.length;

  let processList = workingList;
  if (!forceAll && (categoryFilter || (skipUnrated > 0 && skipUnrated < missingCount))) {
    // Temporarily mark skipped unrated items with 99 so enrichMoviesWithRatings skips them cleanly
    processList = workingList.map((m) => ({ ...m }));
    const keepSet = new Set(missingIndices.slice(skipUnrated));
    for (let i = 0; i < processList.length; i++) {
      if (!(Number(processList[i].vote_average) > 0) && !keepSet.has(i)) {
        processList[i].vote_average = 99;
      }
    }
  }

  console.log(
    `Enriching ${Math.max(0, missingCount - skipUnrated)} / ${workingList.length} movies from Cinemeta IMDb + TVMaze + Wikidata...`
  );

  const { movies: updatedList, ratedCount } = await enrichMoviesWithRatings(processList, {
    concurrency: 20,
    onProgress: (done, total, found) => {
      if (done % 40 === 0 || done === total) {
        console.log(`Progress: ${done}/${total} | Ratings saved: ${found}`);
      }
    },
    onCheckpoint: (snapshot) => {
      if (!forceAll) {
        const clean = snapshot.map((m) =>
          m.vote_average === 99 ? { ...m, vote_average: 0 } : m
        );
        fs.writeFileSync(catalogPath, JSON.stringify(clean), 'utf8');
      }
    },
  });

  for (let i = 0; i < updatedList.length; i++) {
    if (updatedList[i].vote_average === 99) {
      updatedList[i].vote_average = 0;
    }
  }

  if (forceAll) {
    for (let i = 0; i < updatedList.length; i++) {
      if (!(Number(updatedList[i].vote_average) > 0) && Number(rawMovies[i]?.vote_average) > 0) {
        updatedList[i].vote_average = rawMovies[i].vote_average;
      }
    }
  }

  fs.writeFileSync(catalogPath, JSON.stringify(updatedList), 'utf8');
  console.log(`Done! Added/updated ${ratedCount} ratings in ${catalogPath}`);
}

main();

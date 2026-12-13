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
  const rawMovies = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const workingList = forceAll
    ? rawMovies.map((m) => ({ ...m, vote_average: 0 }))
    : rawMovies;

  const missingCount = workingList.filter((m) => !(Number(m.vote_average) > 0)).length;
  console.log(
    `Enriching ${missingCount} / ${workingList.length} movies from Cinemeta IMDb + TVMaze + Wikidata...`
  );

  const { movies: updatedList, ratedCount } = await enrichMoviesWithRatings(workingList, {
    concurrency: 50,
    onProgress: (done, total, found) => {
      if (done % 250 === 0 || done === total) {
        console.log(`Progress: ${done}/${total} | Ratings saved: ${found}`);
      }
    },
  });

  // Preserve original vote_average if forceAll failed to re-fetch a previously rated entry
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

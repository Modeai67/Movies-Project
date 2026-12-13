import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enrichMoviesWithRatings } from '../src/services/ratingEnricher.js';
import { convertRawItem, deduplicateMovies } from '../src/utils/catalogConverter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const defaultInputPath = path.resolve(projectRoot, '..', 'database.json');
const outputPath = path.resolve(projectRoot, 'src', 'data', 'catalogMovies.json');

async function main() {
  const args = process.argv.slice(2);
  const replaceMode = args.includes('--replace');
  const skipRatings = args.includes('--skip-ratings');
  const fileArg = args.find((a) => !a.startsWith('--'));
  const inputPath = fileArg ? path.resolve(fileArg) : defaultInputPath;

  if (!fs.existsSync(inputPath)) {
    console.error(`Input file not found: ${inputPath}`);
    process.exit(1);
  }

  const raw = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const items = Array.isArray(raw.items) ? raw.items : [];
  const exportedMs = Date.parse(raw.exported_at) || Date.now();
  const categoryName = raw.category?.name || '';

  const converted = items.map((item, idx) =>
    convertRawItem(item, idx, exportedMs, categoryName)
  );

  let finalList = converted;
  if (!replaceMode && fs.existsSync(outputPath)) {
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
  console.log(
    `Converted ${converted.length} items from ${path.basename(inputPath)} -> ${finalList.length} unique movies (${autoRatedCount} new ratings added) in ${outputPath} (${sizeMb} MB)`
  );
}

main();

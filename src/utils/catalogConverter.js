import {
  isValidDownloadMirror,
  sanitizeDownloads,
  scoreMovieForKeep,
} from './linkHealth.js';
import {
  sanitizeHttpUrl,
  sanitizePosterOrImageRef,
  sanitizeText,
} from './security.js';

const CATEGORY_MAP = {
  'animation movies': 'Anime & Animation',
  animation: 'Anime & Animation',
  anime: 'Anime & Animation',
  'japanese anime': 'Anime & Animation',
  bollywood: 'Bollywood',
  'bollywood hindi movies': 'Bollywood',
  'bollywood movies': 'Bollywood',
  'hollywood hindi': 'Hollywood Hindi',
  'hollywood hindi movies': 'Hollywood Hindi',
  'hollywood hindi dubbed movies': 'Hollywood Hindi',
  'south indian': 'South Indian',
  'south hindi dubbed movie': 'South Indian',
  'south hindi dubbed movies': 'South Indian',
  'south indian hindi dubbed movies': 'South Indian',
  'web series': 'Web Series',
  'hindi web series': 'Web Series',
};

export function mapCategory(rawCategory = '') {
  const trimmed = String(rawCategory).trim();
  const key = trimmed.toLowerCase();
  return CATEGORY_MAP[key] || trimmed || 'Anime & Animation';
}

export function cleanTitle(rawTitle = '') {
  return (
    String(rawTitle)
      .replace(/\s*[([{]\s*(?:19|20)\d{2}(?:\s*[-–]\s*(?:19|20)\d{2})?\s*[)\]}].*$/, '')
      .replace(/\s*\(\s*TV\s+Series[^)]*\).*$/i, '')
      .replace(
        /\s+(?:19|20)\d{2}\s+(?:[({]|New\s+|Top\s+|Bollywood|Bollwyood|Bollyood|Hollywood|South|Bengali|Hindi|Full|HD|Dual).*$/i,
        ''
      )
      .replace(/\s*[({]\s*Hindi\b.*$/i, '')
      .replace(/\s+Dual\s+Audio\b.*$/i, '')
      .replace(
        /\s+(?:New\s+)?(?:Bollywood|Bollwyood|Bollyood|Hollywood|Hindi\s+Full|Full\s+Movie).*$/i,
        ''
      )
      .trim() || String(rawTitle).trim()
  );
}

export function extractYear(item) {
  const bracketYear = String(item.title || '').match(
    /[([{]\s*((?:19|20)\d{2})(?:\s*[-–]\s*(?:19|20)\d{2})?\s*[)\]}]/
  );
  if (bracketYear) return Number(bracketYear[1]);
  const metaYear = String(item.metadata?.['Release Date'] || '').match(/\b(19|20)\d{2}\b/);
  if (metaYear) return Number(metaYear[0]);
  const bareYear = String(item.title || '').match(/\b(19|20)\d{2}\b/);
  if (bareYear) return Number(bareYear[0]);
  return 2026;
}

export function deriveCodec(qualityKey = '') {
  const upper = String(qualityKey).toUpperCase();
  if (upper.includes('HEVC') && upper.includes('10BIT')) return 'HEVC 10-bit';
  if (upper.includes('HEVC')) return 'HEVC x265';
  if (upper.includes('WEB-DL')) return 'WEB-DL';
  if (upper.includes('UHD')) return '4K UHD';
  if (upper.includes('FHD')) return 'Full HD';
  if (upper.includes('HD')) return 'HD';
  return 'x264';
}

export function cleanServerLabel(serverName = '', index = 0) {
  const label = String(serverName)
    .replace(/^Downlaod\b/i, 'Download')
    .replace(/\s*-\s*\([^)]+\)\s*$/, '')
    .trim();
  return label || `Mirror ${index + 1}`;
}

export function buildDownloads(qualitiesObj = {}) {
  const downloads = [];
  for (const [rawQuality, links] of Object.entries(qualitiesObj)) {
    if (!Array.isArray(links)) continue;
    const quality = rawQuality.replace(/\s*-\s*/g, '-').trim();
    const workingLinks = links.filter((link) => {
      if (!link || link.is_working === false) return false;
      const url = link.final_url || link.original_url;
      return isValidDownloadMirror({ url, label: link.server_name }, quality);
    });
    if (workingLinks.length === 0) continue;

    const exactSizeLink = workingLinks.find(
      (link) => Number(link.file_size_bytes) > 0 && link.file_size_human
    );
    const size =
      exactSizeLink?.file_size_human ||
      workingLinks.find((link) => link.file_size_human)?.file_size_human ||
      'HD';

    downloads.push({
      quality,
      size,
      codec: deriveCodec(quality),
      mirrors: workingLinks.map((link, idx) => ({
        label: cleanServerLabel(link.server_name, idx),
        url: link.final_url || link.original_url,
      })),
    });
  }
  return downloads;
}

export function convertRawItem(item, index, exportedMs, categoryName) {
  const meta = item.metadata || {};
  const year = extractYear(item);
  const audio = String(meta.Language || '').trim();
  const genres = String(meta.Genre || '')
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean)
    .map((name, idx) => ({ id: idx + 1, name }));

  const castNames = String(meta.Starcast || meta.Stars || '')
    .split(',')
    .map((c) => c.trim())
    .filter(Boolean);

  const poster = sanitizePosterOrImageRef(item.thumbnail || '');
  const screenshots = String(meta.Screenshots || '')
    .split('|')
    .map((s) => sanitizeHttpUrl(s))
    .filter((u) => u && (/\/ss_\d+/i.test(u) || /\/screenshot/i.test(u)));

  return {
    id: sanitizeText(`ff_${item.id}`, 120),
    sourceId: item.id,
    title: sanitizeText(cleanTitle(item.title), 250),
    fullTitle: sanitizeText(item.title || '', 280),
    year,
    release_date: `${year}-01-01`,
    category: sanitizeText(mapCategory(categoryName), 80),
    genres,
    runtime: sanitizeText(meta.Duration || '', 40),
    vote_average: 0,
    audio: sanitizeText(audio, 120),
    director: '',
    castNames,
    poster_path: poster,
    backdrop_path: poster,
    screenshots,
    trailerUrl: '',
    overview: sanitizeText(item.description || meta.Description || '', 4000),
    downloads: buildDownloads(item.qualities),
    source: 'database.json',
    createdAt: exportedMs - index * 1000,
    updatedAt: exportedMs,
  };
}

export function movieIdentityKey(movie = {}) {
  const cat = String(movie.category || '').trim().toLowerCase();
  const title = String(movie.title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const year = String(movie.year || movie.release_date?.slice(0, 4) || '');
  const audio = String(movie.audio || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return `${cat}__${title}__${year}__${audio}`;
}

function mergeEnrichedFields(preferred, fallback) {
  if (!fallback) return preferred;
  const merged = { ...preferred };
  if (!(Number(merged.vote_average) > 0) && Number(fallback.vote_average) > 0) {
    merged.vote_average = fallback.vote_average;
    if (fallback.ratingSource) merged.ratingSource = fallback.ratingSource;
    if (fallback.vote_count) merged.vote_count = fallback.vote_count;
  }
  if (!merged.imdb_id && fallback.imdb_id) merged.imdb_id = fallback.imdb_id;
  if (!merged.trailerUrl && fallback.trailerUrl) merged.trailerUrl = fallback.trailerUrl;
  if (!merged.featured && fallback.featured) merged.featured = true;
  if (
    (!Array.isArray(merged.screenshots) || merged.screenshots.length === 0) &&
    Array.isArray(fallback.screenshots) &&
    fallback.screenshots.length > 0
  ) {
    merged.screenshots = fallback.screenshots;
  }
  return merged;
}

/**
 * Deduplicate movies by category + normalized title + year + audio,
 * keeping the newest record while preserving enriched metadata.
 */
export function deduplicateMovies(movies = []) {
  const byKey = new Map();
  for (const m of movies) {
    if (!m?.id && !m?.title) continue;
    const key = movieIdentityKey(m);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, m);
      continue;
    }
    const incomingWins = scoreMovieForKeep(m) >= scoreMovieForKeep(existing);
    byKey.set(
      key,
      incomingWins
        ? mergeEnrichedFields(m, existing)
        : mergeEnrichedFields(existing, m)
    );
  }
  return Array.from(byKey.values());
}

/**
 * Convert either a raw crawler JSON ({ items, category, exported_at })
 * or an already-converted movie array into movie-portal custom_movies objects.
 */
export function convertUploadedJsonToMovies(raw, categoryOverride = '') {
  const normalizeEntry = (entry, fallbackId, idx) => ({
    ...entry,
    title: sanitizeText(entry.title, 250),
    category: sanitizeText(categoryOverride || entry.category || 'Bollywood', 80),
    poster_path: sanitizePosterOrImageRef(entry.poster_path || ''),
    backdrop_path: sanitizePosterOrImageRef(entry.backdrop_path || entry.poster_path || ''),
    screenshots: Array.isArray(entry.screenshots)
      ? entry.screenshots.map((s) => sanitizeHttpUrl(s)).filter(Boolean)
      : [],
    downloads: sanitizeDownloads(entry.downloads),
    id: sanitizeText(entry.id || fallbackId, 120),
    updatedAt: Date.now(),
    createdAt: Number(entry.createdAt) || Date.now() - idx * 1000,
  });

  if (Array.isArray(raw)) {
    return raw
      .filter((m) => m && m.title)
      .map((m, idx) => normalizeEntry(m, `imp_${Date.now()}_${idx}`, idx));
  }

  if (raw && Array.isArray(raw.items)) {
    const exportedMs = Date.parse(raw.exported_at) || Date.now();
    const categoryName = categoryOverride || raw.category?.name || '';
    return raw.items.map((item, idx) =>
      convertRawItem(item, idx, exportedMs, categoryName)
    );
  }

  if (raw && typeof raw === 'object') {
    const values = Object.entries(raw)
      .filter(([, v]) => v && typeof v === 'object' && v.title)
      .map(([id, v], idx) => normalizeEntry(v, id, idx));
    if (values.length > 0) return values;
  }

  throw new Error('Unsupported JSON format. Expected { items: [...] } or a movies array.');
}


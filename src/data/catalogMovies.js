import { useEffect, useState } from 'react';
import { deduplicateMovies } from '../utils/catalogConverter';

let cachedList = null;
let cachedMap = null;
let loadPromise = null;

/**
 * Lazy-load the local movie catalog chunk once and cache it in memory.
 */
export async function loadCatalogMovies() {
  if (cachedList) return cachedList;
  if (!loadPromise) {
    loadPromise = import('./catalogMovies.json')
      .then((mod) => {
        const list = Array.isArray(mod.default) ? mod.default : [];
        cachedList = list;
        cachedMap = new Map(list.map((m) => [String(m.id), m]));
        return list;
      })
      .catch(() => {
        loadPromise = null;
        return [];
      });
  }
  return loadPromise;
}

/**
 * React hook returning the lazy-loaded local catalog array.
 */
export function useCatalogMovies() {
  const [movies, setMovies] = useState(() => cachedList || []);

  useEffect(() => {
    if (cachedList) return undefined;
    let cancelled = false;
    loadCatalogMovies().then((list) => {
      if (!cancelled) setMovies(list);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return movies;
}

/**
 * Find a movie in the local catalog by its ID.
 */
export async function findCatalogMovieById(id) {
  if (!id) return null;
  await loadCatalogMovies();
  return cachedMap?.get(String(id)) || null;
}

/**
 * Merge remote custom_movies with local catalog movies without duplicates.
 * Deduplicates by both ID and movie identity (category + title + year + audio).
 */
export function mergeWithCatalog(remoteMovies = [], catalogList = cachedList || []) {
  const byId = new Map();
  for (const movie of catalogList) {
    if (movie?.id) {
      byId.set(String(movie.id), movie);
    }
  }
  for (const movie of remoteMovies) {
    if (movie?.id) {
      byId.set(String(movie.id), movie);
    }
  }
  return deduplicateMovies(Array.from(byId.values()));
}

export const DEFAULT_CATEGORIES = [
  'Bollywood',
  'Hollywood Hindi',
  'South Indian',
  'Web Series',
  'Anime & Animation',
];

export function mergeCategories(customList) {
  const seen = new Set(DEFAULT_CATEGORIES.map((c) => c.toLowerCase()));
  const extra = [];
  if (Array.isArray(customList)) {
    for (const raw of customList) {
      const name = String(raw || '').trim();
      if (name && !seen.has(name.toLowerCase())) {
        seen.add(name.toLowerCase());
        extra.push(name);
      }
    }
  }
  return [...DEFAULT_CATEGORIES, ...extra];
}


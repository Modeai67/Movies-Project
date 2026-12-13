import { sanitizeHttpUrl, sanitizeText } from './security.js';

const JUNK_URL_RE =
  /\/site-(?:contact|about|privacy|dmca|disclaimer|terms)|filmyfly\.haus\/(?:site-|movie-category\/)/i;
const JUNK_LABEL_RE =
  /^(?:contact us|about us|privacy policy|dmca|disclaimer|terms(?: & conditions)?)$/i;
const DIRECT_DOWNLOAD_RE =
  /\.(?:mkv|mp4|avi|zip|webm)(?:$|[?#])|r2\.dev|googleusercontent\.com|fffast\.filesdl\.in|bmf\.filesdl\.in|pixeldrain\.|aws_amzdlbuket\.iwebp\.store|download\d+\.mediafire\.com|cloud direct|direct download|download pixeldrain/i;
const INTERMEDIATE_HOST_RE =
  /hubcloud\.|gdflix\.|drivenext\.|new\d*\.filesdl\.|wwa\.fastxyz\.|^(?:https?:\/\/)?(?:www\.)?mediafire\.com\/file\//i;
const CORS_CHECKABLE_HOST_RE = /r2\.dev|pixeldrain\./i;

function decodeBase64Ascii(str) {
  try {
    if (typeof atob === 'function') return atob(str);
    if (typeof Buffer !== 'undefined') {
      return Buffer.from(str, 'base64').toString('utf8');
    }
  } catch {
    // ignore invalid base64
  }
  return '';
}

export function isDownloadTokenExpired(url = '') {
  try {
    const parsed = new URL(url);
    const token = parsed.searchParams.get('token');
    if (token) {
      const decoded = decodeBase64Ascii(token);
      const m = decoded.match(/^v\d+\.(\d{9,12})\./);
      if (m) {
        const expMs = Number(m[1]) * 1000;
        if (expMs > 0 && expMs < Date.now()) return true;
      }
    }
  } catch {
    // ignore parse errors
  }
  return false;
}

/**
 * Check whether a mirror entry represents a genuine downloadable link
 * (excluding site navigation links like Contact Us / About Us or expired tokens).
 */
export function isValidDownloadMirror(mirror, quality = '') {
  const url = sanitizeHttpUrl(mirror?.url || '');
  if (!url) return false;
  if (JUNK_URL_RE.test(url)) return false;
  const label = sanitizeText(mirror?.label || mirror?.server_name || '', 80);
  if (JUNK_LABEL_RE.test(label)) return false;
  if (String(quality).trim().toLowerCase() === 'default' && /filmyfly\.haus/i.test(url)) {
    return false;
  }
  if (isDownloadTokenExpired(url)) return false;
  return true;
}

/**
 * Check whether a mirror triggers a direct instant file download on click
 * (excluding multi-step intermediate landing pages like HubCloud/GDFLIX/MediaFire web).
 */
export function isDirectDownloadUrl(url = '', label = '') {
  const cleanUrl = sanitizeHttpUrl(url);
  if (!cleanUrl) return false;
  if (INTERMEDIATE_HOST_RE.test(cleanUrl)) return false;
  if (/login to download|hubcloud|drivenext/i.test(String(label || ''))) return false;
  return DIRECT_DOWNLOAD_RE.test(cleanUrl) || DIRECT_DOWNLOAD_RE.test(String(label || ''));
}

export function extractPixeldrainId(url = '') {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!host.includes('pixeldrain.') && !host.includes('aws_amzdlbuket.iwebp.store')) {
      return '';
    }
    const m = parsed.pathname.match(/\/(?:u|file|api\/file)\/([A-Za-z0-9_-]{5,24})/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/**
 * Filter a movie's downloads array to only valid working mirror links.
 */
export function sanitizeDownloads(downloads = []) {
  if (!Array.isArray(downloads)) return [];
  return downloads
    .map((q) => {
      const validMirrors = (q?.mirrors || [])
        .filter((m) => isValidDownloadMirror(m, q?.quality))
        .map((m, idx) => ({
          label: sanitizeText(m?.label || m?.server_name, 80) || `Mirror ${idx + 1}`,
          url: sanitizeHttpUrl(m?.url || ''),
        }));
      if (validMirrors.length === 0) return null;
      return {
        quality: sanitizeText(q?.quality, 40) || 'HD',
        size: sanitizeText(q?.size, 40) || 'HD',
        codec: sanitizeText(q?.codec, 60) || 'x264',
        mirrors: validMirrors,
      };
    })
    .filter(Boolean);
}

/**
 * Return static working-link metrics for a movie.
 */
export function getMovieLinkStats(movie) {
  let validMirrors = 0;
  let directMirrors = 0;
  let qualityCount = 0;

  for (const q of movie?.downloads || []) {
    const validInQ = (q?.mirrors || []).filter((m) =>
      isValidDownloadMirror(m, q?.quality)
    );
    if (validInQ.length > 0) {
      qualityCount++;
      validMirrors += validInQ.length;
      for (const m of validInQ) {
        if (isDirectDownloadUrl(m.url, m.label)) {
          directMirrors++;
        }
      }
    }
  }

  return {
    hasWorkingLinks: validMirrors > 0,
    validMirrors,
    directMirrors,
    qualityCount,
  };
}

/**
 * Numeric priority score favoring movies with working downloadable links first.
 */
export function scoreMovieForKeep(movie, liveResult = null) {
  const stats = getMovieLinkStats(movie);
  const liveWorkingBonus = liveResult ? liveResult.verifiedWorking * 100000 : 0;
  const liveBrokenPenalty =
    liveResult && liveResult.verifiedBroken > 0 && liveResult.verifiedWorking === 0
      ? -50000
      : 0;
  const hasLinksBonus = stats.hasWorkingLinks ? 10000 : 0;
  const directBonus = Math.min(stats.directMirrors, 20) * 100;
  const mirrorBonus = Math.min(stats.validMirrors, 30) * 10;
  const featuredBonus = movie?.featured ? 5 : 0;
  const ratedBonus = Number(movie?.vote_average) > 0 ? 2 : 0;
  const recencyBonus = Math.min(Number(movie?.updatedAt || movie?.createdAt || 0) / 1e13, 1);

  return (
    liveWorkingBonus +
    liveBrokenPenalty +
    hasLinksBonus +
    directBonus +
    mirrorBonus +
    featuredBonus +
    ratedBonus +
    recencyBonus
  );
}

/**
 * Perform live HTTP HEAD checks on CORS-capable direct download links of a movie.
 */
export async function probeMovieDirectLinks(movie) {
  const candidates = [];
  for (const q of movie?.downloads || []) {
    for (const m of q?.mirrors || []) {
      if (isValidDownloadMirror(m, q?.quality) && CORS_CHECKABLE_HOST_RE.test(m.url)) {
        candidates.push(m.url);
      }
    }
  }
  if (candidates.length === 0) return { verifiedWorking: 0, verifiedBroken: 0 };

  let verifiedWorking = 0;
  let verifiedBroken = 0;
  const sample = candidates.slice(0, 3);

  await Promise.all(
    sample.map(async (url) => {
      const pdId = extractPixeldrainId(url);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        if (pdId) {
          const res = await fetch(`https://pixeldrain.dev/api/file/${pdId}/info`, {
            signal: controller.signal,
          });
          const data = res.ok ? await res.json().catch(() => null) : null;
          if (data?.success === true) verifiedWorking++;
          else if (res.status === 404 || res.status === 410 || data?.success === false) {
            verifiedBroken++;
          }
          return;
        }
        const res = await fetch(url, { method: 'HEAD', signal: controller.signal });
        if (res.ok) verifiedWorking++;
        else if (res.status === 403 || res.status === 404 || res.status === 410) {
          verifiedBroken++;
        }
      } catch {
        // Network / CORS opaque — leave neutral
      } finally {
        clearTimeout(timer);
      }
    })
  );

  return { verifiedWorking, verifiedBroken };
}

/**
 * Verify per-mirror direct instant download status for MovieDetailPage UI.
 * Uses:
 * 1) Static protocol, token expiry, and host classification
 * 2) Pixeldrain public CORS API (`pixeldrain.dev/api/file/<id>/info`)
 * 3) Serverless `/api/check-links` endpoint on Netlify when deployed (handles r2.dev, filesdl, mediafire CDN)
 */
export async function verifyInstantDownloadMirrors(downloads = []) {
  const results = {};
  const directCandidates = [];

  for (const q of downloads || []) {
    for (const m of q?.mirrors || []) {
      const url = sanitizeHttpUrl(m?.url || '');
      if (!url) continue;
      if (!isValidDownloadMirror({ ...m, url }, q?.quality)) {
        results[url] = { instant: false, working: false, dead: true };
        continue;
      }
      const instantCandidate = isDirectDownloadUrl(url, m?.label);
      results[url] = {
        instant: instantCandidate,
        working: true,
        verified: false,
        dead: false,
      };
      if (instantCandidate) {
        directCandidates.push(url);
      }
    }
  }

  if (directCandidates.length === 0) return results;

  // 1. Live-verify Pixeldrain / aws_amzdlbuket mirrors directly in browser (CORS: *)
  const remainingForProxy = [];
  const pdChecks = [];
  for (const url of directCandidates) {
    const pdId = extractPixeldrainId(url);
    if (pdId) {
      pdChecks.push(
        (async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 4000);
          try {
            const res = await fetch(`https://pixeldrain.dev/api/file/${pdId}/info`, {
              signal: controller.signal,
            });
            const data = res.ok ? await res.json().catch(() => null) : null;
            if (data?.success === true) {
              results[url] = { instant: true, working: true, verified: true, dead: false };
            } else if (res.status === 404 || res.status === 410 || data?.success === false) {
              results[url] = { instant: false, working: false, verified: true, dead: true };
            }
          } catch {
            // Keep candidate status on transient network failure
          } finally {
            clearTimeout(timer);
          }
        })()
      );
    } else {
      remainingForProxy.push(url);
    }
  }

  await Promise.allSettled(pdChecks);

  // 2. Live-verify non-CORS direct mirrors via /api/check-links when running on Netlify
  if (remainingForProxy.length > 0 && typeof window !== 'undefined') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch('/api/check-links', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ urls: remainingForProxy.slice(0, 15) }),
        signal: controller.signal,
      });
      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        const data = await res.json();
        const map = data?.results || {};
        for (const [u, status] of Object.entries(map)) {
          if (!results[u] || !status) continue;
          if (status.dead) {
            results[u] = { instant: false, working: false, verified: true, dead: true };
          } else if (status.working && status.instant) {
            results[u] = { instant: true, working: true, verified: true, dead: false };
          } else if (status.working && !status.instant) {
            results[u] = { instant: false, working: true, verified: true, dead: false };
          }
        }
      }
    } catch {
      // Static-only host or local vite dev — keep direct-candidate classification
    } finally {
      clearTimeout(timer);
    }
  }

  return results;
}

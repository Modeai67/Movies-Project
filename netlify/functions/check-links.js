/**
 * Netlify Serverless Function: /api/check-links
 * Performs SSRF-safe server-side HTTP HEAD verification on direct download mirrors
 * so CORS-restricted file hosts (r2.dev, filesdl, googleusercontent, mediafire CDN)
 * can be verified live for instant downloadable yellow highlighting.
 */

const PRIVATE_HOST_RE =
  /^(?:localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|\[::1\]|.*\.local$|.*\.internal$)/i;

function isSafePublicHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    const host = parsed.hostname.toLowerCase();
    if (!host || PRIVATE_HOST_RE.test(host) || /^\d+$/.test(host)) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function isInstantHeaders(finalUrl, res) {
  const ct = String(res.headers.get('content-type') || '').toLowerCase();
  const cd = String(res.headers.get('content-disposition') || '').toLowerCase();
  if (cd.includes('attachment') || cd.includes('filename=')) return true;
  if (
    ct.startsWith('video/') ||
    ct.includes('application/octet-stream') ||
    ct.includes('application/vnd.android.package-archive') ||
    ct.includes('application/zip') ||
    ct.includes('application/x-matroska') ||
    ct.includes('binary/')
  ) {
    return true;
  }
  if (!ct.includes('text/html') && /\.(?:mkv|mp4|avi|zip|webm|apk)(?:$|[?#])/i.test(finalUrl)) {
    return true;
  }
  if (/pixeldrain\.|video-downloads\.googleusercontent\.com/i.test(finalUrl)) {
    return !ct.includes('text/html');
  }
  return false;
}

async function probeSingleUrl(rawUrl) {
  let current = isSafePublicHttpUrl(rawUrl);
  if (!current) return { working: false, instant: false, dead: true };

  for (let hop = 0; hop < 4; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(current, {
        method: 'HEAD',
        redirect: 'manual',
        signal: controller.signal,
      });

      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) break;
        const resolved = new URL(loc, current).toString();
        const safeNext = isSafePublicHttpUrl(resolved);
        if (!safeNext) return { working: false, instant: false, dead: true };
        current = safeNext;
        continue;
      }

      if (res.status === 403 || res.status === 404 || res.status === 410 || res.status === 451) {
        return { working: false, instant: false, dead: true, status: res.status };
      }

      if (res.ok) {
        return {
          working: true,
          instant: isInstantHeaders(current, res),
          dead: false,
          status: res.status,
        };
      }

      return { working: true, instant: false, dead: false, status: res.status };
    } catch {
      return { working: true, instant: false, dead: false };
    } finally {
      clearTimeout(timer);
    }
  }

  return { working: true, instant: false, dead: false };
}

export async function handler(event) {
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  try {
    const body = JSON.parse(event.body || '{}');
    const urls = Array.isArray(body.urls) ? body.urls.slice(0, 15) : [];
    const entries = await Promise.all(
      urls.map(async (u) => [u, await probeSingleUrl(u)])
    );
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify({ results: Object.fromEntries(entries) }),
    };
  } catch {
    return {
      statusCode: 400,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Invalid request payload' }),
    };
  }
}


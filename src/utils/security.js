/**
 * Shared input, URL, JSON, and auth validation helpers for XSS,
 * open-redirect, prototype-pollution, and injection defense.
 */

const SAFE_HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

/**
 * Strip ASCII control characters, trim, and cap string length.
 */
export function sanitizeText(value, maxLen = 500) {
  let out = '';
  const str = String(value ?? '');
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if ((code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127) {
      continue;
    }
    out += str[i];
  }
  return out.trim().slice(0, maxLen);
}

/**
 * Validate and normalize an external HTTP(S) URL.
 * Blocks javascript:, data:, vbscript:, file:, embedded credentials, etc.
 */
export function sanitizeHttpUrl(rawUrl, maxLen = 2048) {
  const cleaned = sanitizeText(rawUrl, maxLen);
  if (!cleaned || /^\/\//.test(cleaned)) return '';
  try {
    const parsed = new URL(cleaned);
    if (!SAFE_HTTP_PROTOCOLS.has(parsed.protocol)) return '';
    if (parsed.username || parsed.password) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

/**
 * Allow either a safe HTTP(S) image URL or a TMDB relative file path (e.g. "/abc.jpg").
 */
export function sanitizePosterOrImageRef(rawPath, maxLen = 1024) {
  const cleaned = sanitizeText(rawPath, maxLen);
  if (!cleaned) return '';
  if (/^\/[A-Za-z0-9._~/-]+$/.test(cleaned) && !cleaned.startsWith('//')) {
    return cleaned;
  }
  return sanitizeHttpUrl(cleaned, maxLen);
}

/**
 * Extract a strictly validated 11-character YouTube video ID from a URL or ID string.
 */
export function extractSafeYoutubeId(raw = '') {
  const cleaned = sanitizeText(raw, 500);
  if (!cleaned) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(cleaned)) return cleaned;

  try {
    const parsed = new URL(cleaned);
    if (!SAFE_HTTP_PROTOCOLS.has(parsed.protocol)) return '';
    const host = parsed.hostname.toLowerCase();

    if (host === 'youtu.be') {
      const id = parsed.pathname.replace(/^\/+/, '').split('/')[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
    }

    if (YOUTUBE_HOSTS.has(host)) {
      const vParam = parsed.searchParams.get('v') || '';
      if (/^[A-Za-z0-9_-]{11}$/.test(vParam)) return vParam;
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (
        parts.length >= 2 &&
        (parts[0] === 'embed' || parts[0] === 'shorts' || parts[0] === 'live') &&
        /^[A-Za-z0-9_-]{11}$/.test(parts[1])
      ) {
        return parts[1];
      }
    }
  } catch {
    // ignore malformed URL
  }
  return '';
}

function stripPrototypePollutionKeys(value, depth = 0) {
  if (depth > 25 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => stripPrototypePollutionKeys(item, depth + 1));
  }
  const clean = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    clean[k] = stripPrototypePollutionKeys(v, depth + 1);
  }
  return clean;
}

/**
 * Safely parse JSON text with byte-size limit and prototype-pollution protection.
 */
export function safeJsonParse(text, maxBytes = 25 * 1024 * 1024) {
  if (typeof text !== 'string') {
    throw new Error('Invalid JSON input.');
  }
  if (text.length > maxBytes) {
    throw new Error(`JSON file exceeds maximum allowed size (${Math.round(maxBytes / 1024 / 1024)} MB).`);
  }
  const parsed = JSON.parse(text);
  return stripPrototypePollutionKeys(parsed);
}

export function isValidFirebaseUid(uid) {
  return /^[A-Za-z0-9_-]{10,128}$/.test(String(uid || '').trim());
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || '').trim());
}

/**
 * Enforce strong account password policy on registration.
 */
export function validatePasswordStrength(password = '') {
  const pw = String(password || '');
  if (pw.length < 8) {
    return { valid: false, message: 'Password must be at least 8 characters long.' };
  }
  if (pw.length > 128) {
    return { valid: false, message: 'Password cannot exceed 128 characters.' };
  }
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) {
    return {
      valid: false,
      message: 'Password must include at least 1 letter and 1 number.',
    };
  }
  return { valid: true, message: '' };
}

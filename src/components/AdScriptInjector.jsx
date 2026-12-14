import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { resolveActiveAdSlot, useAdsConfig } from '../services/adsService';
import { sanitizeHttpUrl } from '../utils/security';

/**
 * Safely injects external Monetag / Adsterra HTTPS script tags on public pages only
 * (never on /admin or /login) and hot-swaps automatically when Admin changes accounts live.
 */
export default function AdScriptInjector() {
  const location = useLocation();
  const adsConfig = useAdsConfig();

  const isPublicRoute =
    !location.pathname.startsWith('/admin') && !location.pathname.startsWith('/login');
  const active = isPublicRoute ? resolveActiveAdSlot(adsConfig) : null;
  const scriptUrl = sanitizeHttpUrl(active?.slot?.scriptUrl || '');
  const zoneId = String(active?.slot?.zoneId || '');
  const slotId = String(active?.slot?.id || '');

  useEffect(() => {
    if (!scriptUrl || typeof document === 'undefined') return undefined;

    const el = document.createElement('script');
    el.src = scriptUrl;
    el.async = true;
    el.dataset.cfasync = 'false';
    el.dataset.filmyhubAdSlot = slotId;
    if (zoneId) {
      el.dataset.zone = zoneId;
    }

    document.body.appendChild(el);
    return () => {
      try {
        el.remove();
      } catch {
        // ignore cleanup errors
      }
    };
  }, [scriptUrl, zoneId, slotId]);

  return null;
}

import { useEffect, useState } from 'react';
import { onValue, ref, set } from 'firebase/database';
import { rtdb } from '../firebase';
import { sanitizeHttpUrl, sanitizeText } from '../utils/security';
import {
  clearRtdbDegraded,
  isRtdbHealthyNow,
  markRtdbDegraded,
} from './movieDataSource';
import {
  fetchAdsConfigFromTurso,
  probeTursoAvailability,
  saveAdsConfigToTurso,
} from './tursoBackup';

const ADS_CACHE_KEY = 'filmyhub_ads_config_v1';
const LAST_AD_SHOWN_KEY = 'filmyhub_last_dl_ad_ts';

export const AD_NETWORKS = [
  { id: 'monetag', label: 'Monetag' },
  { id: 'adsterra', label: 'Adsterra' },
  { id: 'custom', label: 'Other / Custom' },
];

export const AD_TRIGGER_MODES = [
  {
    id: 'interstitial_and_pop',
    label: 'Interstitial Countdown Modal + New-Tab Ad (Best Earning)',
  },
  {
    id: 'interstitial',
    label: 'Interstitial Countdown Modal Only (In-Page)',
  },
  {
    id: 'direct_pop',
    label: 'Instant Direct Link New Tab + Download',
  },
];

export function createEmptyAdsConfig() {
  return {
    enabled: false,
    triggerMode: 'interstitial_and_pop',
    countdownSeconds: 4,
    cooldownSeconds: 20,
    showBannerNearDownloads: true,
    activeSlotId: '',
    fallbackSlotId: '',
    slots: [],
    updatedAt: 0,
    updatedBy: '',
  };
}

/**
 * Safely normalize a plain URL (`//...` or `https://...`) or extract `src` & `data-zone`
 * from an HTML `<script ...>` or `<iframe ...>` ad snippet pasted from Monetag / Adsterra.
 */
export function parseAdTagInput(raw = '') {
  const input = String(raw || '').trim();
  if (!input) return { url: '', zoneId: '' };

  let rawUrl = input;
  let zoneId = '';

  const srcMatch = input.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
  if (srcMatch?.[1]) {
    rawUrl = srcMatch[1].trim();
  }
  const zoneMatch = input.match(/\bdata-zone\s*=\s*["']?([A-Za-z0-9_-]{1,64})["']?/i);
  if (zoneMatch?.[1]) {
    zoneId = zoneMatch[1].trim();
  }

  if (rawUrl.startsWith('//')) {
    rawUrl = `https:${rawUrl}`;
  }
  const cleanUrl = sanitizeHttpUrl(rawUrl, 1500);
  return { url: cleanUrl, zoneId };
}

export function sanitizeAdUrl(raw = '') {
  return parseAdTagInput(raw).url;
}

export function normalizeAdSlot(rawSlot, index = 0) {
  if (!rawSlot || typeof rawSlot !== 'object') return null;
  const cleanId =
    String(rawSlot.id || `slot_${index + 1}`)
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 48) || `slot_${index + 1}`;
  const network = ['monetag', 'adsterra', 'custom'].includes(rawSlot.network)
    ? rawSlot.network
    : 'monetag';
  const parsedScript = parseAdTagInput(rawSlot.scriptUrl || '');
  const zoneId = String(rawSlot.zoneId || parsedScript.zoneId || '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 64);

  return {
    id: cleanId,
    label: sanitizeText(rawSlot.label || `${network.toUpperCase()} Account ${index + 1}`, 80),
    network,
    active: rawSlot.active !== false,
    directLinkUrl: sanitizeAdUrl(rawSlot.directLinkUrl || ''),
    backupDirectLinkUrl: sanitizeAdUrl(rawSlot.backupDirectLinkUrl || ''),
    scriptUrl: parsedScript.url,
    zoneId,
    bannerUrl: sanitizeAdUrl(rawSlot.bannerUrl || ''),
    notes: sanitizeText(rawSlot.notes || '', 200),
    updatedAt: Number(rawSlot.updatedAt || Date.now()),
  };
}

export function isUsableAdSlot(slot) {
  return Boolean(
    slot &&
      slot.active !== false &&
      (slot.directLinkUrl || slot.backupDirectLinkUrl || slot.scriptUrl || slot.bannerUrl)
  );
}

export function normalizeAdsConfig(raw) {
  if (!raw || typeof raw !== 'object') return createEmptyAdsConfig();
  const slots = Array.isArray(raw.slots)
    ? raw.slots.map((s, idx) => normalizeAdSlot(s, idx)).filter(Boolean).slice(0, 20)
    : [];
  const validModes = new Set(AD_TRIGGER_MODES.map((m) => m.id));
  const triggerMode = validModes.has(raw.triggerMode)
    ? raw.triggerMode
    : 'interstitial_and_pop';

  return {
    enabled: Boolean(raw.enabled),
    triggerMode,
    countdownSeconds: Math.min(10, Math.max(0, Number(raw.countdownSeconds ?? 4))),
    cooldownSeconds: Math.min(300, Math.max(0, Number(raw.cooldownSeconds ?? 20))),
    showBannerNearDownloads: raw.showBannerNearDownloads !== false,
    activeSlotId: sanitizeText(raw.activeSlotId || '', 48),
    fallbackSlotId: sanitizeText(raw.fallbackSlotId || '', 48),
    slots,
    updatedAt: Number(raw.updatedAt || 0),
    updatedBy: sanitizeText(raw.updatedBy || '', 128),
  };
}

/**
 * Resolve the currently active ad account slot with automatic backup/fallback protection:
 * 1) Active primary slot if enabled & has valid tags/links
 * 2) Configured fallback slot if primary is paused/disabled/empty
 * 3) First active usable slot in the list
 */
export function resolveActiveAdSlot(adsConfig) {
  if (!adsConfig?.enabled || !Array.isArray(adsConfig.slots) || adsConfig.slots.length === 0) {
    return null;
  }

  const byId = new Map(adsConfig.slots.map((s) => [s.id, s]));
  const primary = byId.get(adsConfig.activeSlotId);
  if (isUsableAdSlot(primary)) {
    return { slot: primary, isFallback: false };
  }

  const backup = byId.get(adsConfig.fallbackSlotId);
  if (isUsableAdSlot(backup)) {
    return { slot: backup, isFallback: true };
  }

  const anyActive = adsConfig.slots.find(isUsableAdSlot);
  if (anyActive) {
    return { slot: anyActive, isFallback: true };
  }

  return null;
}

export function shouldTriggerDownloadAd(cooldownSeconds = 20) {
  if (cooldownSeconds <= 0 || typeof sessionStorage === 'undefined') return true;
  try {
    const lastTs = Number(sessionStorage.getItem(LAST_AD_SHOWN_KEY) || 0);
    return Date.now() - lastTs >= cooldownSeconds * 1000;
  } catch {
    return true;
  }
}

export function markDownloadAdTriggered() {
  if (typeof sessionStorage === 'undefined') return;
  try {
    sessionStorage.setItem(LAST_AD_SHOWN_KEY, String(Date.now()));
  } catch {
    // ignore storage errors
  }
}

let sharedAdsState = readCachedAds();
let activeAdsListeners = 0;
let unsubAdsRtdb = null;
let adsFailoverPollTimer = null;
const adsSubscribers = new Set();

function readCachedAds() {
  if (typeof localStorage === 'undefined') return createEmptyAdsConfig();
  try {
    const raw = localStorage.getItem(ADS_CACHE_KEY);
    if (!raw) return createEmptyAdsConfig();
    return normalizeAdsConfig(JSON.parse(raw));
  } catch {
    return createEmptyAdsConfig();
  }
}

function persistCachedAds(val) {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(ADS_CACHE_KEY, JSON.stringify(val));
  } catch {
    // ignore
  }
}

function broadcastAdsState(nextVal) {
  sharedAdsState = nextVal;
  persistCachedAds(nextVal);
  for (const cb of adsSubscribers) {
    cb(nextVal);
  }
}

function applyNewestAdsState(candidate, { allowEmptyReset = false } = {}) {
  const norm = normalizeAdsConfig(candidate);
  const curTs = Number(sharedAdsState?.updatedAt || 0);
  const nextTs = Number(norm.updatedAt || 0);

  if (curTs > 0 && nextTs > 0 && nextTs < curTs) {
    return false;
  }
  if (!allowEmptyReset && curTs > 0 && nextTs === 0) {
    return false;
  }
  broadcastAdsState(norm);
  return true;
}

function formatRtdbFailureReason(err) {
  const msg = String(err?.message || err?.code || '');
  if (/permission_denied|permission denied/i.test(msg)) {
    return 'Firebase RTDB permission denied (check database.rules.json or App Check)';
  }
  if (/timeout/i.test(msg)) {
    return 'Firebase RTDB timed out';
  }
  return msg || 'Firebase RTDB unavailable';
}

function withTimeout(promise, ms, timeoutMessage) {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(timeoutMessage)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId) clearTimeout(timerId);
  });
}

function startAdsSync() {
  const pullFromTurso = (forceFresh = false) =>
    fetchAdsConfigFromTurso({ forceFresh })
      .then((remote) => {
        if (remote) {
          applyNewestAdsState(remote);
        }
      })
      .catch(() => {});

  const ensureFailoverPolling = () => {
    if (adsFailoverPollTimer) return;
    adsFailoverPollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      pullFromTurso(true);
    }, 15000);
  };

  pullFromTurso(!isRtdbHealthyNow());

  if (isRtdbHealthyNow()) {
    unsubAdsRtdb = onValue(
      ref(rtdb, 'settings/ads'),
      (snap) => {
        const val = snap.val();
        if (val) {
          const norm = normalizeAdsConfig(val);
          const curTs = Number(sharedAdsState?.updatedAt || 0);
          if (curTs > 0 && norm.updatedAt < curTs) {
            // Firebase snapshot is older than Turso Failover state — keep polling Turso
            ensureFailoverPolling();
            return;
          }
          clearRtdbDegraded();
          if (adsFailoverPollTimer) {
            clearInterval(adsFailoverPollTimer);
            adsFailoverPollTimer = null;
          }
          applyNewestAdsState(norm);
        } else {
          fetchAdsConfigFromTurso({ forceFresh: true })
            .then((tursoVal) => {
              if (tursoVal) {
                applyNewestAdsState(tursoVal);
                ensureFailoverPolling();
              } else if (!sharedAdsState?.updatedAt) {
                broadcastAdsState(createEmptyAdsConfig());
              }
            })
            .catch(() => {});
        }
      },
      () => {
        markRtdbDegraded();
        pullFromTurso(true);
        ensureFailoverPolling();
      }
    );
  } else {
    ensureFailoverPolling();
  }
}

let visibilitySyncHandler = null;

function attachVisibilitySync() {
  if (typeof document === 'undefined' || visibilitySyncHandler) return;
  visibilitySyncHandler = () => {
    if (document.visibilityState === 'visible') {
      fetchAdsConfigFromTurso({ forceFresh: !isRtdbHealthyNow() })
        .then((remote) => {
          if (remote) applyNewestAdsState(remote);
        })
        .catch(() => {});
    }
  };
  document.addEventListener('visibilitychange', visibilitySyncHandler);
}

function detachVisibilitySync() {
  if (typeof document === 'undefined' || !visibilitySyncHandler) return;
  document.removeEventListener('visibilitychange', visibilitySyncHandler);
  visibilitySyncHandler = null;
}

export function subscribeAdsConfig(onData) {
  adsSubscribers.add(onData);
  onData(sharedAdsState);
  activeAdsListeners++;
  if (activeAdsListeners === 1) {
    startAdsSync();
    attachVisibilitySync();
  }

  return () => {
    adsSubscribers.delete(onData);
    activeAdsListeners = Math.max(0, activeAdsListeners - 1);
    if (activeAdsListeners === 0) {
      detachVisibilitySync();
      if (unsubAdsRtdb) {
        unsubAdsRtdb();
        unsubAdsRtdb = null;
      }
      if (adsFailoverPollTimer) {
        clearInterval(adsFailoverPollTimer);
        adsFailoverPollTimer = null;
      }
    }
  };
}

export function useAdsConfig() {
  const [config, setConfig] = useState(() => sharedAdsState);

  useEffect(() => {
    return subscribeAdsConfig((val) => {
      setConfig(val);
    });
  }, []);

  return config;
}

export async function saveAdsConfigWithFailover(rawConfig) {
  const normalized = normalizeAdsConfig({
    ...rawConfig,
    updatedAt: Math.max(Date.now(), Number(sharedAdsState?.updatedAt || 0) + 1),
  });

  let rtdbOk = false;
  let lastError = null;
  let rtdbReason = rtdb ? '' : 'Firebase RTDB not configured';

  const rtdbTask = (async () => {
    if (!rtdb) return;
    try {
      const timeoutMs = isRtdbHealthyNow() ? 4500 : 1800;
      await withTimeout(
        set(ref(rtdb, 'settings/ads'), normalized),
        timeoutMs,
        'Firebase RTDB write timed out'
      );
      clearRtdbDegraded();
      rtdbOk = true;
    } catch (err) {
      markRtdbDegraded();
      lastError = err;
      rtdbReason = formatRtdbFailureReason(err);
    }
  })();

  const tursoTask = (async () => {
    const tursoReady = await probeTursoAvailability().catch(() => false);
    if (!tursoReady) return false;
    return saveAdsConfigToTurso(normalized).catch(() => false);
  })();

  const [, tursoOk] = await Promise.all([rtdbTask, tursoTask]);

  if (!rtdbOk && !tursoOk) {
    throw lastError || new Error('Failed to save Ads configuration to Firebase and Turso.');
  }

  broadcastAdsState(normalized);
  return { rtdbOk, tursoOk, rtdbReason, saved: normalized };
}


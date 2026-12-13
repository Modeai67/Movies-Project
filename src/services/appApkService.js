import { useEffect, useState } from 'react';
import { onValue, ref, remove, set } from 'firebase/database';
import { rtdb } from '../firebase';
import { sanitizeHttpUrl, sanitizeText } from '../utils/security';
import { isRtdbHealthyNow, markRtdbDegraded } from './movieDataSource';
import {
  deleteAppApkFromTurso,
  fetchAppApkFromTurso,
  probeTursoAvailability,
  saveAppApkToTurso,
} from './tursoBackup';

const APK_CACHE_KEY = 'filmyhub_app_apk_v1';

let sharedApkState = readCachedApk();
let activeListenerCount = 0;
let unsubSharedRtdb = null;
const subscribers = new Set();

export function sanitizeApkUrl(rawUrl) {
  const val = String(rawUrl || '').trim();
  if (!val) return '';
  if (val.startsWith('/') && !val.startsWith('//')) {
    if (val.includes('..') || /[\s<>"'`\\]/.test(val)) return '';
    return val.slice(0, 1024);
  }
  return sanitizeHttpUrl(val, 1500);
}

export function normalizeAppApkConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const apkUrl = sanitizeApkUrl(raw.apkUrl);
  const backupUrl = sanitizeApkUrl(raw.backupUrl);
  const versionName = sanitizeText(raw.versionName || '', 40);
  if (!apkUrl || !versionName) return null;

  const history = Array.isArray(raw.history)
    ? raw.history
        .map((item) => {
          const itemUrl = sanitizeApkUrl(item?.apkUrl);
          const itemVer = sanitizeText(item?.versionName || '', 40);
          if (!itemUrl || !itemVer) return null;
          return {
            versionName: itemVer,
            versionCode: Math.max(1, Number(item?.versionCode) || 1),
            apkUrl: itemUrl,
            backupUrl: sanitizeApkUrl(item?.backupUrl),
            fileSize: sanitizeText(item?.fileSize || '', 40),
            minAndroid: sanitizeText(item?.minAndroid || '', 40),
            whatsNew: sanitizeText(item?.whatsNew || '', 1000),
            updatedAt: Number(item?.updatedAt || 0),
          };
        })
        .filter(Boolean)
        .slice(0, 5)
    : [];

  return {
    enabled: raw.enabled !== false,
    appName: sanitizeText(raw.appName || 'FilmyHub App', 80) || 'FilmyHub App',
    versionName,
    versionCode: Math.max(1, Number(raw.versionCode) || 1),
    apkUrl,
    backupUrl,
    fileSize: sanitizeText(raw.fileSize || '', 40),
    minAndroid: sanitizeText(raw.minAndroid || 'Android 7.0+', 40) || 'Android 7.0+',
    whatsNew: sanitizeText(raw.whatsNew || '', 1500),
    updatedAt: Number(raw.updatedAt || Date.now()),
    updatedBy: sanitizeText(raw.updatedBy || '', 128),
    history,
  };
}

function readCachedApk() {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(APK_CACHE_KEY);
    if (!raw) return null;
    return normalizeAppApkConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

function persistCachedApk(val) {
  if (typeof localStorage === 'undefined') return;
  try {
    if (val) {
      localStorage.setItem(APK_CACHE_KEY, JSON.stringify(val));
    } else {
      localStorage.removeItem(APK_CACHE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

function broadcastApkState(nextVal) {
  sharedApkState = nextVal;
  persistCachedApk(nextVal);
  for (const cb of subscribers) {
    cb(nextVal);
  }
}

function startSharedSync() {
  let resolvedFromRemote = false;

  fetchAppApkFromTurso()
    .then((tursoApk) => {
      const normalized = normalizeAppApkConfig(tursoApk);
      if (normalized && !resolvedFromRemote) {
        broadcastApkState(normalized);
      }
    })
    .catch(() => {});

  if (isRtdbHealthyNow()) {
    unsubSharedRtdb = onValue(
      ref(rtdb, 'settings/app_apk'),
      (snap) => {
        resolvedFromRemote = true;
        const val = snap.val();
        if (val) {
          broadcastApkState(normalizeAppApkConfig(val));
        } else {
          // If Firebase is empty, confirm whether Turso has failover config
          fetchAppApkFromTurso()
            .then((tursoApk) => {
              broadcastApkState(normalizeAppApkConfig(tursoApk));
            })
            .catch(() => {
              broadcastApkState(null);
            });
        }
      },
      () => {
        markRtdbDegraded();
        fetchAppApkFromTurso()
          .then((tursoApk) => {
            const normalized = normalizeAppApkConfig(tursoApk);
            if (normalized) broadcastApkState(normalized);
          })
          .catch(() => {});
      }
    );
  }
}

export function subscribeLatestAppApk(onData) {
  subscribers.add(onData);
  onData(sharedApkState);
  activeListenerCount++;
  if (activeListenerCount === 1) {
    startSharedSync();
  }

  return () => {
    subscribers.delete(onData);
    activeListenerCount = Math.max(0, activeListenerCount - 1);
    if (activeListenerCount === 0 && unsubSharedRtdb) {
      unsubSharedRtdb();
      unsubSharedRtdb = null;
    }
  };
}

/**
 * Subscribe to the latest published Android APK configuration.
 * Races Firebase RTDB realtime listener + Turso edge backup cleanly.
 */
export function useLatestAppApk() {
  const [apkConfig, setApkConfig] = useState(() => sharedApkState);

  useEffect(() => {
    return subscribeLatestAppApk((val) => {
      setApkConfig(val);
    });
  }, []);

  return apkConfig;
}

export async function saveAppApkWithFailover(rawPayload) {
  const normalized = normalizeAppApkConfig(rawPayload);
  if (!normalized) {
    throw new Error('Enter a valid APK download URL (https://...) and version name (e.g. 1.0.0).');
  }

  let rtdbOk = false;
  let lastError = null;
  if (isRtdbHealthyNow()) {
    try {
      await set(ref(rtdb, 'settings/app_apk'), normalized);
      rtdbOk = true;
    } catch (err) {
      markRtdbDegraded();
      lastError = err;
    }
  }

  const tursoReady = await probeTursoAvailability().catch(() => false);
  const tursoOk = tursoReady
    ? await saveAppApkToTurso(normalized).catch(() => false)
    : false;

  if (!rtdbOk && !tursoOk) {
    throw lastError || new Error('Failed to save APK release to Firebase and Turso.');
  }

  broadcastApkState(normalized);
  return { rtdbOk, tursoOk, saved: normalized };
}

export async function deleteAppApkWithFailover() {
  let rtdbOk = false;
  let lastError = null;
  if (isRtdbHealthyNow()) {
    try {
      await remove(ref(rtdb, 'settings/app_apk'));
      rtdbOk = true;
    } catch (err) {
      markRtdbDegraded();
      lastError = err;
    }
  }

  const tursoReady = await probeTursoAvailability().catch(() => false);
  const tursoOk = tursoReady
    ? await deleteAppApkFromTurso().catch(() => false)
    : false;

  if (!rtdbOk && !tursoOk) {
    throw lastError || new Error('Failed to remove APK configuration.');
  }

  broadcastApkState(null);
  return { rtdbOk, tursoOk };
}

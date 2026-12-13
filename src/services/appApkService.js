import { useEffect, useState } from 'react';
import { onValue, ref, remove, set } from 'firebase/database';
import { getDownloadURL, ref as storageRef, uploadBytesResumable } from 'firebase/storage';
import { rtdb, storage } from '../firebase';
import { sanitizeHttpUrl, sanitizeText } from '../utils/security';
import { isRtdbHealthyNow, markRtdbDegraded } from './movieDataSource';
import {
  deleteAppApkFromTurso,
  downloadChunkedApkFromTurso,
  fetchAppApkFromTurso,
  probeTursoAvailability,
  saveAppApkToTurso,
  uploadApkToTurso,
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

export function formatApkFileSize(bytes = 0) {
  const n = Number(bytes || 0);
  if (!(n > 0)) return '';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function extractApkMetaFromFilename(fileName = '') {
  const clean = String(fileName || '').trim();
  const verMatch = clean.match(/(?:^|[^0-9])v?(\d+\.\d+(?:\.\d+)?)(?:[^0-9]|$)/i);
  const appBase = clean
    .replace(/\.apk$/i, '')
    .replace(/[-_ ]?v?\d+\.\d+(?:\.\d+)?/gi, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return {
    versionHint: verMatch ? verMatch[1] : '',
    appNameHint: sanitizeText(appBase, 60),
  };
}

export async function validateApkFile(file) {
  if (!file) throw new Error('Select an .apk file first.');
  if (!/\.apk$/i.test(file.name || '')) {
    throw new Error('Only Android .apk files are supported.');
  }
  if (file.size <= 0) {
    throw new Error('Selected APK file is empty.');
  }
  if (file.size > 250 * 1024 * 1024) {
    throw new Error('APK file exceeds maximum allowed size (250 MB).');
  }
  // Real Android APKs are ZIP archives starting with "PK" (0x50 0x4B)
  const headerBuf = await file.slice(0, 4).arrayBuffer();
  const bytes = new Uint8Array(headerBuf);
  if (bytes.length < 2 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('Invalid APK file signature. Please select a valid compiled Android .apk build.');
  }
  return true;
}

function uploadApkToFirebaseStorage(file, versionName = '', onProgress) {
  if (!storage) {
    return Promise.reject(new Error('Firebase Storage is not configured.'));
  }
  const safeName =
    String(file.name || 'FilmyHub.apk')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 100) || 'FilmyHub.apk';
  const verPrefix = String(versionName || 'latest')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 24);
  const path = `apks/v${verPrefix}_${Date.now()}_${safeName}`;
  const fileRef = storageRef(storage, path);

  return new Promise((resolve, reject) => {
    const task = uploadBytesResumable(fileRef, file, {
      contentType: 'application/vnd.android.package-archive',
    });

    let settled = false;
    let movedBytes = false;
    // Fail fast if Storage isn't enabled / rules block and Firebase SDK sits retrying silently
    const stallTimer = setTimeout(() => {
      if (!settled && !movedBytes) {
        settled = true;
        try {
          task.cancel();
        } catch {
          // ignore
        }
        reject(new Error('Firebase Storage upload timed out or is not enabled in Firebase Console.'));
      }
    }, 10000);

    task.on(
      'state_changed',
      (snap) => {
        if (snap.bytesTransferred > 0) movedBytes = true;
        if (snap.totalBytes > 0) {
          const pct = Math.min(99, Math.round((snap.bytesTransferred / snap.totalBytes) * 100));
          onProgress?.(pct, `Uploading to Firebase Storage (${pct}%)...`);
        }
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        reject(err || new Error('Firebase Storage upload failed.'));
      },
      async () => {
        if (settled) return;
        settled = true;
        clearTimeout(stallTimer);
        try {
          const url = await getDownloadURL(task.snapshot.ref);
          onProgress?.(100, 'Upload complete!');
          resolve({
            url,
            storageProvider: 'firebase_storage',
            fileName: safeName,
            tursoApkId: '',
            tursoChunkCount: 0,
            chunkedTurso: false,
          });
        } catch (err) {
          reject(err);
        }
      }
    );
  });
}

/**
 * Smart APK uploader:
 * - `'auto'` (default): tries Firebase Storage direct upload first (supports up to 250 MB);
 *   if Firebase Storage isn't enabled/authorized and APK <= 50 MB, falls back cleanly to Turso Cloud Upload.
 * - `'firebase'`: forces Firebase Storage only.
 * - `'turso'`: uploads directly into Turso chunked storage (free, <= 50 MB).
 */
export async function uploadApkFileSmart(
  file,
  { versionName = '', mode = 'auto', onProgress } = {}
) {
  await validateApkFile(file);

  if (mode === 'turso') {
    return uploadApkToTurso(file, versionName, onProgress);
  }

  if (storage) {
    try {
      onProgress?.(1, 'Connecting to Firebase Storage...');
      return await uploadApkToFirebaseStorage(file, versionName, onProgress);
    } catch (fbErr) {
      if (mode === 'firebase') {
        throw fbErr;
      }
      const tursoOk = await probeTursoAvailability().catch(() => false);
      if (tursoOk && file.size <= 50 * 1024 * 1024) {
        onProgress?.(2, 'Firebase Storage unavailable — switching to Turso Free Upload...');
        return uploadApkToTurso(file, versionName, onProgress);
      }
      throw new Error(
        `Firebase Storage failed (${fbErr?.code || fbErr?.message || 'not enabled'}). Enable Storage in Firebase Console (+ deploy storage.rules) or configure Turso on Netlify for <= 50 MB uploads.`
      );
    }
  }

  return uploadApkToTurso(file, versionName, onProgress);
}

function normalizeHistoryItem(item) {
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
    storageProvider: sanitizeText(item?.storageProvider || '', 30),
    fileName: sanitizeText(item?.fileName || '', 120),
    tursoApkId: sanitizeText(item?.tursoApkId || '', 64),
    tursoChunkCount: Math.max(0, Number(item?.tursoChunkCount) || 0),
    chunkedTurso: Boolean(item?.chunkedTurso),
  };
}

export function normalizeAppApkConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const apkUrl = sanitizeApkUrl(raw.apkUrl);
  const backupUrl = sanitizeApkUrl(raw.backupUrl);
  const versionName = sanitizeText(raw.versionName || '', 40);
  if (!apkUrl || !versionName) return null;

  const history = Array.isArray(raw.history)
    ? raw.history.map(normalizeHistoryItem).filter(Boolean).slice(0, 5)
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
    storageProvider: sanitizeText(raw.storageProvider || '', 30),
    fileName: sanitizeText(raw.fileName || '', 120),
    tursoApkId: sanitizeText(raw.tursoApkId || '', 64),
    tursoChunkCount: Math.max(0, Number(raw.tursoChunkCount) || 0),
    chunkedTurso: Boolean(raw.chunkedTurso),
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

export function useLatestAppApk() {
  const [apkConfig, setApkConfig] = useState(() => sharedApkState);

  useEffect(() => {
    return subscribeLatestAppApk((val) => {
      setApkConfig(val);
    });
  }, []);

  return apkConfig;
}

export async function downloadApkItem(apk, { onProgress } = {}) {
  if (!apk?.apkUrl) throw new Error('APK download link unavailable.');
  if (apk.chunkedTurso && apk.tursoApkId) {
    await downloadChunkedApkFromTurso(
      {
        apkId: apk.tursoApkId,
        chunkCount: apk.tursoChunkCount,
        fileName: apk.fileName || `${apk.appName || 'FilmyHub'}-v${apk.versionName || 'latest'}.apk`,
      },
      onProgress
    );
    return;
  }
  const link = document.createElement('a');
  link.href = apk.apkUrl;
  link.download = apk.fileName || '';
  if (!apk.apkUrl.startsWith('/')) {
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  }
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function saveAppApkWithFailover(rawPayload) {
  const normalized = normalizeAppApkConfig(rawPayload);
  if (!normalized) {
    throw new Error('Enter a valid APK download URL (or upload an .apk file) and version name (e.g. 1.0.0).');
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

import { useState } from 'react';
import { Download } from 'lucide-react';
import { trackApkDownload } from '../services/analyticsTracker';
import { downloadApkItem } from '../services/appApkService';

export default function ApkDownloadButton({
  apk,
  label,
  className = '',
  iconSize = 16,
  trackAnalytics = true,
}) {
  const [downloading, setDownloading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');

  if (!apk?.apkUrl) return null;

  const isChunked = Boolean(apk.chunkedTurso && apk.tursoApkId);
  const buttonText = label || `Download Latest APK (v${apk.versionName || '1.0'})`;

  if (!isChunked) {
    const isInternal = apk.apkUrl.startsWith('/');
    return (
      <a
        href={apk.apkUrl}
        download={apk.fileName || true}
        target={isInternal ? undefined : '_blank'}
        rel={isInternal ? undefined : 'noopener noreferrer'}
        onClick={() => {
          if (trackAnalytics) trackApkDownload(apk.versionName);
        }}
        className={className}
      >
        <Download size={iconSize} />
        <span>{buttonText}</span>
      </a>
    );
  }

  const handleChunkedClick = async () => {
    if (downloading) return;
    setDownloading(true);
    setProgress(1);
    setErrorMsg('');
    try {
      await downloadApkItem(apk, { onProgress: (pct) => setProgress(pct) });
      if (trackAnalytics) trackApkDownload(apk.versionName);
    } catch (err) {
      setErrorMsg(err?.message || 'APK download failed.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="inline-flex flex-col gap-1">
      <button
        type="button"
        disabled={downloading}
        onClick={handleChunkedClick}
        className={`${className} cursor-pointer disabled:opacity-70`}
      >
        <Download size={iconSize} />
        <span>
          {downloading ? `Downloading APK (${progress}%)...` : buttonText}
        </span>
      </button>
      {errorMsg && <span className="text-[11px] text-red-400">{errorMsg}</span>}
    </div>
  );
}

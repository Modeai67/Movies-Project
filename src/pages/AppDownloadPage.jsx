import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  Clapperboard,
  Download,
  History,
  ShieldCheck,
  Smartphone,
  Sparkles,
} from 'lucide-react';
import { trackApkDownload } from '../services/analyticsTracker';
import { useLatestAppApk } from '../services/appApkService';

export default function AppDownloadPage() {
  const apk = useLatestAppApk();
  const isAvailable = Boolean(apk && apk.enabled !== false && apk.apkUrl);

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 space-y-6">
      <Link
        to="/"
        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-full bg-white/10 hover:bg-white/20 text-xs sm:text-sm text-white transition"
      >
        <ArrowLeft size={15} /> Back to Movies
      </Link>

      {!isAvailable ? (
        <div className="rounded-2xl bg-[#131722] border border-dashed border-white/15 p-10 sm:p-14 text-center space-y-4">
          <div className="w-16 h-16 rounded-2xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400 grid place-items-center mx-auto">
            <Smartphone size={30} />
          </div>
          <h1 className="font-['Outfit',sans-serif] text-2xl sm:text-3xl font-extrabold text-white">
            Android App Coming Soon
          </h1>
          <p className="text-sm text-slate-400 max-w-md mx-auto">
            The latest Android APK has not been published yet. Please check back soon or browse movies directly in your browser.
          </p>
          <Link
            to="/"
            className="inline-block px-5 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold"
          >
            Browse Movies
          </Link>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Hero Card for Latest APK */}
          <div className="rounded-3xl bg-gradient-to-br from-[#161c2c] via-[#131722] to-[#0e141f] border border-white/10 p-6 sm:p-8 shadow-2xl space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center gap-5">
              <div className="w-20 h-20 rounded-2xl bg-gradient-to-br from-red-600 to-amber-500 grid place-items-center text-white shadow-xl shadow-red-600/30 shrink-0">
                <Clapperboard size={38} />
              </div>

              <div className="space-y-2 flex-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-xs font-bold">
                    <Sparkles size={12} /> Latest Release • v{apk.versionName}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-full bg-white/10 text-slate-300 text-xs">
                    Build #{apk.versionCode}
                  </span>
                </div>

                <h1 className="font-['Outfit',sans-serif] text-2xl sm:text-4xl font-extrabold text-white">
                  {apk.appName}
                </h1>

                <div className="flex flex-wrap items-center gap-3 text-xs sm:text-sm text-slate-300">
                  {apk.fileSize && (
                    <span className="px-2.5 py-0.5 rounded-lg bg-black/40 border border-white/10">
                      Size: <strong className="text-white">{apk.fileSize}</strong>
                    </span>
                  )}
                  <span className="px-2.5 py-0.5 rounded-lg bg-black/40 border border-white/10">
                    Requires: <strong className="text-white">{apk.minAndroid}</strong>
                  </span>
                  {apk.updatedAt > 0 && (
                    <span className="text-xs text-slate-400">
                      Updated {new Date(apk.updatedAt).toLocaleDateString()}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Download Buttons */}
            <div className="flex flex-wrap items-center gap-3">
              <a
                href={apk.apkUrl}
                download
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => trackApkDownload(apk.versionName)}
                className="inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-sm sm:text-base shadow-lg shadow-emerald-600/30 transition"
              >
                <Download size={18} />
                Download Latest APK (v{apk.versionName})
              </a>

              {apk.backupUrl && (
                <a
                  href={apk.backupUrl}
                  download
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => trackApkDownload(apk.versionName)}
                  className="inline-flex items-center justify-center gap-2 px-5 py-3.5 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold text-sm transition"
                >
                  <Download size={16} />
                  Mirror Download Link
                </a>
              )}
            </div>

            {/* Verified Safety Note */}
            <div className="flex flex-wrap items-center gap-4 text-xs text-slate-400 pt-1">
              <span className="inline-flex items-center gap-1.5 text-emerald-300">
                <ShieldCheck size={15} /> Official Latest Build
              </span>
              <span className="inline-flex items-center gap-1.5">
                <CheckCircle2 size={15} className="text-cyan-400" /> Fast Direct Download
              </span>
            </div>
          </div>

          <div className="grid md:grid-cols-2 gap-6">
            {/* Release Notes */}
            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-3">
              <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white flex items-center gap-2">
                <Sparkles size={17} className="text-amber-400" />
                What&apos;s New in v{apk.versionName}
              </h2>
              <p className="text-sm text-slate-300 whitespace-pre-line leading-relaxed">
                {apk.whatsNew ||
                  '• Latest performance upgrades\n• Smooth movie streaming & instant direct downloads\n• Real-time catalog updates'}
              </p>
            </div>

            {/* Install Guide */}
            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-3">
              <h2 className="font-['Outfit',sans-serif] text-lg font-bold text-white flex items-center gap-2">
                <Smartphone size={17} className="text-emerald-400" />
                How to Install APK
              </h2>
              <ol className="text-xs sm:text-sm text-slate-300 space-y-2 list-decimal list-inside">
                <li>Tap <strong>Download Latest APK</strong> above to save the <code>.apk</code> file.</li>
                <li>Open your Downloads folder and tap the downloaded file.</li>
                <li>If prompted, enable <strong>Allow from this source</strong> in Android Settings.</li>
                <li>Tap <strong>Install</strong> and launch <strong>{apk.appName}</strong>!</li>
              </ol>
            </div>
          </div>

          {/* Previous Releases */}
          {Array.isArray(apk.history) && apk.history.length > 0 && (
            <div className="rounded-2xl bg-[#131722] border border-white/10 p-5 sm:p-6 space-y-3">
              <h2 className="font-['Outfit',sans-serif] text-base font-bold text-white flex items-center gap-2">
                <History size={16} className="text-slate-300" />
                Previous Versions
              </h2>
              <div className="space-y-2">
                {apk.history.map((oldVer, idx) => (
                  <div
                    key={`${oldVer.versionName}-${idx}`}
                    className="rounded-xl bg-[#0b0d13] border border-white/10 p-3 flex flex-wrap items-center justify-between gap-2 text-xs"
                  >
                    <div>
                      <span className="font-bold text-white">v{oldVer.versionName}</span>
                      {oldVer.fileSize ? <span className="text-slate-400"> • {oldVer.fileSize}</span> : null}
                      {oldVer.updatedAt > 0 && (
                        <span className="text-slate-500">
                          {' '}
                          • {new Date(oldVer.updatedAt).toLocaleDateString()}
                        </span>
                      )}
                    </div>
                    <a
                      href={oldVer.apkUrl}
                      download
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => trackApkDownload(oldVer.versionName)}
                      className="inline-flex items-center gap-1 px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-slate-200 font-semibold"
                    >
                      <Download size={12} /> Download v{oldVer.versionName}
                    </a>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

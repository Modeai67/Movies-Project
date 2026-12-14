import { useEffect, useState } from 'react';
import { Clock, Download, ExternalLink, ShieldCheck, Sparkles, X, Zap } from 'lucide-react';
import { sanitizeHttpUrl } from '../utils/security';

export default function DownloadAdInterstitialModal({
  movieTitle,
  pendingDownload,
  adSlot,
  countdownSeconds = 4,
  onDownloadStart,
  onClose,
}) {
  const [secondsLeft, setSecondsLeft] = useState(() =>
    Math.max(0, Number(countdownSeconds) || 0)
  );

  useEffect(() => {
    if (secondsLeft <= 0) return undefined;
    const timer = setTimeout(() => {
      setSecondsLeft((s) => Math.max(0, s - 1));
    }, 1000);
    return () => clearTimeout(timer);
  }, [secondsLeft]);

  if (!pendingDownload?.url) return null;

  const primaryAdUrl = sanitizeHttpUrl(
    adSlot?.directLinkUrl || adSlot?.backupDirectLinkUrl || ''
  );
  const secondaryAdUrl = sanitizeHttpUrl(
    adSlot?.directLinkUrl && adSlot?.backupDirectLinkUrl ? adSlot.backupDirectLinkUrl : ''
  );
  const bannerUrl = sanitizeHttpUrl(adSlot?.bannerUrl || '');
  const networkLabel =
    adSlot?.network === 'adsterra'
      ? 'Adsterra'
      : adSlot?.network === 'monetag'
        ? 'Monetag'
        : 'Sponsored';

  const isUnlocked = secondsLeft <= 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Preparing download server"
    >
      <div className="relative w-full max-w-lg rounded-3xl bg-[#131722] border border-white/15 p-5 sm:p-6 shadow-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-300 text-[11px] font-bold uppercase tracking-wide">
              <Sparkles size={11} /> Sponsored Download Gateway
            </div>
            <h3 className="font-['Outfit',sans-serif] text-lg sm:text-xl font-extrabold text-white mt-2 truncate">
              {movieTitle || 'Your Download'}
            </h3>
            <p className="text-xs text-slate-400">
              {pendingDownload.quality ? `${pendingDownload.quality} • ` : ''}
              {pendingDownload.label || 'Download Mirror'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close download gateway"
            className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-slate-300 hover:text-white cursor-pointer shrink-0"
          >
            <X size={16} />
          </button>
        </div>

        {/* Interstitial Ad / Partner Banner Slot */}
        <div className="rounded-2xl bg-[#0b0d13] border border-white/10 p-4 space-y-3">
          <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500 font-semibold">
            <span>Advertisement • {networkLabel}</span>
            <span className="inline-flex items-center gap-1 text-emerald-400">
              <ShieldCheck size={12} /> Verified Link
            </span>
          </div>

          {bannerUrl && (
            <div className="rounded-xl overflow-hidden border border-white/10 bg-black/50">
              <iframe
                src={bannerUrl}
                title="Sponsored Banner"
                sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
                className="w-full h-24 sm:h-28 border-0"
                loading="lazy"
              />
            </div>
          )}

          {primaryAdUrl && (
            <div className="flex flex-col sm:flex-row gap-2">
              <a
                href={primaryAdUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white text-xs sm:text-sm font-bold shadow transition"
              >
                <ExternalLink size={15} />
                Open Sponsor Offer ({networkLabel})
              </a>
              {secondaryAdUrl && (
                <a
                  href={secondaryAdUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-slate-200 text-xs font-semibold transition"
                >
                  <ExternalLink size={13} /> Alt Offer
                </a>
              )}
            </div>
          )}
        </div>

        {/* Countdown + Final Movie Download Unlock Button */}
        <div className="space-y-2.5 pt-1">
          {!isUnlocked ? (
            <button
              type="button"
              disabled
              className="w-full py-3.5 rounded-xl bg-slate-800 border border-white/10 text-slate-300 font-bold text-sm inline-flex items-center justify-center gap-2 cursor-not-allowed"
            >
              <Clock size={16} className="text-amber-400 animate-pulse" />
              Preparing Your Download Link ({secondsLeft}s)...
            </button>
          ) : (
            <a
              href={pendingDownload.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => onDownloadStart?.()}
              className={`w-full py-3.5 rounded-xl font-extrabold text-sm inline-flex items-center justify-center gap-2 shadow-lg transition ${
                pendingDownload.isInstant
                  ? 'bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-amber-500/25'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-600/30'
              }`}
            >
              {pendingDownload.isInstant ? <Zap size={16} fill="currentColor" /> : <Download size={16} />}
              Start Download Now ({pendingDownload.label})
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

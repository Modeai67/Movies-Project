import { Link, NavLink } from 'react-router-dom';
import { Bookmark, Clapperboard, Home, Search, Smartphone } from 'lucide-react';
import { useLatestAppApk } from '../services/appApkService';

export default function Navbar() {
  const latestApk = useLatestAppApk();
  const hasLiveApk = Boolean(latestApk && latestApk.enabled !== false && latestApk.apkUrl);

  const desktopLinkClass = ({ isActive }) =>
    `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium transition ${
      isActive
        ? 'bg-red-600 text-white'
        : 'text-slate-300 hover:text-white hover:bg-white/10'
    }`;

  const mobileTabClass = ({ isActive }) =>
    `flex flex-col items-center justify-center gap-0.5 py-2 flex-1 text-[11px] font-medium transition ${
      isActive ? 'text-red-500' : 'text-slate-400 hover:text-white'
    }`;

  return (
    <>
      <header className="sticky top-0 z-40 bg-[#0b0d13]/95 backdrop-blur-md border-b border-white/10">
        <div className="max-w-7xl mx-auto px-3 sm:px-6 h-14 sm:h-16 flex items-center justify-between gap-3">
          <Link to="/" className="flex items-center gap-2 shrink-0">
            <span className="w-8 h-8 sm:w-9 sm:h-9 rounded-lg bg-gradient-to-br from-red-600 to-amber-500 grid place-items-center text-white shadow-lg shadow-red-600/30">
              <Clapperboard size={18} />
            </span>
            <span className="font-['Outfit',sans-serif] text-lg sm:text-xl font-extrabold tracking-tight text-white">
              Filmy<span className="text-red-500">Hub</span>
            </span>
          </Link>

          <Link
            to="/search"
            className="sm:hidden inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white/10 text-slate-300 text-xs"
          >
            <Search size={14} /> Search movies...
          </Link>

          <nav className="hidden sm:flex items-center gap-2">
            <NavLink to="/" end className={desktopLinkClass}>
              Home
            </NavLink>
            <NavLink to="/search" className={desktopLinkClass}>
              <Search size={15} />
              <span>Search</span>
            </NavLink>
            <NavLink to="/watchlist" className={desktopLinkClass}>
              <Bookmark size={15} />
              <span>Watchlist</span>
            </NavLink>
            {hasLiveApk && (
              <NavLink
                to="/app"
                className={({ isActive }) =>
                  `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-semibold border transition ${
                    isActive
                      ? 'bg-emerald-600 border-emerald-500 text-white'
                      : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/25 hover:text-white'
                  }`
                }
              >
                <Smartphone size={15} />
                <span>App v{latestApk.versionName}</span>
              </NavLink>
            )}
          </nav>
        </div>
      </header>

      {/* Mobile Bottom Navigation Bar */}
      <nav
        aria-label="Mobile navigation"
        className="sm:hidden fixed bottom-0 inset-x-0 z-50 bg-[#0b0d13]/95 backdrop-blur-lg border-t border-white/10 flex items-center justify-around px-2 pb-[env(safe-area-inset-bottom)]"
      >
        <NavLink to="/" end className={mobileTabClass}>
          <Home size={19} />
          <span>Home</span>
        </NavLink>
        <NavLink to="/search" className={mobileTabClass}>
          <Search size={19} />
          <span>Search</span>
        </NavLink>
        <NavLink to="/watchlist" className={mobileTabClass}>
          <Bookmark size={19} />
          <span>Watchlist</span>
        </NavLink>
        {hasLiveApk && (
          <NavLink to="/app" className={mobileTabClass}>
            <Smartphone size={19} />
            <span>APK</span>
          </NavLink>
        )}
      </nav>
    </>
  );
}

import { Component, Suspense, lazy, useEffect } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import AdScriptInjector from './components/AdScriptInjector';
import Navbar from './components/Navbar';
import { AuthProvider, useAuth } from './context/AuthContext';
import HomePage from './pages/HomePage';
import { trackPageView } from './services/analyticsTracker';
import { useLatestAppApk } from './services/appApkService';

const AdminPage = lazy(() => import('./pages/AdminPage'));
const AppDownloadPage = lazy(() => import('./pages/AppDownloadPage'));
const LoginPage = lazy(() => import('./pages/LoginPage'));
const MovieDetailPage = lazy(() => import('./pages/MovieDetailPage'));
const SearchPage = lazy(() => import('./pages/SearchPage'));
const WatchlistPage = lazy(() => import('./pages/WatchlistPage'));

function RouteLoader() {
  return (
    <div className="min-h-[60vh] flex items-center justify-center">
      <div className="h-9 w-9 rounded-full border-4 border-red-600 border-t-transparent animate-spin" />
    </div>
  );
}

class AppErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#0b0d13] text-slate-100 px-4">
          <div className="max-w-md w-full rounded-2xl bg-[#131722] border border-red-500/40 p-6 text-center space-y-4">
            <h1 className="font-['Outfit',sans-serif] text-xl font-bold text-white">
              Something went wrong
            </h1>
            <p className="text-xs text-slate-400 break-words">
              {this.state.error?.message || 'Unexpected runtime error.'}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-semibold cursor-pointer"
            >
              Reload Page
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function AnalyticsRouteTracker() {
  const location = useLocation();
  useEffect(() => {
    if (!location.pathname.startsWith('/admin') && !location.pathname.startsWith('/login')) {
      trackPageView(location.pathname);
    }
  }, [location.pathname]);
  return null;
}

function Footer() {
  const { isActiveAdmin } = useAuth();
  const latestApk = useLatestAppApk();
  const hasLiveApk = Boolean(latestApk && latestApk.enabled !== false && latestApk.apkUrl);
  return (
    <footer className="border-t border-white/10 py-6 pb-20 sm:pb-6 text-center text-xs text-slate-500 flex items-center justify-center gap-3 flex-wrap px-4">
      <span>FilmyHub • Movie metadata powered by TMDB &amp; Wikipedia • Realtime sync powered by Firebase</span>
      {hasLiveApk && (
        <Link to="/app" className="text-emerald-400 hover:text-emerald-300 underline font-semibold">
          Download Android App (v{latestApk.versionName})
        </Link>
      )}
      {isActiveAdmin && (
        <Link to="/admin" className="text-slate-400 hover:text-white underline">
          Admin Portal
        </Link>
      )}
    </footer>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <BrowserRouter>
        <AuthProvider>
          <AnalyticsRouteTracker />
          <AdScriptInjector />
          <div className="min-h-screen flex flex-col bg-[#0b0d13] text-slate-100">
            <Navbar />
            <main className="flex-1">
              <Suspense fallback={<RouteLoader />}>
                <Routes>
                  <Route path="/" element={<HomePage />} />
                  <Route path="/movie/:id" element={<MovieDetailPage />} />
                  <Route path="/search" element={<SearchPage />} />
                  <Route path="/watchlist" element={<WatchlistPage />} />
                  <Route path="/app" element={<AppDownloadPage />} />
                  <Route path="/admin" element={<AdminPage />} />
                  <Route path="/login" element={<LoginPage />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </Suspense>
            </main>
            <Footer />
          </div>
        </AuthProvider>
      </BrowserRouter>
    </AppErrorBoundary>
  );
}

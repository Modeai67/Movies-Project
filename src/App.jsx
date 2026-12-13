import { useEffect } from 'react';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import Navbar from './components/Navbar';
import { AuthProvider, useAuth } from './context/AuthContext';
import AdminPage from './pages/AdminPage';
import HomePage from './pages/HomePage';
import LoginPage from './pages/LoginPage';
import MovieDetailPage from './pages/MovieDetailPage';
import SearchPage from './pages/SearchPage';
import WatchlistPage from './pages/WatchlistPage';
import { trackPageView } from './services/analyticsTracker';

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
  return (
    <footer className="border-t border-white/10 py-6 pb-20 sm:pb-6 text-center text-xs text-slate-500 flex items-center justify-center gap-3 flex-wrap px-4">
      <span>FilmyHub • Movie metadata powered by TMDB &amp; Wikipedia • Realtime sync powered by Firebase</span>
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
    <BrowserRouter>
      <AuthProvider>
        <AnalyticsRouteTracker />
        <div className="min-h-screen flex flex-col bg-[#0b0d13] text-slate-100">
          <Navbar />
          <main className="flex-1">
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/movie/:id" element={<MovieDetailPage />} />
              <Route path="/search" element={<SearchPage />} />
              <Route path="/watchlist" element={<WatchlistPage />} />
              <Route path="/admin" element={<AdminPage />} />
              <Route path="/login" element={<LoginPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </main>
          <Footer />
        </div>
      </AuthProvider>
    </BrowserRouter>
  );
}

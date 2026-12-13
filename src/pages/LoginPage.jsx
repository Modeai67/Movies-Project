import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Clapperboard } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  isValidEmail,
  sanitizeText,
  validatePasswordStrength,
} from '../utils/security';

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 30 * 1000;

export default function LoginPage() {
  const { signInWithGoogle, signInWithEmail, signUpWithEmail, isFirebaseConfigured } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const redirectTo = location.state?.from?.pathname || '/';

  const [isSignUp, setIsSignUp] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [failedCount, setFailedCount] = useState(0);
  const [lockoutUntil, setLockoutUntil] = useState(0);

  const formatAuthError = (err) => {
    if (err?.code === 'auth/configuration-not-found') {
      return 'Firebase Authentication is not enabled yet. Open Firebase Console -> Authentication and enable Email/Password and Google.';
    }
    if (err?.code === 'auth/too-many-requests') {
      return 'Too many failed attempts. Please wait a few minutes before trying again.';
    }
    if (
      err?.code === 'auth/invalid-credential' ||
      err?.code === 'auth/wrong-password' ||
      err?.code === 'auth/user-not-found'
    ) {
      return 'Invalid email or password.';
    }
    if (err?.code === 'auth/email-already-in-use') {
      return 'An account with this email already exists.';
    }
    return err?.message || 'Authentication failed.';
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    const now = Date.now();
    if (now < lockoutUntil) {
      const secs = Math.ceil((lockoutUntil - now) / 1000);
      setError(`Too many attempts. Please wait ${secs}s before trying again.`);
      return;
    }

    const cleanEmail = sanitizeText(email, 160).toLowerCase();
    if (!isValidEmail(cleanEmail)) {
      setError('Please enter a valid email address.');
      return;
    }

    if (isSignUp) {
      const cleanName = sanitizeText(name, 80);
      if (cleanName.length < 2) {
        setError('Display Name must be at least 2 characters.');
        return;
      }
      const pwCheck = validatePasswordStrength(password);
      if (!pwCheck.valid) {
        setError(pwCheck.message);
        return;
      }
    }

    setError('');
    setSubmitting(true);
    try {
      if (isSignUp) {
        await signUpWithEmail(cleanEmail, password, sanitizeText(name, 80));
      } else {
        await signInWithEmail(cleanEmail, password);
      }
      setFailedCount(0);
      setPassword('');
      navigate(redirectTo, { replace: true });
    } catch (err) {
      const nextFails = failedCount + 1;
      setFailedCount(nextFails);
      if (nextFails >= MAX_FAILED_ATTEMPTS) {
        setLockoutUntil(Date.now() + LOCKOUT_DURATION_MS);
        setFailedCount(0);
      }
      setError(formatAuthError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleGoogle = async () => {
    setError('');
    setSubmitting(true);
    try {
      await signInWithGoogle();
      setFailedCount(0);
      navigate(redirectTo, { replace: true });
    } catch (err) {
      setError(formatAuthError(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-[80vh] flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-md rounded-2xl bg-[#131722] border border-white/10 p-6 sm:p-8 space-y-6 shadow-2xl">
        <div className="text-center space-y-2">
          <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-red-600 to-amber-500 grid place-items-center text-white mx-auto">
            <Clapperboard size={24} />
          </div>
          <h1 className="font-['Outfit',sans-serif] text-2xl font-extrabold text-white">
            {isSignUp ? 'Create Account' : 'Sign In to FilmyHub'}
          </h1>
          <p className="text-xs text-slate-400">
            Save your watchlist, view verified ratings, and join live discussions.
          </p>
        </div>

        {!isFirebaseConfigured && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
            Firebase environment variables (`VITE_FIREBASE_*`) are missing in this deployment. Add them in Netlify Environment Variables and redeploy to enable login.
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-xs text-red-200">
            {error}
          </div>
        )}

        <button
          type="button"
          onClick={handleGoogle}
          disabled={submitting}
          className="w-full py-2.5 px-4 rounded-xl bg-white text-slate-900 font-semibold text-sm hover:bg-slate-100 transition cursor-pointer disabled:opacity-50"
        >
          Continue with Google
        </button>

        <div className="flex items-center gap-3 text-xs text-slate-500">
          <span className="h-px flex-1 bg-white/10" />
          OR
          <span className="h-px flex-1 bg-white/10" />
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          {isSignUp && (
            <input
              type="text"
              required
              maxLength={80}
              placeholder="Display Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
            />
          )}
          <input
            type="email"
            required
            maxLength={160}
            autoComplete="email"
            placeholder="Email address"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
          />
          <input
            type="password"
            required
            minLength={isSignUp ? 8 : 6}
            maxLength={128}
            autoComplete={isSignUp ? 'new-password' : 'current-password'}
            placeholder={
              isSignUp
                ? 'Password (min 8 chars, letters + numbers)'
                : 'Password'
            }
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-xl bg-[#0b0d13] border border-white/10 px-3.5 py-2.5 text-sm text-white outline-none focus:border-red-500"
          />
          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-semibold text-sm transition cursor-pointer disabled:opacity-50"
          >
            {submitting ? 'Please wait...' : isSignUp ? 'Create Account' : 'Sign In'}
          </button>
        </form>

        <p className="text-center text-xs text-slate-400">
          {isSignUp ? 'Already have an account?' : "Don't have an account?"}{' '}
          <button
            type="button"
            onClick={() => {
              setIsSignUp((prev) => !prev);
              setError('');
            }}
            className="text-red-400 font-semibold hover:underline cursor-pointer"
          >
            {isSignUp ? 'Sign In' : 'Sign Up'}
          </button>
        </p>
      </div>
    </div>
  );
}

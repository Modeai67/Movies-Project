import { createContext, useContext, useEffect, useState } from 'react';
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from 'firebase/auth';
import { onValue, ref, serverTimestamp, set, update } from 'firebase/database';
import { auth, googleProvider, isFirebaseConfigured, rtdb } from '../firebase';
import { clearMoviesSnapshot } from '../services/localMoviesCache';
import { sanitizeHttpUrl, sanitizeText } from '../utils/security';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [adminProfile, setAdminProfile] = useState(null);
  const [loading, setLoading] = useState(Boolean(auth && rtdb));
  const [adminLoading, setAdminLoading] = useState(Boolean(auth && rtdb));
  const [rtdbError, setRtdbError] = useState(
    isFirebaseConfigured
      ? ''
      : 'Firebase environment variables are not configured on this deployment.'
  );

  useEffect(() => {
    if (!auth || !rtdb) return undefined;

    let unsubAdmin = null;
    let adminTimer = null;

    const unsubAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      setUser(firebaseUser);
      setLoading(false);

      if (unsubAdmin) {
        unsubAdmin();
        unsubAdmin = null;
      }
      if (adminTimer) {
        clearTimeout(adminTimer);
        adminTimer = null;
      }

      if (firebaseUser) {
        setAdminLoading(true);
        setRtdbError('');

        const isOwnerAccount =
          firebaseUser.email?.toLowerCase() === 'myvideo9939@gmail.com' &&
          firebaseUser.emailVerified === true;

        adminTimer = setTimeout(() => {
          setAdminLoading(false);
          if (isOwnerAccount) {
            setAdminProfile((prev) =>
              prev || {
                uid: firebaseUser.uid,
                email: firebaseUser.email,
                role: 'super_admin',
                active: true,
                fallbackMode: true,
              }
            );
          }
          setRtdbError(
            'Firebase Realtime Database did not respond. Using Turso failover where available.'
          );
        }, 3000);

        // Attach realtime admin listener immediately without waiting on profile writes
        unsubAdmin = onValue(
          ref(rtdb, `admins/${firebaseUser.uid}`),
          (snap) => {
            if (adminTimer) clearTimeout(adminTimer);
            const val = snap.val() || null;
            setAdminProfile(val);
            setRtdbError('');
            setAdminLoading(false);
            if (val?.active) {
              update(ref(rtdb, `admins/${firebaseUser.uid}`), {
                lastLoginAt: Date.now(),
              }).catch(() => {});
            }
          },
          (err) => {
            if (adminTimer) clearTimeout(adminTimer);
            setAdminProfile(
              isOwnerAccount
                ? {
                    uid: firebaseUser.uid,
                    email: firebaseUser.email,
                    role: 'super_admin',
                    active: true,
                    fallbackMode: true,
                  }
                : null
            );
            setRtdbError(err?.message || 'Permission denied reading admins.');
            setAdminLoading(false);
          }
        );

        if (isOwnerAccount) {
          update(ref(rtdb, `admins/${firebaseUser.uid}`), {
            uid: firebaseUser.uid,
            email: sanitizeText(firebaseUser.email, 160),
            displayName: sanitizeText(firebaseUser.displayName || 'Super Admin', 120),
            role: 'super_admin',
            active: true,
            addedBy: firebaseUser.uid,
          }).catch(() => {});
        }

        set(ref(rtdb, `users/${firebaseUser.uid}`), {
          uid: firebaseUser.uid,
          email: sanitizeText(firebaseUser.email || '', 160),
          displayName: sanitizeText(
            firebaseUser.displayName || firebaseUser.email?.split('@')[0] || 'Viewer',
            100
          ),
          photoURL: sanitizeHttpUrl(firebaseUser.photoURL || '', 500),
          lastSeen: serverTimestamp(),
        }).catch(() => {});
      } else {
        setAdminProfile(null);
        setRtdbError('');
        setAdminLoading(false);
      }
    });

    return () => {
      unsubAuth();
      if (unsubAdmin) unsubAdmin();
      if (adminTimer) clearTimeout(adminTimer);
    };
  }, []);

  const requireAuthInstance = () => {
    if (!auth) {
      throw new Error(
        'Firebase authentication is not configured. Add VITE_FIREBASE_* keys in Netlify Environment Variables and redeploy.'
      );
    }
  };

  const signInWithGoogle = () => {
    requireAuthInstance();
    return signInWithPopup(auth, googleProvider);
  };

  const signInWithEmail = (email, password) => {
    requireAuthInstance();
    return signInWithEmailAndPassword(auth, email, password);
  };

  const signUpWithEmail = async (email, password, displayName) => {
    requireAuthInstance();
    const cred = await createUserWithEmailAndPassword(auth, email, password);
    if (displayName?.trim()) {
      await updateProfile(cred.user, { displayName: displayName.trim() });
    }
    return cred;
  };

  const logout = () => {
    const uid = auth?.currentUser?.uid;
    if (uid) clearMoviesSnapshot(`admin_movies_${uid}`);
    return auth ? signOut(auth) : Promise.resolve();
  };

  const isActiveAdmin = Boolean(adminProfile?.active);
  const isSuperAdmin = isActiveAdmin && adminProfile?.role === 'super_admin';
  const isSubAdmin = isActiveAdmin && adminProfile?.role === 'sub_admin';

  const categoryAccess = isSuperAdmin
    ? 'all'
    : adminProfile?.categoryAccess === 'specific'
      ? 'specific'
      : 'all';
  const allowedCategoriesMap = adminProfile?.allowedCategories || {};
  const allowedCategories =
    categoryAccess === 'all'
      ? 'all'
      : Object.keys(allowedCategoriesMap).filter((k) => allowedCategoriesMap[k] === true);

  const canAccessCategory = (categoryName) => {
    if (isSuperAdmin) return true;
    if (!isActiveAdmin) return false;
    if (categoryAccess === 'all') return true;
    return Boolean(categoryName && allowedCategoriesMap[categoryName] === true);
  };

  const adminPermissions = {
    canAddMovies: isSuperAdmin || (isActiveAdmin && adminProfile?.permissions?.canAddMovies !== false),
    canEditMovies: isSuperAdmin || (isActiveAdmin && adminProfile?.permissions?.canEditMovies !== false),
    canDeleteMovies: isSuperAdmin || (isActiveAdmin && adminProfile?.permissions?.canDeleteMovies === true),
    canViewAnalytics: isSuperAdmin || (isActiveAdmin && adminProfile?.permissions?.canViewAnalytics !== false),
    categoryAccess,
    allowedCategories,
    canAccessCategory,
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        isFirebaseConfigured,
        adminProfile,
        adminLoading,
        rtdbError,
        isActiveAdmin,
        isSuperAdmin,
        isSubAdmin,
        adminPermissions,
        signInWithGoogle,
        signInWithEmail,
        signUpWithEmail,
        logout,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside an AuthProvider');
  }
  return ctx;
}

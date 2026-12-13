# FilmyHub — Responsive Movie Portal (React + Vite + Tailwind + TMDB + Firebase)

A Netflix-style, mobile-responsive movie discovery web app powered by **TMDB** for movie metadata and **Firebase** (Authentication + Realtime Database + Hosting) for live user data.

## Features
- **Home (`/`)**: Hero banner for the #1 trending movie plus horizontal scroll rows for Trending, Popular, Top Rated, and Upcoming movies.
- **Movie Detail (`/movie/:id`)**: Backdrop, poster, overview, genres, cast, YouTube trailer embed, live average user rating (1–10 stars), live comments (max 500 chars), watchlist toggle, and a live `"X people viewing now"` presence counter using `onDisconnect()`.
- **Search (`/search`)**: Debounced TMDB movie search.
- **Watchlist (`/watchlist`)**: Protected route synced in real time via Firebase Realtime Database.
- **Login / Signup (`/login`)**: Google Sign-In and Email/Password authentication.

## Setup

1. **Install dependencies**
   ```bash
   npm install
   ```

2. **Configure environment variables**
   Copy `.env.example` to `.env` and fill in your keys:
   ```env
   VITE_TMDB_API_KEY=your_tmdb_api_key
   VITE_FIREBASE_API_KEY=...
   VITE_FIREBASE_AUTH_DOMAIN=...
   VITE_FIREBASE_DATABASE_URL=...
   VITE_FIREBASE_PROJECT_ID=...
   VITE_FIREBASE_STORAGE_BUCKET=...
   VITE_FIREBASE_MESSAGING_SENDER_ID=...
   VITE_FIREBASE_APP_ID=...
   VITE_FIREBASE_MEASUREMENT_ID=...
   ```
   - Get a free TMDB API key at https://www.themoviedb.org/settings/api
   - Enable **Google** and **Email/Password** in Firebase Console -> Authentication -> Sign-in method.
   - Create a **Realtime Database** in Firebase Console.

3. **Run locally**
   ```bash
   npm run dev
   ```

## Build & Deploy to Firebase Hosting

1. **Build the production bundle**
   ```bash
   npm run build
   ```

2. **Install Firebase CLI & login** (if not already installed)
   ```bash
   npm install -g firebase-tools
   firebase login
   ```

3. **Deploy Database Rules & Hosting**
   ```bash
   firebase deploy --only database,hosting
   ```
   - `database.rules.json` enforces per-user writes, 1–10 ratings, and 500-character max comments.
   - `firebase.json` serves `dist/` with SPA rewrites to `/index.html`.

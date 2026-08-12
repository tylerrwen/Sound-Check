# ♫ Sound-Check

A **social music diary** — search real artists, browse their albums and tracks, then
rate (½–5 stars), review, favorite, and log what you've been listening to. Every rating
shows up on your profile and in a shared activity feed.

Built with a Node/Express + SQLite backend and a dependency-free vanilla-JS frontend.
Music data comes from the free [Deezer public API](https://developers.deezer.com/api)
(full discographies, cover art — no API key or account required).

> **▶ View it in your browser:** after the [setup below](#getting-started), open
> **<http://localhost:3000>** — that's the whole app.

## Features

- **Accounts** — register / log in (passwords hashed with bcrypt, sessions via JWT), plus an
  uploadable profile picture that appears on your profile, in the nav, and across the feed.
- **Real catalog search** — find artists (with live as-you-type suggestions), drill into their
  discography, open an album to see its tracks.
- **Rate & review** — half-star ratings, written reviews, favorites, and a "date listened".
  One rating per item; re-rating updates it in place.
- **Album & track pages** — each album and each song has its own page showing the average user
  rating and a "Community reviews" list of everyone's ratings, review text, and likes/comments.
- **Profiles** — every user has a public page with their log, stats (count, average score,
  albums vs. tracks, favorites), and the comments they've left around the site.
- **Top 5s** — pick and rank your five favorite albums and five favorite songs (from anything
  you've rated); they headline your profile for everyone to see.
- **Notifications** — get notified when someone follows you or comments on / likes one of your
  ratings, with an unread badge in the nav.
- **Activity feed** — the latest ratings from everyone on the homepage.

## Getting started

Requires **Node.js 20+**.

```bash
cd sound-check-web
npm install        # already done if you see a node_modules/ folder
cp .env.example .env   # (Windows: copy .env.example .env)  — a .env is already generated for you
npm start
```

Then open **[http://localhost:3000](http://localhost:3000)**.

Use `npm run dev` to auto-restart on file changes.

## Configuration (`.env`)

| Variable            | Purpose                                                        |
| ------------------- | ------------------------------------------------------------- |
| `PORT`              | Server port (default `3000`).                                 |
| `JWT_SECRET`        | Secret used to sign login tokens. A random one is pre-filled. **Required** when `NODE_ENV=production` — the server refuses to start with the insecure default there. |

Abuse-prone endpoints (login, register, avatar upload, commenting) are rate-limited
per IP. Set `SC_DISABLE_RATE_LIMIT=1` to turn that off (used by the test suite).

> Music data comes from the **Deezer public API**, which needs no key or account —
> there's nothing to configure.

## How it's put together

```
sound-check-web/
├─ server/
│  ├─ index.js     Express app; mounts routes and serves the frontend
│  ├─ db.js        SQLite schema (users, entries) via better-sqlite3
│  ├─ auth.js      register / login / me  (JWT + bcrypt)
│  ├─ music.js     Deezer search: artists → full discography → tracks
│  └─ entries.js   ratings CRUD, feed, and public profiles
├─ public/
│  ├─ index.html   app shell
│  ├─ styles.css   dark, music-first theme
│  └─ app.js       the whole single-page app (router, views, rating modal)
└─ data/           SQLite database (created on first run, git-ignored)
```

### API reference

| Method | Route                         | Auth | Description                       |
| ------ | ----------------------------- | ---- | -------------------------------- |
| POST   | `/api/auth/register`          | –    | Create an account                |
| POST   | `/api/auth/login`             | –    | Log in                           |
| GET    | `/api/auth/me`                | ✓    | Current user                     |
| PUT    | `/api/auth/avatar`            | ✓    | Upload a profile picture         |
| DELETE | `/api/auth/avatar`            | ✓    | Remove your profile picture      |
| GET    | `/api/search?q=`              | –    | Search artists                   |
| GET    | `/api/artists/:id/albums`     | –    | An artist's discography          |
| GET    | `/api/albums/:id`             | –    | Album details + track listing    |
| GET    | `/api/tracks/:id`             | –    | Track details + album/artist context |
| GET    | `/api/items/:source_id`       | –    | Avg rating + all reviews for item |
| GET    | `/api/entries`                | ✓    | Your log + stats                 |
| POST   | `/api/entries`                | ✓    | Create/update a rating (upsert)  |
| DELETE | `/api/entries/:id`            | ✓    | Remove a rating                  |
| GET    | `/api/favorites`              | ✓    | Your top-5 albums & songs        |
| PUT    | `/api/favorites`              | ✓    | Replace a ranked top-5 list      |
| GET    | `/api/notifications`          | ✓    | Your notifications + unread count |
| POST   | `/api/notifications/read`     | ✓    | Mark all notifications read       |
| DELETE | `/api/notifications/:id`      | ✓    | Dismiss one notification          |
| DELETE | `/api/notifications`          | ✓    | Clear all your notifications      |
| GET    | `/api/feed`                   | –    | Recent activity from all users   |
| GET    | `/api/users/:username`        | –    | Public profile + stats + top-5s  |

## Notes

- Data lives in a local SQLite file (`data/sound-check.db`) — no external database to set up.
- The flow is **search an artist → pick any album from their full discography → rate the
  album or any of its tracks**.
- Run `npm run seed` to populate the feed with sample users and ratings.

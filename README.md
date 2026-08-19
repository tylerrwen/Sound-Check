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
- **Album _and_ song ratings** — rate a whole album _and_ its individual tracks. Each album page
  shows a signature **"album score vs. track average"** panel — both your own and the community's —
  so you can see when the songs outshine (or trail) the record as a whole.
- **Album & track pages** — each album and each song has its own page showing the average user
  rating and a "Community reviews" list of everyone's ratings, review text, and likes/comments.
- **Lists** — build named collections like _"Top 10 Albums,"_ _"Best of 2026,"_ or
  _"Albums I Need to Hear."_ Add albums or songs from anywhere (no rating required), reorder ranked
  lists, and share them from your profile.
- **Discover** — a recommendations page with what's _trending_, the community's _top rated_, and a
  personalized _"Recommended for you"_ built from listeners whose taste lines up with yours.
- **Profiles** — every user has a public page with their log, stats (count, average score,
  albums vs. tracks, favorites), their lists, and the comments they've left around the site.
- **Top 5s** — pick and rank your five favorite albums and five favorite songs (from anything
  you've rated); they headline your profile for everyone to see.
- **Notifications** — get notified when someone follows you or comments on / likes one of your
  ratings, with an unread badge in the nav.
- **Activity feed** — the latest ratings from everyone on the homepage.
- **Security-first auth** — sessions in `httpOnly` cookies (XSS-safe), CSRF
  protection, a strict Content-Security-Policy, HSTS/`nosniff`/anti-clickjacking
  headers, password-strength rules, and email validation. See
  [`SECURITY.md`](SECURITY.md) for the full threat model.
- **Email verification** — signup emails a 6-digit code (over SMTP, or a viewable
  Ethereal test inbox in dev) that the user confirms to verify ownership.
  **Posting (ratings, reviews, comments, lists) is blocked until verified**; codes
  expire and lock out after too many wrong tries.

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
| `NODE_ENV`          | Set to `production` when deploying: enables `Secure` cookies, HSTS, and `upgrade-insecure-requests`, and enforces `JWT_SECRET`. |
| `SC_DISABLE_EMAIL_DNS` | Set to `1` to skip the DNS check that a signup email's domain can receive mail (e.g. offline dev). Fails open if the resolver is unreachable. |
| `SMTP_*`, `MAIL_FROM` | SMTP server for sending verification codes (`SMTP_HOST`/`PORT`/`USER`/`PASS`/`SECURE`). Leave blank to use a dev Ethereal test inbox (a preview link is logged). |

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
│  ├─ entries.js   ratings CRUD, batch averages, feed, and public profiles
│  ├─ lists.js     user-curated lists (create / edit / reorder / share)
│  ├─ discover.js  trending, top-rated, and taste-based recommendations
│  ├─ security.js  cookies, CSRF, and hardening headers (CSP, HSTS, …)
│  ├─ email.js     email format + DNS deliverability validation
│  ├─ mailer.js    sends verification-code emails over SMTP (nodemailer)
│  └─ rateLimit.js per-IP fixed-window rate limiter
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
| POST   | `/api/auth/logout`            | –    | Clear the session cookie         |
| GET    | `/api/auth/me`                | ✓    | Current user                     |
| POST   | `/api/auth/verify`            | ✓    | Confirm the 6-digit email code   |
| POST   | `/api/auth/verify/resend`     | ✓    | Email a fresh verification code  |
| PUT    | `/api/auth/avatar`            | ✓    | Upload a profile picture         |
| DELETE | `/api/auth/avatar`            | ✓    | Remove your profile picture      |
| GET    | `/api/search?q=`              | –    | Search artists                   |
| GET    | `/api/artists/:id/albums`     | –    | An artist's discography          |
| GET    | `/api/albums/:id`             | –    | Album details + track listing    |
| GET    | `/api/tracks/:id`             | –    | Track details + album/artist context |
| GET    | `/api/items/:source_id`       | –    | Avg rating + all reviews for item |
| POST   | `/api/items/averages`         | –    | Batch community avg for source_ids |
| GET    | `/api/discover`               | –    | Trending, top-rated, recommended  |
| GET    | `/api/entries`                | ✓    | Your log + stats                 |
| POST   | `/api/entries`                | ✓    | Create/update a rating (upsert)  |
| DELETE | `/api/entries/:id`            | ✓    | Remove a rating                  |
| GET    | `/api/favorites`              | ✓    | Your top-5 albums & songs        |
| PUT    | `/api/favorites`              | ✓    | Replace a ranked top-5 list      |
| GET    | `/api/users/:username/lists`  | –    | A user's lists (with cover previews) |
| GET    | `/api/lists/:id`              | –    | One list + its items             |
| POST   | `/api/lists`                  | ✓    | Create a list                    |
| PUT    | `/api/lists/:id`              | ✓    | Update a list's details / items  |
| DELETE | `/api/lists/:id`              | ✓    | Delete a list                    |
| POST   | `/api/lists/:id/items`        | ✓    | Add an item to a list            |
| DELETE | `/api/lists/:id/items/:itemId`| ✓    | Remove an item from a list       |
| GET    | `/api/notifications`          | ✓    | Your notifications + unread count |
| POST   | `/api/notifications/read`     | ✓    | Mark all notifications read       |
| DELETE | `/api/notifications/:id`      | ✓    | Dismiss one notification          |
| DELETE | `/api/notifications`          | ✓    | Clear all your notifications      |
| GET    | `/api/feed`                   | –    | Recent activity from all users   |
| GET    | `/api/users/:username`        | –    | Public profile + stats + top-5s  |

## Security

This project treats security as a first-class feature. Highlights:

- **Sessions in `httpOnly` cookies** (`SameSite=Lax`, `Secure` in production) so a
  cross-site script can't read the token — with `Bearer` still supported for API clients.
- **CSRF protection** via a double-submit token, enforced (constant-time) on
  cookie-authenticated writes; `Bearer`-only requests are exempt by design.
- **Strict Content-Security-Policy** with **no `'unsafe-inline'` scripts** — the one
  inline bootstrap script is allow-listed by a SHA-256 hash computed at startup.
- **Hardening headers** — HSTS (prod), `X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`.
- **Password-strength rules** at signup (min 8 chars, a capital letter, and a
  special character) and **email validation** that checks both format and that
  the domain can actually receive mail (MX/A DNS lookup).
- bcrypt password hashing, parameterized SQL, per-IP rate limiting, and
  server-side ownership checks (with tests) round it out.

The full threat model, mapped to the OWASP Top 10, is in **[`SECURITY.md`](SECURITY.md)**.

## Notes

- Data lives in a local SQLite file (`data/sound-check.db`) — no external database to set up.
- The flow is **search an artist → pick any album from their full discography → rate the
  album or any of its tracks**.
- Run `npm run seed` to populate the feed with sample users and ratings.

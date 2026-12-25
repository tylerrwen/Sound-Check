# ♫ Sound-Check

[![CI](https://github.com/tylerrwen/Sound-Check/actions/workflows/ci.yml/badge.svg)](https://github.com/tylerrwen/Sound-Check/actions/workflows/ci.yml)
[![CodeQL](https://github.com/tylerrwen/Sound-Check/actions/workflows/codeql.yml/badge.svg)](https://github.com/tylerrwen/Sound-Check/actions/workflows/codeql.yml)

A **social music diary** — search real artists, browse their albums and tracks, then
rate (0.5–5, on a mixing-desk fader), review, favorite, and log what you've been listening to. Every rating
shows up on your profile and in a shared activity feed.

Built with a Node/Express + SQLite backend and a dependency-free vanilla-JS frontend.
Music data comes from the free [Deezer public API](https://developers.deezer.com/api)
(full discographies, cover art — no API key or account required).

> **▶ View it in your browser:** after the [setup below](#getting-started), open
> **<http://localhost:3000>** — that's the whole app.

## Features

- **Accounts** — register / log in (passwords hashed with bcrypt, sessions via JWT), plus an
  uploadable profile picture that appears on your profile, in the nav, and across the feed.
- **Account security** — a settings page to change your password and audit active sessions:
  see the device, IP, and last-seen time for each, revoke any one, or sign out every other
  device. Changing your password signs all other devices out.
- **Real catalog search** — find artists and albums (with live as-you-type suggestions), drill into an
  artist's discography, filter it by albums, EPs or singles, and open an album to see its tracks.
- **Rate & review** — fader ratings in half steps, written reviews, favorites, a "date listened", and
  free-form **tags** (genres or moods). One rating per item; re-rating updates it in place.
- **Searchable log** — a dedicated view of your own ratings with full-text search (title, artist,
  review), tag and type filters, and sorting; the stats page adds a "top tags" breakdown.
- **Album _and_ song ratings** — rate a whole album _and_ its individual tracks. Each album page
  shows a signature **"album score vs. track average"** panel — both your own and the community's —
  so you can see when the songs outshine (or trail) the record as a whole.
- **Album & track pages** — each album and each song has its own page showing the average user
  rating and a "Community reviews" list of everyone's ratings, review text, and likes/comments.
- **30-second previews** — tap the play control on any track (in an album's track list or on a
  track's page) to hear Deezer's free 30-second clip. A docked mini-player gives you play/pause,
  the elapsed and total time, a seekable progress bar, and a volume slider (your level is
  remembered). One clip plays at a time and playback stops when you navigate away — no account or
  API key required.
- **Lists** — build named collections like _"Top 10 Albums,"_ _"Best of 2026,"_ or
  _"Albums I Need to Hear."_ Add albums or songs from anywhere (no rating required), reorder ranked
  lists, and share them from your profile.
- **Discover** — a recommendations page with what's _trending_, the community's _top rated_, and a
  personalized _"Recommended for you"_ built from listeners whose taste lines up with yours.
- **Profiles** — every user has a public page with their log, stats (count, average score,
  albums vs. tracks, favorites), their lists, and the comments they've left around the site.
- **Stats & insights** — a personal analytics page charting your rating distribution
  (every half step), most-rated artists, and your logging activity over the last
  12 months — all computed from your own log.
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
- **Password reset** — a "Forgot password?" flow emails a 6-digit code (same
  hardened design: hashed, expiring, attempt-locked). The request step never
  reveals whether an account exists, so it can't be used to enumerate users.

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
per IP. Set `SC_DISABLE_RATE_LIMIT=1` to turn that off (used by the test suite). Login
also has a per-account lockout after repeated failures; it's keyed per user (not per
IP), auto-expires, and stays on regardless of that flag.

> Music data comes from the **Deezer public API**, which needs no key or account —
> there's nothing to configure.

## How it's put together

```
sound-check-web/
├─ server/
│  ├─ index.js     Entry point — starts the HTTP server (listens on PORT)
│  ├─ app.js       Express app: wires middleware, mounts routes, serves the frontend
│  ├─ db.js        SQLite schema (users, entries, sessions, …) via better-sqlite3
│  ├─ auth.js      register / login / sessions / verify / reset  (JWT + bcrypt)
│  ├─ security.js  cookies, CSRF, and hardening headers (CSP, HSTS, …)
│  ├─ deezer.js    Deezer API client + shape normalizers (one internal vocabulary)
│  ├─ music.js     catalog search: artists and albums → full discography → tracks
│  ├─ entries.js   ratings CRUD, batch averages, feed, and public profiles
│  ├─ social.js    follows, likes, comments, and notifications
│  ├─ lists.js     user-curated lists (create / edit / reorder / share)
│  ├─ discover.js  trending, top-rated, and taste-based recommendations
│  ├─ recommend.js home shelves — new releases + picks from your own reviews
│  ├─ email.js     email format + DNS deliverability validation
│  ├─ mailer.js    sends verification-code emails over SMTP (nodemailer)
│  ├─ rateLimit.js per-IP fixed-window rate limiter
│  └─ seed.js      populates sample users + ratings (npm run seed)
├─ public/
│  ├─ index.html   app shell
│  ├─ styles.css   mixing-desk theme, dark and light
│  └─ app.js       the whole single-page app (router, views, rating modal)
├─ scripts/
│  └─ security-demo.mjs  live proof of the CSP/CSRF/verify-gate controls
└─ data/           SQLite database (created on first run, git-ignored)
```

### API reference

| Method | Route                         | Auth | Description                       |
| ------ | ----------------------------- | ---- | -------------------------------- |
| POST   | `/api/auth/register`          | –    | Create an account                |
| POST   | `/api/auth/login`             | –    | Log in                           |
| POST   | `/api/auth/logout`            | –    | Clear the session cookie         |
| POST   | `/api/auth/forgot`            | –    | Email a password-reset code      |
| POST   | `/api/auth/reset`             | –    | Set a new password using the code |
| GET    | `/api/auth/me`                | ✓    | Current user                     |
| POST   | `/api/auth/verify`            | ✓    | Confirm the 6-digit email code   |
| POST   | `/api/auth/verify/resend`     | ✓    | Email a fresh verification code  |
| PUT    | `/api/auth/avatar`            | ✓    | Upload a profile picture         |
| DELETE | `/api/auth/avatar`            | ✓    | Remove your profile picture      |
| POST   | `/api/auth/password`          | ✓    | Change password (revokes other sessions) |
| GET    | `/api/auth/sessions`          | ✓    | List your active sessions        |
| DELETE | `/api/auth/sessions/:id`      | ✓    | Revoke one of your sessions      |
| POST   | `/api/auth/logout-others`     | ✓    | Sign out every other device      |
| GET    | `/api/search?q=`              | –    | Search artists and albums        |
| GET    | `/api/artists/:id/albums`     | –    | An artist's discography          |
| GET    | `/api/albums/:id`             | –    | Album details + track listing    |
| GET    | `/api/tracks/:id`             | –    | Track details + album/artist context |
| GET    | `/api/items/:source_id`       | –    | Avg rating + all reviews for item |
| POST   | `/api/items/averages`         | –    | Batch community avg for source_ids |
| GET    | `/api/discover`               | –    | Trending, top-rated, recommended  |
| GET    | `/api/new-releases`           | –    | Recently released albums (home shelf) |
| GET    | `/api/recommendations`        | ✓    | Picks from artists you rated highly |
| GET    | `/api/entries`                | ✓    | Your log + stats (`?q=` search, `?tag=`, `?type=`, `?sort=`) |
| GET    | `/api/stats`                  | ✓    | Rating distribution, top artists, top tags, monthly activity |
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
| POST   | `/api/users/:username/follow` | ✓    | Follow a user                    |
| DELETE | `/api/users/:username/follow` | ✓    | Unfollow a user                  |
| GET    | `/api/users/:username/followers` | –  | A user's followers               |
| GET    | `/api/users/:username/following` | –  | Who a user follows               |
| POST   | `/api/entries/:id/like`       | ✓    | Like a rating                    |
| DELETE | `/api/entries/:id/like`       | ✓    | Unlike a rating                  |
| GET    | `/api/entries/:id/comments`   | –    | Comments on a rating             |
| POST   | `/api/entries/:id/comments`   | ✓    | Comment on a rating              |
| DELETE | `/api/comments/:id`           | ✓    | Delete your comment              |
| GET    | `/api/health`                 | –    | Liveness check (`{ ok: true }`)  |

## Security

This project treats security as a first-class feature. Highlights:

- **Sessions in `httpOnly` cookies** (`SameSite=Lax`, `Secure` in production) so a
  cross-site script can't read the token — with `Bearer` still supported for API clients.
- **Revocable sessions** — each token is backed by a server-side session row, so
  logout truly kills the token (not just the cookie) and a password reset signs
  every device out.
- **CSRF protection** via a double-submit token, enforced (constant-time) on
  cookie-authenticated writes; `Bearer`-only requests are exempt by design.
- **Strict Content-Security-Policy** with **no `'unsafe-inline'` scripts** — the one
  inline bootstrap script is allow-listed by a SHA-256 hash computed at startup.
- **Hardening headers** — HSTS (prod), `X-Content-Type-Options`, `X-Frame-Options`,
  `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`.
- **Password-strength rules** at signup (min 8 chars, a capital letter, and a
  special character) and **email validation** that checks both format and that
  the domain can actually receive mail (MX/A DNS lookup).
- **Brute-force defense** — per-IP rate limiting *plus* a per-account login
  lockout with progressive backoff (auto-expiring, so real users are never
  permanently locked, and a reset lifts it).
- bcrypt password hashing, parameterized SQL, and server-side ownership checks
  (with tests) round it out.

The full threat model, mapped to the OWASP Top 10, is in **[`SECURITY.md`](SECURITY.md)**.

### See the controls fire

These aren't just claims in a doc — `npm run security-demo` boots the real app
against a throwaway database and exercises each control with live HTTP requests,
so you can watch them pass (and re-run it yourself):

```
$ npm run security-demo

1. Hardening headers & Content-Security-Policy
  ✓ X-Frame-Options: DENY (clickjacking blocked)
  ✓ X-Content-Type-Options: nosniff
  ✓ CSP default-src is 'self'
  ✓ CSP object-src 'none'
  ✓ script-src has NO 'unsafe-inline' (uses a sha256 hash instead)
  ✓ script-src pins the inline bootstrap by sha256 hash

2. CSRF protection (double-submit token)
  ✓ registered → httpOnly sc_session cookie issued
  POST /api/auth/logout  (cookie, no X-CSRF-Token)  →  403 {"error":"Invalid or missing CSRF token."}
  ✓ write blocked without a CSRF token (403)
  POST /api/auth/logout  (cookie + matching X-CSRF-Token)  →  200
  ✓ same write allowed with the matching token (200)

3. Email-verification gate on posting (Broken Access Control)
  ✓ new account starts email_verified: false
  POST /api/entries  (unverified)  →  403 {"error":"...","code":"email_unverified"}
  ✓ posting blocked: 403 code 'email_unverified'
  ✓ email verified with the code
  POST /api/entries  (after verifying)  →  201
  ✓ same post now succeeds (201)

4. Password reset — emailed code, no account enumeration
  POST /api/auth/forgot  (real account)     →  200 {"ok":true}
  POST /api/auth/forgot  (unknown account)  →  200 {"ok":true}
  ✓ identical response for real vs unknown account (no enumeration)
  ✓ reset accepted with the emailed code (200)
  POST /api/auth/login  (old password)  →  401
  POST /api/auth/login  (new password)  →  200
  ✓ old password rejected, new password works

5. Server-side session revocation
  GET  /api/auth/me     (before logout)  →  200
  ✓ token works before logout
  GET  /api/auth/me     (same token, after logout)  →  401
  ✓ the SAME token is dead after logout (revoked, not just un-cookied)

6. Per-account login lockout (brute-force defense)
  5× POST /api/auth/login  (wrong password)  →  [401, 401, 401, 401, 401]
  POST /api/auth/login  (CORRECT password now)  →  429 (Retry-After: 30s)
  ✓ account locked after 5 failures — even the correct password is refused (429)

  ALL CONTROLS VERIFIED ✓
```

The same controls are also pinned by the automated suite (`npm test`, run on
every push by [CI](.github/workflows/ci.yml)): the hardening headers, the
`'unsafe-inline'`-free CSP, CSRF enforcement, and the non-enumerating login error
are asserted in [`test/security.test.js`](test/security.test.js), and server-side
ownership checks in [`test/api.test.js`](test/api.test.js).

## Notes

- Data lives in a local SQLite file (`data/sound-check.db`) — no external database to set up.
- The flow is **search an artist → pick any album from their full discography → rate the
  album or any of its tracks**.
- Run `npm run seed` to populate the feed with sample users and ratings.

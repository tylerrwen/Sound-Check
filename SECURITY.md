# Security

Sound-Check is a personal/portfolio project, but it's built with the same
web-security controls a production app needs. This document is the short
threat model: what's protected, the trust boundaries, and the mitigations in
place — mapped to the [OWASP Top 10](https://owasp.org/www-project-top-ten/).

## Assets & trust boundaries

- **User accounts & credentials** — passwords, session tokens.
- **User content** — ratings, reviews, comments, lists, avatars.
- **Trust boundary:** the browser is untrusted. Everything from the client
  (request bodies, headers, cookies, uploads) is validated server-side; the
  frontend's checks are for UX only.

## Controls

### Authentication & sessions
- Passwords hashed with **bcrypt** (cost 10). Plaintext is never stored or logged.
- Sessions are **JWTs** delivered in an **`httpOnly`, `SameSite=Lax`** cookie —
  `Secure` in production. Because it's `httpOnly`, a successful XSS still can't
  read or exfiltrate the token (defense in depth behind the CSP below).
- API/automation clients may instead send the token as a `Bearer` header.
- **Password-strength rules** at registration: at least 8 characters, one
  uppercase letter, and one special character (validated server-side).
- **Email validation** checks both the address format and that the domain can
  actually receive mail — a DNS MX lookup (falling back to an A record). This
  rejects typos and made-up domains a regex would accept; it fails open on a
  resolver outage so a transient DNS hiccup can't block a legitimate signup.
- **Email ownership verification** proves the address is really the user's: a
  random 6-digit code is emailed at signup and stored only as a SHA-256 hash. It
  expires after 10 minutes and locks after 5 wrong attempts (so a 6-digit code
  can't be brute-forced), and resends are rate-limited. Google sign-ins are
  considered verified since Google already asserts a verified email.
  **Content-writing endpoints (ratings, reviews, comments, lists, favorites)
  require a verified email**, enforced server-side via a `requireVerified`
  middleware — the client-side nudge is only UX.
- A signing secret (`JWT_SECRET`) is **mandatory in production** — the server
  refuses to boot with the insecure development default.

### Cross-Site Request Forgery (CSRF)
- Cookie-authenticated, state-changing requests require a **double-submit CSRF
  token**: a random, JS-readable `sc_csrf` cookie that the SPA echoes back in an
  `X-CSRF-Token` header. The server compares them with a constant-time check.
- Requests authenticated purely by `Bearer` header are exempt — a cross-site
  page cannot set custom headers, so they aren't CSRF-able by construction.
- `SameSite=Lax` on the session cookie is a second, independent layer.

### Cross-Site Scripting (XSS) — OWASP A03
- All user-supplied text is HTML-escaped before insertion into the DOM
  (`esc()` in `public/app.js`); the app builds markup from escaped values only.
- A strict **Content-Security-Policy** is the backstop: `default-src 'self'`,
  `object-src 'none'`, and **no `'unsafe-inline'` for scripts**. The single
  inline bootstrap script is allow-listed by **SHA-256 source hash**, computed
  from the file at startup so it can't silently drift.

### Injection — OWASP A03
- All SQL uses **parameterized statements** (better-sqlite3 bound parameters).
  No string concatenation of user input into queries.

### Broken Access Control — OWASP A01
- Ownership is enforced server-side on every mutating resource (entries, lists,
  comments, favorites, avatars) — a user can only modify their own rows.
- Covered by explicit authorization tests (see `test/api.test.js`).

### Security Misconfiguration — OWASP A05
- Hardening headers on every response: `Content-Security-Policy`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` (+ `frame-ancestors 'none'`),
  `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, and
  **HSTS** in production.
- Errors return clean JSON — no stack traces or framework details leak to clients.

### Abuse / rate limiting
- Login, registration, avatar upload, and commenting are **rate-limited per IP**
  (fixed-window) to blunt brute-force and spam.

### File uploads
- Avatars are accepted only as `data:` URLs with an allow-listed image MIME type,
  size-capped (2 MB), and written with a server-controlled filename.

## Known limitations / non-goals
- No multi-factor auth or password reset yet (see the project roadmap — these
  are the next hardening tier).
- JWTs are stateless, so logout clears the cookie but doesn't server-side revoke
  an already-issued token before expiry. A revocable session store is future work.
- Music metadata comes from the public Deezer API; no secrets are involved.

## Reporting
This is a non-commercial demo. For issues, open a GitHub issue (please don't
include real credentials or personal data).

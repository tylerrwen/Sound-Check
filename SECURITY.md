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
- **Sessions are revocable.** Each JWT carries a session id (its `jti`) backed by
  a server-side `sessions` row, and a token is only honored while that row exists.
  So **logout is a real revocation** — the token is dead afterward, not merely
  un-cookied — and a **password reset deletes every session for the user** (logs
  all devices out). Expired rows are swept opportunistically.
- **Self-service session control.** Each session records the device/browser, IP,
  and last-seen time at sign-in, and the account page lists a user's active
  sessions so they can **revoke any one** (`DELETE /api/auth/sessions/:id`) or
  **sign out every other device** (`POST /api/auth/logout-others`). Revocation is
  scoped by `user_id`, so a session id can only ever revoke its owner's session.
- **Changing a password requires the current one** (`POST /api/auth/password`,
  rate-limited so it can't be abused as a password-guessing oracle by a hijacked
  session), and on success **revokes every other session** — kicking out a device
  an attacker may have — while keeping the acting session signed in.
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
- **Password reset** uses the same hardened, emailed-code design: a random
  6-digit code stored only as a SHA-256 hash, expiring after 15 minutes and
  locking after 5 wrong attempts, with the request endpoint rate-limited. The
  "forgot password" request **always responds identically** whether or not the
  account exists, so it can't be used to enumerate registered emails; a
  successful reset also burns the code and marks the email verified (receiving
  it proves ownership).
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
- Login additionally has a **per-account lockout**: after 5 consecutive failures,
  each further attempt locks that account for a progressively longer window
  (30s, doubling, capped at 15 min) — so an attacker can't brute-force one user's
  password by rotating IPs. The lockout **auto-expires** (a legitimate user is
  never permanently locked), a successful login clears it, and a password reset
  lifts it. The response carries a `Retry-After` header. Only real accounts are
  tracked — and because the lock is temporary, it can't be abused to permanently
  deny a victim access to their own account.

### File uploads
- Avatars are accepted only as `data:` URLs with an allow-listed image MIME type,
  size-capped (2 MB), and written with a server-controlled filename.

## Automated security checks (CI)
Every push and pull request to `main` runs a GitHub Actions pipeline:
- **Tests** — the full `node --test` suite, including the authorization tests above.
- **Dependency audit** — `npm audit --omit=dev --audit-level=high` fails the build
  on any known high/critical vulnerability in runtime dependencies.
- **Secret scanning** — [gitleaks](https://github.com/gitleaks/gitleaks) scans the
  full git history so a committed credential fails CI (and is caught even if later
  removed from the tip).
- **Static analysis (SAST)** — [CodeQL](https://codeql.github.com/) runs the
  `security-extended` query suite on every push/PR plus a weekly scheduled scan;
  findings surface under **Security → Code scanning**.

## Known limitations / non-goals
- No multi-factor auth yet (see the project roadmap — the next hardening tier).
- Registration reports "username or email already taken," which is a deliberate
  usability-vs-privacy tradeoff: it lets a visitor probe whether an address is
  registered (account enumeration). Login is written to *not* leak this (one
  generic error for bad user or bad password). Rate limiting blunts bulk probing.
- Music metadata comes from the public Deezer API; no secrets are involved.

## Reporting
This is a non-commercial demo. For issues, open a GitHub issue (please don't
include real credentials or personal data).

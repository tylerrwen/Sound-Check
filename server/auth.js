import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import { rateLimit } from './rateLimit.js';
import { asyncRoute } from './asyncRoute.js';
import { isValidEmailFormat, emailDomainDeliverable } from './email.js';
import { sendVerificationEmail, sendPasswordResetEmail } from './mailer.js';
import crypto from 'node:crypto';

const router = Router();
const isProd = process.env.NODE_ENV === 'production';

const CODE_TTL_MS = 10 * 60 * 1000; // verification codes live for 10 minutes
const MAX_VERIFY_ATTEMPTS = 5; // then the code is burned and a new one is needed
const RESET_TTL_MS = 15 * 60 * 1000; // password-reset codes live for 15 minutes
const MAX_RESET_ATTEMPTS = 5;
// Per-account login lockout: after this many consecutive failures, each further
// failure locks the account for a progressively longer (but capped) window.
const LOGIN_FREE_ATTEMPTS = 5;
const LOGIN_LOCK_BASE_MS = 30 * 1000; // 30s on the first lock…
const LOGIN_LOCK_MAX_MS = 15 * 60 * 1000; // …doubling up to 15 minutes.

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

// Single source of truth for password-strength rules (used by register + reset).
// Returns a human-readable problem string, or null if the password is acceptable.
function passwordProblem(password) {
  if (password.length < 8) return 'Password must be at least 8 characters.';
  if (!/[A-Z]/.test(password)) return 'Password must include at least one capital letter.';
  if (!/[^A-Za-z0-9]/.test(password)) return 'Password must include at least one special character.';
  return null;
}

// Generate a fresh 6-digit code, store it hashed (with a 10-min expiry, attempts
// reset), and email it. Safe to call repeatedly — it replaces any pending code.
async function issueVerificationCode(user) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
  db.prepare(
    `INSERT INTO email_verifications (user_id, code_hash, expires_at, attempts, sent_at)
     VALUES (?, ?, ?, 0, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET
       code_hash = excluded.code_hash, expires_at = excluded.expires_at,
       attempts = 0, sent_at = datetime('now')`
  ).run(user.id, hashCode(code), expiresAt);
  try {
    await sendVerificationEmail({ to: user.email, code, username: user.username });
  } catch (err) {
    // Don't fail the request if mail is down — the user can hit "resend".
    console.error('Verification email failed to send:', err.message);
  }
}

// Generate a fresh password-reset code, store it hashed (15-min expiry, attempts
// reset), and email it. Replaces any pending reset code for the user.
async function issueResetCode(user) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  const expiresAt = new Date(Date.now() + RESET_TTL_MS).toISOString();
  db.prepare(
    `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, sent_at)
     VALUES (?, ?, ?, 0, datetime('now'))
     ON CONFLICT(user_id) DO UPDATE SET
       code_hash = excluded.code_hash, expires_at = excluded.expires_at,
       attempts = 0, sent_at = datetime('now')`
  ).run(user.id, hashCode(code), expiresAt);
  try {
    await sendPasswordResetEmail({ to: user.email, code, username: user.username });
  } catch (err) {
    console.error('Password-reset email failed to send:', err.message);
  }
}

// A signing secret is mandatory in production; fall back (loudly) only in dev.
if (!process.env.JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set in production — refusing to start with an insecure default.');
  }
  console.warn('⚠  JWT_SECRET is not set — using an insecure development secret. Set JWT_SECRET in your .env.');
}
const JWT_SECRET = process.env.JWT_SECRET || 'dev-insecure-secret';
const TOKEN_TTL = '30d';
const SESSION_COOKIE = 'sc_session';
const SESSION_MAX_AGE = 30 * 24 * 60 * 60 * 1000; // 30 days, matches TOKEN_TTL

// Store the session token in an httpOnly cookie so it's invisible to JavaScript
// (and therefore not stealable via XSS). A fresh CSRF token rides alongside it.
function setSessionCookies(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MAX_AGE,
  });
  res.cookie('sc_csrf', crypto.randomBytes(32).toString('hex'), {
    httpOnly: false,
    secure: isProd,
    sameSite: 'lax',
    path: '/',
    maxAge: SESSION_MAX_AGE,
  });
}

function clearSessionCookies(res) {
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.clearCookie('sc_csrf', { path: '/' });
}

// Pull the JWT from the session cookie (browsers) or a Bearer header (API clients).
function tokenFrom(req) {
  if (req.cookies?.[SESSION_COOKIE]) return req.cookies[SESSION_COOKIE];
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

// Throttle abuse-prone endpoints (per IP).
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many login attempts. Please wait a few minutes.' });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 15, message: 'Too many accounts created from here. Please try again later.' });
const avatarLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 30, message: 'Too many uploads. Please try again later.' });
const resendLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Too many code requests. Please wait a few minutes.' });
const forgotLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 5, message: 'Too many reset requests. Please wait a few minutes.' });
const resetLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, message: 'Too many attempts. Please wait a few minutes.' });
// Changing a password requires the current one; throttle so it can't be used as a
// password-guessing oracle by an attacker who has hijacked a session.
const passwordLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: 'Too many attempts. Please wait a few minutes.' });

const __dirname = dirname(fileURLToPath(import.meta.url));
// SC_AVATARS_DIR lets tests write uploads to a throwaway directory.
export const avatarsDir = process.env.SC_AVATARS_DIR || join(__dirname, '..', 'data', 'avatars');
mkdirSync(avatarsDir, { recursive: true });

const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp' };

// Delete any existing avatar file(s) for a user, whatever the extension.
function clearAvatarFiles(userId) {
  for (const f of readdirSync(avatarsDir)) {
    if (f.startsWith(`user-${userId}.`)) {
      try { unlinkSync(join(avatarsDir, f)); } catch {}
    }
  }
}

// Best-effort client IP: honor the first X-Forwarded-For hop (if present) so the
// value is meaningful behind a proxy, otherwise fall back to the socket address.
function clientIp(req) {
  if (!req) return null;
  const fwd = req.headers?.['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim().slice(0, 64) || null;
  return String(req.socket?.remoteAddress || req.ip || '').slice(0, 64) || null;
}

// Turn a raw User-Agent into a short "Chrome on Windows" label for the sessions
// list. Order matters — Edge/Opera advertise "Chrome" too, so check them first.
function describeUA(ua) {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows'
    : /Android/.test(ua) ? 'Android'
    : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux'
    : 'Unknown OS';
  return `${browser} on ${os}`;
}

// Open a session: record a server-side row and mint a JWT whose id ("jti") is
// that row's key. The token is only valid while the row exists, so logout / reset
// can revoke it. Captures the device + IP so the user can audit active sessions.
// Opportunistically sweeps expired rows so the table stays small.
function createSession(user, req) {
  db.prepare("DELETE FROM sessions WHERE expires_at < datetime('now')").run();
  const sid = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE).toISOString();
  const ua = String(req?.headers?.['user-agent'] || '').slice(0, 400) || null;
  db.prepare(
    `INSERT INTO sessions (id, user_id, expires_at, user_agent, ip, last_seen_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`
  ).run(sid, user.id, expiresAt, ua, clientIp(req));
  return jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, {
    expiresIn: TOKEN_TTL,
    jwtid: sid,
  });
}

// Verify a token's signature *and* that its session is still live. Returns the
// decoded payload, or null if the signature is bad or the session was revoked.
function verifySession(token) {
  if (!token) return null;
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
  if (!payload.jti) return null;
  const session = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(payload.jti);
  if (!session || new Date(session.expires_at).getTime() < Date.now()) return null;
  // Touch last-seen so the sessions list reflects real recency.
  db.prepare("UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?").run(payload.jti);
  return payload;
}

// --- Per-account login lockout --------------------------------------------

// Milliseconds remaining on an active lockout for this account (0 if not locked).
function loginLockRemainingMs(userId) {
  const row = db.prepare('SELECT locked_until FROM login_throttle WHERE user_id = ?').get(userId);
  if (!row?.locked_until) return 0;
  return Math.max(0, new Date(row.locked_until).getTime() - Date.now());
}

// Record a failed login and, once past the free-attempt budget, (re)arm a lockout
// whose length grows with each further failure. Returns ms of lockout just set.
function recordLoginFailure(userId) {
  const row = db.prepare('SELECT failed_count FROM login_throttle WHERE user_id = ?').get(userId);
  const failed = (row?.failed_count || 0) + 1;
  let lockMs = 0;
  let lockedUntil = null;
  if (failed >= LOGIN_FREE_ATTEMPTS) {
    lockMs = Math.min(LOGIN_LOCK_BASE_MS * 2 ** (failed - LOGIN_FREE_ATTEMPTS), LOGIN_LOCK_MAX_MS);
    lockedUntil = new Date(Date.now() + lockMs).toISOString();
  }
  db.prepare(
    `INSERT INTO login_throttle (user_id, failed_count, last_failed_at, locked_until)
     VALUES (?, ?, datetime('now'), ?)
     ON CONFLICT(user_id) DO UPDATE SET
       failed_count = excluded.failed_count,
       last_failed_at = excluded.last_failed_at,
       locked_until = excluded.locked_until`
  ).run(userId, failed, lockedUntil);
  return lockMs;
}

// A successful login (or a password reset) wipes the failure history.
function clearLoginFailures(userId) {
  db.prepare('DELETE FROM login_throttle WHERE user_id = ?').run(userId);
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    created_at: user.created_at,
    avatar_url: user.avatar_url || null,
    email_verified: !!user.email_verified,
  };
}

// Derive a valid, unique username from a Google display name / email.
function uniqueUsername(seed) {
  let base = String(seed || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 18);
  if (base.length < 3) base = `${base}user`.slice(0, 18);
  let name = base;
  let i = 0;
  while (db.prepare('SELECT 1 FROM users WHERE lower(username) = lower(?)').get(name)) {
    i += 1;
    const suffix = String(i);
    name = base.slice(0, 20 - suffix.length) + suffix;
  }
  return name;
}

// Middleware: attaches req.user for a valid, un-revoked session token.
export function authRequired(req, res, next) {
  const token = tokenFrom(req);
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  const payload = verifySession(token);
  if (!payload) return res.status(401).json({ error: 'Invalid or expired session' });
  req.user = payload;
  next();
}

// Middleware: gate an action behind a verified email. Runs after authRequired.
// Reads the current flag from the DB (it isn't carried in the JWT), so verifying
// takes effect immediately without needing a new token.
export function requireVerified(req, res, next) {
  const row = db.prepare('SELECT email_verified FROM users WHERE id = ?').get(req.user.id);
  if (!row || !row.email_verified) {
    return res.status(403).json({
      error: 'Please verify your email before posting.',
      code: 'email_unverified',
    });
  }
  next();
}

// Middleware: attaches req.user if a valid token is present, otherwise continues
// anonymously. For endpoints that are public but personalize when signed in.
export function authOptional(req, res, next) {
  const payload = verifySession(tokenFrom(req));
  if (payload) req.user = payload;
  next();
}

router.post('/register', registerLimiter, asyncRoute(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username must be 3–20 letters, numbers or underscores.' });
  }
  if (!isValidEmailFormat(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (!(await emailDomainDeliverable(email))) {
    return res.status(400).json({ error: "We couldn't find that email's domain — please check the address." });
  }
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });

  const exists = db
    .prepare('SELECT 1 FROM users WHERE lower(username) = lower(?) OR email = ?')
    .get(username, email);
  if (exists) return res.status(409).json({ error: 'Username or email already taken.' });

  const password_hash = bcrypt.hashSync(password, 10);
  const info = db
    .prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)')
    .run(username, email, password_hash);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);

  // New accounts start unverified; email them a code to confirm ownership.
  await issueVerificationCode(user);

  const token = createSession(user, req);
  setSessionCookies(res, token);
  res.status(201).json({ token, user: publicUser(user) });
}));

router.post('/login', loginLimiter, (req, res) => {
  const login = String(req.body.login || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  const user = db
    .prepare('SELECT * FROM users WHERE lower(username) = ? OR email = ?')
    .get(login, login);

  // Per-account lockout: if this account is inside a lockout window, refuse before
  // even checking the password (so the lockout can't be worn down by guessing).
  if (user) {
    const remaining = loginLockRemainingMs(user.id);
    if (remaining > 0) {
      const mins = Math.ceil(remaining / 60000);
      res.set('Retry-After', String(Math.ceil(remaining / 1000)));
      return res.status(429).json({
        error: `Too many failed logins for this account. Try again in about ${mins} minute${mins === 1 ? '' : 's'}.`,
      });
    }
  }

  const good = user && user.password_hash && bcrypt.compareSync(password, user.password_hash);
  if (!good) {
    if (user) recordLoginFailure(user.id); // only real accounts are tracked
    return res.status(401).json({ error: 'Incorrect username/email or password.' });
  }

  clearLoginFailures(user.id);
  const token = createSession(user, req);
  setSessionCookies(res, token);
  res.json({ token, user: publicUser(user) });
});

// POST /api/auth/logout  — revoke the session server-side, then clear cookies.
router.post('/logout', (req, res) => {
  const payload = verifySession(tokenFrom(req));
  if (payload?.jti) db.prepare('DELETE FROM sessions WHERE id = ?').run(payload.jti);
  clearSessionCookies(res);
  res.json({ ok: true });
});

// POST /api/auth/password  — change password (requires the current one). On
// success, revoke every *other* session so a hijacked device is kicked out while
// the user stays signed in here.
router.post('/password', passwordLimiter, authRequired, (req, res) => {
  const current = String(req.body?.current || '');
  const password = String(req.body?.password || '');

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  // Google-only accounts never set a password, so there's nothing to change.
  if (!user.password_hash) {
    return res.status(400).json({ error: 'This account signs in with Google and has no password to change.' });
  }
  if (!bcrypt.compareSync(current, user.password_hash)) {
    return res.status(401).json({ error: 'Your current password is incorrect.' });
  }
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  if (bcrypt.compareSync(password, user.password_hash)) {
    return res.status(400).json({ error: 'Your new password must be different from your current one.' });
  }

  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), user.id);
  // Keep the current session; sign every other device out.
  const info = db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(user.id, req.user.jti);
  res.json({ ok: true, revokedOthers: info.changes });
});

// GET /api/auth/sessions  — list the caller's active sessions (device + IP +
// recency), flagging which one is the current device.
router.get('/sessions', authRequired, (req, res) => {
  const rows = db.prepare(
    `SELECT id, user_agent, ip, created_at, last_seen_at
       FROM sessions WHERE user_id = ?
       ORDER BY (id = ?) DESC, last_seen_at DESC, created_at DESC`
  ).all(req.user.id, req.user.jti);
  const sessions = rows.map((s) => ({
    id: s.id,
    current: s.id === req.user.jti,
    device: describeUA(s.user_agent),
    ip: s.ip || null,
    created_at: s.created_at,
    last_seen_at: s.last_seen_at,
  }));
  res.json({ sessions });
});

// DELETE /api/auth/sessions/:id  — revoke one of the caller's own sessions.
// Scoped by user_id, so a session id can only ever revoke its owner's session.
router.delete('/sessions/:id', authRequired, (req, res) => {
  const id = String(req.params.id || '');
  const info = db.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').run(id, req.user.id);
  res.json({ ok: true, revoked: info.changes });
});

// POST /api/auth/logout-others  — revoke every session except the current one.
router.post('/logout-others', authRequired, (req, res) => {
  const info = db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(req.user.id, req.user.jti);
  res.json({ ok: true, revoked: info.changes });
});

// POST /api/auth/forgot  — request a password-reset code by email.
// Always responds { ok: true } regardless of whether the account exists, so this
// endpoint can't be used to enumerate which emails/usernames are registered.
router.post('/forgot', forgotLimiter, asyncRoute(async (req, res) => {
  const login = String(req.body?.login || '').trim().toLowerCase();
  if (login) {
    const user = db
      .prepare('SELECT * FROM users WHERE lower(username) = ? OR email = ?')
      .get(login, login);
    // Only real accounts with a password get a code (Google-only accounts have
    // no password to reset). Failures are swallowed inside issueResetCode.
    if (user && user.password_hash) await issueResetCode(user);
  }
  res.json({ ok: true });
}));

// POST /api/auth/reset  — set a new password using the emailed code.
router.post('/reset', resetLimiter, (req, res) => {
  const login = String(req.body?.login || '').trim().toLowerCase();
  const code = String(req.body?.code || '').trim();
  const password = String(req.body?.password || '');

  // One generic message for every "the code doesn't work" case, so nothing leaks
  // about which accounts exist or how far off a guess was.
  const invalid = () => res.status(400).json({ error: 'Invalid or expired reset code.' });

  const user = login
    ? db.prepare('SELECT * FROM users WHERE lower(username) = ? OR email = ?').get(login, login)
    : null;
  const row = user ? db.prepare('SELECT * FROM password_resets WHERE user_id = ?').get(user.id) : null;
  if (!user || !row) return invalid();
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
    return invalid();
  }
  if (row.attempts >= MAX_RESET_ATTEMPTS) {
    return res.status(429).json({ error: 'Too many attempts. Request a new reset code.' });
  }

  // The new password's strength is independent of the code, so validate it first:
  // it gives no oracle about the code and spares the user an attempt on a typo.
  const pwProblem = passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });

  const ok =
    /^\d{6}$/.test(code) &&
    crypto.timingSafeEqual(Buffer.from(hashCode(code)), Buffer.from(row.code_hash));
  if (!ok) {
    db.prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = ?').run(user.id);
    return invalid();
  }

  // Success: set the new password and burn the code. Receiving the emailed code
  // also proves the address is theirs, so treat the email as verified too. Revoke
  // every existing session — a reset is often a "someone else is in my account"
  // moment, so log all devices out.
  const password_hash = bcrypt.hashSync(password, 10);
  db.prepare('UPDATE users SET password_hash = ?, email_verified = 1 WHERE id = ?').run(password_hash, user.id);
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  clearLoginFailures(user.id); // a reset also lifts any active login lockout
  res.json({ ok: true });
});

// GET /api/auth/config  — public client config (whether Google sign-in is available)
router.get('/config', (req, res) => {
  res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || null });
});

// POST /api/auth/google  — sign in / register with a Google ID token (credential)
router.post('/google', loginLimiter, asyncRoute(async (req, res) => {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  if (!clientId) {
    return res.status(501).json({ error: 'Google sign-in is not configured on this server.' });
  }
  const credential = String(req.body?.credential || '');
  if (!credential) return res.status(400).json({ error: 'Missing Google credential.' });

  // Verify the ID token with Google, then check it was minted for *our* app.
  let payload;
  try {
    const r = await fetch(
      `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
    );
    if (!r.ok) throw new Error('verify failed');
    payload = await r.json();
  } catch {
    return res.status(401).json({ error: 'Could not verify your Google sign-in. Please try again.' });
  }

  const issOk = payload.iss === 'accounts.google.com' || payload.iss === 'https://accounts.google.com';
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  if (!issOk || payload.aud !== clientId) {
    return res.status(401).json({ error: 'This Google sign-in could not be validated.' });
  }
  if (!payload.sub || !payload.email || !emailVerified) {
    return res.status(401).json({ error: 'Your Google account has no verified email to sign in with.' });
  }

  const sub = String(payload.sub);
  const email = String(payload.email).toLowerCase();

  // Prefer an existing Google-linked account; otherwise link by matching email;
  // otherwise create a fresh account.
  let user = db.prepare('SELECT * FROM users WHERE google_sub = ?').get(sub);
  if (!user) {
    const byEmail = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (byEmail) {
      // If nobody ever proved they own this email, whoever registered it may not
      // be its owner. Drop their password and sessions so only the Google user
      // keeps access.
      if (!byEmail.email_verified) {
        db.prepare("UPDATE users SET password_hash = '' WHERE id = ?").run(byEmail.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(byEmail.id);
      }
      // Google has already verified this email, so mark it verified on link.
      db.prepare('UPDATE users SET google_sub = ?, email_verified = 1 WHERE id = ?').run(sub, byEmail.id);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(byEmail.id);
    }
  }
  if (!user) {
    const username = uniqueUsername(payload.name || email.split('@')[0]);
    const avatar = typeof payload.picture === 'string' ? payload.picture : null;
    const info = db
      .prepare('INSERT INTO users (username, email, password_hash, google_sub, avatar_url, email_verified) VALUES (?, ?, ?, ?, ?, 1)')
      .run(username, email, '', sub, avatar);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
  }

  const token = createSession(user, req);
  setSessionCookies(res, token);
  res.json({ token, user: publicUser(user) });
}));

router.get('/me', authRequired, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ user: publicUser(user) });
});

// POST /api/auth/verify  — confirm the 6-digit code we emailed at signup
router.post('/verify', authRequired, (req, res) => {
  const code = String(req.body?.code || '').trim();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.email_verified) return res.json({ user: publicUser(user) });

  const row = db.prepare('SELECT * FROM email_verifications WHERE user_id = ?').get(user.id);
  if (!row) return res.status(400).json({ error: 'No verification is pending. Request a new code.' });
  if (new Date(row.expires_at).getTime() < Date.now()) {
    return res.status(400).json({ error: 'That code has expired. Request a new one.' });
  }
  if (row.attempts >= MAX_VERIFY_ATTEMPTS) {
    return res.status(429).json({ error: 'Too many attempts. Request a new code.' });
  }

  const bump = () =>
    db.prepare('UPDATE email_verifications SET attempts = attempts + 1 WHERE user_id = ?').run(user.id);

  if (!/^\d{6}$/.test(code)) {
    bump();
    return res.status(400).json({ error: 'Enter the 6-digit code from your email.' });
  }
  const matches = crypto.timingSafeEqual(Buffer.from(hashCode(code)), Buffer.from(row.code_hash));
  if (!matches) {
    bump();
    return res.status(400).json({ error: 'That code is incorrect.' });
  }

  db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(user.id);
  db.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(user.id);
  const fresh = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  res.json({ user: publicUser(fresh) });
});

// POST /api/auth/verify/resend  — email a fresh code (rate-limited)
router.post('/verify/resend', resendLimiter, authRequired, asyncRoute(async (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.email_verified) return res.json({ user: publicUser(user) });
  await issueVerificationCode(user);
  res.json({ ok: true });
}));

// PUT /api/auth/avatar  — upload a profile picture as a base64 data URL
router.put('/avatar', avatarLimiter, authRequired, (req, res) => {
  const image = String(req.body?.image || '');
  const m = image.match(/^data:(image\/(?:png|jpe?g|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!m) {
    return res.status(400).json({ error: 'Please provide a PNG, JPEG or WebP image.' });
  }
  const ext = MIME_EXT[m[1]] || 'png';
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 2 * 1024 * 1024) {
    return res.status(413).json({ error: 'Image is too large (max 2 MB).' });
  }

  clearAvatarFiles(req.user.id);
  const filename = `user-${req.user.id}.${ext}`;
  writeFileSync(join(avatarsDir, filename), buf);

  // Cache-busting suffix so the browser picks up the new image immediately.
  const url = `/avatars/${filename}?v=${Date.now()}`;
  db.prepare('UPDATE users SET avatar_url = ? WHERE id = ?').run(url, req.user.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

// DELETE /api/auth/avatar  — remove the profile picture
router.delete('/avatar', authRequired, (req, res) => {
  clearAvatarFiles(req.user.id);
  db.prepare('UPDATE users SET avatar_url = NULL WHERE id = ?').run(req.user.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

export default router;

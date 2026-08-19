import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import db from './db.js';
import { rateLimit } from './rateLimit.js';
import { isValidEmailFormat, emailDomainDeliverable } from './email.js';
import { sendVerificationEmail } from './mailer.js';
import crypto from 'node:crypto';

const router = Router();
const isProd = process.env.NODE_ENV === 'production';

const CODE_TTL_MS = 10 * 60 * 1000; // verification codes live for 10 minutes
const MAX_VERIFY_ATTEMPTS = 5; // then the code is burned and a new one is needed

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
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

function sign(user) {
  return jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, {
    expiresIn: TOKEN_TTL,
  });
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
  while (db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
    i += 1;
    const suffix = String(i);
    name = base.slice(0, 20 - suffix.length) + suffix;
  }
  return name;
}

// Middleware: attaches req.user if a valid Bearer token is present.
export function authRequired(req, res, next) {
  const token = tokenFrom(req);
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired session' });
  }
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
  const token = tokenFrom(req);
  if (token) {
    try { req.user = jwt.verify(token, JWT_SECRET); } catch {}
  }
  next();
}

router.post('/register', registerLimiter, async (req, res) => {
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
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  if (!/[A-Z]/.test(password)) {
    return res.status(400).json({ error: 'Password must include at least one capital letter.' });
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return res.status(400).json({ error: 'Password must include at least one special character.' });
  }

  const exists = db
    .prepare('SELECT 1 FROM users WHERE username = ? OR email = ?')
    .get(username, email);
  if (exists) return res.status(409).json({ error: 'Username or email already taken.' });

  const password_hash = bcrypt.hashSync(password, 10);
  const info = db
    .prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)')
    .run(username, email, password_hash);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);

  // New accounts start unverified; email them a code to confirm ownership.
  await issueVerificationCode(user);

  const token = sign(user);
  setSessionCookies(res, token);
  res.status(201).json({ token, user: publicUser(user) });
});

router.post('/login', loginLimiter, (req, res) => {
  const login = String(req.body.login || '').trim().toLowerCase();
  const password = String(req.body.password || '');

  const user = db
    .prepare('SELECT * FROM users WHERE lower(username) = ? OR email = ?')
    .get(login, login);
  if (!user || !user.password_hash || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Incorrect username/email or password.' });
  }
  const token = sign(user);
  setSessionCookies(res, token);
  res.json({ token, user: publicUser(user) });
});

// POST /api/auth/logout  — clear the session (and CSRF) cookies
router.post('/logout', (req, res) => {
  clearSessionCookies(res);
  res.json({ ok: true });
});

// GET /api/auth/config  — public client config (whether Google sign-in is available)
router.get('/config', (req, res) => {
  res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || null });
});

// POST /api/auth/google  — sign in / register with a Google ID token (credential)
router.post('/google', loginLimiter, async (req, res) => {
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

  const token = sign(user);
  setSessionCookies(res, token);
  res.json({ token, user: publicUser(user) });
});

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
router.post('/verify/resend', resendLimiter, authRequired, async (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  if (user.email_verified) return res.json({ user: publicUser(user) });
  await issueVerificationCode(user);
  res.json({ ok: true });
});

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

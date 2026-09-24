// Security middleware: cookie parsing, hardening headers (incl. a content
// security policy), and CSRF protection for cookie-authenticated requests.
//
// No external dependencies — each primitive is implemented directly so the
// security posture is explicit and auditable.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const isProd = process.env.NODE_ENV === 'production';

// --- Cookies ---------------------------------------------------------------

// Parse the Cookie header into req.cookies. (Express ships res.cookie() for
// *writing* cookies, but reading them is on us — so we keep it tiny.)
export function cookieParser(req, res, next) {
  const jar = {};
  const header = req.headers.cookie;
  if (header) {
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i < 0) continue;
      const name = part.slice(0, i).trim();
      if (!name) continue;
      jar[name] = decodeURIComponent(part.slice(i + 1).trim());
    }
  }
  req.cookies = jar;
  next();
}

// --- CSRF (double-submit cookie) ------------------------------------------

// Ensure every visitor has an unguessable, JS-readable CSRF token cookie. The
// SPA echoes it back in the X-CSRF-Token header on state-changing requests.
export function ensureCsrfCookie(req, res, next) {
  if (!req.cookies?.sc_csrf) {
    const token = crypto.randomBytes(32).toString('hex');
    res.cookie('sc_csrf', token, {
      httpOnly: false, // readable by our own JS so it can be sent back in a header
      secure: isProd,
      sameSite: 'lax',
      path: '/',
      maxAge: 30 * 24 * 60 * 60 * 1000,
    });
    req.cookies.sc_csrf = token; // make it available within this request too
  }
  next();
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

// Reject state-changing requests that ride on an ambient session cookie unless
// they also present the matching CSRF token. Requests authenticated purely with
// a Bearer token (API clients) aren't CSRF-able — a cross-site page can't set a
// custom Authorization header — so they're intentionally exempt.
export function csrfProtection(req, res, next) {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
  if (!req.cookies?.sc_session) return next();

  const sent = req.get('X-CSRF-Token');
  const expected = req.cookies?.sc_csrf;
  if (!sent || !expected || !timingSafeEqual(sent, expected)) {
    return res.status(403).json({ error: 'Invalid or missing CSRF token.' });
  }
  next();
}

// --- Security headers ------------------------------------------------------

// The one inline <script> in index.html (the pre-paint theme setter) is allowed
// via a source hash rather than 'unsafe-inline', so no arbitrary inline script
// can run. We compute the hash from the file at startup, so editing the script
// never silently breaks the policy.
function inlineScriptHashes(publicDir) {
  try {
    const html = readFileSync(join(publicDir, 'index.html'), 'utf8');
    const hashes = [];
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
      const digest = crypto.createHash('sha256').update(m[1], 'utf8').digest('base64');
      hashes.push(`'sha256-${digest}'`);
    }
    return hashes;
  } catch {
    return [];
  }
}

export function securityHeaders(publicDir) {
  const scriptHashes = inlineScriptHashes(publicDir).join(' ');

  // Google Identity Services (optional sign-in) needs its own origins allow-listed.
  const csp = [
    `default-src 'self'`,
    `base-uri 'self'`,
    `object-src 'none'`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
    // Album art comes from several third-party CDNs (Deezer, TheAudioDB, Google
    // avatars); allow https images generally, plus data: URLs for previews.
    `img-src 'self' data: https:`,
    // 30-second track previews stream from Deezer's preview CDN.
    `media-src 'self' https://*.dzcdn.net`,
    `font-src 'self' https://fonts.gstatic.com`,
    // Inline style *attributes* are used throughout the SPA markup, so styles
    // need 'unsafe-inline'; scripts do not.
    `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com`,
    `script-src 'self' ${scriptHashes} https://accounts.google.com`.replace(/\s+/g, ' ').trim(),
    `connect-src 'self' https://accounts.google.com`,
    `frame-src https://accounts.google.com`,
    ...(isProd ? ['upgrade-insecure-requests'] : []),
  ].join('; ');

  return function setSecurityHeaders(req, res, next) {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    // Tell browsers to stick to HTTPS (only meaningful, and only sent, in prod).
    if (isProd) {
      res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    next();
  };
}

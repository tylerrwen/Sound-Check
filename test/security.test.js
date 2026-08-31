// Security-control assertions that run as part of `npm test`.
//
// The `security-demo` script narrates these controls for a human; this suite
// pins them so a regression (a dropped header, a weakened CSP, a CSRF hole, a
// login error that leaks account existence) fails CI instead of shipping.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let server;
let db;
let base;
let tmp;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'sound-check-sec-'));
  process.env.SC_DB_PATH = join(tmp, 'test.db');
  process.env.SC_AVATARS_DIR = join(tmp, 'avatars');
  process.env.JWT_SECRET = 'test-secret';
  process.env.SC_DISABLE_RATE_LIMIT = '1';
  process.env.SC_DISABLE_EMAIL_DNS = '1';
  process.env.SC_MAIL_TRANSPORT = 'memory';

  const { default: app } = await import('../server/app.js');
  ({ default: db } = await import('../server/db.js'));
  await new Promise((resolve) => (server = app.listen(0, resolve)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  db?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* the OS reclaims the temp dir anyway */
  }
});

// Pull a Set-Cookie value out of a response by cookie name.
function cookieValue(res, name) {
  const all =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
  for (const line of all) {
    const m = new RegExp(`(?:^|,\\s*)${name}=([^;]+)`).exec(line);
    if (m) return decodeURIComponent(m[1]);
  }
  return null;
}

// ---------- Hardening headers & CSP ----------
test('every response carries the hardening headers', async () => {
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.ok(res.headers.get('permissions-policy'), 'Permissions-Policy is set');
});

test('CSP locks down scripts without unsafe-inline', async () => {
  const res = await fetch(`${base}/api/health`);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);

  const scriptSrc = csp.split(';').map((s) => s.trim()).find((d) => d.startsWith('script-src'));
  assert.ok(scriptSrc, 'a script-src directive is present');
  assert.doesNotMatch(scriptSrc, /unsafe-inline/, "script-src must not allow 'unsafe-inline'");
  assert.match(scriptSrc, /'sha256-/, 'the inline bootstrap is pinned by a sha256 hash');
});

// ---------- CSRF (double-submit token) ----------
test('cookie-authenticated writes require a matching CSRF token', async () => {
  // Register to obtain a real session + CSRF cookie pair.
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'csrfuser', email: 'csrf@example.com', password: 'Password1!' }),
  });
  assert.equal(reg.status, 201);
  const session = cookieValue(reg, 'sc_session');
  const csrf = cookieValue(reg, 'sc_csrf');
  assert.ok(session && csrf, 'register issues session + csrf cookies');

  // Same-cookie write with NO token header is rejected.
  const blocked = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: `sc_session=${session}` },
  });
  assert.equal(blocked.status, 403);
  const body = await blocked.json();
  assert.match(body.error, /CSRF/i);

  // The same write with the matching token succeeds.
  const allowed = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: `sc_session=${session}; sc_csrf=${csrf}`, 'X-CSRF-Token': csrf },
  });
  assert.equal(allowed.status, 200);
});

// ---------- Login does not leak account existence ----------
test('login returns one generic error for bad user and bad password', async () => {
  await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'realuser', email: 'real@example.com', password: 'Password1!' }),
  });

  const wrongPassword = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: 'realuser', password: 'WrongPassword1!' }),
  });
  const unknownUser = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: 'ghost', password: 'WrongPassword1!' }),
  });

  assert.equal(wrongPassword.status, 401);
  assert.equal(unknownUser.status, 401);
  const a = await wrongPassword.json();
  const b = await unknownUser.json();
  // Identical wording, so a response can't distinguish "no such user" from "wrong password".
  assert.equal(a.error, b.error);
});

// Reproducible proof that the app's security controls actually fire.
//
// Boots the real Express app against a throwaway database and an in-memory mail
// outbox, then makes live HTTP requests that demonstrate three controls:
//
//   1. Hardening headers + a strict CSP (no 'unsafe-inline' for scripts)
//   2. CSRF protection on cookie-authenticated writes (blocked, then allowed)
//   3. "Verify your email before posting" access control (403, then allowed)
//
// Run it with:  npm run security-demo
//
// Nothing here touches your real data — it uses a temp DB that's deleted on exit.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Env must be set BEFORE importing the app so db.js/mailer.js pick it up.
const tmp = mkdtempSync(join(tmpdir(), 'sc-secdemo-'));
process.env.SC_DB_PATH = join(tmp, 'demo.db');
process.env.SC_AVATARS_DIR = join(tmp, 'avatars');
process.env.JWT_SECRET = 'security-demo-secret';
process.env.SC_DISABLE_RATE_LIMIT = '1';
process.env.SC_DISABLE_EMAIL_DNS = '1';
process.env.SC_MAIL_TRANSPORT = 'memory'; // capture the verification code, don't send

// Posting a rating looks the item up on Deezer; answer that locally so the demo
// works offline.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) =>
  String(url).startsWith('https://api.deezer.com/')
    ? Response.json({ id: 1, title: 'Demo', artist: { name: 'Demo' } })
    : realFetch(url, opts);

const { default: app } = await import('../server/app.js');
const { outbox } = await import('../server/mailer.js');

const server = await new Promise((resolve) => {
  const s = app.listen(0, () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

// --- tiny output helpers ---------------------------------------------------
const line = () => console.log('─'.repeat(66));
const pass = (msg) => console.log(`  ✓ ${msg}`);
function section(n, title) {
  console.log(`\n${n}. ${title}`);
  line();
}

let failures = 0;
function check(cond, msg) {
  if (cond) pass(msg);
  else {
    console.log(`  ✗ FAILED: ${msg}`);
    failures += 1;
  }
}

// Cookie jar so we can act like a browser (send cookies back on writes).
function parseSetCookie(res) {
  const jar = {};
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return jar;
}

async function main() {
  console.log('\nSound-Check — security controls, demonstrated live');
  console.log(`(throwaway server at ${base})`);

  // === 1. Hardening headers + CSP =========================================
  section(1, 'Hardening headers & Content-Security-Policy');
  const headRes = await fetch(`${base}/`);
  const csp = headRes.headers.get('content-security-policy') || '';
  console.log(`  GET /  →  ${headRes.status}`);
  console.log(`  content-security-policy: ${csp.slice(0, 72)}…`);
  console.log(`  x-frame-options:         ${headRes.headers.get('x-frame-options')}`);
  console.log(`  x-content-type-options:  ${headRes.headers.get('x-content-type-options')}`);
  console.log(`  referrer-policy:         ${headRes.headers.get('referrer-policy')}`);
  const scriptSrc = (csp.match(/script-src([^;]*)/) || [, ''])[1];
  check(headRes.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options: DENY (clickjacking blocked)');
  check(headRes.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options: nosniff');
  check(csp.includes("default-src 'self'"), "CSP default-src is 'self'");
  check(csp.includes("object-src 'none'"), "CSP object-src 'none'");
  check(!/'unsafe-inline'/.test(scriptSrc), "script-src has NO 'unsafe-inline' (uses a sha256 hash instead)");
  check(/'sha256-/.test(scriptSrc), 'script-src pins the inline bootstrap by sha256 hash');

  // === 2. CSRF protection on cookie-auth writes ===========================
  section(2, 'CSRF protection (double-submit token)');
  // Register a browser-style session (sets httpOnly session cookie + CSRF cookie).
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'csrfdemo', email: 'csrf@example.com', password: 'Secret1!' }),
  });
  const jar = parseSetCookie(reg);
  const cookieHeader = `sc_session=${jar.sc_session}; sc_csrf=${jar.sc_csrf}`;
  check(reg.status === 201 && !!jar.sc_session, 'registered → httpOnly sc_session cookie issued');

  // A cookie-authenticated write WITHOUT the CSRF header is rejected.
  const noToken = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  const noTokenBody = await noToken.json().catch(() => ({}));
  console.log(`  POST /api/auth/logout  (cookie, no X-CSRF-Token)  →  ${noToken.status} ${JSON.stringify(noTokenBody)}`);
  check(noToken.status === 403, 'write blocked without a CSRF token (403)');

  // The same write WITH the matching token succeeds.
  const withToken = await fetch(`${base}/api/auth/logout`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'X-CSRF-Token': jar.sc_csrf },
  });
  console.log(`  POST /api/auth/logout  (cookie + matching X-CSRF-Token)  →  ${withToken.status}`);
  check(withToken.status === 200, 'same write allowed with the matching token (200)');

  // === 3. Verify-your-email-before-posting access control =================
  section(3, 'Email-verification gate on posting (Broken Access Control)');
  // Fresh, UNVERIFIED account. Use its Bearer token to isolate this from CSRF.
  const signup = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'postdemo', email: 'post@example.com', password: 'Secret1!' }),
  });
  const { token, user } = await signup.json();
  check(user.email_verified === false, 'new account starts email_verified: false');

  const entryBody = JSON.stringify({
    source_id: 'album:1', rating: 5,
  });
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const blocked = await fetch(`${base}/api/entries`, { method: 'POST', headers: auth, body: entryBody });
  const blockedBody = await blocked.json().catch(() => ({}));
  console.log(`  POST /api/entries  (unverified)  →  ${blocked.status} ${JSON.stringify(blockedBody)}`);
  check(blocked.status === 403 && blockedBody.code === 'email_unverified', "posting blocked: 403 code 'email_unverified'");

  // Verify using the code captured in the in-memory outbox, then retry.
  const code = outbox.find((m) => m.to === 'post@example.com')?.code;
  console.log(`  (verification code emailed to the user: ${code})`);
  const verify = await fetch(`${base}/api/auth/verify`, {
    method: 'POST', headers: auth, body: JSON.stringify({ code }),
  });
  const verifyBody = await verify.json();
  check(verify.status === 200 && verifyBody.user.email_verified === true, 'email verified with the code');

  const allowed = await fetch(`${base}/api/entries`, { method: 'POST', headers: auth, body: entryBody });
  console.log(`  POST /api/entries  (after verifying)  →  ${allowed.status}`);
  check(allowed.status === 201, 'same post now succeeds (201)');

  // === 4. Password reset (no account enumeration) =========================
  section(4, 'Password reset — emailed code, no account enumeration');
  const jsonHeaders = { 'Content-Type': 'application/json' };
  const post = (path, payload) =>
    fetch(`${base}${path}`, { method: 'POST', headers: jsonHeaders, body: JSON.stringify(payload) });

  // "Forgot" for a real and a made-up account return the *same* generic response.
  const real = await post('/api/auth/forgot', { login: 'post@example.com' });
  const fake = await post('/api/auth/forgot', { login: 'nobody@nowhere.example' });
  const realBody = await real.json();
  const fakeBody = await fake.json();
  console.log(`  POST /api/auth/forgot  (real account)     →  ${real.status} ${JSON.stringify(realBody)}`);
  console.log(`  POST /api/auth/forgot  (unknown account)  →  ${fake.status} ${JSON.stringify(fakeBody)}`);
  check(
    real.status === 200 && fake.status === 200 && JSON.stringify(realBody) === JSON.stringify(fakeBody),
    'identical response for real vs unknown account (no enumeration)'
  );

  // Reset the real account's password using the emailed code, then prove the swap.
  const resetCode = outbox.filter((m) => m.to === 'post@example.com' && /reset/i.test(m.subject)).pop()?.code;
  console.log(`  (reset code emailed to the user: ${resetCode})`);
  const reset = await post('/api/auth/reset', { login: 'post@example.com', code: resetCode, password: 'Rotated9#' });
  check(reset.status === 200, 'reset accepted with the emailed code (200)');

  const oldLogin = await post('/api/auth/login', { login: 'post@example.com', password: 'Secret1!' });
  const newLogin = await post('/api/auth/login', { login: 'post@example.com', password: 'Rotated9#' });
  console.log(`  POST /api/auth/login  (old password)  →  ${oldLogin.status}`);
  console.log(`  POST /api/auth/login  (new password)  →  ${newLogin.status}`);
  check(oldLogin.status === 401 && newLogin.status === 200, 'old password rejected, new password works');

  // === 5. Session revocation (logout kills the token, not just the cookie) =
  section(5, 'Server-side session revocation');
  const reg2 = await post('/api/auth/register', {
    username: 'revokedemo', email: 'revoke@example.com', password: 'Secret1!',
  });
  const revokeToken = (await reg2.json()).token;
  const bearer = { Authorization: `Bearer ${revokeToken}` };

  const meBefore = await fetch(`${base}/api/auth/me`, { headers: bearer });
  console.log(`  GET  /api/auth/me     (before logout)  →  ${meBefore.status}`);
  check(meBefore.status === 200, 'token works before logout');

  const loggedOut = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: bearer });
  const meAfter = await fetch(`${base}/api/auth/me`, { headers: bearer });
  console.log(`  POST /api/auth/logout                  →  ${loggedOut.status}`);
  console.log(`  GET  /api/auth/me     (same token)     →  ${meAfter.status}`);
  check(loggedOut.status === 200 && meAfter.status === 401, 'the SAME token is dead after logout (revoked, not just un-cookied)');

  // === 6. Per-account login lockout =======================================
  section(6, 'Per-account login lockout (brute-force defense)');
  await post('/api/auth/register', { username: 'lockdemo', email: 'lock@example.com', password: 'Secret1!' });
  let statuses = [];
  for (let i = 0; i < 5; i++) {
    const r = await post('/api/auth/login', { login: 'lock@example.com', password: 'WrongPass9#' });
    statuses.push(r.status);
  }
  console.log(`  5× POST /api/auth/login  (wrong password)  →  [${statuses.join(', ')}]`);
  const lockedOut = await post('/api/auth/login', { login: 'lock@example.com', password: 'Secret1!' });
  console.log(`  POST /api/auth/login  (CORRECT password now)  →  ${lockedOut.status} (Retry-After: ${lockedOut.headers.get('retry-after')}s)`);
  check(lockedOut.status === 429, 'account locked after 5 failures — even the correct password is refused (429)');

  // --- summary -------------------------------------------------------------
  console.log('');
  line();
  if (failures === 0) console.log('  ALL CONTROLS VERIFIED ✓');
  else console.log(`  ${failures} CHECK(S) FAILED ✗`);
  line();
  return failures;
}

let exitCode = 0;
try {
  exitCode = (await main()) > 0 ? 1 : 0;
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  server.close();
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
process.exit(exitCode);

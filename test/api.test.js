import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A 1x1 transparent PNG as a data URL, for avatar-upload tests.
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// A stand-in for the Deezer API, so no test touches the network. It knows the
// items in `catalog`; albumBody() below adds the ones it describes.
const catalog = {}; // source_id -> { title, artist, release_date }
const deezer = { down: false, calls: [] };
function fakeDeezer(path) {
  deezer.calls.push(path);
  if (deezer.down) return new Response('', { status: 503 });
  const [, type, id] = /^\/(album|track)\/(\d+)$/.exec(path) || [];
  if (type) {
    const item = catalog[`${type}:${id}`];
    if (!item) return Response.json({ error: { type: 'DataException', message: 'no data', code: 800 } });
    return Response.json({ id, title: item.title, artist: { id: 1, name: item.artist }, release_date: item.release_date });
  }
  if (path.startsWith('/chart/')) {
    const limit = Number(/limit=(\d+)/.exec(path)[1]);
    return Response.json({ data: Array.from({ length: limit }, (_, i) => ({ id: 90000 + i })) });
  }
  if (path.startsWith('/search/album')) {
    return Response.json({ data: [{ id: 5, title: 'Discovery', record_type: 'album', artist: { id: 27, name: 'Daft Punk' } }] });
  }
  if (path.startsWith('/search/artist')) return Response.json({ data: [{ id: 1, name: 'Seed' }] });
  if (path.includes('/related')) return Response.json({ data: [{ id: 2, name: 'Neighbour' }] });
  if (path.startsWith('/artist/2/albums')) return Response.json({ data: [{ id: 95000, title: 'Try This' }] });
  return Response.json({ data: [] });
}

let server;
let db;
let base;
let tmp;

before(async () => {
  // Isolate all persistent state in a throwaway directory.
  tmp = mkdtempSync(join(tmpdir(), 'sound-check-test-'));
  process.env.SC_DB_PATH = join(tmp, 'test.db');
  process.env.SC_AVATARS_DIR = join(tmp, 'avatars');
  process.env.JWT_SECRET = 'test-secret';
  process.env.SC_DISABLE_RATE_LIMIT = '1'; // suite fires many requests from one IP
  process.env.SC_DISABLE_EMAIL_DNS = '1'; // don't do DNS lookups during tests
  process.env.SC_MAIL_TRANSPORT = 'memory'; // capture emails instead of sending them

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) =>
    String(url).startsWith('https://api.deezer.com')
      ? fakeDeezer(String(url).slice('https://api.deezer.com'.length))
      : realFetch(url, opts);

  // Import AFTER env is set so db.js/auth.js pick up the temp paths.
  const { default: app } = await import('../server/app.js');
  ({ default: db } = await import('../server/db.js'));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  // Close the DB handle first, or Windows won't let us delete the file.
  db?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* best-effort: the OS reclaims the temp dir anyway */
  }
});

// ---------- helpers ----------
async function req(method, path, { token, body, headers: extra } = {}) {
  const headers = { ...extra };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

let seq = 0;
async function makeUser({ verified = true } = {}) {
  const username = `u${Date.now().toString(36)}${seq++}`;
  const r = await req('POST', '/api/auth/register', {
    body: { username, email: `${username}@example.com`, password: 'Secret1!' },
  });
  assert.equal(r.status, 201, `register ${username}: ${JSON.stringify(r.body)}`);
  const user = { username, token: r.body.token, id: r.body.user.id };
  // Most tests need a user who can post, so verify by default via the emailed code.
  if (verified) {
    const code = await verificationCodeFor(username);
    const v = await req('POST', '/api/auth/verify', { token: user.token, body: { code } });
    assert.equal(v.status, 200, `verify ${username}: ${JSON.stringify(v.body)}`);
  }
  return user;
}

async function verificationCodeFor(username) {
  const { outbox } = await import('../server/mailer.js');
  const msg = outbox.filter((m) => m.to === `${username}@example.com`).pop();
  return msg ? msg.code : null;
}

// The most recent *password-reset* code emailed to a user (distinct from the
// verification code, which shares the outbox — so filter on the subject).
async function resetCodeFor(email) {
  const { outbox } = await import('../server/mailer.js');
  const msg = outbox.filter((m) => m.to === email && /reset/i.test(m.subject)).pop();
  return msg ? msg.code : null;
}

// A rating to post for an item, which is also added to the fake catalog. (The
// server takes the title and artist from the catalog, not from the request.)
function albumBody(source_id, { title = 'Test Album', artist = 'Testers', ...overrides } = {}) {
  catalog[source_id] = { title, artist };
  return { source_id, rating: 4, ...overrides };
}

// ---------- auth ----------
test('health check responds', async () => {
  const r = await req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
});

test('register returns a token and public user without password', async () => {
  const u = await makeUser();
  assert.ok(u.token);
  const me = await req('GET', '/api/auth/me', { token: u.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.username, u.username);
  assert.equal(me.body.user.password_hash, undefined);
});

test('register rejects bad input', async () => {
  const short = await req('POST', '/api/auth/register', {
    body: { username: 'ok', email: 'a@b.com', password: 'Secret1!' },
  });
  assert.equal(short.status, 400); // username too short
  const badEmail = await req('POST', '/api/auth/register', {
    body: { username: 'gooduser', email: 'not-an-email', password: 'Secret1!' },
  });
  assert.equal(badEmail.status, 400); // malformed email
});

test('register enforces password strength (length, capital, special char)', async () => {
  const who = { username: 'pwtester', email: 'pw@example.com' };
  const tooShort = await req('POST', '/api/auth/register', { body: { ...who, password: 'Ab1!' } });
  assert.equal(tooShort.status, 400);
  assert.match(tooShort.body.error, /8 characters/);

  const noCapital = await req('POST', '/api/auth/register', { body: { ...who, password: 'lowercase1!' } });
  assert.equal(noCapital.status, 400);
  assert.match(noCapital.body.error, /capital/i);

  const noSpecial = await req('POST', '/api/auth/register', { body: { ...who, password: 'NoSpecial1' } });
  assert.equal(noSpecial.status, 400);
  assert.match(noSpecial.body.error, /special/i);

  // A password meeting every rule is accepted.
  const ok = await req('POST', '/api/auth/register', { body: { ...who, password: 'GoodPass1!' } });
  assert.equal(ok.status, 201);
});

test('login works and rejects wrong password', async () => {
  const u = await makeUser();
  const ok = await req('POST', '/api/auth/login', {
    body: { login: u.username, password: 'Secret1!' },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  const bad = await req('POST', '/api/auth/login', {
    body: { login: u.username, password: 'wrong' },
  });
  assert.equal(bad.status, 401);
});

test('repeated failed logins lock the account (per-account lockout)', async () => {
  const u = await makeUser();
  // Free attempts (1–4) are rejected with 401 but don't lock yet.
  for (let i = 0; i < 4; i++) {
    const r = await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Wrong1!' } });
    assert.equal(r.status, 401);
  }
  // The 5th failure trips the lockout window.
  const trip = await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Wrong1!' } });
  assert.equal(trip.status, 401);

  // Now locked: even the CORRECT password is refused with 429 + Retry-After.
  const locked = await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } });
  assert.equal(locked.status, 429);
});

test('a successful login clears the failed-attempt counter', async () => {
  const u = await makeUser();
  // A few failures, but a success in between resets the count so it never locks.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 4; i++) {
      await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Wrong1!' } });
    }
    const ok = await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } });
    assert.equal(ok.status, 200);
  }
});

test('password reset lifts an active login lockout', async () => {
  const u = await makeUser();
  const email = `${u.username}@example.com`;
  for (let i = 0; i < 5; i++) {
    await req('POST', '/api/auth/login', { body: { login: email, password: 'Wrong1!' } });
  }
  assert.equal((await req('POST', '/api/auth/login', { body: { login: email, password: 'Secret1!' } })).status, 429);

  await req('POST', '/api/auth/forgot', { body: { login: email } });
  const code = await resetCodeFor(email);
  await req('POST', '/api/auth/reset', { body: { login: email, code, password: 'Brand2New!' } });

  // The reset cleared the lockout, so the new password logs in immediately.
  const after = await req('POST', '/api/auth/login', { body: { login: email, password: 'Brand2New!' } });
  assert.equal(after.status, 200);
});

test('protected routes reject missing/invalid tokens', async () => {
  const noToken = await req('POST', '/api/entries', { body: albumBody('album:1') });
  assert.equal(noToken.status, 401);
  const badToken = await req('GET', '/api/auth/me', { token: 'not-a-jwt' });
  assert.equal(badToken.status, 401);
});

test('malformed JSON body gets a clean 400, not an HTML 500', async () => {
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{ not valid json',
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.error);
});

// ---------- security: headers, cookies, CSRF ----------
test('responses carry hardening headers and a content security policy', async () => {
  const res = await fetch(base + '/api/health');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  // The one inline <script> is allowed by hash, never via 'unsafe-inline'.
  assert.match(csp, /script-src[^;]*'sha256-/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
});

test('login sets an httpOnly session cookie plus a readable CSRF token', async () => {
  const u = await makeUser();
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: u.username, password: 'Secret1!' }),
  });
  assert.equal(res.status, 200);
  const cookies = res.headers.getSetCookie();
  const session = cookies.find((c) => c.startsWith('sc_session='));
  const csrf = cookies.find((c) => c.startsWith('sc_csrf='));
  assert.ok(session, 'session cookie is set');
  assert.match(session, /HttpOnly/i); // not reachable from JS → XSS can't steal it
  assert.ok(csrf, 'csrf cookie is set');
  assert.doesNotMatch(csrf, /HttpOnly/i); // must be readable so the SPA can echo it
});

test('CSRF: cookie-authenticated writes are blocked without the token, allowed with it', async () => {
  const u = await makeUser();
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ login: u.username, password: 'Secret1!' }),
  });
  const jar = {};
  for (const c of login.headers.getSetCookie()) {
    const pair = c.split(';')[0];
    const i = pair.indexOf('=');
    jar[pair.slice(0, i)] = pair.slice(i + 1);
  }
  const cookieHeader = `sc_session=${jar.sc_session}; sc_csrf=${jar.sc_csrf}`;

  // Forged request: rides the session cookie but omits the CSRF header → 403.
  const forged = await fetch(base + '/api/lists', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({ title: 'CSRF attempt' }),
  });
  assert.equal(forged.status, 403);

  // Legit request from our own page: includes the matching token → succeeds.
  const ok = await fetch(base + '/api/lists', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookieHeader,
      'X-CSRF-Token': jar.sc_csrf,
    },
    body: JSON.stringify({ title: 'My list' }),
  });
  assert.equal(ok.status, 201);
});

test('Bearer-token API clients are exempt from CSRF (not cookie-borne)', async () => {
  const u = await makeUser();
  // No cookie, just the Authorization header — no CSRF token needed.
  const r = await req('POST', '/api/lists', { token: u.token, body: { title: 'API list' } });
  assert.equal(r.status, 201);
});

test('logout clears the session cookie', async () => {
  const res = await fetch(base + '/api/auth/logout', { method: 'POST' });
  assert.equal(res.status, 200);
  const cleared = res.headers.getSetCookie().find((c) => c.startsWith('sc_session='));
  assert.ok(cleared, 'a Set-Cookie clearing the session is sent');
  assert.match(cleared, /sc_session=;|Expires=Thu, 01 Jan 1970/i);
});

test('logout revokes the token server-side (not just the cookie)', async () => {
  const u = await makeUser();
  // The token works...
  const before = await req('GET', '/api/auth/me', { token: u.token });
  assert.equal(before.status, 200);
  // ...until we log out, after which the *same* token is dead.
  const out = await req('POST', '/api/auth/logout', { token: u.token });
  assert.equal(out.status, 200);
  const after = await req('GET', '/api/auth/me', { token: u.token });
  assert.equal(after.status, 401);
});

test('password reset revokes all existing sessions', async () => {
  const u = await makeUser();
  const email = `${u.username}@example.com`;
  assert.equal((await req('GET', '/api/auth/me', { token: u.token })).status, 200);

  await req('POST', '/api/auth/forgot', { body: { login: email } });
  const code = await resetCodeFor(email);
  const reset = await req('POST', '/api/auth/reset', {
    body: { login: email, code, password: 'Brand2New!' },
  });
  assert.equal(reset.status, 200);

  // The token issued before the reset no longer works — every device is signed out.
  const after = await req('GET', '/api/auth/me', { token: u.token });
  assert.equal(after.status, 401);
});

// ---------- account security: change password + session management ----------

// A JWT's session id ("jti") is its middle segment's `jti` claim; decode without
// verifying so a test can target a specific session for revocation.
function jtiOf(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).jti;
}

test('changing the password updates it and signs out other sessions', async () => {
  const u = await makeUser();
  // A second sign-in opens a second session (token B) for the same account.
  const tokenB = (await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } })).body.token;
  assert.ok(tokenB);

  // Change the password from the original session (token A).
  const change = await req('POST', '/api/auth/password', {
    token: u.token,
    body: { current: 'Secret1!', password: 'Newpass1!' },
  });
  assert.equal(change.status, 200);

  // The acting session (A) survives; the other session (B) is revoked.
  assert.equal((await req('GET', '/api/auth/me', { token: u.token })).status, 200);
  assert.equal((await req('GET', '/api/auth/me', { token: tokenB })).status, 401);

  // The new password logs in; the old one no longer does.
  assert.equal((await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Newpass1!' } })).status, 200);
  assert.equal((await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } })).status, 401);
});

test('changing the password validates the current password and new strength', async () => {
  const u = await makeUser();
  // Wrong current password → 401.
  assert.equal((await req('POST', '/api/auth/password', { token: u.token, body: { current: 'Wrong1!', password: 'Newpass1!' } })).status, 401);
  // Weak new password → 400.
  assert.equal((await req('POST', '/api/auth/password', { token: u.token, body: { current: 'Secret1!', password: 'weak' } })).status, 400);
  // Reusing the current password → 400.
  assert.equal((await req('POST', '/api/auth/password', { token: u.token, body: { current: 'Secret1!', password: 'Secret1!' } })).status, 400);
  // None of that changed anything — the original password still works.
  assert.equal((await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } })).status, 200);
});

test('active sessions can be listed, revoked individually, and cleared in bulk', async () => {
  const u = await makeUser();
  const b = (await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } })).body.token;
  const c = (await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } })).body.token;

  // Three live sessions: A (register), B, C. Listing from A flags exactly one current.
  const list = await req('GET', '/api/auth/sessions', { token: u.token });
  assert.equal(list.status, 200);
  assert.equal(list.body.sessions.length, 3);
  assert.equal(list.body.sessions.filter((s) => s.current).length, 1);
  assert.equal(list.body.sessions.find((s) => s.current).id, jtiOf(u.token));

  // Revoke session B by id (from A): B dies, C is untouched.
  const del = await req('DELETE', `/api/auth/sessions/${jtiOf(b)}`, { token: u.token });
  assert.equal(del.status, 200);
  assert.equal(del.body.revoked, 1);
  assert.equal((await req('GET', '/api/auth/me', { token: b })).status, 401);
  assert.equal((await req('GET', '/api/auth/me', { token: c })).status, 200);

  // "Log out others" from A revokes C too, leaving only A.
  const others = await req('POST', '/api/auth/logout-others', { token: u.token });
  assert.equal(others.status, 200);
  assert.equal((await req('GET', '/api/auth/me', { token: c })).status, 401);
  assert.equal((await req('GET', '/api/auth/me', { token: u.token })).status, 200);
  assert.equal((await req('GET', '/api/auth/sessions', { token: u.token })).body.sessions.length, 1);
});

test('one user cannot revoke another user’s session', async () => {
  const a = await makeUser();
  const b = await makeUser();
  // b tries to delete a's session by id — scoped by user_id, so nothing is revoked.
  const del = await req('DELETE', `/api/auth/sessions/${jtiOf(a.token)}`, { token: b.token });
  assert.equal(del.status, 200);
  assert.equal(del.body.revoked, 0);
  assert.equal((await req('GET', '/api/auth/me', { token: a.token })).status, 200);
});

test('session management requires authentication', async () => {
  assert.equal((await req('GET', '/api/auth/sessions')).status, 401);
  assert.equal((await req('POST', '/api/auth/logout-others')).status, 401);
  assert.equal((await req('POST', '/api/auth/password', { body: { current: 'x', password: 'Newpass1!' } })).status, 401);
});

test('email validation: format check + DNS deliverability (with fake resolver)', async () => {
  const { isValidEmailFormat, emailDomainDeliverable } = await import('../server/email.js');

  assert.equal(isValidEmailFormat('user@example.com'), true);
  assert.equal(isValidEmailFormat('not-an-email'), false);
  assert.equal(isValidEmailFormat('missing@domain'), false); // no dotted domain
  assert.equal(isValidEmailFormat('a@b.co'), true);

  // Exercise the DNS path with an injected resolver so it never hits the network.
  const prev = process.env.SC_DISABLE_EMAIL_DNS;
  process.env.SC_DISABLE_EMAIL_DNS = '0';
  try {
    const hasMx = { resolveMx: async () => [{ exchange: 'mx.example.com', priority: 10 }], resolve: async () => [] };
    assert.equal(await emailDomainDeliverable('user@example.com', hasMx), true);

    // No MX but a plain host record still means mail can be delivered.
    const enodata = Object.assign(new Error('no data'), { code: 'ENODATA' });
    const aOnly = { resolveMx: async () => { throw enodata; }, resolve: async () => ['93.184.216.34'] };
    assert.equal(await emailDomainDeliverable('user@example.com', aOnly), true);

    // Nonexistent domain: both lookups say "no such domain" → invalid.
    const nxdomain = Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    const dead = { resolveMx: async () => { throw nxdomain; }, resolve: async () => { throw nxdomain; } };
    assert.equal(await emailDomainDeliverable('user@totally-not-real-domain.invalid', dead), false);

    // Resolver outage (unknown error) fails open so real users aren't blocked.
    const outage = { resolveMx: async () => { throw new Error('ETIMEOUT'); }, resolve: async () => { throw new Error('ETIMEOUT'); } };
    assert.equal(await emailDomainDeliverable('user@example.com', outage), true);
  } finally {
    process.env.SC_DISABLE_EMAIL_DNS = prev;
  }
});

// ---------- email verification (6-digit code) ----------
test('signup emails a 6-digit code; new accounts start unverified', async () => {
  const u = await makeUser({ verified: false });
  const me = await req('GET', '/api/auth/me', { token: u.token });
  assert.equal(me.body.user.email_verified, false);
  const code = await verificationCodeFor(u.username);
  assert.match(String(code), /^\d{6}$/);
});

test('verify: wrong code is rejected, correct code verifies the account', async () => {
  const u = await makeUser({ verified: false });
  const code = await verificationCodeFor(u.username);
  const wrong = code === '000000' ? '111111' : '000000';

  const bad = await req('POST', '/api/auth/verify', { token: u.token, body: { code: wrong } });
  assert.equal(bad.status, 400);

  const ok = await req('POST', '/api/auth/verify', { token: u.token, body: { code } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.email_verified, true);

  const me = await req('GET', '/api/auth/me', { token: u.token });
  assert.equal(me.body.user.email_verified, true);
});

test('verify: too many wrong attempts burns the code (429)', async () => {
  const u = await makeUser({ verified: false });
  const code = await verificationCodeFor(u.username);
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    await req('POST', '/api/auth/verify', { token: u.token, body: { code: wrong } });
  }
  const locked = await req('POST', '/api/auth/verify', { token: u.token, body: { code: wrong } });
  assert.equal(locked.status, 429);
});

test('verify/resend issues a fresh working code', async () => {
  const u = await makeUser({ verified: false });
  const r = await req('POST', '/api/auth/verify/resend', { token: u.token });
  assert.equal(r.status, 200);
  const fresh = await verificationCodeFor(u.username);
  const ok = await req('POST', '/api/auth/verify', { token: u.token, body: { code: fresh } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.user.email_verified, true);
});

test('unverified users cannot post until they verify their email', async () => {
  const u = await makeUser({ verified: false });

  // Every content-write endpoint should refuse with a 403 + machine-readable code.
  const rate = await req('POST', '/api/entries', { token: u.token, body: albumBody('album:950') });
  assert.equal(rate.status, 403);
  assert.equal(rate.body.code, 'email_unverified');

  const list = await req('POST', '/api/lists', { token: u.token, body: { title: 'Nope' } });
  assert.equal(list.status, 403);

  // After verifying, the same request goes through.
  const code = await verificationCodeFor(u.username);
  await req('POST', '/api/auth/verify', { token: u.token, body: { code } });
  const ok = await req('POST', '/api/entries', { token: u.token, body: albumBody('album:950') });
  assert.equal(ok.status, 201);
});

test('password reset: forgot emails a code, reset sets a new password', async () => {
  const u = await makeUser();
  const email = `${u.username}@example.com`;

  const forgot = await req('POST', '/api/auth/forgot', { body: { login: email } });
  assert.equal(forgot.status, 200);
  assert.equal(forgot.body.ok, true);

  const code = await resetCodeFor(email);
  assert.match(String(code), /^\d{6}$/);

  const reset = await req('POST', '/api/auth/reset', {
    body: { login: email, code, password: 'Brand2New!' },
  });
  assert.equal(reset.status, 200);

  // Old password no longer works; the new one does.
  const oldLogin = await req('POST', '/api/auth/login', { body: { login: email, password: 'Secret1!' } });
  assert.equal(oldLogin.status, 401);
  const newLogin = await req('POST', '/api/auth/login', { body: { login: email, password: 'Brand2New!' } });
  assert.equal(newLogin.status, 200);
});

test('password reset: forgot never reveals whether an account exists', async () => {
  const r = await req('POST', '/api/auth/forgot', { body: { login: 'nobody@nowhere.example' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
});

test('password reset: a wrong code is rejected and does not change the password', async () => {
  const u = await makeUser();
  const email = `${u.username}@example.com`;
  await req('POST', '/api/auth/forgot', { body: { login: email } });
  const code = await resetCodeFor(email);
  const wrong = code === '000000' ? '111111' : '000000';

  const bad = await req('POST', '/api/auth/reset', {
    body: { login: email, code: wrong, password: 'Brand2New!' },
  });
  assert.equal(bad.status, 400);

  // Original password still valid.
  const login = await req('POST', '/api/auth/login', { body: { login: email, password: 'Secret1!' } });
  assert.equal(login.status, 200);
});

test('password reset: too many wrong attempts lock the code (429)', async () => {
  const u = await makeUser();
  const email = `${u.username}@example.com`;
  await req('POST', '/api/auth/forgot', { body: { login: email } });
  const code = await resetCodeFor(email);
  const wrong = code === '000000' ? '111111' : '000000';

  for (let i = 0; i < 5; i++) {
    await req('POST', '/api/auth/reset', { body: { login: email, code: wrong, password: 'Brand2New!' } });
  }
  const locked = await req('POST', '/api/auth/reset', {
    body: { login: email, code, password: 'Brand2New!' },
  });
  assert.equal(locked.status, 429);
});

test('password reset: enforces password strength on the new password', async () => {
  const u = await makeUser();
  const email = `${u.username}@example.com`;
  await req('POST', '/api/auth/forgot', { body: { login: email } });
  const code = await resetCodeFor(email);

  const weak = await req('POST', '/api/auth/reset', {
    body: { login: email, code, password: 'short' },
  });
  assert.equal(weak.status, 400);
  assert.match(weak.body.error, /8 characters|capital|special/);
});

// ---------- entries (ratings) ----------
test('rating upserts in place and validates', async () => {
  const u = await makeUser();
  const sid = 'album:100';
  const create = await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody(sid, { rating: 4, review: 'first' }),
  });
  assert.equal(create.status, 201);

  // Re-rating the same source updates rather than duplicating.
  const update = await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody(sid, { rating: 5, review: 'changed my mind' }),
  });
  assert.equal(update.status, 201);

  const log = await req('GET', '/api/entries', { token: u.token });
  assert.equal(log.body.entries.length, 1);
  assert.equal(log.body.entries[0].rating, 5);
  assert.equal(log.body.stats.count, 1);
  assert.equal(log.body.stats.average, 5);

  const invalid = await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody(sid, { rating: 3.3 }),
  });
  assert.equal(invalid.status, 400); // not a half-star step
});

test('by-source lookup and delete ownership', async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const sid = 'album:101';
  const created = await req('POST', '/api/entries', { token: owner.token, body: albumBody(sid) });
  const entryId = created.body.entry.id;

  const found = await req('GET', `/api/entries/by-source/${encodeURIComponent(sid)}`, {
    token: owner.token,
  });
  assert.equal(found.body.entry.source_id, sid);

  // Someone else can't delete it.
  const forbidden = await req('DELETE', `/api/entries/${entryId}`, { token: other.token });
  assert.equal(forbidden.status, 404);

  const removed = await req('DELETE', `/api/entries/${entryId}`, { token: owner.token });
  assert.equal(removed.status, 200);
});

// ---------- stats ----------
test('stats summarize the user’s own log', async () => {
  const u = await makeUser();
  await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody('album:200', { artist: 'Radiohead', rating: 5 }),
  });
  await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody('album:201', { artist: 'Radiohead', rating: 4 }),
  });
  await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody('track:300', { artist: 'Aphex Twin', rating: 3 }),
  });

  const res = await req('GET', '/api/stats', { token: u.token });
  assert.equal(res.status, 200);
  assert.equal(res.body.stats.count, 3);
  assert.equal(res.body.stats.albums, 2);
  assert.equal(res.body.stats.tracks, 1);

  // Full half-star scale is always present (5.0 → 0.5 = 10 buckets), zero-filled.
  assert.equal(res.body.distribution.length, 10);
  const bucket = (r) => res.body.distribution.find((d) => d.rating === r).count;
  assert.equal(bucket(5), 1);
  assert.equal(bucket(4), 1);
  assert.equal(bucket(3), 1);
  assert.equal(bucket(4.5), 0);

  // Radiohead (2 ratings) outranks Aphex Twin (1) in the most-rated list.
  assert.equal(res.body.topArtists[0].artist, 'Radiohead');
  assert.equal(res.body.topArtists[0].count, 2);

  // Trailing 12 months, and this month reflects the three fresh ratings.
  assert.equal(res.body.byMonth.length, 12);
  assert.equal(res.body.byMonth[11].count, 3);
});

test('stats require authentication', async () => {
  const res = await req('GET', '/api/stats', {});
  assert.equal(res.status, 401);
});

// ---------- tags + log search/filter ----------
test('entries store normalized tags and echo them back', async () => {
  const u = await makeUser();
  const saved = await req('POST', '/api/entries', {
    token: u.token,
    // Mixed case, dupes, blanks, and extra whitespace — all normalized server-side.
    body: albumBody('album:900', { tags: ['Rock', 'rock ', '  Chill  ', '', 'MOODY'] }),
  });
  assert.equal(saved.status, 201);
  assert.deepEqual(saved.body.entry.tags, ['chill', 'moody', 'rock']); // deduped, lowercased, sorted

  // The tags round-trip on the by-source read too.
  const read = await req('GET', '/api/entries/by-source/album:900', { token: u.token });
  assert.deepEqual(read.body.entry.tags, ['chill', 'moody', 'rock']);

  // Re-saving with a new tag set replaces the old one (not merge/append).
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:900', { tags: ['jazz'] }) });
  const again = await req('GET', '/api/entries/by-source/album:900', { token: u.token });
  assert.deepEqual(again.body.entry.tags, ['jazz']);
});

test('the log can be filtered by tag and searched by text', async () => {
  const u = await makeUser();
  await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody('album:910', { title: 'Kid A', artist: 'Radiohead', tags: ['electronic'] }),
  });
  await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody('album:911', { title: 'In Rainbows', artist: 'Radiohead', tags: ['rock'] }),
  });
  await req('POST', '/api/entries', {
    token: u.token,
    body: albumBody('track:912', { title: 'Windowlicker', artist: 'Aphex Twin', tags: ['electronic'] }),
  });

  // Tag filter: only the two 'electronic' entries.
  const byTag = await req('GET', '/api/entries?tag=electronic', { token: u.token });
  assert.equal(byTag.body.entries.length, 2);
  assert.ok(byTag.body.entries.every((e) => e.tags.includes('electronic')));

  // Text search matches the artist across both Radiohead entries…
  const byArtist = await req('GET', '/api/entries?q=radiohead', { token: u.token });
  assert.equal(byArtist.body.entries.length, 2);
  // …and a title search narrows to one.
  const byTitle = await req('GET', '/api/entries?q=windowlicker', { token: u.token });
  assert.equal(byTitle.body.entries.length, 1);
  assert.equal(byTitle.body.entries[0].source_id, 'track:912');

  // Combined tag + type filter.
  const tracks = await req('GET', '/api/entries?tag=electronic&type=track', { token: u.token });
  assert.equal(tracks.body.entries.length, 1);
  assert.equal(tracks.body.entries[0].item_type, 'track');

  // The response carries the user's distinct tags with counts for the filter UI.
  const all = await req('GET', '/api/entries', { token: u.token });
  const tagMap = Object.fromEntries(all.body.tags.map((t) => [t.tag, t.count]));
  assert.equal(tagMap.electronic, 2);
  assert.equal(tagMap.rock, 1);

  // A LIKE wildcard in the query is treated literally, not as "match anything".
  const literal = await req('GET', '/api/entries?q=%25', { token: u.token });
  assert.equal(literal.body.entries.length, 0);
});

test('stats surface the most-used tags', async () => {
  const u = await makeUser();
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:920', { rating: 5, tags: ['rock'] }) });
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:921', { rating: 4, tags: ['rock'] }) });
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:922', { rating: 3, tags: ['jazz'] }) });

  const res = await req('GET', '/api/stats', { token: u.token });
  assert.equal(res.body.topTags[0].tag, 'rock');
  assert.equal(res.body.topTags[0].count, 2);
  assert.equal(res.body.topTags[0].average, 4.5);
});

// ---------- favorites ----------
test('favorites replace, cap at 5, and de-duplicate', async () => {
  const u = await makeUser();
  const items = Array.from({ length: 7 }, (_, i) => ({
    source_id: `album:${200 + i}`,
    title: `Album ${i}`,
    artist: 'Testers',
  }));
  // Add a duplicate of the first to prove de-dup.
  items.push({ source_id: 'album:200', title: 'Album 0 dup', artist: 'Testers' });

  const saved = await req('PUT', '/api/favorites', {
    token: u.token,
    body: { item_type: 'album', items },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.favorites.albums.length, 5); // capped
  assert.deepEqual(
    saved.body.favorites.albums.map((f) => f.position),
    [1, 2, 3, 4, 5]
  );
  // First five uniques, in order.
  assert.equal(saved.body.favorites.albums[0].source_id, 'album:200');
  assert.equal(saved.body.favorites.albums[4].source_id, 'album:204');
});

// ---------- follows ----------
test('follow / unfollow updates counts and rejects self-follow', async () => {
  const a = await makeUser();
  const b = await makeUser();

  const self = await req('POST', `/api/users/${a.username}/follow`, { token: a.token });
  assert.equal(self.status, 400);

  const follow = await req('POST', `/api/users/${b.username}/follow`, { token: a.token });
  assert.equal(follow.status, 201);
  assert.equal(follow.body.isFollowing, true);
  assert.equal(follow.body.followers, 1);

  const bProfile = await req('GET', `/api/users/${b.username}`, { token: a.token });
  assert.equal(bProfile.body.followers, 1);
  assert.equal(bProfile.body.isFollowing, true);

  const unfollow = await req('DELETE', `/api/users/${b.username}/follow`, { token: a.token });
  assert.equal(unfollow.body.isFollowing, false);
  assert.equal(unfollow.body.followers, 0);
});

// ---------- likes ----------
test('likes toggle and surface in the feed', async () => {
  const author = await makeUser();
  const liker = await makeUser();
  const created = await req('POST', '/api/entries', {
    token: author.token,
    body: albumBody('album:300', { review: 'likeable' }),
  });
  const entryId = created.body.entry.id;

  const like = await req('POST', `/api/entries/${entryId}/like`, { token: liker.token });
  assert.equal(like.status, 201);
  assert.equal(like.body.likeCount, 1);

  const feed = await req('GET', '/api/feed', { token: liker.token });
  const row = feed.body.entries.find((e) => e.id === entryId);
  assert.ok(row);
  assert.equal(row.like_count, 1);
  assert.equal(!!row.liked_by_me, true);

  const unlike = await req('DELETE', `/api/entries/${entryId}/like`, { token: liker.token });
  assert.equal(unlike.body.likeCount, 0);
});

// ---------- comments ----------
test('comments create, list, delete-ownership, and show on commenter profile', async () => {
  const author = await makeUser();
  const commenter = await makeUser();
  const created = await req('POST', '/api/entries', {
    token: author.token,
    body: albumBody('album:400', { title: 'Commented Album' }),
  });
  const entryId = created.body.entry.id;

  const empty = await req('POST', `/api/entries/${entryId}/comments`, {
    token: commenter.token,
    body: { body: '   ' },
  });
  assert.equal(empty.status, 400);

  const posted = await req('POST', `/api/entries/${entryId}/comments`, {
    token: commenter.token,
    body: { body: 'Great record' },
  });
  assert.equal(posted.status, 201);
  const commentId = posted.body.comment.id;

  const list = await req('GET', `/api/entries/${entryId}/comments`);
  assert.equal(list.body.comments.length, 1);
  assert.equal(list.body.comments[0].body, 'Great record');

  // The comment shows up on the commenter's own profile, with context.
  const profile = await req('GET', `/api/users/${commenter.username}`);
  assert.equal(profile.body.comments.length, 1);
  assert.equal(profile.body.comments[0].title, 'Commented Album');
  assert.equal(profile.body.comments[0].entry_username, author.username);

  // Author can't delete someone else's comment; commenter can.
  const forbidden = await req('DELETE', `/api/comments/${commentId}`, { token: author.token });
  assert.equal(forbidden.status, 404);
  const removed = await req('DELETE', `/api/comments/${commentId}`, { token: commenter.token });
  assert.equal(removed.status, 200);
});

// ---------- notifications ----------
test('notifications fire for follow/comment/like, never for your own actions', async () => {
  const owner = await makeUser();
  const actor = await makeUser();

  const created = await req('POST', '/api/entries', {
    token: owner.token,
    body: albumBody('album:900', { title: 'Notif Album' }),
  });
  const entryId = created.body.entry.id;

  await req('POST', `/api/users/${owner.username}/follow`, { token: actor.token });
  await req('POST', `/api/entries/${entryId}/comments`, { token: actor.token, body: { body: 'nice' } });
  await req('POST', `/api/entries/${entryId}/like`, { token: actor.token });

  const list = await req('GET', '/api/notifications', { token: owner.token });
  assert.equal(list.body.notifications.length, 3);
  assert.equal(list.body.unread, 3);
  assert.deepEqual(list.body.notifications.map((n) => n.type).sort(), ['comment', 'follow', 'like']);

  const comment = list.body.notifications.find((n) => n.type === 'comment');
  assert.equal(comment.actor_username, actor.username);
  assert.equal(comment.title, 'Notif Album'); // context is joined in

  // The actor gets nothing from their own activity.
  const actorList = await req('GET', '/api/notifications', { token: actor.token });
  assert.equal(actorList.body.notifications.length, 0);

  // Acting on your own rating creates no notification.
  await req('POST', `/api/entries/${entryId}/comments`, { token: owner.token, body: { body: 'self' } });
  await req('POST', `/api/entries/${entryId}/like`, { token: owner.token });
  const unchanged = await req('GET', '/api/notifications', { token: owner.token });
  assert.equal(unchanged.body.notifications.length, 3);

  // Marking read zeroes the unread count.
  await req('POST', '/api/notifications/read', { token: owner.token });
  const after = await req('GET', '/api/notifications/unread-count', { token: owner.token });
  assert.equal(after.body.unread, 0);
});

test('notifications can be dismissed individually and cleared all at once', async () => {
  const owner = await makeUser();
  const actor = await makeUser();
  const created = await req('POST', '/api/entries', {
    token: owner.token,
    body: albumBody('album:901', { title: 'Dismiss Album' }),
  });
  const entryId = created.body.entry.id;
  await req('POST', `/api/users/${owner.username}/follow`, { token: actor.token });
  await req('POST', `/api/entries/${entryId}/comments`, { token: actor.token, body: { body: 'yo' } });

  let list = await req('GET', '/api/notifications', { token: owner.token });
  assert.equal(list.body.notifications.length, 2);

  // Dismiss one.
  const first = list.body.notifications[0].id;
  const del = await req('DELETE', `/api/notifications/${first}`, { token: owner.token });
  assert.equal(del.status, 200);
  list = await req('GET', '/api/notifications', { token: owner.token });
  assert.equal(list.body.notifications.length, 1);

  // Can't dismiss someone else's / a missing notification.
  const forbidden = await req('DELETE', `/api/notifications/${first}`, { token: actor.token });
  assert.equal(forbidden.status, 404);

  // Clear all.
  await req('DELETE', '/api/notifications', { token: owner.token });
  list = await req('GET', '/api/notifications', { token: owner.token });
  assert.equal(list.body.notifications.length, 0);
});

// ---------- item summary ----------
test('item summary averages ratings and floats reviews to the top', async () => {
  const a = await makeUser();
  const b = await makeUser();
  const sid = 'album:500';
  await req('POST', '/api/entries', {
    token: a.token,
    body: albumBody(sid, { rating: 5, review: 'has text' }),
  });
  await req('POST', '/api/entries', {
    token: b.token,
    body: albumBody(sid, { rating: 4, review: '' }),
  });

  const summary = await req('GET', `/api/items/${encodeURIComponent(sid)}`);
  assert.equal(summary.status, 200);
  assert.equal(summary.body.count, 2);
  assert.equal(summary.body.average, 4.5);
  assert.equal(summary.body.entries.length, 2);
  // The reviewed one comes first.
  assert.equal(summary.body.entries[0].review, 'has text');
});

// ---------- lists ----------
test('lists: create, add items, dedupe, remove, reorder, and delete', async () => {
  const owner = await makeUser();
  const other = await makeUser();

  // Create a list seeded with one item.
  const created = await req('POST', '/api/lists', {
    token: owner.token,
    body: {
      title: 'Albums I Need to Hear',
      description: 'The backlog',
      items: [{ source_id: 'album:700', item_type: 'album', title: 'A700', artist: 'X' }],
    },
  });
  assert.equal(created.status, 201);
  const list = created.body.list;
  assert.equal(list.title, 'Albums I Need to Hear');
  assert.equal(list.items.length, 1);
  assert.equal(list.isMine, true);

  // Append another item.
  const added = await req('POST', `/api/lists/${list.id}/items`, {
    token: owner.token,
    body: { source_id: 'album:701', item_type: 'album', title: 'A701', artist: 'Y' },
  });
  assert.equal(added.status, 201);
  assert.equal(added.body.list.items.length, 2);

  // Adding a duplicate source is rejected.
  const dup = await req('POST', `/api/lists/${list.id}/items`, {
    token: owner.token,
    body: { source_id: 'album:700', item_type: 'album', title: 'dup', artist: 'X' },
  });
  assert.equal(dup.status, 409);

  // A stranger can't add to or delete someone else's list.
  const forbiddenAdd = await req('POST', `/api/lists/${list.id}/items`, {
    token: other.token,
    body: { source_id: 'album:702', item_type: 'album', title: 'z', artist: 'z' },
  });
  assert.equal(forbiddenAdd.status, 403);

  // Reorder via PUT (swap the two items).
  const reordered = await req('PUT', `/api/lists/${list.id}`, {
    token: owner.token,
    body: {
      title: list.title,
      items: [
        { source_id: 'album:701', item_type: 'album', title: 'A701', artist: 'Y' },
        { source_id: 'album:700', item_type: 'album', title: 'A700', artist: 'X' },
      ],
    },
  });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.body.list.items.map((i) => i.source_id), ['album:701', 'album:700']);
  assert.deepEqual(reordered.body.list.items.map((i) => i.position), [1, 2]);

  // The list shows up (public) on the owner's list index with a cover count.
  const index = await req('GET', `/api/users/${owner.username}/lists`);
  assert.equal(index.body.lists.length, 1);
  assert.equal(index.body.lists[0].count, 2);

  // Remove one item.
  const firstItemId = reordered.body.list.items[0].id;
  const removed = await req('DELETE', `/api/lists/${list.id}/items/${firstItemId}`, { token: owner.token });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.list.items.length, 1);

  // Delete the whole list (owner only).
  const forbiddenDel = await req('DELETE', `/api/lists/${list.id}`, { token: other.token });
  assert.equal(forbiddenDel.status, 403);
  const del = await req('DELETE', `/api/lists/${list.id}`, { token: owner.token });
  assert.equal(del.status, 200);
  const gone = await req('GET', `/api/lists/${list.id}`);
  assert.equal(gone.status, 404);
});

test('lists require a title', async () => {
  const u = await makeUser();
  const bad = await req('POST', '/api/lists', { token: u.token, body: { title: '   ' } });
  assert.equal(bad.status, 400);
});

// ---------- item averages (album vs. track comparison) ----------
test('batch averages returns per-source community scores', async () => {
  const a = await makeUser();
  const b = await makeUser();
  await req('POST', '/api/entries', { token: a.token, body: albumBody('track:800', { rating: 5 }) });
  await req('POST', '/api/entries', { token: b.token, body: albumBody('track:800', { rating: 4 }) });
  await req('POST', '/api/entries', { token: a.token, body: albumBody('track:801', { rating: 3 }) });

  const res = await req('POST', '/api/items/averages', {
    body: { source_ids: ['track:800', 'track:801', 'track:does-not-exist'] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.averages['track:800'].average, 4.5);
  assert.equal(res.body.averages['track:800'].count, 2);
  assert.equal(res.body.averages['track:801'].average, 3);
  assert.equal(res.body.averages['track:does-not-exist'], undefined);
});

// ---------- discover ----------
test('discover surfaces trending and recommends from like-minded peers', async () => {
  const me = await makeUser();
  const peer = await makeUser();

  // We both love album:600 — that makes `peer` a taste-neighbor of `me`.
  await req('POST', '/api/entries', { token: me.token, body: albumBody('album:600', { rating: 5 }) });
  await req('POST', '/api/entries', { token: peer.token, body: albumBody('album:600', { rating: 5 }) });
  // The peer also loves album:601, which I haven't logged — a recommendation.
  await req('POST', '/api/entries', { token: peer.token, body: albumBody('album:601', { title: 'Rec Me', rating: 5 }) });

  const disc = await req('GET', '/api/discover', { token: me.token });
  assert.equal(disc.status, 200);
  assert.ok(Array.isArray(disc.body.trending));
  // album:600 has two ratings, so it should trend.
  assert.ok(disc.body.trending.some((i) => i.source_id === 'album:600'));
  // album:601 should be recommended to me (peer loved it, I haven't rated it).
  assert.ok(disc.body.recommended.some((i) => i.source_id === 'album:601'));
  // I should never be recommended something I already rated.
  assert.ok(!disc.body.recommended.some((i) => i.source_id === 'album:600'));
});

// ---------- avatars ----------
test('avatar upload, serving, validation, and removal', async () => {
  const u = await makeUser();

  const bad = await req('PUT', '/api/auth/avatar', {
    token: u.token,
    body: { image: 'data:text/plain;base64,aGk=' },
  });
  assert.equal(bad.status, 400);

  const up = await req('PUT', '/api/auth/avatar', { token: u.token, body: { image: PNG_DATA_URL } });
  assert.equal(up.status, 200);
  assert.match(up.body.user.avatar_url, /^\/avatars\/user-\d+\.png\?v=\d+$/);

  // The uploaded file is actually served.
  const fileRes = await fetch(base + up.body.user.avatar_url);
  assert.equal(fileRes.status, 200);
  assert.match(fileRes.headers.get('content-type'), /image\/png/);

  const removed = await req('DELETE', '/api/auth/avatar', { token: u.token });
  assert.equal(removed.body.user.avatar_url, null);
});

// ---------- home shelves: recommendations ----------
test('recommendations require authentication', async () => {
  const res = await req('GET', '/api/recommendations');
  assert.equal(res.status, 401);
});

test('recommendations are empty (no catalog call) until the user rates something highly', async () => {
  const u = await makeUser();
  const res = await req('GET', '/api/recommendations', { token: u.token });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.seeds, []);
  assert.deepEqual(res.body.items, []);
});

// ---------- regressions: crashes and account safety ----------
// The timeout matters: without the fix these requests are never answered.
test('input that cannot be converted to text gets an error, not a crash', { timeout: 10_000 }, async () => {
  const search = await req('GET', '/api/search?q[toString]=1');
  assert.equal(search.status, 500);
  const bad = { toString: 1 };
  const register = await req('POST', '/api/auth/register', { body: { username: bad } });
  assert.equal(register.status, 500);
  const forgot = await req('POST', '/api/auth/forgot', { body: { login: bad } });
  assert.equal(forgot.status, 500);
  assert.equal((await req('GET', '/api/health')).status, 200);
});

test('usernames are unique regardless of case', async () => {
  const u = await makeUser();
  const clash = await req('POST', '/api/auth/register', {
    body: { username: u.username.toUpperCase(), email: `other-${u.username}@example.com`, password: 'Secret1!' },
  });
  assert.equal(clash.status, 409);
  // The database enforces it too, whatever path the insert takes.
  assert.throws(
    () =>
      db
        .prepare("INSERT INTO users (username, email, password_hash) VALUES (?, ?, '')")
        .run(u.username.toUpperCase(), `direct-${u.username}@example.com`),
    /UNIQUE/
  );
});

// Sign in through /api/auth/google with Google's token check faked.
async function googleSignIn(claims) {
  const realFetch = globalThis.fetch;
  process.env.GOOGLE_CLIENT_ID = 'test-client';
  globalThis.fetch = (url, opts) =>
    String(url).startsWith('https://oauth2.googleapis.com/tokeninfo')
      ? Promise.resolve(
          Response.json({ iss: 'accounts.google.com', aud: 'test-client', email_verified: 'true', ...claims })
        )
      : realFetch(url, opts);
  try {
    return await req('POST', '/api/auth/google', { body: { credential: 'fake' } });
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.GOOGLE_CLIENT_ID;
  }
}

test('Google sign-in locks out whoever pre-registered the email without verifying it', async () => {
  const attacker = await makeUser({ verified: false });
  const g = await googleSignIn({ sub: `g-${attacker.username}`, email: `${attacker.username}@example.com` });
  assert.equal(g.status, 200);
  assert.equal(g.body.user.id, attacker.id);
  assert.equal(g.body.user.email_verified, true);

  assert.equal((await req('GET', '/api/auth/me', { token: attacker.token })).status, 401);
  const login = await req('POST', '/api/auth/login', { body: { login: attacker.username, password: 'Secret1!' } });
  assert.equal(login.status, 401);
  assert.equal((await req('GET', '/api/auth/me', { token: g.body.token })).status, 200);
});

test('Google sign-in keeps the password and sessions of a verified account', async () => {
  const u = await makeUser();
  const g = await googleSignIn({ sub: `g-${u.username}`, email: `${u.username}@example.com` });
  assert.equal(g.body.user.id, u.id);
  assert.equal((await req('GET', '/api/auth/me', { token: u.token })).status, 200);
  const login = await req('POST', '/api/auth/login', { body: { login: u.username, password: 'Secret1!' } });
  assert.equal(login.status, 200);
});

// ---------- regressions: catalog details, lists, notifications, sessions ----------
test('a rating takes its title and artist from the catalog, not from the request', async () => {
  const u = await makeUser();
  const body = { ...albumBody('album:1000', { title: 'Real Title', artist: 'Real Artist' }), title: 'ZZZ fake', artist: 'Nobody', image_url: 'https://evil.example/x.png' };
  const created = await req('POST', '/api/entries', { token: u.token, body });
  assert.equal(created.status, 201);
  assert.equal(created.body.entry.title, 'Real Title');
  assert.equal(created.body.entry.artist, 'Real Artist');
  assert.equal(created.body.entry.image_url, null);

  const updated = await req('POST', '/api/entries', { token: u.token, body: { ...body, rating: 5 } });
  assert.equal(updated.body.entry.rating, 5);
  assert.equal(updated.body.entry.title, 'Real Title');
});

test('a track rating is stored as a track with its release date', async () => {
  const u = await makeUser();
  catalog['track:1001'] = { title: 'Song', artist: 'Singer', release_date: '2001-03-12' };
  const created = await req('POST', '/api/entries', { token: u.token, body: { source_id: 'track:1001', rating: 4 } });
  assert.equal(created.body.entry.item_type, 'track');
  assert.equal(created.body.entry.release_date, '2001-03-12');
});

test('items missing from the catalog cannot be rated', async () => {
  const u = await makeUser();
  for (const source_id of ['album:999999', 'album:abc', 'made-up']) {
    const r = await req('POST', '/api/entries', { token: u.token, body: { source_id, rating: 4 } });
    assert.equal(r.status, 400, source_id);
  }
});

test('when the catalog is down, new ratings get a 502 but existing ones can be edited', async () => {
  const u = await makeUser();
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:1002') });
  deezer.down = true;
  try {
    const fresh = await req('POST', '/api/entries', { token: u.token, body: albumBody('album:1003') });
    assert.equal(fresh.status, 502);
    const edit = await req('POST', '/api/entries', { token: u.token, body: albumBody('album:1002', { rating: 2 }) });
    assert.equal(edit.status, 201);
    assert.equal(edit.body.entry.rating, 2);
  } finally {
    deezer.down = false;
  }
});

test('an item added after removals goes to the end of the list', async () => {
  const u = await makeUser();
  const item = (n) => ({ source_id: `album:${n}`, item_type: 'album', title: `T${n}`, artist: 'X' });
  const { list } = (await req('POST', '/api/lists', { token: u.token, body: { title: 'L', items: [1, 2, 3, 4, 5].map(item) } })).body;
  for (const it of list.items.slice(0, 2)) {
    await req('DELETE', `/api/lists/${list.id}/items/${it.id}`, { token: u.token });
  }
  const added = await req('POST', `/api/lists/${list.id}/items`, { token: u.token, body: item(6) });
  assert.deepEqual(added.body.list.items.map((i) => i.title), ['T3', 'T4', 'T5', 'T6']);
});

test('updating a list without sending items keeps them', async () => {
  const u = await makeUser();
  const items = [{ source_id: 'album:1', item_type: 'album', title: 'Keep', artist: 'X' }];
  const { list } = (await req('POST', '/api/lists', { token: u.token, body: { title: 'Old', items } })).body;
  const updated = await req('PUT', `/api/lists/${list.id}`, { token: u.token, body: { title: 'New' } });
  assert.equal(updated.body.list.title, 'New');
  assert.deepEqual(updated.body.list.items.map((i) => i.title), ['Keep']);
});

test('batch averages cover a 300-album discography', async () => {
  const u = await makeUser();
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:1300', { rating: 3 }) });
  const source_ids = Array.from({ length: 300 }, (_, i) => `album:${1001 + i}`); // album:1300 is last
  const res = await req('POST', '/api/items/averages', { body: { source_ids } });
  assert.equal(res.body.averages['album:1300'].average, 3);
});

test('repeated likes and follows leave one notification each, and undoing removes it', async () => {
  const owner = await makeUser();
  const actor = await makeUser();
  const created = await req('POST', '/api/entries', { token: owner.token, body: albumBody('album:1004') });
  const paths = [`/api/entries/${created.body.entry.id}/like`, `/api/users/${owner.username}/follow`];
  const types = async () =>
    (await req('GET', '/api/notifications', { token: owner.token })).body.notifications.map((n) => n.type).sort();

  for (const path of paths) {
    for (let i = 0; i < 3; i++) {
      await req('POST', path, { token: actor.token });
      await req('DELETE', path, { token: actor.token });
    }
    await req('POST', path, { token: actor.token });
  }
  assert.deepEqual(await types(), ['follow', 'like']);

  await req('DELETE', paths[0], { token: actor.token });
  assert.deepEqual(await types(), ['follow']);
});

test('a visitor cannot fake the IP shown in their sessions list', async () => {
  const u = await makeUser();
  const login = await req('POST', '/api/auth/login', {
    body: { login: u.username, password: 'Secret1!' },
    headers: { 'X-Forwarded-For': '6.6.6.6' },
  });
  const { sessions } = (await req('GET', '/api/auth/sessions', { token: login.body.token })).body;
  const ip = sessions.find((s) => s.current).ip;
  assert.match(ip, /127\.0\.0\.1|::1/);
});

test('visitors arriving together share one new-releases load', async () => {
  const today = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < 50; i++) catalog[`album:${90000 + i}`] = { title: `New ${i}`, artist: 'X', release_date: today };
  deezer.calls.length = 0;
  const results = await Promise.all([1, 2, 3].map(() => req('GET', '/api/new-releases')));
  for (const r of results) assert.equal(r.body.items.length, 18);
  assert.equal(deezer.calls.filter((p) => p.startsWith('/chart/')).length, 1);
  assert.ok(deezer.calls.length <= 30, `${deezer.calls.length} Deezer calls`);
});

test('recommendations recover once the catalog is back', async () => {
  const u = await makeUser();
  await req('POST', '/api/entries', { token: u.token, body: albumBody('album:1005', { rating: 5 }) });
  deezer.down = true;
  try {
    const down = await req('GET', '/api/recommendations', { token: u.token });
    assert.deepEqual(down.body.items, []);
  } finally {
    deezer.down = false;
  }
  const up = await req('GET', '/api/recommendations', { token: u.token });
  assert.deepEqual(up.body.items.map((i) => i.title), ['Try This']);
});

test('search finds albums as well as artists', async () => {
  const { status, body } = await req('GET', '/api/search?q=discovery%20daft%20punk');
  assert.equal(status, 200);
  assert.deepEqual(body.artists.map((a) => a.name), ['Seed']);
  assert.deepEqual(
    body.albums.map((a) => [a.source_id, a.title, a.artist, a.record_type]),
    [['album:5', 'Discovery', 'Daft Punk', 'album']]
  );
  assert.deepEqual((await req('GET', '/api/search?q=')).body, { artists: [], albums: [] });
});

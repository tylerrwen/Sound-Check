import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { rateLimit } from '../server/rateLimit.js';

// This file runs in its own process (node --test isolates files), so
// SC_DISABLE_RATE_LIMIT from the API suite doesn't leak in here.
let server;
let base;

before(async () => {
  delete process.env.SC_DISABLE_RATE_LIMIT; // ensure the limiter is active
  const app = express();
  app.get('/limited', rateLimit({ windowMs: 60_000, max: 2 }), (req, res) => res.json({ ok: true }));
  await new Promise((resolve) => (server = app.listen(0, resolve)));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
});

test('allows up to the limit, then returns 429 with a Retry-After header', async () => {
  const a = await fetch(base + '/limited');
  assert.equal(a.status, 200);
  const b = await fetch(base + '/limited');
  assert.equal(b.status, 200);

  const c = await fetch(base + '/limited');
  assert.equal(c.status, 429);
  assert.ok(c.headers.get('retry-after'));
  const body = await c.json();
  assert.ok(body.error);
});

test('SC_DISABLE_RATE_LIMIT turns the limiter into a no-op', async () => {
  process.env.SC_DISABLE_RATE_LIMIT = '1';
  try {
    // Fresh limiter, tiny cap — but disabled, so every call passes.
    const app = express();
    app.get('/x', rateLimit({ windowMs: 60_000, max: 1 }), (req, res) => res.json({ ok: true }));
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const url = `http://127.0.0.1:${srv.address().port}/x`;
    for (let i = 0; i < 5; i++) {
      const r = await fetch(url);
      assert.equal(r.status, 200);
    }
    await new Promise((resolve) => srv.close(resolve));
  } finally {
    delete process.env.SC_DISABLE_RATE_LIMIT;
  }
});

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A 1x1 transparent PNG as a data URL, for avatar-upload tests.
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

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
async function req(method, path, { token, body } = {}) {
  const headers = {};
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
async function makeUser() {
  const username = `u${Date.now().toString(36)}${seq++}`;
  const r = await req('POST', '/api/auth/register', {
    body: { username, email: `${username}@example.com`, password: 'secret1' },
  });
  assert.equal(r.status, 201, `register ${username}: ${JSON.stringify(r.body)}`);
  return { username, token: r.body.token, id: r.body.user.id };
}

function albumBody(source_id, overrides = {}) {
  return {
    source_id,
    item_type: 'album',
    title: 'Test Album',
    artist: 'Testers',
    rating: 4,
    ...overrides,
  };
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
    body: { username: 'ok', email: 'a@b.com', password: 'secret1' },
  });
  assert.equal(short.status, 400); // username too short
  const badpw = await req('POST', '/api/auth/register', {
    body: { username: 'gooduser', email: 'g@b.com', password: '123' },
  });
  assert.equal(badpw.status, 400); // password too short
});

test('login works and rejects wrong password', async () => {
  const u = await makeUser();
  const ok = await req('POST', '/api/auth/login', {
    body: { login: u.username, password: 'secret1' },
  });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  const bad = await req('POST', '/api/auth/login', {
    body: { login: u.username, password: 'wrong' },
  });
  assert.equal(bad.status, 401);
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
  await req('POST', '/api/entries', { token: a.token, body: albumBody('track:800', { item_type: 'track', rating: 5 }) });
  await req('POST', '/api/entries', { token: b.token, body: albumBody('track:800', { item_type: 'track', rating: 4 }) });
  await req('POST', '/api/entries', { token: a.token, body: albumBody('track:801', { item_type: 'track', rating: 3 }) });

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

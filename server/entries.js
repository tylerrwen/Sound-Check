import { Router } from 'express';
import db from './db.js';
import { authRequired } from './auth.js';

const router = Router();

const ALLOWED_SORT = {
  recent: 'updated_at DESC',
  rating: 'rating DESC, updated_at DESC',
  title: 'title COLLATE NOCASE ASC',
};

// A user's top-5 lists, split by type and ordered by rank.
function getFavorites(userId) {
  const rows = db
    .prepare('SELECT * FROM favorites WHERE user_id = ? ORDER BY item_type, position')
    .all(userId);
  return {
    albums: rows.filter((r) => r.item_type === 'album'),
    tracks: rows.filter((r) => r.item_type === 'track'),
  };
}

function stats(rows) {
  if (!rows.length) return { count: 0, average: null, albums: 0, tracks: 0, favorites: 0 };
  const sum = rows.reduce((acc, r) => acc + r.rating, 0);
  return {
    count: rows.length,
    average: Math.round((sum / rows.length) * 100) / 100,
    albums: rows.filter((r) => r.item_type === 'album').length,
    tracks: rows.filter((r) => r.item_type === 'track').length,
    favorites: rows.filter((r) => r.is_favorite).length,
  };
}

// GET /api/entries  — the signed-in user's own log
router.get('/entries', authRequired, (req, res) => {
  const type = req.query.type;
  const sort = ALLOWED_SORT[req.query.sort] || ALLOWED_SORT.recent;
  const params = [req.user.id];
  let where = 'user_id = ?';
  if (type === 'album' || type === 'track') {
    where += ' AND item_type = ?';
    params.push(type);
  }
  const rows = db
    .prepare(`SELECT * FROM entries WHERE ${where} ORDER BY ${sort}`)
    .all(...params);
  res.json({ entries: rows, stats: stats(rows) });
});

// GET /api/entries/:source_id  — the user's rating for one item (or null)
router.get('/entries/by-source/:source_id', authRequired, (req, res) => {
  const row = db
    .prepare('SELECT * FROM entries WHERE user_id = ? AND source_id = ?')
    .get(req.user.id, req.params.source_id);
  res.json({ entry: row || null });
});

// POST /api/entries  — create or update a rating/review (upsert per item)
router.post('/entries', authRequired, (req, res) => {
  const b = req.body || {};
  const source_id = String(b.source_id || '').trim();
  const item_type = b.item_type === 'track' ? 'track' : b.item_type === 'album' ? 'album' : null;
  const rating = Number(b.rating);
  const title = String(b.title || '').trim();
  const artist = String(b.artist || '').trim();

  if (!source_id || !item_type || !title) {
    return res.status(400).json({ error: 'Missing item information.' });
  }
  if (!(rating >= 0.5 && rating <= 5) || Math.round(rating * 2) !== rating * 2) {
    return res.status(400).json({ error: 'Rating must be between 0.5 and 5, in half-star steps.' });
  }

  const review = String(b.review || '').slice(0, 5000);
  const is_favorite = b.is_favorite ? 1 : 0;
  const listened_on = b.listened_on ? String(b.listened_on).slice(0, 10) : null;
  const image_url = b.image_url ? String(b.image_url) : null;
  const release_date = b.release_date ? String(b.release_date) : null;

  const row = db
    .prepare(
      `INSERT INTO entries
         (user_id, source_id, item_type, title, artist, image_url, release_date,
          rating, review, is_favorite, listened_on)
       VALUES (@user_id, @source_id, @item_type, @title, @artist, @image_url, @release_date,
          @rating, @review, @is_favorite, @listened_on)
       ON CONFLICT(user_id, source_id) DO UPDATE SET
          rating = @rating, review = @review, is_favorite = @is_favorite,
          listened_on = @listened_on, title = @title, artist = @artist,
          image_url = @image_url, release_date = @release_date,
          updated_at = datetime('now')
       RETURNING *`
    )
    .get({
      user_id: req.user.id,
      source_id,
      item_type,
      title,
      artist,
      image_url,
      release_date,
      rating,
      review,
      is_favorite,
      listened_on,
    });

  res.status(201).json({ entry: row });
});

// DELETE /api/entries/:id
router.delete('/entries/:id', authRequired, (req, res) => {
  const info = db
    .prepare('DELETE FROM entries WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Entry not found.' });
  res.json({ ok: true });
});

// GET /api/favorites  — the signed-in user's own top-5 lists
router.get('/favorites', authRequired, (req, res) => {
  res.json({ favorites: getFavorites(req.user.id) });
});

// PUT /api/favorites  — replace one type's ranked top-5 list
router.put('/favorites', authRequired, (req, res) => {
  const b = req.body || {};
  const item_type = b.item_type === 'track' ? 'track' : b.item_type === 'album' ? 'album' : null;
  if (!item_type) {
    return res.status(400).json({ error: 'A valid item_type (album or track) is required.' });
  }

  // Keep the first 5 valid, de-duplicated items in the order given.
  const seen = new Set();
  const clean = [];
  for (const it of Array.isArray(b.items) ? b.items : []) {
    const source_id = String(it?.source_id || '').trim();
    const title = String(it?.title || '').trim();
    if (!source_id || !title || seen.has(source_id)) continue;
    seen.add(source_id);
    clean.push({
      source_id,
      title,
      artist: String(it.artist || '').trim(),
      image_url: it.image_url ? String(it.image_url) : null,
      release_date: it.release_date ? String(it.release_date) : null,
    });
    if (clean.length === 5) break;
  }

  const replace = db.transaction(() => {
    db.prepare('DELETE FROM favorites WHERE user_id = ? AND item_type = ?').run(
      req.user.id,
      item_type
    );
    const ins = db.prepare(
      `INSERT INTO favorites
         (user_id, item_type, position, source_id, title, artist, image_url, release_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    clean.forEach((it, i) =>
      ins.run(req.user.id, item_type, i + 1, it.source_id, it.title, it.artist, it.image_url, it.release_date)
    );
  });
  replace();

  res.json({ favorites: getFavorites(req.user.id) });
});

// GET /api/feed  — recent public activity across all users
router.get('/feed', (req, res) => {
  const rows = db
    .prepare(
      `SELECT e.*, u.username, u.avatar_url
         FROM entries e JOIN users u ON u.id = e.user_id
        ORDER BY e.updated_at DESC
        LIMIT 40`
    )
    .all();
  res.json({ entries: rows });
});

// GET /api/users/:username  — public profile + their log
router.get('/users/:username', (req, res) => {
  const user = db
    .prepare('SELECT id, username, created_at, avatar_url FROM users WHERE lower(username) = lower(?)')
    .get(req.params.username);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const rows = db
    .prepare('SELECT * FROM entries WHERE user_id = ? ORDER BY updated_at DESC')
    .all(user.id);
  res.json({ user, entries: rows, stats: stats(rows), favorites: getFavorites(user.id) });
});

export default router;

import { Router } from 'express';
import db from './db.js';
import { authRequired, authOptional, requireVerified } from './auth.js';
import { counts, isFollowing } from './social.js';
import { asyncRoute } from './asyncRoute.js';
import { lookupItem } from './deezer.js';

const router = Router();

const ALLOWED_SORT = {
  recent: 'updated_at DESC',
  rating: 'rating DESC, updated_at DESC',
  title: 'title COLLATE NOCASE ASC',
};

// Per-card social stats: like tally, whether the viewer (@viewer, 0 when signed
// out) liked it, and the comment count.
const CARD_STAT_COLS = `
  (SELECT COUNT(*) FROM entry_likes el WHERE el.entry_id = e.id) AS like_count,
  EXISTS(SELECT 1 FROM entry_likes el WHERE el.entry_id = e.id AND el.user_id = @viewer) AS liked_by_me,
  (SELECT COUNT(*) FROM comments c WHERE c.entry_id = e.id) AS comment_count`;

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

// --- Tags -----------------------------------------------------------------

const MAX_TAGS = 8;
const MAX_TAG_LEN = 24;

// Normalize a raw tags array: lowercase, collapse whitespace, drop blanks/dupes,
// and cap both the length of each tag and the number of tags.
function normalizeTags(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const t of raw) {
    const tag = String(t || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, MAX_TAG_LEN);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

// Attach a sorted `tags` array to each entry row in one round trip.
function attachTags(rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');
  const tagRows = db
    .prepare(`SELECT entry_id, tag FROM entry_tags WHERE entry_id IN (${placeholders}) ORDER BY tag`)
    .all(...ids);
  const byId = new Map();
  for (const tr of tagRows) {
    if (!byId.has(tr.entry_id)) byId.set(tr.entry_id, []);
    byId.get(tr.entry_id).push(tr.tag);
  }
  for (const r of rows) r.tags = byId.get(r.id) || [];
  return rows;
}

// Replace all tags for one entry (atomic).
const replaceTags = db.transaction((entryId, tags) => {
  db.prepare('DELETE FROM entry_tags WHERE entry_id = ?').run(entryId);
  const ins = db.prepare('INSERT OR IGNORE INTO entry_tags (entry_id, tag) VALUES (?, ?)');
  for (const t of tags) ins.run(entryId, t);
});

// A user's distinct tags with usage counts, most-used first (for filter chips).
function userTags(userId) {
  return db
    .prepare(
      `SELECT et.tag AS tag, COUNT(*) AS count
         FROM entry_tags et JOIN entries e ON e.id = et.entry_id
        WHERE e.user_id = ?
        GROUP BY et.tag
        ORDER BY count DESC, et.tag ASC`
    )
    .all(userId);
}

// Escape LIKE wildcards in user input so a literal % or _ isn't treated specially.
function escapeLike(s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

// GET /api/entries  — the signed-in user's own log. Supports free-text search
// (?q= over title/artist/review), tag filtering (?tag=), a type filter, and sort.
router.get('/entries', authRequired, (req, res) => {
  const type = req.query.type;
  const sort = ALLOWED_SORT[req.query.sort] || ALLOWED_SORT.recent;
  const q = String(req.query.q || '').trim().slice(0, 100);
  const tag = String(req.query.tag || '').trim().toLowerCase().slice(0, MAX_TAG_LEN);

  const params = { uid: req.user.id };
  let where = 'user_id = @uid';
  if (type === 'album' || type === 'track') {
    where += ' AND item_type = @type';
    params.type = type;
  }
  if (q) {
    where += " AND (title LIKE @q ESCAPE '\\' OR artist LIKE @q ESCAPE '\\' OR review LIKE @q ESCAPE '\\')";
    params.q = `%${escapeLike(q)}%`;
  }
  if (tag) {
    where += ' AND id IN (SELECT entry_id FROM entry_tags WHERE tag = @tag)';
    params.tag = tag;
  }

  const rows = db.prepare(`SELECT * FROM entries WHERE ${where} ORDER BY ${sort}`).all(params);
  attachTags(rows);
  res.json({ entries: rows, stats: stats(rows), tags: userTags(req.user.id) });
});

// GET /api/stats  — a deeper analytics view of the signed-in user's own log:
// rating distribution, most-rated artists, and monthly activity. Everything is
// derived from their `entries`, so it needs no external calls.
router.get('/stats', authRequired, (req, res) => {
  const uid = req.user.id;

  const rows = db
    .prepare('SELECT rating, item_type, is_favorite FROM entries WHERE user_id = ?')
    .all(uid);

  // Rating distribution across every half-star bucket (5.0 → 0.5), zero-filled so
  // the histogram always shows the full scale even for gaps.
  const byRating = new Map(
    db
      .prepare('SELECT rating, COUNT(*) AS n FROM entries WHERE user_id = ? GROUP BY rating')
      .all(uid)
      .map((r) => [r.rating, r.n])
  );
  const distribution = [];
  for (let half = 10; half >= 1; half -= 1) {
    const rating = half / 2;
    distribution.push({ rating, count: byRating.get(rating) || 0 });
  }

  // The artists this user has logged most (ties broken by how highly they rate them).
  const topArtists = db
    .prepare(
      `SELECT MAX(artist) AS artist, COUNT(*) AS count, ROUND(AVG(rating), 2) AS average
         FROM entries
        WHERE user_id = ? AND TRIM(artist) <> ''
        GROUP BY lower(artist)
        ORDER BY count DESC, average DESC, MAX(updated_at) DESC
        LIMIT 8`
    )
    .all(uid);

  // Monthly logging activity for the trailing 12 months (zero-filled). Prefer the
  // user's "date listened" when set, else when the rating was created.
  const monthCounts = new Map(
    db
      .prepare(
        `SELECT strftime('%Y-%m', COALESCE(listened_on, created_at)) AS month, COUNT(*) AS n
           FROM entries WHERE user_id = ? GROUP BY month`
      )
      .all(uid)
      .map((r) => [r.month, r.n])
  );
  const byMonth = [];
  const cursor = new Date();
  cursor.setDate(1);
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(cursor.getFullYear(), cursor.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    byMonth.push({ month: key, count: monthCounts.get(key) || 0 });
  }

  // The tags this user leans on most (ties broken by how highly they rate them).
  const topTags = db
    .prepare(
      `SELECT et.tag AS tag, COUNT(*) AS count, ROUND(AVG(e.rating), 2) AS average
         FROM entry_tags et JOIN entries e ON e.id = et.entry_id
        WHERE e.user_id = ?
        GROUP BY et.tag
        ORDER BY count DESC, average DESC, et.tag ASC
        LIMIT 8`
    )
    .all(uid);

  const first = db
    .prepare('SELECT MIN(COALESCE(listened_on, created_at)) AS first FROM entries WHERE user_id = ?')
    .get(uid);

  res.json({
    stats: stats(rows),
    distribution,
    topArtists,
    topTags,
    byMonth,
    since: first?.first || null,
  });
});

// GET /api/entries/:source_id  — the user's rating for one item (or null)
router.get('/entries/by-source/:source_id', authRequired, (req, res) => {
  const row = db
    .prepare('SELECT * FROM entries WHERE user_id = ? AND source_id = ?')
    .get(req.user.id, req.params.source_id);
  if (row) attachTags([row]);
  res.json({ entry: row || null });
});

// POST /api/entries  — create or update a rating/review (upsert per item). The
// title, artist and cover come from the catalog, never from the request: they are
// shown to everyone, so one user must not be able to choose them.
router.post('/entries', authRequired, requireVerified, asyncRoute(async (req, res) => {
  const b = req.body || {};
  const source_id = String(b.source_id || '').trim();
  const rating = Number(b.rating);
  if (!source_id) return res.status(400).json({ error: 'Missing item information.' });
  if (!(rating >= 0.5 && rating <= 5) || Math.round(rating * 2) !== rating * 2) {
    return res.status(400).json({ error: 'Rating must be between 0.5 and 5, in half-star steps.' });
  }

  const review = String(b.review || '').slice(0, 5000);
  const is_favorite = b.is_favorite ? 1 : 0;
  const listened_on = b.listened_on ? String(b.listened_on).slice(0, 10) : null;

  // Re-rating keeps the details already stored, so it needs no catalog call.
  let item = db.prepare('SELECT * FROM entries WHERE user_id = ? AND source_id = ?').get(req.user.id, source_id);
  if (!item) {
    try {
      item = await lookupItem(source_id);
    } catch {
      return res.status(502).json({ error: "Couldn't reach the music catalog. Please try again." });
    }
    if (!item) return res.status(400).json({ error: "That item isn't in the music catalog." });
  }

  const row = db
    .prepare(
      `INSERT INTO entries
         (user_id, source_id, item_type, title, artist, image_url, release_date,
          rating, review, is_favorite, listened_on)
       VALUES (@user_id, @source_id, @item_type, @title, @artist, @image_url, @release_date,
          @rating, @review, @is_favorite, @listened_on)
       ON CONFLICT(user_id, source_id) DO UPDATE SET
          rating = @rating, review = @review, is_favorite = @is_favorite,
          listened_on = @listened_on, updated_at = datetime('now')
       RETURNING *`
    )
    .get({
      user_id: req.user.id,
      source_id,
      item_type: item.item_type,
      title: item.title,
      artist: item.artist,
      image_url: item.image_url,
      release_date: item.release_date,
      rating,
      review,
      is_favorite,
      listened_on,
    });

  replaceTags(row.id, normalizeTags(b.tags));
  attachTags([row]);
  res.status(201).json({ entry: row });
}));

// DELETE /api/entries/:id
router.delete('/entries/:id', authRequired, (req, res) => {
  const info = db
    .prepare('DELETE FROM entries WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Entry not found.' });
  res.json({ ok: true });
});

// GET /api/items/:source_id  — aggregate rating + every user's review for one
// album or track (public). Reviews-with-text float to the top.
router.get('/items/:source_id', authOptional, (req, res) => {
  const source_id = req.params.source_id;
  const agg = db
    .prepare('SELECT COUNT(*) AS n, AVG(rating) AS avg FROM entries WHERE source_id = ?')
    .get(source_id);
  const entries = db
    .prepare(
      `SELECT e.*, u.username, u.avatar_url, ${CARD_STAT_COLS}
         FROM entries e JOIN users u ON u.id = e.user_id
        WHERE e.source_id = @sid
        ORDER BY (e.review <> '') DESC, e.updated_at DESC`
    )
    .all({ sid: source_id, viewer: req.user?.id ?? 0 });
  res.json({
    average: agg.n ? Math.round(agg.avg * 100) / 100 : null,
    count: agg.n,
    entries,
  });
});

// POST /api/items/averages  — community average + count for a batch of source_ids.
// Powers the album page's "album score vs. track average" comparison in one round
// trip instead of one request per track. The cap matches the longest discography
// the artist page loads (see /api/artists/:id/albums).
router.post('/items/averages', (req, res) => {
  const ids = Array.isArray(req.body?.source_ids) ? req.body.source_ids : [];
  const clean = [...new Set(ids.map((s) => String(s)).filter(Boolean))].slice(0, 300);
  const averages = {};
  if (clean.length) {
    const placeholders = clean.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT source_id, COUNT(*) AS count, ROUND(AVG(rating), 2) AS average
           FROM entries WHERE source_id IN (${placeholders}) GROUP BY source_id`
      )
      .all(...clean);
    for (const r of rows) averages[r.source_id] = { average: r.average, count: r.count };
  }
  res.json({ averages });
});

// GET /api/favorites  — the signed-in user's own top-5 lists
router.get('/favorites', authRequired, (req, res) => {
  res.json({ favorites: getFavorites(req.user.id) });
});

// PUT /api/favorites  — replace one type's ranked top-5 list
router.put('/favorites', authRequired, requireVerified, (req, res) => {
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
      title: title.slice(0, 300),
      artist: String(it.artist || '').trim().slice(0, 300),
      image_url: it.image_url ? String(it.image_url).slice(0, 500) : null,
      release_date: it.release_date ? String(it.release_date).slice(0, 10) : null,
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

// GET /api/feed  — recent activity. ?scope=following limits it to people the
// signed-in user follows; otherwise (or when signed out) it's everyone's.
router.get('/feed', authOptional, (req, res) => {
  const viewer = req.user?.id ?? 0;
  const friends = req.query.scope === 'following' && req.user;
  const rows = friends
    ? db
        .prepare(
          `SELECT e.*, u.username, u.avatar_url, ${CARD_STAT_COLS}
             FROM entries e
             JOIN users u ON u.id = e.user_id
             JOIN follows f ON f.followee_id = e.user_id AND f.follower_id = @me
            ORDER BY e.updated_at DESC
            LIMIT 40`
        )
        .all({ me: req.user.id, viewer })
    : db
        .prepare(
          `SELECT e.*, u.username, u.avatar_url, ${CARD_STAT_COLS}
             FROM entries e JOIN users u ON u.id = e.user_id
            ORDER BY e.updated_at DESC
            LIMIT 40`
        )
        .all({ viewer });
  attachTags(rows);
  res.json({ entries: rows, scope: friends ? 'following' : 'everyone' });
});

// GET /api/users/:username  — public profile + their log. Personalizes the
// follow relationship when a token is present.
router.get('/users/:username', authOptional, (req, res) => {
  const user = db
    .prepare('SELECT id, username, created_at, avatar_url FROM users WHERE lower(username) = lower(?)')
    .get(req.params.username);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const rows = db
    .prepare(
      `SELECT e.*, ${CARD_STAT_COLS} FROM entries e WHERE e.user_id = @uid ORDER BY e.updated_at DESC`
    )
    .all({ uid: user.id, viewer: req.user?.id ?? 0 });
  attachTags(rows);

  // Comments this user has left, with the rating they belong to for context.
  const comments = db
    .prepare(
      `SELECT c.id, c.body, c.created_at,
              e.source_id, e.item_type, e.title, e.artist, e.image_url,
              eu.username AS entry_username
         FROM comments c
         JOIN entries e ON e.id = c.entry_id
         JOIN users eu ON eu.id = e.user_id
        WHERE c.user_id = ?
        ORDER BY c.created_at DESC
        LIMIT 30`
    )
    .all(user.id);

  res.json({
    user,
    entries: rows,
    stats: stats(rows),
    favorites: getFavorites(user.id),
    comments,
    ...counts(user.id),
    isFollowing: isFollowing(req.user?.id, user.id),
    isMe: req.user?.id === user.id,
  });
});

export default router;

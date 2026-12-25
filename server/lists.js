import { Router } from 'express';
import db from './db.js';
import { authRequired, authOptional, requireVerified } from './auth.js';

const router = Router();

const MAX_ITEMS = 100;

// Normalize one incoming list item into the columns we store. Returns null when
// it's missing the essentials (source_id + title).
function cleanItem(raw) {
  const source_id = String(raw?.source_id || '').trim();
  const title = String(raw?.title || '').trim();
  if (!source_id || !title) return null;
  const item_type = raw.item_type === 'track' ? 'track' : 'album';
  return {
    source_id,
    item_type,
    title: title.slice(0, 300),
    artist: String(raw.artist || '').trim().slice(0, 300),
    image_url: raw.image_url ? String(raw.image_url).slice(0, 500) : null,
    release_date: raw.release_date ? String(raw.release_date).slice(0, 10) : null,
    note: String(raw.note || '').trim().slice(0, 500),
  };
}

// Validate + clamp the list's meta fields from a request body.
function cleanMeta(b) {
  const title = String(b?.title || '').trim().slice(0, 120);
  if (!title) return null;
  return {
    title,
    description: String(b?.description || '').trim().slice(0, 2000),
    ranked: b?.ranked === false || b?.ranked === 0 || b?.ranked === '0' ? 0 : 1,
  };
}

function getItems(listId) {
  return db
    .prepare('SELECT * FROM list_items WHERE list_id = ? ORDER BY position, id')
    .all(listId);
}

// A list plus its owner and items, shaped for the API. Null if not found.
function getList(id, viewerId) {
  const list = db
    .prepare(
      `SELECT l.*, u.username, u.avatar_url
         FROM lists l JOIN users u ON u.id = l.user_id
        WHERE l.id = ?`
    )
    .get(id);
  if (!list) return null;
  return {
    id: list.id,
    title: list.title,
    description: list.description,
    ranked: !!list.ranked,
    created_at: list.created_at,
    updated_at: list.updated_at,
    username: list.username,
    avatar_url: list.avatar_url || null,
    isMine: viewerId === list.user_id,
    items: getItems(list.id),
  };
}

// Replace a list's items with `items`, in order, de-duplicated by source_id.
function replaceItems(listId, items) {
  const clean = [];
  const seen = new Set();
  for (const raw of Array.isArray(items) ? items : []) {
    const it = cleanItem(raw);
    if (!it || seen.has(it.source_id)) continue;
    seen.add(it.source_id);
    clean.push(it);
    if (clean.length >= MAX_ITEMS) break;
  }
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM list_items WHERE list_id = ?').run(listId);
    const ins = db.prepare(
      `INSERT INTO list_items
         (list_id, position, source_id, item_type, title, artist, image_url, release_date, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    clean.forEach((it, i) =>
      ins.run(listId, i + 1, it.source_id, it.item_type, it.title, it.artist, it.image_url, it.release_date, it.note)
    );
  });
  tx();
}

// Load a list owned by req.user, or send the right error. Returns the row or null.
function ownedList(req, res) {
  const list = db.prepare('SELECT * FROM lists WHERE id = ?').get(req.params.id);
  if (!list) {
    res.status(404).json({ error: 'List not found.' });
    return null;
  }
  if (list.user_id !== req.user.id) {
    res.status(403).json({ error: "You can only edit your own lists." });
    return null;
  }
  return list;
}

const touch = (id) => db.prepare("UPDATE lists SET updated_at = datetime('now') WHERE id = ?").run(id);

// GET /api/users/:username/lists  — a user's lists (summaries with cover previews)
router.get('/users/:username/lists', authOptional, (req, res) => {
  const user = db
    .prepare('SELECT id, username, avatar_url FROM users WHERE lower(username) = lower(?)')
    .get(req.params.username);
  if (!user) return res.status(404).json({ error: 'User not found.' });

  const rows = db
    .prepare('SELECT * FROM lists WHERE user_id = ? ORDER BY updated_at DESC').all(user.id);
  const lists = rows.map((l) => {
    const items = db
      .prepare('SELECT source_id, image_url, item_type FROM list_items WHERE list_id = ? ORDER BY position, id')
      .all(l.id);
    return {
      id: l.id,
      title: l.title,
      description: l.description,
      ranked: !!l.ranked,
      updated_at: l.updated_at,
      count: items.length,
      covers: items.map((i) => i.image_url).filter(Boolean).slice(0, 4),
    };
  });
  res.json({ user: { username: user.username, avatar_url: user.avatar_url || null }, lists });
});

// GET /api/lists/:id  — one list with its items (public)
router.get('/lists/:id', authOptional, (req, res) => {
  const list = getList(req.params.id, req.user?.id);
  if (!list) return res.status(404).json({ error: 'List not found.' });
  res.json({ list });
});

// POST /api/lists  — create a list (optionally seeded with items)
router.post('/lists', authRequired, requireVerified, (req, res) => {
  const meta = cleanMeta(req.body);
  if (!meta) return res.status(400).json({ error: 'Give your list a title.' });

  const info = db
    .prepare('INSERT INTO lists (user_id, title, description, ranked) VALUES (?, ?, ?, ?)')
    .run(req.user.id, meta.title, meta.description, meta.ranked);
  if (req.body?.items) replaceItems(info.lastInsertRowid, req.body.items);
  res.status(201).json({ list: getList(info.lastInsertRowid, req.user.id) });
});

// PUT /api/lists/:id  — update meta and/or replace items (owner only)
router.put('/lists/:id', authRequired, requireVerified, (req, res) => {
  const list = ownedList(req, res);
  if (!list) return;
  const meta = cleanMeta(req.body);
  if (!meta) return res.status(400).json({ error: 'Give your list a title.' });

  db.prepare('UPDATE lists SET title = ?, description = ?, ranked = ? WHERE id = ?')
    .run(meta.title, meta.description, meta.ranked, list.id);
  if (req.body?.items !== undefined) replaceItems(list.id, req.body.items);
  touch(list.id);
  res.json({ list: getList(list.id, req.user.id) });
});

// DELETE /api/lists/:id  — remove a list (owner only)
router.delete('/lists/:id', authRequired, (req, res) => {
  const list = ownedList(req, res);
  if (!list) return;
  db.prepare('DELETE FROM lists WHERE id = ?').run(list.id);
  res.json({ ok: true });
});

// POST /api/lists/:id/items  — append a single item (from an album/track page)
router.post('/lists/:id/items', authRequired, requireVerified, (req, res) => {
  const list = ownedList(req, res);
  if (!list) return;
  const it = cleanItem(req.body);
  if (!it) return res.status(400).json({ error: 'Missing item information.' });

  const exists = db
    .prepare('SELECT 1 FROM list_items WHERE list_id = ? AND source_id = ?')
    .get(list.id, it.source_id);
  if (exists) return res.status(409).json({ error: 'That item is already in this list.' });

  // Removing items leaves gaps in the positions, so append after the highest one
  // rather than at count + 1.
  const { count, last } = db
    .prepare('SELECT COUNT(*) AS count, COALESCE(MAX(position), 0) AS last FROM list_items WHERE list_id = ?')
    .get(list.id);
  if (count >= MAX_ITEMS) return res.status(400).json({ error: `Lists can hold up to ${MAX_ITEMS} items.` });

  db.prepare(
    `INSERT INTO list_items
       (list_id, position, source_id, item_type, title, artist, image_url, release_date, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(list.id, last + 1, it.source_id, it.item_type, it.title, it.artist, it.image_url, it.release_date, it.note);
  touch(list.id);
  res.status(201).json({ list: getList(list.id, req.user.id) });
});

// DELETE /api/lists/:id/items/:itemId  — remove one item (owner only)
router.delete('/lists/:id/items/:itemId', authRequired, (req, res) => {
  const list = ownedList(req, res);
  if (!list) return;
  const info = db
    .prepare('DELETE FROM list_items WHERE id = ? AND list_id = ?')
    .run(req.params.itemId, list.id);
  if (!info.changes) return res.status(404).json({ error: 'Item not found in this list.' });
  touch(list.id);
  res.json({ list: getList(list.id, req.user.id) });
});

export default router;

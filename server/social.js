import { Router } from 'express';
import db from './db.js';
import { authRequired, authOptional } from './auth.js';
import { rateLimit } from './rateLimit.js';

const router = Router();

// Guard against comment flooding (per IP).
const commentLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 20, message: "You're commenting too fast. Please slow down a moment." });

// Follower / following totals for a user.
export function counts(userId) {
  const followers = db.prepare('SELECT COUNT(*) n FROM follows WHERE followee_id = ?').get(userId).n;
  const following = db.prepare('SELECT COUNT(*) n FROM follows WHERE follower_id = ?').get(userId).n;
  return { followers, following };
}

// True if `me` currently follows `targetId` (false when me is null/undefined).
export function isFollowing(me, targetId) {
  if (!me) return false;
  return !!db
    .prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?')
    .get(me, targetId);
}

function findUser(username) {
  return db
    .prepare('SELECT id, username, avatar_url FROM users WHERE lower(username) = lower(?)')
    .get(username);
}

// POST /api/users/:username/follow  — start following someone
router.post('/users/:username/follow', authRequired, (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.id === req.user.id) return res.status(400).json({ error: "You can't follow yourself." });

  db.prepare('INSERT OR IGNORE INTO follows (follower_id, followee_id) VALUES (?, ?)').run(
    req.user.id,
    target.id
  );
  res.status(201).json({ isFollowing: true, ...counts(target.id) });
});

// DELETE /api/users/:username/follow  — stop following someone
router.delete('/users/:username/follow', authRequired, (req, res) => {
  const target = findUser(req.params.username);
  if (!target) return res.status(404).json({ error: 'User not found.' });

  db.prepare('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?').run(
    req.user.id,
    target.id
  );
  res.json({ isFollowing: false, ...counts(target.id) });
});

// Shared shape for the two list endpoints: users + whether the viewer follows each.
function listUsers(rows, me) {
  return rows.map((u) => ({
    id: u.id,
    username: u.username,
    avatar_url: u.avatar_url || null,
    isFollowing: isFollowing(me, u.id),
    isMe: me === u.id,
  }));
}

// GET /api/users/:username/followers  — people who follow this user
router.get('/users/:username/followers', authOptional, (req, res) => {
  const user = findUser(req.params.username);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const rows = db
    .prepare(
      `SELECT u.id, u.username, u.avatar_url
         FROM follows f JOIN users u ON u.id = f.follower_id
        WHERE f.followee_id = ?
        ORDER BY f.created_at DESC`
    )
    .all(user.id);
  res.json({ user, users: listUsers(rows, req.user?.id) });
});

// GET /api/users/:username/following  — people this user follows
router.get('/users/:username/following', authOptional, (req, res) => {
  const user = findUser(req.params.username);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const rows = db
    .prepare(
      `SELECT u.id, u.username, u.avatar_url
         FROM follows f JOIN users u ON u.id = f.followee_id
        WHERE f.follower_id = ?
        ORDER BY f.created_at DESC`
    )
    .all(user.id);
  res.json({ user, users: listUsers(rows, req.user?.id) });
});

// --- Likes on ratings ---

function likeCount(entryId) {
  return db.prepare('SELECT COUNT(*) n FROM entry_likes WHERE entry_id = ?').get(entryId).n;
}

// POST /api/entries/:id/like  — like a rating
router.post('/entries/:id/like', authRequired, (req, res) => {
  const entry = db.prepare('SELECT id FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Rating not found.' });
  db.prepare('INSERT OR IGNORE INTO entry_likes (user_id, entry_id) VALUES (?, ?)').run(
    req.user.id,
    entry.id
  );
  res.status(201).json({ liked: true, likeCount: likeCount(entry.id) });
});

// DELETE /api/entries/:id/like  — remove a like
router.delete('/entries/:id/like', authRequired, (req, res) => {
  const entry = db.prepare('SELECT id FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Rating not found.' });
  db.prepare('DELETE FROM entry_likes WHERE user_id = ? AND entry_id = ?').run(
    req.user.id,
    entry.id
  );
  res.json({ liked: false, likeCount: likeCount(entry.id) });
});

// --- Comments on ratings ---

const COMMENT_SELECT = `
  SELECT c.id, c.body, c.created_at, u.username, u.avatar_url
    FROM comments c JOIN users u ON u.id = c.user_id`;

// GET /api/entries/:id/comments  — the thread for one rating (public)
router.get('/entries/:id/comments', (req, res) => {
  const rows = db
    .prepare(`${COMMENT_SELECT} WHERE c.entry_id = ? ORDER BY c.created_at ASC`)
    .all(req.params.id);
  res.json({ comments: rows });
});

// POST /api/entries/:id/comments  — add a comment
router.post('/entries/:id/comments', commentLimiter, authRequired, (req, res) => {
  const entry = db.prepare('SELECT id FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Rating not found.' });
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'Comment cannot be empty.' });

  const info = db
    .prepare('INSERT INTO comments (entry_id, user_id, body) VALUES (?, ?, ?)')
    .run(entry.id, req.user.id, body);
  const comment = db.prepare(`${COMMENT_SELECT} WHERE c.id = ?`).get(info.lastInsertRowid);
  res.status(201).json({ comment });
});

// DELETE /api/comments/:id  — remove your own comment
router.delete('/comments/:id', authRequired, (req, res) => {
  const info = db
    .prepare('DELETE FROM comments WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Comment not found.' });
  res.json({ ok: true });
});

export default router;

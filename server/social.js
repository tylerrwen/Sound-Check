import { Router } from 'express';
import db from './db.js';
import { authRequired, authOptional, requireVerified } from './auth.js';
import { rateLimit } from './rateLimit.js';

const router = Router();

// Guard against comment flooding (per IP).
const commentLimiter = rateLimit({ windowMs: 5 * 60 * 1000, max: 20, message: "You're commenting too fast. Please slow down a moment." });

// Record a notification for `userId` about `actorId`'s action. No-op when the
// actor is the recipient (you don't get notified about your own activity).
function notify(userId, actorId, type, entryId = null) {
  if (!userId || userId === actorId) return;
  db.prepare(
    'INSERT INTO notifications (user_id, actor_id, type, entry_id) VALUES (?, ?, ?, ?)'
  ).run(userId, actorId, type, entryId);
}

// Withdraw the notification for an action that was undone, so repeating it (like,
// unlike, like, …) can't pile up alerts for the recipient.
function unnotify(userId, actorId, type, entryId = null) {
  db.prepare(
    'DELETE FROM notifications WHERE user_id = ? AND actor_id = ? AND type = ? AND entry_id IS ?'
  ).run(userId, actorId, type, entryId);
}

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

  const info = db
    .prepare('INSERT OR IGNORE INTO follows (follower_id, followee_id) VALUES (?, ?)')
    .run(req.user.id, target.id);
  if (info.changes) notify(target.id, req.user.id, 'follow');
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
  unnotify(target.id, req.user.id, 'follow');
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
  const entry = db.prepare('SELECT id, user_id FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Rating not found.' });
  const info = db
    .prepare('INSERT OR IGNORE INTO entry_likes (user_id, entry_id) VALUES (?, ?)')
    .run(req.user.id, entry.id);
  if (info.changes) notify(entry.user_id, req.user.id, 'like', entry.id);
  res.status(201).json({ liked: true, likeCount: likeCount(entry.id) });
});

// DELETE /api/entries/:id/like  — remove a like
router.delete('/entries/:id/like', authRequired, (req, res) => {
  const entry = db.prepare('SELECT id, user_id FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Rating not found.' });
  db.prepare('DELETE FROM entry_likes WHERE user_id = ? AND entry_id = ?').run(
    req.user.id,
    entry.id
  );
  unnotify(entry.user_id, req.user.id, 'like', entry.id);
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
router.post('/entries/:id/comments', commentLimiter, authRequired, requireVerified, (req, res) => {
  const entry = db.prepare('SELECT id, user_id FROM entries WHERE id = ?').get(req.params.id);
  if (!entry) return res.status(404).json({ error: 'Rating not found.' });
  const body = String(req.body?.body || '').trim().slice(0, 2000);
  if (!body) return res.status(400).json({ error: 'Comment cannot be empty.' });

  const info = db
    .prepare('INSERT INTO comments (entry_id, user_id, body) VALUES (?, ?, ?)')
    .run(entry.id, req.user.id, body);
  notify(entry.user_id, req.user.id, 'comment', entry.id);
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

// --- Notifications ---

const NOTIF_SELECT = `
  SELECT n.id, n.type, n.entry_id, n.created_at, n.read_at,
         a.username AS actor_username, a.avatar_url AS actor_avatar,
         e.source_id, e.item_type, e.title, e.artist
    FROM notifications n
    JOIN users a ON a.id = n.actor_id
    LEFT JOIN entries e ON e.id = n.entry_id`;

function unreadCount(userId) {
  return db
    .prepare('SELECT COUNT(*) n FROM notifications WHERE user_id = ? AND read_at IS NULL')
    .get(userId).n;
}

// GET /api/notifications  — the signed-in user's notifications (newest first)
router.get('/notifications', authRequired, (req, res) => {
  const rows = db
    .prepare(`${NOTIF_SELECT} WHERE n.user_id = ? ORDER BY n.created_at DESC LIMIT 50`)
    .all(req.user.id);
  res.json({ notifications: rows, unread: unreadCount(req.user.id) });
});

// GET /api/notifications/unread-count  — just the badge number (cheap to poll)
router.get('/notifications/unread-count', authRequired, (req, res) => {
  res.json({ unread: unreadCount(req.user.id) });
});

// POST /api/notifications/read  — mark all of the user's notifications read
router.post('/notifications/read', authRequired, (req, res) => {
  db.prepare(
    "UPDATE notifications SET read_at = datetime('now') WHERE user_id = ? AND read_at IS NULL"
  ).run(req.user.id);
  res.json({ ok: true, unread: 0 });
});

// DELETE /api/notifications  — clear all of the user's notifications
router.delete('/notifications', authRequired, (req, res) => {
  db.prepare('DELETE FROM notifications WHERE user_id = ?').run(req.user.id);
  res.json({ ok: true, unread: 0 });
});

// DELETE /api/notifications/:id  — dismiss a single notification
router.delete('/notifications/:id', authRequired, (req, res) => {
  const info = db
    .prepare('DELETE FROM notifications WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Notification not found.' });
  res.json({ ok: true, unread: unreadCount(req.user.id) });
});

export default router;

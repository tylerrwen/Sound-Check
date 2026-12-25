import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));

// SC_DB_PATH lets tests point at a throwaway database instead of the real one.
const dbPath = process.env.SC_DB_PATH || join(__dirname, '..', 'data', 'sound-check.db');
mkdirSync(dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS entries (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    source_id    TEXT NOT NULL,
    item_type    TEXT NOT NULL CHECK (item_type IN ('album','track')),
    title        TEXT NOT NULL,
    artist       TEXT NOT NULL,
    image_url    TEXT,
    release_date TEXT,
    rating       REAL NOT NULL CHECK (rating >= 0.5 AND rating <= 5),
    review       TEXT NOT NULL DEFAULT '',
    is_favorite  INTEGER NOT NULL DEFAULT 0,
    listened_on  TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, source_id)
  );

  CREATE INDEX IF NOT EXISTS idx_entries_user ON entries(user_id);
  CREATE INDEX IF NOT EXISTS idx_entries_created ON entries(created_at);

  -- Free-form tags on a rating (genres, moods, "workout", "2024-favs", …). One row
  -- per (entry, tag); cascades with the entry. Lets a user slice their own log and
  -- stats by tag. Tags are normalized (lowercase/trimmed) before insertion.
  CREATE TABLE IF NOT EXISTS entry_tags (
    entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    tag      TEXT NOT NULL,
    PRIMARY KEY (entry_id, tag)
  );

  CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag);

  CREATE TABLE IF NOT EXISTS favorites (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_type    TEXT NOT NULL CHECK (item_type IN ('album','track')),
    position     INTEGER NOT NULL CHECK (position BETWEEN 1 AND 5),
    source_id    TEXT NOT NULL,
    title        TEXT NOT NULL,
    artist       TEXT NOT NULL,
    image_url    TEXT,
    release_date TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (user_id, item_type, position),
    UNIQUE (user_id, item_type, source_id)
  );

  CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(user_id);

  CREATE TABLE IF NOT EXISTS follows (
    follower_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    followee_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (follower_id, followee_id),
    CHECK (follower_id <> followee_id)
  );

  CREATE INDEX IF NOT EXISTS idx_follows_followee ON follows(followee_id);

  CREATE TABLE IF NOT EXISTS entry_likes (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, entry_id)
  );

  CREATE INDEX IF NOT EXISTS idx_entry_likes_entry ON entry_likes(entry_id);

  CREATE TABLE IF NOT EXISTS comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id   INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_comments_entry ON comments(entry_id, created_at);

  CREATE TABLE IF NOT EXISTS notifications (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- recipient
    actor_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- who triggered it
    type       TEXT NOT NULL CHECK (type IN ('follow','comment','like')),
    entry_id   INTEGER REFERENCES entries(id) ON DELETE CASCADE,         -- context (comment/like)
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    read_at    TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at);

  -- User-curated lists ("Top 10 Albums", "Albums I Need to Hear", …). Unlike the
  -- top-5 favorites, list items don't have to be things you've rated.
  CREATE TABLE IF NOT EXISTS lists (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    ranked      INTEGER NOT NULL DEFAULT 1,   -- 1 = ordered/numbered, 0 = a plain set
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_lists_user ON lists(user_id, updated_at);

  CREATE TABLE IF NOT EXISTS list_items (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    list_id      INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
    position     INTEGER NOT NULL,
    source_id    TEXT NOT NULL,
    item_type    TEXT NOT NULL CHECK (item_type IN ('album','track')),
    title        TEXT NOT NULL,
    artist       TEXT NOT NULL,
    image_url    TEXT,
    release_date TEXT,
    note         TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (list_id, source_id)
  );

  CREATE INDEX IF NOT EXISTS idx_list_items_list ON list_items(list_id, position);

  -- Pending email-verification codes (one active code per user). The code
  -- itself is stored hashed; we track expiry and a failed-attempt count so a
  -- 6-digit code can't be brute-forced.
  CREATE TABLE IF NOT EXISTS email_verifications (
    user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    sent_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Pending password-reset codes (one active code per user). Same anti-brute-
  -- force shape as email verification: the code is stored hashed, with an expiry
  -- and a failed-attempt count so a 6-digit code can't be guessed at scale.
  CREATE TABLE IF NOT EXISTS password_resets (
    user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    code_hash  TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    attempts   INTEGER NOT NULL DEFAULT 0,
    sent_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Active login sessions. Each JWT carries a session id (its "jti"); a token is
  -- only honored while its row lives here. This makes logout a real server-side
  -- revocation (delete the row) rather than just dropping the cookie, and lets a
  -- password reset sign every device out at once.
  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

  -- Per-account login throttling. Complements the per-IP rate limiter: it tracks
  -- consecutive failed logins for a single account and imposes a temporary,
  -- progressively longer lockout so an attacker can't brute-force one user's
  -- password even from many IPs. Auto-expires (locked_until), so a legitimate
  -- user is never permanently locked out, and a success clears the row.
  CREATE TABLE IF NOT EXISTS login_throttle (
    user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    failed_count   INTEGER NOT NULL DEFAULT 0,
    last_failed_at TEXT,
    locked_until   TEXT
  );
`);

// --- Migrations for databases created before a column existed ---
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('avatar_url')) {
  db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT');
}
// Google-linked accounts store the Google "sub" (stable user id) here; they may
// have an empty password_hash since they never sign in with a password.
if (!userCols.includes('google_sub')) {
  db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL');
}
// Email verification. Grandfather in any accounts that predate this feature so
// existing users aren't suddenly flagged unverified.
if (!userCols.includes('email_verified')) {
  db.exec('ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0');
  db.exec('UPDATE users SET email_verified = 1');
}

// Usernames are unique regardless of case, matching how login and profiles look
// them up. A database that already holds clashing names can't take the index, so
// say which accounts to rename rather than refusing to start.
const usernameClashes = db
  .prepare('SELECT group_concat(username) AS names FROM users GROUP BY lower(username) HAVING COUNT(*) > 1')
  .all();
if (usernameClashes.length) {
  console.warn(
    `⚠  Usernames that differ only by case: ${usernameClashes.map((c) => c.names).join('; ')}. ` +
      'Rename the duplicates and restart to enforce unique usernames.'
  );
} else {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_lower ON users(lower(username))');
}

// Session metadata: capture the device/browser and IP at sign-in, plus a
// last-seen timestamp, so the account-security page can show a user their active
// sessions and let them revoke any that look unfamiliar.
const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
if (!sessionCols.includes('user_agent')) db.exec('ALTER TABLE sessions ADD COLUMN user_agent TEXT');
if (!sessionCols.includes('ip')) db.exec('ALTER TABLE sessions ADD COLUMN ip TEXT');
if (!sessionCols.includes('last_seen_at')) db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at TEXT');

export default db;

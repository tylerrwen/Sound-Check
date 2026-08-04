import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dataDir = join(__dirname, '..', 'data');
mkdirSync(dataDir, { recursive: true });

const db = new Database(join(dataDir, 'sound-check.db'));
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
`);

// --- Migrations for databases created before a column existed ---
const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
if (!userCols.includes('avatar_url')) {
  db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT');
}

export default db;

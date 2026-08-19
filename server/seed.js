// Populates the database with sample users and ratings so the feed has content.
// Uses the Deezer public API. Safe to re-run: it refreshes the sample users'
// ratings each time and leaves real user accounts untouched.
//
//   node server/seed.js
//
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import db from './db.js';

const BASE = 'https://api.deezer.com';

const SAMPLE_USERS = [
  { username: 'ava_listens', email: 'ava@example.com', password: 'Password1!' },
  { username: 'marcus_hifi', email: 'marcus@example.com', password: 'Password1!' },
  { username: 'nina_notes', email: 'nina@example.com', password: 'Password1!' },
  { username: 'devon_spins', email: 'devon@example.com', password: 'Password1!' },
];

// Curated album ratings. Each is looked up live on Deezer by artist + album.
const ALBUM_RATINGS = [
  { user: 'ava_listens', artist: 'Radiohead', album: 'In Rainbows', rating: 5, fav: true,
    review: 'Still the gold standard. Every texture has a purpose. Weird Fishes never misses.' },
  { user: 'marcus_hifi', artist: 'Fleetwood Mac', album: 'Rumours', rating: 4.5, fav: true,
    review: 'The Dreams / The Chain stretch is untouchable. Immaculate sequencing.' },
  { user: 'nina_notes', artist: 'Frank Ocean', album: 'Blonde', rating: 5, fav: true,
    review: 'A record that rewards patience. Feels different depending on the year you play it.' },
  { user: 'devon_spins', artist: 'Daft Punk', album: 'Discovery', rating: 4.5, fav: false,
    review: 'Pure serotonin. Digital Love into Aerodynamic is a religious experience.' },
  { user: 'ava_listens', artist: 'Tame Impala', album: 'Currents', rating: 4, fav: false,
    review: 'The low end is enormous. Loses me a little in the back half but the peaks are huge.' },
  { user: 'marcus_hifi', artist: 'Kendrick Lamar', album: 'good kid, m.A.A.d city', rating: 5, fav: true,
    review: 'A short film disguised as a rap album. The storytelling is airtight.' },
  { user: 'nina_notes', artist: 'Amy Winehouse', album: 'Back to Black', rating: 4.5, fav: false,
    review: 'That voice over those retro-soul arrangements. Timeless and heartbreaking.' },
  { user: 'devon_spins', artist: 'The Strokes', album: 'Is This It', rating: 4, fav: false,
    review: 'Lean, cool, and over before it overstays. The blueprint for a whole decade.' },
  { user: 'ava_listens', artist: 'Radiohead', album: 'OK Computer', rating: 5, fav: false,
    review: 'Came back to this after years away — somehow it keeps predicting the present.' },
  { user: 'devon_spins', artist: 'Daft Punk', album: 'Random Access Memories', rating: 4, fav: false,
    review: 'Give Life Back to Music into Instant Crush is such a warm opening run.' },
];

async function dz(path) {
  const r = await fetch(`${BASE}${path}`);
  if (!r.ok) throw new Error(`Deezer ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message || 'Deezer error');
  return j;
}

async function findAlbum(artist, album) {
  const q = encodeURIComponent(`${artist} ${album}`);
  const data = await dz(`/search/album?q=${q}&limit=10`);
  const list = data.data || [];
  const wantArtist = artist.toLowerCase();
  const wantAlbum = album.toLowerCase();
  // Prefer an exact-ish match on both artist and album title.
  return (
    list.find(
      (a) =>
        (a.artist?.name || '').toLowerCase().includes(wantArtist) &&
        a.title.toLowerCase() === wantAlbum
    ) ||
    list.find((a) => (a.artist?.name || '').toLowerCase().includes(wantArtist)) ||
    list[0] ||
    null
  );
}

function ensureUser(u) {
  const existing = db.prepare('SELECT * FROM users WHERE username = ?').get(u.username);
  if (existing) return existing;
  const hash = bcrypt.hashSync(u.password, 10);
  const info = db
    .prepare('INSERT INTO users (username, email, password_hash, email_verified) VALUES (?, ?, ?, 1)')
    .run(u.username, u.email, hash);
  return db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
}

const upsertEntry = db.prepare(`
  INSERT INTO entries
    (user_id, source_id, item_type, title, artist, image_url, release_date,
     rating, review, is_favorite, listened_on)
  VALUES (@user_id, @source_id, 'album', @title, @artist, @image_url, @release_date,
     @rating, @review, @is_favorite, @listened_on)
  ON CONFLICT(user_id, source_id) DO UPDATE SET
     rating=@rating, review=@review, is_favorite=@is_favorite, updated_at=datetime('now')
`);

// Who follows whom among the sample users, so the "Following" feed has content.
const SAMPLE_FOLLOWS = [
  ['ava_listens', 'marcus_hifi'],
  ['ava_listens', 'nina_notes'],
  ['marcus_hifi', 'ava_listens'],
  ['marcus_hifi', 'devon_spins'],
  ['nina_notes', 'ava_listens'],
  ['devon_spins', 'ava_listens'],
  ['devon_spins', 'nina_notes'],
];

// Sample comments, attached to seeded albums by title.
const SAMPLE_COMMENTS = [
  { author: 'marcus_hifi', album: 'In Rainbows', body: 'Weird Fishes is the peak, totally agree.' },
  { author: 'nina_notes', album: 'In Rainbows', body: 'This one got me through a rough winter.' },
  { author: 'ava_listens', album: 'Blonde', body: 'Self Control still wrecks me every time.' },
  { author: 'devon_spins', album: 'good kid, m.A.A.d city', body: 'The storytelling is unreal.' },
  { author: 'ava_listens', album: 'Discovery', body: 'Aerodynamic into Digital Love = pure joy.' },
];

async function run() {
  const users = {};
  for (const u of SAMPLE_USERS) users[u.username] = ensureUser(u);
  // Clear any prior sample ratings (e.g. from an earlier data source) so we don't leave stale entries.
  const clear = db.prepare('DELETE FROM entries WHERE user_id = ?');
  for (const u of Object.values(users)) clear.run(u.id);
  console.log(`Users ready: ${Object.keys(users).join(', ')}`);

  // Refresh the sample follow graph.
  const insFollow = db.prepare(
    'INSERT OR IGNORE INTO follows (follower_id, followee_id) VALUES (?, ?)'
  );
  for (const [a, b] of SAMPLE_FOLLOWS) {
    if (users[a] && users[b]) insFollow.run(users[a].id, users[b].id);
  }
  console.log(`Follows ready: ${SAMPLE_FOLLOWS.length} relationships.`);

  let ok = 0;
  for (const r of ALBUM_RATINGS) {
    try {
      const a = await findAlbum(r.artist, r.album);
      if (!a) {
        console.warn(`  ! skipped (not found): ${r.artist} — ${r.album}`);
        continue;
      }
      upsertEntry.run({
        user_id: users[r.user].id,
        source_id: `album:${a.id}`,
        title: a.title,
        artist: a.artist?.name || r.artist,
        image_url: a.cover_medium || a.cover_big || a.cover || null,
        release_date: a.release_date || null,
        rating: r.rating,
        review: r.review,
        is_favorite: r.fav ? 1 : 0,
        listened_on: null,
      });
      ok++;
      console.log(`  + ${r.user}: ${a.artist?.name} — ${a.title} (${r.rating}★)`);
    } catch (err) {
      console.warn(`  ! error for ${r.artist} — ${r.album}: ${err.message}`);
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  // Sample likes: each user likes a few of the other sample users' ratings.
  // (Likes on the sample users' old entries were cascade-removed when we
  // cleared their entries above, so we just add fresh ones.)
  const sampleIds = Object.values(users).map((u) => u.id);
  const placeholders = sampleIds.map(() => '?').join(',');
  const insLike = db.prepare('INSERT OR IGNORE INTO entry_likes (user_id, entry_id) VALUES (?, ?)');
  let likeN = 0;
  for (const u of Object.values(users)) {
    const others = db
      .prepare(
        `SELECT id FROM entries WHERE user_id != ? AND user_id IN (${placeholders})
         ORDER BY id LIMIT 3`
      )
      .all(u.id, ...sampleIds);
    for (const e of others) likeN += insLike.run(u.id, e.id).changes;
  }
  console.log(`Seeded ${likeN} likes.`);

  // Sample comments (targets are sample-user entries, so re-runs stay clean:
  // their old comments were cascade-removed when the entries were cleared).
  const insCmt = db.prepare('INSERT INTO comments (entry_id, user_id, body) VALUES (?, ?, ?)');
  let cmtN = 0;
  for (const c of SAMPLE_COMMENTS) {
    const e = db.prepare('SELECT id FROM entries WHERE title = ? LIMIT 1').get(c.album);
    if (e && users[c.author]) {
      insCmt.run(e.id, users[c.author].id, c.body);
      cmtN++;
    }
  }
  console.log(`Seeded ${cmtN} comments.`);

  console.log(`\nSeeded ${ok} ratings. Done.`);
}

run().then(() => process.exit(0));

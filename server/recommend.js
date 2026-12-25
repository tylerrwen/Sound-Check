// Personalized home shelves:
//   GET /api/new-releases   — fresh music for everyone (public).
//   GET /api/recommendations — content-based picks from the signed-in user's own
//                              reviews (auth required).
//
// Both talk to Deezer, which can be slow or rate-limited, so results are cached
// in memory and every failure degrades to an empty shelf — the home page must
// never break over a catalog hiccup.
import { Router } from 'express';
import db from './db.js';
import { authRequired } from './auth.js';
import { dz, normalizeAlbum } from './deezer.js';
import { asyncRoute } from './asyncRoute.js';

const router = Router();

const NEW_RELEASES_TTL = 60 * 60 * 1000; // 1 hour — the fresh shelf moves slowly
const REC_TTL = 30 * 60 * 1000; // 30 min — recompute a user's picks periodically
const RECENT_DAYS = 150; // "new" means released within roughly the last few months

// ---------- New releases ----------
const newReleasesCache = { at: 0, items: [] };

// True when a YYYY-MM-DD release date is within the last `days` days.
function isRecent(dateStr, days) {
  const t = Date.parse(dateStr);
  if (Number.isNaN(t)) return false;
  return t >= Date.now() - days * 24 * 60 * 60 * 1000 && t <= Date.now() + 24 * 60 * 60 * 1000;
}

// Each candidate costs one more Deezer call, and Deezer limits calls per IP, so
// keep this well under that limit.
const NEW_RELEASE_CANDIDATES = 25;

async function fetchNewReleases(limit = 18) {
  // The albums chart is "popular right now" — a good candidate pool — but its list
  // rows carry no release_date and mix in catalogue classics. So enrich each with
  // the album detail (which has the date) and keep only genuinely recent releases.
  let chart = [];
  try {
    chart = (await dz(`/chart/0/albums?limit=${NEW_RELEASE_CANDIDATES}`)).data || [];
  } catch {
    return [];
  }

  const detailed = await Promise.all(
    chart.map(async (a) => {
      try {
        const full = await dz(`/album/${a.id}`);
        return normalizeAlbum(full, full.artist);
      } catch {
        return null;
      }
    })
  );

  const albums = detailed.filter((a) => a && a.title && a.release_date);
  const recent = albums.filter((a) => isRecent(a.release_date, RECENT_DAYS));
  // Prefer the recent window; if too few qualify, fall back to newest-available so
  // the shelf is never empty — either way it's sorted newest-first.
  const pool = recent.length >= 6 ? recent : albums;
  pool.sort((x, y) => String(y.release_date).localeCompare(String(x.release_date)));
  return pool.slice(0, limit);
}

// Visitors who arrive while the shelf is loading share that one load.
let newReleasesLoading = null;

router.get('/new-releases', asyncRoute(async (req, res) => {
  if (newReleasesCache.items.length && Date.now() - newReleasesCache.at < NEW_RELEASES_TTL) {
    return res.json({ items: newReleasesCache.items });
  }
  try {
    newReleasesLoading ??= fetchNewReleases().finally(() => (newReleasesLoading = null));
    const items = await newReleasesLoading;
    if (items.length) {
      newReleasesCache.at = Date.now();
      newReleasesCache.items = items;
    }
    res.json({ items });
  } catch {
    res.json({ items: [] });
  }
}));

// ---------- Recommendations from a user's reviews ----------
const recCache = new Map(); // userId -> { at, data }

// The artists this user rated highly, strongest affinity first. These seed the
// discovery: their rating leads, then how many of the artist's items they logged,
// then recency — so a recent 5★ outranks an old lukewarm favorite.
function seedArtists(userId, limit = 3) {
  return db
    .prepare(
      `SELECT artist, MAX(rating) AS best, COUNT(*) AS n, MAX(updated_at) AS last
         FROM entries
        WHERE user_id = ? AND rating >= 4 AND TRIM(artist) <> ''
        GROUP BY lower(artist)
        ORDER BY best DESC, n DESC, last DESC
        LIMIT ?`
    )
    .all(userId, limit);
}

function ratedSourceIds(userId) {
  return new Set(
    db.prepare('SELECT source_id FROM entries WHERE user_id = ?').all(userId).map((r) => r.source_id)
  );
}

function ratedArtistNames(userId) {
  return new Set(
    db
      .prepare("SELECT DISTINCT lower(artist) AS a FROM entries WHERE user_id = ? AND TRIM(artist) <> ''")
      .all(userId)
      .map((r) => r.a)
  );
}

async function recommendFor(userId) {
  const seeds = seedArtists(userId);
  if (!seeds.length) return { items: [], seeds: [] };

  const ratedIds = ratedSourceIds(userId);
  const known = ratedArtistNames(userId);

  // For each seed artist: resolve it to a Deezer id, then collect the artists
  // Deezer considers related — skipping any the user already has in their library.
  const discovered = new Map(); // artistId -> { artist, because }
  await Promise.all(
    seeds.map(async (s) => {
      try {
        const found = await dz(`/search/artist?limit=1&q=${encodeURIComponent(s.artist)}`);
        const artist = found.data?.[0];
        if (!artist) return;
        const related = (await dz(`/artist/${artist.id}/related?limit=8`)).data || [];
        for (const r of related) {
          if (known.has(String(r.name || '').toLowerCase())) continue;
          if (!discovered.has(r.id)) discovered.set(r.id, { artist: r, because: s.artist });
        }
      } catch { /* skip this seed */ }
    })
  );

  // Rank discovered artists by popularity, then pull one representative (latest)
  // album from each — dropping anything the user has already rated.
  const picks = [...discovered.values()]
    .sort((a, b) => (b.artist.nb_fan || 0) - (a.artist.nb_fan || 0))
    .slice(0, 10);

  const items = [];
  await Promise.all(
    picks.map(async ({ artist, because }) => {
      try {
        const album = (await dz(`/artist/${artist.id}/albums?limit=1`)).data?.[0];
        if (!album) return;
        const normalized = normalizeAlbum({ ...album, artist });
        if (ratedIds.has(normalized.source_id)) return;
        items.push({ ...normalized, because });
      } catch { /* skip this pick */ }
    })
  );

  items.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  return { items: items.slice(0, 12), seeds: seeds.map((s) => s.artist) };
}

router.get('/recommendations', authRequired, asyncRoute(async (req, res) => {
  const cached = recCache.get(req.user.id);
  if (cached && Date.now() - cached.at < REC_TTL) return res.json(cached.data);
  try {
    const data = await recommendFor(req.user.id);
    // An empty result may just mean Deezer was down, so try again next time.
    if (data.items.length) recCache.set(req.user.id, { at: Date.now(), data });
    res.json(data);
  } catch {
    res.json({ items: [], seeds: [] });
  }
}));

export default router;

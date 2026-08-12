import { Router } from 'express';

const router = Router();

// Deezer public API — no key or auth required, returns full discographies.
const BASE = 'https://api.deezer.com';

async function dz(path) {
  const resp = await fetch(`${BASE}${path}`);
  if (!resp.ok) throw new Error(`Deezer request failed (${resp.status})`);
  const data = await resp.json();
  if (data && data.error) {
    throw new Error(data.error.message || 'Deezer API error');
  }
  return data;
}

// --- Formatting helpers for the descriptor lines ---
// Deezer's public API carries no editorial bios or descriptions, so we build
// honest, factual summaries out of the metadata it does return (fan counts,
// track counts, durations, labels, release dates, explicit flags).

function fmtCount(n) {
  n = Number(n);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, '')}K`;
  return String(n);
}

function fmtDurationLong(sec) {
  sec = Number(sec);
  if (!Number.isFinite(sec) || sec <= 0) return null;
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m} min`;
}

function fmtYear(date) {
  const m = /^(\d{4})/.exec(String(date || ''));
  return m ? m[1] : null;
}

// Join the truthy parts with a middot separator; null if nothing to show.
function metaLine(parts) {
  const kept = parts.filter(Boolean);
  return kept.length ? kept.join(' · ') : null;
}

function normalizeArtist(a) {
  const fans = fmtCount(a.nb_fan);
  const albums = a.nb_album != null ? `${a.nb_album} album${a.nb_album === 1 ? '' : 's'}` : null;
  return {
    id: String(a.id),
    name: a.name,
    nb_album: a.nb_album ?? null,
    nb_fan: a.nb_fan ?? null,
    genre: null,
    formed_year: null,
    image_url: a.picture_medium || a.picture_big || a.picture || null,
    biography: null,
    description: metaLine([fans ? `${fans} fans on Deezer` : null, albums]),
  };
}

function normalizeAlbum(a, artist) {
  const artistObj = a.artist || artist || {};
  const tracks = a.nb_tracks != null ? `${a.nb_tracks} track${a.nb_tracks === 1 ? '' : 's'}` : null;
  const description = metaLine([
    tracks,
    fmtDurationLong(a.duration),
    a.explicit_lyrics ? 'Explicit' : null,
    a.fans ? `${fmtCount(a.fans)} fans` : null,
    a.label ? `Label: ${a.label}` : null,
  ]);
  return {
    source_id: `album:${a.id}`,
    item_type: 'album',
    title: a.title,
    artist: artistObj.name || '',
    artist_id: artistObj.id != null ? String(artistObj.id) : null,
    image_url: a.cover_medium || a.cover_big || a.cover || null,
    release_date: a.release_date || null,
    record_type: a.record_type || 'album',
    genre: null,
    label: a.label || null,
    nb_tracks: a.nb_tracks ?? null,
    fans: a.fans ?? null,
    explicit: !!a.explicit_lyrics,
    description,
  };
}

function normalizeTrack(t, album) {
  const year = fmtYear(t.release_date || album?.release_date);
  const description = metaLine([
    year ? `Released ${year}` : null,
    t.explicit_lyrics ? 'Explicit' : null,
  ]);
  return {
    source_id: `track:${t.id}`,
    item_type: 'track',
    title: t.title,
    artist: t.artist?.name || album?.artist?.name || '',
    album: album?.title || t.album?.title || null,
    image_url: album?.cover_medium || t.album?.cover_medium || null,
    release_date: album?.release_date || null,
    duration_ms: t.duration ? Number(t.duration) * 1000 : null,
    explicit: !!t.explicit_lyrics,
    genre: null,
    description,
  };
}

// GET /api/search?q=  — search for artists
router.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ artists: [] });
  try {
    const data = await dz(`/search/artist?q=${encodeURIComponent(q)}&limit=24`);
    res.json({ artists: (data.data || []).map(normalizeArtist) });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/artists/:id/albums  — an artist's full discography
router.get('/artists/:id/albums', async (req, res) => {
  try {
    const [artist, albumsData] = await Promise.all([
      dz(`/artist/${encodeURIComponent(req.params.id)}`).catch(() => null),
      dz(`/artist/${encodeURIComponent(req.params.id)}/albums?limit=300`),
    ]);
    const albums = (albumsData.data || [])
      .map((a) => normalizeAlbum(a, artist))
      .sort((a, b) => (b.release_date || '').localeCompare(a.release_date || ''));
    res.json({ artist: artist ? normalizeArtist(artist) : null, albums });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/albums/:id  — album detail + its track listing
router.get('/albums/:id', async (req, res) => {
  try {
    const a = await dz(`/album/${encodeURIComponent(req.params.id)}`);
    const album = normalizeAlbum(a, a.artist);
    if (a.genres?.data?.length) album.genre = a.genres.data.map((g) => g.name).join(', ');
    const tracks = (a.tracks?.data || []).map((t) => normalizeTrack(t, a));
    res.json({ album, tracks });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// GET /api/tracks/:id  — a single track with its album/artist context
router.get('/tracks/:id', async (req, res) => {
  try {
    const t = await dz(`/track/${encodeURIComponent(req.params.id)}`);
    const album = t.album || null;
    const track = normalizeTrack(t, album);
    track.release_date = t.release_date || album?.release_date || null;
    track.artist_id =
      t.artist?.id != null ? String(t.artist.id) : album?.artist?.id != null ? String(album.artist.id) : null;
    track.album_id = album?.id != null ? String(album.id) : null;
    res.json({ track });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

export default router;

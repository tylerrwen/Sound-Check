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

function normalizeArtist(a) {
  return {
    id: String(a.id),
    name: a.name,
    nb_album: a.nb_album ?? null,
    genre: null,
    formed_year: null,
    image_url: a.picture_medium || a.picture_big || a.picture || null,
    biography: null,
  };
}

function normalizeAlbum(a, artist) {
  const artistObj = a.artist || artist || {};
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
    description: null,
  };
}

function normalizeTrack(t, album) {
  return {
    source_id: `track:${t.id}`,
    item_type: 'track',
    title: t.title,
    artist: t.artist?.name || album?.artist?.name || '',
    album: album?.title || t.album?.title || null,
    image_url: album?.cover_medium || t.album?.cover_medium || null,
    release_date: album?.release_date || null,
    duration_ms: t.duration ? Number(t.duration) * 1000 : null,
    genre: null,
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

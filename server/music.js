import { Router } from 'express';
import { dz, normalizeArtist, normalizeAlbum, normalizeTrack } from './deezer.js';
import { asyncRoute } from './asyncRoute.js';

const router = Router();

// GET /api/search?q=  — search for artists and albums
router.get('/search', asyncRoute(async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.json({ artists: [], albums: [] });
  try {
    const [artists, albums] = await Promise.all(
      ['artist', 'album'].map((type) => dz(`/search/${type}?q=${encodeURIComponent(q)}&limit=24`))
    );
    res.json({
      artists: (artists.data || []).map(normalizeArtist),
      albums: (albums.data || []).map((a) => normalizeAlbum(a)),
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}));

// GET /api/artists/:id/albums  — an artist's full discography
router.get('/artists/:id/albums', asyncRoute(async (req, res) => {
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
}));

// GET /api/albums/:id  — album detail + its track listing
router.get('/albums/:id', asyncRoute(async (req, res) => {
  try {
    const a = await dz(`/album/${encodeURIComponent(req.params.id)}`);
    const album = normalizeAlbum(a, a.artist);
    if (a.genres?.data?.length) album.genre = a.genres.data.map((g) => g.name).join(', ');
    const tracks = (a.tracks?.data || []).map((t) => normalizeTrack(t, a));
    res.json({ album, tracks });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}));

// GET /api/tracks/:id  — a single track with its album/artist context
router.get('/tracks/:id', asyncRoute(async (req, res) => {
  try {
    const t = await dz(`/track/${encodeURIComponent(req.params.id)}`);
    const album = t.album || null;
    const track = normalizeTrack(t, album);
    track.artist_id =
      t.artist?.id != null ? String(t.artist.id) : album?.artist?.id != null ? String(album.artist.id) : null;
    track.album_id = album?.id != null ? String(album.id) : null;
    res.json({ track });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}));

export default router;

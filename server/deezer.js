// Deezer public API client + normalizers.
//
// Deezer needs no key or auth and returns full discographies. This module owns
// the single fetch helper and the shape-normalization so every route (catalog
// browsing, new releases, recommendations) speaks one internal vocabulary.
const BASE = 'https://api.deezer.com';

export async function dz(path) {
  // Cap every call so a slow/hung Deezer response can't stall a request that
  // fans out to many album lookups (e.g. the new-releases enrichment).
  const resp = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(8000) });
  if (!resp.ok) throw new Error(`Deezer request failed (${resp.status})`);
  const data = await resp.json();
  if (data && data.error) {
    throw Object.assign(new Error(data.error.message || 'Deezer API error'), { code: data.error.code });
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

export function normalizeArtist(a) {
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

export function normalizeAlbum(a, artist) {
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

export function normalizeTrack(t, album) {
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
    release_date: t.release_date || album?.release_date || null,
    duration_ms: t.duration ? Number(t.duration) * 1000 : null,
    // Deezer ships a free 30-second MP3 preview on every track; surface it so the
    // client can offer inline playback. Null for the rare track without one.
    preview: t.preview || null,
    explicit: !!t.explicit_lyrics,
    genre: null,
    description,
  };
}

const NO_DATA = 800; // Deezer's error code for an id that doesn't exist

// The catalog's own details for a source_id ("album:123" / "track:123"), or null
// if there is no such item. Throws when Deezer can't be reached.
export async function lookupItem(source_id) {
  const m = /^(album|track):(\d+)$/.exec(source_id);
  if (!m) return null;
  try {
    const data = await dz(`/${m[1]}/${m[2]}`);
    return m[1] === 'album' ? normalizeAlbum(data) : normalizeTrack(data, data.album);
  } catch (err) {
    if (err.code === NO_DATA) return null;
    throw err;
  }
}

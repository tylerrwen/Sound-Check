// ---------- State ----------
const state = {
  token: localStorage.getItem('sc_token') || null,
  user: JSON.parse(localStorage.getItem('sc_user') || 'null'),
};

const viewEl = document.getElementById('view');
const navEl = document.getElementById('nav');
const modalRoot = document.getElementById('modal-root');
const toastEl = document.getElementById('toast');

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (state.token) headers['Authorization'] = `Bearer ${state.token}`;
  const resp = await fetch(`/api${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `Request failed (${resp.status})`);
  return data;
}

// ---------- Helpers ----------
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

function starHtml(rating) {
  let out = '';
  for (let i = 1; i <= 5; i++) {
    if (rating >= i) out += '★';
    else if (rating >= i - 0.5) out += '⯨';
    else out += '<span class="empty">★</span>';
  }
  return `<span class="stars">${out}</span>`;
}

function cover(url, extraClass = '', icon = '♫') {
  if (url) return `<img class="cover ${extraClass}" src="${esc(url)}" loading="lazy" alt="" />`;
  return `<div class="cover placeholder ${extraClass}">${icon}</div>`;
}

// Round profile picture; falls back to the user's first initial.
function avatarImg(url, name, cls = '') {
  if (url) return `<img class="avatar ${cls}" src="${esc(url)}" alt="" />`;
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  return `<div class="avatar placeholder ${cls}">${esc(initial)}</div>`;
}

// Center-crop + downscale a chosen image to a square JPEG data URL (keeps uploads small).
function downscaleImage(file, size = 256) {
  return new Promise((resolve, reject) => {
    if (!/^image\/(png|jpe?g|webp)$/.test(file.type)) {
      return reject(new Error('Use a PNG, JPEG or WebP image.'));
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read that file.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('That image could not be loaded.'));
      img.onload = () => {
        const s = Math.min(img.width, img.height);
        const sx = (img.width - s) / 2;
        const sy = (img.height - s) / 2;
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, sx, sy, s, s, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// Prompt for a file, then upload it as the current user's avatar.
function pickAndUploadAvatar() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  input.onchange = async () => {
    const file = input.files && input.files[0];
    if (!file) return;
    try {
      const image = await downscaleImage(file, 256);
      const res = await api('/auth/avatar', { method: 'PUT', body: { image } });
      setSession(state.token, res.user);
      toast('Profile photo updated ✓');
      route();
    } catch (err) {
      toast(err.message);
    }
  };
  input.click();
}

async function removeAvatar() {
  try {
    const res = await api('/auth/avatar', { method: 'DELETE' });
    setSession(state.token, res.user);
    toast('Profile photo removed');
    route();
  } catch (err) {
    toast(err.message);
  }
}

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (toastEl.hidden = true), 2200);
}

function loading() {
  viewEl.innerHTML = `<div class="spinner">Loading…</div>`;
}

function idFromSource(source_id) {
  return source_id.split(':')[1];
}

// ---------- Session ----------
function setSession(token, user) {
  state.token = token;
  state.user = user;
  localStorage.setItem('sc_token', token);
  localStorage.setItem('sc_user', JSON.stringify(user));
  renderNav();
}

function logout() {
  state.token = null;
  state.user = null;
  localStorage.removeItem('sc_token');
  localStorage.removeItem('sc_user');
  renderNav();
  location.hash = '#/feed';
}

function renderNav() {
  if (state.user) {
    navEl.innerHTML = `
      <a class="nav-profile" href="#/me">${avatarImg(state.user.avatar_url, state.user.username, 'avatar-sm')}Profile</a>
      <a href="#/feed">Feed</a>
      <button id="logout-btn">Log out</button>`;
    document.getElementById('logout-btn').onclick = logout;
  } else {
    navEl.innerHTML = `
      <a href="#/feed">Feed</a>
      <a class="btn-primary" href="#/login">Sign in</a>`;
  }
}

// ---------- Rating modal ----------
async function openRateModal(item) {
  if (!state.user) {
    location.hash = '#/login';
    return toast('Sign in to rate music.');
  }

  // Fetch any existing rating for this item.
  let existing = null;
  try {
    const r = await api(`/entries/by-source/${encodeURIComponent(item.source_id)}`);
    existing = r.entry;
  } catch {}

  let rating = existing ? existing.rating : 0;
  const state_local = {
    review: existing ? existing.review : '',
    favorite: existing ? !!existing.is_favorite : false,
    listened_on: existing ? existing.listened_on || '' : '',
  };

  modalRoot.hidden = false;
  modalRoot.innerHTML = `
    <div class="modal">
      <div class="m-head">
        ${cover(item.image_url, '', item.item_type === 'track' ? '♪' : '♫').replace('cover', 'cover mhimg')}
        <div>
          <div class="badge">${item.item_type}</div>
          <h3>${esc(item.title)}</h3>
          <div class="by">${esc(item.artist)}</div>
        </div>
      </div>

      <div class="starpick" id="starpick">
        ${[1, 2, 3, 4, 5].map((i) => `<span data-v="${i}">★</span>`).join('')}
      </div>
      <div class="rate-label" id="rate-label"></div>

      <div class="field">
        <label>Review (optional)</label>
        <textarea id="rv-review" rows="4" placeholder="What did you think?">${esc(state_local.review)}</textarea>
      </div>
      <div class="field">
        <label>Date listened (optional)</label>
        <input type="date" id="rv-date" value="${esc(state_local.listened_on)}" />
      </div>
      <label class="check-row">
        <input type="checkbox" id="rv-fav" ${state_local.favorite ? 'checked' : ''} /> ❤ Mark as favorite
      </label>

      <div class="actions">
        ${existing ? '<button class="btn btn-danger btn-sm" id="rv-delete">Remove</button>' : ''}
        <div class="spacer"></div>
        <button class="btn btn-sm" id="rv-cancel">Cancel</button>
        <button class="btn btn-accent btn-sm" id="rv-save">${existing ? 'Update' : 'Save'}</button>
      </div>
    </div>`;

  // fix the modal cover image sizing (m-head img rule targets img)
  const mimg = modalRoot.querySelector('.mhimg');
  if (mimg && mimg.tagName === 'DIV') {
    mimg.style.cssText = 'width:76px;height:76px;border-radius:8px;font-size:30px;';
  } else if (mimg) {
    mimg.style.cssText = 'width:76px;height:76px;border-radius:8px;object-fit:cover;';
  }

  const starpick = document.getElementById('starpick');
  const label = document.getElementById('rate-label');
  const spans = [...starpick.querySelectorAll('span')];

  function paint(val) {
    spans.forEach((sp) => {
      const v = Number(sp.dataset.v);
      sp.classList.toggle('on', val >= v - 0.25);
      sp.textContent = val >= v ? '★' : val >= v - 0.5 ? '⯨' : '★';
    });
    label.textContent = val ? `${val} / 5` : 'Click to rate (click left half for ½)';
  }
  paint(rating);

  starpick.addEventListener('mousemove', (e) => {
    const sp = e.target.closest('span');
    if (!sp) return;
    const rect = sp.getBoundingClientRect();
    const half = e.clientX - rect.left < rect.width / 2;
    paint(Number(sp.dataset.v) - (half ? 0.5 : 0));
  });
  starpick.addEventListener('mouseleave', () => paint(rating));
  starpick.addEventListener('click', (e) => {
    const sp = e.target.closest('span');
    if (!sp) return;
    const rect = sp.getBoundingClientRect();
    const half = e.clientX - rect.left < rect.width / 2;
    rating = Number(sp.dataset.v) - (half ? 0.5 : 0);
    paint(rating);
  });

  const close = () => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  };
  modalRoot.onclick = (e) => { if (e.target === modalRoot) close(); };
  document.getElementById('rv-cancel').onclick = close;

  document.getElementById('rv-save').onclick = async () => {
    if (!rating) return toast('Pick a star rating first.');
    try {
      await api('/entries', {
        method: 'POST',
        body: {
          source_id: item.source_id,
          item_type: item.item_type,
          title: item.title,
          artist: item.artist,
          image_url: item.image_url,
          release_date: item.release_date,
          rating,
          review: document.getElementById('rv-review').value,
          is_favorite: document.getElementById('rv-fav').checked,
          listened_on: document.getElementById('rv-date').value || null,
        },
      });
      close();
      toast('Saved ✓');
      route(); // refresh current view
    } catch (err) {
      toast(err.message);
    }
  };

  if (existing) {
    document.getElementById('rv-delete').onclick = async () => {
      try {
        await api(`/entries/${existing.id}`, { method: 'DELETE' });
        close();
        toast('Removed');
        route();
      } catch (err) {
        toast(err.message);
      }
    };
  }
}

// ---------- Views ----------
async function renderFeed() {
  loading();
  const { entries } = await api('/feed');
  if (!entries.length) {
    viewEl.innerHTML = `
      <div class="center-note">
        <h2>Welcome to Sound-Check 🎧</h2>
        <p>Search for an artist above to find albums and songs, then rate and review them.</p>
        ${!state.user ? '<p><a class="btn btn-accent" href="#/login">Create an account</a></p>' : ''}
      </div>`;
    return;
  }
  viewEl.innerHTML = `
    <div class="section-title">Recent activity</div>
    <div class="grid">${entries.map(entryCard).join('')}</div>`;
  wireCards();
}

function entryCard(e) {
  const icon = e.item_type === 'track' ? '♪' : '♫';
  return `
    <div class="card" data-open="${e.item_type}:${esc(idFromSource(e.source_id))}">
      <div class="entry-cover-wrap">
        ${cover(e.image_url, '', icon)}
        ${e.is_favorite ? '<div class="fav-flag">❤</div>' : ''}
      </div>
      <div class="meta">
        <div class="title">${esc(e.title)}</div>
        <div class="sub">${esc(e.artist)}</div>
        <div class="row">
          ${starHtml(e.rating)}
          ${e.username ? `<a class="badge badge-user" href="#/u/${esc(e.username)}">${avatarImg(e.avatar_url, e.username, 'avatar-xs')}@${esc(e.username)}</a>` : `<span class="badge">${e.item_type}</span>`}
        </div>
        ${e.review ? `<div class="review-text">“${esc(e.review)}”</div>` : ''}
      </div>
    </div>`;
}

async function renderSearch(q) {
  loading();
  const input = document.getElementById('search-input');
  if (input && !input.value) input.value = q;
  let data;
  try {
    data = await api(`/search?q=${encodeURIComponent(q)}`);
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
    return;
  }
  const artists = data.artists || [];
  if (!artists.length) {
    viewEl.innerHTML = `<div class="center-note">No artists found for “${esc(q)}”.</div>`;
    return;
  }
  viewEl.innerHTML = `
    <div class="section-title">Artists matching “${esc(q)}”</div>
    <div class="grid">
      ${artists
        .map(
          (a) => `
        <div class="card" data-artist="${esc(a.id)}">
          ${cover(a.image_url, '', '🎤')}
          <div class="meta">
            <div class="title">${esc(a.name)}</div>
            <div class="sub">${a.nb_album != null ? `${a.nb_album} album${a.nb_album === 1 ? '' : 's'}` : 'Artist'}</div>
          </div>
        </div>`
        )
        .join('')}
    </div>`;
  viewEl.querySelectorAll('[data-artist]').forEach((el) => {
    el.onclick = () => (location.hash = `#/artist/${el.dataset.artist}`);
  });
}

async function renderArtist(id) {
  loading();
  const { artist, albums } = await api(`/artists/${encodeURIComponent(id)}/albums`);
  const name = artist?.name || albums[0]?.artist || 'Artist';
  const image = artist?.image_url || albums[0]?.image_url || null;
  viewEl.innerHTML = `
    <div class="artist-hero">
      ${image ? `<img src="${esc(image)}" alt="" />` : ''}
      <div>
        <h1>${esc(name)}</h1>
        <div class="muted">${albums.length} release${albums.length === 1 ? '' : 's'}</div>
      </div>
    </div>
    <div class="section-title">Discography</div>
    ${
      albums.length
        ? `<div class="grid">${albums.map(albumCard).join('')}</div>`
        : `<div class="center-note">No albums found for this artist.</div>`
    }`;
  wireCards();
}

function albumCard(a) {
  const year = a.release_date ? String(a.release_date).slice(0, 4) : '';
  const type = a.record_type && a.record_type !== 'album' ? a.record_type : '';
  return `
    <div class="card" data-open="album:${esc(idFromSource(a.source_id))}">
      ${cover(a.image_url)}
      <div class="meta">
        <div class="title">${esc(a.title)}</div>
        <div class="row">
          <span class="sub">${esc(year)}</span>
          ${type ? `<span class="badge">${esc(type)}</span>` : ''}
        </div>
      </div>
    </div>`;
}

async function renderAlbum(id) {
  loading();
  const { album, tracks } = await api(`/albums/${encodeURIComponent(id)}`);

  // Fetch this user's ratings so we can annotate.
  let myMap = {};
  if (state.user) {
    try {
      const mine = await api('/entries');
      mine.entries.forEach((e) => (myMap[e.source_id] = e));
    } catch {}
  }
  const myAlbum = myMap[album.source_id];

  viewEl.innerHTML = `
    <div class="album-head">
      ${cover(album.image_url).replace('class="cover"', 'style="width:240px;height:240px;border-radius:12px;object-fit:cover" class="cover"')}
      <div class="info">
        <div class="badge">album</div>
        <h1>${esc(album.title)}</h1>
        <div class="by">${
          album.artist_id
            ? `<a class="artist-link" href="#/artist/${esc(album.artist_id)}">${esc(album.artist)}</a>`
            : esc(album.artist)
        }${album.release_date ? ` · ${esc(album.release_date)}` : ''}</div>
        ${album.genre ? `<div class="muted" style="margin-top:6px">${esc(album.genre)}</div>` : ''}
        <div class="hero-actions btn-row">
          <button class="btn btn-accent" id="rate-album">
            ${myAlbum ? `Your rating: ${myAlbum.rating}★ — Edit` : 'Rate this album'}
          </button>
          <a class="btn" href="#/artist/${esc(album.artist_id)}">More by artist</a>
        </div>
        ${album.description ? `<div class="desc">${esc(album.description)}</div>` : ''}
      </div>
    </div>

    <div class="section-title">Tracks</div>
    ${
      tracks.length
        ? `<div class="tracklist">${tracks
            .map((t, i) => {
              const mine = myMap[t.source_id];
              return `
              <div class="track-row" data-track='${esc(JSON.stringify(t))}'>
                <div class="num">${i + 1}</div>
                <div class="tname">${esc(t.title)}</div>
                ${mine ? `<div class="yourrating">${'★'.repeat(Math.floor(mine.rating))}${mine.rating % 1 ? '½' : ''}</div>` : ''}
                <button class="btn btn-sm rate-track">${mine ? 'Edit' : 'Rate'}</button>
              </div>`;
            })
            .join('')}</div>`
        : `<div class="center-note">No track listing available for this album.</div>`
    }`;

  document.getElementById('rate-album').onclick = () => openRateModal(album);
  viewEl.querySelectorAll('.track-row').forEach((row) => {
    const t = JSON.parse(row.dataset.track);
    row.querySelector('.rate-track').onclick = (e) => {
      e.stopPropagation();
      openRateModal(t);
    };
  });
}

async function renderProfile(username) {
  loading();
  let data, isMe;
  if (username) {
    data = await api(`/users/${encodeURIComponent(username)}`);
    isMe = state.user && state.user.username.toLowerCase() === username.toLowerCase();
  } else {
    if (!state.user) return (location.hash = '#/login');
    data = await api(`/users/${encodeURIComponent(state.user.username)}`);
    isMe = true;
  }
  const { user, entries, stats } = data;
  const favs = data.favorites || { albums: [], tracks: [] };

  viewEl.innerHTML = `
    <div class="section-title">${isMe ? 'Your profile' : `@${esc(user.username)}`}</div>
    <div class="profile-head">
      ${avatarImg(user.avatar_url, user.username, 'avatar-lg')}
      <div class="profile-id">
        <h1 style="margin:0 0 4px">@${esc(user.username)}</h1>
        ${
          isMe
            ? `<div class="btn-row">
                 <button class="btn btn-sm" id="avatar-change">${user.avatar_url ? 'Change photo' : 'Add photo'}</button>
                 ${user.avatar_url ? '<button class="btn btn-sm btn-danger" id="avatar-remove">Remove</button>' : ''}
               </div>`
            : ''
        }
      </div>
    </div>
    <div class="stats">
      <div class="stat"><div class="n">${stats.count}</div><div class="l">Ratings</div></div>
      <div class="stat"><div class="n">${stats.average ?? '—'}</div><div class="l">Avg score</div></div>
      <div class="stat"><div class="n">${stats.albums}</div><div class="l">Albums</div></div>
      <div class="stat"><div class="n">${stats.tracks}</div><div class="l">Tracks</div></div>
      <div class="stat"><div class="n">${stats.favorites}</div><div class="l">❤ Favorites</div></div>
    </div>

    ${favSection('★ Top 5 albums', 'album', favs.albums, isMe)}
    ${favSection('★ Top 5 songs', 'track', favs.tracks, isMe)}

    <div class="section-title">${isMe ? 'Your log' : 'Their log'}</div>
    ${
      entries.length
        ? `<div class="grid">${entries.map(entryCard).join('')}</div>`
        : `<div class="center-note">No ratings yet. Search for an artist to get started.</div>`
    }`;
  wireCards();

  // Avatar controls (own profile only).
  const changeBtn = document.getElementById('avatar-change');
  if (changeBtn) changeBtn.onclick = pickAndUploadAvatar;
  const removeBtn = document.getElementById('avatar-remove');
  if (removeBtn) removeBtn.onclick = removeAvatar;

  // Open the editor for a top-5 list (own profile only).
  viewEl.querySelectorAll('[data-edit-fav]').forEach((b) => {
    b.onclick = () => {
      const type = b.dataset.editFav;
      const current = type === 'album' ? favs.albums : favs.tracks;
      const candidates = entries.filter((e) => e.item_type === type);
      openFavoritesEditor(type, current, candidates);
    };
  });

  // Clicking a favorite tile opens the album, or the rating modal for a track.
  viewEl.querySelectorAll('[data-fav-open]').forEach((el) => {
    el.onclick = () => {
      const f = JSON.parse(el.dataset.favOpen);
      if (el.dataset.type === 'album') location.hash = `#/album/${idFromSource(f.source_id)}`;
      else openRateModal({ ...f, item_type: 'track' });
    };
  });
}

// A "Top 5" strip on a profile. `list` is ordered; shows an Edit button when isMe.
function favSection(title, item_type, list, isMe) {
  const icon = item_type === 'track' ? '♪' : '♫';
  const tiles = list.length
    ? list
        .map(
          (f, i) => `
      <div class="fav-tile" data-type="${item_type}" data-fav-open='${esc(JSON.stringify(f))}'>
        <div class="fav-rank">${i + 1}</div>
        ${cover(f.image_url, 'fav-cover', icon)}
        <div class="fav-t">${esc(f.title)}</div>
        <div class="fav-a">${esc(f.artist)}</div>
      </div>`
        )
        .join('')
    : `<div class="fav-empty">${isMe ? 'No favorites yet — hit Edit to pick your top 5.' : 'None chosen yet.'}</div>`;
  return `
    <div class="fav-head">
      <div class="section-title" style="margin:0">${title}</div>
      ${isMe ? `<button class="btn btn-sm" data-edit-fav="${item_type}">Edit</button>` : ''}
    </div>
    <div class="fav-row">${tiles}</div>`;
}

// Modal for editing one top-5 list: reorder/remove current picks, add from rated items.
function openFavoritesEditor(item_type, current, candidates) {
  const noun = item_type === 'album' ? 'albums' : 'songs';
  const icon = item_type === 'track' ? '♪' : '♫';
  let selected = current.map((f) => ({
    source_id: f.source_id,
    title: f.title,
    artist: f.artist,
    image_url: f.image_url,
    release_date: f.release_date,
  }));

  modalRoot.hidden = false;
  const close = () => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  };
  modalRoot.onclick = (e) => { if (e.target === modalRoot) close(); };

  const move = (i, dir) => {
    const j = i + dir;
    if (j < 0 || j >= selected.length) return;
    [selected[i], selected[j]] = [selected[j], selected[i]];
    draw();
  };
  const remove = (i) => { selected.splice(i, 1); draw(); };
  const add = (c) => {
    if (selected.length >= 5) return toast('You can pick up to 5.');
    if (selected.some((s) => s.source_id === c.source_id)) return;
    selected.push({
      source_id: c.source_id,
      title: c.title,
      artist: c.artist,
      image_url: c.image_url,
      release_date: c.release_date,
    });
    draw();
  };

  async function save() {
    try {
      await api('/favorites', { method: 'PUT', body: { item_type, items: selected } });
      close();
      toast('Favorites saved ✓');
      route();
    } catch (err) {
      toast(err.message);
    }
  }

  function draw() {
    const chosen = new Set(selected.map((s) => s.source_id));
    const available = candidates.filter((c) => !chosen.has(c.source_id));
    const full = selected.length >= 5;
    modalRoot.innerHTML = `
      <div class="modal fav-modal">
        <h3 style="margin:0 0 4px">Your top 5 ${noun}</h3>
        <div class="muted" style="font-size:12.5px;margin-bottom:14px">${selected.length}/5 chosen · reorder with ↑ ↓</div>

        <div class="fav-edit-list">
          ${
            selected.length
              ? selected
                  .map(
                    (s, i) => `
            <div class="fav-edit-row">
              <span class="fav-pos">${i + 1}</span>
              ${cover(s.image_url, 'fav-mini', icon)}
              <div class="fav-edit-meta"><div class="fav-t">${esc(s.title)}</div><div class="fav-a">${esc(s.artist)}</div></div>
              <div class="fav-edit-btns">
                <button class="btn btn-sm" data-up="${i}" ${i === 0 ? 'disabled' : ''}>↑</button>
                <button class="btn btn-sm" data-down="${i}" ${i === selected.length - 1 ? 'disabled' : ''}>↓</button>
                <button class="btn btn-sm btn-danger" data-rm="${i}">✕</button>
              </div>
            </div>`
                  )
                  .join('')
              : `<div class="muted">Nothing selected yet — add up to 5 below.</div>`
          }
        </div>

        <div class="section-title" style="margin:16px 0 8px">Add from your rated ${noun}</div>
        <div class="fav-pick-list">
          ${
            available.length
              ? available
                  .map(
                    (c, idx) => `
            <div class="fav-pick-row">
              ${cover(c.image_url, 'fav-mini', icon)}
              <div class="fav-edit-meta"><div class="fav-t">${esc(c.title)}</div><div class="fav-a">${esc(c.artist)}</div></div>
              <button class="btn btn-sm btn-accent" data-add="${idx}" ${full ? 'disabled' : ''}>+ Add</button>
            </div>`
                  )
                  .join('')
              : `<div class="muted">${
                  candidates.length
                    ? `All your rated ${noun} are already in the list.`
                    : `Rate some ${noun} first, then you can add them here.`
                }</div>`
          }
        </div>

        <div class="actions">
          <div class="spacer"></div>
          <button class="btn btn-sm" id="fav-cancel">Cancel</button>
          <button class="btn btn-accent btn-sm" id="fav-save">Save</button>
        </div>
      </div>`;

    modalRoot.querySelectorAll('[data-up]').forEach((b) => (b.onclick = () => move(+b.dataset.up, -1)));
    modalRoot.querySelectorAll('[data-down]').forEach((b) => (b.onclick = () => move(+b.dataset.down, 1)));
    modalRoot.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => remove(+b.dataset.rm)));
    modalRoot.querySelectorAll('[data-add]').forEach((b) => (b.onclick = () => add(available[+b.dataset.add])));
    document.getElementById('fav-cancel').onclick = close;
    document.getElementById('fav-save').onclick = save;
  }

  draw();
}

function renderLogin() {
  let mode = 'login';
  const draw = () => {
    viewEl.innerHTML = `
      <div class="auth-wrap">
        <h1>Sound-Check</h1>
        <div class="tabs">
          <button class="${mode === 'login' ? 'active' : ''}" data-m="login">Sign in</button>
          <button class="${mode === 'register' ? 'active' : ''}" data-m="register">Create account</button>
        </div>
        <div class="form-error" id="auth-err"></div>
        <form id="auth-form">
          ${
            mode === 'register'
              ? `<div class="field"><label>Username</label><input id="f-username" autocomplete="username" /></div>
                 <div class="field"><label>Email</label><input id="f-email" type="email" autocomplete="email" /></div>`
              : `<div class="field"><label>Username or email</label><input id="f-login" autocomplete="username" /></div>`
          }
          <div class="field"><label>Password</label><input id="f-password" type="password" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}" /></div>
          <button class="btn btn-accent" style="width:100%" type="submit">${mode === 'login' ? 'Sign in' : 'Create account'}</button>
        </form>
      </div>`;

    viewEl.querySelectorAll('.tabs button').forEach((b) => {
      b.onclick = () => { mode = b.dataset.m; draw(); };
    });

    document.getElementById('auth-form').onsubmit = async (e) => {
      e.preventDefault();
      const errEl = document.getElementById('auth-err');
      errEl.textContent = '';
      try {
        let res;
        if (mode === 'register') {
          res = await api('/auth/register', {
            method: 'POST',
            body: {
              username: document.getElementById('f-username').value,
              email: document.getElementById('f-email').value,
              password: document.getElementById('f-password').value,
            },
          });
        } else {
          res = await api('/auth/login', {
            method: 'POST',
            body: {
              login: document.getElementById('f-login').value,
              password: document.getElementById('f-password').value,
            },
          });
        }
        setSession(res.token, res.user);
        toast(`Welcome, ${res.user.username}!`);
        location.hash = '#/me';
      } catch (err) {
        errEl.textContent = err.message;
      }
    };
  };
  draw();
}

// Wire generic cards that carry a data-open="type:id" attribute.
function wireCards() {
  viewEl.querySelectorAll('[data-open]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest('a')) return; // let inner links work
      const [type, id] = el.dataset.open.split(':');
      if (type === 'album') location.hash = `#/album/${id}`;
      else toast('Open the album to rate individual tracks.');
    };
  });
}

// ---------- Router ----------
async function route() {
  const hash = location.hash || '#/feed';
  const [, path, arg] = hash.split('/');
  try {
    if (path === 'feed' || !path) return renderFeed();
    if (path === 'search') return renderSearch(decodeURIComponent(arg || ''));
    if (path === 'artist') return renderArtist(arg);
    if (path === 'album') return renderAlbum(arg);
    if (path === 'me') return renderProfile(null);
    if (path === 'u') return renderProfile(decodeURIComponent(arg || ''));
    if (path === 'login') return renderLogin();
    renderFeed();
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
  }
}

// ---------- Boot ----------
document.getElementById('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = document.getElementById('search-input').value.trim();
  if (q) location.hash = `#/search/${encodeURIComponent(q)}`;
});

window.addEventListener('hashchange', route);
renderNav();
route();

// Validate stored session in the background; drop it if invalid.
if (state.token) {
  api('/auth/me').catch(() => logout());
}

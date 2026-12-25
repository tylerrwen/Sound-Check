// ---------- State ----------
// The session token lives in an httpOnly cookie the browser sends automatically
// — it's intentionally *not* readable here, so XSS can't exfiltrate it. We only
// cache non-sensitive display info (username, avatar) for instant first paint.
const state = {
  user: JSON.parse(localStorage.getItem('sc_user') || 'null'),
};

const viewEl = document.getElementById('view');
const navEl = document.getElementById('nav');
const bottomNavEl = document.getElementById('bottom-nav');
const modalRoot = document.getElementById('modal-root');
const toastEl = document.getElementById('toast');

// ---------- Theme (light / dark) ----------
// The inline script in index.html sets the initial data-theme before paint;
// here we keep localStorage + the toggle button icon in sync.
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}
function syncThemeButton() {
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  const dark = currentTheme() === 'dark';
  btn.innerHTML = dark ? ICON_SUN : ICON_MOON;
  const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('sc_theme', theme);
  syncThemeButton();
}
function toggleTheme() {
  applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
}

// ---------- API ----------
// Read the double-submit CSRF token the server set as a readable cookie.
function csrfToken() {
  const m = document.cookie.match(/(?:^|;\s*)sc_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  // Echo the CSRF token on state-changing requests; the session rides in a cookie.
  if (method !== 'GET' && method !== 'HEAD') {
    const t = csrfToken();
    if (t) headers['X-CSRF-Token'] = t;
  }
  const resp = await fetch(`/api${path}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw Object.assign(new Error(data.error || `Request failed (${resp.status})`), { status: resp.status });
  }
  return data;
}

// Counts navigations, so a slow response can tell its page is no longer showing.
let navSeq = 0;

// api() for loading what a page or dialog shows. If the user navigates away first,
// the promise never settles: the caller simply stops, instead of drawing over the
// page they moved on to.
async function viewApi(path, options) {
  const seq = navSeq;
  try {
    const data = await api(path, options);
    if (seq === navSeq) return data;
  } catch (err) {
    if (seq === navSeq) throw err;
  }
  return new Promise(() => {});
}

// ---------- Helpers ----------
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );

// A rating as a small horizontal level: a slot, a cap at the score, the number.
function levelHtml(rating) {
  const n = fmtAvg(rating).toFixed(1);
  return `<span class="level" role="img" aria-label="${n} out of 5"><span class="level-slot" style="--v:${rating / 5}"><span class="level-cap"></span></span><span class="num">${n}</span></span>`;
}

// A vertical fader, the app's rating control. `value` is 0-5; `mark` adds a tick
// at a second score (the community's). Pass `label` to make it a slider the user
// can move, and wire it with wireFader().
function faderHtml(value, { mark = null, label = '', id = '', delay = 0 } = {}) {
  const role = label
    ? `role="slider" tabindex="0" aria-orientation="vertical" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="5" aria-valuenow="${value}" aria-valuetext="${value ? `${value} out of 5` : 'not rated'}"`
    : 'aria-hidden="true"';
  return `<span class="fader ${label ? 'movable' : ''} ${value ? '' : 'unset'}" ${id ? `id="${id}"` : ''} ${role} style="--v:${value / 5};--i:${Math.min(delay, 14)}"><span class="fader-slot"></span>${
    mark == null ? '' : `<span class="fader-mark" style="--m:${mark / 5}"></span>`
  }<span class="fader-cap"></span></span>`;
}

// Make a fader draggable in half steps, with arrow keys too. On touch only the cap
// starts a drag, so scrolling past a fader can't change a rating; `anywhere` lifts
// that where the page behind can't scroll. onCommit fires once a move is finished.
function wireFader(el, { value = 0, anywhere = false, canMove, onInput, onCommit }) {
  const CAP = 20; // matches .fader-cap's height
  let v = value;
  let settled = value;
  let grab = null; // distance from the pointer to the cap's centre while dragging
  let keyTimer = null;

  const set = (next) => {
    v = Math.min(5, Math.max(0, Math.round(next * 2) / 2));
    el.style.setProperty('--v', v / 5);
    el.classList.toggle('unset', !v);
    el.setAttribute('aria-valuenow', v);
    el.setAttribute('aria-valuetext', v ? `${v} out of 5` : 'not rated');
    onInput?.(v);
  };
  const commit = () => {
    if (v === settled) return;
    const before = settled;
    settled = v;
    onCommit?.(v, before);
  };
  const moveTo = (y) => {
    const box = el.getBoundingClientRect();
    set(((box.bottom - CAP / 2 - (y - grab)) / (box.height - CAP)) * 5);
  };

  el.addEventListener('pointerdown', (e) => {
    const cap = e.target.closest('.fader-cap');
    if (e.button || (!cap && !anywhere && e.pointerType !== 'mouse')) return;
    e.preventDefault();
    if (canMove && !canMove()) return;
    const box = cap?.getBoundingClientRect();
    grab = box ? e.clientY - (box.top + box.height / 2) : 0;
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    el.focus();
    moveTo(e.clientY);
  });
  el.addEventListener('pointermove', (e) => { if (grab !== null) moveTo(e.clientY); });
  const release = (keep) => () => {
    if (grab === null) return;
    grab = null;
    el.classList.remove('dragging');
    if (keep) commit();
    else set(settled);
  };
  el.addEventListener('pointerup', release(true));
  el.addEventListener('pointercancel', release(false));
  el.addEventListener('keydown', (e) => {
    const next = { ArrowUp: v + 0.5, ArrowRight: v + 0.5, ArrowDown: v - 0.5, ArrowLeft: v - 0.5, Home: 0, End: 5 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    if (canMove && !canMove()) return;
    set(next);
    clearTimeout(keyTimer);
    keyTimer = setTimeout(commit, 700); // wait until the arrow keys come to rest
  });

  return { reset: (to) => { settled = to; set(to); } };
}

// Faders rise to their score as they scroll into view.
function wireLevels() {
  if (!window.IntersectionObserver) return;
  const seen = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      e.target.classList.replace('waiting', 'rise');
      seen.unobserve(e.target);
    }
  });
  viewEl.querySelectorAll('.fader:not(.rise), .level-slot:not(.rise)').forEach((el) => {
    el.classList.add('waiting');
    seen.observe(el);
  });
}

// Display a community average on the half-star scale: one decimal place, so a mean
// like 3.25 reads as "3.3" instead of exposing quarter-point precision the UI can't show.
function fmtAvg(x) {
  return x == null ? x : Math.round(x * 10) / 10;
}

// Deezer serves the same cover in several sizes; ask for a sharp one for heroes.
const bigCover = (url) => (url ? url.replace('/250x250-', '/500x500-') : url);

// "2001-03-07" as "Mar 7, 2001", without shifting the day across time zones.
function fmtDate(ymd) {
  const [y, m, d] = String(ymd || '').slice(0, 10).split('-').map(Number);
  if (!d) return ymd || '';
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function cover(url, extraClass = '', icon = ICON_DISC) {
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
      setSession(res.user);
      toast('Profile photo updated');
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
    setSession(res.user);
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

// A toast with an inline action button (used to offer "Undo" after a delete).
// The action stays available for a few seconds, then the toast fades on its own.
function toastAction(msg, actionLabel, onAction) {
  clearTimeout(toast._t);
  toastEl.innerHTML =
    `<span class="toast-msg"></span><button type="button" class="toast-action"></button>`;
  toastEl.querySelector('.toast-msg').textContent = msg;
  const btn = toastEl.querySelector('.toast-action');
  btn.textContent = actionLabel;
  toastEl.hidden = false;
  const dismiss = () => { toastEl.hidden = true; toastEl.textContent = ''; };
  btn.onclick = () => { clearTimeout(toast._t); dismiss(); onAction(); };
  toast._t = setTimeout(dismiss, 6000);
}

// ---------- Icons ----------
// Drawn, single-stroke SVGs (no emoji) so the chrome carries one visual language.
const ICON_BELL =
  `<svg class="nav-ic" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9.5a6 6 0 0 1 12 0c0 4.5 1.8 5.7 2 6H4c.2-.3 2-1.5 2-6"/><path d="M10.2 20a2 2 0 0 0 3.6 0"/></svg>`;
const ICON_SUN =
  `<svg class="nav-ic" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4.1"/><path d="M12 2.5v2.2M12 19.3v2.2M4.4 4.4l1.6 1.6M18 18l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.4 19.6l1.6-1.6M18 6l1.6-1.6"/></svg>`;
const ICON_MOON =
  `<svg class="nav-ic" viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 14.2A7.6 7.6 0 0 1 9.8 4 6.6 6.6 0 1 0 20 14.2Z"/></svg>`;
const ICON_HOME =
  `<svg class="nav-ic" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 11 12 4l8.5 7"/><path d="M5.6 9.5V19a1 1 0 0 0 1 1H10v-4.6h4V20h3.4a1 1 0 0 0 1-1V9.5"/></svg>`;
const ICON_COMPASS =
  `<svg class="nav-ic" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.6"/><path d="m15.4 8.6-1.7 4.5-4.5 1.7 1.7-4.5z"/></svg>`;
const ICON_USER =
  `<svg class="nav-ic" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.2" r="3.6"/><path d="M5.5 19.4a6.5 6.5 0 0 1 13 0"/></svg>`;
const ICON_PLAY =
  `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 5.14v13.72a1 1 0 0 0 1.53.85l10.79-6.86a1 1 0 0 0 0-1.7L9.53 4.29A1 1 0 0 0 8 5.14Z"/></svg>`;
const ICON_PAUSE =
  `<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>`;
const ICON_VOL =
  `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z"/><path class="sc-vol-wave" d="M15.5 8.5a5 5 0 0 1 0 7M18 6a8.5 8.5 0 0 1 0 12"/></svg>`;
const ICON_CLOSE =
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>`;

const lineIcon = (paths, size = 16) =>
  `<svg class="ic" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const ICON_HEART = lineIcon('<path d="M12 20s-7.5-4.6-9-9.2C1.9 7.300 4.200 4.500 7.300 4.500c2 0 3.600 1.100 4.700 2.800 1.100-1.700 2.700-2.800 4.700-2.800 3.100 0 5.400 2.800 4.300 6.300C19.500 15.400 12 20 12 20Z"/>');
const ICON_COMMENT = lineIcon('<path d="M20 14.500a2 2 0 0 1-2 2H9l-4.500 3.500V6.500a2 2 0 0 1 2-2H18a2 2 0 0 1 2 2Z"/>');
const ICON_LIST = lineIcon('<path d="M4 7h11M4 12h11M4 17h7M19 13v7M15.500 16.500h7"/>');
const ICON_X = lineIcon('<path d="M6 6l12 12M18 6 6 18"/>');
const ICON_UP = lineIcon('<path d="M12 19V5M6 11l6-6 6 6"/>');
const ICON_DOWN = lineIcon('<path d="M12 5v14M6 13l6 6 6-6"/>');
const ICON_DISC = lineIcon('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.500"/>', 28);
const ICON_NOTE = lineIcon('<path d="M9 18V5l11-2v13"/><circle cx="6.500" cy="18" r="2.500"/><circle cx="17.500" cy="16" r="2.500"/>', 28);
const ICON_MIC = lineIcon('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.500 11.500a6.500 6.500 0 0 0 13 0M12 18v3"/>', 28);

// A preview button's inner markup: the play/pause icons live side by side and
// CSS shows whichever fits the state, so toggling never destroys sibling content
// (like a track number). `lead` is optional markup shown before the icons.
function previewBtnInner(lead = '') {
  return `${lead}<span class="sc-play-ic">${ICON_PLAY}</span><span class="sc-pause-ic">${ICON_PAUSE}</span>`;
}

// ---------- Audio previews (Deezer 30s clips) ----------
// One shared <audio> element plus a docked mini-player (play/pause, elapsed and
// total time, a seekable progress bar, and a volume slider). Any element with a
// `data-preview` URL is a trigger; clicking it plays that clip and reveals the
// bar. Trigger buttons and the bar mirror playing state via a `.playing` class.
const preview = (() => {
  let audio = null;
  let currentBtn = null; // the trigger that started the current clip
  let bar = null;        // the docked mini-player element
  let els = {};          // cached bar controls
  let analysers = null;  // [left, right], reading the sound that is playing

  const savedVol = parseFloat(localStorage.getItem('sc_volume'));
  let volume = Number.isFinite(savedVol) ? Math.min(1, Math.max(0, savedVol)) : 0.8;

  const fmtTime = (s) => {
    s = Math.max(0, Math.floor(s || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  function buildBar() {
    bar = document.createElement('div');
    bar.className = 'sc-player';
    bar.hidden = true;
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Preview player');
    bar.innerHTML = `
      <button class="sc-player-toggle" type="button" aria-label="Play">
        <span class="sc-play-ic">${ICON_PLAY}</span><span class="sc-pause-ic">${ICON_PAUSE}</span>
      </button>
      <div class="meters" aria-hidden="true"><span class="meter"></span><span class="meter"></span></div>
      <div class="sc-player-meta">
        <div class="sc-player-title"></div>
        <div class="sc-player-artist"></div>
      </div>
      <div class="sc-player-scrub">
        <span class="sc-player-cur">0:00</span>
        <input class="sc-player-seek" type="range" min="0" max="100" value="0" step="0.1" aria-label="Seek within preview" />
        <span class="sc-player-dur">0:00</span>
      </div>
      <div class="sc-player-vol">
        <button class="sc-player-mute" type="button" aria-label="Mute">${ICON_VOL}</button>
        <input class="sc-player-volume" type="range" min="0" max="1" value="${volume}" step="0.01" aria-label="Volume" />
      </div>
      <button class="sc-player-close" type="button" aria-label="Close player">${ICON_CLOSE}</button>`;
    document.body.appendChild(bar);
    els = {
      toggle: bar.querySelector('.sc-player-toggle'),
      title: bar.querySelector('.sc-player-title'),
      artist: bar.querySelector('.sc-player-artist'),
      cur: bar.querySelector('.sc-player-cur'),
      dur: bar.querySelector('.sc-player-dur'),
      seek: bar.querySelector('.sc-player-seek'),
      mute: bar.querySelector('.sc-player-mute'),
      volume: bar.querySelector('.sc-player-volume'),
      close: bar.querySelector('.sc-player-close'),
      meters: bar.querySelectorAll('.meter'),
    };
    els.toggle.addEventListener('click', () => (audio && !audio.paused ? audio.pause() : resume()));
    els.close.addEventListener('click', stop);
    els.mute.addEventListener('click', () => setVolume(volume === 0 ? 0.8 : 0));
    els.seek.addEventListener('input', () => {
      if (audio && audio.duration) audio.currentTime = (els.seek.value / 100) * audio.duration;
    });
    els.volume.addEventListener('input', () => setVolume(parseFloat(els.volume.value)));
    setVolume(volume);
  }

  function setVolume(v) {
    volume = Math.min(1, Math.max(0, v));
    if (audio) audio.volume = volume;
    if (els.volume) els.volume.value = volume;
    if (bar) bar.classList.toggle('muted', volume === 0);
    localStorage.setItem('sc_volume', String(volume));
  }

  // Read the clip's real loudness for the level meters. Browsers only allow this
  // after a click, which is always how a preview starts.
  function listen() {
    if (analysers) return void analysers[0].context.resume();
    if (!window.AudioContext) return;
    const ctx = new AudioContext();
    const split = ctx.createChannelSplitter(2);
    const source = ctx.createMediaElementSource(audio);
    source.connect(split);
    source.connect(ctx.destination);
    analysers = [0, 1].map((channel) => {
      const node = ctx.createAnalyser();
      node.fftSize = 512;
      split.connect(node, channel);
      return node;
    });
  }

  // While a clip plays, move the player's two meters and the meter on that track's
  // channel strip.
  function runMeters() {
    if (!analysers || audio.paused) return setMeters([0, 0]);
    const samples = new Uint8Array(512);
    setMeters(analysers.map((node) => {
      node.getByteTimeDomainData(samples);
      const loudness = Math.sqrt(samples.reduce((sum, x) => sum + ((x - 128) / 128) ** 2, 0) / samples.length);
      return Math.min(1, loudness * 2.2);
    }));
    requestAnimationFrame(runMeters);
  }
  function setMeters([left, right]) {
    els.meters.forEach((m, i) => m.style.setProperty('--lvl', i ? right : left));
    const strip = viewEl.querySelector('.strip.on-air .meter');
    if (strip) strip.style.setProperty('--lvl', (left + right) / 2);
  }
  // Mark the channel strip whose track is loaded.
  function markStrip() {
    const url = currentBtn?.dataset.preview;
    viewEl.querySelectorAll('.strip').forEach((el) => el.classList.toggle('on-air', !!url && el.dataset.clip === url));
  }
  // An album page shows two buttons for one clip (desk and track list); keep both in step.
  function mark(playing) {
    const twins = [...viewEl.querySelectorAll('[data-preview]')].filter((b) => b.dataset.preview === currentBtn.dataset.preview);
    for (const b of [currentBtn, ...twins]) {
      b.classList.toggle('playing', playing);
      b.setAttribute('aria-label', playing ? 'Pause preview' : b.dataset.playLabel || 'Play preview');
    }
  }

  function reflect() {
    const playing = !!(audio && !audio.paused);
    if (currentBtn) mark(playing);
    if (bar) {
      bar.classList.toggle('playing', playing);
      els.toggle.setAttribute('aria-label', playing ? 'Pause' : 'Play');
      if (playing) runMeters();
    }
  }

  function onTime() {
    if (!els.seek) return;
    const d = audio.duration || 0;
    els.cur.textContent = fmtTime(audio.currentTime);
    els.seek.value = d ? (audio.currentTime / d) * 100 : 0;
    els.seek.style.setProperty('--pct', `${els.seek.value}%`);
  }

  function ensureAudio() {
    if (audio) return;
    audio = new Audio();
    audio.crossOrigin = 'anonymous'; // lets listen() read the sound
    audio.volume = volume;
    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('loadedmetadata', () => (els.dur.textContent = fmtTime(audio.duration)));
    audio.addEventListener('play', reflect);
    audio.addEventListener('pause', reflect);
    audio.addEventListener('ended', stop);
    audio.addEventListener('error', stop);
  }

  function resume() {
    // AbortError only means a pause or another clip interrupted loading; stopping
    // then would close the player on the clip that replaced this one.
    if (audio) audio.play().catch((err) => { if (err.name !== 'AbortError') stop(); });
  }

  function stop() {
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    if (currentBtn) {
      mark(false);
      currentBtn = null;
    }
    if (bar) {
      markStrip();
      bar.hidden = true;
      bar.classList.remove('playing');
    }
  }

  function play(btn) {
    const url = btn.dataset.preview;
    if (!url) return;
    if (!bar) buildBar();

    // Clicking the trigger that's already loaded toggles play/pause in place.
    if (audio && currentBtn?.dataset.preview === url) {
      audio.paused ? resume() : audio.pause();
      return;
    }
    // Switching clips: clear the old trigger's state first.
    if (currentBtn) mark(false);
    ensureAudio();
    listen();
    currentBtn = btn;
    markStrip();
    audio.src = url;
    els.title.textContent = btn.dataset.title || 'Preview';
    els.artist.textContent = btn.dataset.artist || '';
    els.cur.textContent = '0:00';
    els.dur.textContent = '0:00';
    els.seek.value = 0;
    els.seek.style.setProperty('--pct', '0%');
    bar.hidden = false;
    resume();
  }

  // Delegated in the CAPTURE phase: any element with [data-preview] becomes a
  // play/pause toggle. Capture runs before the row's own bubble-phase onclick,
  // so stopping propagation here keeps a preview click from also navigating.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preview]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    play(btn);
  }, true);

  return { stop };
})();

// ---------- Modal accessibility ----------
// Turn whatever is currently in #modal-root into an accessible dialog: give it
// dialog semantics and a label, trap Tab focus inside it, close it on Escape or a
// backdrop click, and return focus to the element that opened it. `teardown` does
// the actual DOM removal; call the returned close() instead of tearing down directly.
function wireModal(teardown, label) {
  // If a previous modal was replaced without closing, drop its key listener first.
  if (modalRoot._onKey) document.removeEventListener('keydown', modalRoot._onKey, true);
  const opener = document.activeElement;
  modalRoot.setAttribute('role', 'dialog');
  modalRoot.setAttribute('aria-modal', 'true');
  const heading = modalRoot.querySelector('h1, h2, h3');
  modalRoot.setAttribute('aria-label', label || (heading ? heading.textContent.trim() : 'Dialog'));

  // Live query — modals that re-render their own body still trap correctly.
  const focusable = () =>
    [...modalRoot.querySelectorAll(
      'a[href],button:not([disabled]),input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetWidth || el.offsetHeight || el.getClientRects().length);

  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    const f = focusable();
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  function close() {
    if (modalRoot._close !== close) return; // already closed, or replaced by another dialog
    modalRoot._close = null;
    document.removeEventListener('keydown', onKey, true);
    modalRoot._onKey = null;
    modalRoot.onclick = null;
    modalRoot.removeAttribute('role');
    modalRoot.removeAttribute('aria-modal');
    modalRoot.removeAttribute('aria-label');
    teardown();
    if (opener && document.contains(opener) && typeof opener.focus === 'function') opener.focus();
  }

  modalRoot._onKey = onKey;
  modalRoot._close = close;
  document.addEventListener('keydown', onKey, true);
  modalRoot.onclick = (e) => {
    // A link to the page already showing triggers no navigation, so close here.
    if (e.target === modalRoot || e.target.closest('a')?.hash === location.hash) close();
  };

  // Move focus into the dialog; a modal may refine this to a specific field after.
  const f = focusable();
  if (f.length) f[0].focus();
  return close;
}

function loading() {
  viewEl.innerHTML =
    `<div class="spinner"><div class="loader" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></div>Loading…</div>`;
}

function idFromSource(source_id) {
  return source_id.split(':')[1];
}

// Split a comma-separated tag input into a clean array (the server re-normalizes).
function parseTags(text) {
  return String(text || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

// Render an entry's tags as chips that link to the log filtered by that tag.
function tagChips(tags) {
  if (!tags || !tags.length) return '';
  return `<div class="tag-row">${tags
    .map((t) => `<a class="tag-chip" href="#/log/${encodeURIComponent(t)}">${esc(t)}</a>`)
    .join('')}</div>`;
}

// ---------- Session ----------
function setSession(user) {
  state.user = user;
  localStorage.setItem('sc_user', JSON.stringify(user));
  renderNav();
  updateVerifyBanner();
  refreshNotifBadge();
}

// ---------- Email verification ----------
const verifyBannerEl = document.getElementById('verify-banner');

// Show a persistent "verify your email" nudge while the account is unverified.
function updateVerifyBanner() {
  if (!verifyBannerEl) return;
  const needs = state.user && state.user.email_verified === false;
  verifyBannerEl.hidden = !needs;
  if (!needs) {
    verifyBannerEl.innerHTML = '';
    return;
  }
  verifyBannerEl.innerHTML = `
    <span class="vb-text">Please verify your email to secure your account.</span>
    <button class="btn btn-sm btn-accent" id="vb-verify">Enter code</button>
    <button class="vb-close" id="vb-dismiss" aria-label="Dismiss">${ICON_X}</button>`;
  document.getElementById('vb-verify').onclick = () => openVerifyModal();
  // Dismiss just hides it for this page load; it returns on next visit.
  document.getElementById('vb-dismiss').onclick = () => { verifyBannerEl.hidden = true; };
}

// Guard a "post" action: unverified users get the verify prompt instead.
// Returns true if they're allowed to proceed.
function ensureVerifiedToPost() {
  if (state.user && state.user.email_verified === false) {
    toast('Verify your email to post.');
    openVerifyModal();
    return false;
  }
  return true;
}

function openVerifyModal() {
  modalRoot.hidden = false;
  const close = wireModal(() => { modalRoot.hidden = true; modalRoot.innerHTML = ''; }, 'Verify your email');

  modalRoot.innerHTML = `
    <div class="modal">
      <h3>Verify your email</h3>
      <p class="muted modal-sub">We sent a 6-digit code to <strong>${esc(state.user?.email || 'your email')}</strong>.</p>
      <div class="form-error" id="verify-err"></div>
      <div class="field">
        <label>Verification code</label>
        <input id="verify-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
               placeholder="123456" class="code-input" />
      </div>
      <div class="actions">
        <button class="btn btn-sm" id="verify-resend" type="button">Resend code</button>
        <div class="spacer"></div>
        <button class="btn btn-sm" id="verify-cancel" type="button">Later</button>
        <button class="btn btn-accent btn-sm" id="verify-submit" type="button">Verify</button>
      </div>
    </div>`;

  const errEl = document.getElementById('verify-err');
  const input = document.getElementById('verify-code');
  input.focus();
  document.getElementById('verify-cancel').onclick = close;

  document.getElementById('verify-submit').onclick = async () => {
    errEl.textContent = '';
    const code = input.value.trim();
    try {
      const res = await api('/auth/verify', { method: 'POST', body: { code } });
      setSession(res.user);
      close();
      toast('Email verified');
    } catch (err) {
      errEl.textContent = err.message;
    }
  };

  document.getElementById('verify-resend').onclick = async () => {
    errEl.textContent = '';
    try {
      await api('/auth/verify/resend', { method: 'POST' });
      toast('A new code is on its way.');
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

// Password reset — a two-step modal: request a code, then set a new password.
function openForgotModal(prefill = '') {
  modalRoot.hidden = false;
  const close = wireModal(() => { modalRoot.hidden = true; modalRoot.innerHTML = ''; }, 'Reset your password');

  // Step 1 — ask who they are and email a reset code.
  const requestView = () => {
    modalRoot.innerHTML = `
      <div class="modal">
        <h3>Reset your password</h3>
        <p class="muted modal-sub">Enter your email or username and we'll send a 6-digit reset code.</p>
        <div class="form-error" id="fp-err"></div>
        <div class="field">
          <label>Email or username</label>
          <input id="fp-login" autocomplete="username" value="${esc(prefill)}" />
        </div>
        <div class="actions">
          <div class="spacer"></div>
          <button class="btn btn-sm" id="fp-cancel" type="button">Cancel</button>
          <button class="btn btn-accent btn-sm" id="fp-send" type="button">Send code</button>
        </div>
      </div>`;
    const errEl = document.getElementById('fp-err');
    const input = document.getElementById('fp-login');
    input.focus();
    document.getElementById('fp-cancel').onclick = close;
    document.getElementById('fp-send').onclick = async () => {
      errEl.textContent = '';
      const login = input.value.trim();
      if (!login) { errEl.textContent = 'Enter your email or username.'; return; }
      try {
        await api('/auth/forgot', { method: 'POST', body: { login } });
        resetView(login);
      } catch (err) {
        errEl.textContent = err.message;
      }
    };
  };

  // Step 2 — enter the emailed code and a new password.
  const resetView = (login) => {
    modalRoot.innerHTML = `
      <div class="modal">
        <h3>Enter your reset code</h3>
        <p class="muted modal-sub">If an account matches <strong>${esc(login)}</strong>, we've emailed a 6-digit code. Enter it with your new password.</p>
        <div class="form-error" id="fp-err"></div>
        <div class="field">
          <label>Reset code</label>
          <input id="fp-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6"
                 placeholder="123456" class="code-input" />
        </div>
        <div class="field">
          <label>New password</label>
          <div class="pw-wrap">
            <input id="fp-password" type="password" autocomplete="new-password" />
            <button type="button" class="pw-toggle" id="fp-pw-toggle" aria-pressed="false" aria-label="Show password">Show</button>
          </div>
          <p class="pw-hint">At least 8 characters, with one capital letter and one special character.</p>
        </div>
        <div class="actions">
          <button class="btn btn-sm" id="fp-back" type="button">Back</button>
          <div class="spacer"></div>
          <button class="btn btn-accent btn-sm" id="fp-submit" type="button">Reset password</button>
        </div>
      </div>`;
    const errEl = document.getElementById('fp-err');
    const codeEl = document.getElementById('fp-code');
    const pwInput = document.getElementById('fp-password');
    const pwToggle = document.getElementById('fp-pw-toggle');
    codeEl.focus();
    pwToggle.onclick = () => {
      const show = pwInput.type === 'password';
      pwInput.type = show ? 'text' : 'password';
      pwToggle.textContent = show ? 'Hide' : 'Show';
      pwToggle.setAttribute('aria-pressed', String(show));
    };
    document.getElementById('fp-back').onclick = () => requestView();
    document.getElementById('fp-submit').onclick = async () => {
      errEl.textContent = '';
      try {
        await api('/auth/reset', {
          method: 'POST',
          body: { login, code: codeEl.value.trim(), password: pwInput.value },
        });
        close();
        toast('Password reset. Sign in with the new one');
        location.hash = '#/login';
      } catch (err) {
        errEl.textContent = err.message;
      }
    };
  };

  requestView();
}

async function logout() {
  try { await api('/auth/logout', { method: 'POST' }); } catch {}
  state.user = null;
  localStorage.removeItem('sc_user');
  localStorage.removeItem('sc_token'); // clear any token left by an older version
  renderNav();
  updateVerifyBanner();
  // Setting the hash it already has fires no event, so redraw the feed directly.
  if (location.hash === '#/feed') route();
  else location.hash = '#/feed';
}

const themeBtnHtml = `<button id="theme-toggle" class="nav-icon" type="button" aria-label="Toggle theme"></button>`;

// The primary destinations, as icon+label links. Shared verbatim by the desktop
// top nav and the mobile bottom tab bar, so the two never drift apart.
function navLinks() {
  if (state.user) {
    return `
      <a class="nav-link" href="#/feed">${ICON_HOME}<span class="nav-label">Feed</span></a>
      <a class="nav-link" href="#/discover">${ICON_COMPASS}<span class="nav-label">Discover</span></a>
      <a class="nav-link nav-notif" href="#/notifications" aria-label="Notifications">${ICON_BELL}<span class="nav-label">Alerts</span><span class="notif-badge" hidden>0</span></a>
      <a class="nav-link nav-profile" href="#/me">${avatarImg(state.user.avatar_url, state.user.username, 'avatar-sm')}<span class="nav-label">Profile</span></a>`;
  }
  return `
    <a class="nav-link" href="#/feed/everyone">${ICON_HOME}<span class="nav-label">Feed</span></a>
    <a class="nav-link" href="#/discover">${ICON_COMPASS}<span class="nav-label">Discover</span></a>
    <a class="nav-link nav-signin btn-primary" href="#/login">${ICON_USER}<span class="nav-label">Sign in</span></a>`;
}

function renderNav() {
  const primary = navLinks();
  const secondary = state.user
    ? `${themeBtnHtml}<button id="logout-btn" class="nav-logout">Log out</button>`
    : themeBtnHtml;
  // Top bar: primary destinations + utility controls. On phones the primary
  // group is hidden here and reappears as the bottom bar below.
  navEl.innerHTML = `<div class="nav-primary">${primary}</div><div class="nav-secondary">${secondary}</div>`;
  bottomNavEl.innerHTML = primary;

  const logoutBtn = document.getElementById('logout-btn');
  if (logoutBtn) logoutBtn.onclick = logout;
  const tt = document.getElementById('theme-toggle');
  if (tt) tt.onclick = toggleTheme;
  syncThemeButton();
  highlightNav();
}

// Mark the nav link for the current section (drives the bottom-bar active state).
function highlightNav() {
  const hash = location.hash || '#/feed';
  document.querySelectorAll('.nav-link').forEach((a) => {
    const href = a.getAttribute('href');
    const on = !!href && (hash === href || hash.startsWith(href + '/'));
    a.classList.toggle('active-tab', on);
  });
}

// Set the nav's unread-notifications badge to a specific count.
function setNotifBadge(unread) {
  // Update both the top-bar and bottom-bar bells.
  document.querySelectorAll('.notif-badge').forEach((badge) => {
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.hidden = !unread;
  });
}

// Refresh the unread-notifications badge from the server.
async function refreshNotifBadge() {
  if (!state.user) return;
  try {
    const { unread } = await api('/notifications/unread-count');
    setNotifBadge(unread);
  } catch {
    /* ignore — badge just stays as-is */
  }
}

// Where a comment/like notification points (the rated item's page).
function notifItemLink(n) {
  if (!n.entry_id || !n.source_id) return null;
  const kind = n.item_type === 'album' ? 'album' : 'track';
  return `#/${kind}/${idFromSource(n.source_id)}`;
}

function notifRow(n) {
  const who = `<a class="notif-user" href="#/u/${esc(n.actor_username)}">${esc(n.actor_username)}</a>`;
  const item = n.title ? `<b>${esc(n.title)}</b>` : 'your rating';
  let msg;
  let href;
  if (n.type === 'follow') {
    msg = `${who} started following you`;
    href = `#/u/${esc(n.actor_username)}`;
  } else if (n.type === 'comment') {
    msg = `${who} commented on your rating of ${item}`;
    href = notifItemLink(n) || `#/u/${esc(n.actor_username)}`;
  } else {
    msg = `${who} liked your rating of ${item}`;
    href = notifItemLink(n) || `#/u/${esc(n.actor_username)}`;
  }
  return `
    <div class="notif-row ${n.read_at ? '' : 'unread'}" data-href="${href}">
      ${avatarImg(n.actor_avatar, n.actor_username, 'avatar-sm')}
      <div class="notif-main">
        <div class="notif-msg">${msg}</div>
        <div class="muted notif-time">${esc(timeAgo(n.created_at))}</div>
      </div>
      <button class="notif-dismiss" data-dismiss="${n.id}" title="Dismiss" aria-label="Dismiss">${ICON_X}</button>
    </div>`;
}

async function renderNotifications() {
  if (!state.user) return (location.hash = '#/login');
  loading();
  let data;
  try {
    data = await viewApi('/notifications');
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
    return;
  }
  const { notifications } = data;

  viewEl.innerHTML = `
    <div class="fav-head">
      <h1 class="page-title">Notifications</h1>
      ${notifications.length ? '<button class="btn btn-sm" id="notif-clear">Clear all</button>' : ''}
    </div>
    ${
      notifications.length
        ? `<div class="notif-list">${notifications.map(notifRow).join('')}</div>`
        : `<div class="center-note">No notifications yet — follow people and rate music to get things going.</div>`
    }`;

  const listEl = viewEl.querySelector('.notif-list');

  // Navigate on row click (but not the @username link or the dismiss button).
  viewEl.querySelectorAll('.notif-row[data-href]').forEach((el) => {
    el.onclick = (e) => {
      if (e.target.closest('a') || e.target.closest('[data-dismiss]')) return;
      location.hash = el.dataset.href;
    };
  });

  // Dismiss a single notification.
  viewEl.querySelectorAll('[data-dismiss]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        const res = await api(`/notifications/${btn.dataset.dismiss}`, { method: 'DELETE' });
        btn.closest('.notif-row')?.remove();
        setNotifBadge(res.unread ?? 0);
        if (listEl && !listEl.querySelector('.notif-row')) renderNotifications();
      } catch (err) {
        toast(err.message);
      }
    };
  });

  // Clear all.
  const clearBtn = document.getElementById('notif-clear');
  if (clearBtn) {
    clearBtn.onclick = async () => {
      try {
        await api('/notifications', { method: 'DELETE' });
        setNotifBadge(0);
        renderNotifications();
      } catch (err) {
        toast(err.message);
      }
    };
  }

  // Opening the page clears the unread state.
  try {
    await api('/notifications/read', { method: 'POST' });
    setNotifBadge(0);
  } catch {
    /* non-fatal */
  }
}

// ---------- Rating modal ----------
async function openRateModal(item) {
  if (!state.user) {
    location.hash = '#/login';
    return toast('Sign in to rate music.');
  }
  if (!ensureVerifiedToPost()) return;

  // Fetch any existing rating for this item.
  let existing = null;
  try {
    const r = await viewApi(`/entries/by-source/${encodeURIComponent(item.source_id)}`);
    existing = r.entry;
  } catch {
    // Opening a blank form here would let Save overwrite a rating we couldn't load.
    return toast("Couldn't load your rating. Please try again.");
  }

  let rating = existing ? existing.rating : 0;
  const state_local = {
    review: existing ? existing.review : '',
    favorite: existing ? !!existing.is_favorite : false,
    listened_on: existing ? existing.listened_on || '' : '',
    tags: existing && existing.tags ? existing.tags : [],
  };

  modalRoot.hidden = false;
  modalRoot.innerHTML = `
    <div class="modal rate-modal">
      <div class="m-head">
        ${cover(item.image_url, 'm-cover', item.item_type === 'track' ? ICON_NOTE : ICON_DISC)}
        <div>
          <h3>${esc(item.title)}</h3>
          <div class="by">${esc(item.artist)}, ${item.item_type}</div>
        </div>
      </div>

      <div class="rate-grid">
        <div class="rate-strip">
          <div class="rate-num num" id="rate-num"></div>
          <div class="rate-desk">
            <div class="rate-scale num" aria-hidden="true">${[5, 4, 3, 2, 1, 0].map((n) => `<span>${n}</span>`).join('')}</div>
            ${faderHtml(rating, { label: 'Your rating', id: 'rate-fader' })}
          </div>
        </div>
        <div>
          <div class="field">
            <label for="rv-review">Review</label>
            <textarea id="rv-review" rows="5" placeholder="What did you think?">${esc(state_local.review)}</textarea>
          </div>
          <div class="field">
            <label for="rv-tags">Tags, separated by commas</label>
            <input type="text" id="rv-tags" placeholder="rock, late night, 2024" value="${esc(state_local.tags.join(', '))}" />
          </div>
          <div class="field">
            <label for="rv-date">Date listened</label>
            <input type="date" id="rv-date" value="${esc(state_local.listened_on)}" />
          </div>
          <label class="check-row">
            <input type="checkbox" id="rv-fav" ${state_local.favorite ? 'checked' : ''} /> Mark as favorite
          </label>
        </div>
      </div>

      <div class="actions">
        ${existing ? '<button class="btn btn-danger" id="rv-delete">Remove</button>' : ''}
        <div class="spacer"></div>
        <button class="btn" id="rv-cancel">Cancel</button>
        <button class="btn btn-accent" id="rv-save">${existing ? 'Update' : 'Save'}</button>
      </div>
    </div>`;

  const showRating = (v) => {
    rating = v;
    document.getElementById('rate-num').textContent = v ? v.toFixed(1) : '0.0';
  };
  showRating(rating);
  wireFader(document.getElementById('rate-fader'), { value: rating, anywhere: true, onInput: showRating });

  const close = wireModal(() => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  }, item.title);
  document.getElementById('rv-cancel').onclick = close;

  document.getElementById('rv-save').onclick = async () => {
    if (!rating) return toast('Move the fader to set your rating first');
    try {
      await api('/entries', {
        method: 'POST',
        body: {
          source_id: item.source_id,
          rating,
          review: document.getElementById('rv-review').value,
          is_favorite: document.getElementById('rv-fav').checked,
          listened_on: document.getElementById('rv-date').value || null,
          tags: parseTags(document.getElementById('rv-tags').value),
        },
      });
      close();
      toast('Saved');
      route(); // refresh current view
    } catch (err) {
      toast(err.message);
    }
  };

  if (existing) {
    document.getElementById('rv-delete').onclick = async () => {
      // Deleting a rating also deletes its likes and comments, which can't be
      // re-created, so ask first instead of offering an "Undo".
      if (!confirm('Remove this rating? Its likes and comments will be deleted too. This can\'t be undone.')) return;
      try {
        await api(`/entries/${existing.id}`, { method: 'DELETE' });
        close();
        toast('Rating removed');
        route();
      } catch (err) {
        toast(err.message);
      }
    };
  }
}

// ---------- Views ----------

// The logged-out home page: pitches the product and points to sign-up.
async function renderLanding() {
  // Best-effort: recent ratings fill the desk and the activity section.
  let recent = [];
  try {
    const { entries } = await viewApi('/feed?scope=everyone');
    recent = entries || [];
  } catch { /* landing still works without it */ }

  const features = [
    ['The whole catalog', 'Search any artist and open their full discography, from albums down to single tracks.'],
    ['Half steps from 0.5 to 5', 'Slide a fader to rate, then add a review, tags and the date you listened.'],
    ['Album against tracks', 'See whether the songs you rated hold up to the score you gave the album.'],
    ['Your top 5s', 'Rank five albums and five songs. They sit at the top of your profile.'],
    ['Everyone’s reviews', 'Each album and track has a page with its average and what people wrote.'],
    ['People you follow', 'Follow other listeners, like and comment on their ratings, and hear back.'],
  ];

  // Different albums only, so the desk shows a spread rather than one record twice.
  const onDesk = [...new Map(recent.map((e) => [e.source_id, e])).values()].slice(0, 6);
  const strips = onDesk.length
    ? onDesk.map((e) => ({ name: e.title, image: e.image_url, rating: e.rating }))
    : [4, 2.5, 5, 3.5, 4.5, 3].map((rating, i) => ({ name: `Track ${i + 1}`, image: null, rating }));

  viewEl.innerHTML = `
    <section class="landing-hero">
      <div class="lh-text">
        <h1 class="lh-title">Set the level on every record you hear</h1>
        <p class="lh-sub">Sound-Check is a diary for listening. Slide a fader to rate an album or a song,
          write down what you thought, and see what your friends are playing.</p>
        <div class="btn-row">
          <a class="btn btn-accent btn-lg" href="#/login">Create your free account</a>
          <a class="btn btn-lg" href="#/feed/everyone">Browse the feed</a>
        </div>
      </div>
      <div class="lh-desk">
        <div class="desk"><div class="desk-strips">
          ${strips
            .map(
              (t, i) => `
            <div class="strip">
              ${cover(t.image, 'strip-cover')}
              ${faderHtml(t.rating, { label: `Level for ${t.name}`, delay: i * 2 })}
              <div class="strip-val num">${t.rating.toFixed(1)}</div>
            </div>`
            )
            .join('')}
        </div></div>
        <p class="lh-note">${onDesk.length ? 'Real ratings from the community. ' : ''}Move one, nothing is saved</p>
      </div>
    </section>

    <div class="feature-list">
      ${features.map(([title, desc]) => `<div><h3>${title}</h3><p>${desc}</p></div>`).join('')}
    </div>

    ${
      recent.length
        ? `<div class="section-head">
             <h2 class="section-title">Latest from the community</h2>
             <a class="more" href="#/feed/everyone">See all</a>
           </div>
           <div class="sessions">${recent.slice(0, 4).map((e, i) => entryCard(e, i)).join('')}</div>`
        : ''
    }`;

  viewEl.querySelectorAll('.lh-desk .strip').forEach((el, i) => {
    const out = el.querySelector('.strip-val');
    wireFader(el.querySelector('.fader'), { value: strips[i].rating, onInput: (v) => (out.textContent = v.toFixed(1)) });
  });
  wireCards();
  wireLikes();
  wireComments();
}

async function renderFeed(scope) {
  // Logged-out visitors landing on the home page get the marketing page instead
  // of an empty feed. They can still reach the real feed via #/feed/everyone.
  if (!scope && !state.user) return renderLanding();

  // Default to a personalized feed when signed in, otherwise everyone's.
  const resolved = scope === 'following' || scope === 'everyone'
    ? scope
    : state.user ? 'following' : 'everyone';
  loading();
  const { entries, scope: actual } = await viewApi(`/feed?scope=${resolved}`);

  const tabs = `
    <div class="tabs feed-tabs">
      <button class="${actual === 'following' ? 'active' : ''}" data-scope="following" ${state.user ? '' : 'disabled'}>Following</button>
      <button class="${actual === 'everyone' ? 'active' : ''}" data-scope="everyone">Everyone</button>
    </div>`;

  let body;
  if (!entries.length) {
    body = actual === 'following'
      ? `<div class="center-note">
           <h2>Your feed is quiet</h2>
           <p>Follow other listeners to see what they're rating. Browse the
              <a href="#/feed/everyone">Everyone</a> tab to find people.</p>
         </div>`
      : `<div class="center-note">
           <h2>Nothing rated yet</h2>
           <p>Search for an artist above, open an album, and be the first to rate it.</p>
           ${!state.user ? '<p><a class="btn btn-accent" href="#/login">Create an account</a></p>' : ''}
         </div>`;
  } else {
    body = `<div class="sessions">${entries.map((e, i) => entryCard(e, i)).join('')}</div>`;
  }

  // Personalized catalog shelves sit beside the activity feed. They're filled in
  // asynchronously (they hit the Deezer API) so a slow catalog never delays the feed.
  viewEl.innerHTML = `
    <div class="feed-layout">
      <div>${tabs}${body}</div>
      <aside id="home-shelves"></aside>
    </div>`;
  viewEl.querySelectorAll('.feed-tabs button[data-scope]').forEach((b) => {
    b.onclick = () => { if (!b.disabled) location.hash = `#/feed/${b.dataset.scope}`; };
  });
  wireCards();
  wireLikes();
  wireComments();
  hydrateHomeShelves();
}

// Where a rated or catalog item's own page lives.
const itemHref = (e) => `#/${e.item_type === 'track' ? 'track' : 'album'}/${esc(idFromSource(e.source_id))}`;

// Build one side shelf (heading + compact rows) from catalog items.
function shelfHtml(title, sub, items, tagFor) {
  return `
    <section class="shelf">
      <h2 class="section-title">${esc(title)}</h2>
      <p class="muted shelf-sub">${esc(sub)}</p>
      ${items
        .map(
          (e) => `
        <a class="shelf-row" href="${itemHref(e)}">
          ${cover(e.image_url, 'shelf-cover')}
          <span class="shelf-text">
            <span class="title">${esc(e.title)}</span>
            <span class="sub">${esc(e.artist)}</span>
            ${tagFor && tagFor(e) ? `<span class="sub">${esc(tagFor(e))}</span>` : ''}
          </span>
        </a>`
        )
        .join('')}
    </section>`;
}

// Fetch and render the "New music" and "Recommended from your reviews" shelves
// into #home-shelves. Each is independent: a failure or empty result just omits
// that shelf, never the feed.
async function hydrateHomeShelves() {
  const host = document.getElementById('home-shelves');
  if (!host) return;

  const jobs = [
    api('/new-releases')
      .then(({ items }) =>
        items && items.length
          ? shelfHtml('New music', 'Released in the last few months', items.slice(0, 6))
          : ''
      )
      .catch(() => ''),
  ];

  // Recommendations need a signed-in user with ratings to learn from.
  if (state.user) {
    jobs.push(
      api('/recommendations')
        .then(({ items }) =>
          items && items.length
            ? shelfHtml(
                'Recommended for you',
                'From artists close to the ones you rate highly',
                items.slice(0, 6),
                (e) => (e.because ? `Similar to ${e.because}` : '')
              )
            : ''
        )
        .catch(() => '')
    );
  }

  const [newMusic, recs = ''] = await Promise.all(jobs);
  const html = [newMusic, recs].filter(Boolean).join('');
  if (!html) { host.remove(); return; } // nothing to show — reclaim the space
  host.innerHTML = html;
}

// Like and comment buttons under a rating.
function cardFoot(e) {
  return `
    <div class="card-foot">
      <button class="act like-btn ${e.liked_by_me ? 'liked' : ''}" data-like="${e.id}" aria-label="Like this rating">
        ${ICON_HEART}<span class="like-n num">${e.like_count || 0}</span>
      </button>
      <button class="act cmt-btn" data-cmt='${esc(JSON.stringify({ id: e.id, title: e.title, artist: e.artist }))}' aria-label="Comments">
        ${ICON_COMMENT}<span class="cmt-n num">${e.comment_count || 0}</span>
      </button>
    </div>`;
}

// One rating in the feed, a profile or the log: the record on the left, what was
// said in the middle, and the fader at its score on the right.
function entryCard(e, i = 0) {
  const icon = e.item_type === 'track' ? ICON_NOTE : ICON_DISC;
  return `
    <article class="session" data-open="${e.item_type}:${esc(idFromSource(e.source_id))}">
      ${cover(e.image_url, 'ses-cover', icon)}
      <div class="ses-main">
        <div class="ses-by">
          ${
            e.username
              ? `<a class="ses-user" href="#/u/${esc(e.username)}">${avatarImg(e.avatar_url, e.username, 'avatar-sm')}${esc(e.username)}</a>`
              : `<span>${e.item_type === 'track' ? 'Track' : 'Album'}</span>`
          }
          <span>${esc(timeAgo(e.updated_at))}</span>
          ${e.is_favorite ? '<span class="ses-fav">Favorite</span>' : ''}
        </div>
        <a class="title" href="${itemHref(e)}">${esc(e.title)}</a>
        <div class="sub">${esc(e.artist)}</div>
        ${e.review ? `<p class="review-text">${esc(e.review)}</p>` : ''}
        ${tagChips(e.tags)}
        ${cardFoot(e)}
      </div>
      <div class="ses-level" role="img" aria-label="Rated ${e.rating} out of 5">
        ${faderHtml(e.rating, { delay: i })}
        <span class="num">${Number(e.rating).toFixed(1)}</span>
      </div>
    </article>`;
}

// One community review on an album/track page: who, their level, text, like/comment.
function reviewRow(e) {
  return `
    <div class="review-row">
      <a href="#/u/${esc(e.username)}" tabindex="-1" aria-hidden="true">${avatarImg(e.avatar_url, e.username, 'avatar-md')}</a>
      <div class="review-main">
        <div class="review-head">
          <a class="review-user" href="#/u/${esc(e.username)}">${esc(e.username)}</a>
          ${levelHtml(e.rating)}
        </div>
        ${e.review ? `<p class="review-text">${esc(e.review)}</p>` : ''}
        ${cardFoot(e)}
      </div>
    </div>`;
}

// One of a user's comments, shown on their profile with the item it was left on.
function profileCommentRow(c) {
  const href = itemHref(c);
  return `
    <div class="pcmt-row">
      <a href="${href}">${cover(c.image_url, 'pcmt-cover', c.item_type === 'album' ? ICON_DISC : ICON_NOTE)}</a>
      <div class="pcmt-main">
        <div class="pcmt-text">${esc(c.body)}</div>
        <div class="muted pcmt-ctx">On ${c.entry_username ? `${esc(c.entry_username)}’s rating of ` : ''}<a href="${href}">${esc(c.title)}</a>, ${esc(timeAgo(c.created_at))}</div>
      </div>
    </div>`;
}

// Wire the heart buttons on entry cards (feed + profiles).
function wireLikes() {
  viewEl.querySelectorAll('[data-like]').forEach((b) => {
    b.onclick = async (ev) => {
      ev.stopPropagation();
      if (!state.user) {
        location.hash = '#/login';
        return toast('Sign in to like ratings.');
      }
      const id = b.dataset.like;
      const liked = b.classList.contains('liked');
      b.disabled = true;
      try {
        const res = await api(`/entries/${id}/like`, { method: liked ? 'DELETE' : 'POST' });
        b.classList.toggle('liked', res.liked);
        b.querySelector('.like-n').textContent = res.likeCount;
      } catch (err) {
        toast(err.message);
      }
      b.disabled = false;
    };
  });
}

// Wire the comment buttons on entry cards; each opens the thread modal.
function wireComments() {
  viewEl.querySelectorAll('[data-cmt]').forEach((b) => {
    b.onclick = (ev) => {
      ev.stopPropagation();
      openCommentsModal(JSON.parse(b.dataset.cmt), b);
    };
  });
}

function cmtRow(c) {
  const mine = state.user && state.user.username.toLowerCase() === c.username.toLowerCase();
  return `
    <div class="cmt-row">
      <a class="cmt-av" href="#/u/${esc(c.username)}">${avatarImg(c.avatar_url, c.username, 'avatar-xs')}</a>
      <div class="cmt-main">
        <div class="cmt-head">
          <a class="cmt-user" href="#/u/${esc(c.username)}">${esc(c.username)}</a>
          ${mine ? `<button class="cmt-del" data-del-cmt="${c.id}" title="Delete">${ICON_X}</button>` : ''}
        </div>
        <div class="cmt-text">${esc(c.body)}</div>
      </div>
    </div>`;
}

// Modal thread for one rating: read the comments, add or delete your own.
// `btnEl` is the card's comment button, whose count we refresh on close.
async function openCommentsModal(meta, btnEl) {
  modalRoot.hidden = false;
  let currentCount = null;

  const close = wireModal(() => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
    if (btnEl && currentCount != null) {
      const n = btnEl.querySelector('.cmt-n');
      if (n) n.textContent = currentCount;
    }
  }, 'Comments');

  async function load() {
    let comments = [];
    try {
      comments = (await viewApi(`/entries/${meta.id}/comments`)).comments;
    } catch (err) {
      toast(err.message);
    }
    if (modalRoot._close !== close) return; // closed, or replaced, while loading
    currentCount = comments.length;

    modalRoot.innerHTML = `
      <div class="modal cmt-modal">
        <h3>Comments</h3>
        <div class="muted modal-sub">${esc(meta.title)} · ${esc(meta.artist)}</div>
        <div class="cmt-list">
          ${comments.length ? comments.map(cmtRow).join('') : '<div class="muted">No comments yet — start the conversation.</div>'}
        </div>
        ${
          state.user
            ? `<div class="field">
                 <textarea id="cmt-body" rows="3" placeholder="Add a comment…"></textarea>
               </div>
               <div class="actions">
                 <div class="spacer"></div>
                 <button class="btn btn-sm" id="cmt-close">Close</button>
                 <button class="btn btn-accent btn-sm" id="cmt-post">Post</button>
               </div>`
            : `<div class="actions">
                 <div class="spacer"></div>
                 <button class="btn btn-sm" id="cmt-close">Close</button>
                 <a class="btn btn-accent btn-sm" href="#/login" id="cmt-signin">Sign in to comment</a>
               </div>`
        }
      </div>`;

    modalRoot.querySelectorAll('[data-del-cmt]').forEach((d) => {
      d.onclick = async () => {
        const removed = comments.find((c) => String(c.id) === String(d.dataset.delCmt));
        try {
          await api(`/comments/${d.dataset.delCmt}`, { method: 'DELETE' });
          load();
          if (removed) {
            toastAction('Comment deleted', 'Undo', async () => {
              try {
                await api(`/entries/${meta.id}/comments`, { method: 'POST', body: { body: removed.body } });
                load();
              } catch (err) {
                toast(err.message);
              }
            });
          }
        } catch (err) {
          toast(err.message);
        }
      };
    });
    document.getElementById('cmt-close').onclick = close;
    const signin = document.getElementById('cmt-signin');
    if (signin) signin.onclick = close;
    const post = document.getElementById('cmt-post');
    if (post) {
      post.onclick = async () => {
        const body = document.getElementById('cmt-body').value.trim();
        if (!body) return toast('Write something first.');
        if (!ensureVerifiedToPost()) return;
        post.disabled = true;
        try {
          await api(`/entries/${meta.id}/comments`, { method: 'POST', body: { body } });
          toast('Comment posted');
          load();
        } catch (err) {
          toast(err.message);
          post.disabled = false;
        }
      };
    }
  }

  // Land focus inside the dialog once the first render resolves.
  load().then(() => (document.getElementById('cmt-body') || document.getElementById('cmt-close'))?.focus());
}

async function renderSearch(q) {
  loading();
  const input = document.getElementById('search-input');
  if (input && !input.value) input.value = q;
  let data;
  try {
    data = await viewApi(`/search?q=${encodeURIComponent(q)}`);
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
    return;
  }
  const { artists = [], albums = [] } = data;
  if (!artists.length && !albums.length) {
    viewEl.innerHTML = `<div class="center-note">Nothing found for “${esc(q)}”.</div>`;
    return;
  }

  const FEW = 6; // one row of artists, so the albums stay in sight
  const artistCard = (a) => `
    <div class="card" data-artist="${esc(a.id)}">
      ${cover(a.image_url, '', ICON_MIC)}
      <div class="meta">
        <a class="title" href="#/artist/${esc(a.id)}">${esc(a.name)}</a>
        <div class="sub">${a.nb_album != null ? `${a.nb_album} release${a.nb_album === 1 ? '' : 's'}` : 'Artist'}</div>
      </div>
    </div>`;
  viewEl.innerHTML = `
    <h1 class="page-title">Results for “${esc(q)}”</h1>
    ${
      artists.length
        ? `<div class="section-head">
             <h2 class="section-title">Artists</h2>
             ${artists.length > FEW ? `<button class="more" id="all-artists">Show all ${artists.length}</button>` : ''}
           </div>
           <div class="grid" id="artist-grid">${artists.slice(0, FEW).map(artistCard).join('')}</div>`
        : ''
    }
    ${
      albums.length
        ? `<h2 class="section-title">Albums, EPs and singles</h2>
           <div class="grid">${albums.map((a) => albumCard(a, null, a.artist)).join('')}</div>`
        : ''
    }`;
  const wireArtists = () =>
    viewEl.querySelectorAll('[data-artist]').forEach((el) => {
      el.onclick = () => (location.hash = `#/artist/${el.dataset.artist}`);
    });
  const all = document.getElementById('all-artists');
  if (all) {
    all.onclick = () => {
      document.getElementById('artist-grid').innerHTML = artists.map(artistCard).join('');
      all.remove();
      wireArtists();
    };
  }
  wireArtists();
  wireCards();
}

// What to call a release. Deezer also marks compilations; the artist page files
// those, and any type it adds later, under Albums.
const RELEASE_LABELS = { album: 'Album', ep: 'EP', single: 'Single', compile: 'Compilation' };
const releaseLabel = (a) => RELEASE_LABELS[a.record_type] || 'Album';
const releaseGroup = (a) => (a.record_type === 'ep' || a.record_type === 'single' ? a.record_type : 'album');

async function renderArtist(id, type = '') {
  loading();
  const { artist, albums } = await viewApi(`/artists/${encodeURIComponent(id)}/albums`);
  const name = artist?.name || albums[0]?.artist || 'Artist';
  const image = artist?.image_url || albums[0]?.image_url || null;

  // Community averages for the whole discography in one request — powers the
  // average rating + rating count shown on each album card below.
  let avgs = {};
  try {
    if (albums.length) {
      ({ averages: avgs } = await viewApi('/items/averages', {
        method: 'POST',
        body: { source_ids: albums.map((a) => a.source_id) },
      }));
    }
  } catch {}

  viewEl.innerHTML = `
    <div class="artist-hero">
      ${image ? `<img src="${esc(image)}" alt="" />` : ''}
      <div>
        <h1>${esc(name)}</h1>
        <div class="muted">${albums.length} release${albums.length === 1 ? '' : 's'}</div>
        ${artist?.description ? `<div class="hero-desc">${esc(artist.description)}</div>` : ''}
      </div>
    </div>
    <div class="section-head">
      <h2 class="section-title">Discography</h2>
      <div class="tabs release-tabs" id="release-tabs"></div>
    </div>
    <div id="releases"></div>`;

  // Filter by release type, offering only the types this artist has.
  const groups = [['album', 'Albums'], ['ep', 'EPs'], ['single', 'Singles']]
    .map(([key, label]) => ({ key, label, items: albums.filter((a) => releaseGroup(a) === key) }))
    .filter((g) => g.items.length);
  const draw = () => {
    const chosen = groups.find((g) => g.key === type);
    const shown = chosen ? chosen.items : albums;
    document.getElementById('release-tabs').innerHTML =
      groups.length > 1
        ? [{ key: '', label: 'All', items: albums }, ...groups]
            .map((g) => {
              const on = g.key === (chosen?.key || '');
              return `<button class="${on ? 'active' : ''}" aria-pressed="${on}" data-type="${g.key}">${g.label} <span class="tag-n">${g.items.length}</span></button>`;
            })
            .join('')
        : '';
    document.getElementById('releases').innerHTML = shown.length
      ? `<div class="grid">${shown.map((a) => albumCard(a, avgs[a.source_id])).join('')}</div>`
      : `<div class="center-note">No releases found for this artist.</div>`;
    viewEl.querySelectorAll('.release-tabs button').forEach((b) => {
      b.onclick = () => {
        type = b.dataset.type;
        // Keep the choice in the URL, so Back from an album returns to it.
        history.replaceState(null, '', `#/artist/${id}${type ? `/${type}` : ''}`);
        draw();
        viewEl.querySelector('.release-tabs .active')?.focus();
        wireLevels();
      };
    });
    wireCards();
  };
  draw();
}

// `artist` is shown where the cards mix several artists, as in search results.
function albumCard(a, avg, artist = '') {
  const year = a.release_date ? String(a.release_date).slice(0, 4) : '';
  const type = releaseLabel(a);
  return `
    <div class="card" data-open="album:${esc(idFromSource(a.source_id))}">
      ${cover(a.image_url)}
      <div class="meta">
        <a class="title" href="${itemHref(a)}">${esc(a.title)}</a>
        ${artist ? `<div class="sub">${esc(artist)}</div>` : ''}
        <div class="row">
          ${year ? `<span class="sub">${esc(year)}</span>` : ''}
          <span class="badge">${type}</span>
        </div>
        ${
          avg && avg.count
            ? `<div class="card-rating">${levelHtml(avg.average)} <span class="muted">${avg.count} rating${avg.count === 1 ? '' : 's'}</span></div>`
            : ''
        }
      </div>
    </div>`;
}

// A side-by-side "album score vs. track average" panel — the app's signature
// album/track relationship. Renders nothing when there's no data to compare.
function takePanel(title, albumScore, trackAvg, ratedCount, totalTracks) {
  if (albumScore == null && trackAvg == null) return '';
  const row = (label, val) => `
    <div class="take-row"><span>${label}</span>${val != null ? levelHtml(val) : '<span class="muted">Not yet</span>'}</div>`;

  let verdict = '';
  if (albumScore != null && trackAvg != null) {
    const d = Math.round((trackAvg - albumScore) * 10) / 10;
    verdict = d === 0
      ? 'The album and its songs score the same'
      : `The songs score ${Math.abs(d).toFixed(1)} ${d > 0 ? 'higher' : 'lower'} than the album`;
  }
  return `
    <div class="take-panel">
      <h3>${title}</h3>
      ${row('Album', albumScore)}
      ${row(`Songs${totalTracks ? ` <span class="muted">${ratedCount} of ${totalTracks} rated</span>` : ''}`, trackAvg)}
      ${verdict ? `<p class="take-delta">${verdict}</p>` : ''}
    </div>`;
}

// The community score under an album or track title.
function scoreLine(summary) {
  if (!summary.count) return '<div class="avg-rating muted">Not rated yet</div>';
  return `<div class="avg-rating">${levelHtml(summary.average)}
    <span class="muted">from ${summary.count} rating${summary.count === 1 ? '' : 's'}</span></div>`;
}

function reviewsHtml(entries, noun) {
  return entries.length
    ? `<div class="review-list">${entries.map(reviewRow).join('')}</div>`
    : `<div class="center-note">No ratings yet. Rate this ${noun} to start the conversation.</div>`;
}

// A track's play button, showing its number until hovered or playing.
function trackPlayBtn(t, artist, n) {
  if (!t.preview) return `<span class="track-n num">${n}</span>`;
  return `<button class="sc-preview-btn" data-preview="${esc(t.preview)}" data-title="${esc(t.title)}" data-artist="${esc(artist)}" data-play-label="Play preview of ${esc(t.title)}" aria-label="Play preview of ${esc(t.title)}" title="Play 30-second preview">${previewBtnInner(`<span class="num">${n}</span>`)}</button>`;
}

// One channel on the album desk: play button, fader at your rating with a tick at
// the community's, level meter, and the name on a strip of tape.
function stripHtml(item, { play, name, mine, avg, delay, master = false }) {
  const rating = mine ? mine.rating : 0;
  return `
    <div class="strip ${master ? 'master' : ''}" ${item.preview ? `data-clip="${esc(item.preview)}"` : ''}>
      <div class="strip-top">${play}</div>
      <div class="strip-bed">
        ${faderHtml(rating, { mark: avg ?? null, label: `Your rating for ${item.title}`, delay })}
        ${item.preview ? '<span class="meter" aria-hidden="true"></span>' : ''}
      </div>
      <div class="strip-val num">${rating ? rating.toFixed(1) : '–'}</div>
      <div class="strip-name" title="${esc(item.title)}">${esc(name)}</div>
    </div>`;
}

// Change only the rating. Saving replaces the whole entry, so the review, tags,
// date and favorite mark are read back first and sent along.
async function saveLevel(source_id, rating) {
  const { entry: old } = await api(`/entries/by-source/${encodeURIComponent(source_id)}`);
  const { entry } = await api('/entries', {
    method: 'POST',
    body: {
      source_id,
      rating,
      review: old?.review || '',
      is_favorite: !!old?.is_favorite,
      listened_on: old?.listened_on || null,
      tags: old?.tags || [],
    },
  });
  return { entry, old };
}

async function renderAlbum(id) {
  loading();
  const { album, tracks } = await viewApi(`/albums/${encodeURIComponent(id)}`);

  // Fetch this user's ratings so we can annotate.
  let myMap = {};
  if (state.user) {
    try {
      const mine = await viewApi('/entries');
      mine.entries.forEach((e) => (myMap[e.source_id] = e));
    } catch {}
  }
  // Aggregate rating + community reviews for this album.
  let summary = { average: null, count: 0, entries: [] };
  try {
    summary = await viewApi(`/items/${encodeURIComponent(album.source_id)}`);
  } catch {}

  // Community averages for every track, in one request. They place the ticks on
  // the desk and feed the album-against-tracks comparison.
  let trackAvgs = {};
  const loadTrackAvgs = async () => {
    if (!tracks.length) return;
    ({ averages: trackAvgs } = await viewApi('/items/averages', {
      method: 'POST',
      body: { source_ids: tracks.map((t) => t.source_id) },
    }));
  };
  try { await loadTrackAvgs(); } catch {}

  // The average of a set of numbers, on the rating scale (1dp, or null if empty).
  const meanOf = (nums) =>
    nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10 : null;

  // Album score against the average of its tracks: yours, then the community's.
  const takesHtml = () => {
    const myScores = tracks.map((t) => myMap[t.source_id]).filter(Boolean).map((e) => e.rating);
    const theirScores = tracks.map((t) => trackAvgs[t.source_id]).filter(Boolean).map((a) => a.average);
    return (
      (state.user
        ? takePanel('Your take', myMap[album.source_id]?.rating ?? null, meanOf(myScores), myScores.length, tracks.length)
        : '') +
      takePanel('The community', summary.average, meanOf(theirScores), theirScores.length, tracks.length)
    );
  };
  const rateLabel = () => {
    const mine = myMap[album.source_id];
    return mine ? `Edit your rating, ${mine.rating.toFixed(1)}` : 'Rate this album';
  };

  // The desk's channels: the album itself, then every track.
  const channels = [album, ...tracks];

  viewEl.innerHTML = `
    <div class="album-head">
      ${cover(bigCover(album.image_url), 'hero-cover')}
      <div class="info">
        <h1>${esc(album.title)}</h1>
        <div class="by">Album by ${
          album.artist_id
            ? `<a class="artist-link" href="#/artist/${esc(album.artist_id)}">${esc(album.artist)}</a>`
            : esc(album.artist)
        }</div>
        <div class="muted">${[fmtDate(album.release_date), album.genre].filter(Boolean).map(esc).join(', ')}</div>
        <div id="album-score">${scoreLine(summary)}</div>
        ${album.description ? `<div class="hero-desc">${esc(album.description)}</div>` : ''}
        <div class="hero-actions btn-row">
          <button class="btn btn-accent" id="rate-album">${rateLabel()}</button>
          <button class="btn" id="add-album-list">${ICON_LIST}Add to list</button>
          ${album.artist_id ? `<a class="btn" href="#/artist/${esc(album.artist_id)}">More by artist</a>` : ''}
        </div>
      </div>
    </div>

    <div class="section-head">
      <h2 class="section-title">The desk</h2>
      <span class="muted desk-key">Slide a fader to rate. <span class="key-tick"></span>Community average</span>
    </div>
    <div class="desk album-desk"><div class="desk-strips">
      ${stripHtml(album, {
        master: true,
        play: '<span class="track-n">All</span>',
        name: 'Album',
        mine: myMap[album.source_id],
        avg: summary.average,
        delay: 0,
      })}
      ${tracks
        .map((t, i) =>
          stripHtml(t, {
            play: trackPlayBtn(t, album.artist, i + 1),
            name: t.title,
            mine: myMap[t.source_id],
            avg: trackAvgs[t.source_id]?.average,
            delay: i + 1,
          })
        )
        .join('')}
    </div></div>

    <div id="takes" class="takes">${takesHtml()}</div>

    <h2 class="section-title">Tracks</h2>
    ${
      tracks.length
        ? `<div class="tracklist">${tracks
            .map((t, i) => {
              const mine = myMap[t.source_id];
              const ca = trackAvgs[t.source_id];
              return `
              <div class="track-row">
                ${trackPlayBtn(t, album.artist, i + 1)}
                <a class="tname" href="#/track/${esc(idFromSource(t.source_id))}">${esc(t.title)}</a>
                <span class="track-avg">${ca ? levelHtml(ca.average) : ''}</span>
                <button class="btn btn-sm rate-track">${mine ? 'Edit' : 'Rate'}</button>
              </div>`;
            })
            .join('')}</div>`
        : `<div class="center-note">No track listing available for this album.</div>`
    }

    <h2 class="section-title">Community reviews</h2>
    <div id="album-reviews">${reviewsHtml(summary.entries, 'album')}</div>`;

  document.getElementById('rate-album').onclick = () => openRateModal(album);
  document.getElementById('add-album-list').onclick = () => openAddToListModal(album);
  const rows = viewEl.querySelectorAll('.track-row');
  rows.forEach((row, i) => {
    row.querySelector('.rate-track').onclick = () => openRateModal(tracks[i]);
  });
  wireLikes();
  wireComments();

  // Moving a fader rates that channel. The page is updated in place, because
  // redrawing it would stop a preview that is playing.
  const strips = viewEl.querySelectorAll('.desk .strip');
  const seq = navSeq;
  let saving = Promise.resolve(); // one save at a time, in the order they were made

  const showRating = (i, entry) => {
    if (entry) myMap[channels[i].source_id] = entry;
    else delete myMap[channels[i].source_id];
    if (i) rows[i - 1].querySelector('.rate-track').textContent = entry ? 'Edit' : 'Rate';
    else document.getElementById('rate-album').textContent = rateLabel();
  };
  const refreshScores = async () => {
    try {
      [summary] = await Promise.all([viewApi(`/items/${encodeURIComponent(album.source_id)}`), loadTrackAvgs()]);
    } catch { return; } // the rating is saved; the averages catch up on the next visit
    document.getElementById('takes').innerHTML = takesHtml();
    document.getElementById('album-score').innerHTML = scoreLine(summary);
    document.getElementById('album-reviews').innerHTML = reviewsHtml(summary.entries, 'album');
    channels.forEach((c, i) => {
      const avg = i ? trackAvgs[c.source_id]?.average : summary.average;
      const fader = strips[i].querySelector('.fader');
      let tick = fader.querySelector('.fader-mark');
      if (avg == null) return tick?.remove();
      if (!tick) {
        tick = document.createElement('span');
        tick.className = 'fader-mark';
        fader.appendChild(tick);
      }
      tick.style.setProperty('--m', avg / 5);
      if (i) rows[i - 1].querySelector('.track-avg').innerHTML = levelHtml(avg);
    });
    wireLikes();
    wireComments();
  };

  strips.forEach((el, i) => {
    const item = channels[i];
    const out = el.querySelector('.strip-val');
    const fader = wireFader(el.querySelector('.fader'), {
      value: myMap[item.source_id]?.rating || 0,
      canMove: () => {
        if (state.user) return ensureVerifiedToPost();
        location.hash = '#/login';
        toast('Sign in to rate music.');
        return false;
      },
      onInput: (v) => (out.textContent = v ? v.toFixed(1) : '–'),
      onCommit: (v, before) => {
        if (!v) {
          fader.reset(before);
          return toast('To remove a rating, use its Edit button');
        }
        saving = saving.then(async () => {
          try {
            const { entry, old } = await saveLevel(item.source_id, v);
            if (seq !== navSeq) return;
            showRating(i, entry);
            refreshScores();
            toastAction(`${item.title} set to ${v.toFixed(1)}`, 'Undo', async () => {
              try {
                const restored = old
                  ? (await saveLevel(item.source_id, old.rating)).entry
                  : (await api(`/entries/${entry.id}`, { method: 'DELETE' }), null);
                if (seq !== navSeq) return route();
                fader.reset(restored?.rating || 0);
                showRating(i, restored);
                refreshScores();
              } catch (err) {
                toast(err.message);
              }
            });
          } catch (err) {
            if (seq !== navSeq) return;
            fader.reset(myMap[item.source_id]?.rating || 0);
            toast(err.message);
          }
        });
      },
    });
  });
}

async function renderTrack(id) {
  loading();
  let track;
  try {
    ({ track } = await viewApi(`/tracks/${encodeURIComponent(id)}`));
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
    return;
  }

  // The signed-in user's own rating, if any.
  let mine = null;
  if (state.user) {
    try {
      mine = (await viewApi(`/entries/by-source/${encodeURIComponent(track.source_id)}`)).entry;
    } catch {}
  }

  // Aggregate rating + community reviews for this track.
  let summary = { average: null, count: 0, entries: [] };
  try {
    summary = await viewApi(`/items/${encodeURIComponent(track.source_id)}`);
  } catch {}

  const dur = track.duration_ms
    ? `${Math.floor(track.duration_ms / 60000)}:${String(Math.floor((track.duration_ms % 60000) / 1000)).padStart(2, '0')}`
    : '';

  viewEl.innerHTML = `
    <div class="album-head">
      ${cover(bigCover(track.image_url), 'hero-cover', ICON_NOTE)}
      <div class="info">
        <h1>${esc(track.title)}</h1>
        <div class="by">Track by ${
          track.artist_id
            ? `<a class="artist-link" href="#/artist/${esc(track.artist_id)}">${esc(track.artist)}</a>`
            : esc(track.artist)
        }${dur ? `, <span class="num">${dur}</span>` : ''}</div>
        ${
          track.album
            ? `<div class="muted">From ${
                track.album_id
                  ? `<a class="artist-link" href="#/album/${esc(track.album_id)}">${esc(track.album)}</a>`
                  : esc(track.album)
              }</div>`
            : ''
        }
        ${track.description ? `<div class="hero-desc">${esc(track.description)}</div>` : ''}
        ${scoreLine(summary)}
        <div class="hero-actions btn-row">
          <button class="btn btn-accent" id="rate-track-btn">
            ${mine ? `Edit your rating, ${mine.rating.toFixed(1)}` : 'Rate this track'}
          </button>
          ${
            track.preview
              ? `<button class="btn sc-preview-inline" data-preview="${esc(track.preview)}" data-title="${esc(track.title)}" data-artist="${esc(track.artist)}" data-play-label="Play preview" aria-label="Play preview" title="Play 30-second preview">${previewBtnInner()}<span class="sc-preview-label">Preview</span></button>`
              : ''
          }
          <button class="btn" id="add-track-list">${ICON_LIST}Add to list</button>
          ${track.album_id ? `<a class="btn" href="#/album/${esc(track.album_id)}">View album</a>` : ''}
        </div>
      </div>
    </div>

    <h2 class="section-title">Community reviews</h2>
    ${reviewsHtml(summary.entries, 'track')}`;

  document.getElementById('rate-track-btn').onclick = () => openRateModal(track);
  document.getElementById('add-track-list').onclick = () => openAddToListModal(track);
  wireLikes();
  wireComments();
}

async function renderProfile(username) {
  loading();
  let data, isMe;
  if (username) {
    data = await viewApi(`/users/${encodeURIComponent(username)}`);
    isMe = state.user && state.user.username.toLowerCase() === username.toLowerCase();
  } else {
    if (!state.user) return (location.hash = '#/login');
    data = await viewApi(`/users/${encodeURIComponent(state.user.username)}`);
    isMe = true;
  }
  const { user, entries, stats } = data;
  const favs = data.favorites || { albums: [], tracks: [] };

  // Lists live on their own endpoint; a quiet failure just hides the section.
  let lists = [];
  try {
    ({ lists } = await viewApi(`/users/${encodeURIComponent(user.username)}/lists`));
  } catch {}

  viewEl.innerHTML = `
    <div class="profile-head">
      ${avatarImg(user.avatar_url, user.username, 'avatar-lg')}
      <div class="profile-id">
        <h1>${esc(user.username)}</h1>
        <div class="profile-meta">
          <a class="count-chip" href="#/u/${esc(user.username)}/followers"><b>${data.followers ?? 0}</b> followers</a>
          <a class="count-chip" href="#/u/${esc(user.username)}/following"><b>${data.following ?? 0}</b> following</a>
        </div>
        ${
          isMe
            ? `<div class="btn-row">
                 <button class="btn btn-sm" id="avatar-change">${user.avatar_url ? 'Change photo' : 'Add photo'}</button>
                 ${user.avatar_url ? '<button class="btn btn-sm btn-danger" id="avatar-remove">Remove</button>' : ''}
                 <a class="btn btn-sm" href="#/settings">Settings</a>
               </div>`
            : state.user
              ? `<button class="btn btn-sm ${data.isFollowing ? '' : 'btn-accent'}" id="follow-btn">${data.isFollowing ? 'Following' : 'Follow'}</button>`
              : ''
        }
      </div>
    </div>
    <div class="stat-line">
      <span class="stat"><b>${stats.count}</b> ratings</span>
      <span class="stat"><b>${fmtAvg(stats.average)?.toFixed(1) ?? '–'}</b> average</span>
      <span class="stat"><b>${stats.albums}</b> albums</span>
      <span class="stat"><b>${stats.tracks}</b> tracks</span>
      <span class="stat"><b>${stats.favorites}</b> favorites</span>
      ${isMe && stats.count ? '<a class="more" href="#/stats">All stats</a>' : ''}
    </div>

    ${favSection('Top 5 albums', 'album', favs.albums, isMe)}
    ${favSection('Top 5 songs', 'track', favs.tracks, isMe)}

    ${listsSection(user.username, lists, isMe)}

    <div class="section-head">
      <h2 class="section-title">${isMe ? 'Your log' : 'Their log'}</h2>
      ${isMe && entries.length ? '<a class="more" href="#/log">Search and filter</a>' : ''}
    </div>
    ${
      entries.length
        ? `<div class="sessions">${entries.map((e, i) => entryCard(e, i)).join('')}</div>`
        : `<div class="center-note">No ratings yet. Search for an artist to get started.</div>`
    }

    ${
      (data.comments && data.comments.length) || isMe
        ? `<h2 class="section-title">${isMe ? 'Your comments' : 'Comments'}</h2>
           ${
             data.comments && data.comments.length
               ? `<div class="pcmt-list">${data.comments.map(profileCommentRow).join('')}</div>`
               : `<div class="center-note">No comments yet.</div>`
           }`
        : ''
    }`;
  wireCards();
  wireLikes();
  wireComments();

  // Start a new list (own profile only).
  const newListBtn = document.getElementById('new-list');
  if (newListBtn) newListBtn.onclick = () => openListEditor(null);

  // Avatar controls (own profile only).
  const changeBtn = document.getElementById('avatar-change');
  if (changeBtn) changeBtn.onclick = pickAndUploadAvatar;
  const removeBtn = document.getElementById('avatar-remove');
  if (removeBtn) removeBtn.onclick = removeAvatar;

  // Follow / unfollow (other users' profiles, when signed in).
  const followBtn = document.getElementById('follow-btn');
  if (followBtn) {
    let following = data.isFollowing;
    followBtn.onclick = async () => {
      followBtn.disabled = true;
      try {
        const res = await api(`/users/${encodeURIComponent(user.username)}/follow`, {
          method: following ? 'DELETE' : 'POST',
        });
        following = res.isFollowing;
        followBtn.textContent = following ? 'Following' : 'Follow';
        followBtn.classList.toggle('btn-accent', !following);
        const chip = viewEl.querySelector('.profile-meta .count-chip b');
        if (chip) chip.textContent = res.followers;
      } catch (err) {
        toast(err.message);
      }
      followBtn.disabled = false;
    };
  }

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
      const kind = el.dataset.type === 'album' ? 'album' : 'track';
      location.hash = `#/${kind}/${idFromSource(f.source_id)}`;
    };
  });
}

// SQLite stores timestamps as UTC "YYYY-MM-DD HH:MM:SS" (no zone marker). Parse
// them as UTC and render a short "3 hours ago" style label.
function timeAgo(ts) {
  if (!ts) return 'unknown';
  const then = new Date(String(ts).replace(' ', 'T') + 'Z').getTime();
  if (Number.isNaN(then)) return 'unknown';
  const secs = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (secs < 60) return 'just now';
  const mins = Math.round(secs / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} hour${hrs === 1 ? '' : 's'} ago`;
  const days = Math.round(hrs / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(then).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

// Account & security: change password + audit/revoke active sessions.
async function renderSettings() {
  if (!state.user) return (location.hash = '#/login');
  loading();

  viewEl.innerHTML = `
    <h1 class="page-title">Account &amp; security</h1>

    <div class="settings-panel">
      <h2 class="settings-h">Change password</h2>
      <p class="muted settings-note">Changing your password signs you out of every other device.</p>
      <form id="pw-form" autocomplete="off">
        <div class="form-error" id="pw-err"></div>
        <div class="field">
          <label for="pw-current">Current password</label>
          <input type="password" id="pw-current" autocomplete="current-password" />
        </div>
        <div class="field">
          <label for="pw-new">New password</label>
          <input type="password" id="pw-new" autocomplete="new-password" />
        </div>
        <div class="field">
          <label for="pw-confirm">Confirm new password</label>
          <input type="password" id="pw-confirm" autocomplete="new-password" />
        </div>
        <p class="muted settings-note">At least 8 characters, one capital letter, and one special character.</p>
        <button type="submit" class="btn btn-accent" id="pw-submit">Update password</button>
      </form>
    </div>

    <div class="settings-panel">
      <div class="settings-head">
        <h2 class="settings-h">Active sessions</h2>
        <button class="btn btn-sm" id="logout-others" hidden>Log out all other devices</button>
      </div>
      <p class="muted settings-note">Devices currently signed in to your account. Revoke any you don't recognize.</p>
      <div id="sessions-list"><div class="muted">Loading sessions…</div></div>
    </div>`;

  wirePasswordForm();
  loadSessions();
}

function wirePasswordForm() {
  const form = document.getElementById('pw-form');
  const err = document.getElementById('pw-err');
  form.onsubmit = async (e) => {
    e.preventDefault();
    err.textContent = '';
    const current = document.getElementById('pw-current').value;
    const password = document.getElementById('pw-new').value;
    const confirm = document.getElementById('pw-confirm').value;
    if (password !== confirm) {
      err.textContent = 'The new passwords do not match.';
      return;
    }
    const btn = document.getElementById('pw-submit');
    btn.disabled = true;
    try {
      await api('/auth/password', { method: 'POST', body: { current, password } });
      form.reset();
      toast('Password updated, other devices signed out');
      loadSessions(); // the revocation just changed the list
    } catch (ex) {
      err.textContent = ex.message;
    }
    btn.disabled = false;
  };
}

function sessionRow(s) {
  const meta = [s.ip ? `IP ${esc(s.ip)}` : null, `active ${esc(timeAgo(s.last_seen_at))}`]
    .filter(Boolean)
    .join(' · ');
  return `
    <div class="session-row">
      <div class="session-main">
        <div class="session-device">
          ${esc(s.device)}${s.current ? '<span class="session-badge">This device</span>' : ''}
        </div>
        <div class="muted session-meta">${meta}</div>
      </div>
      ${s.current ? '' : `<button class="btn btn-sm btn-danger" data-revoke="${esc(s.id)}">Sign out</button>`}
    </div>`;
}

async function loadSessions() {
  const host = document.getElementById('sessions-list');
  if (!host) return;
  let sessions;
  try {
    ({ sessions } = await api('/auth/sessions'));
  } catch (err) {
    host.innerHTML = `<div class="muted">${esc(err.message)}</div>`;
    return;
  }
  host.innerHTML = sessions.map(sessionRow).join('');

  // Show the bulk "log out others" control only when there's something to revoke.
  const others = sessions.filter((s) => !s.current).length;
  const bulk = document.getElementById('logout-others');
  if (bulk) {
    bulk.hidden = others === 0;
    bulk.onclick = async () => {
      bulk.disabled = true;
      try {
        const res = await api('/auth/logout-others', { method: 'POST' });
        toast(`Signed out ${res.revoked} other device${res.revoked === 1 ? '' : 's'}.`);
        loadSessions();
      } catch (err) {
        toast(err.message);
      }
      bulk.disabled = false;
    };
  }

  host.querySelectorAll('[data-revoke]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api(`/auth/sessions/${encodeURIComponent(b.dataset.revoke)}`, { method: 'DELETE' });
        toast('Session signed out.');
        loadSessions();
      } catch (err) {
        toast(err.message);
        b.disabled = false;
      }
    };
  });
}

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A deeper analytics view of your own log: rating distribution, most-rated
// artists, and monthly activity. All numbers come from /api/stats (own data).
// Your log: full-text search + tag/type filters + sort over your own ratings.
async function renderLog(initialTag = '') {
  if (!state.user) return (location.hash = '#/login');
  const filters = { q: '', type: '', sort: 'recent', tag: initialTag };

  viewEl.innerHTML = `
    <h1 class="page-title">Your log</h1>
    <div class="log-controls">
      <input type="search" id="log-q" class="log-search" placeholder="Search titles, artists, reviews…" />
      <select id="log-type" class="log-select" aria-label="Filter by type">
        <option value="">All types</option>
        <option value="album">Albums</option>
        <option value="track">Tracks</option>
      </select>
      <select id="log-sort" class="log-select" aria-label="Sort order">
        <option value="recent">Most recent</option>
        <option value="rating">Highest rated</option>
        <option value="title">Title A–Z</option>
      </select>
    </div>
    <div id="log-tags" class="log-tags"></div>
    <div id="log-results"><div class="spinner"><div class="loader" aria-hidden="true"><span></span><span></span><span></span><span></span><span></span></div>Loading…</div></div>`;

  const qEl = document.getElementById('log-q');
  const typeEl = document.getElementById('log-type');
  const sortEl = document.getElementById('log-sort');

  let timer = null;
  qEl.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { filters.q = qEl.value.trim(); load(); }, 220);
  });
  typeEl.onchange = () => { filters.type = typeEl.value; load(); };
  sortEl.onchange = () => { filters.sort = sortEl.value; load(); };

  function renderTagFilter(tags) {
    const host = document.getElementById('log-tags');
    if (!host) return;
    if (!tags || !tags.length) { host.innerHTML = ''; return; }
    const chips = tags
      .map(
        (t) =>
          `<button class="tag-chip ${filters.tag === t.tag ? 'active' : ''}" data-tag="${esc(t.tag)}">${esc(t.tag)} <span class="tag-n">${t.count}</span></button>`
      )
      .join('');
    host.innerHTML =
      `<span class="log-tags-label">Filter by tag:</span>${chips}` +
      (filters.tag ? '<button class="tag-chip tag-clear" data-tag="">Clear</button>' : '');
    host.querySelectorAll('[data-tag]').forEach((b) => {
      b.onclick = () => {
        filters.tag = b.dataset.tag;
        // Keep the URL shareable without triggering a full re-render.
        history.replaceState(null, '', filters.tag ? `#/log/${encodeURIComponent(filters.tag)}` : '#/log');
        load();
      };
    });
  }

  let loadSeq = 0;
  async function load() {
    const mine = ++loadSeq;
    const results = document.getElementById('log-results');
    if (!results) return;
    const params = new URLSearchParams();
    if (filters.q) params.set('q', filters.q);
    if (filters.type) params.set('type', filters.type);
    if (filters.sort && filters.sort !== 'recent') params.set('sort', filters.sort);
    if (filters.tag) params.set('tag', filters.tag);

    let data;
    try {
      data = await viewApi(`/entries${params.toString() ? `?${params}` : ''}`);
    } catch (err) {
      if (mine !== loadSeq) return;
      results.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
      return;
    }
    if (mine !== loadSeq) return; // the filters changed again while this loaded
    renderTagFilter(data.tags);
    const { entries } = data;
    const qualifier =
      (filters.tag ? ` tagged “${esc(filters.tag)}”` : '') +
      (filters.q ? ` matching “${esc(filters.q)}”` : '');
    results.innerHTML = entries.length
      ? `<p class="muted log-count">${entries.length} rating${entries.length === 1 ? '' : 's'}${qualifier}</p>
         <div class="sessions">${entries.map((e, i) => entryCard(e, i)).join('')}</div>`
      : `<div class="center-note">No ratings match your filters.${
          filters.q || filters.tag || filters.type ? ' Try clearing them.' : ''
        }</div>`;
    wireCards();
    wireLikes();
    wireComments();
    wireLevels();
  }

  load();
}

async function renderStats() {
  if (!state.user) return (location.hash = '#/login');
  loading();
  const { stats, distribution, topArtists, topTags, byMonth, since } = await viewApi('/stats');

  if (!stats.count) {
    viewEl.innerHTML = `
      <h1 class="page-title">Your stats</h1>
      <div class="center-note">No ratings yet — rate some music and your stats will show up here.</div>`;
    return;
  }

  // How often each score is used, as a row of ten channels from 0.5 to 5.
  const maxDist = Math.max(1, ...distribution.map((d) => d.count));
  const histHtml = [...distribution]
    .sort((a, b) => a.rating - b.rating)
    .map(
      (d, i) => `
      <div class="eq-band" role="img" aria-label="${d.count} rating${d.count === 1 ? '' : 's'} of ${d.rating.toFixed(1)}">
        <span class="num eq-count">${d.count || ''}</span>
        ${faderHtml((d.count / maxDist) * 5, { delay: i })}
        <span class="num eq-label">${d.rating.toFixed(1)}</span>
      </div>`
    )
    .join('');

  // Most-rated artists, as a ranked bar list.
  const maxArtist = Math.max(1, ...topArtists.map((a) => a.count));
  const artistHtml = topArtists
    .map(
      (a, i) => `
      <li class="toprow">
        <span class="toprank">${i + 1}</span>
        <span class="topname">${esc(a.artist)}</span>
        <span class="topmeter"><span class="topmeter-fill" style="--v:${a.count / maxArtist}"></span></span>
        <span class="topmeta">${a.count} rated, avg ${fmtAvg(a.average).toFixed(1)}</span>
      </li>`
    )
    .join('');

  // Most-used tags, as a ranked bar list linking into the filtered log.
  const maxTag = Math.max(1, ...(topTags || []).map((t) => t.count));
  const tagHtml = (topTags || [])
    .map(
      (t, i) => `
      <li class="toprow">
        <span class="toprank">${i + 1}</span>
        <a class="topname topname-link" href="#/log/${encodeURIComponent(t.tag)}">${esc(t.tag)}</a>
        <span class="topmeter"><span class="topmeter-fill" style="--v:${t.count / maxTag}"></span></span>
        <span class="topmeta">${t.count} rated, avg ${fmtAvg(t.average).toFixed(1)}</span>
      </li>`
    )
    .join('');

  // Trailing 12-month activity as a small column chart.
  const maxMonth = Math.max(1, ...byMonth.map((m) => m.count));
  const monthHtml = byMonth
    .map((m, i) => {
      const [y, mo] = m.month.split('-');
      const label = MONTH_ABBR[Number(mo) - 1];
      const height = m.count ? Math.max(0.06, m.count / maxMonth) : 0;
      return `
      <div class="month-col ${i === byMonth.length - 1 ? 'now' : ''}" title="${label} ${y}: ${m.count} rating${m.count === 1 ? '' : 's'}">
        <span class="month-count">${m.count || ''}</span>
        <span class="month-bar-wrap"><span class="month-bar" style="--v:${height}"></span></span>
        <span class="month-label">${label}</span>
      </div>`;
    })
    .join('');

  const sinceText = since
    ? new Date(since).toLocaleDateString(undefined, { year: 'numeric', month: 'long' })
    : null;

  viewEl.innerHTML = `
    <h1 class="page-title">Your stats</h1>
    <div class="stat-line">
      <span class="stat"><b>${stats.count}</b> ratings</span>
      <span class="stat"><b>${fmtAvg(stats.average)?.toFixed(1) ?? '–'}</b> average</span>
      <span class="stat"><b>${stats.albums}</b> albums</span>
      <span class="stat"><b>${stats.tracks}</b> tracks</span>
      <span class="stat"><b>${stats.favorites}</b> favorites</span>
    </div>
    ${sinceText ? `<p class="muted stats-since">Logging music since ${sinceText}.</p>` : ''}

    <section class="desk eq-desk">
      <h2 class="disc-head">How you score</h2>
      <div class="eq">${histHtml}</div>
    </section>

    <div class="stats-grid">
      <section class="stats-panel">
        <h2 class="disc-head">Most rated artists</h2>
        <ol class="toplist">${artistHtml}</ol>
      </section>
    ${
      topTags && topTags.length
        ? `<section class="stats-panel">
             <h2 class="disc-head">Top tags</h2>
             <ol class="toplist">${tagHtml}</ol>
           </section>`
        : ''
    }

      <section class="stats-panel">
        <h2 class="disc-head">Ratings per month</h2>
        <div class="months">${monthHtml}</div>
      </section>
    </div>`;
}

// A list of users (followers or following) with an inline follow toggle.
async function renderUserList(username, kind) {
  loading();
  const { user, users } = await viewApi(`/users/${encodeURIComponent(username)}/${kind}`);
  const heading = kind === 'followers' ? 'Followers' : 'Following';
  viewEl.innerHTML = `
    <div class="section-title">
      <a class="artist-link" href="#/u/${esc(user.username)}">${esc(user.username)}</a> · ${heading}
    </div>
    ${
      users.length
        ? `<div class="user-list">${users.map(userRow).join('')}</div>`
        : `<div class="center-note">${
            kind === 'followers' ? 'No followers yet.' : 'Not following anyone yet.'
          }</div>`
    }`;
  wireUserRows();
}

function userRow(u) {
  return `
    <div class="user-row">
      <a class="user-row-id" href="#/u/${esc(u.username)}">
        ${avatarImg(u.avatar_url, u.username, 'avatar-sm')}${esc(u.username)}
      </a>
      ${
        !u.isMe && state.user
          ? `<button class="btn btn-sm ${u.isFollowing ? '' : 'btn-accent'}" data-follow="${esc(u.username)}">${u.isFollowing ? 'Following' : 'Follow'}</button>`
          : ''
      }
    </div>`;
}

function wireUserRows() {
  viewEl.querySelectorAll('[data-follow]').forEach((b) => {
    b.onclick = async () => {
      const uname = b.dataset.follow;
      const following = b.textContent.trim() === 'Following';
      b.disabled = true;
      try {
        const res = await api(`/users/${encodeURIComponent(uname)}/follow`, {
          method: following ? 'DELETE' : 'POST',
        });
        b.textContent = res.isFollowing ? 'Following' : 'Follow';
        b.classList.toggle('btn-accent', !res.isFollowing);
      } catch (err) {
        toast(err.message);
      }
      b.disabled = false;
    };
  });
}

// A "Top 5" strip on a profile. `list` is ordered; shows an Edit button when isMe.
function favSection(title, item_type, list, isMe) {
  const icon = item_type === 'track' ? ICON_NOTE : ICON_DISC;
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
    : `<div class="fav-empty">${isMe ? 'Nothing here yet. Use Edit to pick five.' : 'None chosen yet.'}</div>`;
  return `
    <div class="fav-head">
      <h2 class="section-title">${title}</h2>
      ${isMe ? `<button class="btn btn-sm" data-edit-fav="${item_type}">Edit</button>` : ''}
    </div>
    <div class="fav-row">${tiles}</div>`;
}

// Modal for editing one top-5 list: reorder/remove current picks, add from rated items.
function openFavoritesEditor(item_type, current, candidates) {
  const noun = item_type === 'album' ? 'albums' : 'songs';
  const icon = item_type === 'track' ? ICON_NOTE : ICON_DISC;
  let selected = current.map((f) => ({
    source_id: f.source_id,
    title: f.title,
    artist: f.artist,
    image_url: f.image_url,
    release_date: f.release_date,
  }));

  modalRoot.hidden = false;
  const close = wireModal(() => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  }, `Top 5 ${noun}`);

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
      toast('Favorites saved');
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
        <h3>Your top 5 ${noun}</h3>
        <div class="muted modal-sub">${selected.length} of 5 chosen</div>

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
                <button class="btn btn-sm" data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">${ICON_UP}</button>
                <button class="btn btn-sm" data-down="${i}" ${i === selected.length - 1 ? 'disabled' : ''} aria-label="Move down">${ICON_DOWN}</button>
                <button class="btn btn-sm btn-danger" data-rm="${i}" aria-label="Remove">${ICON_X}</button>
              </div>
            </div>`
                  )
                  .join('')
              : `<div class="muted">Nothing selected yet — add up to 5 below.</div>`
          }
        </div>

        <h4 class="pick-h">Add from your rated ${noun}</h4>
        <div class="fav-pick-list">
          ${
            available.length
              ? available
                  .map(
                    (c, idx) => `
            <div class="fav-pick-row">
              ${cover(c.image_url, 'fav-mini', icon)}
              <div class="fav-edit-meta"><div class="fav-t">${esc(c.title)}</div><div class="fav-a">${esc(c.artist)}</div></div>
              <button class="btn btn-sm btn-accent" data-add="${idx}" ${full ? 'disabled' : ''}>Add</button>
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
  document.getElementById('fav-cancel')?.focus(); // land focus inside the dialog
}

// ---------- Discover ----------

// A catalog card that also shows the community score (used on the Discover page).
function discoverCard(e) {
  const icon = e.item_type === 'track' ? ICON_NOTE : ICON_DISC;
  const score =
    e.average != null
      ? `<div class="row">${levelHtml(e.average)}
           <span class="muted">${e.rating_count} rating${e.rating_count === 1 ? '' : 's'}</span></div>`
      : '';
  return `
    <div class="card" data-open="${e.item_type}:${esc(idFromSource(e.source_id))}">
      ${cover(e.image_url, '', icon)}
      <div class="meta">
        <div class="title">${esc(e.title)}</div>
        <div class="sub">${esc(e.artist)}</div>
        ${score}
      </div>
    </div>`;
}

// A numbered row for the trending chart.
function chartRow(e, i) {
  return `
    <a class="chart-row" href="${itemHref(e)}">
      <span class="num chart-n">${i + 1}</span>
      ${cover(e.image_url, 'shelf-cover', e.item_type === 'track' ? ICON_NOTE : ICON_DISC)}
      <span class="shelf-text">
        <span class="title">${esc(e.title)}</span>
        <span class="sub">${esc(e.artist)}</span>
      </span>
      ${e.average != null ? levelHtml(e.average) : ''}
      <span class="muted chart-count">${e.rating_count} rating${e.rating_count === 1 ? '' : 's'}</span>
    </a>`;
}

async function renderDiscover() {
  loading();
  let data;
  try {
    data = await viewApi('/discover');
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
    return;
  }

  const shelf = (title, sub, items, body) =>
    items && items.length
      ? `<section>
           <h2 class="section-title">${title}</h2>
           <p class="muted disc-sub">${sub}</p>
           ${body(items)}
         </section>`
      : '';
  const grid = (items) => `<div class="grid">${items.map(discoverCard).join('')}</div>`;
  const chart = (items) => `<div class="chart-list">${items.map(chartRow).join('')}</div>`;

  const shelves = [
    state.user
      ? shelf('Recommended for you', 'Loved by listeners whose taste lines up with yours', data.recommended, grid)
      : '',
    shelf('Trending on Sound-Check', 'The most-rated albums and songs right now', data.trending, chart),
    shelf('Top rated', 'Highest-scoring picks from the community', data.topRated, grid),
  ].filter(Boolean);

  viewEl.innerHTML = `
    <h1 class="page-title">Discover</h1>
    ${
      shelves.length
        ? shelves.join('')
        : `<div class="center-note">
             <h2>Nothing to discover yet</h2>
             <p>As people rate albums and songs, recommendations will fill this page.
                Search for an artist above and be the first to weigh in.</p>
           </div>`
    }`;
  wireCards();
}

// ---------- Lists ----------

// The minimal item payload stored in a list.
function listItemBody(item) {
  return {
    source_id: item.source_id,
    item_type: item.item_type,
    title: item.title,
    artist: item.artist,
    image_url: item.image_url,
    release_date: item.release_date,
  };
}

// A list preview tile: a small cover collage + title + item count.
function listCard(l) {
  const covers = (l.covers || []).slice(0, 4);
  const cells =
    covers.map((c) => `<img src="${esc(c)}" alt="" loading="lazy" />`).join('') +
    '<span class="lc-blank"></span>'.repeat(Math.max(0, 4 - covers.length));
  return `
    <a class="list-card" href="#/list/${l.id}">
      <div class="lc-collage ${covers.length ? '' : 'empty'}">${covers.length ? cells : ICON_DISC}</div>
      <div class="lc-body">
        <div class="lc-title">${esc(l.title)}</div>
        <div class="muted lc-meta">${l.count} item${l.count === 1 ? '' : 's'}${l.ranked ? ' · ranked' : ''}</div>
        ${l.description ? `<div class="lc-desc">${esc(l.description)}</div>` : ''}
      </div>
    </a>`;
}

// The "Lists" strip shown on a profile.
function listsSection(username, lists, isMe) {
  return `
    <div class="fav-head">
      <h2 class="section-title">Lists</h2>
      ${
        isMe
          ? '<button class="btn btn-sm" id="new-list">New list</button>'
          : lists.length
            ? `<a class="btn btn-sm" href="#/u/${esc(username)}/lists">See all</a>`
            : ''
      }
    </div>
    ${
      lists.length
        ? `<div class="list-grid">${lists.slice(0, 4).map(listCard).join('')}</div>`
        : `<div class="fav-empty">${
            isMe
              ? 'No lists yet — make one like “Top 10 Albums,” “Best of 2026,” or “Albums I Need to Hear.”'
              : 'No lists yet.'
          }</div>`
    }`;
}

// All of a user's lists on their own page.
async function renderUserLists(username) {
  loading();
  let data;
  try {
    data = await viewApi(`/users/${encodeURIComponent(username)}/lists`);
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
    return;
  }
  const { user, lists } = data;
  const isMe = state.user && state.user.username.toLowerCase() === username.toLowerCase();
  viewEl.innerHTML = `
    <div class="fav-head">
      <h2 class="section-title">
        <a class="artist-link" href="#/u/${esc(user.username)}">${esc(user.username)}</a>’s lists
      </h2>
      ${isMe ? '<button class="btn btn-sm" id="new-list">New list</button>' : ''}
    </div>
    ${
      lists.length
        ? `<div class="list-grid">${lists.map(listCard).join('')}</div>`
        : `<div class="center-note">${
            isMe ? 'You have no lists yet — create your first one.' : 'No lists yet.'
          }</div>`
    }`;
  const nl = document.getElementById('new-list');
  if (nl) nl.onclick = () => openListEditor(null);
}

async function renderList(id) {
  loading();
  try {
    const { list } = await viewApi(`/lists/${encodeURIComponent(id)}`);
    renderListView(list);
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
  }
}

// Render a fully-loaded list object (re-used after reorder/remove without refetch).
function renderListView(list) {
  const items = list.items || [];
  const canOrder = list.isMine && list.ranked;
  const seq = navSeq;
  // Show the list after a change, unless the user has left for another page.
  const redraw = (updated) => {
    if (seq === navSeq) renderListView(updated);
    else if (location.hash === `#/list/${list.id}`) route();
  };

  const rows = items
    .map(
      (it, i) => `
      <div class="list-item" data-open="${it.item_type}:${esc(idFromSource(it.source_id))}">
        ${list.ranked ? `<div class="list-rank">${i + 1}</div>` : ''}
        ${cover(it.image_url, 'list-item-cover', it.item_type === 'track' ? ICON_NOTE : ICON_DISC)}
        <div class="list-item-meta">
          <div class="title">${esc(it.title)}</div>
          <div class="sub">${esc(it.artist)}</div>
        </div>
        <span class="badge">${it.item_type}</span>
        ${
          canOrder
            ? `<div class="list-move">
                 <button class="btn btn-sm" data-up="${i}" ${i === 0 ? 'disabled' : ''} aria-label="Move up">${ICON_UP}</button>
                 <button class="btn btn-sm" data-down="${i}" ${i === items.length - 1 ? 'disabled' : ''} aria-label="Move down">${ICON_DOWN}</button>
               </div>`
            : ''
        }
        ${list.isMine ? `<button class="btn btn-sm btn-danger" data-rm="${it.id}" title="Remove from list" aria-label="Remove">${ICON_X}</button>` : ''}
      </div>`
    )
    .join('');

  viewEl.innerHTML = `
    <div class="list-head">
      <h1>${esc(list.title)}</h1>
      <div class="list-byline">
        by <a class="artist-link" href="#/u/${esc(list.username)}">${esc(list.username)}</a>
        · ${items.length} item${items.length === 1 ? '' : 's'}${list.ranked ? ' · ranked' : ''}
      </div>
      ${list.description ? `<p class="list-desc">${esc(list.description)}</p>` : ''}
      ${
        list.isMine
          ? `<div class="btn-row">
               <button class="btn btn-sm" id="list-edit">Edit details</button>
               <button class="btn btn-sm btn-danger" id="list-delete">Delete list</button>
             </div>`
          : ''
      }
    </div>
    ${
      items.length
        ? `<div class="list-items">${rows}</div>`
        : `<div class="center-note">${
            list.isMine
              ? 'This list is empty — open any album or song and use “Add to list.”'
              : 'This list is empty.'
          }</div>`
    }`;

  wireCards();

  // Remove an item (doesn't bubble to the card's open handler).
  viewEl.querySelectorAll('[data-rm]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      // Snapshot the current order so "Undo" can restore it exactly.
      const before = items.map(listItemBody);
      try {
        const { list: updated } = await api(`/lists/${list.id}/items/${b.dataset.rm}`, { method: 'DELETE' });
        redraw(updated);
        toastAction('Removed from list', 'Undo', async () => {
          try {
            const { list: restored } = await api(`/lists/${list.id}`, {
              method: 'PUT',
              body: { title: list.title, description: list.description, ranked: list.ranked, items: before },
            });
            toast('Restored');
            redraw(restored);
          } catch (err) {
            toast(err.message);
          }
        });
      } catch (err) {
        toast(err.message);
      }
    };
  });

  // Reorder a ranked list.
  const reorder = async (from, dir) => {
    const arr = items.map(listItemBody);
    const to = from + dir;
    if (to < 0 || to >= arr.length) return;
    [arr[from], arr[to]] = [arr[to], arr[from]];
    try {
      const { list: updated } = await api(`/lists/${list.id}`, {
        method: 'PUT',
        body: { title: list.title, description: list.description, ranked: list.ranked, items: arr },
      });
      redraw(updated);
    } catch (err) {
      toast(err.message);
    }
  };
  viewEl.querySelectorAll('[data-up]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); reorder(+b.dataset.up, -1); };
  });
  viewEl.querySelectorAll('[data-down]').forEach((b) => {
    b.onclick = (e) => { e.stopPropagation(); reorder(+b.dataset.down, 1); };
  });

  const editBtn = document.getElementById('list-edit');
  if (editBtn) editBtn.onclick = () => openListEditor(list, redraw);
  const delBtn = document.getElementById('list-delete');
  if (delBtn)
    delBtn.onclick = async () => {
      // Snapshot the whole list so "Undo" can re-create it (title, meta, items).
      const restore = {
        title: list.title,
        description: list.description,
        ranked: list.ranked,
        items: (list.items || []).map(listItemBody),
      };
      try {
        await api(`/lists/${list.id}`, { method: 'DELETE' });
        location.hash = `#/u/${list.username}/lists`;
        toastAction('List deleted', 'Undo', async () => {
          try {
            const { list: recreated } = await api('/lists', { method: 'POST', body: restore });
            toast('List restored');
            location.hash = `#/list/${recreated.id}`;
          } catch (err) {
            toast(err.message);
          }
        });
      } catch (err) {
        toast(err.message);
      }
    };
}

// Create a new list, or edit an existing list's title/description/ranked flag.
function openListEditor(list, onSaved) {
  if (!ensureVerifiedToPost()) return;
  const editing = !!list;
  modalRoot.hidden = false;
  const close = wireModal(() => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  }, editing ? 'Edit list' : 'New list');

  modalRoot.innerHTML = `
    <div class="modal">
      <h3>${editing ? 'Edit list' : 'New list'}</h3>
      <div class="form-error" id="list-err"></div>
      <div class="field">
        <label>Title</label>
        <input id="le-title" maxlength="120" placeholder="e.g. Top 10 Albums of 2026" value="${editing ? esc(list.title) : ''}" />
      </div>
      <div class="field">
        <label>Description (optional)</label>
        <textarea id="le-desc" rows="3" placeholder="What ties this list together?">${editing ? esc(list.description) : ''}</textarea>
      </div>
      <label class="check-row">
        <input type="checkbox" id="le-ranked" ${!editing || list.ranked ? 'checked' : ''} /> Numbered / ranked list
      </label>
      <div class="actions">
        <div class="spacer"></div>
        <button class="btn btn-sm" id="le-cancel">Cancel</button>
        <button class="btn btn-accent btn-sm" id="le-save">${editing ? 'Save' : 'Create'}</button>
      </div>
    </div>`;

  const errEl = document.getElementById('list-err');
  document.getElementById('le-cancel').onclick = close;
  document.getElementById('le-title').focus();
  document.getElementById('le-save').onclick = async () => {
    const title = document.getElementById('le-title').value.trim();
    if (!title) return (errEl.textContent = 'Give your list a title.');
    const body = {
      title,
      description: document.getElementById('le-desc').value,
      ranked: document.getElementById('le-ranked').checked,
    };
    try {
      if (editing) {
        // No items in the body: the server then leaves the list's items alone.
        const { list: updated } = await api(`/lists/${list.id}`, { method: 'PUT', body });
        close();
        toast('List saved');
        onSaved(updated);
      } else {
        const { list: created } = await api('/lists', { method: 'POST', body });
        close();
        toast('List created');
        location.hash = `#/list/${created.id}`;
      }
    } catch (err) {
      errEl.textContent = err.message;
    }
  };
}

// Pick a list to add an item to (or create a new one seeded with it).
async function openAddToListModal(item) {
  if (!state.user) {
    location.hash = '#/login';
    return toast('Sign in to save to a list.');
  }
  if (!ensureVerifiedToPost()) return;
  modalRoot.hidden = false;
  const close = wireModal(() => {
    modalRoot.hidden = true;
    modalRoot.innerHTML = '';
  }, 'Add to list');

  let lists = [];
  try {
    ({ lists } = await viewApi(`/users/${encodeURIComponent(state.user.username)}/lists`));
  } catch (err) {
    toast(err.message);
  }
  if (modalRoot._close !== close) return; // closed while loading

  modalRoot.innerHTML = `
    <div class="modal">
      <h3>Add to list</h3>
      <div class="muted modal-sub">${esc(item.title)} · ${esc(item.artist)}</div>
      <div class="addlist-list">
        ${
          lists.length
            ? lists
                .map(
                  (l) => `
          <button class="addlist-row" data-list="${l.id}">
            <span class="addlist-t">${esc(l.title)}</span>
            <span class="muted">${l.count} item${l.count === 1 ? '' : 's'}</span>
          </button>`
                )
                .join('')
            : '<div class="muted">You have no lists yet — create one below.</div>'
        }
      </div>
      <div class="field">
        <label>Or start a new list</label>
        <input id="al-new" maxlength="120" placeholder="New list name…" />
      </div>
      <div class="actions">
        <div class="spacer"></div>
        <button class="btn btn-sm" id="al-cancel">Cancel</button>
        <button class="btn btn-accent btn-sm" id="al-create">Create &amp; add</button>
      </div>
    </div>`;

  modalRoot.querySelectorAll('[data-list]').forEach((b) => {
    b.onclick = async () => {
      try {
        await api(`/lists/${b.dataset.list}/items`, { method: 'POST', body: listItemBody(item) });
        close();
        toast('Added to list');
      } catch (err) {
        toast(err.message);
      }
    };
  });
  document.getElementById('al-cancel').onclick = close;
  document.getElementById('al-create').onclick = async () => {
    const title = document.getElementById('al-new').value.trim();
    if (!title) return toast('Name your new list first.');
    try {
      const { list } = await api('/lists', { method: 'POST', body: { title, items: [listItemBody(item)] } });
      close();
      toast('List created');
      location.hash = `#/list/${list.id}`;
    } catch (err) {
      toast(err.message);
    }
  };
}

// ---------- Google sign-in ----------
// undefined = not yet fetched, null = unavailable, string = the OAuth client id.
let _googleClientId;
async function getGoogleClientId() {
  if (_googleClientId !== undefined) return _googleClientId;
  try {
    const { googleClientId } = await api('/auth/config');
    _googleClientId = googleClientId || null;
  } catch {
    _googleClientId = null;
  }
  return _googleClientId;
}

// Load Google's Identity Services script once, on demand.
let _gisPromise;
function loadGis() {
  if (_gisPromise) return _gisPromise;
  _gisPromise = new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) return resolve();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not load Google sign-in.'));
    document.head.appendChild(s);
  });
  return _gisPromise;
}

async function handleGoogleCredential(response) {
  const errEl = document.getElementById('auth-err');
  try {
    const res = await api('/auth/google', { method: 'POST', body: { credential: response.credential } });
    setSession(res.user);
    toast(`Signed in as ${res.user.username}`);
    location.hash = '#/me';
  } catch (err) {
    if (errEl) errEl.textContent = err.message;
  }
}

// Render the "Continue with Google" button into #gbtn, if the server has it configured.
async function mountGoogleButton() {
  const clientId = await getGoogleClientId();
  const holder = document.getElementById('google-slot');
  if (!clientId || !holder) return;
  try {
    await loadGis();
  } catch {
    return; // script blocked / offline — silently omit the button
  }
  const target = document.getElementById('gbtn');
  if (!target) return; // view was re-rendered while awaiting
  google.accounts.id.initialize({ client_id: clientId, callback: handleGoogleCredential });
  google.accounts.id.renderButton(target, {
    theme: currentTheme() === 'dark' ? 'filled_black' : 'outline',
    size: 'large',
    text: 'continue_with',
    shape: 'rectangular',
    width: 320,
  });
  holder.hidden = false;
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
          <div class="field">
            <label>Password</label>
            <div class="pw-wrap">
              <input id="f-password" type="password" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}" />
              <button type="button" class="pw-toggle" id="pw-toggle" aria-pressed="false" aria-label="Show password">Show</button>
            </div>
            ${mode === 'register'
              ? `<p class="pw-hint">At least 8 characters, with one capital letter and one special character.</p>`
              : ''}
          </div>
          <button class="btn btn-accent btn-wide" type="submit">${mode === 'login' ? 'Sign in' : 'Create account'}</button>
        </form>
        ${mode === 'login'
          ? `<button type="button" class="linklike" id="forgot-link">Forgot password?</button>`
          : ''}
        <div class="google-slot" id="google-slot" hidden>
          <div class="or-divider"><span>or</span></div>
          <div id="gbtn"></div>
        </div>
      </div>`;

    viewEl.querySelectorAll('.tabs button').forEach((b) => {
      b.onclick = () => { mode = b.dataset.m; draw(); };
    });

    // Show/hide the password.
    const pwInput = document.getElementById('f-password');
    const pwToggle = document.getElementById('pw-toggle');
    pwToggle.onclick = () => {
      const show = pwInput.type === 'password';
      pwInput.type = show ? 'text' : 'password';
      pwToggle.textContent = show ? 'Hide' : 'Show';
      pwToggle.setAttribute('aria-pressed', String(show));
      pwToggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
      pwInput.focus();
    };

    const forgotLink = document.getElementById('forgot-link');
    if (forgotLink) {
      forgotLink.onclick = () => openForgotModal(document.getElementById('f-login')?.value || '');
    }

    mountGoogleButton();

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
        setSession(res.user);
        toast(`Signed in as ${res.user.username}`);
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
      else if (type === 'track') location.hash = `#/track/${id}`;
    };
  });
}

// ---------- Router ----------
async function route() {
  await showPage();
  wireLevels();
}

async function showPage() {
  navSeq += 1;
  const hash = location.hash || '#/feed';
  const [, path, arg, sub] = hash.split('/');
  preview.stop(); // don't let a preview keep playing after the view changes
  highlightNav();
  // Await each view: without it, a failed load skips the catch below.
  try {
    if (path === 'feed' || !path) return await renderFeed(arg);
    if (path === 'search') return await renderSearch(decodeURIComponent(arg || ''));
    if (path === 'discover') return await renderDiscover();
    if (path === 'artist') return await renderArtist(arg, sub);
    if (path === 'album') return await renderAlbum(arg);
    if (path === 'track') return await renderTrack(arg);
    if (path === 'list') return await renderList(arg);
    if (path === 'lists') {
      if (!state.user) return (location.hash = '#/login');
      return await renderUserLists(state.user.username);
    }
    if (path === 'me') return await renderProfile(null);
    if (path === 'settings') return await renderSettings();
    if (path === 'log') return await renderLog(arg ? decodeURIComponent(arg) : '');
    if (path === 'stats') return await renderStats();
    if (path === 'notifications') return await renderNotifications();
    if (path === 'u') {
      const uname = decodeURIComponent(arg || '');
      if (sub === 'followers' || sub === 'following') return await renderUserList(uname, sub);
      if (sub === 'lists') return await renderUserLists(uname);
      return await renderProfile(uname);
    }
    if (path === 'login') return await renderLogin();
    await renderFeed();
  } catch (err) {
    viewEl.innerHTML = `<div class="center-note">${esc(err.message)}</div>`;
  }
}

// ---------- Search autocomplete ----------
// Live artist and album suggestions under the search bar (debounced; click or ↑/↓+Enter).
function initSearchAutocomplete() {
  const input = document.getElementById('search-input');
  const box = document.getElementById('search-suggest');
  if (!input || !box) return;

  let items = [];   // current suggestions: { href, image, icon, name, sub }
  let active = -1;  // highlighted row (−1 = none)
  let seq = 0;      // request counter, so stale responses are ignored
  let timer = null;

  const close = () => {
    clearTimeout(timer);
    seq += 1; // a lookup still on its way must not reopen the box
    box.hidden = true;
    box.innerHTML = '';
    items = [];
    active = -1;
    input.setAttribute('aria-expanded', 'false');
  };

  const go = (item) => {
    close();
    input.blur();
    location.hash = item.href;
  };

  function render() {
    if (!items.length) return close();
    box.innerHTML = items
      .map(
        (a, i) => `
        <div class="suggest-item ${i === active ? 'active' : ''}" data-i="${i}" role="option" aria-selected="${i === active}">
          ${cover(a.image, 'suggest-img', a.icon)}
          <div class="suggest-meta">
            <div class="suggest-name">${esc(a.name)}</div>
            <div class="suggest-sub">${esc(a.sub)}</div>
          </div>
        </div>`
      )
      .join('');
    box.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    box.querySelectorAll('.suggest-item').forEach((el) => {
      // mousedown fires before the input's blur, so the click isn't lost.
      el.addEventListener('mousedown', (e) => {
        e.preventDefault();
        go(items[+el.dataset.i]);
      });
    });
  }

  function setActive(next) {
    if (!items.length) return;
    active = (next + items.length) % items.length;
    box.querySelectorAll('.suggest-item').forEach((el, i) => {
      const on = i === active;
      el.classList.toggle('active', on);
      el.setAttribute('aria-selected', on);
    });
  }

  async function fetchSuggest(q) {
    const mine = ++seq;
    try {
      const data = await api(`/search?q=${encodeURIComponent(q)}`);
      if (mine !== seq || input.value.trim() !== q) return; // superseded
      items = [
        ...(data.artists || []).slice(0, 3).map((a) => ({
          href: `#/artist/${a.id}`, image: a.image_url, icon: ICON_MIC, name: a.name, sub: 'Artist',
        })),
        ...(data.albums || []).slice(0, 5).map((a) => ({
          href: itemHref(a), image: a.image_url, icon: ICON_DISC, name: a.title, sub: `${releaseLabel(a)} by ${a.artist}`,
        })),
      ];
      active = -1;
      render();
    } catch {
      /* ignore transient errors in the dropdown */
    }
  }

  input.addEventListener('input', () => {
    const q = input.value.trim();
    clearTimeout(timer);
    if (q.length < 2) return close();
    timer = setTimeout(() => fetchSuggest(q), 200);
  });

  input.addEventListener('keydown', (e) => {
    if (box.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(active + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(active - 1); }
    else if (e.key === 'Enter' && active >= 0 && items[active]) { e.preventDefault(); go(items[active]); }
    else if (e.key === 'Escape') { close(); }
  });

  input.addEventListener('focus', () => {
    if (items.length) { box.hidden = false; input.setAttribute('aria-expanded', 'true'); }
  });

  // Close when clicking outside the search area.
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-form')) close();
  });

  return close;
}

// ---------- Boot ----------
const closeSuggest = initSearchAutocomplete();

document.getElementById('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (closeSuggest) closeSuggest();
  const q = document.getElementById('search-input').value.trim();
  if (q) location.hash = `#/search/${encodeURIComponent(q)}`;
});

window.addEventListener('hashchange', () => {
  modalRoot._close?.(); // a dialog belongs to the page it was opened on
  route();
});
renderNav();
updateVerifyBanner();
route();

// Validate the session cookie in the background; drop cached user if it's gone.
if (state.user) {
  api('/auth/me')
    .then((res) => setSession(res.user))
    // Only a rejected session means signed out; a network or server error doesn't.
    .catch((err) => { if (err.status === 401 || err.status === 404) logout(); });
}

// Keep the notifications badge current: once now, then poll periodically.
refreshNotifBadge();
setInterval(refreshNotifBadge, 60_000);

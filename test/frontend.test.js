// Runs the real public/app.js against a minimal fake page (no browser or DOM
// library), to check how it reacts when requests fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function fakeElement() {
  return {
    innerHTML: '',
    textContent: '',
    value: '',
    hidden: true,
    dataset: {},
    style: { setProperty() {} },
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    remove() {},
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

// Boot the app signed in. `respond(method, path)` returns [status, body], or a
// promise of it; anything it doesn't answer gets a 200 with an empty object.
async function bootApp(respond, { removed = [] } = {}) {
  const elements = {};
  const requests = [];
  const bodies = {}; // last body sent, by "METHOD /path"
  const listeners = {};
  const audio = { ...fakeElement(), paused: true, plays: [], pause() { this.paused = true; } };
  // Each play() stays pending until the test settles it.
  audio.play = () => {
    audio.paused = false;
    return new Promise((resolve, reject) => audio.plays.push({ resolve, reject }));
  };
  const user = { id: 1, username: 'me', email_verified: true };
  const page = {
    location: { hash: '#/login' },
    localStorage: {
      getItem: (k) => (k === 'sc_user' ? JSON.stringify(user) : null),
      setItem() {},
      removeItem: (k) => removed.push(k),
    },
    document: {
      cookie: '',
      documentElement: fakeElement(),
      activeElement: null,
      getElementById: (id) => (elements[id] ??= fakeElement()),
      querySelectorAll: () => [],
      addEventListener: (type, fn) => (listeners[`document ${type}`] ??= []).push(fn),
      createElement: () => ({ ...fakeElement(), querySelector: () => fakeElement() }),
      body: { appendChild: (node) => (page.player = node) },
      removeEventListener() {},
      contains: () => false,
    },
    fetch: async (url, { method, body: sent }) => {
      const path = url.replace('/api', '');
      requests.push(`${method} ${path}`);
      if (sent) bodies[`${method} ${path}`] = JSON.parse(sent);
      const fallback = path === '/auth/me' ? [200, { user }] : [200, {}];
      const [status, body] = (await respond(method, path)) || fallback;
      return { ok: status < 400, status, json: async () => body };
    },
    addEventListener: (type, fn) => (listeners[type] = fn),
    Audio: function Audio() { return audio; },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    confirm: () => true,
    console,
    URLSearchParams,
  };
  page.window = page;
  vm.runInNewContext(source, page);
  await settle(); // let boot requests finish
  requests.length = 0;
  // Change the address the way a link does.
  const navigate = async (hash) => {
    page.location.hash = hash;
    listeners.hashchange();
    await settle();
  };
  return { page, requests, bodies, listeners, audio, navigate, el: page.document.getElementById };
}

const ALBUM = { source_id: 'album:1', item_type: 'album', title: 'Test Album', artist: 'Testers' };
const RATING = { id: 7, rating: 4, review: 'My long review', is_favorite: 0, tags: [] };

test('a page that fails to load shows the error instead of loading forever', async () => {
  const { page, el } = await bootApp((m, path) => path.startsWith('/users/') && [404, { error: 'User not found.' }]);
  page.location.hash = '#/u/ghost';
  await page.route();
  assert.match(el('view').innerHTML, /User not found\./);
});

for (const [outcome, response] of [
  ['failure', [502, { error: 'Deezer is down' }]],
  ['success', [200, { artist: { name: 'Slow Artist' }, albums: [] }]],
]) {
  test(`a late ${outcome} does not replace the page the user moved on to`, async () => {
    let answer;
    const pending = new Promise((resolve) => (answer = () => resolve(response)));
    const { navigate, el } = await bootApp((m, path) => (path.startsWith('/artists/') ? pending : undefined));
    await navigate('#/artist/1');
    await navigate('#/discover');
    const discover = el('view').innerHTML;
    assert.match(discover, /Discover/);
    answer();
    await settle();
    assert.equal(el('view').innerHTML, discover);
  });
}

test('the rating form stays closed when the existing rating cannot be loaded', async () => {
  const { page, el } = await bootApp((m, path) => path.startsWith('/entries/by-source/') && [500, { error: 'boom' }]);
  await page.openRateModal(ALBUM);
  assert.equal(el('modal-root').hidden, true);
  assert.equal(el('modal-root').innerHTML, '');
  assert.match(el('toast').textContent, /Couldn't load your rating/);
});

test('the rating form opens with the existing review', async () => {
  const { page, el } = await bootApp((m, path) => path.startsWith('/entries/by-source/') && [200, { entry: RATING }]);
  await page.openRateModal(ALBUM);
  assert.equal(el('modal-root').hidden, false);
  assert.match(el('modal-root').innerHTML, /My long review/);
});

test('removing a rating warns about likes and comments, and only deletes when confirmed', async () => {
  const { page, requests, el } = await bootApp(
    (m, path) => path.startsWith('/entries/by-source/') && [200, { entry: RATING }]
  );
  await page.openRateModal(ALBUM);
  let warning = '';
  page.confirm = (msg) => { warning = msg; return false; };
  await el('rv-delete').onclick();
  assert.match(warning, /likes and comments/);
  assert.ok(!requests.includes('DELETE /entries/7'));

  page.confirm = () => true;
  await el('rv-delete').onclick();
  assert.ok(requests.includes('DELETE /entries/7'));
});

test('the log shows the latest filter even when an older request answers last', async () => {
  let answerFirst;
  const first = new Promise((resolve) => (answerFirst = () => resolve([200, { entries: [], tags: [] }])));
  const { navigate, el } = await bootApp((m, path) => {
    if (path === '/entries') return first;
    if (path === '/entries?type=album') return [200, { entries: [{ ...ALBUM, ...RATING }], tags: [] }];
  });
  await navigate('#/log');
  el('log-type').value = 'album';
  el('log-type').onchange();
  await settle();
  answerFirst();
  await settle();
  assert.match(el('log-results').innerHTML, /1 rating/);
});

for (const [name, response, staysSignedIn] of [
  ['a server error', [500, {}], true],
  ['an expired session', [401, { error: 'Invalid or expired session' }], false],
]) {
  test(`${name} at startup ${staysSignedIn ? 'keeps' : 'ends'} the sign-in`, async () => {
    const removed = [];
    const { page, el } = await bootApp((m, path) => path === '/auth/me' && response, { removed });
    assert.equal(removed.includes('sc_user'), !staysSignedIn);
    page.renderNav();
    assert.equal(/Log out/.test(el('nav').innerHTML), staysSignedIn);
  });
}

test('logging out while on the feed redraws it for a signed-out visitor', async () => {
  const { page, navigate, el } = await bootApp((m, path) => path.startsWith('/feed') && [200, { entries: [], scope: 'following' }]);
  await navigate('#/feed');
  assert.match(el('view').innerHTML, /Your feed is quiet/);
  await page.logout();
  await settle();
  assert.match(el('view').innerHTML, /Create your free account/);
});

test('changing page closes an open dialog', async () => {
  const { page, navigate, el } = await bootApp((m, path) => path.endsWith('/comments') && [200, { comments: [] }]);
  await page.openCommentsModal({ id: 7, title: 'T', artist: 'A' }, null);
  await settle();
  assert.equal(el('modal-root').hidden, false);
  await navigate('#/u/someone');
  assert.equal(el('modal-root').hidden, true);
  assert.equal(el('modal-root').innerHTML, '');
});

test('comments that load after their dialog closed do not replace a newer dialog', async () => {
  let answer;
  const pending = new Promise((resolve) => (answer = () => resolve([200, { comments: [] }])));
  const { page, el } = await bootApp((m, path) => {
    if (path.endsWith('/comments')) return pending;
    if (path.startsWith('/entries/by-source/')) return [200, { entry: RATING }];
  });
  page.openCommentsModal({ id: 7, title: 'T', artist: 'A' }, null);
  el('modal-root').onclick({ target: el('modal-root') }); // click the backdrop
  assert.equal(el('modal-root').hidden, true);
  await page.openRateModal(ALBUM);
  answer();
  await settle();
  assert.match(el('modal-root').innerHTML, /My long review/);
});

// Click something with a data-preview URL.
function clickPreview(listeners, url) {
  const button = { ...fakeElement(), dataset: { preview: url } };
  const event = { target: { closest: () => button }, preventDefault() {}, stopPropagation() {} };
  listeners['document click'][0](event);
}

test('switching previews while the first is loading keeps the second playing', async () => {
  const { page, listeners, audio } = await bootApp(() => null);
  clickPreview(listeners, 'a.mp3');
  clickPreview(listeners, 'b.mp3');
  audio.plays[0].reject(Object.assign(new Error('interrupted'), { name: 'AbortError' }));
  await settle();
  assert.equal(audio.src, 'b.mp3');
  assert.equal(audio.paused, false);
  assert.equal(page.player.hidden, false);
});

test('a preview that cannot play closes the player', async () => {
  const { page, listeners, audio } = await bootApp(() => null);
  clickPreview(listeners, 'a.mp3');
  audio.plays[0].reject(Object.assign(new Error('bad file'), { name: 'NotSupportedError' }));
  await settle();
  assert.equal(page.player.hidden, true);
});

test('editing list details does not send the items', async () => {
  const list = { id: 3, title: 'Old', description: '', ranked: true, isMine: true, username: 'me', items: [{ ...ALBUM, id: 1 }] };
  const { navigate, bodies, el } = await bootApp((m, path) => path === '/lists/3' && [200, { list }]);
  await navigate('#/list/3');
  el('list-edit').onclick();
  el('le-title').value = 'New';
  await el('le-save').onclick();
  assert.equal(bodies['PUT /lists/3'].title, 'New');
  assert.equal('items' in bodies['PUT /lists/3'], false);
});

test('rating with a fader keeps the review, tags, date and favorite mark', async () => {
  const stored = { ...RATING, is_favorite: 1, listened_on: '2026-01-02', tags: ['rock'] };
  const { page, bodies } = await bootApp((m, path) => {
    if (path.startsWith('/entries/by-source/')) return [200, { entry: stored }];
    if (m === 'POST' && path === '/entries') return [201, { entry: { ...stored, rating: 2.5 } }];
  });
  const { entry, old } = await page.saveLevel('album:1', 2.5);
  assert.deepEqual({ ...bodies['POST /entries'], tags: [...bodies['POST /entries'].tags] }, {
    source_id: 'album:1',
    rating: 2.5,
    review: 'My long review',
    is_favorite: true,
    listened_on: '2026-01-02',
    tags: ['rock'],
  });
  assert.equal(entry.rating, 2.5);
  assert.equal(old.rating, 4); // what Undo goes back to
});

test('a fader does not save over a rating it could not load', async () => {
  const { page, requests } = await bootApp((m, path) => path.startsWith('/entries/by-source/') && [500, { error: 'boom' }]);
  await assert.rejects(page.saveLevel('album:1', 2.5), /boom/);
  assert.ok(!requests.includes('POST /entries'));
});

// A 220px fader with its bottom at y = 220, so each point is 40px.
function fader(page, options) {
  const on = {};
  const el = {
    ...fakeElement(),
    addEventListener: (type, fn) => (on[type] = fn),
    getBoundingClientRect: () => ({ top: 0, bottom: 220, height: 220 }),
    setPointerCapture() {},
  };
  const moves = [];
  page.wireFader(el, { onInput: (v) => moves.push(v), ...options });
  const at = (clientY, pointerType = 'mouse') => ({
    clientY, pointerType, button: 0, pointerId: 1, preventDefault() {}, target: { closest: () => null },
  });
  return { on, at, moves };
}

test('dragging a fader moves in half steps, stops at the ends and saves once', async () => {
  const { page } = await bootApp(() => null);
  const saved = [];
  const { on, at, moves } = fader(page, { value: 3, onCommit: (v, before) => saved.push([v, before]) });
  on.pointerdown(at(90));
  on.pointermove(at(65));
  on.pointermove(at(-500));
  on.pointermove(at(72));
  on.pointerup(at(72));
  assert.deepEqual(moves, [3, 3.5, 5, 3.5]);
  assert.deepEqual(saved, [[3.5, 3]]);
});

test('touching beside the cap does not move a fader, and a cancelled drag is put back', async () => {
  const { page } = await bootApp(() => null);
  const saved = [];
  const { on, at, moves } = fader(page, { value: 3, onCommit: (v) => saved.push(v) });
  on.pointerdown(at(10, 'touch'));
  on.pointermove(at(10, 'touch'));
  assert.deepEqual(moves, []);
  on.pointerdown(at(10));
  on.pointercancel(at(10));
  assert.deepEqual(moves, [5, 3]);
  assert.deepEqual(saved, []);
});

test('search results list albums even when no artist matches', async () => {
  const album = { ...ALBUM, record_type: 'ep' };
  const { navigate, el } = await bootApp((m, path) => path.startsWith('/search') && [200, { artists: [], albums: [album] }]);
  await navigate('#/search/test');
  assert.match(el('view').innerHTML, /href="#\/album\/1">Test Album<\/a>[\s\S]*Testers[\s\S]*EP/);
});

test('an artist page filters releases by type', async () => {
  const release = (id, title, record_type) => ({ ...ALBUM, source_id: `album:${id}`, title, record_type });
  const albums = [
    release(1, 'Long One', 'album'), release(2, 'Hits', 'compile'),
    release(3, 'Short One', 'ep'), release(4, 'Lone Song', 'single'),
  ];
  const { navigate, el } = await bootApp((m, path) => {
    if (path.startsWith('/artists/')) return [200, { artist: { name: 'X' }, albums }];
    if (path === '/items/averages') return [200, { averages: {} }];
  });
  const shown = async (hash) => {
    await navigate(hash);
    return albums.map((a) => a.title).filter((t) => el('releases').innerHTML.includes(t));
  };
  assert.deepEqual(await shown('#/artist/9'), ['Long One', 'Hits', 'Short One', 'Lone Song']);
  assert.deepEqual(await shown('#/artist/9/album'), ['Long One', 'Hits']);
  assert.deepEqual(await shown('#/artist/9/ep'), ['Short One']);
  assert.deepEqual(await shown('#/artist/9/single'), ['Lone Song']);
});

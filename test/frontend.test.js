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
    style: {},
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
    addEventListener() {},
    setAttribute() {},
    removeAttribute() {},
    getAttribute: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
  };
}

// Boot the app signed in. `respond(method, path)` returns [status, body], or a
// promise of it; anything it doesn't answer gets a 200 with an empty object.
async function bootApp(respond) {
  const elements = {};
  const requests = [];
  const user = { id: 1, username: 'me', email_verified: true };
  const page = {
    location: { hash: '#/login' },
    localStorage: {
      getItem: (k) => (k === 'sc_user' ? JSON.stringify(user) : null),
      setItem() {},
      removeItem() {},
    },
    document: {
      cookie: '',
      documentElement: fakeElement(),
      activeElement: null,
      getElementById: (id) => (elements[id] ??= fakeElement()),
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      contains: () => false,
    },
    fetch: async (url, { method }) => {
      const path = url.replace('/api', '');
      requests.push(`${method} ${path}`);
      const fallback = path === '/auth/me' ? [200, { user }] : [200, {}];
      const [status, body] = (await respond(method, path)) || fallback;
      return { ok: status < 400, status, json: async () => body };
    },
    addEventListener() {},
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    confirm: () => true,
    console,
    URLSearchParams,
  };
  page.window = page;
  vm.runInNewContext(source, page);
  await new Promise((resolve) => setImmediate(resolve)); // let boot requests settle
  requests.length = 0;
  return { page, requests, el: page.document.getElementById };
}

const ALBUM = { source_id: 'album:1', item_type: 'album', title: 'Test Album', artist: 'Testers' };
const RATING = { id: 7, rating: 4, review: 'My long review', is_favorite: 0, tags: [] };

test('a page that fails to load shows the error instead of loading forever', async () => {
  const { page, el } = await bootApp((m, path) => path.startsWith('/users/') && [404, { error: 'User not found.' }]);
  page.location.hash = '#/u/ghost';
  await page.route();
  assert.match(el('view').innerHTML, /User not found\./);
});

test('a late failure does not replace the page the user moved on to', async () => {
  let fail;
  const pending = new Promise((resolve) => (fail = () => resolve([502, { error: 'Deezer is down' }])));
  const { page, el } = await bootApp((m, path) => (path.startsWith('/albums/') ? pending : undefined));
  page.location.hash = '#/album/1';
  const slow = page.route();
  page.location.hash = '#/discover';
  await page.route();
  const discover = el('view').innerHTML;
  fail();
  await slow;
  assert.equal(el('view').innerHTML, discover);
});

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

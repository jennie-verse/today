import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { readFileSync, existsSync, readdirSync } from 'node:fs';

// Runs the real sw.js against an in-memory CacheStorage and a scripted network.
const APP = 'today';
const ORIGIN = 'https://x.test';
const SCOPE = `${ORIGIN}/${APP}/`;
const source = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

function worker(network) {
  const stores = new Map(), listeners = {}, puts = [];
  const abs = (key) => new URL(typeof key === 'string' ? key : key.url ?? String(key), SCOPE).href;
  const open = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      put: async (key, response) => { puts.push(abs(key)); map.set(abs(key), response); },
      match: async (key) => map.get(abs(key))?.clone(),
    };
  };
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    registration: { scope: SCOPE }, location: new URL(`${SCOPE}sw.js`),
    skipWaiting: async () => {}, clients: { claim: async () => {} },
  };
  const requests = [];
  const context = vm.createContext({
    self, URL, Response, Promise, console,
    Request: class { constructor(url, init) { this.url = abs(url); this.init = init; } },
    fetch: async (input, init) => {
      const url = abs(input);
      requests.push({ url, cache: (init || input.init)?.cache });
      return network(url);
    },
    caches: {
      open: async (name) => open(name), keys: async () => [...stores.keys()], delete: async (name) => stores.delete(name),
      match: async () => { throw new Error('caches.match() searches every app on this origin'); },
    },
  });
  vm.runInContext(source, context);
  const run = async (type, event = {}) => {
    const waits = [];
    let answer;
    listeners[type]({ ...event, waitUntil: (p) => waits.push(p), respondWith: (p) => { answer = p; } });
    const response = await answer;
    await Promise.all(waits);
    return response;
  };
  return {
    stores, puts, requests, install: () => run('install'), activate: () => run('activate'),
    get: (path, mode = 'no-cors') => run('fetch', { request: { url: new URL(path, SCOPE).href, method: 'GET', mode } }),
  };
}
const body = (url) => {
  const response = new Response(`file ${new URL(url).pathname}`, { status: 200 });
  Object.defineProperty(response, 'type', { value: 'basic' });
  response.clone = () => body(url);
  return response;
};
const text = async (response) => (response ? response.text() : undefined);

test('install fails when a required file is missing, but not when a shared one is', async () => {
  const broken = worker((url) => (url.endsWith('/src/app.js') ? new Response('no', { status: 503 }) : body(url)));
  await assert.rejects(broken.install());
  const noShared = worker((url) => (url.includes('/shared/') ? new Response('no', { status: 404 }) : body(url)));
  await noShared.install();
  assert.equal(noShared.puts.some((url) => url.includes('/shared/')), false, 'an error response is never stored');
  assert.ok(noShared.requests.every((request) => request.cache === 'reload'));
});

test('activate removes only this app\'s old caches', async () => {
  const sw = worker(body);
  await sw.install();
  for (const name of [`${APP}-old`, 'clip-v1-x', 'cove-v1-x', 'petal-reader-v1.0.0-x']) sw.stores.set(name, new Map());
  await sw.activate();
  assert.equal(sw.stores.has(`${APP}-old`), false);
  for (const name of ['clip-v1-x', 'cove-v1-x', 'petal-reader-v1.0.0-x']) assert.ok(sw.stores.has(name));
});

test('a link with a query opens the installed shell and its text is never stored', async () => {
  let offline = false;
  const sw = worker((url) => { if (offline) throw new Error('offline'); return body(url); });
  await sw.install();
  const before = sw.puts.length;
  assert.equal(await text(await sw.get('./?add=secret', 'navigate')), `file /${APP}/index.html`);
  offline = true;
  assert.equal(await text(await sw.get('./', 'navigate')), `file /${APP}/index.html`);
  assert.equal(sw.puts.length, before);
});

test('another page or an error never replaces the shell', async () => {
  let down = false;
  const sw = worker((url) => (down || url.includes('/docs/') ? new Response('Error page', { status: 503 }) : body(url)));
  await sw.install();
  const before = sw.puts.length;
  await sw.get('./docs/none.html', 'navigate');
  down = true;
  await sw.get('./', 'navigate');
  assert.equal(sw.puts.length, before);
  assert.equal(await text(await sw.get('./', 'navigate')), `file /${APP}/index.html`);
});

test('every runtime module is precached and exists', () => {
  const root = new URL('../', import.meta.url);
  for (const name of readdirSync(new URL('src/', root))) assert.ok(source.includes(`./src/${name}`), name);
  for (const [, path] of source.matchAll(/["'](\.\/[^"']+\.\w+)["']/g)) assert.ok(existsSync(new URL(path, root)), path);
  for (const path of ['../shared/v2/sync.js', '../shared/v2/journal.js']) assert.ok(source.includes(path), path);
  assert.doesNotMatch(source, /shared\/v1\/sync/);
});

// What happens when the network gives out a mix of two versions, as it can just after a deploy.
// test/fixtures/v1.6.1 holds that version's own files. With 1.6.0's constants.js next to them Ferry showed an empty
// page, and in some browsers it did so on every reload.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { stamped } from '../../scripts/stamp.mjs';
import { ready, signIn, startBrowsers } from '../helpers/browser.mjs';
import { startEdge } from '../helpers/edge.mjs';
import { startServer } from '../helpers/server.mjs';

const OLD = new URL('../fixtures/v1.6.1/', import.meta.url);
const constants161 = readFileSync(new URL('constants.js', OLD), 'utf8');
/** As in 1.6.0: without what 1.6.1's store.js needs. */
const STALE = constants161.replace(/^export const REMOVE_\w+ = .*\n/gm, '');
const TESTS = 16;
let server, edge, browsers;
let passed = 0;
before(async () => {
  assert.notEqual(STALE, constants161);
  server = await startServer();
  edge = await startEdge(server, OLD);
  browsers = startBrowsers(edge.base);
});
after(async () => {
  await browsers?.stop(passed < TESTS);
  await edge?.stop();
  await server?.stop();
});
/** A browser of its own. Long pauses are short in it, or with `stopsClock` they end only with `endPause`. */
async function visitor(name, { signsIn = false, stopsClock = false } = {}) {
  Object.assign(edge, { isOld: false, stale: {}, held: {}, isDown: false, visits: 0 });
  const it = await browsers.device(name);
  await it.context.addInitScript((stopsClock) => {
    const { setTimeout, clearTimeout } = globalThis;
    const waiting = new Map(); // id -> [ms, what comes then]
    globalThis.setTimeout = (f, ms, ...more) => {
      if (ms >= 1000) localStorage.pauses = `${localStorage.pauses ?? ''} ${ms}`;
      if (!stopsClock || ![1000, 10_000, 30_000].includes(ms))
        return setTimeout(f, { 10000: 1000, 20000: 500, 30000: 1500 }[ms] ?? ms, ...more);
      const id = setTimeout(() => {}, 0);
      waiting.set(id, [ms, f]);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      waiting.delete(id);
      clearTimeout(id);
    };
    globalThis.endPause = (ms) => {
      const [id, [, f]] = [...waiting].find(([, [each]]) => each === ms) ?? [0, []];
      if (!f) return false;
      waiting.delete(id);
      f();
      return true;
    };
  }, stopsClock);
  if (!signsIn) await useCache(it.context);
  return it;
}
/** While Playwright stands in for a page, here GitHub's, the browser uses no cache. These tests are about the cache. */
const useCache = (context) => context.unrouteAll();
const welcome = (page) => page.getByRole('link', { name: 'Sign in with GitHub' }).waitFor();
/** The page waits for so long: let that time be over now. */
const endPause = (page, ms) => page.waitForFunction((ms) => globalThis.endPause(ms), ms);
const problem = (page) => page.locator('#view-loading [role=alert]');
const cacheNames = (page) => page.evaluate(() => caches.keys());
const until = async (page, what, isRight) => {
  for (let i = 0; i < 100; i++) {
    if (isRight(await what())) return;
    await page.waitForTimeout(100);
  }
  assert.fail(`It stays ${JSON.stringify(await what())}`);
};
/** The older version, with its service worker and all of its files in place. */
async function openOld(page) {
  edge.isOld = true;
  await page.goto(edge.base);
  await welcome(page);
  await until(
    page,
    () => cacheNames(page),
    (names) => names.length === 1,
  );
  await page.evaluate(() => navigator.serviceWorker.ready);
}
const isEmpty = (page) => page.evaluate(() => document.querySelector('main:not([hidden])').textContent === '');

test('an update with an old file in it repairs itself, and what is stored stays', async () => {
  const { page, context, close } = await visitor('signed in', { signsIn: true });
  await openOld(page);
  await signIn(page);
  await page.waitForURL(`${edge.base}/`);
  await ready(page);
  await page.setInputFiles('#picker', [{ name: 'offered.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
  await page.locator('#sent li').waitFor();
  // Listed is not stored yet, and the reload below would come first on a slow computer.
  await until(
    page,
    () => page.evaluate(async () => (await (await ferry()).db.all('outbox')).length),
    (count) => count === 1,
  );
  // A text that arrived, and a file of which half is here.
  await page.evaluate(async () => {
    const { db, folder, openFolder } = await ferry();
    for (const [name, state, kind] of [
      ['Text.txt', 'saved', 'text'],
      ['Half.bin', 'paused'],
    ]) {
      const storeAs = crypto.randomUUID();
      const out = await (await (await openFolder(folder)).getFileHandle(storeAs, { create: true })).createWritable();
      await out.write('hello');
      await out.close();
      const item = { id: name, name, size: state === 'saved' ? 5 : 10, type: 'text/plain', at: Date.now(), kind };
      const id = `gone:${name}`;
      await db.put('inbox', { id, peer: 'gone', from: 'Laptop', item, state, have: 5, storeAs, at: Date.now() });
    }
  });
  const kept = () =>
    page.evaluate(async () => {
      const { db, folder, openFolder } = await ferry();
      const files = [];
      for await (const [name, handle] of (await openFolder(folder)).entries())
        files.push([name, await (await handle.getFile()).text()]);
      const [outbox, inbox] = [await db.all('outbox'), await db.all('inbox')];
      return JSON.stringify([
        await db.get('kv', 'deviceId'),
        !!(await db.get('kv', 'keys')),
        files.sort(),
        outbox.map((item) => [item.id, item.name, item.at]),
        inbox.map(({ id, state, have, storeAs, at }) => [id, state, have, storeAs, at]),
      ]);
    });
  await useCache(context);
  await page.reload();
  await ready(page);
  const before = await kept();
  assert.match(before, /offered\.txt/);
  assert.match(before, /Half\.bin.*Text\.txt/s);

  Object.assign(edge, { isOld: false, visits: 0, stale: { '/constants.js': { body: STALE, times: 1 } } });
  await page.reload();
  await ready(page);
  assert.equal(edge.visits, 2, 'one reload was enough');
  await page.locator('#sent .name', { hasText: 'offered.txt' }).waitFor();
  assert.equal(await kept(), before);
  assert.equal(await page.evaluate(() => sessionStorage.length), 0, 'the next update has all its tries');
  await close();
  passed++;
});

test('a page that stays empty on every reload works again with the next version', async () => {
  const { page, close } = await visitor('broken');
  await openOld(page);
  // The old text came under the new file's ETag. From then on the server says "not changed" to every question.
  edge.stale = { '/constants.js': { body: STALE, times: 1, etag: edge.etagOf(constants161) } };
  for (let i = 0; i < 4; i++) {
    await page.reload();
    await page.waitForTimeout(300);
    assert.ok(await isEmpty(page), 'this is what was reported');
  }
  assert.equal(edge.stale['/constants.js'].times < 0, true, 'the old file was given out only once');
  Object.assign(edge, { isOld: false, visits: 0 });
  await page.reload();
  await welcome(page);
  assert.equal(edge.visits, 1);
  await page.reload();
  await welcome(page);
  await close();
  passed++;
});

test('an old file that the browser takes for the new one is replaced', async () => {
  const { page, close } = await visitor('wrong name');
  await openOld(page);
  const { headers } = await fetch(`${server.base}/constants.js`);
  Object.assign(edge, { isOld: false, visits: 0 });
  edge.stale = { '/constants.js': { body: STALE, times: 1, etag: headers.get('etag') } };
  await page.reload();
  await welcome(page);
  assert.equal(edge.visits, 2);
  await page.reload();
  await welcome(page);
  assert.equal(edge.visits, 3, 'and it stays replaced');
  await close();
  passed++;
});

test('when repairing does not help, the page says so and stops trying', async () => {
  const { page, close } = await visitor('behind');
  edge.stale = { '/constants.js': { body: STALE, times: Number.POSITIVE_INFINITY } };
  await page.goto(edge.base);
  await problem(page)
    .filter({ hasText: /couldn’t start\. This can happen just after an update/ })
    .waitFor();
  await page.waitForTimeout(2500);
  assert.equal(edge.visits, 3, 'the visit and two repairs');
  const pauses = (await page.evaluate(() => localStorage.pauses)).split(' ');
  assert.ok(pauses.includes('1000') && pauses.includes('20000') && !pauses.includes('10000'), 'something had failed');
  await page.reload();
  await problem(page).waitFor();
  await page.waitForTimeout(1500);
  assert.equal(edge.visits, 4, 'a reload does not start it all again');
  edge.stale = {};
  await page.getByRole('button', { name: 'Try again' }).click();
  await welcome(page);
  assert.equal(edge.visits, 5);
  await close();
  passed++;
});

test('a slow connection is not taken for a broken page', async () => {
  const { page, close } = await visitor('slow');
  const constants = edge.hold('/constants.js');
  await page.goto(edge.base, { waitUntil: 'commit' });
  await constants.asked;
  await page.waitForTimeout(3000);
  assert.ok(await isEmpty(page));
  constants.release();
  await welcome(page);
  assert.equal(edge.visits, 1);
  await close();
  passed++;
});

test('only files that belong together are kept for offline use, and Ferry opens with them', async () => {
  const { page, close } = await visitor('offline');
  // An old disk.js fits, so the page works and nobody would notice.
  const disk = `${readFileSync(new URL('disk.js', OLD), 'utf8')}\n// old`;
  edge.stale = { '/disk.js': { body: disk, times: Number.POSITIVE_INFINITY } };
  await page.goto(edge.base);
  await welcome(page);
  await page.waitForTimeout(2000);
  assert.deepEqual(await cacheNames(page), [], 'not even some of them');
  edge.stale = {};
  await page.reload();
  await welcome(page);
  await until(
    page,
    () => cacheNames(page),
    (names) => names.length === 1,
  );
  await page.evaluate(() => navigator.serviceWorker.ready);
  await until(
    page,
    () => page.evaluate(() => !!navigator.serviceWorker.controller),
    (isThere) => isThere,
  );
  edge.isDown = true;
  await page.reload();
  await page.locator('#status', { hasText: 'No internet' }).waitFor();
  assert.equal(await problem(page).count(), 0);
  edge.isDown = false;
  await close();
  passed++;
});

test('an error while starting is shown instead of an empty page, and Try again always does something', async () => {
  const { page, context, close } = await visitor('no storage');
  await context.addInitScript(() => {
    if (localStorage.isFine) return;
    if (localStorage.saysWhy)
      addEventListener('DOMContentLoaded', () => {
        document.getElementById('status').textContent = 'Something was said before the error';
      });
    IDBFactory.prototype.open = () => {
      throw new DOMException('Not allowed', 'SecurityError');
    };
  });
  const message = problem(page).filter({ hasText: 'couldn’t start' });
  const again = page.getByRole('button', { name: 'Try again' });
  await page.goto(edge.base);
  await message.waitFor();
  await page.waitForTimeout(1500);
  assert.equal(edge.visits, 1, 'all files fit together, so there is nothing to repair unasked');
  for (const visits of [2, 3, 4]) {
    if (visits === 3) await page.evaluate(() => Object.assign(localStorage, { saysWhy: 1 }));
    await Promise.all([page.waitForEvent('load'), again.click()]);
    await message.waitFor();
    assert.equal(edge.visits, visits);
  }
  await page.evaluate(() => Object.assign(localStorage, { isFine: 1 }));
  await again.click();
  await welcome(page);
  assert.equal(edge.visits, 5);
  await close();
  passed++;
});

test('Try again works each time without a connection, and without a memory for this tab', async () => {
  const { page, context, close } = await visitor('button');
  await context.addInitScript(() => {
    Object.defineProperty(globalThis, 'sessionStorage', {
      get() {
        throw new DOMException('Blocked', 'SecurityError');
      },
    });
  });
  edge.stale = { '/constants.js': { body: STALE, times: 1 } };
  await page.goto(edge.base);
  await problem(page).filter({ hasText: 'couldn’t start' }).waitFor();
  assert.equal(edge.visits, 1, 'without a memory nothing is repaired unasked');
  edge.isDown = true;
  for (let i = 0; i < 3; i++) {
    const old = await problem(page).elementHandle();
    await page.getByRole('button', { name: 'Try again' }).click();
    await page.waitForFunction((old) => !old.isConnected, old);
    await problem(page).filter({ hasText: 'couldn’t load' }).waitFor();
  }
  assert.equal(edge.visits, 1);
  edge.isDown = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await welcome(page);
  assert.equal(edge.visits, 2);
  await close();
  passed++;
});

test('a page that works with an older app.js is left alone, with what is being written in it', async () => {
  const { page, context, close } = await visitor('older app', { signsIn: true, stopsClock: true });
  server.outside.github = { id: 500, login: 'writer' }; // the first device of its account, so there is nothing to pair
  await page.goto(edge.base);
  await signIn(page);
  await page.waitForURL(`${edge.base}/`);
  await ready(page);
  await useCache(context);
  // It doesn't tell repair.js that it has started.
  const app = readFileSync(new URL('app.js', OLD));
  Object.assign(edge, { visits: 0, stale: { '/app.js': { body: app, times: Number.POSITIVE_INFINITY } } });
  await page.reload();
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.locator('#text').fill('A draft');
  await endPause(page, 10_000);
  await page.waitForTimeout(1500);
  assert.equal(edge.visits, 1);
  assert.equal(await page.locator('#text').inputValue(), 'A draft');
  await close();
  passed++;
});

for (const when of ['before its repair begins', 'while it is being repaired'])
  test(`a page of an older app.js that starts ${when} is left alone too`, async () => {
    const { page, close } = await visitor(when, { stopsClock: true });
    edge.stale = { '/app.js': { body: readFileSync(new URL('app.js', OLD)), times: Number.POSITIVE_INFINITY } };
    const start = edge.hold('/api/me');
    const repair = edge.hold('/sw.js');
    await page.goto(edge.base);
    await start.asked;
    if (when === 'while it is being repaired') {
      await endPause(page, 10_000);
      await page.locator('#view-loading', { hasText: 'Getting the newest Ferry' }).waitFor();
      await repair.asked;
      start.release();
      await welcome(page);
      repair.release();
    } else {
      start.release();
      await welcome(page);
      await endPause(page, 10_000);
      repair.release();
    }
    await page.waitForTimeout(1500);
    assert.equal(edge.visits, 1);
    assert.equal(await page.locator('#view-loading').textContent(), '');
    assert.equal(await page.evaluate(() => sessionStorage.length), 0);
    await close();
    passed++;
  });

test('a repair that gets no answer ends, and can be started again', async () => {
  const { page, close } = await visitor('no answer', { stopsClock: true });
  // Wrong until this test says otherwise, and stuck: only the repair asks for sw.js, as no other script runs.
  edge.stale = { '/constants.js': { body: STALE, times: Number.POSITIVE_INFINITY } };
  const stuck = edge.hold('/sw.js');
  await page.goto(edge.base);
  await endPause(page, 1000);
  await stuck.asked;
  assert.equal(await problem(page).count(), 0);
  await endPause(page, 30_000);
  await problem(page).filter({ hasText: 'couldn’t load. Check the internet connection' }).waitFor();
  stuck.release();
  await page.waitForTimeout(1500);
  assert.equal(edge.visits, 1, 'an answer that comes too late reloads nothing');
  await problem(page).waitFor();
  edge.stale = {};
  await page.getByRole('button', { name: 'Try again' }).click();
  await welcome(page);
  assert.equal(edge.visits, 2);
  await close();
  passed++;
});

/** A browser with the current version, for tests of what its service worker keeps. */
async function withKeptFiles(name) {
  const { page, close } = await visitor(name);
  await page.goto(edge.base);
  await welcome(page);
  await page.evaluate(() => navigator.serviceWorker.ready);
  /** Everything about each kept file, headers included. */
  const kept = () =>
    page.evaluate(async () => {
      const [name, ...more] = await caches.keys();
      const cache = await caches.open(name);
      const files = {};
      for (const request of await cache.keys()) {
        const response = await cache.match(request);
        const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer()))];
        files[new URL(request.url).pathname] = [response.status, hash.join(), ...[...response.headers].map(String)];
      }
      return { name, more, files };
    });
  /** Look for a new service worker, and give what becomes of it. */
  const update = () =>
    page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      await registration.update();
      const worker = registration.installing;
      if (!worker) return 'nothing new';
      await new Promise((resolve) => {
        worker.onstatechange = () => /activated|redundant/.test(worker.state) && resolve();
      });
      return worker.state;
    });
  const opensOffline = async () => {
    edge.isDown = true;
    await page.reload();
    await page.locator('#status', { hasText: 'No internet' }).waitFor();
    edge.isDown = false;
    await page.reload();
    await welcome(page);
  };
  const before = await kept();
  assert.deepEqual(before.more, []);
  assert.ok(Object.keys(before.files).length > 20);
  assert.match(before.files['/'].join(), /content-security-policy,default-src 'none'/);
  return { page, close, kept, update, opensOffline, before };
}
const times = Number.POSITIVE_INFINITY;
const file = (path) => readFileSync(new URL(`../../public${path === '/' ? '/index.html' : path}`, import.meta.url));
const current = file('/sw.js').toString();
let workers = 0;
/** The same service worker as a new one. With `fails` that file can't be stored, but the others can. */
const another = (worker, fails) => `
  const { put } = Cache.prototype;
  Cache.prototype.put = async function (path, response) {
    if (path !== '${fails}') return put.call(this, path, response);
    await new Promise((resolve) => setTimeout(resolve, 300));
    throw new DOMException('Full', 'QuotaExceededError');
  };
  ${worker}
  // ${++workers}`;
// Not the ones that the service worker loads itself: with a wrong type for those it wouldn't even begin.
const scripts = ['/repair.js', '/app.js', '/hub.js', '/transfer.js', '/connection.js', '/disk.js', '/folders.js'];
/** The right bytes, but a browser runs no script of this type. */
const asText = () => Object.fromEntries(scripts.map((path) => [path, { body: file(path), type: 'text/plain', times }]));

test('an update that can not be stored changes nothing in the files of the version before it', async () => {
  const { close, kept, update, opensOffline, before } = await withKeptFiles('full');
  // The next version: another style.css, and a service worker that knows it.
  const style = `${file('/style.css')}/* next */`;
  const next = stamped((path) => (path === '/style.css' ? style : file(path)));
  edge.stale = { '/style.css': { body: style, times }, '/sw.js': { body: another(next, '/app.js'), times } };
  assert.equal(await update(), 'redundant');
  assert.deepEqual(await kept(), before, 'everything is as it was');
  await opensOffline();

  edge.stale['/sw.js'].body = next;
  assert.equal(await update(), 'activated');
  const after = await kept();
  assert.deepEqual(after.more, []);
  assert.notEqual(after.name, before.name);
  const changed = Object.keys(after.files).filter((path) => after.files[path][1] !== before.files[path][1]);
  assert.deepEqual(changed, ['/style.css']);
  await close();
  passed++;
});

test('a new service worker for the same files writes nothing where everything is right', async () => {
  const { close, kept, update, opensOffline, before } = await withKeptFiles('same files');
  // As in the review: the same bytes under a wrong type, and one file that can't be stored.
  edge.stale = { ...asText(), '/sw.js': { body: another(current, '/style.css'), times } };
  const state = await update();
  assert.deepEqual(await kept(), before);
  assert.equal(state, 'activated', 'it needs nothing from the network or the disk');
  edge.stale = {};
  await opensOffline();
  assert.deepEqual(await kept(), before);
  await close();
  passed++;
});

test('a new set with a script of the wrong type is refused', async () => {
  const { close, kept, update, opensOffline, before } = await withKeptFiles('wrong type');
  const headers = `${file('/_headers')}# next`;
  const next = stamped((path) => (path === '/_headers' ? headers : file(path)));
  edge.stale = { ...asText(), '/sw.js': { body: another(next), times } };
  assert.equal(await update(), 'redundant');
  assert.deepEqual(await kept(), before);
  // With the right types it is taken, although no file has changed: only the headers have.
  edge.stale = { '/sw.js': { body: another(next), times } };
  assert.equal(await update(), 'activated');
  const after = await kept();
  assert.notEqual(after.name, before.name);
  assert.deepEqual(after.more, []);
  edge.stale = {};
  await opensOffline();
  await close();
  passed++;
});

test('a set with a missing and a damaged file is completed, and the rest is not touched', async () => {
  const { page, close, kept, update, opensOffline, before } = await withKeptFiles('incomplete');
  await page.evaluate(async () => {
    const [name] = await caches.keys();
    const cache = await caches.open(name);
    await cache.delete('/utils.js');
    const text = await (await cache.match('/app.js')).text();
    await cache.put('/app.js', new Response(text, { headers: { 'Content-Type': 'text/plain' } }));
    await cache.put('/icons/badge.png', new Response('damaged', { headers: { 'Content-Type': 'image/png' } }));
  });
  const damaged = await kept();
  const right = (files) =>
    Object.keys(before.files).filter((path) => String(files[path]) === String(before.files[path]));
  const wrong = ['/utils.js', '/app.js', '/icons/badge.png'];
  assert.equal(right(damaged.files).length, Object.keys(before.files).length - wrong.length);

  edge.stale = { '/sw.js': { body: another(current, '/utils.js'), times } };
  assert.equal(await update(), 'redundant');
  const partly = await kept();
  assert.equal(partly.name, before.name, 'it can be in use, so it is not deleted');
  for (const path of right(damaged.files)) assert.deepEqual(partly.files[path], before.files[path]);

  edge.stale = { '/sw.js': { body: another(current), times } };
  assert.equal(await update(), 'activated');
  const after = await kept();
  assert.equal(after.name, before.name);
  for (const path of Object.keys(before.files))
    assert.deepEqual(after.files[path].slice(0, 2), before.files[path].slice(0, 2));
  edge.stale = {};
  await opensOffline();
  await close();
  passed++;
});

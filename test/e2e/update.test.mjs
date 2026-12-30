// What happens when the network gives out a mix of two versions, as it can just after a deploy.
// test/fixtures/v1.6.1 holds that version's own files. With 1.6.0's constants.js next to them Ferry showed an empty
// page, and in some browsers it did so on every reload.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { ready, signIn, startBrowsers } from '../helpers/browser.mjs';
import { startEdge } from '../helpers/edge.mjs';
import { startServer } from '../helpers/server.mjs';

const OLD = new URL('../fixtures/v1.6.1/', import.meta.url);
const constants161 = readFileSync(new URL('constants.js', OLD), 'utf8');
/** As in 1.6.0: without what 1.6.1's store.js needs. */
const STALE = constants161.replace(/^export const REMOVE_\w+ = .*\n/gm, '');
const TESTS = 7;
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
/** A browser of its own. Long pauses are short in it. */
async function visitor(name, { signsIn = false } = {}) {
  Object.assign(edge, { isOld: false, stale: {}, delay: {}, isDown: false, visits: 0 });
  const it = await browsers.device(name);
  await it.context.addInitScript(() => {
    const { setTimeout } = globalThis;
    globalThis.setTimeout = (f, ms, ...more) => setTimeout(f, ms === 20_000 ? 500 : ms, ...more);
  });
  if (!signsIn) await useCache(it.context);
  return it;
}
/** While Playwright stands in for a page, here GitHub's, the browser uses no cache. These tests are about the cache. */
const useCache = (context) => context.unrouteAll();
const welcome = (page) => page.getByRole('link', { name: 'Sign in with GitHub' }).waitFor();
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
  edge.delay = { '/constants.js': 4000 };
  await page.goto(edge.base, { waitUntil: 'commit' });
  await page.waitForTimeout(3000);
  assert.ok(await isEmpty(page));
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

test('an error while starting is shown instead of an empty page', async () => {
  const { page, context, close } = await visitor('no storage');
  await context.addInitScript(() => {
    IDBFactory.prototype.open = () => {
      throw new DOMException('Not allowed', 'SecurityError');
    };
  });
  await page.goto(edge.base);
  await problem(page).filter({ hasText: 'couldn’t start' }).waitFor();
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  await page.waitForTimeout(1500);
  assert.equal(edge.visits, 1, 'all files fit together, so there is nothing to repair');
  await close();
  passed++;
});

// Version 1.2.0 and this version. test/fixtures/v1.2.0 holds that version's whole public folder, unchanged.
// - Two devices, one with the page of each version, exchange data. The old one has no service worker here.
// - One browser goes from the old version, with its service worker, cache and stored data, to this one.
// Not covered: an app that is installed on a real phone, and versions before 1.2.0.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { PHONE, pairingCode, ready, share, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const OLD = new URL('../fixtures/v1.2.0/', import.meta.url);
const TYPES = {
  html: 'text/html',
  js: 'text/javascript',
  css: 'text/css',
  png: 'image/png',
  svg: 'image/svg+xml',
  woff2: 'font/woff2',
  webmanifest: 'application/manifest+json',
};
// Chrome doesn't know where a page that a test supplies came from, so it has to be allowed to reach the server.
const permissions = ['microphone', 'local-network-access'];
/** Give this browser the old version's files for as long as `isOld()`. */
const serveOld = (context, isOld = () => true) =>
  context.route(`${server.base}/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const file = new URL(name, OLD);
    const type = TYPES[name.split('.').at(-1)];
    if (!isOld() || !type || !existsSync(file)) return route.fallback();
    return route.fulfill({ contentType: type, body: readFileSync(file) });
  });
let server;
let browsers;
let current;
let old;
let passed = 0;
before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  current = await browsers.device('current', PHONE);
  await current.page.goto(server.base);
  await signIn(current.page);
  await ready(current.page);
  old = await browsers.device('old', { serviceWorkers: 'block', permissions });
  await serveOld(old.context);
  await old.page.goto(`${server.base}/#pair=${await pairingCode(current.page)}`);
  await signIn(old.page);
  // Playwright can't stand in for the page a redirect leads to, so open it once more.
  await old.page.waitForURL(`${server.base}/`);
  await old.page.goto(server.base);
  await old.page.getByRole('heading', { name: 'Ready to download' }).waitFor(); // only in the old version
  await current.page.locator('#status', { hasText: 'online' }).waitFor();
});
after(async () => {
  await browsers?.stop(passed < 3);
  await server?.stop();
});

test('version 1.2.0 gets texts and captions as files, and what it sends arrives here', async () => {
  const download = async (page, name) => {
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: `Download ${name}` }).click(),
    ]);
    assert.equal(file.suggestedFilename(), name);
    return readFileSync(await file.path(), 'utf8');
  };
  await share(current.page, [['photo.jpg', 'pixels']], { text: 'At the beach\nhttps://a.example' });
  await old.page.getByRole('button', { name: 'Download photo.jpg' }).waitFor();
  assert.equal(await old.page.locator('#arrivals li').count(), 2);
  assert.equal(await download(old.page, 'photo.jpg'), 'pixels');
  assert.equal(await download(old.page, 'Text.txt'), 'At the beach\nhttps://a.example');
  await current.page.locator('#sent .detail', { hasText: 'delivered to' }).nth(1).waitFor();

  await old.page.setInputFiles('#picker', [
    { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('from the old page') },
    { name: 'Text.txt', mimeType: 'text/plain', buffer: Buffer.from('only a file') },
  ]);
  assert.equal(await download(current.page, 'a.txt'), 'from the old page');
  const note = 'Not verified. The other device has an older Ferry.';
  await current.page.locator('#arrivals .detail', { hasText: 'in your downloads' }).waitFor();
  assert.deepEqual(await current.page.locator('#arrivals .proof').allTextContents(), [note]);
  assert.deepEqual(await current.page.locator('#sent .proof').allTextContents(), [note], 'the photo, not the text');
  assert.equal(await current.page.locator('.verified').count(), 0, 'nothing was compared');
  assert.equal(await current.page.locator('#arrivals li.text').count(), 0, 'a name does not make it a text');
  await old.page.locator('#sent .detail', { hasText: 'delivered to' }).waitFor();
  assert.deepEqual(browsers.problems, []);
  passed++;
});

test('a page of version 1.2.0 is told to reload instead of being tested', async () => {
  const { page } = current;
  await page.getByText('Connection details').click();
  await page
    .locator('#connections')
    .getByRole('button', { name: /^Test connection/ })
    .click();
  await page.locator('#connections .note', { hasText: 'Ferry needs a reload there' }).waitFor();
  assert.equal(await page.locator('#connections .problem').count(), 0, 'it is not a failure');
  assert.deepEqual(await old.page.locator('.problem:visible').allTextContents(), [
    'Ferry was updated on another device. Reload this page to get the new version.',
  ]);
  assert.deepEqual(browsers.problems, []);
  passed++;
});

test('a browser with version 1.2.0 updates itself, and keeps its pairing and what waits', async () => {
  let isOld = true;
  const { context, page } = await browsers.device('upgraded', { ...PHONE, permissions });
  await serveOld(context, () => isOld);
  const oldHeading = page.getByRole('heading', { name: 'Ready to download' });
  const caches = () => page.evaluate(() => globalThis.caches.keys());
  const deviceId = () => page.evaluate(async () => (await ferry()).db.get('kv', 'deviceId'));

  await page.goto(`${server.base}/#pair=${await pairingCode(current.page)}`);
  await signIn(page);
  await page.waitForURL(`${server.base}/`);
  await page.goto(server.base);
  await oldHeading.waitFor();
  await page.evaluate(() => navigator.serviceWorker.ready);
  const [before, id] = [await caches(), await deviceId()];
  assert.equal(before.length, 1);
  await page.setInputFiles('#picker', [{ name: 'offered.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
  await page.locator('#sent li').waitFor();
  while (!(await page.evaluate(async () => (await (await ferry()).db.all('outbox')).length)))
    await page.waitForTimeout(20);
  await signOut(page);
  await share(page, [['waits.txt', 'still here']]); // taken in by the old service worker

  isOld = false;
  await page.reload();
  for (let i = 0; ((await caches()).join() === before.join() || (await caches()).length > 1) && i < 200; i++)
    await page.waitForTimeout(50);
  const names = await caches();
  assert.equal(names.length, 1, 'the old cache is gone');
  assert.notDeepEqual(names, before);
  await signIn(page);
  await ready(page);
  assert.equal(await deviceId(), id, 'the same device, still paired');
  assert.equal(await page.locator('#sent .name').textContent(), 'offered.txt');
  await page.locator('#shares-text', { hasText: 'waits.txt' }).waitFor();
  await page.locator('#send-shares', { hasText: 'Choose where to send' }).waitFor();
  await page.locator('.target', { hasText: 'All devices' }).click();
  await page.locator('#send-shares').click();
  await current.page.getByRole('button', { name: 'Download waits.txt' }).waitFor();
  // The new service worker is the one that takes shares now.
  await share(page, [['photo.jpg', 'x']], { text: 'from the new version' });
  await current.page.locator('#arrivals li.text', { hasText: 'from the new version' }).waitFor();
  assert.deepEqual(browsers.problems, []);
  passed++;
});

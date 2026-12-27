// A device that still has version 1.2.0 of the page open, next to one with this version. test/fixtures/v1.2.0 holds
// that page's own files, unchanged.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { PHONE, pairingCode, ready, share, signIn, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const OLD = new URL('../fixtures/v1.2.0/', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
let server;
let browsers;
let current;
let old;
let passed = false;
before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  current = await browsers.device('current', PHONE);
  await current.page.goto(server.base);
  await signIn(current.page);
  await ready(current.page);
  old = await browsers.device('old', {
    serviceWorkers: 'block',
    // Chrome doesn't know where a page that a test supplies came from, so it has to be allowed to reach the server.
    permissions: ['microphone', 'local-network-access'],
  });
  await old.context.route(`${server.base}/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
    const file = new URL(name, OLD);
    if (name.includes('/') || !existsSync(file)) return route.fallback();
    return route.fulfill({ contentType: TYPES[name.split('.').at(-1)], body: readFileSync(file) });
  });
  await old.page.goto(`${server.base}/#pair=${await pairingCode(current.page)}`);
  await signIn(old.page);
  // Playwright can't stand in for the page a redirect leads to, so open it once more.
  await old.page.waitForURL(`${server.base}/`);
  await old.page.goto(server.base);
  await old.page.getByRole('heading', { name: 'Ready to download' }).waitFor(); // only in the old version
  await current.page.locator('#status', { hasText: 'connected' }).waitFor();
});
after(async () => {
  await browsers?.stop(!passed);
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
  assert.equal(await current.page.locator('#arrivals li.text').count(), 0, 'a name does not make it a text');
  await old.page.locator('#sent .detail', { hasText: 'delivered to' }).waitFor();
  assert.deepEqual(browsers.problems, []);
  passed = true;
});

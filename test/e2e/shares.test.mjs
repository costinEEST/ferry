// Files from the share menu must never get lost, and files on offer must go after a day.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PHONE, pairingCode, ready, share, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { FRIEND, OWNER, startServer } from '../helpers/server.mjs';

let server;
let browsers;
let base;
let laptop;
let phone;
let passed = 0;
before(async () => {
  server = await startServer();
  base = server.base;
  browsers = startBrowsers(base);
  laptop = await browsers.device('laptop');
  // Check for old files five times a second instead of once a minute.
  await laptop.context.addInitScript(() => {
    const real = globalThis.setInterval;
    globalThis.setInterval = (fn, ms, ...rest) => real(fn, ms === 60_000 ? 200 : ms, ...rest);
  });
  await laptop.page.goto(base);
  await signIn(laptop.page);
  await ready(laptop.page);
  phone = await browsers.device('phone', PHONE);
  await phone.page.goto(`${base}/#pair=${await pairingCode(laptop.page)}`);
  await signIn(phone.page);
  await ready(phone.page);
});
after(async () => {
  await browsers?.stop(passed < 6);
  await server?.stop();
});

const arrivals = () => laptop.page.locator('#arrivals .name').allTextContents();
const arrived = (name) => laptop.page.locator('#arrivals .name', { hasText: name }).waitFor();
const waiting = (page) => page.locator('#shares-text');
const staged = () => phone.page.evaluate(async () => (await (await ferry()).deviceDb.all('shared')).length);
const files = (n, prefix) =>
  Array.from({ length: n }, (_, i) => ({
    name: `${prefix}${i}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from('x'),
  }));

test('a share while signed out waits, and is sent where the user says after sign-in', async () => {
  await signOut(phone.page);
  await share(phone.page, [['signed-out.txt', 'hello']]);
  await phone.page.getByText('1 file shared to Ferry is waiting').waitFor();
  await signIn(phone.page);
  await ready(phone.page);
  await waiting(phone.page).filter({ hasText: 'signed-out.txt' }).waitFor();
  assert.deepEqual(await arrivals(), [], 'nothing is sent before the user agrees');

  await phone.page.locator('.target').nth(1).click();
  const send = phone.page.locator('#send-shares');
  assert.doesNotMatch(await send.textContent(), /all devices/);
  await send.click();
  await arrived('signed-out.txt');
  await phone.page.locator('#shares').waitFor({ state: 'hidden' });
  assert.equal(await staged(), 0);
  passed++;
});

test('a waiting share can be discarded', async () => {
  await signOut(phone.page);
  await share(phone.page, [['unwanted.txt', 'x']]);
  await signIn(phone.page);
  await phone.page.getByRole('button', { name: 'Discard' }).click();
  await phone.page.locator('#shares').waitFor({ state: 'hidden' });
  await phone.page.reload();
  await ready(phone.page);
  assert.equal(await phone.page.locator('#shares').isVisible(), false);
  assert.ok(!(await arrivals()).includes('unwanted.txt'));
  passed++;
});

test('a share made with an expired sign-in stays with the account that made it', async () => {
  await phone.context.clearCookies();
  await share(phone.page, [['owners.txt', 'x']]);
  await phone.page.getByText('1 file shared to Ferry is waiting').waitFor();
  server.outside.github = FRIEND;
  await signIn(phone.page);
  await ready(phone.page);
  assert.equal(await phone.page.locator('#shares').isVisible(), false);
  await signOut(phone.page);
  server.outside.github = OWNER;
  await signIn(phone.page);
  await waiting(phone.page).filter({ hasText: 'owners.txt' }).waitFor();
  await phone.page.getByRole('button', { name: 'Discard' }).click();
  passed++;
});

test('a share that does not fit in a full list is kept, not lost', async () => {
  await phone.page.locator('#sent li').first().waitFor();
  const held = await phone.page.locator('#sent li').count();
  await phone.page.setInputFiles('#picker', files(99 - held, 'filler'));
  // Sharing leaves the page, so wait until every file is saved and not just listed.
  const saved = () => phone.page.evaluate(async () => (await (await ferry()).db.all('outbox')).length);
  while ((await saved()) < 99) await phone.page.waitForTimeout(50);
  await share(phone.page, [
    ['fits.txt', '1'],
    ['waits-1.txt', '2'],
    ['waits-2.txt', '3'],
  ]);
  await arrived('fits.txt');
  await waiting(phone.page).filter({ hasText: 'waits-1.txt and waits-2.txt' }).waitFor();
  assert.equal(await staged(), 2);
  await phone.page.getByText('Only 1 file of 3 added').waitFor();

  await phone.page.locator('#send-shares').click();
  await phone.page.getByText('Ferry can hold 100 files').waitFor();
  assert.equal(await staged(), 2, 'trying again while full changes nothing');

  for (const name of ['filler0.txt', 'filler1.txt']) {
    await phone.page.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
  }
  await phone.page.locator('#send-shares').click();
  await arrived('waits-1.txt');
  await arrived('waits-2.txt');
  assert.equal(await staged(), 0);
  passed++;
});

test('a file is no longer offered or served after a day, while the page stays open', async () => {
  await laptop.page.setInputFiles('#picker', files(1, 'day-old'));
  const download = phone.page.getByRole('button', { name: 'Download day-old0.txt' });
  await download.waitFor();
  await laptop.page.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 25 * 3600_000;
  });
  await laptop.page.locator('#sent li').waitFor({ state: 'detached' });
  await download.waitFor({ state: 'detached' });
  assert.equal(await laptop.page.evaluate(async () => (await (await ferry()).db.all('outbox')).length), 0);
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

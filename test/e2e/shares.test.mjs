// Files from the share menu must never get lost, and files on offer must go after a day.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { keysFrom, seal, unseal } from '../../public/crypto.js';
import { PHONE, pairingCode, ready, share, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { connect, FRIEND, OWNER, startServer } from '../helpers/server.mjs';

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
  await browsers?.stop(passed < 10);
  await server?.stop();
});

const arrivals = () => laptop.page.locator('#arrivals .name').allTextContents();
const arrived = (name) => laptop.page.locator('#arrivals .name', { hasText: name }).waitFor();
const waiting = (page) => page.locator('#shares-text');
const staged = () => phone.page.evaluate(async () => (await (await ferry()).deviceDb.all('shared')).length);
const emptyList = async (page) => {
  for (const name of await page.locator('#sent .name').allTextContents())
    await page.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
};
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

test('a waiting share that passes a day is not sent with a fresh one', async () => {
  const { page } = phone;
  await emptyList(page);
  await signOut(page);
  await share(page, [['too-late.txt', 'x']]);
  await signIn(page);
  await waiting(page).filter({ hasText: 'too-late.txt' }).waitFor();
  await page.locator('.target', { hasText: 'All devices' }).click();
  // A day passes between two clean-ups, and the user presses Send first.
  await page.evaluate(() => {
    globalThis.realNow = Date.now;
    Date.now = () => globalThis.realNow() + 25 * 3600_000;
    document.getElementById('send-shares').click();
  });
  await page.getByText('1 file waited for more than a day').waitFor();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#sent li').count(), 0);
  assert.equal(await staged(), 0);
  await page.evaluate(() => {
    Date.now = globalThis.realNow;
  });
  passed++;
});

test('files for a device that is removed wait for a new choice, and never go to everyone', async () => {
  const { page } = phone;
  await emptyList(page);
  const keyId = await page.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).id);
  /** A tablet that is chosen on the phone. */
  const chooseTablet = async () => {
    const tablet = await connect(base, OWNER);
    tablet.send({ type: 'hello', id: 'tablet-0001', name: 'Tablet', kind: 'mobile', keyId });
    await page.locator('.target', { hasText: 'Tablet' }).click();
    return tablet;
  };
  const removeTablet = async () => {
    await page.getByRole('button', { name: 'Devices', exact: true }).click();
    page.once('dialog', (d) => d.accept());
    await page.getByRole('button', { name: 'Remove Tablet', exact: true }).click();
    await page.getByRole('button', { name: 'Close' }).click();
    await page.getByText('Tablet was removed. Choose where to send.').waitFor();
  };
  const send = page.locator('#send-shares');

  // Removed while the files are on their way to the list: hold up the database until the tablet is gone.
  await chooseTablet();
  await page.evaluate(async () => {
    const { deviceDb } = await ferry();
    const real = deviceDb.transact;
    const gate = new Promise((resolve) => {
      globalThis.release = resolve;
    });
    deviceDb.transact = async (...args) => {
      await gate;
      deviceDb.transact = real;
      return real(...args);
    };
  });
  await page.setInputFiles('#picker', files(1, 'tablet-only'));
  await removeTablet();
  await page.evaluate(() => globalThis.release());
  await waiting(page).filter({ hasText: 'tablet-only0.txt' }).waitFor();

  // Picked after it was removed.
  assert.equal(await page.locator('#target-list input:checked').count(), 0);
  await page.setInputFiles('#picker', files(1, 'later'));
  await waiting(page).filter({ hasText: 'tablet-only0.txt and later0.txt' }).waitFor();
  assert.ok(await send.isDisabled(), 'the user has to choose');
  await page.waitForTimeout(500);
  assert.deepEqual(
    (await arrivals()).filter((name) => /tablet-only|later/.test(name)),
    [],
  );

  await page.locator('.target', { hasText: 'All devices' }).click();
  await send.click();
  await arrived('tablet-only0.txt');
  await arrived('later0.txt');
  await page.locator('#shares').waitFor({ state: 'hidden' });
  assert.equal(await staged(), 0);
  passed++;
});

test('a full list of long names in another script arrives whole, without losing the connection', async () => {
  const connections = [];
  for (const { page } of [laptop, phone]) page.on('websocket', () => connections.push(page.url()));
  await emptyList(laptop.page);
  const names = Array.from({ length: 100 }, (_, i) => `${'船'.repeat(190)}${i}.txt`);
  const offered = phone.page.locator('#arrivals .name', { hasText: '船' });
  await laptop.page.setInputFiles(
    '#picker',
    names.map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('x') })),
  );
  await offered.nth(99).waitFor();
  assert.deepEqual((await offered.allTextContents()).sort(), [...names].sort());
  await laptop.page.waitForTimeout(1500); // a refused message would have led to a new connection by now
  assert.deepEqual(connections, []);

  await laptop.page.getByRole('button', { name: `Remove ${names[0]}`, exact: true }).click();
  await phone.page.locator('#arrivals .name', { hasText: names[0] }).waitFor({ state: 'detached' });
  assert.equal(await offered.count(), 99);
  await emptyList(laptop.page);
  passed++;
});

test('a page from before an update gets no list in parts, and the user is told to reload it', async () => {
  const { page } = laptop;
  await emptyList(page);
  const [code, laptopId] = await page.evaluate(async () => {
    const { db } = await ferry();
    return [(await db.get('kv', 'keys')).code, await db.get('kv', 'deviceId')];
  });
  const keys = await keysFrom(code);
  const id = 'old-tablet-1';
  /** Joins as this version of the page, asks for the list, and gives back the messages that hold it. */
  const listFor = async (version) => {
    const tablet = await connect(base, OWNER);
    tablet.send({ type: 'hello', id, name: 'Old tablet', kind: 'mobile', keyId: keys.id, ...version });
    await tablet.next((m) => m.devices?.some((d) => d.id === id && d.online));
    const lists = [];
    tablet.ws.on('message', async (raw) => {
      const m = raw.toString() !== 'pong' && JSON.parse(raw);
      if (m?.type !== 'signal') return;
      const data = await unseal(keys.seal, m.from, id, m.sealed);
      if (data.t === 'items') lists.push(data);
    });
    const ask = { t: 'items', items: [], ask: true };
    tablet.send({ type: 'signal', to: laptopId, sealed: await seal(keys.seal, id, laptopId, ask) });
    await page.waitForTimeout(1000);
    return { lists, tablet };
  };
  const notice = page.getByText('older version of Ferry that is open on Old tablet');

  await page.setInputFiles('#picker', files(1, 'short'));
  assert.deepEqual(
    (await listFor({})).lists.map((l) => l.items.length),
    [1],
    'a list that fits in one message is still sent',
  );
  await page.setInputFiles('#picker', files(99, '船'.repeat(180)));
  const old = await listFor({});
  assert.deepEqual(old.lists, []);
  await notice.waitFor();
  const { lists, tablet } = await listFor({ protocol: 2 });
  assert.ok(lists.length > 1);
  assert.equal(lists.flatMap((l) => l.items).length, 100);
  await notice.waitFor({ state: 'hidden' });

  // A page that opens with a long list makes an older one connect again, because that is when it offers its files.
  const waitingForUs = await listFor({});
  await page.reload();
  assert.equal(await waitingForUs.tablet.closed, 1012);
  await ready(page);

  const { tablet: newest } = await listFor({ protocol: 99 });
  await page.getByText('Reload this page to get the new version').waitFor();
  tablet.ws.close();
  newest.ws.close();
  await emptyList(page);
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

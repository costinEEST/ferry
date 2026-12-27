// Two GitHub accounts that use Ferry in the same browser must never see each other's files, keys or devices.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { pairingCode, ready, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { cookieFor, FRIEND, OWNER, startServer } from '../helpers/server.mjs';

let server;
let browsers;
let base;
let passed = 0;
before(async () => {
  server = await startServer();
  base = server.base;
  browsers = startBrowsers(base);
});
after(async () => {
  await browsers?.stop(passed < 3);
  await server?.stop();
});

const file = (name, text = name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
async function enter(page, user) {
  server.outside.github = user;
  await page.goto(base);
  await signIn(page);
}
const identity = (page) =>
  page.evaluate(async () => {
    const { db } = await ferry();
    return { device: await db.get('kv', 'deviceId'), key: (await db.get('kv', 'keys')).id };
  });

test('a second account on the same browser starts empty, and the first finds its files again', async () => {
  const shared = await browsers.device('shared');
  // Lets the test drop a connection the way a weak network does.
  await shared.context.addInitScript(() => {
    globalThis.sockets = [];
    globalThis.WebSocket = class extends WebSocket {
      constructor(url) {
        super(url);
        globalThis.sockets.push(this);
      }
    };
  });
  const { page } = shared;
  await enter(page, OWNER);
  await ready(page);
  await page.setInputFiles('#picker', file('private.txt'));
  await page.locator('#sent .name', { hasText: 'private.txt' }).waitFor();
  const owner = await identity(page);
  await signOut(page);

  await enter(page, FRIEND);
  await ready(page);
  assert.equal(await page.locator('#sent li').count(), 0);
  const friend = await identity(page);
  assert.notEqual(friend.device, owner.device);
  assert.notEqual(friend.key, owner.key);

  // The leak in the review showed when the second account added a device.
  const other = await browsers.device('friend-laptop');
  server.outside.github = FRIEND;
  await other.page.goto(`${base}/#pair=${await pairingCode(page)}`);
  await signIn(other.page);
  await ready(other.page);
  await page.locator('#status', { hasText: 'connected' }).waitFor();
  await page.setInputFiles('#picker', file('from-friend.txt'));
  await other.page.locator('#arrivals .name').first().waitFor();
  assert.deepEqual(await other.page.locator('#arrivals .name').allTextContents(), ['from-friend.txt']);

  // The sign-in changes while a page for the old account is still open, and its connection drops.
  const [name, value] = (await cookieFor(OWNER)).split('=');
  await shared.context.addCookies([
    { name, value, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);
  await page.evaluate(() => globalThis.sockets.at(-1).close());
  await page.getByRole('heading', { name: 'Your sign-in changed' }).waitFor();
  await page.getByRole('button', { name: 'Reload' }).click();
  await ready(page);
  assert.deepEqual(await page.locator('#sent .name').allTextContents(), ['private.txt']);
  assert.deepEqual(await identity(page), owner);
  await shared.close();
  await other.close();
  passed++;
});

/** Leave behind what version 1.0 stored: one database for everybody. */
const seedLegacy = (page, code) =>
  page.evaluate(async (pairing) => {
    const { keysFrom } = await import('/crypto.js');
    const keys = await keysFrom(pairing);
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('ferry', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('kv');
        for (const name of ['outbox', 'inbox', 'shared']) request.result.createObjectStore(name, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(['kv', 'outbox', 'shared'], 'readwrite');
    tx.objectStore('kv').put(keys, 'keys');
    tx.objectStore('kv').put('legacy-device-1', 'deviceId');
    const item = (id, name, at) => {
      const old = new File(['old'], name, { type: 'text/plain' });
      return { id, name, size: 3, type: 'text/plain', at, to: null, got: [], file: old };
    };
    tx.objectStore('outbox').put(item('a', 'old-offer.txt', Date.now()));
    tx.objectStore('outbox').put(item('b', 'expired.txt', Date.now() - 25 * 3600_000));
    tx.objectStore('shared').put({ id: 'c', file: new File(['x'], 'old-share.txt'), at: Date.now() });
    await new Promise((resolve) => {
      tx.oncomplete = resolve;
    });
    db.close();
  }, code);

test('files from version 1.0 go only to the account that proves and confirms they are its own', async () => {
  const laptop = await browsers.device('laptop');
  await enter(laptop.page, OWNER);
  // This account may already be paired from the test above.
  const again = laptop.page.getByRole('button', { name: 'Start again' });
  await again.or(laptop.page.getByRole('heading', { name: 'Ready to download' })).waitFor();
  if (await again.isVisible()) {
    laptop.page.once('dialog', (d) => d.accept());
    await again.click();
  }
  await ready(laptop.page);
  const code = await pairingCode(laptop.page);

  const old = await browsers.device('old');
  const asked = [];
  old.page.on('dialog', (d) => {
    asked.push(d.message());
    d.accept();
  });
  await old.page.goto(base);
  await seedLegacy(old.page, code);
  await enter(old.page, FRIEND);
  await old.page.getByRole('heading', { name: 'Pair this device' }).waitFor();
  assert.deepEqual(asked, [], 'an account with other keys is not even asked');
  assert.equal(await old.page.locator('#sent li').count(), 0);

  await old.context.clearCookies();
  await enter(old.page, OWNER);
  await laptop.page.locator('#arrivals .name', { hasText: 'old-offer.txt' }).waitFor();
  assert.match(asked[0], /belong to costinEEST/);
  assert.deepEqual(await old.page.locator('#sent .name').allTextContents(), ['old-offer.txt']);
  await old.page.getByText('Shared to Ferry, not sent yet: old-share.txt').waitFor();
  assert.equal((await identity(old.page)).device, 'legacy-device-1');
  await old.close();

  const declined = await browsers.device('declined');
  declined.page.on('dialog', (d) => d.dismiss());
  await declined.page.goto(base);
  await seedLegacy(declined.page, code);
  await enter(declined.page, OWNER);
  await declined.page.getByRole('heading', { name: 'Pair this device' }).waitFor();
  assert.equal(await declined.page.evaluate(async () => (await ferry()).deviceDb.get('kv', 'legacyOwner')), undefined);
  await declined.close();
  await laptop.close();
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

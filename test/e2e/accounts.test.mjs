// Two GitHub accounts that use Ferry in the same browser must never see each other's files, keys or devices.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pairingCode, ready, share, signIn, signOut, startBrowsers, waitForProgress } from '../helpers/browser.mjs';
import { connect, cookieFor, FRIEND, OWNER, startServer } from '../helpers/server.mjs';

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
  await browsers?.stop(passed < 8);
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

test('a page left open for one account stops when another signs in, and shows nothing of the first', async () => {
  const shared = await browsers.device('two-tabs');
  const old = shared.page;
  const stopped = old.getByRole('heading', { name: 'Your sign-in changed' });
  /** Everything a person at this page could still see or copy. */
  const leftovers = () =>
    old.evaluate(() => ({
      sent: document.querySelectorAll('#sent li, #arrivals li, #device-list li').length,
      code: document.querySelector('#code').textContent,
      qr: document.querySelector('#qr').hasAttribute('src'),
      dialog: document.querySelector('#devices').open,
    }));
  const nothing = { sent: 0, code: '', qr: false, dialog: false };
  const user = { id: 501, login: OWNER.login }; // an account of its own, with an empty hub
  const socket = old.waitForEvent('websocket');
  await enter(old, user);
  await ready(old);
  await old.setInputFiles('#picker', file('first-account.txt'));
  await old.locator('#sent .name', { hasText: 'first-account.txt' }).waitFor();
  const code = await pairingCode(old);
  const { key } = await identity(old);
  // Someone who is paired with the first account, and sees when its page goes.
  const watcher = await connect(base, user);
  watcher.send({ type: 'hello', id: 'watcher-01', name: 'Watcher', kind: 'desktop', keyId: key });
  const online = (yes) => (m) => m.devices?.some((d) => d.id !== 'watcher-01' && d.online === yes);
  await watcher.next(online(true));
  await old.getByRole('button', { name: 'Devices', exact: true }).click();
  await old.getByRole('button', { name: 'Show pairing code' }).click();

  // Another account signs in, in a second tab.
  const tab = await shared.context.newPage();
  server.outside.github = FRIEND;
  await tab.goto(`${base}/auth/login`);
  await stopped.waitFor();
  assert.deepEqual(await leftovers(), nothing);
  // The browser closes it a moment after the page says so.
  const gone = await socket;
  if (!gone.isClosed()) await gone.waitForEvent('close', { timeout: 5000 });
  await watcher.next(online(false));
  assert.ok(!(await old.content()).includes(code.slice(0, 4)));

  // Nothing brings it back: not a file, a pairing link or a return to the page.
  await old.setInputFiles('#picker', file('late.txt'));
  await old.evaluate(() => {
    location.hash = 'pair=nonsense';
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await old.waitForTimeout(1500);
  assert.ok(await stopped.isVisible());
  assert.deepEqual(await leftovers(), nothing);
  assert.equal(await tab.locator('#sent li').count(), 0);

  // The first account finds its file again, and signing out in one tab stops the other.
  await tab.goto('about:blank');
  await shared.context.clearCookies();
  await enter(old, user);
  await old.locator('#sent .name', { hasText: 'first-account.txt' }).waitFor();
  await tab.goto(`${base}/style.css`);
  await tab.evaluate(async () => {
    await fetch('/auth/logout?account=501', { method: 'POST' });
  });
  await tab.goto(base);
  await stopped.waitFor();
  assert.deepEqual(await leftovers(), nothing);

  // The cookie changes and no page says so. The page finds out when someone returns to it.
  await enter(old, user);
  await old.locator('#sent .name', { hasText: 'first-account.txt' }).waitFor();
  const [name, value] = (await cookieFor(FRIEND)).split('=');
  await shared.context.addCookies([
    { name, value, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);
  await old.waitForTimeout(300);
  assert.equal(await stopped.isVisible(), false);
  await old.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await stopped.waitFor();
  assert.deepEqual(await leftovers(), nothing);

  watcher.ws.close();
  await shared.close();
  passed++;
});

test('a slow sign-out does not touch the account that signed in meanwhile', async () => {
  const { context, page, close } = await browsers.device('slow');
  const stopped = page.getByRole('heading', { name: 'Your sign-in changed' });
  const state = (tab) =>
    tab.evaluate(async () => {
      const response = await fetch('/api/me');
      const { deviceDb } = await ferry();
      return {
        signedIn: response.ok && (await response.json()).id,
        marked: await deviceDb.get('kv', 'account'),
        pushOwner: await deviceDb.get('kv', 'pushOwner'),
      };
    });
  await enter(page, { id: 504, login: OWNER.login });
  await ready(page);
  // The browser answers slowly when the page asks for its push subscription.
  await page.evaluate(async () => {
    const answer = new Promise((resolve) => {
      globalThis.answer = resolve;
    });
    globalThis.dropped = 0;
    const subscription = { unsubscribe: async () => globalThis.dropped++ };
    navigator.serviceWorker.getRegistration = async () => {
      globalThis.asked = true;
      await answer;
      return { pushManager: { getSubscription: async () => subscription } };
    };
  });
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForFunction(() => globalThis.asked);

  const tab = await context.newPage();
  server.outside.github = FRIEND;
  await tab.goto(`${base}/auth/login`);
  await tab.getByRole('heading', { name: /From your other devices|Pair this device/ }).waitFor();
  await tab.evaluate(async () => (await ferry()).deviceDb.put('kv', 77, 'pushOwner')); // it turned notifications on
  await page.evaluate(() => globalThis.answer());
  await page.waitForTimeout(1000);
  assert.deepEqual(await state(tab), { signedIn: FRIEND.id, marked: FRIEND.id, pushOwner: FRIEND.id });
  assert.equal(await page.evaluate(() => globalThis.dropped), 0, 'the subscription of the other account stays');
  assert.ok(await stopped.isVisible());

  // Pressing Sign out in a page that has not noticed yet.
  await tab.goto('about:blank');
  await context.clearCookies();
  await enter(page, { id: 504, login: OWNER.login });
  await ready(page);
  const [name, value] = (await cookieFor(FRIEND)).split('=');
  await context.addCookies([
    { name, value, domain: 'localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' },
  ]);
  await page.evaluate(() => document.getElementById('logout').click());
  await stopped.waitFor();
  assert.equal((await state(page)).signedIn, FRIEND.id);
  await close();
  passed++;
});

test('a share that an account has sent is never shown to another, also when storage or the list is full', async () => {
  const { context, page, close } = await browsers.device('full');
  const user = { id: 503, login: OWNER.login };
  const waiting = page.locator('#shares-text');
  await enter(page, user);
  await ready(page);
  const many = Array.from({ length: 99 }, (_, i) => file(`filler${i}.txt`, 'x'));
  await page.setInputFiles('#picker', many);
  while ((await page.evaluate(async () => (await (await ferry()).db.all('outbox')).length)) < 99)
    await page.waitForTimeout(50);
  await signOut(page);
  await share(page, [
    ['no-room-for-a-copy.txt', '1'],
    ['list-is-full.txt', '2'],
  ]);
  await signIn(page);
  await waiting.filter({ hasText: 'no-room-for-a-copy.txt and list-is-full.txt' }).waitFor();

  await page.locator('.target', { hasText: 'All devices' }).click();

  // Not even the owner can be saved: nothing is sent.
  await page.evaluate(async () => {
    const { deviceDb, db } = await ferry();
    const full = async () => {
      throw new DOMException('Full', 'QuotaExceededError');
    };
    const { transact } = deviceDb;
    const { put } = db;
    deviceDb.transact = (names, mode, action) => (mode === 'readwrite' ? full() : transact(names, mode, action));
    globalThis.makeRoom = () => {
      deviceDb.transact = transact;
    };
    db.put = (store, ...rest) => (store === 'outbox' ? full() : put(store, ...rest));
  });
  await page.locator('#send-shares').click();
  await page.getByText('not enough free space to send').waitFor();
  assert.equal(await page.locator('#sent li').count(), 99);

  await page.evaluate(() => globalThis.makeRoom());

  // Another page discarded one of them a moment ago. This page still has it in its list, and must not send it.
  await page.evaluate(async () => {
    const store = await ferry();
    const file = new File(['x'], 'discarded.txt');
    await store.deviceDb.put('shared', { id: 'discarded', account: null, n: 9, at: Date.now(), file });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waiting.filter({ hasText: 'discarded.txt' }).waitFor();
  await page.locator('.target', { hasText: 'All devices' }).click(); // asked again, because something was added
  await page.evaluate(async () => (await ferry()).removeShare('discarded'));

  // One is sent without a copy in the list, the other doesn't fit.
  await page.locator('#send-shares').click();
  await page.locator('#sent .name', { hasText: 'no-room-for-a-copy.txt' }).waitFor();
  await waiting.filter({ hasText: /: list-is-full.txt$/ }).waitFor();
  assert.equal(await page.locator('#sent .name', { hasText: 'discarded.txt' }).count(), 0);

  await signOut(page);
  await enter(page, FRIEND);
  await page.getByRole('heading', { name: /From your other devices|Pair this device/ }).waitFor();
  assert.equal(await page.locator('#shares').isVisible(), false);
  assert.equal(await waiting.textContent(), '');
  await context.clearCookies();
  await enter(page, user);
  await waiting.filter({ hasText: 'no-room-for-a-copy.txt and list-is-full.txt' }).waitFor();
  await close();
  passed++;
});

test('a file that is being sent stops when another account signs in', async () => {
  const user = { id: 502, login: OWNER.login };
  const sender = await browsers.device('sender');
  await enter(sender.page, user);
  await ready(sender.page);
  const receiver = await browsers.device('receiver');
  await receiver.page.goto(`${base}/#pair=${await pairingCode(sender.page)}`);
  await signIn(receiver.page);
  await ready(receiver.page);
  const big = join(browsers.dir, 'big.bin');
  writeFileSync(big, Buffer.alloc(300e6, 7));
  await sender.page.setInputFiles('#picker', big);
  await receiver.page.getByRole('button', { name: 'Download big.bin' }).click();
  await waitForProgress(receiver.page, 5);

  const tab = await sender.context.newPage();
  server.outside.github = FRIEND;
  await tab.goto(`${base}/auth/login`);
  await sender.page.getByRole('heading', { name: 'Your sign-in changed' }).waitFor();
  await receiver.page.locator('#arrivals .detail', { hasText: 'Paused at' }).waitFor();
  await sender.close();
  await receiver.close();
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
  await again.or(laptop.page.getByRole('heading', { name: 'From your other devices' })).waitFor();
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
  await old.page.getByText('Not sent yet: old-share.txt').waitFor();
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

test('storage that fails or is interrupted always says so, with the reason', async () => {
  const { page } = await browsers.device('storage');
  await page.goto(`${base}/constants.js`);
  const names = await page.evaluate(async () => {
    const { deviceDb } = await import('/store.js');
    const end = (action) =>
      deviceDb
        .transact(['shared'], 'readwrite', (tx) => action(tx.objectStore('shared'), tx))
        .then(
          () => 'worked',
          (error) => error.name,
        );
    await deviceDb.put('shared', { id: 'here' });
    return {
      aborted: await end((store, tx) => {
        const request = store.put({ id: 'aborted' });
        tx.abort();
        return request;
      }),
      // As when the page closes: the browser says so while the request has no result yet.
      closing: await end((store, tx) => {
        queueMicrotask(() => tx.dispatchEvent(new Event('abort')));
        return store.put({ id: 'closing' });
      }),
      failed: await end((store) => store.add({ id: 'here' })),
      // Not the last request, whose result the caller waits for.
      earlier: await end((store) => {
        store.add({ id: 'here' });
        return store.put({ id: 'later' });
      }),
      kept: (await deviceDb.all('shared')).map(({ id }) => id).join(),
    };
  });
  assert.deepEqual(names, {
    aborted: 'AbortError',
    closing: 'AbortError',
    failed: 'ConstraintError',
    earlier: 'ConstraintError',
    kept: 'closing,here',
  });
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

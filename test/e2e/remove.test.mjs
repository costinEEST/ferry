// What someone removes stays removed, also when the page closes right after the click.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { PHONE, pairingCode, ready, signIn, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const TESTS = 7; // all have to pass, or the browsers are kept for a look
let server;
let browsers;
let L;
let P;
let passed = 0;
before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  const laptop = await browsers.device('laptop');
  const phone = await browsers.device('phone', PHONE);
  for (const { context } of [laptop, phone])
    await context.addInitScript(() => {
      // What was asked of the database, and whether it was told not to wait for more.
      globalThis.asked = [];
      globalThis.failures = 0; // so many deletions fail
      const store = IDBObjectStore.prototype;
      const { put, delete: remove } = store;
      store.delete = function (key) {
        if (globalThis.failures > 0) {
          globalThis.failures--;
          throw new DOMException('Broken', 'UnknownError');
        }
        globalThis.asked.push(`delete ${this.name}`);
        return remove.call(this, key);
      };
      store.put = function (value, ...key) {
        globalThis.asked.push(`put ${this.name} ${value?.name ?? ''}`.trim());
        const request = put.call(this, value, ...key);
        const goOn = () => {
          if (globalThis.isHeld) this.get('nothing').onsuccess = goOn;
        };
        if (globalThis.isHeld && this.name === 'outbox') {
          this.transaction.commit = () => {}; // or it couldn't be kept open
          goOn();
        }
        return request;
      };
      const { commit } = IDBTransaction.prototype;
      IDBTransaction.prototype.commit = function () {
        globalThis.asked.push('commit');
        commit.call(this);
      };
      const { send } = WebSocket.prototype;
      WebSocket.prototype.send = function (data) {
        if (!globalThis.isMute) send.call(this, data);
      };
    });
  [L, P] = [laptop.page, phone.page];
  for (const page of [L, P]) page.setDefaultTimeout(15_000);
  await L.goto(server.base);
  await signIn(L);
  await ready(L);
  await P.goto(`${server.base}/#pair=${await pairingCode(L)}`);
  await signIn(P);
  await ready(P);
  await both();
});
after(async () => {
  await browsers?.stop(passed < TESTS);
  await server?.stop();
});

const both = () => Promise.all([L, P].map((page) => page.locator('#status', { hasText: 'connected' }).waitFor()));
const records = (page, store) =>
  page.evaluate(async (store) => {
    const { db, deviceDb } = await ferry();
    return (await (store === 'shared' ? deviceDb : db).all(store)).length;
  }, store);
const untilStored = async (page, store, n) => {
  for (let i = 0; i < 100 && (await records(page, store)) !== n; i++) await page.waitForTimeout(50);
  assert.equal(await records(page, store), n);
};
const files = (...names) => names.map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('x') }));
const sent = (page) => page.locator('#sent li');
const again = async (page) => {
  await page.reload();
  await ready(page);
  await both();
};

/** Each test begins with nothing, also after one that failed. */
beforeEach(async () => {
  for (const page of [L, P]) {
    await page.evaluate(async () => {
      Object.assign(globalThis, { failures: 0, isHeld: false });
      const { db, deviceDb } = await ferry();
      for (const [from, store] of [
        [db, 'outbox'],
        [db, 'inbox'],
        [deviceDb, 'shared'],
      ])
        for (const { id } of await from.all(store)) await from.remove(store, id);
    });
    await page.reload();
  }
  await both();
});

const THINGS = {
  file: () => L.setInputFiles('#picker', files('Plan.txt')),
  text: async () => {
    await L.getByRole('button', { name: 'Send text or a link' }).click();
    await L.getByLabel('Text', { exact: true }).fill('A few words');
    await L.locator('#send-text').click();
  },
  folder: async () => {
    const path = join(browsers.dir, 'Photos');
    mkdirSync(path);
    writeFileSync(join(path, 'one.txt'), 'x');
    // A real drop, as the system does it.
    const cdp = await L.context().newCDPSession(L);
    const data = { items: [], files: [path], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await cdp.send('Input.dispatchDragEvent', { type, x: 200, y: 400, data });
    await cdp.detach();
  },
};
for (const [what, add] of Object.entries(THINGS))
  test(`a ${what} stays removed when the page stops before it is drawn again`, async () => {
    await add();
    await sent(L).waitFor();
    await untilStored(L, 'outbox', 1);
    // Nothing after the drawing happens any more, and the page goes away in the same moment.
    await Promise.all([
      L.waitForEvent('load'),
      L.evaluate(() => {
        document.querySelector('#sent').replaceChildren = () => {
          throw new Error('The page stopped here');
        };
        document.querySelector('#sent [aria-label^="Remove"]').click();
        location.reload();
      }),
    ]);
    await ready(L);
    await both();
    assert.equal(await records(L, 'outbox'), 0);
    assert.equal(await sent(L).count(), 0);
    await P.locator('#arrivals li').waitFor({ state: 'detached' });
    if (what === 'folder') {
      const kept = () =>
        L.evaluate(async () => {
          const { folder, openFolder } = await ferry();
          const names = [];
          for await (const name of (await openFolder(folder)).keys()) names.push(name);
          return names.length;
        });
      for (let i = 0; i < 100 && (await kept()); i++) await L.waitForTimeout(50);
      assert.equal(await kept(), 0, 'its archive goes when Ferry opens again');
    }
    passed++;
  });

test('Clear and Discard begin to delete everything within the click', async () => {
  // Two shares wait on the laptop, and a file and a text have arrived there.
  await P.setInputFiles('#picker', files('Arrived.txt'));
  await L.getByRole('button', { name: 'Download Arrived.txt' }).click();
  await L.getByRole('button', { name: 'Clear Arrived.txt' }).waitFor();
  await P.getByRole('button', { name: 'Send text or a link' }).click();
  await P.getByLabel('Text', { exact: true }).fill('Read this');
  await P.locator('#send-text').click();
  await L.locator('#arrivals li.text', { hasText: 'Read this' }).waitFor();
  await L.evaluate(async () => {
    const { deviceDb } = await ferry();
    const account = await deviceDb.get('kv', 'account');
    for (const n of [0, 1])
      await deviceDb.put('shared', {
        ...{ id: `share-${n}`, batch: 'b', n, account, to: 'ask', at: Date.now() },
        ...{ name: `Waits ${n}.txt`, type: 'text/plain', size: 1, file: new File(['x'], `Waits ${n}.txt`) },
      });
  });
  await again(L);
  await L.locator('#shares-text', { hasText: 'Waits 0.txt and Waits 1.txt' }).waitFor();
  const click = (selector) =>
    L.evaluate((selector) => {
      globalThis.asked = [];
      document.querySelector(selector).click();
      return globalThis.asked;
    }, selector);
  await L.locator('#arrivals')
    .getByRole('button', { name: /^Clear/ })
    .nth(1)
    .waitFor();
  for (const what of ['Clear Arrived.txt', 'Clear text from']) {
    assert.deepEqual(await click(`#arrivals [aria-label^="${what}"]`), ['delete inbox', 'commit']);
    await L.locator(`#arrivals [aria-label^="${what}"]`).waitFor({ state: 'detached' });
  }
  const share = ['delete shared', 'delete kv', 'commit'];
  assert.deepEqual(await click('#drop-shares'), [...share, ...share]);
  await L.locator('#shares').waitFor({ state: 'hidden' });
  await L.locator('#arrivals li').waitFor({ state: 'detached' });
  await again(L);
  assert.equal(await L.locator('#shares').isVisible(), false);
  assert.equal(await L.locator('#arrivals li').count(), 0);
  passed++;
});

test('a file that is removed before it was stored is never stored', async () => {
  await L.evaluate(() => {
    globalThis.asked = [];
    globalThis.isHeld = true;
  });
  await L.setInputFiles('#picker', files('First.txt', 'Second.txt'));
  await L.waitForFunction(() => globalThis.asked.includes('put outbox First.txt'));
  await L.getByRole('button', { name: 'Remove Second.txt' }).click();
  await L.evaluate(() => {
    globalThis.isHeld = false;
  });
  await untilStored(L, 'outbox', 1);
  assert.equal(await L.evaluate(() => globalThis.asked.includes('put outbox Second.txt')), false);
  await L.getByRole('button', { name: 'Remove First.txt' }).click();
  await untilStored(L, 'outbox', 0);
  passed++;
});

test('a deletion that fails is tried again, and if it never works the page says so', async () => {
  await L.setInputFiles('#picker', files('Stuck.txt'));
  await untilStored(L, 'outbox', 1);
  const remove = async (failures) => {
    await L.evaluate((failures) => {
      globalThis.failures = failures;
    }, failures);
    await L.getByRole('button', { name: 'Remove Stuck.txt' }).click();
  };
  await remove(99);
  await L.locator('#toast', { hasText: "couldn't delete Stuck.txt from its storage" }).waitFor();
  assert.equal(await sent(L).count(), 0, 'it is not offered any more all the same');
  await again(L);
  await remove(2);
  await untilStored(L, 'outbox', 0);
  assert.equal(await L.locator('#toast', { hasText: "couldn't delete" }).count(), 0);
  await again(L);
  assert.equal(await sent(L).count(), 0);
  passed++;
});

test('from the click on, a request for the file is refused, although its record is still there', async () => {
  await L.setInputFiles('#picker', files('Late.txt'));
  await untilStored(L, 'outbox', 1);
  const get = P.getByRole('button', { name: 'Download Late.txt' });
  await get.waitFor();
  // The other device doesn't hear that it was removed.
  await L.evaluate(() => {
    globalThis.failures = 99;
    globalThis.isMute = true;
    document.querySelector('#sent [aria-label^="Remove"]').click();
  });
  await L.waitForTimeout(500);
  await L.evaluate(() => {
    globalThis.isMute = false;
  });
  await get.click();
  await P.locator('#arrivals .problem', { hasText: 'no longer offers this file' }).waitFor();
  assert.equal(await records(L, 'outbox'), 1);
  await again(L);
  await L.getByRole('button', { name: 'Remove Late.txt' }).click();
  await untilStored(L, 'outbox', 0);
  await P.locator('#arrivals li').waitFor({ state: 'detached' });
  passed++;
});

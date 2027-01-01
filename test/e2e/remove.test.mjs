// What someone removes stays removed, also when the page closes right after the click.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { ACCOUNT_CHANNEL } from '../../public/constants.js';
import { PHONE, pairingCode, ready, signIn, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const TESTS = 23; // all have to pass, or the browsers are kept for a look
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
        if (globalThis.isHeld && this.name === (globalThis.heldStore ?? 'outbox')) {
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

const both = () => Promise.all([L, P].map((page) => page.locator('#status', { hasText: 'online' }).waitFor()));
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

/** Two files from the share menu wait on the laptop. */
async function sharesWait() {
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
}
/** Send them to all devices. With `isHeld` storing the first one doesn't end. */
async function sendShares({ isHeld }) {
  await L.locator('.target').first().click();
  await L.evaluate((isHeld) => {
    globalThis.asked = [];
    globalThis.isHeld = isHeld;
  }, isHeld);
  await L.locator('#send-shares').click();
  await L.waitForFunction(() => globalThis.asked.includes('put outbox Waits 0.txt'));
}
const release = () =>
  L.evaluate(() => {
    globalThis.isHeld = false;
  });
const names = async () => (await L.locator('#sent .name').allTextContents()).sort();
const waits = async () => ((await L.locator('#shares').isVisible()) ? L.locator('#shares-text').textContent() : '');

/** What is noted as removed, and not known to be gone. */
const notes = () =>
  L.evaluate(async () => {
    const keys = await (await ferry()).db.transact('kv', 'readonly', (tx) => tx.objectStore('kv').getAllKeys());
    return keys.filter((key) => key.startsWith('removed:')).map((key) => key.slice(8));
  });
const untilNoNotes = async () => {
  for (let i = 0; i < 100 && (await notes()).length; i++) await L.waitForTimeout(50);
  assert.deepEqual(await notes(), []);
};
/** Press this on the laptop, and the page goes away in the same moment. */
const pressAndReload = async (selector) => {
  await Promise.all([
    L.waitForEvent('load'),
    L.evaluate((selector) => {
      document.querySelector(selector).click();
      location.reload();
    }, selector),
  ]);
  await ready(L);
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
      const keys = await db.transact('kv', 'readonly', (tx) => tx.objectStore('kv').getAllKeys());
      for (const key of keys) if (key.startsWith('removed:')) await db.remove('kv', key);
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
  await sharesWait();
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
  const share = ['put kv', 'commit', 'delete shared', 'delete kv', 'commit'];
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
  assert.equal((await notes()).length, 1);
  await again(L);
  await untilStored(L, 'outbox', 0); // it was noted, so Ferry goes on when it opens again
  await untilNoNotes();
  assert.equal(await sent(L).count(), 0);
  await L.setInputFiles('#picker', files('Stuck.txt'));
  await untilStored(L, 'outbox', 1);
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
  await untilStored(L, 'outbox', 0); // it was noted, so Ferry goes on by itself
  assert.equal(await sent(L).count(), 0);
  await P.locator('#arrivals li').waitFor({ state: 'detached' });
  passed++;
});

test('a file that was removed before it was stored is not stored when another tab signs out either', async () => {
  await L.evaluate(() => {
    globalThis.asked = [];
    globalThis.isHeld = true;
  });
  await L.setInputFiles('#picker', files('First.txt', 'Second.txt', 'Third.txt'));
  await L.waitForFunction(() => globalThis.asked.includes('put outbox First.txt'));
  await L.getByRole('button', { name: 'Remove Second.txt' }).click();
  await L.evaluate((channel) => new BroadcastChannel(channel).postMessage(null), ACCOUNT_CHANNEL);
  await L.locator('#view-stopped').waitFor();
  await release();
  // The others were not removed, so they are stored as always.
  await L.waitForFunction(() => globalThis.asked.includes('put outbox Third.txt'));
  await untilStored(L, 'outbox', 2);
  await again(L);
  assert.deepEqual(await names(), ['First.txt', 'Third.txt']);
  passed++;
});

test('a share that is removed while the one before it is being stored leaves nothing behind', async () => {
  await sharesWait();
  await sendShares({ isHeld: true });
  const asked = await L.evaluate(() => {
    globalThis.asked = [];
    document.querySelector('[aria-label="Remove Waits 1.txt"]').click();
    const asked = globalThis.asked;
    location.reload(); // the first one is still being stored
    return asked;
  });
  const note = ['put kv', 'commit'];
  assert.deepEqual(asked, [...note, 'delete outbox', 'commit', ...note, 'delete shared', 'delete kv', 'commit']);
  await L.waitForEvent('load');
  await ready(L);
  await both();
  await L.locator('#shares-text', { hasText: 'Waits 0.txt' }).waitFor();
  assert.doesNotMatch(await waits(), /Waits 1/);
  assert.deepEqual(await names(), []);
  assert.equal(await records(L, 'shared'), 1);
  passed++;
});

test('each share is in one list only, also when the page closes while the next one is being stored', async () => {
  await sharesWait();
  await L.evaluate(() => {
    // Only the second one takes for ever.
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (value, ...key) {
      globalThis.isHeld = value?.name === 'Waits 1.txt';
      return put.call(this, value, ...key);
    };
  });
  await sendShares({ isHeld: false });
  await L.waitForFunction(() => globalThis.asked.includes('put outbox Waits 1.txt'));
  await untilStored(L, 'shared', 1);
  await again(L);
  await L.locator('#shares-text', { hasText: 'Waits 1.txt' }).waitFor();
  assert.doesNotMatch(await waits(), /Waits 0/);
  assert.deepEqual(await names(), ['Waits 0.txt']);
  passed++;
});

test('what could not be deleted after sending is told once, and deleted when Ferry opens again', async () => {
  await sharesWait();
  await L.evaluate(() => {
    globalThis.failures = 99;
  });
  await sendShares({ isHeld: false });
  const told = L.locator('#toast', { hasText: "couldn't delete its first copy of" });
  await told.waitFor();
  assert.match(await told.textContent(), /Waits 0\.txt and Waits 1\.txt|Waits 1\.txt and Waits 0\.txt/);
  await L.locator('#shares').waitFor({ state: 'hidden' });
  assert.equal(await records(L, 'shared'), 2);
  await again(L);
  await untilStored(L, 'shared', 0);
  assert.equal(await waits(), '');
  assert.deepEqual(await names(), ['Waits 0.txt', 'Waits 1.txt']);
  // They were only copies: what is on offer still arrives.
  await P.getByRole('button', { name: 'Download Waits 0.txt' }).click();
  await L.locator('#sent', { hasText: 'delivered to' }).waitFor();
  passed++;
});

test('a share without room for a second copy keeps the first one, and removing it deletes that', async () => {
  await sharesWait();
  await L.evaluate(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'outbox') throw new DOMException('Full', 'QuotaExceededError');
      return put.call(this, ...args);
    };
    globalThis.asked = [];
  });
  await L.locator('.target').first().click();
  await L.locator('#send-shares').click();
  await L.locator('#shares').waitFor({ state: 'hidden' });
  assert.equal(await records(L, 'shared'), 2);
  await L.getByRole('button', { name: 'Remove Waits 1.txt' }).click();
  await untilStored(L, 'shared', 1);
  await again(L);
  await L.locator('#shares-text', { hasText: 'Waits 0.txt' }).waitFor();
  assert.doesNotMatch(await waits(), /Waits 1/);
  passed++;
});

test('while shares are being sent they can be removed one by one, but not discarded', async () => {
  await sharesWait();
  await sendShares({ isHeld: true });
  assert.ok(await L.locator('#drop-shares').isDisabled());
  await release();
  await L.locator('#shares').waitFor({ state: 'hidden' });
  assert.deepEqual(await names(), ['Waits 0.txt', 'Waits 1.txt']);
  await untilStored(L, 'shared', 0);
  passed++;
});

/* A record with a large file takes a while to store, and removing a record waits behind it. When the page closes
   meanwhile, the browser drops both. */
const hold = (store) =>
  L.evaluate((store) => {
    globalThis.asked = [];
    Object.assign(globalThis, { isHeld: true, heldStore: store });
  }, store);
const isAsked = (what) => L.waitForFunction((what) => globalThis.asked.includes(what), what);

test('a file that is removed while its delivery is being stored is not back after a reload', async () => {
  await L.setInputFiles('#picker', files('Delivered.txt', 'Stays.txt'));
  await untilStored(L, 'outbox', 2);
  await hold('outbox');
  await P.getByRole('button', { name: 'Download Delivered.txt' }).click();
  await L.locator('#sent li', { hasText: 'Delivered.txt' }).getByText('delivered to').waitFor();
  await isAsked('put outbox Delivered.txt');
  await P.getByRole('button', { name: 'Clear Delivered.txt' }).click();
  await pressAndReload('[aria-label="Remove Delivered.txt"]');
  assert.deepEqual(await names(), ['Stays.txt'], 'and the other one is');
  await untilStored(L, 'outbox', 1);
  await untilNoNotes();
  await P.getByRole('button', { name: 'Download Stays.txt' }).waitFor();
  assert.equal(await P.locator('#arrivals li').count(), 1, 'it is not offered again either');
  passed++;
});

test('the same with a really large file, and nothing that holds anything', async () => {
  const path = join(browsers.dir, 'Large.bin');
  writeFileSync(path, Buffer.alloc(20_000_000, 7));
  await L.setInputFiles('#picker', path);
  await untilStored(L, 'outbox', 1);
  await P.getByRole('button', { name: 'Download Large.bin' }).waitFor();
  await Promise.all([
    L.waitForEvent('load'),
    L.evaluate(async () => {
      const { db } = await ferry();
      const [item] = await db.all('outbox');
      db.put('outbox', { ...item, got: ['someone'] }).catch(() => {}); // as when it has been delivered
      document.querySelector('[aria-label="Remove Large.bin"]').click();
      location.reload();
    }),
  ]);
  await ready(L);
  await both();
  assert.deepEqual(await names(), []);
  await untilStored(L, 'outbox', 0);
  await untilNoNotes();
  passed++;
});

test('a file that is removed while another one is being stored is not back after a reload', async () => {
  await L.setInputFiles('#picker', files('Old.txt'));
  await untilStored(L, 'outbox', 1);
  await hold('outbox');
  await L.setInputFiles('#picker', files('New.txt'));
  await isAsked('put outbox New.txt');
  await pressAndReload('[aria-label="Remove Old.txt"]');
  assert.deepEqual(await names(), []); // the new one was never stored
  await untilStored(L, 'outbox', 0);
  await untilNoNotes();
  passed++;
});

test('shares that are discarded while another one is being stored are not back after a reload', async () => {
  await sharesWait();
  await hold('shared');
  await L.evaluate(async () => {
    const { deviceDb } = await ferry();
    const file = new File(['x'], 'Third.txt');
    deviceDb.put('shared', { id: 'share-3', name: 'Third.txt', at: Date.now(), file }).catch(() => {});
  });
  await isAsked('put shared Third.txt');
  await pressAndReload('#drop-shares');
  assert.equal(await waits(), '');
  await untilStored(L, 'shared', 0);
  await untilNoNotes();
  passed++;
});

test('a removal that can not be noted still works, and nobody is told', async () => {
  await L.setInputFiles('#picker', files('Unnoted.txt'));
  await untilStored(L, 'outbox', 1);
  await L.evaluate(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (value, ...key) {
      if (String(key[0]).startsWith('removed:')) throw new DOMException('Full', 'QuotaExceededError');
      return put.call(this, value, ...key);
    };
  });
  await L.getByRole('button', { name: 'Remove Unnoted.txt' }).click();
  await untilStored(L, 'outbox', 0);
  await L.waitForTimeout(300);
  assert.equal(await L.locator('#toast', { hasText: "couldn't" }).count(), 0);
  await again(L);
  assert.deepEqual(await names(), []);
  passed++;
});

test('a note hides only what it names, and never takes a share from someone else', async () => {
  await L.setInputFiles('#picker', files('Gone.txt', 'Here.txt'));
  await untilStored(L, 'outbox', 2);
  await L.evaluate(async () => {
    const { db, deviceDb } = await ferry();
    const gone = (await db.all('outbox')).find(({ name }) => name === 'Gone.txt');
    for (const [id, account] of [
      ['nobody', null],
      ['other', 999],
    ])
      await deviceDb.put('shared', {
        id,
        account,
        name: `${id}.txt`,
        size: 1,
        at: Date.now(),
        file: new File(['x'], id),
      });
    for (const id of [gone.id, 'nobody', 'other', 'never-was-here']) await db.put('kv', Date.now(), `removed:${id}`);
  });
  await again(L);
  assert.deepEqual(await names(), ['Here.txt']);
  assert.equal(await waits(), '');
  await untilNoNotes();
  assert.equal(await records(L, 'outbox'), 1);
  const left = await L.evaluate(async () => (await (await ferry()).deviceDb.all('shared')).map(({ id }) => id));
  assert.deepEqual(left, ['other']);
  passed++;
});

test('after an ordinary removal no note is left', async () => {
  await L.setInputFiles('#picker', files('Usual.txt'));
  await untilStored(L, 'outbox', 1);
  await L.getByRole('button', { name: 'Remove Usual.txt' }).click();
  await untilStored(L, 'outbox', 0);
  await untilNoNotes();
  passed++;
});

test('a failed removal lookup is retried and persistent failures stop sharing until reload', async () => {
  await L.setInputFiles('#picker', files('Hidden.txt', 'Visible.txt'));
  await untilStored(L, 'outbox', 2);
  await L.evaluate(async () => {
    const { db, noteRemoval } = await ferry();
    const hidden = (await db.all('outbox')).find((item) => item.name === 'Hidden.txt');
    await noteRemoval(db, hidden.id);
    sessionStorage.failReads = '3';
  });
  await L.addInitScript(() => {
    const { getAllKeys } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.getAllKeys = function (range, ...rest) {
      if (range?.lower === 'removed:' && Number(sessionStorage.failReads) > 0) {
        sessionStorage.failReads = String(Number(sessionStorage.failReads) - 1);
        throw new DOMException('Unavailable', 'UnknownError');
      }
      return getAllKeys.call(this, range, ...rest);
    };
  });
  await L.reload();
  await L.locator('#stopped-title', {
    hasText: 'check for removed files',
  }).waitFor();
  assert.deepEqual(await names(), []);
  assert.equal((await notes()).length, 1);
  await L.evaluate(() => {
    sessionStorage.failReads = '1';
  });
  await L.locator('#resume').click();
  await ready(L);
  await both();
  assert.deepEqual(await names(), ['Visible.txt']);
  await P.getByRole('button', { name: 'Download Visible.txt' }).waitFor();
  await P.getByRole('button', { name: 'Download Hidden.txt' }).waitFor({
    state: 'detached',
  });
  await untilNoNotes();
  passed++;
});

test('a claim queued during recovery cannot lose the share after it succeeds', async () => {
  await L.evaluate(async () => {
    const { db, deviceDb, noteRemoval } = await ferry();
    await deviceDb.put('shared', {
      id: 'race',
      account: null,
      at: Date.now(),
      name: 'Race.txt',
      file: new File(['x'], 'Race.txt'),
    });
    await noteRemoval(db, 'race');
    sessionStorage.queueClaim = 'yes';
  });
  await L.addInitScript(() => {
    if (!sessionStorage.queueClaim) return;
    delete sessionStorage.queueClaim;
    // Queue another account's claim immediately after recovery starts reading the share.
    // With separate read and delete transactions the claim wins, then loses the file.
    const proto = IDBObjectStore.prototype;
    const remove = proto.delete;
    let recovering = false;
    proto.delete = function (id) {
      if (this.name === 'outbox' && id === 'race')
        this.transaction.addEventListener(
          'complete',
          () => {
            recovering = true;
          },
          true,
        );
      return remove.call(this, id);
    };
    for (const method of ['get', 'getAll']) {
      const read = proto[method];
      proto[method] = function (...args) {
        const request = read.apply(this, args);
        if (recovering && this.name === 'shared') {
          recovering = false;
          const tx = this.transaction.db.transaction(['shared', 'kv'], 'readwrite');
          const file = tx.objectStore('shared').get('race');
          file.onsuccess = () => {
            if (file.result) tx.objectStore('kv').put(999, 'share-owner:race');
          };
          tx.oncomplete = () => {
            globalThis.claimed = !!file.result;
          };
        }
        return request;
      };
    }
  });
  await again(L);
  await L.waitForFunction(() => globalThis.claimed !== undefined);
  await untilNoNotes();
  const { claimed, owner } = await L.evaluate(async () => ({
    claimed: globalThis.claimed,
    owner: (await (await ferry()).waitingShares()).find((share) => share.id === 'race')?.account,
  }));
  assert.equal(owner, claimed ? 999 : undefined);
  passed++;
});

test('a tab opening behind a pending write cannot revive a file removed in the first tab', async () => {
  await L.setInputFiles('#picker', files('Two.txt'));
  await untilStored(L, 'outbox', 1);
  await hold('outbox');
  await L.evaluate(async () => {
    const { db } = await ferry();
    const [item] = await db.all('outbox');
    db.put('outbox', item).catch(() => {});
  });
  await isAsked('put outbox Two.txt');
  const second = await L.context().newPage();
  try {
    await second.addInitScript(() => {
      const { getAll } = IDBObjectStore.prototype;
      IDBObjectStore.prototype.getAll = function (...args) {
        if (this.name === 'outbox') globalThis.readStarted = true;
        return getAll.apply(this, args);
      };
    });
    await second.goto(server.base, { waitUntil: 'domcontentloaded' });
    await second.waitForFunction(() => globalThis.readStarted);
    await L.getByRole('button', { name: 'Remove Two.txt' }).click();
    assert.equal((await notes()).length, 1);
    await release();
    await ready(second);
    await untilStored(second, 'outbox', 0);
    assert.equal(await sent(second).count(), 0);
    await P.locator('#arrivals li').waitFor({ state: 'detached' });
  } finally {
    await release();
    await second.close();
  }
  passed++;
});

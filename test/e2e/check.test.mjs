// Comparing a file that has arrived with the original: what is stored, resumed, damaged, interrupted or slow.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ACCOUNT_CHANNEL, BLOCK } from '../../public/constants.js';
import { PHONE, pairingCode, ready, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const TESTS = 33;
const DISK = readFileSync(new URL('../../public/disk.js', import.meta.url), 'utf8');
let server;
let browsers;
let L; // the laptop's page. It sends.
let P; // the phone's page. It receives.
let passed = 0;
/** Runs in the phone's disk worker from the next transfer on, before anything else. */
let inWorker = '';

before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  const laptop = await browsers.device('laptop', { serviceWorkers: 'block' });
  // Without a service worker the test can supply the worker's file.
  const phone = await browsers.device('phone', { ...PHONE, serviceWorkers: 'block' });
  await phone.context.route('**/disk.js', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: inWorker + DISK }),
  );
  await phone.context.addInitScript(() => {
    // Storage that fails, or takes long, for the records of files with something in them. Also after a reload.
    const { put } = IDBObjectStore.prototype;
    globalThis.states = [];
    globalThis.waits = 0; // how often something was held up in this page
    IDBObjectStore.prototype.put = function (value, ...key) {
      const request = put.call(this, value, ...key);
      if (this.name !== 'inbox') return request;
      globalThis.states.push(value.state);
      const { on, slow } = JSON.parse(localStorage.breaks ?? '{}');
      const isMeant =
        on === 'all' ||
        on === value.state ||
        (on === 'second' && value.isSecondTry) ||
        (on === 'start' && value.state === 'moving' && !value.isSecondTry);
      if (!isMeant) return request;
      if (!slow) this.transaction.abort();
      const until = Date.now() + slow;
      const goOn = () => {
        if (Date.now() < until && !globalThis.isOpen) this.get('nothing').onsuccess = goOn;
      };
      if (slow) {
        globalThis.waits++;
        goOn();
      }
      return request;
    };
    // Removing from a store takes until the page is told to go on: 'inbox', or 'kv' for who is signed in.
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (key) {
      const request = remove.call(this, key);
      const goOn = () => {
        if (!globalThis.isOpen) this.get('nothing').onsuccess = goOn;
      };
      if (globalThis.slowRemoval?.includes(this.name) && (this.name === 'inbox' || key === 'account')) goOn();
      return request;
    };
    IDBTransaction.prototype.commit = () => {}; // or `goOn` couldn't keep it open
    globalThis.unreadable = 0; // so many times
    const { getFile } = FileSystemFileHandle.prototype;
    FileSystemFileHandle.prototype.getFile = async function () {
      if (globalThis.unreadable-- > 0) throw new DOMException('Not now', 'NotReadableError');
      if (JSON.parse(localStorage.breaks ?? '{}').on === 'read' && !globalThis.isOpen) {
        globalThis.waits++;
        while (!globalThis.isOpen) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return getFile.call(this);
    };
  });
  await laptop.context.addInitScript(() => {
    // What really goes over the connection: bytes of files, without the messages in between.
    globalThis.bytes = 0;
    globalThis.reads = 0;
    const { send } = RTCDataChannel.prototype;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data !== 'string') {
        globalThis.bytes += data.byteLength;
        localStorage.total = Number(localStorage.total ?? 0) + data.byteLength; // also counts through a reload
        if (localStorage.isWrong) {
          data = data.slice();
          data[0] ^= 1;
        }
      }
      return send.call(this, globalThis.change?.(data) ?? data);
    };
    // To the other device this page is one of version 1.5 then.
    const { send: tell } = WebSocket.prototype;
    WebSocket.prototype.send = function (data) {
      return tell.call(this, localStorage.isOld ? data.replace('"protocol":4', '"protocol":3') : data);
    };
    const { arrayBuffer } = Blob.prototype;
    Blob.prototype.arrayBuffer = function () {
      globalThis.reads++;
      return arrayBuffer.call(this);
    };
  });
  for (const context of [laptop.context, phone.context])
    await context.addInitScript(() => {
      // Pages that were told to be impatient give up after 1.5 seconds of silence instead of 20.
      const { setTimeout } = globalThis;
      globalThis.sockets = [];
      globalThis.WebSocket = class extends WebSocket {
        constructor(...args) {
          super(...args);
          globalThis.sockets.push(this);
        }
      };
      globalThis.setTimeout = (run, ms, ...rest) =>
        setTimeout(run, ms === 20_000 && globalThis.isImpatient ? 1500 : ms, ...rest);
    });
  [L, P] = [laptop.page, phone.page];
  for (const page of [L, P]) page.setDefaultTimeout(25_000);
  await L.goto(server.base);
  await signIn(L);
  await ready(L);
  await P.goto(`${server.base}/#pair=${await pairingCode(L)}`);
  await signIn(P);
  await ready(P);
  await L.locator('#status', { hasText: 'online' }).waitFor();
});
after(async () => {
  await browsers?.stop(passed < TESTS);
  await server?.stop();
});

const sha = (data) => createHash('sha256').update(data).digest('hex');
/** A file of its own on the laptop, offered to the phone. */
async function offer(name, size) {
  const path = join(browsers.dir, name);
  const data = randomBytes(size);
  writeFileSync(path, data);
  await L.setInputFiles('#picker', path);
  await P.getByRole('button', { name: `Download ${name}` }).waitFor();
  return data;
}
const arrival = (name) => P.locator('#arrivals li', { hasText: name });
const start = (name) => P.getByRole('button', { name: `Download ${name}` }).click();
const checking = async (name) => {
  await arrival(name).locator('.detail', { hasText: 'Checking…' }).waitFor();
  await L.locator('#sent .detail', { hasText: 'Checking…' }).waitFor();
};
const arrived = async (name) => {
  await arrival(name).locator('.detail', { hasText: 'in your downloads' }).waitFor();
  await arrival(name).locator('.verified', { hasText: 'Verified — identical to the original' }).waitFor();
  const sent = L.locator('#sent li', { hasText: name });
  await sent.locator('.detail', { hasText: 'delivered to Android phone' }).waitFor();
  await sent.locator('.verified', { hasText: 'Verified' }).waitFor();
};
const moved = () => L.evaluate(() => globalThis.bytes);
const openAgain = async (page) => {
  await page.reload();
  await ready(page);
};
/** What is in the phone's private folder. */
const stored = () =>
  P.evaluate(async () => {
    const { folder, openFolder } = await ferry();
    const sizes = [];
    for await (const handle of (await openFolder(folder)).values()) {
      const file = await handle.getFile().catch((error) => {
        if (error.name !== 'NotFoundError') throw error; // that one was deleted after it was listed
      });
      if (file) sizes.push(file.size);
    }
    return sizes;
  });
/** Nothing is left, or not for long: what still holds a file can take a moment to let go of it. */
async function nothingStored() {
  let sizes;
  for (let i = 0; i < 30; i++) {
    sizes = await stored();
    if (!sizes.length) return;
    await P.waitForTimeout(100);
  }
  assert.deepEqual(sizes, []);
}
/** As if an earlier transfer had left this on the phone. Ferry goes on by itself when it opens again. */
async function leave(offered, data, more = {}) {
  await P.evaluate(
    async ([{ from, item, peer }, base64, more]) => {
      const { db, folder, openFolder } = await ferry();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const storeAs = crypto.randomUUID();
      const file = await (await openFolder(folder)).getFileHandle(storeAs, { create: true });
      const out = await file.createWritable();
      await out.write(bytes);
      await out.close();
      const entry = { id: `${peer}:${item.id}`, peer, from, item, state: 'moving', storeAs, at: Date.now() };
      await db.put('inbox', { ...entry, have: bytes.length, ...more });
    },
    [offered, data.toString('base64'), more],
  );
}
/** The offer as the phone knows it, to make a stored record from. */
const remember = (name) =>
  L.evaluate(async (name) => {
    const { db } = await ferry();
    const item = (await db.all('outbox')).find((item) => item.name === name);
    const { id, size, type, at } = item;
    return { peer: await db.get('kv', 'deviceId'), from: 'Laptop', item: { id, name, size, type, at } };
  }, name);
async function interrupted(name, data, more) {
  await leave(await remember(name), data, more);
  await L.evaluate(() => {
    globalThis.bytes = 0;
  });
  const download = P.waitForEvent('download');
  download.catch(() => {});
  await openAgain(P);
  return { download }; // not the promise itself, or this would wait for it
}
const contentOf = async (download) => sha(readFileSync(await (await download).path()));
const removeAll = async () => {
  const remove = L.locator('#sent').getByRole('button', { name: /^Remove/ });
  for (let n = await remove.count(); n > 0; n--) await remove.first().click();
  const clear = P.locator('#arrivals').getByRole('button', { name: /^Clear/ });
  for (let n = await clear.count(); n > 0; n--) {
    await clear.first().click();
    await P.waitForFunction((n) => document.querySelectorAll('#arrivals [aria-label^="Clear"]').length < n, n);
  }
  await P.locator('#arrivals li').first().waitFor({ state: 'detached' });
};

test('both devices say that a file is identical, also later, and the original is read only once', async () => {
  const data = await offer('Normal.bin', 3 * BLOCK + 12_345);
  await L.evaluate(() => {
    globalThis.reads = 0;
  });
  const [download] = await Promise.all([P.waitForEvent('download'), start('Normal.bin')]);
  await arrived('Normal.bin');
  assert.equal(await contentOf(download), sha(data));
  assert.equal(await moved(), data.length);
  assert.equal(await L.evaluate(() => globalThis.reads), 4);
  await Promise.all([openAgain(L), openAgain(P)]);
  await arrived('Normal.bin');
  for (const page of [L, P]) {
    const { width, height } = page.viewportSize();
    await page.setViewportSize({ width: 320, height });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    if (process.env.SHOTS)
      await page.screenshot({ path: join(process.env.SHOTS, `checked-${page === L ? 'laptop' : 'phone'}.png`) });
    await page.setViewportSize({ width, height });
  }
  await removeAll();
  passed++;
});

test('an empty file and a text are compared too, and a text says nothing about it', async () => {
  await offer('Empty.txt', 0);
  await start('Empty.txt');
  await arrived('Empty.txt');
  await L.getByRole('button', { name: 'Send text or a link' }).click();
  await L.locator('#text-dialog textarea').fill('Milk and bread');
  await L.locator('#text-dialog textarea').press('Control+Enter');
  await P.locator('#arrivals li.text', { hasText: 'Milk and bread' }).waitFor();
  await L.locator('#sent .detail', { hasText: /^Text, delivered to Android phone$/ }).waitFor();
  const records = await P.evaluate(async () => (await (await ferry()).db.all('inbox')).map((entry) => entry.isChecked));
  assert.deepEqual(records, [true, true]);
  assert.equal(await P.getByText('Identical').count(), 1);
  await removeAll();
  passed++;
});

test('a file that continues inside a block, at its border or at the end is compared as a whole', async () => {
  for (const [name, have] of [
    ['Inside.bin', BLOCK + 70_001],
    ['Border.bin', 2 * BLOCK],
    ['All here.bin', 3 * BLOCK + 5],
  ]) {
    const data = await offer(name, 3 * BLOCK + 5);
    const { download } = await interrupted(name, data.subarray(0, have));
    assert.equal(await contentOf(download), sha(data), name);
    await arrived(name);
    assert.equal(await moved(), data.length - have, `${name}: only the rest moves`);
    await removeAll();
  }
  passed++;
});

test('what is kept from another original, or was damaged in storage, is fetched again from the start', async () => {
  for (const [name, change] of [
    ['Edited.bin', () => randomBytes(BLOCK + 9)], // the same size, other content
    [
      'One bit.bin',
      (data) => {
        const copy = Buffer.from(data);
        copy[BLOCK + 3] ^= 1;
        return copy;
      },
    ],
  ]) {
    const data = await offer(name, 2 * BLOCK + 9);
    const kept = change(data);
    const { download } = await interrupted(name, kept);
    await P.locator('#toast', { hasText: `${name} did not arrive as it was. Ferry gets it once more.` }).waitFor();
    assert.equal(await contentOf(download), sha(data), name);
    await arrived(name);
    assert.equal(await moved(), data.length - kept.length + data.length);
    assert.deepEqual(await stored(), [data.length], 'the damaged copy is gone');
    await removeAll();
  }
  passed++;
});

const details = async (page) => {
  if (!(await page.locator('#trouble').evaluate((node) => node.open)))
    await page.getByText('Connection details').click();
};
/** It failed twice: nothing was saved, both say so, and it can be tried again. */
async function failsTwice(name, data) {
  let downloads = 0;
  const count = () => downloads++;
  P.on('download', count);
  await L.evaluate(() => {
    globalThis.bytes = 0;
  });
  await start(name);
  const problem = 'What arrived was not identical to the original, twice. Nothing was saved. You can try again.';
  await arrival(name).locator('.detail.problem', { hasText: problem }).waitFor();
  assert.equal(await moved(), 2 * data.length, 'twice, and not again');
  for (const page of [L, P]) {
    await details(page);
    await page
      .locator('#connections .problem', { hasText: 'What arrived was not identical to the original.' })
      .waitFor();
  }
  await P.waitForTimeout(1500);
  assert.equal(await moved(), 2 * data.length);
  assert.equal(downloads, 0);
  await nothingStored();
  assert.equal(await L.locator('.verified').count(), 0);
  assert.equal(await P.locator('.verified').count(), 0);
  P.off('download', count);
}

test('a file that is stored wrongly twice is not saved, and can be tried again', async () => {
  const data = await offer('Broken disk.bin', BLOCK + 100);
  inWorker = `
    const { write } = FileSystemSyncAccessHandle.prototype;
    FileSystemSyncAccessHandle.prototype.write = function (bytes, place) {
      if (place.at === 0) bytes[7] ^= 1;
      return write.call(this, bytes, place);
    };`;
  await failsTwice('Broken disk.bin', data);
  const report = await P.evaluate(async () => {
    let text;
    navigator.clipboard.writeText = async (words) => {
      text = words;
    };
    [...document.querySelectorAll('button')].find((button) => button.textContent === 'Copy details').click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    return text;
  });
  assert.match(report, /Last result: failed, transfer/);
  assert.match(report, /Problem: What arrived was not identical to the original/);
  assert.doesNotMatch(report, /Broken|\.bin/);
  inWorker = '';
  const [download] = await Promise.all([
    P.waitForEvent('download'),
    arrival('Broken disk.bin').getByRole('button', { name: 'Try again' }).click(),
  ]);
  assert.equal(await contentOf(download), sha(data));
  await arrived('Broken disk.bin');
  await removeAll();
  passed++;
});

const wrongPrint = (yes) =>
  L.evaluate((yes) => {
    globalThis.change = yes
      ? (data) => (typeof data === 'string' && data.startsWith('{"print"') ? JSON.stringify({ print: 'wrong' }) : data)
      : null;
  }, yes);
/** Both pages have met again, and the phone has seen the list. */
async function meetAgain() {
  await openAgain(P);
  await P.locator('#status', { hasText: 'online' }).waitFor();
  await offer(`Met ${Math.random()}.txt`, 1);
}
/** How often the phone has asked for a file, by the laptop's count of connections it answered. */
const countAnswers = () =>
  L.evaluate(() => {
    const isCounting = globalThis.answers !== undefined;
    globalThis.answers = 0;
    if (isCounting) return;
    globalThis.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) {
        super(...args);
        globalThis.answers++;
      }
    };
  });
const answers = () => L.evaluate(() => globalThis.answers);

test('what was wrong twice stays stopped after a reload, until someone tries again', async () => {
  const data = await offer('Always wrong.bin', 5000);
  await countAnswers();
  await wrongPrint(true);
  await failsTwice('Always wrong.bin', data);
  const failed = arrival('Always wrong.bin').locator('.problem', { hasText: 'not identical to the original, twice' });
  for (let i = 0; i < 2; i++) {
    await meetAgain();
    await failed.waitFor();
    assert.equal(await answers(), 2);
    await nothingStored();
  }
  // It may be wrong twice again.
  const again = arrival('Always wrong.bin').getByRole('button', { name: 'Try again' });
  await again.click();
  await failed.waitFor({ state: 'detached' });
  await failed.waitFor();
  assert.equal(await answers(), 4);
  // Asked for while the other device is away: it is remembered, and goes on when that is back.
  await L.goto('about:blank');
  await P.locator('#status', { hasText: 'No other device is open' }).waitFor();
  await again.click();
  await arrival('Always wrong.bin').locator('.detail', { hasText: 'Continues when' }).waitFor();
  await openAgain(P);
  await arrival('Always wrong.bin').locator('.detail', { hasText: 'Continues when' }).waitFor();
  const download = P.waitForEvent('download');
  await L.goto(server.base);
  assert.equal(await contentOf(download), sha(data));
  await arrived('Always wrong.bin');
  await removeAll();
  passed++;
});

test('a text that was wrong twice stays stopped too, and can be cancelled or withdrawn', async () => {
  await countAnswers();
  await wrongPrint(true);
  const failed = P.locator('#arrivals .problem', { hasText: 'not identical to the original, twice' });
  const send = async () => {
    await L.getByRole('button', { name: 'Send text or a link' }).click();
    await L.locator('#text').fill('Never right');
    await L.locator('#text').press('Control+Enter');
    await failed.waitFor();
  };
  await send();
  await meetAgain();
  await failed.waitFor();
  assert.equal(await answers(), 2);
  assert.equal(await P.getByText('Never right').count(), 0);
  await L.locator('#sent li', { hasText: 'Never right' })
    .getByRole('button', { name: /^Remove/ })
    .click();
  await failed.waitFor({ state: 'detached' });

  const data = await offer('Cancelled.bin', 100);
  await start('Cancelled.bin');
  await failed.waitFor();
  await meetAgain();
  await wrongPrint(false);
  await arrival('Cancelled.bin')
    .getByRole('button', { name: /^Cancel/ })
    .click();
  const [download] = await Promise.all([P.waitForEvent('download'), start('Cancelled.bin')]);
  assert.equal(await contentOf(download), sha(data));
  await removeAll();
  passed++;
});

test('a reload right after the first mismatch leaves exactly one more try', async () => {
  const data = await offer('Once more.bin', 5000);
  const earlier = await moved();
  await countAnswers();
  await wrongPrint(true);
  // The phone loses the server at the moment it has compared, so the second try can't begin.
  await P.evaluate(() => {
    const { send } = RTCDataChannel.prototype;
    RTCDataChannel.prototype.send = function (message) {
      send.call(this, message);
      if (!message.includes('"same"')) return;
      globalThis.WebSocket = class extends EventTarget {}; // no way back in this page
      for (const socket of globalThis.sockets) {
        socket.onclose?.({ code: 1006 }); // now, and not a little later
        socket.close();
      }
    };
  });
  await start('Once more.bin');
  await arrival('Once more.bin').locator('.detail', { hasText: 'Continues when' }).waitFor();
  assert.equal(await answers(), 1);
  await openAgain(P);
  await arrival('Once more.bin').locator('.problem', { hasText: 'not identical to the original, twice' }).waitFor();
  assert.equal(await answers(), 2);
  assert.equal((await moved()) - earlier, 2 * data.length);
  await wrongPrint(false);
  await removeAllFailed();
  passed++;
});

test('messages that come after the comparison change nothing and cause no error', async () => {
  for (const isRight of [true, false]) {
    const name = `Late ${isRight}.bin`;
    const data = await offer(name, 5000);
    await wrongPrint(!isRight);
    await L.evaluate(() => {
      const { send, close } = {
        send: RTCDataChannel.prototype.send,
        close: RTCPeerConnection.prototype.close,
      };
      globalThis.late = 0;
      RTCPeerConnection.prototype.close = function () {
        setTimeout(() => close.call(this), 700);
      };
      RTCDataChannel.prototype.send = function (message) {
        send.call(this, message);
        if (typeof message !== 'string' || !message.includes('"print"')) return;
        for (let ms = 5; ms < 500; ms += 5)
          setTimeout(() => {
            if (this.readyState !== 'open') return;
            for (const more of ['{"here":true}', '{"busy":true}', '{"print":"x"}', '{"end":true}', 'nonsense'])
              send.call(this, more);
            // Only when the phone has compared, as it would count as part of the file before.
            if (ms > 300) send.call(this, new Uint8Array(10));
            globalThis.late++;
          }, ms);
      };
      globalThis.onTime = () => {
        RTCDataChannel.prototype.send = send;
        RTCPeerConnection.prototype.close = close;
      };
    });
    await start(name);
    if (isRight) await arrived(name);
    else await arrival(name).locator('.problem', { hasText: 'not identical to the original, twice' }).waitFor();
    await P.waitForTimeout(800);
    assert.ok((await L.evaluate(() => globalThis.late)) > 20);
    assert.deepEqual(browsers.problems, []);
    assert.deepEqual(await stored(), isRight ? [data.length] : []);
    await L.evaluate(() => globalThis.onTime());
    await wrongPrint(false);
    if (isRight) await removeAll();
    else await removeAllFailed();
  }
  passed++;
});

/** Storing a record fails, or takes `slow` ms: 'failed', 'saved', 'second' (its second try) or 'all'. */
const breaks = (on, slow = 0) =>
  P.evaluate(
    (what) => {
      localStorage.breaks = JSON.stringify(what);
    },
    { on, slow },
  );
/** No byte of a file moves, also not a little later. */
async function movesNothing(action) {
  const earlier = await moved();
  await action();
  await P.waitForTimeout(700);
  assert.equal(await moved(), earlier);
}
const twice = (name) =>
  arrival(name).locator('.problem', { hasText: 'not identical to the original, twice' }).waitFor();
const unstored = (name) => arrival(name).locator('.problem', { hasText: "couldn't store what Ferry has to" }).waitFor();
const tryAgain = (name) => arrival(name).getByRole('button', { name: 'Try again' }).click();

test('a second wrong copy that can not be noted is kept, and only compared after a reload', async () => {
  const name = 'Not noted.bin';
  const data = await offer(name, 5000);
  let downloads = 0;
  const count = () => downloads++;
  P.on('download', count);
  await countAnswers();
  await wrongPrint(true);
  await breaks('failed');
  const earlier = await moved();
  await start(name);
  await twice(name);
  assert.equal((await moved()) - earlier, 2 * data.length);
  for (const broken of ['failed', 'failed', 'all']) {
    await breaks(broken);
    await movesNothing(async () => {
      await meetAgain();
      await (broken === 'all' ? unstored : twice)(name);
    });
    assert.deepEqual(await stored(), [data.length], 'the copy is what tells that it was wrong');
  }
  // Nothing starts without a record, also when someone asks.
  await movesNothing(async () => {
    await tryAgain(name);
    await unstored(name);
  });
  await breaks(null);
  await movesNothing(async () => {
    await meetAgain();
    await twice(name);
  });
  await nothingStored();
  const before = await answers();
  await meetAgain();
  await twice(name);
  assert.equal(await answers(), before, 'now it is stored');

  // Try again in the page that could not store it: two whole tries, and the kept copy goes.
  await breaks('failed');
  await tryAgain(name);
  await arrival(name).locator('.problem').waitFor({ state: 'detached' });
  await twice(name);
  assert.deepEqual(await stored(), [data.length]);
  await breaks(null);
  const then = await moved();
  await tryAgain(name);
  await arrival(name).locator('.problem').waitFor({ state: 'detached' });
  await twice(name);
  assert.equal((await moved()) - then, 2 * data.length);
  await nothingStored();
  assert.equal(downloads, 0);
  P.off('download', count);
  await wrongPrint(false);
  await removeAll();
  passed++;
});

test('a first wrong copy that can not be noted starts no second try before it is', async () => {
  const name = 'First not noted.bin';
  const data = await offer(name, 5000);
  await wrongPrint(true);
  await breaks('second');
  const earlier = await moved();
  const once = arrival(name).locator('.problem', { hasText: "couldn't store that" });
  await start(name);
  await once.waitFor();
  assert.equal((await moved()) - earlier, data.length);
  assert.deepEqual(await stored(), [data.length]);
  await movesNothing(async () => {
    await meetAgain();
    await once.waitFor();
  });
  await breaks(null);
  await meetAgain();
  await twice(name);
  assert.equal((await moved()) - earlier, 2 * data.length);
  await nothingStored();
  // The same, and then Try again with a sender that is right.
  await breaks('second');
  await tryAgain(name);
  await once.waitFor();
  await breaks(null);
  await wrongPrint(false);
  const then = await moved();
  const [download] = await Promise.all([P.waitForEvent('download'), tryAgain(name)]);
  assert.equal(await contentOf(download), sha(data));
  assert.equal((await moved()) - then, data.length);
  await arrived(name);
  assert.deepEqual(await stored(), [data.length]);
  await removeAll();
  passed++;
});

test('a download that can not be stored says so, and moves no byte twice', async () => {
  const name = 'No record.bin';
  const data = await offer(name, 5000);
  await breaks('all');
  await movesNothing(async () => {
    await start(name);
    await unstored(name);
  });
  // Everything arrives and is right, but that can't be stored.
  await breaks('saved');
  await tryAgain(name);
  await arrival(name).locator('.problem', { hasText: "couldn't save the file" }).waitFor();
  await breaks(null);
  await movesNothing(async () => {
    const [download] = await Promise.all([P.waitForEvent('download'), tryAgain(name)]);
    assert.equal(await contentOf(download), sha(data));
  });
  await arrived(name);
  await removeAll();
  passed++;
});

test('signing out while a wrong copy is being noted finishes that first, but never waits for ever', async () => {
  await countAnswers();
  await wrongPrint(true);
  /** Signed in again, with what the phone had. */
  const back = async () => {
    await P.goto(server.base);
    await signIn(P);
    await ready(P);
    await P.locator('#status', { hasText: 'online' }).waitFor();
  };
  for (const [name, slow, isOther] of [
    ['Slow.bin', 1500],
    ['Other tab.bin', 1500, true],
    ['Endless.bin', 1e9],
  ]) {
    await offer(name, 5000);
    await breaks('failed', slow);
    const earlier = await answers();
    await start(name);
    await L.locator('#connections .problem', { hasText: 'not identical' }).waitFor({ state: 'attached' });
    await L.waitForFunction((n) => globalThis.answers === n, earlier + 2);
    await L.locator('#sent .way').waitFor({ state: 'detached' });
    if (isOther) {
      const other = await P.context().newPage();
      await other.goto(`${server.base}/manifest.webmanifest`);
      await other.evaluate(async (channel) => {
        const { deviceDb } = await import('/store.js');
        const id = await deviceDb.get('kv', 'account');
        await fetch(`/auth/logout?account=${id}`, { method: 'POST' });
        await deviceDb.remove('kv', 'account');
        new BroadcastChannel(channel).postMessage(null);
      }, ACCOUNT_CHANNEL);
      await P.locator('#view-stopped').waitFor();
      await other.close();
      await P.waitForTimeout(2000);
    } else {
      const at = Date.now();
      await signOut(P);
      assert.ok(Date.now() - at < 8000, 'signing out does not hang');
    }
    await breaks(null);
    await movesNothing(async () => {
      await back();
      await twice(name);
    });
    await nothingStored();
    if (slow < 1e9) assert.equal(await answers(), earlier + 2, 'nothing is compared again');
    await removeAllFailed();
  }
  await wrongPrint(false);
  assert.deepEqual(browsers.problems, []);
  passed++;
});

/** What the laptop is from now on: its files arrive damaged, or it has the version before this one. */
const laptopIs = (what) =>
  L.evaluate(({ isWrong, isOld }) => {
    localStorage.isWrong = isWrong ? 'yes' : '';
    localStorage.isOld = isOld ? 'yes' : '';
  }, what);
const total = () => L.evaluate(() => Number(localStorage.total ?? 0));
const both = () => Promise.all([L, P].map((page) => page.locator('#status', { hasText: 'online' }).waitFor()));
const isWaiting = (name) => arrival(name).getByText('has an older Ferry now, which can’t check this file').waitFor();
const records = () => P.evaluate(async () => (await ferry()).db.all('inbox'));
/** Everything the phone's browser was given to download. */
function watchDownloads() {
  const got = [];
  const add = (download) => got.push(download);
  P.on('download', add);
  return { got, stop: () => P.off('download', add) };
}

test('a copy that has to be compared is never taken from a device that can not compare', async () => {
  const downloads = watchDownloads();
  // All of a wrong copy, whose record says that nothing is here.
  const name = 'Downgraded.bin';
  const data = await offer(name, 50_000);
  await laptopIs({ isWrong: true });
  await breaks('failed');
  await start(name);
  await twice(name);
  assert.deepEqual(await stored(), [data.length]);
  await breaks(null);
  // Version 1.5 on the phone would not know this copy, and begin again.
  const [record] = await records();
  assert.equal(record.storeAs, undefined);
  assert.equal(record.mustCheck, true);
  await laptopIs({ isWrong: true, isOld: true });
  await openAgain(L);
  const before = await total();
  for (let i = 0; i < 2; i++) {
    await openAgain(P);
    await both();
    await P.waitForTimeout(700);
    assert.equal(downloads.got.length, 0, 'the wrong copy is not handed over');
    await isWaiting(name);
  }
  assert.equal(await total(), before);
  assert.deepEqual(await stored(), [data.length]);
  // It goes on by itself when the other device can compare again.
  await laptopIs({ isWrong: true });
  await openAgain(L);
  await twice(name);
  assert.equal(await total(), before);
  await nothingStored();
  // Someone asks for it once more, and nothing of it is here: then it is honest to take it without a check.
  await laptopIs({ isOld: true });
  await openAgain(L);
  await both();
  assert.equal(downloads.got.length, 0);
  const [download] = await Promise.all([P.waitForEvent('download'), tryAgain(name)]);
  assert.equal(await contentOf(download), sha(data));
  await arrival(name).getByText('Not verified. The other device has an older Ferry.').waitFor();
  await removeAll();

  // A part, begun with a check. Cancel, and it can be had without one.
  await laptopIs({});
  await openAgain(L);
  await both();
  const part = await offer('Part.bin', 50_000);
  await leave(await remember('Part.bin'), randomBytes(20_000), { mustCheck: true });
  await laptopIs({ isOld: true });
  await Promise.all([openAgain(L), openAgain(P)]);
  await isWaiting('Part.bin');
  await arrival('Part.bin')
    .getByRole('button', { name: /^Cancel/ })
    .click();
  const [fresh] = await Promise.all([P.waitForEvent('download'), start('Part.bin')]);
  assert.equal(await contentOf(fresh), sha(part));
  downloads.stop();
  await removeAll();
  await laptopIs({});
  await openAgain(L);
  await both();
  passed++;
});

test('a device that signs out sends and receives nothing more, also while something is being stored', async () => {
  // The phone offers a file, and still has to store that another one was wrong.
  const path = join(browsers.dir, 'Offered.bin');
  writeFileSync(path, randomBytes(1000));
  await P.setInputFiles('#picker', path);
  const offered = L.locator('#arrivals li', { hasText: 'Offered.bin' });
  await offered.getByRole('button', { name: 'Download' }).waitFor();
  await offer('Wrong.bin', 5000);
  await laptopIs({ isWrong: true });
  await breaks('failed', 1e9);
  await start('Wrong.bin');
  await P.waitForFunction(() => globalThis.waits === 1);
  await P.evaluate(() => {
    globalThis.sent = 0;
    const { send } = WebSocket.prototype;
    WebSocket.prototype.send = function (data) {
      globalThis.sent++;
      return send.call(this, data);
    };
  });
  await P.getByRole('button', { name: 'Devices', exact: true }).click();
  await Promise.all([
    P.waitForResponse((response) => response.url().includes('/auth/logout')),
    P.getByRole('button', { name: 'Sign out' }).click(),
  ]);
  await offered.getByText('Open Ferry there to download.').waitFor({ timeout: 1500 }); // it can't be asked any more
  await P.getByRole('heading', { name: 'Signing out…' }).waitFor({ timeout: 1000 });
  const open = await P.evaluate(() => {
    globalThis.sent = 0;
    return globalThis.sockets.filter((socket) => socket.readyState < WebSocket.CLOSING).length;
  });
  assert.equal(open, 0);
  await P.waitForTimeout(500);
  assert.equal(await P.evaluate(() => globalThis.sent), 0);
  await P.getByRole('link', { name: 'Sign in with GitHub' }).waitFor();
  await breaks(null);
  await signIn(P);
  await ready(P);
  await twice('Wrong.bin');
  await laptopIs({});
  await P.locator('#sent')
    .getByRole('button', { name: /^Remove/ })
    .click();
  await removeAll();
  passed++;
});

test('Try again gives two whole tries, also when a complete copy is here that nobody has judged', async () => {
  const name = 'Judged again.bin';
  const data = await offer(name, 50_000);
  await laptopIs({ isWrong: true });
  await breaks('failed');
  await start(name);
  await twice(name);
  await breaks('all');
  await meetAgain();
  await unstored(name);
  await breaks(null);
  const before = await total();
  await arrival(name).getByRole('button', { name: 'Try again' }).dblclick();
  await twice(name);
  assert.equal((await total()) - before, 2 * data.length);
  await nothingStored();
  await laptopIs({});
  await removeAll();
  passed++;
});

test('Try again waits when it can not tell what is here, so that no try is lost', async () => {
  const name = 'Unreadable.bin';
  const data = await offer(name, 50_000);
  await laptopIs({ isWrong: true });
  /** A complete wrong copy is here, and after a reload nobody knows that it is wrong. */
  const keepCopy = async (begin) => {
    await breaks('failed');
    await begin(name);
    await arrival(name).locator('.problem').waitFor({ state: 'detached' });
    await twice(name);
    await breaks('all');
    await meetAgain();
    await unstored(name);
    await breaks(null);
    assert.deepEqual(await stored(), [data.length]);
  };
  await keepCopy(start);
  const fails = (times) =>
    P.evaluate((times) => {
      globalThis.unreadable = times;
    }, times);
  await fails(100);
  await movesNothing(async () => {
    await tryAgain(name);
    await arrival(name).locator('.problem', { hasText: "What is already here can't be read right now" }).waitFor();
  });
  assert.equal((await P.evaluate(() => globalThis.states)).includes('paused'), false, 'nothing is noted either');
  await fails(1);
  const before = await total();
  await tryAgain(name);
  await arrival(name).locator('.problem').waitFor({ state: 'detached' });
  await twice(name);
  assert.equal((await total()) - before, 2 * data.length);
  await nothingStored();
  // Cancelled while it is still trying to read.
  await keepCopy(tryAgain);
  await fails(100);
  await movesNothing(async () => {
    await tryAgain(name);
    await P.waitForFunction(() => globalThis.unreadable < 100);
    await arrival(name)
      .getByRole('button', { name: /^Cancel/ })
      .click();
    await P.waitForTimeout(1500);
    await fails(0);
  });
  assert.deepEqual(await records(), []);
  await nothingStored();
  await P.getByRole('button', { name: `Download ${name}` }).waitFor();
  await laptopIs({});
  await removeAll();
  passed++;
});

test('a cancelled file is only offered again if the other device still offers it', async () => {
  const name = 'Withdrawn.bin';
  for (const meanwhile of ['withdrawn', 'nothing', 'listed again']) {
    const data = await offer(name, 50_000);
    await holdPrints();
    await start(name);
    await checking(name);
    await P.evaluate(() => {
      globalThis.isOpen = false;
      globalThis.slowRemoval = ['inbox'];
    });
    await arrival(name)
      .getByRole('button', { name: /^Cancel/ })
      .click();
    await P.waitForTimeout(500); // it is being removed now
    if (meanwhile === 'withdrawn') {
      await L.locator('#sent')
        .getByRole('button', { name: /^Remove/ })
        .click();
    }
    if (meanwhile === 'listed again') await offer('Something else.txt', 1);
    await P.waitForTimeout(300);
    await P.evaluate(() => {
      globalThis.isOpen = true;
    });
    await P.waitForTimeout(500);
    assert.equal(await P.getByRole('button', { name: `Download ${name}` }).count(), meanwhile === 'withdrawn' ? 0 : 1);
    assert.deepEqual(await records(), []);
    await nothingStored();
    if (meanwhile !== 'withdrawn') {
      await L.evaluate(() => {
        globalThis.holds = [];
        for (const release of globalThis.held) release();
      });
      const [download] = await Promise.all([P.waitForEvent('download'), start(name)]);
      assert.equal(await contentOf(download), sha(data));
      await arrived(name);
    }
    await L.evaluate(() => {
      globalThis.holds = [];
    });
    if (await L.locator('#sent li').count()) await removeAll();
    assert.equal(await P.locator('#arrivals li').count(), 0);
    await Promise.all([openAgain(L), openAgain(P)]);
    await both();
  }
  passed++;
});

test('a copy that is still in use when it has to go is deleted as soon as that is possible', async () => {
  const name = 'In use.bin';
  await P.evaluate(() => {
    // What the browser says while a worker has the file open.
    const { removeEntry } = FileSystemDirectoryHandle.prototype;
    FileSystemDirectoryHandle.prototype.removeEntry = async function (...args) {
      if (globalThis.isInUse) throw new DOMException('In use', 'NoModificationAllowedError');
      return removeEntry.apply(this, args);
    };
  });
  const use = (yes) =>
    P.evaluate((yes) => {
      globalThis.isInUse = yes;
    }, yes);
  await holdPrints();
  for (const event of ['withdraw', 'cancel', 'close']) {
    await offer(name, 50_000);
    await use(true);
    await start(name);
    await checking(name);
    if (event === 'withdraw') {
      await L.getByRole('button', { name: `Remove ${name}` }).click();
      await arrival(name).waitFor({ state: 'detached' });
    } else {
      await arrival(name)
        .getByRole('button', { name: /^Cancel/ })
        .click();
      // It is on offer again at once, and doesn't wait for the old copy.
      await P.getByRole('button', { name: `Download ${name}` }).waitFor({ timeout: 1500 });
    }
    await P.waitForTimeout(500);
    assert.deepEqual(await stored(), [50_000], 'still in use');
    assert.deepEqual(await records(), []);
    if (event === 'close') await openAgain(P);
    else await use(false);
    await nothingStored();
    if (event !== 'withdraw') await L.getByRole('button', { name: `Remove ${name}` }).click();
    await P.locator('#arrivals li').waitFor({ state: 'detached' });
  }
  await openAgain(L);
  await both();
  passed++;
});

test('signing out takes three seconds at most, whatever is slow', async () => {
  await offer('Slow twice.bin', 5000);
  await laptopIs({ isWrong: true });
  await breaks('failed', 1e9);
  await start('Slow twice.bin');
  await P.waitForFunction(() => globalThis.waits === 1);
  await P.evaluate(() => {
    globalThis.slowRemoval = ['kv'];
  });
  await P.getByRole('button', { name: 'Devices', exact: true }).click();
  await Promise.all([
    P.waitForResponse((response) => response.url().includes('/auth/logout')),
    P.getByRole('button', { name: 'Sign out' }).click(),
  ]);
  const at = Date.now();
  await P.getByRole('link', { name: 'Sign in with GitHub' }).waitFor();
  const took = Date.now() - at;
  assert.ok(took > 2500 && took < 4500, `${took} ms`);
  await breaks(null);
  await signIn(P);
  await ready(P);
  await twice('Slow twice.bin');
  await laptopIs({});
  await removeAll();
  passed++;
});

test('Download all begins each file as one that is new', async () => {
  const names = ['One.bin', 'Two.bin', 'Three.bin'];
  for (const name of names) await offer(name, 1000);
  await P.evaluate(() => {
    globalThis.states = [];
  });
  await P.getByRole('button', { name: 'Download all' }).click();
  for (const name of names) await arrived(name);
  assert.deepEqual(await P.evaluate(() => globalThis.states), [
    'moving',
    'saved',
    'moving',
    'saved',
    'moving',
    'saved',
  ]);
  await removeAll();
  passed++;
});

/* ---------- every interruption at every point where a download waits for something ---------- */
const SIZE = 5000;
const EVENTS = {
  cancel: (name) =>
    arrival(name)
      .getByRole('button', { name: /^Cancel/ })
      .click(),
  withdraw: async (name) => {
    await L.locator('#sent')
      .getByRole('button', { name: /^Remove/ })
      .click();
    await arrival(name).waitFor({ state: 'detached' });
  },
  'sign out': async () => {
    await P.getByRole('button', { name: 'Devices', exact: true }).click();
    await P.getByRole('button', { name: 'Sign out' }).click();
    await P.getByRole('heading', { name: 'Signing out…' })
      .or(P.getByRole('link', { name: 'Sign in with GitHub' }))
      .waitFor();
  },
  'sign out in another tab': async () => {
    await P.evaluate((channel) => {
      // As seen by this page. A BroadcastChannel doesn't hear itself, but this is another one.
      new BroadcastChannel(channel).postMessage(null);
    }, ACCOUNT_CHANNEL);
    await P.locator('#view-stopped').waitFor();
  },
  reload: () => P.reload(),
  'an older version there': async (_, isWrong) => {
    await laptopIs({ isWrong, isOld: true });
    await openAgain(L);
    await both();
  },
};
/** Where it waits, what makes it wait there, and whether that is about a wrong copy, a right one, or both. */
const POINTS = [
  ['before the first byte', 'start', [true, false]],
  ['during the check', 'check', [true, false]],
  ['storing that it is wrong', 'second', [true]],
  ['storing that it is wrong again', 'failed', [true]],
  ['reading it for the download', 'read', [false]],
  ['storing that it is right', 'saved', [false]],
];
async function interrupt(event, on, isWrong) {
  const name = 'Table.bin';
  const data = await offer(name, SIZE);
  await laptopIs({ isWrong });
  const before = await total();
  const downloads = watchDownloads();
  if (on === 'check') {
    await holdPrints();
    await start(name);
    await L.waitForFunction(() => globalThis.held.length === 1);
  } else {
    await breaks(on, 1e9);
    await start(name);
    await P.waitForFunction(() => globalThis.waits === 1);
  }
  await EVENTS[event](name, isWrong);
  await Promise.all([
    P.evaluate(() => {
      localStorage.breaks = '{}';
      globalThis.isOpen = true;
    }),
    L.evaluate(() => {
      globalThis.holds = [];
      for (const release of globalThis.held ?? []) release();
    }),
  ]).catch(() => {}); // the page can be on its way to another one
  const delivered = L.locator('#sent').getByText('delivered to');
  const isGone = event === 'cancel' || event === 'withdraw';
  if (isGone) {
    await P.waitForTimeout(600);
    assert.equal(downloads.got.length, 0, 'nothing is downloaded');
    assert.equal(await delivered.count(), 0, 'and nothing is said to have arrived');
    assert.deepEqual(await records(), []);
    await nothingStored();
    if (event === 'cancel') await P.getByRole('button', { name: `Download ${name}` }).waitFor();
  } else {
    if (event.startsWith('sign out')) {
      if (event === 'sign out') {
        await P.getByRole('link', { name: 'Sign in with GitHub' }).waitFor();
        await signIn(P);
      } else {
        await P.waitForTimeout(100);
        assert.equal(downloads.got.length, 0);
        await P.reload();
      }
    }
    await ready(P);
    await breaks(null); // if that page was leaving
    if (event.startsWith('an older')) {
      await P.waitForTimeout(300);
      if (isWrong) assert.equal(downloads.got.length, 0);
      await laptopIs({ isWrong });
      await openAgain(L);
    }
    await both();
    // Signed out or closed before it was even noted: then it is still on offer.
    const offered = P.getByRole('button', { name: `Download ${name}` });
    if (on === 'start') {
      await P.waitForTimeout(300);
      if (await offered.count()) await offered.click();
    }
    // In the end it is what it would have been without an interruption.
    if (isWrong) await twice(name);
    else {
      await arrived(name);
      assert.equal(downloads.got.length, 1, 'downloaded once');
      assert.equal(await contentOf(downloads.got[0]), sha(data));
    }
    assert.deepEqual(await stored(), isWrong ? [] : [SIZE]);
  }
  if (isWrong) assert.equal(downloads.got.length, 0, 'a wrong copy never gets out');
  assert.ok((await total()) - before <= (isWrong ? 2 : 1) * SIZE, 'no byte moves more often than it has to');
  downloads.stop();
  // Start the next one with nothing left, in new pages.
  await laptopIs({});
  const remove = L.locator('#sent').getByRole('button', { name: /^Remove/ });
  if (await remove.count()) await remove.click();
  const clear = P.locator('#arrivals').getByRole('button', { name: /^Clear/ });
  if (await clear.count()) await clear.click();
  await P.locator('#arrivals li').waitFor({ state: 'detached' });
  await Promise.all([openAgain(L), openAgain(P)]);
  await both();
}
for (const isWrong of [true, false])
  test(`a ${isWrong ? 'wrong' : 'right'} copy keeps every promise, whenever it is interrupted`, async (t) => {
    let done = 0;
    let count = 0;
    for (const [where, on, copies] of POINTS)
      if (copies.includes(isWrong))
        for (const event of Object.keys(EVENTS)) {
          assert.equal(done, count++, 'after a failure the rest would only fail too');
          await t.test(`${where}: ${event}`, async () => {
            await interrupt(event, on, isWrong);
            done++;
          });
        }
    assert.deepEqual(browsers.problems, []);
    if (done === count) passed++;
  });

/** The laptop's fingerprints wait: of a 'block', or the one at the 'end'. */
const holdPrints = () =>
  L.evaluate(() => {
    const { digest } = SubtleCrypto.prototype;
    globalThis.held = [];
    SubtleCrypto.prototype.digest = async function (name, bytes) {
      const result = digest.call(this, name, bytes);
      const what = bytes.byteLength > 1000 ? 'block' : 'end';
      if (globalThis.holds.includes(what))
        await new Promise((release) => {
          globalThis.held.push(release);
        });
      return result;
    };
    globalThis.holds = ['end'];
  });

test('a device is no longer said to be moving when only a replaced transfer is still ending', async () => {
  const data = await offer('Replaced.bin', 50_000);
  await holdPrints();
  await details(L);
  const result = L.locator('#connections dd').last();
  await start('Replaced.bin');
  await checking('Replaced.bin');
  await L.waitForTimeout(1200);
  assert.equal(await result.textContent(), 'Moving now');
  await arrival('Replaced.bin')
    .getByRole('button', { name: /^Cancel/ })
    .click();
  await L.evaluate(() => {
    globalThis.holds = [];
  });
  const [download] = await Promise.all([P.waitForEvent('download'), start('Replaced.bin')]);
  assert.equal(await contentOf(download), sha(data));
  await arrived('Replaced.bin');
  await L.waitForTimeout(1200);
  assert.match(await result.textContent(), /^Direct connection worked/);
  // Another file to the same device still counts, also when the old one ends.
  await L.evaluate(() => {
    globalThis.holds = ['end'];
  });
  await offer('Another.bin', 50_000);
  await start('Another.bin');
  await checking('Another.bin');
  await L.waitForTimeout(1200);
  await L.evaluate(() => globalThis.held[0]());
  await L.waitForTimeout(300);
  assert.equal(await result.textContent(), 'Moving now');
  await Promise.all([P.waitForEvent('download'), L.evaluate(() => globalThis.held[1]())]);
  await arrived('Another.bin');
  assert.match(await result.textContent(), /^Direct connection worked/);
  await removeAll();
  await openAgain(L);
  passed++;
});

test('an older transfer of the same file that is still ending does not change what the new one shows', async () => {
  const data = await offer('Again.bin', 50_000);
  await holdPrints();
  const hold = (...what) =>
    L.evaluate((what) => {
      globalThis.holds = what;
    }, what);
  const release = (n) => L.evaluate((n) => globalThis.held[n](), n);
  const isHeld = (n) => L.waitForFunction((n) => globalThis.held.length === n, n);
  const shows = L.locator('#sent .detail');
  await start('Again.bin');
  await checking('Again.bin');
  await isHeld(1);
  await arrival('Again.bin')
    .getByRole('button', { name: /^Cancel/ })
    .click();
  // The new one is still at the bytes, and the old one at its check.
  await hold('block', 'end');
  await start('Again.bin');
  await isHeld(2);
  await L.waitForTimeout(1200); // the page looks at the connection once a second
  assert.equal(await shows.textContent(), '50 kB of 50 kB');
  // Now the new one is at its check, and the old one ends.
  await release(1);
  await isHeld(3);
  await checking('Again.bin');
  await release(0);
  await L.waitForTimeout(1200);
  assert.equal(await shows.textContent(), 'Checking…');
  const download = P.waitForEvent('download');
  await release(2);
  assert.equal(await contentOf(download), sha(data));
  await arrived('Again.bin');
  await details(L);
  assert.match(await L.locator('#connections dd').last().textContent(), /^Direct connection worked/);
  await removeAll();
  await openAgain(L);
  passed++;
});

test('a fingerprint that makes no sense never counts as the right one', async () => {
  for (const print of [5, null, '', { toString: 1 }]) {
    const name = `Nonsense ${JSON.stringify(print)?.length}.bin`;
    const data = await offer(name, 1000);
    await L.evaluate((print) => {
      globalThis.change = (data) =>
        typeof data === 'string' && 'print' in JSON.parse(data) ? JSON.stringify({ print }) : data;
    }, print);
    await failsTwice(name, data);
    await L.evaluate(() => {
      globalThis.change = null;
    });
    await removeAllFailed();
  }
  passed++;
});
async function removeAllFailed() {
  const remove = L.locator('#sent').getByRole('button', { name: /^Remove/ });
  await remove.first().click();
  await P.locator('#arrivals li').first().waitFor({ state: 'detached' });
}

test('the second try is remembered through a reload, so it can never go on for ever', async () => {
  const data = await offer('Remembered.bin', BLOCK + 1);
  await interrupted('Remembered.bin', randomBytes(data.length), { isSecondTry: true });
  await arrival('Remembered.bin').locator('.problem', { hasText: 'not identical to the original, twice' }).waitFor();
  assert.equal(await moved(), 0);
  await removeAllFailed();
  passed++;
});

test('an original that can no longer be read for the check is said to have changed', async () => {
  const data = await offer('Moved away.bin', BLOCK + 1);
  await L.evaluate(() => {
    const { arrayBuffer } = Blob.prototype;
    Blob.prototype.arrayBuffer = async () => {
      Blob.prototype.arrayBuffer = arrayBuffer;
      throw new DOMException('', 'NotReadableError');
    };
  });
  await interrupted('Moved away.bin', data);
  await arrival('Moved away.bin').locator('.problem', { hasText: 'The file was changed or moved' }).waitFor();
  assert.equal(await moved(), 0);
  await nothingStored();
  await removeAllFailed();
  passed++;
});

const HOLD = 'SubtleCrypto.prototype.digest = () => new Promise(() => {});';

test('a page that closes during the check only checks when it opens again', async () => {
  const data = await offer('Closed.bin', 2 * BLOCK);
  inWorker = HOLD;
  await start('Closed.bin');
  await checking('Closed.bin');
  await L.evaluate(() => {
    globalThis.bytes = 0;
  });
  inWorker = '';
  const download = P.waitForEvent('download');
  await openAgain(P);
  assert.equal(await contentOf(download), sha(data));
  await arrived('Closed.bin');
  assert.equal(await moved(), 0);
  await removeAll();
  passed++;
});

test('either device can stop during the check, and it works again afterwards', async () => {
  const data = await offer('Stopped.bin', 2 * BLOCK);
  inWorker = HOLD;
  await start('Stopped.bin');
  await checking('Stopped.bin');
  await arrival('Stopped.bin')
    .getByRole('button', { name: /^Cancel/ })
    .click();
  await P.getByRole('button', { name: 'Download Stopped.bin' }).waitFor();
  await L.locator('#sent .way').waitFor({ state: 'detached' });
  await nothingStored();

  await start('Stopped.bin');
  await checking('Stopped.bin');
  await L.getByRole('button', { name: 'Remove Stopped.bin' }).click();
  await arrival('Stopped.bin').waitFor({ state: 'detached' });

  inWorker = '';
  const again = await offer('Stopped.bin', data.length);
  const [download] = await Promise.all([P.waitForEvent('download'), start('Stopped.bin')]);
  assert.equal(await contentOf(download), sha(again));
  await arrived('Stopped.bin');
  await removeAll();
  passed++;
});

test('a slow check on either side takes its time, but silence ends it', async () => {
  const setImpatient = (yes) =>
    Promise.all(
      [L, P].map((page) =>
        page.evaluate((yes) => {
          globalThis.isImpatient = yes;
        }, yes),
      ),
    );
  const SLOW = `{
    const { digest } = SubtleCrypto.prototype;
    SubtleCrypto.prototype.digest = async function (...args) {
      const result = digest.apply(this, args);
      await new Promise((resolve) => setTimeout(resolve, 350));
      return result;
    };
  }`;
  await offer('Slow phone.bin', 12 * BLOCK);
  await setImpatient(true);
  inWorker = SLOW;
  let started = Date.now();
  await start('Slow phone.bin');
  await arrived('Slow phone.bin');
  assert.ok(Date.now() - started > 4000);
  inWorker = '';

  // The laptop has to hash everything at the end, as it has not sent any of it.
  const data = await offer('Slow laptop.bin', 12 * BLOCK);
  await L.evaluate(SLOW);
  await P.context().addInitScript(() => {
    globalThis.isImpatient = true;
  });
  started = Date.now();
  await interrupted('Slow laptop.bin', data);
  await arrived('Slow laptop.bin');
  assert.ok(Date.now() - started > 4000);
  assert.equal(await moved(), 0);
  await openAgain(L);
  await setImpatient(true);

  await offer('Silent.bin', BLOCK);
  inWorker = HOLD;
  await start('Silent.bin');
  await arrival('Silent.bin').locator('.problem', { hasText: 'The connection kept dropping' }).waitFor();
  // Both wait equally long. The first to give up says so, and the other one sees the connection end.
  await Promise.any(
    [L, P].map(async (page) => {
      await details(page);
      await page.locator('#connections .problem', { hasText: 'then nothing came through' }).waitFor({ timeout: 5000 });
    }),
  );
  inWorker = '';
  await arrival('Silent.bin').getByRole('button', { name: 'Try again' }).click();
  await arrived('Silent.bin');
  await removeAll();
  passed++;
});

test('a confirmation that was missed comes again, and says whether the file was compared', async () => {
  for (const [name, more, there, here] of [
    ['Missed.bin', { isChecked: true }, '✓ Verified', '✓ Verified — identical to the original'],
    ['Older.bin', {}, 'Not verified'], // on the phone nothing: not known, and not a failure
  ]) {
    const data = await offer(name, 10);
    await interrupted(name, data, { state: 'saved', ...more });
    await L.locator('#sent .detail', { hasText: /delivered to Android phone$/ }).waitFor();
    assert.deepEqual(await L.locator('#sent .proof').allTextContents(), [there]);
    await arrival(name).locator('.detail', { hasText: 'in your downloads' }).waitFor();
    assert.deepEqual(await arrival(name).locator('.proof').allTextContents(), here ? [here] : []);
    await removeAll();
  }
  passed++;
});

test('signing out during the check ends it, without an error in any browser', async () => {
  await offer('Signed out.bin', 2 * BLOCK);
  inWorker = HOLD;
  await start('Signed out.bin');
  await checking('Signed out.bin');
  await signOut(P);
  await L.locator('#sent .way').waitFor({ state: 'detached' });
  assert.equal(await L.locator('.verified').count(), 0);
  assert.equal(await P.locator('.verified').count(), 0);
  assert.deepEqual(browsers.problems, []);
  passed++;
});

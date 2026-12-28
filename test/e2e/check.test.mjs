// Comparing a file that has arrived with the original: what is stored, resumed, damaged, interrupted or slow.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ACCOUNT_CHANNEL, BLOCK } from '../../public/constants.js';
import { PHONE, pairingCode, ready, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const TESTS = 23;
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
    IDBObjectStore.prototype.put = function (value, ...key) {
      const request = put.call(this, value, ...key);
      const { on, slow } = JSON.parse(localStorage.breaks ?? '{}');
      if (
        this.name !== 'inbox' ||
        !on ||
        (on !== 'all' && value.state !== on && !(on === 'second' && value.isSecondTry))
      )
        return request;
      if (!slow) this.transaction.abort();
      const until = Date.now() + slow;
      const goOn = () => {
        if (Date.now() < until) this.get('nothing').onsuccess = goOn;
      };
      if (slow) goOn();
      return request;
    };
  });
  await laptop.context.addInitScript(() => {
    // What really goes over the connection: bytes of files, without the messages in between.
    globalThis.bytes = 0;
    globalThis.reads = 0;
    const { send } = RTCDataChannel.prototype;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data !== 'string') globalThis.bytes += data.byteLength;
      return send.call(this, globalThis.change?.(data) ?? data);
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
  await L.locator('#status', { hasText: 'connected' }).waitFor();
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
  await arrival(name).locator('.detail', { hasText: 'in your downloads. Identical to the original.' }).waitFor();
  await L.locator('#sent li', { hasText: name }).getByText('delivered to Android phone (checked)').waitFor();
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
    for await (const file of (await openFolder(folder)).values()) sizes.push((await file.getFile()).size);
    return sizes;
  });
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
  for (let n = await clear.count(); n > 0; n--) await clear.first().click();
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
  assert.deepEqual(await stored(), []);
  assert.equal(await L.getByText('(checked)').count(), 0);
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
  await P.locator('#status', { hasText: 'connected' }).waitFor();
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
    assert.deepEqual(await stored(), []);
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
  assert.deepEqual(await stored(), []);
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
  assert.deepEqual(await stored(), []);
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
  assert.deepEqual(await stored(), []);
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
    await P.locator('#status', { hasText: 'connected' }).waitFor();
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
    assert.deepEqual(await stored(), []);
    if (slow < 1e9) assert.equal(await answers(), earlier + 2, 'nothing is compared again');
    await removeAllFailed();
  }
  await wrongPrint(false);
  assert.deepEqual(browsers.problems, []);
  passed++;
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
  assert.match(await result.textContent(), /worked$/);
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
  assert.match(await result.textContent(), /worked$/);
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
  assert.match(await L.locator('#connections dd').last().textContent(), /worked$/);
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
  assert.deepEqual(await stored(), []);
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
  assert.deepEqual(await stored(), []);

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
  for (const [name, more, text] of [
    ['Missed.bin', { isChecked: true }, /delivered to Android phone \(checked\)$/],
    ['Older.bin', {}, /delivered to Android phone$/],
  ]) {
    const data = await offer(name, 10);
    await interrupted(name, data, { state: 'saved', ...more });
    await L.locator('#sent .detail', { hasText: text }).waitFor();
    await arrival(name).locator('.detail', { hasText: 'in your downloads' }).waitFor();
    assert.equal(await arrival(name).getByText('Identical').count(), more.isChecked ? 1 : 0);
    assert.equal(await arrival(name).getByText('Not checked').count(), 0, 'not known, and not a failure');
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
  assert.equal(await L.getByText('(checked)').count(), 0);
  assert.deepEqual(browsers.problems, []);
  passed++;
});

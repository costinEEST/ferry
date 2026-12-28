// Comparing a file that has arrived with the original: what is stored, resumed, damaged, interrupted or slow.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BLOCK } from '../../public/constants.js';
import { PHONE, pairingCode, ready, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { startServer } from '../helpers/server.mjs';

const TESTS = 13;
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

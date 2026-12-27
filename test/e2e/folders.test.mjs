// Folders: dropped or chosen, zipped in the browser, sent like a file. The archives are opened with `unzip`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { PHONE, pairingCode, ready, signIn, signOut, startBrowsers, waitForProgress } from '../helpers/browser.mjs';
import { connect, OWNER, startServer } from '../helpers/server.mjs';

let server;
let browsers;
let laptop;
let phone;
let keyId;
let passed = 0;
before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  laptop = await browsers.device('laptop');
  laptop.page.setDefaultTimeout(12_000); // so that a failure says what it was waiting for
  await laptop.page.goto(server.base);
  await signIn(laptop.page);
  await ready(laptop.page);
  const code = await pairingCode(laptop.page);
  keyId = await laptop.page.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).id);
  phone = await browsers.device('phone', PHONE);
  await phone.page.goto(`${server.base}/#pair=${code}`);
  await signIn(phone.page);
  await ready(phone.page);
  await laptop.page.locator('#status', { hasText: 'connected' }).waitFor();
});
after(async () => {
  await browsers?.stop(passed < 11);
  await server?.stop();
});

const shot = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
};
/** A folder on this computer: { 'in/a.txt': 'words', 'empty/': null }. Returns its path. */
function folderOf(name, files) {
  const root = join(mkdtempSync(join(browsers.dir, 'folder-')), name);
  mkdirSync(root);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) mkdirSync(join(root, path), { recursive: true });
    else {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  }
  return root;
}
/** Takes no space on this computer, and long enough to do something meanwhile. */
function slowFolder(name) {
  const root = folderOf(name, { 'large.bin': '' });
  truncateSync(join(root, 'large.bin'), 3e9);
  return root;
}
/** A real drop, as the system does it. */
async function drop(page, paths) {
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await cdp.send('Input.dispatchDragEvent', { type, x: 200, y: 400, data });
  await cdp.detach();
}
const row = (page, name) => page.locator('#preparing li', { hasText: name });
const sentRow = (page, name) => page.locator('#sent li', { hasText: name });
/** The files in this account's private folder. */
const stored = (page) =>
  page.evaluate(async () => {
    const { folder, openFolder } = await ferry();
    const names = [];
    for await (const name of (await openFolder(folder)).keys()) names.push(name);
    return names;
  });
async function untilStored(page, n) {
  for (let i = 0; i < 100 && (await stored(page)).length !== n; i++) await page.waitForTimeout(50);
  assert.equal((await stored(page)).length, n);
}
async function download(page, name) {
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    page
      .getByRole('button', { name: `Download ${name}` })
      .first()
      .click(),
  ]);
  assert.equal(file.suggestedFilename(), name);
  return file.path();
}
function unzip(archive) {
  execFileSync('unzip', ['-tqq', archive]);
  const to = mkdtempSync(join(browsers.dir, 'unzipped-'));
  execFileSync('unzip', ['-qq', archive, '-d', to]);
  return to;
}
const tree = (root) =>
  readdirSync(root, { recursive: true })
    .map((path) => path.normalize('NFC'))
    .sort();
async function tidy() {
  for (const { page } of [laptop, phone])
    while (await page.locator('#sent li, #preparing li').count())
      await page
        .locator('#send')
        .getByRole('button', { name: /^(Remove|Cancel) / })
        .first()
        .click();
  await untilStored(laptop.page, 0);
}
/** Send only to a third device from now on. Returns how the phone's owner removes it. */
async function chooseTablet(page) {
  const tablet = await connect(server.base, OWNER);
  tablet.send({ type: 'hello', id: 'tablet-0001', name: 'Tablet', kind: 'mobile', keyId, protocol: 2 });
  await tablet.next((m) => m.devices?.some((d) => d.id === 'tablet-0001' && d.online));
  await page.locator('.target', { hasText: 'Tablet' }).click();
  const other = await connect(server.base, OWNER);
  other.send({ type: 'hello', id: 'other-00001', name: 'Other', kind: 'desktop', keyId, protocol: 2 });
  return () => {
    other.send({ type: 'forget', id: 'tablet-0001' });
    other.send({ type: 'forget', id: 'other-00001' });
  };
}
/** Stop right before the archive is made, until `goOn()`. */
const pause = (page) =>
  page.evaluate(() => {
    const real = navigator.storage.estimate;
    const gate = new Promise((resolve) => {
      globalThis.goOn = resolve;
    });
    navigator.storage.estimate = async function () {
      await gate;
      navigator.storage.estimate = real;
      return real.call(this);
    };
  });
const goOn = (page) => page.evaluate(() => globalThis.goOn());

test('a dropped folder arrives as an archive with everything in it, and a file next to it as a file', async () => {
  const photo = randomBytes(300_000);
  const root = folderOf('Vacanță 2026', {
    'notes.txt': 'words '.repeat(10_000),
    'empty.txt': '',
    'gol/': null,
    'poze/in/photo.jpg': photo,
    'poze/日本 🏔.txt': 'x',
  });
  const date = new Date('2021-03-04T05:06:08Z');
  utimesSync(join(root, 'notes.txt'), date, date);
  const single = join(dirname(root), 'single.txt');
  writeFileSync(single, 'on its own');
  await drop(laptop.page, [root, single]);
  await phone.page.getByRole('button', { name: 'Download single.txt' }).waitFor();
  await phone.page.getByRole('button', { name: 'Download Vacanță 2026.zip' }).waitFor();
  assert.equal((await stored(laptop.page)).length, 1);
  const [record] = await laptop.page.evaluate(async () =>
    (await (await ferry()).db.all('outbox')).filter((item) => item.storeAs),
  );
  assert.ok(record.size > 300_000 && record.size < 310_000, 'the words are compressed, the photo is not');
  assert.equal(record.file, null, 'the database holds no second copy');

  await laptop.page.reload();
  await sentRow(laptop.page, 'Vacanță 2026.zip').waitFor();
  await laptop.page.locator('#status', { hasText: 'connected' }).waitFor();
  const archive = await download(phone.page, 'Vacanță 2026.zip');
  const out = join(unzip(archive), 'Vacanță 2026');
  assert.deepEqual(tree(out), tree(root));
  assert.deepEqual(readFileSync(join(out, 'poze/in/photo.jpg')), photo);
  assert.equal(readFileSync(join(out, 'notes.txt'), 'utf8'), 'words '.repeat(10_000));
  assert.equal(statSync(join(out, 'notes.txt')).mtimeMs, date.getTime());
  const listing = execFileSync('unzip', ['-v', archive], { encoding: 'utf8' });
  assert.match(listing, /Stored.*photo\.jpg/);
  assert.match(listing, /Defl.*notes\.txt/);
  await sentRow(laptop.page, 'Vacanță 2026.zip').filter({ hasText: 'delivered to' }).waitFor();
  await tidy();
  passed++;
});

test('a folder can be chosen, in both ways that browsers have', async () => {
  const { page } = laptop;
  await page.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Chosen', { create: true });
    await dir.getDirectoryHandle('empty', { create: true });
    const file = await (await dir.getFileHandle('a.txt', { create: true })).createWritable();
    await file.write('chosen');
    await file.close();
    window.showDirectoryPicker = async () => {
      throw new DOMException('Cancelled', 'AbortError');
    };
  });
  const choose = page.getByRole('button', { name: 'Choose a folder' });
  await choose.click();
  assert.doesNotMatch(
    await page.locator('#toast').textContent(),
    /did not open/,
    'closing the window is not a problem',
  );
  await page.evaluate(() => {
    window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Chosen');
  });
  await choose.click();
  assert.deepEqual(tree(unzip(await download(phone.page, 'Chosen.zip'))), ['Chosen', 'Chosen/a.txt', 'Chosen/empty']);

  await page.evaluate(() => {
    window.showDirectoryPicker = undefined;
  });
  const root = folderOf('Older way', { 'in/a.txt': '1', 'b.txt': '2' });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
  await chooser.setFiles(root);
  assert.deepEqual(tree(unzip(await download(phone.page, 'Older way.zip'))), [
    'Older way',
    'Older way/b.txt',
    'Older way/in',
    'Older way/in/a.txt',
  ]);
  await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('Chosen', { recursive: true }));
  await tidy();
  await page.reload();
  await ready(page);
  passed++;
});

test('a folder that is cut off on the way continues, and arrives whole', async () => {
  const content = randomBytes(80e6);
  await drop(laptop.page, [folderOf('Large', { 'data.bin': content })]);
  await phone.page.getByRole('button', { name: 'Download Large.zip' }).click({ timeout: 60_000 });
  await waitForProgress(phone.page, 25);
  await phone.close();
  phone = await browsers.device('phone', PHONE);
  const downloading = phone.page.waitForEvent('download', { timeout: 60_000 });
  await phone.page.goto(server.base);
  const out = unzip(await (await downloading).path());
  assert.ok(readFileSync(join(out, 'Large/data.bin')).equals(content));
  await tidy();
  passed++;
});

test('progress is shown, other things can be sent meanwhile, and Cancel leaves nothing behind', async () => {
  const { page } = laptop;
  await drop(page, [slowFolder('First'), folderOf('Second', { a: '1' })]);
  await row(page, 'First.zip')
    .filter({ hasText: /Preparing for all devices: \d.* of 3\.0 GB/ })
    .waitFor();
  await row(page, 'Second.zip').filter({ hasText: 'Waits for the folder before it' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#preparing progress').value > 0.03);
  assert.match(await page.locator('#keep-open').textContent(), /while the folder is prepared/);
  await page.setInputFiles('#picker', [{ name: 'quick.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
  await phone.page.getByRole('button', { name: 'Download quick.txt' }).waitFor();
  if (process.env.SHOTS) {
    for (const [name, width] of [
      ['folder-desktop', 1200],
      ['folder-phone', 390],
    ]) {
      await page.setViewportSize({ width, height: 844 });
      await page.locator('#sent').scrollIntoViewIfNeeded();
      await shot(page, name);
    }
    await page.setViewportSize({ width: 1200, height: 820 });
  }
  assert.ok(await row(page, 'First.zip').isVisible());
  assert.equal(await phone.page.getByText('First.zip').count(), 0, 'not offered before it is ready');
  await page.getByRole('button', { name: 'Cancel First.zip' }).click();
  await phone.page.getByRole('button', { name: 'Download Second.zip' }).waitFor();
  await untilStored(page, 1);
  assert.equal(await phone.page.getByText('First.zip').count(), 0);
  await tidy();
  passed++;
});

test('closing the page while a folder is prepared leaves nothing behind', async () => {
  const { page } = laptop;
  await drop(page, [slowFolder('Closed')]);
  await page.waitForFunction(() => document.querySelector('#preparing progress')?.value > 0.01);
  assert.equal((await stored(page)).length, 1);
  page.once('dialog', (dialog) => dialog.accept()); // the browser asks first
  await page.reload();
  await ready(page);
  await untilStored(page, 0);
  assert.equal(await page.locator('#preparing li, #sent li').count(), 0);
  passed++;
});

test('a folder goes only where the page said, and waits when that device was removed', async () => {
  const { page } = laptop;
  const removeTablet = await chooseTablet(page);
  await pause(page);
  // One after the other: Chrome itself renames the second one when both are in one drop.
  await drop(page, [folderOf('Private', { a: '1' })]);
  await drop(page, [folderOf('Private', { b: '2' })]);
  await row(page, 'Private.zip').nth(1).waitFor();
  removeTablet();
  await page.getByText('Tablet was removed. Choose where to send.').waitFor();
  await page.locator('.target', { hasText: 'All devices' }).click(); // for what comes after, not for these
  await goOn(page);
  await page.locator('#shares-text', { hasText: 'Private.zip and Private.zip' }).waitFor();
  assert.ok(await page.locator('#send-shares').isDisabled());
  assert.equal(await phone.page.getByText('Private.zip').count(), 0);
  await untilStored(page, 2);
  await page.reload();
  await page.locator('#shares-text', { hasText: 'Private.zip and Private.zip' }).waitFor();
  await page.locator('#status', { hasText: 'connected' }).waitFor();
  assert.ok(await page.locator('#send-shares').isDisabled());
  await untilStored(page, 2);
  await page.locator('.target', { hasText: 'All devices' }).click();
  await page.locator('#send-shares').click();
  await phone.page.getByRole('button', { name: 'Download Private.zip' }).nth(1).waitFor();
  assert.deepEqual(tree(unzip(await download(phone.page, 'Private.zip')))[0], 'Private');
  await tidy();
  passed++;
});

test('what waits can be discarded, and its archive goes too', async () => {
  const { page } = laptop;
  const removeTablet = await chooseTablet(page);
  await pause(page);
  await drop(page, [folderOf('Unwanted', { a: '1' })]);
  removeTablet();
  await page.getByText('Tablet was removed. Choose where to send.').waitFor();
  await goOn(page);
  await page.locator('#shares-text', { hasText: 'Unwanted.zip' }).waitFor();
  await page.getByRole('button', { name: 'Discard' }).click();
  await untilStored(page, 0);
  await page.reload();
  await ready(page);
  passed++;
});

test('signing out stops the folder, and nothing of it is offered or kept', async () => {
  const { page } = laptop;
  await drop(page, [slowFolder('Signed out')]);
  await page.waitForFunction(() => document.querySelector('#preparing progress')?.value > 0.01);
  // Another page of this browser says that someone else is signed in now.
  await page.evaluate(async () => {
    const { ACCOUNT_CHANNEL } = await import('/constants.js');
    new BroadcastChannel(ACCOUNT_CHANNEL).postMessage(77);
  });
  await page.locator('#view-app').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#preparing').textContent(), '');
  await untilStored(page, 0);
  await page.reload();
  await ready(page);

  await pause(page);
  await drop(page, [folderOf('Signed out', { a: '1' })]);
  await row(page, 'Signed out.zip').waitFor();
  page.on('dialog', (dialog) => dialog.accept());
  await signOut(page);
  page.removeAllListeners('dialog');
  await signIn(page);
  await ready(page);
  await untilStored(page, 0);
  assert.equal(await page.locator('#sent li, #preparing li').count(), 0);
  assert.equal(await phone.page.getByText('Signed out.zip').count(), 0);
  passed++;
});

test('a folder that cannot be complete is not sent, and the page says which file it was', async () => {
  const { page } = laptop;
  const problem = (name, text) => row(page, name).filter({ hasText: text }).waitFor();
  const changing = folderOf('Changing', { 'a.txt': 'before', 'in/b.txt': 'before' });
  await pause(page);
  await drop(page, [changing]);
  await row(page, 'Changing.zip').waitFor();
  await page.waitForTimeout(300);
  writeFileSync(join(changing, 'in/b.txt'), 'something else, and longer');
  await goOn(page);
  await problem('Changing.zip', '“Changing/in/b.txt” changed or disappeared');
  await shot(page, 'folder-problem');

  const locked = folderOf('Locked', { 'a.txt': 'x', 'secret.txt': 'x' });
  chmodSync(join(locked, 'secret.txt'), 0);
  await drop(page, [locked]);
  await problem('Locked.zip', '“Locked/secret.txt”');

  await page.evaluate(() => {
    const real = navigator.storage.estimate;
    navigator.storage.estimate = async () => {
      navigator.storage.estimate = real;
      return { quota: 2e9, usage: 1e9 };
    };
  });
  await drop(page, [slowFolder('Too large')]);
  await problem('Too large.zip', /needs up to 3\.0 GB of space in this browser, and there is 1\.0 GB/);

  // The space runs out midway, although the browser had said there was enough.
  await page.evaluate(() => {
    navigator.storage.estimate = async () => ({ quota: 1e12, usage: 0 });
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: server.base, quotaSize: 20e6 });
  await drop(page, [folderOf('No room', { 'data.bin': randomBytes(60e6) })]);
  await problem('No room.zip', 'ran out of space');
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: server.base });
  assert.equal(
    await phone.page.locator('#arrivals .name', { hasText: /Changing|Locked|Too large|No room/ }).count(),
    0,
  );
  await untilStored(page, 0);
  await tidy();
  await page.reload();
  await ready(page);
  passed++;
});

test('a folder has its place in the list, and its archive goes after a day', async () => {
  const { page } = laptop;
  const files = (n) =>
    Array.from({ length: n }, (_, i) => ({ name: `f${i}.txt`, mimeType: 'text/plain', buffer: Buffer.from('x') }));
  await page.setInputFiles('#picker', files(98));
  await page.locator('#sent li').nth(97).waitFor();
  await pause(page);
  await drop(page, [folderOf('Place', { a: '1' })]);
  await row(page, 'Place.zip').waitFor();
  await page.setInputFiles('#picker', files(2));
  await page.getByText('Only 1 file of 2 added').waitFor();
  await drop(page, [folderOf('No place', { a: '1' })]);
  await page.getByText('Remove some, then add the folder again').waitFor();
  await goOn(page);
  await sentRow(page, 'Place.zip').first().waitFor();
  assert.equal(await page.locator('#sent li').count(), 100);
  await untilStored(page, 1);
  await page.evaluate(() => {
    const real = Date.now;
    Date.now = () => real() + 25 * 3600_000;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#sent li').first().waitFor({ state: 'detached' });
  await untilStored(page, 0);
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

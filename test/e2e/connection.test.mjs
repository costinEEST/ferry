// How the devices are connected: the line under a transfer, the details, testing a connection, and what goes wrong.
import assert from 'node:assert/strict';
import { truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PHONE, pairingCode, ready, signIn, startBrowsers } from '../helpers/browser.mjs';
import { connect, OWNER, startServer } from '../helpers/server.mjs';

let server;
let browsers;
let laptop;
let phone;
let keyId;
let passed = 0;
async function openPhone() {
  phone = await browsers.device('phone', PHONE);
  phone.page.setDefaultTimeout(25_000);
  await phone.page.goto(server.base);
}
before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  laptop = await browsers.device('laptop');
  laptop.page.setDefaultTimeout(25_000);
  await laptop.context.grantPermissions(['microphone', 'clipboard-read', 'clipboard-write'], { origin: server.base });
  await laptop.page.goto(server.base);
  await signIn(laptop.page);
  await ready(laptop.page);
  const code = await pairingCode(laptop.page);
  keyId = await laptop.page.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).id);
  await openPhone();
  await phone.page.goto(`${server.base}/#pair=${code}`);
  await signIn(phone.page);
  await ready(phone.page);
  await laptop.page.locator('#status', { hasText: 'connected' }).waitFor();
});
after(async () => {
  await browsers?.stop(passed < 7);
  await server?.stop();
});

const shot = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`), fullPage: true });
};
const details = async (page) => {
  if (!(await page.locator('#trouble').evaluate((node) => node.open)))
    await page.getByText('Connection details').click();
};
const row = (page, name) => page.locator('#connections > li', { hasText: name });
const button = (page, name) => row(page, name).getByRole('button');
const fact = (page, name, label) =>
  row(page, name).locator('dt', { hasText: label }).locator('xpath=following-sibling::dd[1]').textContent();
/** Enough for the pause between two tests, on this page only. */
const later = (page, ms = 10_000) =>
  page.evaluate((more) => {
    const real = Date.now;
    Date.now = () => real() + more;
  }, ms);
/** No address gets through, as on a network that keeps devices apart. */
const block = (page) =>
  page.evaluate(() => {
    RTCPeerConnection.prototype.addIceCandidate = async () => {};
    const set = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function (d) {
      return set.call(this, { type: d.type, sdp: d.sdp.replace(/a=candidate.*\r\n/g, '') });
    };
  });
const reload = async (page) => {
  await page.reload();
  await ready(page);
  await page.locator('#status', { hasText: 'connected' }).waitFor();
};

test('a test shows how two devices are connected, on both, and touches nothing else', async () => {
  const { page } = laptop;
  await details(page);
  await row(page, 'Android phone').getByText('No connection yet since this page was opened').waitFor();
  await button(page, 'Android phone').focus();
  await page.keyboard.press('Enter');
  await page.locator('#toast', { hasText: 'The connection with Android phone works' }).waitFor();
  assert.match(await fact(page, 'Android phone', 'Last connection'), /^Direct/);
  assert.equal(await fact(page, 'Android phone', 'Transport'), 'UDP');
  assert.match(await fact(page, 'Android phone', 'Delay'), /^(\d+|Under 1) ms$/);
  assert.equal(await fact(page, 'Android phone', 'Speed'), 'Not known');
  assert.match(await fact(page, 'Android phone', 'Last result'), /^The test at .+ worked$/);
  assert.ok(await button(page, 'Android phone').evaluate((node) => node === document.activeElement), 'the focus stays');
  await details(phone.page);
  await phone.page.locator('#connections dd', { hasText: /^The test at .+ worked$/ }).waitFor();
  assert.match(await phone.page.locator('#connections dd').first().textContent(), /^Direct/);
  for (const { page } of [laptop, phone]) assert.equal(await page.locator('#sent li, #arrivals li').count(), 0);
  await shot(page, 'connection-desktop');
  await shot(phone.page, 'connection-phone');
  passed++;
});

test('tests have a pause between them, on the device that asks and on the one that answers', async () => {
  const { page } = laptop;
  await button(page, 'Android phone').click();
  await page.locator('#toast', { hasText: 'Wait a few seconds' }).waitFor();
  await later(phone.page);
  await later(page);
  await button(page, 'Android phone').click();
  await page.locator('#toast', { hasText: 'works' }).waitFor();
  await later(page);
  await button(page, 'Android phone').click();
  await row(page, 'Android phone').locator('.note', { hasText: 'has just done a test' }).waitFor();
  assert.match(await fact(page, 'Android phone', 'Last result'), /worked$/, 'nothing was tested, so nothing failed');
  passed++;
});

test('while a file moves, both devices show the way and the speed, without drawing the list again', async () => {
  const big = join(browsers.dir, 'Holiday plans.bin');
  writeFileSync(big, '');
  truncateSync(big, 300e6);
  await laptop.page.setInputFiles('#picker', big);
  await phone.page.getByRole('button', { name: 'Download Holiday plans.bin' }).click();
  const line = /^Direct.*, \d.* [MGk]?B\/s/;
  await phone.page.locator('#arrivals .way', { hasText: line }).waitFor();
  await laptop.page.locator('#sent .way', { hasText: line }).waitFor();
  const marked = await phone.page.evaluate(async () => {
    const cancel = document.querySelector('#arrivals button');
    cancel.focus();
    const line = document.querySelector('#arrivals .way');
    const before = line.textContent;
    const until = Date.now() + 5000;
    while (line.textContent === before && line.isConnected && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 50));
    return [
      line.textContent !== before,
      line.isConnected,
      document.activeElement === cancel,
      !line.closest('[aria-live],[role=status]'),
    ];
  });
  assert.deepEqual(marked, [true, true, true, true]);
  await shot(phone.page, 'speed-phone');
  await shot(laptop.page, 'speed-desktop');
  // A test in between leaves the transfer alone.
  await later(phone.page);
  await later(laptop.page);
  await button(laptop.page, 'Android phone').click();
  await laptop.page.locator('#toast', { hasText: 'The connection with Android phone works' }).waitFor();
  assert.equal(await laptop.page.locator('#sent .way').count(), 1, 'the file still moves');
  await laptop.page.locator('#sent .detail', { hasText: 'delivered to' }).waitFor({ timeout: 60_000 });
  for (const { page } of [laptop, phone]) {
    assert.equal(await page.locator('.way').count(), 0);
    await page.locator('#connections dd', { hasText: /^The transfer at .+ worked$/ }).waitFor();
    assert.match(await page.locator('#connections dd').nth(3).textContent(), /B\/s$/);
  }
  passed++;
});

test('the copied details have no name, address, account or file in them', async () => {
  const { page } = laptop;
  await later(page);
  await later(phone.page);
  await button(page, 'Android phone').click();
  await page.locator('#toast', { hasText: 'works' }).waitFor();
  await page.getByRole('button', { name: 'Copy details' }).click();
  await page.locator('#toast', { hasText: 'Copied' }).waitFor();
  const text = await page.evaluate(() => navigator.clipboard.readText());
  assert.match(
    text,
    /^Ferry \d+\.\d+\.\d+, Chrom\w+ \d+ on \w+\nConnected to Ferry's server: yes\n\nDevice 1 \(phone or tablet\)\n/,
  );
  assert.match(text, /Last connection: Direct/);
  assert.match(text, /Last result: worked, test/);
  const ids = await page.evaluate(async () => {
    const { db } = await ferry();
    const keys = await db.get('kv', 'keys');
    return [await db.get('kv', 'deviceId'), keys.id, keys.code];
  });
  for (const secret of [
    ...ids,
    OWNER.login,
    String(OWNER.id),
    'Android',
    'Mac',
    'Linux PC',
    'Holiday',
    'candidate',
    '.local',
  ])
    assert.ok(!text.split('\n').slice(1).join('\n').includes(secret), secret);
  assert.doesNotMatch(text, /\d+\.\d+\.\d+\.\d+|[\da-f]{1,4}:[\da-f]{1,4}:/i);
  passed++;
});

test('a blocked network, a device that does not answer, and one that closes each say so', async () => {
  const silent = await connect(server.base, OWNER);
  silent.send({ type: 'hello', id: 'silent-0001', name: 'Silent', kind: 'mobile', keyId, protocol: 3 });
  await row(phone.page, 'Silent').waitFor();
  await block(laptop.page);
  await block(phone.page); // or it could still reach the laptop from its side
  await later(laptop.page);
  await later(phone.page);
  await Promise.all([button(laptop.page, 'Android phone').click(), button(phone.page, 'Silent').click()]);
  assert.equal(await button(laptop.page, 'Silent').getAttribute('aria-disabled'), 'true', 'one at a time');
  await phone.page.locator('#connections .problem', { hasText: "The other device didn't answer" }).waitFor();
  await row(laptop.page, 'Android phone')
    .locator('.problem', { hasText: 'No direct connection could be made' })
    .waitFor();
  assert.match(await fact(laptop.page, 'Android phone', 'Last result'), /^The test at .+ failed$/);
  await shot(laptop.page, 'connection-blocked');

  await later(laptop.page);
  await later(phone.page);
  await button(laptop.page, 'Android phone').click();
  await row(laptop.page, 'Android phone')
    .getByRole('button', { name: /^Testing/ })
    .waitFor();
  await phone.close();
  await row(laptop.page, 'Android phone')
    .locator('.problem', { hasText: 'Ferry is not open there any more' })
    .waitFor({ timeout: 8000 });
  await openPhone();
  await ready(phone.page);
  await reload(laptop.page);
  silent.ws.close();
  passed++;
});

test('signing out stops a test and forgets everything about the connections', async () => {
  const { page } = laptop;
  await details(page);
  await button(page, 'Android phone').click();
  await page.locator('#connections dd', { hasText: /worked$/ }).waitFor();
  await block(page);
  await later(page);
  await later(phone.page);
  await button(page, 'Android phone').click();
  await page.evaluate(async () => {
    const { ACCOUNT_CHANNEL } = await import('/constants.js');
    new BroadcastChannel(ACCOUNT_CHANNEL).postMessage(77);
  });
  await page.locator('#view-app').waitFor({ state: 'hidden' });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#connections').textContent(), '');
  assert.equal(await page.locator('#own-connection').textContent(), '');
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

// Texts and links between two devices, what comes along with shared files, and where shares go.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { keysFrom, unseal } from '../../public/crypto.js';
import { PHONE, pairingCode, ready, share, signIn, signOut, startBrowsers } from '../helpers/browser.mjs';
import { pushReceiver } from '../helpers/push.mjs';
import { connect, FRIEND, OWNER, startServer } from '../helpers/server.mjs';

let server;
let browsers;
let base;
let laptop;
let phone;
let keys;
let passed = 0;
before(async () => {
  server = await startServer();
  base = server.base;
  browsers = startBrowsers(base);
  laptop = await browsers.device('laptop');
  await laptop.context.grantPermissions(['microphone', 'clipboard-read', 'clipboard-write'], { origin: base });
  await laptop.page.goto(base);
  await signIn(laptop.page);
  await ready(laptop.page);
  const code = await pairingCode(laptop.page);
  keys = await keysFrom(code);
  phone = await browsers.device('phone', PHONE);
  await phone.page.goto(`${base}/#pair=${code}`);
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
const texts = (page) => page.locator('#arrivals li.text');
const textWith = (page, words) => texts(page).filter({ hasText: words });
const paste = (page, data, selector = 'body') =>
  page.evaluate(
    ([data, selector]) => {
      const clipboardData = new DataTransfer();
      if (data.text) clipboardData.setData('text/plain', data.text);
      if (data.file) clipboardData.items.add(new File(['x'], data.file));
      const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
      document.querySelector(selector).dispatchEvent(event);
    },
    [data, selector],
  );
async function type(page, words) {
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.getByLabel('Text', { exact: true }).fill(words);
  await page.locator('#send-text').click();
}
const sent = (page) => page.locator('#sent .name').allTextContents();
async function tidy() {
  for (const { page } of [laptop, phone]) {
    while (await page.locator('#sent li').count()) {
      await page.locator('#sent').getByRole('button', { name: 'Remove' }).first().click();
    }
    while (await texts(page).count()) {
      const left = await texts(page).count();
      await texts(page).first().getByRole('button', { name: 'Clear' }).click();
      await texts(page)
        .nth(left - 1)
        .waitFor({ state: 'detached' });
    }
  }
}
/** Another paired device, that keeps everything the hub gives it. */
async function tablet(id = 'tablet-0001', name = 'Tablet') {
  const device = await connect(base, OWNER);
  const heard = [];
  device.ws.on('message', async (raw) => {
    const m = raw.toString() !== 'pong' && JSON.parse(raw);
    if (m?.type === 'signal') heard.push(await unseal(keys.seal, m.from, id, m.sealed));
  });
  device.send({ type: 'hello', id, name, kind: 'mobile', keyId: keys.id, protocol: 2 });
  await device.next((m) => m.devices?.some((d) => d.id === id && d.online));
  return { ...device, heard };
}

test('a typed text arrives by itself, exactly as it was written, and as text only', async () => {
  const words = '  Remember:\n\t- Coffee\n\n- <b onclick="alert(1)">Milk</b> & <img src=x onerror=alert(2)>\n';
  await laptop.page.getByRole('button', { name: 'Send text or a link' }).click();
  await laptop.page.locator('#send-text').click();
  await laptop.page.getByText('There is nothing to send yet').waitFor();
  await laptop.page.getByLabel('Text', { exact: true }).fill(' \n ');
  await laptop.page.locator('#send-text').click();
  await laptop.page.getByText('There is nothing to send yet').waitFor();
  assert.equal(await laptop.page.locator('#send-text').textContent(), 'Send to all devices');
  await shot(laptop.page, 'text-dialog');
  await laptop.page.getByLabel('Text', { exact: true }).fill(words);
  await laptop.page.keyboard.press('Control+Enter');

  await textWith(phone.page, 'Remember').waitFor();
  assert.equal(await phone.page.locator('.words').textContent(), words);
  assert.equal(await phone.page.locator('.words *').count(), 0, 'no HTML comes out of a text');
  await laptop.page.locator('#sent .detail', { hasText: 'delivered to' }).waitFor();
  assert.deepEqual(await sent(laptop.page), ['Remember:']);

  const [download] = await Promise.all([
    phone.page.waitForEvent('download'),
    phone.page.getByRole('button', { name: 'Save as .txt' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'Text.txt');
  assert.equal(readFileSync(await download.path(), 'utf8'), words);

  await phone.page.reload();
  await textWith(phone.page, 'Remember').waitFor();
  assert.equal(await phone.page.locator('.words').textContent(), words, 'still there after a reload');
  await phone.page.getByRole('button', { name: 'Clear' }).click();
  await textWith(phone.page, 'Remember').waitFor({ state: 'detached' });
  await tidy();
  passed++;
});

test('a link can be copied, and opened only by pressing it', async () => {
  const { page } = laptop;
  const url = 'https://site.example/a?b=1&c=2#d';
  await phone.context.route('https://site.example/**', (route) => route.abort());
  await laptop.context.route('https://site.example/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>x</title>' }),
  );
  const opened = [];
  laptop.context.on('page', (p) => opened.push(p));
  await type(phone.page, url);
  await textWith(page, url).waitFor();
  await shot(page, 'text-link');
  const open = page.getByRole('link', { name: 'Open site.example' });
  assert.equal(await open.getAttribute('href'), url);
  assert.equal(await page.getByRole('button', { name: 'Save as .txt' }).count(), 0, 'a link alone needs no file');
  await page.waitForTimeout(300);
  assert.equal(opened.length, 0);

  await page.getByRole('button', { name: 'Copy' }).click();
  await page.getByText('Copied', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);

  const [tab] = await Promise.all([laptop.context.waitForEvent('page'), open.click()]);
  await tab.waitForLoadState();
  assert.equal(tab.url(), url);
  assert.equal(await tab.evaluate(() => globalThis.opener), null);
  assert.equal(await tab.evaluate(() => document.referrer), '');
  await tab.close();
  await tidy();
  passed++;
});

test('unsafe addresses are not links, and with several links the user picks one in the text', async () => {
  const { page } = laptop;
  await type(phone.page, 'Bad: javascript:alert(1) data:text/html,x https://bank.example@evil.example');
  await textWith(page, 'Bad:').waitFor();
  assert.equal(await textWith(page, 'Bad:').getByRole('link').count(), 0);
  await type(phone.page, 'Two: https://a.example and https://b.example.');
  const two = textWith(page, 'Two:');
  await two.waitFor();
  assert.equal(await two.locator('.buttons a').count(), 0);
  const links = await two
    .locator('.words a')
    .evaluateAll((all) => all.map((a) => [a.textContent, a.target, a.rel].join(' ')));
  assert.deepEqual(links, [
    'https://a.example _blank noopener noreferrer',
    'https://b.example _blank noopener noreferrer',
  ]);
  await tidy();
  passed++;
});

test('a long text is folded, and one that is too long comes as a file', async () => {
  const { page } = phone;
  const long = Array.from({ length: 200 }, (_, i) => `Line ${i}`).join('\n');
  await type(laptop.page, long);
  const item = textWith(page, 'Line 0');
  await item.waitFor();
  await shot(page, 'text-long');
  assert.ok((await item.boundingBox()).height < 600);
  await item.getByRole('button', { name: 'Show all' }).click();
  assert.equal(await item.locator('.words').textContent(), long);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Show less', 'focus stays');
  await item.getByRole('button', { name: 'Show less' }).click();

  await type(laptop.page, 'word '.repeat(20_001));
  await page.getByRole('button', { name: 'Download Text.txt' }).waitFor();
  assert.equal(await texts(page).count(), 1);
  await tidy();
  passed++;
});

test('pasting sends a text or files, but not from a field or a dialog', async () => {
  const { page } = laptop;
  await page.locator('.target', { hasText: 'Android phone' }).click(); // leaves the focus on a radio button
  await paste(page, { text: 'pasted words' }, '#target-list input:checked');
  await textWith(phone.page, 'pasted words').waitFor();
  await paste(page, { text: '   ' });
  await paste(page, { text: 'photo.png', file: 'photo.png' });
  await phone.page.getByRole('button', { name: 'Download photo.png' }).waitFor();
  assert.deepEqual((await sent(page)).sort(), ['pasted words', 'photo.png'], 'a file wins over its own name');

  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await paste(page, { text: 'inside the field' }, '#text');
  await paste(page, { text: 'beside the field' });
  await page.locator('#close-text').click();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await paste(page, { text: 'over the devices' });
  await page.locator('#close-devices').click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#sent li').count(), 2);
  await page.locator('.target', { hasText: 'All devices' }).click();
  await tidy();
  passed++;
});

test('the words never reach the server, another device or a notification', async () => {
  const secret = 'wifi password: hunter2';
  const receiver = pushReceiver();
  const device = await tablet();
  const { pushes } = server.outside;
  device.send({
    type: 'push',
    subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: receiver.keys },
  });
  await device.next((m) => m.devices?.some((d) => d.id === 'tablet-0001' && d.push));
  const before = pushes.length;
  await type(laptop.page, secret);
  await textWith(phone.page, secret).waitFor();
  for (let i = 0; pushes.length === before && i < 100; i++) await laptop.page.waitForTimeout(50);
  assert.equal(pushes.length, before + 1);
  const { from, sealed } = receiver.open(pushes.at(-1).body);
  const news = await unseal(keys.seal, from, 'tablet-0001', sealed);
  assert.deepEqual([news.name, news.texts, news.count], ['Text.txt', 1, 1]);
  const offer = device.heard.filter((m) => m.t === 'items').at(-1);
  assert.equal(offer.items[0].name, 'Text.txt');
  assert.equal(offer.items[0].kind, 'text');
  assert.ok(!/wifi|hunter2/.test(JSON.stringify([news, device.heard])), 'only the direct connection carries the words');
  device.send({ type: 'forget', id: 'none' });
  device.ws.close();
  await tidy();

  // What the phone shows when Ferry is closed.
  await phone.context.grantPermissions(['notifications', 'microphone'], { origin: base });
  const push = await laptop.page.evaluate(
    async ([to, news]) => {
      const { db, seal } = await ferry();
      const id = await db.get('kv', 'deviceId');
      return { from: id, sealed: await seal((await db.get('kv', 'keys')).seal, id, to, news) };
    },
    [await phone.page.evaluate(async () => (await ferry()).db.get('kv', 'deviceId')), news],
  );
  const cdp = await phone.context.newCDPSession(phone.page);
  const registered = new Promise((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations: [r] }) => r && resolve(r.registrationId));
  });
  await cdp.send('ServiceWorker.enable');
  const registrationId = await registered;
  await phone.page.goto('about:blank');
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId, data: JSON.stringify(push) });
  await new Promise((r) => setTimeout(r, 1500));
  await phone.page.goto(base);
  await ready(phone.page);
  const notes = await phone.page.evaluate(async () =>
    (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body]),
  );
  assert.deepEqual(notes, [[`Text from ${news.device}`, 'Open Ferry to read it.']]);
  passed++;
});

test('a caption goes along with shared files, and a shared link comes as a text', async () => {
  await share(phone.page, [['photo.jpg', 'x']], { title: 'Beach', text: 'At the beach\nhttps://a.example/1' });
  await textWith(laptop.page, 'At the beach').waitFor();
  await laptop.page.getByRole('button', { name: 'Download photo.jpg' }).waitFor();
  assert.equal(await laptop.page.locator('.words').textContent(), 'Beach\nAt the beach\nhttps://a.example/1');
  assert.deepEqual(await sent(phone.page), ['photo.jpg', 'Beach']);
  await tidy();

  await share(phone.page, [], { title: 'Story', text: 'https://a.example/2' });
  await textWith(laptop.page, 'Story').waitFor();
  assert.equal(await laptop.page.locator('.words').textContent(), 'Story\nhttps://a.example/2');
  await laptop.page.getByRole('link', { name: 'Open a.example' }).waitFor();
  await share(phone.page, [], { text: '  ' });
  await phone.page.getByText('There was nothing to send').waitFor();
  await tidy();
  passed++;
});

test('shares go where the user prefers, and never to everyone instead', async () => {
  const { page } = phone;
  const other = await tablet();
  const prefer = async (label) => {
    await page.getByRole('button', { name: 'Devices', exact: true }).click();
    await page.getByLabel(label).check();
    if (label === 'Ask me where to send') await shot(page, 'share-choice');
    await page.locator('#close-devices').click();
  };
  const offeredToTablet = () => other.heard.filter((m) => m.t === 'items').at(-1)?.items.length ?? 0;
  const sendButton = page.locator('#send-shares');

  await prefer('Ask me where to send');
  await share(page, [], { text: 'ask first' });
  await page.locator('#shares-text', { hasText: 'ask first' }).waitFor();
  await page.locator('#target-lost', { hasText: /^Choose where to send\.$/ }).waitFor();
  assert.ok(await sendButton.isDisabled());
  await shot(page, 'share-ask');
  await page.waitForTimeout(500);
  assert.equal(await textWith(laptop.page, 'ask first').count(), 0);
  assert.equal(offeredToTablet(), 0);
  await page.locator('.target', { hasText: 'Tablet' }).click();
  await sendButton.click();
  await page.locator('#sent .detail', { hasText: 'waiting for Tablet' }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(offeredToTablet(), 1);
  assert.equal(await textWith(laptop.page, 'ask first').count(), 0);

  await prefer('Send to the device I chose last (Tablet)');
  await share(page, [], { text: 'to the last one' });
  await page.locator('#sent .name', { hasText: 'to the last one' }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(offeredToTablet(), 2);
  assert.equal(await textWith(laptop.page, 'to the last one').count(), 0);

  other.ws.close();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Remove Tablet', exact: true }).click();
  await page.locator('#close-devices').click();
  await page.locator('.target', { hasText: 'Tablet' }).waitFor({ state: 'detached' });
  await share(page, [], { text: 'nowhere to go' });
  await page.getByText('Tablet was removed. Choose where to send.').waitFor();
  assert.ok(await sendButton.isDisabled());
  await page.waitForTimeout(500);
  assert.equal(await textWith(laptop.page, 'nowhere to go').count(), 0);
  await page.locator('.target', { hasText: 'All devices' }).click();
  await sendButton.click();
  await textWith(laptop.page, 'nowhere to go').waitFor();

  await prefer('Send to all my devices');
  await share(page, [], { text: 'to everyone' });
  await textWith(laptop.page, 'to everyone').waitFor();
  await tidy();
  passed++;
});

test('texts belong to one account, like files', async () => {
  const { page } = phone;
  await type(laptop.page, 'for the owner');
  await textWith(page, 'for the owner').waitFor();
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.getByLabel('Text', { exact: true }).fill('a draft');
  await page.locator('#close-text').click();
  await signOut(page);
  server.outside.github = FRIEND;
  await signIn(page);
  await ready(page);
  assert.equal(await texts(page).count(), 0);
  assert.equal(await page.locator('#text').inputValue(), '');
  assert.equal(await page.evaluate(async () => (await ferry()).db.get('kv', 'shareTo')), undefined);
  await signOut(page);
  server.outside.github = OWNER;
  await signIn(page);
  await textWith(page, 'for the owner').waitFor();
  await laptop.page.locator('#status', { hasText: 'connected' }).waitFor();
  await tidy();
  passed++;
});

test('a text goes after a day on both devices', async () => {
  await type(laptop.page, 'gone tomorrow');
  await textWith(phone.page, 'gone tomorrow').waitFor();
  for (const { page } of [laptop, phone]) {
    await page.evaluate(() => {
      const real = Date.now;
      Date.now = () => real() + 25 * 3600_000;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }
  await textWith(phone.page, 'gone tomorrow').waitFor({ state: 'detached' });
  await laptop.page.locator('#sent li').waitFor({ state: 'detached' });
  const left = await phone.page.evaluate(async () => {
    const { db, folder, openFolder } = await ferry();
    const names = [];
    for await (const name of (await openFolder(folder)).keys()) names.push(name);
    return [names.length, (await db.all('inbox')).length];
  });
  assert.deepEqual(left, [0, 0]);
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

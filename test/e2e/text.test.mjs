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
  await browsers?.stop(passed < 22);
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
    // Also from storage: a page that is opened before that would find it again, and offer it.
    while (await page.evaluate(async () => (await (await ferry()).db.all('outbox')).length))
      await page.waitForTimeout(20);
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
  const shown = () =>
    phone.page.evaluate(async () =>
      (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body]),
    );
  let notes = await shown();
  for (let i = 0; !notes.length && i < 100; i++) {
    await phone.page.waitForTimeout(100); // on a busy computer the worker needs longer
    notes = await shown();
  }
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
  const choose = async (label) => {
    await page.getByRole('button', { name: 'Devices', exact: true }).click();
    await page.getByLabel(label).check();
    if (label === 'Ask me where to send') await shot(page, 'share-choice');
    await page.locator('#close-devices').click();
  };
  const offeredToTablet = () => other.heard.filter((m) => m.t === 'items').at(-1)?.items.length ?? 0;
  const sendButton = page.locator('#send-shares');

  await choose('Ask me where to send');
  await share(page, [], { text: 'ask first' });
  await page.locator('#shares-text', { hasText: 'ask first' }).waitFor();
  await page.locator('#target-lost', { hasText: /^Choose where to send\.$/ }).waitFor();
  assert.ok(await sendButton.isDisabled());
  await shot(page, 'share-ask');
  await page.waitForTimeout(500);
  assert.equal(await textWith(laptop.page, 'ask first').count(), 0);
  assert.deepEqual(await sent(page), [], 'nothing is on offer yet');
  assert.equal(offeredToTablet(), 0);
  await page.locator('.target', { hasText: 'Tablet' }).click();
  await sendButton.click();
  await page.locator('#sent .detail', { hasText: 'waiting for Tablet' }).waitFor();
  await page.waitForTimeout(300);
  assert.equal(offeredToTablet(), 1);
  assert.equal(await textWith(laptop.page, 'ask first').count(), 0);

  await choose('Send to the device I chose last (Tablet)');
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

  await choose('Send to all my devices');
  await share(page, [], { text: 'to everyone' });
  await textWith(laptop.page, 'to everyone').waitFor();
  await tidy();
  passed++;
});

/** Files that fill the list up to `n`. */
async function fill(page, n) {
  const held = await page.locator('#sent li').count();
  await page.setInputFiles(
    '#picker',
    Array.from({ length: n - held }, (_, i) => ({
      name: `f${i}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('x'),
    })),
  );
  const saved = () => page.evaluate(async () => (await (await ferry()).db.all('outbox')).length);
  while ((await saved()) < n) await page.waitForTimeout(50);
}
async function empty(page) {
  await page.evaluate(async () => {
    const { db } = await ferry();
    for (const { id } of await db.all('outbox')) await db.remove('outbox', id);
  });
  await page.reload();
  await ready(page);
}
async function prefer(page, label) {
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByLabel(label).check();
  await page.locator('#close-devices').click();
}

test('what waits remembers where it may go, also after a reload', async () => {
  const { page } = phone;
  const send = page.locator('#send-shares');
  const reload = async () => {
    await page.reload();
    await page.locator('#shares-text').waitFor();
  };
  const mustChoose = async () => {
    assert.equal(await send.textContent(), 'Choose where to send');
    assert.ok(await send.isDisabled());
    assert.equal(await page.locator('#target-list input:checked').count(), 0);
  };
  const other = await tablet();
  await page.locator('.target', { hasText: 'Tablet' }).click();

  await prefer(page, 'Ask me where to send');
  await share(page, [], { text: 'think first' });
  await page.locator('#shares-text', { hasText: 'think first' }).waitFor();
  await mustChoose();
  await reload();
  await mustChoose();
  await prefer(page, 'Send to all my devices'); // is for the next share, not for this one
  await reload();
  await mustChoose();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  // What waited is gone, but the page doesn't go back to everyone by itself.
  assert.equal(await page.locator('#target-list input:checked').count(), 0);
  await page.locator('.target', { hasText: 'Tablet' }).click();

  // Two of three fit. The one that waits is still for the tablet only.
  await prefer(page, 'Send to the device I chose last');
  await fill(page, 98);
  await share(
    page,
    ['one', 'two', 'three'].map((name) => [`${name}.txt`, 'x']),
  );
  await page.locator('#shares-text', { hasText: 'three.txt' }).waitFor();
  await page.locator('#send-shares', { hasText: 'Send to Tablet' }).waitFor();
  await reload();
  await page.locator('#send-shares', { hasText: 'Send to Tablet' }).waitFor();

  other.ws.close();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  page.once('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Remove Tablet', exact: true }).click();
  await page.locator('#close-devices').click();
  await page.getByText('Tablet was removed. Choose where to send.').waitFor();
  await mustChoose();
  await reload();
  await page.getByText('Tablet was removed. Choose where to send.').waitFor();
  await mustChoose();
  assert.equal(await laptop.page.locator('#arrivals .name', { hasText: /one|two|three/ }).count(), 0);
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  await prefer(page, 'Send to all my devices');
  await empty(page);

  // The page was closed after the share arrived and before it was handled.
  await page.evaluate(async () => {
    const { deviceDb, db } = await ferry();
    const file = new File(['x'], 'interrupted.txt');
    const account = await deviceDb.get('kv', 'account');
    await deviceDb.put('shared', { id: 'i', batch: 'i', n: 0, account, to: 'ask', file, at: Date.now() });
    await deviceDb.put('shared', { id: 'j', batch: 'j', n: 0, account, file, at: Date.now() });
    await db.put('kv', 'ask', 'shareTo');
  });
  await reload();
  await mustChoose();
  // A choice made on this page is not for a share that turns up later, from another window.
  await page.locator('.target', { hasText: 'All devices' }).click();
  await page.locator('#send-shares', { hasText: 'Send to all devices' }).waitFor();
  await page.evaluate(async () => {
    const { deviceDb } = await ferry();
    const account = await deviceDb.get('kv', 'account');
    const file = new File(['x'], 'later.txt');
    await deviceDb.put('shared', { id: 'k', batch: 'k', n: 0, account, to: 'ask', file, at: Date.now() });
  });
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares-text', { hasText: 'Not sent yet: later.txt' }).waitFor();
  await mustChoose();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  await prefer(page, 'Send to all my devices');
  await page.reload();
  await ready(page);
  await tidy();
  passed++;
});

/** Something that waits on this device, as the service worker leaves it. */
const stage = (page, share) =>
  page.evaluate(async (share) => {
    const { deviceDb } = await ferry();
    const account = await deviceDb.get('kv', 'account');
    const file = new File(['x'], `${share.id}.txt`);
    await deviceDb.put('shared', { batch: share.id, n: 0, account, file, at: Date.now(), ...share });
  }, share);
/** A day goes by for everything that waits, and the page notices. */
const expire = async (page) => {
  await page.evaluate(async () => {
    const { deviceDb } = await ferry();
    for (const share of await deviceDb.all('shared')) await deviceDb.put('shared', { ...share, at: 1 });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#shares').waitFor({ state: 'hidden' });
};
const TABLET = { id: 'tablet-0001', name: 'Tablet' };
/** Where each thing on the list goes, as it is stored: null is everyone. */
const destinations = async (page, n) => {
  const read = () => page.evaluate(async () => (await (await ferry()).db.all('outbox')).map((item) => item.to));
  for (let i = 0; (await read()).length < n && i < 200; i++) await page.waitForTimeout(20);
  return read();
};
async function waitForTablet(page) {
  await stage(page, { id: 'waits', to: TABLET });
  await page.reload();
  await page.locator('#send-shares', { hasText: 'Send to Tablet' }).waitFor();
}

test('a text goes where its button says, whatever happens behind the window', async () => {
  const { page } = phone;
  const other = await tablet();
  const button = page.locator('#send-text');
  await waitForTablet(page);
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.locator('#text').fill('for the tablet only');
  await expire(page);
  assert.equal(await button.textContent(), 'Send to Tablet');
  await button.click();
  assert.deepEqual(await destinations(page, 1), [[TABLET.id]]);
  await tidy();

  // The device is removed while the window is open.
  await page.locator('.target', { hasText: 'Tablet' }).click();
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.locator('#text').fill('do not lose me');
  assert.equal(await button.textContent(), 'Send to Tablet');
  other.ws.close();
  await laptop.page.getByRole('button', { name: 'Devices', exact: true }).click();
  laptop.page.once('dialog', (d) => d.accept());
  await laptop.page.getByRole('button', { name: 'Remove Tablet', exact: true }).click();
  await laptop.page.locator('#close-devices').click();
  await page.locator('#text-error', { hasText: 'Tablet was removed. Close this window' }).waitFor();
  await shot(page, 'text-removed');
  assert.ok(await button.isDisabled());
  await page.locator('#text').press('Control+Enter');
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#text').inputValue(), 'do not lose me');
  assert.equal(await page.locator('#sent li').count(), 0);
  assert.ok(await page.locator('#shares').isHidden());
  // The way out that the window names.
  await page.locator('#close-text').click();
  await page.locator('.target', { hasText: 'All devices' }).click();
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  assert.equal(await page.locator('#text').inputValue(), 'do not lose me');
  assert.equal(await button.textContent(), 'Send to all devices');
  await button.click();
  await textWith(laptop.page, 'do not lose me').waitFor();
  await tidy();
  passed++;
});

/** Make this browser's storage wait, as it can on a busy device, until `globalThis.goOn()`. */
const holdStorage = (page) =>
  page.evaluate(async () => {
    const { deviceDb } = await ferry();
    const { transact } = deviceDb;
    const gate = new Promise((resolve, reject) => {
      globalThis.goOn = (problem) => {
        deviceDb.transact = transact;
        if (problem) reject(problem);
        else resolve();
      };
    });
    globalThis.isHeld = false;
    deviceDb.transact = async (...args) => {
      globalThis.isHeld = true;
      await gate;
      return transact(...args);
    };
  });

test('a text on its way keeps its destination, also when the window is opened again for another', async () => {
  const { page } = phone;
  const other = await tablet();
  const button = page.locator('#send-text');
  const open = () => page.getByRole('button', { name: 'Send text or a link' }).click();
  const choose = (name) => page.locator('.target', { hasText: name }).click();
  await choose('Tablet');
  await open();
  await page.locator('#text').fill('for the tablet only');
  await holdStorage(page);
  await button.click();
  await page.waitForFunction(() => globalThis.isHeld);
  await page.locator('#close-text').click();
  await choose('All devices');
  await open();
  assert.equal(await page.locator('#text').inputValue(), '', 'what is on its way is not offered for sending again');
  await page.locator('#text').fill('another text');
  assert.equal(await button.textContent(), 'Send to all devices');
  assert.ok(await button.isDisabled(), 'one at a time');
  // The new draft survives closing and opening, as often as you like, also with the same words as the first text.
  for (const draft of ['another text', 'for the tablet only', 'another text']) {
    await page.locator('#text').fill(draft);
    for (let i = 0; i < 2; i++) {
      await page.locator('#close-text').click();
      await open();
      assert.equal(await page.locator('#text').inputValue(), draft);
    }
  }
  await page.evaluate(() => globalThis.goOn());
  assert.deepEqual(await destinations(page, 1), [[TABLET.id]]);
  await page.locator('#send-text:enabled').waitFor();
  assert.ok(await page.locator('#text-dialog').isVisible(), 'the new window stays open');
  assert.equal(await page.locator('#text').inputValue(), 'another text');
  assert.equal(await textWith(laptop.page, 'for the tablet only').count(), 0);
  await button.click();
  await textWith(laptop.page, 'another text').waitFor();
  assert.equal(await page.locator('#text').inputValue(), '');
  await tidy();

  // Closed and not opened again: it is sent, so it doesn't stay behind as a draft.
  await open();
  await page.locator('#text').fill('sent while closed');
  await holdStorage(page);
  await button.click();
  await page.waitForFunction(() => globalThis.isHeld);
  await page.locator('#close-text').click();
  await page.evaluate(() => globalThis.goOn());
  await textWith(laptop.page, 'sent while closed').waitFor();
  assert.equal(await page.locator('#text').inputValue(), '');
  await tidy();
  other.send({ type: 'forget', id: TABLET.id });
  other.ws.close();
  passed++;
});

test('a text that cannot be sent after its window was closed waits with its own destination', async () => {
  const { page } = phone;
  const other = await tablet();
  const open = () => page.getByRole('button', { name: 'Send text or a link' }).click();
  const waits = (words) => page.locator('#shares-text', { hasText: words }).waitFor();
  const stored = () =>
    page.evaluate(async () => (await (await ferry()).deviceDb.all('shared')).map((s) => [s.label, s.to.id ?? s.to]));
  const sendAndClose = async (words) => {
    await page.locator('.target', { hasText: 'Tablet' }).click();
    await open();
    await page.locator('#text').fill(words);
    await holdStorage(page);
    await page.locator('#send-text').click();
    await page.waitForFunction(() => globalThis.isHeld);
    await page.locator('#close-text').click();
  };
  await fill(page, 100);
  await sendAndClose('no room for this');
  await page.evaluate(() => globalThis.goOn());
  await waits('no room for this');
  await page.getByText('Your text waits under').waitFor();
  assert.deepEqual(await stored(), [['no room for this', TABLET.id]]);
  assert.equal(await page.locator('#text').inputValue(), '');
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });

  // The same, but opened again: the new draft is left alone.
  await sendAndClose('still no room');
  await page.locator('.target', { hasText: 'All devices' }).click();
  await open();
  await page.locator('#text').fill('a new draft');
  await page.evaluate(() => globalThis.goOn());
  await waits('still no room');
  assert.deepEqual(await stored(), [['still no room', TABLET.id]]);
  assert.equal(await page.locator('#text').inputValue(), 'a new draft');
  assert.equal(await page.locator('#text-error').textContent(), '');
  await page.locator('#text').fill('');
  await page.locator('#close-text').click();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  await empty(page);

  // Storage fails once.
  await sendAndClose('storage failed');
  await page.evaluate(() => globalThis.goOn(new Error('Storage failed')));
  await waits('storage failed');
  assert.deepEqual(await stored(), [['storage failed', TABLET.id]]);
  assert.equal(await page.locator('#sent li').count(), 0);
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  other.send({ type: 'forget', id: TABLET.id });
  other.ws.close();
  await page.reload();
  await ready(page);
  passed++;
});

test('what was on its way at sign-out is neither sent nor kept', async () => {
  const { page } = phone;
  for (const send of [
    () => paste(page, { text: 'pasted too late' }),
    () => paste(page, { file: 'file-too-late.txt' }),
    async () => {
      await page.getByRole('button', { name: 'Send text or a link' }).click();
      await page.locator('#text').fill('typed too late');
      await page.locator('#send-text').click();
    },
  ]) {
    await holdStorage(page);
    await send();
    await page.waitForFunction(() => globalThis.isHeld);
    // Another page of this browser says that someone else is signed in now.
    await page.evaluate(async () => {
      const { ACCOUNT_CHANNEL } = await import('/constants.js');
      new BroadcastChannel(ACCOUNT_CHANNEL).postMessage(77);
    });
    await page.locator('#view-app').waitFor({ state: 'hidden' });
    await page.evaluate(() => globalThis.goOn());
    await page.waitForTimeout(300);
    const kept = await page.evaluate(async () => {
      const { db, deviceDb } = await ferry();
      return [(await deviceDb.all('shared')).length, (await db.all('outbox')).length];
    });
    assert.deepEqual(kept, [0, 0]);
    assert.equal(await page.locator('#text').inputValue(), '');
    await page.reload();
    await ready(page);
  }
  assert.equal(await textWith(laptop.page, 'too late').count(), 0);
  assert.equal(await laptop.page.locator('#arrivals .name', { hasText: 'file-too-late.txt' }).count(), 0);
  passed++;
});

test('the page never adds devices to the destination by itself', async () => {
  const { page } = phone;
  const other = await tablet();
  const file = (name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('x') });
  const isTablet = async () => {
    assert.equal(await page.locator('#target-list input:checked').inputValue(), TABLET.id);
  };
  await waitForTablet(page);
  await expire(page);
  await isTablet();
  await page.setInputFiles('#picker', [file('after.txt')]);
  assert.deepEqual(await destinations(page, 1), [[TABLET.id]]);
  await paste(page, { text: 'pasted after' });
  assert.deepEqual(await destinations(page, 2), [[TABLET.id], [TABLET.id]]);
  await tidy();

  // The system's window for choosing files is open meanwhile. Then a device that was not meant takes over.
  await waitForTablet(page);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#quay').click()]);
  await stage(page, { id: 'unclear', to: 'ask' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('#send-shares', { hasText: 'Choose where to send' }).waitFor();
  await chooser.setFiles([file('chosen.txt')]);
  assert.deepEqual(await destinations(page, 1), [[TABLET.id]]);
  await expire(page);
  assert.equal(await page.locator('#target-list input:checked').count(), 0, 'and it still has to be chosen');
  await tidy();

  // The same while files are dragged over the page.
  await waitForTablet(page);
  const drag = (type) =>
    page.evaluate((type) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['x'], 'dragged.txt'));
      document.body.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
    }, type);
  await drag('dragenter');
  await stage(page, { id: 'unclear', to: 'ask' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.locator('#send-shares', { hasText: 'Choose where to send' }).waitFor();
  await drag('drop');
  assert.deepEqual(await destinations(page, 1), [[TABLET.id]]);
  await expire(page);
  await page.reload();
  await ready(page);
  assert.equal(await page.locator('#target-list input:checked').inputValue(), 'all', 'a fresh page starts as always');
  await tidy();
  other.send({ type: 'forget', id: TABLET.id });
  other.ws.close();
  passed++;
});

test('a share that nobody gave a destination asks, whatever the setting says', async () => {
  const { page } = phone;
  await prefer(page, 'Send to all my devices');
  await stage(page, { id: 'from-before' });
  await page.reload();
  await page.locator('#send-shares', { hasText: 'Choose where to send' }).waitFor();
  assert.ok(await page.locator('#send-shares').isDisabled());
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });

  await signOut(page);
  await share(page, [['signed-out.txt', 'x']]);
  const stored = await page.evaluate(async () => {
    const { deviceDb } = await import('/store.js');
    return (await deviceDb.all('shared')).map((s) => s.to);
  });
  assert.deepEqual(stored, ['ask']);
  await signIn(page);
  await page.locator('#send-shares', { hasText: 'Choose where to send' }).waitFor();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  await page.reload();
  await ready(page);
  passed++;
});

test('a full list never loses what was typed or pasted', async () => {
  const { page } = laptop;
  await fill(page, 100);
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.locator('#text').fill('a long letter');
  await page.locator('#send-text').click();
  await page.locator('#text-error', { hasText: 'The list is full' }).waitFor();
  assert.equal(await page.locator('#text').inputValue(), 'a long letter');
  assert.ok(await page.locator('#text-dialog').isVisible());
  await page.locator('#close-text').click();
  await paste(page, { text: 'a pasted letter' });
  await page.locator('#shares-text', { hasText: 'a pasted letter' }).waitFor();
  await page.reload();
  await page.locator('#shares-text', { hasText: 'a pasted letter' }).waitFor();
  await empty(page);
  await page.locator('#send-shares').click();
  await textWith(phone.page, 'a pasted letter').waitFor();

  // Pressed twice.
  await page.getByRole('button', { name: 'Send text or a link' }).click();
  await page.locator('#text').fill('only once');
  await page.evaluate(() => {
    for (let i = 0; i < 2; i++) document.getElementById('send-text').click();
  });
  await textWith(phone.page, 'only once').waitFor();
  await page.waitForTimeout(300);
  assert.equal(await textWith(phone.page, 'only once').count(), 1);
  assert.equal(await page.locator('#text').inputValue(), '');
  await tidy();
  passed++;
});

test('a text is saved as plain text, whatever the other device calls it', async () => {
  const { page } = laptop;
  await phone.page.close();
  await type(page, '<script>alert(1)</script>');
  await page.locator('#sent li').waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(async () => {
    const { db } = await ferry();
    for (const item of await db.all('outbox'))
      await db.put('outbox', { ...item, name: 'note.html', type: 'text/html' });
  });
  await page.reload();
  await ready(page);
  phone.page = await phone.context.newPage();
  await phone.page.goto(base);
  await textWith(phone.page, 'alert(1)').waitFor();
  const [download] = await Promise.all([
    phone.page.waitForEvent('download'),
    phone.page.getByRole('button', { name: 'Save as .txt' }).click(),
  ]);
  assert.equal(download.suggestedFilename(), 'Text.txt');
  assert.equal(readFileSync(await download.path(), 'utf8'), '<script>alert(1)</script>');
  await tidy();
  passed++;
});

test('a caption waits and arrives together with its photos', async () => {
  const { page } = phone;
  const photos = [
    ['one.jpg', 'x'],
    ['two.jpg', 'x'],
  ];
  // One that is too long to be shown as a text is a file of its own, and still stays with its photo.
  await fill(page, 99);
  await share(page, [['photo.jpg', 'x']], { text: 'word '.repeat(20_001) });
  await page.locator('#shares-text', { hasText: 'photo.jpg and Text.txt' }).waitFor();
  assert.equal(await page.locator('#sent .name', { hasText: /jpg/ }).count(), 0);
  await page.reload();
  await page.locator('#shares-text', { hasText: 'photo.jpg and Text.txt' }).waitFor();
  await page.getByRole('button', { name: 'Discard' }).click();
  await page.locator('#shares').waitFor({ state: 'hidden' });
  await empty(page);

  await fill(page, 98);
  await share(page, photos, { title: 'one.jpg', text: 'Our holiday' });
  await page.locator('#shares-text', { hasText: 'one.jpg, two.jpg and Our holiday' }).waitFor();
  assert.equal(await page.locator('#sent .name', { hasText: /jpg/ }).count(), 0);
  await empty(page);
  await page.locator('#send-shares').click();
  await textWith(laptop.page, 'Our holiday').waitFor();
  await page.reload();
  await laptop.page.reload();
  await textWith(laptop.page, 'Our holiday').waitFor();
  const rows = await laptop.page
    .locator('#arrivals li')
    .evaluateAll((all) =>
      all.map((li) => [li.querySelector('.name, .words').textContent, li.classList.contains('together')]),
    );
  assert.deepEqual(rows, [
    ['one.jpg', false],
    ['two.jpg', true],
    ['Our holiday', true],
  ]);
  await laptop.page.getByText('with these 2 files').waitFor();
  await shot(laptop.page, 'caption');
  assert.deepEqual(await sent(page), ['one.jpg', 'two.jpg', 'Our holiday']);
  await tidy();
  passed++;
});

test('the words of sent texts can be hidden on this device', async () => {
  const { page } = laptop;
  await type(page, 'my pin is 4711');
  await page.locator('#sent .name', { hasText: '4711' }).waitFor();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByLabel('Hide text previews').check();
  await shot(page, 'devices-desktop');
  await page.locator('#close-devices').click();
  const isHidden = async () => {
    assert.deepEqual(await sent(page), ['Text']);
    // Not only the number: the ID of a device, which is in there too, can contain that by chance.
    assert.ok(!(await page.locator('#send').innerHTML()).includes('my pin'));
  };
  await isHidden();
  await page.reload();
  await page.locator('#sent li').waitFor();
  await isHidden();
  await textWith(phone.page, '4711').waitFor();
  await page.getByRole('button', { name: 'Devices', exact: true }).click();
  await page.getByLabel('Hide text previews').uncheck();
  await page.locator('#close-devices').click();
  assert.deepEqual(await sent(page), ['my pin is 4711']);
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

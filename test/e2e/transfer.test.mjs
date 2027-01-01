// The whole journey between two devices: sign-in, pairing, a large file that is cut off, push, share menu, blocked networks.
import assert from 'node:assert/strict';
import { createHash, randomBytes, webcrypto } from 'node:crypto';
import { closeSync, createReadStream, openSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { notified, PHONE, ready, share, signIn, startBrowsers, waitForProgress } from '../helpers/browser.mjs';
import { pushReceiver } from '../helpers/push.mjs';
import { connect, OWNER, startServer } from '../helpers/server.mjs';

const SIZE = Number(process.env.SIZE_MB || 300) * 1e6;
const sha = async (path) => {
  const hash = createHash('sha256');
  for await (const c of createReadStream(path)) hash.update(c);
  return hash.digest('hex');
};
const step = (name) => console.log(`ok   ${name}`);
const shot = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
};

test('files cross between a laptop and a phone', async (t) => {
  const server = await startServer();
  const { base, outside, vapidPublic } = server;
  const { pushes } = outside;
  const browsers = startBrowsers(base);
  const { dir, problems } = browsers;
  let passed = false;
  t.after(async () => {
    await browsers.stop(!passed);
    await server.stop();
  });

  /* ---- sign-in ---- */
  const laptop = await browsers.device('laptop');
  await laptop.page.goto(base);
  await shot(laptop.page, 'welcome');
  outside.github = { id: 99, login: OWNER.login };
  await signIn(laptop.page);
  await laptop.page.getByText('not on the list').waitFor();
  outside.github = { ...OWNER, login: 'renamed' };
  await signIn(laptop.page);
  await ready(laptop.page);
  await shot(laptop.page, 'laptop-empty');
  step('only the allowed GitHub account gets in, whatever its name');

  /* ---- pairing ---- */
  await laptop.page.getByRole('button', { name: 'Devices', exact: true }).click();
  await laptop.page.getByRole('button', { name: 'Show pairing code' }).click();
  const code = (await laptop.page.locator('#code').textContent()).replace(/ /g, '');
  assert.match(code, /^[0-9A-Z]{26}$/);
  await shot(laptop.page, 'pairing');
  await laptop.page.getByRole('button', { name: 'Close' }).click();

  let phone = await browsers.device('phone', PHONE);
  await phone.page.goto(base);
  await signIn(phone.page);
  await phone.page.getByRole('heading', { name: 'Pair this device' }).waitFor();
  await phone.page.getByLabel('Pairing code').fill('00000 00000 00000 00000 000000');
  await phone.page.getByRole('button', { name: 'Pair device' }).click();
  await phone.page.getByText('does not match').waitFor();
  await phone.page.goto('about:blank');
  await phone.page.goto(`${base}/#pair=${code}`);
  await phone.page.getByRole('heading', { name: 'From your other devices' }).waitFor();
  assert.ok(!phone.page.url().includes(code), 'code is removed from the address bar');
  await laptop.page.locator('#status', { hasText: 'online' }).waitFor();
  step('a wrong code is refused, the QR link pairs');

  /* ---- a third, silent device that only has a push subscription ---- */
  const tablet = pushReceiver();
  const keyId = await laptop.page.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).id);
  {
    const { send, next, ws } = await connect(base, OWNER);
    send({ type: 'hello', id: 'tablet-0001', name: 'Tablet', kind: 'mobile', keyId });
    send({ type: 'push', subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: tablet.keys } });
    await next((m) => m.devices?.some((d) => d.id === 'tablet-0001' && d.push));
    ws.close();
  }

  /* ---- a large file, cut off half way ---- */
  const big = join(dir, 'Holiday video.mp4');
  const fd = openSync(big, 'w');
  for (let left = SIZE; left > 0; left -= 1e7) writeSync(fd, randomBytes(Math.min(left, 1e7)));
  closeSync(fd);
  await laptop.page.setInputFiles('#picker', big);
  await phone.page.getByRole('button', { name: /^Download / }).click();
  await waitForProgress(phone.page, 25);
  await shot(phone.page, 'phone-moving');
  await shot(laptop.page, 'laptop-moving');
  await phone.close();
  await laptop.page.locator('#sent .detail', { hasText: 'waiting for' }).waitFor({ timeout: 40_000 });
  step('a transfer in progress is shown on both devices, and survives the phone closing');

  phone = await browsers.device('phone', PHONE);
  const downloading = phone.page.waitForEvent('download', { timeout: 180_000 });
  await phone.page.goto(base);
  const resumedAt = await phone.page.evaluate(
    async () =>
      (await (await ferry()).db.all('inbox'))[0] &&
      (async () => {
        const d = await (await navigator.storage.getDirectory()).getDirectoryHandle((await ferry()).folder);
        let n = 0;
        for await (const f of d.values()) n += (await f.getFile()).size;
        return n;
      })(),
  );
  assert.ok(resumedAt > SIZE * 0.2, `kept ${resumedAt} bytes`);
  const started = Date.now();
  const download = await downloading;
  const seconds = (Date.now() - started) / 1000;
  assert.equal(download.suggestedFilename(), 'Holiday video.mp4');
  assert.equal(await sha(await download.path()), await sha(big));
  await laptop.page.locator('#sent .detail', { hasText: /delivered to/ }).waitFor();
  step(
    `it resumed by itself from ${Math.round(resumedAt / 1e6)} MB, and all ${SIZE / 1e6} MB match (${Math.round((SIZE - resumedAt) / 1e6 / seconds)} MB/s here)`,
  );

  /* ---- push ---- */
  {
    assert.equal(pushes.length, 1);
    const { body, headers } = pushes[0];
    const [, head, claims, signature] = headers.authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=/);
    const verifier = await webcrypto.subtle.importKey(
      'raw',
      Buffer.from(vapidPublic, 'base64url'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    assert.ok(
      await webcrypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        verifier,
        Buffer.from(signature, 'base64url'),
        Buffer.from(`${head}.${claims}`),
      ),
    );
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://fcm.googleapis.com');
    const plain = tablet.open(body);
    assert.ok(
      !body.includes('Holiday') && !JSON.stringify(plain).includes('Holiday'),
      'the server and push service never see the file name',
    );
    const news = await laptop.page.evaluate(
      async ({ from, sealed }) =>
        (await ferry()).unseal((await (await ferry()).db.get('kv', 'keys')).seal, from, 'tablet-0001', sealed),
      plain,
    );
    assert.equal(news.name, 'Holiday video.mp4');
    step('a closed device gets a push, with the file name sealed');
  }
  await phone.context.grantPermissions(['notifications'], { origin: base });
  const sealed = await laptop.page.evaluate(
    async (to) => {
      const k = await (await ferry()).db.get('kv', 'keys');
      return {
        from: await (await ferry()).db.get('kv', 'deviceId'),
        sealed: await (await ferry()).seal(k.seal, await (await ferry()).db.get('kv', 'deviceId'), to, {
          name: 'Report.pdf',
          count: 1,
          size: 2.4e6,
          device: 'Laptop',
        }),
      };
    },
    await phone.page.evaluate(async () => (await ferry()).db.get('kv', 'deviceId')),
  );
  const cdp = await phone.context.newCDPSession(phone.page);
  const registered = new Promise((resolve) =>
    cdp.on(
      'ServiceWorker.workerRegistrationUpdated',
      ({ registrations }) => registrations[0] && resolve(registrations[0].registrationId),
    ),
  );
  await cdp.send('ServiceWorker.enable');
  const registrationId = await registered;
  await phone.page.goto('about:blank');
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: base, registrationId, data: JSON.stringify(sealed) });
  await notified(phone.context);
  await phone.page.goto(base);
  const note = await phone.page.evaluate(
    async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => [n.title, n.body])[0],
  );
  assert.deepEqual(note, ['Report.pdf', '2.4 MB from Laptop. Open to download.']);
  step('the notification shows the file name and sender');

  /* ---- Android share menu, phone to laptop ---- */
  await ready(phone.page);
  await share(phone.page, [
    ['Notițe și poze.txt', 'hello from the phone'],
    ['empty.txt', ''],
  ]);
  await laptop.page.getByRole('button', { name: 'Download Notițe și poze.txt' }).waitFor();
  await shot(laptop.page, 'laptop-arrivals');
  const got = [];
  laptop.page.on('download', (d) => got.push(d));
  await laptop.page.getByRole('button', { name: 'Download all' }).click();
  await phone.page.locator('#sent .detail', { hasText: 'delivered to' }).nth(1).waitFor();
  await phone.page.waitForTimeout(500);
  assert.deepEqual(got.map((d) => d.suggestedFilename()).sort(), ['Notițe și poze.txt', 'empty.txt'].sort());
  await phone.page.emulateMedia({ colorScheme: 'dark' });
  await shot(phone.page, 'phone-sent');
  await phone.page.emulateMedia({ colorScheme: 'light' });
  step('files shared from the phone arrive on the laptop');

  /* ---- offline sender, withdraw, and a file that disappears ---- */
  const gone = join(dir, 'moved.bin');
  writeFileSync(gone, randomBytes(5e6));
  await laptop.page.setInputFiles('#picker', gone);
  await phone.page.getByRole('button', { name: 'Download moved.bin' }).waitFor();
  await laptop.page.getByRole('button', { name: 'Remove moved.bin' }).click();
  await phone.page.getByRole('button', { name: 'Download moved.bin' }).waitFor({ state: 'detached' });
  step('removing a file withdraws it from the other device');

  await laptop.page.setInputFiles('#picker', gone);
  await phone.page.getByRole('button', { name: 'Download moved.bin' }).waitFor();
  await laptop.page.waitForTimeout(1000);
  await laptop.page.reload();
  await phone.page.getByRole('button', { name: 'Download moved.bin' }).waitFor();
  const again = phone.page.waitForEvent('download');
  await phone.page.getByRole('button', { name: 'Download moved.bin' }).click();
  assert.equal(await sha(await (await again).path()), await sha(gone));
  step('an offered file survives reloading the sender');

  /* ---- drag and drop, to one chosen device ---- */
  await laptop.page.locator('.target', { hasText: 'Android phone' }).click();
  const dragged = await laptop.page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(['dropped'], 'dropped.txt', { type: 'text/plain' }));
    return d;
  });
  await laptop.page.dispatchEvent('#quay', 'dragenter', { dataTransfer: dragged });
  assert.ok(await laptop.page.locator('#veil').isVisible());
  await laptop.page.dispatchEvent('#quay', 'drop', { dataTransfer: dragged });
  await phone.page.getByRole('button', { name: 'Download dropped.txt' }).waitFor();
  assert.match(await laptop.page.locator('#sent .detail').first().textContent(), /waiting for Android phone$/);
  step('dropping a file sends it to the chosen device only');

  /* ---- networks that keep devices apart ---- */
  await laptop.page.evaluate(() => {
    RTCPeerConnection.prototype.addIceCandidate = async () => {};
    const set = RTCPeerConnection.prototype.setRemoteDescription;
    RTCPeerConnection.prototype.setRemoteDescription = function (d) {
      return set.call(this, { type: d.type, sdp: d.sdp.replace(/a=candidate.*\r\n/g, '') });
    };
  });
  await phone.page.evaluate(() => {
    RTCPeerConnection.prototype.addIceCandidate = async () => {};
  });
  await phone.page.getByRole('button', { name: 'Download dropped.txt' }).click();
  await phone.page.getByText("Couldn't reach the other device").waitFor({ timeout: 60_000 });
  // Since the notifications were allowed above, this browser really blocks the microphone, and hides the address.
  await phone.page.locator('#arrivals .help', { hasText: 'it is blocked for Ferry' }).waitFor();
  assert.equal(await phone.page.getByRole('button', { name: 'Allow local connections' }).count(), 0);
  await shot(phone.page, 'phone-blocked');
  await laptop.page.reload();
  await phone.page.reload();
  await phone.page.locator('#arrivals .detail', { hasText: 'in your downloads' }).filter({ hasText: '7 B' }).waitFor();
  step('a blocked connection is explained, and works once the network allows it');

  /* ---- second tab ---- */
  const second = await laptop.context.newPage();
  await second.goto(base);
  await laptop.page.getByRole('heading', { name: 'open in another tab' }).waitFor();
  await laptop.page.getByRole('button', { name: 'Use this tab' }).click();
  await second.getByRole('heading', { name: 'open in another tab' }).waitFor();
  await second.close();
  step('only one tab is active at a time');

  /* ---- starting pairing again ---- */
  await phone.page.evaluate(async () => (await ferry()).db.remove('kv', 'keys'));
  await phone.page.reload();
  await phone.page.getByRole('heading', { name: 'Pair this device' }).waitFor();
  phone.page.once('dialog', (d) => d.accept());
  await phone.page.getByRole('button', { name: 'Start again' }).click();
  await phone.page.getByRole('heading', { name: 'From your other devices' }).waitFor();
  await laptop.page.getByRole('heading', { name: 'Pairing was started again' }).waitFor();
  const before = await phone.page.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).code);
  await phone.page.getByRole('button', { name: 'Devices', exact: true }).click();
  await phone.page.getByRole('button', { name: 'Show pairing code' }).click();
  await shot(phone.page, 'phone-devices');
  phone.page.once('dialog', (d) => d.accept());
  await Promise.all([
    phone.page.waitForEvent('load'),
    phone.page.getByRole('button', { name: 'Replace this code' }).click(),
  ]);
  await phone.page.getByRole('heading', { name: 'From your other devices' }).waitFor();
  assert.notEqual(await phone.page.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).code), before);
  step('starting again or replacing the code locks out the old pairing');

  assert.deepEqual(problems, [], 'no errors in either browser');
  passed = true;
});

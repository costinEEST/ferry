// What the page says about a file that was compared, about the other devices, and about a connection that failed.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PHONE, pairingCode, ready, signIn, startBrowsers } from '../helpers/browser.mjs';
import { connect, OWNER, startServer } from '../helpers/server.mjs';

const TESTS = 7;
let server;
let browsers;
let laptop;
let phone;
let keyId;
let [L, P] = [];
let passed = 0;

/** Tests set what the browser says about the microphone, and see what the page asks for. A real browser without a
    person can't answer the question. The addresses are hidden for real. */
const standIn = (context) =>
  context.addInitScript(() => {
    if (location.protocol === 'about:') return;
    const mic = { asked: 0, stopped: 0, state: sessionStorage.mic ?? 'prompt', watching: [] };
    globalThis.mic = mic;
    mic.listeners = () => mic.watching.filter(({ onchange }) => onchange).length;
    mic.set = (state) => {
      mic.state = sessionStorage.mic = state;
      for (const permission of [...mic.watching]) permission.onchange?.();
    };
    navigator.permissions.query = async ({ name }) => {
      if (name !== 'microphone' || mic.state === 'unsupported') throw new TypeError('Not supported');
      const permission = { state: mic.state, onchange: null };
      mic.watching.push(permission);
      return permission;
    };
    navigator.mediaDevices.getUserMedia = async () => {
      mic.asked++;
      if (mic.willBe) mic.set(mic.willBe); // a browser changes its answer at the same time
      if (mic.refuses) throw new DOMException('No', mic.refuses);
      mic.set('granted');
      return { getTracks: () => [{ stop: () => mic.stopped++ }] };
    };
    // A network that keeps devices apart, for as long as `isApart`.
    const { addIceCandidate, setRemoteDescription } = RTCPeerConnection.prototype;
    RTCPeerConnection.prototype.addIceCandidate = async function (candidate) {
      if (!globalThis.isApart) return addIceCandidate.call(this, candidate);
    };
    RTCPeerConnection.prototype.setRemoteDescription = function (d) {
      const sdp = globalThis.isApart ? d.sdp.replace(/a=candidate.*\r\n/g, '') : d.sdp;
      return setRemoteDescription.call(this, { type: d.type, sdp });
    };
  });

before(async () => {
  server = await startServer();
  browsers = startBrowsers(server.base);
  laptop = await browsers.device('laptop');
  phone = await browsers.device('phone', { ...PHONE, permissions: [] });
  await standIn(phone.context);
  await standIn(laptop.context);
  [L, P] = [laptop.page, phone.page];
  for (const page of [L, P]) page.setDefaultTimeout(25_000);
  await L.goto(server.base);
  await signIn(L);
  await ready(L);
  keyId = await L.evaluate(async () => (await (await ferry()).db.get('kv', 'keys')).id);
  await P.goto(`${server.base}/#pair=${await pairingCode(L)}`);
  await signIn(P);
  await ready(P);
  await L.locator('#status', { hasText: 'Android phone online' }).waitFor();
});
after(async () => {
  await browsers?.stop(passed < TESTS);
  await server?.stop();
});

const shot = async (page, name) => {
  if (process.env.SHOTS) await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
};
const offer = async (name, data = 'x') => {
  writeFileSync(join(browsers.dir, name), data);
  await L.setInputFiles('#picker', join(browsers.dir, name));
  await P.getByRole('button', { name: `Download ${name}` }).waitFor();
};
const arrival = (name) => P.locator('#arrivals li', { hasText: name });
const sent = (name) => L.locator('#sent li', { hasText: name });
/** Another device of the same account, without a browser. */
const extra = async (id, name, protocol) => {
  const device = await connect(server.base, OWNER);
  device.send({ type: 'hello', id, name, kind: 'mobile', keyId, protocol });
  return device;
};
const isDark = (page) => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);

test('a compared file says so on its own line, on both devices, also after a reload', async () => {
  await offer('Ferry-check.txt', 'forty-two');
  await P.getByRole('button', { name: 'Download Ferry-check.txt' }).click();
  for (let round = 0; round < 2; round++) {
    await arrival('Ferry-check.txt').getByText('Verified — identical to the original').waitFor();
    await sent('Ferry-check.txt').getByText('Verified', { exact: false }).waitFor();
    assert.match(await arrival('Ferry-check.txt').locator('.detail').textContent(), /^9 B from .+, in your downloads$/);
    assert.equal(await sent('Ferry-check.txt').locator('.detail').textContent(), '9 B, delivered to Android phone');
    assert.equal(
      await sent('Ferry-check.txt').locator('.proof').textContent(),
      '✓ Verified',
      'there is only one device',
    );
    for (const row of [arrival('Ferry-check.txt'), sent('Ferry-check.txt')]) {
      const [above, below] = [await row.locator('.detail').boundingBox(), await row.locator('.proof').boundingBox()];
      assert.ok(below.y >= above.y + above.height - 1, 'a line of its own');
      assert.doesNotMatch(await row.locator('.proof').ariaSnapshot(), /✓/, 'the tick is only for the eye');
    }
    await shot(P, `verified-phone-${round}`);
    await shot(L, `verified-laptop-${round}`);
    await Promise.all([L.reload(), P.reload()]);
    await Promise.all([ready(L), ready(P)]);
  }
  passed++;
});

test('with several devices the list says which ones compared their copy, and a text says nothing', async () => {
  const [old, tablet] = [await extra('old-tablet-1', 'Old tablet', 3), await extra('new-tablet-1', 'New tablet', 4)];
  await L.locator('#target-list', { hasText: 'New tablet' }).waitFor();
  const change = (changes) =>
    L.evaluate(async (changes) => {
      const { db } = await ferry();
      const [item] = await db.all('outbox');
      await db.put('outbox', { ...item, ...changes });
    }, changes);
  const phoneId = await P.evaluate(async () => (await ferry()).db.get('kv', 'deviceId'));
  const lines = async () => {
    await L.reload();
    await ready(L);
    await L.locator('#status', { hasText: 'New tablet' }).waitFor();
    return sent('Ferry-check.txt').locator('.proof').allTextContents();
  };
  assert.deepEqual(await lines(), ['✓ Verified on Android phone'], 'two others still wait');
  await change({ got: [phoneId, 'new-tablet-1', 'old-tablet-1'], checked: [phoneId, 'new-tablet-1'] });
  assert.deepEqual(await lines(), [
    '✓ Verified on Android phone and New tablet',
    'Not verified on Old tablet, which has an older Ferry',
  ]);
  assert.equal(
    await sent('Ferry-check.txt').locator('.detail').textContent(),
    '9 B, delivered to Android phone, New tablet and Old tablet',
  );
  await shot(L, 'verified-several');
  // Updated since then, so its version is not the reason that can be seen now.
  await change({ got: [phoneId, 'new-tablet-1'], checked: [phoneId] });
  assert.deepEqual(await lines(), ['✓ Verified on Android phone', 'Not verified on New tablet']);
  await change({ got: ['old-tablet-1'], checked: [], to: ['old-tablet-1'] });
  assert.deepEqual(await lines(), ['Not verified. The other device has an older Ferry.']);
  await change({ got: [phoneId], checked: [phoneId], to: null, kind: 'text' });
  assert.deepEqual(await lines(), [], 'a text');
  await change({ kind: undefined });
  await lines();

  // The third device gets it while the page already knows about the first.
  old.ws.close();
  tablet.ws.close();
  const third = await browsers.device('third');
  await third.page.goto(`${server.base}/#pair=${await pairingCode(L)}`);
  await signIn(third.page);
  await ready(third.page);
  await L.evaluate(() => {
    const { send } = RTCDataChannel.prototype;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string') send.call(this, data); // the file itself never leaves
    };
  });
  await third.page.getByRole('button', { name: 'Download Ferry-check.txt' }).click();
  await sent('Ferry-check.txt').locator('.crossing').waitFor();
  assert.deepEqual(await sent('Ferry-check.txt').locator('.proof').allTextContents(), ['✓ Verified on Android phone']);
  await third.close();
  await L.reload();
  await ready(L);
  await L.getByRole('button', { name: 'Remove Ferry-check.txt' }).click();
  await P.getByRole('button', { name: 'Clear Ferry-check.txt' }).click();
  passed++;
});

test('the header stays small and whole on narrow screens, with long names and large letters', async () => {
  const others = [
    await extra('long-name-01', 'Extraordinarily-long-laptop-name-upstair', 4),
    await extra('long-name-02', 'The other telephone with a very long nam', 4),
  ];
  await P.locator('#status', { hasText: 'Extraordinarily' }).waitFor();
  /** An emulated phone makes `innerWidth` larger when something is too wide, so compare with the real width. */
  const measure = (width) =>
    P.evaluate((width) => {
      const box = (query) => document.querySelector(query).getBoundingClientRect().toJSON();
      const line = Number.parseFloat(getComputedStyle(document.querySelector('#status')).lineHeight);
      return {
        extra: Math.max(document.documentElement.scrollWidth, innerWidth) - width,
        line,
        width,
        ...{ title: box('h1'), status: box('#status'), button: box('#open-devices'), header: box('header') },
      };
    }, width);
  const isInside = ({ width, title, status, button, header, extra }, what) => {
    assert.equal(extra, 0, `${what}: nothing to scroll sideways`);
    for (const [name, box] of Object.entries({ title, status, button }))
      assert.ok(box.left >= 0 && box.right <= width && box.bottom <= header.bottom, `${what}: all of ${name} shows`);
    const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
    assert.ok(apart(title, status) && apart(status, button) && apart(title, button), `${what}: nothing overlaps`);
  };
  const isLow = (seen, what, lines = 2) => {
    const { title, button, status, line } = seen;
    isInside(seen, what);
    assert.ok(title.top < button.bottom && button.top < title.bottom, `${what}: the name and the button share a row`);
    assert.ok(status.top >= Math.max(title.bottom, button.bottom), `${what}: the status is below them`);
    assert.ok(status.height <= lines * line + 1, `${what}: ${lines} lines at most`);
    assert.ok(button.height >= 44, `${what}: easy to touch`);
  };
  for (const colorScheme of ['light', 'dark']) {
    await P.emulateMedia({ colorScheme });
    assert.equal(await isDark(P), colorScheme === 'dark');
    for (const width of [320, 360, 375, 390, 412, 430]) {
      await P.setViewportSize({ width, height: 800 });
      isLow(await measure(width), `${width} ${colorScheme}`);
    }
    await shot(P, `header-long-${colorScheme}`);
    await P.setViewportSize({ width: 1200, height: 800 });
    const wide = await measure(1200);
    isInside(wide, `1200 ${colorScheme}`);
    assert.ok(wide.status.left >= wide.title.right && wide.status.right <= wide.button.left, 'one row, as before');
  }
  const whole = await P.locator('#status').textContent();
  assert.match(whole, /Extraordinarily-long-laptop-name-upstair.*The other telephone with a very long nam.* online$/);

  await P.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  for (const width of [320, 360, 375, 390, 412, 430]) {
    await P.setViewportSize({ width, height: 800 });
    isLow(await measure(width), `${width}, letters twice as large`, 5);
    const size = await P.locator('#open-devices').evaluate((node) =>
      Number.parseFloat(getComputedStyle(node).fontSize),
    );
    assert.equal(size, 34, 'the button has the full size');
  }

  // The name of a single device is never cut off, however wide its letters are.
  let before;
  const rename = async (name) => {
    L.once('dialog', (dialog) => {
      before ??= dialog.defaultValue();
      dialog.accept(name);
    });
    await L.getByRole('button', { name: 'Devices', exact: true }).click();
    await L.getByRole('button', { name: 'Rename this device' }).click();
    await L.locator('#close-devices').click();
    await P.waitForFunction((words) => document.querySelector('#status').textContent.includes(words), name);
  };
  const wide = ['W'.repeat(40), 'WWWWW WWWWW WWWWW WWWWW WWWWW WWWWW 1234'];
  await P.setViewportSize({ width: 320, height: 800 });
  await rename(wide[1]);
  isLow(await measure(320), 'a wide name among others, letters twice as large', 5);
  assert.equal(await P.locator('#status').getAttribute('class'), 'list');
  for (const { ws } of others) ws.close();
  await P.locator('#status', { hasText: new RegExp(`^${wide[1]} online$`) }).waitFor();
  assert.equal(await P.locator('#status').getAttribute('class'), '', 'one device is no list');
  for (const name of wide) {
    await rename(name);
    for (const size of ['100%', '200%']) {
      await P.evaluate((size) => {
        document.documentElement.style.fontSize = size;
      }, size);
      for (const width of [320, 360, 375, 390, 412, 430, 1200]) {
        await P.setViewportSize({ width, height: 800 });
        const what = `${name.slice(0, 6)}, ${width}, ${size}`;
        if (width < 1200) isLow(await measure(width), what, Number.POSITIVE_INFINITY);
        else isInside(await measure(width), what);
        // Where the words really are, whatever box they are in.
        const isWhole = await P.evaluate(() => {
          const range = document.createRange();
          range.selectNodeContents(document.querySelector('#status'));
          const box = document.querySelector('#status').getBoundingClientRect();
          const all = range.getBoundingClientRect();
          return all.bottom <= box.bottom + 1 && all.right <= box.right + 1;
        });
        assert.ok(isWhole, `${what}: shows whole`);
        if (width === 320) await shot(P, `header-wide-name-${size.slice(0, 3)}`);
      }
    }
  }
  await rename(before);
  await P.setViewportSize(PHONE.viewport);
  await P.emulateMedia({ colorScheme: null });
  await P.reload();
  await ready(P);
  passed++;
});

test('the lamp and the words in the header agree, are said once, and leave no gap when there are none', async () => {
  await P.locator('#status', { hasText: /^(?!.* and ).+ online$/ }).waitFor(); // one device, whatever the system calls it
  for (const width of [360, 375, 390, 412, 430]) {
    await P.setViewportSize({ width, height: 844 });
    const [header, button] = [await P.locator('header').boundingBox(), await P.locator('#open-devices').boundingBox()];
    assert.ok(header.height <= 90, `${width}: one line of status takes little room, not ${header.height}`);
    assert.equal(button.height, 44, 'still easy to touch');
    assert.ok(button.y >= 5, 'and all of its focus ring shows');
  }
  await P.setViewportSize(PHONE.viewport);
  const lamp = () => P.locator('#lamp').getAttribute('class');
  assert.equal(await lamp(), 'lamp on');
  assert.equal(await P.locator('#lamp').getAttribute('aria-hidden'), 'true');
  assert.equal(await P.getByRole('status').first().textContent(), await P.locator('#status').textContent());
  await P.evaluate(() => {
    globalThis.said = 0;
    new MutationObserver(() => globalThis.said++).observe(document.querySelector('#status'), {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  await offer('Another.txt'); // draws the page again
  await L.getByRole('button', { name: 'Remove Another.txt' }).click();
  await P.getByRole('button', { name: 'Download Another.txt' }).waitFor({ state: 'detached' });
  assert.equal(await P.evaluate(() => globalThis.said), 0, 'the same words are not said again');

  await L.goto('about:blank');
  await P.locator('#status', { hasText: 'No other device is open' }).waitFor();
  assert.equal((await lamp()).trim(), 'lamp');
  await phone.context.setOffline(true);
  await P.evaluate(() => dispatchEvent(new Event('offline')));
  await phone.context.setOffline(false);
  await L.goto(server.base);
  await ready(L);
  await P.locator('#status', { hasText: /online$/ }).waitFor();

  const empty = await P.evaluate(() => {
    const [status, header] = [document.querySelector('#status'), document.querySelector('header')];
    const words = status.textContent;
    status.textContent = '';
    const seen = [header.offsetHeight, document.querySelector('#open-devices').offsetHeight];
    const isLampThere = document.querySelector('#lamp').checkVisibility();
    status.textContent = words;
    return { seen, isLampThere };
  });
  assert.equal(empty.seen[0] - empty.seen[1], 16, 'only the same space above and below the button');
  assert.equal(empty.isLampThere, false);
  passed++;
});

test('after a failed connection the help is at the file, asks only when pressed, and goes when it works', async () => {
  const allow = P.locator('#arrivals').getByRole('button', { name: 'Allow local connections' });
  const help = P.locator('#arrivals .help');
  const asked = () => P.evaluate(() => globalThis.mic.asked);
  await offer('Hotspot.txt', 'over there');
  await offer('Second.txt', 'too');
  for (const page of [L, P])
    await page.evaluate(() => {
      globalThis.isApart = true;
    });
  await P.getByRole('button', { name: 'Download all' }).click();
  await help.waitFor({ timeout: 60_000 });
  await arrival('Hotspot.txt').locator('.problem').waitFor({ timeout: 60_000 }); // one file after the other
  assert.equal(await help.count(), 1, 'once for the device, not for each file');
  assert.match(
    await arrival('Hotspot.txt').locator('.problem').textContent(),
    /No direct connection could be made\. Use the same Wi-Fi or hotspot on both\.$/,
  );
  assert.equal(await P.locator('#trouble').evaluate((node) => node.open), false, 'nothing has to be looked for');
  assert.match(await help.textContent(), /hides this device’s local address.*turns the microphone off at once/);
  // The laptop shows its address, so it says where to press.
  await L.locator('#send-help', { hasText: 'Choose “Allow local connections” on Android phone' }).waitFor();
  assert.equal(await L.locator('#send-help button:visible').count(), 0);
  await L.getByText('Connection details').click();
  await L.locator('#connections dd', { hasText: /^Direct connection failed at \d/ }).waitFor();
  assert.equal(await asked(), 0, 'nobody pressed anything');
  for (const width of [320, 390]) {
    await P.setViewportSize({ width, height: 844 });
    const seen = await P.evaluate(() => [document.documentElement.scrollWidth, innerWidth, visualViewport.scale]);
    assert.deepEqual(seen, [width, width, 1], 'nothing is too wide');
  }
  await shot(P, 'help-phone');
  await shot(L, 'help-laptop');

  // Refused with the keyboard. The browser says so and changes its answer at once, and the button goes.
  const focus = () =>
    P.evaluate(() => {
      const node = document.activeElement;
      return [node.tagName, node.closest('.help, #trouble, li')?.className.trim() ?? '', node.textContent.slice(0, 40)];
    });
  const told = ['P', 'help', 'This browser hides this device’s local a'];
  await P.evaluate(() => Object.assign(globalThis.mic, { refuses: 'NotAllowedError', willBe: 'denied' }));
  await allow.focus();
  await P.keyboard.press('Enter');
  await help.getByText('it is blocked for Ferry').waitFor();
  assert.deepEqual(await focus(), told, 'the focus is at the explanation');
  await offer('Drawn again.txt');
  assert.deepEqual(await focus(), told, 'and stays there');
  await P.keyboard.press('Tab');
  assert.match((await focus())[2], /^Try again/, 'from there it goes on to the next file');
  // The same when it is changed in the browser's settings, and nobody else's focus is taken.
  await P.evaluate(() => Object.assign(globalThis.mic, { refuses: null, willBe: null }));
  await P.evaluate(() => globalThis.mic.set('prompt'));
  await allow.focus();
  await P.evaluate(() => globalThis.mic.set('denied'));
  await help.getByText('it is blocked for Ferry').waitFor();
  assert.deepEqual(await focus(), told);
  await P.evaluate(() => globalThis.mic.set('prompt'));
  await allow.waitFor();
  await P.locator('#open-devices').focus();
  await P.evaluate(() => globalThis.mic.set('denied'));
  await help.getByText('it is blocked for Ferry').waitFor();
  assert.deepEqual((await focus())[2], 'Devices');
  await P.evaluate(() => {
    globalThis.mic.set('prompt');
    globalThis.mic.asked = 0;
  });
  // The button under Connection details.
  await P.getByText('Connection details').click();
  await P.locator('#local-access').focus();
  await P.evaluate(() => globalThis.mic.set('denied'));
  await P.waitForFunction(() => document.activeElement.id === 'local-state');
  await P.evaluate(() => globalThis.mic.set('prompt'));
  await P.waitForFunction(() => document.activeElement.id === 'local-access');
  await P.getByText('Connection details').click();
  // Coming back to the page again and again leaves one listener.
  for (let i = 0; i < 5; i++) await P.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await P.waitForTimeout(200);
  assert.equal(await P.evaluate(() => globalThis.mic.listeners()), 1);

  // Whatever the browser says about the microphone.
  const set = (state) => P.evaluate((state) => globalThis.mic.set(state), state);
  await set('denied');
  await help.getByText('it is blocked for Ferry').waitFor();
  assert.equal(await help.getByRole('button').count(), 0, 'no button that can’t work');
  await shot(P, 'help-denied');
  await set('prompt');
  await allow.waitFor();
  await P.evaluate(() => {
    globalThis.mic.refuses = 'NotAllowedError';
  });
  await allow.click();
  await P.locator('#toast', { hasText: 'Not allowed' }).waitFor();
  await P.evaluate(() => {
    globalThis.mic.refuses = 'NotFoundError';
  });
  await allow.click();
  await P.locator('#toast', { hasText: 'found no microphone' }).waitFor();
  await set('unsupported');
  assert.equal(await allow.count(), 1, 'a browser that doesn’t tell can still be asked');
  await set('prompt');

  // With the keyboard, and the focus stays while the page is drawn again.
  await P.evaluate(() => {
    globalThis.mic.refuses = null;
  });
  const inHelp = () => P.evaluate(() => document.activeElement.closest('.help')?.querySelector('button').textContent);
  await arrival('Second.txt').getByRole('button', { name: 'Cancel' }).focus();
  await P.keyboard.press('Tab');
  assert.equal(await inHelp(), 'Allow local connections', 'the next stop after the buttons of the file');
  await offer('Meanwhile.txt');
  assert.equal(await inHelp(), 'Allow local connections');
  await P.keyboard.press('Enter');
  await help.getByText('Local connections are allowed now. Try again.').waitFor();
  assert.equal(await inHelp(), 'Try again');
  assert.deepEqual(
    await P.evaluate(() => [globalThis.mic.asked, globalThis.mic.stopped]),
    [3, 1],
    'and it is off again',
  );
  await shot(P, 'help-allowed');

  for (const page of [L, P])
    await page.evaluate(() => {
      globalThis.isApart = false;
    });
  // The laptop's turn to lose what has the focus: its help goes when the connection works.
  await L.evaluate(() => {
    const text = document.querySelector('#send-help .help p');
    text.focus();
    globalThis.hadFocus = document.activeElement === text;
  });
  assert.ok(await L.evaluate(() => globalThis.hadFocus));
  await P.keyboard.press('Enter');
  await help.waitFor({ state: 'detached' });
  assert.match((await focus()).join(), /^LI,.*,Second\.txt/, 'the row of the file, and not its Cancel button');
  for (const name of ['Hotspot.txt', 'Second.txt']) await arrival(name).locator('.verified').waitFor();
  assert.match((await focus()).join(), /^LI,.*,Second\.txt/, 'still, after all that was drawn meanwhile');
  await L.locator('#send-help > *').waitFor({ state: 'detached' });
  assert.equal(await L.evaluate(() => document.activeElement.id), 'send-title');
  await arrival('Second.txt').getByRole('button', { name: 'Clear' }).focus();
  await P.keyboard.press('Enter');
  await arrival('Second.txt').waitFor({ state: 'detached' });
  assert.equal(await P.evaluate(() => document.activeElement.id), 'receive-title', 'a row that is gone');
  await L.locator('#connections dd', { hasText: /^Direct connection worked at \d/ }).waitFor();
  await P.getByText('Connection details').click();
  // The addresses are really still hidden here: the stand-in only says that the microphone is allowed.
  await P.locator('#local-access').waitFor();
  passed++;
});

test('an error that nobody expected ends the transfer, and is not said to have worked', async () => {
  /** Each side needs one of these before anything else, where no other code expects an error. */
  const breakIt = (page, what) =>
    page.evaluate((what) => {
      globalThis.working = globalThis[what];
      globalThis[what] = class {
        constructor() {
          throw new TypeError('Something else');
        }
      };
    }, what);
  const failed = (page) => page.locator('#connections dd', { hasText: /^The transfer at .+ failed$/ }).waitFor();
  const unknown = (page) => page.locator('#connections .problem', { hasText: 'for an unknown reason' }).waitFor();
  await offer('Unexpected.txt');
  await breakIt(P, 'Worker');
  await P.getByRole('button', { name: 'Download Unexpected.txt' }).click();
  const again = P.getByRole('button', { name: 'Try again Unexpected.txt' });
  await again.waitFor();
  await Promise.all([failed(P), unknown(P)]);

  await P.evaluate(() => {
    globalThis.Worker = globalThis.working;
  });
  await breakIt(L, 'RTCPeerConnection');
  await again.click();
  await Promise.all([failed(L), unknown(L)]);
  await L.locator('#sent .crossing').waitFor({ state: 'detached' });
  await L.reload();
  await ready(L);
  await arrival('Unexpected.txt').locator('.verified').waitFor({ timeout: 60_000 });
  passed++;
});

test('no errors in any browser', () => {
  assert.deepEqual(browsers.problems, []);
  passed++;
});

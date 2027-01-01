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
  await laptop.page.locator('#status', { hasText: 'online' }).waitFor();
});
after(async () => {
  await browsers?.stop(passed < 17);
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
const small = (name) => {
  const path = join(browsers.dir, name);
  writeFileSync(path, 'x');
  return path;
};
const removeAll = async (page) => {
  const remove = page.locator('#sent').getByRole('button', { name: /^Remove/ });
  for (let n = await remove.count(); n > 0; n--) await remove.first().click();
};
/** `connections` in the page counts the ones it makes from now on. */
const countConnections = (page) =>
  page.evaluate(() => {
    globalThis.connections = 0;
    globalThis.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(...args) {
        super(...args);
        globalThis.connections++;
      }
    };
  });
/** Delays the encryption of one kind of message, and notes what is encrypted and what really goes out on the socket. */
const gate = (page) =>
  page.evaluate(() => {
    const { encrypt } = SubtleCrypto.prototype;
    const { send } = WebSocket.prototype;
    const kinds = new Map(); // a sealed message starts with its random IV
    const gate = { sealed: [], sent: [], release() {} };
    let held = null;
    let isHeld;
    let open;
    /** From the next message of this kind on. Resolves when there is one. */
    gate.hold = (kind) => {
      held = kind;
      gate.sealed = [];
      gate.sent = [];
      open = new Promise((resolve) => {
        gate.release = () => {
          held = null;
          resolve();
        };
      });
      return new Promise((resolve) => {
        isHeld = resolve;
      });
    };
    SubtleCrypto.prototype.encrypt = async function (algorithm, key, bytes) {
      const result = await encrypt.call(this, algorithm, key, bytes);
      const { t } = JSON.parse(new TextDecoder().decode(bytes));
      const start = btoa(String.fromCharCode(...algorithm.iv));
      kinds.set(start.replaceAll('+', '-').replaceAll('/', '_'), t);
      gate.sealed.push(t);
      if (t === held) {
        isHeld();
        await open;
      }
      return result;
    };
    WebSocket.prototype.send = function (data) {
      const message = data === 'ping' ? {} : JSON.parse(data);
      if (message.type === 'signal') gate.sent.push(kinds.get(message.sealed.slice(0, 16)));
      return send.call(this, data);
    };
    globalThis.gate = gate;
  });
const reload = async (page) => {
  await page.reload();
  await ready(page);
  await page.locator('#status', { hasText: 'online' }).waitFor();
};

test('a test shows how two devices are connected, on both, and touches nothing else', async () => {
  const { page } = laptop;
  await details(page);
  await row(page, 'Android phone').getByText('Direct connection: not tried yet').waitFor();
  await button(page, 'Android phone').focus();
  await page.keyboard.press('Enter');
  await page.locator('#toast', { hasText: 'The connection with Android phone works' }).waitFor();
  assert.match(await fact(page, 'Android phone', 'Last connection'), /^Direct/);
  assert.equal(await fact(page, 'Android phone', 'Transport'), 'UDP');
  assert.match(await fact(page, 'Android phone', 'Delay'), /^(\d+|Under 1) ms$/);
  assert.equal(await fact(page, 'Android phone', 'Speed'), 'Not known');
  assert.match(await fact(page, 'Android phone', 'Last result'), /^Direct connection worked at \d/);
  assert.ok(await button(page, 'Android phone').evaluate((node) => node === document.activeElement), 'the focus stays');
  await details(phone.page);
  await phone.page.locator('#connections dd', { hasText: /^Direct connection worked at \d/ }).waitFor();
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
  assert.match(
    await fact(page, 'Android phone', 'Last result'),
    /^Direct connection worked/,
    'nothing was tested, so nothing failed',
  );
  passed++;
});

test('while a file moves, both devices show the way and the speed, without drawing the list again', async () => {
  const big = join(browsers.dir, 'Holiday plans.bin');
  writeFileSync(big, '');
  truncateSync(big, 300e6);
  // On a fast machine the file could arrive before the test in the middle of it. So read it at 25 MB/s until then.
  await laptop.page.evaluate(() => {
    const { arrayBuffer } = Blob.prototype;
    Blob.prototype.arrayBuffer = async function () {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return arrayBuffer.call(this);
    };
    globalThis.fullSpeed = () => {
      Blob.prototype.arrayBuffer = arrayBuffer;
    };
  });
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
  await laptop.page.evaluate(() => globalThis.fullSpeed());
  // It keeps moving, but on a busy computer 300 MB can take longer than a minute.
  await laptop.page.locator('#sent .detail', { hasText: 'delivered to' }).waitFor({ timeout: 180_000 });
  for (const { page } of [laptop, phone]) {
    assert.equal(await page.locator('.way').count(), 0);
    await page.locator('#connections dd', { hasText: /^Direct connection worked at \d/ }).waitFor();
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
  // What was measured can be any number, so also the one of the account. Nothing else may be in those lines.
  const measured = /^(Delay: (Not known|Under 1 ms|\d+ ms)|Speed: (Not known|[\d.]+ [kMG]?B\/s))$/gm;
  assert.equal(text.match(measured)?.length, 2 * text.match(/^Last connection: /gm).length, text);
  const words = text.replace(measured, '').split('\n').slice(1).join('\n');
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
    assert.ok(!words.includes(secret), secret);
  assert.doesNotMatch(text, /\d+\.\d+\.\d+\.\d+|[\da-f]{1,4}:[\da-f]{1,4}:/i);
  passed++;
});

test('the result of a transfer is right however it ended, and while another one still runs', async () => {
  const big = (name) => {
    const path = join(browsers.dir, name);
    writeFileSync(path, '');
    truncateSync(path, 300e6);
    return path;
  };
  const [L, P] = [laptop.page, phone.page];
  const results = [
    [L, 'Android phone'],
    [P, 'Mac'],
  ];
  const shows = (page, text) => page.locator('#connections dd', { hasText: text }).waitFor();
  for (const page of [L, P]) await details(page);
  await L.setInputFiles('#picker', big('To the phone.bin'));
  await P.setInputFiles('#picker', big('To the laptop.bin'));
  await P.getByRole('button', { name: 'Download To the phone.bin' }).click();
  await L.getByRole('button', { name: 'Download To the laptop.bin' }).click();
  for (const page of [L, P]) await page.locator('#arrivals .way', { hasText: /B\/s/ }).waitFor();
  for (const [page] of results) await shows(page, 'Moving now');
  await P.locator('#arrivals li', { hasText: 'To the phone.bin' })
    .getByRole('button', { name: /^Cancel/ })
    .click();
  await L.locator('#sent .way').waitFor({ state: 'detached' });
  await P.waitForTimeout(1200); // one more look at the connection
  for (const [page] of results) await shows(page, 'Moving now'); // the other file
  await L.locator('#arrivals li', { hasText: 'To the laptop.bin' })
    .getByRole('button', { name: /^Cancel/ })
    .click();
  await shows(L, /^The transfer at .+ was cancelled$/);
  await shows(P, /^The transfer at .+ failed$/);
  await P.locator('#connections .problem', { hasText: "If you didn't cancel it" }).waitFor();
  assert.equal(await L.locator('#connections .problem:visible').count(), 0, 'cancelling is no problem');
  await P.waitForTimeout(1200);
  for (const page of [L, P]) assert.equal(await page.getByText('Moving now').count(), 0);
  await L.getByRole('button', { name: 'Copy details' }).click();
  await L.locator('#toast', { hasText: 'Copied' }).waitFor();
  const text = await L.evaluate(() => navigator.clipboard.readText());
  assert.match(text, /Last result: cancelled, transfer/);
  assert.doesNotMatch(text, /moving now/);

  // Between two tries nothing moves, although the page goes on by itself.
  await P.getByRole('button', { name: 'Download To the phone.bin' }).click();
  await shows(P, 'Moving now');
  const whileWaiting = await P.evaluate(async () => {
    const { getStats } = RTCPeerConnection.prototype;
    RTCPeerConnection.prototype.getStats = function () {
      RTCPeerConnection.prototype.getStats = getStats;
      this.close(); // the connection is lost
      return getStats.call(this);
    };
    const until = Date.now() + 20_000;
    while (!/Reconnecting to/.test(document.querySelector('#arrivals').textContent) && Date.now() < until)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const facts = [...document.querySelectorAll('#connections dd')].map((node) => node.textContent);
    return facts.at(-1).replace(/at .+ /, 'at … ');
  });
  assert.equal(whileWaiting, 'The transfer at … failed');
  await P.locator('#arrivals li', { hasText: 'To the phone.bin' })
    .getByRole('button', { name: /^Cancel/ })
    .click();

  const empty = join(browsers.dir, 'Nothing inside.txt');
  writeFileSync(empty, '');
  await L.setInputFiles('#picker', empty);
  await P.getByRole('button', { name: 'Download Nothing inside.txt' }).click();
  for (const page of [L, P]) await shows(page, /^Direct connection worked at \d/);
  for (const page of [L, P]) {
    const remove = page.locator('#sent').getByRole('button', { name: /^Remove/ });
    for (let n = await remove.count(); n > 0; n--) await remove.first().click();
  }
  passed++;
});

test('nothing is cut off or too wide on a narrow phone with long device names', async () => {
  const { page } = phone;
  await details(page);
  const rename = async (page, name) => {
    page.once('dialog', (dialog) => dialog.accept(name));
    await page.getByRole('button', { name: 'Devices', exact: true }).click();
    await page.getByRole('button', { name: 'Rename this device' }).click();
    await page.keyboard.press('Escape');
  };
  const long = 'Extraordinarily-long-laptop-name-upstairs';
  await rename(laptop.page, long);
  await rename(page, 'The other telephone with a very long name');
  await page.locator('#connections .name', { hasText: 'Extraordinarily' }).waitFor();
  const file = join(browsers.dir, 'To the phone.bin');
  writeFileSync(file, '');
  truncateSync(file, 300e6);
  await laptop.page.setInputFiles('#picker', file);
  await page.getByRole('button', { name: 'Download To the phone.bin' }).click();
  await page.locator('#arrivals .way', { hasText: /B\/s/ }).waitFor();
  for (const width of [320, 360]) {
    await page.setViewportSize({ width, height: 740 });
    const wide = await page.evaluate(() => {
      // The longest line there can be.
      document.querySelector('#arrivals .way').textContent =
        'Direct, likely same network, 38.5 MB/s, less than a minute left';
      const parts = document.querySelectorAll('#arrivals *, #trouble *');
      const cut = [...parts].filter(
        (node) =>
          node.checkVisibility() &&
          !node.closest('.route') &&
          node.scrollWidth > node.clientWidth + 1 &&
          getComputedStyle(node).display !== 'inline',
      );
      return {
        page: document.documentElement.scrollWidth - innerWidth,
        cut: cut.map((node) => `${node.className || node.tagName}: ${node.textContent}`),
      };
    });
    assert.deepEqual(wide, { page: 0, cut: [] }, `${width} pixels`);
    await shot(page, `narrow-${width}`);
  }
  await page
    .locator('#arrivals')
    .getByRole('button', { name: /^Cancel/ })
    .click();
  await page.setViewportSize(PHONE.viewport);
  await rename(page, 'Android phone');
  await rename(laptop.page, 'Mac');
  await laptop.page
    .locator('#sent')
    .getByRole('button', { name: /^Remove/ })
    .click();
  await row(laptop.page, 'Android phone').waitFor();
  passed++;
});

/** A page with the real connection code and a server that the test plays, without Ferry's own page around it. Its time
    runs 40 times as fast. */
async function probe() {
  const page = await laptop.context.newPage();
  await page.addInitScript(() => {
    const real = window.setTimeout;
    window.setTimeout = (run, ms, ...rest) => real(run, ms / 40, ...rest);
    globalThis.soon = (ms) => new Promise((resolve) => real(resolve, ms));
    globalThis.Hub = class extends EventTarget {
      online = true;
      sent = [];
      constructor(onsignal) {
        super();
        this.onsignal = onsignal;
      }
      device() {
        return { online: true };
      }
      async signal(_to, data) {
        this.sent.push(data.t);
        await this.onsignal?.(data);
      }
      interrupt() {
        this.online = false;
        this.dispatchEvent(new CustomEvent('devices'));
        this.online = true;
        this.dispatchEvent(new CustomEvent('devices'));
        this.dispatchEvent(new CustomEvent('ready'));
      }
      say(name, detail) {
        this.dispatchEvent(new CustomEvent(`peer:${name}`, { detail: { from: 'peer', ...detail } }));
      }
    };
    // Made beforehand, as Ferry does: on a busy computer the browser's own one is sometimes not ready in time.
    const certificate = RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });
    globalThis.question = async () => {
      const pc = new RTCPeerConnection({ certificates: [await certificate] });
      pc.createDataChannel('x');
      await pc.setLocalDescription();
      const sdp = pc.localDescription.toJSON();
      pc.close();
      return { from: 'peer', sid: 'sid', sdp };
    };
    globalThis.answerTo = async (offer) => {
      const pc = new RTCPeerConnection({ certificates: [await certificate] });
      await pc.setRemoteDescription(offer);
      await pc.setLocalDescription();
      const { type, sdp } = pc.localDescription;
      pc.close();
      return { type, sdp: sdp.replace(/a=candidate.*\r\n/g, '') };
    };
    /** The four ways to use a connection. Each gives how it ended. */
    globalThis.use = async (way, hub, signal = new AbortController().signal) => {
      const transfer = await import('/transfer.js');
      const request = await globalThis.question();
      const file = new Blob(['x']);
      const onProgress = () => {};
      const item = { id: 'i', size: 5 };
      const ends = {
        testConnection: () => transfer.testConnection({ hub, peer: 'peer', signal }),
        answerTest: () => transfer.answerTest({ hub, request, signal }),
        give: () => transfer.give({ hub, request, file, signal, onProgress }),
        receive: () =>
          transfer.receive({
            hub,
            peer: 'peer',
            item,
            folder: 'probe',
            storeAs: crypto.randomUUID(),
            signal,
            onProgress,
          }),
      }[way]();
      return Promise.race([
        ends.then(
          () => 'worked',
          (error) => `${error.code}, ${error.stage}`,
        ),
        globalThis.soon(4000).then(() => 'still waiting'),
      ]);
    };
  });
  await page.goto(`${server.base}/constants.js`);
  return page;
}

test('an interruption of the server connection is told as such, but only until an answer arrives', async () => {
  const page = await probe();
  const result = await page.evaluate(async () => {
    const { Hub, use, answerTo } = globalThis;
    const cut = () =>
      new Hub(function () {
        this.interrupt();
      });
    const answered = () =>
      new Hub(async function ({ t, sid, sdp }) {
        if (t === 'ice') return;
        this.say('answer', { sid, sdp: await answerTo(sdp) });
        this.interrupt();
      });
    const asked = async (way) => [way, await Promise.all([use(way, cut()), use(way, new Hub()), use(way, answered())])];
    const answering = async (way) => [way, await Promise.all([use(way, cut()), use(way, new Hub())])];
    return Object.fromEntries(
      await Promise.all([asked('testConnection'), asked('receive'), answering('answerTest'), answering('give')]),
    );
  });
  const asked = ['blocked, server', 'blocked, silent', 'blocked, blocked'];
  const answering = ['blocked, server', 'blocked, blocked'];
  assert.deepEqual(result, { testConnection: asked, receive: asked, answerTest: answering, give: answering });
  await page.close();
  passed++;
});

test('signalling that hangs keeps nobody waiting longer than the time limit, and a cancel ends it at once', async () => {
  const page = await probe();
  const result = await page.evaluate(async () => {
    const { Hub, use, soon } = globalThis;
    const hang = async (way, isCancelled) => {
      let release;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      const controller = new AbortController();
      const hub = new Hub(({ t }) => {
        if (t === 'ice') return;
        if (isCancelled) controller.abort();
        return pending;
      });
      const [end] = (await use(way, hub, controller.signal)).split(',');
      // This hub notes a message when it is asked to send it. So this only shows that nothing more is asked for
      // afterwards. What really leaves is checked in the next test.
      const before = hub.sent.length;
      release();
      await soon(100);
      return hub.sent.length === before ? end : 'went on';
    };
    const both = async (way) => [way, await Promise.all([hang(way, false), hang(way, true)])];
    return Object.fromEntries(await Promise.all(['testConnection', 'answerTest', 'give', 'receive'].map(both)));
  });
  const ends = ['blocked', 'cancelled'];
  assert.deepEqual(result, { testConnection: ends, answerTest: ends, give: ends, receive: ends });
  await page.close();
  passed++;
});

test('a request that ended before it left never leaves, wherever it was waiting, and the others keep their order', async () => {
  const page = await probe();
  // Ferry's own server connection and encryption this time. Only the server's side of the socket is played.
  await page.evaluate(async () => {
    globalThis.WebSocket = class {
      readyState = 1;
      constructor() {
        globalThis.soon(0).then(() => this.say({ type: 'state', keyId: 'any' }));
      }
      say(message) {
        this.onmessage?.({ data: JSON.stringify(message) });
      }
      send(data) {
        const devices = ['me', 'peer'].map((id) => ({ id, online: true }));
        if (data.includes('"hello"')) this.say({ type: 'devices', devices });
      }
      close() {}
    };
    const { HubLink } = await import('/hub.js');
    const { keysFrom, newCode } = await import('/crypto.js');
    const keys = await keysFrom(newCode());
    globalThis.realHub = async () => {
      const hub = new HubLink(1, 'me', () => ({}));
      const ready = new Promise((resolve) => hub.addEventListener('ready', resolve));
      hub.start(() => keys);
      await ready;
      return hub;
    };
  });
  await gate(page);
  const result = await page.evaluate(async () => {
    const { gate, realHub, soon, use } = globalThis;
    const types = { testConnection: 'test', receive: 'want', answerTest: 'answer', give: 'answer' };
    const run = async (way, place, isCancelled, tries = 1) => {
      const hub = await realHub();
      const type = types[way];
      const asked = new Promise((resolve) => {
        const { signal } = hub;
        hub.signal = (to, data, ...rest) => {
          if (data.t === type) resolve();
          return signal.call(hub, to, data, ...rest);
        };
      });
      const held = gate.hold(place === 'behind' ? 'items' : type);
      if (place === 'behind') hub.signal('peer', { t: 'items' });
      const controller = new AbortController();
      const end = use(way, hub, controller.signal);
      // Now and then Chrome can't start a connection at all. Then nothing was tested yet, and it is set up once more.
      const early = await Promise.race([
        Promise.all([held, asked]).then(() => null),
        end.then((how) => `it ended with "${how}" before it asked`),
        soon(10_000).then(() => 'it never asked'),
      ]);
      if (early) {
        controller.abort();
        gate.release();
        hub.end();
        if (tries < 3) return run(way, place, isCancelled, tries + 1);
        throw new Error(`${way}, ${place}, ${isCancelled ? 'cancelled' : 'too late'}: ${early}`);
      }
      const last = hub.signal('peer', { t: 'got' });
      if (isCancelled) controller.abort();
      else await end;
      gate.release(); // for a cancel in the same moment, before anything else can run
      const [how] = (await end).split(',');
      await last;
      hub.end();
      return `${how}: sealed ${gate.sealed}, sent ${gate.sent}`;
    };
    const early = async (way) => {
      const hub = await realHub();
      gate.hold(null);
      const [how] = (await use(way, hub, AbortSignal.abort())).split(',');
      await hub.signal('peer', { t: 'got' });
      hub.end();
      return `${how}: sealed ${gate.sealed}, sent ${gate.sent}`;
    };
    const all = {};
    for (const way of Object.keys(types))
      all[way] = [
        await run(way, 'sealing', false),
        await run(way, 'sealing', true),
        await run(way, 'behind', false),
        await run(way, 'behind', true),
        await early(way),
      ];
    return all;
  });
  const expected = (type) => [
    `blocked: sealed ${type},got, sent got`,
    `cancelled: sealed ${type},got, sent got`,
    'blocked: sealed items,got, sent items,got',
    'cancelled: sealed items,got, sent items,got',
    'cancelled: sealed got, sent got',
  ];
  assert.deepEqual(result, {
    testConnection: expected('test'),
    receive: expected('want'),
    answerTest: expected('answer'),
    give: expected('answer'),
  });
  await page.close();
  passed++;
});

test('connections use a certificate that was made beforehand, and work without one', async () => {
  const page = await laptop.context.newPage();
  await page.goto(`${server.base}/constants.js`);
  const result = await page.evaluate(async () => {
    const made = [];
    const { generateCertificate } = RTCPeerConnection;
    globalThis.RTCPeerConnection = class extends RTCPeerConnection {
      constructor(options) {
        super(options);
        made.push(options.certificates);
        this.close(); // enough was seen
      }
    };
    let last;
    RTCPeerConnection.generateCertificate = async (how) => {
      if (last === 'fail') throw new Error('Not now');
      last = await generateCertificate.call(RTCPeerConnection, how);
      return last;
    };
    const { testConnection } = await import('/transfer.js');
    const connect = async () => {
      const hub = Object.assign(new EventTarget(), { online: true, signal: async () => {} });
      await testConnection({ hub, peer: 'peer', signal: new AbortController().signal }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 200));
      return made.at(-1);
    };
    /** Until there is another one, and Ferry has taken it. */
    const renewed = async (old) => {
      const end = performance.now() + 10_000; // not Date.now(), which this test changes
      while (last === old) {
        if (performance.now() > end) throw new Error('Chrome made no new certificate within 10 seconds');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    await renewed(undefined);
    const first = last;
    const results = [(await connect())[0] === first, (await connect())[0] === first];
    const { now } = Date;
    Date.now = () => now() + 29.5 * 86_400_000; // it is about to expire
    results.push(await connect()); // this one goes without, and asks for a new one
    await renewed(first);
    Date.now = now;
    const next = await connect();
    results.push(next[0] !== first && next[0] === last);
    Date.now = () => now() + 60 * 86_400_000;
    last = 'fail';
    results.push(await connect(), await connect());
    return results.map((value) => value ?? 'none');
  });
  assert.deepEqual(result, [true, true, 'none', true, 'none', 'none']);
  await page.close();
  passed++;
});

test('a confirmation that arrives while the sender gives up on a file it cannot read is no error', async () => {
  const page = await laptop.context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${server.base}/constants.js`);
  const result = await page.evaluate(async () => {
    const { give } = await import('/transfer.js');
    const certificates = [await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' })]; // or it may not be ready in time
    const receiver = new RTCPeerConnection({ certificates });
    const channel = receiver.createDataChannel('file');
    await receiver.setLocalDescription();
    const request = { from: 'peer', sid: 'sid', sdp: receiver.localDescription.toJSON() };
    const hub = Object.assign(new EventTarget(), {
      online: true,
      async signal(_to, { t, sdp, candidate }) {
        if (t === 'answer') await receiver.setRemoteDescription(sdp);
        if (t === 'ice') await receiver.addIceCandidate(candidate);
      },
    });
    receiver.onicecandidate = ({ candidate }) => {
      const detail = { from: 'peer', sid: 'sid', candidate: candidate?.toJSON() };
      if (candidate) hub.dispatchEvent(new CustomEvent('peer:ice', { detail }));
    };
    channel.onopen = () => channel.send(JSON.stringify({ have: 0 }));
    const heard = [];
    channel.onmessage = ({ data }) => {
      heard.push(data);
      channel.send(JSON.stringify({ have: 5 }));
    };
    const progress = [];
    const file = {
      size: 10,
      slice: () => ({ arrayBuffer: () => Promise.reject(new DOMException('', 'NotReadableError')) }),
    };
    const { signal } = new AbortController();
    const end = await give({
      hub,
      request,
      file,
      reopen: async () => undefined,
      signal,
      onProgress: (have) => progress.push(have),
    }).catch(({ code }) => code);
    receiver.close();
    return { end, heard, progress };
  });
  assert.deepEqual(result, { end: 'unread', heard: ['{"error":"unread"}'], progress: [0, 5] });
  assert.deepEqual(errors, []);
  await page.close();
  passed++;
});

test('a connection test that timed out before its request left does not reach the other device', async () => {
  const [L, P] = [laptop.page, phone.page];
  for (const page of [L, P]) {
    await details(page);
    await later(page);
  }
  await gate(L);
  await countConnections(P);
  await L.evaluate(async () => {
    const { CONNECT_TIMEOUT } = await import('/constants.js');
    const { setTimeout } = globalThis;
    globalThis.setTimeout = (run, ms, ...rest) => setTimeout(run, ms === CONNECT_TIMEOUT ? 1000 : ms, ...rest);
    globalThis.fullTime = () => {
      globalThis.setTimeout = setTimeout;
    };
    globalThis.gate.isHeld = globalThis.gate.hold('test');
  });
  await button(L, 'Android phone').click();
  await L.evaluate(() => globalThis.gate.isHeld);
  await L.locator('#connections dd', { hasText: /^The test at .+ failed$/ }).waitFor();
  // The list with this file waits behind the request. Once it is there, the request would have been there too.
  await L.setInputFiles('#picker', small('After the test.txt'));
  await L.evaluate(() => {
    globalThis.fullTime();
    globalThis.gate.release();
  });
  await P.locator('#arrivals li', { hasText: 'After the test.txt' }).waitFor();
  assert.equal(await P.evaluate(() => globalThis.connections), 0);
  const sent = await L.evaluate(() => globalThis.gate.sent);
  assert.ok(sent.length && sent.every((type) => type === 'items'), String(sent));

  await later(L);
  await button(L, 'Android phone').click();
  await L.locator('#connections dd', { hasText: /^Direct connection worked at \d/ }).waitFor();
  assert.equal(await P.evaluate(() => globalThis.connections), 1);
  await removeAll(L);
  passed++;
});

test('a download that was cancelled before its request left does not show on the other device', async () => {
  const [L, P] = [laptop.page, phone.page];
  const big = join(browsers.dir, 'Never asked for.bin');
  writeFileSync(big, '');
  truncateSync(big, 300e6);
  await gate(P);
  await countConnections(L);
  await L.setInputFiles('#picker', big);
  const start = P.getByRole('button', { name: 'Download Never asked for.bin' });
  const cancel = P.locator('#arrivals li', { hasText: 'Never asked for.bin' }).getByRole('button', { name: /^Cancel/ });
  await start.waitFor();
  const lastResult = () => fact(L, 'Android phone', 'Last result');
  const before = await lastResult();
  await L.evaluate(() => {
    // Whatever shows for a moment counts too.
    globalThis.shown = [];
    new MutationObserver(() => {
      const text = document.querySelector('#sent').textContent + document.querySelector('#connections').textContent;
      if (/Moving now|Sending|0 B/.test(text)) globalThis.shown.push(text);
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await P.evaluate(() => {
    globalThis.gate.isHeld = globalThis.gate.hold('want');
  });
  await start.click();
  await P.evaluate(() => globalThis.gate.isHeld);
  await cancel.click();
  await start.waitFor();
  await P.setInputFiles('#picker', small('After the cancel.txt'));
  await P.evaluate(() => globalThis.gate.release());
  await L.locator('#arrivals li', { hasText: 'After the cancel.txt' }).waitFor();
  assert.equal(await L.evaluate(() => globalThis.connections), 0);
  assert.deepEqual(await L.evaluate(() => globalThis.shown), []);
  assert.equal(await L.locator('.way').count(), 0);
  assert.equal(await L.locator('#connections .problem:visible').count(), 0);
  assert.equal(await lastResult(), before);
  const sent = await P.evaluate(() => globalThis.gate.sent);
  assert.ok(sent.length && sent.every((type) => type === 'items'), String(sent));

  // The same file can still be fetched.
  await start.click();
  await L.locator('#sent .way').waitFor();
  assert.equal(await L.evaluate(() => globalThis.connections), 1);
  assert.ok((await L.evaluate(() => globalThis.shown.length)) > 0, 'a real transfer is noticed');
  await cancel.click();
  await L.locator('#sent .way').waitFor({ state: 'detached' });
  for (const page of [L, P]) await removeAll(page);
  passed++;
});

test('a test whose request was lost with the server connection says so, after it is back', async () => {
  const { page } = laptop;
  await details(page);
  await later(page);
  await later(phone.page);
  await page.evaluate(() => {
    const send = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data) {
      if (!data.includes('"signal"')) return send.call(this, data);
      WebSocket.prototype.send = send;
      this.close(); // a real interruption, just before the request goes out
    };
  });
  await button(page, 'Android phone').click();
  await page.locator('#own-connection', { hasText: 'is not connected' }).waitFor();
  await page.locator('#own-connection', { hasText: 'is connected' }).waitFor();
  await row(page, 'Android phone')
    .getByRole('button', { name: /^Testing/ })
    .waitFor();
  await row(page, 'Android phone')
    .locator('.problem', { hasText: "This device lost its connection to Ferry's server" })
    .waitFor();
  assert.equal(await page.getByText("didn't answer").count(), 0);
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
  assert.match(await fact(laptop.page, 'Android phone', 'Last result'), /^Direct connection failed at \d/);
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
  await page.locator('#connections dd', { hasText: /^Direct connection worked/ }).waitFor();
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

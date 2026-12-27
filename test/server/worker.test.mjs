// The real Worker and Durable Object, spoken to directly.
import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import { after, before, test } from 'node:test';
import { CLOSE, MAX_DEVICES } from '../../public/constants.js';
import { MESSAGE_LIMIT, NOTIFY_LIMIT, TOO_FAST } from '../../src/constants.js';
import { pushReceiver } from '../helpers/push.mjs';
import { connect, cookieFor, FRIEND, OWNER, startServer } from '../helpers/server.mjs';

let server;
let base;
let nextId = 1000;
before(async () => {
  server = await startServer();
  base = server.base;
});
after(() => server?.stop());

const KEY = '0123456789abcdef';
const get = (path, headers = {}) => fetch(base + path, { headers, redirect: 'manual' });
/** A device in a hub of its own, or in the hub of `user`. */
async function join(user, id, keyId = KEY) {
  const device = await connect(base, user);
  await device.next((m) => m.type === 'state');
  device.send({ type: 'hello', id, keyId, name: id, kind: 'mobile' });
  return device;
}
/** Hubs are by ID, so a new ID gives a test an empty hub. */
const freshUser = () => ({ id: nextId++, login: OWNER.login });
const ids = (m) => m.devices?.map((d) => d.id);

test('signed-out, forged, expired and cross-site requests are refused', async () => {
  assert.equal((await get('/api/me')).status, 401);
  assert.equal((await get('/api/ws', { Origin: base })).status, 401);
  assert.equal((await get('/api/me', { Origin: 'https://evil.example', Cookie: await cookieFor(OWNER) })).status, 403);
  const body = Buffer.from(JSON.stringify({ ...OWNER, exp: 9e9 })).toString('base64url');
  const forged = `__Host-ferry-session-x=${body}.${randomBytes(32).toString('base64url')}`;
  assert.equal((await get('/api/me', { Cookie: forged })).status, 401);
  assert.equal((await get('/api/me', { Cookie: await cookieFor(OWNER, -1) })).status, 401);
  assert.equal(
    (await get('/api/me', { Cookie: await cookieFor({ id: 5, login: OWNER.login }) })).status,
    401,
    'a name that is reused',
  );
  assert.equal((await get('/api/me', { Cookie: await cookieFor({ id: '', login: OWNER.login }) })).status, 401);
  assert.equal((await get('/api/me', { Cookie: await cookieFor({ ...OWNER, login: 'renamed' }) })).status, 200);
});

test('the page learns which account is signed in, and nothing is cached', async () => {
  const response = await get('/api/me', { Cookie: await cookieFor(OWNER) });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(await response.json(), { ...OWNER, vapidPublicKey: server.vapidPublic });
});

test('sign-in needs the state it started with', async () => {
  const start = await get('/auth/login');
  const state = new URL(start.headers.get('Location')).searchParams.get('state');
  const Cookie = `__Host-ferry-state=${state}`;
  const wrong = await get('/auth/callback?code=x&state=other', { Cookie });
  assert.equal(wrong.headers.get('Location'), '/?error=login');
  const right = await get(`/auth/callback?code=x&state=${state}`, { Cookie });
  assert.equal(right.headers.get('Location'), '/');
  assert.match(right.headers.getSetCookie()[0], /^__Host-ferry-session-.+HttpOnly; Secure/);
});

test('a late answer to a sign-out leaves a newer sign-in alone', async () => {
  /** A browser that keeps cookies, and takes in an answer only when the test says so. */
  const jar = new Map();
  const Cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
  const take = (response) => {
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = line.match(/^([^=]+)=([^;]*)/);
      if (line.includes('Max-Age=0')) jar.delete(name);
      else jar.set(name, value);
    }
  };
  const signIn = async (user) => {
    const start = await get('/auth/login', { Cookie: Cookie() });
    take(start);
    server.outside.github = user;
    const state = new URL(start.headers.get('Location')).searchParams.get('state');
    return get(`/auth/callback?code=x&state=${state}`, { Cookie: Cookie() });
  };
  const signOut = (user) =>
    fetch(`${base}/auth/logout?account=${user.id}`, { method: 'POST', headers: { Origin: base, Cookie: Cookie() } });
  const who = async () => {
    const response = await get('/api/me', { Cookie: Cookie() });
    return response.ok ? (await response.json()).id : null;
  };
  try {
    for (const next of [FRIEND, OWNER]) {
      take(await signIn(OWNER));
      assert.equal(await who(), OWNER.id);
      const late = await signOut(OWNER);
      take(await signIn(next));
      take(late);
      assert.equal(await who(), next.id);
      take(await signOut(next));
      assert.equal(await who(), null, 'and no older sign-in comes back');
    }
    // Two sign-ins cross: the last one counts, and signing out ends both.
    take(await signIn(OWNER));
    const early = await cookieFor(FRIEND);
    jar.set(...early.split('='));
    assert.equal(await who(), FRIEND.id);
    assert.equal((await signOut(OWNER)).status, 409);
    take(await signOut(FRIEND));
    assert.equal(await who(), null);
    jar.set('__Host-ferry', (await cookieFor(OWNER)).split('=')[1]);
    assert.equal(await who(), null, 'the cookie of version 1.1 is not accepted');
  } finally {
    server.outside.github = OWNER;
  }
});

test('a page can sign out only its own account', async () => {
  const signOut = async (query, user) => {
    const headers = { Origin: base, ...(user && { Cookie: await cookieFor(user) }) };
    const response = await fetch(`${base}/auth/logout${query}`, { method: 'POST', headers });
    return [response.status, response.headers.has('Set-Cookie')];
  };
  assert.deepEqual(await signOut(`?account=${OWNER.id}`, OWNER), [204, true]);
  assert.deepEqual(await signOut(`?account=${OWNER.id}`, FRIEND), [409, false]);
  assert.deepEqual(await signOut('', OWNER), [409, false]);
  assert.deepEqual(await signOut(`?account=${OWNER.id}`), [204, false]);
});

test('signing out clears the cookie, and unknown addresses are not found', async () => {
  const Cookie = `__Host-ferry=old; ${await cookieFor(OWNER, -1)}; other=1`;
  const out = await fetch(`${base}/auth/logout`, { method: 'POST', headers: { Origin: base, Cookie } });
  const cleared = out.headers.getSetCookie();
  assert.deepEqual(
    cleared.map((c) => c.split('=')[0]),
    ['__Host-ferry', '__Host-ferry-session-test42'],
  );
  for (const c of cleared) assert.match(c, /=;.*Max-Age=0/);
  assert.equal((await get('/api/none')).status, 404);
  const share = await fetch(`${base}/share`, { method: 'POST', redirect: 'manual' });
  assert.equal(new URL(share.headers.get('Location')).search, '?share=failed');
});

test('a page opened for one account cannot connect as another', async () => {
  for (const options of [{ account: FRIEND.id }, { account: '' }, { cookie: 'none=1' }]) {
    const { closed, messages } = await connect(base, OWNER, options);
    assert.equal(await closed, CLOSE.accountChanged);
    assert.deepEqual(messages, []);
  }
});

test('devices see each other, and only within their own account', async () => {
  const user = freshUser();
  const a = await join(user, 'device-a');
  const b = await join(user, 'device-b');
  const other = await join(freshUser(), 'device-c');
  await a.next((m) => ids(m)?.length === 2);
  await b.next((m) => ids(m)?.length === 2);
  a.send({ type: 'signal', to: 'device-b', sealed: 'abc' });
  a.send({ type: 'signal', to: 'device-c', sealed: 'secret' });
  assert.deepEqual(await b.next((m) => m.type === 'signal'), { type: 'signal', from: 'device-a', sealed: 'abc' });
  other.send('ping');
  await other.next((m) => m === 'pong');
  assert.ok(!JSON.stringify(other.messages).includes('secret'));
  for (const d of [a, b, other]) d.ws.close();
});

test('a device with the wrong key is told so and gets nothing', async () => {
  const user = freshUser();
  const a = await join(user, 'device-a');
  await a.next((m) => ids(m));
  const wrong = await join(user, 'device-b', 'f'.repeat(16));
  assert.equal((await wrong.next((m) => m.type === 'state')).keyId, KEY);
  wrong.send({ type: 'signal', to: 'device-a', sealed: 'x' });
  a.send('ping');
  await a.next((m) => m === 'pong');
  assert.deepEqual(a.messages, []);
});

test('devices can be renamed and removed, and a second tab replaces the first', async () => {
  const user = freshUser();
  const a = await join(user, 'device-a');
  const b = await join(user, 'device-b');
  b.send({ type: 'rename', name: '  My   phone ' });
  await a.next((m) => m.devices?.some((d) => d.name === 'My phone'));
  const again = await join(user, 'device-b');
  assert.equal(await b.closed, CLOSE.otherTab);
  a.send({ type: 'forget', id: 'device-b' });
  assert.equal(await again.closed, CLOSE.removed);
  await a.next((m) => ids(m)?.join() === 'device-a');
});

test('an older page can be made to connect again, but not a current one, and not over and over', async () => {
  const user = freshUser();
  const hello = async (id, more) => {
    const device = await connect(base, user);
    device.send({ type: 'hello', id, keyId: KEY, name: id, kind: 'mobile', ...more });
    await device.next((m) => ids(m)?.includes(id));
    return device;
  };
  const current = await hello('current-1', { protocol: 2 });
  const other = await hello('current-2', { protocol: 2 });
  const old = await hello('old-page-1', {});
  old.send({ type: 'nudge', id: 'current-1' });
  current.send({ type: 'nudge', id: 'current-2' });
  current.send({ type: 'nudge', id: 'old-page-1' });
  const code = await old.closed;
  assert.equal(code, 1012);
  assert.ok(!Object.values(CLOSE).includes(code), 'a page would not come back after one of these');

  const again = await hello('old-page-1', {});
  current.send({ type: 'nudge', id: 'old-page-1' });
  for (const device of [current, other, again]) {
    device.send('ping');
    await device.next((m) => m === 'pong');
    assert.equal(device.ws.readyState, 1);
  }
});

test('starting pairing again disconnects the others and forgets the key', async () => {
  const user = freshUser();
  const a = await join(user, 'device-a');
  const b = await join(user, 'device-b');
  await a.next((m) => ids(m)?.length === 2);
  a.send({ type: 'reset' });
  assert.equal((await a.next((m) => m.type === 'state')).keyId, null);
  assert.equal(await b.closed, CLOSE.pairingReset);
});

test('there is a limit on devices and on message size, and nonsense is ignored', async () => {
  const user = freshUser();
  const devices = [];
  for (let i = 0; i < MAX_DEVICES; i++) devices.push(await join(user, `device-${i}`));
  await devices[0].next((m) => ids(m)?.length === MAX_DEVICES);
  const extra = await join(user, 'one-too-many');
  assert.equal(await extra.closed, CLOSE.tooManyDevices);
  devices[0].send('not json');
  devices[0].send('null');
  devices[0].send({ type: 'unknown' });
  devices[0].send('ping');
  await devices[0].next((m) => m === 'pong');
  devices[1].send('x'.repeat(70_000));
  assert.equal(await devices[1].closed, 1009);
  for (const d of devices) d.ws.close();
});

test('push reaches the push service sealed and signed, and a dead address is forgotten', async () => {
  const user = freshUser();
  const { pushes } = server.outside;
  const sender = await join(user, 'device-a');
  const receiver = await join(user, 'device-b');
  const phone = pushReceiver();
  const hasPush = (yes) => (m) => m.devices?.some((d) => d.id === 'device-b' && d.push === yes);
  const subscribe = (endpoint) => receiver.send({ type: 'push', subscription: { endpoint, keys: phone.keys } });

  subscribe('https://evil.example/x');
  subscribe('https://fcm.googleapis.com/fcm/send/abc');
  await sender.next(hasPush(true));
  sender.send({
    type: 'notify',
    messages: [
      { to: 'device-b', sealed: 'hello' },
      { to: 'nobody', sealed: 'x' },
    ],
  });
  while (!pushes.length) await new Promise((r) => setTimeout(r, 20));
  assert.equal(pushes.length, 1);
  assert.deepEqual(phone.open(pushes[0].body), { from: 'device-a', sealed: 'hello' });

  const [, head, claims, signature] = pushes[0].headers.authorization.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=/);
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const raw = Buffer.from(server.vapidPublic, 'base64url');
  const key = await webcrypto.subtle.importKey('raw', raw, algorithm, false, ['verify']);
  const signed = Buffer.from(`${head}.${claims}`);
  const hash = { name: 'ECDSA', hash: 'SHA-256' };
  assert.ok(await webcrypto.subtle.verify(hash, key, Buffer.from(signature, 'base64url'), signed));
  assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://fcm.googleapis.com');

  // A push service that redirects is not followed, and the address is kept.
  Object.assign(server.outside, { pushStatus: 307, pushHeaders: { Location: 'https://elsewhere.example/steal' } });
  sender.send({ type: 'notify', messages: [{ to: 'device-b', sealed: 'redirected' }] });
  while (pushes.length < 2) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(server.outside.strangers, [], 'only the push service is called');
  sender.send({ type: 'rename', name: 'device-a' });
  await sender.next(hasPush(true));

  Object.assign(server.outside, { pushStatus: 410, pushHeaders: {} });
  sender.send({ type: 'notify', messages: [{ to: 'device-b', sealed: 'again' }] });
  await sender.next(hasPush(false));
});

test('a device that sends far too much is cut off, also after it connects again, and others are not', async () => {
  const user = freshUser();
  const calm = await join(user, 'calm-device');
  const busy = await join(user, 'busy-device');
  await calm.next((m) => ids(m)?.length === 2);
  const flood = (device) => {
    for (let i = 0; i < MESSAGE_LIMIT.burst * 1.5; i++) device.send({ type: 'signal', to: 'nobody', sealed: 'x' });
  };
  flood(busy);
  assert.equal(await busy.closed, TOO_FAST);
  assert.ok(!Object.values(CLOSE).includes(TOO_FAST), 'the page connects again');
  await calm.next((m) => m.devices?.some((d) => d.id === 'busy-device' && !d.online));

  const again = await connect(base, user);
  again.send({ type: 'hello', id: 'busy-device', keyId: KEY, name: 'busy', kind: 'mobile' });
  for (let i = 0; i < MESSAGE_LIMIT.burst / 2; i++) again.send({ type: 'signal', to: 'nobody', sealed: 'x' });
  assert.equal(await again.closed, TOO_FAST, 'half a burst is too much now');

  calm.send({ type: 'rename', name: 'still here' });
  await calm.next((m) => m.devices?.some((d) => d.name === 'still here'));
});

test('too many notifications are dropped, and the device stays connected', async () => {
  const user = freshUser();
  const { pushes } = server.outside;
  Object.assign(server.outside, { pushStatus: 201, pushHeaders: {} });
  const sender = await join(user, 'device-a');
  const receiver = await join(user, 'device-b');
  receiver.send({
    type: 'push',
    subscription: { endpoint: 'https://fcm.googleapis.com/fcm/send/x', keys: pushReceiver().keys },
  });
  await sender.next((m) => m.devices?.some((d) => d.id === 'device-b' && d.push));
  const before = pushes.length;
  for (let i = 0; i < NOTIFY_LIMIT.burst + 20; i++)
    sender.send({ type: 'notify', messages: [{ to: 'device-b', sealed: 'x' }] });
  sender.send({ type: 'rename', name: 'done' });
  await sender.next((m) => m.devices?.some((d) => d.name === 'done'));
  await new Promise((r) => setTimeout(r, 500));
  const sent = pushes.length - before;
  assert.ok(sent >= NOTIFY_LIMIT.burst && sent <= NOTIFY_LIMIT.burst + 2, `${sent} sent`);
});

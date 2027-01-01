import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  claimLegacy,
  claimShares,
  deviceDb,
  openAccount,
  removeShare,
  unclaimedLegacy,
  updateDelivery,
  waitingShares,
} from '../../public/store.js';

test('each account has its own database and folder', async () => {
  const [one, two] = await Promise.all([openAccount(1), openAccount(2)]);
  assert.notEqual(one.folder, two.folder);
  await one.db.put('kv', 'key of one', 'keys');
  await one.db.put('outbox', { id: 'a' });
  assert.equal(await two.db.get('kv', 'keys'), undefined);
  assert.deepEqual(await two.db.all('outbox'), []);
  assert.equal(await (await openAccount(1)).db.get('kv', 'keys'), 'key of one');
  await one.db.remove('outbox', 'a');
  assert.deepEqual(await one.db.all('outbox'), []);
});

test('an account without a numeric ID gets no storage', async () => {
  for (const bad of [undefined, null, '', '../1', 'costinEEST']) await assert.rejects(openAccount(bad));
});

test('a late delivery updates an existing offer but never recreates a removed one', async () => {
  const { db } = await openAccount(42);
  const item = { id: 'late', got: [] };
  await db.put('outbox', item);
  await updateDelivery(db, { ...item, got: ['phone'] });
  assert.deepEqual((await db.get('outbox', item.id)).got, ['phone']);
  await Promise.all([db.remove('outbox', item.id), updateDelivery(db, { ...item, got: ['phone', 'tablet'] })]);
  assert.equal(await db.get('outbox', item.id), undefined);
});

test('data from version 1.0 is found, trimmed, and goes to one account only', async () => {
  assert.equal(await unclaimedLegacy(), null);
  assert.ok(!(await indexedDB.databases()).some((d) => d.name === 'ferry'), 'looking does not create it');

  const old = await new Promise((resolve) => {
    const request = indexedDB.open('ferry', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('kv').put({ id: 'fingerprint' }, 'keys');
      for (const name of ['outbox', 'inbox', 'shared']) {
        const store = request.result.createObjectStore(name, { keyPath: 'id' });
        store.put({ id: 'new', at: Date.now() });
        store.put({ id: 'old', at: Date.now() - 25 * 3600_000 });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
  old.close();

  const legacy = await unclaimedLegacy();
  assert.deepEqual(
    (await legacy.all('outbox')).map((i) => i.id),
    ['new'],
  );
  assert.deepEqual(
    (await legacy.all('inbox')).map((i) => i.id),
    ['new'],
  );
  assert.equal(await (await openAccount(1)).db.get('kv', 'keys'), 'key of one', 'nobody has it yet');

  await claimLegacy(legacy, 2);
  assert.equal((await (await openAccount(2)).db.get('kv', 'keys')).id, 'fingerprint');
  assert.equal((await openAccount(2)).folder, 'incoming');
  assert.equal(await (await openAccount(1)).db.get('kv', 'keys'), 'key of one');
  assert.deepEqual(
    (await deviceDb.all('shared')).map((s) => [s.id, s.account]),
    [['new', 2]],
  );
  assert.equal(await unclaimedLegacy(), null, 'a second account cannot claim it');
});

test('a share belongs to the first account that sends it, and its record is not written again', async () => {
  for (const [id, account] of [
    ['free', null],
    ['taken', 2],
  ])
    await deviceDb.put('shared', { id, account, at: Date.now() });
  const put = deviceDb.put;
  deviceDb.put = () => assert.fail('the file would be copied');
  const names = (shares) => shares.map((s) => s.id).sort();
  try {
    assert.deepEqual(names(await claimShares(await waitingShares(), 1)), ['free']);
    assert.deepEqual(names(await claimShares([{ id: 'free', account: null }], 2)), [], 'also with an old copy');
    assert.deepEqual(names(await claimShares([{ id: 'free', account: null }], 1)), ['free']);
  } finally {
    deviceDb.put = put;
  }
  assert.equal((await waitingShares()).find((s) => s.id === 'free').account, 1);
  for (const id of ['free', 'taken']) await removeShare(id);
  assert.equal(await deviceDb.get('kv', 'share-owner:free'), undefined);
});

test('a value is removed only while it is the expected one', async () => {
  await deviceDb.put('kv', 2, 'account');
  await deviceDb.removeIf('kv', 'account', 1);
  assert.equal(await deviceDb.get('kv', 'account'), 2);
  await deviceDb.removeIf('kv', 'account', 2);
  assert.equal(await deviceDb.get('kv', 'account'), undefined);
});

test('a share that is removed while another page looks at it never seems free', async () => {
  for (let round = 0; round < 20; round++) {
    await deviceDb.put('shared', { id: 'x', account: null, at: Date.now() });
    const x = (shares) => shares.filter((share) => share.id === 'x');
    assert.equal((await claimShares(x(await waitingShares()), 1)).length, 1);
    const [seen] = await Promise.all([waitingShares(), removeShare('x')]);
    for (const share of x(seen)) assert.equal(share.account, 1);
    const stale = [{ id: 'x', account: null }];
    assert.deepEqual(await claimShares(stale, 2), [], 'a copy of what is gone cannot be claimed');
    assert.equal(await deviceDb.get('kv', 'share-owner:x'), undefined);
  }
  const unstored = [{ id: 'memory', account: 1, unstored: true }];
  assert.equal((await claimShares(unstored, 1)).length, 1);
  assert.equal((await claimShares(unstored, 2)).length, 0);
});

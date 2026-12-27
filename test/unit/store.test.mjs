import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimLegacy, deviceDb, openAccount, unclaimedLegacy } from '../../public/store.js';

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

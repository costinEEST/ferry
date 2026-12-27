import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanCode, keysFrom, newCode, seal, unseal } from '../../public/crypto.js';

test('pairing codes are 26 characters, different each time, and valid', () => {
  const codes = new Set(Array.from({ length: 200 }, newCode));
  assert.equal(codes.size, 200);
  for (const code of codes) assert.equal(cleanCode(code), code);
});

test('a typed code may have spaces, lower case and look-alike letters', () => {
  assert.equal(cleanCode('abcd efgh jkmn pqrs tvwx yz01 lO'), 'ABCDEFGHJKMNPQRSTVWXYZ0110');
  for (const bad of [null, '', 'ABC', 'U'.repeat(26), 'A'.repeat(27)]) assert.equal(cleanCode(bad), null);
});

test('the same code gives the same keys, and the fingerprint does not contain the code', async () => {
  const code = newCode();
  const [a, b, other] = await Promise.all([keysFrom(code), keysFrom(code), keysFrom(newCode())]);
  assert.equal(a.id, b.id);
  assert.match(a.id, /^[0-9a-f]{16}$/);
  assert.notEqual(a.id, other.id);
  assert.deepEqual(await unseal(b.seal, 'x', 'y', await seal(a.seal, 'x', 'y', { hello: 'ș' })), { hello: 'ș' });
});

test('a sealed message opens only with the right key, sender and receiver, and unchanged', async () => {
  const { seal: key } = await keysFrom(newCode());
  const { seal: wrong } = await keysFrom(newCode());
  const sealed = await seal(key, 'phone', 'laptop', 1);
  await assert.rejects(unseal(wrong, 'phone', 'laptop', sealed));
  await assert.rejects(unseal(key, 'tablet', 'laptop', sealed));
  await assert.rejects(unseal(key, 'phone', 'tablet', sealed));
  const changed = sealed.slice(0, 20) + (sealed[20] === 'A' ? 'B' : 'A') + sealed.slice(21);
  await assert.rejects(unseal(key, 'phone', 'laptop', changed));
});

import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { BLOCK } from '../../public/constants.js';
import { blockLength, Fingerprint } from '../../public/fingerprint.js';

const sha256 = (...parts) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};
/** The same from its description, with nothing of Ferry's: other code, other hash functions, the size by hand. */
const expected = (file, block = 1024 * 1024) => {
  const hashes = [];
  for (let at = 0; at < file.length; at += block) hashes.push(sha256(file.subarray(at, at + block)));
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE(BigInt(file.length));
  return sha256('ferry-file-1', size, ...hashes).toString('base64url');
};
const blockOf = (file, index) => file.subarray(index * BLOCK, (index + 1) * BLOCK);
async function fingerprint(file, order = (indexes) => indexes) {
  const print = new Fingerprint(file.length);
  for (const i of order([...Array(print.blocks).keys()])) await print.add(i, blockOf(file, i));
  return print.text();
}

test('the fingerprint is the documented one for every size, whatever the order of the blocks', async () => {
  // Written down once, so that a change to the format can't go unseen. Two versions of Ferry have to agree.
  assert.equal(await fingerprint(Buffer.alloc(0)), 'idOl-by_yY_Zb1g1bV61F84tOjuHNUo_CGaJxon013I');
  assert.equal(await fingerprint(Buffer.from('Ferry')), 'qwDXPse7l5J1_uRbZhm9Cf4H8hHvvdiQIiGc6z0Td-M');
  for (const size of [0, 1, BLOCK - 1, BLOCK, BLOCK + 1, 3 * BLOCK, 3 * BLOCK + 12_345]) {
    const file = randomBytes(size);
    assert.equal(await fingerprint(file), expected(file), `${size} bytes`);
    assert.equal(await fingerprint(file, (all) => all.reverse()), expected(file), `${size} bytes, backwards`);
  }
});

test('a changed byte, swapped blocks, another size or a missing end give another fingerprint', async () => {
  const file = randomBytes(3 * BLOCK);
  const original = await fingerprint(file);
  for (const at of [0, BLOCK - 1, BLOCK, 2 * BLOCK + 77, file.length - 1]) {
    const changed = Buffer.from(file);
    changed[at] ^= 1;
    assert.notEqual(await fingerprint(changed), original, `byte ${at}`);
  }
  const swapped = Buffer.concat([blockOf(file, 1), blockOf(file, 0), blockOf(file, 2)]);
  assert.notEqual(await fingerprint(swapped), original);
  assert.notEqual(await fingerprint(file.subarray(0, 2 * BLOCK)), original);
  assert.notEqual(await fingerprint(Buffer.concat([file, Buffer.alloc(1)])), original);
  assert.notEqual(await fingerprint(Buffer.alloc(5)), await fingerprint(Buffer.alloc(6)), 'only zeros');
});

test('there is no fingerprint of a part, and memory can be used again at once', async () => {
  const file = randomBytes(2 * BLOCK + 5);
  const print = new Fingerprint(file.length);
  await print.add(0, blockOf(file, 0));
  assert.deepEqual([print.has(0), print.has(1)], [true, false]);
  await assert.rejects(print.text(), /missing/);
  await assert.rejects(print.add(1, blockOf(file, 1).subarray(1)), RangeError);
  await assert.rejects(print.add(3, Buffer.alloc(1)), RangeError);
  assert.deepEqual(
    [0, 1, 2, 3].map((i) => blockLength(file.length, i)),
    [BLOCK, BLOCK, 5, 0],
  );

  const buffer = Buffer.alloc(BLOCK);
  for (const i of [1, 2]) {
    const block = buffer.subarray(0, blockLength(file.length, i));
    blockOf(file, i).copy(block);
    const added = print.add(i, block);
    buffer.fill(0);
    await added;
  }
  assert.equal(await print.text(), expected(file));
});
